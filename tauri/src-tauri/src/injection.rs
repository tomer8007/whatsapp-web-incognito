//! The injection sequence.
//!
//! This is a port of the ordered steps in `app/electron/preload.js`
//! (`bridge, nativeWs, socketTracker, critical, notifications, bootstrap, shim,
//! diagnostics, styles, mainRest, deferred, arm, ui`), expressed as SEPARATE Tauri
//! initialization scripts. Separate is load-bearing (C3): concatenating groups makes the
//! last top-level declaration win, which is how `interception.js` once silently called
//! `ui.js`'s `initialize`.
//!
//! `initialization_script` is main-frame only in Tauri 2.13, which is what we want: the
//! bridge and its nonce must not exist in a cross-origin iframe.

use serde_json::Value;

use crate::artifacts;
use crate::state::AppState;

pub struct Script {
    #[cfg_attr(not(test), allow(dead_code))]
    pub name: &'static str,
    pub source: String,
}

fn js_literal(value: &Value) -> String {
    // U+2028/U+2029 are valid JSON but historically ended a JS string literal.
    serde_json::to_string(value)
        .expect("bootstrap state is serializable")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

fn bridge(nonce: &str) -> String {
    let nonce = serde_json::to_string(nonce).expect("nonce is a string");
    artifacts::BRIDGE.replace("__WAI_NONCE__", &nonce)
}

fn bootstrap(state: &AppState) -> String {
    format!(
        "window.__WAI_BOOTSTRAP__ = {};",
        js_literal(&Value::Object(state.bootstrap()))
    )
}

fn arm() -> String {
    "(function(){try{\
       if(window.__WAI__&&typeof window.__WAI__.arm==='function')window.__WAI__.arm();\
     }catch(e){\
       try{if(window.__WAI_IPC__&&window.__WAI_IPC__.reportFailure)window.__WAI_IPC__.reportFailure('arm',String((e&&e.message)||e));}catch(_){}\
     }})();"
        .to_string()
}

/// The UI group is document-idle by design. It is wrapped in a DOM-ready gate instead of
/// being injected raw at document_start, and the wrapper keeps the group's declarations
/// out of the other groups' scope (C3).
///
/// The body is inserted verbatim as an argument, not through `{ui}` in the format string,
/// so braces inside ui.js cannot corrupt the wrapper.
fn ui_runner() -> String {
    format!(
        "(function(){{\n\
           if(window.__WAI_UI_STARTED__) return;\n\
           window.__WAI_UI_STARTED__ = true;\n\
           var done = false;\n\
           function run(){{\n\
             if(done) return; done = true;\n\
             try {{\n{ui}\n             }} catch(e) {{\n\
               try {{ if(window.__WAI_IPC__&&window.__WAI_IPC__.reportFailure) window.__WAI_IPC__.reportFailure('ui', String((e&&e.message)||e)); }} catch(_) {{}}\n\
             }}\n\
           }}\n\
           if(document.readyState === 'loading') {{\n\
             document.addEventListener('DOMContentLoaded', run, {{ once: true }});\n\
             setTimeout(run, 20000);\n\
           }} else {{ run(); }}\n\
         }})();",
        ui = artifacts::UI
    )
}

/// Ordered initialization scripts for the main window.
pub fn scripts(state: &AppState) -> Vec<Script> {
    let mut out = Vec::new();
    let mut push = |name: &'static str, source: String| {
        if source.trim().is_empty() {
            // An empty group is legal (deferred is empty today), but an empty CRITICAL
            // would mean the hook silently does not exist.
            if name == "critical" || name == "bridge" || name == "shim" {
                panic!("injection artifact {name} is empty");
            }
        }
        out.push(Script { name, source });
    };

    // 1. The bridge first: every later step may report through it (C2).
    push("bridge", bridge(&state.nonce));
    // 1b. The hard deadline (C1), in the same order as preload.js: capture the native
    //     constructor, bind the liveness tracker, then run the critical hooks.
    push("nativeWs", artifacts::NATIVE_WS.to_string());
    push("socketTracker", artifacts::SOCKET_TRACKER.to_string());
    push("critical", artifacts::CRITICAL.to_string());
    push("notifications", artifacts::NOTIFICATIONS.to_string());
    // Tauri-only: WebKitGTK has no getDisplayMedia, so the polyfill is part of the
    // Tauri sequence but has no Electron STEP_ORDER counterpart.
    push("displayMedia", artifacts::DISPLAY_MEDIA.to_string());
    // 2. Synchronous bootstrap + shim (C4).
    push("bootstrap", bootstrap(state));
    push("shim", artifacts::SHIM.to_string());
    push("diagnostics", artifacts::DIAGNOSTICS.to_string());
    // 3. Inline CSS: the page CSP refuses shell-owned schemes.
    push("styles", artifacts::STYLES.to_string());
    // 4. The rest of the main group, still at document_start.
    push("mainRest", artifacts::MAIN_REST.to_string());
    push("deferred", artifacts::DEFERRED.to_string());
    push("arm", arm());
    // 5. UI at document-idle.
    push("ui", ui_runner());

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn state() -> AppState {
        let dir = std::env::temp_dir().join(format!(
            "wai-injection-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::load(&dir);
        let _ = std::fs::remove_dir_all(PathBuf::from(&dir));
        state
    }

    #[test]
    fn sequence_preserves_the_electron_order() {
        let scripts = scripts(&state());
        let names: Vec<_> = scripts.iter().map(|s| s.name).collect();
        assert_eq!(
            names,
            vec![
                "bridge", "nativeWs", "socketTracker", "critical", "notifications",
                "displayMedia", "bootstrap", "shim", "diagnostics", "styles", "mainRest",
                "deferred", "arm", "ui"
            ]
        );
    }

    /// The Electron preload is the reference implementation. If its STEP_ORDER grows a
    /// step, this fails until the Tauri sequence grows it too.
    #[test]
    fn sequence_matches_preload_step_order() {
        const PRELOAD: &str = include_str!("../../../app/electron/preload.js");
        let marker = "const STEP_ORDER = [";
        let start = PRELOAD.find(marker).expect("STEP_ORDER present") + marker.len();
        let end = PRELOAD[start..].find("];").expect("STEP_ORDER closed") + start;
        let expected: Vec<&str> = PRELOAD[start..end]
            .split(',')
            .map(|s| s.trim().trim_matches('\''))
            .filter(|s| !s.is_empty())
            .collect();
        let actual: Vec<&str> = scripts(&state())
            .iter()
            .map(|s| s.name)
            // Tauri-only steps have no Electron counterpart.
            .filter(|name| *name != "displayMedia")
            .collect();
        assert_eq!(actual, expected);
    }

    #[test]
    fn bridge_has_the_nonce_and_no_placeholder() {
        let state = state();
        let source = bridge(&state.nonce);
        assert!(!source.contains("__WAI_NONCE__"));
        assert!(source.contains(&state.nonce));
    }

    #[test]
    fn bootstrap_is_a_js_assignment_with_shared_prefs() {
        let source = bootstrap(&state());
        assert!(source.starts_with("window.__WAI_BOOTSTRAP__ = {"));
        assert!(source.contains("readConfirmationsHook"));
        assert!(!source.contains("autostart"), "shell-only prefs must not reach the page");
    }

    #[test]
    fn ui_runner_embeds_the_group_verbatim_and_is_gated() {
        let source = ui_runner();
        assert!(source.contains("DOMContentLoaded"));
        assert!(source.contains(artifacts::UI.trim_end()));
        assert!(source.contains("__WAI_UI_STARTED__"));
    }

    #[test]
    fn every_required_script_is_non_empty() {
        // `deferred` is an intentionally empty group today (it exists so future deferred
        // dependencies do not reorder the critical path). Everything else must carry code.
        for script in scripts(&state()) {
            if script.name == "deferred" {
                continue;
            }
            assert!(
                !script.source.trim().is_empty(),
                "{} must not be empty",
                script.name
            );
        }
    }
}
