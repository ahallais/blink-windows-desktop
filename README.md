# Blink Viewer for Windows

A lightweight unofficial Windows client for Blink cameras: about 6 MB, no installer, built with
Tauri 2, Rust and a plain HTML/JS interface.

> Not affiliated with or endorsed by Blink or Amazon. It uses an undocumented API that can change at
> any time; endpoints follow the blinkpy project. Use it at your own risk.

## Features

- Sign in with email, password and SMS code. The session is stored encrypted (Windows DPAPI) in
  `%APPDATA%\com.leon.blinkviewer`; the password is never stored.
- Cameras with preview, new snapshot and live view
- Clips: list, filter by camera, play, save, delete; right-click a clip to save it
- Clips from Blink's cloud or from the USB drive of a Sync Module (the menu next to "Clips" appears
  when the account has one)
- Clips that follow each other within a chosen delay (10 seconds to 10 minutes) are framed together
  as one event seen by several cameras
- A calendar in the side column marks the days with clips; a click goes to that day
- Timeline: every clip on a ribbon per day, one lane per camera, with a preview on hover; the clips
  between two movable markers play one after the other. The coloured camera keys hide and show
  cameras, the ribbons zoom, the days sort either way and the bar under the player resizes it
- Settings: the folder clips are saved to (default `Downloads\Blink Clips`) and its layout: one
  folder, per camera, per day, or like a Sync Module backup (`blink_backup\YY-MM\DD-HH-MM-SS_Camera_id.mp4`, UTC)
- Session export and import, protected by a passphrase

## Install

Download the `.zip` from the **Releases** page, extract it, and run `BlinkViewer.exe`. Keep
`WebView2Loader.dll` in the same folder: the app does not start without it. It is not code-signed, so Windows SmartScreen
may warn the first time. It needs the WebView2 runtime, which ships with Windows 11.

## Build

On Windows, with Rust (`x86_64-pc-windows-gnu`) and WinLibs MinGW (see the header of `build.ps1`):

```powershell
powershell -ExecutionPolicy Bypass -File build.ps1
```

On any machine with Docker:

```sh
docker build --target exe --output . .     # produces BlinkViewer.exe and WebView2Loader.dll
docker build --target test .               # runs the tests under Wine
```

## Layout

- `src-tauri/src/blink.rs`  – login, token refresh, REST calls
- `src-tauri/src/live.rs`   – live view relay protocol ("immis", MPEG-TS over TLS)
- `src-tauri/src/server.rs` – loopback media proxy used by the webview (thumbnails, clips, live)
- `src-tauri/src/main.rs`   – Tauri commands
- `ui/`                     – interface (`vendor/mpegts.js` plays the live stream)
