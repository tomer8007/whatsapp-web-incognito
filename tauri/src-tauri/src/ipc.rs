//! The `#[tauri::command]` surface.
//!
//! Every command is reachable from the remote WhatsApp origin (that is the point), so
//! every command:
//!   * checks the session nonce injected only into the main frame;
//!   * takes typed, size-capped arguments and rejects everything else;
//!   * touches only the store it owns and returns a copy.
//!
//! The ACL is the outer boundary (`capabilities/main-remote.json` grants exactly the
//! commands in `command_names.rs`), but it is not the only one: a capability is matched
//! against the webview URL, and Tauri cannot distinguish an iframe request from the
//! window on Linux. The nonce is what makes that distinction in practice.

use serde_json::{Map, Value};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;

use crate::state::{AppState, Failure};

const MAX_JID: usize = 512;
const MAX_NOTE: usize = crate::stores::MAX_NOTE_BYTES;
const MAX_EXPORT: usize = 16 * 1024 * 1024;
const MAX_LOG_CHARS: usize = 16 * 1024;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn lock<'a, T>(m: &'a Mutex<T>) -> Result<MutexGuard<'a, T>, String> {
    m.lock().map_err(|_| "internal lock poisoned".to_string())
}

fn object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

fn capped_jid(value: Option<&Value>) -> Result<String, String> {
    let jid = value.and_then(Value::as_str).unwrap_or("");
    if jid.len() > MAX_JID {
        return Err("jid too long".into());
    }
    Ok(jid.to_string())
}

/// Rust -> page push. The payload is JSON-encoded, never interpolated as code.
pub(crate) fn push(app: &AppHandle, name: &str, payload: &Value) {
    let Some(window) = app.get_webview_window("main") else { return };
    let js = format!(
        "try{{window.__WAI_HOST_EVENT__&&window.__WAI_HOST_EVENT__({},{});}}catch(e){{}}",
        serde_json::to_string(name).unwrap_or_else(|_| "\"\"".into()),
        serde_json::to_string(payload).unwrap_or_else(|_| "null".into())
    );
    let _ = window.eval(&js);
}

/// Replay every page-visible store into the current document.
///
/// Initialization scripts re-run on each navigation with the bootstrap literal
/// composed at window creation, so without this a reload would boot the page with
/// stale prefs (a receipt toggle turned on in the tray could silently revert).
pub(crate) fn push_all(app: &AppHandle) {
    let state = app.state::<AppState>();
    let prefs = state.prefs.lock().map(|p| p.shared()).unwrap_or_default();
    push(app, "prefs", &Value::Object(prefs));
    let whitelist = state.whitelist.lock().map(|w| w.get_all()).unwrap_or_default();
    push(app, "whitelist", &Value::Object(whitelist));
    let notes = state.notes.lock().map(|n| n.get_all()).unwrap_or_default();
    push(app, "notes", &Value::Object(notes));
}

// ---------------------------------------------------------------- prefs

#[tauri::command]
pub fn set_prefs(
    app: AppHandle,
    state: State<'_, AppState>,
    nonce: String,
    patch: Map<String, Value>,
) -> Result<Value, String> {
    state.check_nonce(&nonce)?;
    let result = lock(&state.prefs)?.set_shared(&patch);
    let shared = Value::Object(lock(&state.prefs)?.shared());
    push(&app, "prefs", &shared);
    crate::tray::sync_checks(&app);
    crate::tray::sync_choices(&app);
    crate::tray::sync_pin(&app);
    // Never echo shell-scope keys (autostart) back to the page, even though the store
    // holds them: the page only ever sees the shared view.
    Ok(serde_json::json!({
        "prefs": shared,
        "applied": result.applied,
        "rejected": result.rejected,
    }))
}

#[tauri::command]
pub fn reset_prefs(
    app: AppHandle,
    state: State<'_, AppState>,
    nonce: String,
) -> Result<Value, String> {
    state.check_nonce(&nonce)?;
    let enabled = {
        let mut store = lock(&state.prefs)?;
        store.reset();
        store.get("autostart").and_then(Value::as_bool).unwrap_or(false)
    };
    crate::autostart::apply(enabled);
    let shared = lock(&state.prefs)?.shared();
    push(&app, "prefs", &Value::Object(shared.clone()));
    crate::tray::sync_checks(&app);
    crate::tray::sync_choices(&app);
    crate::tray::sync_pin(&app);
    Ok(Value::Object(shared))
}

// ---------------------------------------------------------------- whitelist

#[tauri::command]
pub fn whitelist_get(state: State<'_, AppState>, nonce: String) -> Result<Value, String> {
    state.check_nonce(&nonce)?;
    Ok(Value::Object(lock(&state.whitelist)?.get_all()))
}

#[tauri::command]
pub fn whitelist_set(
    app: AppHandle,
    state: State<'_, AppState>,
    nonce: String,
    payload: Value,
) -> Result<Value, String> {
    state.check_nonce(&nonce)?;
    let obj = object(&payload).ok_or("payload must be an object")?;
    let jid = capped_jid(obj.get("jid"))?;
    let rule = obj.get("rule").and_then(Value::as_str).unwrap_or("");
    let rules = lock(&state.whitelist)?.set(&jid, rule)?;
    let value = Value::Object(rules);
    push(&app, "whitelist", &value);
    Ok(value)
}

// ---------------------------------------------------------------- notes

#[tauri::command]
pub fn notes_get(state: State<'_, AppState>, nonce: String) -> Result<Value, String> {
    state.check_nonce(&nonce)?;
    Ok(Value::Object(lock(&state.notes)?.get_all()))
}

#[tauri::command]
pub fn notes_set(
    app: AppHandle,
    state: State<'_, AppState>,
    nonce: String,
    payload: Value,
) -> Result<Value, String> {
    state.check_nonce(&nonce)?;
    let obj = object(&payload).ok_or("payload must be an object")?;
    let jid = capped_jid(obj.get("jid"))?;
    let note = obj.get("note").and_then(Value::as_str).unwrap_or("");
    if note.len() > MAX_NOTE {
        return Err("note too large".into());
    }
    let notes = lock(&state.notes)?.set(&jid, note)?;
    let value = Value::Object(notes);
    push(&app, "notes", &value);
    Ok(value)
}

#[tauri::command]
pub fn notes_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    nonce: String,
    payload: Value,
) -> Result<Value, String> {
    state.check_nonce(&nonce)?;
    let obj = object(&payload).ok_or("payload must be an object")?;
    let jid = capped_jid(obj.get("jid"))?;
    let notes = lock(&state.notes)?.delete(&jid);
    let value = Value::Object(notes);
    push(&app, "notes", &value);
    Ok(value)
}

#[tauri::command]
pub fn notes_clear(
    app: AppHandle,
    state: State<'_, AppState>,
    nonce: String,
) -> Result<Value, String> {
    state.check_nonce(&nonce)?;
    let notes = lock(&state.notes)?.clear();
    let value = Value::Object(notes);
    push(&app, "notes", &value);
    Ok(value)
}

// ---------------------------------------------------------------- export

#[tauri::command]
pub async fn export_ephemeral_chat(
    app: AppHandle,
    state: State<'_, AppState>,
    nonce: String,
    markdown: String,
    suggested_name: String,
) -> Result<Value, String> {
    state.check_nonce(&nonce)?;
    if markdown.len() > MAX_EXPORT {
        return Err("export too large".into());
    }
    let name = suggested_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect::<String>();
    let name = if name.is_empty() { "whatsapp-chat-sanitized.md".to_string() } else { name };

    let mut builder = app.dialog().file().set_file_name(&name);
    if let Ok(downloads) = app.path().download_dir() {
        builder = builder.set_directory(downloads);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.save_file(move |path| {
        let _ = tx.send(path);
    });
    let chosen = rx.await.map_err(|e| e.to_string())?;
    let Some(chosen) = chosen else {
        return Ok(serde_json::json!({ "ok": false, "canceled": true }));
    };
    let path = chosen.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, markdown).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": true, "filePath": path }))
}

// ---------------------------------------------------------------- telemetry

#[tauri::command]
pub fn page_state(
    app: AppHandle,
    state: State<'_, AppState>,
    nonce: String,
    snapshot: Value,
) -> Result<(), String> {
    state.check_nonce(&nonce)?;
    let event = snapshot.get("event").and_then(Value::as_str).unwrap_or("");
    let watchdog = app.state::<crate::watchdog::Watchdog>();
    match event {
        "booted" => {
            watchdog.note_injected();
            let n = state.record_injection();
            eprintln!("[wai] injection #{n} booted in the page world");
        }
        "hook-armed" => {
            let generation = snapshot.get("generation").and_then(Value::as_u64).unwrap_or(0);
            watchdog.note_hook_armed(generation);
            eprintln!("[wai] WebSocket hook armed, generation {generation}");
        }
        _ => {}
    }
    *lock(&state.page_snapshot)? = Some(snapshot);
    Ok(())
}

#[tauri::command]
pub fn report_failure(
    app: AppHandle,
    state: State<'_, AppState>,
    nonce: String,
    reason: String,
    detail: String,
) -> Result<(), String> {
    state.check_nonce(&nonce)?;
    let reason = reason.chars().take(MAX_LOG_CHARS).collect::<String>();
    let detail = detail.chars().take(MAX_LOG_CHARS).collect::<String>();
    eprintln!("[wai] page reported a failure: {reason} {detail}");
    app.state::<crate::watchdog::Watchdog>().note_failure(&reason);
    *lock(&state.last_failure)? = Some(Failure { reason, detail, at: now_ms() });
    Ok(())
}

#[tauri::command]
pub fn log(
    state: State<'_, AppState>,
    nonce: String,
    level: String,
    args: Vec<String>,
) -> Result<(), String> {
    state.check_nonce(&nonce)?;
    let text = args.join(" ");
    let text: String = text.chars().take(MAX_LOG_CHARS).collect();
    match level.as_str() {
        "error" => eprintln!("[wai:page:error] {text}"),
        "warn" => eprintln!("[wai:page:warn] {text}"),
        _ => eprintln!("[wai:page] {text}"),
    }
    Ok(())
}

#[tauri::command]
pub fn send_notification(
    app: AppHandle,
    state: State<'_, AppState>,
    nonce: String,
    data: Value,
) -> Result<(), String> {
    state.check_nonce(&nonce)?;
    let title = data
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Whatsapp Incognito")
        .chars()
        .take(256)
        .collect::<String>();
    let body = data
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .take(4096)
        .collect::<String>();
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}
