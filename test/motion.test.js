const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createSandbox, loadScripts } = require("./helpers/sandbox");

const ROOT = path.join(__dirname, "..");

// ---- isolated side (core/modal.js: WAMotion and WAModal) ----
function makeElement() {
    const attrs = {}; const classes = new Set();
    const el = { removed: 0, getAttribute: (k) => (k in attrs ? attrs[k] : null), setAttribute: (k, v) => { attrs[k] = v; }, classList: { add: (c) => classes.add(c), contains: (c) => classes.has(c) }, remove() { el.removed++; } };
    return el;
}

function loadIsolated(reduced) {
    const events = []; const listeners = {}; const timers = [];
    const sandbox = createSandbox({
        document: { dispatchEvent: (e) => { events.push({ type: e.type, detail: JSON.parse(e.detail) }); }, addEventListener: (type, fn) => { listeners[type] = fn; } },
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    });
    sandbox.window.matchMedia = () => ({ matches: !!reduced });
    vm.runInContext(fs.readFileSync(path.join(ROOT, "core/modal.js"), "utf8") + "\n;this.WAMotion = WAMotion; this.WAModal = WAModal;", sandbox);
    return { sandbox, events, listeners, timers };
}

test("opening tells the page world which element to animate, with master's event names for the small popups", () => {
    const { sandbox, events } = loadIsolated(false);
    const pop = makeElement();
    sandbox.WAMotion.enter(pop, "quick");
    assert.strictEqual(events[0].type, "onIncognitoOptionsOpened");
    assert.strictEqual(pop.getAttribute("data-wam-anim"), events[0].detail.id);
    const dialog = makeElement();
    sandbox.WAMotion.enter(dialog, "dialog");
    assert.strictEqual(events[1].type, "waIncognitoModalOpened");
});

test("closing removes the element when the page world reports the animation done, or by the fallback timeout, once", () => {
    const a = loadIsolated(false);
    const pop = makeElement(); let removed = 0;
    a.sandbox.WAMotion.leave(pop, "quick", () => removed++);
    assert.strictEqual(a.events[0].type, "onIncognitoOptionsClosed");
    assert.ok(pop.classList.contains("wam-closing"));
    assert.strictEqual(removed, 0);
    a.listeners["waIncognitoAnimationDone"]({ detail: JSON.stringify({ id: a.events[0].detail.id }) });
    assert.strictEqual(removed, 1);
    a.timers[0].fn();
    assert.strictEqual(removed, 1, "only once");

    const b = loadIsolated(false);
    let gone = 0;
    b.sandbox.WAMotion.leave(makeElement(), "dialog", () => gone++);
    assert.ok(b.timers[0].ms >= 600, "longer than Velocity's 400 ms default, so it never cuts a running animation");
    b.timers[0].fn(); // the page world never answered (no Velocity)
    assert.strictEqual(gone, 1);
});

test("reduced motion: no events at all, removed at once", () => {
    const { sandbox, events } = loadIsolated(true);
    let removed = 0;
    sandbox.WAMotion.enter(makeElement(), "quick");
    sandbox.WAMotion.leave(makeElement(), "quick", () => removed++);
    assert.strictEqual(removed, 1);
    assert.strictEqual(events.length, 0);
});

test("a dialog result resolves on the click itself, not after the animation; the backdrop is removed later", async () => {
    // a real DOM-less check on the source: finish() resolves right after handle.close(), and close() only schedules the removal
    const code = fs.readFileSync(path.join(ROOT, "core/modal.js"), "utf8");
    assert.ok(/handle\.close = function\(\)[\s\S]*?WAMotion\.leave\(backdrop, "dialog", function\(\) \{ backdrop\.remove\(\); \}\)/.test(code));
    assert.ok(/function finish\(value\)[\s\S]*?handle\.close\(\);\s*resolve\(value\);/.test(code));
    assert.ok(/WAMotion\.enter\(backdrop, "dialog"\)/.test(code));
});

// ---- page side (core/injected_ui.js) ----
function loadPage(velocityThrows) {
    const listeners = {}; const calls = []; const dispatched = [];
    const element = { dialog: { name: "dialog" }, querySelector: (sel) => (sel == ".wam-dialog" ? element.dialog : null) };
    const sandbox = createSandbox({
        Message: { ProtocolMessage: { Type: { REVOKE: { value: 0 } } } },
        deepClone: (o) => JSON.parse(JSON.stringify(o)),
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
        document: {
            dispatchEvent: (e) => { dispatched.push(e); }, getElementsByClassName: () => [],
            querySelector: (sel) => (sel == '[data-wam-anim="wam-anim-7"]' ? element : null),
            addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        },
        Velocity: (el, props, opts) => { if (velocityThrows) throw new Error("x"); calls.push({ el, props, opts }); if (opts.complete) opts.complete(); },
    });
    loadScripts(sandbox, ["core/options_schema.js", "core/contact_rules.js", "core/utils.js", "core/interception.js", "core/node_handler.js", "core/injected_ui.js"]);
    sandbox.__timers.length = 0;
    return { listeners, calls, dispatched, element };
}
const detail = (id) => ({ detail: JSON.stringify({ id, kind: "quick" }) });
const EASING = [.1, .82, .25, 1];

test("page world: the small popups use exactly master's Velocity values, and report the end of the closing animation", () => {
    const p = loadPage(false);
    p.listeners["onIncognitoOptionsOpened"][0](detail("wam-anim-7"));
    assert.strictEqual(p.calls[0].el, p.element);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(p.calls[0].props)), { scale: [1, 0], opacity: [1, 0] });
    assert.strictEqual(p.calls[0].opts.defaultDuration, 100);
    assert.deepStrictEqual(Array.from(p.calls[0].opts.easing), EASING);
    p.listeners["onIncognitoOptionsClosed"][0](detail("wam-anim-7"));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(p.calls[1].props)), { scale: [0, 1], opacity: [0, 1] });
    assert.strictEqual(p.dispatched.filter((e) => e.type == "waIncognitoAnimationDone").length, 1);
});

test("page world: dialogs fade the backdrop and the dialog in master's style (opacity only); out ends with the done event", () => {
    const p = loadPage(false);
    p.listeners["waIncognitoModalOpened"][0](detail("wam-anim-7"));
    assert.strictEqual(p.calls.length, 2);
    assert.strictEqual(p.calls[0].el, p.element.dialog);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(p.calls[0].props)), { opacity: [1, 0] });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(p.calls[1].props)), { opacity: [1, 0] });
    assert.strictEqual(p.calls[1].opts.defaultDuration, 100);
    assert.deepStrictEqual(Array.from(p.calls[1].opts.easing), EASING);
    p.listeners["waIncognitoModalClosed"][0](detail("wam-anim-7"));
    assert.strictEqual(p.dispatched.filter((e) => e.type == "waIncognitoAnimationDone").length, 1);
});

test("page world: unknown ids and a failing Velocity do nothing and never throw", () => {
    const p = loadPage(true);
    assert.doesNotThrow(() => p.listeners["onIncognitoOptionsClosed"][0](detail("wam-anim-7")));
    assert.doesNotThrow(() => p.listeners["onIncognitoOptionsOpened"][0](detail("evil\"]x")));
    const q = loadPage(false);
    q.listeners["onIncognitoOptionsOpened"][0](detail("wam-anim-99"));
    assert.strictEqual(q.calls.length, 0);
});

test("a popup opened while an old one still fades out is independent: its own id, and the old one is still removed by its own done event", () => {
    const { sandbox, events, listeners } = loadIsolated(false);
    const oldPop = makeElement(); const newPop = makeElement();
    let oldRemoved = 0, newRemoved = 0;
    sandbox.WAMotion.leave(oldPop, "quick", () => oldRemoved++);
    sandbox.WAMotion.enter(newPop, "quick");
    assert.notStrictEqual(oldPop.getAttribute("data-wam-anim"), newPop.getAttribute("data-wam-anim"));
    assert.ok(oldPop.classList.contains("wam-closing") && !newPop.classList.contains("wam-closing"));
    listeners["waIncognitoAnimationDone"]({ detail: JSON.stringify({ id: oldPop.getAttribute("data-wam-anim") }) });
    assert.strictEqual(oldRemoved, 1);
    assert.strictEqual(newRemoved, 0);
});
