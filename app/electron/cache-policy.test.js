'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  HTTP_CACHE_MAX_BYTES,
  CODE_CACHE_PRUNE_BYTES,
  getDiskCacheSizeSwitchValue,
  getCodeCachePruneBytes,
  partitionDir,
  measureDirBytes,
  pruneCodeCacheIfNeeded,
  clearRuntimeCaches,
} = require('./cache-policy.js');

test('disk-cache-size defaults to 256 MiB and guards invalid env overrides', () => {
  assert.strictEqual(getDiskCacheSizeSwitchValue({}), String(HTTP_CACHE_MAX_BYTES));
  assert.strictEqual(getDiskCacheSizeSwitchValue({ WAI_DISK_CACHE_MB: '512' }), String(512 * 1024 * 1024));
  // Below 16 MiB floor or invalid falls back to default so caching is never accidentally disabled.
  assert.strictEqual(getDiskCacheSizeSwitchValue({ WAI_DISK_CACHE_MB: '0' }), String(HTTP_CACHE_MAX_BYTES));
  assert.strictEqual(getDiskCacheSizeSwitchValue({ WAI_DISK_CACHE_MB: '4' }), String(HTTP_CACHE_MAX_BYTES));
  assert.strictEqual(getDiskCacheSizeSwitchValue({ WAI_DISK_CACHE_MB: 'nope' }), String(HTTP_CACHE_MAX_BYTES));
});

test('code cache prune threshold defaults to 350 MiB and guards invalid env overrides', () => {
  assert.strictEqual(getCodeCachePruneBytes({}), CODE_CACHE_PRUNE_BYTES);
  assert.strictEqual(getCodeCachePruneBytes({ WAI_CODE_CACHE_PRUNE_MB: '400' }), 400 * 1024 * 1024);
  assert.strictEqual(getCodeCachePruneBytes({ WAI_CODE_CACHE_PRUNE_MB: '8' }), CODE_CACHE_PRUNE_BYTES);
});

test('partitionDir strips persist: prefix consistently with Electron', () => {
  assert.strictEqual(
    partitionDir('/tmp/userData', 'persist:wai'),
    path.join('/tmp/userData', 'Partitions', 'wai'),
  );
  assert.strictEqual(
    partitionDir('/tmp/userData', 'wai'),
    path.join('/tmp/userData', 'Partitions', 'wai'),
  );
});

test('measureDirBytes sums nested files, skips symlinks, and returns 0 when missing', async () => {
  assert.strictEqual(await measureDirBytes('/nonexistent/path/that/does/not/exist'), 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wai-cache-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'js'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'wasm'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'js', 'a.bin'), Buffer.alloc(1200));
    fs.writeFileSync(path.join(tmp, 'wasm', 'b.bin'), Buffer.alloc(3400));
    // Symlinks must be skipped so we never double-count or escape the directory.
    try {
      fs.symlinkSync(path.join(tmp, 'js', 'a.bin'), path.join(tmp, 'link.bin'));
    } catch (_) { /* ignore on platforms restricting symlinks */ }

    const total = await measureDirBytes(tmp);
    assert.strictEqual(total, 4600);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pruneCodeCacheIfNeeded keeps warm Code Cache below threshold', async () => {
  let cleared = 0;
  const ses = { clearCodeCaches: async () => { cleared += 1; } };
  const result = await pruneCodeCacheIfNeeded({
    userDataDir: '/tmp/userData',
    ses,
    thresholdBytes: 350 * 1024 * 1024,
    measureFn: async (dir) => {
      assert.strictEqual(dir, path.join('/tmp/userData', 'Partitions', 'wai', 'Code Cache'));
      return 180 * 1024 * 1024;
    },
  });

  assert.strictEqual(result.checked, true);
  assert.strictEqual(result.cleared, false);
  assert.strictEqual(cleared, 0);
});

test('pruneCodeCacheIfNeeded clears Code Cache only when exceeding threshold', async () => {
  const calls = [];
  const logs = [];
  const ses = { clearCodeCaches: async (opts) => { calls.push(opts); } };
  const result = await pruneCodeCacheIfNeeded({
    userDataDir: '/tmp/userData',
    ses,
    thresholdBytes: 350 * 1024 * 1024,
    measureFn: async () => 478 * 1024 * 1024,
    log: (m) => logs.push(m),
  });

  assert.strictEqual(result.checked, true);
  assert.strictEqual(result.cleared, true);
  assert.deepStrictEqual(calls, [{}]);
  assert.strictEqual(logs.length, 1);
  assert.match(logs[0], /478\.0 MiB > 350 MiB/);
});

test('pruneCodeCacheIfNeeded degrades cleanly on measurement or clear failure', async () => {
  const ses = { clearCodeCaches: async () => { throw new Error('mojo closed'); } };
  const failedClear = await pruneCodeCacheIfNeeded({
    userDataDir: '/tmp/userData',
    ses,
    thresholdBytes: 100,
    measureFn: async () => 200,
  });
  assert.strictEqual(failedClear.cleared, false);

  const missingMethod = await pruneCodeCacheIfNeeded({ userDataDir: '/tmp/userData', ses: {} });
  assert.strictEqual(missingMethod.checked, false);
});

test('clearRuntimeCaches clears HTTP and Code Cache without calling clearStorageData', async () => {
  const calls = [];
  const ses = {
    clearCache: async () => { calls.push('clearCache'); },
    clearCodeCaches: async (opts) => { calls.push(['clearCodeCaches', opts]); },
    clearStorageData: async () => { throw new Error('clearStorageData must never be called'); },
  };
  const res = await clearRuntimeCaches(ses);
  assert.deepStrictEqual(res, { clearedHttp: true, clearedCode: true });
  assert.deepStrictEqual(calls, ['clearCache', ['clearCodeCaches', {}]]);
});
