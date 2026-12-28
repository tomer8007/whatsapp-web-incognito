//! Capability-file assertions.
//!
//! A capability is the difference between "the page can call 13 validated commands"
//! and "the page can call every Tauri core and plugin command". These tests parse the
//! shipped JSON, so an accidental `core:default` or a wildcard host fails `cargo test`
//! instead of shipping.

#[cfg(test)]
mod tests {
    use crate::command_names::COMMANDS;
    use serde_json::Value;

    const MAIN_REMOTE: &str = include_str!("../capabilities/main-remote.json");
    const DEFAULT: &str = include_str!("../capabilities/default.json");

    /// The notification plugin injects its own page implementation and needs these
    /// three commands to work at all. Tauri offers no way to disable that script, and
    /// `notify` duplicates the app's own `send_notification` command anyway.
    /// Everything else must be an app command.
    const NOTIFICATION_PERMISSIONS: [&str; 3] = [
        "notification:allow-is-permission-granted",
        "notification:allow-notify",
        "notification:allow-request-permission",
    ];

    fn parse(raw: &str) -> Value {
        serde_json::from_str(raw).expect("capability is valid JSON")
    }

    fn host_of(pattern: &str) -> &str {
        let rest = pattern.split_once("://").expect("absolute URL pattern").1;
        rest.split('/').next().unwrap_or(rest)
    }

    fn permissions(v: &Value) -> Vec<String> {
        v.get("permissions")
            .and_then(Value::as_array)
            .expect("permissions array")
            .iter()
            .map(|p| p.as_str().expect("permission is a string").to_string())
            .collect()
    }

    #[test]
    fn main_remote_is_scoped_to_the_exact_whatsapp_host() {
        let v = parse(MAIN_REMOTE);
        let urls = v["remote"]["urls"].as_array().expect("remote.urls array");
        assert_eq!(urls.len(), 1);
        let pattern = urls[0].as_str().unwrap();
        // A path wildcard is required (WhatsApp lives at many paths); a host wildcard
        // is not, and would match web.whatsapp.com.evil.example under URLPattern.
        assert_eq!(pattern, "https://web.whatsapp.com/*");
        let host = host_of(pattern);
        assert_eq!(host, "web.whatsapp.com");
        assert!(!host.contains('*'), "no wildcard in the host");
        assert!(!host.contains('@'), "no userinfo trick in the host");
        assert_eq!(v["windows"], serde_json::json!(["main"]));
    }

    #[test]
    fn main_remote_grants_exactly_the_app_commands() {
        let v = parse(MAIN_REMOTE);
        let mut actual = permissions(&v);
        let mut expected: Vec<String> = COMMANDS
            .iter()
            .map(|c| format!("allow-{}", c.replace('_', "-")))
            .collect();
        expected.extend(NOTIFICATION_PERMISSIONS.iter().map(|p| p.to_string()));
        actual.sort();
        expected.sort();
        assert_eq!(actual, expected);
    }

    #[test]
    fn no_core_or_plugin_permissions_leak_in() {
        for permission in permissions(&parse(MAIN_REMOTE)) {
            if NOTIFICATION_PERMISSIONS.contains(&permission.as_str()) {
                continue;
            }
            assert!(
                permission.starts_with("allow-"),
                "unexpected permission {permission}"
            );
            assert!(
                !permission.contains(':'),
                "{permission} names a plugin or core scope"
            );
            assert!(
                !permission.contains("default"),
                "{permission} pulls in a default set"
            );
        }
    }

    #[test]
    fn default_capability_is_local_and_grants_nothing() {
        let v = parse(DEFAULT);
        assert!(v.get("remote").is_none(), "local baseline must not carry a remote block");
        assert!(permissions(&v).is_empty());
        let windows = v["windows"].as_array().unwrap();
        assert!(windows.iter().all(|w| w.as_str().unwrap().starts_with("viewer-")));
    }
}
