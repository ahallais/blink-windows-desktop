#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![allow(deprecated)]

mod blink;
mod dpapi;
mod live;
mod server;

use blink::{Blink, LoginOutcome};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use server::Media;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

struct App {
    blink: Arc<Blink>,
    media: Arc<Media>,
    port: u16,
    live: Mutex<Option<live::LiveSession>>,
    download_dir: Mutex<Option<PathBuf>>,
}

type CmdResult<T> = Result<T, String>;

fn err(e: anyhow::Error) -> String {
    e.to_string()
}

#[tauri::command]
async fn session_status(app: State<'_, App>) -> CmdResult<Value> {
    let email = app.blink.status().await;
    Ok(json!({
        "logged_in": email.is_some(),
        "email": email,
        "media_base": format!("http://127.0.0.1:{}/{}", app.port, app.media.token),
    }))
}

#[tauri::command]
async fn login(app: State<'_, App>, email: String, password: String) -> CmdResult<Value> {
    match app.blink.login(email.trim(), &password).await.map_err(err)? {
        LoginOutcome::LoggedIn => Ok(json!({ "otp": false })),
        LoginOutcome::OtpRequired { phone, method } => {
            Ok(json!({ "otp": true, "phone": phone, "method": method }))
        }
    }
}

#[tauri::command]
async fn verify_otp(app: State<'_, App>, code: String) -> CmdResult<()> {
    app.blink.verify_otp(code.trim()).await.map_err(err)
}

#[tauri::command]
async fn logout(app: State<'_, App>) -> CmdResult<()> {
    stop_live_inner(&app);
    app.blink.logout().await;
    app.media.clear();
    Ok(())
}

/// Delete every cached clip and thumbnail. Returns the number of bytes freed.
#[tauri::command]
fn clear_cache(app: State<'_, App>) -> u64 {
    app.media.clear()
}

const SESSION_EXT: &str = "blinksession";

#[tauri::command]
async fn export_session(handle: AppHandle, app: State<'_, App>, passphrase: String) -> CmdResult<Value> {
    if passphrase.chars().count() < 8 {
        return Err("Use a passphrase of at least 8 characters".into());
    }
    let blob = app.blink.export_session(&passphrase).await.map_err(err)?;
    let picked = handle
        .dialog()
        .file()
        .set_title("Export Blink session")
        .add_filter("Blink Viewer session", &[SESSION_EXT])
        .set_file_name(format!("blink-session.{SESSION_EXT}"))
        .blocking_save_file()
        .and_then(|f| f.into_path().ok());
    let Some(mut path) = picked else {
        return Ok(json!({ "cancelled": true }));
    };
    if path.extension().is_none() {
        path.set_extension(SESSION_EXT);
    }
    std::fs::write(&path, blob).map_err(|e| format!("Cannot write {}: {e}", path.display()))?;
    Ok(json!({ "cancelled": false, "path": path.to_string_lossy() }))
}

#[tauri::command]
async fn import_session(handle: AppHandle, app: State<'_, App>, passphrase: String) -> CmdResult<Value> {
    let picked = handle
        .dialog()
        .file()
        .set_title("Import Blink session")
        .add_filter("Blink Viewer session", &[SESSION_EXT])
        .blocking_pick_file()
        .and_then(|f| f.into_path().ok());
    let Some(path) = picked else {
        return Ok(json!({ "cancelled": true }));
    };
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() > 1024 * 1024 {
        return Err("This is not a Blink Viewer session file".into());
    }
    let file = std::fs::read(&path).map_err(|e| e.to_string())?;
    stop_live_inner(&app);
    app.blink.import_session(&file, &passphrase).await.map_err(err)?;
    Ok(json!({ "cancelled": false }))
}

#[derive(Serialize)]
struct Device {
    id: u64,
    kind: &'static str,
    name: String,
    model: String,
    serial: String,
    network_id: u64,
    network_name: String,
    status: String,
    battery: Option<String>,
    armed: bool,
    temperature_f: Option<f64>,
    wifi: Option<i64>,
    thumbnail: Option<String>,
}

fn thumbnail_path(acct: u64, network: u64, model: &str, id: u64, v: &Value) -> Option<String> {
    if let Some(ts) = v.as_u64() {
        return Some(format!(
            "/api/v3/media/accounts/{acct}/networks/{network}/{model}/{id}/thumbnail/thumbnail.jpg?ts={ts}&ext="
        ));
    }
    let s = v.as_str()?;
    if s.is_empty() {
        None
    } else if s.contains('?') {
        Some(s.to_string())
    } else {
        Some(format!("{s}.jpg"))
    }
}

#[tauri::command]
async fn get_home(app: State<'_, App>) -> CmdResult<Value> {
    let acct = app.blink.account_id().await.map_err(err)?;
    let home = app.blink.homescreen().await.map_err(err)?;
    let networks: Vec<(u64, String, bool)> = home["networks"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|n| {
                    (
                        n["id"].as_u64().unwrap_or(0),
                        n["name"].as_str().unwrap_or("").to_string(),
                        n["armed"].as_bool().unwrap_or(false),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let mut devices = Vec::new();
    for (key, kind) in [("cameras", "camera"), ("owls", "owl"), ("doorbells", "doorbell")] {
        for d in home[key].as_array().into_iter().flatten() {
            let id = d["id"].as_u64().unwrap_or(0);
            let network_id = d["network_id"].as_u64().unwrap_or(0);
            let model = d["type"].as_str().unwrap_or(kind).to_string();
            devices.push(Device {
                id,
                kind,
                name: d["name"].as_str().unwrap_or("Camera").to_string(),
                serial: d["serial"].as_str().unwrap_or("").to_string(),
                network_id,
                network_name: networks
                    .iter()
                    .find(|n| n.0 == network_id)
                    .map(|n| n.1.clone())
                    .unwrap_or_default(),
                status: d["status"].as_str().unwrap_or("").to_string(),
                battery: d["battery"].as_str().map(|s| s.to_string()),
                armed: d["enabled"].as_bool().unwrap_or(false),
                temperature_f: d["signals"]["temp"].as_f64(),
                wifi: d["signals"]["wifi"].as_i64(),
                thumbnail: thumbnail_path(acct, network_id, &model, id, &d["thumbnail"]),
                model,
            });
        }
    }
    Ok(json!({
        "devices": devices,
        "networks": networks.iter().map(|n| json!({"id": n.0, "name": n.1, "armed": n.2})).collect::<Vec<_>>(),
    }))
}

#[tauri::command]
async fn refresh_snapshot(app: State<'_, App>, kind: String, network: u64, id: u64) -> CmdResult<()> {
    app.blink.snapshot(&kind, network, id).await.map_err(err)
}

/// Keep only the path of a Blink media URL (the local proxy re-adds the regional host).
fn media_path(v: &Value) -> Option<String> {
    let s = v.as_str()?;
    if s.starts_with('/') {
        return Some(s.to_string());
    }
    let u = url::Url::parse(s).ok()?;
    if !u.host_str()?.ends_with(".immedia-semi.com") {
        return None;
    }
    Some(match u.query() {
        Some(q) => format!("{}?{}", u.path(), q),
        None => u.path().to_string(),
    })
}

#[tauri::command]
async fn list_clips(app: State<'_, App>, pagination_key: Option<String>) -> CmdResult<Value> {
    let page = app
        .blink
        .media_page(pagination_key.as_deref())
        .await
        .map_err(err)?;
    let mut clips = Vec::new();
    for m in page["media"].as_array().into_iter().flatten() {
        if m["deleted"].as_bool() == Some(true) {
            continue;
        }
        let Some(media) = media_path(&m["media"]) else {
            continue;
        };
        // Ids exceed JavaScript's safe integer range, so they travel as strings.
        clips.push(json!({
            "id": m["id"].as_u64().map(|v| v.to_string()),
            "created_at": m["created_at"],
            "device_id": m["device_id"],
            "device_name": m["device_name"],
            "source": m["source"],
            "watched": m["watched"],
            "seconds": m["clip_length"],
            "thumbnail": media_path(&m["thumbnail"]),
            "media": media,
        }));
    }
    let next = match &page["pagination_key"] {
        Value::Number(n) => Some(n.to_string()),
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        _ => None,
    };
    Ok(json!({ "clips": clips, "next": next }))
}

#[derive(Deserialize)]
struct DownloadItem {
    media: String,
    name: String,
}

fn safe_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '-',
            c if c.is_control() => '-',
            c => c,
        })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').to_string();
    if cleaned.is_empty() {
        "clip".into()
    } else {
        cleaned
    }
}

fn unique_path(dir: &Path, stem: &str) -> PathBuf {
    let mut p = dir.join(format!("{stem}.mp4"));
    let mut n = 2;
    while p.exists() {
        p = dir.join(format!("{stem} ({n}).mp4"));
        n += 1;
    }
    p
}

#[tauri::command]
async fn download_clips(
    handle: AppHandle,
    app: State<'_, App>,
    items: Vec<DownloadItem>,
    choose_folder: bool,
) -> CmdResult<Value> {
    let remembered = app.download_dir.lock().unwrap().clone();
    // Default: Downloads\Blink Clips. The folder picker is only shown on request.
    let default_dir = handle.path().download_dir().ok().map(|d| d.join("Blink Clips"));
    let dir = match (choose_folder, remembered.or(default_dir)) {
        (false, Some(d)) => d,
        (_, start) => {
            let mut dialog = handle.dialog().file().set_title("Save clips to…");
            if let Some(s) = start.filter(|s| s.is_dir()) {
                dialog = dialog.set_directory(s);
            }
            match dialog.blocking_pick_folder().and_then(|f| f.into_path().ok()) {
                Some(d) => d,
                None => return Ok(json!({ "cancelled": true })),
            }
        }
    };
    std::fs::create_dir_all(&dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    *app.download_dir.lock().unwrap() = Some(dir.clone());

    let total = items.len();
    let mut saved = 0usize;
    let mut failed: Vec<String> = Vec::new();
    for (i, item) in items.iter().enumerate() {
        match app.media.fetch(&item.media, true).await {
            Ok((_, data)) => {
                let path = unique_path(&dir, &safe_file_name(&item.name));
                match std::fs::write(&path, &data) {
                    Ok(()) => saved += 1,
                    Err(e) => failed.push(format!("{}: {e}", item.name)),
                }
            }
            Err(e) => failed.push(format!("{}: {e}", item.name)),
        }
        let _ = handle.emit("download-progress", json!({ "done": i + 1, "total": total }));
    }
    Ok(json!({
        "cancelled": false,
        "dir": dir.to_string_lossy(),
        "saved": saved,
        "failed": failed,
    }))
}

#[tauri::command]
fn open_folder(path: String) -> CmdResult<()> {
    let p = PathBuf::from(&path);
    if !p.is_dir() {
        return Err("Folder not found".into());
    }
    std::process::Command::new("explorer.exe")
        .arg(p)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
struct DeleteItem {
    id: String,
    media: String,
    thumbnail: Option<String>,
}

#[tauri::command]
async fn delete_clips(app: State<'_, App>, items: Vec<DeleteItem>) -> CmdResult<()> {
    let ids: Vec<u64> = items
        .iter()
        .map(|i| i.id.parse::<u64>().map_err(|_| format!("Bad clip id {}", i.id)))
        .collect::<Result<_, _>>()?;
    for chunk in ids.chunks(100) {
        app.blink.delete_media(chunk).await.map_err(err)?;
    }
    for i in &items {
        app.media.forget(&i.media).await;
        if let Some(t) = &i.thumbnail {
            app.media.forget(t).await;
        }
    }
    Ok(())
}

fn stop_live_inner(app: &App) {
    if let Some(s) = app.live.lock().unwrap().take() {
        s.task.abort();
        app.media.lives.lock().unwrap().remove(&s.sid);
    }
}

#[tauri::command]
async fn start_live(
    handle: AppHandle,
    app: State<'_, App>,
    kind: String,
    network: u64,
    id: u64,
    serial: String,
) -> CmdResult<String> {
    stop_live_inner(&app);
    let session = live::start(
        handle,
        app.blink.clone(),
        app.media.clone(),
        kind,
        network,
        id,
        serial,
    )
    .await
    .map_err(err)?;
    let sid = session.sid.clone();
    *app.live.lock().unwrap() = Some(session);
    Ok(sid)
}

#[tauri::command]
fn stop_live(app: State<'_, App>) {
    stop_live_inner(&app);
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            let blink = Blink::new(dir)?;
            let media = Media::new(blink.clone(), app.path().app_cache_dir()?.join("media"));
            let port = server::start(media.clone())?;
            app.manage(App {
                blink,
                media,
                port,
                live: Mutex::new(None),
                download_dir: Mutex::new(None),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            session_status,
            login,
            verify_otp,
            logout,
            clear_cache,
            export_session,
            import_session,
            get_home,
            refresh_snapshot,
            list_clips,
            download_clips,
            open_folder,
            delete_clips,
            start_live,
            stop_live,
        ])
        .run(tauri::generate_context!())
        .expect("error while running the application");
}
