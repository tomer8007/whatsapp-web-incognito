//! Compile-time embedding of everything the page-world injection needs.
//!
//! Nothing here is read from disk at runtime. That is C4: WhatsApp's CSP refuses
//! shell-owned schemes, so every script and stylesheet must arrive as a string the
//! Rust binary already owns. It is also why `cargo build` needs `npm run build:tauri`
//! first — a missing artifact is a compile error naming the path, not a runtime
//! surprise after the WhatsApp page has already opened its first socket.

macro_rules! artifact_str {
    ($file:literal) => {
        include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/build-artifacts/", $file))
    };
}

macro_rules! generated_str {
    ($file:literal) => {
        include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/gen/", $file))
    };
}

// ---------------------------------------------------------------- page hooks
pub const NATIVE_WS: &str = artifact_str!("native-ws.js");
pub const DIAGNOSTICS: &str = artifact_str!("diagnostics.js");

// ---------------------------------------------------------------- bundle groups
// One constant per Electron injection step. They are injected as SEPARATE
// initialization scripts, never concatenated (C3): each artifact has its own
// top-level scope and the ordering between them is the product.
pub const CRITICAL: &str = artifact_str!("critical.js");
pub const MAIN_REST: &str = artifact_str!("main-rest.js");
pub const DEFERRED: &str = artifact_str!("deferred.js");
pub const UI: &str = artifact_str!("ui.js");
pub const STYLES: &str = artifact_str!("styles.js");
pub const SHIM: &str = artifact_str!("shim.js");
pub const SOCKET_TRACKER: &str = artifact_str!("socket-tracker.js");

/// Window/tray icon, embedded so a relocatable binary still has one.
pub const ICON: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/build-artifacts/icon-128.png"
));

// ---------------------------------------------------------------- generated policy
/// Defaults, bounds, choices and groups derived from `shared/settings_schema.js`.
pub const SETTINGS_SCHEMA: &str = generated_str!("settings-schema.json");
/// Canonical desktop UA and WhatsApp's minimum Chromium major.
pub const UA_POLICY: &str = generated_str!("ua.json");
/// Telemetry/push hosts shared with the Electron session filter.
pub const BLOCKED_HOSTS: &str = generated_str!("blocked-hosts.json");

// ---------------------------------------------------------------- authored injection
/// The Tauri replacement for Electron's `contextBridge` handle. It exposes exactly the
/// `__WAI_IPC__` surface `app/electron/shim.js` already calls, plus a single host-event
/// entry point used for Rust -> page pushes.
pub const BRIDGE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../src/injection/bridge.js"
));

/// The canonical Electron watchdog probe, evaluated verbatim by the Tauri watchdog.
pub const WATCHDOG_PROBE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../app/electron/page-hooks/watchdog-probe.js"
));

/// Service-worker notification relay. The Tauri notification plugin owns
/// `window.Notification`; this only fills the gap it leaves.
pub const NOTIFICATIONS: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../src/injection/notifications.js"
));

/// `getDisplayMedia` polyfill over the Rust capture backend (Tauri-only step;
/// WebKitGTK has no implementation).
pub const DISPLAY_MEDIA: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../src/injection/display_media.js"
));
