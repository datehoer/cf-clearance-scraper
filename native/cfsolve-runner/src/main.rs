use std::io::{self, Read};
use std::path::Path;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use cfsolve::fingerprint::Transport;
use cfsolve::{Browser, Options};
use regex::Regex;
use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Deserialize)]
struct Proxy {
    host: String,
    port: u16,
    #[serde(default)]
    username: String,
    #[serde(default)]
    password: String,
}

impl Proxy {
    fn url(&self) -> Result<String, &'static str> {
        if self.host.is_empty() || self.port == 0 {
            return Err("CFSOLVE_CONFIG");
        }
        let mut url = Url::parse("http://localhost").unwrap();
        url.set_host(Some(&self.host))
            .map_err(|_| "CFSOLVE_CONFIG")?;
        url.set_port(Some(self.port))
            .map_err(|_| "CFSOLVE_CONFIG")?;
        if !self.username.is_empty() || !self.password.is_empty() {
            url.set_username(&self.username)
                .map_err(|_| "CFSOLVE_CONFIG")?;
            url.set_password(Some(&self.password))
                .map_err(|_| "CFSOLVE_CONFIG")?;
        }
        Ok(url.into())
    }
}

#[derive(Deserialize)]
struct Input {
    url: String,
    proxy: Option<Proxy>,
    timeout_ms: u64,
    #[serde(default)]
    cookie: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    source: String,
    code: u16,
    status: u16,
    final_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<Session>,
}

// This protocol field is consumed inside the worker and never returned by HTTP.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    cookie: String,
    expires_at: u64,
}

fn cache_expiry(max_age: Option<Duration>, expires: Option<SystemTime>, now: SystemTime) -> Option<u64> {
    let cap = Duration::from_secs(300);
    let remaining = max_age.unwrap_or(cap).min(cap).min(
        expires.map(|expiry| expiry.duration_since(now).unwrap_or(Duration::ZERO)).unwrap_or(cap)
    );
    if remaining.is_zero() { return None; }
    let millis = now.checked_add(remaining)?.duration_since(UNIX_EPOCH).ok()?.as_millis();
    u64::try_from(millis).ok()
}

fn allowed(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
}

fn challenged(html: &str) -> bool {
    // Match the existing browser source path, including Cloudflare block pages.
    static TITLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)<title[^>]*>\s*(?:Just a moment|Attention Required!\s*\|\s*Cloudflare)")
            .unwrap()
    });
    static MARKER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:challenge-platform|cf-chl-|challenge-form|cf-error-details)").unwrap()
    });
    html.contains("_cf_chl_opt") || (TITLE.is_match(html) && MARKER.is_match(html))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Failure {
    #[serde(skip)]
    code: &'static str,
    kind: &'static str,
    stage: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    upstream_status: Option<u16>,
}

fn failure(code: &'static str, kind: &'static str, stage: &str) -> Failure {
    Failure { code, kind, stage: stage.into(), upstream_status: None }
}

fn solver_error(error: cfsolve::Error, phase: &str) -> Failure {
    let (code, kind, stage, status) = match error {
        cfsolve::Error::Network(_) => ("CFSOLVE_NETWORK", "network", phase.into(), None),
        cfsolve::Error::Config(_) => ("CFSOLVE_CONFIG", "config", phase.into(), None),
        cfsolve::Error::Blocked { status } => ("CFSOLVE_BLOCKED", "blocked", phase.into(), Some(status.as_u16())),
        cfsolve::Error::Challenged { status } => ("CFSOLVE_CHALLENGED", "challenged", phase.into(), Some(status.as_u16())),
        cfsolve::Error::NotChallenged => ("CFSOLVE_NOT_CHALLENGED", "not_challenged", phase.into(), None),
        cfsolve::Error::Rejected { stage, .. } => ("CFSOLVE_REJECTED", "rejected", format!("{stage:?}").to_ascii_lowercase(), None),
        cfsolve::Error::Unsupported(_) => ("CFSOLVE_UNSUPPORTED", "unsupported", phase.into(), None),
        cfsolve::Error::Sink(_) => ("CFSOLVE_SINK", "sink", phase.into(), None),
        _ => ("CFSOLVE_FAILED", "unknown", phase.into(), None),
    };
    // Keep transport URLs, headers, challenge payloads and wrapped error messages private.
    Failure { code, kind, stage, upstream_status: status }
}

async fn fetch_source(input: Input, profile: &Path) -> Result<Source, Failure> {
    let url = Url::parse(&input.url).map_err(|_| failure("CFSOLVE_CONFIG", "config", "input"))?;
    if !allowed(&url) || input.timeout_ms == 0 || input.timeout_ms > 150_000 {
        return Err(failure("CFSOLVE_CONFIG", "config", "input"));
    }
    let proxy = input.proxy.as_ref().map(Proxy::url).transpose()
        .map_err(|_| failure("CFSOLVE_CONFIG", "config", "input"))?;
    let transport = Transport::read(profile).map_err(|_| failure("CFSOLVE_CONFIG", "config", "profile"))?;
    let client = transport
        .client(proxy.as_deref(), None)
        .map_err(|_| failure("CFSOLVE_CONFIG", "config", "profile"))?;
    if let Some(cookie) = &input.cookie {
        if cookie.len() > 4096 || !cookie.starts_with("cf_clearance=")
            || cookie.contains(['\r', '\n']) || cookie.split(';').skip(1).any(|part| part.trim().to_ascii_lowercase().starts_with("domain=")) {
            return Err(failure("CFSOLVE_CONFIG", "config", "input"));
        }
        client.add_cookie(cookie, &url);
    }
    let initial = cfsolve::http::navigate(&client, &url)
        .await
        .map_err(|_| failure("CFSOLVE_NETWORK", "network", "navigation"))?;
    if !allowed(&initial.url) {
        return Err(failure("CFSOLVE_REDIRECT", "redirect", "navigation"));
    }
    // A cached request does not start its own solve. The worker invalidates the
    // old generation and coalesces a single fresh acquisition for waiting jobs.
    if input.cookie.is_some() && (initial.status.as_u16() == 403 || challenged(&initial.html)) {
        return Err(Failure { code: "CFSOLVE_CHALLENGED", kind: "challenged",
            stage: "navigation".into(), upstream_status: Some(initial.status.as_u16()) });
    }
    let mut session = None;
    let page = if challenged(&initial.html) {
        let browser = Browser::read(profile).map_err(|error| solver_error(error, "profile"))?;
        let options = Options {
            proxy,
            ..Options::default()
        };
        // The solver navigates again with its own cookies and response policies.
        // Cloudflare can serve an ordinary page on that second navigation.
        match browser.clear(&initial.url, &options).await {
            Ok(clearance) => {
                if url.origin() == clearance.page.url.origin() {
                    session = clearance.cookies.iter().find(|cookie| cookie.name() == "cf_clearance")
                        .and_then(|cookie| cache_expiry(cookie.max_age(), cookie.expires(), SystemTime::now())
                            .map(|expires_at| Session {
                                // Host-only scope also prevents a parent-domain cookie
                                // from following a redirect to another employer host.
                                cookie: format!("cf_clearance={}; Path={}; Secure", cookie.value(), cookie.path().unwrap_or("/")),
                                expires_at,
                            }));
                }
                clearance.page
            },
            Err(cfsolve::Error::NotChallenged) => cfsolve::http::navigate(&client, &url)
                .await
                .map_err(|_| failure("CFSOLVE_NETWORK", "network", "final_navigation"))?,
            Err(error) => return Err(solver_error(error, "solve")),
        }
    } else {
        initial
    };
    if !allowed(&page.url) {
        return Err(failure("CFSOLVE_REDIRECT", "redirect", "final_validation"));
    }
    if challenged(&page.html) {
        return Err(failure("CFSOLVE_CHALLENGE_REMAINED", "challenge_remained", "final_validation"));
    }
    let status = page.status.as_u16();
    Ok(Source {
        source: page.html,
        code: status,
        status,
        final_url: page.url.into(),
        session,
    })
}

#[tokio::main(worker_threads = 2)]
async fn main() {
    let result = async {
        let mut bytes = Vec::new();
        io::stdin()
            .take(32_769)
            .read_to_end(&mut bytes)
            .map_err(|_| failure("CFSOLVE_CONFIG", "config", "input"))?;
        if bytes.len() > 32_768 {
            return Err(failure("CFSOLVE_CONFIG", "config", "input"));
        }
        let input: Input = serde_json::from_slice(&bytes)
            .map_err(|_| failure("CFSOLVE_CONFIG", "config", "input"))?;
        let duration = Duration::from_millis(input.timeout_ms.clamp(1, 150_000));
        let profile = std::env::var("CFSOLVE_PROFILE")
            .unwrap_or_else(|_| "/opt/cfsolve/profiles/safari-26-ios.json".into());
        tokio::time::timeout(duration, fetch_source(input, Path::new(&profile)))
            .await
            .map_err(|_| failure("CFSOLVE_TIMEOUT", "timeout", "execution"))?
    }
    .await;
    match result {
        Ok(source) => println!("{}", serde_json::json!({"ok": true, "result": source})),
        Err(error) => {
            println!("{}", serde_json::json!({"ok": false, "errorCode": error.code, "errorDetails": error}));
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clearance_lifetime_is_bounded_and_never_extended_past_expiry() {
        let now = UNIX_EPOCH + Duration::from_secs(1000);
        assert_eq!(cache_expiry(None, None, now), Some(1_300_000));
        assert_eq!(cache_expiry(Some(Duration::from_secs(20)), None, now), Some(1_020_000));
        assert_eq!(cache_expiry(None, Some(now + Duration::from_secs(10)), now), Some(1_010_000));
        assert_eq!(cache_expiry(Some(Duration::from_secs(600)), None, now), Some(1_300_000));
        assert_eq!(cache_expiry(None, Some(now - Duration::from_secs(1)), now), None);
        assert_eq!(cache_expiry(Some(Duration::ZERO), None, now), None);
    }

    #[test]
    fn preserves_solver_categories_without_wrapped_error_messages() {
        let private = || io::Error::other("https://user:private@proxy.test/path?token=private").into();
        let cases = [
            (cfsolve::Error::Network(private()), "CFSOLVE_NETWORK"),
            (cfsolve::Error::Config(private()), "CFSOLVE_CONFIG"),
            (cfsolve::Error::Blocked { status: cfsolve::StatusCode::FORBIDDEN }, "CFSOLVE_BLOCKED"),
            (cfsolve::Error::Challenged { status: cfsolve::StatusCode::SERVICE_UNAVAILABLE }, "CFSOLVE_CHALLENGED"),
            (cfsolve::Error::NotChallenged, "CFSOLVE_NOT_CHALLENGED"),
            (cfsolve::Error::Unsupported(private()), "CFSOLVE_UNSUPPORTED"),
            (cfsolve::Error::Sink(private()), "CFSOLVE_SINK"),
        ];
        for (error, expected) in cases {
            let result = solver_error(error, "solve");
            assert_eq!(result.code, expected);
            let encoded = serde_json::to_string(&result).unwrap();
            assert!(!encoded.contains("private") && !encoded.contains("proxy.test"));
            if expected == "CFSOLVE_BLOCKED" { assert_eq!(result.upstream_status, Some(403)); }
            if expected == "CFSOLVE_CHALLENGED" { assert_eq!(result.upstream_status, Some(503)); }
        }
    }

    #[test]
    fn preserves_the_rejected_payload_stage() {
        for (stage, expected) in [(cfsolve::Stage::Initial, "initial"),
            (cfsolve::Stage::Probes, "probes"), (cfsolve::Stage::Interaction, "interaction"),
            (cfsolve::Stage::Orchestrator, "orchestrator"), (cfsolve::Stage::Clearance, "clearance")] {
            let result = solver_error(cfsolve::Error::Rejected {
                stage, error: io::Error::other("private challenge payload").into(),
            }, "solve");
            assert_eq!(result.code, "CFSOLVE_REJECTED");
            assert_eq!(result.stage, expected);
            assert!(!serde_json::to_string(&result).unwrap().contains("private"));
        }
    }

    #[test]
    fn accepts_caller_selected_https_targets() {
        for raw in [
            "https://careers.cognizant.com/global-en/jobs",
            "https://careers.progressive.com/search/jobs.json",
            "https://www.ymca.org/get-involved/careers",
            "https://careers.hcahealthcare.com/jobs/123",
            "https://jobs.parexel.com/en/job/123",
            "https://other-employer.example:8443/jobs/123",
        ] {
            assert!(allowed(&Url::parse(raw).unwrap()), "{raw}");
        }
        for raw in [
            "http://careers.cognizant.com/",
            "https://user@careers.cognizant.com/",
            "https://user:password@other-employer.example/",
            "file:///etc/hosts",
        ] {
            assert!(!allowed(&Url::parse(raw).unwrap()), "{raw}");
        }
    }

    #[test]
    fn normal_widgets_and_error_pages_are_not_challenge_pages() {
        assert!(!challenged("<div class='cf-turnstile'>job form</div>"));
        assert!(!challenged("<h1>404: job not found</h1>"));
        assert!(challenged("<script>window._cf_chl_opt = {}</script>"));
    }

    #[test]
    fn recognizes_cloudflare_block_pages_without_challenge_options() {
        for html in [
            "<title>Attention Required! | Cloudflare</title><div id='cf-error-details'>Denied</div>",
            "<TITLE class='error'> Attention Required!\n|Cloudflare</TITLE><form id='challenge-form'></form>",
            "<title>Just a moment...</title><div class='cf-chl-widget'></div>",
        ] {
            assert!(challenged(html), "{html}");
        }
        assert!(!challenged(
            "<title>Cloud Engineer</title><div id='cf-error-details'>Attention Required! | Cloudflare experience</div>"
        ));
        assert!(!challenged(
            "<title>404: Job not found</title><div class='cf-turnstile'>Application form</div>"
        ));
    }

    #[test]
    fn proxy_credentials_are_encoded_as_url_components() {
        let value = Proxy {
            host: "proxy.test".into(),
            port: 8080,
            username: "user:name@host".into(),
            password: "p/ss#word".into(),
        }
        .url()
        .unwrap();
        let url = Url::parse(&value).unwrap();
        assert_eq!(url.host_str(), Some("proxy.test"));
        assert_eq!(url.username(), "user%3Aname%40host");
        assert_eq!(url.password(), Some("p%2Fss%23word"));
    }
}
