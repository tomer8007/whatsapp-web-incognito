// 
// Interception of WhatsApp packets and handling nodes
//

// Global enforcing variables
var readConfirmationsHookEnabled = true;
var onlineUpdatesHookEnabled = false;
var typingUpdatesHookEnabled = false;
var saveDeletedMsgsHookEnabled = false;
// When the first real options update reached this world (ms timestamp), null before. Until then the defaults above are only
// placeholders: right after a reconnect the offline backlog can arrive before the options do (see NodeHandler.shouldBlockRevoke).
var optionsReceivedAt = null;
var showDeviceTypesEnabled = true;
var autoReceiptOnReplay = true;

var STATUS_BROADCAST_JID = "status@broadcast";

let hasDecodedStanza = false;
let isInterceptionWorking = false;
let interceptionWarningTimer;
var readReceiptExceptions = new Map();
var blockedChats = new Map();
var deviceTypesPerMessage = new Map();

// the first frames after startup can arrive before WhatsApp's modules are loaded: log that once, as a note, not an error per frame
var notReadyLogged = false;
function logNotReadyOnce()
{
    if (notReadyLogged) return;
    notReadyLogged = true;
    console.log("WhatsIncognito: WhatsApp is still loading, early packets are passed through until the hook is ready.");
}

// debugging flags
var WAdebugMode = false;
var WALogs = false;
var xmlDebugging = true;
var WAPassthrough = false;
var WAPassthroughWithDebug = false;

function warnIfInterceptionDoesNotRecover()
{
    if (hasDecodedStanza || interceptionWarningTimer !== undefined || WAPassthroughWithDebug) return;
    // Give reconnects and subsequent packets a chance to recover from the first failed decode.
    interceptionWarningTimer = setTimeout(() =>
    {
        if (!hasDecodedStanza && !WAPassthrough && !WAPassthroughWithDebug)
            document.dispatchEvent(new CustomEvent("waIncognitoInterceptionFailed"));
    }, 5000);
}

initialize();

//
// a WebSocket frame is about to be sent out.
//
wsHook.before = function (originalData, url)
{
    var promise = async function(originalData) {

    if (WAPassthrough) return originalData;

    try
    {
        if (!(originalData instanceof ArrayBuffer || originalData instanceof Uint8Array)) return originalData;

        // encrytped binary payload
        var decryptedNodes = await MultiDevice.decryptNoisePacket(originalData, /* isIncoming */ false);
        if (decryptedNodes == null) return originalData;
        let didBlockNode = false;

        for (var i = 0; i < decryptedNodes.length; i++)
        {
            var decryptedFrameInfo = decryptedNodes[i];
            var decryptedFrame = decryptedFrameInfo.frame;
            var counter = decryptedFrameInfo.counter;

            var realNode = await decodeAndCheckStanza(decryptedFrame, false);
            
            var [isAllowed, manipulatedNode] = await NodeHandler.interceptOutgoingNode(realNode);
            if (!isAllowed) didBlockNode = true;
            decryptedNodes[i] = {node: manipulatedNode, counter: counter};

            if (WAdebugMode || WAPassthroughWithDebug)
            {
                printNode(manipulatedNode, /* isIncoming */ false, decryptedFrame.byteLength);
                if (WAPassthroughWithDebug) return originalData;
            }
        }

        const packedNode = didBlockNode
            ? await MultiDevice.encryptAndPackNodesForSending(decryptedNodes, false)
            : originalData;

        if (!isInterceptionWorking && decryptedNodes.length)
        {
            isInterceptionWorking = true;
            console.log("WhatsIncognito: Interception is working.");
            document.dispatchEvent(new CustomEvent("onInterceptionWorking", { detail: JSON.stringify({ isInterceptionWorking: true }) }));
        }

        return packedNode;
    }
    catch (exception)
    {
        if (typeof(exception) == "string" && exception.includes("counter"))
        {
            warnIfInterceptionDoesNotRecover();
            if (WAdebugMode) console.log(exception);
            return originalData;
        }
        if (isWhatsAppAPINotReady(exception))
        {
            logNotReadyOnce();
            return originalData;
        }
        
        console.error("WhatsIncognito: Passing-through outgoing packet due to exception:");
        console.error(exception);
        if (WAdebugMode) console.error(originalData);
        return originalData;
    }

    };

    return MultiDevice.enqueuePromise(promise, originalData, false);
}

//
// a WebScoket frame was received from network.
//
wsHook.after = function (messageEvent, url)
{
    var promise = async function(messageEvent) {
    
    if (WAPassthrough) return messageEvent;

    try
    {
        var originalData = messageEvent.data;

        if (!(originalData instanceof ArrayBuffer || originalData instanceof Uint8Array)) return messageEvent;

        var decryptedNodes = await MultiDevice.decryptNoisePacket(originalData, /* isIncoming */ true);
        if (decryptedNodes == null) return messageEvent;

        var didBlockNode = false;
        for (var i = 0; i < decryptedNodes.length; i++)
        {
            var decryptedFrameInfo = decryptedNodes[i];
            var decryptedFrame = decryptedFrameInfo.frame;
            var counter = decryptedFrameInfo.counter;

            var realNode = await decodeAndCheckStanza(decryptedFrame, true);
            
            if (WAdebugMode || WAPassthroughWithDebug)
            {
                printNode(realNode, /* isIncoming */ true, decryptedFrame.byteLength);
                
                if (WAPassthroughWithDebug) return messageEvent;
            }

            var [isAllowed, manipulatedNode] = await NodeHandler.interceptReceivedNode(realNode);

            if (!isAllowed)
            {
                didBlockNode = true;
            }

            decryptedNodes[i] = {node: manipulatedNode, counter: counter};
        }

        if (didBlockNode) messageEvent.data = await MultiDevice.encryptAndPackNodesForSending(decryptedNodes, true);

        return messageEvent;
    }
    catch (exception)
    {
        if (exception.message && exception.message.includes("stream end")) return messageEvent;
        if (typeof(exception) == "string" && exception.includes("counter"))
        {
            warnIfInterceptionDoesNotRecover();
            if (WAdebugMode) console.log(exception);
            return messageEvent;
        }
        if (isWhatsAppAPINotReady(exception))
        {
            logNotReadyOnce();
            return messageEvent;
        }

        console.error("Passing-through incoming packet due to error:");
        console.error(exception);
        if (WAdebugMode) console.error(originalData);
        //debugger;
        return messageEvent;
    };

    };

    return MultiDevice.enqueuePromise(promise, messageEvent, true);
}

//
// Message restore feauture
//


// Ids (only ids) of the messages whose revoke we blocked this page load. The row of such a message may be rendered long after the
// block (offline backlog: the original and its revoke arrive in one packet), so the "Deleted" mark must not depend on the row
// existing at block time: see markBlockedRevokeRows and the checkBlockedRevoke answer (injected_ui.js).
var blockedRevokedIds = new Set();
var BLOCKED_REVOKED_IDS_CAP = 2000;

function rememberBlockedRevoke(deletedMessageId)
{
    if (deletedMessageId == null) return;
    blockedRevokedIds.add(String(deletedMessageId));
    if (blockedRevokedIds.size > BLOCKED_REVOKED_IDS_CAP) blockedRevokedIds.delete(blockedRevokedIds.values().next().value);
}

// Marks the rendered rows of a deleted message in red (styles.css). Honors the contact's "markDeleted" toggle. Returns how many rows were marked.
function markBlockedRevokeRows(deletedMessageId, remoteJid)
{
    try
    {
        if (!NodeHandler.contactToggle(remoteJid, "markDeleted", true)) return 0;
        var rows = document.querySelectorAll("[data-id*='" + CSS.escape(String(deletedMessageId)) + "']");
        for (var n = 0; n < rows.length; n++) rows[n].setAttribute("data-incognito-deleted", "true");
        return rows.length;
    }
    catch (e) { return 0; }
}

// called from node_handler.js when a message node is blocked
function onDeletionMessageBlocked(message, remoteJid, messageId, deletedMessageId, participant)
{
    var isStatus = remoteJid == STATUS_BROADCAST_JID;
    if (isStatus) recordBlockedStatusDeletion(deletedMessageId);
    else rememberBlockedRevoke(deletedMessageId);

    // do GUI operations after a small timeout. TODO: move it to injected_ui.js
    setTimeout(function()
    {
        try
        {
            if (isStatus)
            {
                // a status the sender deleted: tell the user, and keep it only if saveDeletedStatus is on
                notifyDeletedMessage("status-delete", remoteJid, deletedMessageId, participant);
                if ((window.WAIncognitoOptions || {}).saveDeletedStatus)
                {
                    var statusWaitTime = window.WhatsAppAPI != undefined ? 100 : 5000;
                    setTimeout(async function()
                    {
                        try { await findDeletedMessageAndSaveContents(message, remoteJid, messageId, deletedMessageId, participant); }
                        catch (e) { console.warn("WAIncognito: saving a deleted status failed"); }
                    }, statusWaitTime);
                }
                return;
            }

            // In case the message already appears on screen, mark it in red; rows that appear later are marked when they render
            markBlockedRevokeRows(deletedMessageId, remoteJid);

            notifyDeletedMessage("delete", remoteJid, deletedMessageId);

            // Now, save the deleted message in the DB after a short wait
            var waitTime = window.WhatsAppAPI != undefined ? 100 : 5000;
            setTimeout(async function() 
            {
                try { await findDeletedMessageAndSaveContents(message, remoteJid, messageId, deletedMessageId); }
                catch (e) { console.warn("WAIncognito: saving a deleted message failed"); }
            }, waitTime);
        }
        catch (e)
        {
            console.error(e);
        }
        
    }
    , 10);
}

// Asks the isolated world (core/toast.js) to show a toast. Best effort: never throws.
function dispatchIncognitoToast(kind, chatName, preview, targetId, before)
{
    document.dispatchEvent(new CustomEvent("waIncognitoToast", { detail: JSON.stringify({kind: kind, chatName: chatName, preview: preview || "", targetId: targetId || null, before: before || null}) }));
}

function getChatDisplayName(chat, fallbackJid)
{
    if (chat)
    {
        var name = chat.formattedTitle || chat.name || (chat.contact && (chat.contact.name || chat.contact.pushname));
        if (name) return String(name);
    }
    return fallbackJid ? String(fallbackJid).split("@")[0] : "";
}

async function notifyDeletedMessage(kind, chatJid, deletedMessageId, nameJid)
{
    try
    {
        var options = NodeHandler.optionsFor(nameJid || chatJid);
        if (!options.toastOnDelete) return; // nothing would be shown, skip the lookups

        var chat = await getChatByJID(nameJid || chatJid, deletedMessageId);
        var preview = "";
        if (chat && chat.msgs && chat.msgs.getModelsArray)
        {
            var original = chat.msgs.getModelsArray().find(function(m) { return m.id && m.id.id == deletedMessageId; });
            if (original && typeof original.body == "string" && !original.isMedia) preview = original.body;
            else if (original && original.caption) preview = original.caption;
        }
        dispatchIncognitoToast(kind, getChatDisplayName(chat, nameJid || chatJid), preview);
    }
    catch (e)
    {
        console.warn("WAIncognito: could not build the deletion toast");
    }
}

async function notifyEditedMessage(chatJid, preview, targetId, before, afterKnown)
{
    try
    {
        var options = NodeHandler.optionsFor(chatJid);
        if (!options.toastOnEdit) return;

        var chat = await getChatByJID(chatJid, targetId);
        dispatchIncognitoToast("edit", getChatDisplayName(chat, chatJid), preview, targetId, afterKnown ? before : null);
    }
    catch (e)
    {
        console.warn("WAIncognito: could not build the edit toast");
    }
}

var MAX_DELETED_MSG_SAVE_ATTEMPTS = 30;

// The status collection (see wa-js): StatusV3CollectionImpl || StatusV3Collection || StatusCollection
function getStatusCollection()
{
    try
    {
        var statusModule = require("WAWebStatusCollection");
        var collection = statusModule && (statusModule.StatusV3CollectionImpl || statusModule.StatusV3Collection || statusModule.StatusCollection);
        if (collection) return collection;
    }
    catch (e) { /* module not loaded */ }

    try
    {
        if (typeof findExport == "function") return findExport("StatusV3Collection");
    }
    catch (e) { /* not found */ }
    return null;
}

// The statuses of one contact (the collection entry, with .msgs), from the statuses that are loaded. null when not found.
function findStatusEntry(participantJid)
{
    var collection = getStatusCollection();
    if (!collection || !participantJid) return null;

    var jid = String(participantJid).replace(/:\d+@/, "@");
    var user = jid.split("@")[0];
    var entry = null;
    try
    {
        var wid = (isUserJid(jid) && window.WhatsAppAPI && WhatsAppAPI.WAWebWidFactory && WhatsAppAPI.WAWebWidFactory.createWid) ? WhatsAppAPI.WAWebWidFactory.createWid(jid) : jid;
        entry = collection.get(wid);
    }
    catch (e) { /* fall back to a scan */ }

    if (!entry && collection.getModelsArray)
    {
        entry = collection.getModelsArray().find(function(m) { return m.id && m.id.user == user; });
    }
    return entry || null;
}

// The message of a status the sender has deleted, from the statuses that are still loaded. null when not found (yet).
function findStatusMessage(participantJid, deletedMessageId)
{
    var entry = findStatusEntry(participantJid);
    if (!entry || !entry.msgs || !entry.msgs.getModelsArray) return null;

    return entry.msgs.getModelsArray().find(function(m) { return m.id && m.id.id == deletedMessageId; }) || null;
}

const pendingDeletedMessages = new Set();

async function findDeletedMessageAndSaveContents(message, remoteJid, messageId, deletedMessageId, participant = null)
{
    if (pendingDeletedMessages.has(deletedMessageId)) return;
    pendingDeletedMessages.add(deletedMessageId);
    try
    {
        for (let attempt = 0; attempt <= MAX_DELETED_MSG_SAVE_ATTEMPTS; attempt++)
        {
            if (attempt) await sleep(attempt <= 4 ? 500 : 1000);
            if (remoteJid === STATUS_BROADCAST_JID)
            {
                const status = findStatusMessage(participant, deletedMessageId);
                if (!status) continue;
                await saveDeletedMessage(status, { participant, remoteJid }, messageId, "status");
                return;
            }

            try
            {
                const chat = await getChatByJID(remoteJid, deletedMessageId);
                if (!chat) continue;
                const findLoaded = () => chat.msgs.getModelsArray().find(msg => msg.id.id === deletedMessageId);
                let original = findLoaded();
                if (!original)
                {
                    if (chat.loadEarlierMsgs) await chat.loadEarlierMsgs();
                    else await WhatsAppAPI.LoadEarlierMessages.loadEarlierMsgs({chat});
                    original = findLoaded();
                }
                if (!original) continue;
                const saved = await saveDeletedMessage(original, message.protocolMessage.key, messageId);
                if (saved) markBlockedRevokeRows(deletedMessageId, remoteJid);
                return;
            }
            catch (error)
            {
                if (WAdebugMode) console.warn("WAIncognito: Deleted message recovery failed", error);
            }
        }
        console.warn("WAIncognito: Giving up on saving a deleted message");
    }
    finally
    {
        pendingDeletedMessages.delete(deletedMessageId);
    }
}

async function saveDeletedMessage(deletedMessage, deletedMessageKey, revokeMessageID, kind = "deleted")
{
    // Determine author data
    var author = String(deletedMessageKey.participant || "").split("@")[0].split(":")[0]
    if (author == "")
    {
        // maybe it's an @lid or @g.us
        author = deletedMessageKey.remoteJid;
    }

    let body = "";
    let isMedia = false;

    // Stickers & Documents are not considered media for some reason, so we have to check if it has a mediaKey and also set isMedia == true
    if (deletedMessage.isMedia || deletedMessage.mediaKey)
    {
        isMedia = true;

        // get extended media key              
        try
        {
            const decryptedData = await WhatsAppAPI.downloadManager.downloadAndMaybeDecrypt({ directPath: deletedMessage.directPath, 
                encFilehash: deletedMessage.encFilehash, filehash: deletedMessage.filehash, mediaKey: deletedMessage.mediaKey, 
                type: deletedMessage.type, signal: (new AbortController).signal });

            body = new Blob([decryptedData], { type: deletedMessage.mimetype || "application/octet-stream" });

        }
        catch (e) { console.error(e); }
    }
    else 
    {   
        body = deletedMessage.body;
    }

    let deletedMsgRecord = {}
    deletedMsgRecord.id = deletedMessage.id.id;
    deletedMsgRecord.originalID = deletedMessage.id.id;
    deletedMsgRecord.revokeMessageID = revokeMessageID;
    deletedMsgRecord.body = body;
    deletedMsgRecord.timestamp = deletedMessage.t;
    deletedMsgRecord.from = author;
    deletedMsgRecord.isMedia = isMedia;
    deletedMsgRecord.fileName = deletedMessage.filename;
    deletedMsgRecord.mimetype = deletedMessage.mimetype;
    deletedMsgRecord.type = deletedMessage.type;
    deletedMsgRecord.mediaText = deletedMessage.text;
    deletedMsgRecord.Jid = deletedMessageKey.remoteJid;
    deletedMsgRecord.chatId = deletedMessage.id && deletedMessage.id.remote ? String(deletedMessage.id.remote) : null; // the resolved chat (PN or LID)
    deletedMsgRecord.lng = deletedMessage.lng;
    deletedMsgRecord.lat = deletedMessage.lat;
    if (kind != "deleted") deletedMsgRecord.kind = kind; // "status": the plaintext `msgs` store holds it too, so keep the kind

    if ("id" in deletedMsgRecord)
    {
        return await new Promise(function(resolve)
        {
            const transcation = window.deletedMessagesDB.transaction('msgs', "readwrite");
            let request = transcation.objectStore("msgs").add(deletedMsgRecord);
            request.onerror = (e) =>
            {
                if (request.error.name == "ConstraintError")
                {
                    // ConstraintError occurs when an object with the same id already exists
                    // This will happen when we get the revoke message again from the server
                    console.log("WhatsIncognito: Not saving message becuase the message ID already exists");
                    resolve(true); // it is in the DB
                } 
                else
                {
                    console.log("WhatsIncognito: Unexpected error saving deleted message");
                    resolve(false);
                }
            };
            request.onsuccess = (e) =>
            {
                console.log("WhatsIncognito: Saved a deleted message successfully.");
                resolve(true);
            }
        });
    }
    else
    {
        console.log("WhatsIncognito: Deleted message contents not found");
    }
    return false;
}

//
// View once feature
//

const pendingViewOnceMedia = new Set();
let viewOnceMediaQueue = Promise.resolve();

function interceptViewOnceMessages(e2eMessage, messageId)
{
    if (!messageId || pendingViewOnceMedia.has(messageId)) return;
    const wrapped = e2eMessage.viewOnceMessageV2?.message;
    const media = wrapped?.imageMessage ?? wrapped?.videoMessage ?? e2eMessage.viewOnceMessageV2Extension?.message?.audioMessage;
    if (!media?.directPath || !media.mimetype || !media.fileEncSha256 || !media.fileSha256 || !media.mediaKey) return;
    const { directPath, mimetype, fileEncSha256, fileSha256, mediaKey, caption } = media;
    const type = wrapped?.imageMessage ? "image" : wrapped?.videoMessage ? "video" : "audio";

    // Serialize media downloads separately so frames keep flowing without accumulating downloaded files.
    pendingViewOnceMedia.add(messageId);
    viewOnceMediaQueue = viewOnceMediaQueue
        .then(() => saveViewOnceMedia({ directPath, mimetype, fileEncSha256, fileSha256, mediaKey, caption, type }, messageId))
        .catch(error => console.warn("WAIncognito: Could not save view-once media", error))
        .finally(() => pendingViewOnceMedia.delete(messageId));
}

async function saveViewOnceMedia(media, messageId)
{
    const controller = new AbortController();
    const { signal } = controller;
    let timeout;
    const deadline = new Promise((resolve, reject) =>
    {
        timeout = setTimeout(() =>
        {
            const error = new Error("View-once media save timed out");
            reject(error);
            controller.abort(error);
        }, 60000);
    });
    try
    {
        await Promise.race([deadline, archiveViewOnceMedia(media, messageId, signal)]);
    }
    finally
    {
        clearTimeout(timeout);
    }
}

async function archiveViewOnceMedia(media, messageId, signal)
{
    const db = await openMessageArchive("viewOnce");
    signal.throwIfAborted();
    while (!window.WhatsAppAPI?.downloadManager?.downloadAndMaybeDecrypt)
    {
        await sleep(5000);
        signal.throwIfAborted();
    }
    const decryptedData = await window.WhatsAppAPI.downloadManager.downloadAndMaybeDecrypt({
        directPath: media.directPath,
        encFilehash: btoa(String.fromCharCode(...media.fileEncSha256)),
        filehash: btoa(String.fromCharCode(...media.fileSha256)),
        mediaKey: btoa(String.fromCharCode(...media.mediaKey)),
        type: media.type,
        signal
    });
    signal.throwIfAborted();

    const blob = new Blob([decryptedData], { type: media.mimetype });
    await new Promise((resolve, reject) =>
    {
        const transaction = db.transaction("msgs", "readwrite");
        const request = transaction.objectStore("msgs").add({ id: messageId, blob, caption: media.caption });
        transaction.oncomplete = () =>
        {
            document.dispatchEvent(new CustomEvent("onViewOnceMediaSaved", { detail: messageId }));
            resolve();
        };
        transaction.onabort = () =>
        {
            if (request.error?.name === "ConstraintError") resolve();
            else reject(transaction.error);
        };
    });
}



//
// Miscellaneous 
//

async function decryptE2EMessagesFromNode(node)
{
    // decrypt the signal message
    try
    {
        const decrypted = await MultiDevice.decryptE2EMessagesFromMessageNode(node);
        return decrypted.map(entry => entry.message);
    }
    catch (exception)
    {
        console.error("Could not decrypt E2E message with type " + node.attrs["type"] + " due to exception:");
        console.error(exception);
        waDebugBreak();
    }
}

function printNode(node, isIncoming = false, decryptedFrameLength)
{
    var objectToPrint = xmlDebugging ? nodeToElement(node) : node;
    if (isIncoming)
    {
        console.log("[In] Received binary (" + decryptedFrameLength + " bytes, decrypted)): ");
    }
    else
    {
        console.log("[Out] Sending binary (" + decryptedFrameLength + " bytes, decrypted): ");
    }

    console.log(node);

    if (xmlDebugging)
    {
        console.dirxml(objectToPrint);
        objectToPrint.remove();
    }
    else
    {
        console.log(objectToPrint);
    }
}

function exposeWhatsAppAPI()
{
    window.WhatsAppAPI = {};

    // React Native
    window.WhatsAppAPI.downloadManager = require("WAWebDownloadManager").downloadManager;
    window.WhatsAppAPI.ChatCollection = require("WAWebChatCollection").ChatCollection;
    window.WhatsAppAPI.Seen = require("WAWebUpdateUnreadChatAction");
    window.WhatsAppAPI.Communication = require("WAComms").getComms();
    installUnreadCountHook(window.WhatsAppAPI.Seen);
    window.WhatsAppAPI.LoadEarlierMessages = require("WAWebChatLoadMessages");
    window.WhatsAppAPI.sendPresenceStatusProtocol = require("WASendPresenceStatusProtocol").sendPresenceStatusProtocol;
    window.WhatsAppAPI.SignalStore = require("WAWebSignalProtocolStore");
    window.WhatsAppAPI.WAWebSignalCommonUtils = require("WAWebSignalCommonUtils");
    window.WhatsAppAPI.WAWebWidFactory = require("WAWebWidFactory");
    window.WhatsAppAPI.WAWebWidToJid = require("WAWebWidToJid");

    if (window.WhatsAppAPI.Seen == undefined)
    {
        console.error("WhatsAppWebIncognito: Can't find the WhatsApp API. Stuff might not work.");
    }
}

function initialize()
{
    if (WALogs)
        hookLogs();
    initializeDeletedMessagesDB();
}

// Saves an archive record (edit / ephemeral / status) to the given store of the plaintext deletedMsgs DB.
async function saveArchiveRecord(record, legacyStoreName)
{
    if (window.deletedMessagesDB == null || !window.deletedMessagesDB.objectStoreNames.contains(legacyStoreName))
    {
        console.warn("WAIncognito: archive database is not open, record not saved");
        return null;
    }

    return new Promise(function(resolve)
    {
        const transaction = window.deletedMessagesDB.transaction(legacyStoreName, "readwrite");
        transaction.objectStore(legacyStoreName).put(record);
        transaction.oncomplete = function() { resolve("legacy"); };
        transaction.onabort = function() { console.warn("WAIncognito: could not save archive record"); resolve(null); };
    });
}

// All saved versions of an edited message, oldest first. -> {edits: [...]}
async function loadEditHistory(targetId)
{
    var db = window.deletedMessagesDB;
    if (db == null || !db.objectStoreNames.contains("edits")) return { edits: [] };

    return new Promise(function(resolve)
    {
        var request = db.transaction("edits", "readonly").objectStore("edits").index("targetId_index").getAll(targetId);
        request.onsuccess = function()
        {
            resolve({ edits: request.result.sort(function(a, b) { return a.ts - b.ts; }) });
        };
        request.onerror = function() { resolve({ edits: [] }); };
    });
}

// All saved disappearing messages of the chats with these JIDs (pn and lid forms). -> {records: [...]}
async function loadEphemeralForChats(chatJids)
{
    var db = window.deletedMessagesDB;
    if (db == null || !db.objectStoreNames.contains("ephemeral")) return { records: [] };

    var records = [];
    for (var j = 0; j < chatJids.length; j++)
    {
        records = records.concat(await new Promise(function(resolve)
        {
            var request = db.transaction("ephemeral", "readonly").objectStore("ephemeral").index("chatJid_index").getAll(chatJids[j]);
            request.onsuccess = function() { resolve(request.result); };
            request.onerror = function() { resolve([]); };
        }));
    }
    return { records: records };
}

// One saved disappearing message by id
async function loadEphemeralRecord(id)
{
    var db = window.deletedMessagesDB;
    if (db == null || !db.objectStoreNames.contains("ephemeral")) return null;
    return new Promise(function(resolve)
    {
        var request = db.transaction("ephemeral", "readonly").objectStore("ephemeral").get(id);
        request.onsuccess = function() { resolve(request.result || null); };
        request.onerror = function() { resolve(null); };
    });
}

var statusViewerIdResolutions = 0;
// The message model of the status shown in the status viewer, from the props of its React fibers. null when not found.
function findStatusMessageInFiber(fiber)
{
    var propNames = ["msg", "statusMsg", "message", "currentMsg"];
    for (var depth = 0; fiber && depth < 40; depth++, fiber = fiber.return)
    {
        var props = fiber.memoizedProps;
        if (!props || typeof props != "object") continue;
        for (var i = 0; i < propNames.length; i++)
        {
            var candidate = props[propNames[i]];
            if (candidate && candidate.id && typeof candidate.id.id == "string") return candidate;
        }
    }
    return null;
}

// Sends a text message through WhatsApp's own send function (found with findExport). -> {ok, error?}. Never throws.
// In the live build (2.3000.x) the exports sit in lazily loaded modules, so the lookup needs a name hint to force the require:
//   WAWebSendTextMsgChatAction.sendTextMsgToChat(chat, text, options)   (arity 3, preferred)
//   WAWebSendMsgChatAction.addAndSendMsgToChat(chat, message, options)  (fallback)
// The call itself was never exercised against a real chat (signature only inspected).
var SEND_TEXT_MODULE_HINT = /SendTextMsgChatAction/;
var SEND_MSG_MODULE_HINT = /SendMsgChatAction/;
function requireExport(moduleName, exportName)
{
    try { var exported = require(moduleName); return exported && typeof exported[exportName] == "function" ? exported[exportName] : null; }
    catch (e) { return null; }
}
function findSendTextFunction() { return requireExport("WAWebSendTextMsgChatAction", "sendTextMsgToChat") || findExport("sendTextMsgToChat", SEND_TEXT_MODULE_HINT); }
function findAddAndSendFunction() { return requireExport("WAWebSendMsgChatAction", "addAndSendMsgToChat") || findExport("addAndSendMsgToChat", SEND_MSG_MODULE_HINT); }

async function sendTextToChat(jid, text)
{
    try
    {
        var sendText = findSendTextFunction();
        var addAndSend = sendText ? null : findAddAndSendFunction();
        if (!sendText && !addAndSend) return { ok: false, error: "send-function-not-found" };

        var chat = await getChatByJID(jid);
        if (!chat) return { ok: false, error: "chat-not-found" };

        if (sendText) await sendText(chat, text, {});
        else await addAndSend(chat, { type: "chat", body: text, t: Math.floor(Date.now() / 1000), local: true, isNewMsg: true }, {});
        return { ok: true };
    }
    catch (e)
    {
        return { ok: false, error: String(e && e.message ? e.message : e) };
    }
}

// the WhatsApp internals the core features depend on (see core/diagnostics.js)
function registerCoreDiagnostics()
{
    if (typeof Diagnostics == "undefined") return;

    // every require() in exposeWhatsAppAPI, plus the logger hooks
    var modules = ["WAWebDownloadManager", "WAWebChatCollection", "WAWebUpdateUnreadChatAction", "WAComms",
        "WAWebChatLoadMessages", "WASendPresenceStatusProtocol", "WAWebSignalProtocolStore", "WAWebSignalCommonUtils",
        "WAWebWidFactory", "WAWebWidToJid", "WALogger", "WALoggerUtils"];
    modules.forEach(function(name)
    {
        Diagnostics.register("core", "module", name, function() { return require(name) != null; });
    });
    Diagnostics.register("status", "module", "WAWebStatusCollection", function() { return getStatusCollection() != null; });
    Diagnostics.register("status", "module", "downloadManager (bulk status)", function() { return window.WhatsAppAPI != null && WhatsAppAPI.downloadManager != null; });
    Diagnostics.register("status", "hook", "status-viewer-id", function() { return statusViewerIdResolutions; });
    Diagnostics.register("send", "export", "sendTextMsgToChat", function() { return findSendTextFunction() != null; });
    Diagnostics.register("send", "export", "addAndSendMsgToChat", function() { return findAddAndSendFunction() != null; });
    Diagnostics.register("core", "hook", "interception", function() { return isInterceptionWorking; });
    Diagnostics.register("core", "db", "deletedMsgs", function() { return window.deletedMessagesDB != null; });
    Diagnostics.register("archive", "db", "deletedMsgs v3 stores", function()
    {
        var db = window.deletedMessagesDB;
        return db != null && db.objectStoreNames.contains("edits") && db.objectStoreNames.contains("ephemeral");
    });
}

function hookLogs()
{
    // we don't want extension-related errors to be silently sent out

    var originalSendLogs = window.SEND_LOGS;
    var originalOnUnhandledRejection = window.onunhandledrejection;
    var originalLog = window.__LOG__; // TODO: Find log function for 2.3000 ( d("WALogger").LOG,  d("WALogger").ERROR ?)


    Object.defineProperty(window, 'onunhandledrejection', {
        set: function(value) { originalOnUnhandledRejection = value; },
        get: function() {return hookedPromiseError;}
    });
    Object.defineProperty(window, '__LOG__', {
        set: function(value) { originalLog = value; },
        get: function() {return hookedLog;}
    });

    setTimeout(() => {
        var originalWALoggerLog = require("WALogger").LOG;
        var originalWALoggerDev = require("WALogger").DEV;
        var originalWALoggerWarn = require("WALogger").WARN;
        var originalWALoggerERROR = require("WALogger").ERROR;

        require("WALogger").LOG = hookedWALoggerLog;
        require("WALogger").DEV = hookedWALoggerDev;
        require("WALogger").ERROR = hookedWALoggerError;
        require("WALogger").WARN = hookedWALoggerWarn;

        function hookedWALoggerDev(n)
        {
            if (WAdebugMode)
            {
                for (var t = arguments.length, r = new Array(t > 1 ? t - 1 : 0), a = 1; a < t; a++)
                    r[a - 1] = arguments[a];
                var logLine = require("WALoggerUtils").rebuildTemplate(n, r)
                console.log("[WhatsApp DEV] " + logLine);
            }
            return originalWALoggerDev.apply(null, arguments);
        }
        function hookedWALoggerLog(n)
        {
            if (WAdebugMode)
            {
                for (var t = arguments.length, r = new Array(t > 1 ? t - 1 : 0), a = 1; a < t; a++)
                    r[a - 1] = arguments[a];
                var logLine = require("WALoggerUtils").rebuildTemplate(n, r)
                console.log("[WhatsApp LOG] " + logLine);
            }
            return originalWALoggerLog.apply(null, arguments);
        }
        function hookedWALoggerError(n)
        {
            for (var t = arguments.length, r = new Array(t > 1 ? t - 1 : 0), a = 1; a < t; a++)
                    r[a - 1] = arguments[a];
            var logLine = require("WALoggerUtils").rebuildTemplate(n, r)
            console.error("[WhatsApp ERROR] " + logLine);
            return originalWALoggerERROR.apply(null, arguments);
        }
        function hookedWALoggerWarn(n)
        {
            for (var t = arguments.length, r = new Array(t > 1 ? t - 1 : 0), a = 1; a < t; a++)
                    r[a - 1] = arguments[a];
            var logLine = require("WALoggerUtils").rebuildTemplate(n, r)
            console.warn("[WhatsApp WARN] " + logLine);
            return originalWALoggerWarn.apply(null, arguments);
        }
        
    }, 2000);

    

    function hookedPromiseError(event)
    {
        console.error("Unhandled promise rejection:");
        console.error(event ? event.reason : event);
        if (typeof originalOnUnhandledRejection == "function")
            return originalOnUnhandledRejection.call(window, event);
    }

    

    function hookedLog(errorLevel)
    {        
        return function(strings, values)
        {
            var message = "[WhatsApp][" + errorLevel + "] -- " + makeLogMessage(arguments);

            if (errorLevel <= 2 && WAdebugMode)
            {
                console.log(message);
            }
            else if (errorLevel > 2 && WAdebugMode)
            {
                console.error(message);
            }
            else if (errorLevel > 2)
            {
                console.info(message);
            }

            if (originalLog)
            {
                var originalLogFn = originalLog(errorLevel);
                return originalLogFn.apply(null, arguments);
            }
            
        };
    }
}

// Schema of the plaintext `deletedMsgs` DB.
//   v1: msgs   v2: msgs.originalID_index   v3: edits + ephemeral stores
function initializeDeletedMessagesDB()
{
    return openDatabaseHealing({
        indexedDB: indexedDB,
        name: "deletedMsgs",
        upgrade: upgradeDeletedMsgsDB,
        isHealthy: isDeletedMsgsDBHealthy,
        onOpen: function(db) { window.deletedMessagesDB = db; },
        onClose: function(db) { if (window.deletedMessagesDB === db) window.deletedMessagesDB = null; },
        log: function() { console.warn.apply(console, arguments); },
    }).catch(function(e)
    {
        console.error("WhatsIncognito: Error opening database");
        console.error(e);
    });
}


async function decodeAndCheckStanza(frame, isIncoming)
{
    let stanzaBytes = new Uint8Array(frame, 1);
    let node;
    try
    {
        node = await nodeReaderWriter.decodeStanza(frame, async compressed =>
        {
            const inflated = await gzipInflate(compressed);
            stanzaBytes = new Uint8Array(inflated);
            return inflated;
        });
    }
    catch (error)
    {
        if (!isIncoming || !error?.message?.includes("stream end")) warnIfInterceptionDoesNotRecover();
        throw error;
    }
    if (!hasDecodedStanza && !WAPassthroughWithDebug)
    {
        hasDecodedStanza = true;
        clearTimeout(interceptionWarningTimer);
    }
    if (!WAPassthroughWithDebug) await checkNodeEncoderSanity(node, stanzaBytes, isIncoming);
    return node;
}

// Check the original stanza before the node is passed to interception.
async function checkNodeEncoderSanity(node, stanzaBytes, isIncoming)
{
    var encodedNodeData = await nodeReaderWriter.encodeStanza(node, isIncoming);
    var looksGood = isEqualArray(stanzaBytes, encodedNodeData.subarray(1));
    if (!looksGood && !isIncoming)
    {
        waDebugBreak();
    }
    if (!looksGood && isIncoming)
    {
        // This can sometimes hit because on the encoding path, strings that represent numbers are always encoded with NIBBLE_8 (255) encoding.
        // But on the decoding path, WhatsApp servers could send us number strings encoded with regular BINARY_8 (252) encoding, 
        // which we will re-encode as NIBBLE_8 (255).
        //debugger;
    }
}
document.dispatchEvent(new CustomEvent("waIncognitoPageReady"));
if (NodeHandler.settingsReady()) document.dispatchEvent(new CustomEvent("waIncognitoPreferencesApplied"));
