//! Versioned MCP prompt catalog (`prompts/list` and `prompts/get`) with strict open-repo isolation.

use super::resources::{self, ERR_INVALID_PARAMS};
use serde::Serialize;
use serde_json::{Map, Value};

const MAX_OPTIONAL_ARG_CHARS: usize = 200;

const PROMPT_PRE_PUSH_REVIEW: &str = "pre-push-review";
const PROMPT_TRIAGE_CONFLICTS: &str = "triage-conflicts";
const PROMPT_AUDIT_AGENT_TURN: &str = "audit-agent-turn";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPrompt {
    pub name: String,
    pub description: String,
    pub arguments: Vec<McpPromptArgument>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPromptArgument {
    pub name: String,
    pub description: String,
    pub required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPromptMessage {
    pub role: String,
    pub content: McpPromptContent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct McpPromptContent {
    #[serde(rename = "type")]
    pub content_type: String,
    pub text: String,
}

impl McpPromptContent {
    fn text(text: impl Into<String>) -> Self {
        Self {
            content_type: "text".to_string(),
            text: text.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPromptResult {
    pub description: String,
    pub messages: Vec<McpPromptMessage>,
}

fn arg(name: &str, description: &str, required: bool) -> McpPromptArgument {
    McpPromptArgument {
        name: name.to_string(),
        description: description.to_string(),
        required,
    }
}

/// Returns the static catalog of MCP prompts exposed by Gitduda.
pub fn list_prompts() -> Vec<McpPrompt> {
    vec![
        McpPrompt {
            name: PROMPT_PRE_PUSH_REVIEW.to_string(),
            description: "Review local changes for security risks, tests/lint, and accidental edits before pushing."
                .to_string(),
            arguments: vec![
                arg(
                    "repo_path",
                    "Absolute path to an open Git repository in Gitduda.",
                    true,
                ),
                arg(
                    "base_ref",
                    "Optional base Git reference to compare against (defaults to HEAD / tracking upstream).",
                    false,
                ),
            ],
        },
        McpPrompt {
            name: PROMPT_TRIAGE_CONFLICTS.to_string(),
            description: "Triage merge or rebase conflicts safely without running destructive Git commands."
                .to_string(),
            arguments: vec![
                arg(
                    "repo_path",
                    "Absolute path to an open Git repository in Gitduda.",
                    true,
                ),
                arg(
                    "onto",
                    "Optional target branch or ref to predict rebase conflicts against.",
                    false,
                ),
            ],
        },
        McpPrompt {
            name: PROMPT_AUDIT_AGENT_TURN.to_string(),
            description: "Audit an AI agent turn by correlating checkpoints, agent sessions, and working diff."
                .to_string(),
            arguments: vec![
                arg(
                    "repo_path",
                    "Absolute path to an open Git repository in Gitduda.",
                    true,
                ),
                arg(
                    "checkpoint_id",
                    "Optional checkpoint identifier to focus the audit on.",
                    false,
                ),
                arg(
                    "session_id",
                    "Optional agent session identifier to correlate during the audit.",
                    false,
                ),
            ],
        },
    ]
}

fn extract_args_map(arguments: Option<&Value>) -> Result<&Map<String, Value>, (i32, String)> {
    match arguments {
        Some(Value::Object(map)) => Ok(map),
        Some(_) => Err((
            ERR_INVALID_PARAMS,
            "Prompt arguments must be a JSON object".to_string(),
        )),
        None => Err((
            ERR_INVALID_PARAMS,
            "Missing required argument: repo_path".to_string(),
        )),
    }
}

fn required_repo_path(args: &Map<String, Value>) -> Result<&str, (i32, String)> {
    let raw = args
        .get("repo_path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                ERR_INVALID_PARAMS,
                "Missing or empty required argument: repo_path".to_string(),
            )
        })?;
    Ok(raw)
}

fn sanitize_optional_arg(
    args: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, (i32, String)> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let cleaned: String = raw
                .chars()
                .filter(|c| !c.is_control())
                .take(MAX_OPTIONAL_ARG_CHARS)
                .collect();
            let trimmed = cleaned.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed.to_string()))
            }
        }
        Some(_) => Err((
            ERR_INVALID_PARAMS,
            format!("Optional argument '{key}' must be a string"),
        )),
    }
}

fn resource_uri(repo_id: &str, kind: &str) -> String {
    format!("gitduda://repo/{repo_id}/{kind}")
}

fn build_user_message(text: String) -> Vec<McpPromptMessage> {
    vec![McpPromptMessage {
        role: "user".to_string(),
        content: McpPromptContent::text(text),
    }]
}

/// Renders a prompt from the catalog after validating arguments and strict open-repo membership.
pub fn get_prompt(
    name: &str,
    arguments: Option<&Value>,
    open_repos: &[String],
) -> Result<McpPromptResult, (i32, String)> {
    if !matches!(
        name,
        PROMPT_PRE_PUSH_REVIEW | PROMPT_TRIAGE_CONFLICTS | PROMPT_AUDIT_AGENT_TURN
    ) {
        return Err((ERR_INVALID_PARAMS, format!("Unknown prompt: {name}")));
    }

    let args = extract_args_map(arguments)?;
    let repo_path = required_repo_path(args)?;
    let canonical_path = resources::validate_open_repo_path(repo_path, open_repos)
        .map_err(|e| (e.code, e.message))?;
    let repo_id = resources::repo_id_for_path(&canonical_path);

    let checkpoints_uri = resource_uri(&repo_id, "checkpoints");
    let agents_uri = resource_uri(&repo_id, "agents");
    let working_diff_uri = resource_uri(&repo_id, "working-diff");

    match name {
        PROMPT_PRE_PUSH_REVIEW => {
            let base_ref = sanitize_optional_arg(args, "base_ref")?;
            let base_scope = base_ref
                .as_deref()
                .unwrap_or("HEAD / tracking upstream branch");
            let text = format!(
                "Perform a thorough pre-push review for the repository at `{canonical_path}`.\n\
                 - Comparison base: `{base_scope}`.\n\
                 - Inspect `{working_diff_uri}` to review staged, unstaged, and untracked changes.\n\
                 - Check for security risks (leaked secrets/tokens, unsafe paths, injection, privilege escalation).\n\
                 - Verify that required lint, formatting, and test checks cover the modified code.\n\
                 - Flag accidental edits, debug leftovers, unintended config changes, or unrelated files before pushing.\n\
                 - Summarize findings ordered by severity with actionable fixes."
            );
            Ok(McpPromptResult {
                description: "Pre-push review checklist grounded in the repository working diff."
                    .to_string(),
                messages: build_user_message(text),
            })
        }
        PROMPT_TRIAGE_CONFLICTS => {
            let onto = sanitize_optional_arg(args, "onto")?;
            let prediction_step = match onto {
                Some(ref target) => format!(
                    "- Call `predict_rebase_conflicts` with `repo_path: \"{canonical_path}\"` and `onto: \"{target}\"` to forecast conflicts before rebasing."
                ),
                None => format!(
                    "- If evaluating an upcoming rebase, call `predict_rebase_conflicts` for `{canonical_path}` against the intended target ref."
                ),
            };
            let text = format!(
                "Triage Git merge/rebase conflicts for the repository at `{canonical_path}`.\n\
                 - Call `get_conflicts` for `{canonical_path}` to inspect active conflicted files and hunks.\n\
                 {prediction_step}\n\
                 - Inspect `{working_diff_uri}` if additional working-tree context is needed.\n\
                 - Preserve all local work: do NOT run destructive Git commands (no `reset --hard`, no `checkout -- .`, no force-push).\n\
                 - Propose a safe, file-by-file resolution plan explaining the intent of both sides."
            );
            Ok(McpPromptResult {
                description: "Safe conflict triage workflow using Gitduda conflict tools."
                    .to_string(),
                messages: build_user_message(text),
            })
        }
        PROMPT_AUDIT_AGENT_TURN => {
            let checkpoint_id = sanitize_optional_arg(args, "checkpoint_id")?;
            let session_id = sanitize_optional_arg(args, "session_id")?;
            let mut filters = Vec::new();
            if let Some(id) = checkpoint_id {
                filters.push(format!("- Focus checkpoint_id: `{id}`."));
            }
            if let Some(id) = session_id {
                filters.push(format!("- Focus session_id: `{id}`."));
            }
            let filter_block = if filters.is_empty() {
                "- Correlate the most recent checkpoint and active/latest agent session."
                    .to_string()
            } else {
                filters.join("\n")
            };
            let text = format!(
                "Audit an AI agent turn in the repository at `{canonical_path}`.\n\
                 {filter_block}\n\
                 - Read `{checkpoints_uri}` to inspect recorded checkpoints and metadata.\n\
                 - Read `{agents_uri}` to correlate active sessions and hook status.\n\
                 - Read `{working_diff_uri}` to verify exact file changes produced in the working tree.\n\
                 - Report scope adherence, unexpected file modifications, potential regressions, and whether rolling back to a checkpoint is advisable."
            );
            Ok(McpPromptResult {
                description:
                    "Audit an AI agent turn across checkpoints, sessions, and working diff."
                        .to_string(),
                messages: build_user_message(text),
            })
        }
        _ => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::ai::mcp::resources::ERR_RESOURCE_NOT_FOUND;
    use crate::test_utils::TestRepo;
    use serde_json::json;

    #[test]
    fn list_prompts_returns_expected_catalog_and_schemas() {
        let prompts = list_prompts();
        assert_eq!(prompts.len(), 3);

        let names: Vec<&str> = prompts.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["pre-push-review", "triage-conflicts", "audit-agent-turn",]
        );

        let pre_push = &prompts[0];
        assert_eq!(pre_push.arguments.len(), 2);
        assert_eq!(pre_push.arguments[0].name, "repo_path");
        assert!(pre_push.arguments[0].required);
        assert_eq!(pre_push.arguments[1].name, "base_ref");
        assert!(!pre_push.arguments[1].required);

        let triage = &prompts[1];
        assert_eq!(triage.arguments.len(), 2);
        assert_eq!(triage.arguments[0].name, "repo_path");
        assert!(triage.arguments[0].required);
        assert_eq!(triage.arguments[1].name, "onto");
        assert!(!triage.arguments[1].required);

        let audit = &prompts[2];
        assert_eq!(audit.arguments.len(), 3);
        assert_eq!(audit.arguments[0].name, "repo_path");
        assert!(audit.arguments[0].required);
        assert_eq!(audit.arguments[1].name, "checkpoint_id");
        assert!(!audit.arguments[1].required);
        assert_eq!(audit.arguments[2].name, "session_id");
        assert!(!audit.arguments[2].required);

        let serialized = serde_json::to_value(&prompts).expect("serialize prompts");
        assert!(serialized.is_array());
    }

    #[test]
    fn pre_push_review_with_and_without_base_ref() {
        let repo = TestRepo::with_initial_commit_named("pre-push-demo");
        let path = repo.path_str();
        let open_repos = vec![path.clone()];
        let expected_id = resources::repo_id_for_path(&path);
        let expected_diff_uri = format!("gitduda://repo/{expected_id}/working-diff");

        let without_opt = get_prompt(
            "pre-push-review",
            Some(&json!({ "repo_path": path })),
            &open_repos,
        )
        .expect("prompt without base_ref");
        assert_eq!(without_opt.messages.len(), 1);
        assert_eq!(without_opt.messages[0].role, "user");
        assert_eq!(without_opt.messages[0].content.content_type, "text");
        assert!(without_opt.messages[0]
            .content
            .text
            .contains(&expected_diff_uri));
        assert!(without_opt.messages[0]
            .content
            .text
            .contains("HEAD / tracking upstream"));

        let with_opt = get_prompt(
            "pre-push-review",
            Some(&json!({ "repo_path": repo.path_str(), "base_ref": "  origin/main\n\r\t " })),
            &open_repos,
        )
        .expect("prompt with base_ref");
        assert!(with_opt.messages[0].content.text.contains("`origin/main`"));
        assert!(with_opt.messages[0]
            .content
            .text
            .contains(&expected_diff_uri));

        let serialized = serde_json::to_value(&with_opt).expect("serialize prompt result");
        assert_eq!(serialized["messages"][0]["content"]["type"], "text");
    }

    #[test]
    fn triage_conflicts_with_and_without_onto() {
        let repo = TestRepo::with_initial_commit_named("triage-demo");
        let path = repo.path_str();
        let open_repos = vec![path.clone()];

        let without_opt = get_prompt(
            "triage-conflicts",
            Some(&json!({ "repo_path": path })),
            &open_repos,
        )
        .expect("prompt without onto");
        let text = &without_opt.messages[0].content.text;
        assert!(text.contains("get_conflicts"));
        assert!(text.contains("predict_rebase_conflicts"));
        assert!(text.contains("destructive"));

        let with_opt = get_prompt(
            "triage-conflicts",
            Some(&json!({ "repo_path": repo.path_str(), "onto": "main" })),
            &open_repos,
        )
        .expect("prompt with onto");
        assert!(with_opt.messages[0].content.text.contains("onto: \"main\""));
    }

    #[test]
    fn audit_agent_turn_includes_all_repo_resource_uris_and_sanitizes_optionals() {
        let repo = TestRepo::with_initial_commit_named("audit-demo");
        let path = repo.path_str();
        let open_repos = vec![path.clone()];
        let expected_id = resources::repo_id_for_path(&path);

        let without_opt = get_prompt(
            "audit-agent-turn",
            Some(&json!({ "repo_path": path })),
            &open_repos,
        )
        .expect("audit prompt without optionals");
        let text = &without_opt.messages[0].content.text;
        assert!(text.contains(&format!("gitduda://repo/{expected_id}/checkpoints")));
        assert!(text.contains(&format!("gitduda://repo/{expected_id}/agents")));
        assert!(text.contains(&format!("gitduda://repo/{expected_id}/working-diff")));

        let oversized = "a".repeat(250);
        let with_opt = get_prompt(
            "audit-agent-turn",
            Some(&json!({
                "repo_path": repo.path_str(),
                "checkpoint_id": "cp-42\n\x07",
                "session_id": oversized
            })),
            &open_repos,
        )
        .expect("audit prompt with optionals");
        let text_opt = &with_opt.messages[0].content.text;
        assert!(text_opt.contains("Focus checkpoint_id: `cp-42`."));
        let expected_truncated = "a".repeat(MAX_OPTIONAL_ARG_CHARS);
        assert!(text_opt.contains(&format!("Focus session_id: `{expected_truncated}`.")));
        assert!(!text_opt.contains(&"a".repeat(MAX_OPTIONAL_ARG_CHARS + 1)));
    }

    #[test]
    fn rejects_unknown_prompt_and_invalid_arguments_with_32602() {
        let repo = TestRepo::with_initial_commit_named("valid-repo");
        let open_repos = vec![repo.path_str()];

        let err = get_prompt(
            "unknown-prompt",
            Some(&json!({ "repo_path": repo.path_str() })),
            &open_repos,
        )
        .unwrap_err();
        assert_eq!(err.0, ERR_INVALID_PARAMS);

        let err = get_prompt("pre-push-review", None, &open_repos).unwrap_err();
        assert_eq!(err.0, ERR_INVALID_PARAMS);

        let err = get_prompt("pre-push-review", Some(&json!({})), &open_repos).unwrap_err();
        assert_eq!(err.0, ERR_INVALID_PARAMS);

        let err = get_prompt(
            "pre-push-review",
            Some(&json!({ "repo_path": "   " })),
            &open_repos,
        )
        .unwrap_err();
        assert_eq!(err.0, ERR_INVALID_PARAMS);

        let err = get_prompt(
            "pre-push-review",
            Some(&json!({ "repo_path": "relative/path" })),
            &open_repos,
        )
        .unwrap_err();
        assert_eq!(err.0, ERR_INVALID_PARAMS);

        let err = get_prompt(
            "pre-push-review",
            Some(&json!({ "repo_path": repo.path_str(), "base_ref": 123 })),
            &open_repos,
        )
        .unwrap_err();
        assert_eq!(err.0, ERR_INVALID_PARAMS);
    }

    #[test]
    fn rejects_unopened_repo_and_empty_open_repos_with_32002() {
        let open_repo = TestRepo::with_initial_commit_named("repo");
        let closed_repo = TestRepo::with_initial_commit_named("repo-secret");

        let err_empty = get_prompt(
            "audit-agent-turn",
            Some(&json!({ "repo_path": open_repo.path_str() })),
            &[],
        )
        .unwrap_err();
        assert_eq!(err_empty.0, ERR_RESOURCE_NOT_FOUND);

        let err_closed = get_prompt(
            "audit-agent-turn",
            Some(&json!({ "repo_path": closed_repo.path_str() })),
            &[open_repo.path_str()],
        )
        .unwrap_err();
        assert_eq!(err_closed.0, ERR_RESOURCE_NOT_FOUND);
        assert_eq!(err_empty.1, err_closed.1);
    }
}
