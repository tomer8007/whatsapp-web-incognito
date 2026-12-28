//! `whatsapp://` deep-link parsing.
//!
//! Port of `app/electron/deep-link.js`. The URI arrives from the OS (argv on a cold
//! start, second-instance argv, or macOS open-url), so it is untrusted input. Only the
//! documented `app` and `send` actions are translated, and parameters are re-encoded
//! rather than concatenated so a crafted link cannot smuggle a second query parameter.

use url::Url;

pub const WHATSAPP_ORIGIN: &str = "https://web.whatsapp.com";

/// True if `raw` looks like something this module would act on (argv filtering).
pub fn is_deep_link(raw: &str) -> bool {
    raw.starts_with("whatsapp://")
}

/// Equivalent of JS `encodeURIComponent` for valid UTF-8 input.
fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Turn a documented `whatsapp://` URI into a web.whatsapp.com URL, or `None`.
pub fn build_deep_link_url(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw).ok()?;
    if parsed.scheme() != "whatsapp" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return None;
    }
    let host = parsed.host_str()?;
    let path = parsed.path();

    // Host comparison is case-sensitive on purpose: `whatsapp:` is a non-special
    // scheme, so WHATWG does not lowercase its host, and the reference implementation
    // is strict too. Every real producer emits lowercase.
    if host == "app" {
        if (path.is_empty() || path == "/") && parsed.query().is_none() && parsed.fragment().is_none() {
            return Some(format!("{WHATSAPP_ORIGIN}/"));
        }
        return None;
    }
    if host != "send" || !(path.is_empty() || path == "/") {
        return None;
    }

    // URLSearchParams.get semantics: the FIRST value wins, even if it is empty.
    let mut phone: Option<String> = None;
    let mut text: Option<String> = None;
    for (key, value) in parsed.query_pairs() {
        if key == "phone" && phone.is_none() {
            phone = Some(value.into_owned());
        } else if key == "text" && text.is_none() {
            text = Some(value.into_owned());
        }
    }
    let phone = phone.unwrap_or_default();
    let text = text.unwrap_or_default();
    Some(format!(
        "{WHATSAPP_ORIGIN}/send?phone={}&text={}",
        encode_uri_component(&phone),
        encode_uri_component(&text)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    // ------------------------------------------------------------ accepted

    #[test]
    fn app_link_opens_the_session() {
        assert_eq!(build_deep_link_url("whatsapp://app").as_deref(), Some("https://web.whatsapp.com/"));
    }

    #[test]
    fn send_link_with_phone_becomes_a_web_url() {
        assert_eq!(
            build_deep_link_url("whatsapp://send?phone=15551234567").as_deref(),
            Some("https://web.whatsapp.com/send?phone=15551234567&text=")
        );
    }

    #[test]
    fn send_link_carries_its_text_through() {
        assert_eq!(
            build_deep_link_url("whatsapp://send?phone=15551234567&text=hello%20there").as_deref(),
            Some("https://web.whatsapp.com/send?phone=15551234567&text=hello%20there")
        );
    }

    #[test]
    fn send_link_with_no_parameters_still_produces_a_usable_url() {
        assert_eq!(
            build_deep_link_url("whatsapp://send").as_deref(),
            Some("https://web.whatsapp.com/send?phone=&text=")
        );
    }

    // ------------------------------------------------------------ refused

    #[test]
    fn unknown_host_is_refused() {
        for raw in [
            "whatsapp://evil.example.com/?phone=1",
            "whatsapp://web.whatsapp.com.evil.test/send?phone=1",
            "whatsapp://CALL?phone=1",
            "whatsapp://app/extra",
            "whatsapp://app?text=unexpected",
            "whatsapp://send/extra?phone=1",
            "whatsapp://user@send?phone=1",
            "whatsapp://send:123?phone=1",
        ] {
            assert_eq!(build_deep_link_url(raw), None, "{raw}");
        }
    }

    #[test]
    fn a_different_scheme_is_refused() {
        for raw in [
            "https://web.whatsapp.com/send?phone=1",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>",
        ] {
            assert_eq!(build_deep_link_url(raw), None, "{raw}");
        }
    }

    #[test]
    fn malformed_input_is_refused_without_panicking() {
        for raw in ["", "whatsapp://", "not a url", "://", "null", "0", "[object Object]"] {
            assert_eq!(build_deep_link_url(raw), None, "{raw}");
        }
    }

    #[test]
    fn a_crafted_body_cannot_smuggle_a_second_parameter() {
        let url = build_deep_link_url("whatsapp://send?phone=1&text=a%26phone%3D999").unwrap();
        assert_eq!(url, "https://web.whatsapp.com/send?phone=1&text=a%26phone%3D999");
        let parsed = Url::parse(&url).unwrap();
        let params: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(params.get("phone").map(String::as_str), Some("1"));
        assert_eq!(params.get("text").map(String::as_str), Some("a&phone=999"));
        assert_eq!(parsed.origin().ascii_serialization(), WHATSAPP_ORIGIN);
        assert_eq!(parsed.path(), "/send");
    }

    #[test]
    fn a_fragment_in_the_body_cannot_truncate_the_url() {
        let url = build_deep_link_url("whatsapp://send?phone=1&text=a%23b").unwrap();
        let parsed = Url::parse(&url).unwrap();
        assert_eq!(parsed.fragment(), None);
        let params: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(params.get("text").map(String::as_str), Some("a#b"));
    }

    #[test]
    fn the_origin_is_fixed_and_never_taken_from_input() {
        for raw in ["whatsapp://send?phone=1", "whatsapp://send?phone=1#x"] {
            let parsed = Url::parse(&build_deep_link_url(raw).unwrap()).unwrap();
            assert_eq!(parsed.origin().ascii_serialization(), WHATSAPP_ORIGIN, "{raw}");
            assert_eq!(parsed.scheme(), "https", "{raw}");
        }
    }

    #[test]
    fn host_comparison_is_case_sensitive() {
        assert_eq!(build_deep_link_url("WHATSAPP://SEND?phone=1"), None);
        assert!(build_deep_link_url("whatsapp://send?phone=1").is_some());
    }

    #[test]
    fn first_parameter_value_wins_even_when_empty() {
        // URLSearchParams.get returns the first value; Rust must not skip an empty one.
        assert_eq!(
            build_deep_link_url("whatsapp://send?phone=&phone=2").as_deref(),
            Some("https://web.whatsapp.com/send?phone=&text=")
        );
    }

    #[test]
    fn argv_filter_only_matches_the_scheme() {
        assert!(is_deep_link("whatsapp://send?phone=1"));
        assert!(!is_deep_link("https://web.whatsapp.com/"));
        assert!(!is_deep_link("--hidden"));
        assert!(!is_deep_link(""));
    }
}
