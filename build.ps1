# Builds Blink Viewer. Output: BlinkViewer.exe and WebView2Loader.dll next to this script.
# Requires: Rust (GNU toolchain) and WinLibs MinGW, both installed per-user:
#   rustup-init -y --default-host x86_64-pc-windows-gnu
#   winget install BrechtSanders.WinLibs.POSIX.UCRT
$ErrorActionPreference = 'Stop'
$mingw = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Directory -Filter 'BrechtSanders.WinLibs*' |
    ForEach-Object { Join-Path $_.FullName 'mingw64\bin' } | Where-Object { Test-Path $_ } | Select-Object -First 1
$env:Path = "$env:USERPROFILE\.cargo\bin;$mingw;$env:Path"
# Keep the user profile path out of the executable.
$env:CARGO_ENCODED_RUSTFLAGS = "--remap-path-prefix=$env:USERPROFILE=C:\build"
Push-Location "$PSScriptRoot\src-tauri"
try {
    cargo build --release
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    Copy-Item 'target\release\blink-viewer.exe' "$PSScriptRoot\BlinkViewer.exe" -Force
    # The executable needs this DLL in the same folder.
    Copy-Item 'target\release\WebView2Loader.dll' $PSScriptRoot -Force
    Write-Host "Built $PSScriptRoot\BlinkViewer.exe"
} finally {
    Pop-Location
}
