#!/usr/bin/env bash
# Publish the APT, RPM (DNF) and Arch (pacman) repositories to GitHub Pages.
#
# Latest-only orphan: the repos are regenerated from scratch into an empty
# directory and pushed as a single-commit orphan branch, replacing gh-pages
# wholesale. History never accumulates package binaries, so the branch
# stays at one release's size (~280 MB) no matter how many releases ship.
# Every version remains downloadable from its GitHub Release instead.
#
# Usage: publish-gh-pages.sh <artifacts-dir> <label>
# Requires (all provided by GitHub Actions): GITHUB_TOKEN, GITHUB_REPOSITORY,
# and the APT/RPM/ARCH GPG private-key secrets matching the desired signing.
set -euo pipefail

ARTIFACTS=${1:?usage: publish-gh-pages.sh <artifacts-dir> <label>}
LABEL=${2:?usage: publish-gh-pages.sh <artifacts-dir> <label>}
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ARTIFACTS="$(cd "$ARTIFACTS" && pwd)"

DEB_COUNT=$(find "$ARTIFACTS" -name '*.deb' | wc -l)
RPM_COUNT=$(find "$ARTIFACTS" -name '*.rpm' | wc -l)
ARCH_COUNT=$(find "$ARTIFACTS" \( -name '*.pacman' -o -name '*.pkg.tar.zst' \) | wc -l)

if [ "$DEB_COUNT" -eq 0 ] && [ "$RPM_COUNT" -eq 0 ] && [ "$ARCH_COUNT" -eq 0 ]; then
  echo "No Linux packages in this release; skipping repository updates."
  exit 0
fi

echo "Installing repository tools (dpkg-dev, createrepo-c)..."
sudo apt-get update && sudo apt-get install -y dpkg-dev createrepo-c || true

TARGET_DIR="$(mktemp -d)"
GPG_TMP="$(mktemp -d)"
trap 'rm -rf "$TARGET_DIR" "$GPG_TMP"' EXIT

REPO_PIDS=()

if [ "$DEB_COUNT" -gt 0 ]; then
  echo "Updating Debian/Ubuntu APT repository..."
  mkdir -p "$GPG_TMP/apt" && chmod 700 "$GPG_TMP/apt"
  GNUPGHOME="$GPG_TMP/apt" node "$ROOT/scripts/update-apt-repo.mjs" --artifacts="$ARTIFACTS" --out="$TARGET_DIR/apt" &
  REPO_PIDS+=($!)
fi

if [ "$RPM_COUNT" -gt 0 ]; then
  echo "Updating Fedora/RHEL DNF repository..."
  mkdir -p "$GPG_TMP/rpm" && chmod 700 "$GPG_TMP/rpm"
  GNUPGHOME="$GPG_TMP/rpm" node "$ROOT/scripts/update-rpm-repo.mjs" --artifacts="$ARTIFACTS" --out="$TARGET_DIR/rpm" &
  REPO_PIDS+=($!)
fi

if [ "$ARCH_COUNT" -gt 0 ]; then
  echo "Updating Arch Linux repository..."
  mkdir -p "$GPG_TMP/arch" && chmod 700 "$GPG_TMP/arch"
  GNUPGHOME="$GPG_TMP/arch" node "$ROOT/scripts/update-arch-repo.mjs" --artifacts="$ARTIFACTS" --out="$TARGET_DIR/arch" &
  REPO_PIDS+=($!)
fi

for pid in "${REPO_PIDS[@]}"; do
  wait "$pid"
done

cat << 'EOF' > "$TARGET_DIR/index.html"
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>WAIncognito Linux Repositories</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; padding: 2rem; max-width: 800px; margin: 0 auto; line-height: 1.6; }
    h1 { color: #38bdf8; }
    code { background: #1e293b; color: #38bdf8; padding: 0.2rem 0.4rem; border-radius: 4px; font-size: 0.9em; }
    pre { background: #1e293b; padding: 1rem; border-radius: 8px; overflow-x: auto; border: 1px solid #334155; }
    pre code { background: none; padding: 0; color: #a5f3fc; }
    .card { background: #1e293b80; border: 1px solid #334155; border-radius: 8px; padding: 1.5rem; margin-top: 1.5rem; }
    .btn { display: inline-block; padding: 0.6rem 1.2rem; background: #0284c7; color: #fff; text-decoration: none; border-radius: 6px; font-weight: 500; margin-top: 0.5rem; }
    .btn:hover { background: #0369a1; }
  </style>
</head>
<body>
  <h1>WAIncognito Linux Repositories</h1>
  <p>Official Linux package repositories for <strong>WAIncognito</strong> (WhatsApp Incognito Desktop).</p>

  <div class="card">
    <h3>Ubuntu & Debian (APT)</h3>
    <pre><code>curl -fsSL https://moodynooby.github.io/whatsapp-web-incognito/apt/setup.sh | sudo bash
sudo apt install waincognito</code></pre>
    <a href="apt/" class="btn">View APT Instructions</a>
  </div>

  <div class="card">
    <h3>Fedora, RHEL & openSUSE (DNF / RPM)</h3>
    <pre><code>curl -fsSL https://moodynooby.github.io/whatsapp-web-incognito/rpm/setup.sh | sudo bash
sudo dnf install waincognito</code></pre>
    <a href="rpm/" class="btn">View DNF / RPM Instructions</a>
  </div>

  <div class="card">
    <h3>Arch Linux & Manjaro (pacman)</h3>
    <pre><code>curl -fsSL https://moodynooby.github.io/whatsapp-web-incognito/arch/setup.sh | sudo bash
sudo pacman -S waincognito</code></pre>
    <a href="arch/" class="btn">View Arch Linux Instructions</a>
  </div>
</body>
</html>
EOF

cd "$TARGET_DIR"
git init -q -b gh-pages
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'

REPO_URL="https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
git remote add origin "$REPO_URL"

git add -A
git commit -q -m "chore(repo): update repositories for ${LABEL}"

REMOTE_SHA="$(git ls-remote "$REPO_URL" refs/heads/gh-pages | cut -f1)"
if [ -n "$REMOTE_SHA" ]; then
  git push --force-with-lease="refs/heads/gh-pages:${REMOTE_SHA}" origin gh-pages
else
  git push origin gh-pages
fi
echo "Successfully updated and published APT, RPM, and Arch repositories on gh-pages!"