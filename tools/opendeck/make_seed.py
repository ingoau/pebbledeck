#!/usr/bin/env python3
"""Write a test profile for OpenDeck: nine Run Command keys and a dial.

Each key runs `touch /tmp/pebbledeck-k<N>` so a test can tell which key was
pressed; the dial touches /tmp/pebbledeck-dial.
"""
import base64
import json
import pathlib
import sys

DEVICE = sys.argv[1] if len(sys.argv) > 1 else "pb-emu1234"
OUT = pathlib.Path(__file__).parent / "seed" / "profiles"
PLUGIN = "com.amansprojects.starterpack.sdPlugin"

W = 'fill="none" stroke="#fff" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"'
ICONS = {
    "rec": '<circle cx="72" cy="52" r="26" fill="#fff"/>',
    "mic": f'<rect x="58" y="18" width="28" height="48" rx="14" fill="#fff"/><path d="M44 52a28 28 0 0 0 56 0M72 80v8" {W}/>',
    "cam": '<rect x="28" y="30" width="62" height="44" rx="8" fill="#fff"/><path d="M96 52l22-14v28z" fill="#fff"/>',
    "clock": f'<circle cx="72" cy="52" r="30" {W}/><path d="M72 34v18l12 10" {W}/>',
    "sun": f'<circle cx="72" cy="52" r="15" fill="#fff"/><path d="M72 16v8M72 80v8M36 52h8M100 52h8M47 27l6 6M91 71l6 6M47 77l6-6M91 33l6-6" {W}/>',
    "note": '<path d="M62 22l40-8v50" fill="none" stroke="#fff" stroke-width="9"/><path d="M66 22v46" stroke="#fff" stroke-width="9"/><circle cx="56" cy="70" r="13" fill="#fff"/><circle cx="92" cy="66" r="13" fill="#fff"/>',
    "mute": f'<path d="M30 40h16l22-18v60L46 64H30z" fill="#fff"/><path d="M84 38l26 28M110 38L84 66" {W}/>',
    None: "",
}

KEYS = [
    ("Rec", "#d32f2f", "rec"),
    ("Mic", "#1565c0", "mic"),
    ("Cam", "#2e7d32", "cam"),
    ("Scene\nA", "#6a1b9a", None),
    ("Scene\nB", "#ef6c00", None),
    ("BRB", "#00838f", "clock"),
    ("Lights", "#f9a825", "sun"),
    ("Music", "#ad1457", "note"),
    ("Mute", "#37474f", "mute"),
]


def svg(icon):
    body = ICONS[icon]
    doc = f'<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">{body}</svg>'
    return "data:image/svg+xml;base64," + base64.b64encode(doc.encode()).decode()


def instance(controller, position, title, colour, icon, command):
    state = {
        "image": svg(icon),
        "background_colour": colour,
        "text": title,
        "show": True,
        "colour": "#FFFFFF",
        "size": 13 if icon else 16,
        "style": "Bold",
        "alignment": "bottom" if icon else "middle",
    }
    return {
        "action": {
            "name": "Run Command",
            "uuid": "com.amansprojects.starterpack.runcommand",
            "plugin": PLUGIN,
            "controllers": ["Keypad", "Encoder"],
            "states": [{"image": "actionDefaultImage"}],
        },
        "context": f"{controller}.{position}.0",
        "states": [state],
        "current_state": 0,
        "settings": {"down": command},
        "children": None,
    }


keys = [
    instance("Keypad", i, t, c, icon, f"touch /tmp/pebbledeck-k{i}")
    for i, (t, c, icon) in enumerate(KEYS)
]
dial = instance("Encoder", 0, "Back", "#000000", None, "touch /tmp/pebbledeck-dial")
profile = {"keys": keys, "sliders": [dial], "infobars": []}

(OUT / DEVICE).mkdir(parents=True, exist_ok=True)
(OUT / DEVICE / "Default.json").write_text(json.dumps(profile, indent=1))
(OUT / f"{DEVICE}.json").write_text(json.dumps({"selected_profile": "Default"}))
print("wrote", OUT / DEVICE / "Default.json")
