# Tauri v2 Migration — Implementation Plan (Phase 1 artifact)

Status: audited 2026-12-18 — see `docs/TAURI_AUDIT.md`; where this document and the
audit disagree, the audit wins. The core Tauri slice is implemented under `tauri/`
(injection/IPC/stores, tray+badge, watchdog, window/nav/download/notification handling,
Linux request-blocking/content filter, cache prune, XDG autostart, deep-link argv parsing,
and Linux capture backend + `getDisplayMedia` polyfill). Tauri CI/release workflows exist
(`.github/workflows/ci.yml`, `.github/workflows/release.yml`).

Still left vs this plan: end-to-end parity QA (P0-4 go/no-go), capture hardware
verification, remaining Electron-parity gaps (native settings-menu polish, watchdog
generation-decrease/"Recovering…" row/cheap re-arm, worker/SW request-block coverage +
runtime rule updates + SW revert policy, deep-link OS registration/macOS open-url,
Background-portal autostart path, privacy-lock enforcement, scheduled-queue wiring,
crash recovery/theme sync/notification desktop entry/dev hot-reload), macOS/Windows
shims + verification, and packaging/release hardening.
Target: replace the Electron shell with Tauri v2 (Rust core + system WebView) while
keeping every bundle artifact, pref, security boundary and user-visible behaviour.
Primary platform: Linux/WebKitGTK 4.1. Also builds for macOS (WKWebView) and Windows
(WebView2). Repo: `whatsapp-web-incognito`. App lives under `tauri/`.

## 1. Non-negotiables carried over from Electron

| Id | Invariant | Tauri mechanism |
|----|-----------|-----------------|
| C1 | Injection in **page main world before any page script** (`ws_hook.js` must own `WebSocket` before first WA socket) | `WebviewWindowBuilder::initialization_script`, compiled in via `include_str!` (no CSP-custom-scheme scripts — C4) |
| C2 | Page cannot reach privileged API; one narrow IPC surface | No `contextBridge` equivalent needed: init scripts run in the page world; only `window.__WAI_IPC__` is exposed with the same method list as `preload.js`. Tauri capability grants remote origin access only to the app's own commands |
| C3 | Injection steps stay **separate** calls (concatenation lets the last `initialize` declaration win) | One `initialization_script` per artifact group, in order: critical → main-rest → UI (on DOMContentLoaded). Never concatenated |
| C4 | WhatsApp CSP forbids shell-owned script/CSS URLs; everything inline | All JS/CSS compiled into the Rust binary (`include_str!`), injected as strings |
| C5 | Session persists across restarts | Explicit persistent WebView data dir on Linux/macOS/Windows (cookies + localStorage), asserted by smoke check |
| Lock | Navigation only to `https://web.whatsapp.com/`; external http(s)/mailto/tel → OS browser; `blob:`/`data:` viewer stays in-app | `on_navigation` guard + `window.open`/anchor polyfill; port `url-policy.js` predicates to Rust (same test vectors as JS) |

Other preserved behaviour: single instance, tray only when a StatusNotifier watcher exists
(Linux fallback: close minimizes to taskbar), close hides window (never destroys → socket
alive), background notification once, title `(N)` badge on tray + OS badge, native
notification click focuses window, settings UI/whitelist/notes/ephemeral export, watchdog,
self-test flag, window state save/restore, dark background before load, no stock menu bar.

## 2. Gap matrix: what WebKitGTK/WKWebView/WebView2 lack vs what we polyfill

| Capability | Linux WebKitGTK | macOS WKWebView | Windows WebView2 | Approach |
|---|---|---|---|---|
| Main-world document-start scripts | yes | yes | yes | `initialization_script` (always) |
| `getDisplayMedia` | **missing** | missing | native (recent) | **Mandatory Linux polyfill** (details §5). macOS: ScreenCaptureKit path (phase 2, same JS contract). Windows: use native, polyfill only if detection fails |
| `Notification` + SW `showNotification` | missing | missing | native? (WebView2 partial) | Install conditional polyfill when `Notification` missing or `Notification.permission` stuck `default`; relay to Rust notification → click focuses window |
| Tray / StatusNotifier | Tauri tray (libayatana) | Tauri tray | Tauri tray | Rust tray + SNI watcher probe (port `desktop-integration.js`), fallback minimize-to-taskbar + Background portal request (ashpd) |
| Badge icon | no Electron `nativeImage` | — | — | Rust PNG badge renderer porting `tray.js` (base icon + 7×9 digit glyphs) |
| Mic / camera permission | needs WebKit permission-request handler | needs Info.plist + WKUIDelegate media permission | WebView2 permission prompt (need handler to auto-allow WhatsApp) | Linux: `webview.inner()` → `WebContext::permission_request_handler` allow only `web.whatsapp.com`; Windows/macOS: platform handlers likewise scoped to WhatsApp origin |
| `userAgent` | WebKitGTK reports Safari UA → WA blocks | WKWebView reports Mac app UA | WebView2 has Edge/Chrome tokens | Rust sets UA: strips app tokens, keeps real Chrome-family version, hard floor **140** (Linux computes Chromium-compatible UA from WebKit version); init script patches `navigator.userAgent/appVersion/platform/userAgentData` when mismatch |
| Downloads / save dialog | no download-ui handler | WKDownload needs delegate | downloads need handler | In-page polyfill: intercept WhatsApp blob download (anchor click + `download` / `URL.createObjectURL` blobs), fetch bytes, `invoke('save_download', …)` → Rust native save dialog (rfd/tauri-plugin-dialog) + write file |
| External links | needs navigation hook | same | same | Rust `on_navigation` + JS click/open polyfill → `open` crate; deny non-policy schemes |
| `window.open` blob:/data: viewers | WebKitGTK creates window we can't intercept cleanly in wry | same | same | Polyfill: fetch blob bytes → `invoke('open_viewer', bytes)` → Rust stores bytes in memory, opens a second WebviewWindow on custom scheme `wai-viewer://<id>` **without** any init script and with navigation locked; closed → drop bytes |
| Hidden-window timer throttling | WebKitGTK throttles hidden webviews (kills keepalive/reconnect) | same class of issue | same | Do not unmap on hide: keep mapped, move off-screen / zero opacity / skip-taskbar, or disable throttling via platform API; verify keepalive timers while hidden |
| Window state persistence | — | — | — | Rust JSON state file (position/size/maximized), clamp to visible monitor |
| Prefs / whitelist / notes store | Electron prefs-store | — | — | Rust JSON store in app config dir; defaults generated from `shared/settings_schema.js` at build time (single source of truth) |
| Deep link (second-instance / protocol) | — | — | — | Keep second-instance single-instance plugin + existing pending-deep-link flow if protocol is in scope |

## 3. Repo layout

```
tauri/
  src-tauri/
    Cargo.toml
    build.rs                      # tauri-build
    tauri.conf.json               # window, CSP, bundle id, deep-link
    capabilities/
      main-remote.json            # remote.urls = exact https://web.whatsapp.com; only app commands
      default.json                # local-only baseline (no remote)
    icons/
    gen/                          # generated at build: prefs-defaults.json (include_str!)
    build-artifacts/              # generated at build by scripts/build.mjs: critical.js, main-rest.js, ui.js, styles.css, manifest
    src/
      main.rs                     # entry, single-instance, window creation
      lib.rs                      # tauri::Builder wiring, commands, menu/tray
      artifacts.rs                # include_str! of JS/CSS build outputs
      window.rs                   # window state, hide/show, close_requested, navigation
      tray.rs                     # Tauri tray, status labels, counters, toggles; SNI probe
      badge.rs                    # PNG badge renderer (glyph font port)
      ipc.rs                      # #[tauri::command] surface + input validation
      prefs.rs                    # settings/whitelist/notes store + defaults parity
      url_policy.rs               # ported predicates + tests
      notifications.rs            # native notification relay, click → focus
      downloads.rs                # save dialog + file write
      viewer.rs                   # in-memory blob viewer registry + wai-viewer:// protocol
      ua.rs                       # user-agent computation (floor 140) + tests
      capture/                    # Linux getDisplayMedia backend
        mod.rs                    # session manager, cancellation → NotAllowedError, cleanup
        portal.rs                 # ashpd ScreenCast portal (xdg-desktop-portal + PipeWire)
        pipewire.rs               # PipeWire stream negotiation + frame forwarding to Channel
      platform/
        linux.rs                  # WebKitGTK permission handler, background portal, SNI watcher
        macos.rs                  # WKWebView permissions + menu role + (phase 2 capture)
        windows.rs                # WebView2 permission + UA helpers
  src/
    injection/                    # sources copied/adapted from app/electron/preload + page-hooks
      bridge.js                   # __WAI_IPC__ inline bridge (invoke wrapper, no external import)
      display_media.js            # WebKitGTK getDisplayMedia polyfill (offscreen canvas → MediaStream)
      notifications.js            # conditional notification / SW showNotification polyfill
      downloads.js                # blob/anchor download interception
      links.js                    # external-link + blob/data window.open interception
      ua.js                       # navigator UA compat shim (conditional)
      ui.js / hooks               # existing CSS injector + UI group wiring
    tests/                        # node --test for JS polyfills with mocked Web APIs
```

Existing Electron files untouched except: `scripts/build.mjs` gains a `tauri` target
that emits artifacts into `tauri/src-tauri/build-artifacts/` and generated defaults into
`gen/`; `shared/` stays canonical. `app/electron/*` remains the reference Electron app.

## 4. Injection pipeline (exact port of preload.js ordering)

1. **Artifact resolution is compile-time**: Rust embeds critical/main-rest/ui/css source
   strings and the serialized bootstrap state (prefs, whitelist, notes) into a small
   generated prelude used to build each init script; no sync IPC round-trip at document
   start (removes the sendSync path entirely).
2. Init script #1 (critical): existing UA compat shim (only if mismatch) + `ws_hook.js`
   + `comms_worker_fix.js`. Runs before any page script.
3. Init script #2 (main-rest): remaining main group. Separate script to preserve the
   per-script `initialize` scoping (C3).
4. Init script #3: defines `__WAI_IPC__` bridge and registers DOMContentLoaded/timeout
   runner for UI group + inline CSS injector (CSS polled into `<style>`; no remote URL
   allowed by CSP). Each step guarded/try-caught and reports failure via `report_failure`
   so a dead hook is never silent. Hard reload re-runs all scripts in the new document
   (Tauri init scripts re-execute on navigation); state resets per document like preload.
5. `__WAI_IPC__` method surface unchanged: `booted, hookArmed, setPrefs, resetPrefs,
   getWhitelist, setWhitelistRule, getNotes, setNote, deleteNote, clearNotes,
   exportEphemeralChat, reportFailure, log, sendNotification` (plus internally
   `saveDownload`, `openViewer`, capture calls).

Bridge implementation note: Tauri's injected internals provide invoke; the bridge wraps
it inline (no external module URL, satisfies C4) and exposes nothing else. Capability
validation is the boundary (C2): even if the page touches internals, only the app
commands — all input-validated and side-effect-scoped — are reachable, only for origin
`https://web.whatsapp.com` and window label `main`.

## 5. Linux getDisplayMedia polyfill (mandatory, detail)

- **JS** (`display_media.js`, idempotent via flag): only replaces
  `navigator.mediaDevices.getDisplayMedia` when missing/broken on Linux. Calls
  `invoke('capture_start', { fps })`; Rust returns capture dimensions and opens a
  `Channel` (binary frames) passed to Rust. Each frame (RGBA/BGRA raster) is drawn to an
  OffscreenCanvas via `putImageData`; stream obtained by `canvas.captureStream(fps)`.
  `track.addEventListener('ended')` / `track.stop()` → `invoke('capture_stop', { id })`
  which tears down PipeWire stream + portal session (fd closed, thread joined, buffers
  released). User cancels portal dialog → Rust returns cancellation → JS rejects with
  `DOMException('Permission denied', 'NotAllowedError')`. Any portal/PipeWire failure maps
  to `NotAllowedError` or `NotReadableError` matching browser semantics. Re-entrancy:
  second concurrent call opens its own session or fails cleanly (`NotReadableError`);
  sessions tracked by id in Rust `HashMap` with RAII drop cleanup.
- **Rust** (`capture/`): `ashpd::desktop::screencast` CreateSession/SelectSources/Start
  over D-Bus (xdg-desktop-portal), receives PipeWire node id + fd; `pipewire` crate
  (libpipewire-0.3) connects, negotiates video format (prefer BGRx/RGBx), maps buffers,
  converts/packs to RGBA and sends through `tauri::ipc::Channel`. Throttles to requested
  fps, drops frames when consumer is slow. Stop/cancel paths cancel portal session,
  disconnect core, join worker thread, free map. Session manager exposes pure state
  transitions tested without a portal: start → active → stop/cancel → fully cleaned;
  drop without stop also cleans; cancel before start never leaks a session.
- System deps (documented + checked at configure time): `libpipewire-0.3-dev`,
  `libspa-0.2-dev`, `libdbus-1-dev` (ashpd uses zbus, pure Rust — no dbus-dev needed),
  plus existing `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`.

## 6. Tray, badge, window behaviour

- Port `tray.js` logic 1:1: status labels, counters (protected/reconnecting/not
  protected/unknown), quick-toggle checkboxes sourced from settings schema, menu actions
  (open settings, clear cache, quit). Badge: Rust renders base icon PNG + count badge with
  digit glyphs, updates tray icon and OS badge (Linux/Windows/macOS dock-equivalent).
- SNI watcher probe ported to zbus/ashpd (no spawning gdbus): cache 10s, both watcher names.
  Tray created only when watcher present (or platform always-tray); no tray on Linux →
  close minimizes to taskbar + one-time background notice.
- Window close: save state; if tray → hide (keep webview mapped/alive so socket and timers
  continue); if Linux no tray → minimize; quit only via explicit quit path.
- Start hidden support, ready-to-show dark background, single-instance reopen focuses window.

## 7. IPC command map (replaces ipcMain)

| Electron channel | Tauri command/event | Notes |
|---|---|---|
| `wai:artifact`/`wai:hook` (sendSync) | *removed* | artifacts embedded at build |
| `wai:bootstrap` (sendSync) | *removed* | embedded in init-script prelude; live updates via invoke |
| `wai:get-state` | `get_state` | |
| `wai:set-prefs` / `wai:reset-prefs` | `set_prefs` / `reset_prefs` | persist + broadcast to window |
| `wai:whitelist-*` | `whitelist_get` / `whitelist_set` | |
| `wai:notes-*` | `notes_get` / `notes_set` / `notes_delete` / `notes_clear` | |
| `wai:export-ephemeral-chat` | `export_ephemeral_chat` | native save dialog |
| `wai:rearm` | `rearm` | |
| `wai:page-state` / `wai:failure` / `wai:log` | `page_state` / `report_failure` / `log` | watchdog wiring in Rust |
| `wai:notification` | `send_notification` | click → focus window |
| — | `save_download`, `open_viewer`, `capture_start`/`capture_stop` | new polyfill commands |
Validation: command inputs typed/size-capped; origin and window label checked; capability file
grants only these commands with `remote.urls: ["https://web.whatsapp.com/*"]` (exact host —
no wildcard subdomain), verified by a Rust test that parses the capability JSON and
fails on extra permissions/wildcards.

## 8. Tests & verification

- Rust (`cargo check`, `cargo test` in `tauri/src-tauri/`):
  - `capture`: state-machine unit tests for start/stop/cancel/drop cleanup, error mapping.
  - `capabilities`: parse capability JSON — exact remote URL scope, no wildcard, only
    expected command permissions, default local capability has no remote block.
  - `url_policy`: same accept/reject vectors as existing JS `url-policy` tests.
  - `ua`: floor ≥140, token stripping, platform variants.
  - `prefs`: defaults parity against generated JSON, round-trip persistence.
  - `badge`: deterministic PNG render for count 0/1/9/99+.
  - `viewer`: registry cleanup on window close.
- JS (`node --test`, existing repo suites + new under `tauri/src/tests/`):
  - getDisplayMedia polyfill: conditional install (idempotent, present API untouched),
    frame→canvas→stream wiring, track.stop triggers capture_stop, cancel rejects
    `NotAllowedError`, cleanup on ended.
  - notifications/downloads/links/UA polyfills: conditional install, relay payload shape,
    external-vs-in-app policy cases.
- Existing JS build/lint/test commands unchanged and green; `build.mjs` tauri target
  verified to emit artifacts + defaults JSON.
- Manual smoke on Linux after hardware: window loads WhatsApp, WS hook armed before first
  socket, session survives restart, close hides and messages still arrive while hidden,
  notification click focuses, screen share through portal sends frames to call, document
  preview opens, download prompts save dialog.

## 9. Execution order

1. Toolchain/dep check + install docs; verify Tauri v2 API details (multiple
   `initialization_script` ordering, `WebviewWindowBuilder` data dir, `with_webview`
   WebKitGTK access, remote capability schema) against current Tauri docs/crate versions.
2. Scaffold `tauri/src-tauri`: `Cargo.toml`, `tauri.conf.json`, capabilities, build.rs,
   minimal window loading `https://web.whatsapp.com/` + navigation lock + UA.
3. Build integration: `scripts/build.mjs` tauri target emitting artifacts + defaults JSON;
   Rust inclusion + injection pipeline + `__WAI_IPC__` bridge + prefs store + commands.
4. Tray + badge + window close/minimize/state + SNI probe + notifications.
5. Polyfills: notifications (JS), downloads, links/window.open + viewer protocol,
   mic/camera permission handlers, UA shim.
6. Linux capture: portal + PipeWire + channel + JS display_media polyfill + tests.
7. Platform shims (macOS/Windows) + remaining tests; full verification (`cargo check`,
   `cargo test`, JS tests/build/lint).

Open items to confirm at approval: none blocking Linux phase; macOS capture
(ScreenCaptureKit) tracked as phase-2 after Linux parity, unless required in same pass.
