const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

test("the encrypted vault is gone: no file, no injection, no event, no option, no settings page", () => {
    assert.ok(!fs.existsSync(path.join(ROOT, "core", "vault.js")));
    assert.ok(!/vault/i.test(read("core_injection.js")));
    for (const file of ["core/ui.js", "core/injected_ui.js", "core/interception.js", "core/settings_dialog.js", "core/options_schema.js", "core/i18n_strings.js", "core/errors.js", "styles.css"]) {
        assert.ok(!/vault/i.test(read(file)), file + " still mentions the vault");
    }
});

test("archive records go to the plaintext deletedMsgs database, as on master", () => {
    const code = read("core/interception.js");
    assert.ok(/async function saveArchiveRecord[\s\S]*?window\.deletedMessagesDB\.transaction\(legacyStoreName, "readwrite"\)/.test(code));
    assert.ok(/transaction\('msgs', "readwrite"\)/.test(code));
});
