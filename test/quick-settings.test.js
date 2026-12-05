const test = require("node:test");
const assert = require("node:assert");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

const code = fs.readFileSync(path.join(__dirname, "..", "core", "ui.js"), "utf8");

test("the nav icon keeps its pressed look while the popup is open and loses it on every close path", () => {
    const start = code.indexOf("function setNavIconPressed");
    const sandbox = { UIClassNames: { MENU_ITEM_CLASS: "item", MENU_ITEM_HIGHLIGHTED_CLASS: "hl" } };
    vm.createContext(sandbox);
    vm.runInContext(code.slice(start, code.indexOf("\n}\n", start) + 3), sandbox);
    const icon = { cls: "", setAttribute(k, v) { if (k == "class") this.cls = v; } };
    sandbox.setNavIconPressed(icon, true);
    assert.strictEqual(icon.cls, "item hl active menu-item-incognito");
    sandbox.setNavIconPressed(icon, false);
    assert.strictEqual(icon.cls, "item menu-item-incognito");
    assert.doesNotThrow(() => sandbox.setNavIconPressed(null, true));

    // open: pressed; every close path (icon click, outside click, Escape, More...) runs close(), which releases it
    const popup = code.slice(code.indexOf("function openQuickSettings"), code.indexOf("async function generateSVGElement"));
    assert.ok(/quickSettingsClose = close;\s*setNavIconPressed\(anchor, true\);/.test(popup));
    assert.ok(/function close\(\)[^}]*setNavIconPressed\(anchor, false\);/s.test(popup));
    assert.ok(/if \(quickSettingsClose\) \{ quickSettingsClose\(\); return; \}/.test(popup), "icon click closes");
    assert.ok(/function outside\(e\)[^\n]*close\(\)/.test(popup) && /function onKeyUp\(e\)[^\n]*close\(\)/.test(popup));
    assert.ok(/more\.addEventListener\("click", function\(\) \{ close\(\); openSettingsDialog\(\); \}\)/.test(popup));
});

test("the tooltip, the popup title and the settings dialog title all read 'Incognito options'", () => {
    const strings = fs.readFileSync(path.join(__dirname, "..", "core", "i18n_strings.js"), "utf8");
    assert.ok(strings.includes('"nav.title": "Incognito options"'));
    assert.ok(!/WAIncognito settings/.test(strings + code));
    const dialog = fs.readFileSync(path.join(__dirname, "..", "core", "settings_dialog.js"), "utf8");
    assert.ok(/WAModal\.open\(\{\s*title: t\("nav\.title"\)/.test(dialog));
});

function loadCloseHelper(reducedMotion) {
    const start = code.indexOf("var CLOSE_ANIMATION_MS");
    const timers = [];
    const sandbox = { window: { matchMedia: () => ({ matches: reducedMotion }) }, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } };
    vm.createContext(sandbox);
    vm.runInContext(code.slice(start, code.indexOf("var quickSettingsClose = null;")), sandbox);
    const element = {
        classes: new Set(), listeners: {}, removed: 0,
        classList: { add: (c) => element.classes.add(c) },
        addEventListener: (type, fn) => { element.listeners[type] = fn; },
        remove: () => { element.removed++; },
    };
    return { sandbox, element, timers };
}

test("the popup closes with a short fade and is removed after it, by the animation end or by the timeout fallback", () => {
    const a = loadCloseHelper(false);
    a.sandbox.removeWithCloseAnimation(a.element);
    assert.ok(a.element.classes.has("wam-closing"));
    assert.strictEqual(a.element.removed, 0, "still there while it fades");
    a.element.listeners.animationend();
    assert.strictEqual(a.element.removed, 1);
    a.timers[0].fn();
    assert.strictEqual(a.element.removed, 1, "removed once");

    const b = loadCloseHelper(false);
    b.sandbox.removeWithCloseAnimation(b.element);
    assert.ok(b.timers[0].ms >= 120 && b.timers[0].ms <= 250);
    b.timers[0].fn(); // no animationend ever came
    assert.strictEqual(b.element.removed, 1);
});

test("with reduced motion the popup disappears at once, and the stylesheet has the closing animation", () => {
    const r = loadCloseHelper(true);
    r.sandbox.removeWithCloseAnimation(r.element);
    assert.strictEqual(r.element.removed, 1);
    const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
    assert.ok(/@keyframes wam-pop-out[^\n]*opacity: 0; transform: scale\(0\.96\)/.test(css));
    assert.ok(/\.wam-popover\.wam-closing\s*\{[^}]*wam-pop-out 0\.12s/.test(css));
    assert.ok(/prefers-reduced-motion: reduce\) \{ \.wam-popover, \.wam-popover\.wam-closing \{ animation: none/.test(css));
    // every close path of the quick popup goes through close(), which uses the animation
    const popup = code.slice(code.indexOf("function openQuickSettings"), code.indexOf("async function generateSVGElement"));
    assert.ok(/function close\(\)[^}]*removeWithCloseAnimation\(pop\)/s.test(popup));
});
