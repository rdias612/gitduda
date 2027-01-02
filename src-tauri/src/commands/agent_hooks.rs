//! Multi-agent hooks bridge (issue #85, roadmap 4.1).
//!
//! Manages hook installation, status, uninstallation and manual snippets for
//! multiple coding agents using the native `gitduda agent-hook` subcommand:
//!
//! - **Claude Code** (`.claude/settings.local.json`: `UserPromptSubmit` / `Stop`)
//! - **Gemini CLI** (`.gemini/settings.json`: `BeforeAgent` / `AfterAgent`)
//! - **Cursor Agent** (`.cursor/hooks.json`: `beforeSubmitPrompt` / `stop`)
//! - **Copilot CLI** (`.github/hooks/gitduda-agent.json`: `userPromptSubmitted` / `sessionEnd`)
//!
//! Existing user settings and third-party hooks are always preserved, and each
//! hook settings file is added to `.git/info/exclude` when not already ignored.
//! Legacy Claude Code installations using `.git/gitduda/agent-checkpoint.sh`
//! remain recognized and are transparently migrated or cleaned up.

use std::path::{Path, PathBuf};

use git2::Repository;
use serde::Serialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tauri::command;

use crate::error::{GitdudaError, Result};

/// Name of the legacy managed shell script; kept for backwards compatibility
/// with existing Claude Code installations.
const SCRIPT_NAME: &str = "agent-checkpoint.sh";
const SCRIPT_DIR: &str = "gitduda";
const HOOKS_INSTALLED_MARKER: &str = "hooks-installed";

/// Notes ref holding agent attribution. `git notes` only writes under
/// refs/notes/, so it lives in refs/notes/gitduda/, which
/// `utils::internal_refs` hides from the graph and the notes-ref picker.
pub const AGENT_NOTES_REF: &str = "refs/notes/gitduda/agents";

const CLAUDE_SETTINGS_REL: &str = ".claude/settings.local.json";
const GEMINI_SETTINGS_REL: &str = ".gemini/settings.json";
const CURSOR_SETTINGS_REL: &str = ".cursor/hooks.json";
const COPILOT_SETTINGS_REL: &str = ".github/hooks/gitduda-agent.json";

const CLAUDE_EVENTS: [(&str, &str); 2] = [("UserPromptSubmit", "before"), ("Stop", "after")];
const GEMINI_EVENTS: [(&str, &str); 2] = [("BeforeAgent", "before"), ("AfterAgent", "after")];
const CURSOR_EVENTS: [(&str, &str); 2] = [("beforeSubmitPrompt", "before"), ("stop", "after")];
const COPILOT_EVENTS: [(&str, &str); 2] =
    [("userPromptSubmitted", "before"), ("sessionEnd", "after")];

const SCRIPT: &str = r#"#!/bin/sh
# Managed by Gitduda: takes a working-tree checkpoint around each agent turn
# and attributes the agent's commits to its session. Remove it from Gitduda
# (Checkpoints > Claude Code hooks) rather than editing it.
#
# Never blocks the agent: every path exits 0 and nothing is printed.
phase="$1"
input=$(cat 2>/dev/null)
sid=$(printf '%s' "$input" | tr -d '\n' | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([A-Za-z0-9_-]\{1,64\}\)".*/\1/p')
[ -n "$sid" ] || sid=unknown

cd "${CLAUDE_PROJECT_DIR:-$PWD}" 2>/dev/null || exit 0
gitdir=$(git rev-parse --absolute-git-dir 2>/dev/null) || exit 0
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0

if ! git var GIT_COMMITTER_IDENT >/dev/null 2>&1; then
  GIT_AUTHOR_NAME=Gitduda GIT_AUTHOR_EMAIL=gitduda@localhost
  GIT_COMMITTER_NAME=Gitduda GIT_COMMITTER_EMAIL=gitduda@localhost
  export GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL
fi

head=$(git rev-parse -q --verify HEAD 2>/dev/null)
branch=$(git symbolic-ref -q --short HEAD 2>/dev/null)
statedir="$gitdir/gitduda"
state="$statedir/turn-$sid"

# Snapshot the working tree through a throwaway index: the real index is
# never touched.
tmp="$gitdir/gitduda-checkpoint-index.$$"
trap 'rm -f "$tmp"' EXIT
if [ -f "$gitdir/index" ]; then cp "$gitdir/index" "$tmp" 2>/dev/null || exit 0; fi
# What is staged, read from the copy before `add -A` (write-tree on the real
# index would rewrite its cache). Fails, and is skipped, mid-conflict.
index_tree=$(GIT_INDEX_FILE="$tmp" git write-tree 2>/dev/null)
head_tree=""
[ -n "$head" ] && head_tree=$(git rev-parse -q --verify "$head^{tree}" 2>/dev/null)
empty_tree=$(git hash-object -t tree /dev/null 2>/dev/null)
if [ "$index_tree" = "$head_tree" ] || { [ -z "$head" ] && [ "$index_tree" = "$empty_tree" ]; }; then
  index_tree=""
fi
if GIT_INDEX_FILE="$tmp" git add -A >/dev/null 2>&1; then
  tree=$(GIT_INDEX_FILE="$tmp" git write-tree 2>/dev/null)
fi

if [ -n "$tree" ]; then
  last=$(git for-each-ref --sort=-refname --count=1 --format='%(objectname)' refs/gitduda/checkpoints/ 2>/dev/null)
  last_tree=""
  last_index_tree=""
  if [ -n "$last" ]; then
    last_tree=$(git rev-parse -q --verify "$last^{tree}" 2>/dev/null)
    last_index=$(git cat-file commit "$last" 2>/dev/null | sed -n 's/^Index: \([0-9a-f]\{40,64\}\)$/\1/p')
    [ -n "$last_index" ] && last_index_tree=$(git rev-parse -q --verify "$last_index^{tree}" 2>/dev/null)
  fi
  # Skip a snapshot identical to the newest one (a turn that changed nothing,
  # staged or not).
  if [ "$tree" != "$last_tree" ] || [ "$index_tree" != "$last_index_tree" ]; then
    if [ "$phase" = before ]; then label="Before agent turn"; else label="After agent turn"; fi
    msg=$(printf '%s\n\nAgent: Claude Code\nSession: %s\n' "$label" "$sid")
    [ -n "$head" ] && msg=$(printf '%s\nHead: %s' "$msg" "$head")
    [ -n "$branch" ] && msg=$(printf '%s\nBranch: %s' "$msg" "$branch")
    # The staged state rides along as an extra parent (kept alive by the
    # checkpoint ref) named by an Index trailer; see commands::checkpoint.
    index_commit=""
    if [ -n "$index_tree" ]; then
      if [ -n "$head" ]; then
        index_commit=$(printf 'gitduda checkpoint index\n' | git commit-tree "$index_tree" -p "$head" 2>/dev/null)
      else
        index_commit=$(printf 'gitduda checkpoint index\n' | git commit-tree "$index_tree" 2>/dev/null)
      fi
    fi
    [ -n "$index_commit" ] && msg=$(printf '%s\nIndex: %s' "$msg" "$index_commit")
    set --
    [ -n "$head" ] && set -- "$@" -p "$head"
    [ -n "$index_commit" ] && set -- "$@" -p "$index_commit"
    commit=$(printf '%s\n' "$msg" | git commit-tree "$tree" "$@" 2>/dev/null)
    if [ -n "$commit" ]; then
      stamp=$(date +%s 2>/dev/null)
      case "$stamp" in
        ''|*[!0-9]*) exit 0 ;;
      esac
      stamp="${stamp}000"
      last_ref=$(git for-each-ref --sort=-refname --count=1 \
        --format='%(refname:strip=3)' refs/gitduda/checkpoints/ 2>/dev/null)
      last_stamp=${last_ref%%-*}
      case "$last_stamp" in
        ''|*[!0-9]*) last_stamp=0 ;;
      esac
      if [ "$last_stamp" -ge "$stamp" ]; then
        stamp=$((last_stamp + 1))
      fi
      git update-ref "refs/gitduda/checkpoints/$stamp-$$" "$commit" >/dev/null 2>&1
    fi
  fi
fi

if [ "$phase" = before ]; then
  mkdir -p "$statedir" 2>/dev/null && printf '%s' "$head" > "$state" 2>/dev/null
elif [ -f "$state" ]; then
  base=$(cat "$state" 2>/dev/null)
  rm -f "$state"
  if [ -n "$head" ] && [ "$head" != "$base" ]; then
    if [ -n "$base" ]; then range="$base..$head"; else range="$head"; fi
    git rev-list --max-count=200 "$range" 2>/dev/null | while read -r c; do
      git notes --ref=refs/notes/gitduda/agents add -f -m "Agent: Claude Code" -m "Session: $sid" "$c" >/dev/null 2>&1
    done
  fi
fi
exit 0
"#;

/// Installation state of the hooks bridge for one repository (legacy/single-agent view).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentHooksStatus {
    /// Both hooks are registered (and for legacy installs, the script exists).
    pub installed: bool,
    /// Some but not all pieces are present.
    pub partial: bool,
    pub settings_path: String,
    pub script_path: String,
}

/// Installation state and manual configuration snippet for a specific agent adapter.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentHookAdapterStatus {
    pub agent_id: String,
    pub agent_name: String,
    pub installed: bool,
    pub partial: bool,
    pub supports_auto_install: bool,
    pub settings_path: String,
    pub snippet: String,
}

/// Which agent session wrote a commit.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentAttribution {
    pub agent: String,
    pub session_id: Option<String>,
}

/// Pluggable adapter managing hook configuration for a single coding agent.
pub trait AgentHookAdapter: Send + Sync {
    fn id(&self) -> &'static str;
    fn display_name(&self) -> &'static str;
    fn settings_rel_path(&self) -> &'static str;
    fn supports_auto_install(&self) -> bool;
    fn status(&self, repo: &Repository) -> Result<AgentHookAdapterStatus>;
    fn install(&self, repo: &Repository, exe: &Path) -> Result<AgentHookAdapterStatus>;
    fn uninstall(&self, repo: &Repository) -> Result<AgentHookAdapterStatus>;
    fn snippet(&self, exe: &Path) -> String;
}

struct ClaudeCodeAdapter;
struct GeminiCliAdapter;
struct CursorAgentAdapter;
struct CopilotCliAdapter;

static CLAUDE_CODE_ADAPTER: ClaudeCodeAdapter = ClaudeCodeAdapter;
static GEMINI_CLI_ADAPTER: GeminiCliAdapter = GeminiCliAdapter;
static CURSOR_AGENT_ADAPTER: CursorAgentAdapter = CursorAgentAdapter;
static COPILOT_CLI_ADAPTER: CopilotCliAdapter = CopilotCliAdapter;

fn all_adapters() -> [&'static dyn AgentHookAdapter; 4] {
    [
        &CLAUDE_CODE_ADAPTER,
        &GEMINI_CLI_ADAPTER,
        &CURSOR_AGENT_ADAPTER,
        &COPILOT_CLI_ADAPTER,
    ]
}

fn find_adapter(agent: Option<&str>) -> Result<&'static dyn AgentHookAdapter> {
    match agent.unwrap_or("claude-code") {
        "claude-code" => Ok(&CLAUDE_CODE_ADAPTER),
        "gemini-cli" => Ok(&GEMINI_CLI_ADAPTER),
        "cursor-agent" => Ok(&CURSOR_AGENT_ADAPTER),
        "copilot-cli" => Ok(&COPILOT_CLI_ADAPTER),
        other => Err(GitdudaError::OperationFailed(format!(
            "Unknown agent hook adapter: {other}"
        ))),
    }
}

fn open(path: &str) -> Result<Repository> {
    Ok(Repository::open(Path::new(path))?)
}

fn workdir(repo: &Repository) -> Result<PathBuf> {
    repo.workdir()
        .map(Path::to_path_buf)
        .ok_or_else(|| GitdudaError::OperationFailed("Agent hooks need a working tree".to_string()))
}

fn script_path(repo: &Repository) -> PathBuf {
    repo.path().join(SCRIPT_DIR).join(SCRIPT_NAME)
}

fn hooks_installed_marker_path(repo: &Repository) -> PathBuf {
    repo.path().join(SCRIPT_DIR).join(HOOKS_INSTALLED_MARKER)
}

fn resolve_cli_exe() -> Result<PathBuf> {
    std::env::current_exe().map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to resolve executable path: {e}"))
    })
}

fn resolve_cli_exe_or_default() -> PathBuf {
    std::env::current_exe().unwrap_or_else(|_| PathBuf::from("gitduda"))
}

fn quote_arg(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\\\""))
}

fn native_hook_command(exe: &Path, phase: &str, agent_name: &str) -> String {
    format!(
        "{} agent-hook {phase} --agent {}",
        quote_arg(&exe.to_string_lossy()),
        quote_arg(agent_name)
    )
}

fn is_native_command(cmd: &str) -> bool {
    cmd.contains("agent-hook ") && cmd.contains("--agent")
}

fn is_legacy_command(cmd: &str) -> bool {
    cmd.contains(&format!("{SCRIPT_DIR}/{SCRIPT_NAME}"))
}

fn handler_command(handler: &Value) -> Option<&str> {
    handler.get("command").and_then(Value::as_str)
}

fn is_grouped_handler_ours(handler: &Value, include_legacy: bool) -> bool {
    handler_command(handler)
        .is_some_and(|c| is_native_command(c) || (include_legacy && is_legacy_command(c)))
}

fn is_grouped_handler_legacy(handler: &Value) -> bool {
    handler_command(handler).is_some_and(is_legacy_command)
}

fn is_flat_handler_ours(handler: &Value) -> bool {
    handler_command(handler).is_some_and(is_native_command)
}

fn is_copilot_handler_ours(handler: &Value) -> bool {
    ["bash", "powershell", "command"].iter().any(|key| {
        handler
            .get(*key)
            .and_then(Value::as_str)
            .is_some_and(is_native_command)
    })
}

/// SHA-256 of every script a previous Gitduda release installed. A script on
/// disk matching one is ours and unedited, so it may be replaced; anything
/// else is the user's and is left alone. Append the outgoing hash whenever
/// SCRIPT changes:
/// `git show <rev>:src-tauri/src/commands/agent_hooks.rs | sed -n '/^const SCRIPT: &str = r#"/,/^"#;$/p' | sed '1s/^const SCRIPT: &str = r#"//' | sed '$d' | shasum -a 256`
const PREVIOUS_SCRIPT_SHA256: &[&str] = &[
    // 6ae19c91 (#608): snapshotted the working tree but not the index.
    "f309a06a26249caf9e44307ee8469445306077457dbf11e8e96f20c87037703c",
];

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Write SCRIPT to `script` by rename, never in place: `sh` reads a script as
/// it executes, so rewriting the file under a hook that is mid-run would feed
/// it the tail of a different version. The running hook keeps the old inode.
fn write_script(script: &Path) -> Result<()> {
    if let Some(parent) = script.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = script.with_extension(format!("sh.tmp-{}", std::process::id()));
    let written = (|| -> std::io::Result<()> {
        std::fs::write(&tmp, SCRIPT)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
        }
        std::fs::rename(&tmp, script)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(written?)
}

fn upgrade_script_if_known(repo: &Repository, known: &[&str]) -> Result<bool> {
    let script = script_path(repo);
    let on_disk = match std::fs::read(&script) {
        Ok(bytes) => bytes,
        // Not installed: an upgrade must never install it.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    if on_disk == SCRIPT.as_bytes() || !known.contains(&sha256_hex(&on_disk).as_str()) {
        return Ok(false);
    }
    write_script(&script)?;
    Ok(true)
}

/// Bring an installed, unedited legacy managed script up to the current version.
/// Returns whether it was rewritten.
pub fn upgrade_managed_script(repo: &Repository) -> Result<bool> {
    upgrade_script_if_known(repo, PREVIOUS_SCRIPT_SHA256)
}

/// Best-effort [`upgrade_managed_script`] for callers that must not fail.
pub fn upgrade_managed_script_quietly(repo: &Repository) {
    if let Err(e) = upgrade_managed_script(repo) {
        tracing::warn!("Could not update the Gitduda agent hook script: {}", e);
    }
}

fn read_settings(path: &Path) -> Result<Map<String, Value>> {
    match std::fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => Ok(Map::new()),
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(map)) => Ok(map),
            _ => Err(GitdudaError::OperationFailed(format!(
                "{} is not a valid JSON object — fix or remove it, then try again",
                path.display()
            ))),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(e) => Err(e.into()),
    }
}

fn write_settings(path: &Path, settings: &Map<String, Value>) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let text = serde_json::to_string_pretty(&Value::Object(settings.clone()))?;
    std::fs::write(path, format!("{text}\n"))?;
    Ok(())
}

/// Keep a repository-local hook settings file out of commits when nothing
/// already ignores it.
fn ensure_path_ignored(repo: &Repository, rel_path: &str, comment: &str) -> Result<()> {
    if repo.is_path_ignored(Path::new(rel_path)).unwrap_or(false) {
        return Ok(());
    }
    let exclude = repo.commondir().join("info").join("exclude");
    if let Some(parent) = exclude.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let entry = format!("/{rel_path}");
    let mut text = std::fs::read_to_string(&exclude).unwrap_or_default();
    if text.lines().any(|line| line.trim() == entry) {
        return Ok(());
    }
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&format!("# Added by Gitduda: {comment}\n"));
    text.push_str(&format!("{entry}\n"));
    std::fs::write(&exclude, text)?;
    Ok(())
}

/// Keep `<gitdir>/gitduda/hooks-installed` in sync with whether at least one
/// adapter is installed in this repository.
fn sync_hooks_installed_marker(repo: &Repository) -> Result<()> {
    let any_installed = all_adapters()
        .iter()
        .any(|adapter| adapter.status(repo).map(|s| s.installed).unwrap_or(false));
    let marker = hooks_installed_marker_path(repo);
    if any_installed {
        if let Some(parent) = marker.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&marker, "1\n")?;
    } else if marker.exists() {
        std::fs::remove_file(&marker)?;
    }
    Ok(())
}

fn grouped_event_matches(
    settings: &Map<String, Value>,
    event: &str,
    predicate: impl Fn(&Value) -> bool,
) -> bool {
    settings
        .get("hooks")
        .and_then(|h| h.get(event))
        .and_then(Value::as_array)
        .is_some_and(|groups| {
            groups.iter().any(|g| {
                g.get("hooks")
                    .and_then(Value::as_array)
                    .is_some_and(|hs| hs.iter().any(&predicate))
            })
        })
}

fn flat_event_matches(
    settings: &Map<String, Value>,
    event: &str,
    predicate: impl Fn(&Value) -> bool,
) -> bool {
    settings
        .get("hooks")
        .and_then(|h| h.get(event))
        .and_then(Value::as_array)
        .is_some_and(|entries| entries.iter().any(predicate))
}

fn install_grouped_hooks(
    settings_file: &Path,
    events: &[(&str, &str)],
    exe: &Path,
    agent_name: &str,
    timeout: u64,
    include_legacy: bool,
) -> Result<()> {
    let mut settings = read_settings(settings_file)?;
    let hooks = settings
        .entry("hooks")
        .or_insert_with(|| Value::Object(Map::new()));
    let Value::Object(hooks) = hooks else {
        return Err(GitdudaError::OperationFailed(format!(
            "\"hooks\" in {} is not an object",
            settings_file.display()
        )));
    };
    for &(event, phase) in events {
        let groups = hooks
            .entry(event)
            .or_insert_with(|| Value::Array(Vec::new()));
        let Value::Array(groups) = groups else {
            return Err(GitdudaError::OperationFailed(format!(
                "\"hooks.{event}\" in {} is not a list",
                settings_file.display()
            )));
        };
        for group in groups.iter_mut() {
            if let Some(Value::Array(handlers)) = group.get_mut("hooks") {
                handlers.retain(|h| !is_grouped_handler_ours(h, include_legacy));
            }
        }
        groups.retain(|g| {
            g.get("hooks")
                .and_then(Value::as_array)
                .is_none_or(|hs| !hs.is_empty())
        });
        groups.push(json!({
            "hooks": [{
                "type": "command",
                "command": native_hook_command(exe, phase, agent_name),
                "timeout": timeout
            }]
        }));
    }
    write_settings(settings_file, &settings)
}

fn uninstall_grouped_hooks(
    settings_file: &Path,
    events: &[(&str, &str)],
    include_legacy: bool,
) -> Result<()> {
    if !settings_file.exists() {
        return Ok(());
    }
    let mut settings = read_settings(settings_file)?;
    let mut changed = false;
    if let Some(Value::Object(hooks)) = settings.get_mut("hooks") {
        for &(event, _) in events {
            if let Some(Value::Array(groups)) = hooks.get_mut(event) {
                for group in groups.iter_mut() {
                    if let Some(Value::Array(handlers)) = group.get_mut("hooks") {
                        let before = handlers.len();
                        handlers.retain(|h| !is_grouped_handler_ours(h, include_legacy));
                        changed |= handlers.len() != before;
                    }
                }
                groups.retain(|g| {
                    g.get("hooks")
                        .and_then(Value::as_array)
                        .is_none_or(|hs| !hs.is_empty())
                });
                if groups.is_empty() {
                    hooks.remove(event);
                }
            }
        }
        if hooks.is_empty() {
            settings.remove("hooks");
        }
    }
    if changed {
        write_settings(settings_file, &settings)?;
    }
    Ok(())
}

fn install_flat_hooks(
    settings_file: &Path,
    events: &[(&str, &str)],
    is_ours: impl Fn(&Value) -> bool,
    build_entry: impl Fn(&str) -> Value,
) -> Result<()> {
    let mut settings = read_settings(settings_file)?;
    settings.entry("version").or_insert_with(|| json!(1));
    let hooks = settings
        .entry("hooks")
        .or_insert_with(|| Value::Object(Map::new()));
    let Value::Object(hooks) = hooks else {
        return Err(GitdudaError::OperationFailed(format!(
            "\"hooks\" in {} is not an object",
            settings_file.display()
        )));
    };
    for &(event, phase) in events {
        let entries = hooks
            .entry(event)
            .or_insert_with(|| Value::Array(Vec::new()));
        let Value::Array(entries) = entries else {
            return Err(GitdudaError::OperationFailed(format!(
                "\"hooks.{event}\" in {} is not a list",
                settings_file.display()
            )));
        };
        entries.retain(|h| !is_ours(h));
        entries.push(build_entry(phase));
    }
    write_settings(settings_file, &settings)
}

fn uninstall_flat_hooks(
    settings_file: &Path,
    events: &[(&str, &str)],
    is_ours: impl Fn(&Value) -> bool,
) -> Result<()> {
    if !settings_file.exists() {
        return Ok(());
    }
    let mut settings = read_settings(settings_file)?;
    let mut changed = false;
    if let Some(Value::Object(hooks)) = settings.get_mut("hooks") {
        for &(event, _) in events {
            if let Some(Value::Array(entries)) = hooks.get_mut(event) {
                let before = entries.len();
                entries.retain(|h| !is_ours(h));
                changed |= entries.len() != before;
                if entries.is_empty() {
                    hooks.remove(event);
                }
            }
        }
        if hooks.is_empty() {
            settings.remove("hooks");
        }
    }
    if changed {
        write_settings(settings_file, &settings)?;
    }
    Ok(())
}

fn build_adapter_status(
    adapter: &dyn AgentHookAdapter,
    settings_file: &Path,
    installed: bool,
    partial: bool,
    exe: &Path,
) -> AgentHookAdapterStatus {
    AgentHookAdapterStatus {
        agent_id: adapter.id().to_string(),
        agent_name: adapter.display_name().to_string(),
        installed,
        partial,
        supports_auto_install: adapter.supports_auto_install(),
        settings_path: settings_file.to_string_lossy().into_owned(),
        snippet: adapter.snippet(exe),
    }
}

impl AgentHookAdapter for ClaudeCodeAdapter {
    fn id(&self) -> &'static str {
        "claude-code"
    }

    fn display_name(&self) -> &'static str {
        "Claude Code"
    }

    fn settings_rel_path(&self) -> &'static str {
        CLAUDE_SETTINGS_REL
    }

    fn supports_auto_install(&self) -> bool {
        true
    }

    fn status(&self, repo: &Repository) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        let settings = read_settings(&settings_file).unwrap_or_default();
        let script_exists = script_path(repo).is_file();

        let registered = CLAUDE_EVENTS
            .iter()
            .filter(|(event, _)| {
                grouped_event_matches(&settings, event, |h| is_grouped_handler_ours(h, true))
            })
            .count();
        let has_legacy = CLAUDE_EVENTS
            .iter()
            .any(|(event, _)| grouped_event_matches(&settings, event, is_grouped_handler_legacy));

        let installed = if has_legacy {
            registered == CLAUDE_EVENTS.len() && script_exists
        } else {
            registered == CLAUDE_EVENTS.len()
        };
        let partial = !installed && (registered > 0 || script_exists);
        let exe = resolve_cli_exe_or_default();
        Ok(build_adapter_status(
            self,
            &settings_file,
            installed,
            partial,
            &exe,
        ))
    }

    fn install(&self, repo: &Repository, exe: &Path) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        install_grouped_hooks(
            &settings_file,
            &CLAUDE_EVENTS,
            exe,
            self.display_name(),
            30,
            true,
        )?;
        let legacy_script = script_path(repo);
        if legacy_script.exists() {
            std::fs::remove_file(&legacy_script)?;
        }
        ensure_path_ignored(
            repo,
            self.settings_rel_path(),
            "personal Claude Code settings (agent hooks)",
        )?;
        sync_hooks_installed_marker(repo)?;
        let mut status = self.status(repo)?;
        status.snippet = self.snippet(exe);
        Ok(status)
    }

    fn uninstall(&self, repo: &Repository) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        uninstall_grouped_hooks(&settings_file, &CLAUDE_EVENTS, true)?;
        let legacy_script = script_path(repo);
        if legacy_script.exists() {
            std::fs::remove_file(&legacy_script)?;
        }
        sync_hooks_installed_marker(repo)?;
        self.status(repo)
    }

    fn snippet(&self, exe: &Path) -> String {
        let value = json!({
            "hooks": {
                "UserPromptSubmit": [{
                    "hooks": [{
                        "type": "command",
                        "command": native_hook_command(exe, "before", self.display_name()),
                        "timeout": 30
                    }]
                }],
                "Stop": [{
                    "hooks": [{
                        "type": "command",
                        "command": native_hook_command(exe, "after", self.display_name()),
                        "timeout": 30
                    }]
                }]
            }
        });
        serde_json::to_string_pretty(&value).unwrap_or_default()
    }
}

impl AgentHookAdapter for GeminiCliAdapter {
    fn id(&self) -> &'static str {
        "gemini-cli"
    }

    fn display_name(&self) -> &'static str {
        "Gemini CLI"
    }

    fn settings_rel_path(&self) -> &'static str {
        GEMINI_SETTINGS_REL
    }

    fn supports_auto_install(&self) -> bool {
        true
    }

    fn status(&self, repo: &Repository) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        let settings = read_settings(&settings_file).unwrap_or_default();
        let registered = GEMINI_EVENTS
            .iter()
            .filter(|(event, _)| {
                grouped_event_matches(&settings, event, |h| is_grouped_handler_ours(h, false))
            })
            .count();
        let installed = registered == GEMINI_EVENTS.len();
        let partial = !installed && registered > 0;
        let exe = resolve_cli_exe_or_default();
        Ok(build_adapter_status(
            self,
            &settings_file,
            installed,
            partial,
            &exe,
        ))
    }

    fn install(&self, repo: &Repository, exe: &Path) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        install_grouped_hooks(
            &settings_file,
            &GEMINI_EVENTS,
            exe,
            self.display_name(),
            30_000,
            false,
        )?;
        ensure_path_ignored(
            repo,
            self.settings_rel_path(),
            "personal Gemini CLI settings (agent hooks)",
        )?;
        sync_hooks_installed_marker(repo)?;
        let mut status = self.status(repo)?;
        status.snippet = self.snippet(exe);
        Ok(status)
    }

    fn uninstall(&self, repo: &Repository) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        uninstall_grouped_hooks(&settings_file, &GEMINI_EVENTS, false)?;
        sync_hooks_installed_marker(repo)?;
        self.status(repo)
    }

    fn snippet(&self, exe: &Path) -> String {
        let value = json!({
            "hooks": {
                "BeforeAgent": [{
                    "hooks": [{
                        "type": "command",
                        "command": native_hook_command(exe, "before", self.display_name()),
                        "timeout": 30_000
                    }]
                }],
                "AfterAgent": [{
                    "hooks": [{
                        "type": "command",
                        "command": native_hook_command(exe, "after", self.display_name()),
                        "timeout": 30_000
                    }]
                }]
            }
        });
        serde_json::to_string_pretty(&value).unwrap_or_default()
    }
}

impl AgentHookAdapter for CursorAgentAdapter {
    fn id(&self) -> &'static str {
        "cursor-agent"
    }

    fn display_name(&self) -> &'static str {
        "Cursor Agent"
    }

    fn settings_rel_path(&self) -> &'static str {
        CURSOR_SETTINGS_REL
    }

    fn supports_auto_install(&self) -> bool {
        true
    }

    fn status(&self, repo: &Repository) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        let settings = read_settings(&settings_file).unwrap_or_default();
        let registered = CURSOR_EVENTS
            .iter()
            .filter(|(event, _)| flat_event_matches(&settings, event, is_flat_handler_ours))
            .count();
        let installed = registered == CURSOR_EVENTS.len();
        let partial = !installed && registered > 0;
        let exe = resolve_cli_exe_or_default();
        Ok(build_adapter_status(
            self,
            &settings_file,
            installed,
            partial,
            &exe,
        ))
    }

    fn install(&self, repo: &Repository, exe: &Path) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        let agent_name = self.display_name();
        install_flat_hooks(
            &settings_file,
            &CURSOR_EVENTS,
            is_flat_handler_ours,
            |phase| {
                json!({
                    "command": native_hook_command(exe, phase, agent_name)
                })
            },
        )?;
        ensure_path_ignored(
            repo,
            self.settings_rel_path(),
            "personal Cursor Agent hooks",
        )?;
        sync_hooks_installed_marker(repo)?;
        let mut status = self.status(repo)?;
        status.snippet = self.snippet(exe);
        Ok(status)
    }

    fn uninstall(&self, repo: &Repository) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        uninstall_flat_hooks(&settings_file, &CURSOR_EVENTS, is_flat_handler_ours)?;
        sync_hooks_installed_marker(repo)?;
        self.status(repo)
    }

    fn snippet(&self, exe: &Path) -> String {
        let value = json!({
            "version": 1,
            "hooks": {
                "beforeSubmitPrompt": [{
                    "command": native_hook_command(exe, "before", self.display_name())
                }],
                "stop": [{
                    "command": native_hook_command(exe, "after", self.display_name())
                }]
            }
        });
        serde_json::to_string_pretty(&value).unwrap_or_default()
    }
}

impl AgentHookAdapter for CopilotCliAdapter {
    fn id(&self) -> &'static str {
        "copilot-cli"
    }

    fn display_name(&self) -> &'static str {
        "Copilot CLI"
    }

    fn settings_rel_path(&self) -> &'static str {
        COPILOT_SETTINGS_REL
    }

    fn supports_auto_install(&self) -> bool {
        true
    }

    fn status(&self, repo: &Repository) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        let settings = read_settings(&settings_file).unwrap_or_default();
        let registered = COPILOT_EVENTS
            .iter()
            .filter(|(event, _)| flat_event_matches(&settings, event, is_copilot_handler_ours))
            .count();
        let installed = registered == COPILOT_EVENTS.len();
        let partial = !installed && registered > 0;
        let exe = resolve_cli_exe_or_default();
        Ok(build_adapter_status(
            self,
            &settings_file,
            installed,
            partial,
            &exe,
        ))
    }

    fn install(&self, repo: &Repository, exe: &Path) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        let agent_name = self.display_name();
        install_flat_hooks(
            &settings_file,
            &COPILOT_EVENTS,
            is_copilot_handler_ours,
            |phase| {
                let cmd = native_hook_command(exe, phase, agent_name);
                json!({
                    "type": "command",
                    "bash": cmd,
                    "powershell": format!("& {cmd}"),
                    "timeoutSec": 30
                })
            },
        )?;
        ensure_path_ignored(repo, self.settings_rel_path(), "personal Copilot CLI hooks")?;
        sync_hooks_installed_marker(repo)?;
        let mut status = self.status(repo)?;
        status.snippet = self.snippet(exe);
        Ok(status)
    }

    fn uninstall(&self, repo: &Repository) -> Result<AgentHookAdapterStatus> {
        let settings_file = workdir(repo)?.join(self.settings_rel_path());
        uninstall_flat_hooks(&settings_file, &COPILOT_EVENTS, is_copilot_handler_ours)?;
        sync_hooks_installed_marker(repo)?;
        self.status(repo)
    }

    fn snippet(&self, exe: &Path) -> String {
        let before = native_hook_command(exe, "before", self.display_name());
        let after = native_hook_command(exe, "after", self.display_name());
        let value = json!({
            "version": 1,
            "hooks": {
                "userPromptSubmitted": [{
                    "type": "command",
                    "bash": before,
                    "powershell": format!("& {before}"),
                    "timeoutSec": 30
                }],
                "sessionEnd": [{
                    "type": "command",
                    "bash": after,
                    "powershell": format!("& {after}"),
                    "timeoutSec": 30
                }]
            }
        });
        serde_json::to_string_pretty(&value).unwrap_or_default()
    }
}

fn to_legacy_status(repo: &Repository, status: AgentHookAdapterStatus) -> AgentHooksStatus {
    AgentHooksStatus {
        installed: status.installed,
        partial: status.partial,
        settings_path: status.settings_path,
        script_path: script_path(repo).to_string_lossy().into_owned(),
    }
}

pub fn list_adapter_statuses_in(repo: &Repository) -> Result<Vec<AgentHookAdapterStatus>> {
    all_adapters()
        .iter()
        .map(|adapter| adapter.status(repo))
        .collect()
}

pub fn status_in(repo: &Repository) -> Result<AgentHooksStatus> {
    let status = CLAUDE_CODE_ADAPTER.status(repo)?;
    Ok(to_legacy_status(repo, status))
}

pub fn install_in(repo: &Repository) -> Result<AgentHooksStatus> {
    let exe = resolve_cli_exe()?;
    let status = CLAUDE_CODE_ADAPTER.install(repo, &exe)?;
    Ok(to_legacy_status(repo, status))
}

pub fn uninstall_in(repo: &Repository) -> Result<AgentHooksStatus> {
    let status = CLAUDE_CODE_ADAPTER.uninstall(repo)?;
    Ok(to_legacy_status(repo, status))
}

pub fn attribution_in(repo: &Repository, oid: &str) -> Result<Option<AgentAttribution>> {
    let oid = git2::Oid::from_str(oid)?;
    let note = match repo.find_note(Some(AGENT_NOTES_REF), oid) {
        Ok(note) => note,
        Err(e) if e.code() == git2::ErrorCode::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let message = note.message().unwrap_or("");
    let field = |key: &str| {
        message.lines().find_map(|l| {
            l.strip_prefix(key)
                .and_then(|r| r.strip_prefix(": "))
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        })
    };
    Ok(Some(AgentAttribution {
        agent: field("Agent").unwrap_or_else(|| "Agent".to_string()),
        session_id: field("Session").filter(|s| s != "unknown"),
    }))
}

#[command]
pub async fn list_agent_hooks_status(path: String) -> Result<Vec<AgentHookAdapterStatus>> {
    crate::utils::blocking_git(move || {
        let repo = open(&path)?;
        upgrade_managed_script_quietly(&repo);
        list_adapter_statuses_in(&repo)
    })
    .await
}

#[command]
pub async fn get_agent_hooks_status(
    path: String,
    agent: Option<String>,
) -> Result<AgentHooksStatus> {
    crate::utils::blocking_git(move || {
        let repo = open(&path)?;
        let adapter = find_adapter(agent.as_deref())?;
        if adapter.id() == "claude-code" {
            upgrade_managed_script_quietly(&repo);
        }
        let status = adapter.status(&repo)?;
        Ok(to_legacy_status(&repo, status))
    })
    .await
}

#[command]
pub async fn install_agent_hooks(path: String, agent: Option<String>) -> Result<AgentHooksStatus> {
    crate::utils::blocking_git(move || {
        let repo = open(&path)?;
        let adapter = find_adapter(agent.as_deref())?;
        let exe = resolve_cli_exe()?;
        let status = adapter.install(&repo, &exe)?;
        Ok(to_legacy_status(&repo, status))
    })
    .await
}

#[command]
pub async fn uninstall_agent_hooks(
    path: String,
    agent: Option<String>,
) -> Result<AgentHooksStatus> {
    crate::utils::blocking_git(move || {
        let repo = open(&path)?;
        let adapter = find_adapter(agent.as_deref())?;
        let status = adapter.uninstall(&repo)?;
        Ok(to_legacy_status(&repo, status))
    })
    .await
}

#[command]
pub async fn get_agent_attribution(path: String, oid: String) -> Result<Option<AgentAttribution>> {
    crate::utils::blocking_git(move || attribution_in(&open(&path)?, &oid)).await
}

#[command]
pub fn get_cli_executable_path() -> Result<String> {
    let exe = resolve_cli_exe()?;
    Ok(exe.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_utils::TestRepo;
    use std::fs;

    fn read_json(t: &TestRepo, rel: &str) -> Value {
        serde_json::from_str(&fs::read_to_string(t.path.join(rel)).unwrap()).unwrap()
    }

    fn fake_exe() -> PathBuf {
        PathBuf::from("/opt/gitduda/gitduda")
    }

    #[test]
    fn all_four_adapters_install_idempotently_and_ignore_settings() {
        let t = TestRepo::with_initial_commit();
        let repo = t.repo();
        let exe = fake_exe();

        for adapter in all_adapters() {
            let before = adapter.status(&repo).unwrap();
            assert!(!before.installed, "{}", adapter.id());
            assert!(!before.partial, "{}", adapter.id());
            assert!(before.supports_auto_install, "{}", adapter.id());
            assert!(!before.snippet.is_empty(), "{}", adapter.id());

            let installed = adapter.install(&repo, &exe).unwrap();
            assert!(installed.installed, "{}", adapter.id());
            assert!(!installed.partial, "{}", adapter.id());
            assert!(hooks_installed_marker_path(&repo).is_file());

            // Idempotent re-install does not duplicate hooks or exclude entries.
            let again = adapter.install(&repo, &exe).unwrap();
            assert!(again.installed, "{}", adapter.id());
            assert!(repo
                .is_path_ignored(Path::new(adapter.settings_rel_path()))
                .unwrap());

            let exclude = fs::read_to_string(repo.path().join("info/exclude")).unwrap();
            let entry = format!("/{}", adapter.settings_rel_path());
            assert_eq!(
                exclude.matches(&entry).count(),
                1,
                "{} exclude duplicated",
                adapter.id()
            );
        }

        // Verify no hook file leaks into untracked git status.
        let mut opts = git2::StatusOptions::new();
        opts.include_untracked(true).recurse_untracked_dirs(true);
        let statuses = repo.statuses(Some(&mut opts)).unwrap();
        let paths: Vec<String> = statuses
            .iter()
            .map(|s| s.path().unwrap_or("").to_string())
            .collect();
        assert!(paths.is_empty(), "unexpected untracked files: {paths:?}");

        // Verify Claude and Gemini have single group per event, Cursor and Copilot single entry.
        let claude = read_json(&t, CLAUDE_SETTINGS_REL);
        for (event, phase) in CLAUDE_EVENTS {
            let groups = claude["hooks"][event].as_array().unwrap();
            assert_eq!(groups.len(), 1);
            let cmd = groups[0]["hooks"][0]["command"].as_str().unwrap();
            assert!(cmd.contains(&format!("agent-hook {phase} --agent \"Claude Code\"")));
        }

        let gemini = read_json(&t, GEMINI_SETTINGS_REL);
        for (event, phase) in GEMINI_EVENTS {
            let groups = gemini["hooks"][event].as_array().unwrap();
            assert_eq!(groups.len(), 1);
            let cmd = groups[0]["hooks"][0]["command"].as_str().unwrap();
            assert!(cmd.contains(&format!("agent-hook {phase} --agent \"Gemini CLI\"")));
        }

        let cursor = read_json(&t, CURSOR_SETTINGS_REL);
        assert_eq!(cursor["version"], 1);
        for (event, phase) in CURSOR_EVENTS {
            let entries = cursor["hooks"][event].as_array().unwrap();
            assert_eq!(entries.len(), 1);
            let cmd = entries[0]["command"].as_str().unwrap();
            assert!(cmd.contains(&format!("agent-hook {phase} --agent \"Cursor Agent\"")));
        }

        let copilot = read_json(&t, COPILOT_SETTINGS_REL);
        assert_eq!(copilot["version"], 1);
        for (event, phase) in COPILOT_EVENTS {
            let entries = copilot["hooks"][event].as_array().unwrap();
            assert_eq!(entries.len(), 1);
            let bash = entries[0]["bash"].as_str().unwrap();
            let ps = entries[0]["powershell"].as_str().unwrap();
            assert!(bash.contains(&format!("agent-hook {phase} --agent \"Copilot CLI\"")));
            assert!(ps.starts_with("& "));
            assert!(ps.contains(&format!("agent-hook {phase} --agent \"Copilot CLI\"")));
        }
    }

    #[test]
    fn adapters_preserve_third_party_settings_and_hooks_on_install_and_uninstall() {
        let t = TestRepo::with_initial_commit();
        let repo = t.repo();
        let exe = fake_exe();

        // Claude Code
        fs::create_dir_all(t.path.join(".claude")).unwrap();
        fs::write(
            t.path.join(CLAUDE_SETTINGS_REL),
            r#"{"permissions":{"allow":["Bash(npm test)"]},"hooks":{"Stop":[{"hooks":[{"type":"command","command":"notify-send done"}]}],"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"guard.sh"}]}]}}"#,
        )
        .unwrap();
        CLAUDE_CODE_ADAPTER.install(&repo, &exe).unwrap();
        let s = read_json(&t, CLAUDE_SETTINGS_REL);
        assert_eq!(s["permissions"]["allow"][0], "Bash(npm test)");
        assert_eq!(
            s["hooks"]["PreToolUse"][0]["hooks"][0]["command"],
            "guard.sh"
        );
        assert_eq!(s["hooks"]["Stop"].as_array().unwrap().len(), 2);

        let after = CLAUDE_CODE_ADAPTER.uninstall(&repo).unwrap();
        assert!(!after.installed && !after.partial);
        let s = read_json(&t, CLAUDE_SETTINGS_REL);
        assert_eq!(s["hooks"]["Stop"].as_array().unwrap().len(), 1);
        assert_eq!(
            s["hooks"]["Stop"][0]["hooks"][0]["command"],
            "notify-send done"
        );
        assert!(s["hooks"].get("UserPromptSubmit").is_none());
        assert_eq!(s["permissions"]["allow"][0], "Bash(npm test)");

        // Gemini CLI
        fs::create_dir_all(t.path.join(".gemini")).unwrap();
        fs::write(
            t.path.join(GEMINI_SETTINGS_REL),
            r#"{"theme":"dark","hooks":{"AfterAgent":[{"hooks":[{"type":"command","command":"echo custom"}]}]}}"#,
        )
        .unwrap();
        GEMINI_CLI_ADAPTER.install(&repo, &exe).unwrap();
        let s = read_json(&t, GEMINI_SETTINGS_REL);
        assert_eq!(s["theme"], "dark");
        assert_eq!(s["hooks"]["AfterAgent"].as_array().unwrap().len(), 2);
        GEMINI_CLI_ADAPTER.uninstall(&repo).unwrap();
        let s = read_json(&t, GEMINI_SETTINGS_REL);
        assert_eq!(s["theme"], "dark");
        assert_eq!(s["hooks"]["AfterAgent"].as_array().unwrap().len(), 1);
        assert_eq!(
            s["hooks"]["AfterAgent"][0]["hooks"][0]["command"],
            "echo custom"
        );
        assert!(s["hooks"].get("BeforeAgent").is_none());

        // Cursor Agent
        fs::create_dir_all(t.path.join(".cursor")).unwrap();
        fs::write(
            t.path.join(CURSOR_SETTINGS_REL),
            r#"{"version":1,"hooks":{"stop":[{"command":"echo cursor-done"}]}}"#,
        )
        .unwrap();
        CURSOR_AGENT_ADAPTER.install(&repo, &exe).unwrap();
        let s = read_json(&t, CURSOR_SETTINGS_REL);
        assert_eq!(s["hooks"]["stop"].as_array().unwrap().len(), 2);
        CURSOR_AGENT_ADAPTER.uninstall(&repo).unwrap();
        let s = read_json(&t, CURSOR_SETTINGS_REL);
        assert_eq!(s["hooks"]["stop"].as_array().unwrap().len(), 1);
        assert_eq!(s["hooks"]["stop"][0]["command"], "echo cursor-done");
        assert!(s["hooks"].get("beforeSubmitPrompt").is_none());

        // Copilot CLI
        fs::create_dir_all(t.path.join(".github/hooks")).unwrap();
        fs::write(
            t.path.join(COPILOT_SETTINGS_REL),
            r#"{"version":1,"hooks":{"sessionEnd":[{"type":"command","bash":"echo copilot-done"}]}}"#,
        )
        .unwrap();
        COPILOT_CLI_ADAPTER.install(&repo, &exe).unwrap();
        let s = read_json(&t, COPILOT_SETTINGS_REL);
        assert_eq!(s["hooks"]["sessionEnd"].as_array().unwrap().len(), 2);
        COPILOT_CLI_ADAPTER.uninstall(&repo).unwrap();
        let s = read_json(&t, COPILOT_SETTINGS_REL);
        assert_eq!(s["hooks"]["sessionEnd"].as_array().unwrap().len(), 1);
        assert_eq!(s["hooks"]["sessionEnd"][0]["bash"], "echo copilot-done");
        assert!(s["hooks"].get("userPromptSubmitted").is_none());
    }

    #[test]
    fn hooks_installed_marker_stays_until_last_adapter_is_uninstalled() {
        let t = TestRepo::with_initial_commit();
        let repo = t.repo();
        let exe = fake_exe();
        let marker = hooks_installed_marker_path(&repo);

        assert!(!marker.exists());
        CLAUDE_CODE_ADAPTER.install(&repo, &exe).unwrap();
        assert!(marker.is_file());

        GEMINI_CLI_ADAPTER.install(&repo, &exe).unwrap();
        assert!(marker.is_file());

        CLAUDE_CODE_ADAPTER.uninstall(&repo).unwrap();
        assert!(
            marker.is_file(),
            "marker must remain while Gemini CLI is still installed"
        );

        GEMINI_CLI_ADAPTER.uninstall(&repo).unwrap();
        assert!(
            !marker.exists(),
            "marker must be removed once no adapter is installed"
        );
    }

    #[test]
    fn claude_adapter_migrates_and_cleans_legacy_shell_script_hooks() {
        let t = TestRepo::with_initial_commit();
        let repo = t.repo();
        let exe = fake_exe();

        // Simulate a legacy installation using agent-checkpoint.sh.
        let legacy_script = script_path(&repo);
        write_script(&legacy_script).unwrap();
        fs::create_dir_all(t.path.join(".claude")).unwrap();
        fs::write(
            t.path.join(CLAUDE_SETTINGS_REL),
            json!({
                "hooks": {
                    "UserPromptSubmit": [{
                        "hooks": [{
                            "type": "command",
                            "command": "sh '/repo/.git/gitduda/agent-checkpoint.sh' before",
                            "timeout": 30
                        }]
                    }],
                    "Stop": [{
                        "hooks": [{
                            "type": "command",
                            "command": "sh '/repo/.git/gitduda/agent-checkpoint.sh' after",
                            "timeout": 30
                        }]
                    }]
                }
            })
            .to_string(),
        )
        .unwrap();

        let legacy_status = status_in(&repo).unwrap();
        assert!(legacy_status.installed);
        assert!(!legacy_status.partial);

        // Removing the script makes a legacy install partial.
        fs::remove_file(&legacy_script).unwrap();
        let partial_status = status_in(&repo).unwrap();
        assert!(!partial_status.installed);
        assert!(partial_status.partial);

        // Re-installing replaces legacy entries with native agent-hook entries.
        write_script(&legacy_script).unwrap();
        let migrated = CLAUDE_CODE_ADAPTER.install(&repo, &exe).unwrap();
        assert!(migrated.installed);
        assert!(!migrated.partial);
        assert!(!legacy_script.exists());
        assert!(hooks_installed_marker_path(&repo).is_file());

        let s = read_json(&t, CLAUDE_SETTINGS_REL);
        for (event, phase) in CLAUDE_EVENTS {
            let groups = s["hooks"][event].as_array().unwrap();
            assert_eq!(groups.len(), 1);
            let cmd = groups[0]["hooks"][0]["command"].as_str().unwrap();
            assert!(!cmd.contains("agent-checkpoint.sh"));
            assert!(cmd.contains(&format!("agent-hook {phase} --agent \"Claude Code\"")));
        }
    }

    #[test]
    fn install_refuses_to_overwrite_invalid_settings() {
        let t = TestRepo::with_initial_commit();
        let repo = t.repo();
        let exe = fake_exe();

        fs::create_dir_all(t.path.join(".claude")).unwrap();
        fs::write(t.path.join(CLAUDE_SETTINGS_REL), "{ not json").unwrap();
        let err = CLAUDE_CODE_ADAPTER
            .install(&repo, &exe)
            .unwrap_err()
            .to_string();
        assert!(err.contains("not a valid JSON object"), "{err}");
        assert_eq!(
            fs::read_to_string(t.path.join(CLAUDE_SETTINGS_REL)).unwrap(),
            "{ not json"
        );
    }

    #[test]
    fn status_reports_partial_when_only_one_event_is_present() {
        let t = TestRepo::with_initial_commit();
        let repo = t.repo();
        let exe = fake_exe();

        fs::create_dir_all(t.path.join(".cursor")).unwrap();
        fs::write(
            t.path.join(CURSOR_SETTINGS_REL),
            json!({
                "version": 1,
                "hooks": {
                    "beforeSubmitPrompt": [{
                        "command": native_hook_command(&exe, "before", "Cursor Agent")
                    }]
                }
            })
            .to_string(),
        )
        .unwrap();

        let status = CURSOR_AGENT_ADAPTER.status(&repo).unwrap();
        assert!(!status.installed);
        assert!(status.partial);
    }

    #[test]
    fn list_adapter_statuses_returns_all_four_in_order() {
        let t = TestRepo::with_initial_commit();
        let statuses = list_adapter_statuses_in(&t.repo()).unwrap();
        let ids: Vec<&str> = statuses.iter().map(|s| s.agent_id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["claude-code", "gemini-cli", "cursor-agent", "copilot-cli"]
        );
    }

    #[test]
    fn structs_serialize_camel_case() {
        let attr_json = serde_json::to_string(&AgentAttribution {
            agent: "Claude Code".into(),
            session_id: Some("s".into()),
        })
        .unwrap();
        assert!(attr_json.contains("sessionId"));

        let legacy_json = serde_json::to_string(&AgentHooksStatus {
            installed: true,
            partial: false,
            settings_path: "a".into(),
            script_path: "b".into(),
        })
        .unwrap();
        assert!(legacy_json.contains("settingsPath") && legacy_json.contains("scriptPath"));

        let adapter_json = serde_json::to_string(&AgentHookAdapterStatus {
            agent_id: "claude-code".into(),
            agent_name: "Claude Code".into(),
            installed: true,
            partial: false,
            supports_auto_install: true,
            settings_path: "a".into(),
            snippet: "{}".into(),
        })
        .unwrap();
        assert!(
            adapter_json.contains("agentId")
                && adapter_json.contains("agentName")
                && adapter_json.contains("supportsAutoInstall")
                && adapter_json.contains("settingsPath")
        );
    }

    #[test]
    fn upgrade_replaces_only_an_unedited_previous_script() {
        let t = TestRepo::with_initial_commit();
        let repo = t.repo();
        let script = script_path(&repo);
        let legacy = "#!/bin/sh\n# Managed by Gitduda: an older release\nexit 0\n";
        let known = sha256_hex(legacy.as_bytes());

        // Not installed: nothing is created.
        assert!(!upgrade_script_if_known(&repo, &[&known]).unwrap());
        assert!(!script.exists());

        // A previous release's script is replaced, staying executable on Unix.
        write_script(&script).unwrap();
        fs::write(&script, legacy).unwrap();
        assert!(upgrade_script_if_known(&repo, &[&known]).unwrap());
        assert_eq!(fs::read_to_string(&script).unwrap(), SCRIPT);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&script).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o755);
        }
        // Already current: untouched.
        assert!(!upgrade_script_if_known(&repo, &[&known]).unwrap());

        // Edited by the user, even slightly: never overwritten.
        let edited = format!("{legacy}# mine\n");
        fs::write(&script, &edited).unwrap();
        assert!(!upgrade_script_if_known(&repo, &[&known]).unwrap());
        assert_eq!(fs::read_to_string(&script).unwrap(), edited);
        assert!(!upgrade_managed_script(&repo).unwrap());
        assert_eq!(fs::read_to_string(&script).unwrap(), edited);
        let leftovers: Vec<_> = fs::read_dir(script.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(leftovers.len(), 1, "no temp files left: {leftovers:?}");
    }

    #[test]
    fn previous_script_hashes_never_include_the_current_script() {
        let current = sha256_hex(SCRIPT.as_bytes());
        for hash in PREVIOUS_SCRIPT_SHA256 {
            assert_eq!(hash.len(), 64);
            assert!(hash
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
            assert_ne!(
                *hash, current,
                "SCRIPT changed: record its new hash only after release"
            );
        }
    }
}
