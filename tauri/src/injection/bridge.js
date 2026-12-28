// Tauri page-world bridge. Replaces the Electron preload's contextBridge handle.
//
// This file is embedded as an initialization script and runs in the page's MAIN world
// before any page script. It exposes exactly the surface app/electron/shim.js calls:
//
//   booted, hookArmed, setPrefs, resetPrefs, getWhitelist, setWhitelistRule,
//   getNotes, setNote, deleteNote, clearNotes, exportEphemeralChat,
//   reportFailure, log, sendNotification
//
// Nothing else. In particular __TAURI_INTERNALS__ is NOT re-exported: the page can
// still reach it directly (Tauri has no contextBridge equivalent), which is exactly
// why the capability grants only this app's commands and every command validates its
// inputs and its session nonce.
//
// The nonce is substituted at window-creation time. The script is main-frame only,
// so a cross-origin iframe never receives it.
(function () {
  'use strict';
  if (window.__WAI_IPC__) return;

  var NONCE = __WAI_NONCE__;
  var pending = [];
  var flushTimer = null;
  var started = Date.now();

  function internals() {
    var i = window.__TAURI_INTERNALS__;
    return (i && typeof i.invoke === 'function') ? i : null;
  }

  function withNonce(args) {
    var out = {};
    var k;
    if (args && typeof args === 'object') {
      for (k in args) {
        if (Object.prototype.hasOwnProperty.call(args, k)) out[k] = args[k];
      }
    }
    out.nonce = NONCE;
    return out;
  }

  function flush() {
    flushTimer = null;
    var i = internals();
    if (!i) {
      if (Date.now() - started > 10000) {
        // No Tauri IPC in this document (wrong window, failed injection). Reject
        // rather than hanging the shim's promises forever.
        var dead = pending.splice(0, pending.length);
        for (var d = 0; d < dead.length; d++) {
          try { dead[d].reject(new Error('TAURI_IPC_UNAVAILABLE')); } catch (e) {}
        }
        return;
      }
      flushTimer = setTimeout(flush, 10);
      return;
    }
    var queued = pending.splice(0, pending.length);
    for (var q = 0; q < queued.length; q++) {
      (function (item) {
        try { item.resolve(i.invoke(item.cmd, withNonce(item.args))); }
        catch (e) { try { item.reject(e); } catch (_) {} }
      })(queued[q]);
    }
  }

  function invoke(cmd, args) {
    var i = internals();
    if (i) {
      try { return Promise.resolve(i.invoke(cmd, withNonce(args))); }
      catch (e) { return Promise.reject(e); }
    }
    return new Promise(function (resolve, reject) {
      pending.push({ cmd: cmd, args: args, resolve: resolve, reject: reject });
      if (!flushTimer) flushTimer = setTimeout(flush, 0);
    });
  }

  function send(cmd, args) {
    try { invoke(cmd, args).catch(function () {}); } catch (e) {}
  }

  function str(v) {
    if (typeof v === 'string') return v;
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }

  var ipc = {
    booted: function (info) {
      send('page_state', {
        snapshot: {
          event: 'booted',
          injectedAt: Date.now(),
          href: (info && info.href) || location.href,
          userAgent: (info && info.userAgent) || navigator.userAgent,
          version: (info && info.version) || null
        }
      });
    },

    hookArmed: function (generation) {
      send('page_state', { snapshot: { event: 'hook-armed', generation: generation } });
    },

    setPrefs: function (patch) {
      return invoke('set_prefs', { patch: patch });
    },

    resetPrefs: function () {
      return invoke('reset_prefs');
    },

    getWhitelist: function () {
      return invoke('whitelist_get');
    },

    setWhitelistRule: function (payload) {
      return invoke('whitelist_set', { payload: payload });
    },

    getNotes: function () {
      return invoke('notes_get');
    },

    setNote: function (payload) {
      return invoke('notes_set', { payload: payload });
    },

    deleteNote: function (payload) {
      return invoke('notes_delete', { payload: payload });
    },

    clearNotes: function () {
      return invoke('notes_clear');
    },

    exportEphemeralChat: function (payload) {
      var data = (payload && typeof payload === 'object') ? payload : {};
      var jid = (data.contactJid || data.jid || '');
      try {
        if (window.WAIJidUtils && typeof window.WAIJidUtils.normalizeJid === 'function') {
          jid = window.WAIJidUtils.normalizeJid(jid);
        }
      } catch (e) {}
      var safeBase = String(jid || data.contactName || data.name || 'whatsapp-chat')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'whatsapp-chat';

      // Fill notes from the shell store exactly like the Electron main process did,
      // then let the page's own exporter do the redaction (it is the same shared code).
      return invoke('notes_get').catch(function () { return {}; }).then(function (notes) {
        var noteText = data.notes || '';
        try {
          if (!noteText && jid && notes && typeof notes === 'object') noteText = notes[jid] || '';
        } catch (e) {}
        var markdown = '';
        try {
          var utils = window.WAIEphemeralUtils;
          if (utils && typeof utils.exportSanitizedChat === 'function') {
            markdown = utils.exportSanitizedChat({
              contactJid: jid || data.contactJid || data.jid || '',
              contactName: data.contactName || data.name || jid || 'WhatsApp Chat',
              messages: Array.isArray(data.messages) ? data.messages : [],
              notes: noteText
            });
          }
        } catch (e) {}
        if (!markdown) return { ok: false, error: 'EXPORT_UTILS_UNAVAILABLE' };
        return invoke('export_ephemeral_chat', {
          markdown: String(markdown),
          suggestedName: safeBase + '-sanitized.md'
        });
      });
    },

    reportFailure: function (reason, detail) {
      send('report_failure', { reason: String(reason || ''), detail: String(detail || '') });
    },

    log: function (level) {
      var args = Array.prototype.slice.call(arguments, 1).map(str);
      send('log', { level: String(level || 'log'), args: args });
    },

    sendNotification: function (data) {
      send('send_notification', { data: data });
    }
  };

  try { Object.freeze(ipc); } catch (e) {}
  Object.defineProperty(window, '__WAI_IPC__', {
    value: ipc,
    enumerable: false,
    configurable: false,
    writable: false
  });

  // Internal hooks for the injected polyfills (display capture today). Deliberately
  // separate from __WAI_IPC__: the shim's surface must stay exactly the Electron one.
  var captureSessions = Object.create(null);

  function makeChannel(handler) {
    var i = internals();
    if (!i || typeof i.transformCallback !== 'function') return null;
    var id = i.transformCallback(handler);
    return { toJSON: function () { return '__CHANNEL__:' + id; } };
  }

  var internal = {
    captureStart: function (args) {
      var fps = (args && args.fps) || 10;
      var session = null;
      var channel = makeChannel(function (msg) {
        try {
          if (session && typeof session.onFrame === 'function') session.onFrame(msg);
        } catch (e) {}
      });
      if (!channel) {
        return Promise.reject({ code: 'NotReadableError', message: 'IPC channel unavailable' });
      }
      return invoke('capture_start', { fps: fps, onFrame: channel }).then(function (info) {
        session = {
          id: info.id,
          width: info.width,
          height: info.height,
          fps: info.fps,
          onFrame: null
        };
        captureSessions[session.id] = session;
        return session;
      });
    },

    captureStop: function (args) {
      var id = args && args.id;
      delete captureSessions[id];
      return invoke('capture_stop', { id: id });
    }
  };

  try { Object.freeze(internal); } catch (e) {}
  Object.defineProperty(window, '__WAI_INTERNAL__', {
    value: internal,
    enumerable: false,
    configurable: false,
    writable: false
  });

  // Rust -> page pushes. One narrow entry point instead of exposing Tauri's event API.
  window.__WAI_HOST_EVENT__ = function (name, payload) {
    try {
      var wai = window.__WAI__;
      if (!wai) return;
      if (name === 'prefs' && wai.setPrefs) wai.setPrefs(payload);
      else if (name === 'whitelist' && wai.setWhitelist) wai.setWhitelist(payload);
      else if (name === 'notes' && wai.setNotes) wai.setNotes(payload);
      else if (name === 'open-options' && wai.openOptions) wai.openOptions(payload || {});
    } catch (e) {}
  };
})();
