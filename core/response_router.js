//
// Routes replies from the page context (injected_ui.js) to whoever asked for them.
// One listener per reply event, instead of one listener per rendered message that was never removed.
//
function createResponseRouter(target, responseEventName, timeoutMs)
{
    var pending = new Map(); // messageID -> array of { callback, timer }

    function forget(messageID, callbackEntry)
    {
        var callbackEntries = pending.get(messageID);
        if (!callbackEntries) return;
        var index = callbackEntries.indexOf(callbackEntry);
        if (index > -1) callbackEntries.splice(index, 1);
        if (callbackEntries.length == 0) pending.delete(messageID);
    }

    target.addEventListener(responseEventName, function(e)
    {
        var data = JSON.parse(e.detail);
        var callbackEntries = pending.get(data.messageID);
        if (!callbackEntries) return;
        pending.delete(data.messageID);
        callbackEntries.forEach(function(callbackEntry) { clearTimeout(callbackEntry.timer); callbackEntry.callback(data); });
    });

    return {
        waitFor: function(messageID, callback)
        {
            const callbackEntry = { callback };
            if (pending.has(messageID)) pending.get(messageID).push(callbackEntry);
            else pending.set(messageID, [callbackEntry]);

            // Expire the callback if the page never replies.
            callbackEntry.timer = setTimeout(() => forget(messageID, callbackEntry), timeoutMs);
        },
        pendingCount: function() { return pending.size; }
    };
}
