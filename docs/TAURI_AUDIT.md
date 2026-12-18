# Tauri migration plan audit

Audited: `docs/TAURI_PLAN.md` against the repository at `4926b6b` and Tauri **2.13.1**
(wry 0.58.2, webkit2gtk crate 3.1.0), the versions resolved by `cargo` on 2026-12-18.

**Verdict: the architecture and the five invariants are sound; the plan is not
implementation-ready as written.** The biggest problems are not wrong ideas, they are
missing pieces: the injection sequence is not the "exact port" it claims to be, the
capability model is hand-waved in the one place Tauri requires it, and the plan has no
go/no-go gate for the assumption everything else rests on (WhatsApp Web actually running
under WebKitGTK). The capture, tray and platform sections are directionally right but
carry unverified platform claims.

Severity: **P0** = blocks a working or safe implementation; **P1** = feature parity or
major risk; **P2** = accuracy/consistency.

---

## 1. What checks out

These claims were verified and are correct:

- `app/electron/preload.js` really is the reference for the injection order, and the
  `__WAI_IPC__` method list in the plan matches the exposed surface exactly.
- `MIN_CHROMIUM_MAJOR = 140` (`app/electron/user-agent.js:115`), so the plan's "floor 140"
  is the current policy, not an invention.
- `app/electron/url-policy.js` has the three predicates the plan wants ported, with the
  exact refusal vectors the Rust tests now mirror.
- `tray.js` really does paint a 7×9 digit glyph badge in pure JS, and
  `desktop-integration.js` really probes both StatusNotifier watcher names through
  `gdbus` with a cache.
- `shared/settings_schema.js` is the single source for defaults, bounds, choices and
  groups, and `scripts/build.mjs` already owns bundle assembly, so a `tauri` target can
  reuse it instead of forking it.
- Tauri 2.13 provides the primitives the plan needs: `initialization_script`
  (main-frame only; `initialization_script_for_all_frames` is the opt-in), `on_navigation`,
  `on_new_window` (`Allow`/`Create`/`Deny`), `on_download`, `on_permission_request`,
  `with_webview` (returns `webkit2gtk::WebView`), IPC `Channel<T>`, tray icons, and
  remote-URL capabilities. (`on_web_resource_request` exists in the API but wry 0.58
  only implements it on the WebView2 backend, so it is not a Linux primitive.)

---

## 2. P0 findings

### P0-1 The injection sequence is not the port it claims to be

`docs/TAURI_PLAN.md` §4 lists critical → main-rest → UI. `app/electron/preload.js`
runs, in order (`STEP_ORDER`, preload.js:449):

```
bridge, nativeWs, socketTracker, critical, notifications, bootstrap,
shim, diagnostics, styles, mainRest, deferred, arm, ui
```

The plan omits `nativeWs`, `socketTracker`, `notifications`, `bootstrap` (as a distinct
step), `shim`, `diagnostics`, `styles`, `deferred` and `arm`. `shim.js` is the most
serious omission: it is the only thing that defines `window.__WAI__`, and every `core/`
module talks to the shell through it. A Tauri build without the shim compiles, loads
WhatsApp and protects nothing. `arm()` is what actually wraps `wsHook.before/after` and
proves the hook is alive; skipping it loses the frame counters and the hook-alive check.

**Fix:** port the whole `STEP_ORDER`, keep `shim.js` in the sequence, and add a test that
the Tauri sequence is a superset/permutation-preserving copy of it.

### P0-2 Remote app commands are rejected unless an `AppManifest` exists

Tauri's own test (`tauri/src/webview/mod.rs`,
`remote_origin_blocked_for_custom_commands_without_app_manifest`) requires custom
commands from a remote origin to be ACL-granted. The plan's §7 says "capability file
grants only these commands", but never mentions `AppManifest` in `build.rs`. Without
`tauri_build::AppManifest::new().commands(...)`, no `allow-*` permission is generated
and every `invoke()` from `web.whatsapp.com` fails.

**Fix:** declare the command list in `build.rs` and grant the generated
`allow-<kebab-command>` permissions in the remote capability. This pass implements that,
with the list in `src/command_names.rs` shared by `build.rs` and the capability test.

### P0-3 C2 is weaker than the plan states, and Linux iframes are the reason

Electron's `contextIsolation` keeps `ipcRenderer` out of the page. Tauri has no
equivalent: `window.__TAURI_INTERNALS__.invoke` lives in the page's main world. The
capability limits *which* commands are reachable, but the plan's C2 wording ("Page cannot
reach privileged API") overstates the guarantee. More specifically, Tauri documents that
on Linux it cannot distinguish an embedded iframe's request from the window's own.
A cross-origin iframe inside WhatsApp would inherit the remote capability.

**Fix (implemented in this pass):** a per-run random nonce is injected only into the
main-frame bridge and required by every command. Cross-origin iframes do not receive the
main-frame initialization script and cannot read the parent's nonce. Keep the command
surface small and input-validated as the second layer. The plan should state the residual
risk honestly instead of claiming Electron parity.

### P0-4 There is no go/no-go gate for "WhatsApp works under WebKitGTK"

Everything in the plan assumes WhatsApp Web is usable in WebKitGTK. Spoofing a Chrome UA
does not make WebKit a Chromium: WhatsApp's code may branch on `userAgentData`, use
Chromium-only media APIs, or refuse the engine after feature detection. The plan's step 2
creates a window, but there is no acceptance criterion and no abort condition.

**Fix:** make step 2 a hard gate with explicit criteria: QR/login page renders, socket
connects, session survives a restart, messages send/receive, media previews work. If it
fails, stop and revisit the shell choice (Electron remains the reference app). Document
the failure mode in the plan before writing the other 80%.

### P0-5 The UA strategy is technically invalid

§2 says Linux "computes [a] Chromium-compatible UA from WebKit version" and keeps a
"hard floor 140". There is no WebKit-version → Chromium-version mapping; claiming one
produces a UA that promises features the engine does not have. The repo already has the
right answer: `shared/bundle_manifest.js` defines the canonical `DESKTOP_UA` used by the
extension and Android targets.

**Fix (implemented):** set the canonical `DESKTOP_UA` natively on the webview, assert its
`Chrome/<major>` is at least the floor, and do not fabricate `navigator.userAgentData`
(WebKit does not define it; inventing it makes feature detection worse). If a mismatch
shim is ever needed, gate it on a measured mismatch, not on a guess.

### P0-6 `data_directory` is not a macOS mechanism

wry's documentation is explicit: `data_directory` is unavailable in WKWebView; use
`profileIdentifier` (or the default persistent store). The plan's C5 row says "explicit
persistent WebView data dir on Linux/macOS/Windows". On macOS the explicit directory call
is unsupported, and on Windows different data directories come with additional
constraints (browser args must match).

**Fix:** Linux/Windows: one explicit data directory, shared by every webview that needs
IPC. macOS: default persistent store, or `profileIdentifier` if isolation is needed.
Assert persistence with a cookie/localStorage smoke test on each platform.

### P0-7 There is no migration path for existing users

Electron stores the WhatsApp session in the `persist:wai` partition, and prefs,
whitelist and notes as JSON under Electron's `userData`. The Tauri app uses different
paths and a different webview profile. As written, every existing user is logged out and
loses their settings on upgrade.

**Fix:** decide explicitly: either copy/migrate the Electron data on first Tauri launch
(with a backup and a version marker), or accept a re-login and import prefs/whitelist/notes
only. "Users re-scan the QR" is a legitimate decision, but it must be written down.

**Implemented:** one-shot import of `prefs.json`, `whitelist.json` and
`ephemeral-notes.json` from `WAIncognito` userData, with backup, marker, schema
validation, union merge (Tauri values win) and no session copy. Decision recorded in the
module: the WhatsApp session is not migratable across Chromium/WebKit, so the user
re-scans the QR; the Electron profile is left untouched for downgrade.

### P0-8 The capability test as specified would reject the required path wildcard

§7 says the test "fails on extra permissions/wildcards". The remote URL must be a URL
pattern; `https://web.whatsapp.com/*` contains a wildcard, and without a path wildcard the
pattern does not cover WhatsApp's paths. A test that rejects every `*` is wrong.

**Fix (implemented):** assert scheme and host are exact and wildcard-free
(`web.whatsapp.com`, no `*`, no `@` userinfo), allow exactly one trailing path wildcard,
and assert the permission list equals the command list.

### P0-9 Hidden-window timer throttling is not de-risked

**Resolved by source inspection and implemented:** WebKitGTK derives `IsVisible` from
`gtk_widget_get_mapped() && !iconified && !suspended` (`WebKitWebViewBase.cpp`). There is
no WebKitGTK setting that disables hidden-page throttling; `hide()` and `iconify()` both
clear `IsVisible` and turn on 1-second timer alignment plus `visibilitychange`. The shell
now keeps the toplevel mapped on close with opacity 0, skip-taskbar/pager, no focus and
keep-below (`with_webview` + `gtk` 0.19), which preserves `IsVisible`.

**Residual:** on Wayland `gdk_wayland_window_set_opacity` is a stub, so the visual hide
must be checked on the target session (a 1x1 mapped window is the backend-independent
fallback), and WhatsApp's own `visibilitychange` handling plus a 10-minute keepalive
measurement still belong in the smoke checklist.

---

## 3. P1 findings

### P1-1 Permission handling: Tauri has an API, but no origin to check

The plan reaches into WebKitGTK's `WebContext` permission handler to "allow only
`web.whatsapp.com`". That check is not expressible: in webkit2gtk 3.1 the
`PermissionRequest` interface exposes only `allow()`/`deny()` (plus type-specific
details such as audio/video device flags); there is no requesting-origin accessor on
media/notification requests. Electron's handler did receive an origin, which is why the
Electron code can scope by permission name and origin.

Tauri 2.13's `on_permission_request(|webview, kind| …)` is therefore not a downgrade in
origin information; it is the simpler equivalent, and it covers `Microphone`, `Camera`,
`Notifications`, `DisplayCapture`, `Geolocation`, `ClipboardRead` and `PointerLock`.
Keep the capability/navigation lock as the origin boundary, and document that a
cross-origin iframe shares the permission decision (the command nonce does not cover
permissions).

### P1-2 Downloads: native `on_download` exists; the save dialog is the hard part

Tauri's `on_download(DownloadEvent)` gives `Requested { url, destination: &mut PathBuf }`
and `Finished`. That maps directly to Electron's `will-download`. The catch: the handler
is synchronous, and a GTK save dialog must not block the main thread. Electron paused the
download and showed an async dialog.

Researched: WebKitGTK has supported an asynchronous `decide-destination` since 2.40
(return `TRUE` without a destination, call `set_destination` later), but wry 0.58's
handler always returns `TRUE` and immediately sets the destination or cancels, so
Tauri's `bool` API cannot defer. Blocking inside `on_download` deadlocks against both
rfd's GTK thread and the dialog plugin's main-thread dispatch.

Recommended path: stage the download (rewrite `destination` to a staging file), show the
**non-blocking** save dialog, and move the file on `Finished` (or delete it on cancel),
with shared state for the finish-before-answer race. JS interception remains a fallback
for blob downloads, and `URL.createObjectURL` monkeypatching should be the last resort
(anchor-click interception is narrower).

### P1-3 Viewer/`window.open`: `on_new_window` exists, so the custom protocol may be avoidable

The plan builds a `wai-viewer://` registry because "WebKitGTK creates a window we can't
intercept cleanly in wry". Tauri 2.13 has `on_new_window` with `Allow`/`Create`/`Deny`;
`Create` can build a Tauri window with `window_features(features)`, and on Linux
`with_related_view(features.opener().webview.clone())` is required to share the web
process. If a related view can resolve the opener's `blob:` URL, the registry is
unnecessary. This needs a spike, not an assumption either way. Note also that Tauri
custom-protocol URLs are platform-shaped (`<scheme>://localhost/...` on Linux/macOS,
`http://<scheme>.localhost/...` on Windows), so `wai-viewer://<id>` as written is not the
URL the window will actually load.

### P1-4 A large set of preserved features is missing from the plan

The plan's "other preserved behaviour" leaves out behaviour that exists in `main.js`:

- **Watchdog** (`app/electron/watchdog.js`): implemented with a live probe over
  `eval_with_callback` (no extra page IPC surface): page errors, vendor-library
  liveness, socket-closed/no-socket `RECONNECTING`, counter folding, plus the earlier
  navigation-without-injection, failure and never-armed rules, reload escalation with
  capped backoff, and tray status. Still missing: the generation-decrease rule, the
  `Recovering…` row, and the cheap re-arm path Tauri does not have.
- **Native settings menu** (`settings-menu.js`): radio submenus for `safetyDelay` and
  `privacyScreenLockIdleMinutes`, PIN set/clear, fallback to the in-page panel.
- **Request blocking** (`classifyRequest`, telemetry/push host lists) and the
  service-worker revert: implemented on Linux through `WebKitUserContentFilter`
  (anchored per-host rules generated from the now-shared
  `shared/request_policy.js`, installed before the first WhatsApp load). Still open:
  coverage of worker/service-worker-initiated requests, runtime rule updates, and the
  service-worker revert policy. Tauri's `on_web_resource_request` is not wired for
  WebKitGTK in wry 0.58, so the content filter is the path, not the cross-platform API.
- **Cache policy/pruning** (`cache-policy.js`) and the tray "clear cache" action:
  implemented as a WebKit-equivalent (`cache.rs`) - a delayed disk-cache high-water
  prune plus a tray clear of `MEMORY_CACHE | DISK_CACHE` only. The hard byte cap and the
  V8 code-cache prune cannot be mapped (WebKitGTK has no size knob and no JSC disk code
  cache); see the module docs for the exact data-type allowlist.
- **Privacy Screen Lock** (`shared/privacy_lock.js`) and its PIN prefs.
- **Scheduled message queue** (`scheduled_queue.js`).
- **Autostart** (portal + XDG desktop file, `scope: 'shell'` pref): the XDG file is now
  written/removed from the tray and at startup (`autostart.rs`), `--hidden` is honoured at
  startup when a tray exists, and the Background portal request path is still missing.
- **Deep links / `whatsapp://` registration** (C7 in ARCHITECTURE.md), cold start argv,
  second-instance argv, macOS `open-url`. The parser and argv handling are now ported
  (`deep_link.rs`, with the Electron test vectors); OS scheme registration is still
  missing.
- **Crash recovery** (`render-process-gone`, `child-process-gone`), theme background sync,
  notification desktop entry, dev hot-reload bridge.

**Fix:** either add each to the plan with an owner module, or explicitly drop it and update
`docs/ARCHITECTURE.md`. Silence is the worst option because the Electron app keeps these.

### P1-5 Store parity is under-tested

The plan tests defaults and round-trip. It should test the behaviour that can silently
leak receipts: `coerceSetting` parity (booleans from strings, integer clamping, secret
hash), shell-vs-shared scope, whitelist JID normalisation, note normalisation and limits,
corrupt-file quarantine, and atomic write. Best done with golden vectors generated from
the JS implementation, so a Rust drift fails a test.

### P1-6 Packaging, release and CI are absent

The repo ships AppImage/deb/rpm/pacman, Windows NSIS, signed APT/Arch repositories and a
gh-pages release flow. Tauri has its own bundler, icons, desktop entry, protocol
registration and signing story. None of that is in the plan, nor is CI, versioning, or
auto-update. A shell migration that cannot produce the same installers is not a
migration.

Researched since: Tauri's bundler does cover deb/rpm/AppImage/pacman and NSIS, so the gap
is glue, not capability. The concrete blockers are version drift (Tauri config hardcodes
2.8.2 while releases bump only package.json), package-name mismatch (`whatsapp-incognito`
from productName vs the existing `waincognito` repos), desktop-entry parity (`%U`,
`MimeType=x-scheme-handler/whatsapp`, `StartupWMClass`; the pacman template lacks
`mime_type`/`exec_arg`), post-install paths (`/usr/bin` + `/usr/lib` vs Electron's
`/opt`), pacman output being a PKGBUILD + `.tar.gz` while the repo indexes
`.pkg.tar.zst`, Windows signing via certificate thumbprint/`signCommand` instead of
`CSC_LINK`, and Tauri jobs absent from both CI workflows.

**Partially implemented:** `.github/workflows/ci.yml` now has a `tauri (linux)` job that
installs the WebView/PipeWire/libclang dependencies, caches Rust, generates the embedded
artifacts, runs the injection tests, `cargo test`, and a release build. Bundle, release
and publish jobs still wait on the Phase 1 bundle configuration above.

**Implemented (Phase 1 Linux deb):** `tauri.conf.json` now reads the version from
`package.json`, keeps `productName: waincognito` so the package identity (and upgrade
path) matches the Electron package, and bundles deb/rpm/AppImage with a custom desktop
template (`Exec=... %U`, `MimeType=x-scheme-handler/whatsapp;`, `StartupWMClass`) and
adapted maintainer scripts (Tauri resource paths probed, no Chromium sandbox helper).
`@tauri-apps/cli` and `package:tauri[:deb]` scripts were added, plus
`scripts/collect-artifacts.mjs` to merge Electron and Tauri outputs with an explicit
`--prefer` for same-named files.

Verified locally: `waincognito_2.8.2_amd64.deb` (3.65 MiB) builds with
`Package: waincognito`, `Version: 2.8.2`, WebKitGTK/GTK/appindicator/PipeWire depends,
`/usr/bin/waincognito`, the icon, the desktop entry and the bundled GPG resources.
Not verified here: rpm/AppImage (missing `rpm`/`patchelf`), the Windows/macOS bundles,
release-workflow wiring, and the pacman PKGBUILD-to-`.pkg.tar.zst` step.

### P1-7 No development workflow

`scripts/dev.mjs` watches and hot-injects; the Tauri plan has no equivalent. At minimum
the plan needs `beforeDevCommand`/`beforeBuildCommand`, artifact regeneration, and a
statement of what hot reload means when init scripts cannot be re-run in a live document
(the honest answer: reload the webview).

### P1-8 No acceptance criteria or rollback

There is no definition of done beyond "manual smoke", and no way to run both shells
side by side. Add a parity checklist derived from `app/electron/*.test.js` and the
features above, plus a release gate.

### P1-9 `include_str!` artifacts need a documented build order

The plan says `scripts/build.mjs` emits into `tauri/src-tauri/build-artifacts/` and Rust
includes them, but not how `cargo build`/`cargo test`/CI are guaranteed to have run it.
A fresh checkout currently fails to compile with a cryptic missing-file error.

**Implemented:** `build.rs` panics with `run npm run build:tauri` when a required
artifact is missing; `npm run build:tauri` is documented and added to `package.json`.

Still open: a stale artifact is worse than a missing one. Cargo cannot see that
`build-artifacts/` depends on `shared/`, `core/` and `lib/`, so editing a hook and running
`cargo test` would test the old bundle. Either regenerate from `build.rs` or stamp the
git HEAD/dirty flag at build time and refuse to compile on a mismatch.

### P1-10 Test gaps

Beyond P1-5, the plan has no test for:
- the `__WAI_IPC__` method surface matching `preload.js` exactly (this pass adds a JS test
  for the bridge);
- injection ordering (this pass adds a Rust assertion on the sequence);
- navigation *redirect* escapes: **resolved by source inspection** — wry forwards
  every WebKitGTK `NavigationAction` decision to `on_navigation`, and WebKit dispatches a
  second decision for redirect targets (`PolicyChecker` → `WebKitNavigationClient`).
  `window.open` goes to `on_new_window` instead. A post-commit URL assertion and a
  download scheme gate were added as backstops; a live 302 test is only confirmatory;
- lookalike hosts in the capability URL pattern and in `is_allowed_navigation`;
- the DOM-gated UI wrapper: ui.js now runs inside a function instead of as a global
  script, so any inline handler or string-eval lookup of its top-level names would break.
  A live smoke test must cover the settings modal, privacy lock and status download;
- a compiled-app smoke test: bridge exists, nonce absent from iframes, hook armed.

### P1-11 Capture has more unknowns than the plan admits

**Implemented in this pass:** the portal sequence (`ashpd` 0.14 screencast), a PipeWire
worker with format negotiation and fps throttling, a one-frame bounded queue to the IPC
`Channel`, `capture_start`/`capture_stop` commands, the bridge's `__WAI_INTERNAL__`
capture hooks, and the `display_media.js` polyfill (canvas + `captureStream`). Pure
conversions and the lifecycle model are unit-tested.

Still open:
- `libpipewire-0.3-dev` and `libspa-0.2-dev` are present on this machine (the earlier
  audit line was stale), but `pipewire-sys` needs libclang plus GCC include paths; see
  `tauri/README.md` for the build invocation.
- `ashpd` 0.14.3's screencast API is pinned but only exercised against a live portal.
- DMA-BUF buffers are skipped (`MAP_BUFFERS` does not map them); whether the KDE portal
  delivers them needs a live probe.
- Raw RGBA at 1080p is ~8 MB/frame; fps is capped at 30 but a downscale/encoded path is
  still needed before calls.
- The capture state machine is ported and tested but not yet wired into the manager.
- End-to-end (track accepted by WhatsApp's WebRTC peer connection) needs hardware.

### P1-12 Notifications are assumed broken, and click handling is dismissed too early

**Resolved by source inspection:** WebKitGTK 2.52.6 implements both the page
`Notification` API and service-worker `showNotification` (the `webkit2gtk` bindings expose
`NotificationExt` and `NotificationPermissionRequest`, and the installed library contains
the SW notification handler). No existence polyfill is needed. The Tauri notification
plugin owns `window.Notification`; `tauri/src/injection/notifications.js` only relays
service-worker `showNotification` through the shell's command.

On clicks: `tauri-plugin-notification` exposes `Notification::on_action`, and this pass
registers a handler that focuses the window. Remaining caveats are Linux desktop-entry
attribution and whether the notification server reports taps at all, which need a live
probe.

### P1-13 Tray badge is feasible; OS badge is not a Tauri API

The tray-icon painter is portable (this pass ports the glyphs and paints them onto
Tauri's RGBA icon), but Tauri exposes no `setBadgeCount`/dock badge/taskbar overlay.
Those are platform-specific: Unity launcher count on Linux, `ITaskbarList3` overlay on
Windows, `NSDockTile` on macOS. Scope the plan to the tray icon badge unless explicit
per-platform badge code is added.

### P1-14 Plugin init scripts are part of the page surface

Registering a Tauri plugin can inject its own initialization script into the page,
before our scripts, and that script may invoke plugin commands. The notification plugin
does exactly this: at document start it calls `plugin:notification|is_permission_granted`,
which is rejected unless the remote capability grants it. The plan's "capability grants
only the app's commands" is therefore not achievable with that plugin registered unless
the script is disabled (it cannot be).

**Decision in this pass:** let the plugin own `window.Notification`, adapt only the
service-worker `showNotification` path in a small Tauri-specific script, and grant
exactly `notification:allow-is-permission-granted`, `notification:allow-notify` and
`notification:allow-request-permission`. A test asserts no other plugin/core permission
appears. The alternative is not registering the plugin and implementing notifications
with a platform crate, which trades this three-command surface for Linux-only code.
Audit every future plugin for init scripts before adding it.

An earlier attempt kept the Electron notification hook on top of the plugin. The live
smoke run caught the result: the plugin's async permission callback assigns to
`Notification.permission` after the hook replaced it with a getter-only property, and
the page saw `TypeError: Attempted to assign to readonly property`. That is exactly the
kind of interaction the plan's "conditional polyfill" wording did not resolve.

### P1-15 Copying polyfills invites drift

The plan rewrites bridge/polyfills in `tauri/src/injection/` while the Electron originals
stay in `app/electron/`. Already-existing hooks (`native-ws.js`, `socket_tracker.js`,
`shim.js`, `diagnostics.js`, `notifications.js`, `watchdog-probe.js`) should be consumed
from their canonical location and adapted with a small conditional, not forked. The
build target already does this for the bundle artifacts; extend the same rule to hooks.

---

## 4. P2 findings

- §7 lists `get_state`, but `preload.js` exposes no such method to the page. It is a
  shell-internal channel. Keep it out of the bridge or say why.
- §4 says artifacts and bootstrap state are resolved "at compile time". Artifacts are;
  prefs/whitelist/notes are runtime state. The init-script *string* is composed at window
  creation, which is the correct design, but the wording should distinguish the two.
- `wai-viewer://<id>` does not match Tauri's platform-specific custom protocol URL shape.
- The plan says existing Electron files stay untouched, but `package.json` (scripts),
  `.gitignore` and CI must change; say so.
- `with_webview` is explicitly version-sensitive (Tauri's own docs recommend pinning a
  minor version). The plan should pin `tauri`, `wry` and `webkit2gtk` together.
- The plan's "no stock menu bar" needs a macOS decision: an app menu is mandatory there.

---

## 5. Revised execution order

1. **Gate 0 (go/no-go):** minimal Tauri window, canonical UA, permission handler,
   navigation lock. Load WhatsApp, log in, send/receive, restart. Stop on failure.
2. **Injection parity:** full `STEP_ORDER`, bridge + nonce, shim, arm, UI gate; surface
   and ordering tests.
3. **Stores + migration:** prefs/whitelist/notes with JS-generated golden vectors;
   explicit decision on Electron data migration.
4. **Shell behaviour:** tray + badge, close/hide (only after P0-9 measurement),
   notifications, downloads, viewer, window state, deep links, autostart.
5. **Watchdog, settings menu, cache policy, privacy lock, scheduled queue.**
6. **Capture:** portal + PipeWire behind a feature flag; pure state-machine tests first.
7. **Platform shims** (macOS/Windows) and packaging/release/CI.

---

## 6. Implemented in this pass

The core slice, in `tauri/`:

- `scripts/build.mjs --target=tauri` reuses the Electron bundle builder and emits into
  `tauri/src-tauri/build-artifacts/` plus generated `gen/ua.json` and
  `gen/settings-schema.json`.
- `Cargo.toml` on Tauri 2.13, with `command_names.rs` shared by `build.rs`
  (`AppManifest`) and the capability test.
- Capability files: exact-host remote scope for `main`, only `allow-*` app permissions;
  a command-less local capability for viewer windows.
- Injection sequence in `injection.rs`, exactly matching preload's `STEP_ORDER`
  (bridge, native-ws, socket tracker, critical, notifications, bootstrap, shim,
  diagnostics, styles, main-rest, deferred, arm, DOM-gated UI); bridge with an
  iframe-resistant nonce.
- Rust stores: schema-driven prefs with coercion and atomic writes; whitelist and notes
  with JID normalisation; corrupt-file quarantine.
- Commands: prefs, whitelist, notes, export (native save dialog), page telemetry, log and
  notifications. Window: navigation lock, new-window policy (locked blob/data viewer),
  staged downloads with an async save-as, permission policy, close-to-tray,
  window-state persistence. Tray: schema-driven quick toggles, numeric and PIN submenus,
  status/reason/counter rows, settings, show, clear cache, quit, autostart, and the
  unread badge painted from the page title; single instance.
- Watchdog: detects a navigation that produces no injection, page-reported failures,
  a shim that never booted and a hook that never armed; a live `eval_with_callback`
  probe adds page errors, vendor-library liveness, socket `RECONNECTING` and folded
  counters; escalates to a reload with capped exponential backoff and reflects the
  verdict in the tray.
- Deep-link parsing (`whatsapp://app`, `whatsapp://send`) for cold-start and
  second-instance argv, with the Electron refusal vectors.
- Autostart via the XDG desktop entry, driven by the shell-scope `autostart` pref at
  startup and from the tray; `--hidden` starts tray-resident.
- StatusNotifier watcher probe before creating the tray (zbus, 2 s cap), so a watcher-less
  session quits on close instead of hiding with no way back.
- Cache policy: 15 s delayed disk-cache high-water prune and a tray Clear Cache, touching
  only memory + HTTP disk cache.
- Request blocking on Linux with `WebKitUserContentFilter`, installed before the first
  WhatsApp request; the host lists now live in `shared/request_policy.js` and the
  Electron session filter consumes the same module.
- Tray numeric submenus (safety delay, idle lock minutes) generated from the schema.
- Screen capture on Linux: portal (`ashpd`), PipeWire worker with fps throttle and a
  bounded frame queue, `capture_start`/`capture_stop`, `__WAI_INTERNAL__` capture hooks in
  the bridge, and the `getDisplayMedia` canvas polyfill.
- One-shot Electron settings migration (prefs, whitelist, notes) with backup, marker and
  non-overwrite merge; the WhatsApp session is explicitly not migrated.
- Download save-as: downloads are staged, then moved to the path chosen in the
  non-blocking save dialog (cancel and failure delete the staging file).
- Tray Privacy PIN rows: set/change routes to the page modal (the only place plaintext
  exists), clear writes the empty hash; the row is disabled when no hash is stored.
- Rust tests: URL-policy vectors, UA floor, capability exactness, prefs parity/coercion,
  store normalisation, nonce, injection order and UI embedding. The ordering test parses
  `STEP_ORDER` out of `app/electron/preload.js` and fails if Tauri's sequence diverges.
- Verification: 171 Rust tests and 24 bridge/notification/display-media JS tests pass;
  the existing 206 JS tests and all 26 `scripts/verify-bundles.mjs` assertions remain
  green.
- Headless smoke under Xvfb: the window loaded `https://web.whatsapp.com/`, the shim
  booted (`injection #1`), the WebSocket hook armed (generation 1), and the page load
  finished. The only integration error was the notification plugin's startup permission
  check, now granted narrowly (P1-14).

Deliberately not implemented yet, and tracked above: capture end-to-end verification
(DMA-BUF, downscale/encoding, hardware), the watchdog's generation-decrease rule and
recovering row, privacy lock, deep-link OS registration, request blocking on
macOS/Windows, hidden-window verification on Wayland, macOS and Windows shims,
packaging/release jobs (a Linux compile-and-test CI job exists) and the Phase 1 bundle
configuration.
