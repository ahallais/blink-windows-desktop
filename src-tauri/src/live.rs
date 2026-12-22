//! Live view: Blink's "immis" relay protocol (TLS socket carrying framed MPEG-TS).
//! Wire format follows blinkpy's livestream implementation.

use crate::{blink::Blink, server::Media};
use anyhow::{anyhow, bail, Context, Result};
use bytes::Bytes;
use reqwest::Method;
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{ring, verify_tls12_signature, verify_tls13_signature, CryptoProvider},
    pki_types::{CertificateDer, ServerName, UnixTime},
    ClientConfig, DigitallySignedStruct, SignatureScheme,
};
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tauri::{AppHandle, Emitter};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::mpsc,
};
use tokio_rustls::TlsConnector;

/// The relay is addressed by bare IP and presents a certificate that cannot be matched to
/// it, so (like the reference implementations) the certificate chain is not validated.
/// The stream is still encrypted and the session is authorised by a one-time token.
#[derive(Debug)]
struct AcceptAnyCert(Arc<CryptoProvider>);

impl ServerCertVerifier for AcceptAnyCert {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

fn padded_field(out: &mut Vec<u8>, value: &str, len: usize) {
    let mut bytes = value.as_bytes().to_vec();
    bytes.resize(len, 0);
    out.extend_from_slice(&(len as u32).to_be_bytes());
    out.extend_from_slice(&bytes);
}

fn auth_header(server: &url::Url, serial: &str, token: &str) -> Vec<u8> {
    let client_id: u32 = server
        .query_pairs()
        .find(|(k, _)| k == "client_id")
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(0);
    let conn_id = server
        .path()
        .rsplit('/')
        .next()
        .unwrap_or("")
        .split("__")
        .next()
        .unwrap_or("");
    let mut h = vec![0x00, 0x00, 0x00, 0x28];
    padded_field(&mut h, serial, 16);
    h.extend_from_slice(&client_id.to_be_bytes());
    h.extend_from_slice(&[0x01, 0x08]);
    padded_field(&mut h, token, 64);
    padded_field(&mut h, conn_id, 16);
    h.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
    h
}

pub struct LiveSession {
    pub sid: String,
    pub task: tauri::async_runtime::JoinHandle<()>,
}

pub async fn start(
    app: AppHandle,
    blink: Arc<Blink>,
    media: Arc<Media>,
    kind: String,
    network: u64,
    id: u64,
    serial: String,
) -> Result<LiveSession> {
    let j = blink.liveview(&kind, network, id).await?;
    let server = j["server"]
        .as_str()
        .ok_or_else(|| anyhow!("{}", j["message"].as_str().unwrap_or("Live view is not available")))?;
    let server = url::Url::parse(server)?;
    if server.scheme() != "immis" {
        bail!("Unsupported live stream type ({})", server.scheme());
    }
    let host = server.host_str().ok_or_else(|| anyhow!("No relay host"))?.to_string();
    let port = server.port().unwrap_or(443);
    let command = j["command_id"].as_u64();
    let poll_secs = j["polling_interval"].as_u64().unwrap_or(15).clamp(2, 60);
    let token = j["liveview_token"].as_str().unwrap_or("").to_string();

    let provider = Arc::new(ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptAnyCert(provider)))
        .with_no_client_auth();
    let tcp = tokio::time::timeout(Duration::from_secs(15), TcpStream::connect((host.as_str(), port)))
        .await
        .context("Live relay timed out")??;
    tcp.set_nodelay(true).ok();
    let name = ServerName::try_from(host.clone())?;
    let mut tls = TlsConnector::from(Arc::new(config)).connect(name, tcp).await?;
    tls.write_all(&auth_header(&server, &serial, &token)).await?;
    tls.flush().await?;

    let sid = uuid::Uuid::new_v4().simple().to_string();
    let (tx, rx) = mpsc::channel::<Bytes>(1024);
    media.lives.lock().unwrap().insert(sid.clone(), rx);

    let sid_task = sid.clone();
    let task = tauri::async_runtime::spawn(async move {
        let (mut rd, mut wr) = tokio::io::split(tls);

        let reader = async {
            let mut head = [0u8; 9];
            loop {
                if rd.read_exact(&mut head).await.is_err() {
                    return "The live stream ended".to_string();
                }
                let len = u32::from_be_bytes([head[5], head[6], head[7], head[8]]) as usize;
                if len > 8 * 1024 * 1024 {
                    return "Unexpected data from the live relay".to_string();
                }
                let mut payload = vec![0u8; len];
                if rd.read_exact(&mut payload).await.is_err() {
                    return "The live stream ended".to_string();
                }
                // msgtype 0 = MPEG-TS media; everything else is signalling we do not need.
                if head[0] == 0x00 && payload.first() == Some(&0x47) {
                    if tx.send(Bytes::from(payload)).await.is_err() {
                        return String::new(); // viewer closed
                    }
                }
            }
        };

        let writer = async {
            let mut latency = vec![0x12, 0x00, 0x00, 0x03, 0xe8, 0x00, 0x00, 0x00, 0x18];
            latency.extend_from_slice(&[0u8; 24]);
            let mut tick = tokio::time::interval(Duration::from_secs(1));
            let mut n: u32 = 0;
            let mut seq: u32 = 0;
            loop {
                tick.tick().await;
                if n % 10 == 0 {
                    seq += 1;
                    let mut keepalive = vec![0x0A];
                    keepalive.extend_from_slice(&seq.to_be_bytes());
                    keepalive.extend_from_slice(&[0, 0, 0, 0]);
                    if wr.write_all(&keepalive).await.is_err() {
                        break;
                    }
                }
                n += 1;
                if wr.write_all(&latency).await.is_err() || wr.flush().await.is_err() {
                    break;
                }
            }
            "Connection to the live relay was lost".to_string()
        };

        let poller = async {
            let Some(command) = command else {
                return std::future::pending::<String>().await;
            };
            loop {
                tokio::time::sleep(Duration::from_secs(poll_secs)).await;
                let Ok(j) = blink
                    .json(Method::GET, &format!("/network/{network}/command/{command}"), None)
                    .await
                else {
                    continue;
                };
                if j["complete"].as_bool() == Some(true) {
                    return live_end_reason(&j);
                }
            }
        };

        let reason = tokio::select! {
            r = reader => r,
            r = writer => r,
            r = poller => r,
        };
        media.lives.lock().unwrap().remove(&sid_task);
        let _ = app.emit("live-ended", serde_json::json!({ "sid": sid_task, "reason": reason }));
    });

    Ok(LiveSession { sid, task })
}

fn live_end_reason(j: &Value) -> String {
    match j["status_msg"].as_str() {
        Some(m) if j["status"].as_i64().unwrap_or(0) != 0 => m.to_string(),
        _ => "The live session ended".to_string(),
    }
}
