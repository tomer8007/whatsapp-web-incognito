//! Tray icon and menu.
//!
//! A first port of `app/electron/tray.js`: the quick toggles come from the same
//! `shared/settings_schema.js` specs the page renders, so the tray cannot offer a
//! setting the page does not know. Status labels, counters and the SNI watcher probe
//! are still tracked in docs/TAURI_AUDIT.md.

use serde_json::{Map, Value};
use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

use crate::artifacts;
use crate::prefs;
use crate::state::AppState;
use crate::window::show_main;

pub const TRAY_ID: &str = "main";

/// One radio-style row of a choice submenu, with the dependency that decides
/// whether it is meaningful right now.
pub struct ChoiceRow {
    key: String,
    value: i64,
    item: CheckMenuItem<Wry>,
    depends: Option<prefs::DependsOn>,
}

/// Handles for the checkbox rows, so a pref changed from the page can update the tray
/// (and vice versa) without rebuilding a menu that Linux will not replace.
#[derive(Default)]
pub struct TrayState {
    checks: Mutex<Vec<(String, CheckMenuItem<Wry>)>>,
    choices: Mutex<Vec<ChoiceRow>>,
    status: Mutex<Option<MenuItem<Wry>>>,
    counters: Mutex<Option<MenuItem<Wry>>>,
    reason: Mutex<Option<MenuItem<Wry>>>,
    last_counters: Mutex<Option<String>>,
    pin_clear: Mutex<Option<MenuItem<Wry>>>,
    last_status: Mutex<Option<(crate::watchdog::Status, String, bool)>>,
}

fn current(checked: &Value, spec: &prefs::Spec) -> bool {
    checked.as_bool().unwrap_or_else(|| spec.default.as_bool().unwrap_or(false))
}

/// Is a StatusNotifier watcher on the session bus? Without one, libayatana can
/// "create" a tray that renders nowhere, and close-to-hide would strand the window.
/// Port of the probe in `app/electron/desktop-integration.js`, with a 2 s cap.
#[cfg(target_os = "linux")]
fn watcher_present() -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let present = tauri::async_runtime::block_on(async {
            let Ok(conn) = zbus::Connection::session().await else { return false };
            let Ok(proxy) = zbus::fdo::DBusProxy::new(&conn).await else { return false };
            for name in [
                "org.kde.StatusNotifierWatcher",
                "org.freedesktop.StatusNotifierWatcher",
            ] {
                let Ok(name) = zbus::names::BusName::try_from(name) else { continue };
                if proxy.name_has_owner(name).await.unwrap_or(false) {
                    return true;
                }
            }
            false
        });
        let _ = tx.send(present);
    });
    rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn watcher_cache_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("status-notifier-watcher.json"))
}

#[cfg(target_os = "linux")]
fn read_watcher_cache(app: &AppHandle) -> Option<bool> {
    let raw = std::fs::read_to_string(watcher_cache_path(app)?).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    value.get("present").and_then(Value::as_bool)
}

#[cfg(target_os = "linux")]
fn write_watcher_cache(app: &AppHandle, present: bool) {
    let Some(path) = watcher_cache_path(app) else { return };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(path, format!("{{\"present\":{present}}}\n"));
}

/// Watch the StatusNotifier watcher for the whole session.
///
/// The Electron shell reconciles the tray when the watcher appears or
/// disappears. Without it, a watcher started after launch means no tray until
/// restart, and a watcher that dies strands a tray nobody renders. Runs once;
/// the startup probe's result is cached so the 2 s D-Bus wait is paid once.
#[cfg(target_os = "linux")]
fn start_watcher_reconcile(app: AppHandle) {
    use std::sync::atomic::AtomicBool;
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, std::sync::atomic::Ordering::Relaxed) {
        return;
    }
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(30));
        let present = watcher_present();
        let has_tray = app.tray_by_id(TRAY_ID).is_some();
        if present == has_tray {
            continue;
        }
        write_watcher_cache(&app, present);
        let app_in = app.clone();
        let _ = app.run_on_main_thread(move || {
            if present && app_in.tray_by_id(TRAY_ID).is_none() {
                match setup(&app_in) {
                    Ok(true) => eprintln!("[wai] StatusNotifier watcher appeared; tray created"),
                    _ => eprintln!("[wai] StatusNotifier watcher appeared but the tray failed"),
                }
            } else if !present {
                let _ = app_in.remove_tray_by_id(TRAY_ID);
                eprintln!("[wai] StatusNotifier watcher disappeared; tray removed");
            }
        });
    });
}

/// Returns whether the tray was created. `false` means no watcher, so the caller
/// must keep close-to-quit behaviour (there would be no way back).
pub fn setup(app: &AppHandle) -> tauri::Result<bool> {
    if app.tray_by_id(TRAY_ID).is_some() {
        return Ok(true);
    }

    #[cfg(target_os = "linux")]
    {
        start_watcher_reconcile(app.clone());
        let present = match read_watcher_cache(app) {
            Some(cached) => cached,
            None => {
                // First launch only: the D-Bus probe can take up to 2 s.
                let present = watcher_present();
                write_watcher_cache(app, present);
                present
            }
        };
        if !present && std::env::var("WAI_FORCE_TRAY").ok().as_deref() != Some("1") {
            return Ok(false);
        }
    }

    let prefs_now = app
        .state::<AppState>()
        .prefs
        .lock()
        .map(|p| p.all())
        .unwrap_or_default();

    let mut entries: Vec<MenuItemKind<Wry>> = Vec::new();
    let status = MenuItem::with_id(app, "status", "Status: UNKNOWN", false, None::<&str>)?;
    {
        let state = app.state::<TrayState>();
        *state.status.lock().expect("tray status lock") = Some(status.clone());
    }
    entries.push(MenuItemKind::MenuItem(status));
    let counters = MenuItem::with_id(app, "counters", "No data yet", false, None::<&str>)?;
    let reason = MenuItem::with_id(app, "reason", "Starting up…", false, None::<&str>)?;
    {
        let state = app.state::<TrayState>();
        *state.counters.lock().expect("tray counters lock") = Some(counters.clone());
        *state.reason.lock().expect("tray reason lock") = Some(reason.clone());
    }
    entries.push(MenuItemKind::MenuItem(counters));
    entries.push(MenuItemKind::MenuItem(reason));
    entries.push(MenuItemKind::Predefined(PredefinedMenuItem::separator(app)?));

    let mut checks: Vec<(String, CheckMenuItem<Wry>)> = Vec::new();
    for spec in prefs::quick_toggles() {
        let checked = prefs_now.get(&spec.key).map(|v| current(v, spec)).unwrap_or(false);
        let item = CheckMenuItem::with_id(
            app,
            format!("pref:{}", spec.key),
            &spec.label,
            true,
            checked,
            None::<&str>,
        )?;
        checks.push((spec.key.clone(), item.clone()));
        entries.push(MenuItemKind::Check(item));
    }

    // `autostart` is a shell-scope setting, so it is not in the page's quick toggles,
    // but it is the one shell setting a tray user can actually act on.
    if !checks.iter().any(|(k, _)| k == "autostart") {
        let checked = prefs_now.get("autostart").and_then(Value::as_bool).unwrap_or(false);
        let item = CheckMenuItem::with_id(
            app,
            "pref:autostart",
            "Start automatically on login",
            true,
            checked,
            None::<&str>,
        )?;
        checks.push(("autostart".to_string(), item.clone()));
        entries.push(MenuItemKind::Check(item));
    }

    // Numeric settings with a fixed choice list become radio-style submenus. A row
    // whose `dependsOn` parent is off is disabled (the menu cannot be rebuilt on
    // Linux, so sync_choices updates it instead).
    let mut choice_items: Vec<ChoiceRow> = Vec::new();
    for spec in prefs::integer_choices() {
        let current = prefs_now.get(&spec.key).and_then(Value::as_i64);
        let enabled = prefs::depends_satisfied(spec, &prefs_now);
        let mut sub_entries: Vec<MenuItemKind<Wry>> = Vec::new();
        for choice in spec.choices.as_deref().unwrap_or(&[]) {
            let Some(value) = choice.as_i64() else { continue };
            let item = CheckMenuItem::with_id(
                app,
                format!("choice:{}:{}", spec.key, value),
                prefs::choice_label(value, spec),
                enabled,
                current == Some(value),
                None::<&str>,
            )?;
            choice_items.push(ChoiceRow {
                key: spec.key.clone(),
                value,
                item: item.clone(),
                depends: spec.depends_on.clone(),
            });
            sub_entries.push(MenuItemKind::Check(item));
        }
        if sub_entries.is_empty() {
            continue;
        }
        let refs: Vec<&dyn IsMenuItem<Wry>> =
            sub_entries.iter().map(|e| e as &dyn IsMenuItem<Wry>).collect();
        entries.push(MenuItemKind::Submenu(Submenu::with_items(
            app,
            &spec.label,
            true,
            &refs,
        )?));
    }

    entries.push(MenuItemKind::Predefined(PredefinedMenuItem::separator(app)?));
    entries.push(MenuItemKind::MenuItem(MenuItem::with_id(
        app,
        "settings",
        "Open settings",
        true,
        None::<&str>,
    )?));
    entries.push(MenuItemKind::MenuItem(MenuItem::with_id(
        app,
        "reset-prefs",
        "Reset options to defaults",
        true,
        None::<&str>,
    )?));

    // PIN entry stays in the page modal (it hashes with WebCrypto and only the hash
    // crosses IPC); the tray only routes to it and can clear the stored hash.
    let pin_set = MenuItem::with_id(
        app,
        "pin-set",
        "Set / Change Privacy PIN…",
        true,
        None::<&str>,
    )?;
    let has_pin = prefs_now
        .get("privacyScreenLockPIN")
        .and_then(Value::as_str)
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    let pin_clear = MenuItem::with_id(
        app,
        "pin-clear",
        "Clear Privacy PIN",
        has_pin,
        None::<&str>,
    )?;
    {
        let state = app.state::<TrayState>();
        *state.pin_clear.lock().expect("tray pin lock") = Some(pin_clear.clone());
    }
    let pin_refs: Vec<&dyn IsMenuItem<Wry>> = vec![&pin_set, &pin_clear];
    entries.push(MenuItemKind::Submenu(Submenu::with_items(
        app,
        "Privacy PIN",
        true,
        &pin_refs,
    )?));
    entries.push(MenuItemKind::MenuItem(MenuItem::with_id(
        app,
        "show",
        "Show WhatsApp Incognito",
        true,
        None::<&str>,
    )?));
    entries.push(MenuItemKind::MenuItem(MenuItem::with_id(
        app,
        "clear-cache",
        "Clear Cache",
        true,
        None::<&str>,
    )?));
    entries.push(MenuItemKind::Predefined(PredefinedMenuItem::separator(app)?));
    entries.push(MenuItemKind::MenuItem(MenuItem::with_id(
        app,
        "quit",
        "Quit",
        true,
        None::<&str>,
    )?));

    let refs: Vec<&dyn IsMenuItem<Wry>> =
        entries.iter().map(|e| e as &dyn IsMenuItem<Wry>).collect();
    let menu = Menu::with_items(app, &refs)?;

    {
        let state = app.state::<TrayState>();
        let mut guard = state.checks.lock().expect("tray checks lock");
        *guard = checks;
        let mut choices_guard = state.choices.lock().expect("tray choices lock");
        *choices_guard = choice_items;
    }

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(tauri::image::Image::from_bytes(artifacts::ICON)?)
        .tooltip("Whatsapp Incognito")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(on_menu_event)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(true)
}

fn on_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    let id = event.id.as_ref().to_string();

    if let Some(key) = id.strip_prefix("pref:") {
        let checked = app
            .state::<TrayState>()
            .checks
            .lock()
            .ok()
            .and_then(|checks| {
                checks
                    .iter()
                    .find(|(k, _)| k == key)
                    .and_then(|(_, item)| item.is_checked().ok())
            })
            .unwrap_or(false);

        let mut patch = Map::new();
        patch.insert(key.to_string(), Value::Bool(checked));
        let state = app.state::<AppState>();
        if let Ok(mut store) = state.prefs.lock() {
            store.set_any(&patch);
        }
        if key == "autostart" {
            crate::autostart::apply(checked);
        }
        let shared = state.prefs.lock().map(|p| p.shared()).unwrap_or_default();
        crate::ipc::push(app, "prefs", &Value::Object(shared));
        return;
    }

    if let Some(rest) = id.strip_prefix("choice:") {
        let mut parts = rest.splitn(2, ':');
        let key = parts.next().unwrap_or("");
        let Some(value) = parts.next().and_then(|v| v.parse::<i64>().ok()) else { return };
        let mut patch = Map::new();
        patch.insert(key.to_string(), Value::from(value));
        let state = app.state::<AppState>();
        if let Ok(mut store) = state.prefs.lock() {
            store.set_any(&patch);
        }
        let shared = state.prefs.lock().map(|p| p.shared()).unwrap_or_default();
        crate::ipc::push(app, "prefs", &Value::Object(shared));
        sync_choices(app);
        return;
    }

    match id.as_str() {
        "show" => show_main(app),
        "settings" => {
            show_main(app);
            crate::ipc::push(app, "open-options", &Value::Object(Map::new()));
        }
        "pin-set" => {
            show_main(app);
            crate::ipc::push(
                app,
                "open-options",
                &serde_json::json!({ "focus": "privacyScreenLockPIN" }),
            );
        }
        "reset-prefs" => {
            let state = app.state::<AppState>();
            let autostart = match state.prefs.lock() {
                Ok(mut store) => {
                    store.reset();
                    store.get("autostart").and_then(Value::as_bool).unwrap_or(false)
                }
                Err(_) => return,
            };
            crate::autostart::apply(autostart);
            let shared = state.prefs.lock().map(|p| p.shared()).unwrap_or_default();
            crate::ipc::push(app, "prefs", &Value::Object(shared));
            sync_checks(app);
            sync_choices(app);
            sync_pin(app);
        }
        "pin-clear" => {
            let mut patch = Map::new();
            patch.insert("privacyScreenLockPIN".to_string(), Value::String(String::new()));
            let state = app.state::<AppState>();
            if let Ok(mut store) = state.prefs.lock() {
                store.set_any(&patch);
            }
            let shared = state.prefs.lock().map(|p| p.shared()).unwrap_or_default();
            crate::ipc::push(app, "prefs", &Value::Object(shared));
            sync_pin(app);
        }
        "quit" => app.exit(0),
        "clear-cache" => {
            if let Some(window) = app.get_webview_window("main") {
                crate::cache::clear_runtime_caches(&window);
            }
        }
        _ => {}
    }
}

/// Push stored prefs back into the checkbox rows. Called after any page-originated
/// pref change so the tray and the page cannot disagree.
pub fn sync_checks(app: &AppHandle) {    let state = app.state::<TrayState>();
    let Ok(checks) = state.checks.lock() else { return };
    let prefs_now = app
        .state::<AppState>()
        .prefs
        .lock()
        .map(|p| p.all())
        .unwrap_or_default();
    for (key, item) in checks.iter() {
        let value = prefs_now.get(key).and_then(Value::as_bool).unwrap_or(false);
        let _ = item.set_checked(value);
    }
}

/// Keep the radio-style submenus in step with the store. Re-checking every row (rather
/// than only the clicked one) is what makes them mutually exclusive.
pub fn sync_choices(app: &AppHandle) {
    let state = app.state::<TrayState>();
    let Ok(choices) = state.choices.lock() else { return };
    let prefs_now = app
        .state::<AppState>()
        .prefs
        .lock()
        .map(|p| p.all())
        .unwrap_or_default();
    for row in choices.iter() {
        let current = prefs_now.get(&row.key).and_then(Value::as_i64);
        let _ = row.item.set_checked(current == Some(row.value));
        let enabled = match &row.depends {
            Some(dep) => prefs_now.get(&dep.key) == Some(&dep.value),
            None => true,
        };
        let _ = row.item.set_enabled(enabled);
    }
}

/// The Clear PIN row is only meaningful when a hash is stored. The hash itself is never
/// shown, logged or copied.
pub fn sync_pin(app: &AppHandle) {
    let has = app
        .state::<AppState>()
        .prefs
        .lock()
        .map(|p| {
            p.get("privacyScreenLockPIN")
                .and_then(Value::as_str)
                .map(|s| !s.is_empty())
                .unwrap_or(false)
        })
        .unwrap_or(false);
    let state = app.state::<TrayState>();
    if let Ok(guard) = state.pin_clear.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_enabled(has);
        }
    };
}

/// Update the counter row. Each row has its own dedupe: the status guard would
/// otherwise suppress counter changes whenever the status itself is unchanged.
pub fn set_counters(app: &AppHandle, text: &str) {
    let state = app.state::<TrayState>();
    {
        let Ok(mut last) = state.last_counters.lock() else { return };
        if last.as_deref() == Some(text) {
            return;
        }
        *last = Some(text.to_string());
    }
    if let Ok(guard) = state.counters.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_text(text);
        }
    };
}

/// Reflect the watchdog verdict in the tray. The menu row stays short; the reason lives
/// in the tooltip so the menu does not jump around with long failure text.
pub fn set_status(app: &AppHandle, status: crate::watchdog::Status, reason: &str, recovering: bool) {
    let reason: String = reason.chars().take(160).collect();
    let state = app.state::<TrayState>();
    {
        let Ok(mut last) = state.last_status.lock() else { return };
        let next = (status, reason.clone(), recovering);
        if last.as_ref() == Some(&next) {
            return;
        }
        *last = Some(next);
    }
    let label = if recovering {
        format!("Status: {} (Recovering…)", status.label())
    } else {
        format!("Status: {}", status.label())
    };
    if let Ok(guard) = state.status.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_text(&label);
        }
    }
    if let Ok(guard) = state.reason.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_text(format!("Why: {reason}"));
        }
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let suffix = if recovering { " [Recovering…]" } else { "" };
        let _ = tray.set_tooltip(Some(format!(
            "Whatsapp Incognito - {}{}: {}",
            status.label(),
            suffix,
            reason
        )));
    }
}
