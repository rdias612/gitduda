//! Unified secret detection and redaction service.
//!
//! Provides two `OnceLock`-compiled rule profiles:
//! - [`RedactionProfile::CliLog`]: broad redaction for CLI command lines and output logs.
//! - [`RedactionProfile::CodeDiff`]: high-precision detection/redaction for source diffs and AI
//!   prompts, avoiding false positives on identifiers, function calls, emails, and userless URLs.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::OnceLock;

use regex::Regex;

const REDACTED_MARKER: &str = "[REDACTED:";

/// Rule profile controlling precision vs. recall of secret detection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RedactionProfile {
    /// Broad rules mirroring CLI command/output redaction.
    CliLog,
    /// High-precision rules suitable for source code diffs and AI prompts.
    CodeDiff,
}

/// Category of detected secret.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SecretKind {
    UrlCredentials,
    AwsAccessKey,
    GithubToken,
    GitlabToken,
    SlackToken,
    ApiKey,
    GoogleApiKey,
    PrivateKey,
    Jwt,
    BearerToken,
    HardcodedPassword,
    NamedSecret,
}

impl SecretKind {
    /// Short, stable tag used in `[REDACTED:<TAG>#N]` placeholders and summaries.
    pub fn as_tag(&self) -> &'static str {
        match self {
            Self::UrlCredentials => "URL_CREDENTIALS",
            Self::AwsAccessKey => "AWS_KEY",
            Self::GithubToken => "GITHUB_TOKEN",
            Self::GitlabToken => "GITLAB_TOKEN",
            Self::SlackToken => "SLACK_TOKEN",
            Self::ApiKey => "API_KEY",
            Self::GoogleApiKey => "GOOGLE_API_KEY",
            Self::PrivateKey => "PRIVATE_KEY",
            Self::Jwt => "JWT",
            Self::BearerToken => "BEARER_TOKEN",
            Self::HardcodedPassword => "PASSWORD",
            Self::NamedSecret => "TOKEN",
        }
    }
}

/// Metadata for a single redacted secret occurrence. Never stores the raw secret value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretFinding {
    pub kind: SecretKind,
    /// 1-based line number within the scanned buffer when the rule matched.
    pub line: usize,
    /// Start byte offset within the buffer at the time the rule matched.
    pub byte_start: usize,
    /// End byte offset within the buffer at the time the rule matched.
    pub byte_end: usize,
    pub placeholder: String,
}

/// Output of [`scan_and_redact`] or [`scan_and_redact_pair`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedactionReport {
    pub redacted: String,
    pub findings: Vec<SecretFinding>,
    pub count: usize,
}

impl RedactionReport {
    /// Returns `true` when no secrets were detected.
    pub fn is_clean(&self) -> bool {
        self.count == 0
    }

    /// Returns a deterministic summary of finding counts grouped by [`SecretKind`] tag.
    /// Contains only category tags and counts, never secret values.
    pub fn summary_by_kind(&self) -> String {
        let mut counts: BTreeMap<&'static str, usize> = BTreeMap::new();
        for finding in &self.findings {
            *counts.entry(finding.kind.as_tag()).or_insert(0) += 1;
        }
        counts
            .into_iter()
            .map(|(tag, n)| format!("{tag}={n}"))
            .collect::<Vec<_>>()
            .join(", ")
    }
}

/// Secret finding located in an added (`+`) line of a unified git diff.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffSecretMatch {
    pub file_path: String,
    pub line: Option<u32>,
    pub kind: SecretKind,
}

struct RedactionRule {
    regex: Regex,
    kind: SecretKind,
    /// Capture group holding only the secret value to replace; `None` replaces the entire match.
    secret_group: Option<usize>,
    /// Legacy replacement template used exclusively by [`redact_cli_log_cow`].
    cli_replacement: &'static str,
}

fn compile_rule(
    pattern: &str,
    kind: SecretKind,
    secret_group: Option<usize>,
    cli_replacement: &'static str,
) -> RedactionRule {
    RedactionRule {
        regex: Regex::new(pattern).expect("valid secret redaction regex"),
        kind,
        secret_group,
        cli_replacement,
    }
}

fn cli_log_rules() -> &'static [RedactionRule] {
    static RULES: OnceLock<Vec<RedactionRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            // Credentials embedded in a URL: https://user:token@host, ssh://user@host.
            compile_rule(
                r"(?i)\b([a-z][a-z0-9+.\-]*://)([^/\s@]+)(@)",
                SecretKind::UrlCredentials,
                Some(2),
                "${1}***@",
            ),
            // Provider tokens, by their documented prefixes.
            compile_rule(
                r"\bgh[pousr]_[A-Za-z0-9]{16,}",
                SecretKind::GithubToken,
                None,
                "***",
            ),
            compile_rule(
                r"\bgithub_pat_[A-Za-z0-9_]{20,}",
                SecretKind::GithubToken,
                None,
                "***",
            ),
            compile_rule(
                r"\bglpat-[A-Za-z0-9_\-]{16,}",
                SecretKind::GitlabToken,
                None,
                "***",
            ),
            compile_rule(
                r"\bxox[abprs]-[A-Za-z0-9\-]{10,}",
                SecretKind::SlackToken,
                None,
                "***",
            ),
            compile_rule(
                r"\bsk-[A-Za-z0-9_\-]{16,}",
                SecretKind::ApiKey,
                None,
                "***",
            ),
            compile_rule(
                r"\bAKIA[0-9A-Z]{16}\b",
                SecretKind::AwsAccessKey,
                None,
                "***",
            ),
            // JSON Web Tokens (three base64url segments).
            compile_rule(
                r"\bey[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}",
                SecretKind::Jwt,
                None,
                "***",
            ),
            // `Bearer <token>` — BEFORE the named-secret rule below so `Bearer` is not
            // consumed as `Authorization`'s value while leaving the token exposed.
            compile_rule(
                r"(?i)\b(bearer\s+)([A-Za-z0-9._\-+/=]{6,})",
                SecretKind::BearerToken,
                Some(2),
                "Bearer ***",
            ),
            // Anything explicitly named as a secret, whatever its shape.
            compile_rule(
                r"(?i)\b(password|passwd|token|access[_\-]?token|api[_\-]?key|secret|authorization)(\s*[=:]\s*|\s+)(\S+)",
                SecretKind::NamedSecret,
                Some(3),
                "${1}=***",
            ),
        ]
    })
}

fn code_diff_rules() -> &'static [RedactionRule] {
    static RULES: OnceLock<Vec<RedactionRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            // Complete multi-line PEM private key block.
            compile_rule(
                r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
                SecretKind::PrivateKey,
                None,
                "***",
            ),
            // Truncated PEM private key fallback consuming contiguous base64 body lines
            // (allowing optional `+` diff prefix).
            compile_rule(
                r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:\r?\n\+?[A-Za-z0-9+/= \t]{4,})*",
                SecretKind::PrivateKey,
                None,
                "***",
            ),
            // URL with explicit `user:pass@` BEFORE token prefixes so embedded tokens
            // are redacted once as URL credentials.
            compile_rule(
                r#"(?i)\b([a-z][a-z0-9+.\-]*://)([^/\s@'"]+:[^/\s@'"]+)(@)"#,
                SecretKind::UrlCredentials,
                Some(2),
                "${1}***@",
            ),
            // High-confidence token and key prefixes.
            compile_rule(
                r"\bAKIA[0-9A-Z]{16}\b",
                SecretKind::AwsAccessKey,
                None,
                "***",
            ),
            compile_rule(
                r"\bgh[pousr]_[A-Za-z0-9]{16,}",
                SecretKind::GithubToken,
                None,
                "***",
            ),
            compile_rule(
                r"\bgithub_pat_[A-Za-z0-9_]{20,}",
                SecretKind::GithubToken,
                None,
                "***",
            ),
            compile_rule(
                r"\bglpat-[A-Za-z0-9_\-]{16,}",
                SecretKind::GitlabToken,
                None,
                "***",
            ),
            compile_rule(
                r"\bxox[abprs]-[A-Za-z0-9\-]{10,}",
                SecretKind::SlackToken,
                None,
                "***",
            ),
            compile_rule(
                r"\bsk-[A-Za-z0-9_\-]{16,}",
                SecretKind::ApiKey,
                None,
                "***",
            ),
            compile_rule(
                r"\bAIza[A-Za-z0-9_\-]{20,}",
                SecretKind::GoogleApiKey,
                None,
                "***",
            ),
            // JSON Web Tokens.
            compile_rule(
                r"\bey[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}",
                SecretKind::Jwt,
                None,
                "***",
            ),
            // `Bearer <token>` BEFORE generic named-secret rules.
            compile_rule(
                r"(?i)\b(bearer\s+)([A-Za-z0-9._\-+/=]{12,})",
                SecretKind::BearerToken,
                Some(2),
                "Bearer ***",
            ),
            // Quoted secret literals (avoids matching identifiers or function calls).
            compile_rule(
                r#"(?i)\b((?:password|passwd|pwd)\s*[:=]\s*['"])([^'"]{4,})(['"])"#,
                SecretKind::HardcodedPassword,
                Some(2),
                "***",
            ),
            compile_rule(
                r#"(?i)\b((?:api[_-]?key|apikey|secret[_-]?key|client[_-]?secret)\s*[:=]\s*['"])([A-Za-z0-9_\-]{16,})(['"])"#,
                SecretKind::ApiKey,
                Some(2),
                "***",
            ),
            compile_rule(
                r#"(?i)\b((?:token|access[_-]?token|auth[_-]?token)\s*[:=]\s*['"])([A-Za-z0-9_\-.]{20,})(['"])"#,
                SecretKind::NamedSecret,
                Some(2),
                "***",
            ),
            // Complementary end-of-line unquoted assignments (.env, YAML, .properties, shell).
            compile_rule(
                r"(?m)(?i)(?:^|[\s_+])((?:password|passwd|pwd|api[_-]?key|apikey|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token)\s*[:=]\s*)([A-Za-z0-9_!@#%^&*\-+=~]{12,})\s*$",
                SecretKind::NamedSecret,
                Some(2),
                "***",
            ),
        ]
    })
}

fn rules_for(profile: RedactionProfile) -> &'static [RedactionRule] {
    match profile {
        RedactionProfile::CliLog => cli_log_rules(),
        RedactionProfile::CodeDiff => code_diff_rules(),
    }
}

fn hunk_header_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@").expect("valid hunk header regex")
    })
}

fn apply_profile(
    input: &str,
    profile: RedactionProfile,
    next_id: &mut usize,
    findings: &mut Vec<SecretFinding>,
) -> String {
    let mut current = Cow::Borrowed(input);
    for rule in rules_for(profile) {
        let mut out: Option<String> = None;
        let mut last_pos = 0usize;
        let mut line = 1usize;
        let mut line_scan_pos = 0usize;

        for caps in rule.regex.captures_iter(&current) {
            let Some(whole) = caps.get(0) else {
                continue;
            };
            let (s_start, s_end) = match rule.secret_group {
                Some(group) => {
                    let Some(secret_match) = caps.get(group) else {
                        continue;
                    };
                    (secret_match.start(), secret_match.end())
                }
                None => (whole.start(), whole.end()),
            };

            // Idempotency guard: never re-redact an existing `[REDACTED:...]` placeholder.
            if current[s_start..s_end].contains(REDACTED_MARKER) {
                continue;
            }

            line += current[line_scan_pos..s_start]
                .bytes()
                .filter(|&b| b == b'\n')
                .count();
            line_scan_pos = s_start;

            *next_id += 1;
            let placeholder = format!("[REDACTED:{}#{}]", rule.kind.as_tag(), *next_id);

            let buf = out.get_or_insert_with(|| String::with_capacity(current.len()));
            buf.push_str(&current[last_pos..s_start]);
            buf.push_str(&placeholder);
            last_pos = s_end;

            findings.push(SecretFinding {
                kind: rule.kind,
                line,
                byte_start: s_start,
                byte_end: s_end,
                placeholder,
            });
        }

        if let Some(mut buf) = out {
            buf.push_str(&current[last_pos..]);
            current = Cow::Owned(buf);
        }
    }

    current.into_owned()
}

/// Scan `input` with `profile` and replace detected secrets with deterministic
/// `[REDACTED:<KIND>#N]` placeholders.
pub fn scan_and_redact(input: &str, profile: RedactionProfile) -> RedactionReport {
    let mut next_id = 0usize;
    let mut findings = Vec::new();
    let redacted = apply_profile(input, profile, &mut next_id, &mut findings);
    let count = findings.len();
    RedactionReport {
        redacted,
        findings,
        count,
    }
}

/// Scan a `(system, user)` prompt pair while maintaining continuous `#N` placeholder numbering
/// across both strings.
///
/// The returned `RedactionReport.redacted` is left empty because callers consume the returned
/// `(redacted_system, redacted_user)` tuple directly.
pub fn scan_and_redact_pair(
    system: &str,
    user: &str,
    profile: RedactionProfile,
) -> (String, String, RedactionReport) {
    let mut next_id = 0usize;
    let mut findings = Vec::new();
    let redacted_system = apply_profile(system, profile, &mut next_id, &mut findings);
    let redacted_user = apply_profile(user, profile, &mut next_id, &mut findings);
    let count = findings.len();
    (
        redacted_system,
        redacted_user,
        RedactionReport {
            redacted: String::new(),
            findings,
            count,
        },
    )
}

/// Redact CLI command lines or output logs using the `CliLog` profile and `***` placeholders.
///
/// Returns [`Cow::Borrowed`] with zero allocation when no pattern matches.
pub fn redact_cli_log_cow(input: &str) -> Cow<'_, str> {
    let mut out = Cow::Borrowed(input);
    for rule in cli_log_rules() {
        if let Cow::Owned(replaced) = rule.regex.replace_all(&out, rule.cli_replacement) {
            out = Cow::Owned(replaced);
        }
    }
    out
}

/// Scan added (`+`) lines of a unified diff using the [`RedactionProfile::CodeDiff`] profile,
/// preserving file paths and new-file line numbers.
pub fn scan_diff_added_lines(diff: &str) -> Vec<DiffSecretMatch> {
    let mut matches = Vec::new();
    let mut current_file = String::new();
    let mut current_new_line: Option<u32> = None;

    for raw_line in diff.lines() {
        if let Some(rest) = raw_line.strip_prefix("+++ b/") {
            current_file = rest.trim().to_string();
            current_new_line = None;
            continue;
        }
        if raw_line.starts_with("+++ ") || raw_line.starts_with("--- ") {
            continue;
        }
        if let Some(caps) = hunk_header_regex().captures(raw_line) {
            if let Some(m) = caps.get(1) {
                current_new_line = m.as_str().parse::<u32>().ok();
            }
            continue;
        }

        if let Some(added) = raw_line.strip_prefix('+') {
            let report = scan_and_redact(added, RedactionProfile::CodeDiff);
            if !report.is_clean() {
                let file_path = if current_file.is_empty() {
                    "unknown"
                } else {
                    current_file.as_str()
                };
                let mut seen_kinds: Vec<SecretKind> = Vec::new();
                for finding in report.findings {
                    if !seen_kinds.contains(&finding.kind) {
                        seen_kinds.push(finding.kind);
                        matches.push(DiffSecretMatch {
                            file_path: file_path.to_string(),
                            line: current_new_line,
                            kind: finding.kind,
                        });
                    }
                }
            }
            if let Some(n) = current_new_line {
                current_new_line = Some(n.saturating_add(1));
            }
        } else if raw_line.starts_with(' ') {
            if let Some(n) = current_new_line {
                current_new_line = Some(n.saturating_add(1));
            }
        }
    }

    matches
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_diff_redacts_all_prefixes_and_jwt() {
        let cases = [
            ("AKIAIOSFODNN7EXAMPLE", "AWS_KEY"),
            ("ghp_0123456789abcdefghij", "GITHUB_TOKEN"),
            ("github_pat_11ABCDEFG0abcdefghijklmnop", "GITHUB_TOKEN"),
            ("glpat-abcdefghij0123456789", "GITLAB_TOKEN"),
            ("xoxb-1234567890-abcdefghij", "SLACK_TOKEN"),
            ("sk-abcdefghijklmnopqrstuvwx", "API_KEY"),
            ("AIzaSyD-0123456789abcdefghij", "GOOGLE_API_KEY"),
            (
                "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r",
                "JWT",
            ),
        ];

        for (secret, expected_tag) in cases {
            let report = scan_and_redact(
                &format!("let val = \"{secret}\";"),
                RedactionProfile::CodeDiff,
            );
            assert_eq!(report.count, 1, "unexpected count for {secret}: {report:?}");
            assert!(!report.redacted.contains(secret));
            assert!(
                report
                    .redacted
                    .contains(&format!("[REDACTED:{expected_tag}#1]")),
                "expected tag {expected_tag} in {}",
                report.redacted
            );
        }
    }

    #[test]
    fn code_diff_redacts_pem_complete_and_truncated_without_leaking_body() {
        let complete = concat!(
            "+-----BEGIN RSA PRIVATE KEY-----\n",
            "+MIIEowIBAAKCAQEA0123456789abcdef\n",
            "+ghijklmnopqrstuvwxyz0123456789AB\n",
            "+-----END RSA PRIVATE KEY-----\n",
        );
        let report = scan_and_redact(complete, RedactionProfile::CodeDiff);
        assert_eq!(report.count, 1);
        assert!(!report.redacted.contains("MIIEowIBAAKCAQEA"));
        assert!(!report.redacted.contains("ghijklmnopqrstuvwxyz"));
        assert!(report.redacted.contains("[REDACTED:PRIVATE_KEY#1]"));

        let truncated = concat!(
            "+-----BEGIN OPENSSH PRIVATE KEY-----\n",
            "+b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAA\n",
            "+AAAAAwAAADAAAABAtzc2gtZWQyNTUxOQAA\n",
        );
        let trunc_report = scan_and_redact(truncated, RedactionProfile::CodeDiff);
        assert_eq!(trunc_report.count, 1);
        assert!(!trunc_report.redacted.contains("b3BlbnNzaC1rZXkt"));
        assert!(!trunc_report.redacted.contains("AAAAAwAAADAAAABA"));
        assert!(trunc_report.redacted.contains("[REDACTED:PRIVATE_KEY#1]"));
    }

    #[test]
    fn code_diff_redacts_url_credentials_once() {
        let input = "https://alice:ghp_0123456789abcdefghij@github.com/o/r.git";
        let report = scan_and_redact(input, RedactionProfile::CodeDiff);
        assert_eq!(report.count, 1);
        assert_eq!(
            report.redacted,
            "https://[REDACTED:URL_CREDENTIALS#1]@github.com/o/r.git"
        );
        assert!(!report.redacted.contains("ghp_"));
        assert_eq!(report.summary_by_kind(), "URL_CREDENTIALS=1");
    }

    #[test]
    fn cli_log_profile_redacts_jwt_once_without_double_redaction() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r";
        let input = format!("token={jwt}");
        let report = scan_and_redact(&input, RedactionProfile::CliLog);
        assert_eq!(report.count, 1);
        assert_eq!(report.redacted, "token=[REDACTED:JWT#1]");
        assert_eq!(report.findings[0].kind, SecretKind::Jwt);
    }

    #[test]
    fn code_diff_redacts_quoted_and_unquoted_assignments() {
        let quoted_cases = [
            ("const password = \"hunter2\";", "PASSWORD", "hunter2"),
            (
                "api_key: 'abcdef1234567890abcd'",
                "API_KEY",
                "abcdef1234567890abcd",
            ),
            (
                "access_token = \"tok_1234567890abcdefghij\"",
                "TOKEN",
                "tok_1234567890abcdefghij",
            ),
        ];
        for (line, tag, raw) in quoted_cases {
            let report = scan_and_redact(line, RedactionProfile::CodeDiff);
            assert_eq!(report.count, 1, "line: {line}");
            assert!(!report.redacted.contains(raw));
            assert!(report.redacted.contains(&format!("[REDACTED:{tag}#1]")));
        }

        let unquoted_cases = [
            ("+DB_PASSWORD=s3cr3tvalue123", "s3cr3tvalue123"),
            ("+PASSWORD=s3cr3tvalue123", "s3cr3tvalue123"),
            ("+API_KEY=abcdef1234567890abcd", "abcdef1234567890abcd"),
            (
                "+ACCESS_TOKEN=tok_1234567890abcdefghij",
                "tok_1234567890abcdefghij",
            ),
        ];
        for (line, raw) in unquoted_cases {
            let report = scan_and_redact(line, RedactionProfile::CodeDiff);
            assert_eq!(report.count, 1, "line: {line}, report: {report:?}");
            assert!(
                !report.redacted.contains(raw),
                "leaked {raw} in {}",
                report.redacted
            );
            assert!(
                report.redacted.contains("[REDACTED:TOKEN#1]"),
                "unexpected placeholder in {}",
                report.redacted
            );
        }
    }

    #[test]
    fn idempotency_skips_existing_placeholders() {
        let original = "url=https://alice:ghp_0123456789abcdefghij@github.com/o/r.git\npassword = \"hunter2\"\n";
        let first = scan_and_redact(original, RedactionProfile::CodeDiff);
        assert_eq!(first.count, 2);

        let second = scan_and_redact(&first.redacted, RedactionProfile::CodeDiff);
        assert!(second.is_clean(), "re-scan must be clean: {second:?}");
        assert_eq!(second.redacted, first.redacted);

        let cli_second = scan_and_redact(&first.redacted, RedactionProfile::CliLog);
        assert!(
            cli_second.is_clean(),
            "cli re-scan must be clean: {cli_second:?}"
        );
        assert_eq!(cli_second.redacted, first.redacted);
    }

    #[test]
    fn scan_and_redact_pair_uses_continuous_numbering() {
        let system = "key=sk-abcdefghijklmnopqrstuvwx";
        let user = "backup=ghp_0123456789abcdefghij";
        let (sys_out, user_out, report) =
            scan_and_redact_pair(system, user, RedactionProfile::CodeDiff);

        assert_eq!(sys_out, "key=[REDACTED:API_KEY#1]");
        assert_eq!(user_out, "backup=[REDACTED:GITHUB_TOKEN#2]");
        assert_eq!(report.count, 2);
        assert_eq!(report.summary_by_kind(), "API_KEY=1, GITHUB_TOKEN=1");
        assert_eq!(report.findings[0].placeholder, "[REDACTED:API_KEY#1]");
        assert_eq!(report.findings[1].placeholder, "[REDACTED:GITHUB_TOKEN#2]");
    }

    #[test]
    fn redact_cli_log_cow_borrows_clean_text_and_masks_secrets() {
        let clean = "git fetch origin main";
        let cow = redact_cli_log_cow(clean);
        assert!(matches!(cow, Cow::Borrowed(_)));
        assert_eq!(cow.as_ref(), clean);

        let dirty = "git push https://u:ghp_0123456789abcdefghij@github.com/o/r.git";
        let redacted = redact_cli_log_cow(dirty);
        assert!(matches!(redacted, Cow::Owned(_)));
        assert_eq!(redacted.as_ref(), "git push https://***@github.com/o/r.git");
    }

    #[test]
    fn code_diff_avoids_false_positives() {
        let benign = [
            "let password = load()",
            "const token = getToken()",
            "const token = cfg.token",
            "api_key: env.key",
            "password: string",
            "ssh://git@github.com/owner/repo.git",
            "user@example.com",
        ];
        for line in benign {
            let report = scan_and_redact(line, RedactionProfile::CodeDiff);
            assert!(
                report.is_clean(),
                "false positive on `{line}`: {:?}",
                report.findings
            );
            assert_eq!(report.redacted, line);
        }
    }

    #[test]
    fn scan_diff_added_lines_tracks_file_and_line_numbers() {
        let diff = r#"diff --git a/src/auth.ts b/src/auth.ts
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,3 +10,5 @@ export function login() {
   const user = getUser();
+  const password = load();
+  const awsKey = "AKIAIOSFODNN7EXAMPLE";
+  const url = "https://u:ghp_0123456789abcdefghij@github.com/o/r.git";
   return user;
 }
"#;
        let matches = scan_diff_added_lines(diff);
        assert_eq!(
            matches,
            vec![
                DiffSecretMatch {
                    file_path: "src/auth.ts".to_string(),
                    line: Some(12),
                    kind: SecretKind::AwsAccessKey,
                },
                DiffSecretMatch {
                    file_path: "src/auth.ts".to_string(),
                    line: Some(13),
                    kind: SecretKind::UrlCredentials,
                },
            ]
        );
    }
}
