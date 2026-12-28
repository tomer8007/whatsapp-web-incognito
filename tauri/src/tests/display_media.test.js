'use strict';
// WebKitGTK has no navigator.mediaDevices.getDisplayMedia. The polyfill asks the
// Rust capture backend for raw RGBA frames, paints them into a canvas and hands
// the page canvas.captureStream(). These tests pin the host contract it depends
// on: fps clamping, format/frame handling, stop-once semantics and error mapping.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'injection', 'display_media.js'),
  'utf8'
);

function FakeDOMException(message, name) {
  Error.call(this);
  this.message = message == null ? '' : String(message);
  this.name = name || 'Error';
}
FakeDOMException.prototype = Object.create(Error.prototype);
FakeDOMException.prototype.constructor = FakeDOMException;

function FakeImageData(data, width, height) {
  this.data = data;
  this.width = width;
  this.height = height;
}

function makeCanvas(record, options) {
  const context2d = {
    putImageData(image) {
      record.put.push(image);
    },
    createImageData(width, height) {
      return new FakeImageData(new Uint8ClampedArray(width * height * 4), width, height);
    },
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext(kind) {
      return kind === '2d' ? context2d : null;
    },
    captureStream(fps) {
      record.streamFps.push(fps);
      if (options.noVideoTrack) return { getVideoTracks: () => [] };
      const track = {
        endedHandlers: [],
        stopCalls: 0,
        addEventListener(name, fn) {
          if (name === 'ended') this.endedHandlers.push(fn);
        },
        stop() {
          this.stopCalls += 1;
          // A real MediaStreamTrack also emits 'ended' when its source ends.
          this.endedHandlers.forEach((fn) => fn());
        },
      };
      record.track = track;
      return { getVideoTracks: () => [track] };
    },
  };
  record.canvas = canvas;
  return canvas;
}

function run(options) {
  options = options || {};
  const record = {
    start: [],
    stop: [],
    put: [],
    streamFps: [],
    created: [],
    sessions: [],
    canvas: null,
    track: null,
  };
  let nextId = 0;

  const internal = {
    captureStart(args) {
      record.start.push(args);
      if (options.captureStart) return options.captureStart(args);
      const session = {
        id: 'capture-' + (++nextId),
        width: 32,
        height: 16,
        fps: args.fps,
        onFrame: null,
      };
      record.sessions.push(session);
      return Promise.resolve(session);
    },
    captureStop(args) {
      record.stop.push(args);
      return Promise.resolve();
    },
  };

  const navigator = {};
  if (!options.withoutMediaDevices) navigator.mediaDevices = {};
  if (options.nativeGetDisplayMedia) {
    navigator.mediaDevices.getDisplayMedia = options.nativeGetDisplayMedia;
  }

  const document = {
    createElement(tag) {
      record.created.push(tag);
      return makeCanvas(record, options);
    },
  };

  const window = { navigator };
  if (!options.withoutInternal) window.__WAI_INTERNAL__ = internal;

  const context = {
    window,
    navigator,
    document,
    DOMException: FakeDOMException,
    ImageData: FakeImageData,
    Promise,
    Object,
    Array,
    Math,
    Number,
    String,
    Error,
    JSON,
    isNaN,
    isFinite,
  };
  vm.createContext(context);
  vm.runInContext(SRC, context);
  return { window, navigator, record, context };
}

async function startedFps(constraints) {
  const { navigator, record } = run();
  await navigator.mediaDevices.getDisplayMedia(constraints);
  return record.start[0].fps;
}

test('leaves a native getDisplayMedia untouched', () => {
  const native = function getDisplayMedia() {};
  const { navigator } = run({ nativeGetDisplayMedia: native });
  assert.strictEqual(navigator.mediaDevices.getDisplayMedia, native);
});

test('installs when getDisplayMedia is missing and stays idempotent', () => {
  const { window, navigator, context } = run();
  const installed = navigator.mediaDevices.getDisplayMedia;
  assert.strictEqual(typeof installed, 'function');
  assert.strictEqual(window.__WAI_DISPLAY_MEDIA_PATCHED__, true);

  vm.runInContext(SRC, context);
  assert.strictEqual(navigator.mediaDevices.getDisplayMedia, installed);
});

test('creates navigator.mediaDevices when the platform omits it', () => {
  const { navigator } = run({ withoutMediaDevices: true });
  assert.strictEqual(typeof navigator.mediaDevices.getDisplayMedia, 'function');
});

test('captureStart receives the ideal frame rate clamped to 30', async () => {
  assert.strictEqual(
    await startedFps({ video: { frameRate: { ideal: 60, max: 24 } } }),
    30
  );
});

test('captureStart falls back to max and clamps to 1', async () => {
  assert.strictEqual(await startedFps({ video: { frameRate: { max: 0.5 } } }), 1);
});

test('captureStart defaults to 10 fps and floors fractional rates', async () => {
  assert.strictEqual(await startedFps(), 10);
  assert.strictEqual(await startedFps({ video: { frameRate: { ideal: 12.9 } } }), 12);
});

test('format messages resize the canvas and RGBA frames become ImageData', async () => {
  const { navigator, record } = run();
  await navigator.mediaDevices.getDisplayMedia({});
  const session = record.sessions[0];

  session.onFrame({ type: 'format', width: 4, height: 3, fps: 10 });
  assert.strictEqual(record.canvas.width, 4);
  assert.strictEqual(record.canvas.height, 3);

  const rgba = Uint8Array.from({ length: 48 }, (_, i) => i);
  session.onFrame(rgba.buffer);

  assert.strictEqual(record.created[0], 'canvas');
  assert.deepStrictEqual(record.streamFps, [10]);
  assert.strictEqual(record.put.length, 1);
  const image = record.put[0];
  assert.strictEqual(image.width, 4);
  assert.strictEqual(image.height, 3);
  assert.deepStrictEqual(Array.from(image.data), Array.from(rgba));
});

test('track.stop() calls captureStop exactly once even when called twice', async () => {
  const { navigator, record } = run();
  await navigator.mediaDevices.getDisplayMedia({});
  const track = record.track;

  track.stop();
  track.stop();

  assert.strictEqual(record.stop.length, 1);
  assert.strictEqual(record.stop[0].id, 'capture-1');
});

test("track 'ended' calls captureStop", async () => {
  const { navigator, record } = run();
  await navigator.mediaDevices.getDisplayMedia({});
  assert.strictEqual(record.track.endedHandlers.length, 1);

  record.track.endedHandlers[0]();

  assert.strictEqual(record.stop.length, 1);
  assert.strictEqual(record.stop[0].id, 'capture-1');
});

test('permission and cancellation failures map to NotAllowedError', async () => {
  const failures = [
    Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }),
    Object.assign(new Error('user cancelled'), { code: 'cancelled' }),
    { code: 'permission_denied', message: 'denied by policy' },
  ];

  for (const failure of failures) {
    const { navigator } = run({ captureStart: () => Promise.reject(failure) });
    await assert.rejects(navigator.mediaDevices.getDisplayMedia({}), (err) => {
      assert.strictEqual(err.name, 'NotAllowedError');
      return true;
    });
  }
});

test('other capture failures map to NotReadableError', async () => {
  const rejected = run({
    captureStart: () => Promise.reject(new Error('backend exploded')),
  });
  await assert.rejects(
    rejected.navigator.mediaDevices.getDisplayMedia({}),
    { name: 'NotReadableError' }
  );

  const thrown = run({
    captureStart: () => {
      throw new Error('sync failure');
    },
  });
  await assert.rejects(
    thrown.navigator.mediaDevices.getDisplayMedia({}),
    { name: 'NotReadableError' }
  );
});

test('missing __WAI_INTERNAL__ rejects with NotReadableError instead of throwing', async () => {
  const { navigator } = run({ withoutInternal: true });
  let pending;
  assert.doesNotThrow(() => {
    pending = navigator.mediaDevices.getDisplayMedia({});
  });
  assert.strictEqual(typeof pending.then, 'function');
  await assert.rejects(pending, { name: 'NotReadableError' });
});

test('rejects and stops the capture when the canvas stream has no video track', async () => {
  const { navigator, record } = run({ noVideoTrack: true });
  await assert.rejects(
    navigator.mediaDevices.getDisplayMedia({}),
    { name: 'NotReadableError' }
  );
  assert.deepStrictEqual(record.stop.map((call) => call.id), ['capture-1']);
});
