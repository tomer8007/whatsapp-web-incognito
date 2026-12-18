// Tests for shared/settings_renderer.js - the panel used by BOTH the extension
// popup and the in-page settings modal (and therefore the Tauri shell).
//
// The repo has no DOM library, so this file drives the renderer with a small
// fake DOM that implements exactly the surface it uses: createElement,
// appendChild/removeChild, attributes, className/classList, textContent,
// event listeners and the delegated click/input/keydown handling
// (including `target.closest('[data-wai-action]')`).
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

// ---------------------------------------------------------------- fake DOM

class FakeClassList {
  constructor() {
    this.set = new Set();
  }
  add(...names) {
    names.forEach((n) => this.set.add(n));
  }
  remove(...names) {
    names.forEach((n) => this.set.delete(n));
  }
  toggle(name, force) {
    const want = force === undefined ? !this.set.has(name) : Boolean(force);
    if (want) this.set.add(name);
    else this.set.delete(name);
    return want;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = {};
    this.classList = new FakeClassList();
    this.className = '';
    this.style = {};
    this._text = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.maxLength = 0;
    this.placeholder = '';
    this.focused = false;
    this.type = '';
  }
  get textContent() {
    return this._text;
  }
  set textContent(value) {
    this._text = String(value);
    // The renderer clears a container with `container.textContent = ''`.
    if (this._text === '') this.children = [];
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name]
      : null;
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners[type] || [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  dispatch(type, event) {
    const ev = event || {};
    if (!ev.target) ev.target = this;
    // Real DOM events bubble; the renderer delegates everything to the root.
    for (let n = this; n; n = n.parentNode) {
      for (const fn of (n.listeners[type] || []).slice()) fn(ev);
    }
  }
  contains(el) {
    for (let n = el; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  closest(selector) {
    const m = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (!m) return null;
    for (let n = this; n; n = n.parentNode) {
      const value = n.getAttribute(m[1]);
      if (value !== null && (m[2] === undefined || value === m[2])) return n;
    }
    return null;
  }
  focus() {
    this.focused = true;
  }
  scrollIntoView() {}
}

global.document = { createElement: (tag) => new FakeElement(tag) };

const schema = require('./settings_schema.js');
const { mount } = require('./settings_renderer.js');

// ---------------------------------------------------------------- helpers

function findAll(node, predicate) {
  const out = [];
  (function walk(n) {
    if (predicate(n)) out.push(n);
    (n.children || []).forEach(walk);
  })(node);
  return out;
}

function byClass(node, className) {
  return findAll(node, (n) => String(n.className).split(/\s+/).includes(className));
}

function rowFor(panel, key) {
  return findAll(panel, (n) => n.getAttribute('data-wai-row') === key)[0];
}

function click(node) {
  node.dispatch('click', { target: node });
}

function fresh(prefs, config) {
  const container = new FakeElement('div');
  const changes = [];
  const resets = [];
  const renderer = mount(container, {
    prefs: prefs || {},
    scope: 'shared',
    schema,
    ...config,
    onChange: (patch, prefs) => changes.push([patch, prefs]),
    onReset: () => resets.push(true),
  });
  return { container, panel: renderer.element, renderer, changes, resets };
}

// ---------------------------------------------------------------- tests

test('mount requires a container and a schema', () => {
  assert.throws(() => mount(null, { schema }), /container/);
  assert.throws(() => mount(new FakeElement('div'), {}), /WAISettingsSchema/);
});

test('renders a setting row for the shared specs', () => {
  const { panel } = fresh();
  for (const key of ['readConfirmationsHook', 'safetyDelay', 'privacyScreenLockPIN']) {
    assert.ok(rowFor(panel, key), `missing row for ${key}`);
  }
  // Every rendered row belongs to the shared scope.
  const sharedKeys = schema.specsFor('shared').map((s) => s.key);
  for (const row of findAll(panel, (n) => n.getAttribute('data-wai-row') !== null)) {
    const key = row.getAttribute('data-wai-row');
    assert.ok(sharedKeys.includes(key), `${key} is not a shared-scope setting`);
  }
});

test('clicking a boolean row toggles it and calls onChange with the patch', () => {
  const { panel, changes } = fresh();
  const row = rowFor(panel, 'readConfirmationsHook');
  click(row);

  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0][0], { readConfirmationsHook: false });
  assert.equal(changes[0][1].readConfirmationsHook, false);
});

test('clicking a choice pill calls onChange with a numeric value', () => {
  const { panel, changes } = fresh();
  const pill = findAll(
    rowFor(panel, 'safetyDelay'),
    (n) => n.getAttribute('data-wai-action') === 'choice'
  )[0];
  assert.ok(pill, 'no choice pill rendered');
  click(pill);

  assert.equal(changes.length, 1);
  const [patch] = changes[0];
  assert.equal(typeof patch.safetyDelay, 'number');
  assert.equal(patch.safetyDelay, Number(pill.getAttribute('data-wai-value')));
});

test('update() coerces in-scope values and ignores out-of-scope or invalid ones', () => {
  const { renderer } = fresh();
  renderer.update({ readConfirmationsHook: false, safetyDelay: 5 });
  assert.equal(renderer.getPrefs().readConfirmationsHook, false);
  assert.equal(renderer.getPrefs().safetyDelay, 5);

  // Shell-scope keys never reach the shared panel.
  const before = renderer.getPrefs();
  renderer.update({ autostart: true });
  assert.equal(renderer.getPrefs().autostart, undefined);

  // Out of range keeps the current value, and a non-number is rejected.
  renderer.update({ safetyDelay: 999 });
  assert.equal(renderer.getPrefs().safetyDelay, before.safetyDelay);
  renderer.update({ readConfirmationsHook: 'not-a-bool' });
  assert.equal(renderer.getPrefs().readConfirmationsHook, before.readConfirmationsHook);

  // Non-object input is ignored.
  renderer.update(null);
  assert.deepEqual(renderer.getPrefs(), before);
});

test('status renders text and action, and the action button calls it', () => {
  let acted = 0;
  const { panel } = fresh(
    {},
    { status: { text: 'WhatsApp Web is not open', tone: 'warn', actionLabel: 'Open', onAction: () => { acted += 1; } } }
  );
  const text = byClass(panel, 'wai-status-text')[0];
  assert.equal(text.textContent, 'WhatsApp Web is not open');
  click(byClass(panel, 'wai-status-action')[0]);
  assert.equal(acted, 1);
});

test('reset needs a second click to confirm, then calls onReset', () => {
  const { panel, resets } = fresh();
  const reset = findAll(panel, (n) => n.getAttribute('data-wai-action') === 'reset')[0];
  click(reset);
  assert.equal(resets.length, 0);
  assert.match(reset.textContent, /Click again/);
  click(reset);
  assert.equal(resets.length, 1);
});

test('a PIN is hashed before it crosses onChange', async () => {
  const { panel, changes } = fresh();
  const input = findAll(panel, (n) => n.getAttribute('data-wai-pin-input') === 'privacyScreenLockPIN')[0];
  assert.ok(input, 'no PIN input rendered');
  input.value = '1234';
  click(findAll(panel, (n) => n.getAttribute('data-wai-action') === 'save-pin')[0]);

  // sha256Hex resolves on the microtask queue.
  for (let i = 0; i < 10 && changes.length === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(changes.length, 1);
  const hash = changes[0][0].privacyScreenLockPIN;
  assert.match(hash, /^[0-9a-f]{64}$/, `expected a sha256 hex hash, got ${hash}`);
});

test('destroy removes the panel and makes later updates no-ops', () => {
  const { container, panel, renderer } = fresh();
  assert.equal(container.children[0], panel);
  renderer.destroy();
  assert.equal(container.children.length, 0);
  renderer.update({ readConfirmationsHook: false });
  // No throw, and the destroyed instance keeps its last state.
  assert.equal(renderer.getPrefs().readConfirmationsHook, schema.defaults('shared').readConfirmationsHook);
});
