// Tests for popup.js, the extension popup entry point.
//
// popup.js is a browser IIFE, not a module, and the repo has no DOM library, so
// each test runs the file in a vm context whose `document`, `window` and
// `chrome` are small fakes and whose renderer/schema are stubs. That is enough
// to pin the contract the popup actually owns: what it mounts, how it maps the
// WhatsApp tab state to the status row, and that every runtime message it sends
// is one the background understands.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, 'popup.js'), 'utf8');
const OPTIONS = { readConfirmationsHook: true, safetyDelay: 5 };

function createEnv(overrides = {}) {
  const events = {
    mounts: [],
    updates: [],
    destroys: 0,
    sent: [],
    closed: 0,
    tabUpdates: [],
    windowUpdates: [],
    created: [],
  };
  const listeners = { runtime: null, unload: null };
  const tabs = overrides.tabs || [];
  const options = overrides.options || OPTIONS;

  const replyFor = (payload) => {
    if (payload.name === 'getOptions') return options;
    if (payload.name === 'resetOptions') return { ...options, readConfirmationsHook: true };
    // Like the background: only the validated pref patch comes back, never `name`.
    const { name, ...patch } = payload;
    return { ok: true, options: { ...options, ...patch } };
  };

  const document = {
    readyState: 'complete',
    getElementById(id) {
      return id === 'wai-popup-root' ? { id } : null;
    },
    addEventListener(type, fn) {
      listeners['document:' + type] = fn;
    },
  };
  const window = {
    addEventListener(type, fn) {
      if (type === 'unload') listeners.unload = fn;
    },
    close() {
      events.closed += 1;
    },
  };
  const chromeApi = {
    runtime: {
      sendMessage(payload, callback) {
        events.sent.push(payload);
        if (callback) callback(overrides.reply ? overrides.reply(payload) : replyFor(payload));
      },
      onMessage: {
        addListener(fn) {
          listeners.runtime = fn;
        },
        removeListener(fn) {
          if (listeners.runtime === fn) listeners.runtime = null;
        },
      },
    },
    tabs: overrides.noTabs
      ? undefined
      : {
          query(_query, callback) {
            if (overrides.tabsThrow) throw new Error('tabs unavailable');
            callback(tabs);
          },
          update(id, props) {
            events.tabUpdates.push([id, props]);
          },
          create(props) {
            events.created.push(props);
          },
        },
    windows: {
      update(id, props) {
        events.windowUpdates.push([id, props]);
      },
    },
  };
  const renderer = overrides.noRenderer
    ? undefined
    : {
        mount(root, config) {
          events.mounts.push({ root, config });
          return {
            update(prefs) {
              events.updates.push(prefs);
            },
            destroy() {
              events.destroys += 1;
            },
          };
        },
      };
  const schema = {
    defaults(scope) {
      return { scope, ...OPTIONS };
    },
  };
  return { events, listeners, document, window, chromeApi, renderer, schema, tabs };
}

function runPopup(env) {
  vm.runInNewContext(
    SOURCE,
    {
      document: env.document,
      window: env.window,
      chrome: env.chromeApi,
      WAISettingsRenderer: env.renderer,
      WAISettingsSchema: env.schema,
    },
    { filename: 'popup.js' }
  );
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Values created inside the vm context have that realm's prototypes, which
// deepStrictEqual rightly refuses to equate with ours. Compare data, not identity.
const plain = (value) => JSON.parse(JSON.stringify(value));

test('boots the shared-scope panel with the stored prefs', async () => {
  const env = createEnv();
  runPopup(env);
  await tick();

  assert.equal(env.events.mounts.length, 1);
  const { root, config } = env.events.mounts[0];
  assert.equal(root.id, 'wai-popup-root');
  assert.equal(config.scope, 'shared');
  assert.deepEqual(plain(config.prefs), OPTIONS);
  assert.equal(config.title, 'WAIncognito Settings');
});

test('no WhatsApp tab: warning status that opens WhatsApp Web', async () => {
  const env = createEnv();
  runPopup(env);
  await tick();

  const status = env.events.mounts[0].config.status;
  assert.equal(status.tone, 'warn');
  assert.match(status.text, /not open/);
  assert.equal(status.actionLabel, 'Open WhatsApp Web');

  status.onAction();
  assert.deepEqual(plain(env.events.created), [{ url: 'https://web.whatsapp.com/' }]);
  assert.equal(env.events.closed, 1);
});

test('an open WhatsApp tab: ok status that switches to it', async () => {
  const env = createEnv({ tabs: [{ id: 7, windowId: 3, active: true }] });
  runPopup(env);
  await tick();

  const status = env.events.mounts[0].config.status;
  assert.equal(status.tone, 'ok');
  assert.match(status.text, /1 tab/);

  status.onAction();
  assert.deepEqual(plain(env.events.tabUpdates), [[7, { active: true }]]);
  assert.deepEqual(plain(env.events.windowUpdates), [[3, { focused: true }]]);
  assert.equal(env.events.closed, 1);
});

test('a throwing tabs.query degrades to the warn status instead of failing', async () => {
  const env = createEnv({ tabsThrow: true });
  runPopup(env);
  await tick();

  const status = env.events.mounts[0].config.status;
  assert.equal(status.tone, 'warn');
});

test('a null options reply falls back to the schema defaults', async () => {
  const env = createEnv({ reply: () => null });
  runPopup(env);
  await tick();

  assert.equal(env.events.mounts[0].config.prefs.scope, 'shared');
});

test('onChange sends setOptions and applies the reply', async () => {
  const env = createEnv();
  runPopup(env);
  await tick();

  env.events.mounts[0].config.onChange({ readConfirmationsHook: false });
  await tick();

  assert.deepEqual(plain(env.events.sent.at(-1)), {
    name: 'setOptions',
    readConfirmationsHook: false,
  });
  assert.deepEqual(plain(env.events.updates.at(-1)), { ...OPTIONS, readConfirmationsHook: false });
});

test('onReset sends resetOptions and applies the reply', async () => {
  const env = createEnv();
  runPopup(env);
  await tick();

  env.events.mounts[0].config.onReset();
  await tick();

  assert.equal(env.events.sent.at(-1).name, 'resetOptions');
  assert.deepEqual(plain(env.events.updates.at(-1)), { ...OPTIONS, readConfirmationsHook: true });
});

test('runtime pushes update the renderer; unknown messages do nothing', async () => {
  const env = createEnv();
  runPopup(env);
  await tick();

  env.listeners.runtime({ name: 'wai:optionsUpdated', options: { readConfirmationsHook: false } });
  assert.deepEqual(plain(env.events.updates.at(-1)), { readConfirmationsHook: false });

  const before = env.events.updates.length;
  env.listeners.runtime({ name: 'something-else' });
  env.listeners.runtime(null);
  assert.equal(env.events.updates.length, before);
});

test('unload destroys the renderer and removes the runtime listener', async () => {
  const env = createEnv();
  runPopup(env);
  await tick();

  assert.equal(typeof env.listeners.unload, 'function');
  env.listeners.unload();
  assert.equal(env.events.destroys, 1);
  assert.equal(env.listeners.runtime, null);
});

test('a missing renderer leaves the popup inert instead of throwing', async () => {
  const env = createEnv({ noRenderer: true });
  runPopup(env);
  await tick();

  assert.equal(env.events.mounts.length, 0);
  assert.equal(env.events.sent.length, 0);
});
