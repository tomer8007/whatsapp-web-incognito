//! Non-Linux stand-in for the screen-capture backend.
//!
//! WebView2 (Windows) and WKWebView (macOS) implement `getDisplayMedia`
//! themselves, so the page polyfill does nothing there and there is no portal or
//! PipeWire to drive. The commands still exist with the same argument names so
//! the bridge surface and the ACL are identical on every platform.

#![allow(dead_code)]

use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;

use crate::state::AppState;

#[derive(Default)]
pub struct CaptureManager;

#[derive(Debug, Serialize)]
pub struct CaptureError {
    pub code: &'static str,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct CaptureInfo {
    pub id: u64,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

fn check(state: &AppState, nonce: &str) -> Result<(), CaptureError> {
    state.check_nonce(nonce).map_err(|message| CaptureError {
        code: "NotReadableError",
        message,
    })
}

#[tauri::command]
pub async fn capture_start(
    state: State<'_, AppState>,
    _capture: State<'_, CaptureManager>,
    nonce: String,
    _fps: u32,
    _on_frame: Channel<InvokeResponseBody>,
) -> Result<CaptureInfo, CaptureError> {
    check(&state, &nonce)?;
    Err(CaptureError {
        code: "NotAllowedError",
        message: "screen capture is provided by the platform webview".into(),
    })
}

#[tauri::command]
pub async fn capture_stop(
    state: State<'_, AppState>,
    _capture: State<'_, CaptureManager>,
    nonce: String,
    _id: u64,
) -> Result<(), CaptureError> {
    check(&state, &nonce)
}
