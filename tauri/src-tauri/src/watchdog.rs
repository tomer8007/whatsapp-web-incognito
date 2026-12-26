//! Liveness watchdog, first complete slice.
//!
//! A dead hook is indistinguishable from a working one unless the shell derives the
//! status instead of assuming it. This ports the core of `app/electron/watchdog.js`
//! that needs no live probe:
//!
//!   * a navigation that produces no injection within the grace window;
//!   * a page that reports a failure;
//!   * a shim that never booted;
//!   * a hook that never armed.
//!
//! Escalation is a reload, because Tauri initialization scripts cannot be re-run in a
//! live document (the Electron watchdog can cheaply re-arm; we cannot). Backoff is
//! exponential and capped, and stops after `MAX_ESCALATIONS` so a permanently broken
//! page is not reloaded forever.
//!
//! All core rules from `app/electron/watchdog.js` are ported, including the
//! generation-decrease check and the recovering state shown in the tray.
//! Only the cheap in-place re-arm path is omitted because Tauri initialization
//! scripts cannot be re-run in a live document.

use serde::Deserialize;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

pub const NAV_GRACE: Duration = Duration::from_secs(8);
pub const SETTLE: Duration = Duration::from_secs(5);
pub const SOCKET_CLOSED: Duration = Duration::from_secs(45);
pub const NO_SOCKET: Duration = Duration::from_secs(90);
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
pub const MAX_ESCALATIONS: u32 = 5;
/// Probe cadence while something is wrong (or not yet proven right): fast
/// enough that the socket timeouts below are judged promptly.
const POLL: Duration = Duration::from_secs(3);
/// Probe cadence once the hook is proven alive. Every probe evaluates JS in
/// WhatsApp's multi-hundred-megabyte heap, so backing off when healthy cuts
/// that churn by five without delaying a failure verdict beyond the socket
/// grace windows.
const POLL_HEALTHY: Duration = Duration::from_secs(15);

/// Next sleep before the following probe.
fn next_poll(status: Status) -> Duration {
    if status == Status::Protected {
        POLL_HEALTHY
    } else {
        POLL
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Unknown,
    Protected,
    /// Reserved for the socket probe, which is not ported yet.
    #[allow(dead_code)]
    Reconnecting,
    NotProtected,
}

impl Status {
    pub fn label(self) -> &'static str {
        match self {
            Status::Unknown => "UNKNOWN",
            Status::Protected => "PROTECTED",
            Status::Reconnecting => "RECONNECTING",
            Status::NotProtected => "NOT PROTECTED",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Verdict {
    pub status: Status,
    pub reason: String,
}

impl Verdict {
    fn new(status: Status, reason: impl Into<String>) -> Self {
        Self { status, reason: reason.into() }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProbeAnswer {
    pub ok: bool,
    pub error: Option<String>,
    pub has_wai: bool,
    pub vendor_alive: Option<bool>,
    pub ready_state: Option<String>,
    pub state: Option<PageState>,
    pub wd: Option<WdState>,
    pub now: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PageState {
    pub generation: u64,
    pub hook_alive: bool,
    pub socket_state: i64,
    pub frames_in: u64,
    pub frames_out: u64,
    pub last_frame_at: u64,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WdState {
    pub blocked: u64,
    pub interception_working: bool,
    pub held: u64,
}

/// Read-only counter totals, folded across page reloads (a reload restarts the
/// page's counters at zero, so a plain assignment would lose the total).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Totals {
    pub frames_in: u64,
    pub frames_out: u64,
    pub blocked: u64,
}

#[derive(Debug, Default)]
struct Inner {
    navigation_at: Option<Instant>,
    injected_at: Option<Instant>,
    generation: u64,
    hook_alive: bool,
    failure_at: Option<Instant>,
    failure: Option<String>,
    last_escalation: Option<Instant>,
    recovering: bool,
    attempts: u32,
    escalations: u32,
    /// Last page generation observed via probe. `None` until a probe answers in
    /// the current document (reset in `note_injected`).
    observed_generation: Option<u64>,
    // Live probe. `probe_sent` is (sequence, when); a later answer with an older
    // sequence is ignored.
    probe: Option<ProbeAnswer>,
    probe_at: Option<Instant>,
    probe_sent: Option<(u64, Instant)>,
    probe_seq: u64,
    socket_closed_since: Option<Instant>,
    no_socket_since: Option<Instant>,
    totals: Totals,
    prev: Option<Totals>,
    // Latest probe facts used for the tray detail row.
    socket_state: i64,
    last_frame_at: u64,
    page_now: u64,
    held: u64,
    interception_working: bool,
    recoveries_total: u32,
}

enum ProbeView {
    Fresh(ProbeAnswer),
    Waiting,
    Stale,
}

fn probe_view(inner: &Inner, now: Instant, timeout: Duration) -> ProbeView {
    match (inner.probe.as_ref(), inner.probe_at, inner.probe_sent) {
        (Some(p), Some(at), Some((_, sent))) => {
            if at >= sent {
                ProbeView::Fresh(p.clone())
            } else if now.saturating_duration_since(sent) > timeout {
                ProbeView::Stale
            } else {
                ProbeView::Waiting
            }
        }
        (Some(p), Some(_), None) => ProbeView::Fresh(p.clone()),
        (_, _, Some((_, sent))) if now.saturating_duration_since(sent) > timeout => ProbeView::Stale,
        (_, _, Some(_)) => ProbeView::Waiting,
        // Never probed: fall through to the shell-side facts.
        _ => ProbeView::Stale,
    }
}

fn classify(inner: &mut Inner, now: Instant, nav_grace: Duration, settle: Duration) -> Verdict {
    if inner.failure_at.is_some() {
        return Verdict::new(
            Status::NotProtected,
            format!(
                "page reported a failure: {}",
                inner.failure.as_deref().unwrap_or("unknown")
            ),
        );
    }

    if let Some(nav) = inner.navigation_at {
        let injected_since_nav = inner.injected_at.map(|i| i >= nav).unwrap_or(false);
        if !injected_since_nav {
            let age = now.saturating_duration_since(nav);
            // The very first load has to cross the network; a cold start is not a
            // lost hook. Once we have injected successfully at least once, the tighter
            // post-reload grace applies, because a page that was working and then
            // stopped is the failure this watchdog exists for.
            let grace = if inner.injected_at.is_none() {
                nav_grace.max(Duration::from_secs(60))
            } else {
                nav_grace
            };
            if age > grace {
                return Verdict::new(Status::NotProtected, "navigation produced no injection");
            }
            return Verdict::new(Status::Unknown, "waiting for injection after navigation");
        }
    }

    let Some(injected) = inner.injected_at else {
        if inner.navigation_at.is_none() {
            // The window exists but no load has started yet. Judging here would reload
            // a page that has not had a chance to run its init scripts.
            return Verdict::new(Status::Unknown, "waiting for first load");
        }
        return Verdict::new(Status::NotProtected, "shim missing");
    };
    if now.saturating_duration_since(injected) < settle {
        return Verdict::new(Status::Unknown, "settling");
    }

    match probe_view(inner, now, PROBE_TIMEOUT) {
        ProbeView::Fresh(answer) => {
            if !answer.ok {
                return Verdict::new(
                    Status::NotProtected,
                    format!(
                        "no-page-state: {}",
                        answer.error.as_deref().unwrap_or("no answer")
                    ),
                );
            }
            if !answer.has_wai {
                return Verdict::new(
                    Status::NotProtected,
                    "shim missing (document replaced, or injection lost)",
                );
            }
            let Some(st) = answer.state.as_ref() else {
                return Verdict::new(Status::NotProtected, "shim missing (no state)");
            };
            if let Some(err) = &st.error {
                return Verdict::new(Status::NotProtected, format!("page error: {err}"));
            }
            if st.generation == 0 {
                return Verdict::new(Status::NotProtected, "hook never armed");
            }
            if !st.hook_alive {
                return Verdict::new(Status::NotProtected, "wsHook is not wrapped");
            }
            if answer.vendor_alive == Some(false) {
                return Verdict::new(Status::NotProtected, "vendor dependencies missing");
            }
            if let Some(prev) = inner.observed_generation {
                if st.generation < prev {
                    return Verdict::new(
                        Status::NotProtected,
                        format!("page reloaded (generation {prev} → {})", st.generation),
                    );
                }
            }
            inner.observed_generation = Some(st.generation);

            // 3 = WebSocket.CLOSED. Only report RECONNECTING after the threshold;
            // never reload for it (receipts are not blocked while it lasts, but a
            // reload cannot fix a network outage).
            if st.socket_state == 3 {
                let since = *inner.socket_closed_since.get_or_insert(now);
                if now.saturating_duration_since(since) > SOCKET_CLOSED {
                    return Verdict::new(Status::Reconnecting, "socket closed");
                }
            } else {
                inner.socket_closed_since = None;
            }
            if st.socket_state == -1 {
                let since = *inner.no_socket_since.get_or_insert(now);
                if now.saturating_duration_since(since) > NO_SOCKET {
                    return Verdict::new(Status::Reconnecting, "no socket observed");
                }
            } else {
                inner.no_socket_since = None;
            }
            return Verdict::new(Status::Protected, "hook armed");
        }
        ProbeView::Waiting => {
            return Verdict::new(Status::Unknown, "waiting for probe");
        }
        ProbeView::Stale => {
            // A dispatched probe that never answered means the page may be gone
            // (crash page, destroyed view): Electron's `no-page-state` is NOT
            // protected, and the stale shell-side facts must not claim it is.
            // Before the first probe of a document there is nothing to distrust.
            if inner.probe_sent.is_some() {
                return Verdict::new(
                    Status::NotProtected,
                    "no-page-state: the page did not answer the probe",
                );
            }
        }
    }

    // No probe answer: judge on what the shell itself observed.
    if inner.generation == 0 {
        return Verdict::new(Status::NotProtected, "hook never armed");
    }
    if !inner.hook_alive {
        return Verdict::new(Status::NotProtected, "wsHook is not wrapped");
    }
    Verdict::new(Status::Protected, "hook armed")
}

fn delta(current: u64, previous: u64) -> u64 {
    if current >= previous { current - previous } else { current }
}

struct CountersView {
    frames_in: u64,
    frames_out: u64,
    blocked: u64,
    held: u64,
    recoveries: u32,
    socket_state: i64,
    since_last_frame: Option<u64>,
    interception_working: bool,
}

fn format_counters(v: &CountersView) -> String {
    let socket = match v.socket_state {
        0 => "connecting",
        1 => "open",
        2 => "closing",
        3 => "closed",
        _ => "no socket",
    };
    let mut parts = vec![
        format!("{} in / {} out", v.frames_in, v.frames_out),
        format!("{} blocked", v.blocked),
    ];
    if v.held > 0 {
        parts.push(format!("{} held", v.held));
    }
    if let Some(secs) = v.since_last_frame {
        parts.push(format!("last frame {secs}s ago"));
    }
    if v.recoveries > 0 {
        parts.push(format!("{} recoveries", v.recoveries));
    }
    if !v.interception_working {
        parts.push("interception unconfirmed".to_string());
    }
    parts.push(format!("socket {socket}"));
    parts.join(" · ")
}

/// The canonical Electron probe, wrapped only to refresh the socket state first and
/// to expose the page clock for age calculations. The probe file itself is untouched.
fn probe_script() -> String {
    format!(
        "(function(){{try{{var t=window.WAISocketTracker;if(t&&typeof t.readSocket==='function')t.readSocket();}}catch(e){{}}\
         var r={probe};try{{r.now=Date.now();}}catch(e){{}}return r;}})()",
        probe = crate::artifacts::WATCHDOG_PROBE
    )
}

fn backoff(attempts: u32) -> Duration {
    let secs = 5u64.saturating_mul(1u64 << attempts.min(6));
    Duration::from_secs(secs.min(300))
}

fn should_reload(inner: &Inner, verdict: &Verdict, now: Instant) -> bool {
    if verdict.status != Status::NotProtected || inner.escalations >= MAX_ESCALATIONS {
        return false;
    }
    match inner.last_escalation {
        None => true,
        Some(at) => now.saturating_duration_since(at) >= backoff(inner.attempts),
    }
}

pub struct Watchdog {
    inner: Mutex<Inner>,
    reported: Mutex<Option<Status>>,
}

impl Default for Watchdog {
    fn default() -> Self {
        Self { inner: Mutex::new(Inner::default()), reported: Mutex::new(None) }
    }
}

impl Watchdog {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn note_navigation(&self) {
        if let Ok(mut i) = self.inner.lock() {
            i.navigation_at = Some(Instant::now());
            i.socket_closed_since = None;
            i.no_socket_since = None;
        }
    }

    /// A shim booted in a fresh document: per-document state resets. Counter totals
    /// survive (they are cumulative across reloads); the fold baseline does not.
    ///
    /// The reload budget deliberately does NOT reset here: a page that injects but
    /// never arms would otherwise reload forever, because each reload's injection
    /// would restore the budget. It resets only once the page is actually protected
    /// (see [`Watchdog::note_healthy`]).
    pub fn note_injected(&self) {
        if let Ok(mut i) = self.inner.lock() {
            i.injected_at = Some(Instant::now());
            i.generation = 0;
            i.observed_generation = None;
            i.hook_alive = false;
            i.failure_at = None;
            i.failure = None;
            i.probe = None;
            i.probe_at = None;
            i.probe_sent = None;
            i.socket_closed_since = None;
            i.no_socket_since = None;
            i.prev = None;
        }
    }

    /// A probe-backed Protected verdict: the page is genuinely working again, so a
    /// later, unrelated failure gets a fresh reload budget.
    pub fn note_healthy(&self) {
        if let Ok(mut i) = self.inner.lock() {
            if !i.recovering && i.attempts == 0 && i.escalations == 0 && i.last_escalation.is_none() {
                return;
            }
            i.recovering = false;
            i.attempts = 0;
            i.escalations = 0;
            i.last_escalation = None;
        }
    }

    pub fn note_hook_armed(&self, generation: u64) {
        if let Ok(mut i) = self.inner.lock() {
            i.generation = generation;
            i.hook_alive = true;
        }
    }

    pub fn note_failure(&self, reason: &str) {
        if let Ok(mut i) = self.inner.lock() {
            i.failure_at = Some(Instant::now());
            i.failure = Some(reason.chars().take(300).collect());
        }
    }

    /// Record that a probe was dispatched and return its sequence number.
    pub fn mark_probe_sent(&self) -> u64 {
        let Ok(mut i) = self.inner.lock() else { return 0 };
        i.probe_seq = i.probe_seq.wrapping_add(1);
        i.probe_sent = Some((i.probe_seq, Instant::now()));
        i.probe_seq
    }

    /// Ingest the JSON string returned by `eval_with_callback`.
    pub fn note_probe_json(&self, json: &str, seq: u64) {
        let Ok(mut i) = self.inner.lock() else { return };
        if let Some((sent, _)) = i.probe_sent {
            if sent != seq {
                return; // a late answer for an older probe
            }
        }
        let answer: ProbeAnswer = match serde_json::from_str(json) {
            Ok(answer) => answer,
            Err(_) => ProbeAnswer {
                ok: false,
                error: Some("probe returned nothing".into()),
                ..Default::default()
            },
        };

        {
            use std::sync::atomic::{AtomicBool, Ordering};
            static FIRST: AtomicBool = AtomicBool::new(true);
            if FIRST.swap(false, Ordering::Relaxed) {
                eprintln!(
                    "[wai] watchdog probe answered (vendorAlive={:?}, socketState={:?})",
                    answer.vendor_alive,
                    answer.state.as_ref().map(|s| s.socket_state)
                );
            }
        }

        if answer.ok && answer.has_wai {
            if let Some(st) = &answer.state {
                let blocked = answer.wd.as_ref().map(|w| w.blocked).unwrap_or(0);
                let current = Totals {
                    frames_in: st.frames_in,
                    frames_out: st.frames_out,
                    blocked,
                };
                let prev = i.prev.unwrap_or_default();
                i.totals.frames_in += delta(st.frames_in, prev.frames_in);
                i.totals.frames_out += delta(st.frames_out, prev.frames_out);
                i.totals.blocked += delta(blocked, prev.blocked);
                i.prev = Some(current);
            }
        } else {
            // Document replaced: the page counters restart at zero.
            i.prev = None;
        }

        if let Some(st) = &answer.state {
            i.socket_state = st.socket_state;
            i.last_frame_at = st.last_frame_at;
        }
        if let Some(wd) = &answer.wd {
            i.held = wd.held;
            i.interception_working = wd.interception_working;
        }
        i.page_now = answer.now.unwrap_or(0);

        i.probe = Some(answer);
        i.probe_at = Some(Instant::now());
    }

    /// One-line detail for the tray menu: counters plus socket state. Deliberately
    /// short; the long reason lives on its own row.
    pub fn counters(&self) -> String {
        let Ok(i) = self.inner.lock() else { return String::new() };
        format_counters(&CountersView {
            frames_in: i.totals.frames_in,
            frames_out: i.totals.frames_out,
            blocked: i.totals.blocked,
            held: i.held,
            recoveries: i.recoveries_total,
            socket_state: i.socket_state,
            since_last_frame: if i.last_frame_at > 0 && i.page_now >= i.last_frame_at {
                Some((i.page_now - i.last_frame_at) / 1000)
            } else {
                None
            },
            interception_working: i.interception_working,
        })
    }

    fn verdict_at(&self, now: Instant) -> Verdict {
        match self.inner.lock() {
            Ok(mut i) => classify(&mut i, now, NAV_GRACE, SETTLE),
            Err(_) => Verdict::new(Status::Unknown, "watchdog lock poisoned"),
        }
    }

    /// Log transitions only: a repeated status is noise.
    fn report(&self, verdict: &Verdict) {
        let Ok(mut last) = self.reported.lock() else { return };
        if *last == Some(verdict.status) {
            return;
        }
        *last = Some(verdict.status);
        eprintln!("[wai] watchdog: {} ({})", verdict.status.label(), verdict.reason);
    }

    pub fn is_recovering(&self) -> bool {
        self.inner.lock().map(|i| i.recovering).unwrap_or(false)
    }

    fn take_reload(&self, now: Instant) -> bool {
        let Ok(mut i) = self.inner.lock() else { return false };
        let verdict = classify(&mut i, now, NAV_GRACE, SETTLE);
        if !should_reload(&i, &verdict, now) {
            return false;
        }
        i.last_escalation = Some(now);
        i.recovering = true;
        i.attempts = i.attempts.saturating_add(1);
        i.escalations = i.escalations.saturating_add(1);
        i.recoveries_total = i.recoveries_total.saturating_add(1);
        // The reload starts a new document; expect an injection after it.
        i.navigation_at = Some(now);
        true
    }
}

fn tick(app: &AppHandle, now: Instant) -> Status {
    let watchdog = app.state::<Watchdog>();

    // Ask the page for a fresh snapshot. eval_with_callback returns the probe's
    // completion value as JSON without adding anything to the page's IPC surface.
    if let Some(window) = app.get_webview_window("main") {
        let seq = watchdog.mark_probe_sent();
        let handle = app.clone();
        let _ = window.eval_with_callback(probe_script(), move |json| {
            if let Some(wd) = handle.try_state::<Watchdog>() {
                wd.note_probe_json(&json, seq);
            }
        });
    }

    let verdict = watchdog.verdict_at(now);
    if verdict.status == Status::Protected {
        // Only a working page restores the reload budget; an injection alone must
        // not (that is the inject-but-never-arm loop).
        watchdog.note_healthy();
    }
    watchdog.report(&verdict);
    let recovering = watchdog.is_recovering();
    crate::tray::set_status(app, verdict.status, &verdict.reason, recovering);
    crate::tray::set_counters(app, &watchdog.counters());

    if watchdog.take_reload(now) {
        crate::tray::set_status(app, verdict.status, &verdict.reason, true);
        if let Some(window) = app.get_webview_window("main") {
            eprintln!("[wai] watchdog: {} -> reload", verdict.reason);
            if let Err(e) = window.reload() {
                eprintln!("[wai] watchdog reload failed: {e}");
            }
        }
    }
    verdict.status
}

/// Main-process timer. Deliberately not a page timer: a throttled or suspended page
/// timer is exactly the failure mode being defended against.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        let mut interval = POLL;
        loop {
            std::thread::sleep(interval);
            interval = next_poll(tick(&app, Instant::now()));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t0() -> Instant {
        Instant::now()
    }

    #[test]
    fn healthy_pages_are_probed_less_often() {
        assert_eq!(next_poll(Status::Protected), POLL_HEALTHY);
        assert_eq!(next_poll(Status::Unknown), POLL);
        assert_eq!(next_poll(Status::Reconnecting), POLL);
        assert_eq!(next_poll(Status::NotProtected), POLL);
        assert!(POLL_HEALTHY > POLL);
    }

    #[test]
    fn a_page_with_no_load_yet_is_unknown_not_failed() {
        let mut empty = Inner::default();
        let v = classify(&mut empty, t0(), NAV_GRACE, SETTLE);
        assert_eq!(v.status, Status::Unknown);
        assert!(v.reason.contains("waiting for first load"));
    }

    #[test]
    fn a_page_with_a_navigation_but_no_injection_is_not_protected() {
        let now = t0();
        // Cold start: the first load gets the longer network grace.
        let mut cold = Inner { navigation_at: Some(now), ..Default::default() };
        assert_eq!(
            classify(&mut cold, now + Duration::from_secs(30), NAV_GRACE, SETTLE).status,
            Status::Unknown
        );
        assert_eq!(
            classify(&mut cold, now + Duration::from_secs(61), NAV_GRACE, SETTLE).status,
            Status::NotProtected
        );

        // After a successful injection once, a navigation that produces nothing is
        // judged after the tighter grace.
        let mut warm = Inner {
            navigation_at: Some(now),
            injected_at: Some(now - Duration::from_secs(5)),
            generation: 1,
            hook_alive: true,
            ..Default::default()
        };
        let v = classify(&mut warm, now + NAV_GRACE + Duration::from_secs(1), NAV_GRACE, SETTLE);
        assert_eq!(v.status, Status::NotProtected);
        assert!(v.reason.contains("no injection"));
    }

    #[test]
    fn navigation_waits_then_fails_without_injection() {
        let now = t0();
        let mut inner = Inner { navigation_at: Some(now), ..Default::default() };
        assert_eq!(classify(&mut inner, now + Duration::from_secs(1), NAV_GRACE, SETTLE).status, Status::Unknown);
        // Cold start gets the longer network grace.
        assert_eq!(classify(&mut inner, now + NAV_GRACE + Duration::from_secs(1), NAV_GRACE, SETTLE).status, Status::Unknown);
        assert_eq!(classify(&mut inner, now + Duration::from_secs(61), NAV_GRACE, SETTLE).status, Status::NotProtected);

        // An injection after the navigation clears the wait.
        inner.injected_at = Some(now + Duration::from_secs(2));
        inner.generation = 1;
        inner.hook_alive = true;
        assert_eq!(
            classify(&mut inner, now + Duration::from_secs(20), NAV_GRACE, SETTLE).status,
            Status::Protected
        );
    }

    #[test]
    fn a_fresh_injection_settles_before_being_judged() {
        let now = t0();
        let mut inner = Inner {
            injected_at: Some(now),
            generation: 0,
            ..Default::default()
        };
        assert_eq!(classify(&mut inner, now + Duration::from_secs(1), NAV_GRACE, SETTLE).status, Status::Unknown);
        let v = classify(&mut inner, now + SETTLE + Duration::from_secs(1), NAV_GRACE, SETTLE);
        assert_eq!(v.status, Status::NotProtected);
        assert!(v.reason.contains("never armed"));
    }

    #[test]
    fn armed_hook_is_protected_and_failures_win() {
        let now = t0();
        let mut inner = Inner {
            injected_at: Some(now),
            generation: 3,
            hook_alive: true,
            ..Default::default()
        };
        assert_eq!(classify(&mut inner, now + Duration::from_secs(10), NAV_GRACE, SETTLE).status, Status::Protected);

        inner.failure_at = Some(now + Duration::from_secs(11));
        inner.failure = Some("hook threw".into());
        let v = classify(&mut inner, now + Duration::from_secs(12), NAV_GRACE, SETTLE);
        assert_eq!(v.status, Status::NotProtected);
        assert!(v.reason.contains("hook threw"));
    }

    #[test]
    fn reload_backoff_is_exponential_capped_and_bounded() {
        let now = t0();
        let verdict = Verdict::new(Status::NotProtected, "x");
        let mut inner = Inner::default();
        assert!(should_reload(&inner, &verdict, now));

        inner.last_escalation = Some(now);
        inner.attempts = 1;
        assert!(!should_reload(&inner, &verdict, now + Duration::from_secs(1)));
        assert!(should_reload(&inner, &verdict, now + backoff(1)));

        // A protected page never reloads.
        let ok = Verdict::new(Status::Protected, "ok");
        assert!(!should_reload(&inner, &ok, now + Duration::from_secs(600)));

        // Escalation stops after the cap.
        inner.escalations = MAX_ESCALATIONS;
        assert!(!should_reload(&inner, &verdict, now + Duration::from_secs(600)));
    }

    #[test]
    fn backoff_is_capped_at_five_minutes() {
        assert_eq!(backoff(0), Duration::from_secs(5));
        assert_eq!(backoff(1), Duration::from_secs(10));
        assert_eq!(backoff(6), Duration::from_secs(300));
        assert_eq!(backoff(60), Duration::from_secs(300));
    }

    #[test]
    fn taking_a_reload_records_the_attempt_and_expects_injection() {
        let wd = Watchdog::new();
        wd.note_navigation();
        let now = Instant::now() + Duration::from_secs(61);
        assert!(wd.take_reload(now));
        {
            let inner = wd.inner.lock().unwrap();
            assert_eq!(inner.escalations, 1);
            assert_eq!(inner.attempts, 1);
            assert!(inner.navigation_at.is_some());
        }
        assert!(!wd.take_reload(now + Duration::from_secs(1)));

        // An injection clears the per-document failure but NOT the reload budget:
        // otherwise a page that injects and never arms reloads forever.
        wd.note_injected();
        {
            let inner = wd.inner.lock().unwrap();
            assert_eq!(inner.escalations, 1);
            assert_eq!(inner.attempts, 1);
            assert!(inner.failure_at.is_none());
        }

        // A Protected verdict is what restores the budget for a later failure.
        wd.note_healthy();
        let inner = wd.inner.lock().unwrap();
        assert_eq!(inner.escalations, 0);
        assert_eq!(inner.attempts, 0);
        assert!(inner.last_escalation.is_none());
    }

    #[test]
    fn injecting_without_arming_does_not_reload_forever() {
        let wd = Watchdog::new();
        wd.note_navigation();
        let mut now = Instant::now();
        // Each cycle: reload, the document injects, it settles, it is still broken.
        for _ in 0..(MAX_ESCALATIONS + 2) {
            now += Duration::from_secs(61);
            wd.note_injected();
            now += SETTLE + Duration::from_secs(1);
            wd.take_reload(now);
        }
        let inner = wd.inner.lock().unwrap();
        assert_eq!(inner.escalations, MAX_ESCALATIONS);
        assert!(!should_reload(&inner, &Verdict::new(Status::NotProtected, "x"), now + Duration::from_secs(600)));
    }

    // ------------------------------------------------------------ live probe

    fn answer(state: PageState, vendor: Option<bool>) -> ProbeAnswer {
        ProbeAnswer {
            ok: true,
            has_wai: true,
            vendor_alive: vendor,
            state: Some(state),
            ..Default::default()
        }
    }

    fn armed_with_probe(now: Instant, probe: ProbeAnswer) -> Inner {
        Inner {
            injected_at: Some(now - Duration::from_secs(10)),
            generation: 1,
            hook_alive: true,
            probe: Some(probe),
            probe_at: Some(now),
            ..Default::default()
        }
    }

    #[test]
    fn probe_page_error_is_not_protected() {
        let now = t0();
        let mut inner = armed_with_probe(
            now,
            answer(PageState { generation: 1, hook_alive: true, error: Some("boom".into()), ..Default::default() }, None),
        );
        let v = classify(&mut inner, now, NAV_GRACE, SETTLE);
        assert_eq!(v.status, Status::NotProtected);
        assert!(v.reason.contains("page error: boom"));
    }

    #[test]
    fn probe_vendor_missing_is_not_protected_but_absent_is_fine() {
        let now = t0();
        let mut inner = armed_with_probe(
            now,
            answer(PageState { generation: 1, hook_alive: true, ..Default::default() }, Some(false)),
        );
        let v = classify(&mut inner, now, NAV_GRACE, SETTLE);
        assert_eq!(v.status, Status::NotProtected);
        assert!(v.reason.contains("vendor"));

        let mut inner = armed_with_probe(
            now,
            answer(PageState { generation: 1, hook_alive: true, ..Default::default() }, None),
        );
        assert_eq!(classify(&mut inner, now, NAV_GRACE, SETTLE).status, Status::Protected);
    }

    #[test]
    fn probe_socket_closed_goes_reconnecting_after_the_threshold() {
        let now = t0();
        let mut inner = armed_with_probe(
            now,
            answer(PageState { generation: 1, hook_alive: true, socket_state: 3, ..Default::default() }, None),
        );
        assert_eq!(classify(&mut inner, now, NAV_GRACE, SETTLE).status, Status::Protected);
        let v = classify(&mut inner, now + SOCKET_CLOSED + Duration::from_secs(1), NAV_GRACE, SETTLE);
        assert_eq!(v.status, Status::Reconnecting);
        assert!(v.reason.contains("socket closed"));
    }

    #[test]
    fn probe_no_socket_ever_goes_reconnecting_after_ninety_seconds() {
        let now = t0();
        let mut inner = armed_with_probe(
            now,
            answer(PageState { generation: 1, hook_alive: true, socket_state: -1, ..Default::default() }, None),
        );
        assert_eq!(classify(&mut inner, now, NAV_GRACE, SETTLE).status, Status::Protected);
        let v = classify(&mut inner, now + NO_SOCKET + Duration::from_secs(1), NAV_GRACE, SETTLE);
        assert_eq!(v.status, Status::Reconnecting);
        assert!(v.reason.contains("no socket"));
    }

    #[test]
    fn a_pending_probe_is_waiting_and_a_timed_out_one_is_not_protected() {
        let now = t0();
        let mut inner = Inner {
            injected_at: Some(now - Duration::from_secs(10)),
            generation: 1,
            hook_alive: true,
            probe_sent: Some((1, now)),
            ..Default::default()
        };
        assert_eq!(classify(&mut inner, now + Duration::from_secs(1), NAV_GRACE, SETTLE).status, Status::Unknown);

        // Dispatched but unanswered: the page may be gone, so stale shell-side
        // facts must not report PROTECTED.
        inner.probe_sent = Some((1, now - PROBE_TIMEOUT - Duration::from_secs(1)));
        let v = classify(&mut inner, now, NAV_GRACE, SETTLE);
        assert_eq!(v.status, Status::NotProtected);
        assert!(v.reason.contains("no-page-state"));

        // Before any probe was dispatched in this document there is nothing to
        // distrust, so the shell-side facts still decide.
        inner.probe_sent = None;
        assert_eq!(classify(&mut inner, now, NAV_GRACE, SETTLE).status, Status::Protected);
    }

    #[test]
    fn counter_totals_fold_across_updates_and_reloads() {
        let wd = Watchdog::new();
        let seq = wd.mark_probe_sent();
        wd.note_probe_json(
            r#"{"ok":true,"hasWai":true,"state":{"generation":1,"hookAlive":true,"framesIn":3,"framesOut":1},"wd":{"blocked":3}}"#,
            seq,
        );
        let seq = wd.mark_probe_sent();
        wd.note_probe_json(
            r#"{"ok":true,"hasWai":true,"state":{"generation":1,"hookAlive":true,"framesIn":5,"framesOut":1},"wd":{"blocked":5}}"#,
            seq,
        );
        {
            let inner = wd.inner.lock().unwrap();
            assert_eq!(inner.totals, Totals { frames_in: 5, frames_out: 1, blocked: 5 });
        }

        // A document replacement drops the baseline; the next answer is adopted.
        let seq = wd.mark_probe_sent();
        wd.note_probe_json(r#"{"ok":true,"hasWai":false}"#, seq);
        let seq = wd.mark_probe_sent();
        wd.note_probe_json(
            r#"{"ok":true,"hasWai":true,"state":{"generation":1,"hookAlive":true,"framesIn":2},"wd":{"blocked":1}}"#,
            seq,
        );
        let inner = wd.inner.lock().unwrap();
        assert_eq!(inner.totals, Totals { frames_in: 7, frames_out: 1, blocked: 6 });
    }

    #[test]
    fn an_out_of_order_probe_answer_is_ignored() {
        let wd = Watchdog::new();
        let _latest = wd.mark_probe_sent();
        wd.note_probe_json(r#"{"ok":true,"hasWai":true}"#, 0);
        assert!(wd.inner.lock().unwrap().probe.is_none());
    }

    #[test]
    fn a_malformed_probe_answer_is_treated_as_no_answer() {
        let wd = Watchdog::new();
        let seq = wd.mark_probe_sent();
        wd.note_probe_json("not json", seq);
        let inner = wd.inner.lock().unwrap();
        let probe = inner.probe.as_ref().unwrap();
        assert!(!probe.ok);
        assert!(probe.error.is_some());
    }

    #[test]
    fn counters_line_is_compact_and_honest() {
        let full = CountersView {
            frames_in: 3,
            frames_out: 2,
            blocked: 5,
            held: 1,
            recoveries: 2,
            socket_state: 1,
            since_last_frame: Some(4),
            interception_working: true,
        };
        assert_eq!(
            format_counters(&full),
            "3 in / 2 out · 5 blocked · 1 held · last frame 4s ago · 2 recoveries · socket open"
        );

        let sparse = CountersView {
            frames_in: 0,
            frames_out: 0,
            blocked: 0,
            held: 0,
            recoveries: 0,
            socket_state: -1,
            since_last_frame: None,
            interception_working: false,
        };
        assert_eq!(
            format_counters(&sparse),
            "0 in / 0 out · 0 blocked · interception unconfirmed · socket no socket"
        );
    }

    #[test]
    fn a_decreasing_generation_is_not_protected() {
        let now = t0();
        let mut inner = Inner {
            injected_at: Some(now - Duration::from_secs(10)),
            observed_generation: Some(2),
            probe_at: Some(now),
            probe: Some(ProbeAnswer {
                ok: true,
                has_wai: true,
                vendor_alive: Some(true),
                state: Some(PageState {
                    generation: 1,
                    hook_alive: true,
                    socket_state: 1,
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        let v = classify(&mut inner, now, NAV_GRACE, SETTLE);
        assert_eq!(v.status, Status::NotProtected);
        assert!(v.reason.contains("generation 2 → 1"), "got: {}", v.reason);
    }
}
