import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const scriptPath = fileURLToPath(new URL('./update-arch-repo.mjs', import.meta.url));

test('updates the Arch repository when a package is present', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wai-arch-repo-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const artifacts = join(root, 'artifacts');
  const out = join(root, 'out');
  mkdirSync(artifacts);
  writeFileSync(join(artifacts, 'waincognito-2.7.1-x86_64.pkg.tar.zst'), 'fixture');

  const result = spawnSync(process.execPath, [
    scriptPath,
    `--artifacts=${artifacts}`,
    `--out=${out}`,
  ], {
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      ARCH_GPG_KEY_ID: '',
      ARCH_GPG_PRIVATE_KEY: '',
      APT_GPG_KEY_ID: '',
      APT_GPG_PRIVATE_KEY: '',
    },
  });

  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Arch repository generation complete/);
  assert.equal(existsSync(join(out, 'x86_64', 'waincognito.db.tar.gz')), true);
});
