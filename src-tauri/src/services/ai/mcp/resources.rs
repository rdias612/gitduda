//! MCP read-only resources (`gitduda://repo/<id>/*`) with strict open-repo isolation.

use crate::commands::{agent_hooks, agent_sessions, checkpoint};
use crate::utils::blocking_git;
use git2::{Diff, DiffFormat, ErrorCode, Repository, Status, StatusOptions};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::Path;

pub const ERR_INVALID_PARAMS: i32 = -32602;
pub const ERR_RESOURCE_NOT_FOUND: i32 = -32002;
pub const ERR_INTERNAL: i32 = -32603;

const URI_PREFIX: &str = "gitduda://repo/";
const JSON_MIME_TYPE: &str = "application/json";
const MAX_WORKING_DIFF_BYTES: usize = 262_144;
const REPO_NOT_OPEN_MSG: &str = "Repository is not open in Gitduda";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpResource {
    pub uri: String,
    pub name: String,
    pub description: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpResourceContent {
    pub uri: String,
    pub mime_type: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResourceError {
    pub code: i32,
    pub message: String,
}

impl ResourceError {
    fn new(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn invalid_params(msg: impl Into<String>) -> Self {
        Self::new(ERR_INVALID_PARAMS, msg)
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::new(ERR_RESOURCE_NOT_FOUND, msg)
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self::new(ERR_INTERNAL, msg)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResourceKind {
    Checkpoints,
    Agents,
    WorkingDiff,
}

/// Deterministic, URL-safe repository identifier derived from the canonical path.
pub fn repo_id_for_path(path: &str) -> String {
    let canonical = std::fs::canonicalize(path);
    let normalized = match &canonical {
        Ok(p) => p.to_string_lossy().into_owned(),
        Err(_) => path.replace('\\', "/").trim_end_matches('/').to_string(),
    };
    let digest = Sha256::digest(normalized.as_bytes());
    let name = canonical
        .as_deref()
        .unwrap_or_else(|_| Path::new(path))
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let slug = name
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .to_ascii_lowercase();
    let slug = &slug[..slug.len().min(24)].trim_end_matches('-');
    let hex_len = if slug.is_empty() { 8 } else { 6 };
    let hex: String = digest[..hex_len]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if slug.is_empty() {
        hex
    } else {
        format!("{slug}-{hex}")
    }
}

/// Strict open-repository validation shared by `resources/*` and `prompts/*`.
pub(crate) fn validate_open_repo_path(
    repo_path: &str,
    open_repos: &[String],
) -> Result<String, ResourceError> {
    let not_open = || ResourceError::not_found(REPO_NOT_OPEN_MSG);
    if open_repos.is_empty() {
        return Err(not_open());
    }
    if !Path::new(repo_path).is_absolute() {
        return Err(ResourceError::invalid_params("repo_path must be absolute"));
    }
    let canonical = std::fs::canonicalize(repo_path).map_err(|_| not_open())?;
    let is_open = open_repos
        .iter()
        .any(|c| std::fs::canonicalize(c).is_ok_and(|p| p == canonical));
    if !is_open {
        return Err(not_open());
    }
    Repository::open(&canonical).map_err(|_| not_open())?;
    Ok(canonical.to_string_lossy().into_owned())
}

fn resolve_open_repo(repo_id: &str, open_repos: &[String]) -> Result<String, ResourceError> {
    for candidate in open_repos {
        if repo_id_for_path(candidate) == repo_id {
            return validate_open_repo_path(candidate, open_repos);
        }
    }
    Err(ResourceError::not_found(REPO_NOT_OPEN_MSG))
}

fn parse_resource_uri(uri: &str) -> Result<(&str, ResourceKind), ResourceError> {
    if uri.contains(['?', '#', '\\']) {
        return Err(ResourceError::invalid_params("Invalid resource URI"));
    }
    let rest = uri
        .strip_prefix(URI_PREFIX)
        .ok_or_else(|| ResourceError::invalid_params("Invalid resource URI scheme"))?;
    let mut parts = rest.split('/');
    let (Some(id), Some(kind_str), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err(ResourceError::invalid_params("Invalid resource URI"));
    };
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(ResourceError::invalid_params(
            "Invalid repository id in URI",
        ));
    }
    let kind = match kind_str {
        "checkpoints" => ResourceKind::Checkpoints,
        "agents" => ResourceKind::Agents,
        "working-diff" => ResourceKind::WorkingDiff,
        _ => return Err(ResourceError::invalid_params("Unknown resource kind")),
    };
    Ok((id, kind))
}

/// List composite read-only resources for each unique valid open repository.
pub fn list_resources(open_repos: &[String]) -> Vec<McpResource> {
    let mut seen = HashSet::new();
    let mut resources = Vec::new();
    for candidate in open_repos {
        let Ok(canonical) = validate_open_repo_path(candidate, open_repos) else {
            continue;
        };
        let repo_id = repo_id_for_path(&canonical);
        if !seen.insert(repo_id.clone()) {
            continue;
        }
        let name = Path::new(&canonical)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or(&repo_id);
        for (suffix, title, desc) in [
            ("checkpoints", "Checkpoints", "Checkpoints snapshot"),
            ("agents", "Agents", "Active AI agent sessions and hooks"),
            ("working-diff", "Working Diff", "Working tree status & diff"),
        ] {
            resources.push(McpResource {
                uri: format!("{URI_PREFIX}{repo_id}/{suffix}"),
                name: format!("{name} — {title}"),
                description: format!("{desc} for '{name}'"),
                mime_type: JSON_MIME_TYPE.to_string(),
            });
        }
    }
    resources
}

/// Read one of the composite read-only resources for an open repository.
pub async fn read_resource(
    uri: &str,
    open_repos: &[String],
) -> Result<Vec<McpResourceContent>, ResourceError> {
    let (repo_id, kind) = parse_resource_uri(uri)?;
    let repo_path = resolve_open_repo(repo_id, open_repos)?;
    let payload = match kind {
        ResourceKind::Checkpoints => {
            let p = repo_path.clone();
            let checkpoints =
                blocking_git(move || checkpoint::list_checkpoints_in(&Repository::open(&p)?))
                    .await
                    .map_err(|e| {
                        ResourceError::internal(format!("Failed to read checkpoints: {e}"))
                    })?;
            json!({
                "repoId": repo_id, "repoPath": repo_path,
                "count": checkpoints.len(), "checkpoints": checkpoints,
            })
        }
        ResourceKind::Agents => {
            let sessions = agent_sessions::list_agent_sessions(repo_path.clone())
                .await
                .map_err(|e| {
                    ResourceError::internal(format!("Failed to list agent sessions: {e}"))
                })?;
            let p = repo_path.clone();
            let hooks = match blocking_git(move || agent_hooks::status_in(&Repository::open(&p)?))
                .await
            {
                Ok(status) => Some(status),
                Err(err) => {
                    tracing::warn!(repo_path = %repo_path, error = %err, "Failed to read hooks");
                    None
                }
            };
            json!({
                "repoId": repo_id, "repoPath": repo_path,
                "activeCount": sessions.len(), "sessions": sessions, "hooks": hooks,
            })
        }
        ResourceKind::WorkingDiff => read_working_diff_resource(repo_id, &repo_path).await?,
    };
    let text = serde_json::to_string(&payload)
        .map_err(|e| ResourceError::internal(format!("Failed to serialize resource: {e}")))?;
    Ok(vec![McpResourceContent {
        uri: uri.to_string(),
        mime_type: JSON_MIME_TYPE.to_string(),
        text,
    }])
}

fn collect_diff_patch(
    diff: &Diff<'_>,
    used_bytes: &mut usize,
    truncated: &mut bool,
) -> crate::error::Result<String> {
    let mut patch = String::new();
    let res = diff.print(DiffFormat::Patch, |_delta, _hunk, line| {
        if let Ok(content) = std::str::from_utf8(line.content()) {
            let prefix = match line.origin() {
                '+' => "+",
                '-' => "-",
                ' ' => " ",
                _ => "",
            };
            let needed = prefix.len() + content.len();
            if *used_bytes + needed > MAX_WORKING_DIFF_BYTES {
                *truncated = true;
                return false;
            }
            patch.push_str(prefix);
            patch.push_str(content);
            *used_bytes += needed;
        }
        true
    });
    match res {
        Ok(()) => Ok(patch),
        Err(e) if *truncated && e.code() == ErrorCode::User => Ok(patch),
        Err(e) => Err(e.into()),
    }
}

async fn read_working_diff_resource(
    repo_id: &str,
    repo_path: &str,
) -> Result<Value, ResourceError> {
    let repo_id_owned = repo_id.to_string();
    let path_bg = repo_path.to_string();
    blocking_git(move || {
        let repo = Repository::open(&path_bg)?;
        let head = repo.head().ok();
        let branch = head
            .as_ref()
            .filter(|h| h.is_branch())
            .and_then(|h| h.shorthand().ok().map(str::to_string))
            .or_else(|| {
                repo.find_reference("HEAD")
                    .ok()
                    .and_then(|r| r.symbolic_target().ok().flatten().map(str::to_string))
                    .map(|t| t.trim_start_matches("refs/heads/").to_string())
            });
        let head_oid = head
            .as_ref()
            .and_then(|h| h.target())
            .map(|o| o.to_string());
        let head_tree = head.and_then(|h| h.peel_to_tree().ok());

        let mut opts = StatusOptions::new();
        opts.include_untracked(true).recurse_untracked_dirs(true);
        let statuses = repo.statuses(Some(&mut opts))?;
        let (mut staged_files, mut modified_files, mut untracked_files) =
            (Vec::new(), Vec::new(), Vec::new());
        let idx = Status::INDEX_NEW
            | Status::INDEX_MODIFIED
            | Status::INDEX_DELETED
            | Status::INDEX_RENAMED
            | Status::INDEX_TYPECHANGE;
        let wt =
            Status::WT_MODIFIED | Status::WT_DELETED | Status::WT_TYPECHANGE | Status::WT_RENAMED;
        for entry in statuses.iter() {
            let Ok(p) = entry.path() else { continue };
            let s = entry.status();
            if s.intersects(idx) {
                staged_files.push(p.to_string());
            }
            if s.intersects(wt) {
                modified_files.push(p.to_string());
            }
            if s.is_wt_new() {
                untracked_files.push(p.to_string());
            }
        }

        let (mut used_bytes, mut truncated) = (0usize, false);
        let staged_diff = repo.diff_tree_to_index(head_tree.as_ref(), None, None)?;
        let staged_patch = collect_diff_patch(&staged_diff, &mut used_bytes, &mut truncated)?;
        let unstaged_patch = if truncated {
            String::new()
        } else {
            let unstaged_diff = repo.diff_index_to_workdir(None, None)?;
            collect_diff_patch(&unstaged_diff, &mut used_bytes, &mut truncated)?
        };

        Ok(json!({
            "repoId": repo_id_owned, "repoPath": path_bg,
            "branch": branch, "headOid": head_oid,
            "status": { "staged": staged_files, "modified": modified_files, "untracked": untracked_files },
            "staged": staged_patch, "unstaged": unstaged_patch, "truncated": truncated,
        }))
    })
    .await
    .map_err(|e| ResourceError::internal(format!("Failed to read working diff: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_utils::TestRepo;

    #[test]
    fn repo_id_and_uri_parsing() {
        let repo = TestRepo::with_initial_commit_named("My Repo!");
        let id = repo_id_for_path(&repo.path_str());
        assert_eq!(id, repo_id_for_path(&repo.path_str()));
        assert!(id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        let ok_cases = [
            (
                "gitduda://repo/demo-0123456789ab/checkpoints",
                ("demo-0123456789ab", ResourceKind::Checkpoints),
            ),
            (
                "gitduda://repo/demo_1/agents",
                ("demo_1", ResourceKind::Agents),
            ),
            (
                "gitduda://repo/demo-1/working-diff",
                ("demo-1", ResourceKind::WorkingDiff),
            ),
        ];
        for (uri, expected) in ok_cases {
            assert_eq!(parse_resource_uri(uri).unwrap(), expected);
        }
        for bad in [
            "http://repo/demo/checkpoints",
            "gitduda://repo/../checkpoints",
            "gitduda://repo/demo/checkpoints/extra",
            "gitduda://repo/demo/checkpoints?a=1",
            "gitduda://repo/demo/checkpoints#f",
            "gitduda://repo//checkpoints",
            "gitduda://repo/demo/unknown",
        ] {
            let code = parse_resource_uri(bad).unwrap_err().code;
            assert_eq!(code, ERR_INVALID_PARAMS);
        }
    }

    #[test]
    fn list_resources_and_strict_open_repo_validation() {
        assert!(list_resources(&[]).is_empty());
        let repo = TestRepo::with_initial_commit();
        let dotted = repo.path.join(".").to_string_lossy().into_owned();
        let missing = repo.path.join("missing").to_string_lossy().into_owned();
        let res = list_resources(&[repo.path_str(), dotted, missing]);
        assert_eq!(res.len(), 3);
        assert!(res.iter().all(|r| r.mime_type == JSON_MIME_TYPE));
        assert_eq!(res.iter().map(|r| &r.uri).collect::<HashSet<_>>().len(), 3);

        let base = tempfile::TempDir::new().unwrap();
        let (ra, rb) = (base.path().join("repo"), base.path().join("repo-secret"));
        for p in [&ra, &rb] {
            std::fs::create_dir_all(p).unwrap();
            Repository::init(p).unwrap();
        }
        let a_s = ra.to_string_lossy().into_owned();
        let b_s = rb.to_string_lossy().into_owned();
        let open = std::slice::from_ref(&a_s);
        let c_empty = validate_open_repo_path(&a_s, &[]).unwrap_err().code;
        let c_rel = validate_open_repo_path("rel/path", open).unwrap_err().code;
        assert_eq!(
            (c_empty, c_rel),
            (ERR_RESOURCE_NOT_FOUND, ERR_INVALID_PARAMS)
        );
        let e_sib = validate_open_repo_path(&b_s, open).unwrap_err();
        let miss = base.path().join("missing").to_string_lossy().into_owned();
        let e_miss = validate_open_repo_path(&miss, open).unwrap_err();
        assert_eq!(
            (e_sib.code, e_sib.message),
            (ERR_RESOURCE_NOT_FOUND, e_miss.message)
        );
        assert!(validate_open_repo_path(&a_s, open).is_ok());
    }

    async fn read_json(uri: &str, open: &[String]) -> Value {
        let items = read_resource(uri, open).await.unwrap();
        assert_eq!(items[0].mime_type, JSON_MIME_TYPE);
        serde_json::from_str(&items[0].text).unwrap()
    }

    #[tokio::test]
    async fn read_checkpoints_and_agents_are_read_only_and_isolated() {
        let repo = TestRepo::with_initial_commit();
        let open = vec![repo.path_str()];
        let id = repo_id_for_path(&repo.path_str());
        let cp_uri = format!("gitduda://repo/{id}/checkpoints");
        let cp_j = read_json(&cp_uri, &open).await;
        assert_eq!((&cp_j["repoId"], &cp_j["count"]), (&json!(id), &json!(0)));

        let gd = repo.path.join(".git").join("gitduda");
        assert!(!gd.exists());
        let ag_j = read_json(&format!("gitduda://repo/{id}/agents"), &open).await;
        assert!(ag_j["sessions"].is_array() && ag_j["hooks"]["installed"] == false);
        assert!(!gd.exists(), "agents resource must stay read-only");

        let other = TestRepo::with_initial_commit();
        let oid = repo_id_for_path(&other.path_str());
        let other_uri = format!("gitduda://repo/{oid}/checkpoints");
        let c1 = read_resource(&cp_uri, &[]).await.unwrap_err().code;
        let c2 = read_resource(&other_uri, &open).await.unwrap_err().code;
        assert_eq!((c1, c2), (ERR_RESOURCE_NOT_FOUND, ERR_RESOURCE_NOT_FOUND));
    }

    #[tokio::test]
    async fn read_working_diff_handles_unborn_head_and_utf8_truncation() {
        let unborn = TestRepo::new();
        unborn.create_file("staged.txt", "hello unborn\n");
        unborn.stage_file("staged.txt");
        unborn.create_file("untracked.txt", "untracked\n");
        let uid = repo_id_for_path(&unborn.path_str());
        let u_uri = format!("gitduda://repo/{uid}/working-diff");
        let j = read_json(&u_uri, &[unborn.path_str()]).await;
        assert!(j["headOid"].is_null() && j["truncated"] == false);
        assert!(j["staged"].as_str().unwrap().contains("hello unborn"));
        assert_eq!(j["status"]["staged"], json!(["staged.txt"]));
        assert_eq!(j["status"]["untracked"], json!(["untracked.txt"]));

        let repo = TestRepo::with_initial_commit();
        repo.create_file("big.txt", &format!("{}\n", "é".repeat(500)).repeat(300));
        repo.stage_file("big.txt");
        repo.create_file("README.md", "modified unstaged\n");
        let id = repo_id_for_path(&repo.path_str());
        let uri = format!("gitduda://repo/{id}/working-diff");
        let bj = read_json(&uri, &[repo.path_str()]).await;
        assert_eq!(bj["truncated"], true);
        let s = bj["staged"].as_str().unwrap();
        let u = bj["unstaged"].as_str().unwrap();
        assert!(s.len() + u.len() <= MAX_WORKING_DIFF_BYTES && u.is_empty());
    }
}
