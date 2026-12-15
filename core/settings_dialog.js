//
// The main popup (isolated world): opened by the incognito icon in WhatsApp's left navigation.
// A left list of categories and a content panel (one column on narrow screens). Built on WAModal (core/modal.js).
// The data (SETTINGS_CATEGORIES) is plain: every option of core/options_schema.js is in exactly one category.
// The functions called at click time (setOptionFromMenu, ...) are defined in core/ui.js.
//

// Feather-style 24x24 stroke icons (inner markup only)
var SETTINGS_ICONS = {
    palette: '<path d="M12 2a10 10 0 0 0 0 20c2 0 2.6-1.8 1.6-3.2S13.5 15 16 15h2a4 4 0 0 0 4-4c0-5-4.5-9-10-9Z"/><g fill="currentColor" stroke="none"><circle cx="6.5" cy="12" r="1.4"/><circle cx="9" cy="7.5" r="1.4"/><circle cx="14" cy="6.5" r="1.4"/><circle cx="18" cy="10" r="1.4"/></g>',
    eyeOff: '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>',
    eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
    type: '<polyline points="4 7 4 4 20 4 20 7"/><line x1="9" y1="20" x2="15" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/>',
    users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
    phone: '<rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/>',
    message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
    edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
    list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    key: '<circle cx="8" cy="15" r="5"/><line x1="12" y1="11" x2="21" y2="2"/><line x1="17" y1="6" x2="20" y2="9"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/>',
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
    send: '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    tool: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
    activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
    monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
    arrowLeft: '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
    chevron: '<polyline points="9 18 15 12 9 6"/>',
};

// item types: toggle {key}, number {key, unit}, action {action, labelKey, descKey}, note {textKey},
// contacts, scheduled-receipts, scheduled-messages, diagnostics.
// Texts are translation keys: category cat.<id> / cat.<id>.intro, sections sec.*, options opt.<key> and opt.<key>.desc.
var SETTINGS_CATEGORIES = [
    { id: "privacy", icon: "eyeOff",
      sections: [
        { titleKey: "sec.traces", items: [
            { type: "toggle", key: "readConfirmationsHook", icon: "check" },
            { type: "toggle", key: "onlineUpdatesHook", icon: "eyeOff" },
            { type: "toggle", key: "typingUpdatesHook", icon: "type" },
        ] },
        { titleKey: "sec.reading", items: [
            { type: "toggle", key: "showReadWarning", icon: "alert" },
            { type: "toggle", key: "autoReceiptOnReplay", icon: "send" },
            { type: "toggle", key: "showDeviceTypes", icon: "phone" },
        ] },
        { titleKey: "sec.forwarding", items: [
            { type: "toggle", key: "removeForwardedTag", icon: "send" },
        ] },
      ] },
    { id: "contacts", icon: "user",
      sections: [
        { titleKey: "sec.contacts", items: [ { type: "contacts" } ] },
      ] },
    { id: "messages", icon: "message",
      sections: [
        { titleKey: "sec.deleted", items: [
            { type: "toggle", key: "saveDeletedMsgs", icon: "trash" },
            { type: "toggle", key: "saveDeletedStatus", icon: "trash" },
        ] },
        { titleKey: "sec.editsEphemeral", items: [
            { type: "toggle", key: "saveEdits", icon: "edit" },
            { type: "toggle", key: "keepDisappearing", icon: "clock" },
        ] },
        { titleKey: "sec.revoke", items: [
            { type: "toggle", key: "deleteForEveryoneAnyTime", icon: "trash" },
        ] },
        { titleKey: "sec.notes", items: [ { type: "note", textKey: "note.messages" } ] },
      ] },
    { id: "notifications", icon: "bell",
      sections: [
        { titleKey: "sec.alerts", items: [
            { type: "toggle", key: "toastOnDelete", icon: "trash" },
            { type: "toggle", key: "toastOnEdit", icon: "edit" },
            { type: "note", textKey: "note.toasts" },
        ] },
      ] },
    { id: "screen", icon: "eye",
      sections: [
        { titleKey: "sec.blur", items: [
            { type: "toggle", key: "blurChatList", icon: "list" },
            { type: "toggle", key: "blurMessages", icon: "message" },
            { type: "toggle", key: "blurMedia", icon: "image" },
            { type: "toggle", key: "blurAvatars", icon: "user" },
        ] },
      ] },
    { id: "appearance", icon: "palette",
      sections: [
        { titleKey: "sec.appearance", items: [
            { type: "color", key: "accentColor", icon: "monitor" },
            { type: "toggle", key: "hideMetaAI", icon: "eyeOff" },
        ] },
      ] },
    { id: "schedule", icon: "clock",
      sections: [
        { titleKey: "sec.schedOptions", items: [ { type: "toggle", key: "sendLaterEnabled", icon: "clock" } ] },
        { titleKey: "sec.schedReceipts", items: [ { type: "scheduled-receipts" } ] },
        { titleKey: "sec.schedMessages", items: [ { type: "scheduled-messages" } ] },
        { titleKey: "sec.schedHow", items: [ { type: "note", textKey: "note.schedule" } ] },
      ] },
    { id: "utilities", icon: "tool",
      sections: [
        { titleKey: "sec.hidetag", items: [
            { type: "toggle", key: "hidetagEnabled", icon: "send" },
            { type: "action", action: "hidetag-open", icon: "users", labelKey: "act.hidetag", descKey: "act.hidetag.desc" },
            { type: "note", textKey: "note.hidetag" },
        ] },
        { titleKey: "sec.status", items: [
            { type: "toggle", key: "allowStatusDownload", icon: "download" },
            { type: "note", textKey: "note.statusBulk" },
        ] },
      ] },
    { id: "diagnostics", icon: "activity",
      sections: [ { titleKey: "sec.results", items: [ { type: "diagnostics" } ] } ] },
];

// every option key shown by an item
function settingsItemKeys(item)
{
    return item.keys ? item.keys : (item.key ? [item.key] : []);
}

function settingsSchemaEntry(key)
{
    return typeof getOptionSchemaEntry == "function" ? getOptionSchemaEntry(key) : null;
}

// the label of a scheduled item: the contact name, else the JID digits, else a translated word. Never empty.
function chatLabel(item)
{
    var name = item && typeof item.name == "string" ? item.name.trim() : "";
    if (name) return name;
    var digits = item && item.jid ? String(item.jid).split("@")[0] : "";
    return digits || t("sched.chat");
}

function settingsIconSVG(name)
{
    return '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (SETTINGS_ICONS[name] || "") + '</svg>';
}

// does the contact have a rule other than "default"?
function contactHasCustomRule(context, rules)
{
    return context.jids.some(function(jid)
    {
        var rule = rules && rules[jid];
        return !!rule && ((rule.readReceipts && rule.readReceipts != "default") || (rule.typing && rule.typing != "default"));
    });
}

function filterContacts(contexts, query, limit)
{
    var needle = String(query || "").trim().toLowerCase();
    var matches = needle ? contexts.filter(function(c) { return c.name.toLowerCase().indexOf(needle) > -1; }) : contexts;
    return { shown: matches.slice(0, limit), total: matches.length };
}

// The pages of one contact ("Per-contact privacy"). kind: blockAllow (block = "on"), onOff, choice, info.
// `option` is the global option the "Follow global" state falls back to (see CONTACT_RULE_SCHEMA in core/contact_rules.js).
var CONTACT_SECTIONS = [
    { titleKey: "sec.traces", items: [
        { key: "readReceipts", icon: "check", labelKey: "opt.readConfirmationsHook", descKey: "opt.readConfirmationsHook.desc", option: "readConfirmationsHook" },
        { key: "typing", icon: "type", labelKey: "opt.typingUpdatesHook", descKey: "opt.typingUpdatesHook.desc", option: "typingUpdatesHook" },
        { key: null, icon: "eyeOff", labelKey: "copt.online", descKey: "copt.online.desc", info: true },
    ] },
    { titleKey: "sec.reading", items: [
        { key: "showReadWarning", icon: "alert", labelKey: "opt.showReadWarning", descKey: "opt.showReadWarning.desc", option: "showReadWarning" },
        { key: "autoReceiptOnReplay", icon: "send", labelKey: "opt.autoReceiptOnReplay", descKey: "opt.autoReceiptOnReplay.desc", option: "autoReceiptOnReplay" },
        { key: "showDeviceTypes", icon: "phone", labelKey: "opt.showDeviceTypes", descKey: "opt.showDeviceTypes.desc", option: "showDeviceTypes" },
        { key: "autoSchedule", icon: "clock", labelKey: "copt.autoSchedule", descKey: "copt.autoSchedule.desc", choiceLabels: { 15: "rcpt.m15", 60: "rcpt.h1", 180: "rcpt.h3" } },
    ] },
    { titleKey: "sec.deleted", items: [
        { key: "saveDeletedMsgs", icon: "trash", labelKey: "opt.saveDeletedMsgs", descKey: "opt.saveDeletedMsgs.desc", option: "saveDeletedMsgs" },
        { key: "markDeleted", icon: "alert", labelKey: "copt.markDeleted", descKey: "copt.markDeleted.desc", globalDefault: true },
    ] },
    { titleKey: "sec.editsEphemeral", items: [
        { key: "saveEdits", icon: "edit", labelKey: "opt.saveEdits", descKey: "opt.saveEdits.desc", option: "saveEdits" },
        { key: "keepDisappearing", icon: "clock", labelKey: "opt.keepDisappearing", descKey: "opt.keepDisappearing.desc", option: "keepDisappearing" },
    ] },
    { titleKey: "sec.alerts", items: [
        { key: "toastOnDelete", icon: "trash", labelKey: "opt.toastOnDelete", descKey: "opt.toastOnDelete.desc", option: "toastOnDelete" },
        { key: "toastOnEdit", icon: "edit", labelKey: "opt.toastOnEdit", descKey: "opt.toastOnEdit.desc", option: "toastOnEdit" },
    ] },
    { titleKey: "sec.blur", noteKey: "copt.blurNote", items: [
        { key: "blurMessages", icon: "message", labelKey: "opt.blurMessages", descKey: "opt.blurMessages.desc", option: "blurMessages" },
        { key: "blurMedia", icon: "image", labelKey: "opt.blurMedia", descKey: "opt.blurMedia.desc", option: "blurMedia" },
        { key: "blurAvatars", icon: "user", labelKey: "opt.blurAvatars", descKey: "opt.blurAvatars.desc", option: "blurAvatars" },
    ] },
];

// every per-contact key shown by the detail page
function contactSectionKeys()
{
    var keys = [];
    CONTACT_SECTIONS.forEach(function(section) { section.items.forEach(function(item) { if (item.key) keys.push(item.key); }); });
    return keys;
}

// segmented state <-> stored value. state: "default" | "on" | "off"
function contactStateOf(entry, storedValue)
{
    if (storedValue == "default" || storedValue == null) return "default";
    if (entry.kind == "blockAllow") return storedValue == "block" ? "on" : "off";
    return storedValue; // "on" | "off"
}

function contactValueOf(entry, state)
{
    if (state == "default") return "default";
    if (entry.kind == "blockAllow") return state == "on" ? "block" : "allow";
    return state;
}

// the rules summary of one contact
function contactSummaryCount(context, rules)
{
    return typeof countContactRules == "function" ? countContactRules(rules, context.jids) : 0;
}

// list order: contacts with custom rules first, then the order WhatsApp gave (newest first)
function sortContacts(contexts, rules)
{
    return contexts.map(function(context, index) { return { context: context, index: index, custom: contactSummaryCount(context, rules) > 0 }; })
                   .sort(function(a, b) { return (b.custom - a.custom) || (a.index - b.index); })
                   .map(function(entry) { return entry.context; });
}

// filters: "all" | "custom" | "groups" | "people"
function filterContactList(contexts, rules, query, filter, limit)
{
    var needle = String(query || "").trim().toLowerCase();
    var matches = sortContacts(contexts, rules).filter(function(context)
    {
        if (needle && context.name.toLowerCase().indexOf(needle) == -1) return false;
        if (filter == "custom") return contactSummaryCount(context, rules) > 0;
        if (filter == "groups") return !!context.isGroup;
        if (filter == "people") return !context.isGroup;
        return true;
    });
    return { shown: matches.slice(0, limit), total: matches.length };
}

var settingsActions = {
    "hidetag-open": function() { openHidetagFromActiveChat(); },
};

var settingsHandle = null;

// Where the dialog opens. initial: nothing, a category id, or {category, contact}. A contact always opens its detail page inside
// "contacts"; everything else opens a category list page. -> {category, contact}. Pure.
function resolveSettingsRoute(initial, defaultCategory)
{
    if (initial && typeof initial == "object")
    {
        if (initial.contact) return { category: "contacts", contact: initial.contact };
        return { category: initial.category || defaultCategory, contact: null };
    }
    return { category: initial || defaultCategory, contact: null };
}

// initial: a category id, or {category, contact} to open a contact's page
export function openSettingsDialog(initial)
{
    var route = resolveSettingsRoute(initial, SETTINGS_CATEGORIES[0].id);
    var initialCategory = route.category;
    var initialContact = route.contact;
    if (settingsHandle && !settingsHandle.closed)
    {
        if (initialContact && settingsHandle.openContact) settingsHandle.openContact(initialContact);
        else if (initialCategory && settingsHandle.select) settingsHandle.select(initialCategory);
        return;
    }
    if (!ensureExtensionContext()) return; // the extension was reloaded: ask for a tab reload instead of an empty popup
    if (typeof checkInterception == "function" && !checkInterception()) return;

    var make = WAModal.make;
    var handle = WAModal.open({
        title: t("nav.title"),
        size: "xl",
        bodyClass: "wam-settings",
        onClose: function()
        {
            settingsHandle = null;
            var icon = document.getElementsByClassName("menu-item-incognito")[0];
            if (icon) icon.setAttribute("class", UIClassNames.MENU_ITEM_CLASS + " menu-item-incognito");
        },
    });
    settingsHandle = handle;
    var icon = document.getElementsByClassName("menu-item-incognito")[0];
    if (icon) icon.setAttribute("class", UIClassNames.MENU_ITEM_CLASS + " " + UIClassNames.MENU_ITEM_HIGHLIGHTED_CLASS + " active menu-item-incognito");

    var split = make("div", "wam-split");
    var side = make("div", "wam-side"); // the category list
    var nav = make("nav", "wam-nav");
    nav.setAttribute("role", "tablist");
    nav.setAttribute("aria-orientation", "vertical");
    side.appendChild(nav);
    side.appendChild(make("span", "wam-version", incognitoVersionLabel));
    var panel = make("section", "wam-panel");
    panel.setAttribute("role", "tabpanel");
    panel.tabIndex = -1;
    split.appendChild(side);
    split.appendChild(panel);
    handle.body.appendChild(split);

    var options = {};
    var activeId = null;
    var currentContact = initialContact || null; // the contact whose page is open inside the "Per-contact privacy" category

    function labelFor(item)
    {
        if (item.labelKey) return t(item.labelKey);
        return item.key ? t("opt." + item.key) : "";
    }

    function select(id, keepContact)
    {
        activeId = id;
        if (id != "contacts" || !keepContact) currentContact = null;
        Array.prototype.forEach.call(nav.children, function(tab)
        {
            var selected = tab.dataset.category == id;
            tab.setAttribute("aria-selected", selected ? "true" : "false");
            tab.tabIndex = selected ? 0 : -1;
            tab.classList.toggle("wam-nav-active", selected);
            if (selected) panel.setAttribute("aria-labelledby", tab.id);
        });
        renderPanel(SETTINGS_CATEGORIES.find(function(c) { return c.id == id; }));
        panel.scrollTop = 0;
    }
    handle.select = select;
    handle.openContact = function(context) { currentContact = context; select("contacts", true); };

    function buildNav()
    {
        nav.textContent = "";
        nav.setAttribute("aria-label", t("settings.categories"));
        SETTINGS_CATEGORIES.forEach(function(category)
        {
            var tab = make("button", "wam-nav-item");
            tab.type = "button";
            tab.id = "wam-tab-" + category.id;
            tab.dataset.category = category.id;
            tab.setAttribute("role", "tab");
            tab.innerHTML = settingsIconSVG(category.icon) + "<span></span>";
            tab.lastChild.textContent = t("cat." + category.id);
            tab.addEventListener("click", function() { select(category.id); });
            tab.addEventListener("keydown", function(e)
            {
                var keys = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
                if (!(e.key in keys)) return;
                e.preventDefault();
                var index = SETTINGS_CATEGORIES.indexOf(category);
                var next = SETTINGS_CATEGORIES[(index + keys[e.key] + SETTINGS_CATEGORIES.length) % SETTINGS_CATEGORIES.length];
                select(next.id);
                nav.querySelector('[data-category="' + next.id + '"]').focus();
            });
            nav.appendChild(tab);
        });
    }

    function rowShell(item, tag)
    {
        var row = make(tag || "div", "wam-row");
        var iconBox = make("span", "wam-row-icon");
        iconBox.innerHTML = settingsIconSVG(item.icon || "check");
        var text = make("span", "wam-row-text");
        text.appendChild(make("span", "wam-row-label", labelFor(item)));
        var descKey = item.descKey || (item.key ? "opt." + item.key + ".desc" : null);
        if (descKey && t(descKey) != descKey) text.appendChild(make("span", "wam-row-desc", t(descKey)));
        row.appendChild(iconBox);
        row.appendChild(text);
        return row;
    }

    function optionValue(key)
    {
        return key in options ? options[key] : settingsSchemaEntry(key).default;
    }

    function renderToggle(item)
    {
        var row = rowShell(item, "label");
        row.classList.add("wam-row-toggle");
        var input = make("input", "wam-switch-input");
        input.type = "checkbox";
        input.setAttribute("role", "switch");
        input.checked = !!optionValue(item.key);
        var track = make("span", "wam-switch");
        track.appendChild(input);
        track.appendChild(make("span", "wam-switch-track"));
        row.appendChild(track);
        input.addEventListener("change", function()
        {
            options[item.key] = input.checked;
            setOptionFromMenu(item.key, input.checked);
            if (item.onChange) item.onChange(input.checked);
        });
        return row;
    }

    function renderColor(item)
    {
        var row = rowShell(item);
        var input = make("input");
        input.type = "color";
        input.setAttribute("aria-label", labelFor(item));
        var reset = make("button", "wam-btn", t("accent.reset"));
        reset.type = "button";
        const preview = make("div", "wam-accent-preview");
        const swatches = [["-soft", "accent.light"], ["", "accent.selected"], ["-strong", "accent.dark"]].map(([shade, label]) =>
        {
            const item = make("div", "wam-accent-swatch");
            const chip = make("span", "wam-accent-chip");
            const value = make("span", "wam-accent-hex");
            item.append(chip, make("span", "", t(label)), value);
            preview.appendChild(item);
            return { shade, chip, value };
        });
        function updatePreview()
        {
            const shades = getAccentShades(input.value);
            for (const { shade, chip, value } of swatches)
            {
                const hex = "#" + shades[shade].split(", ").map(channel => Number(channel).toString(16).padStart(2, "0")).join("");
                chip.style.backgroundColor = hex;
                value.textContent = hex.toUpperCase();
            }
        }
        function display(value)
        {
            input.value = value || "#1daa61";
            reset.disabled = !value;
            updatePreview();
        }
        function save(value)
        {
            display(value);
            options[item.key] = value;
            setOptionFromMenu(item.key, value);
        }
        display(parseOptionValue(item.key, optionValue(item.key)));
        input.addEventListener("input", updatePreview);
        input.addEventListener("change", () => save(input.value));
        reset.addEventListener("click", () => save(""));
        row.append(input, reset);
        const setting = make("div");
        setting.append(row, preview);
        return setting;
    }

    function numberControl(key)
    {
        var input = make("input", "wam-input wam-input-number");
        input.type = "number";
        input.min = "0";
        input.value = optionValue(key);
        input.setAttribute("aria-label", t("opt." + key));
        input.addEventListener("change", function()
        {
            var value = parseOptionValue(key, input.value);
            input.value = value;
            options[key] = value;
            setOptionFromMenu(key, value);
        });
        return input;
    }

    function renderNumber(item)
    {
        var row = rowShell(item);
        var field = make("span", "wam-row-control");
        field.appendChild(numberControl(item.key));
        if (item.unitKey) field.appendChild(make("span", "wam-unit", t(item.unitKey)));
        row.appendChild(field);
        return row;
    }

    function renderAction(item)
    {
        var row = rowShell(item, "button");
        row.type = "button";
        row.classList.add("wam-row-action");
        var chevron = make("span", "wam-row-chevron");
        chevron.innerHTML = settingsIconSVG("chevron");
        row.appendChild(chevron);
        row.addEventListener("click", function() { if (settingsActions[item.action]) settingsActions[item.action](); });
        return row;
    }

    function renderNote(item)
    {
        return make("p", "wam-note", t(item.textKey));
    }

    // "Per-contact privacy": a searchable, filterable, paged list of the user's chats (names only, never messages)
    var CONTACT_PAGE_SIZE = 60;

    function avatarElement(name)
    {
        var avatar = contactAvatar(name);
        var circle = make("span", "wam-avatar", avatar.letter);
        circle.style.setProperty("--wam-avatar-hue", String(avatar.hue));
        circle.setAttribute("aria-hidden", "true");
        return circle;
    }

    function renderContacts()
    {
        var box = make("div", "wam-contacts");
        var search = make("input", "wam-input wam-search");
        search.type = "search";
        search.placeholder = t("contacts.search");
        search.setAttribute("aria-label", t("contacts.search"));

        var filter = "all";
        var chips = make("div", "wam-filters");
        chips.setAttribute("role", "radiogroup");
        var chipButtons = {};
        [["all", "contacts.filter.all"], ["custom", "contacts.filter.custom"], ["groups", "contacts.filter.groups"], ["people", "contacts.filter.people"]].forEach(function(pair)
        {
            var chip = make("button", "wam-filter", t(pair[1]));
            chip.type = "button";
            chip.setAttribute("role", "radio");
            chip.addEventListener("click", function() { filter = pair[0]; limit = CONTACT_PAGE_SIZE; renderList(); });
            chipButtons[pair[0]] = chip;
            chips.appendChild(chip);
        });

        var note = make("p", "wam-note", t("contacts.intro"));
        var count = make("p", "wam-note wam-contact-count");
        var list = make("div", "wam-card wam-contact-list");
        var more = make("button", "wam-btn wam-btn-secondary wam-more");
        more.type = "button";
        var all = null;
        var limit = CONTACT_PAGE_SIZE;

        function renderList()
        {
            Object.keys(chipButtons).forEach(function(key)
            {
                chipButtons[key].setAttribute("aria-checked", key == filter ? "true" : "false");
                chipButtons[key].classList.toggle("wam-filter-active", key == filter);
            });
            list.textContent = "";
            more.hidden = true;
            if (all == null) { list.appendChild(make("p", "wam-note", t("contacts.loading"))); count.textContent = ""; return; }
            var result = filterContactList(all, contactRulesCache, search.value, filter, limit);
            count.textContent = t("contacts.count", { n: result.total });
            if (result.shown.length == 0) { list.appendChild(make("p", "wam-note", t("contacts.none"))); return; }
            result.shown.forEach(function(context)
            {
                var row = make("button", "wam-row wam-row-action wam-contact-row");
                row.type = "button";
                row.appendChild(avatarElement(context.name));
                var text = make("span", "wam-row-text");
                text.appendChild(make("span", "wam-row-label", context.name));
                var rules = contactSummaryCount(context, contactRulesCache);
                var subtitle = make("span", "wam-row-desc" + (rules > 0 ? " wam-row-desc-accent" : ""), rules > 0 ? t("contacts.rulesCount", { n: rules }) : t("contacts.followGlobal"));
                text.appendChild(subtitle);
                row.appendChild(text);
                var chevron = make("span", "wam-row-chevron");
                chevron.innerHTML = settingsIconSVG("chevron");
                row.appendChild(chevron);
                row.addEventListener("click", function() { handle.openContact(context); });
                list.appendChild(row);
            });
            if (result.total > result.shown.length)
            {
                more.textContent = t("contacts.more", { n: result.total - result.shown.length });
                more.hidden = false;
            }
        }

        more.addEventListener("click", function() { limit += CONTACT_PAGE_SIZE; renderList(); });
        search.addEventListener("input", function() { limit = CONTACT_PAGE_SIZE; renderList(); });
        box.appendChild(search);
        box.appendChild(chips);
        box.appendChild(count);
        box.appendChild(list);
        box.appendChild(more);
        box.appendChild(note);
        renderList();
        requestChatContexts().then(function(chats) { all = chats; renderList(); });
        return box;
    }

    // The page of one contact: back arrow, summary card, then the same cards as "Privacy" with a segmented control per item
    function stateLabel(on) { return on ? t("state.on") : t("state.off"); }

    function globalValueOf(item)
    {
        if (item.option) return optionValue(item.option);
        return item.globalDefault === true;
    }

    function segmentedControl(item, entry, context, onChange)
    {
        var group = make("span", "wam-segmented");
        group.setAttribute("role", "radiogroup");
        group.setAttribute("aria-label", t(item.labelKey));
        var current = contactStateOf(entry, contactRuleValue(contactRulesCache, context.jids, item.key));
        var buttons = [];
        [["default", "seg.global"], ["on", "seg.on"], ["off", "seg.off"]].forEach(function(pair)
        {
            var button = make("button", "wam-seg", t(pair[1]));
            button.type = "button";
            button.setAttribute("role", "radio");
            button.dataset.state = pair[0];
            button.addEventListener("click", async function()
            {
                if (button.getAttribute("aria-checked") == "true") return;
                await setContactRuleForContext(context, item.key, contactValueOf(entry, pair[0]));
                refresh();
                onChange();
            });
            buttons.push(button);
            group.appendChild(button);
        });
        function refresh()
        {
            var state = contactStateOf(entry, contactRuleValue(contactRulesCache, context.jids, item.key));
            buttons.forEach(function(button)
            {
                var active = button.dataset.state == state;
                button.setAttribute("aria-checked", active ? "true" : "false");
                button.classList.toggle("wam-seg-active", active);
            });
        }
        refresh();
        return group;
    }

    function choiceControl(item, entry, context, onChange)
    {
        var control = make("select", "wam-select");
        control.setAttribute("aria-label", t(item.labelKey));
        var globalValue = item.option ? optionValue(item.option) : null;
        var def = make("option", "", t("seg.global") + (globalValue != null ? " (" + globalValue + ")" : ""));
        def.value = "default";
        control.appendChild(def);
        entry.choices.forEach(function(choice)
        {
            var label = item.choiceLabels && item.choiceLabels[choice] ? t(item.choiceLabels[choice]) : String(choice);
            var option = make("option", "", label);
            option.value = String(choice);
            control.appendChild(option);
        });
        var stored = contactRuleValue(contactRulesCache, context.jids, item.key);
        control.value = String(stored);
        control.addEventListener("change", async function()
        {
            var value = control.value == "default" ? "default" : Number(control.value);
            await setContactRuleForContext(context, item.key, value);
            if (item.key == "autoSchedule" && typeof syncAutoTickWithRule == "function") await syncAutoTickWithRule(context, Number(value) || 0);
            onChange();
        });
        return control;
    }

    function renderContactDetail()
    {
        var context = currentContact;
        var page = make("div", "wam-contact-page");

        // a visible way back to the full list, whether the page was opened from the list or straight from a chat
        var crumb = make("button", "wam-crumb");
        crumb.type = "button";
        crumb.setAttribute("aria-label", t("contact.back"));
        crumb.title = t("contact.back");
        crumb.innerHTML = settingsIconSVG("arrowLeft") + "<span></span>";
        crumb.lastChild.textContent = t("contact.allContacts");
        crumb.addEventListener("click", function() { select("contacts"); });
        page.appendChild(crumb);

        var head = make("div", "wam-contact-head");
        head.appendChild(avatarElement(context.name));
        var headText = make("div", "wam-contact-head-text");
        headText.appendChild(make("h3", "wam-panel-title", context.name));
        headText.appendChild(make("p", "wam-panel-intro", t(context.isGroup ? "contact.group" : "contact.person")));
        head.appendChild(headText);
        page.appendChild(head);

        // summary card
        var summaryCard = make("div", "wam-card wam-summary");
        var summaryText = make("span", "wam-row-text");
        var summaryTitle = make("span", "wam-row-label", "");
        var summaryDesc = make("span", "wam-row-desc", t("contact.summary.hint"));
        summaryText.appendChild(summaryTitle);
        summaryText.appendChild(summaryDesc);
        var reset = make("button", "wam-btn wam-btn-secondary wam-btn-small", t("contact.reset"));
        reset.type = "button";
        var summaryRow = make("div", "wam-row wam-row-static");
        var summaryIcon = make("span", "wam-row-icon");
        summaryIcon.innerHTML = settingsIconSVG("shield");
        summaryRow.appendChild(summaryIcon);
        summaryRow.appendChild(summaryText);
        summaryRow.appendChild(reset);
        summaryCard.appendChild(summaryRow);
        page.appendChild(summaryCard);

        var effectLines = []; // refreshed whenever a rule changes
        function refreshSummary()
        {
            var n = contactSummaryCount(context, contactRulesCache);
            summaryTitle.textContent = n > 0 ? t("contact.summary", { n: n }) : t("contact.summary.none");
            reset.disabled = n == 0;
            effectLines.forEach(function(update) { update(); });
        }
        reset.addEventListener("click", async function()
        {
            await resetContactRulesForContext(context);
            if (typeof syncAutoTickWithRule == "function") await syncAutoTickWithRule(context, 0); // the rule is gone: so is the automatic tick
            select("contacts", true); // redraw every control
        });

        CONTACT_SECTIONS.forEach(function(section)
        {
            var group = make("section", "wam-section");
            group.appendChild(make("h4", "wam-section-title", t(section.titleKey)));
            var card = make("div", "wam-card");
            section.items.forEach(function(item)
            {
                var row = make("div", "wam-row wam-row-contact");
                var iconBox = make("span", "wam-row-icon");
                iconBox.innerHTML = settingsIconSVG(item.icon);
                var text = make("span", "wam-row-text");
                text.appendChild(make("span", "wam-row-label", t(item.labelKey)));
                text.appendChild(make("span", "wam-row-desc", t(item.descKey)));
                row.appendChild(iconBox);
                row.appendChild(text);

                if (item.info)
                {
                    row.appendChild(make("span", "wam-chip wam-chip-unseen", t("contact.globalOnly")));
                }
                else
                {
                    var entry = contactRuleEntry(item.key);
                    var effect = make("span", "wam-row-desc wam-row-effect");
                    text.appendChild(effect);
                    var describe = function()
                    {
                        var stored = contactRuleValue(contactRulesCache, context.jids, item.key);
                        if (entry.kind == "choice")
                        {
                            var globalRate = item.option ? String(optionValue(item.option)) : t("state.off");
                            effect.textContent = stored == "default" ? t("contact.globalNow", { state: globalRate }) : t("contact.forThis", { state: item.choiceLabels && item.choiceLabels[stored] ? t(item.choiceLabels[stored]) : String(stored) });
                            return;
                        }
                        var state = contactStateOf(entry, stored);
                        effect.textContent = state == "default" ? t("contact.globalNow", { state: stateLabel(globalValueOf(item)) }) : t("contact.forThis", { state: stateLabel(state == "on") });
                    };
                    effectLines.push(describe);
                    row.appendChild(entry.kind == "choice" ? choiceControl(item, entry, context, refreshSummary) : segmentedControl(item, entry, context, refreshSummary));
                }
                card.appendChild(row);
            });
            if (section.noteKey) card.appendChild(make("p", "wam-note", t(section.noteKey)));
            group.appendChild(card);
            page.appendChild(group);
        });
        refreshSummary();
        return page;
    }

    function listBlock(emptyText)
    {
        var list = make("div", "wam-list");
        list.appendChild(make("p", "wam-note", emptyText));
        return list;
    }

    // emptyText: shown in place of the list when Cancel removes its last row (as on open, see listBlock)
    function scheduledRow(title, detail, onCancel, emptyText)
    {
        var row = make("div", "wam-row wam-row-static");
        var iconBox = make("span", "wam-row-icon");
        iconBox.innerHTML = settingsIconSVG("clock");
        var text = make("span", "wam-row-text");
        text.appendChild(make("span", "wam-row-label", title));
        if (detail) text.appendChild(make("span", "wam-row-desc", detail));
        var cancel = make("button", "wam-btn wam-btn-secondary wam-btn-small", t("common.cancel"));
        cancel.type = "button";
        cancel.addEventListener("click", function()
        {
            cancel.disabled = true;
            onCancel().then(function()
            {
                var list = row.parentNode;
                row.remove();
                if (list && emptyText && !list.querySelector(".wam-row")) list.appendChild(make("p", "wam-note", emptyText));
            });
        });
        row.appendChild(iconBox);
        row.appendChild(text);
        row.appendChild(cancel);
        return row;
    }

    function renderScheduledReceipts()
    {
        var items = receiptScheduler.list();
        if (items.length == 0) return listBlock(t("sched.noReceipts"));
        var list = make("div", "wam-list");
        items.forEach(function(item)
        {
            var row = scheduledRow(chatLabel(item), t("sched.sentAt", { time: formatEditTime(item.dueAt) }), function()
            {
                return receiptScheduler.cancel(item.jid).then(function()
                {
                    // the user's own cancel of an automatic tick: the contact's autoSchedule rule is off again
                    if (item.auto && typeof resetAutoScheduleForJid == "function") resetAutoScheduleForJid(item.jid);
                });
            }, t("sched.noReceipts"));
            list.appendChild(row);
            // items scheduled before names were stored: ask the page world, keep the digits when it does not know
            if (!item.name && typeof requestChatName == "function")
            {
                requestChatName(item.jid).then(function(name)
                {
                    var label = row.querySelector(".wam-row-label");
                    if (name && label) label.textContent = name;
                }).catch(function() {});
            }
        });
        return list;
    }

    function renderScheduledMessages()
    {
        var items = sendScheduler.list();
        if (items.length == 0) return listBlock(t("sched.noMessages"));
        var list = make("div", "wam-list");
        items.forEach(function(item)
        {
            var status = item.status == "error" ? " " + t("sched.error", { error: userErrorText(item.error) }) : (item.status == "overdue" ? " " + t("sched.overdueTag") : "");
            var preview = item.text.length > 70 ? item.text.slice(0, 70) + "…" : item.text;
            list.appendChild(scheduledRow(chatLabel(item) + " · " + formatEditTime(item.dueAt), preview + status, function() { return sendScheduler.cancel(item.id); }, t("sched.noMessages")));
        });
        return list;
    }

    function renderDiagnostics()
    {
        var box = make("div", "wam-diag");
        var toolbar = make("div", "wam-diag-toolbar");
        var rerun = make("button", "wam-btn wam-btn-secondary", t("diag.rerun"));
        var copy = make("button", "wam-btn wam-btn-primary", t("diag.copy"));
        rerun.type = copy.type = "button";
        toolbar.appendChild(rerun);
        toolbar.appendChild(copy);
        var legend = make("p", "wam-note", t("diag.legend"));
        var tableWrap = make("div", "wam-table-wrap");
        box.appendChild(toolbar);
        box.appendChild(legend);
        box.appendChild(tableWrap);
        var results = [];

        async function load()
        {
            tableWrap.textContent = t("diag.checking");
            try
            {
                const module = await import(extensionUrl("core/diagnostics_ui.js"));
                await loadPageFeature("hidetag");
                results = (await module.requestPageDiagnostics()).concat(Diagnostics.run());
            }
            catch (error)
            {
                console.warn("WAIncognito: Diagnostics failed", error);
                tableWrap.textContent = t("diag.pageWorldSilent");
                return;
            }
            var table = make("table", "wam-table");
            var head = make("tr");
            [t("diag.status"), t("diag.feature"), t("diag.kind"), t("diag.dependency")].forEach(function(name) { head.appendChild(make("th", "", name)); });
            table.appendChild(head);
            results.forEach(function(r)
            {
                var tr = make("tr");
                var statusCell = make("td");
                statusCell.appendChild(make("span", "wam-chip wam-chip-" + r.status, r.status));
                tr.appendChild(statusCell);
                tr.appendChild(make("td", "", r.feature));
                tr.appendChild(make("td", "", r.kind));
                tr.appendChild(make("td", "wam-break", r.id));
                table.appendChild(tr);
            });
            tableWrap.textContent = "";
            tableWrap.appendChild(table);
        }

        rerun.addEventListener("click", load);
        copy.addEventListener("click", async function()
        {
            var report = Diagnostics.report(results);
            try
            {
                await navigator.clipboard.writeText(report);
                WAModal.fire({ title: t("diag.copied"), icon: "success", toast: true, timer: 3000 });
            }
            catch (e)
            {
                WAModal.fire({ title: t("diag.copyManual"), html: "<textarea class='wam-textarea' readonly rows='10'>" + WAModal.escapeText(report) + "</textarea>", width: 600 });
            }
        });
        load();
        return box;
    }

    var renderers = {
        toggle: renderToggle, color: renderColor, number: renderNumber, action: renderAction, note: renderNote,
        contacts: renderContacts,
        "scheduled-receipts": renderScheduledReceipts,
        "scheduled-messages": renderScheduledMessages, diagnostics: renderDiagnostics,
    };

    function renderPanel(category)
    {
        panel.textContent = "";
        if (category.id == "contacts" && currentContact)
        {
            panel.appendChild(renderContactDetail());
            return;
        }
        panel.appendChild(make("h3", "wam-panel-title", t("cat." + category.id)));
        panel.appendChild(make("p", "wam-panel-intro", t("cat." + category.id + ".intro")));
        category.sections.forEach(function(section)
        {
            var group = make("section", "wam-section");
            group.appendChild(make("h4", "wam-section-title", t(section.titleKey)));
            var bare = section.items.length == 1 && section.items[0].type == "contacts"; // the contact list brings its own card
            var card = bare ? group : make("div", "wam-card");
            section.items.forEach(function(item)
            {
                var render = renderers[item.type];
                if (render) card.appendChild(render(item));
            });
            if (!bare) group.appendChild(card);
            panel.appendChild(group);
        });
    }

    buildNav();
    safeSendMessage({ name: "getOptions" }, function(loaded)
    {
        options = loaded || {};
        if (handle.closed) return;
        select(initialCategory, !!initialContact); // keep the contact: its detail page opens right away
        var active = nav.querySelector(".wam-nav-active");
        if (active) active.focus();
    });
}

function closeSettingsDialog()
{
    if (settingsHandle) settingsHandle.close();
}
