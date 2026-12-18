// Tauri notification adaptation.
//
// The Electron shell had to polyfill `window.Notification` itself because Electron
// exposes no notification backend to the page. Tauri's notification plugin already
// injects a page implementation backed by native notifications (and its Rust side
// reports taps, which we use to focus the window). Overriding it caused a real failure:
// the plugin's async permission callback assigns `Notification.permission` after our
// hook had replaced the object with a getter-only property, producing
// "Attempted to assign to readonly property".
//
// So this file leaves window.Notification alone and covers only the gap the plugin does
// not: service-worker `showNotification`, relayed through the same __WAI_IPC__ command
// the shell has always used.
(function () {
  'use strict';
  if (window.__WAI_NOTIF_PATCHED__) return;
  window.__WAI_NOTIF_PATCHED__ = true;

  // Same tag dedupe as the Electron notification hook: a repeated tag within
  // five seconds is the same notification, not a new one.
  var _lastTag = null;
  var _lastTagAt = 0;
  var TAG_TTL = 5000;

  function relay(title, options) {
    options = options || {};
    var tag = options.tag || '';
    if (tag) {
      var now = Date.now();
      if (tag === _lastTag && (now - _lastTagAt) < TAG_TTL) return;
      _lastTag = tag;
      _lastTagAt = now;
    }
    try {
      if (window.__WAI_IPC__ && window.__WAI_IPC__.sendNotification) {
        window.__WAI_IPC__.sendNotification({
          title: title || 'Whatsapp Incognito',
          body: options.body || '',
          iconUrl: options.icon || '',
          silent: options.silent === true,
          tag: tag
        });
      }
    } catch (e) {}
  }

  try {
    if ('ServiceWorkerRegistration' in window &&
        ServiceWorkerRegistration.prototype.showNotification) {
      ServiceWorkerRegistration.prototype.showNotification = function (title, options) {
        relay(title, options);
        return Promise.resolve();
      };
    }
  } catch (e) {}

  // If a future platform build does not inject the plugin's implementation at all,
  // keep the page functional rather than letting `new Notification` throw.
  if (typeof window.Notification !== 'function') {
    window.Notification = function (title, options) {
      relay(title, options);
      var target = (typeof EventTarget !== 'undefined') ? new EventTarget() : {};
      target.title = title || '';
      target.close = function () {};
      target.onclick = null;
      target.onerror = null;
      target.onclose = null;
      target.onshow = null;
      if (typeof target.addEventListener !== 'function') {
        target.addEventListener = function () {};
        target.removeEventListener = function () {};
        target.dispatchEvent = function () { return true; };
      }
      return target;
    };
    window.Notification.requestPermission = function () { return Promise.resolve('granted'); };
    Object.defineProperty(window.Notification, 'permission', {
      get: function () { return 'granted'; },
      configurable: true
    });
  }
})();
