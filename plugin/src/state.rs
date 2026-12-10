//! Shared plugin state: settings, and one OpenDeck device per watch.
//!
//! A watch connects (through PebbleKit JS on the phone) over WebSocket. Its
//! first connection registers a 3x3 device with one dial in OpenDeck; key
//! images OpenDeck sends for it are converted and passed to the phone. The
//! device stays registered for a while after the phone disconnects, so a
//! brief network drop doesn't make it vanish from OpenDeck.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};

use crate::convert::{self, Caps, Tile};
use crate::opendeck::OpenDeck;
use crate::settings::Settings;

pub const ROWS: u8 = 3;
pub const COLUMNS: u8 = 3;
pub const KEY_COUNT: usize = (ROWS * COLUMNS) as usize;
/// Device IDs start with this; it must match DeviceNamespace in manifest.json.
pub const NAMESPACE: &str = "pb";
/// Stream Deck device type reported to other plugins (3 = Stream Deck Mobile,
/// the closest match for a software surface).
const DEVICE_TYPE: u8 = 3;
/// How long a device stays in OpenDeck after its phone disconnects.
pub const KEEP_DEVICE_FOR: Duration = Duration::from_secs(60);

/// Something for a phone's connection to send.
#[derive(Debug, PartialEq, Eq)]
pub enum Out {
    Msg(String),
    /// Send this, then close the connection.
    Close(String),
}

impl Out {
    fn msg(v: Value) -> Out {
        Out::Msg(v.to_string())
    }
    fn close(v: Value) -> Out {
        Out::Close(v.to_string())
    }
}

/// A connected phone: where to send messages and what its watch can show.
struct Session {
    id: u64,
    tx: mpsc::UnboundedSender<Out>,
    /// Set when the token changes: the phone is being disconnected.
    revoked: bool,
    caps: Option<Caps>,
    peer: String,
    since: SystemTime,
    /// Keys and dial OpenDeck thinks this phone is holding down, released
    /// for it if the connection ends mid-press.
    held: [bool; KEY_COUNT],
    dial_held: bool,
}

struct Device {
    name: String,
    /// Latest image data URL OpenDeck sent per key (None = blank key).
    images: Vec<Option<Arc<str>>>,
    session: Option<Session>,
    /// Changes whenever a phone attaches or detaches, to cancel stale
    /// deregistration timers.
    generation: u64,
    last_seen: SystemTime,
}

#[derive(Default)]
struct Inner {
    devices: HashMap<String, Device>,
    next_session: u64,
}

pub struct App {
    pub od: OpenDeck,
    pub uuid: String,
    settings: watch::Sender<Settings>,
    /// False while running on defaults because OpenDeck hadn't sent the
    /// saved settings in time; they're adopted when they arrive.
    settings_loaded: AtomicBool,
    listen_error: Mutex<Option<String>>,
    inner: Mutex<Inner>,
}

/// What the settings page shows about a device.
#[derive(Serialize)]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub connected: bool,
    pub peer: Option<String>,
    /// Seconds since connecting (or since last seen, if disconnected).
    pub seconds: u64,
}

fn tile_message(key: usize, tile: &Tile) -> Out {
    match tile {
        Tile::Flat(rgb) => Out::msg(json!({ "t": "tile", "k": key, "bg": rgb })),
        Tile::Image(bytes) => {
            use base64::Engine;
            let data = base64::engine::general_purpose::STANDARD.encode(bytes);
            Out::msg(json!({ "t": "tile", "k": key, "bg": 0, "img": data }))
        }
    }
}

/// What the phone should show for a key image (None = blank key).
fn tile_for(image: Option<&str>, caps: Option<Caps>) -> Tile {
    let decoded = image.and_then(convert::decode_data_url);
    match (decoded, caps) {
        (Some(img), Some(caps)) => convert::to_tile(&img, caps),
        // A watch that can't show images still gets the key's main colour.
        (Some(img), None) => convert::to_tile(&img, Caps { side: 1, format: convert::Format::Color }),
        (None, _) => Tile::Flat(0),
    }
}

/// Lock, carrying on if another thread panicked while holding the lock: the
/// state stays usable and a bad image can't take the whole plugin down.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn since(t: SystemTime) -> u64 {
    SystemTime::now().duration_since(t).unwrap_or_default().as_secs()
}

/// The device's session if it is `session_id` and still allowed to press.
fn current_session<'a>(inner: &'a mut Inner, device_id: &str, session_id: u64) -> Option<&'a mut Session> {
    inner
        .devices
        .get_mut(device_id)?
        .session
        .as_mut()
        .filter(|s| s.id == session_id && !s.revoked)
}

impl App {
    pub fn new(od: OpenDeck, uuid: String, settings: Settings, loaded: bool) -> Arc<App> {
        Arc::new(App {
            od,
            uuid,
            settings: watch::Sender::new(settings),
            settings_loaded: AtomicBool::new(loaded),
            listen_error: Mutex::new(None),
            inner: Mutex::new(Inner::default()),
        })
    }

    pub fn settings(&self) -> Settings {
        self.settings.borrow().clone()
    }

    pub fn subscribe_settings(&self) -> watch::Receiver<Settings> {
        self.settings.subscribe()
    }

    fn save_settings(&self, settings: Settings) {
        self.od.send(json!({
            "event": "setGlobalSettings",
            "context": self.uuid,
            "payload": settings,
        }));
        self.settings.send_replace(settings);
    }

    /// Settings OpenDeck sent after we had given up waiting and started on
    /// defaults (which were not saved, so nothing real was overwritten).
    pub fn adopt_late_settings(&self, stored: &Value) {
        if self.settings_loaded.swap(true, Ordering::SeqCst) {
            return; // Just OpenDeck echoing what we saved.
        }
        crate::log!("got the saved settings from OpenDeck");
        let (settings, changed) = Settings::from_stored(stored);
        if changed {
            self.save_settings(settings.clone());
        }
        // Anyone who connected with the temporary token has to go.
        let mut inner = lock(&self.inner);
        self.settings.send_replace(settings);
        self.revoke_all(&mut inner, "The pairing token changed");
    }

    fn revoke_all(&self, inner: &mut Inner, msg: &str) {
        for (id, device) in inner.devices.iter_mut() {
            if let Some(session) = device.session.as_mut() {
                session.revoked = true;
                self.release_held(id, session);
                let _ = session.tx.send(Out::close(json!({ "t": "error", "code": "token", "msg": msg })));
            }
        }
    }

    /// Make a new token. Phones using the old one are disconnected.
    pub fn regenerate_token(&self) -> String {
        // Holding the lock across the change means no phone can attach with
        // the old token after the sessions are revoked.
        let mut inner = lock(&self.inner);
        let mut s = self.settings();
        s.token = crate::token::generate();
        let token = s.token.clone();
        self.settings_loaded.store(true, Ordering::SeqCst);
        self.save_settings(s);
        self.revoke_all(&mut inner, "The pairing token changed");
        token
    }

    /// Release whatever the session still has pressed in OpenDeck.
    fn release_held(&self, device_id: &str, session: &mut Session) {
        for (key, held) in session.held.iter_mut().enumerate() {
            if std::mem::take(held) {
                self.od.send(json!({ "event": "keyUp", "payload": { "device": device_id, "position": key } }));
            }
        }
        if std::mem::take(&mut session.dial_held) {
            self.od.send(json!({ "event": "encoderUp", "payload": { "device": device_id, "position": 0 } }));
        }
    }

    pub fn set_port(&self, port: u16) {
        let mut s = self.settings();
        if s.port != port {
            s.port = port;
            self.save_settings(s);
        }
    }

    pub fn set_listen_error(&self, error: Option<String>) {
        *lock(&self.listen_error) = error;
    }

    pub fn listen_error(&self) -> Option<String> {
        lock(&self.listen_error).clone()
    }

    /// A phone has authenticated. Registers the device with OpenDeck if it
    /// isn't already, replaces any older connection for the same watch and
    /// sends the current key images. Returns the session ID, or None if the
    /// token is no longer the current one.
    pub fn attach(
        &self,
        device_id: &str,
        name: &str,
        token: &str,
        peer: String,
        caps: Option<Caps>,
        tx: mpsc::UnboundedSender<Out>,
    ) -> Option<u64> {
        let mut inner = lock(&self.inner);
        if !crate::token::matches(&self.settings().token, token) {
            return None;
        }
        inner.next_session += 1;
        let session_id = inner.next_session;
        let session = Session {
            id: session_id,
            tx,
            revoked: false,
            caps,
            peer,
            since: SystemTime::now(),
            held: [false; KEY_COUNT],
            dial_held: false,
        };

        let new_device = !inner.devices.contains_key(device_id);
        let device = inner.devices.entry(device_id.to_owned()).or_insert_with(|| Device {
            name: name.to_owned(),
            images: vec![None; KEY_COUNT],
            session: None,
            generation: 0,
            last_seen: SystemTime::now(),
        });
        device.generation += 1;
        device.last_seen = SystemTime::now();
        if let Some(mut old) = device.session.take() {
            crate::log!("{device_id}: replacing connection from {}", old.peer);
            self.release_held(device_id, &mut old);
            let _ = old.tx.send(Out::close(json!({ "t": "bye", "msg": "Connected from somewhere else" })));
        }
        let _ = session.tx.send(Out::msg(json!({ "t": "welcome", "v": 1, "device": device_id })));

        if new_device || device.name != name {
            device.name = name.to_owned();
            // Registering again updates the name; OpenDeck then re-renders the keys.
            self.od.send(json!({
                "event": "registerDevice",
                "payload": {
                    "id": device_id,
                    "name": name,
                    "rows": ROWS,
                    "columns": COLUMNS,
                    "encoders": 1,
                    "type": DEVICE_TYPE,
                },
            }));
            self.od.send(json!({ "event": "rerenderImages", "payload": device_id }));
        }
        // OpenDeck's re-render repeats images we already have, which
        // set_image skips as unchanged, so a known device's watch needs them
        // sent from here.
        if !new_device {
            for (key, image) in device.images.iter().enumerate() {
                let _ = session.tx.send(tile_message(key, &tile_for(image.as_deref(), caps)));
            }
        }
        device.session = Some(session);
        Some(session_id)
    }

    /// A phone has disconnected. Returns the generation to pass to
    /// `deregister_if_idle` after `KEEP_DEVICE_FOR`, if this was the device's
    /// current connection.
    pub fn detach(&self, device_id: &str, session_id: u64) -> Option<u64> {
        let mut inner = lock(&self.inner);
        let device = inner.devices.get_mut(device_id)?;
        if device.session.as_ref().map(|s| s.id) != Some(session_id) {
            return None;
        }
        if let Some(mut session) = device.session.take() {
            self.release_held(device_id, &mut session);
        }
        device.generation += 1;
        device.last_seen = SystemTime::now();
        Some(device.generation)
    }

    /// Remove the device from OpenDeck unless a phone has come back since.
    pub fn deregister_if_idle(&self, device_id: &str, generation: u64) {
        let mut inner = lock(&self.inner);
        let idle = inner
            .devices
            .get(device_id)
            .is_some_and(|d| d.session.is_none() && d.generation == generation);
        if idle {
            inner.devices.remove(device_id);
            crate::log!("{device_id}: removed from OpenDeck");
            self.od.send(json!({ "event": "deregisterDevice", "payload": device_id }));
        }
    }

    /// The watch reported (new) image capabilities: resend every key.
    pub fn set_caps(&self, device_id: &str, session_id: u64, caps: Option<Caps>) {
        let mut inner = lock(&self.inner);
        let Some(device) = inner.devices.get_mut(device_id) else { return };
        let Some(session) = device.session.as_mut().filter(|s| s.id == session_id) else { return };
        if session.caps == caps {
            return;
        }
        session.caps = caps;
        for (key, image) in device.images.iter().enumerate() {
            let _ = session.tx.send(tile_message(key, &tile_for(image.as_deref(), caps)));
        }
    }

    /// OpenDeck's `setImage`: `position` None clears every key.
    pub fn set_image(&self, device_id: &str, controller: Option<&str>, position: Option<usize>, image: Option<&str>) {
        if controller.is_some_and(|c| c != "Keypad") {
            return; // The dial has no screen on the watch.
        }
        let mut inner = lock(&self.inner);
        let Some(device) = inner.devices.get_mut(device_id) else { return };
        let keys: Vec<usize> = match position {
            Some(p) if p < KEY_COUNT => vec![p],
            Some(_) => return,
            None => (0..KEY_COUNT).collect(),
        };
        let image: Option<Arc<str>> = image.map(Arc::from);
        let mut changed = vec![];
        for key in keys {
            if device.images[key] != image {
                device.images[key] = image.clone();
                changed.push(key);
            }
        }
        if let Some(session) = &device.session {
            for key in changed {
                let _ = session.tx.send(tile_message(key, &tile_for(image.as_deref(), session.caps)));
            }
        }
    }

    /// Press or release key `key`. False if the press didn't reach OpenDeck.
    pub fn key(&self, device_id: &str, session_id: u64, key: usize, down: bool) -> bool {
        if key >= KEY_COUNT {
            return false;
        }
        let mut inner = lock(&self.inner);
        let Some(session) = current_session(&mut inner, device_id, session_id) else { return false };
        session.held[key] = down;
        self.od.send(json!({
            "event": if down { "keyDown" } else { "keyUp" },
            "payload": { "device": device_id, "position": key },
        }))
    }

    /// Press or release the dial (the watch's Back button).
    pub fn dial(&self, device_id: &str, session_id: u64, down: bool) -> bool {
        let mut inner = lock(&self.inner);
        let Some(session) = current_session(&mut inner, device_id, session_id) else { return false };
        session.dial_held = down;
        self.od.send(json!({
            "event": if down { "encoderDown" } else { "encoderUp" },
            "payload": { "device": device_id, "position": 0 },
        }))
    }

    pub fn devices(&self) -> Vec<DeviceInfo> {
        let inner = lock(&self.inner);
        let mut list: Vec<DeviceInfo> = inner
            .devices
            .iter()
            .map(|(id, d)| DeviceInfo {
                id: id.clone(),
                name: d.name.clone(),
                connected: d.session.is_some(),
                peer: d.session.as_ref().map(|s| s.peer.clone()),
                seconds: since(d.session.as_ref().map(|s| s.since).unwrap_or(d.last_seen)),
            })
            .collect();
        list.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
        list
    }

    /// Handle an event from OpenDeck.
    pub fn on_opendeck_event(&self, event: &Value) {
        let name = event["event"].as_str().unwrap_or("");
        match name {
            "setImage" => {
                let Some(device) = event["device"].as_str() else { return };
                self.set_image(
                    device,
                    event["controller"].as_str(),
                    event["position"].as_u64().map(|p| p as usize),
                    event["image"].as_str(),
                );
            }
            "didReceiveGlobalSettings" => self.adopt_late_settings(&event["payload"]["settings"]),
            "showSettingsInterface" => {
                let url = format!("http://127.0.0.1:{}/", self.settings().port);
                self.od.send(json!({ "event": "openUrl", "payload": { "url": url } }));
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::convert::Format;
    use base64::Engine;

    fn app() -> (Arc<App>, mpsc::UnboundedReceiver<String>) {
        let (od, rx) = OpenDeck::for_test();
        let settings = Settings { token: "AAAA-BBBB-CCCC-DDDD".into(), port: 16630 };
        (App::new(od, "io.github.ingoau.pebbledeck".into(), settings, true), rx)
    }

    const TOKEN: &str = "AAAA-BBBB-CCCC-DDDD";

    /// Attach with the right token.
    fn attach(app: &App, id: &str, name: &str, caps: Option<Caps>, tx: mpsc::UnboundedSender<Out>) -> u64 {
        app.attach(id, name, TOKEN, "p".into(), caps, tx).unwrap()
    }

    fn drain(rx: &mut mpsc::UnboundedReceiver<String>) -> Vec<Value> {
        let mut out = vec![];
        while let Ok(s) = rx.try_recv() {
            out.push(serde_json::from_str(&s).unwrap());
        }
        out
    }

    /// Phone messages; a closing message gets `"closed": true` added.
    fn drain_phone(rx: &mut mpsc::UnboundedReceiver<Out>) -> Vec<Value> {
        let mut out = vec![];
        while let Ok(o) = rx.try_recv() {
            let (s, closed) = match o {
                Out::Msg(s) => (s, false),
                Out::Close(s) => (s, true),
            };
            let mut v: Value = serde_json::from_str(&s).unwrap();
            if closed {
                v["closed"] = json!(true);
            }
            out.push(v);
        }
        out
    }

    fn red_png() -> String {
        let img = image::RgbImage::from_fn(144, 144, |x, _| {
            if x < 100 { image::Rgb([255, 0, 0]) } else { image::Rgb([255, 255, 255]) }
        });
        let mut buf = std::io::Cursor::new(Vec::new());
        img.write_to(&mut buf, image::ImageFormat::Png).unwrap();
        format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(buf.into_inner()))
    }

    const CAPS: Option<Caps> = Some(Caps { side: 10, format: Format::Color });

    #[test]
    fn first_connection_registers_the_device() {
        let (app, mut od) = app();
        let (tx, mut phone) = mpsc::unbounded_channel();
        attach(&app, "pb-abc", "PebbleDeck", CAPS, tx);
        let events = drain(&mut od);
        assert_eq!(events[0]["event"], "registerDevice");
        assert_eq!(events[0]["payload"]["id"], "pb-abc");
        assert_eq!(events[0]["payload"]["rows"], 3);
        assert_eq!(events[0]["payload"]["columns"], 3);
        assert_eq!(events[0]["payload"]["encoders"], 1);
        assert_eq!(events[1]["event"], "rerenderImages");
        assert_eq!(drain_phone(&mut phone)[0]["t"], "welcome");
    }

    #[test]
    fn images_are_converted_and_sent_to_the_phone() {
        let (app, mut od) = app();
        let (tx, mut phone) = mpsc::unbounded_channel();
        attach(&app, "pb-abc", "PebbleDeck", CAPS, tx);
        drain_phone(&mut phone);
        drain(&mut od);
        app.on_opendeck_event(&json!({
            "event": "setImage", "device": "pb-abc", "controller": "Keypad", "position": 4, "image": red_png(),
        }));
        let msgs = drain_phone(&mut phone);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0]["t"], "tile");
        assert_eq!(msgs[0]["k"], 4);
        let bytes = base64::engine::general_purpose::STANDARD.decode(msgs[0]["img"].as_str().unwrap()).unwrap();
        assert_eq!(bytes.len(), 100);
        assert_eq!(bytes[0], 0xf0);

        // The same image again is not resent; a cleared key is a flat black tile.
        app.set_image("pb-abc", Some("Keypad"), Some(4), Some(&red_png()));
        assert!(drain_phone(&mut phone).is_empty());
        app.set_image("pb-abc", None, None, None);
        let msgs = drain_phone(&mut phone);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0], json!({ "t": "tile", "k": 4, "bg": 0 }));

        // Dial images and other devices are ignored.
        app.set_image("pb-abc", Some("Encoder"), Some(0), Some(&red_png()));
        app.set_image("pb-other", Some("Keypad"), Some(0), Some(&red_png()));
        app.set_image("pb-abc", Some("Keypad"), Some(9), Some(&red_png()));
        assert!(drain_phone(&mut phone).is_empty());
    }

    #[test]
    fn reconnecting_gets_cached_images_and_replaces_the_old_session() {
        let (app, mut od) = app();
        let (tx1, mut phone1) = mpsc::unbounded_channel();
        let s1 = attach(&app, "pb-abc", "PebbleDeck", CAPS, tx1);
        app.set_image("pb-abc", Some("Keypad"), Some(2), Some(&red_png()));
        drain(&mut od);
        drain_phone(&mut phone1);

        let (tx2, mut phone2) = mpsc::unbounded_channel();
        let s2 = attach(&app, "pb-abc", "PebbleDeck", CAPS, tx2);
        assert_eq!(drain_phone(&mut phone1)[0], json!({ "t": "bye", "msg": "Connected from somewhere else", "closed": true }));
        assert!(drain(&mut od).is_empty(), "no re-registration");
        let msgs = drain_phone(&mut phone2);
        assert_eq!(msgs[0]["t"], "welcome");
        assert_eq!(msgs.len(), 1 + KEY_COUNT);
        assert!(msgs[3]["img"].is_string());

        // The old session can no longer press keys or detach the device.
        assert!(!app.key("pb-abc", s1, 0, true));
        assert!(app.detach("pb-abc", s1).is_none());
        assert!(app.key("pb-abc", s2, 0, true));
        assert_eq!(drain(&mut od)[0], json!({ "event": "keyDown", "payload": { "device": "pb-abc", "position": 0 } }));
        assert!(!app.key("pb-abc", s2, 9, true));
        assert!(app.dial("pb-abc", s2, false));
        assert_eq!(drain(&mut od)[0]["event"], "encoderUp");
    }

    #[test]
    fn a_renamed_watch_registers_again_and_still_gets_its_images() {
        let (app, mut od) = app();
        let (tx1, _phone1) = mpsc::unbounded_channel();
        attach(&app, "pb-abc", "Pebble Time", CAPS, tx1);
        app.set_image("pb-abc", Some("Keypad"), Some(2), Some(&red_png()));
        drain(&mut od);

        let (tx2, mut phone2) = mpsc::unbounded_channel();
        attach(&app, "pb-abc", "Pebble 2", CAPS, tx2);
        let events = drain(&mut od);
        assert_eq!(events[0]["event"], "registerDevice");
        assert_eq!(events[0]["payload"]["name"], "Pebble 2");
        let msgs = drain_phone(&mut phone2);
        assert_eq!(msgs.len(), 1 + KEY_COUNT);
        assert!(msgs[3]["img"].is_string());
    }

    #[test]
    fn keys_held_when_a_connection_ends_are_released() {
        let (app, mut od) = app();
        let (tx, _phone) = mpsc::unbounded_channel();
        let s1 = attach(&app, "pb-abc", "PebbleDeck", CAPS, tx.clone());
        assert!(app.key("pb-abc", s1, 4, true));
        assert!(app.key("pb-abc", s1, 5, true));
        assert!(app.key("pb-abc", s1, 5, false));
        assert!(app.dial("pb-abc", s1, true));
        drain(&mut od);

        // Replaced by a new connection: the old one's presses are let go.
        let s2 = attach(&app, "pb-abc", "PebbleDeck", CAPS, tx.clone());
        let ev = drain(&mut od);
        assert_eq!(ev, vec![
            json!({ "event": "keyUp", "payload": { "device": "pb-abc", "position": 4 } }),
            json!({ "event": "encoderUp", "payload": { "device": "pb-abc", "position": 0 } }),
        ]);

        // Dropped: same.
        assert!(app.key("pb-abc", s2, 1, true));
        drain(&mut od);
        app.detach("pb-abc", s2);
        assert_eq!(drain(&mut od), vec![json!({ "event": "keyUp", "payload": { "device": "pb-abc", "position": 1 } })]);

        // Token changed: same, and the session can't press any more.
        let s3 = attach(&app, "pb-abc", "PebbleDeck", CAPS, tx);
        assert!(app.key("pb-abc", s3, 2, true));
        drain(&mut od);
        app.regenerate_token();
        let ev = drain(&mut od);
        assert_eq!(ev[0]["event"], "setGlobalSettings");
        assert_eq!(ev[1], json!({ "event": "keyUp", "payload": { "device": "pb-abc", "position": 2 } }));
        assert!(!app.key("pb-abc", s3, 2, false));
    }

    #[test]
    fn attaching_needs_the_current_token() {
        let (app, _od) = app();
        let (tx, _phone) = mpsc::unbounded_channel();
        assert!(app.attach("pb-abc", "PebbleDeck", "WRONG", "p".into(), CAPS, tx.clone()).is_none());
        app.regenerate_token();
        assert!(app.attach("pb-abc", "PebbleDeck", TOKEN, "p".into(), CAPS, tx).is_none());
    }

    #[test]
    fn late_settings_replace_the_defaults_once() {
        let (od, mut rx) = OpenDeck::for_test();
        let defaults = Settings { token: "AAAA-AAAA-AAAA-AAAA".into(), port: 16630 };
        let app = App::new(od, "uuid".into(), defaults, false);
        let stored = json!({ "event": "didReceiveGlobalSettings",
            "payload": { "settings": { "token": "BBBB-BBBB-BBBB-BBBB", "port": 20000 } } });
        app.on_opendeck_event(&stored);
        assert_eq!(app.settings(), Settings { token: "BBBB-BBBB-BBBB-BBBB".into(), port: 20000 });
        assert!(drain(&mut rx).is_empty(), "valid stored settings aren't written back");

        // Later echoes don't change anything.
        let other = json!({ "event": "didReceiveGlobalSettings",
            "payload": { "settings": { "token": "CCCC-CCCC-CCCC-CCCC", "port": 20001 } } });
        app.on_opendeck_event(&other);
        assert_eq!(app.settings().port, 20000);
    }

    #[test]
    fn devices_are_removed_only_if_nobody_came_back() {
        let (app, mut od) = app();
        let (tx, _phone) = mpsc::unbounded_channel();
        let s1 = attach(&app, "pb-abc", "PebbleDeck", CAPS, tx.clone());
        let gen1 = app.detach("pb-abc", s1).unwrap();
        let s2 = attach(&app, "pb-abc", "PebbleDeck", CAPS, tx);
        app.deregister_if_idle("pb-abc", gen1);
        drain(&mut od);
        assert_eq!(app.devices().len(), 1);

        let gen2 = app.detach("pb-abc", s2).unwrap();
        app.deregister_if_idle("pb-abc", gen2);
        assert_eq!(drain(&mut od), vec![json!({ "event": "deregisterDevice", "payload": "pb-abc" })]);
        assert!(app.devices().is_empty());
    }

    #[test]
    fn new_caps_resend_everything() {
        let (app, _od) = app();
        let (tx, mut phone) = mpsc::unbounded_channel();
        let s = attach(&app, "pb-abc", "PebbleDeck", None, tx);
        app.set_image("pb-abc", None, Some(0), Some(&red_png()));
        let msgs = drain_phone(&mut phone);
        // Without caps the key's average colour is sent (red with some white).
        assert_eq!(msgs.last().unwrap()["bg"], 0xff5555);
        app.set_caps("pb-abc", s, CAPS);
        let msgs = drain_phone(&mut phone);
        assert_eq!(msgs.len(), KEY_COUNT);
        assert!(msgs[0]["img"].is_string());
        app.set_caps("pb-abc", s, CAPS);
        assert!(drain_phone(&mut phone).is_empty());
    }

    #[test]
    fn new_token_disconnects_phones() {
        let (app, mut od) = app();
        let (tx, mut phone) = mpsc::unbounded_channel();
        let s = attach(&app, "pb-abc", "PebbleDeck", CAPS, tx);
        drain_phone(&mut phone);
        drain(&mut od);
        let token = app.regenerate_token();
        assert_ne!(token, "AAAA-BBBB-CCCC-DDDD");
        let msgs = drain_phone(&mut phone);
        assert_eq!(msgs[0]["code"], "token");
        assert_eq!(msgs[0]["closed"], true);
        assert!(!app.key("pb-abc", s, 0, true), "revoked sessions can't press keys");
        assert!(app.detach("pb-abc", s).is_some(), "but still detach normally");
        let saved = drain(&mut od);
        assert_eq!(saved[0]["event"], "setGlobalSettings");
        assert_eq!(saved[0]["payload"]["token"], token);
    }

    #[test]
    fn settings_interface_opens_the_page() {
        let (app, mut od) = app();
        app.on_opendeck_event(&json!({ "event": "showSettingsInterface" }));
        assert_eq!(drain(&mut od)[0]["payload"]["url"], "http://127.0.0.1:16630/");
    }
}
