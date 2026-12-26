//! Port of `app/electron/url-policy.js`.
//!
//! These predicates are security boundaries, so the refusal cases matter more than
//! the accepted ones. The test vectors are the same ones in
//! `app/electron/url-policy.test.js` on purpose: two shells that disagree about what
//! `blob:` means would make the same link open in one and vanish in the other.

use url::Url;

/// The only host this app is ever allowed to be navigated to.
pub const ALLOWED_NAV_HOST: &str = "web.whatsapp.com";

fn as_str(url: &str) -> &str {
    url
}

/// A genuine https navigation to the WhatsApp origin.
pub fn is_allowed_navigation(url: &str) -> bool {
    match Url::parse(as_str(url)) {
        Ok(u) => u.scheme() == "https" && u.host_str() == Some(ALLOWED_NAV_HOST),
        Err(_) => false,
    }
}

/// A genuine web or communication link we are willing to hand to the OS.
pub fn is_openable_external(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("mailto:")
        || lower.starts_with("tel:")
}

/// WhatsApp infrastructure that is never a page a user reads in a browser.
///
/// WhatsApp Web opens internal endpoints (`flows.whatsapp.net/...`, media and push
/// hosts) through `window.open`. The navigation lock refuses the in-app load, and
/// handing the URL to the OS browser then just spawns a broken tab. `whatsapp.com`
/// stays openable on purpose: the help and business pages are real sites.
pub fn is_whatsapp_infrastructure(url: &str) -> bool {
    let Ok(u) = Url::parse(url) else { return false };
    let Some(host) = u.host_str() else { return false };
    // The shared request policy is the source of truth for "this is WhatsApp at
    // all"; only its .net namespace is infrastructure rather than a real site.
    (host == "whatsapp.net" || host.ends_with(".whatsapp.net"))
        && crate::request_policy::is_first_party_host(host)
}

/// WhatsApp's own in-app document/media viewer, which must render in-app.
///
/// `blob:` is scoped to the creating page and revocable; `data:` is untrusted by
/// construction, which is why the window that renders it carries no injection.
pub fn is_in_app_viewer(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("blob:") || lower.starts_with("data:")
}

/// WhatsApp's hosted viewer pages (the PDF viewer today), as opposed to its
/// infrastructure endpoints.
///
/// These are user-facing content: dropping them silently, as the infrastructure
/// rule does, would make a PDF click do nothing. They render in the same locked,
/// capability-less viewer window as blob:/data: content. The host and the path
/// prefix are exact; everything else stays refused.
pub fn is_whatsapp_web_viewer(url: &str) -> bool {
    match Url::parse(url) {
        Ok(u) => {
            u.scheme() == "https"
                && u.host_str() == Some("webtp.whatsapp.net")
                && u.path().starts_with("/pdf-viewer")
        }
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // ------------------------------------------------------------ is_in_app_viewer

    #[test]
    fn blob_document_preview_is_viewer_content() {
        assert!(is_in_app_viewer("blob:https://web.whatsapp.com/2b7f-4c1a"));
        assert!(is_in_app_viewer("blob:file:///1676caa9-d9d8-4614-8598-319c343ed8c7"));
    }

    #[test]
    fn data_pdf_is_viewer_content() {
        assert!(is_in_app_viewer("data:application/pdf;base64,JVBERi0xLjQK"));
    }

    #[test]
    fn viewer_scheme_matching_is_case_insensitive() {
        assert!(is_in_app_viewer("BLOB:https://web.whatsapp.com/x"));
        assert!(is_in_app_viewer("DATA:application/pdf,x"));
    }

    #[test]
    fn viewer_does_not_open_the_door_to_dangerous_schemes() {
        for url in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "intent://scan/#Intent;scheme=zxing;end",
            "ws://web.whatsapp.com/socket",
            "about:blank",
            "",
        ] {
            assert!(!is_in_app_viewer(url), "should refuse {url}");
        }
    }

    // ---------------------------------------------------- is_whatsapp_web_viewer

    #[test]
    fn whatsapp_hosted_viewer_pages_are_in_app() {
        assert!(is_whatsapp_web_viewer(
            "https://webtp.whatsapp.net/pdf-viewer/?locale=en_GB"
        ));
        assert!(is_whatsapp_web_viewer("https://webtp.whatsapp.net/pdf-viewer"));
        for url in [
            // Wrong scheme or host.
            "http://webtp.whatsapp.net/pdf-viewer/",
            "https://flows.whatsapp.net/pdf-viewer/",
            "https://webtp.whatsapp.net.evil.example/pdf-viewer/",
            // Right host, not a viewer path.
            "https://webtp.whatsapp.net/",
            "https://webtp.whatsapp.net/other",
            "",
        ] {
            assert!(!is_whatsapp_web_viewer(url), "should refuse {url}");
        }
    }

    // ------------------------------------------------------------ is_allowed_navigation

    #[test]
    fn web_whatsapp_over_https_is_the_one_allowed_destination() {
        assert!(is_allowed_navigation("https://web.whatsapp.com/"));
        assert!(is_allowed_navigation("https://web.whatsapp.com/send?phone=1"));
    }

    #[test]
    fn navigation_to_any_other_host_is_refused() {
        for url in [
            "https://web.whatsapp.com.evil.example/",
            "https://evil.example/web.whatsapp.com",
            "https://example.com/",
            "http://web.whatsapp.com/",
            "blob:https://web.whatsapp.com/x",
        ] {
            assert!(!is_allowed_navigation(url), "should refuse {url}");
        }
    }

    #[test]
    fn malformed_and_empty_input_is_refused_rather_than_thrown_on() {
        for url in ["", "not a url", "://", "[object Object]"] {
            assert!(!is_allowed_navigation(url), "should refuse {url}");
        }
    }

    // ------------------------------------------------- is_whatsapp_infrastructure

    #[test]
    fn whatsapp_net_hosts_are_recognised_as_infrastructure() {
        for url in [
            "https://flows.whatsapp.net/flows/cache_management/",
            "https://mmg.whatsapp.net/v/t62.7118-24/x",
            "https://push.whatsapp.net/",
            "https://whatsapp.net/",
        ] {
            assert!(is_whatsapp_infrastructure(url), "should recognise {url}");
        }
        // web.whatsapp.com is also first-party but it is the app itself, not
        // infrastructure handed to a browser; whatsapp.com pages remain openable.
        for url in [
            "https://web.whatsapp.com/",
            "https://faq.whatsapp.com/",
            "https://whatsapp.net.evil.example/",
            "https://notwhatsapp.net/",
            "https://example.com/",
            "",
        ] {
            assert!(!is_whatsapp_infrastructure(url), "should refuse {url}");
        }
    }

    // ------------------------------------------------------------ is_openable_external

    #[test]
    fn web_and_communication_links_are_handed_to_the_os() {
        assert!(is_openable_external("https://example.com/article"));
        assert!(is_openable_external("http://example.com/article"));
        assert!(is_openable_external("mailto:user@example.com"));
        assert!(is_openable_external("tel:+1234567890"));
        assert!(is_openable_external("HTTPS://EXAMPLE.COM/"));
    }

    #[test]
    fn non_web_schemes_are_never_handed_to_the_os() {
        for url in [
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "file:///etc/passwd",
            "intent://evil",
            "blob:https://web.whatsapp.com/x",
            "",
        ] {
            assert!(!is_openable_external(url), "should refuse {url}");
        }
    }
}
