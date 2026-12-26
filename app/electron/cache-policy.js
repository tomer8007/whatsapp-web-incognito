'use strict';
// Zero-perf-impact disk cache policy for the persistent WhatsApp session.
//
// Chromium sizes the HTTP disk cache (`Partitions/wai/Cache`) and V8 bytecode cache
// (`Partitions/wai/Code Cache`) dynamically based on free disk space. With an unconstrained
// partition, HTTP cache grows near ~1 GB of old media thumbnails and `Code Cache` keeps
// hundreds of megabytes of dead JS/WASM entries from superseded WhatsApp Web deploys.
//
// Design goals:
//   - Preserve hot working sets (256 MiB HTTP cache; 350 MiB Code Cache high-watermark) so
//     cold-start latency and runtime speed stay unchanged on 99% of launches.
//   - Never touch IndexedDB, Cookies, or Service Worker storage (login, Signal keys, and
//     WhatsApp Web's asset pipeline stay intact).
//   - Keep this module free of Electron imports so it is directly unit-testable under
//     `node --test`.

const fs = require('node:fs');
const path = require('node:path');

const MIB = 1024 * 1024;
const HTTP_CACHE_MAX_BYTES = 256 * MIB;
const CODE_CACHE_PRUNE_BYTES = 350 * MIB;
const CODE_CACHE_CHECK_DELAY_MS = 15000;

/**
 * Parse a positive megabyte override from env, falling back to `defaultBytes`.
 * Floors small/nonsensical values below `minMb` back to the default so a typo
 * cannot silently disable caching and tank performance.
 */
function resolveCacheLimitBytes(envValue, defaultBytes, minMb) {
  if (envValue === undefined || envValue === null || String(envValue).trim() === '') {
    return defaultBytes;
  }
  const mb = Number(envValue);
  if (!Number.isFinite(mb) || mb < minMb) return defaultBytes;
  return Math.floor(mb * MIB);
}

/** Return the `--disk-cache-size` value (bytes as string) for Chromium. */
function getDiskCacheSizeSwitchValue(env = process.env) {
  const bytes = resolveCacheLimitBytes(env && env.WAI_DISK_CACHE_MB, HTTP_CACHE_MAX_BYTES, 16);
  return String(bytes);
}

/** Return the high-watermark threshold (bytes) above which `Code Cache` is pruned. */
function getCodeCachePruneBytes(env = process.env) {
  return resolveCacheLimitBytes(env && env.WAI_CODE_CACHE_PRUNE_MB, CODE_CACHE_PRUNE_BYTES, 32);
}

/** Resolve Electron's on-disk directory for a `persist:<name>` partition. */
function partitionDir(userDataDir, partition = 'persist:wai') {
  const name = String(partition || 'wai').replace(/^persist:/, '');
  return path.join(String(userDataDir), 'Partitions', name);
}

/**
 * Sum regular file sizes under `dirPath` asynchronously without following symlinks.
 * Missing or unreadable paths return 0 instead of throwing.
 */
async function measureDirBytes(dirPath, fsPromises = fs.promises) {
  if (!dirPath) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fsPromises.readdir(current, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      if (!entry || entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const st = await fsPromises.stat(full);
          if (st && typeof st.size === 'number') total += st.size;
        } catch (_) {
          // Ignore files evicted concurrently by Chromium's SimpleCache backend.
        }
      }
    }
  }
  return total;
}

/**
 * Clear V8 `Code Cache` only when it exceeds the high-watermark threshold, so active
 * bytecode stays warm across normal restarts and only multi-version bloat is pruned.
 */
async function pruneCodeCacheIfNeeded(opts) {
  const {
    userDataDir,
    partition = 'persist:wai',
    ses,
    thresholdBytes = getCodeCachePruneBytes(),
    measureFn = measureDirBytes,
    log = () => {},
    debug = () => {},
  } = opts || {};

  if (!userDataDir || !ses || typeof ses.clearCodeCaches !== 'function') {
    return { checked: false, bytes: 0, thresholdBytes, cleared: false };
  }

  const codeCacheDir = path.join(partitionDir(userDataDir, partition), 'Code Cache');
  let bytes = 0;
  try {
    bytes = await measureFn(codeCacheDir);
  } catch (e) {
    debug('code cache measure failed:', (e && e.message) || e);
    return { checked: false, bytes: 0, thresholdBytes, cleared: false };
  }

  if (bytes <= thresholdBytes) {
    debug(`code cache ${(bytes / MIB).toFixed(1)} MiB <= ${(thresholdBytes / MIB).toFixed(0)} MiB limit; keeping warm`);
    return { checked: true, bytes, thresholdBytes, cleared: false };
  }

  try {
    await ses.clearCodeCaches({});
    log(`pruned stale Code Cache (${(bytes / MIB).toFixed(1)} MiB > ${(thresholdBytes / MIB).toFixed(0)} MiB limit)`);
    return { checked: true, bytes, thresholdBytes, cleared: true };
  } catch (e) {
    debug('clearCodeCaches failed:', (e && e.message) || e);
    return { checked: true, bytes, thresholdBytes, cleared: false };
  }
}

/**
 * Clear Chromium HTTP cache and V8 Code Cache for `ses`.
 * Never touches IndexedDB, Cookies, Local Storage, or Service Worker data.
 */
async function clearRuntimeCaches(ses) {
  if (!ses) return { clearedHttp: false, clearedCode: false };
  const tasks = [];
  let clearedHttp = false;
  let clearedCode = false;

  if (typeof ses.clearCache === 'function') {
    tasks.push(Promise.resolve(ses.clearCache()).then(() => { clearedHttp = true; }));
  }
  if (typeof ses.clearCodeCaches === 'function') {
    tasks.push(Promise.resolve(ses.clearCodeCaches({})).then(() => { clearedCode = true; }));
  }
  await Promise.all(tasks);
  return { clearedHttp, clearedCode };
}

module.exports = {
  HTTP_CACHE_MAX_BYTES,
  CODE_CACHE_PRUNE_BYTES,
  CODE_CACHE_CHECK_DELAY_MS,
  resolveCacheLimitBytes,
  getDiskCacheSizeSwitchValue,
  getCodeCachePruneBytes,
  partitionDir,
  measureDirBytes,
  pruneCodeCacheIfNeeded,
  clearRuntimeCaches,
};
