// Display-capture polyfill for WebKitGTK builds that lack
// navigator.mediaDevices.getDisplayMedia.
//
// The Rust capture backend delivers raw RGBA frames through the internal host
// contract (installed by the Tauri bridge, not by this file):
//
//   window.__WAI_INTERNAL__.captureStart({ fps })
//     -> Promise<{ id, width, height, fps, onFrame }>
//   window.__WAI_INTERNAL__.captureStop({ id })
//     -> Promise<()>
//
// The resolved session's onFrame slot is assigned by this polyfill; the backend
// invokes session.onFrame(msg) with either
//   { type: 'format', width, height, fps }   before the first frame, or
//   an ArrayBuffer of exactly width * height * 4 RGBA bytes.
//
// Frames are painted into a 2d canvas and exposed as canvas.captureStream(fps),
// so the page receives an ordinary MediaStream with one video track.
(function () {
  'use strict';
  if (window.__WAI_DISPLAY_MEDIA_PATCHED__) return;
  window.__WAI_DISPLAY_MEDIA_PATCHED__ = true;

  var mediaDevices = navigator.mediaDevices;
  if (mediaDevices && typeof mediaDevices.getDisplayMedia === 'function') {
    // A native implementation exists (or a newer platform build gained one):
    // never replace it.
    return;
  }
  if (!mediaDevices) {
    mediaDevices = {};
    try {
      Object.defineProperty(navigator, 'mediaDevices', {
        value: mediaDevices,
        configurable: true
      });
    } catch (e) {
      try { navigator.mediaDevices = mediaDevices; } catch (e2) { return; }
    }
  }

  function domError(message, name) {
    try {
      return new DOMException(String(message), name);
    } catch (e) {
      var err = new Error(String(message));
      err.name = name;
      return err;
    }
  }

  // err.code / err.name / err.message are all inspected: Tauri command errors
  // arrive with a string code, browser-style errors with a name, and the Rust
  // side's own text in the message.
  function mapError(err) {
    var message = '';
    var name = '';
    var code = '';
    try {
      if (err && typeof err === 'object') {
        if (err.message != null) message = String(err.message);
        if (err.name != null) name = String(err.name);
        if (err.code != null) code = String(err.code);
      } else if (err != null) {
        message = String(err);
      }
    } catch (e) {}
    var haystack = code + ' ' + name + ' ' + message;
    var text = message || name || code || 'display capture failed';
    if (/notallowed|cancel|permission/i.test(haystack)) {
      return domError(text, 'NotAllowedError');
    }
    return domError(text, 'NotReadableError');
  }

  function clampFps(constraints) {
    var rate = constraints && constraints.video && constraints.video.frameRate;
    var fps = 10;
    if (rate && typeof rate === 'object') {
      if (rate.ideal != null) fps = rate.ideal;
      else if (rate.max != null) fps = rate.max;
    } else if (rate != null) {
      fps = rate;
    }
    fps = Math.floor(Number(fps));
    if (isNaN(fps)) fps = 10;
    if (fps < 1) fps = 1;
    if (fps > 30) fps = 30;
    return fps;
  }

  // ArrayBuffer check that also works across realms (the Rust callback may hand
  // us a buffer created outside this document's realm).
  function isFrame(msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.byteLength !== 'number') {
      return false;
    }
    try {
      return Object.prototype.toString.call(msg) === '[object ArrayBuffer]';
    } catch (e) {
      return false;
    }
  }

  function startSession(session, fps) {
    if (!session || typeof session !== 'object') {
      throw new Error('capture backend returned no session');
    }
    var id = session.id;
    var width = Math.max(1, Math.floor(Number(session.width) || 0));
    var height = Math.max(1, Math.floor(Number(session.height) || 0));

    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx) throw new Error('2d canvas context unavailable');

    var stopped = false;

    function stop() {
      if (stopped) return;
      stopped = true;
      try {
        var internal = window.__WAI_INTERNAL__;
        if (internal && typeof internal.captureStop === 'function') {
          var pending = internal.captureStop({ id: id });
          if (pending && typeof pending.catch === 'function') pending.catch(function () {});
        }
      } catch (e) {}
    }

    function onFrame(msg) {
      if (stopped || !msg) return;
      try {
        if (typeof msg === 'object' && msg.type === 'format') {
          var w = Math.max(1, Math.floor(Number(msg.width) || 0));
          var h = Math.max(1, Math.floor(Number(msg.height) || 0));
          if (w > 0 && h > 0) {
            width = w;
            height = h;
            canvas.width = w;
            canvas.height = h;
          }
          return;
        }
        if (!isFrame(msg)) return;
        // A frame of the wrong size would make putImageData throw or paint
        // garbage; drop it and wait for the next one.
        if (msg.byteLength !== width * height * 4) return;
        var pixels = new Uint8ClampedArray(msg);
        var image;
        if (typeof ImageData === 'function') {
          image = new ImageData(pixels, width, height);
        } else {
          image = ctx.createImageData(width, height);
          image.data.set(pixels);
        }
        ctx.putImageData(image, 0, 0);
      } catch (e) {}
    }

    // onFrame is a session slot the backend reads when a frame arrives;
    // assigning it is how the page subscribes.
    try {
      session.onFrame = onFrame;
    } catch (e) {
      throw new Error('capture session rejected the frame handler');
    }

    var stream = canvas.captureStream(fps);
    var track = stream && stream.getVideoTracks && stream.getVideoTracks()[0];
    if (!track) throw new Error('capture stream has no video track');

    try { track.addEventListener('ended', stop); } catch (e) {}
    var nativeStop = track.stop;
    try {
      track.stop = function () {
        try {
          if (typeof nativeStop === 'function') nativeStop.call(track);
        } catch (e) {}
        stop();
      };
    } catch (e) {}

    return stream;
  }

  function getDisplayMedia(constraints) {
    return new Promise(function (resolve, reject) {
      var internal = window.__WAI_INTERNAL__;
      if (!internal || typeof internal.captureStart !== 'function') {
        reject(domError('display capture backend unavailable', 'NotReadableError'));
        return;
      }
      var fps = clampFps(constraints);
      var started;
      try {
        started = internal.captureStart({ fps: fps });
      } catch (e) {
        reject(mapError(e));
        return;
      }
      Promise.resolve(started).then(function (session) {
        try {
          resolve(startSession(session, fps));
        } catch (e) {
          // Do not leak a Rust capture session that never produced a track.
          try {
            if (session && typeof internal.captureStop === 'function') {
              Promise.resolve(internal.captureStop({ id: session.id }))
                .catch(function () {});
            }
          } catch (e2) {}
          reject(mapError(e));
        }
      }, function (err) {
        reject(mapError(err));
      });
    });
  }

  try {
    mediaDevices.getDisplayMedia = getDisplayMedia;
  } catch (e) {}
})();
