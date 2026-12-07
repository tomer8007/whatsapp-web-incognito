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

test("every close path of the quick popup goes through close(), which animates out via WAMotion", () => {
    const popup = code.slice(code.indexOf("function openQuickSettings"), code.indexOf("async function generateSVGElement"));
    assert.ok(/function close\(\)[^}]*WAMotion\.leave\(pop, "quick"/s.test(popup));
    assert.ok(/WAMotion\.enter\(pop, "quick"\)/.test(popup));
});

test("a click while the previous popup is still fading out opens a new one at once; a click while it is open closes it", () => {
    const start = code.indexOf("var quickSettingsPending");
    const end = code.indexOf("function openQuickSettings");
    const fnEnd = code.indexOf("\n}\n", end) + 3;
    const sent = [];
    const sandbox = { quickSettingsClose: null, setTimeout() {}, safeSendMessage: (message, cb) => { sent.push(cb); return true; } };
    vm.createContext(sandbox);
    vm.runInContext(code.slice(start, end) + code.slice(end, fnEnd) + "\nthis.open = openQuickSettings; this.state = () => ({ pending: quickSettingsPending });", sandbox);
    // the old popup is closing: close() already released quickSettingsClose, so nothing blocks the click, however soon it comes
    sandbox.open({});
    assert.strictEqual(sent.length, 1, "opened (asked for the options) at once");
    sandbox.open({});
    assert.strictEqual(sent.length, 1, "a second click before the options arrived does not open a second popup");
    // an open popup: the click closes it and opens nothing
    let closed = 0;
    sandbox.quickSettingsClose = () => { closed++; };
    sandbox.open({});
    assert.strictEqual(closed, 1);
    assert.strictEqual(sent.length, 1);
    // no time-based guard any more, and the hidetag popover ignores closing elements
    assert.ok(!/quickSettingsClosedAt/.test(code));
    assert.ok(code.includes('document.querySelector(".wam-popover:not(.wam-closing)")'));
});
