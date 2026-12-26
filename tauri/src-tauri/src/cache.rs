//! WebKitGTK cache policy: the Tauri port of `app/electron/cache-policy.js`.
//!
//! Electron runs Chromium, which has explicit knobs for its caches. WebKitGTK
//! exposes a much smaller surface, so the mapping is:
//!
//! - `resolveCacheLimitBytes()` -> [`prune_threshold_bytes`]: the caller reads
//!   `WAI_CACHE_PRUNE_MB` (canonical) or the legacy `WAI_DISK_CACHE_MB` alias and
//!   passes the raw value. Default 256 MiB, floor 16 MiB, invalid/empty values
//!   fall back to the default, exactly like the JS helper.
//! - `pruneCodeCacheIfNeeded()`'s high-water check -> [`prune_if_needed`]: after
//!   [`CHECK_DELAY`] (15 s, matching `CODE_CACHE_CHECK_DELAY_MS`) the disk cache
//!   is measured with `WebsiteDataManager::fetch(DISK_CACHE)` and
//!   `WebsiteData::size(DISK_CACHE)`. Above the threshold the memory and disk
//!   HTTP caches are cleared with a timespan of 0 (everything).
//! - `clearRuntimeCaches()` -> [`clear_runtime_caches`]: `WebContext::clear_cache()`,
//!   which WebKit implements as `MEMORY_CACHE | DISK_CACHE` only.
//!
//! What cannot be mapped:
//!
//! - There is no hard cache-size cap in WebKitGTK 4.1: no equivalent of
//!   Chromium's `--disk-cache-size` switch. The cache can only be pruned after
//!   it has already grown past the high-water mark.
//! - The V8 bytecode cache has no WebKitGTK counterpart, so
//!   `ses.clearCodeCaches()` and the separate 350 MiB / 32 MiB code-cache
//!   limits are gone. The disk-cache check is the closest single knob.
//!
//! Never pass `WebsiteDataTypes::ALL` (or COOKIES, INDEXEDDB_DATABASES,
//! SERVICE_WORKER_REGISTRATIONS, DOM_CACHE (CacheStorage), LOCAL_STORAGE,
//! SESSION_STORAGE, HSTS_CACHE, ITP or DEVICE_ID_HASH_SALT) to `clear`/`remove`:
//! that logs the user out of WhatsApp and destroys its asset cache.
//!
//! Measurement always goes through the supported `WebsiteDataManager::fetch`
//! API, never by walking the `WebKitCache/Version N` directory.

use std::sync::{Arc, Mutex};

/// Delay between startup and the cache high-water check.
///
/// Mirrors `CODE_CACHE_CHECK_DELAY_MS` in `app/electron/cache-policy.js` so the
/// check runs after the page has warmed up instead of competing with startup.
pub const CHECK_DELAY: std::time::Duration = std::time::Duration::from_secs(15);

/// Repeated high-water check period after the first one.
///
/// The app is tray-resident and can run for days, so a single startup check
/// would only ever see the cache of the first 15 seconds.
pub const CHECK_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30 * 60);

const MIB: u64 = 1024 * 1024;
const DEFAULT_THRESHOLD_MB: u64 = 256;
const MIN_THRESHOLD_MB: u64 = 16;

/// Parse the cache prune threshold, in bytes, from a raw megabyte override.
///
/// `raw` is the value of `WAI_CACHE_PRUNE_MB` (or the legacy `WAI_DISK_CACHE_MB`
/// alias). Missing, blank, non-numeric or tiny values return the 256 MiB default
/// so a typo cannot silently disable caching and tank performance.
pub fn prune_threshold_bytes(raw: Option<&str>) -> u64 {
    let Some(raw) = raw else {
        return DEFAULT_THRESHOLD_MB * MIB;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return DEFAULT_THRESHOLD_MB * MIB;
    }
    let Ok(mb) = trimmed.parse::<f64>() else {
        return DEFAULT_THRESHOLD_MB * MIB;
    };
    if !mb.is_finite() || mb < MIN_THRESHOLD_MB as f64 {
        return DEFAULT_THRESHOLD_MB * MIB;
    }
    // Saturating cast: absurdly large overrides clamp to u64::MAX.
    (mb * MIB as f64) as u64
}

/// The only `WebsiteDataTypes` this module ever clears: the HTTP memory and
/// disk caches.
///
/// Everything else (cookies, IndexedDB, service workers, CacheStorage, local
/// and session storage, HSTS, ITP, the device-id salt) is session state that
/// must survive a cache prune.
#[cfg(target_os = "linux")]
pub fn runtime_cache_types() -> webkit2gtk::WebsiteDataTypes {
    use webkit2gtk::WebsiteDataTypes;
    WebsiteDataTypes::MEMORY_CACHE | WebsiteDataTypes::DISK_CACHE
}

/// Log sink shared by the async WebKit callbacks.
///
/// The fetch callback is not `Send`, but the clear callback is, so the sink is
/// kept behind a mutex instead of requiring `F: Sync`.
type Logger<F> = Arc<Mutex<Option<F>>>;

fn emit<F: Fn(String)>(logger: &Logger<F>, message: impl Into<String>) {
    let guard = logger
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(log) = guard.as_ref() {
        log(message.into());
    }
}

#[cfg(target_os = "linux")]
fn mib(bytes: u64) -> f64 {
    bytes as f64 / (1024.0 * 1024.0)
}

/// Schedule the startup high-water prune, [`CHECK_DELAY`] after this call.
///
/// Returns immediately. Once the delay fires, the disk cache is measured and,
/// if it is above `threshold`, the HTTP memory and disk caches are cleared.
/// `log` receives human-readable progress lines.
pub fn prune_if_needed<F>(window: &tauri::WebviewWindow, threshold: u64, log: F)
where
    F: Fn(String) + Send + 'static,
{
    let logger: Logger<F> = Arc::new(Mutex::new(Some(log)));

    #[cfg(target_os = "linux")]
    {
        let logger_in = Arc::clone(&logger);
        let scheduled = window.with_webview(move |webview| {
            // Everything here runs on the GTK main thread. The timeout callbacks
            // are `!Send`, which is fine for the local (main-context) source.
            let view = webview.inner();
            let view_for_recurring = view.clone();
            let logger_for_recurring = Arc::clone(&logger_in);
            webkit2gtk::glib::timeout_add_seconds_local_once(
                CHECK_DELAY.as_secs() as u32,
                move || {
                    prune_now(&view, threshold, logger_in);
                    let view = view_for_recurring.clone();
                    let logger = Arc::clone(&logger_for_recurring);
                    webkit2gtk::glib::timeout_add_seconds_local(
                        CHECK_INTERVAL.as_secs() as u32,
                        move || {
                            prune_now(&view, threshold, Arc::clone(&logger));
                            webkit2gtk::glib::ControlFlow::Continue
                        },
                    );
                },
            );
        });
        if let Err(err) = scheduled {
            emit(&logger, format!("cache prune not scheduled: {err}"));
        }
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = (window, threshold);
        emit(
            &logger,
            "cache prune skipped: WebKitGTK cache control is Linux-only",
        );
    }
}

/// Clear the HTTP memory and disk caches for the window's web view.
///
/// This is the tray "Clear Cache" action. It never touches cookies, IndexedDB,
/// service workers, CacheStorage, local/session storage, HSTS or ITP, so the
/// WhatsApp session stays logged in.
pub fn clear_runtime_caches(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        let result = window.with_webview(|webview| {
            use webkit2gtk::{WebContextExt, WebViewExt};

            let view = webview.inner();
            let Some(context) = view.context() else {
                eprintln!("[wai] clear cache: webview has no web context");
                return;
            };
            // WebKit implements this as MEMORY_CACHE | DISK_CACHE.
            context.clear_cache();
        });
        if let Err(err) = result {
            eprintln!("[wai] clear cache: could not reach the webview: {err}");
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
    }
}

#[cfg(target_os = "linux")]
fn prune_now<F>(view: &webkit2gtk::WebView, threshold: u64, logger: Logger<F>)
where
    F: Fn(String) + Send + 'static,
{
    use webkit2gtk::{
        gio, glib, WebViewExt, WebsiteDataManagerExt, WebsiteDataManagerExtManual, WebsiteDataTypes,
    };

    let Some(manager) = view.website_data_manager() else {
        emit(
            &logger,
            "cache prune skipped: webview has no website data manager",
        );
        return;
    };
    // `fetch` takes &self but the callback consumes the handle, so keep a
    // second reference for the clear call.
    let clear_manager = manager.clone();
    let logger_in = Arc::clone(&logger);

    manager.fetch(
        WebsiteDataTypes::DISK_CACHE,
        gio::Cancellable::NONE,
        move |result| match result {
            Err(err) => emit(&logger_in, format!("disk cache size check failed: {err}")),
            Ok(data) => {
                let bytes = disk_cache_bytes(&data);
                if bytes <= threshold {
                    emit(
                        &logger_in,
                        format!(
                            "disk cache {:.1} MiB is within the {:.0} MiB limit; keeping it warm",
                            mib(bytes),
                            mib(threshold)
                        ),
                    );
                    return;
                }
                let logger_clear = Arc::clone(&logger_in);
                clear_manager.clear(
                    runtime_cache_types(),
                    glib::TimeSpan::from_seconds(0),
                    gio::Cancellable::NONE,
                    move |result| match result {
                        Ok(()) => emit(
                            &logger_clear,
                            format!(
                                "pruned disk cache ({:.1} MiB > {:.0} MiB limit)",
                                mib(bytes),
                                mib(threshold)
                            ),
                        ),
                        Err(err) => emit(&logger_clear, format!("disk cache clear failed: {err}")),
                    },
                );
            }
        },
    );
}

#[cfg(target_os = "linux")]
fn disk_cache_bytes(data: &[webkit2gtk::WebsiteData]) -> u64 {
    use webkit2gtk::WebsiteDataTypes;

    data.iter()
        .map(|entry| entry.size(WebsiteDataTypes::DISK_CACHE))
        .fold(0u64, u64::saturating_add)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MB: u64 = 1024 * 1024;
    const DEFAULT: u64 = 256 * MB;

    #[test]
    fn threshold_defaults_without_env() {
        assert_eq!(prune_threshold_bytes(None), DEFAULT);
    }

    #[test]
    fn threshold_defaults_for_empty_or_blank() {
        assert_eq!(prune_threshold_bytes(Some("")), DEFAULT);
        assert_eq!(prune_threshold_bytes(Some("   ")), DEFAULT);
        assert_eq!(prune_threshold_bytes(Some("\t\n")), DEFAULT);
    }

    #[test]
    fn threshold_accepts_megabyte_values() {
        assert_eq!(prune_threshold_bytes(Some("512")), 512 * MB);
        assert_eq!(prune_threshold_bytes(Some(" 128 ")), 128 * MB);
    }

    #[test]
    fn threshold_floors_tiny_values() {
        assert_eq!(prune_threshold_bytes(Some("4")), DEFAULT);
        assert_eq!(prune_threshold_bytes(Some("0")), DEFAULT);
        assert_eq!(prune_threshold_bytes(Some("-8")), DEFAULT);
        assert_eq!(prune_threshold_bytes(Some("16")), 16 * MB);
    }

    #[test]
    fn threshold_defaults_for_garbage() {
        assert_eq!(prune_threshold_bytes(Some("nope")), DEFAULT);
        assert_eq!(prune_threshold_bytes(Some("512mb")), DEFAULT);
        assert_eq!(prune_threshold_bytes(Some("NaN")), DEFAULT);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn runtime_types_cover_http_caches_only() {
        use webkit2gtk::WebsiteDataTypes;

        let types = runtime_cache_types();
        assert_eq!(
            types,
            WebsiteDataTypes::MEMORY_CACHE | WebsiteDataTypes::DISK_CACHE
        );

        let forbidden = WebsiteDataTypes::COOKIES
            | WebsiteDataTypes::INDEXEDDB_DATABASES
            | WebsiteDataTypes::SERVICE_WORKER_REGISTRATIONS
            | WebsiteDataTypes::DOM_CACHE
            | WebsiteDataTypes::LOCAL_STORAGE
            | WebsiteDataTypes::SESSION_STORAGE
            | WebsiteDataTypes::HSTS_CACHE
            | WebsiteDataTypes::ITP
            | WebsiteDataTypes::DEVICE_ID_HASH_SALT;
        assert!(
            !types.intersects(forbidden),
            "runtime cache types must never touch session state"
        );
        assert!(!types.contains(WebsiteDataTypes::ALL));
    }
}
