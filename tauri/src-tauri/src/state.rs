//! Shared shell state.
//!
//! Every lock here is short-lived and every store owns its own file. The page never
//! gets a direct handle: commands validate, mutate, persist, and return copies.

use serde::Serialize;
use serde_json::{Map, Value};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use crate::prefs::PrefsStore;
use crate::stores::{NotesStore, WhitelistStore};

#[derive(Debug, Clone, Serialize)]
pub struct Failure {
    pub reason: String,
    pub detail: String,
    pub at: u64,
}

pub struct AppState {
    pub prefs: Mutex<PrefsStore>,
    pub whitelist: Mutex<WhitelistStore>,
    pub notes: Mutex<NotesStore>,
    /// Injected into the main-frame bridge only. A cross-origin iframe cannot read it,
    /// and every command refuses without it. This is the mitigation for the documented
    /// Linux limitation that Tauri cannot tell an iframe request from the window itself.
    pub nonce: String,
    pub injections: AtomicU64,
    pub last_failure: Mutex<Option<Failure>>,
    pub page_snapshot: Mutex<Option<Value>>,
}

fn new_nonce() -> String {
    let mut bytes = [0u8; 16];
    // getrandom failing is not a recoverable state: without a nonce the bridge has no
    // iframe boundary at all.
    getrandom::fill(&mut bytes).expect("OS randomness is required for the IPC nonce");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl AppState {
    pub fn load(dir: &Path) -> Self {
        Self {
            prefs: Mutex::new(PrefsStore::load(dir)),
            whitelist: Mutex::new(WhitelistStore::load(dir)),
            notes: Mutex::new(NotesStore::load(dir)),
            nonce: new_nonce(),
            injections: AtomicU64::new(0),
            last_failure: Mutex::new(None),
            page_snapshot: Mutex::new(None),
        }
    }

    /// Constant-time comparison: the nonce is not a long-term secret, but a page that
    /// can time the rejection should not learn it a byte at a time.
    pub fn check_nonce(&self, nonce: &str) -> Result<(), String> {
        if constant_time_eq(nonce.as_bytes(), self.nonce.as_bytes()) {
            Ok(())
        } else {
            Err("invalid session nonce".into())
        }
    }

    /// The synchronous state the page shim expects before any script runs (C4).
    pub fn bootstrap(&self) -> Map<String, Value> {
        let mut out = Map::new();
        out.insert(
            "prefs".into(),
            Value::Object(self.prefs.lock().map(|p| p.shared()).unwrap_or_default()),
        );
        out.insert(
            "whitelist".into(),
            Value::Object(self.whitelist.lock().map(|w| w.get_all()).unwrap_or_default()),
        );
        out.insert(
            "notes".into(),
            Value::Object(self.notes.lock().map(|n| n.get_all()).unwrap_or_default()),
        );
        out
    }

    pub fn record_injection(&self) -> u64 {
        self.injections.fetch_add(1, Ordering::Relaxed) + 1
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nonce_comparison_is_exact() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
        assert!(!constant_time_eq(b"", b"a"));
    }

    #[test]
    fn generated_nonces_are_hex_and_unique() {
        let a = new_nonce();
        let b = new_nonce();
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }
}
