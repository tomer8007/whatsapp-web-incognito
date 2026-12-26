//! Tauri v2 shell entry point.
//!
//! Ordering in `setup` mirrors the Electron main process:
//!   1. load the stores (prefs, whitelist, notes) before any page script runs;
//!   2. create the tray (so close-to-hide always has a way back);
//!   3. create the window (which composes the injection sequence from that state).
//!
//! The single-instance plugin is registered FIRST, before every other plugin: its own
//! documentation makes that a requirement, and a second instance would otherwise inject
//! a second `ws_hook` into the same persistent session.

mod artifacts;
mod autostart;
mod badge;
mod cache;
mod capabilities;
#[cfg(target_os = "linux")]
mod capture;
#[cfg(not(target_os = "linux"))]
#[path = "capture_stub.rs"]
mod capture;
// Both are pure and only used by the Linux capture backend at runtime; they stay
// compilable in tests on every platform so the ported logic keeps its suite.
#[cfg(any(target_os = "linux", test))]
mod capture_convert;
#[cfg(any(target_os = "linux", test))]
mod capture_state;
mod command_names;
mod content_filter;
mod content_filter_rules;
mod deep_link;
mod downloads;
mod injection;
mod ipc;
mod memory;
mod prefs;
mod request_policy;
// Ported from the extension background worker; the Tauri shell has no caller yet, so
// it is compiled only for its tests rather than left to rot as an unused module.
#[cfg(test)]
mod scheduled_queue;
mod state;
mod stores;
mod tray;
mod ua;
mod url_policy;
mod watchdog;
mod window;

use tauri::Manager;
use tauri_plugin_notification::NotificationExt;

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let target = argv
                .iter()
                .find(|a| deep_link::is_deep_link(a))
                .and_then(|raw| deep_link::build_deep_link_url(raw))
                .and_then(|url| url::Url::parse(&url).ok());
            // Runs on the zbus executor thread on Linux; GTK/GDK and webview
            // calls must be dispatched onto the main thread.
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(url) = target {
                    if let Some(window) = handle.get_webview_window("main") {
                        let _ = window.navigate(url);
                    }
                }
                window::show_main(&handle);
            });
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            // Global WebKit setting: must land before the first webview exists.
            memory::install();
            let dir = app.path().app_config_dir()?;
            std::fs::create_dir_all(&dir)?;
            // Staging files only survive a crash; a fresh launch owns the directory.
            if let Ok(data) = app.path().app_local_data_dir() {
                let _ = std::fs::remove_dir_all(data.join("download-staging"));
            }
            let shell_state = state::AppState::load(&dir);
            let autostart_enabled = shell_state
                .prefs
                .lock()
                .map(|p| p.get("autostart").and_then(|v| v.as_bool()).unwrap_or(false))
                .unwrap_or(false);
            app.manage(shell_state);
            app.manage(watchdog::Watchdog::new());
            app.manage(capture::CaptureManager::default());
            app.manage(downloads::Downloads::default());
            autostart::apply(autostart_enabled);

            let handle = app.handle().clone();
            // Cold-start deep link (whatsapp://... in argv). OS registration is not
            // wired yet; second-instance argv is handled by the plugin callback above.
            let pending_deep_link = std::env::args()
                .find(|a| deep_link::is_deep_link(a))
                .and_then(|a| deep_link::build_deep_link_url(&a));
            let target = pending_deep_link
                .as_deref()
                .and_then(|t| url::Url::parse(t).ok())
                .unwrap_or_else(|| {
                    url::Url::parse(window::WHATSAPP_URL).expect("valid WhatsApp URL")
                });
            // A notification tap focuses the window that is already hidden in the tray.
            let focus_handle = handle.clone();
            app.notification().on_action(move |_action| {
                window::show_main(&focus_handle);
            })?;
            // Managed once, before any tray code (setup can run again when a
            // StatusNotifier watcher appears later).
            app.manage(tray::TrayState::default());
            match tray::setup(&handle) {
                Ok(true) => {}
                Ok(false) => eprintln!(
                    "[wai] no StatusNotifier watcher; tray skipped, closing will quit"
                ),
                Err(e) => eprintln!("[wai] tray unavailable: {e}"),
            }
            let start_hidden = std::env::args().any(|a| a == "--hidden")
                && pending_deep_link.is_none()
                // Without a tray there is no way back to a hidden window.
                && handle.tray_by_id("main").is_some();
            let main_window = window::create_main(&handle, target, start_hidden)?;
            let cache_env = std::env::var("WAI_CACHE_PRUNE_MB")
                .or_else(|_| std::env::var("WAI_DISK_CACHE_MB"))
                .ok();
            cache::prune_if_needed(
                &main_window,
                cache::prune_threshold_bytes(cache_env.as_deref()),
                |msg| eprintln!("[wai] {msg}"),
            );
            watchdog::start(handle.clone());

            // CI/headless smoke hook: exercise close-to-background without a human.
            // Documented in tauri/README.md; it only requests a normal window close.
            if let Some(ms) = std::env::args().find_map(|a| {
                a.strip_prefix("--smoke-close-ms=")
                    .and_then(|v| v.parse::<u64>().ok())
            }) {
                let smoke = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(ms));
                    if let Some(window) = smoke.get_webview_window("main") {
                        let _ = window.close();
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ipc::set_prefs,
            ipc::reset_prefs,
            ipc::whitelist_get,
            ipc::whitelist_set,
            ipc::notes_get,
            ipc::notes_set,
            ipc::notes_delete,
            ipc::notes_clear,
            ipc::export_ephemeral_chat,
            ipc::page_state,
            ipc::report_failure,
            ipc::log,
            ipc::send_notification,
            capture::capture_start,
            capture::capture_stop,
        ]);

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building the Tauri application");

    app.run(|app, event| {
        if matches!(
            event,
            tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
        ) {
            if let Some(window) = app.get_webview_window("main") {
                window::save_window_state(&window);
            }
        }
    });
}
