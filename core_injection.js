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
