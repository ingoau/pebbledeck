<img src="assets/icon.svg" width="64" height="64" alt="">

# PebbleDeck

Use a Pebble watch as an [OpenDeck](https://github.com/nekename/OpenDeck) device.
PebbleDeck adds the watch to OpenDeck as a 3 × 3 deck with one dial. It shows your
keys on the watch as OpenDeck draws them, and presses them with the watch buttons
(or the touchscreen on watches that have one).

It has two parts:

- **The OpenDeck plugin** (`plugin/`) runs on your computer. It registers the watch as
  an OpenDeck device and lets phones connect to it over your network.
- **The watchapp** (`src/`) runs on the watch. Its phone side runs in PebbleKit JS
  inside the Pebble app, so no extra phone app is needed.

| Basalt (Pebble Time) | Emery (Pebble Time 2) | Chalk (Pebble Time Round) | Diorite (Pebble 2) |
| --- | --- | --- | --- |
| ![](docs/screenshots/basalt.png) | ![](docs/screenshots/emery.png) | ![](docs/screenshots/chalk.png) | ![](docs/screenshots/diorite.png) |

The same profile in OpenDeck, where the watch is just another device:

![OpenDeck showing the Pebble Time device](docs/screenshots/opendeck.png)

## How it works

The watch is a 3 × 3 deck. Each row belongs to one physical button:

```
             left: info/touch     middle: hold        right: press
Up      →    display / tap        hold Up             press Up
Select  →    display / tap        hold Select         press Select
Down    →    display / tap        hold Down           press Down
Back    →    the dial (press)
```

- **Press** (right column): a short click sends key down and key up.
- **Hold** (middle column): OpenDeck gets key down when the hold is recognised and
  key up when you let go, so "while held" actions work.
- **Info** (left column): shows whatever you put there. On touchscreen watches
  (Pebble Time 2, Pebble Round 2) you can tap these keys, or all keys, depending on
  the **Touch** setting.
- **Back** presses the device's dial. OpenDeck only lets its built-in Starter Pack
  switch profiles, so to make Back "go back", put the Starter Pack's **Switch
  Profile** action on the dial. Holding Back quits the app, as on every Pebble app.
- The watch **vibrates** when OpenDeck has the press, and buzzes longer when
  something fails (for example, not connected). This confirms the press reached
  OpenDeck, not that the action succeeded: OpenDeck doesn't report that back. Turn the
  confirmation buzz off in the settings.
- **Images.** OpenDeck sends each key as a picture. The plugin converts it to the
  watch's 64 colours (dithered black and white on Pebble 2 and Classic) at the watch's
  key size, 32 to 62 pixels square. A key with no icon or text arrives as a plain
  colour. Keys are small, so big icons and short titles read best.
- If the phone loses the connection while you hold a key, the plugin releases it in
  OpenDeck. The watch stays in OpenDeck for a minute after it disconnects, so a short
  drop doesn't remove it.

### Security

Only phones with the plugin's **pairing token** can use the deck. The token is random
(80 bits) and shown on the plugin's settings page. **New token** there makes a new one
and disconnects every phone using the old one.

The settings page itself only opens on the computer running OpenDeck. It refuses
requests from other machines and from other websites. Phones talk to the plugin over
plain WebSocket, so use it on a network you trust; the token is sent unencrypted.

## Setup

1. **Install the plugin.** Download `pebbledeck-opendeck-plugin.zip`, then in OpenDeck
   open **Plugins → Install from file** and pick the zip. It has builds for Linux
   (x86_64, ARM64), macOS (Intel and Apple silicon) and Windows (x86_64).
2. **Open the plugin's settings.** In OpenDeck's plugin list, open PebbleDeck's
   settings. A page opens in your browser with this computer's addresses, the port
   (16630 unless you change it) and the pairing token.

   ![Plugin settings page](docs/screenshots/plugin-settings.png)

3. **Install the watchapp.** Sideload `pebbledeck.pbw` with the Pebble app.
4. **Pair.** In the Pebble app, open PebbleDeck's settings. Enter the computer's
   address, port and token, tap **Test connection** to check them, then **Save**.

   <img src="docs/screenshots/phone-settings.png" width="300" alt="Phone settings page">

5. The watch appears in OpenDeck under its model name, for example "Pebble Time". Give
   it a profile like any other device.

Your phone has to reach the computer on the network: the same Wi-Fi, or a VPN such as
Tailscale (use the computer's Tailscale address). If the computer has a firewall, allow
incoming connections on the plugin's port.

**Device ID** (under Advanced in the phone settings) is the name OpenDeck keeps the
watch's profiles under. It comes from the watch, so reinstalling the app keeps your
profiles. Only one phone can be connected under an ID at a time: a new connection
replaces the old one.

## Building

```sh
pebble build                  # watchapp → build/pebbledeck.pbw
tools/package-plugin.sh       # plugin → dist/pebbledeck-opendeck-plugin.zip
```

`package-plugin.sh` cross-compiles the plugin for every platform in the
[cargo-zigbuild](https://github.com/rust-cross/cargo-zigbuild) Docker image, so only
Docker is needed. To build just for this machine, run `cargo build --release` in
`plugin/`.

The watchapp builds for aplite, basalt, chalk, diorite, emery, flint and gabbro.

## Development and testing

```sh
npm test                      # phone-side JS
(cd plugin && cargo test)     # plugin
```

`compose.yaml` runs OpenDeck in a virtual display with the plugin (from
`tools/package-plugin.sh`) and a test profile, so the whole path can be tried against
the Pebble emulator:

```sh
tools/package-plugin.sh
docker compose up -d --build                  # OpenDeck, plugin on 127.0.0.1:16630
PEBBLEDECK_TOKEN=TEST-TEST-TEST-TEST tools/screenshots.sh basalt
```

- The test profile (`tools/opendeck/seed/`, made by `tools/opendeck/make_seed.py`)
  belongs to device `pb-emu1234`. Its keys run `touch /tmp/pebbledeck-k<N>` inside
  the container, and the dial runs `touch /tmp/pebbledeck-dial`, so you can see which
  key a press reached.
- OpenDeck's window is on VNC at `127.0.0.1:5900`.
- `tools/emu-config.sh` saves settings into the app on the emulator, as the settings
  page would.
- `tools/screenshots.sh` installs the app on each emulator platform, connects it and
  saves `docs/screenshots/<platform>.png`.

## Layout

```
src/c/pebbledeck.c      watchapp: grid, buttons, touch, images, outgoing queue
src/pkjs/               phone side (PebbleKit JS): plugin client, settings page
plugin/src/             OpenDeck plugin (Rust): device, image conversion, server
plugin/io.github.ingoau.pebbledeck.sdPlugin/
                        plugin manifest and icons (binaries go in bin/)
assets/                 logo sources; tools/render_icons.py renders the icons
tools/                  packaging, emulator and OpenDeck test helpers
test/                   tests for the phone side
```
