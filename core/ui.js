/*
This is a content script responsible for some UI.
*/


// Global variables
var mutationObserver = null;
let shownMenuTooltip;
let extensionStartupFailed = false;
var isUIClassesWorking = true;
// Skip duplicate render work and refresh labels when WhatsApp reuses a node for a different message.
const lastRenderedDataIDByNode = new WeakMap();
const messageSelector = '[data-testid^="conv-msg"]';
const editMetaSelector = '[data-testid="msg-meta"]';
const viewOnceButtonSelector = 'button[type="button"][data-tab]';
let messagePanel, mainUI;
let watchEdits = false;
let saveEdits = false;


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
        if (messageIdFromDataId(dataID) === event.detail && viewOnceControl(node))
            restoreViewOnceMessageIfNeeded(node, event.detail, dataID);
    }
});

const menuOptions = {};
let menuOptionsLoaded = false;

chrome.storage.onChanged.addListener((changes, area) =>
{
    if (area !== "local") return;
    for (const [key, change] of Object.entries(changes))
    {
        const entry = getOptionSchemaEntry(key);
        if (entry) menuOptions[key] = change.newValue ?? entry.default;
    }
});

function readMenuOptions(callback)
{
    if (menuOptionsLoaded)
    {
        if (!ensureExtensionContext()) return false;
        callback({ ...menuOptions });
        return true;
    }
    return safeSendMessage({ name: "getOptions" }, loaded =>
    {
        if (loaded) menuOptionsLoaded = true;
        Object.assign(menuOptions, { ...loaded, ...menuOptions });
        callback({ ...menuOptions });
    });
}

document.addEventListener("onOptionsUpdate", function(event)
{
    const options = JSON.parse(event.detail);
    if (!options || typeof options !== "object") return;
    Object.assign(menuOptions, options);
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

function getAccentShades(color)
{
    const rgb = color
        ? color.slice(1).match(/../g).map(channel => parseInt(channel, 16))
        : null;

    const mix = (target, weight) => rgb?.map((channel, index) =>
        Math.round(channel * weight + target[index] * (1 - weight))).join(", ");
    const white = [255, 255, 255];
    const luminance = rgb?.reduce((total, channel, index) =>
    {
        const value = channel / 255;
        const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        return total + linear * [0.2126, 0.7152, 0.0722][index];
    }, 0);
    return {
        "": rgb?.join(", "),
        "-soft": mix(white, 0.18),
        "-strong": mix([0, 0, 0], 0.42),
        "-soft-dark": mix([17, 27, 33], 0.24),
        "-strong-dark": mix(white, 0.45),
        "-text": rgb && (luminance > 0.179 ? "0, 0, 0" : "255, 255, 255")
    };
}

function applyAccentColor(color)
{
    const root = document.documentElement;
    if (!color && !root?.hasAttribute("data-incognito-accent")) return;
    for (const [shade, value] of Object.entries(getAccentShades(color)))
    {
        const token = "--incognito-accent" + shade + "-rgb";
        if (value) root.style.setProperty(token, value);
        else root.style.removeProperty(token);
    }
    root.toggleAttribute("data-incognito-accent", Boolean(color));
}


const messageObserver = new MutationObserver(records =>
{
    for (const record of records)
    {
        if (record.type === "childList")
        {
            for (const node of record.addedNodes) scanMessageNodes(node);
        }
        else if (record.attributeName === "data-id" || record.target.matches(messageSelector + ", " + editMetaSelector))
            scanMessageNodes(record.target);
    }
});

function updateEditObservation()
{
    const enabled = saveEdits || Object.values(contactRules).some(rule => rule.saveEdits === "on");
    if (!enabled && !watchEdits) return;
    watchEdits = enabled;
    if (!messagePanel) return;
    for (const button of messagePanel.querySelectorAll(".incognito-edit-original, .incognito-edit-spacer"))
        if (!contactToggleFor(chatJidOfMessageElement(button), "saveEdits", saveEdits)) button.remove();
    if (enabled)
        for (const node of messagePanel.querySelectorAll(messageSelector)) checkSavedEdit(node);
}

function observeMessages()
{
    messageObserver.observe(messagePanel, { subtree: true, childList: true, attributeFilter: ["data-id", "data-testid"] });
    scanMessageNodes(messagePanel);
}

function scanMessageNodes(node)
{
    if (!node.isConnected) return;
    if (node.nodeType !== Node.ELEMENT_NODE)
    {
        if (!watchEdits || node.nodeType !== Node.TEXT_NODE) return;
        node = node.parentElement?.closest(editMetaSelector);
        if (!node) return;
    }
    if (node.matches(".incognito-edit-original, .incognito-edit-spacer, .device-type-image")) return;
    if (node.matches(messageSelector)) onNewMessageNodeAdded(node);
    if (node.childElementCount)
        for (const messageNode of node.querySelectorAll(messageSelector)) onNewMessageNodeAdded(messageNode);
    if (node.matches("a[href], " + viewOnceButtonSelector))
    {
        const bubble = node.closest(messageSelector);
        const id = bubble && lastRenderedDataIDByNode.get(bubble);
        if (id && viewOnceControl(bubble) === node) restoreViewOnceMessageIfNeeded(bubble, messageIdFromDataId(id), id);
    }
    if (watchEdits)
    {
        const meta = node.closest(editMetaSelector) || node.querySelector(editMetaSelector);
        const bubble = meta?.closest(messageSelector) || meta?.closest("[data-id]")?.querySelector(messageSelector);
        if (bubble) checkSavedEdit(bubble);
    }
}

// The text of the red "Deleted" label on a message (styles.css reads it from a CSS variable)
function applyDeletedLabel()
{
    document.documentElement.style.setProperty("--incognito-deleted-label", JSON.stringify(t("deleted.label")));
}

function initialize()
{
    applyDeletedLabel();
    pageStartup.then(async ready =>
    {
        extensionStartupFailed = !ready;
        if (!ready) checkExtensionStartup();
        else announceScheduledReceipts(receiptScheduler.list());
        const [options, rules] = await startupPreferences;
        if (options)
        {
            Object.assign(menuOptions, { ...options, ...menuOptions });
            menuOptionsLoaded = true;
        }
        if (!options || !rules) return;
        contactRulesCache = rules;
        // The page can finish before the isolated UI listeners are installed.
        if (!contactRulesReceived) applyStartupPreferences(options, rules);
    });

    // initialize mutation observer
    var appElem = document.getElementsByTagName("body")[0];
    if (!appElem) return;
    mutationObserver = new MutationObserver(onMutationsObserved);

    mutationObserver.observe(appElem, { childList: true, subtree: true });
    onMutationsObserved([]);
}

const archiveURLs = new Map();
const archivedMediaSelector = "[data-incognito-archive-media]";

function archiveURL(element, blob)
{
    // Opening an archived document must never execute it in the WhatsApp origin.
    const safe = /^(image\/(png|jpeg|webp|gif|avif)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)(;|$)/i.test(blob.type);
    const url = URL.createObjectURL(safe ? blob : blob.slice(0, blob.size, "application/octet-stream"));
    const previousURL = archiveURLs.get(element);
    if (previousURL) URL.revokeObjectURL(previousURL);
    archiveURLs.set(element, url);
    element.setAttribute("data-incognito-archive-media", "");
    return url;
}

function releaseArchiveURL(element)
{
    const url = archiveURLs.get(element);
    if (!url) return;
    URL.revokeObjectURL(url);
    archiveURLs.delete(element);
    element.removeAttribute("data-incognito-archive-media");
}

function onMutationsObserved(mutations)
{
    if (archiveURLs.size)
    {
        for (const record of mutations)
        {
            for (const node of record.removedNodes)
            {
                if (node.nodeType !== Node.ELEMENT_NODE || node.isConnected) continue;
                releaseArchiveURL(node);
                if (node.childElementCount)
                    for (const media of node.querySelectorAll(archivedMediaSelector)) releaseArchiveURL(media);
            }
        }
    }
    if (shownMenuTooltip && !shownMenuTooltip.target.isConnected) shownMenuTooltip.hide();

    if (!headerButton?.isConnected)
    {
        ensureConversationHeaderButton();
        if (headerButton?.isConnected) scheduleChatControls();
    }
    if (!messagePanel?.isConnected)
    {
        const previousPanel = messagePanel;
        messageObserver.disconnect();
        messagePanel = document.querySelector('[data-testid="conversation-panel-messages"]')
            || document.getElementsByClassName(UIClassNames.INNER_CHAT_PANEL_CLASS)[0]
            || document.getElementById("main");
        if (messagePanel)
        {
            observeMessages();
            document.dispatchEvent(new CustomEvent("onPaneChatOpened"));
        }
        if (messagePanel !== previousPanel) scheduleChatControls();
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
            onMainUIReady();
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
    pageStartup.then(ready =>
    {
        if (ready && mainUI?.isConnected) document.dispatchEvent(new CustomEvent("onMainUIReady"));
    });
    if (!receiptSchedulerRestored)
    {
        receiptSchedulerRestored = true;
        // give the page world time to load its chats before overdue receipts are sent
        setTimeout(function() { receiptScheduler.restore().catch(function() { console.warn("WAIncognito: could not restore scheduled read receipts"); }); }, 4000);
        setTimeout(function() { sendScheduler.restore().catch(function() { console.warn("WAIncognito: could not restore scheduled messages"); }); }, 4500);
    }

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
        if (contactToggleFor(data.jid, "readReceipts", options.readConfirmationsHook))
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

//
// initial letter and a stable color for the placeholder avatar (no photo is fetched)
function contactAvatar(name)
{
    var letter = (Array.from(String(name || "?"))[0] || "?").toUpperCase();
    var hash = 0;
    for (var i = 0; i < String(name).length; i++) hash = (hash * 31 + String(name).charCodeAt(i)) >>> 0;
    return { letter: letter, hue: hash % 360 };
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
const pendingEdits = new WeakMap();
const editedLabels = new Set(["edited", "diedit", "editado", "modifié", "bearbeitet", "изменено", "düzenlendi", "تم التعديل", "संपादित", "編集済み", "已编辑", "已編輯"]);

// Check the DOM because WhatsApp can drop the button when it renders the row again.
function hasOriginalButton(meta, messageId)
{
    return originalButtonsOf(meta).some(button => button.dataset.messageId === messageId);
}

function hasVisibleEditedLabel(meta)
{
    return Array.from(meta.querySelectorAll(':scope > span[dir="auto"] > span:first-child:not(:last-child)')).some(label =>
        !label.childElementCount && editedLabels.has(label.textContent.trim().toLowerCase()) &&
        window.getComputedStyle(label).visibility === "visible");
}

async function checkSavedEdit(node)
{
    const holder = node.closest("[data-id]") || node;
    const dataID = holder.getAttribute("data-id") ?? undefined;
    const id = messageIdFromDataId(dataID) || node.getAttribute("data-testid")?.match(/^conv-msg-(.+)$/)?.[1];
    if (!id || !contactToggleFor(chatJidOfMessageElement(node), "saveEdits", saveEdits)) return;
    const meta = holder.querySelector(editMetaSelector);
    if (!meta || hasOriginalButton(meta, id)) return;
    if (hasVisibleEditedLabel(meta))
    {
        addOriginalButtonToMessage({ holder, id });
        return;
    }
    if (pendingEdits.get(node) === id) return;
    pendingEdits.set(node, id);
    try
    {
        const db = await openMessageArchive("deletedMsgs");
        if (!messageNodeHasDataID(node, dataID)) return;
        const request = archiveRead(db).objectStore("edits").index("targetId_index").getKey(id);
        const key = await new Promise((resolve, reject) =>
        {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        if (key != null && watchEdits && messageNodeHasDataID(node, dataID)
            && (dataID || node.getAttribute("data-testid") === "conv-msg-" + id))
            addOriginalButtonToMessage({ holder, id });
    }
    catch (error) { console.warn("WAIncognito: Could not check edit history", error); }
    finally { if (pendingEdits.get(node) === id) pendingEdits.delete(node); }
}

function makeOriginalButton(messageId)
{
    var button = document.createElement("span");
    button.className = "incognito-edit-original";
    button.dataset.messageId = messageId;
    button.setAttribute("role", "button");
    button.tabIndex = 0;
    button.textContent = t("edit.original");
    button.title = t("edit.originalHint");
    function open(e) { e.stopPropagation(); e.preventDefault(); showEditHistory(messageId); }
    button.addEventListener("click", open);
    button.addEventListener("keydown", function(e) { if (e.key == "Enter" || e.key == " ") open(e); });
    return button;
}

// Search the full row when adding a button so either edit-detection path can reuse it and remove duplicates.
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

function findHiddenMetaCopy(meta, holder)
{
    var node = meta;
    while (node !== holder && node.parentElement && !(node.parentElement.querySelector(TEXT_TESTID) && !node.querySelector(TEXT_TESTID))) node = node.parentElement;
    var container = node.parentElement;
    if (node === holder || !container) return null;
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
    try { copy = buttons.length > 0 && meta ? findHiddenMetaCopy(meta, holder) : null; } catch (e) { copy = null; }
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

function addOriginalButtonToMessage(info)
{
    if (!contactToggleFor(chatJidOfMessageElement(info.holder), "saveEdits", saveEdits)) return;
    const meta = info.holder.querySelector(editMetaSelector);
    if (!meta) return;
    const existing = originalButtonsOf(info.holder);
    const button = existing.find(item => item.dataset.messageId === info.id) || makeOriginalButton(info.id);
    if (existing.length && (existing.length > 1 || existing[0] !== button)) keepOneOriginalButton(info.holder, button);
    if (button.parentNode !== meta) meta.insertBefore(button, meta.firstChild);
    syncOriginalSpacer(info.holder);
}

document.addEventListener("waIncognitoEdited", function(e)
{
    const { editedMessageID } = JSON.parse(e.detail);
    if (!editedMessageID) return;
    if (watchEdits && messagePanel)
    {
        for (const row of messagePanel.querySelectorAll("[data-id]"))
            if (messageIdFromDataId(row.getAttribute("data-id")) === editedMessageID)
                addOriginalButtonToMessage({ holder: row, id: editedMessageID });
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
        const versions = buildEditChain(data.edits);
        if (versions.length === 0)
        {
            html = escapeHTML(t("edit.noData"));
        }
        else
        {
            html = versions.map(function(version)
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
        const timer = setTimeout(() => resolve(fallback), timeoutMs || 3000);
        router.waitFor(requestId, function(data) { clearTimeout(timer); resolve(data); });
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
let headerButton;
function ensureConversationHeaderButton()
{
    headerButton = null;
    var header = document.getElementById("main")?.querySelector("header");
    if (!header) return;
    headerButton = header.querySelector(".incognito-header-button");
    if (headerButton) return;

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
    headerButton = button;
    header.appendChild(button);
}

function sendReceiptNow(jid)
{
    document.dispatchEvent(new CustomEvent("sendReadConfirmationForJid", { detail: JSON.stringify({ jid: jid }) }));
}




//
// Hidetag (core/hidetag.js in the page world): a message to a group that mentions every member without any "@name" in the text.
// Opt-in through the option hidetagEnabled; the button only exists in group chats.
//
var hidetagEnabledCache = false;
let hidetagUI;

document.addEventListener("onOptionsUpdate", function(e)
{
    try { var update = JSON.parse(e.detail); if (update && "hidetagEnabled" in update) { hidetagEnabledCache = !!update.hidetagEnabled; updateChatControls(); } }
    catch (exception) {}
});

let controlsTimer;
let controlsFrame = null;
let hasBlurRules = false;
let controlsVersion = 0;
const chatHeaderObserver = new MutationObserver(() =>
{
    if (controlsFrame !== null) return;
    controlsFrame = requestAnimationFrame(() =>
    {
        controlsFrame = null;
        scheduleChatControls();
    });
});
document.addEventListener("onContactRulesUpdate", updateChatControls);
document.addEventListener("visibilitychange", scheduleChatControls);

function updateChatControls()
{
    hasBlurRules = Object.values(contactRules).some(rule => rule.blurMessages || rule.blurMedia || rule.blurAvatars);
    scheduleChatControls();
}

function scheduleChatControls()
{
    clearInterval(controlsTimer);
    if (controlsFrame !== null) cancelAnimationFrame(controlsFrame);
    controlsFrame = null;
    chatHeaderObserver.disconnect();
    controlsVersion++;
    if (document.hidden && (hasBlurRules || hidetagEnabledCache)) return;
    const main = document.getElementById("main");
    if ((hasBlurRules || hidetagEnabledCache) && main)
    {
        const header = main.querySelector("header");
        if (header) chatHeaderObserver.observe(header, { childList: true, characterData: true, subtree: true });
        // A chat switch can reuse an identical header, so keep a fallback for per-contact privacy.
        controlsTimer = setInterval(refreshChatControls, 1500);
    }
    refreshChatControls();
}

async function refreshChatControls()
{
    const version = ++controlsVersion;
    const main = document.getElementById("main");
    const context = main && (hasBlurRules || hidetagEnabledCache) ? await requestActiveChatContext() : null;
    if (version !== controlsVersion) return;
    if (main?.isConnected) applyContactBlur(main, context);
    const group = hidetagEnabledCache && main?.isConnected && context?.isGroup ? context : null;
    if (group && !hidetagUI)
    {
        try { await loadHidetag(); }
        catch (error) { console.warn("WAIncognito: Hidetag unavailable", error); return; }
    }
    if (version === controlsVersion) hidetagUI?.setActiveGroup(group);
}

async function loadHidetag()
{
    const [ui] = await Promise.all([import(extensionUrl("core/hidetag_ui.js")), loadPageFeature("hidetag")]);
    hidetagUI = ui;
    return ui;
}

function dialogError(error)
{
    console.error("WAIncognito: Could not open dialog", error);
    if (ensureExtensionContext()) WAModal.fire({ title: t("broken.title"), text: t("broken.body"), icon: "error" });
}

function openHidetagFromActiveChat()
{
    if (!hidetagEnabledCache) return WAModal.fire({ title: t("hidetag.title"), text: t("hidetag.disabled"), icon: "info", confirmButtonText: t("common.ok") });
    return loadHidetag().then(ui => ui.openHidetagFromActiveChat()).catch(dialogError);
}

function openSettingsDialog(initial)
{
    return import(extensionUrl("core/settings_dialog.js")).then(ui => ui.openSettingsDialog(initial)).catch(dialogError);
}

function openScheduleMessageModal(context, mode)
{
    return import(extensionUrl("core/schedule_dialog.js")).then(ui => ui.openScheduleMessageModal(context, mode)).catch(dialogError);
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
    if (!hasContactRules || !jid || typeof resolveToggle != "function") return globalValue;
    return resolveToggle(contactRules, jidCandidates(jid, null), field, globalValue);
}

// A conversation can blur its own messages, media and avatars, or opt out of a global blur: attributes on #main (styles.css)
function applyContactBlur(main, context)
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
    if (blur.length) main.setAttribute("data-incognito-blur", blur.join(" ")); else main.removeAttribute("data-incognito-blur");
    if (noblur.length) main.setAttribute("data-incognito-noblur", noblur.join(" ")); else main.removeAttribute("data-incognito-noblur");
}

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
    const pendingTimer = setTimeout(function() { quickSettingsPending = false; }, 3000);

    if (!readMenuOptions(function(options)
    {
        clearTimeout(pendingTimer);
        quickSettingsPending = false;
        if (!anchor.isConnected || quickSettingsClose) return;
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
        var version = document.createElement("span");
        version.className = "wam-version";
        version.textContent = incognitoVersionLabel;
        title.appendChild(version);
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
    }))
    {
        clearTimeout(pendingTimer);
        quickSettingsPending = false;
    }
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
    const previousID = lastRenderedDataIDByNode.get(messageNode);
    if (!dataID)
    {
        if (watchEdits) checkSavedEdit(messageNode);
        return;
    }
    if (previousID === dataID) return;

    const msgID = messageIdFromDataId(dataID);
    if (!msgID) return;
    if (previousID)
    {
        wrapper.removeAttribute("data-incognito-deleted");
        wrapper.querySelector(".device-type-image")?.remove();
        wrapper.querySelector(".incognito-edit-original")?.remove();
        wrapper.querySelector(".incognito-edit-spacer")?.remove();
    }

    lastRenderedDataIDByNode.set(messageNode, dataID);
    if (watchEdits) checkSavedEdit(messageNode);
    if (viewOnceControl(messageNode)) restoreViewOnceMessageIfNeeded(messageNode, msgID, dataID);
    restoreDeletedMessageIfNeeded(messageNode, msgID, dataID);
    markMessageNodeDeviceIfPossible(messageNode, msgID, dataID);
}

function messageIdFromDataId(dataID)
{
    return dataID?.includes("_") ? dataID.split("_")[2] : dataID;
}

function messageNodeHasDataID(messageNode, dataID)
{
    return messageNode.isConnected && messageNode.closest("[data-id]")?.getAttribute("data-id") === dataID;
}

function isViewOnceHelpLink(link)
{
    // shortcut: match the view-once Help Center URLs, use a message marker if WhatsApp changes the link.
    return /^https:\/\/faq\.whatsapp\.com\/(?:1077018839582332|578442220724722|general\/chats\/about-view-once)\/?(?:[?#]|$)/.test(link.href);
}

function viewOnceControl(node)
{
    // shortcut: the button follows a direct text node in the notice, use a message marker if the layout changes.
    for (const content of node.getElementsByClassName(UIClassNames.CHAT_MESSAGE_INNER_TEXT_DIV))
    {
        const button = content.querySelector(":scope > " + viewOnceButtonSelector);
        if (button?.previousSibling === content.firstChild && content.firstChild?.nodeType === Node.TEXT_NODE) return button;
    }
    for (const link of node.getElementsByTagName("a"))
        if (isViewOnceHelpLink(link)) return link;
}

async function restoreViewOnceMessageIfNeeded(messageNode, msgID, dataID)
{
    try
    {
        const db = await openMessageArchive("viewOnce");
        if (!messageNodeHasDataID(messageNode, dataID)) return;
        const request = db.transaction("msgs", "readonly").objectStore("msgs").get(msgID);
        request.onsuccess = () =>
        {
            if (request.result && messageNodeHasDataID(messageNode, dataID))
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
    const viewOnceExplanation = viewOnceControl(messageNode)?.parentElement;
    const mime = value.blob instanceof Blob ? value.blob.type : value.dataURI?.slice(5);
    const type = /^(image|video|audio)\//.exec(mime)?.[1];
    if (!viewOnceExplanation || !type) return;

    const media = document.createElement(type === "image" ? "img" : type);
    if (type === "image")
    {
        media.style.width = "100%";
        media.alt = value.caption || t("viewonce.title");
    }
    else media.controls = true;
    media.src = value.blob instanceof Blob ? archiveURL(media, value.blob) : value.dataURI;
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

// Messages rendered together can share a read transaction until the current microtask queue drains.
let currentRead;
function archiveRead(db)
{
    if (currentRead?.db === db) return currentRead;
    currentRead = db.transaction(["msgs", "edits"], "readonly");
    currentRead.onabort = () => console.warn("WAIncognito: Archive read aborted");
    queueMicrotask(() => { currentRead = null; });
    return currentRead;
}

async function restoreDeletedMessageIfNeeded(messageNode, msgID, dataID)
{
    await pageStartup;
    if (!messageNodeHasDataID(messageNode, dataID)) return;

    const shouldRestore = isRevokedMessageByDataId(dataID);
    if (!shouldRestore && !contactToggleFor(chatJidOfMessageElement(messageNode), "markDeleted", true)) return;
    const wasRevokeBlocked = !document.dispatchEvent(new CustomEvent("checkBlockedRevoke", { detail: JSON.stringify({ messageID: msgID }), cancelable: true }));
    if (wasRevokeBlocked)
    {
        markMessageDeleted(messageNode);
        if (!shouldRestore) return;
    }
    try
    {
        const db = await openMessageArchive("deletedMsgs");
        if (!messageNodeHasDataID(messageNode, dataID)) return;

        const store = archiveRead(db).objectStore("msgs");
        const originals = store.index("originalID_index");
        if (!shouldRestore)
        {
            // Original IDs are indexed even in archives keyed by the revoke ID.
            const key = originals.getKey(msgID);
            key.onsuccess = () =>
            {
                if (key.result != null && messageNodeHasDataID(messageNode, dataID)) markMessageDeleted(messageNode);
            };
            return;
        }

        const request = store.get(msgID);
        request.onsuccess = () =>
        {
            if (!messageNodeHasDataID(messageNode, dataID)) return;
            if (request.result != null) return renderDeletedMessage(messageNode, request.result, dataID);
            const original = originals.get(msgID);
            original.onsuccess = () =>
            {
                if (messageNodeHasDataID(messageNode, dataID)) renderDeletedMessage(messageNode, original.result, dataID);
            };
        };
    }
    catch (error)
    {
        console.error("WAIncognito: Could not open deleted-message archive", error);
    }
}

function isRevokedMessageByDataId(dataID)
{
    return !document.dispatchEvent(new CustomEvent("checkRevokedMessage", { detail: JSON.stringify({ dataID }), cancelable: true }));
}

function renderDeletedMessage(messageNode, messageData, dataID)
{
    if (messageData) markMessageDeleted(messageNode);
    if (!isRevokedMessageByDataId(dataID)) return;

    const messageSubElement = messageNode.getElementsByClassName(UIClassNames.CHAT_MESSAGE_INNER_TEXT_DIV)[0];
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
    function mediaURL(element)
    {
        return messageData.body instanceof Blob ? archiveURL(element, messageData.body)
            : "data:" + messageData.mimetype + ";base64," + messageData.body;
    }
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
            imgTag.src = mediaURL(imgTag);
            messageSubElement.appendChild(imgTag);
        }
        else if (messageData.type === "sticker")
        {
            const imgTag = document.createElement("img");
            imgTag.className = UIClassNames.STICKER_MESSAGE_TAG;
            imgTag.src = mediaURL(imgTag);
            messageSubElement.appendChild(imgTag);
        }
        else if (messageData.type === "video")
        {
            const vidTag = document.createElement("video");
            vidTag.controls = true;
            vidTag.style.cssText = "width: 100%;";
            const sourceTag = document.createElement("source");
            sourceTag.type = messageData.mimetype;
            sourceTag.src = mediaURL(sourceTag);
            vidTag.appendChild(sourceTag);
            messageSubElement.appendChild(vidTag);
        }
        else if (messageData.type === "document")
        {
            const aTag = document.createElement("a");
            aTag.download = messageData.fileName;
            aTag.href = mediaURL(aTag);
            aTag.textContent = t("restore.download", { name: messageData.fileName });
            messageSubElement.appendChild(aTag);
        }
        else if (messageData.type === "ptt") // audio file
        {
            const audioTag = document.createElement("audio");
            audioTag.controls = true;
            const sourceTag = document.createElement("source");
            sourceTag.type = messageData.mimetype;
            sourceTag.src = mediaURL(sourceTag);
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
            imgTag.src = mediaURL(imgTag);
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
    // TODO: Find a reliable outgoing marker for layouts that expose neither the true_ prefix nor .message-out.
    if (dataID.startsWith("true_") || messageNode.closest(".message-out")) return;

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
        if (!messageNodeHasDataID(messageNode, dataID)) return;

        const target = messageNode.closest("[data-id]").firstElementChild || messageNode;
        if (target.querySelector(".device-type-image")) return;
        const imageElement = template.cloneNode(true);
        imageElement.className = "device-type-image";

        const topMessageNode = target.parentElement?.parentElement?.parentElement;
        const avatar = topMessageNode?.previousElementSibling || topMessageNode;
        const profilePicture = '.chat-profile-picture, [data-testid="chat-profile-picture"], [data-testid="group-chat-profile-picture"]';
        if (avatar?.matches(profilePicture) || avatar?.querySelector(profilePicture))
            imageElement.className += " below-profile-picture";

        target.insertBefore(imageElement, target.firstChild);
    }
    catch (error)
    {
        console.error("WAIncognito: Could not display message device", error);
    }
}

function checkExtensionStartup()
{
    if (!extensionStartupFailed) return true;
    WAModal.fire({
        title: t("startup.title"),
        text: t("startup.body"),
        icon: "error",
        width: 600,
        confirmButtonText: t("common.ok"),
    });
    return false;
}

document.addEventListener("waIncognitoInterceptionFailed", async function showInterceptionError()
{
    if (!(await pageStartup)) return;
    WAModal.fire({
        title: t("intercept.title"),
        text: t("intercept.body"),
        icon: "error",
        width: 600,
        confirmButtonText: t("common.ok"),
    });
}, { once: true });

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
