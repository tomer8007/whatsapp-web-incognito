// The command surface, in one place.
//
// `build.rs` includes this file to autogenerate `allow-*`/`deny-*` ACL permissions,
// and `lib.rs` includes it in `generate_handler!`. Keeping one list means a command
// can never exist without a permission (or a permission without a command), which is
// exactly the kind of drift that turns a capability file into decoration.

#[cfg_attr(not(test), allow(dead_code))]
pub const COMMANDS: &[&str] = &[
    // prefs
    "set_prefs",
    "reset_prefs",
    // whitelist
    "whitelist_get",
    "whitelist_set",
    // notes
    "notes_get",
    "notes_set",
    "notes_delete",
    "notes_clear",
    // export / files
    "export_ephemeral_chat",
    // page -> shell telemetry
    "page_state",
    "report_failure",
    "log",
    "send_notification",
    // screen capture (getDisplayMedia polyfill)
    "capture_start",
    "capture_stop",
];
