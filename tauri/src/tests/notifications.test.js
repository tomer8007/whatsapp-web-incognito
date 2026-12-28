'use strict';
// The Tauri notification adaptation must not fight the notification plugin's own
// window.Notification implementation. This pins the one behaviour it owns (the
// service-worker relay) and the no-override rule.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'injection', 'notifications.js'),
  'utf8'
);

function run(overrides) {
  const sent = [];
  function ServiceWorkerRegistration() {}
  ServiceWorkerRegistration.prototype.showNotification = function () {
    throw new Error('native showNotification should have been replaced');
  };
  const NativeNotification = function () {};
  NativeNotification.permission = 'granted';
  const window = Object.assign(
    {
      __WAI_IPC__: { sendNotification: (data) => sent.push(data) },
      Notification: NativeNotification,
      ServiceWorkerRegistration,
      EventTarget,
    },
    overrides || {}
  );
  // Controllable clock so the five-second tag window can be tested.
  const clock = { now: 1000 };
  const context = {
    window,
    ServiceWorkerRegistration,
    EventTarget,
    Promise,
    Object,
    Date: { now: () => clock.now },
  };
  vm.createContext(context);
  vm.runInContext(SRC, context);
  return { window, sent, ServiceWorkerRegistration, NativeNotification, clock };
}

test('does not override the plugin-provided window.Notification', () => {
  const { window, NativeNotification } = run();
  assert.strictEqual(window.Notification, NativeNotification);
  assert.strictEqual(window.Notification.permission, 'granted');
});

test('service-worker notifications are relayed through __WAI_IPC__', async () => {
  const { sent, ServiceWorkerRegistration } = run();
  await ServiceWorkerRegistration.prototype.showNotification('hello', {
    body: 'world',
    tag: 'chat-1',
    silent: true,
  });
  // Objects created in the vm realm have a different prototype, so compare values.
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sent)), [
    { title: 'hello', body: 'world', iconUrl: '', silent: true, tag: 'chat-1' },
  ]);
});

test('a repeated tag within five seconds is one notification', async () => {
  const { sent, ServiceWorkerRegistration, clock } = run();
  await ServiceWorkerRegistration.prototype.showNotification('a', { tag: 'chat-1' });
  clock.now += 1000;
  await ServiceWorkerRegistration.prototype.showNotification('b', { tag: 'chat-1' });
  assert.strictEqual(sent.length, 1, 'same tag inside the window must be suppressed');

  clock.now += 5000;
  await ServiceWorkerRegistration.prototype.showNotification('c', { tag: 'chat-1' });
  assert.strictEqual(sent.length, 2, 'the tag is allowed again after the window');

  await ServiceWorkerRegistration.prototype.showNotification('d', { tag: 'chat-2' });
  assert.strictEqual(sent.length, 3, 'a different tag is a different notification');

  // Untagged notifications are never suppressed.
  await ServiceWorkerRegistration.prototype.showNotification('e');
  await ServiceWorkerRegistration.prototype.showNotification('f');
  assert.strictEqual(sent.length, 5);
});

test('is idempotent', () => {
  const { window, ServiceWorkerRegistration } = run();
  const patched = ServiceWorkerRegistration.prototype.showNotification;
  window.__WAI_NOTIF_PATCHED__ = true;
  // A second evaluation in the same realm returns early.
  const context = {
    window,
    ServiceWorkerRegistration,
    EventTarget,
    Promise,
    Object,
  };
  vm.createContext(context);
  vm.runInContext(SRC, context);
  assert.strictEqual(ServiceWorkerRegistration.prototype.showNotification, patched);
});

test('installs a relay only when Notification is entirely absent', () => {
  const { window } = run({ Notification: undefined });
  assert.strictEqual(typeof window.Notification, 'function');
  assert.strictEqual(window.Notification.permission, 'granted');
  assert.strictEqual(typeof window.Notification.requestPermission, 'function');
});
