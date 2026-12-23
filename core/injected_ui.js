// ---------------------
// UI Event handlers
// ---------------------

window.WAIncognitoOptions = window.WAIncognitoOptions || defaultOptions();

document.addEventListener('onMainUIReady', function (e)
{
    lazyWhatsAppAPI();
    if (window.WAIncognitoOptions.removeForwardedTag === true) installForwardingHook();
});

function installUnreadCountHook(seen)
{
    const sendSeen = seen?.sendSeen;
    if (typeof sendSeen !== "function") return;
    try
    {
        seen.sendSeen = function (...args)
        {
            const chat = args[0]?.chat;
            if (chat?.id && NodeHandler.settingsReady())
            {
                const jid = getJidOfChat(chat);
                if (NodeHandler.isBlockedForContact(jid, "readReceipts", readConfirmationsHookEnabled) &&
                    !(readReceiptExceptions.get(jid)?.expiresAt > Date.now()))
                {
                    // WhatsApp can clear the local badge before the outgoing receipt reaches the socket hook.
                    if (chat.unreadCount || chat.pendingSeenCount)
                        document.dispatchEvent(new CustomEvent("onReadConfirmationBlocked", { detail: jid }));
                    return Promise.resolve(false);
                }
            }
            return sendSeen.apply(this, args);
        };
    }
    catch (error) { console.warn("WAIncognito: Could not install the unread count hook", error); }
}

let forwardingHookInstalled = false;
function installForwardingHook()
{
    if (forwardingHookInstalled) return;
    try
    {
        const action = require("WAWebSendMsgChatAction");
        const send = action.addAndSendMsgToChat;
        if (typeof send !== "function") return;
        function sendMessage(...args)
        {
            const message = args[1];
            if (window.WAIncognitoOptions.removeForwardedTag === true && message?.isForwarded === true &&
                !message.forwardedNewsletterMessageInfo && !message.forwardedAiBotMessageInfo &&
                ["chat", "image", "video", "audio", "ptt", "document", "sticker"].includes(message.type))
            {
                args[1] = { ...message, isForwarded: false, forwardingScore: 0, forwardReachScore: undefined };
            }
            return send.apply(this, args);
        }
        action.addAndSendMsgToChat = sendMessage;
        forwardingHookInstalled = action.addAndSendMsgToChat === sendMessage;
    }
    catch (error) { console.warn("WAIncognito: Could not install forwarding hook", error); }
}

//
// Popup animations. Velocity only exists in this world, so the isolated world (core/modal.js, WAMotion) tags the element with
// data-wam-anim and sends these events, as master does for its Drop menu (onIncognitoOptionsOpened / onIncognitoOptionsClosed).
// When an "out" animation ends, waIncognitoAnimationDone lets the isolated world remove the element (it also has a timeout).
//
var WAM_EASING = [.1, .82, .25, 1];
var WAM_DURATION_MS = 270;

function wamAnimationTarget(e)
{
    var data = JSON.parse(e.detail);
    if (!/^wam-anim-\d+$/.test(String(data.id))) return null;
    var element = document.querySelector('[data-wam-anim="' + data.id + '"]');
    return element ? { id: data.id, element: element } : null;
}

function wamAnimationDone(id)
{
    document.dispatchEvent(new CustomEvent("waIncognitoAnimationDone", { detail: JSON.stringify({ id: id }) }));
}

function wamAnimate(e, opening, isDialog)
{
    var target = null;
    try
    {
        target = wamAnimationTarget(e);
        if (!target) return;
        var element = target.element;
        if (isDialog)
        {
            // the same style as master's options menu: opacity only (the bundled Velocity 2 does not apply "scale" anyway)
            var dialog = element.querySelector(".wam-dialog");
            var to = opening ? { opacity: [1, 0] } : { opacity: [0, 1] };
            if (dialog) Velocity(dialog, to, { duration: WAM_DURATION_MS, easing: WAM_EASING });
            Velocity(element, to, opening ? { duration: WAM_DURATION_MS, easing: WAM_EASING } : { duration: WAM_DURATION_MS, easing: WAM_EASING, complete: function() { wamAnimationDone(target.id); } });
        }
        else
        {
            Velocity(element, opening ? { scale: [1, 0], opacity: [1, 0] } : { scale: [0, 1], opacity: [0, 1] },
                     opening ? { duration: WAM_DURATION_MS, easing: WAM_EASING } : { duration: WAM_DURATION_MS, easing: WAM_EASING, complete: function() { wamAnimationDone(target.id); } });
        }
    }
    catch (exception)
    {
        // no Velocity or a failure: the isolated world removes the element by its own timeout
    }
}

document.addEventListener("onIncognitoOptionsOpened", function(e) { wamAnimate(e, true, false); });
document.addEventListener("onIncognitoOptionsClosed", function(e) { wamAnimate(e, false, false); });
document.addEventListener("waIncognitoModalOpened", function(e) { wamAnimate(e, true, true); });
document.addEventListener("waIncognitoModalClosed", function(e) { wamAnimate(e, false, true); });

// the isolated world (ui.js) asks for the page-world half of the diagnostics
document.addEventListener('waIncognitoDiagnosticsRequest', function (e)
{
    var data = JSON.parse(e.detail);
    var results = [];
    try { registerCoreDiagnostics(); results = Diagnostics.run(); } catch (exception) { console.error(exception); }
    document.dispatchEvent(new CustomEvent('waIncognitoDiagnosticsResult', { detail: JSON.stringify({messageID: data.messageID, results: results}) }));
});

document.addEventListener('onPresenceOptionTicked', function (e)
{
    WhatsAppAPI.sendPresenceStatusProtocol({name:"",status:"unavailable"})
});

document.addEventListener('onPresenceOptionUnticked', function (e)
{
    WhatsAppAPI.sendPresenceStatusProtocol({name:"",status:"available"})
});


document.addEventListener('onOptionsUpdate', function (e)
{
    // update enforcing globals
    // TODO: move outside injected_ui.js
    var options = JSON.parse(e.detail);

    // the full options object (some updates only carry the changed keys, so merge)
    window.WAIncognitoOptions = Object.assign(window.WAIncognitoOptions || defaultOptions(), options);
    if (options.removeForwardedTag === true && window.WhatsAppAPI) installForwardingHook();

    if ('sendLaterEnabled' in options && !options.sendLaterEnabled)
    {
        // turned off while a "receipts blocked" bar is on screen
        var staleButtons = document.getElementsByClassName("incognito-schedule-button");
        while (staleButtons.length > 0) staleButtons[0].remove();
    }

    if ('readConfirmationsHook' in options) readConfirmationsHookEnabled = options.readConfirmationsHook;
    if ('onlineUpdatesHook' in options) onlineUpdatesHookEnabled = options.onlineUpdatesHook;
    if ('typingUpdatesHook' in options) typingUpdatesHookEnabled = options.typingUpdatesHook;
    if ('saveDeletedMsgs' in options) saveDeletedMsgsHookEnabled = options.saveDeletedMsgs;
    if ('saveDeletedMsgs' in options && optionsReceivedAt == null) optionsReceivedAt = Date.now(); // a full options object, not a partial update
    if ('showDeviceTypes' in options) showDeviceTypesEnabled = options.showDeviceTypes;
    if ('autoReceiptOnReplay' in options) autoReceiptOnReplay = options.autoReceiptOnReplay;
    if ('allowStatusDownload' in options) allowStatusDownload = options.allowStatusDownload;

    if (!("readConfirmationsHook" in options)) return;
    // update graphics
    setGlobalColorVaraibleString("--WDS-persistent-always-branded", readConfirmationsHookEnabled ? 'rgba(9, 210, 97, 0.3)' : 'rgba(9, 210, 97, 1)');
    if (!readConfirmationsHookEnabled)
    {
        var warningMessage = document.getElementsByClassName("incognito-message").length > 0 ?
            document.getElementsByClassName("incognito-message")[0] : null;
        if (warningMessage != null)
        {
            Velocity(warningMessage, { scaleY: [0, 1], opacity: [0, 1] }, { defaultDuration: 300, easing: [.1, .82, .25, 1] });
            setTimeout(function () { warningMessage.parentNode.removeChild(warningMessage); }, 300);
        }
    }

    var unreadCounters = document.getElementsByClassName(UIClassNames.UNREAD_COUNTER_CLASS);
    for (var i = 0; i < unreadCounters.length; i++)
    {
        unreadCounters[i].classList.remove("blocked-color");
    }
});

// Chats with scheduled blue ticks (ui.js announces the jids whenever they change): their "Send later…" button reads "Scheduled…"
var scheduledReceiptJids = [];

function scheduleButtonLabel(chatJids)
{
    var scheduled = (chatJids || []).some(function(jid) { return scheduledReceiptJids.indexOf(jid) > -1; });
    return t(scheduled ? "receipt.scheduled" : "receipt.later");
}

document.addEventListener("waIncognitoScheduledReceipts", function(e)
{
    try
    {
        scheduledReceiptJids = (JSON.parse(e.detail).jids || []).map(function(jid) { return normalizeJID(String(jid)); });
        var buttons = document.getElementsByClassName("incognito-schedule-button");
        for (var i = 0; i < buttons.length; i++)
        {
            var chatJids = [];
            try { chatJids = JSON.parse(buttons[i].getAttribute("data-incognito-jids") || "[]"); } catch (parseError) { chatJids = []; }
            buttons[i].textContent = scheduleButtonLabel(chatJids);
        }
    }
    catch (exception) { console.warn("WAIncognito: could not update the scheduled receipts"); }
});

document.addEventListener('onReadConfirmationBlocked', async function (e)
{
    var blockedJid = normalizeJID(e.detail);

    var chat = await getChatByJID(blockedJid);
    if (!chat) 
    {
        console.warn("WAIncognito: Did not find chat for JID " + blockedJid);
        return;
    }

    if (!chatMatchesJid(chat, blockedJid)) return;
    markChatAsBlocked(chat);

    const aliases = new Set([normalizeJID(chat.id.toString()), getJidOfChat(chat), blockedJid]);
    const previousAliases = blockedChats.get(getJidOfChat(chat));
    if (previousAliases)
        for (const alias of previousAliases) aliases.add(alias);
    for (const alias of aliases) blockedChats.set(alias, aliases);
});

document.addEventListener('onPaneChatOpened', function ()
{
    if (!window.WhatsAppAPI?.ChatCollection) return;
    const chat = getCurrentChat();
    if (chat && isChatBlocked(getJidOfChat(chat)))
    {
        setTimeout(function ()
        {
            if (NodeHandler.isBlockedForContact(getJidOfChat(chat), "readReceipts", readConfirmationsHookEnabled) && getCurrentChat() === chat && isChatBlocked(getJidOfChat(chat)))
                markChatAsBlocked(chat);
        }, 200);
    }
});

document.addEventListener('onDropdownOpened', function (e)
{
    // the user has opened a dropdown. Make sure clicking "Mark as read" triggers our code

    var dropdown = document.getElementsByClassName(UIClassNames.DROPDOWN_CLASS)[0];
    if (dropdown == undefined) return;

    var menuItems = dropdown.getElementsByClassName(UIClassNames.DROPDOWN_ENTRY_CLASS);
    var reactResult = FindReact(document.getElementsByClassName(UIClassNames.OUTER_DROPDOWN_CLASS)[0]);
    if (reactResult == null) return;
    if (reactResult.props.children.length == 0) return;

    var reactMenuItems = reactResult.props.children[0].props.children;
    if (reactMenuItems.props == undefined) return;
    
    reactMenuItems = reactMenuItems.props.children;

    var markAsReadButton = null;
    var props = null;
    for (var i = 0; i < reactMenuItems.length; i++)
    {
        if (reactMenuItems[i] == null) continue;

        if (reactMenuItems[i].key == "mark_unread")
        {
            markAsReadButton = menuItems[i];
            props = reactMenuItems[i].props;
            break;
        }
    }

    if (props != null)
    {
        var name = props.chat.name;
        var formattedName = props.chat.contact.name;
        var jid = getJidOfChat(props.chat);
        var lastMessageIndex = props.chat.lastReceivedKey.id;
        var unreadCount = props.chat.unreadCount;
        var isGroup = props.chat.isGroup;
        var fromMe = props.chat.lastReceivedKey.fromMe;
        if (unreadCount > 0)
        {
            // this is mark-as-read button, not mark-as-unread
            markAsReadButton.addEventListener("mousedown", function (e)
            {
                var data = { name: name, formattedName: formattedName, jid: jid, lastMessageIndex: lastMessageIndex, 
                            fromMe: fromMe, unreadCount: unreadCount, isGroup: isGroup };

                document.dispatchEvent(new CustomEvent('onMarkAsReadClick', { detail: JSON.stringify(data) }));
            });
        }
    }
});

// Tells the isolated world (ui.js) that the read receipts of a chat were sent, with every normalized jid form of the chat (pn and lid)
function announceReceiptsSent(chat, jid)
{
    try
    {
        var jids = [normalizeJID(String(jid))];
        var context = buildChatMenuContext(chat);
        if (context) context.jids.forEach(function(other) { if (jids.indexOf(other) == -1) jids.push(other); });
        document.dispatchEvent(new CustomEvent("waIncognitoReceiptsSent", { detail: JSON.stringify({ jids: jids }) }));
    }
    catch (exception) { console.warn("WAIncognito: could not announce the sent read receipts"); }
}

document.addEventListener('sendReadConfirmation', async function (e)
{
    var data = JSON.parse(e.detail);
    const jid = normalizeJID(data.jid);
    const chat = await getChatByJID(jid);
    if (!chat) return;
    const chatJid = getJidOfChat(chat);

    const aliases = blockedChats.get(jid) ?? blockedChats.get(chatJid);
    const receiptJids = new Set([jid, chatJid, normalizeJID(chat.id.toString()), ...(aliases ?? [])]);
    const exception = { expiresAt: Date.now() + 2000 };
    function expireException()
    {
        for (const receiptJid of receiptJids)
            if (readReceiptExceptions.get(receiptJid) === exception) readReceiptExceptions.delete(receiptJid);
    }
    const expiryTimer = setTimeout(expireException, 2000);
    for (const receiptJid of receiptJids) readReceiptExceptions.set(receiptJid, exception);
    const unreadCount = chat.unreadCount;
    try
    {
        const marked = await window.WhatsAppAPI.Seen.sendSeen({ chat, afterAvailable: false });
        if (marked === false || (unreadCount > 0 && chat.unreadCount >= unreadCount))
            throw new Error("WhatsApp did not update the unread count");
    }
    catch (error)
    {
        clearTimeout(expiryTimer);
        expireException();
        console.warn("WAIncognito: Could not send read receipt", error);
        return;
    }

    if (aliases)
        for (const alias of aliases)
            if (blockedChats.get(alias) === aliases) blockedChats.delete(alias);
    if (unreadCount > 0) announceReceiptsSent(chat, jid);
    const warningMessage = document.getElementsByClassName("incognito-message")[0];
    if (warningMessage?.messageID?.startsWith(chatJid))
    {
        Velocity(warningMessage, { height: 0, opacity: 0, marginTop: 0, marginBottom: 0 }, { defaultDuration: 300, easing: [.1, .82, .25, 1] });
        setTimeout(function() {warningMessage.remove();}, 300);
    }

});

// A scheduled blue tick is due (core/receipt_scheduler.js, isolated world). Uses the newest state of the chat.
document.addEventListener("sendReadConfirmationForJid", async function(e)
{
    var data = JSON.parse(e.detail);
    var chat = null;
    for (var attempt = 0; attempt < 5 && !chat; attempt++)
    {
        chat = await getChatByJID(data.jid);
        if (!chat) await new Promise(function(resolve) { setTimeout(resolve, 2000); }); // right after startup the chats may not be loaded yet
    }
    if (!chat || !chat.unreadCount || !chat.lastReceivedKey) return;

    var payload = { jid: getJidOfChat(chat), index: chat.lastReceivedKey.id, fromMe: chat.lastReceivedKey.fromMe, unreadCount: chat.unreadCount };
    document.dispatchEvent(new CustomEvent('sendReadConfirmation', { detail: JSON.stringify(payload) }));
});

document.addEventListener("checkBlockedRevoke", function(event)
{
    if (typeof blockedRevokedIds !== "undefined" && blockedRevokedIds.has(event.detail)) event.preventDefault();
});

let revokeMessageCollection;
document.addEventListener("checkRevokedMessage", function(event)
{
    if (typeof event.detail !== "string") return;
    try
    {
        revokeMessageCollection ??= require("WAWebCollections")?.Msg;
        // shortcut: check the in-memory collection, add a keyed fallback if rendered revokes can miss the cache.
        if (revokeMessageCollection?.get(event.detail)?.type === "revoked") event.preventDefault();
    }
    catch {}
});

const blockedStatusDeletions = new Set();

function recordBlockedStatusDeletion(id)
{
    if (blockedStatusDeletions.has(id)) return;
    blockedStatusDeletions.add(id);
    // shortcut: keep 1,000 revokes in the current tab, use an archive if reload persistence is needed.
    if (blockedStatusDeletions.size > 1000)
        blockedStatusDeletions.delete(blockedStatusDeletions.values().next().value);
    document.dispatchEvent(new CustomEvent("onStatusDeletionBlocked"));
}

function statusMessageId(key)
{
    if (typeof key === "string")
        return /^(?:true|false)_status@broadcast_(.+?)(?:_[^_]+@[^_]+)?$/.exec(key)?.[1];
    if (key?.remote?.toString() === "status@broadcast" && typeof key.id === "string")
        return key.id;
}

function statusMessageFromProps(props)
{
    return props?.msg ?? props?.message ?? props?.statusMessage ?? props?.statusMsg ?? props?.currentMsg;
}

document.addEventListener("getStatusViewerInfo", function (event)
{
    const node = event.target;
    const viewer = node.closest?.('[data-animate-status-viewer], [data-testid="status-video"]');
    if (!viewer) return;

    let id = statusMessageId(node.closest("[data-id]")?.getAttribute("data-id"));
    let name;
    let timestamp;
    let mimeType;
    for (const element of node === viewer ? [node] : [node, viewer])
    {
        const fiberKey = Object.keys(element).find(key => key.startsWith("__reactFiber$"));
        let fiber = element[fiberKey];
        // shortcut: check nearby React props, use a stable viewer API if WhatsApp exposes one.
        for (let depth = 0; fiber && depth < 16 && (!id || !name || !timestamp || !mimeType); depth++, fiber = fiber.return)
        {
            const props = fiber.memoizedProps;
            const message = statusMessageFromProps(props);
            const messageId = statusMessageId(message?.id ?? message?.__x_id) ?? message?.id?.id;
            id ??= messageId ?? statusMessageId(props?.msgKey) ?? statusMessageId(props?.msgId);
            if (messageId && messageId === id)
            {
                const sentAt = message.t ?? message.__x_t;
                if (Number.isFinite(sentAt) && sentAt > 0) timestamp ??= sentAt;
                const format = message.mimetype ?? message.__x_mimetype ?? message.mediaData?.mimetype;
                if (typeof format === "string" && format) mimeType ??= format;
            }
            const contact = props?.contact ?? props?.status?.contact ?? props?.initialStatus?.contact;
            const displayName = contact?.formattedName ?? contact?.name ?? contact?.pushname;
            if (!name && typeof displayName === "string") name = displayName;
        }
    }

    if (!id && node === viewer && blockedStatusDeletions.size)
    {
        // shortcut: text statuses have no media element, inspect the viewer's first 200 fibers until it exposes the active ID.
        const fiberKey = Object.keys(viewer).find(key => key.startsWith("__reactFiber$"));
        const child = viewer[fiberKey]?.child;
        const pending = child ? [child] : [];
        for (let count = 0; pending.length && count < 200; count++)
        {
            const fiber = pending.pop();
            const props = fiber.memoizedProps;
            const message = statusMessageFromProps(props);
            const candidate = statusMessageId(message?.id ?? message?.__x_id) ?? statusMessageId(props?.msgKey) ?? statusMessageId(props?.msgId);
            if (candidate && id && candidate !== id)
            {
                id = undefined;
                break;
            }
            id ??= candidate;
            if (fiber.sibling) pending.push(fiber.sibling);
            if (fiber.child) pending.push(fiber.child);
        }
        if (pending.length) id = undefined;
    }

    if (id && typeof statusViewerIdResolutions !== "undefined") statusViewerIdResolutions++;
    document.dispatchEvent(new CustomEvent("onStatusViewerInfo", {
        detail: JSON.stringify({ id, name, timestamp, mimeType, deleted: Boolean(id && blockedStatusDeletions.has(id)) })
    }));
});


// Disappearing messages saved for a chat (core/ephemeral_keeper.js): the list, and the media of one of them
document.addEventListener("getEphemeralForChat", async function(e)
{
    var data = JSON.parse(e.detail);
    var reply = { messageID: data.messageID, items: [] };
    try
    {
        var result = await loadEphemeralForChats(data.chatJids || []);
        reply.items = summarizeEphemeralRecords(result.records);
    }
    catch (exception)
    {
        console.warn("WAIncognito: could not load the saved disappearing messages");
    }
    document.dispatchEvent(new CustomEvent("onEphemeralForChatReceived", { detail: JSON.stringify(reply) }));
});

document.addEventListener("downloadEphemeralMedia", async function(e)
{
    var data = JSON.parse(e.detail);
    var reply = { messageID: data.messageID, ok: false, error: null };
    try
    {
        var record = await loadEphemeralRecord(data.id);
        if (!record || !record.mediaMeta) throw new Error("no-media");
        var meta = record.mediaMeta;
        var decrypted = await WhatsAppAPI.downloadManager.downloadAndMaybeDecrypt({ directPath: meta.directPath, encFilehash: meta.fileEncSha256,
            filehash: meta.fileSha256, mediaKey: meta.mediaKey, type: meta.type, signal: (new AbortController).signal });
        reply.b64 = arrayBufferToBase64(decrypted);
        reply.mimetype = meta.mimetype;
        reply.ok = true;
    }
    catch (exception)
    {
        reply.error = "media-unavailable"; // for example expired on the server
    }
    document.dispatchEvent(new CustomEvent("onEphemeralMediaReceived", { detail: JSON.stringify(reply) }));
});

// A scheduled message is due (core/send_scheduler.js, isolated world)
document.addEventListener("waIncognitoSendText", async function(e)
{
    var data = JSON.parse(e.detail);
    var result = await sendTextToChat(data.jid, data.text);
    document.dispatchEvent(new CustomEvent("onSendTextResult", { detail: JSON.stringify({ id: data.id, messageID: data.id, ok: result.ok, error: result.error || null }) }));
});

// The original versions of an edited message (core/edit_tracker.js), asked for by the "Original" button
document.addEventListener("getEditHistory", async function(e)
{
    var data = JSON.parse(e.detail);
    var reply = { messageID: data.messageID, edits: [] };
    try
    {
        var history = await loadEditHistory(data.messageID);
        reply.edits = history.edits.map(function(edit) { return { original: edit.original, newText: edit.newText, ts: edit.ts, originalTs: edit.originalTs }; });
    }
    catch (exception)
    {
        console.warn("WAIncognito: could not load the edit history");
    }
    document.dispatchEvent(new CustomEvent("onEditHistoryReceived", { detail: JSON.stringify(reply) }));
});

document.addEventListener("getDeviceTypeForMessage", function(e)
{
    var data = JSON.parse(e.detail);
    var msgID = data.messageID;
    var deviceType = null;

    if (typeof deviceTypesPerMessage !== "undefined" && NodeHandler.contactToggle(data.chatJid, "showDeviceTypes", showDeviceTypesEnabled))
        deviceType = deviceTypesPerMessage.get(msgID);

    document.dispatchEvent(new CustomEvent("onDeviceTypeReceived", {detail: JSON.stringify({deviceType: deviceType, messageID: msgID})}));
});

function markChatAsBlocked(chat)
{
    if (!chat.lastReceivedKey) return;
    if (chat.unreadCount == 0 && chat.pendingSeenCount == 0)
    {
        // console.log("WAIncognito: Not marking chat " + getJidOfChat(chat) + " as blocked because unread count is 0");
        return;
    }

    var currentChat = getCurrentChat();
    var messageID = getJidOfChat(chat) + chat.lastReceivedKey.id;

    if (currentChat?.id.user == chat.id.user)
    {
        //
        // Create a "receipts blocked" warning if needed
        //

        var warningMessage = document.getElementsByClassName("incognito-message").length > 0 ?
        document.getElementsByClassName("incognito-message")[0] : null;
        var warningWasEmpty = warningMessage == null;
        if (warningMessage == null)
        {
            warningMessage = document.createElement('div');
            warningMessage.setAttribute('class', 'incognito-message middle');
            warningMessage.textContent = t("receipt.blocked");

            var sendButton = document.createElement('div');
            sendButton.setAttribute('class', 'incognito-send-button');
            sendButton.textContent = t("receipt.markRead");
            warningMessage.appendChild(sendButton);

            // "Send later…" (receipt.later), only with the option "sendLaterEnabled". Inserted BEFORE the send button, because the
            // send button must stay the last child
            if ((window.WAIncognitoOptions || {}).sendLaterEnabled)
            {
                var scheduleButton = document.createElement('div');
                scheduleButton.setAttribute('class', 'incognito-send-button incognito-schedule-button');
                scheduleButton.textContent = t("receipt.later");
                warningMessage.insertBefore(scheduleButton, sendButton);
            }
        }
        else
        {
            // we already have a warning message, remove it first
            warningMessage.remove();
        }

        var scheduleReceiptButton = warningMessage.querySelector(".incognito-schedule-button");
        if (scheduleReceiptButton)
        {
            var chatContext = buildChatMenuContext(chat);
            var chatJids = chatContext ? chatContext.jids : [];
            scheduleReceiptButton.setAttribute("data-incognito-jids", JSON.stringify(chatJids));
            scheduleReceiptButton.textContent = scheduleButtonLabel(chatJids);
            scheduleReceiptButton.onclick = function ()
            {
                document.dispatchEvent(new CustomEvent('onScheduleReceiptClick', { detail: JSON.stringify({ context: buildChatMenuContext(chat) }) }));
            };
        }

        var sendButton = warningMessage.lastChild;
        sendButton.setAttribute('class', 'incognito-send-button');
        sendButton.textContent = t("receipt.markRead");
        sendButton.onclick = function ()
        {
            var data = {
                name: chat.name, jid: getJidOfChat(chat), lastMessageIndex: chat.lastReceivedKey.id,
                fromMe: chat.lastReceivedKey.fromMe, unreadCount: chat.unreadCount, isGroup: chat.isGroup,
                formattedName: chat.contact.name
            };
            document.dispatchEvent(new CustomEvent('onMarkAsReadClick', { detail: JSON.stringify(data) }));
        };

        warningMessage.messageID = messageID;

        //
        // Put that warning in the chat panel, under the unread counter or at the bottom
        //

        var innerChatPanel = document.querySelector('[data-testid="conversation-panel-messages"]') || document.getElementsByClassName(UIClassNames.INNER_CHAT_PANEL_CLASS)[0];
        if (!innerChatPanel) return;
        var unreadMarker = getUnreadMarkerElement(innerChatPanel);
        if (unreadMarker != null)
            unreadMarker.parentNode.insertBefore(warningMessage, unreadMarker.nextSibling);
        else
        {
            warningMessage.setAttribute('class', 'incognito-message');
            innerChatPanel.appendChild(warningMessage);
        }
    }
    else
    {
        console.warn("WAIncognito: Could not mark chat " + chat.id + " as blocked.");
    }

    //
    // turn the unread counter of the chat to red
    //

    function markUnreadCounter()
    {
        var blockedChatElem = findChatEntryElementForJID(chat.id);
        chat.pendingSeenCount = 0;

        if (blockedChatElem != null)
        {
            var unreadCounter = blockedChatElem.querySelector("html[dir] ." + UIClassNames.UNREAD_COUNTER_CLASS);
            if (unreadCounter && !unreadCounter.className.includes("blocked-color"))
                unreadCounter.classList.add("blocked-color");
        }
    }

    markUnreadCounter();
    setTimeout(markUnreadCounter, 200); // for multi-device pendingSeenCount
    

    // if it didn't exist previously, animate it in
    if (warningMessage && (!isChatBlocked(getJidOfChat(chat)) || warningWasEmpty))
        Velocity(warningMessage, { scaleY: [1, 0], opacity: [1, 0] }, { defaultDuration: 400, easing: [.1, .82, .25, 1] });

    if (warningMessage)
        warningMessage.firstChild.textContent = t("receipt.blocked");
}

function setGlobalColorVaraibleString(variable, colorString)
{
    // TODO: I must think of a way to auto detect the selector, or set the global color in a better way
    //       it it currently very hacky
    // To get the new selector, look in e.g https://static.whatsapp.net/rsrc.php/v5/yK/l/0,cross/W3PYxWkG2-yfN1x-cay_sOU0sr-k7QgkZlwij8nbyzl0.css
    // search for --WDS-persistent-always-branded

    var selector2 = ".xj6uduu.xj6uduu, .xj6uduu.xj6uduu:root";
    var selector3 = ".x8mwjyx.x8mwjyx, .x8mwjyx.x8mwjyx:root";
    var selector4 = ".x1h89ln0.x1h89ln0, .x1h89ln0.x1h89ln0:root";
    var selector5 = ".xul6ihk.xul6ihk, .xul6ihk.xul6ihk:root";
    var selector6 = ".x1646n1n.x1646n1n,.x1646n1n.x1646n1n:root";
    var selector7 = ".x8rilwt.x8rilwt, .x8rilwt.x8rilwt:root";
    var selector8 = ".xfmqtgv.xfmqtgv, .xfmqtgv.xfmqtgv:root";

    if (document.querySelector(selector8))
        document.querySelector(selector8).style.setProperty(variable, colorString);

    if (document.querySelector(selector6))
        document.querySelector(selector6).style.setProperty(variable, colorString);
    if (document.querySelector(selector7))
        document.querySelector(selector7).style.setProperty(variable, colorString);
    
    if (document.querySelector(selector2))
        document.querySelector(selector2).style.setProperty(variable, colorString);

    if (document.querySelector(selector5))
        document.querySelector(selector5).style.setProperty(variable, colorString);

    if (document.querySelector(UIClassNames.GLOBAL_COLORS_CONTAINER_SELECTOR))
    {
        document.querySelector(UIClassNames.GLOBAL_COLORS_CONTAINER_SELECTOR).style.setProperty(variable, colorString);
    }

    if (document.querySelector(selector3))
    {
        document.querySelector(selector3).style.setProperty(variable, colorString);
    }
    
    if (document.querySelector(":root"))
    {
        document.querySelector(':root').style.setProperty(variable, colorString);
    }
    
    if (document.querySelector(".color-refresh"))
    {
        document.querySelector('.color-refresh').style.setProperty(variable, colorString);
    }
}

function getUnreadMarkerElement(parentElement = null)
{
    if (parentElement == null) parentElement = document;

    var elements1 = parentElement.getElementsByClassName(UIClassNames.UNREAD_MARKER_CLASS)
    var elements2 = parentElement.getElementsByClassName(UIClassNames.UNREAD_MARKER_CLASS_2);
    var elements3 = parentElement.getElementsByClassName(UIClassNames.UNREAD_MARKER_CLASS_3);

    if (elements1.length > 0) return elements1[0];
    if (elements2.length > 0) return elements2[0];
    if (elements3.length > 0) return elements3[0];

    return null;
}

setTimeout(function() {
    if (!window.WAdebugMode || !window.onerror) return;

    // WhatsApp hooks window.onerror.
    // This makes extension-related errors not printed out,
    // so make a hook-on-hook to print those first
    var originalOnError = window.onerror;
    window.onerror = function(message, source, lineno, colno, error)
    {
        console.error(error);
        originalOnError.call(window, message, source, lineno, colno, error);
    }
}, 1000);
