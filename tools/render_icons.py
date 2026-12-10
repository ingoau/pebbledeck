#!/usr/bin/env python3
"""Render the PNG resources from the SVG sources in assets/.

Run with: uv run --with resvg-py python tools/render_icons.py
"""
import json
import re
from pathlib import Path

import resvg_py

ROOT = Path(__file__).resolve().parent.parent
PLUGIN_ICONS = "plugin/io.github.ingoau.pebbledeck.sdPlugin/icons"

TARGETS = [
    # (source svg, output png, size)
    ("assets/menu-icon.svg", "resources/images/menu_icon.png", 25),
    ("assets/icon.svg", "assets/icon-256.png", 256),
    # OpenDeck plugin icon (shown in its plugin list) and @2x variant.
    ("assets/icon.svg", f"{PLUGIN_ICONS}/plugin.png", 72),
    ("assets/icon.svg", f"{PLUGIN_ICONS}/plugin@2x.png", 144),
]

for src, dst, size in TARGETS:
    svg = (ROOT / src).read_text()
    png = bytes(resvg_py.svg_to_bytes(svg_string=svg, width=size, height=size))
    out = ROOT / dst
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(png)
    print(f"{dst} ({size}x{size})")

# The phone settings page embeds the logo inline, so mirror the SVG into a JS
# module. (The plugin's settings page includes assets/icon.svg at build time.)
svg = (ROOT / "assets/icon.svg").read_text()
svg = re.sub(r"<title>.*?</title>\s*", "", svg)
svg = re.sub(r"\s*\n\s*", "", svg).replace(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
    '<svg viewBox="0 0 64 64" width="48" height="48" aria-hidden="true">',
)
(ROOT / "src/pkjs/logo.js").write_text(
    "// Generated from assets/icon.svg by tools/render_icons.py. Do not edit.\n"
    f"module.exports = {json.dumps(svg)};\n"
)
print("src/pkjs/logo.js")
