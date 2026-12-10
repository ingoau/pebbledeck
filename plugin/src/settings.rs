//! Plugin settings, kept in OpenDeck's global settings for the plugin so they
//! survive plugin updates.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_PORT: u16 = 16630;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
    pub token: String,
    pub port: u16,
}

impl Settings {
    /// Settings from what OpenDeck stored, filling in anything missing or
    /// broken. The flag says whether anything was filled in (so they should
    /// be saved).
    pub fn from_stored(stored: &Value) -> (Settings, bool) {
        let mut changed = false;
        let token = match stored["token"].as_str() {
            Some(t) if crate::token::is_valid(t) => t.to_owned(),
            _ => {
                changed = true;
                crate::token::generate()
            }
        };
        let port = match stored["port"].as_u64() {
            Some(p) if (1024..=65535).contains(&p) => p as u16,
            _ => {
                changed = true;
                DEFAULT_PORT
            }
        };
        (Settings { token, port }, changed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn fills_in_missing_settings() {
        let (s, changed) = Settings::from_stored(&json!({}));
        assert!(changed);
        assert!(crate::token::is_valid(&s.token));
        assert_eq!(s.port, DEFAULT_PORT);

        let (s, changed) = Settings::from_stored(&json!({ "token": "AAAA-BBBB-CCCC-DDDD", "port": 20000 }));
        assert!(!changed);
        assert_eq!(s, Settings { token: "AAAA-BBBB-CCCC-DDDD".into(), port: 20000 });

        let (s, changed) = Settings::from_stored(&json!({ "token": "nope", "port": 80 }));
        assert!(changed);
        assert_ne!(s.token, "nope");
        assert_eq!(s.port, DEFAULT_PORT);
    }
}
