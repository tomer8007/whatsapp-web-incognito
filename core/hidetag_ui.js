var hidetagPlanResponses = createResponseRouter(document, "waIncognitoHidetagPlanResult", 5000);
var hidetagSendResponses = createResponseRouter(document, "waIncognitoHidetagResult", 45000);
var hidetagActiveContext = null; // the open chat when it is a group
var stickerArmResponses = createResponseRouter(document, "waIncognitoStickerArmResult", 6000);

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
    if (!tile || !hidetagEnabledCache || !hidetagActiveContext) return;
    clearTimeout(stickerMenuTimeout);
    stickerObserver.observe(document.body, { childList: true, subtree: true });
    stickerMenuTimeout = setTimeout(() => stickerObserver.disconnect(), 3000);
    var tiles = Array.prototype.slice.call(document.querySelectorAll('[data-testid="sticker-item"]'));
    lastStickerTile = { el: new WeakRef(tile), key: stickerTileKey(tile), index: tiles.indexOf(tile) };
}, true);

// the remembered tile, or the same sticker found again when WhatsApp re-rendered the panel; null when it is gone
function resolveStickerTile(saved)
{
    if (!saved) return null;
    const original = saved.el.deref();
    if (original?.isConnected) return original;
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

let stickerMenuTimeout;
const stickerObserver = new MutationObserver(function(mutations)
{
    if (!hidetagEnabledCache) return;
    for (var i = 0; i < mutations.length; i++)
    {
        var added = mutations[i].addedNodes;
        for (var j = 0; j < added.length; j++)
        {
            if (added[j].nodeType != 1) continue;
            var items = stickerMenuItems(added[j]);
            if (items.length > 0) { stickerObserver.disconnect(); try { addStickerHidetagItem(items[0]); } catch (e) { console.warn("WAIncognito: sticker menu item failed"); } return; }
            if (added[j].matches && added[j].matches('li[data-testid="mi-remove-recent-sticker"], li[data-testid="mi-copy-favorite-sticker"]')) { stickerObserver.disconnect(); try { addStickerHidetagItem(added[j]); } catch (e) {} return; }
        }
    }
});

export function setActiveGroup(context)
{
    if (hidetagActiveContext?.primaryJid !== context?.primaryJid)
    {
        clearTimeout(stickerMenuTimeout);
        stickerObserver.disconnect();
        lastStickerTile = null;
    }
    hidetagActiveContext = context;
    ensureComposerHidetagButton();
}

function hidetagErrorText(error)
{
    return userErrorText(error);
}

export async function openHidetagFromActiveChat()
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

