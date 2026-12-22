# Builds the Windows executable on any machine with Docker:
#   docker build --target exe --output . .        -> BlinkViewer.exe + WebView2Loader.dll
#   docker build --target test .                  -> runs the tests under Wine
FROM rust:1.100-trixie AS base
RUN apt-get update && apt-get install -y --no-install-recommends gcc-mingw-w64-x86-64 \
 && rustup target add x86_64-pc-windows-gnu
ENV CARGO_BUILD_TARGET=x86_64-pc-windows-gnu
WORKDIR /src
COPY . .
WORKDIR /src/src-tauri

FROM base AS build
RUN cargo build --release --locked

FROM base AS test
RUN apt-get install -y --no-install-recommends wine64 wine
RUN cargo test --locked --no-run && cp target/x86_64-pc-windows-gnu/debug/WebView2Loader.dll . \
 && CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUNNER=wine cargo test --locked

FROM scratch AS exe
COPY --from=build /src/src-tauri/target/x86_64-pc-windows-gnu/release/blink-viewer.exe /BlinkViewer.exe
COPY --from=build /src/src-tauri/target/x86_64-pc-windows-gnu/release/WebView2Loader.dll /WebView2Loader.dll
