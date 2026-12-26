import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { collect, isArtifact } from './collect-artifacts.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'wai-collect-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function touch(path, content = 'x') {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

test('recognises only publisher-consumable extensions', () => {
  assert.equal(isArtifact('waincognito_2.8.2_amd64.deb'), true);
  assert.equal(isArtifact('waincognito-2.8.2-x86_64.pkg.tar.zst'), true);
  assert.equal(isArtifact('Whatsapp Incognito_2.8.2_amd64.AppImage'), true);
  assert.equal(isArtifact('latest.yml'), false);
  assert.equal(isArtifact('README.md'), false);
});

test('collects nested artifacts from both shells', (t) => {
  const root = fixture(t);
  const electron = join(root, 'release');
  const tauri = join(root, 'bundle');
  touch(join(electron, 'a.deb'));
  touch(join(tauri, 'deb', 'b.deb'));
  touch(join(tauri, 'rpm', 'c.rpm'));
  touch(join(tauri, 'appimage', 'd.AppImage'));
  touch(join(tauri, 'deb', 'ignore.txt'));

  const out = join(root, 'all');
  const result = collect({
    out,
    sources: [
      { kind: 'electron', dir: electron },
      { kind: 'tauri', dir: tauri },
    ],
  });
  assert.deepEqual(result.copied.sort(), ['a.deb', 'b.deb', 'c.rpm', 'd.AppImage'].sort());
  assert.deepEqual(readdirSync(out).sort(), result.copied.sort());
  assert.deepEqual(result.shadowed, []);
});

test('a same-named artifact is resolved by --prefer, not by directory order', (t) => {
  const root = fixture(t);
  const electron = join(root, 'release');
  const tauri = join(root, 'bundle');
  touch(join(electron, 'waincognito_2.8.2_amd64.deb'), 'electron');
  touch(join(tauri, 'deb', 'waincognito_2.8.2_amd64.deb'), 'tauri');

  const preferTauri = collect({
    out: join(root, 'a'),
    prefer: 'tauri',
    sources: [{ kind: 'electron', dir: electron }, { kind: 'tauri', dir: tauri }],
  });
  assert.deepEqual(preferTauri.shadowed, [
    { name: 'waincognito_2.8.2_amd64.deb', kept: 'tauri', dropped: 'electron' },
  ]);

  const preferElectron = collect({
    out: join(root, 'b'),
    prefer: 'electron',
    sources: [{ kind: 'electron', dir: electron }, { kind: 'tauri', dir: tauri }],
  });
  assert.equal(preferElectron.shadowed[0].kept, 'electron');
});

test('missing source directories are tolerated', (t) => {
  const root = fixture(t);
  const result = collect({
    out: join(root, 'all'),
    sources: [
      { kind: 'electron', dir: join(root, 'nope') },
      { kind: 'tauri', dir: join(root, 'also-nope') },
    ],
  });
  assert.deepEqual(result.copied, []);
});

test('dry run reports but writes nothing', (t) => {
  const root = fixture(t);
  touch(join(root, 'release', 'a.deb'));
  const out = join(root, 'all');
  const result = collect({
    out,
    dryRun: true,
    sources: [{ kind: 'electron', dir: join(root, 'release') }],
  });
  assert.deepEqual(result.copied, ['a.deb']);
  assert.equal(result.dryRun, true);
  assert.equal(existsSync(out), false);
});
