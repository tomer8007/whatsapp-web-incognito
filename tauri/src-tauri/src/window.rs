//! Main window creation and the behaviours that belong to the window itself:
//! navigation lock, new-window policy, download policy, permission policy and close
//! semantics.
//!
//! This is the Tauri equivalent of `createWindow` + `installNavigationLock` +
//! `installSessionGuards` in `app/electron/main.js`, minus the parts Tauri does not
//! expose yet (see docs/TAURI_AUDIT.md).

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::webview::{DownloadEvent, NewWindowFeatures, NewWindowResponse, PageLoadEvent, PermissionKind, PermissionResponse};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use url::Url;

use crate::injection;
use crate::state::AppState;
use crate::ua;
use crate::url_policy;

pub const WHATSAPP_URL: &str = "https://web.whatsapp.com/";
const MAIN_LABEL: &str = "main";
const MAX_VIEWERS: u64 = 16;

static VIEWER_SEQ: AtomicU64 = AtomicU64::new(0);

/// Viewers that are open right now. The cap is on concurrency, not on the total
/// number ever opened: a label sequence that only grows would otherwise deny every
/// preview after the sixteenth one for the rest of the session.
static VIEWER_OPEN: AtomicU64 = AtomicU64::new(0);

fn claim_viewer_slot(open: &AtomicU64) -> bool {
    let mut current = open.load(Ordering::SeqCst);
    loop {
        if current >= MAX_VIEWERS {
            return false;
        }
        match open.compare_exchange_weak(
            current,
            current + 1,
            Ordering::SeqCst,
            Ordering::SeqCst,
        ) {
            Ok(_) => return true,
            Err(actual) => current = actual,
        }
    }
}

fn release_viewer_slot(open: &AtomicU64) {
    let _ = open.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1));
}

/// The OS browser opener is called from the navigation handler, which sees redirects
/// as well as clicks. Collapse repeats of the same URL in a short window so an OAuth
/// redirect chain cannot spawn a dozen browser tabs.
static LAST_EXTERNAL: Mutex<Option<(String, Instant)>> = Mutex::new(None);

/// The main window's real size while it is shrunk to 1x1 for background mode.
///
/// Also read by [`save_window_state`]: quitting from the tray while hidden must
/// persist the size the user left behind, not the 1x1 placeholder.
static BACKGROUND_SIZE: Mutex<Option<tauri::PhysicalSize<u32>>> = Mutex::new(None);

fn open_external(url: &str) {
    {
        let now = Instant::now();
        let Ok(mut last) = LAST_EXTERNAL.lock() else { return };
        if let Some((prev, at)) = last.as_ref() {
            if prev == url && now.duration_since(*at) < Duration::from_secs(2) {
                return;
            }
        }
        *last = Some((url.to_string(), now));
    }
    if let Err(e) = open::that(url) {
        eprintln!("[wai] could not open external link: {e}");
    }
}

fn viewer_window(
    app: &AppHandle,
    url: Url,
    features: NewWindowFeatures,
) -> NewWindowResponse<tauri::Wry> {
    if !claim_viewer_slot(&VIEWER_OPEN) {
        eprintln!("[wai] viewer window limit reached");
        return NewWindowResponse::Deny;
    }
    let n = VIEWER_SEQ.fetch_add(1, Ordering::Relaxed);
    let label = format!("viewer-{n}");

    #[cfg(target_os = "linux")]
    let related = features.opener().webview.clone();

    eprintln!("[wai] opening viewer window ({label}): {url}");

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .title("WhatsApp viewer")
        .inner_size(900.0, 700.0)
        .window_features(features)
        .user_agent(ua::desktop_ua())
        // The viewer renders untrusted bytes WhatsApp just handed us. It gets no
        // injection, no capability (the capability names window "main" only), and it
        // may only stay inside blob:/data: or WhatsApp's hosted viewer. Real web links
        // go to the OS browser; WhatsApp infrastructure links are dropped silently.
        .on_navigation(|u| {
            if url_policy::is_in_app_viewer(u.as_str())
                || url_policy::is_whatsapp_web_viewer(u.as_str())
            {
                return true;
            }
            if url_policy::is_openable_external(u.as_str()) {
                if url_policy::is_whatsapp_infrastructure(u.as_str()) {
                    eprintln!("[wai] ignoring WhatsApp infrastructure link in viewer: {u}");
                } else {
                    open_external(u.as_str());
                }
            }
            false
        })
        .on_download(download)
        .on_new_window(|_, _| NewWindowResponse::Deny);

    #[cfg(target_os = "linux")]
    {
        builder = builder.with_related_view(related);
    }

    match builder.build() {
        Ok(window) => {
            window.on_window_event(|event| {
                if matches!(event, WindowEvent::Destroyed) {
                    release_viewer_slot(&VIEWER_OPEN);
                }
            });
            NewWindowResponse::Create { window }
        }
        Err(e) => {
            release_viewer_slot(&VIEWER_OPEN);
            eprintln!("[wai] could not create viewer window: {e}");
            NewWindowResponse::Deny
        }
    }
}

fn permission(kind: PermissionKind) -> PermissionResponse {
    match kind {
        // WhatsApp needs these for voice notes, calls, notifications, screen share and
        // copy/paste. Everything else keeps the platform default, which is Deny on Linux.
        PermissionKind::Microphone
        | PermissionKind::Camera
        | PermissionKind::Notifications
        | PermissionKind::DisplayCapture
        | PermissionKind::Geolocation
        | PermissionKind::ClipboardRead
        | PermissionKind::PointerLock => PermissionResponse::Allow,
        _ => PermissionResponse::Default,
    }
}

fn download(webview: tauri::Webview, event: DownloadEvent<'_>) -> bool {
    use tauri_plugin_dialog::DialogExt;
    let app = webview.app_handle().clone();
    match event {
        DownloadEvent::Requested { url, destination } => {
            // Refuse schemes that should never reach the disk; https/blob/data are
            // ordinary WhatsApp downloads.
            let allowed = matches!(url.scheme(), "http" | "https")
                || url_policy::is_in_app_viewer(url.as_str());
            if !allowed {
                eprintln!("[wai] refusing download from {url}");
                return false;
            }

            let suggested = destination
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "download".to_string());
            let Ok(data_dir) = app.path().app_local_data_dir() else { return true };
            let staging_dir = data_dir.join("download-staging");
            if std::fs::create_dir_all(&staging_dir).is_err() {
                return true;
            }

            let downloads = app.state::<crate::downloads::Downloads>();
            let staging = downloads.staging_path(&staging_dir, &suggested);
            downloads.begin(staging.clone());
            // wry commits `destination` before returning, so staging is the only way
            // to keep the save-as dialog asynchronous.
            *destination = staging.clone();
            eprintln!("[wai] download requested: {url} -> staging {}", staging.display());

            let dialog_app = app.clone();
            app.dialog()
                .file()
                .set_title("Save File")
                .set_file_name(suggested.as_str())
                .save_file(move |path| {
                    let chosen = path.and_then(|p| p.into_path().ok());
                    let downloads = dialog_app.state::<crate::downloads::Downloads>();
                    let action = downloads.answer(&staging, chosen);
                    if !matches!(action, crate::downloads::Action::None) {
                        // Never move a file on the GTK main thread: a
                        // cross-filesystem copy can be slow and would freeze the UI.
                        std::thread::spawn(move || crate::downloads::execute(action));
                    }
                });
            true
        }
        DownloadEvent::Finished { url, path, success } => {
            eprintln!("[wai] download finished: {url} success={success} path={path:?}");
            if let Some(path) = path {
                let downloads = app.state::<crate::downloads::Downloads>();
                let action = downloads.finished(&path, success);
                if !matches!(action, crate::downloads::Action::None) {
                    // A cross-filesystem move can be slow; never block the GTK loop.
                    std::thread::spawn(move || crate::downloads::execute(action));
                }
            }
            true
        }
        _ => true,
    }
}

pub fn create_main(
    app: &AppHandle,
    target: Url,
    start_hidden: bool,
) -> Result<WebviewWindow, Box<dyn std::error::Error>> {
    let state = app.state::<AppState>();
    let scripts = injection::scripts(&state);

    // Refuse to run with a UA that does not even claim Chrome, or claims one below
    // WhatsApp's floor. The canonical UA is generated, so this is a build-error guard.
    ua::assess(ua::desktop_ua())
        .map_err(|e| -> Box<dyn std::error::Error> { Box::new(std::io::Error::other(e)) })?;

    // Start on about:blank so the content filter can be installed before any
    // WhatsApp request exists; `target` is loaded from the filter callback.
    let start = Url::parse("about:blank")?;
    let app_for_new_window = app.clone();
    // about:blank is only the pre-load placeholder. Allowing it forever lets the
    // page strand the main webview on a blank document that the watchdog can only
    // reload to another blank document.
    let left_start = std::sync::Arc::new(AtomicBool::new(false));
    let left_start_nav = left_start.clone();
    let mut builder = WebviewWindowBuilder::new(app, MAIN_LABEL, WebviewUrl::External(start))
        .title("Whatsapp Incognito")
        .inner_size(1280.0, 800.0)
        // Electron's floor: below this WhatsApp's two-pane layout is unusable.
        .min_inner_size(940.0, 620.0)
        // The same 128px mark the Electron window uses. The bundle icon set
        // (tauri.conf.json) covers installers and the Windows exe; this keeps the
        // live window icon explicit instead of depending on list order.
        .icon(tauri::image::Image::from_bytes(crate::artifacts::ICON)?)?
        .user_agent(ua::desktop_ua())
        .on_navigation(move |url| {
            if url.as_str() == "about:blank" {
                return !left_start_nav.load(Ordering::SeqCst);
            }
            left_start_nav.store(true, Ordering::SeqCst);
            if url_policy::is_allowed_navigation(url.as_str()) {
                return true;
            }
            if url_policy::is_openable_external(url.as_str()) {
                if url_policy::is_whatsapp_infrastructure(url.as_str()) {
                    // WhatsApp's own machinery (flows, media, push), not a page:
                    // a browser tab for it is pure noise.
                    eprintln!("[wai] ignoring WhatsApp infrastructure link: {url}");
                } else {
                    open_external(url.as_str());
                }
            }
            false
        })
    .on_new_window(move |url, features| {
        if url_policy::is_in_app_viewer(url.as_str())
            || url_policy::is_whatsapp_web_viewer(url.as_str())
        {
            return viewer_window(&app_for_new_window, url, features);
        }
        if url_policy::is_openable_external(url.as_str()) {
            if url_policy::is_whatsapp_infrastructure(url.as_str()) {
                eprintln!("[wai] ignoring WhatsApp infrastructure popup: {url}");
            } else {
                open_external(url.as_str());
            }
        }
        NewWindowResponse::Deny
    })
    .on_download(download)
    .on_permission_request(|_webview, kind| permission(kind))
    .on_document_title_changed(|window, title| {
        crate::badge::update_from_title(window.app_handle(), &title);
    })
    .on_page_load(|window, payload| {        // The filter is installed while the window sits on about:blank. That is not a
        // navigation worth judging (or injecting into).
        if payload.url().as_str() == "about:blank" {
            eprintln!("[wai] starting view");
            return;
        }
        // Backstop: on_navigation is the lock, but it only sees NavigationAction
        // decisions. If anything reaches the main webview without passing it, put the
        // window back on WhatsApp rather than leaving a foreign origin with our
        // injection attached.
        let allowed = url_policy::is_allowed_navigation(payload.url().as_str());
        if !allowed {
            eprintln!("[wai] navigation escaped to {}; returning to WhatsApp", payload.url());
            if let Ok(url) = Url::parse(WHATSAPP_URL) {
                let _ = window.navigate(url);
            }
        } else {
            match payload.event() {
                PageLoadEvent::Started => {
                    window
                        .app_handle()
                        .state::<crate::watchdog::Watchdog>()
                        .note_navigation();
                    eprintln!("[wai] load started: {}", payload.url());
                }
                PageLoadEvent::Finished => {
                    eprintln!("[wai] load finished: {}", payload.url());
                    // Initialization scripts re-run for the new document, but the
                    // bootstrap literal was composed once at window creation. Replay
                    // the live stores, or a reload silently reverts a pref the tray
                    // (or the page itself) changed after launch.
                    crate::ipc::push_all(window.app_handle());
                    #[cfg(target_os = "linux")]
                    warn_if_webrtc_missing(&window);
                }
            }
        }
    });

    // C5: an explicit persistent profile. On macOS WKWebView has no data_directory;
    // its default data store is already persistent (wry notes this explicitly), and a
    // separate profile would use profileIdentifier instead.
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        let dir = app.path().app_local_data_dir()?.join("webview");
        builder = builder.data_directory(dir);
    }

    // Never flash a blank window: show it once the content filter is installed and
    // WhatsApp starts loading (Electron shows on ready-to-show). Autostart launches
    // with --hidden stay tray-resident until the user asks.
    builder = builder.visible(false);

    for script in scripts {
        builder = builder.initialization_script(script.source);
    }

    let window = builder.build()?;

    // WebKit defaults that silently break WhatsApp compared with Chromium: WebRTC
    // (voice/video calls) and MediaStream are off, and modal JS dialogs are refused.
    #[cfg(target_os = "linux")]
    let _ = window.with_webview(|webview| {
        use webkit2gtk::{SettingsExt, WebViewExt};
        if let Some(settings) = webview.inner().settings() {
            settings.set_enable_webrtc(true);
            settings.set_enable_media_stream(true);
            settings.set_allow_modal_dialogs(true);
        }
    });

    // Ctrl/Cmd+, opens settings, like Electron's before-input-event handler. Done on
    // the GTK widget because WhatsApp owns the page's key handlers and there is no
    // Electron-style input hook; Stop keeps the key from reaching WhatsApp too.
    #[cfg(target_os = "linux")]
    {
        let shortcut_app = app.clone();
        let _ = window.with_webview(move |webview| {
            use gtk::prelude::*;

            webview.inner().connect_key_press_event(move |_, event| {
                use gtk::gdk;
                let mods = event.state();
                let accel = mods.intersects(
                    gdk::ModifierType::CONTROL_MASK | gdk::ModifierType::META_MASK,
                );
                if event.keyval() == gdk::keys::constants::comma
                    && accel
                    && !mods.intersects(
                        gdk::ModifierType::SHIFT_MASK | gdk::ModifierType::MOD1_MASK,
                    )
                {
                    show_main(&shortcut_app);
                    crate::ipc::push(&shortcut_app, "open-options", &serde_json::json!({}));
                    return gtk::glib::Propagation::Stop;
                }
                gtk::glib::Propagation::Proceed
            });
        });
    }

    // No WhatsApp request can exist yet: the window is on about:blank. Navigate only
    // once the filter is compiled (or the store failed and the timeout fired).
    let navigation = window.clone();
    let reveal = window.clone();
    crate::content_filter::install(&window, move || {
        if let Err(e) = navigation.navigate(target) {
            eprintln!("[wai] could not load WhatsApp: {e}");
        }
        if !start_hidden {
            let _ = reveal.show();
        }
    });
    let saved = load_window_state(app);
    if let Some(state) = saved {
        apply_window_state(&window, &state);
    }
    attach_close_behaviour(&window);
    if start_hidden {
        // On Wayland `gdk_wayland_window_set_opacity` is a no-op, so stay unmapped.
        // On X11, keep the toplevel mapped at opacity 0 and 1x1 so WebKit does not
        // treat the page as hidden (1 s timer alignment, visibilitychange).
        set_background_mode(&window, true);
        if !is_wayland() {
            let _ = window.show();
        }
    }
    Ok(window)
}

// ---------------------------------------------------------------- window state

#[derive(Debug, Default, Serialize, Deserialize)]
struct WindowState {
    x: Option<i32>,
    y: Option<i32>,
    width: u32,
    height: u32,
    maximized: bool,
}

fn state_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("window-state.json"))
}

fn load_window_state(app: &AppHandle) -> Option<WindowState> {
    let file = state_file(app)?;
    let raw = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Does the window rectangle overlap the monitor rectangle at all? Any overlap
/// keeps the window grabbable, unlike a point-in-monitor test that accepts a
/// window whose title bar is the only off-screen pixel.
fn rect_on_monitor(
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    monitor_x: i32,
    monitor_y: i32,
    monitor_w: i32,
    monitor_h: i32,
) -> bool {
    let width = width.max(1);
    let height = height.max(1);
    x + width > monitor_x
        && x < monitor_x + monitor_w
        && y + height > monitor_y
        && y < monitor_y + monitor_h
}

fn apply_window_state(window: &WebviewWindow, state: &WindowState) {
    if state.width > 0 && state.height > 0 {
        let _ = window.set_size(tauri::PhysicalSize::new(state.width, state.height));
    }
    if let (Some(x), Some(y)) = (state.x, state.y) {
        let target = tauri::PhysicalPosition::new(x, y);
        // Refuse to restore onto a monitor that no longer exists.
        let visible = window.available_monitors().unwrap_or_default().iter().any(|m| {
            let pos = m.position();
            let size = m.size();
            rect_on_monitor(
                x,
                y,
                state.width as i32,
                state.height as i32,
                pos.x,
                pos.y,
                size.width as i32,
                size.height as i32,
            )
        });
        if visible {
            let _ = window.set_position(target);
        } else {
            let _ = window.center();
        }
    }
    if state.maximized {
        let _ = window.maximize();
    }
}

pub(crate) fn save_window_state(window: &WebviewWindow) {
    if window.label() != MAIN_LABEL {
        return;
    }
    let Some(file) = state_file(window.app_handle()) else { return };
    let maximized = window.is_maximized().unwrap_or(false);
    // Electron parity: a maximized window persists no position and the default
    // size, so unmaximizing after a restart cannot leave a maximized-sized window.
    let position = if maximized { None } else { window.outer_position().ok() };
    // While hidden the window really is 1x1; persist what the user left behind.
    let size = if maximized {
        None
    } else {
        BACKGROUND_SIZE
            .lock()
            .ok()
            .and_then(|saved| saved.as_ref().map(|s| tauri::PhysicalSize::new(s.width, s.height)))
            .or_else(|| window.inner_size().ok())
    };
    let state = WindowState {
        x: position.map(|p| p.x),
        y: position.map(|p| p.y),
        width: size.map(|s| s.width).unwrap_or(0),
        height: size.map(|s| s.height).unwrap_or(0),
        maximized,
    };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_string_pretty(&state) {
        let _ = std::fs::write(file, format!("{json}\n"));
    }
}

// ---------------------------------------------------------------- background mode

/// Hide the window without making WebKit think the page is hidden.
///
/// `Window::hide()` unmaps the GTK widget, and WebKitGTK derives `IsVisible` from
/// `mapped && !iconified` (`WebKitWebViewBase.cpp`). That turns on hidden-page timer
/// alignment (1 s) and fires `visibilitychange`, which risks WhatsApp's keepalive and
/// reconnect logic. Keeping the toplevel mapped with opacity 0, skip-taskbar and no
/// focus keeps `IsVisible` true. There is no WebKitGTK setting to disable throttling,
/// so this is the only supported route.
///
/// While hidden, the toplevel is also resized to 1x1 (the real size is restored on
/// show): a mapped 1280x800 window at opacity 0 still makes WebKit composite every
/// frame of the page, while a mapped 1x1 window keeps `IsVisible` true and composites
/// almost nothing. The page receives resize events, so the WhatsApp behaviour while
/// hidden (keepalive, incoming messages) still needs a live check.
///
/// Residual caveat: on Wayland `gdk_wayland_window_set_opacity` is a no-op, so the
/// visual hide needs a live check; the focus/skip-taskbar hints still apply.
/// True when running on a native Wayland GDK display (not X11 or XWayland).
#[cfg(target_os = "linux")]
fn is_wayland() -> bool {
    use gtk::prelude::ObjectExt;
    gtk::gdk::Display::default()
        .map(|d| d.type_().name().contains("Wayland"))
        .unwrap_or_else(|| {
            std::env::var("XDG_SESSION_TYPE")
                .map(|v| v.eq_ignore_ascii_case("wayland"))
                .unwrap_or(false)
        })
}

#[cfg(not(target_os = "linux"))]
fn is_wayland() -> bool {
    false
}

#[cfg(target_os = "linux")]
fn set_background_mode(window: &WebviewWindow, background: bool) {
    // On Wayland `gdk_wayland_window_set_opacity` is a no-op and compositors ignore
    // X11 skip-taskbar/pager hints and enforce a minimum window size > 1x1, leaving
    // a visible blank window behind. Hide/show natively instead.
    if is_wayland() {
        if background {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.set_focus();
        }
        eprintln!("[wai] window background mode (wayland hide/show): {background}");
        return;
    }
    if background {
        // Remember the real size before shrinking. Only the first hide stores it:
        // a repeated close request while already hidden must not record 1x1.
        if let Ok(size) = window.inner_size() {
            if let Ok(mut saved) = BACKGROUND_SIZE.lock() {
                if saved.is_none() {
                    *saved = Some(size);
                }
            }
        }
    } else if let Ok(mut saved) = BACKGROUND_SIZE.lock() {
        if let Some(size) = saved.take() {
            let _ = window.set_size(size);
        }
    }
    let _ = window.with_webview(move |webview| {
        use gtk::prelude::*;

        let view = webview.inner();
        let Some(toplevel) = view.toplevel() else { return };
        let Ok(win) = toplevel.downcast::<gtk::Window>() else { return };

        win.set_skip_taskbar_hint(background);
        win.set_skip_pager_hint(background);
        win.set_accept_focus(!background);
        win.set_focus_on_map(!background);
        win.set_keep_below(background);
        win.set_opacity(if background { 0.0 } else { 1.0 });

        view.set_can_focus(!background);
        if background {
            win.set_focus(None::<&gtk::Widget>);
        } else {
            win.present();
        }
        eprintln!("[wai] window background mode: {background}");
    });
    if background {
        // After the opacity/focus changes, so a frame is never painted at full
        // size with opacity 1 by accident.
        let _ = window.set_size(tauri::PhysicalSize::new(1, 1));
    }
}

#[cfg(not(target_os = "linux"))]
fn set_background_mode(window: &WebviewWindow, background: bool) {
    if background {
        let _ = window.hide();
    } else {
        let _ = window.show();
    }
}

// ---------------------------------------------------------------- focus

/// Bring the main window back, from the tray or a second instance.
pub fn show_main(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window(MAIN_LABEL) {
            let _ = window.show();
            let _ = window.unminimize();
            set_background_mode(&window, false);
            let _ = window.set_focus();
        }
    });
}

/// One-time hint for the tray-less close path. Electron shows the same kind of
/// notification instead of letting the user wonder where the app went.
fn notify_background_once(app: &AppHandle) {
    static SHOWN: AtomicBool = AtomicBool::new(false);
    if SHOWN.swap(true, Ordering::Relaxed) {
        return;
    }
    use tauri_plugin_notification::NotificationExt;
    let _ = app
        .notification()
        .builder()
        .title("Whatsapp Incognito")
        .body("Still running in the background. Reopen it from the taskbar or launch it again.")
        .show();
}

fn attach_close_behaviour(window: &WebviewWindow) {
    let win = window.clone();
    let app = window.app_handle().clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            save_window_state(&win);
            // Tray-resident is the Electron behaviour: the socket must stay alive.
            if app.tray_by_id("main").is_some() {
                set_background_mode(&win, true);
            } else {
                // No tray to hide into. Quitting would silently end receipt
                // blocking, so minimize instead (the taskbar is the way back)
                // and say so once.
                let _ = win.minimize();
                notify_background_once(&app);
            }
        }
    });
}

#[cfg(target_os = "linux")]
fn warn_if_webrtc_missing(window: &WebviewWindow) {
    // Stock distro libwebkit2gtk-4.1 builds (prior to 2.56 enabling libwebrtc by default)
    // compile out RTCPeerConnection even when enable_webrtc is true. Show a single
    // dismissible banner only when the API is actually absent.
    const SCRIPT: &str = r#"(function () {
  if (typeof window.RTCPeerConnection === 'function') return;
  if (document.getElementById('wai-webrtc-banner')) return;
  try {
    if (window.sessionStorage && window.sessionStorage.getItem('wai_webrtc_banner_dismissed') === '1') {
      return;
    }
  } catch (e) {}
  try {
    console.warn('[wai] WebRTC (RTCPeerConnection) is unavailable in this system WebKitGTK build; voice/video calling is unsupported.');
  } catch (e) {}
  var root = document.body || document.documentElement;
  if (!root) return;
  var bar = document.createElement('div');
  bar.id = 'wai-webrtc-banner';
  bar.setAttribute('role', 'status');
  bar.setAttribute('style', [
    'position:fixed',
    'left:16px',
    'right:16px',
    'bottom:16px',
    'z-index:2147483646',
    'display:flex',
    'align-items:center',
    'justify-content:space-between',
    'gap:12px',
    'padding:10px 14px',
    'border-radius:8px',
    'background:#1f2c33',
    'color:#e9edef',
    'border:1px solid #374045',
    'font:13px/1.4 system-ui,-apple-system,sans-serif',
    'box-shadow:0 4px 16px rgba(0,0,0,0.35)'
  ].join(';'));
  var text = document.createElement('span');
  text.textContent = 'Voice/video calling is unsupported in this Linux .deb build — system WebKitGTK is compiled without WebRTC (expected in WebKitGTK 2.56+).';
  var close = document.createElement('button');
  close.type = 'button';
  close.textContent = '\u00d7';
  close.setAttribute('aria-label', 'Dismiss');
  close.setAttribute('style', [
    'border:0',
    'background:transparent',
    'color:#aebac1',
    'font-size:18px',
    'line-height:1',
    'cursor:pointer',
    'padding:0 4px'
  ].join(';'));
  close.addEventListener('click', function () {
    try {
      if (window.sessionStorage) window.sessionStorage.setItem('wai_webrtc_banner_dismissed', '1');
    } catch (e) {}
    if (bar.parentNode) bar.parentNode.removeChild(bar);
  });
  bar.appendChild(text);
  bar.appendChild(close);
  root.appendChild(bar);
})();"#;
    if let Err(e) = window.eval(SCRIPT) {
        eprintln!("[wai] failed to run WebRTC check script: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn viewer_slots_cap_concurrency_and_recover_on_release() {
        let open = AtomicU64::new(0);
        for _ in 0..MAX_VIEWERS {
            assert!(claim_viewer_slot(&open));
        }
        assert!(!claim_viewer_slot(&open), "concurrent cap must hold");

        // Closing one viewer frees exactly one slot for a new preview.
        release_viewer_slot(&open);
        assert!(claim_viewer_slot(&open));
        assert_eq!(open.load(Ordering::SeqCst), MAX_VIEWERS);
    }

    #[test]
    fn window_rects_need_real_overlap_with_a_monitor() {
        // Fully on the monitor.
        assert!(rect_on_monitor(100, 100, 800, 600, 0, 0, 1920, 1080));
        // Partially off the right edge is still reachable.
        assert!(rect_on_monitor(1400, 100, 800, 600, 0, 0, 1920, 1080));
        // Entirely to the right of the monitor: unreachable.
        assert!(!rect_on_monitor(1920, 0, 800, 600, 0, 0, 1920, 1080));
        // Entirely above it.
        assert!(!rect_on_monitor(0, -700, 800, 600, 0, 0, 1920, 1080));
        // Merely touching the edge is not an overlap.
        assert!(!rect_on_monitor(1920, 0, 0, 0, 0, 0, 1920, 1080));
    }

    #[test]
    fn releasing_an_empty_counter_stays_at_zero() {
        let open = AtomicU64::new(0);
        release_viewer_slot(&open);
        assert_eq!(open.load(Ordering::SeqCst), 0);
    }
}
