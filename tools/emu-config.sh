#!/usr/bin/env bash
# Submit PebbleDeck settings to the app running in the Pebble emulator,
# as if the settings page had been filled in and saved.
# Set EMU_VNC=1 if the emulator was started with --vnc (or it gets restarted).
#   tools/emu-config.sh basalt '{"host":"127.0.0.1","port":16630,"token":"XXXX-XXXX-XXXX-XXXX"}'
set -euo pipefail
platform=${1:-basalt}
json=${2:?settings JSON}
out=$(mktemp)
# "echo" as the browser: the page path is printed instead of opened.
BROWSER=echo pebble emu-app-config --emulator "$platform" ${EMU_VNC:+--vnc} >"$out" 2>&1 &
pid=$!
port=""
for _ in $(seq 1 50); do
  port=$(ss -ltnp 2>/dev/null | grep "pid=$pid," | grep -o '127.0.0.1:[0-9]*\|\*:[0-9]*\|0.0.0.0:[0-9]*' | head -1 | cut -d: -f2 || true)
  [ -n "$port" ] && break
  sleep 0.2
done
if [ -z "$port" ]; then echo "config server did not start"; cat "$out"; kill $pid 2>/dev/null; exit 1; fi
page=$(grep -o 'file://[^ ]*' "$out" | head -1 || true)
[ -n "$page" ] && echo "settings page: $page"
enc=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "$json")
curl -s "http://localhost:$port/close?$enc" >/dev/null
wait $pid || true
rm -f "$out"
