#!/bin/sh
# Start a virtual display (with VNC for looking at it), install the plugin
# from /plugin and any seed config from /seed, then run OpenDeck.
set -e
CONFIG="$HOME/.config/opendeck"
mkdir -p "$CONFIG/plugins" "$CONFIG/settings" "$CONFIG/profiles"
if [ -d /seed ]; then cp -rn /seed/. "$CONFIG/"; fi
if [ -d /plugin ]; then
  rm -rf "$CONFIG/plugins/io.github.ingoau.pebbledeck.sdPlugin"
  cp -r /plugin "$CONFIG/plugins/io.github.ingoau.pebbledeck.sdPlugin"
fi
rm -f /tmp/.X99-lock
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp &
sleep 1
x11vnc -display :99 -forever -shared -nopw -quiet -rfbport 5900 >/dev/null 2>&1 &
exec dbus-launch --exit-with-session opendeck
