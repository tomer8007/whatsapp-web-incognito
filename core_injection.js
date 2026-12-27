// Ordered classic scripts can download together while retaining their execution order.
const pageScripts = [
    "core/ws_hook.js", // Fall back to page injection when the manifest hook is unavailable.
    "core/message_archives.js",
    "lib/pbf.3.0.5.min.js",
    "lib/libsignal-protocol-ee5b8ba.min.js",
    "lib/pako.js",
    "core/parsing/binary_reader.js",
    "core/parsing/binary_writer.js",
    "core/parsing/node_reader_writer.js",
    "core/parsing/protobuf/WhisperTextProtocol.js",
    "core/parsing/protobuf/WAProto.js",
    "core/utils.js",
    "core/options_schema.js",
    "core/i18n.js",
    "core/i18n_strings.js",
    "core/diagnostics.js",
    "core/contact_rules.js",
    "core/edit_tracker.js",
    "core/ephemeral_keeper.js",
    "core/chat_menu_context.js",
    "core/revoke_window.js",
    "core/ui_class_names.js",
    "core/injected_ui.js",
    "lib/velocity.min.js",
    "core/multi_device.js",
    "core/node_handler.js",
];

function injectScript(scriptName)
{
    return new Promise((resolve, reject) =>
    {
        const script = document.createElement("script");
        script.src = chrome.runtime.getURL(scriptName);
        script.async = false;
        script.onload = () => { script.remove(); resolve(); };
        script.onerror = () =>
        {
            script.remove();
            reject(new Error("Unable to load " + scriptName));
        };
        (document.head || document.documentElement).appendChild(script);
    });
}

const optionalScripts = new Map();

function loadPageFeature(name)
{
    if (!optionalScripts.has(name))
    {
        const pending = injectScript("core/" + name + ".js").catch(error =>
        {
            optionalScripts.delete(name);
            throw error;
        });
        optionalScripts.set(name, pending);
    }
    return optionalScripts.get(name);
}

// Shared with ui.js so it can read preferences even if page injection fails.
let startupPreferences;

function applyStartupPreferences(options, rules)
{
    document.dispatchEvent(new CustomEvent("onContactRulesUpdate", { detail: JSON.stringify(rules) }));
    document.dispatchEvent(new CustomEvent("onOptionsUpdate", { detail: JSON.stringify(options) }));
}

async function injectScriptsAndInitialize()
{
    startupPreferences = Promise.all([
        chrome.runtime.sendMessage({ name: "getOptions" }),
        chrome.runtime.sendMessage({ name: "getContactRules" })
    ]).catch(error =>
    {
        console.error("WAIncognito: Could not load preferences", error);
        return [];
    });

    await Promise.all(pageScripts.map(injectScript));
    const [options, rules] = await startupPreferences;
    let ready = false;
    function onReady()
    {
        if (options && rules) applyStartupPreferences(options, rules);
    }
    function onApplied() { ready = true; }
    document.addEventListener("waIncognitoPreferencesApplied", onApplied, { once: true });
    document.addEventListener("waIncognitoPageReady", onReady, { once: true });
    try { await injectScript("core/interception.js"); }
    finally
    {
        document.removeEventListener("waIncognitoPageReady", onReady);
        document.removeEventListener("waIncognitoPreferencesApplied", onApplied);
    }
    if (!ready || !options || !rules) throw new Error("Page scripts or preferences failed to initialize");
    return true;
}

const pageStartup = injectScriptsAndInitialize().catch(error =>
{
    console.error("WAIncognito: Startup failed", error);
    return false;
});
