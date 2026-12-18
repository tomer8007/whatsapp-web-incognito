//! Whitelist and ephemeral-notes stores.
//!
//! Ports of `shared/jid_utils.js` normalisation plus the storage half of
//! `app/electron/whitelist_manager.js` and `app/electron/ephemeral_notes.js`.
//! The page still owns the UI semantics; the shell owns persistence, and both
//! sides key entries by the same normalised JID.

use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// Exact port of `WAIJidUtils.normalizeJid` (suffix lowercased, prefix preserved,
/// device suffix stripped, `s.whatsapp.net` folded to `c.us`, bare number → `@c.us`).
pub fn normalize_jid(jid: &str) -> String {
    let trimmed = jid.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let (prefix, suffix) = match trimmed.find('@') {
        Some(i) => (&trimmed[..i], trimmed[i + 1..].to_lowercase()),
        None => (trimmed, "c.us".to_string()),
    };
    let suffix = if suffix == "s.whatsapp.net" { "c.us".to_string() } else { suffix };
    let prefix = match prefix.find(':') {
        Some(i) => &prefix[..i],
        None => prefix,
    };
    if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}@{suffix}")
    }
}

fn write_json_atomic(file: &Path, value: &Value) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = file.with_extension("json.tmp");
    fs::write(&tmp, format!("{}\n", serde_json::to_string_pretty(value)?))?;
    fs::rename(&tmp, file)
}

fn read_json_map(file: &Path) -> Map<String, Value> {
    let raw = match fs::read_to_string(file) {
        Ok(raw) => raw,
        Err(_) => return Map::new(),
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Object(map)) => map,
        Ok(_) | Err(_) => {
            let bak = file.with_extension("json.corrupt");
            let _ = fs::rename(file, &bak);
            eprintln!("[store] unreadable {}; kept at {}", file.display(), bak.display());
            Map::new()
        }
    }
}

// ---------------------------------------------------------------- whitelist

pub const RULES: [&str; 3] = ["always", "never", "default"];

pub struct WhitelistStore {
    file: PathBuf,
    rules: BTreeMap<String, String>,
}

impl WhitelistStore {
    pub fn load(dir: &Path) -> Self {
        let file = dir.join("whitelist.json");
        let mut rules = BTreeMap::new();
        for (key, value) in read_json_map(&file) {
            let jid = normalize_jid(&key);
            let Some(rule) = value.as_str() else { continue };
            if !jid.is_empty() && RULES.contains(&rule) && rule != "default" {
                rules.insert(jid, rule.to_string());
            }
        }
        Self { file, rules }
    }

    pub fn get_all(&self) -> Map<String, Value> {
        self.rules
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect()
    }

    /// Returns the authoritative map after the change.
    pub fn set(&mut self, jid: &str, rule: &str) -> Result<Map<String, Value>, String> {        if !RULES.contains(&rule) {
            return Err(format!("invalid whitelist rule: {rule}"));
        }
        let jid = normalize_jid(jid);
        if jid.is_empty() {
            return Err("cannot set whitelist rule: JID cannot be empty".into());
        }
        if rule == "default" {
            self.rules.remove(&jid);
        } else {
            self.rules.insert(jid, rule.to_string());
        }
        if let Err(e) = write_json_atomic(&self.file, &Value::Object(self.get_all())) {
            eprintln!("[whitelist] save failed: {e}");
        }
        Ok(self.get_all())
    }

    /// One-shot import: add entries the store does not already have.
    /// Returns (added, kept). Existing rules always win.
    pub fn import_missing(&mut self, incoming: &Map<String, Value>) -> (usize, usize) {
        let mut added = 0;
        let mut kept = 0;
        for (key, value) in incoming {
            let jid = normalize_jid(key);
            let Some(rule) = value.as_str() else { continue };
            if jid.is_empty() || rule == "default" || !RULES.contains(&rule) {
                continue;
            }
            if self.rules.contains_key(&jid) {
                kept += 1;
                continue;
            }
            self.rules.insert(jid, rule.to_string());
            added += 1;
        }
        if added > 0 {
            let _ = write_json_atomic(&self.file, &Value::Object(self.get_all()));
        }
        (added, kept)
    }
}

// ---------------------------------------------------------------- notes

/// Deliberately generous caps. Electron stores unbounded notes; a hostile page
/// should not be able to turn the prefs directory into an unbounded write target,
/// but a real chat note is kilobytes, not megabytes.
pub const MAX_NOTE_BYTES: usize = 1024 * 1024;
pub const MAX_NOTES: usize = 10_000;

pub struct NotesStore {
    file: PathBuf,
    notes: BTreeMap<String, String>,
}

impl NotesStore {
    pub fn load(dir: &Path) -> Self {
        let file = dir.join("ephemeral-notes.json");
        let mut notes = BTreeMap::new();
        for (key, value) in read_json_map(&file) {
            let jid = normalize_jid(&key);
            if jid.is_empty() {
                continue;
            }
            let note = match value {
                Value::String(s) => s,
                Value::Null => continue,
                other => other.to_string(),
            };
            if !note.is_empty() {
                notes.insert(jid, note);
            }
        }
        Self { file, notes }
    }

    pub fn get_all(&self) -> Map<String, Value> {
        self.notes
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect()
    }

    pub fn set(&mut self, jid: &str, note: &str) -> Result<Map<String, Value>, String> {
        let jid = normalize_jid(jid);
        if jid.is_empty() {
            return Err("cannot set ephemeral note: JID cannot be empty".into());
        }
        if note.len() > MAX_NOTE_BYTES {
            return Err(format!("note exceeds {MAX_NOTE_BYTES} bytes"));
        }
        if note.is_empty() {
            self.notes.remove(&jid);
        } else {
            if !self.notes.contains_key(&jid) && self.notes.len() >= MAX_NOTES {
                return Err(format!("too many notes (max {MAX_NOTES})"));
            }
            self.notes.insert(jid, note.to_string());
        }
        self.persist();
        Ok(self.get_all())
    }

    pub fn delete(&mut self, jid: &str) -> Map<String, Value> {
        let jid = normalize_jid(jid);
        if !jid.is_empty() {
            self.notes.remove(&jid);
        }
        self.persist();
        self.get_all()
    }

    pub fn clear(&mut self) -> Map<String, Value> {
        self.notes.clear();
        self.persist();
        self.get_all()
    }

    fn persist(&self) {
        if let Err(e) = write_json_atomic(&self.file, &Value::Object(self.get_all())) {
            eprintln!("[notes] save failed: {e}");
        }
    }

    /// One-shot import: add entries the store does not already have.
    /// Returns (added, kept, rejected). Existing notes always win.
    pub fn import_missing(&mut self, incoming: &Map<String, Value>) -> (usize, usize, usize) {
        let mut added = 0;
        let mut kept = 0;
        let mut rejected = 0;
        for (key, value) in incoming {
            let jid = normalize_jid(key);
            let Some(note) = value.as_str() else {
                rejected += 1;
                continue;
            };
            if jid.is_empty() || note.is_empty() || note.len() > MAX_NOTE_BYTES {
                rejected += 1;
                continue;
            }
            if self.notes.contains_key(&jid) {
                kept += 1;
                continue;
            }
            if self.notes.len() >= MAX_NOTES {
                rejected += 1;
                continue;
            }
            self.notes.insert(jid, note.to_string());
            added += 1;
        }
        if added > 0 {
            self.persist();
        }
        (added, kept, rejected)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jid_normalisation_matches_the_shared_js_vectors() {
        assert_eq!(normalize_jid("12345@s.whatsapp.net"), "12345@c.us");
        assert_eq!(normalize_jid("12345:3@s.whatsapp.net"), "12345@c.us");
        assert_eq!(normalize_jid("12345"), "12345@c.us");
        assert_eq!(normalize_jid("abc@lid"), "abc@lid");
        assert_eq!(normalize_jid("ABC@S.WHATSAPP.NET"), "ABC@c.us");
        assert_eq!(normalize_jid("  "), "");
        assert_eq!(normalize_jid("@c.us"), "");
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wai-store-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn whitelist_normalises_and_persists() {
        let dir = temp_dir("wl");
        let mut store = WhitelistStore::load(&dir);
        store.set("12345@s.whatsapp.net", "always").unwrap();
        assert_eq!(store.get_all().get("12345@c.us"), Some(&Value::String("always".into())));

        let reloaded = WhitelistStore::load(&dir);
        assert_eq!(reloaded.get_all().get("12345@c.us"), Some(&Value::String("always".into())));

        let mut store = reloaded;
        store.set("12345@c.us", "default").unwrap();
        assert!(store.get_all().is_empty());
        assert!(store.set("12345@c.us", "sometimes").is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn notes_set_delete_clear_and_caps() {
        let dir = temp_dir("notes");
        let mut store = NotesStore::load(&dir);
        store.set("12345@s.whatsapp.net", "hello").unwrap();
        assert_eq!(store.get_all().get("12345@c.us"), Some(&Value::String("hello".into())));
        store.set("12345@c.us", "").unwrap();
        assert!(store.get_all().is_empty());
        store.set("1@c.us", "a").unwrap();
        assert!(store.clear().is_empty());
        assert!(store.set("1@c.us", &"x".repeat(MAX_NOTE_BYTES + 1)).is_err());
        let _ = fs::remove_dir_all(dir);
    }
}
