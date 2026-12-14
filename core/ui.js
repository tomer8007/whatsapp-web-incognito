/*
This is a content script responsible for some UI.
*/


// Global variables
var mutationObserver = null;
let shownMenuTooltip;
var isInterceptionWorking = false;
var isUIClassesWorking = true;
const renderedMessages = new WeakMap();
const messageSelector = '[data-testid^="conv-msg"]';
let messagePanel, mainUI;
let watchEdits = false;
let saveEdits = false;
var diagnosticsResponses = createResponseRouter(document, "waIncognitoDiagnosticsResult", 5000);

// Entries added to the context menu of a chat in the chat list. The page world (core/chat_menu_context.js) answers
// `onDropdownOpened` with the chat; run(context) gets {jids, primaryJid, name, isGroup}.
// Features append {id, label, run} below their own code.
var chatMenuEntries = [];
var chatMenuEntriesShown = 0;
var ephemeralResponses = createResponseRouter(document, "onEphemeralForChatReceived", 10000);
var ephemeralMediaResponses = createResponseRouter(document, "onEphemeralMediaReceived", 60000);

var contactRulesCache = {};
var receiptScheduler = createReceiptScheduler({
    now: function() { return Date.now(); },
    setTimer: function(fn, ms) { return setTimeout(fn, ms); },
    clearTimer: function(handle) { clearTimeout(handle); },
    store: createChromeListStore("scheduledReceipts"),
    send: function(jid) { document.dispatchEvent(new CustomEvent("sendReadConfirmationForJid", { detail: JSON.stringify({ jid: jid }) })); },
    onChange: function(list) { announceScheduledReceipts(list); },
    onFired: function(item) { return rescheduleAutoTick(item); },
});

// An automatic tick (made by the contact's autoSchedule rule) repeats: once it has been sent, the next one is scheduled at once with
// the rule's CURRENT minutes, so the chat keeps one tick for as long as the rule is on. Manual ticks never repeat.
async function rescheduleAutoTick(item)
{
    if (!item || !item.auto) return;
    var minutes = Number(resolveChoice(contactRules, jidCandidates(item.jid, null), "autoSchedule", 0));
    if (!(minutes > 0)) return; // the rule is off now
    var candidates = jidCandidates(item.jid, null);
    if (receiptScheduler.list().some(function(other) { return candidates.indexOf(other.jid) > -1; })) return; // the chat already has a tick
    await receiptScheduler.schedule(item.jid, Date.now() + minutes * 60 * 1000, item.name, { auto: true });
}

// The page world labels the "Send later…" button of the bar "Scheduled…" for chats that have scheduled blue ticks (jids only)
function announceScheduledReceipts(list)
{
    document.dispatchEvent(new CustomEvent("waIncognitoScheduledReceipts", { detail: JSON.stringify({ jids: (list || []).map(function(item) { return item.jid; }) }) }));
}
// Read receipts of a chat were really sent (page world): its MANUAL scheduled blue ticks are cancelled. cancel() persists and
// announces the change, so the bar button and Settings update. Automatic ticks stay: they repeat, and the one that just fired has
// already scheduled its successor, which this event must not cancel.
document.addEventListener("waIncognitoReceiptsSent", function(e)
{
    try
    {
        var sent = (JSON.parse(e.detail).jids || []).map(normalizeRuleJid);
        receiptScheduler.list().filter(function(item) { return !item.auto && sent.indexOf(normalizeRuleJid(item.jid)) > -1; }).forEach(function(item)
        {
            receiptScheduler.cancel(item.jid).catch(function() { console.warn("WAIncognito: could not cancel a scheduled read receipt"); });
        });
    }
    catch (exception) { console.warn("WAIncognito: could not handle the sent read receipts"); }
});

var receiptSchedulerRestored = false;
var sendTextResponses = createResponseRouter(document, "onSendTextResult", 35000);
var sendScheduler = createSendScheduler({
    now: function() { return Date.now(); },
    setTimer: function(fn, ms) { return setTimeout(fn, ms); },
    clearTimer: function(handle) { clearTimeout(handle); },
    store: createChromeListStore("scheduledMessages"),
    send: function(message) { return sendTextViaPageWorld(message); },
    onOverdue: function(items) { askAboutOverdueMessages(items); },
    // "Also send blue ticks": shortly after the message went out, mark this chat as read
    onSent: function(item) { setTimeout(function() { sendReceiptNow(item.jid); }, 1500); },
});

// the "sendLaterEnabled" option (kept up to date by the onOptionsUpdate listener below): the "Send later…" entries show only when on
var sendLaterEnabled = false;
document.addEventListener("onOptionsUpdate", function(e)
{
    try { var update = JSON.parse(e.detail); if (update && "sendLaterEnabled" in update) sendLaterEnabled = !!update.sendLaterEnabled; }
    catch (exception) {}
});

chatMenuEntries.push({ id: "schedule-message", needsSendLater: true, labelKey: "menu.scheduleMessage", run: function(context) { openScheduleMessageModal(context, "message"); } });

chatMenuEntries.push({ id: "schedule-receipt", needsSendLater: true, labelKey: "menu.scheduleReceipt", run: function(context) { openScheduleMessageModal(context, "ticks"); } });

chatMenuEntries.push({ id: "contact-privacy", labelKey: "menu.contactPrivacy", run: function(context) { openContactPrivacyModal(context); } });
chatMenuEntries.push({ id: "ephemeral", labelKey: "menu.ephemeral", run: function(context) { openEphemeralModal(context); } });
var editHistoryResponses = createResponseRouter(document, "onEditHistoryReceived", 10000);

registerUIDiagnostics();

if (chrome != undefined) 
{
	var browser = chrome;
}

document.addEventListener("onViewOnceMediaSaved", event =>
{
    if (typeof event.detail !== "string") return;
    for (const node of messagePanel?.querySelectorAll(messageSelector) ?? [])
    {
        const dataID = node.closest("[data-id]")?.getAttribute("data-id");
        if (messageIdFromDataId(dataID) === event.detail)
            restoreViewOnceMessageIfNeeded(node, event.detail, dataID);
    }
});

document.addEventListener("onOptionsUpdate", function(event)
{
    const options = JSON.parse(event.detail);
    if (!options || typeof options !== "object") return;
    if (typeof options.hideMetaAI === "boolean")
        document.documentElement.toggleAttribute("data-incognito-hide-meta-ai", options.hideMetaAI);
    if ("accentColor" in options) applyAccentColor(parseOptionValue("accentColor", options.accentColor));
    if ("readConfirmationsHook" in options)
        document.documentElement.style.setProperty("--incognito-branded-opacity", options.readConfirmationsHook ? "0.3" : "1");
    if ("saveEdits" in options)
    {
        saveEdits = options.saveEdits;
        updateEditObservation();
    }
});
document.addEventListener("onContactRulesUpdate", updateEditObservation);

function applyAccentColor(color)
{
    const root = document.documentElement;
    const rgb = color
        ? color.slice(1).match(/../g).map(channel => parseInt(channel, 16))
        : null;
    if (!rgb && !root?.hasAttribute("data-incognito-accent")) return;

    const mix = (target, weight) => rgb?.map((channel, index) =>
        Math.round(channel * weight + target[index] * (1 - weight))).join(", ");
    const white = [255, 255, 255];
    const luminance = rgb?.reduce((total, channel, index) =>
    {
        const value = channel / 255;
        const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        return total + linear * [0.2126, 0.7152, 0.0722][index];
    }, 0);
    const shades = {
        "": rgb?.join(", "),
        "-soft": mix(white, 0.18),
        "-strong": mix([0, 0, 0], 0.42),
        "-soft-dark": mix([17, 27, 33], 0.24),
        "-strong-dark": mix(white, 0.45),
        "-text": rgb && (luminance > 0.179 ? "0, 0, 0" : "255, 255, 255")
    };
    for (const [shade, value] of Object.entries(shades))
    {
        const token = "--incognito-accent" + shade + "-rgb";
        if (value) root.style.setProperty(token, value);
        else root.style.removeProperty(token);
    }
    root.toggleAttribute("data-incognito-accent", Boolean(rgb));
}


const messageObserver = new MutationObserver(records =>
{
    for (const record of records)
    {
        if (record.type !== "childList") scanMessageNodes(record.target);
        else for (const node of record.addedNodes) scanMessageNodes(node);
    }
});

function updateEditObservation()
{
    const enabled = saveEdits || Object.values(contactRules).some(rule => rule.saveEdits === "on");
    if (!enabled && !watchEdits) return;
    watchEdits = enabled;
    if (messagePanel)
    {
        for (const button of messagePanel.querySelectorAll(".incognito-edit-original, .incognito-edit-spacer"))
            if (!contactToggleFor(chatJidOfMessageElement(button), "saveEdits", saveEdits)) button.remove();
        observeMessages();
    }
}

function observeMessages()
{
    messageObserver.observe(messagePanel, { subtree: true, childList: true, characterData: watchEdits, attributeFilter: ["data-id", "data-testid"] });
    scanMessageNodes(messagePanel);
}

function scanMessageNodes(node)
{
    if (!node.isConnected) return;
    if (node.nodeType === 3 && watchEdits && node.parentElement?.tagName === "SPAN" && isEditedLabelText(node.data))
        scanForEditedLabels(node.parentElement);
    // Inserting our button or spacer must never trigger another pass over the label's parent.
    if (node.nodeType !== 1 || node.matches(".incognito-edit-original, .incognito-edit-spacer")) return;
    if (node.matches(messageSelector)) onNewMessageNodeAdded(node);
    for (const messageNode of node.querySelectorAll(messageSelector)) onNewMessageNodeAdded(messageNode);
    if (watchEdits) scanForEditedLabels(node);
}

// The text of the red "Deleted" label on a message (styles.css reads it from a CSS variable)
function applyDeletedLabel()
{
    document.documentElement.style.setProperty("--incognito-deleted-label", JSON.stringify(t("deleted.label")));
}

// The page world announces that its listeners exist: send the options and contact rules again (the first push may have been too early)
document.addEventListener("waIncognitoPageReady", function()
{
    try
    {
        safeSendMessage({ name: "getOptions" }, function(options) { if (options) document.dispatchEvent(new CustomEvent("onOptionsUpdate", { detail: JSON.stringify(options) })); });
        loadAndPushContactRules();
        announceScheduledReceipts(receiptScheduler.list());
    }
    catch (exception) { /* the next push (UI ready) still happens */ }
});

function initialize()
{
    applyDeletedLabel();
    // load saved settings
    safeSendMessage({ name: "getOptions" }, function (options)
    {
        document.dispatchEvent(new CustomEvent('onOptionsUpdate',
        {
            detail: JSON.stringify(options)
        }));
    });

    loadAndPushContactRules();

    // initialize mutation observer
    var appElem = document.getElementsByTagName("body")[0];
    if (!appElem) return;
    mutationObserver = new MutationObserver(onMutationsObserved);

    mutationObserver.observe(appElem, { childList: true, subtree: true });
    onMutationsObserved([]);
}

function onMutationsObserved(mutations)
{
    if (shownMenuTooltip && !shownMenuTooltip.target.isConnected) shownMenuTooltip.hide();

    if (!messagePanel?.isConnected)
    {
        messageObserver.disconnect();
        messagePanel = document.querySelector('[data-testid="conversation-panel-messages"]')
            || document.getElementsByClassName(UIClassNames.INNER_CHAT_PANEL_CLASS)[0]
            || document.getElementById("main");
        if (messagePanel)
        {
            observeMessages();
            document.dispatchEvent(new CustomEvent("onPaneChatOpened"));
        }
    }

    if (menuIcon && !menuIcon.isConnected)
    {
        quickSettingsClose?.();
        menuIcon = null;
        if (mainUI?.isConnected) addIconIfNeeded();
    }
    if (!mainUI?.isConnected)
    {
        mainUI = document.querySelector(".two");
        if (mainUI)
        {
            addIconIfNeeded();
            setTimeout(onMainUIReady, 100);
        }
    }
    for (const mutation of mutations)
    {
        for (const node of mutation.addedNodes)
        {
            if (node.classList?.contains(UIClassNames.OUTER_DROPDOWN_CLASS))
                setTimeout(() => document.dispatchEvent(new CustomEvent("onDropdownOpened")), 200);
        }
    }
}

function onMainUIReady()
{
    document.dispatchEvent(new CustomEvent('onMainUIReady', {}));
    loadAndPushContactRules(); // the page world may not have been listening yet at startup
    if (!receiptSchedulerRestored)
    {
        receiptSchedulerRestored = true;
        // give the page world time to load its chats before overdue receipts are sent
        setTimeout(function() { receiptScheduler.restore().catch(function() { console.warn("WAIncognito: could not restore scheduled read receipts"); }); }, 4000);
        setTimeout(function() { sendScheduler.restore().catch(function() { console.warn("WAIncognito: could not restore scheduled messages"); }); }, 4500);
    }

    setTimeout(checkInterception, 1000);

    // if the menu item is gone somehow after a short period of time (e.g because the layout changes from right-to-left) add it again
    setTimeout(addIconIfNeeded, 1000);
}

let iconPending = false;
let menuIcon;
async function addIconIfNeeded()
{
    if (iconPending || document.getElementsByClassName("menu-item-incognito").length > 0) return; // already added
    updateUIClassNamesIfNeeded();

    var firstMenuItem = document.getElementsByClassName(UIClassNames.MENU_ITEM_CLASS)[0];
    if (firstMenuItem != undefined)
    {
        const label = t("nav.title");
        iconPending = true;
        var menuItemElem = await generateSVGElement(extensionUrl("images/incognito_gray_24_hollow_9.svg"), UIClassNames.MENU_ITEM_INNER_CLASS, label, 24, "button")
            .finally(() => { iconPending = false; });
        if (!firstMenuItem.isConnected || document.getElementsByClassName("menu-item-incognito").length > 0) return;
        menuItemElem.setAttribute("class", UIClassNames.MENU_ITEM_CLASS + " menu-item-incognito");

        const nativeButton = firstMenuItem.closest('button, [role="button"], [role="tab"]') ?? firstMenuItem;
        const wrapper = nativeButton.parentElement;
        const tooltipWrapper = wrapper?.matches('[title], [aria-describedby], [data-tooltip], [data-testid*="tooltip"]');
        let insertionPoint = tooltipWrapper ? wrapper : nativeButton;
        const nextItem = Array.from(document.getElementsByClassName(UIClassNames.MENU_ITEM_CLASS))
            .find(item => !insertionPoint.contains(item));
        if (nextItem)
        {
            // Insert beside the native item even when its tooltip wrapper has no identifying attributes.
            for (let branch = insertionPoint, depth = 0; branch.parentElement && depth < 3; branch = branch.parentElement, depth++)
            {
                if (!branch.parentElement.contains(nextItem)) continue;
                insertionPoint = branch;
                break;
            }
        }
        insertionPoint.before(menuItemElem);
        menuIcon = menuItemElem;

        const tooltip = document.createElement("div");
        tooltip.className = "incognito-menu-tooltip";
        tooltip.textContent = label;
        tooltip.setAttribute("aria-hidden", "true");
        const button = menuItemElem.firstElementChild;
        function hideTooltip()
        {
            tooltip.remove();
            if (shownMenuTooltip?.hide === hideTooltip) shownMenuTooltip = undefined;
        }
        function showTooltip()
        {
            if (tooltip.isConnected || quickSettingsClose) return;
            shownMenuTooltip?.hide();
            const rect = button.getBoundingClientRect();
            tooltip.style.left = rect.right + 4 + "px";
            tooltip.style.top = rect.top + rect.height / 2 + "px";
            document.body.appendChild(tooltip);
            shownMenuTooltip = { target: menuItemElem, hide: hideTooltip };
        }
        for (const event of ["mouseover", "pointerover", "focusin"])
            menuItemElem.addEventListener(event, event => event.stopPropagation());
        menuItemElem.addEventListener("pointerenter", event => { if (event.pointerType !== "touch") showTooltip(); });
        menuItemElem.addEventListener("pointerleave", hideTooltip);
        button.addEventListener("focus", () => { if (button.matches(":focus-visible")) showTooltip(); });
        button.addEventListener("blur", hideTooltip);
        button.addEventListener("keydown", event => { if (event.key === "Escape") hideTooltip(); });

        safeSendMessage({ name: "getOptions" }, function (options)
        {
            if (!menuItemElem.isConnected) return;
            document.dispatchEvent(new CustomEvent('onOptionsUpdate', { detail: JSON.stringify(options) }));
        });

        // the quick popup replaces the old Drop menu: the tooltip goes away when it opens
        menuItemElem.addEventListener("click", function() { hideTooltip(); openQuickSettings(menuItemElem); });
        menuItemElem.addEventListener("keydown", function(e)
        {
            if (e.key == "Enter" || e.key == " ") { e.preventDefault(); hideTooltip(); openQuickSettings(menuItemElem); }
        });
    }
    else if (isUIClassesWorking)
    {
        isUIClassesWorking = false;
        WAModal.fire({
            title: t("broken.title"),
            text: t("broken.body"),
            icon: "warning",
            width: 600,
            confirmButtonText: t("common.gotIt"),
        });
    }
}

document.addEventListener('onMarkAsReadClick', function (e)
{
    var data = JSON.parse(e.detail);
    safeSendMessage({ name: "getOptions" }, function (options)
    {
        if (options.readConfirmationsHook)
        {
            if (contactToggleFor(data.jid, "showReadWarning", options.showReadWarning))
            {
                WAModal.fire({
                    title: t("markRead.title"),
                    text: data.unreadCount > 1 ? t("markRead.many", { name: data.formattedName, count: data.unreadCount }) : t("markRead.one", { name: data.formattedName }),
                    input: 'checkbox',
                    inputValue: 0,
                    inputPlaceholder: t("markRead.dontShow"),
                    icon: "warning",
                    showCancelButton: true,
                    cancelButtonText: t("common.cancel"),
                    confirmButtonText: t("markRead.confirm"),
                }).then(result =>
                {
                    if (result.isConfirmed)
                    {
                        document.dispatchEvent(new CustomEvent('sendReadConfirmation', { detail: JSON.stringify(data) }));
                        //swal("Sent!", "Messages were marked as read", "success");

                        var shouldShowReadWarning = result.value == 0;
                        safeSendMessage({ name: "setOptions", showReadWarning: shouldShowReadWarning });
                        document.dispatchEvent(new CustomEvent('onOptionsUpdate', { detail: JSON.stringify({ showReadWarning: shouldShowReadWarning }) }));
                    }
                });
            }
            else
            {
                // just send it withoung warning
                document.dispatchEvent(new CustomEvent('sendReadConfirmation', { detail: JSON.stringify(data) }));
            }
        }
    });
});

document.addEventListener('onInterceptionWorking', function (e)
{
    var data = JSON.parse(e.detail);
    isInterceptionWorking = data.isInterceptionWorking;
});

//
// Diagnostics (see core/diagnostics.js): this world owns the DOM, so it checks the selectors
//
function classSelector(classNames)
{
    return "." + classNames.trim().split(/\s+/).join(".");
}

function registerSelectorDiagnostic(feature, id, selector)
{
    Diagnostics.register(feature, "selector", id, function() { return document.querySelectorAll(selector).length; });
}

function registerUIDiagnostics()
{
    var mainClasses = ["MENU_ITEM_CLASS", "CHAT_ENTRY_CLASS", "INNER_CHAT_PANEL_CLASS", "UNREAD_COUNTER_CLASS",
                       "OUTER_DROPDOWN_CLASS", "DROPDOWN_CLASS", "DROPDOWN_ENTRY_CLASS", "CHAT_MESSAGE_INNER_TEXT_DIV"];
    mainClasses.forEach(function(name)
    {
        if (UIClassNames[name]) registerSelectorDiagnostic("ui", "UIClassNames." + name, classSelector(UIClassNames[name]));
    });
    registerSelectorDiagnostic("ui", "message-node", '[data-testid^="conv-msg"]');
    Diagnostics.register("chat-menu", "hook", "chat-menu-entries", function() { return chatMenuEntriesShown; });
    Diagnostics.register("edits", "selector", "edited-label", function() { return document.getElementsByClassName("incognito-edit-original").length; });
    registerSelectorDiagnostic("contacts", "conversation-header (#main header)", "#main header");
    registerSelectorDiagnostic("hidetag", "composer-footer (#main footer)", "#main footer");
    registerSelectorDiagnostic("hidetag", "sticker-tile (sticker-item)", '[data-testid="sticker-item"]');
    registerSelectorDiagnostic("hidetag", "sticker-menu-item (mi-remove-recent / mi-copy-favorite)", 'li[data-testid="mi-remove-recent-sticker"], li[data-testid="mi-copy-favorite-sticker"]');
    registerSelectorDiagnostic("hidetag", "composer-hidetag-button", ".incognito-composer-button");
    registerSelectorDiagnostic("hidetag", "sticker-hidetag-menu-item", '[data-testid="mi-incognito-sticker-hidetag"]');
    // 0 (unseen) when our item is in the DOM but WhatsApp's animation state left it transparent
    Diagnostics.register("hidetag", "selector", "sticker-hidetag-menu-item-visible", function()
    {
        var items = document.querySelectorAll('[data-testid="mi-incognito-sticker-hidetag"]');
        return Array.prototype.filter.call(items, function(item) { return getComputedStyle(item).opacity != "0"; }).length;
    });
    Diagnostics.register("contacts", "selector", "incognito-header-button", function() { return document.getElementsByClassName("incognito-header-button").length; });
    Diagnostics.register("ui", "hook", "incognito-menu-icon", function() { return document.getElementsByClassName("menu-item-incognito").length; });
}

function requestPageDiagnostics()
{
    return new Promise(function(resolve)
    {
        var requestId = "diag-" + Date.now() + "-" + Math.random();
        var done = false;
        diagnosticsResponses.waitFor(requestId, function(data) { done = true; resolve(data.results || []); });
        setTimeout(function()
        {
            if (!done) resolve([{feature: "core", kind: "hook", id: "page-world", status: "missing", detail: t("diag.pageWorldSilent")}]);
        }, 1500);
        document.dispatchEvent(new CustomEvent("waIncognitoDiagnosticsRequest", { detail: JSON.stringify({messageID: requestId}) }));
    });
}

function escapeHTML(text)
{
    return String(text == null ? "" : text).replace(/[&<>"']/g, function(c)
    {
        return {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c];
    });
}

//
// Edit history (core/edit_tracker.js): a small "Original" button next to WhatsApp's "Edited" label
//
// WhatsApp's own "Edited" label in the languages of this extension (its text varies, so the primary hook is the id set below)
var EDITED_LABEL_WORDS = ["edited", "diedit", "editado", "modifié", "bearbeitet", "изменено", "düzenlendi", "تم التعديل", "संपादित", "編集済み", "已编辑", "已編輯"];

function isEditedLabelText(text)
{
    var value = String(text || "").trim().toLowerCase();
    return value != "" && EDITED_LABEL_WORDS.indexOf(value) > -1;
}

// ids of messages the page world saw being edited (text independent hook)
var editedMessageIds = new Set();

// The per-message element and id of `element`: the nearest ancestor (itself included) whose data-id has the usual
// true_/false_<jid>_<id> shape (3+ parts) or whose data-testid is conv-msg-<id>. A wrapper that holds several messages
// (data-id with one part) must not be taken for the message. Only when nothing better exists does the nearest
// [data-id] / conv-msg element count, as before.
function strictMessageIdOfElement(element)
{
    for (var node = element; node && node.getAttribute; node = node.parentElement)
    {
        var dataId = node.getAttribute("data-id");
        if (dataId)
        {
            var parts = dataId.split("_");
            if (parts.length >= 3) return { holder: node, id: parts[2] };
        }
        var testId = String(node.getAttribute("data-testid") || "");
        if (testId.indexOf("conv-msg-") == 0 && testId.length > 9) return { holder: node, id: testId.slice(9) };
    }
    return null;
}

function messageIdOfElement(element)
{
    var strict = strictMessageIdOfElement(element);
    if (strict) return strict;

    var holder = element.closest ? element.closest("[data-id], [data-testid^='conv-msg']") : null;
    if (!holder) return null;
    var dataId = holder.getAttribute("data-id") || String(holder.getAttribute("data-testid") || "").replace(/^conv-msg-/, "");
    if (!dataId) return null;
    var parts = dataId.split("_");
    return { holder: holder, id: parts.length >= 3 ? parts[2] : dataId };
}

function scanForEditedLabels(root)
{
    if (!root || !root.querySelectorAll) return;
    var candidates = root.children.length == 0 && isEditedLabelText(root.textContent) ? [root] : Array.from(root.querySelectorAll("span"));
    for (var i = 0; i < candidates.length; i++)
    {
        var label = candidates[i];
        if (label.children.length > 0) continue;
        if (!isEditedLabelText(label.textContent)) continue;
        if (window.getComputedStyle(label).visibility === "hidden") continue;
        if (contactToggleFor(chatJidOfMessageElement(label), "saveEdits", saveEdits)) addOriginalButton(label);
    }

    // messages known to be edited get the button even when WhatsApp's label is in a language we do not know
    if (editedMessageIds.size > 0)
    {
        var rows = root.matches && root.matches("[data-id], [data-testid^='conv-msg']") ? [root] : Array.from(root.querySelectorAll("[data-id], [data-testid^='conv-msg']"));
        rows.forEach(function(row)
        {
            var info = strictMessageIdOfElement(row);
            if (info && editedMessageIds.has(info.id)) addOriginalButtonToMessage(info);
        });
    }
}

function makeOriginalButton(messageId)
{
    var button = document.createElement("span");
    button.className = "incognito-edit-original";
    button.setAttribute("role", "button");
    button.tabIndex = 0;
    button.textContent = t("edit.original");
    button.title = t("edit.originalHint");
    function open(e) { e.stopPropagation(); e.preventDefault(); showEditHistory(messageId); }
    button.addEventListener("click", open);
    button.addEventListener("keydown", function(e) { if (e.key == "Enter" || e.key == " ") open(e); });
    return button;
}

// The button counts only while it is really in the DOM: WhatsApp re-renders message rows (for example when a chat is
// entered again) and drops our node, so a remembered flag on the row would hide the button for good.
function hasOriginalButton(container)
{
    return !!(container && container.querySelector && container.querySelector(":scope > .incognito-edit-original"));
}

function labelHasOriginalButton(label)
{
    var next = label && label.nextSibling;
    return !!(next && next.classList && next.classList.contains("incognito-edit-original"));
}

// Exactly one button per edited message. A message can be reached by two paths: next to WhatsApp's "Edited" label, and
// (when the id is known from the page world) in the meta row. Whichever came first used to be invisible to the other
// (the label check only looked at the label's own neighbour), so an edit that arrived while the chat was open could
// leave two buttons side by side. The check is now made on the whole message element, and extras are removed.
function originalButtonsOf(holder)
{
    return holder && holder.querySelectorAll ? Array.from(holder.querySelectorAll(".incognito-edit-original")) : [];
}

function keepOneOriginalButton(holder, keep)
{
    originalButtonsOf(holder).forEach(function(button) { if (button !== keep) button.remove(); });
}

// WhatsApp reserves room at the end of the text for the meta line (Edited, time, ticks): the meta line is a float pulled up into the
// last text line, and the text block holds a HIDDEN copy of the meta items (visibility: hidden) that makes the last line leave
// space for it. Our button is not in that copy, so the float covered the text on short messages. One hidden placeholder of the
// button's width, placed in the hidden copy where the button is in the real meta, fixes that. Found without class names:
// the ancestor of the meta line that sits beside the text block, and the outermost hidden element inside that text block.
// One per message; removed with the button. Does nothing when the structure is not recognised.
var TEXT_TESTID = "[data-testid='selectable-text']";

function findHiddenMetaCopy(meta)
{
    var node = meta;
    while (node.parentElement && !(node.parentElement.querySelector(TEXT_TESTID) && !node.querySelector(TEXT_TESTID))) node = node.parentElement;
    var container = node.parentElement;
    if (!container) return null;
    var textBlock = Array.from(container.children).find(function(child) { return child !== node && child.querySelector(TEXT_TESTID); });
    if (!textBlock) return null;
    var found = null;
    (function walk(element)
    {
        for (var i = 0; i < element.children.length && !found; i++)
        {
            var child = element.children[i];
            if (window.getComputedStyle(child).visibility == "hidden") { found = child; return; }
            walk(child);
        }
    })(textBlock);
    return found;
}

function syncOriginalSpacer(holder)
{
    if (!holder || !holder.querySelectorAll) return;
    var spacers = Array.from(holder.querySelectorAll(".incognito-edit-spacer"));
    var buttons = originalButtonsOf(holder);
    var meta = holder.querySelector("[data-testid='msg-meta']");
    var copy = null;
    try { copy = buttons.length > 0 && meta ? findHiddenMetaCopy(meta) : null; } catch (e) { copy = null; }
    if (!copy)
    {
        spacers.forEach(function(spacer) { spacer.remove(); });
        return;
    }
    var spacer = spacers[0];
    spacers.slice(1).forEach(function(extra) { extra.remove(); });
    if (!spacer)
    {
        spacer = document.createElement("span");
        spacer.className = "incognito-edit-spacer";
        spacer.setAttribute("aria-hidden", "true");
    }
    // the same position as the button has among the items of the real meta line
    var button = buttons[0];
    var siblings = button.parentNode ? Array.from(button.parentNode.children) : [];
    var lastIndex = copy.children.length - (spacer.parentNode === copy ? 1 : 0);
    var index = Math.min(Math.max(siblings.indexOf(button), 0), lastIndex);
    if (spacer.parentNode !== copy || copy.children[index] !== spacer)
    {
        if (spacer.parentNode) spacer.remove();
        copy.insertBefore(spacer, copy.children[index] || null);
    }
    // button width plus its side margins (8px); a text-length estimate until it has been laid out
    var width = button.offsetWidth || String(button.textContent || "").length * 6;
    spacer.style.width = (width + 8) + "px";
}

function addOriginalButton(label)
{
    var strict = strictMessageIdOfElement(label);
    if (strict)
    {
        var existing = originalButtonsOf(strict.holder);
        if (existing.length > 0)
        {
            // the label is the better place: move the button next to it, drop any further ones
            var button = existing[0];
            if (label.nextSibling !== button && label.parentNode) label.parentNode.insertBefore(button, label.nextSibling);
            keepOneOriginalButton(strict.holder, button);
            syncOriginalSpacer(strict.holder);
            return;
        }
        if (label.parentNode) label.parentNode.insertBefore(makeOriginalButton(strict.id), label.nextSibling);
        syncOriginalSpacer(strict.holder);
        return;
    }
    var info = messageIdOfElement(label);
    if (!info) return;
    // no per-message element to count on: one button per label (several edited messages can share a wrapper element)
    if (labelHasOriginalButton(label)) return;
    label.parentNode.insertBefore(makeOriginalButton(info.id), label.nextSibling);
}

// no label found: put the button in the message's meta row (time + ticks), else at the end of the bubble
function addOriginalButtonToMessage(info)
{
    if (!contactToggleFor(chatJidOfMessageElement(info.holder), "saveEdits", saveEdits)) return;
    if (originalButtonsOf(info.holder).length > 0) { keepOneOriginalButton(info.holder, originalButtonsOf(info.holder)[0]); syncOriginalSpacer(info.holder); return; }
    var meta = info.holder.querySelector("[data-testid='msg-meta']");
    var button = makeOriginalButton(info.id);
    if (meta) meta.insertBefore(button, meta.firstChild);
    else info.holder.appendChild(button);
    syncOriginalSpacer(info.holder);
}

document.addEventListener("waIncognitoEdited", function(e)
{
    var data = JSON.parse(e.detail);
    if (!data.targetId) return;
    editedMessageIds.add(data.targetId);
    if (editedMessageIds.size > 5000) editedMessageIds.delete(editedMessageIds.values().next().value);
    if (watchEdits && messagePanel)
    {
        for (const row of messagePanel.querySelectorAll("[data-id]"))
            if (messageIdFromDataId(row.getAttribute("data-id")) === data.targetId)
                addOriginalButtonToMessage({ holder: row, id: data.targetId });
    }
});

function formatEditTime(ts)
{
    try { return new Date(ts).toLocaleString(); }
    catch (e) { return String(ts); }
}

function showEditHistory(messageId)
{
    editHistoryResponses.waitFor(messageId, function(data)
    {
        var html;
        if (!data.edits || data.edits.length == 0)
        {
            html = escapeHTML(t("edit.noData"));
        }
        else
        {
            html = buildEditChain(data.edits).map(function(version)
            {
                var label = version.current ? t("edit.versionCurrent", { n: version.n }) : (version.n == 1 ? t("edit.versionOriginal", { n: version.n }) : t("edit.version", { n: version.n }));
                return "<div style='margin-bottom: 12px'><div style='font-weight: 500'>" + escapeHTML(label) + "</div>" +
                       (version.replacedAt ? "<div style='font-size: 12px; opacity: 0.7'>" + escapeHTML(t("edit.replacedAt", { time: formatEditTime(version.replacedAt) })) + "</div>" : "") +
                       "<div style='white-space: pre-wrap; margin-top: 2px'>" + escapeHTML(version.text) + "</div></div>";
            }).join("");
        }
        WAModal.fire({ title: t("edit.title"), html: html, confirmButtonText: t("common.close") });
    });
    document.dispatchEvent(new CustomEvent("getEditHistory", { detail: JSON.stringify({ messageID: messageId }) }));
}

//
// Chat context menu entries (see chatMenuEntries at the top)
//
document.addEventListener("waIncognitoChatMenuContext", function(e)
{
    var data = JSON.parse(e.detail);
    if (data.context) appendChatMenuEntries(data.context);
});

function appendChatMenuEntries(context)
{
    if (chatMenuEntries.length == 0) return;
    var dropdown = document.getElementsByClassName(UIClassNames.DROPDOWN_CLASS)[0];
    if (!dropdown || dropdown.getElementsByClassName("incognito-chat-menu-entry").length > 0) return;
    var template = dropdown.getElementsByClassName(UIClassNames.DROPDOWN_ENTRY_CLASS)[0];
    if (!template || !template.parentElement) return;

    chatMenuEntries.forEach(function(entry)
    {
        if (entry.needsSendLater && !sendLaterEnabled) return;
        var item = buildChatMenuItem(template, t(entry.labelKey));
        item.addEventListener("click", function(e)
        {
            e.stopPropagation();
            closeChatMenu();
            entry.run(context);
        });
        template.parentElement.appendChild(item);
    });
    chatMenuEntriesShown++;
}

// A menu entry shaped like WhatsApp's own: a clone of an existing item (button[role=menuitem] in the current build)
// with its icon removed and the label replaced; a plain div when the item is not a button.
function buildChatMenuItem(template, label)
{
    var item;
    if (template.tagName == "BUTTON")
    {
        item = template.cloneNode(true);
        var icon = item.querySelector("[aria-hidden='true']");
        if (icon) icon.remove();
        var spans = item.querySelectorAll("span");
        var labelSpan = spans.length > 0 ? spans[spans.length - 1] : null;
        if (labelSpan) labelSpan.textContent = label; else item.textContent = label;
        item.classList.add("incognito-chat-menu-entry");
    }
    else
    {
        item = document.createElement("div");
        item.className = UIClassNames.DROPDOWN_ENTRY_CLASS + " incognito-chat-menu-entry";
        item.setAttribute("role", "button");
        item.textContent = label;
    }
    revealDropdownItem(item);
    return item;
}

// best effort: WhatsApp closes its menus on an outside click or Escape
function closeChatMenu()
{
    try
    {
        document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); // an outside click closes WhatsApp's menu
    }
    catch (e) { /* the menu simply stays open */ }
}

//
// Saved disappearing messages of a chat (core/ephemeral_keeper.js)
//
function mimeToExtension(mimetype)
{
    var map = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "video/mp4": "mp4", "audio/ogg": "ogg",
                "audio/mpeg": "mp3", "audio/mp4": "m4a", "application/pdf": "pdf" };
    var base = String(mimetype || "").split(";")[0].trim().toLowerCase();
    return map[base] || (base.split("/")[1] || "bin").replace(/[^a-z0-9]/g, "");
}

function downloadBase64AsFile(b64, mimetype, fileName)
{
    var binary = atob(b64);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    var url = URL.createObjectURL(new Blob([bytes], { type: mimetype || "application/octet-stream" }));
    var anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(function() { URL.revokeObjectURL(url); }, 10000);
}

function requestEphemeralForChat(context)
{
    return new Promise(function(resolve)
    {
        var requestId = "eph-" + Date.now() + "-" + Math.random();
        ephemeralResponses.waitFor(requestId, resolve);
        setTimeout(function() { resolve({ items: [], timedOut: true }); }, 10500);
        document.dispatchEvent(new CustomEvent("getEphemeralForChat", { detail: JSON.stringify({ messageID: requestId, chatJids: context.jids }) }));
    });
}

async function openEphemeralModal(context)
{
    var data = await requestEphemeralForChat(context);
    var html;
    if (!data.items || data.items.length == 0)
    {
        html = escapeHTML(t("eph.empty", { option: t("opt.keepDisappearing") }));
    }
    else
    {
        html = "<div style='max-height: 50vh; overflow-y: auto; text-align: left'>" + data.items.map(function(item)
        {
            var body = item.text ? "<div style='white-space: pre-wrap'>" + escapeHTML(item.text) + "</div>" : "<i>" + escapeHTML(t("eph.noText")) + "</i>";
            var button = item.hasMedia ?
                "<button class='wam-btn wam-btn-secondary wam-btn-small' style='margin-top: 6px' data-eph-id='" + escapeHTML(item.id) + "' data-eph-mime='" +
                escapeHTML(item.mimetype || "") + "'>" + escapeHTML(t("eph.download", { type: item.mediaType })) + "</button>" : "";
            return "<div style='margin-bottom: 12px'><div style='font-size: 11px; opacity: 0.7'>" + escapeHTML(formatEditTime(item.ts)) + "</div>" + body + button + "</div>";
        }).join("") + "</div>";
    }

    WAModal.fire({
        title: t("eph.title", { name: context.name || "" }),
        html: html,
        width: 600,
        confirmButtonText: t("common.close"),
        didOpen: function(popup)
        {
            popup.addEventListener("click", function(e)
            {
                var target = e.target.closest ? e.target.closest("[data-eph-id]") : null;
                if (!target) return;
                target.disabled = true;
                var requestId = "ephm-" + Date.now() + "-" + Math.random();
                ephemeralMediaResponses.waitFor(requestId, function(reply)
                {
                    target.disabled = false;
                    if (!reply.ok) { target.textContent = t("eph.failed", { error: userErrorText(reply.error) }); return; }
                    downloadBase64AsFile(reply.b64, reply.mimetype, "disappearing-message_" + Date.now() + "." + mimeToExtension(reply.mimetype));
                });
                document.dispatchEvent(new CustomEvent("downloadEphemeralMedia", { detail: JSON.stringify({ messageID: requestId, id: target.dataset.ephId }) }));
            });
        },
    });
}

//
// Chats for the per-contact list, and the open chat (core/chat_menu_context.js answers; names only, never messages)
//
var chatsResponses = createResponseRouter(document, "waIncognitoChatsResult", 8000);
var activeChatResponses = createResponseRouter(document, "waIncognitoActiveChatResult", 4000);

function requestFromPageWorld(router, requestName, prefix, fallback, extra, timeoutMs)
{
    return new Promise(function(resolve)
    {
        var requestId = prefix + "-" + Date.now() + "-" + Math.random();
        var done = false;
        router.waitFor(requestId, function(data) { done = true; resolve(data); });
        setTimeout(function() { if (!done) resolve(fallback); }, timeoutMs || 3000);
        document.dispatchEvent(new CustomEvent(requestName, { detail: JSON.stringify(Object.assign({ messageID: requestId }, extra || {})) }));
    });
}

// The display name of the chat with this jid, "" when the page world does not know it or does not answer in time
var chatNameResponses = createResponseRouter(document, "waIncognitoChatNameResult", 2000);
function requestChatIdentity(jid)
{
    return requestFromPageWorld(chatNameResponses, "waIncognitoChatNameRequest", "name", { name: "", jids: [] }, { jid: jid }, 1500);
}

function requestChatName(jid)
{
    return requestChatIdentity(jid).then(function(data) { return data && typeof data.name == "string" ? data.name : ""; });
}

// The user took over an automatic blue tick (cancelled or replaced it): the contact's autoSchedule rule goes back to its default,
// under every form of the contact's jid (the item only knows one). Best effort, never throws.
async function resetAutoScheduleForJid(jid)
{
    try
    {
        var forms = [];
        function add(other) { var form = normalizeRuleJid(other); if (form && forms.indexOf(form) == -1) forms.push(form); }
        jidCandidates(jid, null).forEach(add);
        try { var identity = await requestChatIdentity(jid); ((identity && identity.jids) || []).forEach(add); }
        catch (lookupError) { /* the item's own forms are enough then */ }
        await setContactRuleForContext({ jids: forms }, "autoSchedule", "default");
    }
    catch (exception) { console.warn("WAIncognito: could not reset the automatic blue tick rule"); }
}

function requestChatContexts()
{
    return requestFromPageWorld(chatsResponses, "waIncognitoChatsRequest", "chats", { chats: [] }).then(function(data) { return data.chats || []; });
}

function requestActiveChatContext()
{
    return requestFromPageWorld(activeChatResponses, "waIncognitoActiveChatRequest", "active", { context: null }).then(function(data) { return data.context || null; });
}

// An "Incognito" button in the header of the open conversation: opens the privacy settings of that contact.
// Hook: the <header> inside #main (verified on the live DOM structure), added once per header element.
function ensureConversationHeaderButton()
{
    var header = document.querySelector("#main header");
    if (!header || header.querySelector(".incognito-header-button")) return;

    var button = document.createElement("button");
    button.type = "button";
    button.className = "incognito-header-button";
    button.title = t("header.button");
    button.setAttribute("aria-label", t("header.button"));
    // the icon is a mask, so it takes the color of the button (WhatsApp's own header icon color in either theme)
    var icon = document.createElement("span");
    icon.className = "incognito-header-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.style.setProperty("--incognito-icon", 'url("' + extensionUrl("images/incognito_gray_24_hollow_9.svg") + '")');
    button.appendChild(icon);
    button.addEventListener("click", async function(e)
    {
        e.stopPropagation();
        var context = await requestActiveChatContext();
        if (context) openContactPrivacyModal(context); // straight to this chat's rule page (people and groups)
        else openSettingsDialog("contacts"); // no chat context: the list, silently
    });
    header.appendChild(button);
}

function sendReceiptNow(jid)
{
    document.dispatchEvent(new CustomEvent("sendReadConfirmationForJid", { detail: JSON.stringify({ jid: jid }) }));
}


setInterval(function() { try { ensureConversationHeaderButton(); refreshHidetagState(); } catch (e) {} }, 2000);

//
// Hidetag (core/hidetag.js in the page world): a message to a group that mentions every member without any "@name" in the text.
// Opt-in through the option hidetagEnabled; the button only exists in group chats.
//
var hidetagPlanResponses = createResponseRouter(document, "waIncognitoHidetagPlanResult", 5000);
var hidetagSendResponses = createResponseRouter(document, "waIncognitoHidetagResult", 45000);
var hidetagEnabledCache = false;
var hidetagActiveContext = null; // the open chat when it is a group (kept fresh by the 2 s tick)
var stickerArmResponses = createResponseRouter(document, "waIncognitoStickerArmResult", 6000);

document.addEventListener("onOptionsUpdate", function(e)
{
    try { var update = JSON.parse(e.detail); if (update && "hidetagEnabled" in update) hidetagEnabledCache = !!update.hidetagEnabled; }
    catch (exception) {}
});

// Keeps the Hidetag state fresh: remembers the open chat when it is a group and drives the composer "@" button (added or removed).
// A leftover "Hidetag" text button of an older build is removed once.
function refreshHidetagState()
{
    var stale = document.querySelector(".incognito-hidetag-button");
    if (stale) stale.remove();
    if (!hidetagEnabledCache)
    {
        hidetagActiveContext = null;
        ensureComposerHidetagButton(); // removes the button
        return;
    }
    requestActiveChatContext().then(function(context)
    {
        hidetagActiveContext = context && context.isGroup ? context : null;
        ensureComposerHidetagButton();
    });
}

// A WhatsApp-style popover next to an element: "who do you mention?" anchor needs getBoundingClientRect(). options.side: "right" | "above" ...
// Its Escape handling is ours: only this popover closes, and the key never reaches WhatsApp (no key events are ever sent to WhatsApp).
var POPOVER_ICONS = {
    all: "<svg viewBox='0 0 24 24' width='20' height='20' fill='none' stroke='currentColor' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round' aria-hidden='true'><path d='M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2'/><circle cx='9' cy='7' r='4'/><path d='M23 21v-2a4 4 0 0 0-3-3.87'/><path d='M16 3.13a4 4 0 0 1 0 7.75'/></svg>",
    selected: "<svg viewBox='0 0 24 24' width='20' height='20' fill='none' stroke='currentColor' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round' aria-hidden='true'><polyline points='9 11 12 14 22 4'/><path d='M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'/></svg>",
};

function showHidetagPopover(anchor, info, onChoose, options)
{
    options = options || {};
    var old = document.querySelector(".wam-popover:not(.wam-closing)"); // one that is fading out does not count
    if (old && old.__close) old.__close();
    var pop = document.createElement("div");
    pop.className = "wam-popover";
    pop.setAttribute("role", "menu");
    pop.setAttribute("aria-label", t("hidetag.popover.title"));
    var arrow = document.createElement("span");
    arrow.className = "wam-popover-arrow";
    pop.appendChild(arrow);
    var title = document.createElement("div");
    title.className = "wam-popover-title";
    title.textContent = t("hidetag.popover.title");
    pop.appendChild(title);
    if (info && info.hasQuote)
    {
        var note = document.createElement("div");
        note.className = "wam-popover-note";
        note.textContent = t("hidetag.reply");
        pop.appendChild(note);
    }
    var closed = false;
    function close()
    {
        if (closed) return;
        closed = true;
        WAMotion.leave(pop, "quick", function() { pop.remove(); });
        document.removeEventListener("mousedown", outside, true);
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("keyup", onKeyUp, true);
        if (options.returnFocus && options.returnFocus.focus) { try { options.returnFocus.focus(); } catch (e) {} }
    }
    pop.__close = close;
    [["all", "hidetag.popover.all"], ["selected", "hidetag.popover.selected"]].forEach(function(pair)
    {
        var item = document.createElement("button");
        item.type = "button";
        item.className = "wam-popover-item";
        item.setAttribute("role", "menuitem");
        item.innerHTML = "<span class='wam-popover-icon'>" + POPOVER_ICONS[pair[0]] + "</span>";
        var label = document.createElement("span");
        label.textContent = t(pair[1]);
        item.appendChild(label);
        item.addEventListener("click", function() { close(); onChoose(pair[0]); });
        pop.appendChild(item);
    });
    document.body.appendChild(pop);

    var rect = anchor.getBoundingClientRect();
    var anchorBox = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
    var placed = placePopover(anchorBox, { width: pop.offsetWidth, height: pop.offsetHeight }, { width: window.innerWidth, height: window.innerHeight },
                              options.side || "above", { gap: 12 });
    pop.style.left = placed.left + "px";
    pop.style.top = placed.top + "px";
    pop.setAttribute("data-side", placed.side);
    pop.style.setProperty("--wam-arrow", placed.arrow + "px");
    WAMotion.enter(pop, "quick");

    function outside(e) { if (!pop.contains(e.target)) close(); }
    // WhatsApp swallows Escape on keydown, so keyup closes too. Either way the key stops here.
    function onKeyDown(e)
    {
        if (!pop.contains(document.activeElement) && e.key != "Escape") return;
        if (e.key == "Escape") { e.stopPropagation(); e.preventDefault(); close(); }
    }
    function onKeyUp(e) { if (e.key == "Escape") { e.stopPropagation(); close(); } }
    document.addEventListener("mousedown", outside, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    pop.addEventListener("keydown", function(e)
    {
        var items = Array.prototype.slice.call(pop.querySelectorAll(".wam-popover-item"));
        var at = items.indexOf(document.activeElement);
        if (e.key == "ArrowDown") { e.preventDefault(); items[(at + 1) % items.length].focus(); }
        else if (e.key == "ArrowUp") { e.preventDefault(); items[(at - 1 + items.length) % items.length].focus(); }
        else if (e.key == "Tab") { e.preventDefault(); items[(at + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus(); }
        e.stopPropagation(); // typing inside the popover never reaches WhatsApp's shortcuts
    });
    var first = pop.querySelector(".wam-popover-item");
    if (first) first.focus({ preventScroll: true });
    return close;
}

var AT_ICON = "<svg viewBox='0 0 24 24' width='22' height='22' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round' aria-hidden='true'><circle cx='12' cy='12' r='4'/><path d='M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94'/></svg>";

// The "@" button in the composer footer, next to the voice/send button. Only in groups and only with hidetagEnabled.
// The flex row of the composer (verified on the live DOM): Attach | Emojis | text box | spacer | voice/send. Found from the text box.
function findComposerRow()
{
    var box = document.querySelector('#main footer [data-testid="conversation-compose-box-input"]');
    var element = box;
    var footer = document.querySelector("#main footer");
    while (element && element !== footer)
    {
        var parent = element.parentElement;
        if (parent && parent.children.length >= 4 && parent.querySelector("button")) return parent;
        element = parent;
    }
    return null;
}

function ensureComposerHidetagButton()
{
    var existing = document.querySelector(".incognito-composer-button");
    var row = findComposerRow();
    if (!hidetagEnabledCache || !hidetagActiveContext || !row)
    {
        if (existing) existing.remove();
        return;
    }
    if (existing && existing.parentElement === row) return;
    if (existing) existing.remove();

    var button = document.createElement("button");
    button.type = "button";
    button.className = "incognito-header-button incognito-composer-button";
    button.title = t("hidetag.composer.tooltip");
    button.setAttribute("aria-label", t("hidetag.composer.tooltip"));
    button.setAttribute("data-testid", "incognito-composer-hidetag");
    button.innerHTML = AT_ICON;
    button.addEventListener("click", function(e) { e.stopPropagation(); e.preventDefault(); onComposerHidetagClick(button); });
    row.insertBefore(button, row.lastElementChild); // right next to the voice/send button
}

async function onComposerHidetagClick(button)
{
    var context = hidetagActiveContext;
    if (!context) return;
    var info = await requestFromPageWorld(hidetagPlanResponses, "waIncognitoHidetagPlan", "hplan", { ok: false, count: 0, big: false }, { jid: context.primaryJid });
    if (!info.ok || info.count == 0) { WAModal.fire({ title: t("hidetag.title"), text: t("hidetag.none"), icon: "info", confirmButtonText: t("common.ok") }); return; }
    if (!info.composerHasText) { openHidetagModal(context); return; } // nothing typed: the full window

    showHidetagPopover(button, info, async function(choice)
    {
        var selected = null;
        if (choice == "selected")
        {
            selected = await openHidetagModal(context, { pickOnly: true });
            if (!selected) return;
        }
        var result = await requestFromPageWorld(hidetagSendResponses, "waIncognitoHidetagFromComposer", "hcomp", { ok: false, error: "no-answer" },
                                                { jid: context.primaryJid, selected: selected }, 40000);
        if (result.ok) WAModal.fire({ title: t("hidetag.sent", { n: result.count || info.count }), icon: "success", toast: true, timer: 6000 });
        else WAModal.fire({ title: t("hidetag.failed", { error: hidetagErrorText(result.error) }), icon: "error", toast: true, timer: 8000 });
    }, { side: "above", returnFocus: button });
}

//
// Sticker menu: a third item "Send with Hidetag" in the right-click menu of a sticker. The page world is armed for one send, then the
// remembered sticker tile is clicked so WhatsApp's own send path runs (core/hidetag.js adds the mentions).
//
var lastStickerTile = null; // {el, key, index} of the tile that was right-clicked

function stickerTileKey(tile)
{
    var image = tile.querySelector("img");
    return image ? (image.getAttribute("src") || "") : "";
}

document.addEventListener("contextmenu", function(e)
{
    var tile = e.target && e.target.closest ? e.target.closest('[data-testid="sticker-item"]') : null;
    if (!tile) return;
    var tiles = Array.prototype.slice.call(document.querySelectorAll('[data-testid="sticker-item"]'));
    lastStickerTile = { el: tile, key: stickerTileKey(tile), index: tiles.indexOf(tile) };
}, true);

// the remembered tile, or the same sticker found again when WhatsApp re-rendered the panel; null when it is gone
function resolveStickerTile(saved)
{
    if (!saved) return null;
    if (document.contains(saved.el)) return saved.el;
    var tiles = Array.prototype.slice.call(document.querySelectorAll('[data-testid="sticker-item"]'));
    if (saved.key)
    {
        var same = tiles.filter(function(tile) { return stickerTileKey(tile) == saved.key; });
        if (same.length > 0) return same[0];
    }
    return null;
}

function stickerMenuItems(root)
{
    return root.querySelectorAll ? root.querySelectorAll('li[data-testid="mi-remove-recent-sticker"], li[data-testid="mi-copy-favorite-sticker"]') : [];
}

// WhatsApp sizes its menu for its own items: grow every clipped ancestor so our item is visible, and keep the menu on screen
function fitStickerMenu(item)
{
    try
    {
        revealDropdownItem(item); // re-applied on every pass: a re-render must not leave the item at opacity 0
        var popup = item.parentElement;
        while (popup && popup !== document.body && ["absolute", "fixed"].indexOf(getComputedStyle(popup).position) == -1) popup = popup.parentElement;
        var itemBottom = item.getBoundingClientRect().bottom;
        var element = item.parentElement;
        while (element && element !== document.body)
        {
            var rect = element.getBoundingClientRect();
            if (rect.bottom < itemBottom - 1 || element.scrollHeight > element.clientHeight + 1)
            {
                element.style.setProperty("height", "auto", "important");
                element.style.setProperty("max-height", "none", "important");
                element.style.setProperty("overflow", "visible", "important");
            }
            if (element === popup) break;
            element = element.parentElement;
        }
        if (popup)
        {
            var box = popup.getBoundingClientRect();
            var fit = menuFit({ bottom: box.bottom }, itemBottom, window.innerHeight, 8);
            if (fit.shiftUp > 0 && !popup.dataset.incognitoShifted)
            {
                popup.dataset.incognitoShifted = "true";
                popup.style.top = (parseFloat(popup.style.top) || box.top) - fit.shiftUp + "px";
            }
        }
    }
    catch (e) { /* the menu stays as WhatsApp made it */ }
}

function addStickerHidetagItem(sample)
{
    var container = sample.closest("ul") || sample.parentElement;
    if (!hidetagEnabledCache || !hidetagActiveContext || !lastStickerTile) return;
    if (container.querySelector('[data-testid="mi-incognito-sticker-hidetag"]')) return;

    var holder = sample.parentElement; // the wrapper of one item; clone it so the classes match WhatsApp's items
    var copy = holder.cloneNode(true);
    var li = copy.querySelector("li") || copy;
    li.setAttribute("data-testid", "mi-incognito-sticker-hidetag");
    revealDropdownItem(li);
    revealDropdownItem(copy);
    var spans = li.querySelectorAll("span");
    var label = Array.prototype.filter.call(spans, function(span) { return span.getAttribute("aria-hidden") != "true" && !span.querySelector("svg") && span.children.length == 0; })[0];
    if (label) label.textContent = t("hidetag.sticker.menu");
    var iconHolder = li.querySelector("span[aria-hidden]");
    if (iconHolder) iconHolder.innerHTML = AT_ICON;
    li.addEventListener("click", function(e)
    {
        e.stopPropagation();
        // everything is captured first: WhatsApp may close its menu as soon as our popover takes focus
        var saved = lastStickerTile;
        var rect = li.getBoundingClientRect();
        startStickerHidetag(saved, { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height });
    });
    holder.parentElement.appendChild(copy);
    [0, 60, 200].forEach(function(delay) { setTimeout(function() { if (document.contains(li)) fitStickerMenu(li); }, delay); });
}

async function startStickerHidetag(saved, rect)
{
    var context = hidetagActiveContext;
    if (!context || !saved) return;
    var anchor = { getBoundingClientRect: function() { return rect; } };
    showHidetagPopover(anchor, { hasQuote: false }, async function(choice)
    {
        var selected = null;
        if (choice == "selected")
        {
            selected = await openHidetagModal(context, { pickOnly: true });
            if (!selected) return;
        }
        var armed = await requestFromPageWorld(stickerArmResponses, "waIncognitoStickerArm", "sarm", { ok: false, error: "no-answer" }, { jid: context.primaryJid, selected: selected });
        if (!armed.ok) { WAModal.fire({ title: t("hidetag.failed", { error: hidetagErrorText(armed.error) }), icon: "error", toast: true, timer: 8000 }); return; }
        var tile = resolveStickerTile(saved);
        if (tile) tile.click(); // outside WhatsApp's menu, so it closes by itself; the send wrapper adds the mentions
        else WAModal.fire({ title: t("hidetag.sticker.gone"), icon: "info", toast: true, timer: 6000 });
    }, { side: "right" });
}

new MutationObserver(function(mutations)
{
    if (!hidetagEnabledCache) return;
    for (var i = 0; i < mutations.length; i++)
    {
        var added = mutations[i].addedNodes;
        for (var j = 0; j < added.length; j++)
        {
            if (added[j].nodeType != 1) continue;
            var items = stickerMenuItems(added[j]);
            if (items.length > 0) { try { addStickerHidetagItem(items[0]); } catch (e) { console.warn("WAIncognito: sticker menu item failed"); } return; }
            if (added[j].matches && added[j].matches('li[data-testid="mi-remove-recent-sticker"], li[data-testid="mi-copy-favorite-sticker"]')) { try { addStickerHidetagItem(added[j]); } catch (e) {} return; }
        }
    }
}).observe(document.body, { childList: true, subtree: true });

function hidetagErrorText(error)
{
    return userErrorText(error);
}

async function openHidetagFromActiveChat()
{
    if (!hidetagEnabledCache) { WAModal.fire({ title: t("hidetag.title"), text: t("hidetag.disabled"), icon: "info", confirmButtonText: t("common.ok") }); return; }
    var context = await requestActiveChatContext();
    if (!context || !context.isGroup) { WAModal.fire({ title: t("hidetag.title"), text: t("hidetag.notGroup"), icon: "info", confirmButtonText: t("common.ok") }); return; }
    openHidetagModal(context);
}

// last selection per group, kept in chrome.storage.local["hidetagSelection"] = {groupJid: [memberId...]}
async function loadHidetagSelection(groupJid)
{
    var stored = await extensionStorageGet(["hidetagSelection"]);
    var all = stored.hidetagSelection || {};
    return Array.isArray(all[groupJid]) ? all[groupJid] : [];
}

async function saveHidetagSelection(groupJid, ids)
{
    var stored = await extensionStorageGet(["hidetagSelection"]);
    var all = stored.hidetagSelection || {};
    all[groupJid] = ids;
    await extensionStorageSet({ hidetagSelection: all });
}

// members filtered by a search text (names only)
function filterHidetagMembers(members, query)
{
    var needle = String(query || "").trim().toLowerCase();
    return needle ? members.filter(function(member) { return member.name.toLowerCase().indexOf(needle) > -1; }) : members;
}

// opts.pickOnly: only choose members and return their ids (or null), used by the composer button and the sticker menu
async function openHidetagModal(context, opts)
{
    opts = opts || {};
    if (!context || !context.isGroup) { WAModal.fire({ title: t("hidetag.title"), text: t("hidetag.notGroup"), icon: "info", confirmButtonText: t("common.ok") }); return; }
    var plan = await requestFromPageWorld(hidetagPlanResponses, "waIncognitoHidetagPlan", "hplan", { ok: false, count: 0, big: false }, { jid: context.primaryJid, withMembers: true });
    if (!plan.ok || plan.count == 0)
    {
        WAModal.fire({ title: t("hidetag.title"), text: t("hidetag.none"), icon: "info", confirmButtonText: t("common.ok") });
        return;
    }
    var members = plan.members || [];
    var known = {};
    members.forEach(function(member) { known[member.id] = true; });
    var chosen = {};
    (await loadHidetagSelection(context.primaryJid)).forEach(function(id) { if (known[id]) chosen[id] = true; });
    var mode = opts.pickOnly ? "selected" : "all";

    var typed = await WAModal.fire({
        title: t("hidetag.title"),
        html: "<div style='font-size: 14px'><b>" + escapeHTML(context.name) + "</b></div>" +
              "<div class='wam-segmented wam-hidetag-mode' role='radiogroup'" + (opts.pickOnly ? " hidden" : "") + " aria-label='" + escapeHTML(t("hidetag.mode.label")) + "' style='margin-top: 10px'>" +
              "<button type='button' class='wam-seg' role='radio' data-mode='all'>" + escapeHTML(t("hidetag.mode.all")) + "</button>" +
              "<button type='button' class='wam-seg' role='radio' data-mode='selected'>" + escapeHTML(t("hidetag.mode.selected")) + "</button></div>" +
              "<div class='wam-validation' id='incognito-hidetag-warning' style='margin-top: 10px' role='note'></div>" +
              "<div id='incognito-hidetag-picker' class='wam-picker' hidden>" +
              "<div class='wam-picker-bar'><input type='search' id='incognito-hidetag-search' class='wam-input' placeholder='" + escapeHTML(t("hidetag.search")) + "' aria-label='" + escapeHTML(t("hidetag.search")) + "'>" +
              "<div class='wam-picker-actions'><button type='button' class='wam-btn wam-btn-secondary wam-btn-small' id='incognito-hidetag-all'>" + escapeHTML(t("hidetag.selectAll")) + "</button>" +
              "<button type='button' class='wam-btn wam-btn-secondary wam-btn-small' id='incognito-hidetag-none'>" + escapeHTML(t("hidetag.clear")) + "</button></div></div>" +
              "<div id='incognito-hidetag-list' class='wam-picker-list' role='listbox' aria-multiselectable='true' aria-label='" + escapeHTML(t("hidetag.members.label")) + "'></div></div>" +
              (plan.hasQuote && !opts.pickOnly ? "<label class='wam-check-row'><input type='checkbox' id='incognito-hidetag-reply' class='wam-checkbox' checked><span>" + escapeHTML(t("hidetag.reply")) + "</span></label>" : "") +
              "<textarea id='incognito-hidetag-text' class='wam-textarea'" + (opts.pickOnly ? " hidden" : "") + " placeholder='" + escapeHTML(t("hidetag.placeholder")) + "' aria-label='" + escapeHTML(t("hidetag.placeholder")) + "' style='margin: 10px 0'></textarea>" +
              "<div id='incognito-hidetag-count' class='wam-picker-count' role='status'></div>" +
              (plan.big ? "<div class='wam-validation' id='incognito-hidetag-big' style='margin-top: 8px'>" + escapeHTML(t("hidetag.big", { n: plan.count })) + "</div>" : ""),
        width: 560,
        showCancelButton: true,
        confirmButtonText: opts.pickOnly ? t("hidetag.pick.confirm") : t("hidetag.continue"),
        cancelButtonText: t("common.cancel"),
        didOpen: function(popup)
        {
            var warning = popup.querySelector("#incognito-hidetag-warning");
            var picker = popup.querySelector("#incognito-hidetag-picker");
            var list = popup.querySelector("#incognito-hidetag-list");
            var search = popup.querySelector("#incognito-hidetag-search");
            var count = popup.querySelector("#incognito-hidetag-count");
            var confirm = popup.querySelector(".wam-footer .wam-btn-primary");
            var big = popup.querySelector("#incognito-hidetag-big");
            var modeButtons = Array.prototype.slice.call(popup.querySelectorAll(".wam-hidetag-mode .wam-seg"));
            var PAGE = 120; // rows are added in pages while scrolling, so a group of hundreds stays fast
            var visible = [];
            var rendered = 0;

            function chosenCount() { return Object.keys(chosen).length; }

            function appendRows()
            {
                var end = Math.min(rendered + PAGE, visible.length);
                for (; rendered < end; rendered++)
                {
                    var member = visible[rendered];
                    var row = document.createElement("div");
                    row.className = "wam-pick" + (chosen[member.id] ? " wam-pick-on" : "");
                    row.setAttribute("role", "option");
                    row.setAttribute("aria-selected", chosen[member.id] ? "true" : "false");
                    row.tabIndex = rendered == 0 ? 0 : -1;
                    row.dataset.id = member.id;
                    var avatar = contactAvatar(member.name);
                    var circle = document.createElement("span");
                    circle.className = "wam-avatar wam-avatar-small";
                    circle.textContent = avatar.letter;
                    circle.style.setProperty("--wam-avatar-hue", String(avatar.hue));
                    circle.setAttribute("aria-hidden", "true");
                    var text = document.createElement("span");
                    text.className = "wam-pick-text";
                    var name = document.createElement("span");
                    name.className = "wam-pick-name";
                    name.textContent = member.name;
                    var sub = document.createElement("span");
                    sub.className = "wam-pick-sub";
                    sub.textContent = member.masked || "";
                    text.appendChild(name);
                    text.appendChild(sub);
                    var check = document.createElement("span");
                    check.className = "wam-check";
                    check.setAttribute("aria-hidden", "true");
                    check.innerHTML = "<svg viewBox='0 0 24 24' width='14' height='14'><polyline points='20 6 9 17 4 12' fill='none' stroke='currentColor' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'/></svg>";
                    row.appendChild(circle);
                    row.appendChild(text);
                    row.appendChild(check);
                    list.appendChild(row);
                }
            }

            function renderList()
            {
                list.textContent = "";
                visible = filterHidetagMembers(members, search.value);
                rendered = 0;
                appendRows();
            }

            function toggle(row)
            {
                var id = row.dataset.id;
                if (chosen[id]) delete chosen[id]; else chosen[id] = true;
                row.classList.toggle("wam-pick-on", !!chosen[id]);
                row.setAttribute("aria-selected", chosen[id] ? "true" : "false");
                refresh();
            }

            function refresh()
            {
                modeButtons.forEach(function(button)
                {
                    var active = button.dataset.mode == mode;
                    button.setAttribute("aria-checked", active ? "true" : "false");
                    button.tabIndex = active ? 0 : -1;
                    button.classList.toggle("wam-seg-active", active);
                });
                picker.hidden = mode != "selected";
                warning.textContent = mode == "selected" ? t("hidetag.warningSelected") : t("hidetag.warning");
                count.textContent = mode == "selected" ? t("hidetag.selectedCount", { n: chosenCount(), m: members.length }) : t("hidetag.count", { n: plan.count });
                if (big) big.hidden = mode == "selected" && chosenCount() <= 256;
                confirm.disabled = mode == "selected" && chosenCount() == 0;
            }

            function setMode(next)
            {
                mode = next;
                if (mode == "selected") renderList();
                refresh();
            }

            modeButtons.forEach(function(button, index)
            {
                button.addEventListener("click", function() { setMode(button.dataset.mode); });
                button.addEventListener("keydown", function(e)
                {
                    var step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
                    if (!step) return;
                    e.preventDefault();
                    var target = modeButtons[(index + step + modeButtons.length) % modeButtons.length];
                    setMode(target.dataset.mode);
                    target.focus();
                });
            });

            list.addEventListener("click", function(e) { var row = e.target.closest(".wam-pick"); if (row) toggle(row); });
            list.addEventListener("keydown", function(e)
            {
                var row = e.target.closest(".wam-pick");
                if (!row) return;
                if (e.key == " " || e.key == "Enter") { e.preventDefault(); toggle(row); return; }
                var rows = Array.prototype.slice.call(list.querySelectorAll(".wam-pick"));
                var at = rows.indexOf(row);
                var next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key];
                if (next == null) return;
                e.preventDefault();
                if (next >= rows.length - 1 && rendered < visible.length) { appendRows(); rows = Array.prototype.slice.call(list.querySelectorAll(".wam-pick")); }
                var target = rows[Math.max(0, Math.min(next, rows.length - 1))];
                rows.forEach(function(r) { r.tabIndex = -1; });
                target.tabIndex = 0;
                target.focus();
            });
            list.addEventListener("scroll", function() { if (list.scrollTop + list.clientHeight >= list.scrollHeight - 80 && rendered < visible.length) appendRows(); });

            search.addEventListener("input", renderList);
            popup.querySelector("#incognito-hidetag-all").addEventListener("click", function()
            {
                filterHidetagMembers(members, search.value).forEach(function(member) { chosen[member.id] = true; });
                renderList(); refresh();
            });
            popup.querySelector("#incognito-hidetag-none").addEventListener("click", function() { chosen = {}; renderList(); refresh(); });
            renderList();
            refresh();
        },
        preConfirm: function()
        {
            var text = opts.pickOnly ? "" : document.getElementById("incognito-hidetag-text").value;
            if (!opts.pickOnly && !text.trim()) { WAModal.showValidationMessage(t("hidetag.empty")); return false; }
            if (mode == "selected" && Object.keys(chosen).length == 0) { WAModal.showValidationMessage(t("hidetag.noneSelected")); return false; }
            var replyBox = document.getElementById("incognito-hidetag-reply");
            return { text: text, mode: mode, selected: mode == "selected" ? Object.keys(chosen) : null, reply: !!(replyBox && replyBox.checked) };
        },
    });
    if (!typed.isConfirmed) return opts.pickOnly ? null : undefined;
    if (opts.pickOnly)
    {
        saveHidetagSelection(context.primaryJid, typed.value.selected);
        return typed.value.selected;
    }

    var targetCount = typed.value.mode == "selected" ? typed.value.selected.length : plan.count;
    var confirmed = await WAModal.fire({
        title: t("hidetag.confirmTitle"),
        text: typed.value.mode == "selected" ? t("hidetag.confirmTextSelected", { n: targetCount }) : t("hidetag.confirmText", { n: targetCount }),
        icon: "warning",
        showCancelButton: true,
        confirmButtonText: t("hidetag.send"),
        cancelButtonText: t("common.cancel"),
    });
    if (!confirmed.isConfirmed) return;

    if (typed.value.mode == "selected") saveHidetagSelection(context.primaryJid, typed.value.selected);
    var result = await requestFromPageWorld(hidetagSendResponses, "waIncognitoHidetagSend", "hsend", { ok: false, error: "no-answer" },
                                            { jid: context.primaryJid, text: typed.value.text, dryRun: false, selected: typed.value.selected, reply: typed.value.reply }, 40000);
    if (result.ok) WAModal.fire({ title: t("hidetag.sent", { n: result.count || targetCount }), icon: "success", toast: true, timer: 6000 });
    else WAModal.fire({ title: t("hidetag.failed", { error: hidetagErrorText(result.error) }), icon: "error", toast: true, timer: 8000 });
}

//
// Per-contact privacy (core/contact_rules.js). Rules live in chrome.storage.local["contactRules"] (background.js)
// and are pushed to the page world with onContactRulesUpdate.
//
function pushContactRules(rules)
{
    contactRulesCache = rules || {};
    document.dispatchEvent(new CustomEvent("onContactRulesUpdate", { detail: JSON.stringify(contactRulesCache) }));
}

function loadAndPushContactRules()
{
    safeSendMessage({ name: "getContactRules" }, function(rules) { pushContactRules(rules); });
}

function sendBackgroundMessage(message)
{
    return new Promise(function(resolve) { if (!safeSendMessage(message, resolve)) resolve(null); });
}

// The per-contact settings open as a page inside the big popup (core/settings_dialog.js)
function openContactPrivacyModal(context)
{
    openSettingsDialog({ category: "contacts", contact: context });
    return Promise.resolve();
}

// Stores one rule under every known form of the contact's JID (PN and LID); "default" removes it.
async function setContactRuleForContext(context, field, value)
{
    var rules = contactRulesCache;
    for (var i = 0; i < context.jids.length; i++)
        rules = await sendBackgroundMessage({ name: "setContactRule", jid: context.jids[i], field: field, value: value });
    pushContactRules(rules);
}

// The per-contact dialog saved the autoSchedule rule: the chat's automatic tick follows at once (not at the next blocked receipt).
// minutes > 0: one automatic tick under the primary jid, replacing any tick of the chat (the latest action wins, other jid forms
// are cancelled). Otherwise (default / follow global, or all rules reset): the chat's AUTOMATIC tick is cancelled, manual ones stay.
// Called only by that dialog. The other code that writes this rule (resetAutoScheduleForJid, the ticks-only overwrite, the Settings
// cancel) calls setContactRuleForContext directly and never comes here, so nothing loops and a manual tick they just made stays.
async function syncAutoTickWithRule(context, minutes)
{
    try
    {
        var forms = context.jids.map(normalizeRuleJid);
        var ticks = receiptScheduler.list().filter(function(item) { return forms.indexOf(normalizeRuleJid(item.jid)) > -1; });
        if (minutes > 0)
        {
            for (var i = 0; i < ticks.length; i++)
                if (ticks[i].jid != context.primaryJid) await receiptScheduler.cancel(ticks[i].jid);
            await receiptScheduler.schedule(context.primaryJid, Date.now() + minutes * 60 * 1000, context.name, { auto: true });
        }
        else
        {
            for (var j = 0; j < ticks.length; j++)
                if (ticks[j].auto) await receiptScheduler.cancel(ticks[j].jid);
        }
    }
    catch (exception) { console.warn("WAIncognito: could not update the automatic blue tick"); }
}

async function resetContactRulesForContext(context)
{
    var rules = await sendBackgroundMessage({ name: "clearContactRules", jids: context.jids });
    pushContactRules(rules);
}

// ---- consumers of the per-contact rules in this world ----

function chatJidOfMessageElement(element)
{
    var holder = element && element.closest ? element.closest("[data-id]") : null;
    var parts = holder ? String(holder.getAttribute("data-id")).split("_") : [];
    return parts.length >= 3 ? parts[1] : null;
}

function contactToggleFor(jid, field, globalValue)
{
    if (!jid || typeof resolveToggle != "function") return globalValue;
    return resolveToggle(contactRules, jidCandidates(jid, null), field, globalValue);
}

// A conversation can blur its own messages, media and avatars, or opt out of a global blur: attributes on #main (styles.css)
var contactBlurTimer = null;
function applyContactBlur()
{
    var main = document.getElementById("main");
    if (!main) return;
    if (typeof contactRules == "undefined" || Object.keys(contactRules).length == 0)
    {
        main.removeAttribute("data-incognito-blur");
        main.removeAttribute("data-incognito-noblur");
        return;
    }
    requestActiveChatContext().then(function(context)
    {
        var blur = [], noblur = [];
        if (context)
        {
            var candidates = context.jids;
            [["messages", "blurMessages"], ["media", "blurMedia"], ["avatars", "blurAvatars"]].forEach(function(pair)
            {
                var value = contactRuleValue(contactRules, candidates, pair[1]);
                if (value == "on") blur.push(pair[0]);
                else if (value == "off") noblur.push(pair[0]);
            });
        }
        main = document.getElementById("main");
        if (!main) return;
        if (blur.length) main.setAttribute("data-incognito-blur", blur.join(" ")); else main.removeAttribute("data-incognito-blur");
        if (noblur.length) main.setAttribute("data-incognito-noblur", noblur.join(" ")); else main.removeAttribute("data-incognito-noblur");
    });
}
setInterval(function() { try { applyContactBlur(); } catch (e) {} }, 1500);

// Blue ticks that were held back are scheduled automatically for contacts with an "autoSchedule" rule
document.addEventListener("onReadConfirmationBlocked", function(e)
{
    try
    {
        var jid = String(e.detail);
        var minutes = Number(resolveChoice(contactRules, jidCandidates(jid, null), "autoSchedule", 0));
        if (!(minutes > 0)) return;
        var candidates = jidCandidates(jid, null);
        var isScheduled = function() { return receiptScheduler.list().some(function(item) { return candidates.indexOf(item.jid) > -1; }); };
        if (isScheduled()) return;
        var dueAt = Date.now() + minutes * 60 * 1000;
        // the name only makes the list readable: scheduling never waits longer than the short lookup, and works without it
        requestChatName(jid).catch(function() { return ""; }).then(function(name)
        {
            if (!isScheduled()) receiptScheduler.schedule(jid, dueAt, name, { auto: true });
        }).catch(function() { console.warn("WAIncognito: could not auto-schedule the blue ticks"); });
    }
    catch (exception) { console.warn("WAIncognito: could not auto-schedule the blue ticks"); }
});

//
// Scheduled blue ticks (core/receipt_scheduler.js)
//
document.addEventListener("onScheduleReceiptClick", function(e)
{
    var data = JSON.parse(e.detail);
    if (data.context && sendLaterEnabled) openScheduleMessageModal(data.context, "ticks");
});


//
// Scheduled messages (core/send_scheduler.js). The page world sends through WhatsApp's own function.
//
function showScheduleToast(title, icon)
{
    WAModal.fire({ toast: true, position: "bottom-end", icon: icon, title: title, showConfirmButton: false, timer: 7000 });
}

function sendTextViaPageWorld(message)
{
    return new Promise(function(resolve)
    {
        var requestId = "send-" + Date.now() + "-" + Math.random();
        var finished = false;
        function finish(result)
        {
            if (finished) return;
            finished = true;
            if (!result.ok) showScheduleToast(t("sched.failed", { error: userErrorText(result.error) }), "error");
            resolve(result);
        }
        sendTextResponses.waitFor(requestId, finish);
        setTimeout(function() { finish({ ok: false, error: "no-answer" }); }, 30000);
        document.dispatchEvent(new CustomEvent("waIncognitoSendText", { detail: JSON.stringify({ id: requestId, jid: message.jid, text: message.text }) }));
    });
}

function toDateTimeLocalValue(ms)
{
    var date = new Date(ms);
    function pad(n) { return (n < 10 ? "0" : "") + n; }
    return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + "T" + pad(date.getHours()) + ":" + pad(date.getMinutes());
}

function scheduledMessagesHTML(items, receipts)
{
    receipts = receipts || [];
    if (items.length == 0 && receipts.length == 0) return "";
    var receiptRows = receipts.map(function(item)
    {
        return "<div style='margin-top: 6px'>" + escapeHTML(formatEditTime(item.dueAt)) + "<br><span style='opacity: 0.8'>" + escapeHTML(t("sched.later.ticksOnly")) + "</span> " +
               "<button class='wam-btn wam-btn-secondary wam-btn-small' style='margin-left: 8px' data-rcpt-cancel='" + escapeHTML(item.jid) + "'>" + escapeHTML(t("common.cancel")) + "</button></div>";
    }).join("");
    return "<div style='margin-top: 12px; font-size: 13px'><b>" + escapeHTML(t("sched.list")) + "</b>" + receiptRows + items.map(function(item)
    {
        var status = item.status == "error" ? " " + escapeHTML(t("sched.error", { error: userErrorText(item.error) })) : (item.status == "overdue" ? " " + escapeHTML(t("sched.overdueTag")) : "");
        return "<div style='margin-top: 6px'>" + escapeHTML(formatEditTime(item.dueAt)) + status + "<br><span style='opacity: 0.8'>" +
               escapeHTML(item.text.length > 60 ? item.text.slice(0, 60) + "…" : item.text) + "</span> " +
               "<button class='wam-btn wam-btn-secondary wam-btn-small' style='margin-left: 8px' data-sched-cancel='" + escapeHTML(item.id) + "'>" + escapeHTML(t("common.cancel")) + "</button></div>";
    }).join("") + "</div>";
}

function readOptions()
{
    return new Promise(function(resolve) { safeSendMessage({ name: "getOptions" }, function(options) { resolve(options || {}); }); });
}

// "Send later": one dialog for the open chat: message, time (presets or custom), blue ticks toggle, this chat's list.
async function openScheduleMessageModal(context, mode)
{
    var withMessage = mode != "ticks";
    var mine = sendScheduler.list().filter(function(item) { return context.jids.indexOf(item.jid) > -1; });
    var mineReceipts = receiptScheduler.list().filter(function(item) { return context.jids.indexOf(item.jid) > -1; });
    // the blue ticks toggle starts on when this chat's read receipts are held back (its own rule, else the global option)
    var options = await readOptions();
    var ticksDefault = typeof resolveRule == "function" ? resolveRule(contactRules, context.jids, "readReceipts", !!options.readConfirmationsHook) : false;

    await WAModal.fire({
        title: t("sched.later.title"),
        html: "<div style='text-align: left; font-size: 14px'><b>" + escapeHTML(context.name) + "</b></div>" +
              "<label style='display: flex; gap: 8px; align-items: center; font-size: 14px; margin-top: 8px; text-align: left'>" +
                  "<input type='checkbox' id='incognito-sched-withmsg'" + (withMessage ? " checked" : "") + "> <span>" + escapeHTML(t("sched.later.withMessage")) + "</span></label>" +
              "<textarea id='incognito-sched-text' class='wam-textarea' placeholder='" + escapeHTML(t("sched.placeholder")) + "' style='margin: 8px 0" + (withMessage ? "" : "; display: none") + "'></textarea>" +
              "<select id='incognito-sched-preset' class='wam-select' style='margin: 0 0 8px 0'>" +
                  "<option value='10m'>" + escapeHTML(t("sched.later.p10m")) + "</option>" +
                  "<option value='1h'>" + escapeHTML(t("sched.later.p1h")) + "</option>" +
                  "<option value='tomorrow'>" + escapeHTML(t("sched.later.pTomorrow")) + "</option>" +
                  "<option value='custom'>" + escapeHTML(t("sched.later.pCustom")) + "</option></select>" +
              "<input type='datetime-local' id='incognito-sched-time' class='wam-input' style='margin: 0; display: none' value='" + toDateTimeLocalValue(Date.now() + 10 * 60 * 1000) + "'>" +
              "<label style='display: flex; gap: 8px; align-items: center; font-size: 14px; margin-top: 8px; text-align: left'>" +
                  "<input type='checkbox' id='incognito-sched-ticks'" + ((ticksDefault || !withMessage) ? " checked" : "") + (withMessage ? "" : " disabled") + "> <span>" + escapeHTML(t("sched.later.ticks")) + "</span></label>" +
              "<div style='font-size: 12px; opacity: 0.8; margin-top: 8px'>" + escapeHTML(t("sched.later.hint")) + "</div>" +
              "<div id='incognito-sched-list'>" + scheduledMessagesHTML(mine, mineReceipts) + "</div>",
        width: 560,
        showCancelButton: true,
        confirmButtonText: t("sched.later.confirm"),
        cancelButtonText: t("common.close"),
        didOpen: function(popup)
        {
            var preset = document.getElementById("incognito-sched-preset");
            var withMsg = document.getElementById("incognito-sched-withmsg");
            var ticks = document.getElementById("incognito-sched-ticks");
            withMsg.addEventListener("change", function()
            {
                document.getElementById("incognito-sched-text").style.display = withMsg.checked ? "" : "none";
                if (!withMsg.checked) ticks.checked = true;
                ticks.disabled = !withMsg.checked;
            });
            preset.addEventListener("change", function()
            {
                document.getElementById("incognito-sched-time").style.display = preset.value == "custom" ? "" : "none";
            });
            popup.addEventListener("click", async function(e)
            {
                var rcptButton = e.target.closest ? e.target.closest("[data-rcpt-cancel]") : null;
                if (rcptButton)
                {
                    var cancelJid = rcptButton.dataset.rcptCancel;
                    var wasAuto = receiptScheduler.list().some(function(item) { return item.jid == cancelJid && item.auto; });
                    await receiptScheduler.cancel(cancelJid);
                    if (wasAuto) resetAutoScheduleForJid(cancelJid); // the user's own cancel: the rule is off again
                    rcptButton.parentElement.remove();
                    return;
                }
                var button = e.target.closest ? e.target.closest("[data-sched-cancel]") : null;
                if (!button) return;
                await sendScheduler.cancel(button.dataset.schedCancel);
                button.parentElement.remove();
            });
        },
        preConfirm: function()
        {
            var onlyTicks = !document.getElementById("incognito-sched-withmsg").checked;
            var text = onlyTicks ? "" : document.getElementById("incognito-sched-text").value;
            var choice = document.getElementById("incognito-sched-preset").value;
            var dueAt = choice == "custom" ? new Date(document.getElementById("incognito-sched-time").value).getTime() : resolveSendLaterPreset(choice, Date.now());
            if (!onlyTicks && !text.trim()) { WAModal.showValidationMessage(t("sched.err.empty")); return false; }
            if (!isFinite(dueAt) || dueAt < Date.now() + 5000) { WAModal.showValidationMessage(t("sched.err.future")); return false; }
            return { onlyTicks: onlyTicks, text: text, dueAt: dueAt, alsoReceipt: document.getElementById("incognito-sched-ticks").checked };
        },
    }).then(async function(result)
    {
        if (!result.isConfirmed) return;
        if (result.value.onlyTicks)
        {
            // taking over an automatic tick: it becomes a manual one (the same contact keeps one tick) and the rule is off again
            var autoTicks = receiptScheduler.list().filter(function(item) { return item.auto && context.jids.indexOf(item.jid) > -1; });
            for (var k = 0; k < autoTicks.length; k++)
                if (autoTicks[k].jid != context.primaryJid) await receiptScheduler.cancel(autoTicks[k].jid);
            await receiptScheduler.schedule(context.primaryJid, result.value.dueAt, context.name);
            if (autoTicks.length > 0) await setContactRuleForContext(context, "autoSchedule", "default").catch(function() { console.warn("WAIncognito: could not reset the automatic blue tick rule"); });
        }
        else await sendScheduler.add(context.primaryJid, result.value.text, result.value.dueAt, context.name, { alsoReceipt: result.value.alsoReceipt });
        showScheduleToast(t("sched.done", { time: formatEditTime(result.value.dueAt) }), "success");
    });
}

// scheduled messages that came due while the tab was closed are never sent on their own
async function askAboutOverdueMessages(items)
{
    for (var i = 0; i < items.length; i++)
    {
        var item = items[i];
        var answer = await WAModal.fire({
            title: t("overdue.title"),
            html: "<div style='font-size: 14px'>" + escapeHTML(t("overdue.body", { time: formatEditTime(item.dueAt) })) +
                  (item.name ? " " + escapeHTML(t("overdue.to")) + " <b>" + escapeHTML(item.name) + "</b>" : "") + ":<br><br><div style='white-space: pre-wrap'>" + escapeHTML(item.text) + "</div></div>",
            showCancelButton: true,
            showDenyButton: true,
            confirmButtonText: t("overdue.sendNow"),
            denyButtonText: t("common.cancel"),
            cancelButtonText: t("overdue.later"),
            allowOutsideClick: false,
        });
        if (answer.isConfirmed) await sendScheduler.sendNow(item.id);
        else if (answer.isDenied) await sendScheduler.cancel(item.id);
    }
}

function setOptionFromMenu(key, value)
{
    var message = { name: "setOptions" };
    message[key] = value;
    safeSendMessage(message);

    var update = {};
    update[key] = value;
    document.dispatchEvent(new CustomEvent('onOptionsUpdate', { detail: JSON.stringify(update) }));

    // side effects the old menu had
    if (key == "onlineUpdatesHook")
    {
        document.dispatchEvent(new CustomEvent(value ? 'onPresenceOptionTicked' : 'onPresenceOptionUnticked'));
    }
    else if (key == "readConfirmationsHook" && !value)
    {
        var redChats = document.getElementsByClassName("icon-meta unread-count incognito");
        for (var i = redChats.length - 1; i >= 0; i--) redChats[i].className = 'icon-meta unread-count';
    }
}

//
// The small popup of the incognito icon: the quick switches, ending with a "More…" button that opens the full settings.
//
var QUICK_SETTINGS_KEYS = ["readConfirmationsHook", "onlineUpdatesHook", "typingUpdatesHook", "saveDeletedMsgs"];
var quickSettingsClose = null;

// The icon keeps its pressed look (as WhatsApp's own nav items do) for as long as its popup is open
function setNavIconPressed(icon, pressed)
{
    if (!icon) return;
    icon.setAttribute("class", UIClassNames.MENU_ITEM_CLASS + (pressed ? " " + UIClassNames.MENU_ITEM_HIGHLIGHTED_CLASS + " active" : "") + " menu-item-incognito");
}
// true from the click until the popup exists (the options arrive asynchronously): a second click then must not open another one
var quickSettingsPending = false;

function openQuickSettings(anchor)
{
    // a click on the icon while the popup is open closes it. Only an OPEN popup counts: one that is still fading out has
    // already released quickSettingsClose, so the next click opens a new popup at once. (The press on the icon never closes
    // the popup by itself, see outside() below, so there is nothing to debounce.)
    if (quickSettingsClose) { quickSettingsClose(); return; }
    if (quickSettingsPending) return;
    quickSettingsPending = true;
    setTimeout(function() { quickSettingsPending = false; }, 3000); // never stuck when no answer comes

    if (!safeSendMessage({ name: "getOptions" }, function(options)
    {
        quickSettingsPending = false;
        options = options || {};
        var pop = document.createElement("div");
        pop.className = "wam-popover wam-quick";
        pop.setAttribute("role", "dialog");
        pop.setAttribute("aria-label", t("nav.title"));
        var arrow = document.createElement("span");
        arrow.className = "wam-popover-arrow";
        pop.appendChild(arrow);
        var title = document.createElement("div");
        title.className = "wam-popover-title";
        title.textContent = t("nav.title");
        pop.appendChild(title);

        QUICK_SETTINGS_KEYS.forEach(function(key)
        {
            var row = document.createElement("label");
            row.className = "wam-quick-row";
            var text = document.createElement("span");
            text.textContent = t("opt." + key);
            var track = document.createElement("span");
            track.className = "wam-switch";
            var input = document.createElement("input");
            input.type = "checkbox";
            input.className = "wam-switch-input";
            input.setAttribute("role", "switch");
            input.checked = !!options[key];
            input.addEventListener("change", function() { options[key] = input.checked; setOptionFromMenu(key, input.checked); });
            track.appendChild(input);
            var trackVisual = document.createElement("span");
            trackVisual.className = "wam-switch-track";
            track.appendChild(trackVisual);
            row.appendChild(text);
            row.appendChild(track);
            pop.appendChild(row);
        });

        var more = document.createElement("button");
        more.type = "button";
        more.className = "wam-popover-item wam-quick-more";
        more.textContent = t("quick.more");
        more.addEventListener("click", function() { close(); openSettingsDialog(); });
        pop.appendChild(more);
        document.body.appendChild(pop);

        var closed = false;
        function close()
        {
            if (closed) return;
            closed = true;
            quickSettingsClose = null;
            setNavIconPressed(anchor, false);
            WAMotion.leave(pop, "quick", function() { pop.remove(); });
            document.removeEventListener("mousedown", outside, true);
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("keyup", onKeyUp, true);
        }
        function outside(e) { if (!pop.contains(e.target) && !anchor.contains(e.target)) close(); }
        function onKeyDown(e) { if (e.key == "Escape") { e.stopPropagation(); e.preventDefault(); } }
        function onKeyUp(e) { if (e.key == "Escape") { e.stopPropagation(); close(); } }
        document.addEventListener("mousedown", outside, true);
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("keyup", onKeyUp, true);
        quickSettingsClose = close;
        setNavIconPressed(anchor, true);

        var rect = anchor.getBoundingClientRect();
        var placed = placePopover({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
                                  { width: pop.offsetWidth, height: pop.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, "right", { gap: 12 });
        pop.style.left = placed.left + "px";
        pop.style.top = placed.top + "px";
        pop.setAttribute("data-side", placed.side);
        pop.style.setProperty("--wam-arrow", placed.arrow + "px");
        WAMotion.enter(pop, "quick");
        pop.addEventListener("keydown", function(e) { e.stopPropagation(); }); // typing inside never reaches WhatsApp's shortcuts
        more.focus({ preventScroll: true });
    })) quickSettingsPending = false;
}

async function generateSVGElement(svgImagePath, clazz="", title="", size=24, role="")
{
    var response = await fetch(svgImagePath);
    var text = await response.text();
    var viewBoxText = text.split('viewBox="')[1].split('"')[0];

    var menuItemElem = document.createElement("div");
    const tag = role === "button" ? "button" : "div";
    const attributes = tag === "button" ? 'type="button"' : `tabindex="0" title="${title}"`;
    menuItemElem.innerHTML = `<${tag} ${attributes} class="${clazz}" aria-label="${title}">\
                            <span><svg viewBox="${viewBoxText}" width="${size}" height="${size}"><path fill="currentColor" d="">\
                            </path></svg></span></${tag}><span></span>`;
    var svg = menuItemElem.getElementsByTagName("svg")[0];

    var dom = new DOMParser().parseFromString(text, 'text/html');
    var svgHtml = dom.getElementsByTagName("svg")[0].innerHTML;
    svg.innerHTML = svgHtml;

    return menuItemElem;
}

function onNewMessageNodeAdded(messageNode)
{
    const wrapper = messageNode.closest("[data-id]");
    const dataID = wrapper?.getAttribute("data-id");
    const previousID = renderedMessages.get(messageNode);
    if (!dataID || previousID === dataID) return;

    const msgID = messageIdFromDataId(dataID);
    if (!msgID) return;
    if (previousID)
    {
        wrapper.removeAttribute("data-incognito-deleted");
        wrapper.querySelector(".device-type-image")?.remove();
        wrapper.querySelector(".incognito-edit-original")?.remove();
    }

    renderedMessages.set(messageNode, dataID);
    restoreViewOnceMessageIfNeeded(messageNode, msgID, dataID);
    restoreDeletedMessageIfNeeded(messageNode, msgID, dataID);
    markMessageNodeDeviceIfPossible(messageNode, msgID, dataID);
}

function messageIdFromDataId(dataID)
{
    return dataID?.includes("_") ? dataID.split("_")[2] : dataID;
}

function isCurrentMessageNode(messageNode, dataID)
{
    return messageNode.isConnected && messageNode.closest("[data-id]")?.getAttribute("data-id") === dataID;
}

async function restoreViewOnceMessageIfNeeded(messageNode, msgID, dataID)
{
    try
    {
        const db = await openMessageArchive("viewOnce");
        if (!isCurrentMessageNode(messageNode, dataID)) return;
        const request = db.transaction("msgs", "readonly").objectStore("msgs").get(msgID);
        request.onsuccess = () =>
        {
            if (request.result && isCurrentMessageNode(messageNode, dataID))
                renderViewOnceMessage(messageNode, request.result);
        };
        request.onerror = () => console.error("WAIncognito: Could not read view-once archive", request.error);
    }
    catch (error)
    {
        console.error("WAIncognito: Could not open view-once archive", error);
    }
}

function renderViewOnceMessage(messageNode, value)
{
    if (messageNode.querySelector(".incognito-view-once-learn-more")) return;
    const link = Array.from(messageNode.getElementsByTagName("a")).find(a => a.textContent.includes("Learn more"));
    const viewOnceExplanation = link?.parentElement;
    const type = /^data:(image|video|audio)\//.exec(value.dataURI)?.[1];
    if (!viewOnceExplanation || !type) return;

    const media = document.createElement(type === "image" ? "img" : type);
    if (type === "image")
    {
        media.style.width = "100%";
        media.alt = value.caption || t("viewonce.title");
    }
    else media.controls = true;
    media.src = value.dataURI;
    viewOnceExplanation.replaceChildren(media);

    if(value.caption != null){
        var textSpan = document.createElement("span");
        var textSpanStyle = "font-style: normal; color: rgba(241, 241, 242, 0.95); margin-top: 10px; margin-bottom: 10px;";
        textSpan.style.cssText = textSpanStyle;
        textSpan.className = "copyable-text selectable-text";
        textSpan.textContent = value.caption;
        viewOnceExplanation.appendChild(textSpan);
    }

    var learnMore = document.createElement("a");
    learnMore.className = "incognito-view-once-learn-more";
    learnMore.href = "#";
    learnMore.textContent = t("viewonce.learn");
    learnMore.addEventListener("click", function (event) {
        event.preventDefault();
        WAModal.fire({
            title: t("viewonce.title"),
            text: t("viewonce.body"),
            icon: "info",
            width: 600,
            confirmButtonText: t("common.gotIt"),
        });
    });
    viewOnceExplanation.appendChild(learnMore);
}

// This function gets called on every new message node that gets added to the screen,
// and takes care of "deleted" messages - 
// attempts to syntethise a message that was deleted from our DB / just mark it in red
// Red tint, left border and a "Deleted" label (styles.css) on the message row. The row is the element with data-id: that hook
// is stable, unlike the bubble's classes. The label text comes from the --incognito-deleted-label variable (see applyDeletedLabel).
function markMessageDeleted(node)
{
    var row = node.closest ? (node.closest("[data-id]") || node) : node;
    if (!contactToggleFor(chatJidOfMessageElement(row), "markDeleted", true)) return; // this contact opted out of the red mark
    row.setAttribute("data-incognito-deleted", "true");
}

async function restoreDeletedMessageIfNeeded(messageNode, msgID, dataID)
{
    if (!document.dispatchEvent(new CustomEvent("checkBlockedRevoke", { detail: msgID, cancelable: true })))
        markMessageDeleted(messageNode);
    try
    {
        const db = await openMessageArchive("deletedMsgs");
        if (!isCurrentMessageNode(messageNode, dataID)) return;

        const transaction = db.transaction("msgs", "readonly");
        transaction.onabort = () => console.error("WAIncognito: Could not read deleted-message archive", transaction.error);
        const store = transaction.objectStore("msgs");
        const request = store.get(msgID);
        request.onsuccess = () =>
        {
            if (!isCurrentMessageNode(messageNode, dataID)) return;
            if (request.result)
            {
                renderDeletedMessage(messageNode, request.result);
                return;
            }

            const original = store.index("originalID_index").get(msgID);
            original.onsuccess = () =>
            {
                if (isCurrentMessageNode(messageNode, dataID))
                    renderDeletedMessage(messageNode, original.result);
            };
        };
    }
    catch (error)
    {
        console.error("WAIncognito: Could not open deleted-message archive", error);
    }
}

function renderDeletedMessage(messageNode, messageData)
{
    if (messageData) markMessageDeleted(messageNode);
    if (!messageNode.textContent.includes("message was deleted")) return;

    var messageSubElement = messageNode.getElementsByClassName(UIClassNames.CHAT_MESSAGE_INNER_TEXT_DIV)[0];
    if (!messageSubElement) return;
    if (!messageData)
    {
        messageSubElement.textContent = t("restore.failed");
        var span = document.createElement("span");
        span.className = UIClassNames.DELETED_MESSAGE_SPAN;
        messageSubElement.appendChild(span);
        markMessageDeleted(messageNode);
        return;
    }

    tryToSynthesizeMessage(messageSubElement, messageData);
}

function tryToSynthesizeMessage(messageSubElement, messageData)
{
    messageSubElement.textContent = "";

    var titleSpan = document.createElement("span");
    var textSpan = document.createElement("span");

    var textSpanStyle = "font-style: normal; color: rgba(241, 241, 242, 0.95)";
    var titleSpanStyle = "font-style: normal; color: rgb(128, 128, 128)";
    textSpan.style.cssText = textSpanStyle;
    textSpan.className = "copyable-text selectable-text";
    
    titleSpan.style.cssText = titleSpanStyle;
    if (messageData.isMedia)
    {
        titleSpan.textContent = t("restore.media") + "\n";
        messageSubElement.appendChild(titleSpan); // Top title span

        if (messageData.mediaText) textSpan.textContent = "\n" + messageData.mediaText; //caption text span
        if (messageData.type === "image")
        {
            const imgTag = document.createElement("img");
            imgTag.style.cssText = "width: 100%;";
            //imgTag.className = UIClassNames.IMAGE_IMESSAGE_IMG;
            imgTag.src = "data:" + messageData.mimetype + ";base64," + messageData.body;
            messageSubElement.appendChild(imgTag);
        }
        else if (messageData.type === "sticker")
        {
            const imgTag = document.createElement("img");
            imgTag.className = UIClassNames.STICKER_MESSAGE_TAG;
            imgTag.src = "data:" + messageData.mimetype + ";base64," + messageData.body;
            messageSubElement.appendChild(imgTag);
        }
        else if (messageData.type === "video")
        {
            const vidTag = document.createElement("video");
            vidTag.controls = true;
            vidTag.style.cssText = "width: 100%;";
            const sourceTag = document.createElement("source");
            sourceTag.type = messageData.mimetype;
            sourceTag.src = "data:" + messageData.mimetype + ";base64," + messageData.body;
            vidTag.appendChild(sourceTag);
            messageSubElement.appendChild(vidTag);
        }
        else if (messageData.type === "document")
        {
            const aTag = document.createElement("a");
            aTag.download = messageData.fileName;
            aTag.href = "data:" + messageData.mimetype + ";base64," + messageData.body;
            aTag.textContent = t("restore.download", { name: messageData.fileName });
            messageSubElement.appendChild(aTag);
        }
        else if (messageData.type === "ptt") // audio file
        {
            const audioTag = document.createElement("audio");
            audioTag.controls = true;
            const sourceTag = document.createElement("source");
            sourceTag.type = messageData.mimetype;
            sourceTag.src = "data:" + messageData.mimetype + ";base64," + messageData.body;
            audioTag.appendChild(sourceTag);
            messageSubElement.appendChild(audioTag);
        }
    }
    else
    {
        if (messageData.type === "vcard") // contact cards
        {
            let vcardBody = messageData.body;
            vcardBody = vcardBody.split(":");
            var phone = vcardBody[vcardBody.length - 2].slice(0, -4);
            var aTagPhone = document.createElement("a");
            aTagPhone.href = "tel:" + phone;
            aTagPhone.textContent = phone;
            aTagPhone.target = "_blank";
            aTagPhone.rel = "noopener noreferrer";
            var name = vcardBody[4].split(";")[0].slice(0, -4);

            titleSpan.textContent = t("restore.contact") + "\r\n";
            textSpan.textContent = t("restore.contactName", { name: name }) + "\n" + t("restore.contactNo") + " ";

            messageSubElement.appendChild(titleSpan);
            textSpan.appendChild(aTagPhone);

        }
        else if (messageData.type === "location")
        {
            titleSpan.textContent = t("restore.location") + "\n";
            var imgTag = document.createElement("img");
            imgTag.style.cssText = "width: 100%;";
            //imgTag.className = UIClassNames.IMAGE_IMESSAGE_IMG;
            imgTag.src = "data:" + messageData.mimetype + ";base64," + messageData.body;
            messageSubElement.appendChild(imgTag);

            var locationLink = document.createElement("a");
            locationLink.target = "_blank";
            locationLink.rel = "noopener noreferrer";
            locationLink.href = "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(messageData.lat + " " + messageData.lng);
            locationLink.textContent = t("restore.maps");
            messageSubElement.appendChild(locationLink);
        }
        else
        {
            titleSpan.textContent = t("restore.message") + "\n";
            textSpan.textContent = messageData.body;
            messageSubElement.appendChild(titleSpan);
        }

    }
        
    messageSubElement.appendChild(textSpan);
}

const deviceIconTemplates = new Map();

async function markMessageNodeDeviceIfPossible(messageNode, msgID, dataID)
{
    if (dataID.startsWith("true_") || messageNode.querySelector('[aria-label="You:"]')) return;

    let deviceType;
    function receiveDeviceType(event)
    {
        const data = JSON.parse(event.detail);
        if (data.messageID === msgID) deviceType = data.deviceType;
    }

    // The page replies before dispatchEvent returns.
    document.addEventListener("onDeviceTypeReceived", receiveDeviceType);
    try
    {
        document.dispatchEvent(new CustomEvent("getDeviceTypeForMessage", {detail: JSON.stringify({messageID: msgID, chatJid: chatJidOfMessageElement(messageNode)})}));
    }
    finally
    {
        document.removeEventListener("onDeviceTypeReceived", receiveDeviceType);
    }

    if (deviceType !== "computer" && deviceType !== "phone") return;
    try
    {
        if (!deviceIconTemplates.has(deviceType))
        {
            const template = generateSVGElement(extensionUrl("images/" + deviceType + ".svg"), "", t("device.title", { device: t("device." + deviceType) }), 19)
                .catch(error =>
                {
                    deviceIconTemplates.delete(deviceType);
                    throw error;
                });
            deviceIconTemplates.set(deviceType, template);
        }
        const template = await deviceIconTemplates.get(deviceType);
        if (!isCurrentMessageNode(messageNode, dataID)) return;

        const target = messageNode.closest("[data-id]").firstElementChild || messageNode;
        if (target.querySelector(".device-type-image")) return;
        const imageElement = template.cloneNode(true);
        imageElement.className = "device-type-image";

        const topMessageNode = target.parentElement?.parentElement?.parentElement;
        const avatar = topMessageNode?.previousElementSibling || topMessageNode;
        if (avatar?.querySelector('.chat-profile-picture, [data-testid="chat-profile-picture"], [aria-label="Open chat details"], [title="Open chat details"]'))
            imageElement.className += " below-profile-picture";

        target.insertBefore(imageElement, target.firstChild);
    }
    catch (error)
    {
        console.error("WAIncognito: Could not display message device", error);
    }
}

function checkInterception()
{
    if (!isInterceptionWorking)
    {
        WAModal.fire({
            title: t("intercept.title"),
            text: t("intercept.body"),
            icon: "error",
            width: 600,
            confirmButtonText: t("common.ok"),
        });
        return false;
    }

    return true;
}

function updateUIClassNamesIfNeeded()
{
    // this function is meant to support multiples versions of WhatsApp with different GUI element names in the sae time.
    // but it does not sync with injected_ui.js. I need to find a way to share it

    var isOlderWAversion = false;

    if (isOlderWAversion)
    {
        UIClassNames.MENU_ITEM_CLASS = "x1c4vz4f xs83m0k xdl72j9 x1g77sc7 x78zum5 xozqiw3 x1oa3qoh x12fk4p8 xeuugli x2lwn1j x1nhvcw1 x1q0g3np x1cy8zhl x100vrsf x1vqgdyp xhslqc4 x1ekkm8c x1143rjc xum4auv xj21bgg x1277o0a x13i9f1t xr9ek0c xjpr12u";
        UIClassNames.MENU_ITEM_INNER_CLASS = "xjb2p0i xk390pu x1heor9g x1ypdohk xjbqb8w x972fbf x10w94by x1qhh985 x14e42zd xtnn1bt x9v5kkp xmw7ebm xrdum7p xt8t1vi x1xc408v x129tdwq x15urzxu xh8yej3 x1iorvi4 x11lfxj5 xjkvuk6 x135b78x"; // inner button
        UIClassNames.MENU_ITEM_HIGHLIGHTED_CLASS = " xhslqc4 x14ug900 xzs022t"; // you need to find the differences between the classes groups
        
        UIClassNames.OUTER_DROPDOWN_CLASS = "_ak4w _ap4- _ap4_"; // outside class of dropdown with "mark as unread"
        UIClassNames.DROPDOWN_CLASS = "_ap4_";
        UIClassNames.DROPDOWN_ENTRY_CLASS = "_aj-r _aj-q _aj-_ _asi6 _ap51";
        
        UIClassNames.UNREAD_COUNTER_CLASS = "xyp3urf"; // the span class that sets background-color to var(--unread-marker-background)
        
        UIClassNames.CHAT_PANEL_CLASS = "x14yy4lh"; // the outermost chat panel class (was used in the past for safety delay feature)
        UIClassNames.INNER_CHAT_PANEL_CLASS = "x3psx0u"; // the innermost chat panel class ('conversation-panel-messages')
        
        UIClassNames.CHAT_ENTRY_CLASS = "x10l6tqk xh8yej3 x1g42fcv "; // the chat entry in the chats list
        UIClassNames.UNREAD_MARKER_CLASS = "xqhmz9w"; // the "X unread messages" warning inside the chat panel; the class inside the top-level item
        UIClassNames.UNREAD_MARKER_CLASS_2 = "x1mnlqng"; // HACKKKKKKKK 
        UIClassNames.UNREAD_MARKER_CLASS_3 = "xhsao0n"; // HACKKKKK 2

        UIClassNames.GLOBAL_COLORS_CONTAINER_SELECTOR = ".x1h89ln0.x1h89ln0, .x1h89ln0.x1h89ln0:root"; // look for the selector in which the unread counter's color is defined
        
        UIClassNames.CHAT_MESSAGE = "messag-in";
        UIClassNames.CHAT_MESSAGE_INNER_TEXT_DIV = "x1lliihq xh8yej3";
    }

}

initialize();
