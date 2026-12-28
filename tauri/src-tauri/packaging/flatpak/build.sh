#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TAURI_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_ROOT="$(cd "$TAURI_DIR/../.." && pwd)"
MANIFEST="$SCRIPT_DIR/com.wa-incognito.app.yml"
BUILD_DIR="$TAURI_DIR/target/flatpak-build"
OSTREE_REPO="$TAURI_DIR/target/flatpak-repo"
VERSION="$(node -p "require('$REPO_ROOT/package.json').version")"
OUT_DIR="$REPO_ROOT/release"
BUNDLE="$OUT_DIR/waincognito-${VERSION}-nightly-webkit.flatpak"

SKIP_BUILD=0
if [[ "${1:-}" == "--skip-build" ]]; then
  SKIP_BUILD=1
fi

for cmd in flatpak flatpak-builder; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: '$cmd' is not installed." >&2
    echo "Install with: sudo apt install flatpak flatpak-builder" >&2
    exit 1
  fi
done

if ! flatpak info org.gnome.Platform//master >/dev/null 2>&1 || \
   ! flatpak info org.gnome.Sdk//master >/dev/null 2>&1; then
  echo "error: GNOME Nightly runtime/SDK (org.gnome.Platform//master, org.gnome.Sdk//master) not installed." >&2
  echo "Run:" >&2
  echo "  flatpak remote-add --user --if-not-exists gnome-nightly https://nightly.gnome.org/gnome-nightly.flatpakrepo" >&2
  echo "  flatpak install --user gnome-nightly org.gnome.Platform//master org.gnome.Sdk//master" >&2
  exit 1
fi

echo "==> Checking org.gnome.Platform//master for required libraries..."
flatpak run --command=sh org.gnome.Platform//master -c '
  echo "  webkit2gtk-4.1:" $(ls /usr/lib/*/libwebkit2gtk-4.1.so.* 2>/dev/null || echo "MISSING")
  echo "  webkitgtk-6.0: " $(ls /usr/lib/*/libwebkitgtk-6.0.so.* 2>/dev/null || echo "MISSING")
  echo "  appindicator3: " $(ls /usr/lib/*/libayatana-appindicator3.so.* 2>/dev/null || echo "MISSING")
'

echo "==> Probing RTCPeerConnection in org.gnome.Platform//master (WebKit2 4.1)..."
flatpak run --command=python3 org.gnome.Platform//master -c '
import sys
try:
    import gi
    gi.require_version("Gtk", "3.0")
    gi.require_version("WebKit2", "4.1")
    from gi.repository import Gtk, WebKit2, GLib
except Exception as e:
    print(f"  WARN: cannot import WebKit2 4.1 in runtime: {e}")
    sys.exit(0)
s = WebKit2.Settings()
print(f"  enable-webrtc default: {s.get_enable_webrtc()}")
s.set_enable_webrtc(True)
print(f"  enable-webrtc after set: {s.get_enable_webrtc()}")
' || true

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "==> Building Tauri artifacts and release binary..."
  (cd "$REPO_ROOT" && npm run build:tauri)
  cargo build --release --manifest-path "$TAURI_DIR/Cargo.toml"
fi

if [[ ! -f "$TAURI_DIR/target/release/waincognito" ]]; then
  echo "error: binary missing at $TAURI_DIR/target/release/waincognito" >&2
  exit 1
fi

echo "==> Building Flatpak..."
mkdir -p "$OUT_DIR"
BUILDER_ARGS=(--force-clean --repo="$OSTREE_REPO")
if [[ "${CI:-}" == "true" || ! -e /dev/fuse ]]; then
  BUILDER_ARGS+=(--disable-rofiles-fuse)
fi
flatpak-builder \
  "${BUILDER_ARGS[@]}" \
  "$BUILD_DIR" \
  "$MANIFEST"

echo "==> Exporting single-file bundle: $BUNDLE"
flatpak build-bundle \
  --runtime-repo=https://nightly.gnome.org/gnome-nightly.flatpakrepo \
  "$OSTREE_REPO" \
  "$BUNDLE" \
  com.wa-incognito.app \
  master

echo "==> Done: $BUNDLE"
echo "Install with: flatpak install --user '$BUNDLE'"
echo "Run with:     flatpak run com.wa-incognito.app"
