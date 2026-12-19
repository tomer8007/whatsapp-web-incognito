//! One-shot import of the Electron shell's settings.
//!
//! The WhatsApp web session cannot be migrated: Electron is Chromium (LevelDB,
//! OSCrypt-wrapped cookies), Tauri is WebKitGTK (SQLite, its own cookie store), and the
//! linked-device keys live in that profile. Decision: the user re-scans the QR.
//!
//! What CAN move is the plain-JSON settings: `prefs.json`, `whitelist.json` and
//! `ephemeral-notes.json` under Electron's `userData` (named `WAIncognito` by
//! `app.setName`, not by productName). Import is one-shot, backed up, marker-guarded,
//! and never overwrites a non-default Tauri setting. The Electron directory is only
//! read.
//!
//! The `{version, data}` wrapper around the maps is unwrapped exactly like
//! `readJsonMap` in `app/electron/main.js`; copying it verbatim would make Tauri treat
//! `version` and `data` as JIDs.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::prefs::{self, PrefsStore};
use crate::stores::{NotesStore, WhitelistStore};

pub const MARKER: &str = "electron-import.json";
const MARKER_SCHEMA: u64 = 1;
const MAX_JSON_BYTES: u64 = 10 * 1024 * 1024;
const SOURCE_FILES: [&str; 3] = ["prefs.json", "whitelist.json", "ephemeral-notes.json"];
const TARGET_FILES: [&str; 3] = ["prefs.json", "whitelist.json", "ephemeral-notes.json"];

pub fn run(config_dir: &Path) {
    let env: HashMap<String, String> = std::env::vars().collect();
    run_with_env(config_dir, &env);
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn config_base(env: &HashMap<String, String>) -> PathBuf {
    let non_empty = |key: &str| env.get(key).filter(|v| !v.is_empty()).cloned();
    if cfg!(target_os = "windows") {
        return non_empty("APPDATA").map(PathBuf::from).unwrap_or_default();
    }
    if cfg!(target_os = "macos") {
        return non_empty("HOME")
            .map(|h| PathBuf::from(h).join("Library").join("Application Support"))
            .unwrap_or_default();
    }
    non_empty("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| non_empty("HOME").map(|h| PathBuf::from(h).join(".config")))
        .unwrap_or_default()
}

fn candidates(env: &HashMap<String, String>) -> Vec<PathBuf> {
    if let Some(over) = env.get("WAI_ELECTRON_USERDATA").filter(|v| !v.is_empty()) {
        return vec![PathBuf::from(over)];
    }
    let base = config_base(env);
    // WAIncognito is today's app.setName; the product name is a defensive alias for
    // older or renamed installs.
    ["WAIncognito", "Whatsapp Incognito"]
        .iter()
        .map(|name| base.join(name))
        .collect()
}

fn has_settings(dir: &Path) -> bool {
    SOURCE_FILES.iter().any(|f| dir.join(f).is_file())
}

fn pick_source(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates
        .iter()
        .filter(|dir| dir.is_dir() && has_settings(dir))
        .max_by_key(|dir| {
            fs::metadata(dir.join("prefs.json"))
                .or_else(|_| fs::metadata(dir))
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0)
        })
        .cloned()
}

fn read_json(file: &Path) -> Option<Value> {
    // Refuse symlinks and oversized files: the source path is user-controlled.
    let meta = fs::symlink_metadata(file).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_JSON_BYTES {
        return None;
    }
    let raw = fs::read_to_string(file).ok()?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()
}

/// Exact port of `readJsonMap` in `app/electron/main.js`.
fn read_json_map(file: &Path) -> Map<String, Value> {
    match read_json(file) {
        Some(Value::Object(map)) => match map.get("data") {
            Some(Value::Object(data)) => data.clone(),
            _ => map,
        },
        _ => Map::new(),
    }
}

fn write_atomic(path: &Path, value: &Value) {
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let tmp = path.with_extension("json.tmp");
    if fs::write(&tmp, format!("{}\n", serde_json::to_string_pretty(value).unwrap())).is_ok() {
        let _ = fs::rename(&tmp, path);
    }
}

fn read_marker(config_dir: &Path) -> Option<Value> {
    read_json(&config_dir.join(MARKER))
}

fn marker_done(marker: &Value) -> bool {
    let schema = marker.get("schema").and_then(Value::as_u64).unwrap_or(0);
    let status = marker.get("status").and_then(Value::as_str).unwrap_or("");
    schema >= MARKER_SCHEMA && status != "failed"
}

fn import_prefs(source: &Path, config_dir: &Path) -> Value {
    let Some(json) = read_json(&source.join("prefs.json")) else {
        return json!({ "status": "absent-or-unreadable" });
    };
    let Some(stored) = json.get("prefs").and_then(Value::as_object) else {
        return json!({ "status": "invalid", "reason": "no prefs object" });
    };

    let mut store = PrefsStore::load(config_dir);
    let defaults = prefs::defaults_all();
    let mut patch = Map::new();
    let mut kept = Vec::new();
    let mut invalid = Vec::new();
    for (key, value) in stored {
        let Some(default) = defaults.get(key) else {
            invalid.push(key.clone());
            continue;
        };
        // Never overwrite a value the user already changed in the Tauri shell.
        if store.get(key) != Some(default) {
            kept.push(key.clone());
            continue;
        }
        match prefs::coerce(key, value, Some(default)) {
            Some(next) if next != *default => {
                patch.insert(key.clone(), next);
            }
            Some(_) => {}
            None => invalid.push(key.clone()),
        }
    }
    let applied: Vec<String> = patch.keys().cloned().collect();
    if !patch.is_empty() {
        store.set_any(&patch);
    }
    json!({ "status": "imported", "applied": applied, "kept": kept, "invalid": invalid })
}

fn import_whitelist(source: &Path, config_dir: &Path) -> Value {
    if !source.join("whitelist.json").is_file() {
        return json!({ "status": "absent" });
    }
    let incoming = read_json_map(&source.join("whitelist.json"));
    let (added, kept) = WhitelistStore::load(config_dir).import_missing(&incoming);
    json!({ "status": "imported", "added": added, "kept": kept })
}

fn import_notes(source: &Path, config_dir: &Path) -> Value {
    if !source.join("ephemeral-notes.json").is_file() {
        return json!({ "status": "absent" });
    }
    let incoming = read_json_map(&source.join("ephemeral-notes.json"));
    let (added, kept, rejected) = NotesStore::load(config_dir).import_missing(&incoming);
    json!({ "status": "imported", "added": added, "kept": kept, "rejected": rejected })
}

fn backup(source: &Path, config_dir: &Path, stamp: u64) -> std::io::Result<PathBuf> {
    let dir = config_dir
        .join("migration-backup")
        .join(format!("electron-{stamp}"));
    fs::create_dir_all(dir.join("source"))?;
    fs::create_dir_all(dir.join("target"))?;
    for file in SOURCE_FILES {
        let from = source.join(file);
        if from.is_file() {
            fs::copy(&from, dir.join("source").join(file))?;
        }
    }
    for file in TARGET_FILES {
        let from = config_dir.join(file);
        if from.is_file() {
            fs::copy(&from, dir.join("target").join(file))?;
        }
    }
    Ok(dir)
}

pub fn run_with_env(config_dir: &Path, env: &HashMap<String, String>) {
    if let Some(marker) = read_marker(config_dir) {
        if marker_done(&marker) {
            return;
        }
    }
    let all = candidates(env);
    let Some(source) = pick_source(&all) else {
        // No marker on purpose: an Electron install may appear later.
        return;
    };

    let stamp = now_ms();
    let backup_dir = match backup(&source, config_dir, stamp) {
        Ok(dir) => dir,
        Err(e) => {
            eprintln!("[wai] migration: backup failed, not importing ({e})");
            write_atomic(
                &config_dir.join(MARKER),
                &json!({ "schema": MARKER_SCHEMA, "status": "failed", "error": e.to_string() }),
            );
            return;
        }
    };

    let files = json!({
        "prefs.json": import_prefs(&source, config_dir),
        "whitelist.json": import_whitelist(&source, config_dir),
        "ephemeral-notes.json": import_notes(&source, config_dir),
    });
    let status = if files
        .as_object()
        .map(|m| m.values().all(|v| v.get("status") == Some(&json!("absent"))))
        .unwrap_or(false)
    {
        "nothing-to-import"
    } else if files
        .as_object()
        .map(|m| {
            m.values().any(|v| {
                v.get("status") == Some(&json!("invalid"))
                    || v.get("status") == Some(&json!("absent-or-unreadable"))
            })
        })
        .unwrap_or(false)
    {
        "partial"
    } else {
        "imported"
    };

    write_atomic(
        &config_dir.join(MARKER),
        &json!({
            "schema": MARKER_SCHEMA,
            "from": "electron",
            "status": status,
            "source": source.display().to_string(),
            "candidates": all.iter().map(|p| p.display().to_string()).collect::<Vec<_>>(),
            "appVersion": env!("CARGO_PKG_VERSION"),
            "at": stamp,
            "backup": backup_dir.display().to_string(),
            "files": files,
        }),
    );
    eprintln!(
        "[wai] migration from {}: {status} (backup {})",
        source.display(),
        backup_dir.display()
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wai-migrate-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(path: &Path, value: &Value) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_string(value).unwrap()).unwrap();
    }

    /// The env var `config_base` reads on this platform, pointed into `root`.
    /// Without this the tests only pass where the fixture happens to sit under
    /// the variable the runner is compiled to read (they failed on Windows,
    /// where `config_base` ignores `XDG_CONFIG_HOME`).
    fn env_for(root: &Path) -> HashMap<String, String> {
        HashMap::from([
            (
                "XDG_CONFIG_HOME".to_string(),
                root.join("xdg").display().to_string(),
            ),
            (
                "APPDATA".to_string(),
                root.join("appdata").display().to_string(),
            ),
            ("HOME".to_string(), root.join("home").display().to_string()),
        ])
    }

    /// Mirrors `config_base` so the fixture lands where the code looks.
    fn config_home(root: &Path) -> PathBuf {
        if cfg!(target_os = "windows") {
            root.join("appdata")
        } else if cfg!(target_os = "macos") {
            root.join("home")
                .join("Library")
                .join("Application Support")
        } else {
            root.join("xdg")
        }
    }

    fn electron_fixture(root: &Path) -> PathBuf {
        let dir = config_home(root).join("WAIncognito");
        write(
            &dir.join("prefs.json"),
            &json!({ "version": 1, "prefs": { "readConfirmationsHook": false, "safetyDelay": 15 } }),
        );
        write(
            &dir.join("whitelist.json"),
            &json!({ "version": 1, "data": { "12345@s.whatsapp.net": "always", "bad": "nope" } }),
        );
        write(
            &dir.join("ephemeral-notes.json"),
            &json!({ "version": 1, "data": { "12345@s.whatsapp.net": "note one", "99@c.us": 42 } }),
        );
        dir
    }

    #[test]
    fn imports_prefs_and_unions_maps_without_overwriting() {
        let root = temp_root("import");
        let src = electron_fixture(&root);
        let config = root.join("config");
        fs::create_dir_all(&config).unwrap();

        // A non-default Tauri value must win over the Electron one.
        let mut existing = PrefsStore::load(&config);
        existing.set_any(&Map::from_iter([("safetyDelay".to_string(), json!(5))]));
        drop(existing);

        run_with_env(&config, &env_for(&root));

        let prefs = PrefsStore::load(&config);
        assert_eq!(prefs.get("readConfirmationsHook"), Some(&json!(false)));
        assert_eq!(prefs.get("safetyDelay"), Some(&json!(5)), "non-default value was overwritten");

        let wl = WhitelistStore::load(&config);
        assert_eq!(wl.get_all().get("12345@c.us"), Some(&json!("always")));
        assert!(!wl.get_all().contains_key("bad"), "invalid rule imported");

        let notes = NotesStore::load(&config);
        assert_eq!(notes.get_all().get("12345@c.us"), Some(&json!("note one")));
        assert!(!notes.get_all().contains_key("99@c.us"), "non-string note imported");

        let marker = read_marker(&config).unwrap();
        assert_eq!(marker["status"], json!("imported"));
        assert!(Path::new(marker["backup"].as_str().unwrap()).is_dir());

        // Source untouched and second run is a no-op.
        let before = fs::read(src.join("prefs.json")).unwrap();
        run_with_env(&config, &env_for(&root));
        let after = fs::read(src.join("prefs.json")).unwrap();
        assert_eq!(before, after);
    }

    #[test]
    fn corrupt_prefs_is_partial_but_maps_still_import() {
        let root = temp_root("partial");
        let src = electron_fixture(&root);
        fs::write(src.join("prefs.json"), "{not json").unwrap();
        let config = root.join("config");
        fs::create_dir_all(&config).unwrap();
        run_with_env(&config, &env_for(&root));

        let marker = read_marker(&config).unwrap();
        assert_eq!(marker["status"], json!("partial"));
        assert_eq!(marker["files"]["whitelist.json"]["added"], json!(1));
        assert_eq!(
            WhitelistStore::load(&config).get_all().get("12345@c.us"),
            Some(&json!("always"))
        );
    }

    #[test]
    fn override_env_picks_an_explicit_source() {
        let root = temp_root("override");
        let src = electron_fixture(&root);
        let config = root.join("config");
        fs::create_dir_all(&config).unwrap();
        let env = HashMap::from([(
            "WAI_ELECTRON_USERDATA".to_string(),
            src.display().to_string(),
        )]);
        run_with_env(&config, &env);
        let marker = read_marker(&config).unwrap();
        assert_eq!(marker["source"], json!(src.display().to_string()));
    }

    #[test]
    fn no_source_leaves_no_marker() {
        let root = temp_root("nosource");
        let config = root.join("config");
        fs::create_dir_all(&config).unwrap();
        run_with_env(&config, &env_for(&root));
        assert!(!config.join(MARKER).exists());
    }
}
