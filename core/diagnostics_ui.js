const diagnosticsResponses = createResponseRouter(document, "waIncognitoDiagnosticsResult", 5000);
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

export function requestPageDiagnostics()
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

registerUIDiagnostics();
