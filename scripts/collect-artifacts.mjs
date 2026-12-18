#!/usr/bin/env node
// Merge Electron and Tauri bundle outputs into one artifact directory for the
// existing APT/RPM/Arch publishers.
//
// The publishers are extension-driven (`*.deb`, `*.rpm`, `*.pkg.tar.zst`, ...), so
// they do not care which shell produced a file. What they cannot handle is the SAME
// filename arriving from two shells: the repositories are latest-only, so one artifact
// must win explicitly. `--prefer` makes that a decision instead of an accident.
//
// Usage:
//   node scripts/collect-artifacts.mjs --out=release/all \
//     [--electron=release] [--tauri=tauri/src-tauri/target/release/bundle] \
//     [--prefer=electron|tauri] [--dry-run]

import {
  copyFileSync, existsSync, mkdirSync, readdirSync, statSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

// Extensions the repo publishers consume. `.yml`/`.json` updater metadata is
// deliberately excluded: two shells would emit conflicting files with one name.
export const ARTIFACT_EXTENSIONS = Object.freeze([
  '.deb', '.rpm', '.AppImage', '.pacman', '.pkg.tar.zst',
  '.exe', '.msi', '.zip', '.blockmap',
]);

export function isArtifact(name) {
  return ARTIFACT_EXTENSIONS.some((ext) => name.endsWith(ext));
}

function walk(dir, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && isArtifact(entry.name)) out.push(full);
  }
}

/**
 * @param {object} opts
 * @param {string} opts.out              destination directory
 * @param {Array<{kind: string, dir: string}>} opts.sources
 * @param {'electron'|'tauri'} [opts.prefer]
 * @param {boolean} [opts.dryRun]
 * @param {(msg: string) => void} [opts.log]
 * @returns {{copied: string[], shadowed: Array<{name: string, kept: string, dropped: string}>, dryRun: boolean}}
 */
export function collect(opts) {
  const out = resolve(opts.out);
  const prefer = opts.prefer || 'electron';
  const log = opts.log || (() => {});
  const dryRun = opts.dryRun === true;

  const byName = new Map();
  for (const source of opts.sources) {
    const files = [];
    walk(resolve(source.dir), files);
    for (const file of files) {
      const name = basename(file);
      const list = byName.get(name) || [];
      list.push({ kind: source.kind, file });
      byName.set(name, list);
    }
  }

  const copied = [];
  const shadowed = [];
  if (!dryRun) mkdirSync(out, { recursive: true });

  for (const [name, list] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    let winner = list[0];
    if (list.length > 1) {
      winner = list.find((entry) => entry.kind === prefer) || list[0];
      for (const entry of list) {
        if (entry === winner) continue;
        shadowed.push({ name, kept: winner.kind, dropped: entry.kind });
        log(`shadowed ${entry.kind}:${name} (keeping ${winner.kind})`);
      }
    }
    const dest = join(out, name);
    if (!dryRun) copyFileSync(winner.file, dest);
    copied.push(name);
    log(`${dryRun ? 'would copy' : 'copied'} ${winner.kind}:${name}`);
  }

  return { copied, shadowed, dryRun };
}

// ---------------------------------------------------------------- cli

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n) => argv.find((a) => a.startsWith(`--${n}=`))?.split('=')[1];
  const prefer = opt('prefer') || 'electron';
  if (prefer !== 'electron' && prefer !== 'tauri') {
    console.error('--prefer must be electron or tauri');
    process.exit(2);
  }
  const result = collect({
    out: resolve(ROOT, opt('out') || 'release/all'),
    prefer,
    dryRun: argv.includes('--dry-run'),
    sources: [
      { kind: 'electron', dir: resolve(ROOT, opt('electron') || 'release') },
      { kind: 'tauri', dir: resolve(ROOT, opt('tauri') || 'tauri/src-tauri/target/release/bundle') },
    ],
    log: (msg) => console.log(msg),
  });
  console.log(
    `\n${result.copied.length} artifact(s) collected, ${result.shadowed.length} shadowed` +
      `${result.dryRun ? ' (dry run)' : ''}`
  );
}
