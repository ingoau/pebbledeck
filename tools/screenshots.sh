#!/usr/bin/env bash
# Install the app on each emulator platform, point it at the PebbleDeck
# plugin and save a screenshot to docs/screenshots/<platform>.png.
#   PEBBLEDECK_TOKEN=XXXX-... tools/screenshots.sh [platform ...]
# PEBBLEDECK_DEVICE_ID picks the OpenDeck device (default emu1234, which
# tools/opendeck/make_seed.py fills with test keys).
set -euo pipefail
cd "$(dirname "$0")/.."
platforms=("$@")
[ ${#platforms[@]} -eq 0 ] && platforms=(aplite basalt chalk diorite emery flint gabbro)
host=${PEBBLEDECK_HOST:-127.0.0.1}
port=${PEBBLEDECK_PORT:-16630}
token=${PEBBLEDECK_TOKEN:?set PEBBLEDECK_TOKEN to the pairing token from the plugin settings}
device=${PEBBLEDECK_DEVICE_ID:-emu1234}
mkdir -p docs/screenshots
for p in "${platforms[@]}"; do
  echo "== $p"
  pebble install --emulator "$p" build/pebbledeck.pbw >/dev/null 2>&1
  sleep 2
  tools/emu-config.sh "$p" "{\"host\":\"$host\",\"port\":$port,\"token\":\"$token\",\"deviceId\":\"$device\",\"touchMode\":\"left\"}" >/dev/null
  sleep ${SHOT_WAIT:-8}
  pebble screenshot --emulator "$p" --no-open "docs/screenshots/$p.png" >/dev/null 2>&1
  pebble kill >/dev/null 2>&1 || true
done
