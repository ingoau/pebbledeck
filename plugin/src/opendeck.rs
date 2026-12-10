//! Connection to OpenDeck: the plugin WebSocket on localhost that OpenDeck
//! passes on the command line (`-port`, `-pluginUUID`, `-registerEvent`).

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

/// Command-line arguments OpenDeck (and the Stream Deck SDK) start plugins with.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Args {
    pub port: u16,
    pub uuid: String,
    pub register_event: String,
}

impl Args {
    pub fn parse<I: IntoIterator<Item = String>>(args: I) -> Result<Args, String> {
        let mut out = Args::default();
        let mut it = args.into_iter();
        while let Some(flag) = it.next() {
            let mut value = || it.next().ok_or(format!("missing value for {flag}"));
            match flag.as_str() {
                "-port" => out.port = value()?.parse().map_err(|_| "bad -port".to_string())?,
                "-pluginUUID" => out.uuid = value()?,
                "-registerEvent" => out.register_event = value()?,
                "-info" => {
                    value()?;
                }
                _ => {}
            }
        }
        if out.port == 0 || out.uuid.is_empty() || out.register_event.is_empty() {
            return Err("expected -port, -pluginUUID and -registerEvent (run me from OpenDeck)".into());
        }
        Ok(out)
    }
}

/// Sends events to OpenDeck. Cheap to clone.
#[derive(Clone)]
pub struct OpenDeck {
    tx: mpsc::UnboundedSender<String>,
}

impl OpenDeck {
    /// Queue an event; false if the connection to OpenDeck is gone.
    pub fn send(&self, event: Value) -> bool {
        self.tx.send(event.to_string()).is_ok()
    }

    #[cfg(test)]
    pub fn for_test() -> (OpenDeck, mpsc::UnboundedReceiver<String>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (OpenDeck { tx }, rx)
    }
}

/// Connect and register. Returns the sender and a stream of the events
/// OpenDeck sends; that stream ends when OpenDeck goes away.
pub async fn connect(args: &Args) -> Result<(OpenDeck, mpsc::UnboundedReceiver<Value>), String> {
    let url = format!("ws://127.0.0.1:{}", args.port);
    let (socket, _) = tokio_tungstenite::connect_async(&url)
        .await
        .map_err(|e| format!("can't connect to OpenDeck at {url}: {e}"))?;
    let (mut sink, mut stream) = socket.split();

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let (in_tx, in_rx) = mpsc::unbounded_channel::<Value>();

    let register = json!({ "event": args.register_event, "uuid": args.uuid }).to_string();
    sink.send(Message::text(register))
        .await
        .map_err(|e| format!("can't register with OpenDeck: {e}"))?;

    tokio::spawn(async move {
        while let Some(text) = out_rx.recv().await {
            if sink.send(Message::text(text)).await.is_err() {
                break;
            }
        }
    });
    tokio::spawn(async move {
        while let Some(Ok(msg)) = stream.next().await {
            if let Message::Text(text) = msg {
                match serde_json::from_str::<Value>(&text) {
                    Ok(v) => {
                        if in_tx.send(v).is_err() {
                            break;
                        }
                    }
                    Err(e) => crate::log!("ignoring bad JSON from OpenDeck: {e}"),
                }
            }
        }
    });

    Ok((OpenDeck { tx: out_tx }, in_rx))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_opendeck_arguments() {
        let args = Args::parse(strings(&[
            "-port", "57116", "-pluginUUID", "io.github.ingoau.pebbledeck", "-registerEvent", "registerPlugin",
            "-info", "{\"x\":1}",
        ]))
        .unwrap();
        assert_eq!(args.port, 57116);
        assert_eq!(args.uuid, "io.github.ingoau.pebbledeck");
        assert_eq!(args.register_event, "registerPlugin");
    }

    #[test]
    fn rejects_missing_arguments() {
        assert!(Args::parse(strings(&["-port", "1"])).is_err());
        assert!(Args::parse(strings(&["-port"])).is_err());
        assert!(Args::parse(strings(&[])).is_err());
    }
}
