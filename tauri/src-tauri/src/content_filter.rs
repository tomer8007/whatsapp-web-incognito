//! WebKitGTK request blocking via `WebKitUserContentFilter`.
//!
//! Tauri's `on_web_resource_request` is not implemented for WebKitGTK in wry 0.58,
//! and `WebKitWebResource::sent-request` is observer-only. The supported Rust-reachable
//! path is a content filter compiled by WebKit from JSON rules (see
//! `content_filter_rules.rs`).
//!
//! The safe `webkit2gtk` bindings expose `remove_filter_by_id`/`remove_all_filters` but
//! not `add_filter` or the filter store, so this module talks to `webkit2gtk::ffi`
//! directly. Everything here runs on the GTK main thread, inside `with_webview`.

/// Sorted, deduplicated host list shared with the Electron session filter.
pub fn hosts() -> Vec<String> {
    crate::request_policy::blocked_hosts()
}

/// Install the filter, then call `done` exactly once (from the main thread).
///
/// `done` is the navigation that must wait for the filter: the window is created on
/// `about:blank` so no WhatsApp request can race the compile. A 5-second GLib timeout
/// fires `done` anyway, so a broken filter store cannot leave the app blank.
pub fn install<F: FnOnce() + Send + 'static>(window: &tauri::WebviewWindow, done: F) {
    #[cfg(target_os = "linux")]
    {
        linux::install(window, done);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
        done();
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::ffi::CString;
    use std::sync::{Arc, Mutex};
    use webkit2gtk::glib::translate::{from_glib_full, ToGlibPtr};
    use webkit2gtk::{ffi, gio, glib, WebViewExt};

    type Done = Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>;

    fn fire(done: &Done) {
        let f = done.lock().ok().and_then(|mut guard| guard.take());
        if let Some(f) = f {
            f();
        }
    }

    struct SaveCtx {
        manager: webkit2gtk::UserContentManager,
        // Kept alive until the async save calls back.
        _store: glib::Object,
        _bytes: glib::Bytes,
        done: Done,
    }

    unsafe extern "C" fn on_saved(
        source: *mut glib::gobject_ffi::GObject,
        res: *mut gio::ffi::GAsyncResult,
        user_data: glib::ffi::gpointer,
    ) {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let ctx = Box::from_raw(user_data as *mut SaveCtx);
            let mut error: *mut glib::ffi::GError = std::ptr::null_mut();
            let filter = ffi::webkit_user_content_filter_store_save_finish(
                source as *mut ffi::WebKitUserContentFilterStore,
                res,
                &mut error,
            );
            if filter.is_null() {
                if error.is_null() {
                    eprintln!("[wai] content filter compile failed");
                } else {
                    let err: glib::Error = from_glib_full(error);
                    eprintln!("[wai] content filter compile failed: {err}");
                }
            } else {
                ffi::webkit_user_content_manager_add_filter(
                    ctx.manager.to_glib_none().0,
                    filter,
                );
                ffi::webkit_user_content_filter_unref(filter);
                eprintln!("[wai] content filter installed ({} hosts)", super::hosts().len());
            }
            fire(&ctx.done);
        }));
    }

    pub fn install<F: FnOnce() + Send + 'static>(window: &tauri::WebviewWindow, done: F) {
        use tauri::Manager;

        let host_list = super::hosts();
        let refs: Vec<&str> = host_list.iter().map(String::as_str).collect();
        let json = match crate::content_filter_rules::rules_json(&refs) {
            Ok(json) => json,
            Err(e) => {
                eprintln!("[wai] content filter rules invalid: {e}");
                done();
                return;
            }
        };
        let store_dir = match window.app_handle().path().app_local_data_dir() {
            Ok(dir) => dir.join("content-filter"),
            Err(e) => {
                eprintln!("[wai] content filter store path unavailable: {e}");
                done();
                return;
            }
        };

        let done: Done = Arc::new(Mutex::new(Some(Box::new(done))));
        let done_in = done.clone();
        let result = window.with_webview(move |webview| {
            let timeout = done_in.clone();
            glib::timeout_add_seconds_local_once(5, move || fire(&timeout));

            let view = webview.inner();
            let Some(manager) = view.user_content_manager() else {
                eprintln!("[wai] content filter: no UserContentManager");
                fire(&done_in);
                return;
            };
            let Ok(path) = CString::new(store_dir.to_string_lossy().as_bytes()) else {
                fire(&done_in);
                return;
            };
            let store: glib::Object = unsafe {
                from_glib_full(
                    ffi::webkit_user_content_filter_store_new(path.as_ptr())
                        as *mut glib::gobject_ffi::GObject,
                )
            };
            let bytes = glib::Bytes::from_owned(json.into_bytes());
            let identifier = CString::new("wai-request-policy").expect("static identifier");

            let ctx = Box::new(SaveCtx {
                manager,
                _store: store.clone(),
                _bytes: bytes.clone(),
                done: done_in,
            });
            let store_ptr: *mut glib::gobject_ffi::GObject = store.to_glib_none().0;
            unsafe {
                ffi::webkit_user_content_filter_store_save(
                    store_ptr as *mut ffi::WebKitUserContentFilterStore,
                    identifier.as_ptr(),
                    bytes.to_glib_none().0,
                    std::ptr::null_mut(),
                    Some(on_saved),
                    Box::into_raw(ctx) as *mut _,
                );
            }
        });
        if result.is_err() {
            fire(&done);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_are_unique_and_include_push_and_telemetry() {
        let h = hosts();
        assert!(h.contains(&"push.whatsapp.com".to_string()));
        assert!(h.contains(&"google-analytics.com".to_string()));
        let mut sorted = h.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(h, sorted);
    }

    #[test]
    fn generated_rules_cover_every_host() {
        let h = hosts();
        let refs: Vec<&str> = h.iter().map(String::as_str).collect();
        let json = crate::content_filter_rules::rules_json(&refs).unwrap();
        assert_eq!(json.matches("\"action\":{\"type\":\"block\"}").count(), h.len());
    }
}
