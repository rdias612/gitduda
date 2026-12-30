//! Process-wide shared HTTP client pool, redirect validation against the
//! security gate, and response error mapping for Git hosting provider
//! integrations (GitHub, GitLab, Bitbucket, Azure DevOps).

use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use once_cell::sync::Lazy;

use crate::error::{GitdudaError, Result};

/// Default User-Agent header sent on outbound provider HTTP requests when
/// a request does not override it.
pub const DEFAULT_PROVIDER_USER_AGENT: &str = "Gitduda/1.0";

/// Default timeout (in seconds) for outbound provider HTTP requests.
pub const DEFAULT_PROVIDER_TIMEOUT_SECS: u64 = 30;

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

/// Validate `url` against the security gate and return a clone of the shared
/// provider HTTP client (which also revalidates every redirect hop).
pub fn build_guarded_provider_http_client(url: &str) -> Result<reqwest::Client> {
    ensure_url_allowed(url)?;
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
        use std::time::Instant;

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
}
