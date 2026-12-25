//! Loopback HTTP server that lets the webview load authenticated Blink media:
//! thumbnails, clips (with Range support for seeking) and the live MPEG-TS stream.
//! Every URL carries a random per-run token so other local programs cannot use it.

use crate::blink::Blink;
use anyhow::{bail, Result};
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use bytes::Bytes;
use reqwest::Method;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    io::Write,
    path::{Path as FsPath, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::SystemTime,
};
use tokio::sync::mpsc;
use tokio_stream::{wrappers::ReceiverStream, StreamExt};

const CACHE_ENTRIES: usize = 16;
const CACHE_MAX_ITEM: usize = 48 * 1024 * 1024;
/// Size limit of the on-disk cache; the least recently used files go first.
const DISK_CACHE_MAX: u64 = 2 * 1024 * 1024 * 1024;

pub struct Media {
    pub blink: Arc<Blink>,
    pub token: String,
    pub lives: Mutex<HashMap<String, mpsc::Receiver<Bytes>>>,
    cache: Mutex<VecDeque<(String, String, Bytes)>>,
    dir: PathBuf,
    disk_used: AtomicU64,
}

impl Media {
    pub fn new(blink: Arc<Blink>, dir: PathBuf) -> Arc<Self> {
        std::fs::create_dir_all(&dir).ok();
        let disk_used = AtomicU64::new(prune(&dir, DISK_CACHE_MAX, true));
        Arc::new(Self {
            blink,
            token: uuid::Uuid::new_v4().simple().to_string(),
            lives: Mutex::new(HashMap::new()),
            cache: Mutex::new(VecDeque::new()),
            dir,
            disk_used,
        })
    }

    /// Cache file of a media path. The account id is part of the key, so one
    /// account never reads what another one stored.
    fn disk_file(&self, account: u64, path: &str) -> PathBuf {
        let hash = Sha256::digest(format!("{account}\n{path}").as_bytes());
        self.dir.join(hash.iter().map(|b| format!("{b:02x}")).collect::<String>())
    }

    fn remember(&self, path: &str, ctype: &str, data: &Bytes) {
        if ctype.starts_with("video/") && data.len() <= CACHE_MAX_ITEM {
            let mut cache = self.cache.lock().unwrap();
            if cache.len() >= CACHE_ENTRIES {
                cache.pop_front();
            }
            cache.push_back((path.to_string(), ctype.to_string(), data.clone()));
        }
    }

    /// Download a media file from Blink. Clips are kept in a small memory cache so that
    /// playing, seeking and then saving the same clip only downloads it once.
    ///
    /// `keep` marks media that never changes (a recorded clip and its thumbnail): it is
    /// also stored on disk and served from there on later runs, without asking Blink.
    pub async fn fetch(&self, path: &str, keep: bool) -> Result<(String, Bytes)> {
        if !path.starts_with('/') || path.starts_with("//") {
            bail!("Invalid media path");
        }
        // A clip on a Sync Module is `/local/<network>/<module>/<clip>?m=<manifest>`. The
        // manifest id changes each time the list is read, so it is not part of the key.
        let local = local_ref(path);
        let path = if local.is_some() { path.split('?').next().unwrap_or(path) } else { path };
        if let Some(hit) = self
            .cache
            .lock()
            .unwrap()
            .iter()
            .find(|(p, _, _)| p == path)
        {
            return Ok((hit.1.clone(), hit.2.clone()));
        }
        let file = if keep {
            let account = self.blink.account_id().await?;
            Some(self.disk_file(account, path))
        } else {
            None
        };
        if let Some(f) = file.clone() {
            let hit = tokio::task::spawn_blocking(move || read_entry(&f)).await;
            if let Ok(Some((ctype, data))) = hit {
                self.remember(path, &ctype, &data);
                return Ok((ctype, data));
            }
        }
        let (ctype, data) = if let Some(l) = local {
            let data = self.blink.local_clip(l.network, l.sync, &l.manifest, &l.clip).await?;
            ("video/mp4".to_string(), data)
        } else {
            if path.starts_with("/local/") {
                bail!("Invalid media path");
            }
            let r = self.blink.send(Method::GET, path, None).await?;
            if !r.status().is_success() {
                bail!("Blink returned HTTP {}", r.status().as_u16());
            }
            let ctype = r
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_string();
            (ctype, r.bytes().await?)
        };
        self.remember(path, &ctype, &data);
        let storable = (ctype.starts_with("video/") || ctype.starts_with("image/"))
            && !ctype.contains('\n')
            && !data.is_empty();
        if let (Some(f), true) = (file, storable) {
            let (ctype, data, dir) = (ctype.clone(), data.clone(), self.dir.clone());
            let written = tokio::task::spawn_blocking(move || write_entry(&f, &ctype, &data)).await;
            if let Ok(Ok(n)) = written {
                if self.disk_used.fetch_add(n, Ordering::Relaxed) + n > DISK_CACHE_MAX {
                    let left =
                        tokio::task::spawn_blocking(move || prune(&dir, DISK_CACHE_MAX / 10 * 8, false))
                            .await;
                    if let Ok(left) = left {
                        self.disk_used.store(left, Ordering::Relaxed);
                    }
                }
            }
        }
        Ok((ctype, data))
    }

    /// Drop a media file from the caches (it was deleted from the account).
    pub async fn forget(&self, path: &str) {
        let path = if path.starts_with("/local/") { path.split('?').next().unwrap_or(path) } else { path };
        self.cache.lock().unwrap().retain(|(p, _, _)| p != path);
        if let Ok(account) = self.blink.account_id().await {
            let file = self.disk_file(account, path);
            if let Ok(meta) = std::fs::metadata(&file) {
                if std::fs::remove_file(&file).is_ok() {
                    let _ = self.disk_used.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |u| {
                        Some(u.saturating_sub(meta.len()))
                    });
                }
            }
        }
    }

    /// Empty both caches (sign-out, "Clear cache"). Returns the disk space freed.
    pub fn clear(&self) -> u64 {
        self.cache.lock().unwrap().clear();
        for e in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let _ = std::fs::remove_file(e.path());
        }
        self.disk_used.swap(0, Ordering::Relaxed)
    }
}

pub struct LocalRef {
    pub network: u64,
    pub sync: u64,
    pub clip: String,
    pub manifest: String,
}

/// Parse `/local/<network>/<module>/<clip>?m=<manifest>`.
pub fn local_ref(path: &str) -> Option<LocalRef> {
    let (head, manifest) = path.strip_prefix("/local/")?.split_once("?m=")?;
    let mut parts = head.split('/');
    let network = parts.next()?.parse().ok()?;
    let sync = parts.next()?.parse().ok()?;
    let clip = parts.next()?;
    let plain = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    (parts.next().is_none() && plain(clip) && plain(manifest)).then(|| LocalRef {
        network,
        sync,
        clip: clip.to_string(),
        manifest: manifest.to_string(),
    })
}

/// A cache file is the content type, a line feed, then the media bytes.
fn read_entry(file: &FsPath) -> Option<(String, Bytes)> {
    let raw = std::fs::read(file).ok()?;
    let nl = raw.iter().take(128).position(|&b| b == b'\n')?;
    let ctype = std::str::from_utf8(&raw[..nl]).ok()?.to_string();
    // Mark it as recently used, so that pruning removes it last.
    if let Ok(f) = std::fs::File::options().write(true).open(file) {
        let _ = f.set_modified(SystemTime::now());
    }
    Some((ctype, Bytes::from(raw).slice(nl + 1..)))
}

fn write_entry(file: &FsPath, ctype: &str, data: &[u8]) -> std::io::Result<u64> {
    // Written under a temporary name first: a crash never leaves half a clip behind.
    let tmp = file.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    let done = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(ctype.as_bytes())?;
        f.write_all(b"\n")?;
        f.write_all(data)?;
        drop(f);
        std::fs::rename(&tmp, file)
    })();
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    done.map(|()| (ctype.len() + 1 + data.len()) as u64)
}

/// Delete the least recently used cache files until at most `target` bytes are left.
/// Returns the size that remains. At startup, leftover temporary files go too.
fn prune(dir: &FsPath, target: u64, startup: bool) -> u64 {
    let mut files: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(meta) = e.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let path = e.path();
        if path.extension().is_some_and(|x| x == "tmp") {
            if startup {
                let _ = std::fs::remove_file(&path);
            }
            continue;
        }
        files.push((meta.modified().unwrap_or(SystemTime::UNIX_EPOCH), meta.len(), path));
    }
    files.sort();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    for (_, len, path) in &files {
        if total <= target {
            break;
        }
        if std::fs::remove_file(path).is_ok() {
            total -= len;
        }
    }
    total
}

#[derive(Deserialize)]
struct MediaQuery {
    p: String,
    /// Present when the media never changes and may be kept on disk.
    k: Option<String>,
}

fn parse_range(h: &HeaderMap, len: usize) -> Option<(usize, usize)> {
    let v = h.get(header::RANGE)?.to_str().ok()?.strip_prefix("bytes=")?;
    let (a, b) = v.split_once('-')?;
    if len == 0 {
        return None;
    }
    let (start, end) = if a.is_empty() {
        let n: usize = b.parse().ok()?;
        (len.saturating_sub(n), len - 1)
    } else {
        let start: usize = a.parse().ok()?;
        let end = if b.is_empty() {
            len - 1
        } else {
            b.parse::<usize>().ok()?.min(len - 1)
        };
        (start, end)
    };
    (start <= end && start < len).then_some((start, end))
}

async fn media(
    State(m): State<Arc<Media>>,
    Path(token): Path<String>,
    Query(q): Query<MediaQuery>,
    headers: HeaderMap,
) -> Response {
    if token != m.token {
        return StatusCode::FORBIDDEN.into_response();
    }
    let (ctype, data) = match m.fetch(&q.p, q.k.is_some()).await {
        Ok(v) => v,
        Err(e) => return (StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
    };
    let len = data.len();
    let mut out = HeaderMap::new();
    out.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&ctype).unwrap_or(HeaderValue::from_static("application/octet-stream")),
    );
    out.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=86400"));
    out.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    match parse_range(&headers, len) {
        Some((start, end)) => {
            if let Ok(v) = HeaderValue::from_str(&format!("bytes {start}-{end}/{len}")) {
                out.insert(header::CONTENT_RANGE, v);
            }
            (StatusCode::PARTIAL_CONTENT, out, Body::from(data.slice(start..=end))).into_response()
        }
        None => (StatusCode::OK, out, Body::from(data)).into_response(),
    }
}

async fn live(State(m): State<Arc<Media>>, Path((token, sid)): Path<(String, String)>) -> Response {
    if token != m.token {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(rx) = m.lives.lock().unwrap().remove(&sid) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let stream = ReceiverStream::new(rx).map(Ok::<_, std::convert::Infallible>);
    let mut out = HeaderMap::new();
    out.insert(header::CONTENT_TYPE, HeaderValue::from_static("video/mp2t"));
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    out.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    (StatusCode::OK, out, Body::from_stream(stream)).into_response()
}

/// Bind on a random loopback port and serve in the background. Returns the port.
pub fn start(media: Arc<Media>) -> Result<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let app = Router::new()
        .route("/{token}/media", get(self::media))
        .route("/{token}/live/{sid}", get(live))
        .with_state(media);
    tauri::async_runtime::spawn(async move {
        match tokio::net::TcpListener::from_std(listener) {
            Ok(l) => {
                let _ = axum::serve(l, app).await;
            }
            Err(e) => eprintln!("media server failed: {e}"),
        }
    });
    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_clip_paths() {
        let l = local_ref("/local/12/34/5678?m=9012").unwrap();
        assert_eq!((l.network, l.sync, l.clip.as_str(), l.manifest.as_str()), (12, 34, "5678", "9012"));
        assert!(local_ref("/local/12/34/5678").is_none());
        assert!(local_ref("/local/12/34/56/78?m=1").is_none());
        assert!(local_ref("/local/12/34/../x?m=1").is_none());
        assert!(local_ref("/local/12/34/5?m=1/../2").is_none());
        assert!(local_ref("/api/v1/x?m=1").is_none());
    }

    #[test]
    fn disk_cache_round_trip_and_prune() {
        let dir = std::env::temp_dir().join(format!("blink-viewer-cache-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b) = (dir.join("a"), dir.join("b"));
        assert!(read_entry(&a).is_none());
        let n = write_entry(&a, "video/mp4", &[7u8; 1000]).unwrap();
        assert_eq!(n, 1010);
        std::thread::sleep(std::time::Duration::from_millis(30));
        write_entry(&b, "image/jpeg", b"\nraw\nbytes").unwrap();
        let (ctype, data) = read_entry(&b).unwrap();
        assert_eq!((ctype.as_str(), &data[..]), ("image/jpeg", &b"\nraw\nbytes"[..]));
        std::fs::write(dir.join("x.tmp"), b"left over").unwrap();

        // Nothing to remove while under the limit, except the temporary file at startup.
        assert_eq!(prune(&dir, 5000, true), 1010 + 21);
        assert!(!dir.join("x.tmp").exists());
        // Reading "a" makes it the most recently used one, so "b" is evicted first.
        std::thread::sleep(std::time::Duration::from_millis(30));
        assert_eq!(read_entry(&a).unwrap().1.len(), 1000);
        assert_eq!(prune(&dir, 1010, false), 1010);
        assert!(a.exists() && !b.exists());
        let _ = std::fs::remove_dir_all(dir);
    }
}
