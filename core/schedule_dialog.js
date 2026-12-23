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
export async function openScheduleMessageModal(context, mode)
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
