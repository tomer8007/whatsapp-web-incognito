const test = require("node:test");
const assert = require("node:assert");
const { createSandbox, loadScripts, drainTimers } = require("./helpers/sandbox");

// Loads the page-world UI handlers with a document that remembers its listeners.
function load() {
    const listeners = {};
    const sandbox = createSandbox({
        Message: { ProtocolMessage: { Type: { REVOKE: { value: 0 } } } },
        deepClone: (o) => JSON.parse(JSON.stringify(o)),
        document: {
            dispatchEvent() {}, querySelector: () => null,
            getElementsByClassName: () => [],
            addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        },
        Velocity() {},
    });
    loadScripts(sandbox, ["core/options_schema.js", "core/contact_rules.js", "core/utils.js", "core/interception.js", "core/node_handler.js", "core/injected_ui.js"]);
    sandbox.__timers.length = 0;
    return { sandbox, listeners };
}

test("Mark as read: sendSeen runs while the chat still has its unread messages, then the counter is lowered", async () => {
    const { sandbox, listeners } = load();
    const chat = { id: { toString: () => "111@c.us" }, unreadCount: 3, lastReceivedKey: { id: "X", fromMe: false } };
    sandbox.getChatByJID = async () => chat;
    const seenAt = [];
    sandbox.WhatsAppAPI = { Seen: { sendSeen: (container) => { seenAt.push(container.chat.unreadCount); return Promise.resolve(); } } };
    const handler = listeners["sendReadConfirmation"][0];
    await handler({ detail: JSON.stringify({ jid: "111@c.us", lastMessageIndex: "X", unreadCount: 3 }) });
    assert.deepStrictEqual(seenAt, [3], "sendSeen must see the unread count, or WhatsApp sends no receipt");
    assert.strictEqual(chat.unreadCount, 0);
    assert.ok(sandbox.exceptionsList.includes("111@c.us"), "the receipt is allowed through the blocker");
});

test("Mark as read: a throwing sendSeen or a missing chat never breaks the handler or hides the bar logic", async () => {
    const { sandbox, listeners } = load();
    const handler = listeners["sendReadConfirmation"][0];
    sandbox.getChatByJID = async () => null;
    sandbox.WhatsAppAPI = { Seen: { sendSeen: () => { throw new Error("boom"); } } };
    await handler({ detail: JSON.stringify({ jid: "111@c.us", lastMessageIndex: "X", unreadCount: 1 }) });
    await drainTimers(sandbox);
});

test("the Mark as read confirmation closes without waiting for a CSS animation to end", () => {
    const code = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "core", "ui.js"), "utf8");
    assert.ok(/showClass: \{ popup: "", backdrop: "", icon: "" \},\s*hideClass: \{ popup: "", backdrop: "", icon: "" \}/.test(code));
});
