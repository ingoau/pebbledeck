#!/bin/sh
# Build the OpenDeck plugin for Linux (x86_64, aarch64), macOS (universal)
# and Windows (x86_64), and zip it for OpenDeck's "Install from file".
#
#   tools/package-plugin.sh            -> dist/pebbledeck-opendeck-plugin.zip
#
# Cross-compiles in the cargo-zigbuild Docker image (it includes the macOS
# SDK), so only Docker is needed.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PLUGIN=io.github.ingoau.pebbledeck.sdPlugin
IMAGE=${ZIGBUILD_IMAGE:-ghcr.io/rust-cross/cargo-zigbuild:latest}
TARGETS="x86_64-unknown-linux-musl aarch64-unknown-linux-musl universal2-apple-darwin x86_64-pc-windows-gnu"

mkdir -p "$ROOT/plugin/target/cargo-home"
docker run --rm --memory 6g --label owner=pebbledeck \
  -u "$(id -u):$(id -g)" -e HOME=/tmp -e CARGO_HOME=/cargo -e CARGO_BUILD_JOBS=4 \
  -v "$ROOT/plugin/target/cargo-home":/cargo \
  -v "$ROOT":/src -w /src/plugin \
  "$IMAGE" sh -c '
    set -e
    for t in '"$TARGETS"'; do rustup target add $t >/dev/null 2>&1 || true; done
    rustup target add x86_64-apple-darwin aarch64-apple-darwin >/dev/null 2>&1 || true
    for t in '"$TARGETS"'; do
      echo "== $t"
      cargo zigbuild --release --locked --target $t --target-dir target/cross
    done'

BIN="$ROOT/plugin/$PLUGIN/bin"
OUT="$ROOT/plugin/target/cross"
mkdir -p "$BIN"
cp "$OUT/x86_64-unknown-linux-musl/release/pebbledeck" "$BIN/pebbledeck-linux-x86_64"
cp "$OUT/aarch64-unknown-linux-musl/release/pebbledeck" "$BIN/pebbledeck-linux-aarch64"
cp "$OUT/universal2-apple-darwin/release/pebbledeck" "$BIN/pebbledeck-macos"
cp "$OUT/x86_64-pc-windows-gnu/release/pebbledeck.exe" "$BIN/pebbledeck-windows-x86_64.exe"
chmod 755 "$BIN"/pebbledeck-*

mkdir -p "$ROOT/dist"
rm -f "$ROOT/dist/pebbledeck-opendeck-plugin.zip"
(cd "$ROOT/plugin" && python3 -c '
import sys, zipfile, os
plugin, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for dirpath, _, files in os.walk(plugin):
        for f in sorted(files):
            path = os.path.join(dirpath, f)
            info = zipfile.ZipInfo.from_file(path)
            info.compress_type = zipfile.ZIP_DEFLATED
            with open(path, "rb") as fh:
                z.writestr(info, fh.read())
' "$PLUGIN" "$ROOT/dist/pebbledeck-opendeck-plugin.zip")
ls -l "$BIN" "$ROOT/dist/pebbledeck-opendeck-plugin.zip"
