;(function (root, factory) {
  if (typeof define === 'function' && define.amd) { define([], factory); }
  else if (typeof exports === 'object' && typeof module === 'object') { module.exports = factory(); }
  else { root.WAIRequestPolicy = factory(); }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Single source of truth for the request-blocking host lists, shared by the
  // Electron session filter and the Tauri/WebKit content filter. Add entries here,
  // never in a shell.

  // First-party infrastructure. WhatsApp serves media from mmg.whatsapp.net and
  // pps.whatsapp.net, so a blanket "whatsapp" block would break previews.
  var FIRST_PARTY_SUFFIXES = Object.freeze(['whatsapp.com', 'whatsapp.net']);

  var TELEMETRY_HOSTS = Object.freeze([
    // Google analytics / ads / tag manager
    'google-analytics.com', 'googletagmanager.com', 'analytics.google.com',
    'googleadservices.com', 'doubleclick.net', 'app-measurement.com',
    // Crash and error reporting
    'sentry.io', 'crashlytics.com', 'bugsnag.com', 'newrelic.com', 'datadoghq.com',
    'rollbar.com', 'raygun.io', 'airbrake.io',
    // Product analytics and session replay
    'amplitude.com', 'segment.io', 'segment.com', 'mixpanel.com', 'fullstory.com',
    'mouseflow.com', 'logrocket.com', 'smartlook.com', 'clarity.ms', 'hotjar.com',
    'intercom.io', 'intercomcdn.com', 'heap.io', 'heap-analytics.com', 'kissmetrics.io',
    'matomo.cloud', 'piwik.pro', 'chartbeat.com', 'parsely.com',
    // Attribution and push
    'appsflyer.com', 'adjust.com', 'branch.io', 'onesignal.com',
    // Social embeds (WhatsApp link previews)
    'facebook.net',
  ]);

  // Web push + service-worker endpoints. Blocking these removes a whole class of
  // background wakeups (no push registration, no service worker, no background sync).
  var PUSH_HOSTS = Object.freeze([
    'push.whatsapp.com', 'push.whatsapp.net',
    'fcm.googleapis.com', 'firebaseinstallations.googleapis.com',
  ]);

  /** rule is an exact host or a `*.suffix` pattern; both also match subdomains. */
  function hostMatches(host, rule) {
    var bare = rule.indexOf('*.') === 0 ? rule.slice(2) : rule;
    return host === bare || host.slice(-(bare.length + 1)) === '.' + bare;
  }

  function isFirstParty(host) {
    return FIRST_PARTY_SUFFIXES.some(function (s) { return hostMatches(host, s); });
  }

  /**
   * Reason to block a host, or null.
   *
   * Order is the safety story: explicitly listed push hosts are denied even though
   * some are first-party, then first-party hosts are allowed, then telemetry.
   */
  function classifyHost(host) {
    if (!host) return null;
    if (PUSH_HOSTS.some(function (h) { return hostMatches(host, h); })) return 'push';
    if (isFirstParty(host)) return null;
    if (TELEMETRY_HOSTS.some(function (h) { return hostMatches(host, h); })) return 'telemetry';
    return null;
  }

  return {
    FIRST_PARTY_SUFFIXES: FIRST_PARTY_SUFFIXES,
    TELEMETRY_HOSTS: TELEMETRY_HOSTS,
    PUSH_HOSTS: PUSH_HOSTS,
    hostMatches: hostMatches,
    isFirstParty: isFirstParty,
    classifyHost: classifyHost,
  };
});
