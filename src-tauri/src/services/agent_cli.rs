//! Native headless CLI subcommands for deterministic multi-agent governance.
//!
//! Provides cross-platform `gitduda agent-hook` and `gitduda agent-run`
//! subcommands without depending on `/bin/sh` or external utilities.

use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

use git2::{Oid, Repository, Signature, Sort};
use serde_json::Value;

use crate::commands::agent_hooks::AGENT_NOTES_REF;
use crate::commands::checkpoint;

const MAX_STDIN_BYTES: u64 = 64 * 1024;
const STDIN_READ_TIMEOUT: Duration = Duration::from_millis(200);
const MAX_ATTRIBUTED_COMMITS: usize = 200;
const MAX_SESSION_ID_LEN: usize = 64;
const DEFAULT_SESSION_ID: &str = "unknown";
const DEFAULT_AGENT_NAME: &str = "Agent";

const SESSION_JSON_KEYS: [&str; 4] = [
    "session_id",
    "sessionId",
    "conversation_id",
    "conversationId",
];
const SESSION_ENV_VARS: [&str; 4] = [
    "CLAUDE_SESSION_ID",
    "GEMINI_SESSION_ID",
    "CURSOR_SESSION_ID",
    "COPILOT_SESSION_ID",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HookPhase {
    Before,
    After,
}

impl HookPhase {
    fn from_str(value: &str) -> Option<Self> {
        match value {
            "before" => Some(Self::Before),
            "after" => Some(Self::After),
            _ => None,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Before => "Before agent turn",
            Self::After => "After agent turn",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HookArgs {
    phase: HookPhase,
    agent: String,
    session: Option<String>,
    repo: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RunArgs {
    agent: String,
    session: Option<String>,
    repo: Option<PathBuf>,
    command: Vec<String>,
}

/// Dispatch `agent-hook` / `agent-run` CLI subcommands if present in `args`
/// (excluding `argv[0]`). Returns `None` when the invocation should launch the
/// GUI application normally.
pub fn run_agent_cli(args: &[String]) -> Option<i32> {
    match args.first().map(String::as_str) {
        Some("agent-hook") => Some(run_agent_hook(&args[1..])),
        Some("agent-run") => Some(run_agent_run(&args[1..])),
        _ => None,
    }
}

/// Execute `gitduda agent-hook <before|after> --agent <name> [--session <id>] [--repo <path>]`.
///
/// Never writes to `stdout` and always returns exit code `0`, even on invalid
/// input or outside a Git repository, so agent hooks can never block or pollute
/// an agent prompt.
pub fn run_agent_hook(args: &[String]) -> i32 {
    let Some(parsed) = parse_hook_args(args) else {
        return 0;
    };

    let session_id = match parsed.session.as_deref() {
        Some(raw) => sanitize_session_id(raw),
        None => resolve_session_id_from_stdin_or_env(),
    };

    let Some(repo) = discover_repo(parsed.repo.as_deref()) else {
        return 0;
    };

    let _ = execute_hook_in_repo(&repo, parsed.phase, &parsed.agent, &session_id);
    0
}

/// Execute `gitduda agent-run --agent <name> [--session <id>] [--repo <path>] -- <cmd...>`.
///
/// Brackets the child process with `before` and `after` checkpoints and commit
/// attribution, returning the child process's real exit code (or `1` if
/// spawning fails).
///
/// Note: On Windows release builds (`windows_subsystem = "windows"`),
/// `agent-run` is intended for headless/piped invocations rather than wrapping
/// an interactive TTY directly; interactive terminals should chain
/// `agent-hook before` / `<agent>` / `agent-hook after`.
pub fn run_agent_run(args: &[String]) -> i32 {
    let Some(parsed) = parse_run_args(args) else {
        return 1;
    };

    let session_id = match parsed.session.as_deref() {
        Some(raw) => sanitize_session_id(raw),
        None => generate_session_id(),
    };

    let repo = discover_repo(parsed.repo.as_deref());
    if let Some(ref repository) = repo {
        let _ = execute_hook_in_repo(repository, HookPhase::Before, &parsed.agent, &session_id);
    }

    let exit_code = match Command::new(&parsed.command[0])
        .args(&parsed.command[1..])
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
    {
        Ok(status) => status.code().unwrap_or(1),
        Err(_) => 1,
    };

    if let Some(ref repository) = repo {
        let _ = execute_hook_in_repo(repository, HookPhase::After, &parsed.agent, &session_id);
    }

    exit_code
}

fn sanitize_agent_name(raw: &str) -> String {
    let cleaned = raw.lines().next().unwrap_or("").trim();
    if cleaned.is_empty() {
        DEFAULT_AGENT_NAME.to_string()
    } else {
        cleaned.to_string()
    }
}

fn sanitize_session_id(raw: &str) -> String {
    let filtered: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(MAX_SESSION_ID_LEN)
        .collect();
    if filtered.is_empty() {
        DEFAULT_SESSION_ID.to_string()
    } else {
        filtered
    }
}

fn generate_session_id() -> String {
    let simple = uuid::Uuid::new_v4().simple().to_string();
    simple[..16].to_string()
}

fn parse_hook_args(args: &[String]) -> Option<HookArgs> {
    let mut phase: Option<HookPhase> = None;
    let mut agent: Option<String> = None;
    let mut session: Option<String> = None;
    let mut repo: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if let Some(val) = arg.strip_prefix("--agent=") {
            agent = Some(val.to_string());
        } else if arg == "--agent" {
            i += 1;
            agent = args.get(i).cloned();
        } else if let Some(val) = arg.strip_prefix("--session=") {
            session = Some(val.to_string());
        } else if arg == "--session" {
            i += 1;
            session = args.get(i).cloned();
        } else if let Some(val) = arg.strip_prefix("--repo=") {
            if !val.is_empty() {
                repo = Some(PathBuf::from(val));
            }
        } else if arg == "--repo" {
            i += 1;
            if let Some(val) = args.get(i).filter(|v| !v.is_empty()) {
                repo = Some(PathBuf::from(val));
            }
        } else if phase.is_none() {
            phase = HookPhase::from_str(arg);
        }
        i += 1;
    }

    let phase = phase?;
    let agent = sanitize_agent_name(agent.as_deref().unwrap_or(DEFAULT_AGENT_NAME));

    Some(HookArgs {
        phase,
        agent,
        session,
        repo,
    })
}

fn parse_run_args(args: &[String]) -> Option<RunArgs> {
    let mut agent: Option<String> = None;
    let mut session: Option<String> = None;
    let mut repo: Option<PathBuf> = None;
    let mut command: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--" {
            command = args[i + 1..].to_vec();
            break;
        }
        if let Some(val) = arg.strip_prefix("--agent=") {
            agent = Some(val.to_string());
        } else if arg == "--agent" {
            i += 1;
            agent = args.get(i).cloned();
        } else if let Some(val) = arg.strip_prefix("--session=") {
            session = Some(val.to_string());
        } else if arg == "--session" {
            i += 1;
            session = args.get(i).cloned();
        } else if let Some(val) = arg.strip_prefix("--repo=") {
            if !val.is_empty() {
                repo = Some(PathBuf::from(val));
            }
        } else if arg == "--repo" {
            i += 1;
            if let Some(val) = args.get(i).filter(|v| !v.is_empty()) {
                repo = Some(PathBuf::from(val));
            }
        }
        i += 1;
    }

    if command.is_empty() {
        return None;
    }

    let agent = sanitize_agent_name(agent.as_deref().unwrap_or(DEFAULT_AGENT_NAME));
    Some(RunArgs {
        agent,
        session,
        repo,
        command,
    })
}

fn extract_session_id_from_json(bytes: &[u8]) -> Option<String> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let obj = value.as_object()?;
    for key in SESSION_JSON_KEYS {
        if let Some(raw) = obj.get(key).and_then(Value::as_str) {
            let sanitized = sanitize_session_id(raw);
            if sanitized != DEFAULT_SESSION_ID {
                return Some(sanitized);
            }
        }
    }
    None
}

fn read_stdin_bounded() -> Option<Vec<u8>> {
    if std::io::stdin().is_terminal() {
        return None;
    }
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = std::io::stdin().take(MAX_STDIN_BYTES).read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    rx.recv_timeout(STDIN_READ_TIMEOUT).ok()
}

fn resolve_session_id_from_stdin_or_env() -> String {
    if let Some(bytes) = read_stdin_bounded() {
        if let Some(sid) = extract_session_id_from_json(&bytes) {
            return sid;
        }
    }

    for var in SESSION_ENV_VARS {
        if let Ok(raw) = std::env::var(var) {
            let sanitized = sanitize_session_id(&raw);
            if sanitized != DEFAULT_SESSION_ID {
                return sanitized;
            }
        }
    }

    DEFAULT_SESSION_ID.to_string()
}

fn discover_repo(explicit: Option<&Path>) -> Option<Repository> {
    let start_dir = if let Some(path) = explicit {
        path.to_path_buf()
    } else if let Some(project_dir) =
        std::env::var_os("CLAUDE_PROJECT_DIR").filter(|v| !v.is_empty())
    {
        PathBuf::from(project_dir)
    } else {
        std::env::current_dir().ok()?
    };

    Repository::discover(start_dir).ok()
}

fn execute_hook_in_repo(
    repo: &Repository,
    phase: HookPhase,
    agent: &str,
    session_id: &str,
) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let _ = checkpoint::create_checkpoint_with_options(
        repo,
        Some(phase.label()),
        Some(session_id),
        Some(agent),
        true,
    );

    let gitduda_dir = repo.path().join("gitduda");
    let turn_file = gitduda_dir.join(format!("turn-{session_id}"));

    match phase {
        HookPhase::Before => {
            std::fs::create_dir_all(&gitduda_dir)?;
            let head_oid = repo
                .head()
                .ok()
                .and_then(|h| h.peel_to_commit().ok())
                .map(|c| c.id().to_string())
                .unwrap_or_default();
            std::fs::write(&turn_file, head_oid)?;
        }
        HookPhase::After => {
            let base_raw = std::fs::read_to_string(&turn_file).ok();
            let _ = std::fs::remove_file(&turn_file);
            if let Some(base_str) = base_raw {
                let base_oid = Oid::from_str(base_str.trim()).ok();
                let head_oid = repo
                    .head()
                    .ok()
                    .and_then(|h| h.peel_to_commit().ok())
                    .map(|c| c.id());
                if let Some(head) = head_oid.filter(|h| Some(*h) != base_oid) {
                    attribute_commits(repo, base_oid, head, agent, session_id)?;
                }
            }
        }
    }

    Ok(())
}

fn attribute_commits(
    repo: &Repository,
    base_oid: Option<Oid>,
    head_oid: Oid,
    agent: &str,
    session_id: &str,
) -> std::result::Result<(), git2::Error> {
    let mut revwalk = repo.revwalk()?;
    revwalk.set_sorting(Sort::TOPOLOGICAL | Sort::TIME)?;
    revwalk.push(head_oid)?;
    if let Some(base) = base_oid {
        let _ = revwalk.hide(base);
    }

    let sig = repo
        .signature()
        .or_else(|_| Signature::now("Gitduda", "gitduda@localhost"))?;
    let note_msg = format!("Agent: {agent}\nSession: {session_id}");

    for commit_oid in revwalk.take(MAX_ATTRIBUTED_COMMITS).flatten() {
        let _ = repo.note(
            &sig,
            &sig,
            Some(AGENT_NOTES_REF),
            commit_oid,
            &note_msg,
            true,
        );
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::agent_hooks::attribution_in;
    use crate::commands::checkpoint::list_checkpoints_in;
    use crate::test_utils::TestRepo;

    #[test]
    fn extracts_and_sanitizes_session_id_from_json_keys() {
        assert_eq!(
            extract_session_id_from_json(br#"{"session_id": "abc-123_XYZ"}"#).as_deref(),
            Some("abc-123_XYZ")
        );
        assert_eq!(
            extract_session_id_from_json(br#"{"sessionId": "camel_42"}"#).as_deref(),
            Some("camel_42")
        );
        assert_eq!(
            extract_session_id_from_json(br#"{"conversation_id": "conv-9"}"#).as_deref(),
            Some("conv-9")
        );
        assert_eq!(
            extract_session_id_from_json(br#"{"conversationId": "convCamel"}"#).as_deref(),
            Some("convCamel")
        );
        assert_eq!(extract_session_id_from_json(b"not json"), None);
        assert_eq!(sanitize_session_id("../bad/path!"), "badpath");
        assert_eq!(sanitize_session_id("///"), DEFAULT_SESSION_ID);
    }

    #[test]
    fn before_and_after_create_checkpoints_deduplicate_and_manage_turn_marker() {
        let t = TestRepo::with_initial_commit();
        let repo = t.repo();
        let turn_marker = repo.path().join("gitduda").join("turn-sess1");

        // Before turn creates checkpoint and turn marker.
        execute_hook_in_repo(&repo, HookPhase::Before, "Gemini CLI", "sess1").unwrap();
        assert!(turn_marker.is_file());
        let cps_after_before = list_checkpoints_in(&repo).unwrap();
        assert_eq!(cps_after_before.len(), 1);
        assert_eq!(cps_after_before[0].label, "Before agent turn");
        assert_eq!(cps_after_before[0].agent.as_deref(), Some("Gemini CLI"));
        assert_eq!(cps_after_before[0].session_id.as_deref(), Some("sess1"));

        // After turn without any working-tree or index change deduplicates snapshot
        // and still cleans up the turn marker.
        execute_hook_in_repo(&repo, HookPhase::After, "Gemini CLI", "sess1").unwrap();
        assert!(!turn_marker.exists());
        assert_eq!(list_checkpoints_in(&repo).unwrap().len(), 1);

        // Next turn with an actual file change creates an After checkpoint.
        execute_hook_in_repo(&repo, HookPhase::Before, "Gemini CLI", "sess1").unwrap();
        t.create_file("edited.txt", "hello world");
        execute_hook_in_repo(&repo, HookPhase::After, "Gemini CLI", "sess1").unwrap();
        assert!(!turn_marker.exists());

        let cps = list_checkpoints_in(&repo).unwrap();
        assert_eq!(cps.len(), 2);
        assert_eq!(cps[0].label, "After agent turn");
        assert_eq!(cps[0].agent.as_deref(), Some("Gemini CLI"));
        assert_eq!(cps[0].session_id.as_deref(), Some("sess1"));
    }

    #[test]
    fn attributes_commits_made_during_turn_with_agent_name() {
        let t = TestRepo::with_initial_commit();
        let repo = t.repo();
        let base_head = t.head_oid();

        execute_hook_in_repo(&repo, HookPhase::Before, "Cursor Agent", "turn_42").unwrap();
        let c1 = t.create_commit("agent commit 1", &[("one.txt", "1")]);
        let c2 = t.create_commit("agent commit 2", &[("two.txt", "2")]);
        execute_hook_in_repo(&repo, HookPhase::After, "Cursor Agent", "turn_42").unwrap();

        // Base commit before the turn is not attributed.
        assert_eq!(attribution_in(&repo, &base_head.to_string()).unwrap(), None);

        for oid in [c1, c2] {
            let attr = attribution_in(&repo, &oid.to_string())
                .unwrap()
                .expect("expected agent attribution note");
            assert_eq!(attr.agent, "Cursor Agent");
            assert_eq!(attr.session_id.as_deref(), Some("turn_42"));
        }
    }

    #[test]
    fn agent_hook_tolerates_non_git_directory() {
        let dir = tempfile::TempDir::new().unwrap();
        let args = vec![
            "before".to_string(),
            "--agent".to_string(),
            "Claude Code".to_string(),
            "--session".to_string(),
            "s1".to_string(),
            "--repo".to_string(),
            dir.path().to_string_lossy().into_owned(),
        ];
        assert_eq!(run_agent_hook(&args), 0);
    }

    #[test]
    fn agent_run_preserves_exit_code_and_creates_checkpoints() {
        let t = TestRepo::with_initial_commit();

        #[cfg(windows)]
        let ok_cmd = ["cmd", "/C", "exit", "0"];
        #[cfg(windows)]
        let fail_cmd = ["cmd", "/C", "exit", "42"];
        #[cfg(not(windows))]
        let ok_cmd = ["sh", "-c", "exit 0"];
        #[cfg(not(windows))]
        let fail_cmd = ["sh", "-c", "exit 42"];

        let mut ok_args = vec![
            "--agent".to_string(),
            "Codex CLI".to_string(),
            "--session".to_string(),
            "run_ok".to_string(),
            "--repo".to_string(),
            t.path_str(),
            "--".to_string(),
        ];
        ok_args.extend(ok_cmd.into_iter().map(String::from));
        assert_eq!(run_agent_run(&ok_args), 0);

        let mut fail_args = vec![
            "--agent".to_string(),
            "Codex CLI".to_string(),
            "--session".to_string(),
            "run_fail".to_string(),
            "--repo".to_string(),
            t.path_str(),
            "--".to_string(),
        ];
        fail_args.extend(fail_cmd.into_iter().map(String::from));
        assert_eq!(run_agent_run(&fail_args), 42);

        let repo = t.repo();
        let cps = list_checkpoints_in(&repo).unwrap();
        assert_eq!(cps.len(), 1);
        assert_eq!(cps[0].agent.as_deref(), Some("Codex CLI"));
        assert!(!repo.path().join("gitduda").join("turn-run_ok").exists());
        assert!(!repo.path().join("gitduda").join("turn-run_fail").exists());
    }

    #[test]
    fn run_agent_cli_returns_none_for_unrelated_args() {
        assert_eq!(run_agent_cli(&[]), None);
        assert_eq!(run_agent_cli(&["--mcp-stdio".to_string()]), None);
    }
}
