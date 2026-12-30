//! Process-wide shared HTTP client pool, redirect validation against the
//! security gate, and response error mapping for Git hosting provider
//! integrations (GitHub, GitLab, Bitbucket, Azure DevOps).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use once_cell::sync::Lazy;

use crate::error::{GitdudaError, Result};

/// Default User-Agent header sent on outbound provider HTTP requests when
/// a request does not override it.
pub const DEFAULT_PROVIDER_USER_AGENT: &str = "Gitduda/1.0";

/// Default timeout (in seconds) for outbound provider HTTP requests.
pub const DEFAULT_PROVIDER_TIMEOUT_SECS: u64 = 30;

const MAX_TRACKED_HOSTS: usize = 64;
const MAX_RATE_LIMIT_COOLDOWN: Duration = Duration::from_secs(3600);

#[derive(Default)]
struct HostRateLimitTracker {
    reset_at: Mutex<HashMap<String, Instant>>,
}

static HOST_COOLDOWNS: Lazy<HostRateLimitTracker> = Lazy::new(HostRateLimitTracker::default);

impl HostRateLimitTracker {
    fn note(&self, host: &str, reset_at: Instant, now: Instant) {
        if reset_at <= now {
            return;
        }
        let mut map = self.reset_at.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, &mut expiry| expiry > now);
        if let Some(existing) = map.get_mut(host) {
            if reset_at > *existing {
                *existing = reset_at;
            }
            return;
        }
        if map.len() >= MAX_TRACKED_HOSTS {
            if let Some(earliest) = map
                .iter()
                .min_by_key(|(_, &expiry)| expiry)
                .map(|(k, _)| k.clone())
            {
                map.remove(&earliest);
            }
        }
        map.insert(host.to_string(), reset_at);
    }

    fn cooldown(&self, host: &str, now: Instant) -> Option<Duration> {
        let map = self.reset_at.lock().unwrap_or_else(|e| e.into_inner());
        let expiry = *map.get(host)?;
        expiry.checked_duration_since(now).filter(|d| !d.is_zero())
    }
}

fn rate_limit_reset_at(
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
    now: Instant,
) -> Option<Instant> {
    if status != reqwest::StatusCode::TOO_MANY_REQUESTS && status != reqwest::StatusCode::FORBIDDEN
    {
        return None;
    }

    if let Some(secs) = headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        let wait = Duration::from_secs(secs).min(MAX_RATE_LIMIT_COOLDOWN);
        return Some(now + wait);
    }

    let remaining = headers
        .get("x-ratelimit-remaining")
        .or_else(|| headers.get("ratelimit-remaining"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim);

    if remaining == Some("0") {
        if let Some(reset_epoch) = headers
            .get("x-ratelimit-reset")
            .or_else(|| headers.get("ratelimit-reset"))
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok())
        {
            let now_epoch = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
            if reset_epoch > now_epoch {
                let wait =
                    Duration::from_secs(reset_epoch - now_epoch).min(MAX_RATE_LIMIT_COOLDOWN);
                return Some(now + wait);
            }
        }
    }

    None
}

fn note_rate_limit_for(tracker: &HostRateLimitTracker, response: &reqwest::Response, now: Instant) {
    if let Some(reset_at) = rate_limit_reset_at(response.status(), response.headers(), now) {
        if let Some(host) = response.url().host_str() {
            tracker.note(host, reset_at, now);
        }
    }
}

/// Record an active rate-limit cooldown for the response host when the
/// response indicates throttling (`429`/`403` with `Retry-After` or exhausted
/// rate-limit headers). Has no effect on `2xx` or non-throttled responses.
pub fn note_rate_limit(response: &reqwest::Response) {
    note_rate_limit_for(&HOST_COOLDOWNS, response, Instant::now());
}

fn ensure_not_rate_limited(tracker: &HostRateLimitTracker, url: &str, now: Instant) -> Result<()> {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return Ok(());
    };
    let Some(host) = parsed.host_str() else {
        return Ok(());
    };
    if let Some(left) = tracker.cooldown(host, now) {
        let secs = (left.as_secs() + u64::from(left.subsec_nanos() > 0)).max(1);
        return Err(GitdudaError::OperationFailed(format!(
            "{host} is rate limited (retry after {secs}s)"
        )));
    }
    Ok(())
}

/// Enforce offline mode and the remote host allowlist for an outbound URL.
pub fn ensure_url_allowed(url: &str) -> Result<()> {
    crate::services::security::guard_url(url)
}

/// A URL minus what must never reach a log or an error message:
/// credentials, query and fragment.
fn url_without_query(url: &reqwest::Url) -> String {
    let mut bare = url.clone();
    let _ = bare.set_username("");
    let _ = bare.set_password(None);
    bare.set_query(None);
    bare.set_fragment(None);
    bare.to_string()
}

fn check_redirect(previous: &reqwest::Url, next: &reqwest::Url) -> Result<()> {
    let safe_next = url_without_query(next);
    ensure_url_allowed(&safe_next)?;
    if previous.scheme() == "https" && next.scheme() != "https" {
        return Err(GitdudaError::NetworkBlocked(format!(
            "Redirect from \"{}\" to \"{}\" would downgrade https to http",
            url_without_query(previous),
            safe_next
        )));
    }
    Ok(())
}

fn guarded_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        let verdict = match attempt.previous().last() {
            Some(previous) => check_redirect(previous, attempt.url()),
            None => Ok(()),
        };
        match verdict {
            Err(refused) => {
                tracing::warn!(
                    from = %attempt.previous().last().map(url_without_query).unwrap_or_default(),
                    to = %url_without_query(attempt.url()),
                    "Refused redirect"
                );
                attempt.error(refused)
            }
            Ok(()) => reqwest::redirect::Policy::default().redirect(attempt),
        }
    })
}

fn shared_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .user_agent(DEFAULT_PROVIDER_USER_AGENT)
        .redirect(guarded_redirect_policy())
}

static SHARED_PROVIDER_CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
    shared_client_builder()
        .timeout(Duration::from_secs(DEFAULT_PROVIDER_TIMEOUT_SECS))
        .build()
        .expect("shared provider HTTP client")
});

/// Return a clone of the process-wide shared `reqwest::Client` configured with
/// `DEFAULT_PROVIDER_TIMEOUT_SECS`, `DEFAULT_PROVIDER_USER_AGENT`, and a
/// redirect policy that revalidates every hop against the security gate and
/// refuses `https -> http` downgrades.
pub fn shared_provider_client() -> reqwest::Client {
    SHARED_PROVIDER_CLIENT.clone()
}

static SHARED_STREAMING_CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
    shared_client_builder()
        .connect_timeout(Duration::from_secs(DEFAULT_PROVIDER_TIMEOUT_SECS))
        .build()
        .expect("shared streaming HTTP client")
});

/// Return a clone of the process-wide shared `reqwest::Client` for streaming
/// and long-lived requests: enforces a connect timeout of
/// `DEFAULT_PROVIDER_TIMEOUT_SECS`, `DEFAULT_PROVIDER_USER_AGENT`, and the
/// same guarded redirect policy, without a total request timeout.
pub fn shared_streaming_client() -> reqwest::Client {
    SHARED_STREAMING_CLIENT.clone()
}

/// Return a clone of the shared `reqwest::Client` configured with the standard
/// provider timeout (`DEFAULT_PROVIDER_TIMEOUT_SECS`), user agent
/// (`DEFAULT_PROVIDER_USER_AGENT`), and redirect policy that revalidates every
/// hop against the security gate and refuses `https -> http` downgrades.
///
/// The returned `Result` is infallible; client construction happens once in
/// the process-wide `Lazy` initializer.
pub fn build_provider_http_client() -> Result<reqwest::Client> {
    Ok(shared_provider_client())
}

/// Validate `url` against the security gate, fail fast if the host has an
/// active rate-limit cooldown, and return a clone of the shared provider HTTP
/// client (which also revalidates every redirect hop).
pub fn build_guarded_provider_http_client(url: &str) -> Result<reqwest::Client> {
    ensure_url_allowed(url)?;
    ensure_not_rate_limited(&HOST_COOLDOWNS, url, Instant::now())?;
    build_provider_http_client()
}

/// Build an HTTP `Basic <base64(username:password)>` `Authorization` header value.
pub fn basic_auth_header(username: &str, password: &str) -> String {
    let credentials = format!("{}:{}", username, password);
    format!("Basic {}", BASE64.encode(credentials.as_bytes()))
}

/// Build an HTTP `Bearer <token>` `Authorization` header value.
pub fn bearer_auth_header(token: &str) -> String {
    format!("Bearer {}", token)
}

/// Extract a human-readable rate-limit hint from standard provider response
/// headers (`retry-after`, `x-ratelimit-remaining` / `x-ratelimit-reset`,
/// `ratelimit-remaining` / `ratelimit-reset`) when the request was throttled.
pub fn extract_rate_limit_hint(
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
) -> Option<String> {
    if status != reqwest::StatusCode::TOO_MANY_REQUESTS && status != reqwest::StatusCode::FORBIDDEN
    {
        return None;
    }

    if let Some(retry_after) = headers.get("retry-after").and_then(|v| v.to_str().ok()) {
        let trimmed = retry_after.trim();
        if !trimmed.is_empty() {
            return Some(format!("rate limit exceeded (retry after {}s)", trimmed));
        }
    }

    let remaining = headers
        .get("x-ratelimit-remaining")
        .or_else(|| headers.get("ratelimit-remaining"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim);

    if remaining == Some("0") {
        if let Some(reset) = headers
            .get("x-ratelimit-reset")
            .or_else(|| headers.get("ratelimit-reset"))
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(format!("rate limit exhausted (resets at {})", reset));
        }
        return Some("rate limit exhausted".to_string());
    }

    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Some("rate limit exceeded".to_string());
    }

    None
}

/// Map a non-2xx provider API response status and body into the standard
/// `<Provider> API error <status>: <body>` error. When the response body is
/// empty and rate-limit headers indicate throttling, the rate-limit hint is
/// used as the detail message.
pub fn map_provider_api_error_with_headers(
    provider_label: &str,
    status: reqwest::StatusCode,
    headers: Option<&reqwest::header::HeaderMap>,
    body: &str,
) -> GitdudaError {
    if body.trim().is_empty() {
        if let Some(hdrs) = headers {
            if let Some(hint) = extract_rate_limit_hint(status, hdrs) {
                return GitdudaError::OperationFailed(format!(
                    "{} API error {}: {}",
                    provider_label, status, hint
                ));
            }
        }
    }
    GitdudaError::OperationFailed(format!("{} API error {}: {}", provider_label, status, body))
}

/// Map a non-2xx provider API response status and body into
/// `GitdudaError::OperationFailed("<Provider> API error <status>: <body>")`.
pub fn map_provider_api_error(
    provider_label: &str,
    status: reqwest::StatusCode,
    body: &str,
) -> GitdudaError {
    map_provider_api_error_with_headers(provider_label, status, None, body)
}

/// Map a failed repository/project listing response into `AuthenticationRequired`
/// on 401 (and optionally 203 Non-Authoritative Information for Azure DevOps
/// sign-in redirects) or a standard provider API error otherwise.
pub fn map_repository_list_api_error(
    provider_label: &str,
    status: reqwest::StatusCode,
    body: &str,
    treat_203_as_auth_required: bool,
) -> GitdudaError {
    if status == reqwest::StatusCode::UNAUTHORIZED
        || (treat_203_as_auth_required
            && status == reqwest::StatusCode::NON_AUTHORITATIVE_INFORMATION)
    {
        return GitdudaError::AuthenticationRequired;
    }
    map_provider_api_error(provider_label, status, body)
}

/// Ensure a provider HTTP response has a 2xx status, or consume the body and
/// return the formatted `<Provider> API error <status>: <body>` error.
pub async fn check_provider_response(
    response: reqwest::Response,
    provider_label: &str,
) -> Result<reqwest::Response> {
    if response.status().is_success() {
        return Ok(response);
    }
    note_rate_limit(&response);
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.text().await.unwrap_or_default();
    Err(map_provider_api_error_with_headers(
        provider_label,
        status,
        Some(&headers),
        &body,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::security::test_support::{self, no_policy};
    use reqwest::header::{HeaderMap, HeaderValue};

    #[test]
    fn test_constants() {
        assert_eq!(DEFAULT_PROVIDER_USER_AGENT, "Gitduda/1.0");
        assert_eq!(DEFAULT_PROVIDER_TIMEOUT_SECS, 30);
    }

    #[test]
    fn test_build_provider_http_client_succeeds() {
        let client = build_provider_http_client();
        assert!(client.is_ok());
    }

    #[test]
    fn test_ensure_url_allowed_respects_security_policy() {
        {
            let _guard = no_policy();
            assert!(ensure_url_allowed("https://api.github.com").is_ok());
        }
        {
            let _guard = test_support::offline();
            let err = ensure_url_allowed("https://api.github.com")
                .expect_err("offline mode must block outbound URLs");
            assert!(matches!(err, GitdudaError::NetworkBlocked(_)));
        }
        {
            let _guard = test_support::allowlist(&["gitlab.example.com"]);
            assert!(ensure_url_allowed("https://gitlab.example.com/api/v4/user").is_ok());
            let blocked = ensure_url_allowed("https://api.github.com")
                .expect_err("non-allowlisted host must be blocked");
            assert!(matches!(blocked, GitdudaError::NetworkBlocked(_)));
        }
    }

    #[test]
    fn test_build_guarded_provider_http_client_blocks_when_offline() {
        let _guard = test_support::offline();
        let err = build_guarded_provider_http_client("https://api.bitbucket.org/2.0")
            .expect_err("offline mode must block guarded client creation");
        assert!(matches!(err, GitdudaError::NetworkBlocked(_)));
    }

    #[test]
    fn test_auth_header_builders() {
        assert_eq!(bearer_auth_header("tok_123"), "Bearer tok_123");
        assert_eq!(
            basic_auth_header("alice", "secret"),
            "Basic YWxpY2U6c2VjcmV0"
        );
        assert_eq!(basic_auth_header("", "pat_token"), "Basic OnBhdF90b2tlbg==");
    }

    #[test]
    fn test_extract_rate_limit_hint() {
        let mut headers = HeaderMap::new();
        headers.insert("retry-after", HeaderValue::from_static("45"));
        assert_eq!(
            extract_rate_limit_hint(reqwest::StatusCode::TOO_MANY_REQUESTS, &headers).as_deref(),
            Some("rate limit exceeded (retry after 45s)")
        );

        let mut gh_headers = HeaderMap::new();
        gh_headers.insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
        gh_headers.insert("x-ratelimit-reset", HeaderValue::from_static("1700000000"));
        assert_eq!(
            extract_rate_limit_hint(reqwest::StatusCode::FORBIDDEN, &gh_headers).as_deref(),
            Some("rate limit exhausted (resets at 1700000000)")
        );

        let empty_headers = HeaderMap::new();
        assert_eq!(
            extract_rate_limit_hint(reqwest::StatusCode::BAD_REQUEST, &empty_headers),
            None
        );
    }

    #[test]
    fn test_map_provider_api_error_preserves_format_and_uses_rate_limit_fallback() {
        let err = map_provider_api_error("GitHub", reqwest::StatusCode::NOT_FOUND, "Not Found");
        assert_eq!(
            err.to_string(),
            "Operation failed: GitHub API error 404 Not Found: Not Found"
        );

        let mut headers = HeaderMap::new();
        headers.insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
        let throttled = map_provider_api_error_with_headers(
            "GitHub",
            reqwest::StatusCode::FORBIDDEN,
            Some(&headers),
            "",
        );
        assert!(throttled.to_string().contains("rate limit exhausted"));
    }

    #[test]
    fn test_map_repository_list_api_error() {
        let gh_unauth = map_repository_list_api_error(
            "GitHub",
            reqwest::StatusCode::UNAUTHORIZED,
            "Bad credentials",
            false,
        );
        assert!(matches!(gh_unauth, GitdudaError::AuthenticationRequired));

        let gh_203 = map_repository_list_api_error(
            "GitHub",
            reqwest::StatusCode::NON_AUTHORITATIVE_INFORMATION,
            "body",
            false,
        );
        assert!(matches!(gh_203, GitdudaError::OperationFailed(_)));

        let ado_203 = map_repository_list_api_error(
            "Azure DevOps",
            reqwest::StatusCode::NON_AUTHORITATIVE_INFORMATION,
            "<html>sign in</html>",
            true,
        );
        assert!(matches!(ado_203, GitdudaError::AuthenticationRequired));
    }

    #[test]
    fn check_redirect_allows_a_hop_to_the_same_allowed_host() {
        let _guard = test_support::allowlist(&["api.github.com"]);
        let from = reqwest::Url::parse("https://api.github.com/a").unwrap();
        let to = reqwest::Url::parse("https://api.github.com/b").unwrap();
        assert!(check_redirect(&from, &to).is_ok());
    }

    #[test]
    fn check_redirect_refuses_a_hop_outside_the_allowlist() {
        let _guard = test_support::allowlist(&["api.github.com"]);
        let from = reqwest::Url::parse("https://api.github.com/a").unwrap();
        let to = reqwest::Url::parse("https://uploads.github.com.evil.test/x").unwrap();
        let err =
            check_redirect(&from, &to).expect_err("redirect outside allowlist must be refused");
        assert!(matches!(err, GitdudaError::NetworkBlocked(_)));
        assert!(
            err.to_string().contains("not in your allowlist"),
            "unexpected error: {err:?}"
        );
    }

    #[test]
    fn check_redirect_refuses_any_hop_while_offline() {
        let _guard = test_support::offline();
        let from = reqwest::Url::parse("https://api.github.com/a").unwrap();
        let to = reqwest::Url::parse("https://api.github.com/b").unwrap();
        let err = check_redirect(&from, &to).expect_err("redirect while offline must be refused");
        assert!(matches!(err, GitdudaError::NetworkBlocked(_)));
    }

    #[test]
    fn check_redirect_refuses_https_to_http_downgrade() {
        let _guard = no_policy();
        let https_url = reqwest::Url::parse("https://gitlab.example.com/a").unwrap();
        let http_url = reqwest::Url::parse("http://gitlab.example.com/a").unwrap();
        let err = check_redirect(&https_url, &http_url)
            .expect_err("https -> http downgrade must be refused");
        assert!(matches!(err, GitdudaError::NetworkBlocked(_)));
        assert!(
            err.to_string().contains("downgrade"),
            "unexpected error: {err:?}"
        );
        assert!(check_redirect(&http_url, &https_url).is_ok());
    }

    #[test]
    fn check_redirect_refuses_a_loopback_hop_without_an_explicit_entry() {
        let from = reqwest::Url::parse("http://127.0.0.1:1/a").unwrap();
        let to = reqwest::Url::parse("http://localhost:2/b").unwrap();
        {
            let _guard = test_support::offline();
            let err =
                check_redirect(&from, &to).expect_err("offline mode must block loopback redirect");
            assert!(matches!(err, GitdudaError::NetworkBlocked(_)));
        }
        {
            let _guard = test_support::allowlist(&["api.github.com"]);
            let err = check_redirect(&from, &to)
                .expect_err("allowlist without localhost must block loopback redirect");
            assert!(matches!(err, GitdudaError::NetworkBlocked(_)));
        }
        {
            let _guard = test_support::allowlist(&["localhost"]);
            assert!(check_redirect(&from, &to).is_ok());
        }
    }

    fn spawn_responder<F>(
        hits: usize,
        respond: F,
    ) -> (reqwest::Url, std::thread::JoinHandle<Vec<String>>)
    where
        F: Fn(&reqwest::Url) -> String + Send + 'static,
    {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback responder");
        let addr = listener.local_addr().expect("responder local addr");
        let base_url = reqwest::Url::parse(&format!("http://{}", addr)).expect("responder url");
        listener
            .set_nonblocking(true)
            .expect("set listener nonblocking");

        let thread_url = base_url.clone();
        let handle = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut received = Vec::with_capacity(hits);

            while received.len() < hits && Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let remaining = deadline.saturating_duration_since(Instant::now());
                        if remaining.is_zero() {
                            break;
                        }
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(remaining));
                        let _ = stream.set_write_timeout(Some(remaining));

                        let mut buf = Vec::new();
                        let mut chunk = [0u8; 1024];
                        while Instant::now() < deadline {
                            match stream.read(&mut chunk) {
                                Ok(0) => break,
                                Ok(n) => {
                                    buf.extend_from_slice(&chunk[..n]);
                                    if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                                        break;
                                    }
                                }
                                Err(err)
                                    if err.kind() == std::io::ErrorKind::WouldBlock
                                        || err.kind() == std::io::ErrorKind::TimedOut =>
                                {
                                    break;
                                }
                                Err(_) => break,
                            }
                        }

                        let header_text = String::from_utf8_lossy(&buf).into_owned();
                        received.push(header_text);

                        let response = respond(&thread_url);
                        let _ = stream.write_all(response.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(3));
                    }
                    Err(_) => break,
                }
            }

            received
        });

        (base_url, handle)
    }

    #[tokio::test]
    async fn shared_policy_follows_a_hop_to_another_origin_without_the_authorization_header() {
        let _guard = no_policy();
        let (url_b, handle_b) = spawn_responder(1, |_| {
            "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
        });
        let location_b = url_b.to_string();
        let (url_a, handle_a) = spawn_responder(1, move |_| {
            format!(
                "HTTP/1.1 302 Found\r\nLocation: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                location_b
            )
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(guarded_redirect_policy())
            .build()
            .expect("test client");
        let response = tokio::time::timeout(
            Duration::from_secs(10),
            client.get(url_a).bearer_auth("secret-token").send(),
        )
        .await
        .expect("request timed out")
        .expect("redirect to second origin should succeed");
        assert_eq!(response.status(), reqwest::StatusCode::OK);

        let hits_a = handle_a.join().expect("responder A thread");
        let hits_b = handle_b.join().expect("responder B thread");
        assert_eq!(hits_a.len(), 1);
        assert_eq!(hits_b.len(), 1);
        assert!(
            hits_a[0]
                .to_ascii_lowercase()
                .contains("authorization: bearer secret-token"),
            "first origin must receive Authorization header, got: {}",
            hits_a[0]
        );
        assert!(
            !hits_b[0].to_ascii_lowercase().contains("authorization:"),
            "second origin must not receive Authorization header, got: {}",
            hits_b[0]
        );
    }

    #[tokio::test]
    async fn shared_policy_refuses_a_hop_the_allowlist_does_not_cover() {
        let _guard = test_support::allowlist(&["127.0.0.1"]);
        let (url_a, handle_a) = spawn_responder(1, |_| {
            "HTTP/1.1 302 Found\r\nLocation: http://redirect-target.invalid/x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_string()
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(guarded_redirect_policy())
            .build()
            .expect("test client");
        let err = tokio::time::timeout(Duration::from_secs(10), client.get(url_a).send())
            .await
            .expect("request timed out")
            .expect_err("redirect outside allowlist must fail");

        let hits_a = handle_a.join().expect("responder A thread");
        assert_eq!(hits_a.len(), 1);

        let err_text = err.to_string();
        assert!(
            err_text.contains("error following redirect"),
            "unexpected error display: {err_text}"
        );
        let source_text = std::error::Error::source(&err)
            .expect("redirect error must carry policy cause")
            .to_string();
        assert!(
            source_text.contains("redirect-target.invalid")
                && source_text.contains("not in your allowlist"),
            "unexpected error source: {source_text}"
        );
    }

    #[tokio::test]
    async fn shared_policy_stops_a_redirect_loop() {
        let _guard = no_policy();
        let (url, handle) = spawn_responder(11, |self_url| {
            format!(
                "HTTP/1.1 302 Found\r\nLocation: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                self_url
            )
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(guarded_redirect_policy())
            .build()
            .expect("test client");
        let err = tokio::time::timeout(Duration::from_secs(10), client.get(url).send())
            .await
            .expect("request timed out")
            .expect_err("redirect loop must stop at default limit");

        let hits = handle.join().expect("responder thread");
        assert_eq!(hits.len(), 11);

        let source_text = std::error::Error::source(&err)
            .expect("redirect loop error must carry cause")
            .to_string();
        assert!(
            source_text.contains("too many redirects"),
            "unexpected error source: {source_text}"
        );
    }

    #[test]
    fn rate_limit_reset_at_reads_retry_after_seconds() {
        let now = Instant::now();

        let mut headers_429 = HeaderMap::new();
        headers_429.insert("retry-after", HeaderValue::from_static("45"));
        assert_eq!(
            rate_limit_reset_at(reqwest::StatusCode::TOO_MANY_REQUESTS, &headers_429, now),
            Some(now + Duration::from_secs(45))
        );

        let mut headers_403 = HeaderMap::new();
        headers_403.insert("retry-after", HeaderValue::from_static("30"));
        assert_eq!(
            rate_limit_reset_at(reqwest::StatusCode::FORBIDDEN, &headers_403, now),
            Some(now + Duration::from_secs(30))
        );
    }

    #[test]
    fn rate_limit_reset_at_reads_github_remaining_and_reset() {
        let now = Instant::now();
        let now_epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time after epoch")
            .as_secs();

        let mut headers = HeaderMap::new();
        headers.insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
        headers.insert(
            "x-ratelimit-reset",
            HeaderValue::from_str(&(now_epoch + 120).to_string()).unwrap(),
        );

        let reset = rate_limit_reset_at(reqwest::StatusCode::FORBIDDEN, &headers, now)
            .expect("exhausted rate limit should return reset instant");
        let expected = now + Duration::from_secs(120);
        let diff = if reset >= expected {
            reset.duration_since(expected)
        } else {
            expected.duration_since(reset)
        };
        assert!(
            diff <= Duration::from_secs(2),
            "expected reset within 2s of now + 120s, diff was {diff:?}"
        );
    }

    #[test]
    fn rate_limit_reset_at_ignores_responses_without_a_reset() {
        let now = Instant::now();
        let empty = HeaderMap::new();
        assert_eq!(
            rate_limit_reset_at(reqwest::StatusCode::FORBIDDEN, &empty, now),
            None
        );

        let mut retry_headers = HeaderMap::new();
        retry_headers.insert("retry-after", HeaderValue::from_static("45"));
        assert_eq!(
            rate_limit_reset_at(reqwest::StatusCode::BAD_REQUEST, &retry_headers, now),
            None
        );

        let mut http_date = HeaderMap::new();
        http_date.insert(
            "retry-after",
            HeaderValue::from_static("Wed, 21 Oct 2015 07:28:00 GMT"),
        );
        assert_eq!(
            rate_limit_reset_at(reqwest::StatusCode::TOO_MANY_REQUESTS, &http_date, now),
            None
        );

        let mut huge = HeaderMap::new();
        huge.insert("retry-after", HeaderValue::from_static("99999999"));
        assert_eq!(
            rate_limit_reset_at(reqwest::StatusCode::TOO_MANY_REQUESTS, &huge, now),
            Some(now + Duration::from_secs(3600))
        );
    }

    #[test]
    fn tracker_cooldown_lasts_until_the_reset_instant() {
        let tracker = HostRateLimitTracker::default();
        let now = Instant::now();
        tracker.note("api.github.com", now + Duration::from_secs(60), now);

        assert_eq!(
            tracker.cooldown("api.github.com", now),
            Some(Duration::from_secs(60))
        );
        assert_eq!(
            tracker.cooldown("api.github.com", now + Duration::from_secs(61)),
            None
        );
        assert_eq!(tracker.cooldown("gitlab.example.com", now), None);
    }

    #[test]
    fn tracker_never_shortens_an_active_cooldown() {
        let tracker = HostRateLimitTracker::default();
        let now = Instant::now();
        tracker.note("api.github.com", now + Duration::from_secs(60), now);
        tracker.note("api.github.com", now + Duration::from_secs(10), now);
        assert_eq!(
            tracker.cooldown("api.github.com", now),
            Some(Duration::from_secs(60))
        );

        tracker.note("api.github.com", now + Duration::from_secs(120), now);
        assert_eq!(
            tracker.cooldown("api.github.com", now),
            Some(Duration::from_secs(120))
        );
    }

    #[test]
    fn tracker_evicts_only_a_new_host_when_full() {
        let tracker = HostRateLimitTracker::default();
        let now = Instant::now();

        for i in 0..MAX_TRACKED_HOSTS {
            let host = format!("host-{i}.example.test");
            let wait = Duration::from_secs(((i + 1) * 10) as u64);
            tracker.note(&host, now + wait, now);
        }
        assert_eq!(tracker.reset_at.lock().unwrap().len(), MAX_TRACKED_HOSTS);

        // Updating an existing host must not evict any other active host.
        tracker.note("host-1.example.test", now + Duration::from_secs(1000), now);
        assert_eq!(tracker.reset_at.lock().unwrap().len(), MAX_TRACKED_HOSTS);
        assert!(tracker.cooldown("host-0.example.test", now).is_some());

        // Inserting a new host when full evicts the entry with the earliest reset_at.
        tracker.note("host-new.example.test", now + Duration::from_secs(500), now);
        assert_eq!(tracker.reset_at.lock().unwrap().len(), MAX_TRACKED_HOSTS);
        assert!(tracker.cooldown("host-0.example.test", now).is_none());
        assert!(tracker.cooldown("host-new.example.test", now).is_some());

        // After advancing past expiration, recording a new host prunes expired entries.
        let later = now + Duration::from_secs(700);
        tracker.note(
            "host-after.example.test",
            later + Duration::from_secs(60),
            later,
        );
        assert_eq!(tracker.reset_at.lock().unwrap().len(), 2);
        assert!(tracker.cooldown("host-1.example.test", later).is_some());
        assert!(tracker.cooldown("host-after.example.test", later).is_some());
    }

    #[test]
    fn ensure_not_rate_limited_fails_fast_during_the_cooldown() {
        let tracker = HostRateLimitTracker::default();
        let now = Instant::now();
        tracker.note("api.github.com", now + Duration::from_secs(45), now);

        let err = ensure_not_rate_limited(&tracker, "https://api.github.com/user/repos", now)
            .expect_err("host in cooldown must fail fast");
        assert!(matches!(err, GitdudaError::OperationFailed(_)));
        assert!(
            err.to_string()
                .contains("api.github.com is rate limited (retry after 45s)"),
            "unexpected error: {err:?}"
        );

        assert!(ensure_not_rate_limited(
            &tracker,
            "https://api.github.com/user/repos",
            now + Duration::from_secs(46)
        )
        .is_ok());
        assert!(
            ensure_not_rate_limited(&tracker, "https://gitlab.example.com/api/v4", now).is_ok()
        );
        assert!(ensure_not_rate_limited(&tracker, "not a valid url", now).is_ok());

        let subsecond_now = now + Duration::from_secs(45) - Duration::from_millis(200);
        let subsecond_err =
            ensure_not_rate_limited(&tracker, "https://api.github.com/user/repos", subsecond_now)
                .expect_err("subsecond remainder must still fail fast");
        assert!(
            subsecond_err
                .to_string()
                .contains("api.github.com is rate limited (retry after 1s)"),
            "unexpected error: {subsecond_err:?}"
        );
    }

    #[tokio::test]
    async fn a_real_429_response_puts_its_host_in_cooldown() {
        let (url, handle) = spawn_responder(1, |_| {
            "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 120\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_string()
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("test client");
        let response = tokio::time::timeout(Duration::from_secs(10), client.get(url).send())
            .await
            .expect("request timed out")
            .expect("429 response should be received");
        assert_eq!(response.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);

        let hits = handle.join().expect("responder thread");
        assert_eq!(hits.len(), 1);

        let tracker = HostRateLimitTracker::default();
        let now = Instant::now();
        note_rate_limit_for(&tracker, &response, now);

        let err = ensure_not_rate_limited(&tracker, response.url().as_str(), now)
            .expect_err("host must be in cooldown after 429 with Retry-After");
        assert!(matches!(err, GitdudaError::OperationFailed(_)));
        assert!(
            err.to_string()
                .contains("127.0.0.1 is rate limited (retry after 120s)"),
            "unexpected error: {err:?}"
        );
    }
}
