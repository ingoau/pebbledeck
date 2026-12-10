//! PebbleDeck: an OpenDeck device plugin that makes a Pebble watch an
//! OpenDeck device. The watch app's phone side (PebbleKit JS) connects here
//! over WebSocket; this plugin registers the watch with OpenDeck, forwards
//! its key presses and sends it the key images.

mod convert;
mod limits;
mod opendeck;
mod page;
mod server;
mod settings;
mod state;
mod token;

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

/// Log a line to stderr, which OpenDeck writes to the plugin's log file.
#[macro_export]
macro_rules! log {
    ($($arg:tt)*) => {
        eprintln!("{} {}", $crate::timestamp(), format!($($arg)*))
    };
}

/// HH:MM:SS UTC.
pub fn timestamp() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    format!("{:02}:{:02}:{:02}", secs / 3600 % 24, secs / 60 % 60, secs % 60)
}

/// How long to wait for OpenDeck to send our saved settings.
const SETTINGS_TIMEOUT: Duration = Duration::from_secs(5);

#[tokio::main]
async fn main() {
    let args = match opendeck::Args::parse(std::env::args().skip(1)) {
        Ok(args) => args,
        Err(e) => {
            eprintln!("pebbledeck: {e}");
            std::process::exit(2);
        }
    };
    log!("PebbleDeck plugin {} starting", env!("CARGO_PKG_VERSION"));

    let (od, mut events) = match opendeck::connect(&args).await {
        Ok(c) => c,
        Err(e) => {
            log!("{e}");
            std::process::exit(1);
        }
    };

    // Load the settings before listening, since they hold the port.
    od.send(json!({ "event": "getGlobalSettings", "context": args.uuid }));
    let mut early = vec![];
    let deadline = tokio::time::Instant::now() + SETTINGS_TIMEOUT;
    let stored = loop {
        match tokio::time::timeout_at(deadline, events.recv()).await {
            Ok(Some(ev)) if ev["event"] == "didReceiveGlobalSettings" => break Some(ev["payload"]["settings"].clone()),
            Ok(Some(ev)) => early.push(ev),
            Ok(None) => {
                log!("OpenDeck closed the connection");
                return;
            }
            Err(_) => {
                // Carry on with defaults, but don't save them over the real
                // settings: those are adopted if they turn up later.
                log!("OpenDeck didn't send the saved settings yet; using defaults for now");
                break None;
            }
        }
    };
    let loaded = stored.is_some();
    let (settings, changed) = settings::Settings::from_stored(&stored.unwrap_or(Value::Null));
    if loaded && changed {
        od.send(json!({ "event": "setGlobalSettings", "context": args.uuid, "payload": settings }));
    }

    let app = state::App::new(od, args.uuid.clone(), settings, loaded);
    tokio::spawn(server::run(app.clone()));
    for ev in early {
        app.on_opendeck_event(&ev);
    }
    while let Some(ev) = events.recv().await {
        app.on_opendeck_event(&ev);
    }
    log!("OpenDeck closed the connection; exiting");
}
