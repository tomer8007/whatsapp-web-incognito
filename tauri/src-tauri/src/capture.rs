//! Linux screen capture for the `getDisplayMedia` polyfill.
//!
//! Flow (the same one ashpd's `screen_cast_pw` example uses):
//!   xdg-desktop-portal ScreenCast -> PipeWire node id + fd
//!   -> PipeWire worker thread (format negotiation, frame callbacks)
//!   -> bounded frame queue -> IPC Channel -> page canvas.
//!
//! Everything after the portal dialog is deliberately bounded: one queued frame,
//! one in flight. A slow consumer drops frames instead of growing memory, and a
//! capture that is dropped without stop still quits its loop and releases buffers.

use serde::Serialize;
use std::os::fd::OwnedFd;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;

use crate::capture_convert::{to_rgba, PixelFormat};
use crate::capture_state::{self, Event, State as Lifecycle};
use crate::state::AppState;

const MAX_FPS: u32 = 30;
const FORMAT_TIMEOUT: Duration = Duration::from_secs(8);
/// Bound on the portal calls that are not the user's screen picker. A missing or
/// wedged xdg-desktop-portal must fail the request instead of hanging it forever.
const PORTAL_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Serialize)]
pub struct CaptureError {
    pub code: &'static str,
    pub message: String,
}

impl CaptureError {
    fn not_allowed(message: impl Into<String>) -> Self {
        Self { code: "NotAllowedError", message: message.into() }
    }

    fn not_readable(message: impl Into<String>) -> Self {
        Self { code: "NotReadableError", message: message.into() }
    }
}

#[derive(Debug, Serialize)]
pub struct CaptureInfo {
    pub id: u64,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

enum Control {
    Quit,
}

/// Messages queued for the IPC forwarder.
enum Out {
    Format(u32, u32),
    Frame(Vec<u8>),
}

/// Lifecycle and live handle under ONE lock: a stop that arrives between "portal
/// ready" and "handle stored" must either see the handle or cancel the transition,
/// never leave an untracked capture behind.
#[derive(Default)]
struct CaptureInner {
    lifecycle: Lifecycle,
    handle: Option<CaptureHandle>,
}

#[derive(Default)]
pub struct CaptureManager {
    inner: Mutex<CaptureInner>,
    next_id: AtomicU64,
}

impl CaptureManager {
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, CaptureInner>, CaptureError> {
        self.inner
            .lock()
            .map_err(|_| CaptureError::not_readable("capture lock poisoned"))
    }

    /// Apply one lifecycle event. The handle-side cleanup is the caller's job:
    /// [`CaptureHandle::shutdown`] performs exactly the ordered teardown the model
    /// reports.
    fn advance(inner: &mut CaptureInner, event: Event) -> Result<Lifecycle, CaptureError> {
        let (next, _cleanup) = capture_state::transition(inner.lifecycle, event)
            .map_err(|e| CaptureError::not_readable(e.reason))?;
        inner.lifecycle = next;
        Ok(next)
    }
}

struct CaptureHandle {
    id: u64,
    control: pipewire::channel::Sender<Control>,
    session: Mutex<Option<ashpd::desktop::Session<ashpd::desktop::screencast::Screencast>>>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    forward: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl CaptureHandle {
    async fn shutdown(self) {
        let _ = self.control.send(Control::Quit);
        let worker = self.worker.lock().ok().and_then(|mut g| g.take());
        let forward = self.forward.lock().ok().and_then(|mut g| g.take());
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if let Some(worker) = worker {
                let _ = worker.join();
            }
            if let Some(forward) = forward {
                let _ = forward.join();
            }
        })
        .await;
        let session = self.session.lock().ok().and_then(|mut g| g.take());
        if let Some(session) = session {
            let _ = session.close().await;
        }
    }
}

impl Drop for CaptureHandle {
    fn drop(&mut self) {
        // Non-blocking fallback: the loop quits, the thread ends, and the portal
        // session is closed when the D-Bus connection goes away.
        let _ = self.control.send(Control::Quit);
    }
}

fn map_portal(error: ashpd::Error) -> CaptureError {
    match &error {
        ashpd::Error::Response(ashpd::desktop::ResponseError::Cancelled) => {
            CaptureError::not_allowed("screen capture was cancelled")
        }
        _ => CaptureError::not_readable(error.to_string()),
    }
}

struct PortalStream {
    node_id: u32,
    size: Option<(i32, i32)>,
    fd: OwnedFd,
    session: ashpd::desktop::Session<ashpd::desktop::screencast::Screencast>,
}

/// Run one portal call with a deadline. The screen picker itself is deliberately
/// NOT bounded: the user may take as long as they like to choose.
async fn bounded<T, F>(label: &str, fut: F) -> Result<T, CaptureError>
where
    F: std::future::Future<Output = Result<T, ashpd::Error>>,
{
    match tokio::time::timeout(PORTAL_TIMEOUT, fut).await {
        Ok(result) => result.map_err(map_portal),
        Err(_) => Err(CaptureError::not_readable(format!(
            "the desktop portal did not answer while {label}"
        ))),
    }
}

async fn open_portal() -> Result<PortalStream, CaptureError> {
    use ashpd::desktop::screencast::{
        CursorMode, Screencast, SelectSourcesOptions, SourceType,
    };
    use ashpd::desktop::PersistMode;

    let proxy = bounded("creating the screencast proxy", Screencast::new()).await?;
    let session = bounded(
        "creating the screencast session",
        proxy.create_session(Default::default()),
    )
    .await?;
    bounded(
        "selecting the capture sources",
        proxy.select_sources(
            &session,
            SelectSourcesOptions::default()
                .set_cursor_mode(CursorMode::HIDDEN)
                .set_sources(SourceType::MONITOR | SourceType::WINDOW)
                .set_multiple(false)
                .set_restore_token(None)
                .set_persist_mode(PersistMode::DoNot),
        ),
    )
    .await?;
    // The picker: intentionally unbounded (the user is choosing a screen).
    let response = proxy
        .start(&session, None, Default::default())
        .await
        .map_err(map_portal)?
        .response()
        .map_err(map_portal)?;
    let stream = response
        .streams()
        .first()
        .ok_or_else(|| CaptureError::not_readable("no screen selected"))?;
    let node_id = stream.pipe_wire_node_id();
    let size = stream.size();
    let fd = bounded(
        "opening the PipeWire stream",
        proxy.open_pipe_wire_remote(&session, Default::default()),
    )
    .await?;
    Ok(PortalStream { node_id, size, fd, session })
}

struct UserData {
    format: pipewire::spa::param::video::VideoInfoRaw,
    last_emit: Instant,
    budget: Duration,
    frames: mpsc::SyncSender<Out>,
    format_once: Option<mpsc::Sender<Result<(u32, u32), String>>>,
    warned_format: bool,
}

fn pixel_format(fmt: pipewire::spa::param::video::VideoFormat) -> Option<PixelFormat> {
    use pipewire::spa::param::video::VideoFormat;
    match fmt {
        VideoFormat::BGRx => Some(PixelFormat::Bgrx),
        VideoFormat::RGBx => Some(PixelFormat::Rgbx),
        VideoFormat::RGBA => Some(PixelFormat::Rgba),
        VideoFormat::BGRA => Some(PixelFormat::Bgra),
        _ => None,
    }
}

fn worker(
    node_id: u32,
    fd: OwnedFd,
    fps: u32,
    frames: mpsc::SyncSender<Out>,
    format_once: mpsc::Sender<Result<(u32, u32), String>>,
    control: pipewire::channel::Receiver<Control>,
) {
    use pipewire as pw;

    pw::init();
    let mainloop = match pw::main_loop::MainLoopRc::new(None) {
        Ok(m) => m,
        Err(e) => {
            let _ = format_once.send(Err(e.to_string()));
            return;
        }
    };
    let context = match pw::context::ContextRc::new(&mainloop, None) {
        Ok(c) => c,
        Err(e) => {
            let _ = format_once.send(Err(e.to_string()));
            return;
        }
    };
    let core = match context.connect_fd(fd, None) {
        Ok(c) => c,
        Err(e) => {
            let _ = format_once.send(Err(e.to_string()));
            return;
        }
    };
    let stream = match pw::stream::StreamBox::new(
        &core,
        "wa-capture",
        pw::properties::properties! {
            *pw::keys::MEDIA_TYPE => "Video",
            *pw::keys::MEDIA_CATEGORY => "Capture",
            *pw::keys::MEDIA_ROLE => "Screen",
        },
    ) {
        Ok(s) => s,
        Err(e) => {
            let _ = format_once.send(Err(e.to_string()));
            return;
        }
    };

    let budget = Duration::from_millis((1000 / fps.max(1) as u64).max(1));
    // mpsc::Sender is Clone; the UserData owns the original, these error paths need one.
    let format_err = format_once.clone();
    let data = UserData {
        format: Default::default(),
        last_emit: Instant::now()
            .checked_sub(budget)
            .unwrap_or_else(Instant::now),
        budget,
        frames,
        format_once: Some(format_once),
        warned_format: false,
    };

    let listener = stream
        .add_local_listener_with_user_data(data)
        .param_changed(|_, ud, id, param| {
            let Some(param) = param else { return };
            if id != pipewire::spa::param::ParamType::Format.as_raw() {
                return;
            }
            let Ok((media_type, media_subtype)) =
                pipewire::spa::param::format_utils::parse_format(param)
            else {
                return;
            };
            if media_type != pipewire::spa::param::format::MediaType::Video
                || media_subtype != pipewire::spa::param::format::MediaSubtype::Raw
            {
                return;
            }
            if ud.format.parse(param).is_err() {
                return;
            }
            let width = ud.format.size().width;
            let height = ud.format.size().height;
            if width == 0 || height == 0 {
                return;
            }
            if let Some(tx) = ud.format_once.take() {
                let _ = tx.send(Ok((width, height)));
            }
            let _ = ud.frames.try_send(Out::Format(width, height));
        })
        .process(|stream, ud| {
            let Some(mut buffer) = stream.dequeue_buffer() else { return };
            let now = Instant::now();
            // Always dequeue: an un-dequeued buffer stalls the stream. Dropping the
            // frame here is the backpressure story below the fps throttle.
            if now.duration_since(ud.last_emit) < ud.budget {
                return;
            }

            let width = ud.format.size().width;
            let height = ud.format.size().height;
            let Some(pixel) = pixel_format(ud.format.format()) else {
                if !ud.warned_format {
                    ud.warned_format = true;
                    eprintln!("[wai] capture: unsupported pixel format {:?}", ud.format.format());
                }
                return;
            };

            let datas = buffer.datas_mut();
            let Some(data) = datas.first_mut() else { return };
            let chunk = data.chunk();
            let size = chunk.size() as usize;
            let stride = chunk.stride();
            let offset = chunk.offset() as usize;
            if size == 0 || stride == 0 {
                return;
            }
            let Some(mapped) = data.data() else {
                return; // DMA-BUF is not mapped by MAP_BUFFERS
            };
            let abs_stride = stride.unsigned_abs() as usize;
            let span = (height as usize - 1).saturating_mul(abs_stride) + width as usize * 4;
            let base = if stride >= 0 {
                offset
            } else {
                offset.saturating_sub((height as usize - 1) * abs_stride)
            };
            if base + span > mapped.len() {
                return;
            }
            let Ok(frame) = to_rgba(
                &mapped[base..base + span],
                width,
                height,
                stride,
                pixel,
            ) else {
                return;
            };
            ud.last_emit = now;
            let _ = ud.frames.try_send(Out::Frame(frame));
        })
        .register();

    let _listener = match listener {
        Ok(l) => l,
        Err(e) => {
            let _ = format_err.send(Err(e.to_string()));
            return;
        }
    };

    let obj = pipewire::spa::pod::object!(
        pipewire::spa::utils::SpaTypes::ObjectParamFormat,
        pipewire::spa::param::ParamType::EnumFormat,
        pipewire::spa::pod::property!(
            pipewire::spa::param::format::FormatProperties::MediaType,
            Id,
            pipewire::spa::param::format::MediaType::Video
        ),
        pipewire::spa::pod::property!(
            pipewire::spa::param::format::FormatProperties::MediaSubtype,
            Id,
            pipewire::spa::param::format::MediaSubtype::Raw
        ),
        pipewire::spa::pod::property!(
            pipewire::spa::param::format::FormatProperties::VideoFormat,
            Choice,
            Enum,
            Id,
            pipewire::spa::param::video::VideoFormat::BGRx,
            pipewire::spa::param::video::VideoFormat::BGRx,
            pipewire::spa::param::video::VideoFormat::RGBx,
            pipewire::spa::param::video::VideoFormat::RGBA,
            pipewire::spa::param::video::VideoFormat::BGRA,
        ),
        pipewire::spa::pod::property!(
            pipewire::spa::param::format::FormatProperties::VideoSize,
            Choice,
            Range,
            Rectangle,
            pipewire::spa::utils::Rectangle { width: 1280, height: 720 },
            pipewire::spa::utils::Rectangle { width: 1, height: 1 },
            pipewire::spa::utils::Rectangle { width: 8192, height: 8192 }
        ),
        pipewire::spa::pod::property!(
            pipewire::spa::param::format::FormatProperties::VideoFramerate,
            Choice,
            Range,
            Fraction,
            pipewire::spa::utils::Fraction { num: fps, denom: 1 },
            pipewire::spa::utils::Fraction { num: 1, denom: 1 },
            pipewire::spa::utils::Fraction { num: 60, denom: 1 }
        ),
    );
    let Ok(values) = pipewire::spa::pod::serialize::PodSerializer::serialize(
        std::io::Cursor::new(Vec::new()),
        &pipewire::spa::pod::Value::Object(obj),
    ) else {
        return;
    };
    let values = values.0.into_inner();
    let Some(pod) = pipewire::spa::pod::Pod::from_bytes(&values) else { return };
    let mut params = [pod];

    if let Err(e) = stream.connect(
        pipewire::spa::utils::Direction::Input,
        Some(node_id),
        pipewire::stream::StreamFlags::AUTOCONNECT | pipewire::stream::StreamFlags::MAP_BUFFERS,
        &mut params,
    ) {
        let _ = format_err.send(Err(e.to_string()));
        return;
    }

    // Keep the mainloop alive and quit it from the manager thread.
    let quit_loop = mainloop.clone();
    let _attached = control.attach(mainloop.loop_(), move |_| quit_loop.quit());

    mainloop.run();
}

#[tauri::command]
pub async fn capture_start(
    state: State<'_, AppState>,
    capture: State<'_, CaptureManager>,
    nonce: String,
    fps: u32,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<CaptureInfo, CaptureError> {
    state
        .check_nonce(&nonce)
        .map_err(CaptureError::not_readable)?;

    let id = capture.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    // Claiming `Starting` under the lock is what serialises concurrent starts:
    // the state machine rejects the second one with "already starting".
    {
        let mut inner = capture.lock()?;
        CaptureManager::advance(&mut inner, Event::Start { id })?;
    }

    let fps = fps.clamp(1, MAX_FPS);
    let portal = match open_portal().await {
        Ok(portal) => portal,
        Err(e) => {
            if let Ok(mut inner) = capture.inner.lock() {
                let _ = CaptureManager::advance(&mut inner, Event::PortalCancelled);
            }
            return Err(e);
        }
    };
    let _ = portal.size; // negotiated size wins; the portal size is informational

    let (frames_tx, frames_rx) = mpsc::sync_channel::<Out>(1);
    let (format_tx, format_rx) = mpsc::channel::<Result<(u32, u32), String>>();
    let (control_tx, control_rx) = pipewire::channel::channel::<Control>();

    let worker_thread = std::thread::spawn(move || {
        worker(portal.node_id, portal.fd, fps, frames_tx, format_tx, control_rx)
    });
    let forward_thread = std::thread::spawn(move || {
        while let Ok(item) = frames_rx.recv() {
            let sent = match item {
                Out::Format(width, height) => on_frame.send(InvokeResponseBody::Json(
                    serde_json::json!({
                        "type": "format", "width": width, "height": height, "fps": fps
                    })
                    .to_string(),
                )),
                Out::Frame(bytes) => on_frame.send(InvokeResponseBody::Raw(bytes)),
            };
            if sent.is_err() {
                break;
            }
        }
    });

    let handle = CaptureHandle {
        id,
        control: control_tx,
        session: Mutex::new(Some(portal.session)),
        worker: Mutex::new(Some(worker_thread)),
        forward: Mutex::new(Some(forward_thread)),
    };

    match format_rx.recv_timeout(FORMAT_TIMEOUT) {
        Ok(Ok((width, height))) => {
            // The guard must not be alive across the await below, or the command
            // future stops being Send. `pending` keeps the handle usable when the
            // state machine refuses the transition.
            let mut pending = Some(handle);
            let advanced = {
                let mut inner = capture.lock()?;
                let advanced = CaptureManager::advance(&mut inner, Event::PortalReady);
                if advanced.is_ok() {
                    inner.handle = pending.take();
                }
                advanced
            };
            match advanced {
                Ok(_) => Ok(CaptureInfo { id, width, height, fps }),
                // A stop or a second teardown won while the portal was starting.
                Err(e) => {
                    if let Some(handle) = pending.take() {
                        handle.shutdown().await;
                    }
                    Err(e)
                }
            }
        }
        Ok(Err(e)) => {
            handle.shutdown().await;
            if let Ok(mut inner) = capture.inner.lock() {
                let _ = CaptureManager::advance(&mut inner, Event::PortalCancelled);
            }
            Err(CaptureError::not_readable(e))
        }
        Err(_) => {
            handle.shutdown().await;
            if let Ok(mut inner) = capture.inner.lock() {
                let _ = CaptureManager::advance(&mut inner, Event::PortalCancelled);
            }
            Err(CaptureError::not_readable("timed out waiting for a video format"))
        }
    }
}

#[tauri::command]
pub async fn capture_stop(
    state: State<'_, AppState>,
    capture: State<'_, CaptureManager>,
    nonce: String,
    id: u64,
) -> Result<(), CaptureError> {
    state
        .check_nonce(&nonce)
        .map_err(CaptureError::not_readable)?;

    let handle = {
        let mut inner = capture.lock()?;
        if inner.handle.as_ref().map(|h| h.id) != Some(id) {
            // Idempotent: an already-stopped or never-started id is not an error,
            // and a different live capture is left alone. A start still in flight
            // has not returned its id to the page, so it cannot be addressed here.
            return Ok(());
        }
        match CaptureManager::advance(&mut inner, Event::Stop) {
            Ok(_) => inner.handle.take(),
            Err(_) => None,
        }
    };
    if let Some(handle) = handle {
        // Performs the ordered teardown the model reports: quit the loop, close the
        // session, drop the channel, join the worker.
        handle.shutdown().await;
        if let Ok(mut inner) = capture.inner.lock() {
            let _ = CaptureManager::advance(&mut inner, Event::WorkerExited);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes_are_the_browser_names() {
        assert_eq!(CaptureError::not_allowed("x").code, "NotAllowedError");
        assert_eq!(CaptureError::not_readable("x").code, "NotReadableError");
    }

    #[test]
    fn portal_cancel_maps_to_not_allowed_and_the_rest_to_not_readable() {
        let cancelled = ashpd::Error::Response(ashpd::desktop::ResponseError::Cancelled);
        assert_eq!(map_portal(cancelled).code, "NotAllowedError");
        let other = ashpd::Error::Response(ashpd::desktop::ResponseError::Other);
        assert_eq!(map_portal(other).code, "NotReadableError");
    }

    #[test]
    fn a_second_start_is_rejected_while_one_is_in_flight() {
        let mut inner = CaptureInner::default();
        assert!(CaptureManager::advance(&mut inner, Event::Start { id: 1 }).is_ok());
        // The portal is still open: another start must not open a second one.
        assert!(CaptureManager::advance(&mut inner, Event::Start { id: 2 }).is_err());
        // A failed start releases the slot for a retry.
        assert!(CaptureManager::advance(&mut inner, Event::PortalCancelled).is_ok());
        assert!(CaptureManager::advance(&mut inner, Event::Start { id: 3 }).is_ok());
    }

    #[test]
    fn only_rgba_family_formats_are_accepted() {
        use pipewire::spa::param::video::VideoFormat;
        assert_eq!(pixel_format(VideoFormat::BGRx), Some(PixelFormat::Bgrx));
        assert_eq!(pixel_format(VideoFormat::RGBA), Some(PixelFormat::Rgba));
        assert_eq!(pixel_format(VideoFormat::I420), None);
    }
}
