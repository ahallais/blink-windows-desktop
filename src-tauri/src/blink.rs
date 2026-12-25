//! Blink cloud client: OAuth (PKCE + OTP) login, token refresh, REST calls.

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::RngCore;
use ring::aead;
use reqwest::{header, redirect::Policy, Client, Method, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::PathBuf,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

const OAUTH: &str = "https://api.oauth.blink.com";
const TIER_URL: &str = "https://rest-prod.immedia-semi.com/api/v1/users/tier_info";
const REDIRECT_URI: &str = "immedia-blink://applinks.blink.com/signin/callback";
const UA_WEB: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 \
                      (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";
const UA_APP: &str = "Blink/2511191620 CFNetwork/3860.200.71 Darwin/25.1.0";

/// Marker error the UI recognises to show the login screen.
pub const NOT_LOGGED_IN: &str = "NOT_LOGGED_IN";

#[derive(Serialize, Deserialize, Clone)]
pub struct Session {
    pub hardware_id: String,
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: f64,
    pub tier: String,
    pub account_id: u64,
    #[serde(default)]
    pub email: Option<String>,
}

struct Pending {
    nofollow: Client,
    csrf: String,
    verifier: String,
    hardware_id: String,
    email: String,
}

pub enum LoginOutcome {
    LoggedIn,
    OtpRequired { phone: String, method: String },
}

pub struct Blink {
    http: Client,
    session: Mutex<Option<Session>>,
    pending: Mutex<Option<Pending>>,
    dir: PathBuf,
}

fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

impl Blink {
    pub fn new(dir: PathBuf) -> Result<Arc<Self>> {
        std::fs::create_dir_all(&dir).ok();
        let http = Client::builder()
            .user_agent(UA_APP)
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(120))
            .build()?;
        let session = load_session(&dir.join("session.dat"));
        let this = Self {
            http,
            session: Mutex::new(session.clone()),
            pending: Mutex::new(None),
            dir,
        };
        if let Some(s) = &session {
            this.save(s); // makes sure the file on disk is the encrypted form
        }
        Ok(Arc::new(this))
    }

    fn session_file(&self) -> PathBuf {
        self.dir.join("session.dat")
    }

    fn save(&self, s: &Session) {
        if let Ok(plain) = serde_json::to_vec(s) {
            if let Some(enc) = crate::dpapi::protect(&plain) {
                let _ = std::fs::write(self.session_file(), enc);
            }
        }
    }

    /// Stable per-install device id, so Blink asks for the OTP only once.
    fn hardware_id(&self) -> String {
        let file = self.dir.join("device_id.txt");
        if let Ok(s) = std::fs::read_to_string(&file) {
            let s = s.trim().to_string();
            if uuid::Uuid::parse_str(&s).is_ok() {
                return s;
            }
        }
        let id = uuid::Uuid::new_v4().to_string().to_uppercase();
        let _ = std::fs::write(&file, &id);
        id
    }

    pub async fn status(&self) -> Option<String> {
        self.session
            .lock()
            .await
            .as_ref()
            .map(|s| s.email.clone().unwrap_or_default())
    }

    pub async fn account_id(&self) -> Result<u64> {
        self.session
            .lock()
            .await
            .as_ref()
            .map(|s| s.account_id)
            .ok_or_else(|| anyhow!(NOT_LOGGED_IN))
    }

    // ---------------------------------------------------------------- login

    pub async fn login(&self, email: &str, password: &str) -> Result<LoginOutcome> {
        let hardware_id = match self.session.lock().await.as_ref() {
            Some(s) => s.hardware_id.clone(),
            None => self.hardware_id(),
        };
        let jar = Arc::new(reqwest::cookie::Jar::default());
        let build = |policy: Policy| {
            Client::builder()
                .cookie_provider(jar.clone())
                .user_agent(UA_WEB)
                .redirect(policy)
                .timeout(Duration::from_secs(30))
                .build()
        };
        let follow = build(Policy::limited(10))?;
        let nofollow = build(Policy::none())?;

        let mut raw = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut raw);
        let verifier = URL_SAFE_NO_PAD.encode(raw);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let signin = format!("{OAUTH}/oauth/v2/signin");
        let accept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

        let r = follow
            .get(format!("{OAUTH}/oauth/v2/authorize"))
            .query(&[
                ("app_brand", "blink"),
                ("app_version", "50.1"),
                ("client_id", "ios"),
                ("code_challenge", challenge.as_str()),
                ("code_challenge_method", "S256"),
                ("device_brand", "Apple"),
                ("device_model", "iPhone16,1"),
                ("device_os_version", "26.1"),
                ("hardware_id", hardware_id.as_str()),
                ("redirect_uri", REDIRECT_URI),
                ("response_type", "code"),
                ("scope", "client"),
            ])
            .header(header::ACCEPT, accept)
            .send()
            .await
            .context("Could not reach Blink")?;
        if !r.status().is_success() {
            bail!("Blink refused the sign-in request (HTTP {})", r.status());
        }

        let html = follow
            .get(&signin)
            .header(header::ACCEPT, accept)
            .send()
            .await?
            .text()
            .await?;
        let csrf = extract_csrf(&html).context("Unexpected Blink sign-in page")?;

        let r = nofollow
            .post(&signin)
            .header(header::ACCEPT, "*/*")
            .header(header::ORIGIN, OAUTH)
            .header(header::REFERER, &signin)
            .form(&[
                ("username", email),
                ("password", password),
                ("csrf-token", csrf.as_str()),
            ])
            .send()
            .await?;
        let status = r.status();
        let pending = Pending {
            nofollow,
            csrf,
            verifier,
            hardware_id,
            email: email.to_string(),
        };
        if status.is_redirection() {
            self.finish(pending).await?;
            return Ok(LoginOutcome::LoggedIn);
        }
        let body = r.text().await.unwrap_or_default();
        let j: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        let two_factor = status.as_u16() == 412
            || (status.as_u16() == 202
                && ["tsv_state", "tsv_methods", "next_time_in_secs"]
                    .iter()
                    .any(|k| j.get(k).is_some()));
        if two_factor {
            *self.pending.lock().await = Some(pending);
            return Ok(LoginOutcome::OtpRequired {
                phone: j["phone"].as_str().unwrap_or("").to_string(),
                method: j["tsv_state"].as_str().unwrap_or("sms").to_string(),
            });
        }
        if matches!(status.as_u16(), 400 | 401 | 403) {
            bail!("{}", api_message(&j).unwrap_or("Wrong email or password".into()));
        }
        bail!(
            "Sign-in failed (HTTP {}) {}",
            status.as_u16(),
            api_message(&j).unwrap_or_default()
        );
    }

    pub async fn verify_otp(&self, code: &str) -> Result<()> {
        let pending = self
            .pending
            .lock()
            .await
            .take()
            .ok_or_else(|| anyhow!("No sign-in in progress, start again"))?;
        let signin = format!("{OAUTH}/oauth/v2/signin");
        let r = pending
            .nofollow
            .post(format!("{OAUTH}/oauth/v2/2fa/verify"))
            .header(header::ACCEPT, "*/*")
            .header(header::ORIGIN, OAUTH)
            .header(header::REFERER, &signin)
            .form(&[
                ("2fa_code", code),
                ("csrf-token", pending.csrf.as_str()),
                ("remember_me", "false"),
            ])
            .send()
            .await?;
        let status = r.status();
        let j: Value = r.json().await.unwrap_or(Value::Null);
        if status.as_u16() != 201 || j["status"] != "auth-completed" {
            // Keep the pending state so the user can retype the code.
            *self.pending.lock().await = Some(pending);
            bail!(
                "{}",
                api_message(&j).unwrap_or("The code was not accepted".into())
            );
        }
        self.finish(pending).await
    }

    async fn finish(&self, p: Pending) -> Result<()> {
        let r = p
            .nofollow
            .get(format!("{OAUTH}/oauth/v2/authorize"))
            .header(header::ACCEPT, "*/*")
            .header(header::REFERER, format!("{OAUTH}/oauth/v2/signin"))
            .send()
            .await?;
        let location = r
            .headers()
            .get(header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| anyhow!("Blink did not return an authorization code"))?;
        let code = url::Url::parse(location)?
            .query_pairs()
            .find(|(k, _)| k == "code")
            .map(|(_, v)| v.into_owned())
            .ok_or_else(|| anyhow!("Blink did not return an authorization code"))?;

        let r = self
            .http
            .post(format!("{OAUTH}/oauth/token"))
            .header(header::ACCEPT, "*/*")
            .form(&[
                ("app_brand", "blink"),
                ("client_id", "ios"),
                ("code", code.as_str()),
                ("code_verifier", p.verifier.as_str()),
                ("grant_type", "authorization_code"),
                ("hardware_id", p.hardware_id.as_str()),
                ("redirect_uri", REDIRECT_URI),
                ("scope", "client"),
            ])
            .send()
            .await?;
        if !r.status().is_success() {
            bail!("Token exchange failed (HTTP {})", r.status());
        }
        let tok: Value = r.json().await?;
        let access = tok["access_token"]
            .as_str()
            .ok_or_else(|| anyhow!("No access token in response"))?
            .to_string();

        let tier: Value = self
            .http
            .get(TIER_URL)
            .bearer_auth(&access)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let session = Session {
            hardware_id: p.hardware_id,
            access_token: access,
            refresh_token: tok["refresh_token"].as_str().unwrap_or("").to_string(),
            expires_at: now() + tok["expires_in"].as_f64().unwrap_or(3600.0),
            tier: tier["tier"]
                .as_str()
                .ok_or_else(|| anyhow!("No region in account info"))?
                .to_string(),
            account_id: tier["account_id"]
                .as_u64()
                .ok_or_else(|| anyhow!("No account id in account info"))?,
            email: Some(p.email),
        };
        self.save(&session);
        *self.session.lock().await = Some(session);
        Ok(())
    }

    /// Serialise the session into a passphrase-encrypted, portable file
    /// (PBKDF2-HMAC-SHA256 + AES-256-GCM). It carries the device id, so the new
    /// PC is seen by Blink as this same, already verified device.
    pub async fn export_session(&self, passphrase: &str) -> Result<Vec<u8>> {
        let guard = self.session.lock().await;
        let s = guard.as_ref().ok_or_else(|| anyhow!(NOT_LOGGED_IN))?;
        let mut data = serde_json::to_vec(s)?;
        let mut salt = [0u8; 16];
        let mut nonce = [0u8; 12];
        rand::thread_rng().fill_bytes(&mut salt);
        rand::thread_rng().fill_bytes(&mut nonce);
        export_key(passphrase, &salt)?
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(EXPORT_FORMAT.as_bytes()),
                &mut data,
            )
            .map_err(|_| anyhow!("Encryption failed"))?;
        let b64 = base64::engine::general_purpose::STANDARD;
        Ok(serde_json::to_vec_pretty(&json!({
            "format": EXPORT_FORMAT,
            "version": 1,
            "salt": b64.encode(salt),
            "nonce": b64.encode(nonce),
            "data": b64.encode(data),
        }))?)
    }

    /// Load a file produced by `export_session` and make it the current session.
    pub async fn import_session(&self, file: &[u8], passphrase: &str) -> Result<()> {
        let j: Value = serde_json::from_slice(file)
            .map_err(|_| anyhow!("This is not a Blink Viewer session file"))?;
        if j["format"] != EXPORT_FORMAT {
            bail!("This is not a Blink Viewer session file");
        }
        let b64 = base64::engine::general_purpose::STANDARD;
        let field = |k: &str| {
            b64.decode(j[k].as_str().unwrap_or(""))
                .map_err(|_| anyhow!("The session file is damaged"))
        };
        let salt = field("salt")?;
        let nonce: [u8; 12] = field("nonce")?
            .try_into()
            .map_err(|_| anyhow!("The session file is damaged"))?;
        let mut data = field("data")?;
        let plain = export_key(passphrase, &salt)?
            .open_in_place(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(EXPORT_FORMAT.as_bytes()),
                &mut data,
            )
            .map_err(|_| anyhow!("Wrong passphrase (or the file is damaged)"))?;
        let session: Session =
            serde_json::from_slice(plain).map_err(|_| anyhow!("The session file is damaged"))?;
        if uuid::Uuid::parse_str(&session.hardware_id).is_err() || session.refresh_token.is_empty() {
            bail!("The session file is incomplete");
        }
        let _ = std::fs::write(self.dir.join("device_id.txt"), &session.hardware_id);
        self.save(&session);
        *self.pending.lock().await = None;
        *self.session.lock().await = Some(session);
        Ok(())
    }

    pub async fn logout(&self) {
        *self.session.lock().await = None;
        *self.pending.lock().await = None;
        let _ = std::fs::remove_file(self.session_file());
    }

    // ------------------------------------------------------------- requests

    /// Returns (access token, base url), refreshing the token when needed.
    /// `rejected` is a token the server just answered 401 for.
    async fn auth(&self, rejected: Option<&str>) -> Result<(String, String)> {
        let mut guard = self.session.lock().await;
        let s = guard.as_mut().ok_or_else(|| anyhow!(NOT_LOGGED_IN))?;
        let stale = s.expires_at - now() < 120.0 || rejected == Some(s.access_token.as_str());
        if stale {
            let r = self
                .http
                .post(format!("{OAUTH}/oauth/token"))
                .header(header::ACCEPT, "*/*")
                .form(&[
                    ("grant_type", "refresh_token"),
                    ("refresh_token", s.refresh_token.as_str()),
                    ("client_id", "ios"),
                    ("scope", "client"),
                    ("hardware_id", s.hardware_id.as_str()),
                ])
                .send()
                .await
                .context("Could not reach Blink")?;
            let status = r.status();
            if status.is_client_error() {
                *guard = None;
                let _ = std::fs::remove_file(self.session_file());
                bail!(NOT_LOGGED_IN);
            }
            if !status.is_success() {
                bail!("Blink token refresh failed (HTTP {status})");
            }
            let tok: Value = r.json().await?;
            s.access_token = tok["access_token"]
                .as_str()
                .ok_or_else(|| anyhow!("No access token in response"))?
                .to_string();
            if let Some(rt) = tok["refresh_token"].as_str() {
                s.refresh_token = rt.to_string();
            }
            s.expires_at = now() + tok["expires_in"].as_f64().unwrap_or(3600.0);
            let snapshot = s.clone();
            self.save(&snapshot);
        }
        Ok((
            s.access_token.clone(),
            format!("https://rest-{}.immedia-semi.com", s.tier),
        ))
    }

    /// Authenticated request against the regional REST host. `path` starts with '/'.
    pub async fn send(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Response> {
        let mut rejected: Option<String> = None;
        loop {
            let (token, base) = self.auth(rejected.as_deref()).await?;
            let mut rb = self
                .http
                .request(method.clone(), format!("{base}{path}"))
                .bearer_auth(&token)
                .header(header::CONTENT_TYPE, "application/json");
            if let Some(b) = body {
                rb = rb.body(b.to_string());
            }
            let r = rb.send().await.context("Could not reach Blink")?;
            if r.status().as_u16() == 401 && rejected.is_none() {
                rejected = Some(token);
                continue;
            }
            return Ok(r);
        }
    }

    pub async fn json(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value> {
        let r = self.send(method, path, body).await?;
        let status = r.status();
        let text = r.text().await.unwrap_or_default();
        let j: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if !status.is_success() {
            bail!(
                "{}",
                api_message(&j).unwrap_or(format!("Blink returned HTTP {}", status.as_u16()))
            );
        }
        Ok(j)
    }

    /// Wait for an asynchronous sync-module command to complete.
    pub async fn wait_command(&self, network: u64, command: u64, max_secs: u32) -> Result<()> {
        for _ in 0..max_secs {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let j = self
                .json(Method::GET, &format!("/network/{network}/command/{command}"), None)
                .await?;
            if j["complete"].as_bool() == Some(true) {
                if j["status"].as_i64().unwrap_or(0) != 0 {
                    bail!("{}", j["status_msg"].as_str().unwrap_or("Command failed"));
                }
                return Ok(());
            }
        }
        bail!("The camera did not answer in time")
    }

    // ------------------------------------------------------------ endpoints

    pub async fn homescreen(&self) -> Result<Value> {
        let acct = self.account_id().await?;
        self.json(Method::GET, &format!("/api/v3/accounts/{acct}/homescreen"), None)
            .await
    }

    pub async fn media_page(&self, pagination_key: Option<&str>) -> Result<Value> {
        let acct = self.account_id().await?;
        let mut path =
            format!("/api/v4/accounts/{acct}/media?start_time=1970-01-01T00%3A00%3A00%2B0000");
        if let Some(k) = pagination_key {
            if !k.is_empty() && k.bytes().all(|b| b.is_ascii_alphanumeric()) {
                path.push_str("&pagination_key=");
                path.push_str(k);
            }
        }
        self.json(Method::POST, &path, None).await
    }

    pub async fn delete_media(&self, ids: &[u64]) -> Result<()> {
        let acct = self.account_id().await?;
        let j = self
            .json(
                Method::POST,
                &format!("/api/v4/accounts/{acct}/media/delete"),
                Some(&json!({ "media_list": ids })),
            )
            .await?;
        if j["success"].as_bool() == Some(false) {
            bail!("{}", api_message(&j).unwrap_or("Blink refused the deletion".into()));
        }
        Ok(())
    }

    fn device_path(acct: u64, kind: &str, network: u64, id: u64) -> Result<String> {
        Ok(match kind {
            "camera" => format!("/network/{network}/camera/{id}"),
            "owl" => format!("/api/v1/accounts/{acct}/networks/{network}/owls/{id}"),
            "doorbell" => format!("/api/v1/accounts/{acct}/networks/{network}/doorbells/{id}"),
            _ => bail!("Unknown device type {kind}"),
        })
    }

    /// Ask the camera for a fresh snapshot and wait until it is ready.
    pub async fn snapshot(&self, kind: &str, network: u64, id: u64) -> Result<()> {
        let acct = self.account_id().await?;
        let path = format!("{}/thumbnail", Self::device_path(acct, kind, network, id)?);
        let j = self.json(Method::POST, &path, None).await?;
        let cmd = j["id"].as_u64().or(j["command_id"].as_u64());
        match cmd {
            Some(c) => self.wait_command(network, c, 40).await,
            None => Ok(()),
        }
    }

    pub async fn liveview(&self, kind: &str, network: u64, id: u64) -> Result<Value> {
        let acct = self.account_id().await?;
        let path = match kind {
            "camera" => format!("/api/v6/accounts/{acct}/networks/{network}/cameras/{id}/liveview"),
            "owl" => format!("/api/v2/accounts/{acct}/networks/{network}/owls/{id}/liveview"),
            "doorbell" => {
                format!("/api/v2/accounts/{acct}/networks/{network}/doorbells/{id}/liveview")
            }
            _ => bail!("Unknown device type {kind}"),
        };
        self.json(
            Method::POST,
            &path,
            Some(&json!({ "intent": "liveview", "motion_event_start_time": null })),
        )
        .await
    }

    // -------------------------------------------------------- local storage
    // Clips kept on the USB drive of a Sync Module. The module is asked for its list
    // (the "manifest"), then for each clip to be uploaded before it can be fetched.

    fn local_base(acct: u64, network: u64, sync: u64) -> String {
        format!("/api/v1/accounts/{acct}/networks/{network}/sync_modules/{sync}/local_storage/manifest")
    }

    /// Returns `{ manifest_id, clips: [{ id, camera_name, created_at, size }] }`.
    pub async fn local_manifest(&self, network: u64, sync: u64) -> Result<Value> {
        let base = Self::local_base(self.account_id().await?, network, sync);
        let j = self.json(Method::POST, &format!("{base}/request"), None).await?;
        let request = id_text(&j["id"]).ok_or_else(|| anyhow!("The Sync Module did not accept the request"))?;
        for attempt in 0..10u64 {
            tokio::time::sleep(Duration::from_secs(1 + attempt.min(4))).await;
            let r = self.send(Method::GET, &format!("{base}/request/{request}"), None).await?;
            if r.status().is_success() {
                let j: Value = r.json().await.unwrap_or(Value::Null);
                if j["clips"].is_array() {
                    return Ok(j);
                }
            }
        }
        bail!("The Sync Module did not send its clip list in time. Is its USB drive plugged in?")
    }

    /// Have the Sync Module upload one clip, then download it.
    pub async fn local_clip(&self, network: u64, sync: u64, manifest: &str, clip: &str) -> Result<bytes::Bytes> {
        let base = Self::local_base(self.account_id().await?, network, sync);
        let path = format!("{base}/{manifest}/clip/request/{clip}");
        let j = self.json(Method::POST, &path, None).await?;
        if let Some(command) = j["id"].as_u64() {
            // The download below tells whether the upload worked.
            let _ = self.wait_command(network, command, 60).await;
        }
        for attempt in 0..6u64 {
            let r = self.send(Method::GET, &path, None).await?;
            if r.status().is_success() {
                let data = r.bytes().await?;
                if data.len() > 1024 {
                    return Ok(data);
                }
            }
            tokio::time::sleep(Duration::from_secs(2 + attempt * 2)).await;
        }
        bail!("The Sync Module did not send the clip")
    }

    pub async fn local_delete(&self, network: u64, sync: u64, manifest: &str, clip: &str) -> Result<()> {
        let base = Self::local_base(self.account_id().await?, network, sync);
        let r = self
            .send(Method::POST, &format!("{base}/{manifest}/clip/delete/{clip}"), None)
            .await?;
        if !r.status().is_success() {
            bail!("The Sync Module refused the deletion (HTTP {})", r.status().as_u16());
        }
        Ok(())
    }
}

/// An id that Blink sends as a number or as a string, as text made of letters and digits.
pub fn id_text(v: &Value) -> Option<String> {
    let s = match v {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        _ => return None,
    };
    (!s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')).then_some(s)
}

const EXPORT_FORMAT: &str = "blink-viewer-session";

fn export_key(passphrase: &str, salt: &[u8]) -> Result<aead::LessSafeKey> {
    let mut key = [0u8; 32];
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA256,
        std::num::NonZeroU32::new(300_000).unwrap(),
        salt,
        passphrase.as_bytes(),
        &mut key,
    );
    let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, &key)
        .map_err(|_| anyhow!("Could not set up encryption"))?;
    Ok(aead::LessSafeKey::new(unbound))
}

fn api_message(j: &Value) -> Option<String> {
    ["message", "error_description", "error"]
        .iter()
        .find_map(|k| j.get(k).and_then(|v| v.as_str()))
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

fn extract_csrf(html: &str) -> Result<String> {
    let at = html
        .find("id=\"oauth-args\"")
        .ok_or_else(|| anyhow!("oauth-args not found"))?;
    let rest = &html[at..];
    let start = rest.find('>').ok_or_else(|| anyhow!("malformed page"))? + 1;
    let end = rest.find("</script>").ok_or_else(|| anyhow!("malformed page"))?;
    let j: Value = serde_json::from_str(rest[start..end].trim())?;
    j["csrf-token"]
        .as_str()
        .map(|s| s.to_string())
        .ok_or_else(|| anyhow!("csrf token not found"))
}

fn load_session(file: &PathBuf) -> Option<Session> {
    let raw = std::fs::read(file).ok()?;
    // A plain JSON file is accepted too (it is re-saved encrypted at startup).
    let plain = if raw.first() == Some(&b'{') {
        raw
    } else {
        crate::dpapi::unprotect(&raw)?
    };
    serde_json::from_slice(&plain).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn session_export_import_round_trip() {
        let dir = std::env::temp_dir().join(format!("blink-viewer-test-{}", uuid::Uuid::new_v4()));
        let a = Blink::new(dir.join("a")).unwrap();
        assert!(a.export_session("correct horse").await.is_err(), "nothing to export when signed out");
        *a.session.lock().await = Some(Session {
            hardware_id: uuid::Uuid::new_v4().to_string().to_uppercase(),
            access_token: "access".into(),
            refresh_token: "refresh".into(),
            expires_at: 1.0,
            tier: "prsg".into(),
            account_id: 42,
            email: Some("someone@example.com".into()),
        });
        let file = a.export_session("correct horse").await.unwrap();
        assert!(!String::from_utf8_lossy(&file).contains("refresh"), "tokens must not be readable");

        let b = Blink::new(dir.join("b")).unwrap();
        assert!(b.import_session(&file, "wrong").await.is_err());
        assert!(b.status().await.is_none());
        assert!(b.import_session(b"{}", "correct horse").await.is_err());
        b.import_session(&file, "correct horse").await.unwrap();
        assert_eq!(b.account_id().await.unwrap(), 42);
        let (sa, sb) = (a.session.lock().await.clone().unwrap(), b.session.lock().await.clone().unwrap());
        assert_eq!(sa.hardware_id, sb.hardware_id);
        assert_eq!(sa.refresh_token, sb.refresh_token);

        // Survives a restart on the importing side (encrypted at rest).
        let c = Blink::new(dir.join("b")).unwrap();
        assert_eq!(c.status().await.as_deref(), Some("someone@example.com"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
