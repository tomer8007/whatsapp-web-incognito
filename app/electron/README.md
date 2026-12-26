# Electron shell (Deprecated)

> **Status: Deprecated — kept for reference documentation only.**
>
> The primary desktop app is now the **Tauri v2** shell under
> [`tauri/`](../../tauri/README.md), and the release pipeline builds and
> publishes Tauri installers exclusively.

This directory (`app/electron/`) is retained as:

- reference documentation for injection ordering (`preload.js` `STEP_ORDER`),
  URL/request policy, prefs/whitelist/notes schemas, and desktop integration;
- the source for shared unit tests and page-world modules (`shim.js`,
  `socket_tracker.js`, `page-hooks/*`) that `scripts/build.mjs` also compiles
  into the Tauri build artifacts.

Do not ship new Electron releases from this directory. See
[`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md) for the historical
architecture constraints and [`tauri/README.md`](../../tauri/README.md) for
current desktop development, testing, and packaging.
