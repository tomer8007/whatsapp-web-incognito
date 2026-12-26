'use strict';
// The bridge is the only page-world API surface. This test pins it to the exact
// method list preload.js exposes, so adding a convenience method to the Tauri bridge
// without deciding it is part of C2 fails here.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs
  .readFileSync(path.join(__dirname, '..', 'injection', 'bridge.js'), 'utf8')
  .replace('__WAI_NONCE__', JSON.stringify('nonce-123'));

const EXPECTED_SURFACE = [
  'booted', 'hookArmed', 'setPrefs', 'resetPrefs', 'getWhitelist', 'setWhitelistRule',
  'getNotes', 'setNote', 'deleteNote', 'clearNotes', 'exportEphemeralChat',
  'reportFailure', 'log', 'sendNotification',
];

function run(overrides) {
  const calls = [];
  const location = { href: 'https://web.whatsapp.com/' };
  const navigator = { userAgent: 'test-ua' };
  const window = Object.assign(
    {
      location,
      navigator,
      setTimeout,
      clearTimeout,
      __TAURI_INTERNALS__: {
        invoke(cmd, args) {
          calls.push({ cmd, args });
          return Promise.resolve({ ok: true });
        },
      },
    },
    overrides || {}
  );
  const context = {
    window,
    location,
    navigator,
    setTimeout,
    clearTimeout,
    Promise,
    Object,
    Array,
    Date,
    JSON,
    String,
    Error,
  };
  vm.createContext(context);
  vm.runInContext(SRC, context);
  return { window, calls };
}

test('surface is exactly the preload method list', () => {
  const { window } = run();
  assert.deepStrictEqual(Object.keys(window.__WAI_IPC__).sort(), EXPECTED_SURFACE.slice().sort());
});

test('bridge does not re-export Tauri internals', () => {
  const { window } = run();
  assert.strictEqual(window.invoke, undefined);
  assert.strictEqual(window.__TAURI_INTERNALS__.invoke instanceof Function, true);
});

test('every command carries the session nonce', async () => {
  const { window, calls } = run();
  await window.__WAI_IPC__.setPrefs({ readConfirmationsHook: false });
  assert.strictEqual(calls[0].cmd, 'set_prefs');
  assert.strictEqual(calls[0].args.nonce, 'nonce-123');
  assert.deepStrictEqual(calls[0].args.patch, { readConfirmationsHook: false });
});

test('calls made before Tauri IPC exists are queued, not lost', async () => {
  const { window, calls } = run({ __TAURI_INTERNALS__: undefined });
  const pending = window.__WAI_IPC__.setPrefs({ a: 1 });
  await new Promise((r) => setTimeout(r, 5));
  window.__TAURI_INTERNALS__ = {
    invoke(cmd, args) {
      calls.push({ cmd, args });
      return Promise.resolve({ queued: true });
    },
  };
  const result = await pending;
  assert.deepStrictEqual(result, { queued: true });
  assert.strictEqual(calls[0].args.nonce, 'nonce-123');
});

test('internal capture surface is separate from __WAI_IPC__', async () => {
  let channelId = 0;
  const handlers = {};
  const calls = [];
  const { window } = run({
    __TAURI_INTERNALS__: {
      invoke(cmd, args) {
        calls.push({ cmd, args });
        if (cmd === 'capture_start') return Promise.resolve({ id: 7, width: 640, height: 480, fps: 10 });
        return Promise.resolve();
      },
      transformCallback(handler) {
        channelId += 1;
        handlers[channelId] = handler;
        return channelId;
      },
    },
  });
  assert.deepStrictEqual(Object.keys(window.__WAI_INTERNAL__).sort(), ['captureStart', 'captureStop']);
  const session = await window.__WAI_INTERNAL__.captureStart({ fps: 10 });
  assert.strictEqual(session.id, 7);
  assert.strictEqual(calls[0].cmd, 'capture_start');
  assert.strictEqual(calls[0].args.nonce, 'nonce-123');
  assert.strictEqual(calls[0].args.onFrame.toJSON(), '__CHANNEL__:1');

  const seen = [];
  session.onFrame = (msg) => seen.push(msg);
  handlers[1]('frame-a');
  assert.deepStrictEqual(seen, ['frame-a']);

  await window.__WAI_INTERNAL__.captureStop({ id: 7 });
  assert.strictEqual(calls[1].cmd, 'capture_stop');
  assert.strictEqual(calls[1].args.id, 7);
});

test('host events reach the shim, unknown events do nothing', () => {
  const seen = [];
  const { window } = run({
    __WAI__: {
      setPrefs: (v) => seen.push(['prefs', v]),
      setWhitelist: (v) => seen.push(['whitelist', v]),
      setNotes: (v) => seen.push(['notes', v]),
      openOptions: (v) => seen.push(['open-options', v]),
    },
  });
  window.__WAI_HOST_EVENT__('prefs', { a: 1 });
  window.__WAI_HOST_EVENT__('whitelist', { b: 2 });
  window.__WAI_HOST_EVENT__('notes', { c: 3 });
  window.__WAI_HOST_EVENT__('open-options', { focus: 'pin' });
  window.__WAI_HOST_EVENT__('nope', {});
  assert.deepStrictEqual(seen, [
    ['prefs', { a: 1 }],
    ['whitelist', { b: 2 }],
    ['notes', { c: 3 }],
    ['open-options', { focus: 'pin' }],
  ]);
});

test('booted snapshot uses the page clock and current location', async () => {
  const { window, calls } = run();
  window.__WAI_IPC__.booted({ href: 'https://web.whatsapp.com/x', userAgent: 'ua', version: '1' });
  await Promise.resolve();
  assert.strictEqual(calls[0].cmd, 'page_state');
  assert.strictEqual(calls[0].args.snapshot.event, 'booted');
  assert.strictEqual(calls[0].args.snapshot.href, 'https://web.whatsapp.com/x');
  assert.strictEqual(typeof calls[0].args.snapshot.injectedAt, 'number');
});
