//! Generation of WebKit user content filter rules for request blocking.
//!
//! WebKitGTK compiles the JSON itself, and its `url-filter` dialect is only a
//! small regex subset: literals, `.`, character classes, groups, `?`, `*`, `+`,
//! `^` first and `$` last. There is no alternation (`|`), no shorthand classes
//! such as `\d`/`\w`/`\s`, no lookaround and no bounded repetition (`{n,m}`).
//! The patterns here stay inside that subset on purpose: a rule WebKit cannot
//! compile would either be dropped or take the whole filter down with it.

/// Maximum host length in bytes, per DNS.
const MAX_HOST_LEN: usize = 253;

/// The resource types a block rule applies to.
///
/// Documents, popups, websockets and raw connections are excluded: blocking
/// the document itself would break navigation, and the rest are not what
/// tracker beacons use.
pub fn resource_types() -> &'static [&'static str] {
    &[
        "image",
        "style-sheet",
        "script",
        "font",
        "svg-document",
        "media",
        "fetch",
        "ping",
        "csp-report",
        "other",
    ]
}

fn validate_host(host: &str) -> Result<(), String> {
    if host.is_empty() {
        return Err("host must not be empty".to_string());
    }
    if host.len() > MAX_HOST_LEN {
        return Err(format!(
            "host must be at most {MAX_HOST_LEN} characters, got {}",
            host.len()
        ));
    }
    if !host.is_ascii() {
        return Err("host must contain only ASCII characters".to_string());
    }
    if host.chars().any(|c| c.is_ascii_uppercase()) {
        return Err("host must be lowercase".to_string());
    }
    if host.contains('*') {
        return Err("host must not contain a wildcard '*'".to_string());
    }
    if host.contains('/') {
        return Err("host must not contain '/'".to_string());
    }
    if host.contains(':') {
        return Err("host must not contain ':'".to_string());
    }
    for c in host.chars() {
        let allowed = c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '-';
        if !allowed {
            return Err(format!("host contains an invalid character: {c:?}"));
        }
    }
    if host.starts_with('.') || host.ends_with('.') {
        return Err("host must not start or end with '.'".to_string());
    }
    if host.split('.').any(|label| label.is_empty()) {
        return Err("host must not contain an empty label".to_string());
    }
    Ok(())
}

/// One block rule's url-filter for an exact host and its subdomains.
///
/// The pattern is anchored to http(s), skips optional userinfo, requires a
/// label boundary before the host (so `notexample.com` and
/// `example.com.evil` do not match) and terminates the host at a path,
/// query, fragment or port separator.
pub fn url_filter(host: &str) -> Result<String, String> {
    validate_host(host)?;
    let escaped = host.replace('.', "\\.");
    Ok(format!(
        "^https?://([^/?#@]*@)?([^/?#:]*\\.)?{escaped}[:/?#]"
    ))
}

fn json_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            other => out.push(other),
        }
    }
    out
}

/// A single rule object as JSON.
pub fn rule_json(host: &str) -> Result<String, String> {
    let filter = url_filter(host)?;
    let types = resource_types()
        .iter()
        .map(|kind| format!("\"{kind}\""))
        .collect::<Vec<_>>()
        .join(",");
    Ok(format!(
        "{{\"trigger\":{{\"url-filter\":\"{}\",\"resource-type\":[{}]}},\"action\":{{\"type\":\"block\"}}}}",
        json_escape(&filter),
        types
    ))
}

/// A whole filter as JSON (one rule per host).
pub fn rules_json(hosts: &[&str]) -> Result<String, String> {
    if hosts.is_empty() {
        return Err("empty rule set".to_string());
    }
    let rules = hosts
        .iter()
        .map(|host| rule_json(host))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(format!("[{}]", rules.join(",")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn count_occurrences(haystack: &str, needle: &str) -> usize {
        haystack.match_indices(needle).count()
    }

    /// Braces and brackets balance outside JSON strings, and no string is left open.
    fn structurally_balanced(json: &str) -> bool {
        let mut stack: Vec<char> = Vec::new();
        let mut in_string = false;
        let mut escaped = false;
        for c in json.chars() {
            if in_string {
                if escaped {
                    escaped = false;
                } else if c == '\\' {
                    escaped = true;
                } else if c == '"' {
                    in_string = false;
                }
                continue;
            }
            match c {
                '"' => in_string = true,
                '{' | '[' => stack.push(c),
                '}' => {
                    if stack.pop() != Some('{') {
                        return false;
                    }
                }
                ']' => {
                    if stack.pop() != Some('[') {
                        return false;
                    }
                }
                _ => {}
            }
        }
        !in_string && stack.is_empty()
    }

    // ------------------------------------------------------------ url_filter

    #[test]
    fn url_filter_is_exact_for_known_hosts() {
        assert_eq!(
            url_filter("google-analytics.com").unwrap(),
            r"^https?://([^/?#@]*@)?([^/?#:]*\.)?google-analytics\.com[:/?#]"
        );
        assert_eq!(
            url_filter("push.whatsapp.com").unwrap(),
            r"^https?://([^/?#@]*@)?([^/?#:]*\.)?push\.whatsapp\.com[:/?#]"
        );
    }

    #[test]
    fn generated_patterns_are_anchored_terminated_and_supported() {
        for host in [
            "google-analytics.com",
            "push.whatsapp.com",
            "localhost",
            "a-b.example.co",
        ] {
            let pattern = url_filter(host).unwrap();
            assert!(pattern.starts_with("^https?://"), "bad prefix: {}", pattern);
            assert!(pattern.ends_with("[:/?#]"), "bad terminator: {}", pattern);
            assert!(
                pattern.contains(&host.replace('.', "\\.")),
                "host not escaped in {}",
                pattern
            );
            for token in ["|", "{", "}", r"\d", r"\w", r"\s", "(?"] {
                assert!(
                    !pattern.contains(token),
                    "unsupported token {:?} in {}",
                    token,
                    pattern
                );
            }
        }
    }

    #[test]
    fn host_validation_rejects_invalid_hosts() {
        let too_long = "a".repeat(254);
        for host in [
            "",
            "UPPER.com",
            "*.example.com",
            "a..b",
            ".a",
            "a.",
            "a/b",
            "a:b",
            too_long.as_str(),
            "exämple.com",
        ] {
            let err = url_filter(host).unwrap_err();
            assert!(!err.is_empty(), "empty error for {:?}", host);
        }
    }

    // ------------------------------------------------------------ resource_types

    #[test]
    fn resource_types_are_exactly_the_blockable_set() {
        assert_eq!(
            resource_types(),
            &[
                "image",
                "style-sheet",
                "script",
                "font",
                "svg-document",
                "media",
                "fetch",
                "ping",
                "csp-report",
                "other",
            ][..]
        );
        for forbidden in ["document", "popup", "websocket", "raw"] {
            assert!(
                !resource_types().contains(&forbidden),
                "{} must not be blockable",
                forbidden
            );
        }
    }

    // ------------------------------------------------------------ rule_json / rules_json

    #[test]
    fn rule_json_is_one_block_rule_with_escaped_filter() {
        let json = rule_json("google-analytics.com").unwrap();
        assert!(structurally_balanced(&json), "malformed JSON: {}", json);
        assert_eq!(count_occurrences(&json, "\"trigger\""), 1);
        assert_eq!(count_occurrences(&json, "\"action\""), 1);
        assert!(json.contains("\"action\":{\"type\":\"block\"}"));
        assert!(json.contains(
            r#""url-filter":"^https?://([^/?#@]*@)?([^/?#:]*\\.)?google-analytics\\.com[:/?#]""#
        ));
        assert!(json.contains("\"resource-type\":[\"image\",\"style-sheet\""));
    }

    #[test]
    fn rules_json_has_one_rule_per_host_and_refuses_an_empty_set() {
        let json = rules_json(&["a.com", "b.com", "c.com"]).unwrap();
        assert!(structurally_balanced(&json), "malformed JSON: {}", json);
        assert!(json.starts_with('['));
        assert!(json.ends_with(']'));
        assert_eq!(
            count_occurrences(&json, "\"action\":{\"type\":\"block\"}"),
            3
        );
        assert_eq!(rules_json(&[]).unwrap_err(), "empty rule set");
    }

    #[test]
    fn rules_json_propagates_the_first_invalid_host() {
        assert!(rules_json(&["a.com", "*.example.com"]).is_err());
    }

    // ------------------------------------------------------------ json_escape

    #[test]
    fn json_escape_handles_backslash_and_quote() {
        assert_eq!(json_escape(r"a\b"), r"a\\b");
        assert_eq!(json_escape(r#"a"b"#), r#"a\"b"#);
        assert_eq!(json_escape(r#"\""#), r#"\\\""#);
        assert_eq!(json_escape("plain"), "plain");
    }
}
