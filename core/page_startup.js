const startupPreferences = Promise.all([
    chrome.runtime.sendMessage({ name: "getOptions" }),
    chrome.runtime.sendMessage({ name: "getContactRules" })
]).catch(error =>
{
    console.error("WAIncognito: Could not load preferences", error);
    return [];
});

function applyStartupPreferences(options, rules)
{
    document.dispatchEvent(new CustomEvent("onContactRulesUpdate", { detail: JSON.stringify(rules) }));
    document.dispatchEvent(new CustomEvent("onOptionsUpdate", { detail: JSON.stringify(options) }));
}

async function injectScriptsAndInitialize()
{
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
