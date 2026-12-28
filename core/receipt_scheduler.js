//
// Scheduled blue ticks (isolated world). Pure scheduling logic: time, timers, storage and the send action are injected.
// The send action dispatches `sendReadConfirmationForJid` to the page world (see ui.js).
//

// Persists a list under chrome.storage.local[key]. Also used by core/send_scheduler.js.
function createChromeListStore(key)
{
    return {
        get: async function()
        {
            var stored = await extensionStorageGet([key]);
            return Array.isArray(stored[key]) ? stored[key] : [];
        },
        set: async function(items)
        {
            var update = {};
            update[key] = items;
            await extensionStorageSet(update);
        },
    };
}

function createReceiptScheduler(deps)
{
    var items = [];          // [{jid, dueAt, name?, auto?}] (name: the contact's display name, optional; older items have none)
    var handles = new Map(); // jid -> timer handle

    // a plain copy with the name only when there is one
    function plain(item)
    {
        var copy = { jid: item.jid, dueAt: item.dueAt };
        if (typeof item.name == "string" && item.name.trim() != "") copy.name = item.name;
        if (item.auto === true) copy.auto = true; // created by the contact's autoSchedule rule, not by the user
        return copy;
    }

    // persists, then tells the optional deps.onChange(list) that the set of scheduled receipts changed
    async function persist()
    {
        await deps.store.set(items);
        if (deps.onChange)
        {
            try { deps.onChange(items.map(plain)); }
            catch (e) { console.warn("WAIncognito: scheduled receipts change notification failed"); }
        }
    }

    function disarm(jid)
    {
        if (handles.has(jid))
        {
            deps.clearTimer(handles.get(jid));
            handles.delete(jid);
        }
    }

    function removeItem(jid)
    {
        items = items.filter(function(item) { return item.jid !== jid; });
    }

    async function fire(jid)
    {
        handles.delete(jid);
        var fired = items.filter(function(item) { return item.jid === jid; }).map(plain)[0] || { jid: jid };
        removeItem(jid);
        await persist();
        await sendDue(fired);
    }

    // sends the receipts of a due item, then tells the optional deps.onFired(item) (the item as it was, a plain copy) so a
    // recurring item can be scheduled again. Neither step can break the other.
    async function sendDue(item)
    {
        try { deps.send(item.jid); }
        catch (e) { console.warn("WAIncognito: could not send a scheduled read receipt"); }
        if (!deps.onFired) return;
        try { await deps.onFired(item); }
        catch (e) { console.warn("WAIncognito: scheduled read receipt follow-up failed"); }
    }

    function arm(item)
    {
        disarm(item.jid);
        handles.set(item.jid, deps.setTimer(function() { return fire(item.jid); }, Math.max(0, item.dueAt - deps.now())));
    }

    return {
        // options.auto === true marks a tick made by the autoSchedule rule (a manual one has no flag)
        schedule: async function(jid, dueAt, name, options)
        {
            removeItem(jid);
            items.push(plain({ jid: jid, dueAt: dueAt, name: name, auto: !!options && options.auto === true }));
            arm(items[items.length - 1]);
            await persist();
        },

        cancel: async function(jid)
        {
            disarm(jid);
            removeItem(jid);
            await persist();
        },

        list: function()
        {
            return items.map(plain);
        },

        // overdue items are sent immediately, the others are armed again
        restore: async function()
        {
            var stored = await deps.store.get();
            items = [];
            handles.forEach(function(handle) { deps.clearTimer(handle); });
            handles.clear();

            var overdue = [];
            stored.forEach(function(item)
            {
                if (item.dueAt <= deps.now()) overdue.push(plain(item));
                else { items.push(plain(item)); arm(items[items.length - 1]); }
            });
            await persist();
            // after the persist above: a follow-up item scheduled by deps.onFired is added to the restored list and persisted on top of it
            for (var i = 0; i < overdue.length; i++) await sendDue(overdue[i]);
        },
    };
}

// choice: "15m" | "1h" | "3h" | "time" (timeText "HH:MM": today if still ahead, otherwise tomorrow). null when invalid.
function resolveScheduleChoice(choice, nowMs, timeText)
{
    var minutes = { "15m": 15, "1h": 60, "3h": 180 }[choice];
    if (minutes) return nowMs + minutes * 60 * 1000;

    if (choice == "time")
    {
        var match = /^(\d{1,2}):(\d{2})$/.exec(timeText || "");
        if (!match) return null;
        var due = new Date(nowMs);
        due.setHours(Number(match[1]), Number(match[2]), 0, 0);
        if (due.getTime() <= nowMs) due.setDate(due.getDate() + 1);
        return due.getTime();
    }
    return null;
}
