//
// Routes replies from the page context (injected_ui.js) to whoever asked for them.
// One listener per reply event, instead of one listener per rendered message that was never removed.
//
function createResponseRouter(target, responseEventName, timeoutMs)
{
    var pending = new Map(); // messageID -> array of pending replies

    function forget(messageID, entry)
    {
        var callbacks = pending.get(messageID);
        if (!callbacks) return;
        var index = callbacks.indexOf(entry);
        if (index > -1) callbacks.splice(index, 1);
        if (callbacks.length == 0) pending.delete(messageID);
    }

    target.addEventListener(responseEventName, function(e)
    {
        var data = JSON.parse(e.detail);
        var callbacks = pending.get(data.messageID);
        if (!callbacks) return;
        pending.delete(data.messageID);
        callbacks.forEach(function(entry) { clearTimeout(entry.timer); entry.callback(data); });
    });

    return {
        waitFor: function(messageID, callback)
        {
            const entry = { callback };
            if (pending.has(messageID)) pending.get(messageID).push(entry);
            else pending.set(messageID, [entry]);
            entry.timer = setTimeout(() => forget(messageID, entry), timeoutMs);
        },
        pendingCount: function() { return pending.size; }
    };
}
