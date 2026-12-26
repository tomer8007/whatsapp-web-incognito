//! WebKitGTK memory-pressure policy.
//!
//! WebKitGTK only runs its memory-pressure handler when a limit is configured.
//! Without one, the WebProcess that runs WhatsApp is free to grow to several
//! gigabytes before the kernel reclaims anything. The settings are global to
//! every WebKit process created afterwards, so [`install`] must run before the
//! first webview exists.
//!
//! The thresholds are fractions of the limit:
//!
//! - conservative (0.5): release caches and return memory to the OS;
//! - strict (0.7): collect more aggressively;
//! - kill (0.95): terminate the process. Kept close to the limit so a normal
//!   WhatsApp session never reaches it; the watchdog reloads if it does.
//!
//! `WAI_WEBKIT_MEMORY_LIMIT_MB` overrides the limit for tuning on a machine
//! where the default is too tight or too generous.

/// Per-WebKit-process limit. 3 GiB leaves room for a large WhatsApp session
/// while still bounding the multi-gigabyte growth WebKit allows by default.
pub const DEFAULT_LIMIT_MB: u32 = 3072;
const MIN_LIMIT_MB: u32 = 512;
const MAX_LIMIT_MB: u32 = 65536;

/// Parse a `WAI_WEBKIT_MEMORY_LIMIT_MB` value into a usable limit.
///
/// Missing, blank or non-numeric values fall back to the default; valid
/// numbers are clamped so a typo cannot set a limit so low that WebKit spends
/// its life in memory pressure, or so high that it is effectively disabled.
pub fn limit_mb(raw: Option<&str>) -> u32 {
    let Some(raw) = raw else {
        return DEFAULT_LIMIT_MB;
    };
    let Ok(value) = raw.trim().parse::<u32>() else {
        return DEFAULT_LIMIT_MB;
    };
    value.clamp(MIN_LIMIT_MB, MAX_LIMIT_MB)
}

/// Install the memory-pressure settings. Call once, on the GTK main thread,
/// before any webview is created.
#[cfg(target_os = "linux")]
pub fn install() {
    use webkit2gtk::{MemoryPressureSettings, WebsiteDataManager};

    let limit = limit_mb(std::env::var("WAI_WEBKIT_MEMORY_LIMIT_MB").ok().as_deref());
    let mut settings = MemoryPressureSettings::new();
    settings.set_memory_limit(limit);
    // Each setter asserts conservative < strict < kill against the *current*
    // values, so set them from the outside in.
    settings.set_kill_threshold(0.95);
    settings.set_strict_threshold(0.7);
    settings.set_conservative_threshold(0.5);
    settings.set_poll_interval(5.0);
    WebsiteDataManager::set_memory_pressure_settings(&mut settings);
    eprintln!("[wai] webkit memory limit: {limit} MiB");
}

#[cfg(not(target_os = "linux"))]
pub fn install() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_or_junk_values_use_the_default() {
        assert_eq!(limit_mb(None), DEFAULT_LIMIT_MB);
        assert_eq!(limit_mb(Some("")), DEFAULT_LIMIT_MB);
        assert_eq!(limit_mb(Some("  ")), DEFAULT_LIMIT_MB);
        assert_eq!(limit_mb(Some("lots")), DEFAULT_LIMIT_MB);
        assert_eq!(limit_mb(Some("-1")), DEFAULT_LIMIT_MB);
    }

    #[test]
    fn valid_values_are_clamped_to_a_sane_range() {
        assert_eq!(limit_mb(Some("2048")), 2048);
        assert_eq!(limit_mb(Some(" 4096 ")), 4096);
        assert_eq!(limit_mb(Some("1")), MIN_LIMIT_MB);
        assert_eq!(limit_mb(Some("999999999")), MAX_LIMIT_MB);
    }
}
