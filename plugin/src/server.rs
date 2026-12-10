//! The network side: phones connect to `/ws` with the pairing token; the
//! settings page (`/`) only opens from the computer itself.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

use crate::convert::{Caps, Format, MAX_SIDE};
use crate::state::{App, KEEP_DEVICE_FOR, NAMESPACE, Out};

/// The phone must say hello (with the token) this soon after connecting.
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
/// Wait before answering a wrong token, to slow down guessing.
const WRONG_TOKEN_DELAY: Duration = Duration::from_secs(1);
/// We ping the phone this often; it pings us as well.
const PING_EVERY: Duration = Duration::from_secs(10);
/// Drop a phone we haven't heard from in this long.
const IDLE_TIMEOUT: Duration = Duration::from_secs(35);
/// Largest message a phone may send (they're all small JSON).
const MAX_MESSAGE: usize = 8 * 1024;
const RETRY_BIND: Duration = Duration::from_secs(10);

pub fn router(app: Arc<App>) -> axum::Router {
    axum::Router::new()
        .route("/", get(page))
        .route("/api/state", get(state))
        .route("/api/token", post(new_token))
        .route("/api/port", post(set_port))
        .route("/ws", get(ws))
        .with_state(app)
}

/// Listen on the configured port (IPv6 and IPv4), moving when it changes.
pub async fn run(app: Arc<App>) {
    let mut settings = app.subscribe_settings();
    loop {
        let port = settings.borrow_and_update().port;
        let tasks = match bind(port).await {
            Ok(listeners) => {
                app.set_listen_error(None);
                crate::log!("listening on port {port}");
                listeners
                    .into_iter()
                    .map(|listener| {
                        let service = router(app.clone()).into_make_service_with_connect_info::<SocketAddr>();
                        tokio::spawn(async move {
                            if let Err(e) = axum::serve(listener, service).await {
                                crate::log!("server stopped: {e}");
                            }
                        })
                    })
                    .collect::<Vec<_>>()
            }
            Err(e) => {
                let msg = format!("Can't listen on port {port}: {e}");
                crate::log!("{msg}");
                app.set_listen_error(Some(msg));
                vec![]
            }
        };
        // Wait for a new port, or retry a failed bind now and then.
        let changed = async {
            loop {
                if settings.changed().await.is_err() {
                    return false;
                }
                if settings.borrow_and_update().port != port {
                    return true;
                }
            }
        };
        let keep_going = if tasks.is_empty() {
            tokio::select! {
                c = changed => c,
                _ = tokio::time::sleep(RETRY_BIND) => true,
            }
        } else {
            changed.await
        };
        for task in tasks {
            task.abort();
        }
        if !keep_going {
            return;
        }
    }
}

async fn bind(port: u16) -> std::io::Result<Vec<TcpListener>> {
    let mut listeners = vec![];
    let v6 = TcpListener::bind((Ipv6Addr::UNSPECIFIED, port)).await;
    let v6_error = match v6 {
        Ok(l) => {
            listeners.push(l);
            None
        }
        Err(e) => Some(e),
    };
    // Where [::] is dual-stack (Linux, macOS) this fails harmlessly; on
    // Windows, or without IPv6, it's what makes IPv4 work.
    match TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).await {
        Ok(l) => listeners.push(l),
        Err(e) if listeners.is_empty() => return Err(v6_error.unwrap_or(e)),
        Err(_) => {}
    }
    Ok(listeners)
}

/// True for requests from this computer addressed to it by a loopback name.
/// Checking Host stops other websites from reaching the page through DNS
/// rebinding.
fn is_local(peer: &SocketAddr, headers: &HeaderMap, port: u16) -> bool {
    if !peer.ip().to_canonical().is_loopback() {
        return false;
    }
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|name| host.eq_ignore_ascii_case(&format!("{name}:{port}")))
}

/// Changes also need a custom header, which a cross-site form or fetch can't
/// send without a CORS preflight we never approve.
fn is_local_write(peer: &SocketAddr, headers: &HeaderMap, port: u16) -> bool {
    is_local(peer, headers, port) && headers.get("x-pebbledeck").is_some_and(|v| v == "1")
}

fn forbidden() -> Response {
    (
        StatusCode::FORBIDDEN,
        "The PebbleDeck settings page only opens on the computer running OpenDeck: \
         open the plugin's settings in OpenDeck.",
    )
        .into_response()
}

async fn page(State(app): State<Arc<App>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Response {
    if !is_local(&peer, &headers, app.settings().port) {
        return forbidden();
    }
    ([(header::CACHE_CONTROL, "no-store")], Html(crate::page::PAGE.as_str())).into_response()
}

/// This computer's network addresses a phone could use, best first.
fn addresses() -> Vec<Value> {
    let mut list: Vec<(u8, String, String)> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback())
        .filter_map(|i| {
            let ip = i.ip();
            let rank = match ip {
                IpAddr::V4(v4) if v4.is_link_local() => return None,
                IpAddr::V4(_) => 0,
                IpAddr::V6(v6) if v6.is_unicast_link_local() => return None,
                IpAddr::V6(_) => 1,
            };
            Some((rank, ip.to_string(), i.name))
        })
        .collect();
    list.sort();
    list.dedup_by(|a, b| a.1 == b.1);
    list.into_iter().map(|(_, ip, name)| json!({ "ip": ip, "interface": name })).collect()
}

fn state_json(app: &App) -> Value {
    let s = app.settings();
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "token": s.token,
        "port": s.port,
        "error": app.listen_error(),
        "addresses": addresses(),
        "devices": app.devices(),
    })
}

async fn state(State(app): State<Arc<App>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Response {
    if !is_local(&peer, &headers, app.settings().port) {
        return forbidden();
    }
    ([(header::CACHE_CONTROL, "no-store")], Json(state_json(&app))).into_response()
}

async fn new_token(State(app): State<Arc<App>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Response {
    if !is_local_write(&peer, &headers, app.settings().port) {
        return forbidden();
    }
    app.regenerate_token();
    crate::log!("new pairing token made from the settings page");
    Json(state_json(&app)).into_response()
}

async fn set_port(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !is_local_write(&peer, &headers, app.settings().port) {
        return forbidden();
    }
    let port = serde_json::from_str::<Value>(&body).ok().and_then(|v| v["port"].as_u64());
    match port {
        Some(p) if (1024..=65535).contains(&p) => {
            app.set_port(p as u16);
            Json(json!({ "port": p })).into_response()
        }
        _ => (StatusCode::BAD_REQUEST, "Port must be a number from 1024 to 65535").into_response(),
    }
}

async fn ws(State(app): State<Arc<App>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, upgrade: WebSocketUpgrade) -> Response {
    upgrade
        .max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| session(app, socket, peer))
}

/// `pb-` plus the watch's ID from the phone, reduced to safe characters.
pub fn device_id(raw: &str) -> Option<String> {
    let clean: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .take(32)
        .collect();
    (clean.len() >= 4).then(|| format!("{NAMESPACE}-{clean}"))
}

pub fn device_name(raw: Option<&str>) -> String {
    let clean: String = raw
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .take(40)
        .collect::<String>()
        .trim()
        .to_owned();
    if clean.is_empty() { "PebbleDeck".to_owned() } else { clean }
}

pub fn caps(msg: &Value) -> Option<Caps> {
    let side = msg["side"].as_u64()?;
    let format = Format::from_wire(msg["fmt"].as_i64()?)?;
    (1..=MAX_SIDE as u64).contains(&side).then_some(Caps { side: side as u32, format })
}

async fn next_text(stream: &mut futures_util::stream::SplitStream<WebSocket>) -> Option<Option<Value>> {
    match stream.next().await? {
        Ok(Message::Text(text)) => Some(serde_json::from_str(&text).ok()),
        Ok(Message::Close(_)) | Err(_) => None,
        Ok(_) => Some(None),
    }
}

async fn session(app: Arc<App>, socket: WebSocket, peer: SocketAddr) {
    let peer_ip = peer.ip().to_canonical().to_string();
    let (mut sink, mut stream) = socket.split();

    let hello = match tokio::time::timeout(HELLO_TIMEOUT, next_text(&mut stream)).await {
        Ok(Some(Some(v))) if v["t"] == "hello" => v,
        _ => {
            let msg = json!({ "t": "error", "code": "hello", "msg": "Expected a hello" });
            let _ = sink.send(Message::text(msg.to_string())).await;
            return;
        }
    };
    if !crate::token::matches(&app.settings().token, hello["token"].as_str().unwrap_or("")) {
        crate::log!("{peer_ip}: wrong pairing token");
        tokio::time::sleep(WRONG_TOKEN_DELAY).await;
        let msg = json!({ "t": "error", "code": "token", "msg": "Wrong pairing token" });
        let _ = sink.send(Message::text(msg.to_string())).await;
        let _ = sink.close().await;
        return;
    }
    if hello["probe"] == true {
        // "Test connection" on the phone: check the token, touch nothing.
        let msg = json!({ "t": "welcome", "v": 1, "probe": true, "version": env!("CARGO_PKG_VERSION") });
        let _ = sink.send(Message::text(msg.to_string())).await;
        let _ = sink.close().await;
        return;
    }
    let Some(device_id) = device_id(hello["id"].as_str().unwrap_or("")) else {
        let msg = json!({ "t": "error", "code": "hello", "msg": "Missing watch ID" });
        let _ = sink.send(Message::text(msg.to_string())).await;
        return;
    };
    let name = device_name(hello["name"].as_str());

    let (tx, mut rx) = mpsc::unbounded_channel::<Out>();
    let session_id = app.attach(&device_id, &name, peer_ip.clone(), caps(&hello), tx.clone());
    crate::log!("{device_id}: connected from {peer_ip} ({name})");

    let mut writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(PING_EVERY);
        ping.tick().await;
        loop {
            tokio::select! {
                out = rx.recv() => match out {
                    Some(Out::Msg(text)) => {
                        if sink.send(Message::text(text)).await.is_err() {
                            break;
                        }
                    }
                    Some(Out::Close(text)) => {
                        let _ = sink.send(Message::text(text)).await;
                        break;
                    }
                    None => break,
                },
                _ = ping.tick() => {
                    if sink.send(Message::text(r#"{"t":"ping"}"#)).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = sink.close().await;
    });

    loop {
        let next = tokio::select! {
            next = tokio::time::timeout(IDLE_TIMEOUT, next_text(&mut stream)) => next,
            _ = &mut writer => break,
        };
        let msg = match next {
            Ok(Some(Some(msg))) => msg,
            Ok(Some(None)) => continue,
            Ok(None) => break,
            Err(_) => {
                crate::log!("{device_id}: no word from the phone, dropping it");
                break;
            }
        };
        let seq = msg["seq"].clone();
        match msg["t"].as_str().unwrap_or("") {
            "key" => {
                let key = msg["k"].as_u64().unwrap_or(u64::MAX) as usize;
                let down = msg["down"].as_bool().unwrap_or(false);
                let ok = app.key(&device_id, session_id, key, down);
                let _ = tx.send(Out::Msg(json!({ "t": "ack", "seq": seq, "ok": ok }).to_string()));
            }
            "dial" => {
                let down = msg["down"].as_bool().unwrap_or(false);
                let ok = app.dial(&device_id, session_id, down);
                let _ = tx.send(Out::Msg(json!({ "t": "ack", "seq": seq, "ok": ok }).to_string()));
            }
            "caps" => app.set_caps(&device_id, session_id, caps(&msg)),
            _ => {}
        }
    }

    writer.abort();
    crate::log!("{device_id}: disconnected");
    if let Some(generation) = app.detach(&device_id, session_id) {
        tokio::spawn(async move {
            tokio::time::sleep(KEEP_DEVICE_FOR).await;
            app.deregister_if_idle(&device_id, generation);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(host: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, host.parse().unwrap());
        h
    }

    #[test]
    fn settings_page_is_local_only() {
        let local: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        let mapped: SocketAddr = "[::ffff:127.0.0.1]:5000".parse().unwrap();
        let remote: SocketAddr = "192.168.1.20:5000".parse().unwrap();
        assert!(is_local(&local, &headers("127.0.0.1:16630"), 16630));
        assert!(is_local(&mapped, &headers("localhost:16630"), 16630));
        assert!(is_local(&local, &headers("[::1]:16630"), 16630));
        assert!(!is_local(&remote, &headers("127.0.0.1:16630"), 16630));
        // DNS rebinding: a local request for someone else's host name.
        assert!(!is_local(&local, &headers("evil.example:16630"), 16630));
        assert!(!is_local(&local, &headers("127.0.0.1:1"), 16630));
        assert!(!is_local(&local, &HeaderMap::new(), 16630));

        let mut h = headers("127.0.0.1:16630");
        assert!(!is_local_write(&local, &h, 16630));
        h.insert("x-pebbledeck", "1".parse().unwrap());
        assert!(is_local_write(&local, &h, 16630));
    }

    #[test]
    fn device_ids_and_names_are_sanitised() {
        assert_eq!(device_id("AbC-123_xyz").as_deref(), Some("pb-abc123xyz"));
        assert_eq!(device_id("a-b"), None);
        assert_eq!(device_id(&"x".repeat(100)).unwrap().len(), 3 + 32);
        assert_eq!(device_name(Some("  Pebble\nTime ")), "PebbleTime");
        assert_eq!(device_name(None), "PebbleDeck");
    }

    #[test]
    fn caps_are_validated() {
        assert_eq!(caps(&json!({ "side": 45, "fmt": 8 })), Some(Caps { side: 45, format: Format::Color }));
        assert_eq!(caps(&json!({ "side": 30, "fmt": 1 })), Some(Caps { side: 30, format: Format::Mono }));
        assert_eq!(caps(&json!({ "side": 0, "fmt": 8 })), None);
        assert_eq!(caps(&json!({ "side": 500, "fmt": 8 })), None);
        assert_eq!(caps(&json!({ "side": 45, "fmt": 4 })), None);
        assert_eq!(caps(&json!({})), None);
    }
}
