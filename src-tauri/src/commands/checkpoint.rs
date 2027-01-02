//! Working-tree checkpoints (roadmap 4.1, issue #607).
//!
//! A checkpoint is a snapshot of the working tree — tracked changes AND
//! untracked, non-ignored files — stored as a commit under
//! `refs/gitduda/checkpoints/<id>`. Taking one never touches the index, HEAD
//! or the reflog, so it is safe to take before and after every agent turn.
//! The ref keeps the objects alive; the graph and ref lists skip the
//! namespace (see `utils::internal_refs`).
//!
//! Restoring makes the working tree match the snapshot (removing files created
//! since, never touching ignored files) and leaves HEAD where it is. The index
//! is put back to what was staged when the checkpoint was taken if HEAD has
//! not moved since; otherwise the difference shows as unstaged changes. A
//! restore first takes an automatic "before restore" checkpoint — index
//! included — so it can itself be undone.

use std::path::{Component, Path};

use git2::{
    build::CheckoutBuilder, IndexAddOption, IndexEntry, IndexTime, Oid, Repository, Signature,
};
use serde::Serialize;
use tauri::command;

use crate::error::{GitdudaError, Result};
use crate::models::DiffFile;

pub const CHECKPOINT_REF_PREFIX: &str = "refs/gitduda/checkpoints/";
const MAX_LABEL_LEN: usize = 200;
/// Trailer naming the commit that holds the index (staged state) snapshot.
const INDEX_TRAILER: &str = "Index";

/// A stored checkpoint.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    /// Identifier (the ref name after the prefix).
    pub id: String,
    pub oid: String,
    pub label: String,
    /// Agent session that created it, when taken on an agent's behalf.
    pub session_id: Option<String>,
    /// Agent name that created it, when taken on an agent's behalf.
    pub agent: Option<String>,
    /// HEAD commit when the checkpoint was taken (`None` on an unborn branch).
    pub head_oid: Option<String>,
    /// Branch checked out when the checkpoint was taken.
    pub branch: Option<String>,
    /// Unix timestamp (seconds).
    pub created_at: i64,
    /// Files that differ from HEAD-at-the-time.
    pub files_changed: usize,
}

/// One file in a checkpoint, relative to the HEAD it was taken on.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointFile {
    pub path: String,
    /// "added", "modified", "deleted", "renamed" or "typechange".
    pub status: String,
}

/// Outcome of a restore.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreCheckpointResult {
    pub restored: Checkpoint,
    /// The automatic checkpoint of the state that was replaced.
    pub backup: Checkpoint,
}

fn validate_id(id: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok {
        Ok(())
    } else {
        Err(GitdudaError::OperationFailed(format!(
            "Invalid checkpoint id: {id}"
        )))
    }
}

fn ref_name(id: &str) -> String {
    format!("{CHECKPOINT_REF_PREFIX}{id}")
}

fn signature(repo: &Repository) -> Result<Signature<'static>> {
    Ok(repo
        .signature()
        .or_else(|_| Signature::now("Gitduda", "gitduda@localhost"))?
        .to_owned())
}

fn trailer<'a>(message: &'a str, key: &str) -> Option<&'a str> {
    message.lines().skip(1).find_map(|line| {
        line.strip_prefix(key)
            .and_then(|rest| rest.strip_prefix(": "))
            .map(str::trim)
            .filter(|v| !v.is_empty())
    })
}

/// Snapshot the working tree into a tree object without touching the
/// on-disk index.
fn snapshot_tree(repo: &Repository) -> Result<Oid> {
    if repo.is_bare() {
        return Err(GitdudaError::OperationFailed(
            "Checkpoints need a working tree".to_string(),
        ));
    }
    let mut index = repo.index()?;
    // In-memory only: add everything (respecting .gitignore), drop entries
    // whose files are gone, write the tree, then discard the changes by
    // reloading from disk. index.write() is never called.
    let result = (|| -> std::result::Result<Oid, git2::Error> {
        index.add_all(["*"].iter(), IndexAddOption::DEFAULT, None)?;
        index.update_all(["*"].iter(), None)?;
        index.write_tree_to(repo)
    })();
    index.read(true)?;
    Ok(result?)
}

/// Snapshot the index (what is staged) as a tree OID without creating a commit.
/// `None` when there is nothing staged beyond HEAD, or the index cannot be
/// written as a tree (unresolved conflicts) — a checkpoint must still be taken
/// mid-merge, it just carries no index.
fn snapshot_index_tree(repo: &Repository, head: Option<&git2::Commit<'_>>) -> Result<Option<Oid>> {
    let mut index = repo.index()?;
    index.read(false)?;
    if index.has_conflicts() {
        return Ok(None);
    }
    let Ok(tree_oid) = index.write_tree_to(repo) else {
        return Ok(None);
    };
    let head_tree = head.map(|c| c.tree_id());
    let empty_unborn = head.is_none() && index.is_empty();
    if head_tree == Some(tree_oid) || empty_unborn {
        return Ok(None);
    }
    Ok(Some(tree_oid))
}

/// Commit a previously snapshotted index tree on top of HEAD so a restore can
/// put it back.
fn commit_index_tree(
    repo: &Repository,
    head: Option<&git2::Commit<'_>>,
    tree_oid: Oid,
) -> Result<Oid> {
    let sig = signature(repo)?;
    let tree = repo.find_tree(tree_oid)?;
    let parents: Vec<&git2::Commit<'_>> = head.into_iter().collect();
    Ok(repo.commit(
        None,
        &sig,
        &sig,
        "gitduda checkpoint index",
        &tree,
        &parents,
    )?)
}

/// Return `(tree_oid, index_tree_oid)` of the most recent checkpoint, if any.
fn latest_checkpoint_state(repo: &Repository) -> Result<Option<(Oid, Option<Oid>)>> {
    let mut latest: Option<(i64, String, Oid, Option<Oid>)> = None;
    for reference in repo
        .references_glob(&format!("{CHECKPOINT_REF_PREFIX}*"))?
        .flatten()
    {
        let Ok(name) = reference.name() else {
            continue;
        };
        let id = name.trim_start_matches(CHECKPOINT_REF_PREFIX).to_string();
        if validate_id(&id).is_err() {
            continue;
        }
        let Ok(commit) = reference.peel_to_commit() else {
            continue;
        };
        let created_at = commit.time().seconds();
        let is_newer = match &latest {
            None => true,
            Some((prev_ts, prev_id, _, _)) => {
                created_at > *prev_ts || (created_at == *prev_ts && id > *prev_id)
            }
        };
        if is_newer {
            let index_tree = trailer(commit.message().unwrap_or(""), INDEX_TRAILER)
                .and_then(|s| Oid::from_str(s).ok())
                .and_then(|oid| repo.find_commit(oid).ok())
                .map(|c| c.tree_id());
            latest = Some((created_at, id, commit.tree_id(), index_tree));
        }
    }
    Ok(latest.map(|(_, _, tree_oid, index_tree)| (tree_oid, index_tree)))
}

fn changed_files(repo: &Repository, commit: &git2::Commit<'_>) -> Result<Vec<CheckpointFile>> {
    let tree = commit.tree()?;
    // Parent 0 is HEAD-at-the-time only when there was one; on an unborn
    // branch the sole parent (if any) is the index snapshot.
    let has_head = trailer(commit.message().unwrap_or(""), "Head").is_some();
    let base = match commit.parent_count() {
        0 => None,
        _ if !has_head => None,
        _ => Some(commit.parent(0)?.tree()?),
    };
    let mut diff = repo.diff_tree_to_tree(base.as_ref(), Some(&tree), None)?;
    diff.find_similar(None)?;
    let mut files = Vec::new();
    for delta in diff.deltas() {
        let status = match delta.status() {
            git2::Delta::Added => "added",
            git2::Delta::Deleted => "deleted",
            git2::Delta::Renamed => "renamed",
            git2::Delta::Typechange => "typechange",
            _ => "modified",
        };
        let path = delta
            .new_file()
            .path()
            .or_else(|| delta.old_file().path())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        files.push(CheckpointFile {
            path,
            status: status.to_string(),
        });
    }
    Ok(files)
}

fn checkpoint_from_commit(
    repo: &Repository,
    id: &str,
    commit: &git2::Commit<'_>,
) -> Result<Checkpoint> {
    let message = commit.message().unwrap_or("");
    let label = message.lines().next().unwrap_or("").to_string();
    Ok(Checkpoint {
        id: id.to_string(),
        oid: commit.id().to_string(),
        label,
        session_id: trailer(message, "Session").map(str::to_string),
        agent: trailer(message, "Agent").map(str::to_string),
        head_oid: trailer(message, "Head").map(str::to_string),
        branch: trailer(message, "Branch").map(str::to_string),
        created_at: commit.time().seconds(),
        files_changed: changed_files(repo, commit)?.len(),
    })
}

fn find_checkpoint<'r>(repo: &'r Repository, id: &str) -> Result<git2::Commit<'r>> {
    validate_id(id)?;
    let reference = repo
        .find_reference(&ref_name(id))
        .map_err(|_| GitdudaError::OperationFailed(format!("Checkpoint {id} not found")))?;
    Ok(reference.peel_to_commit()?)
}

fn new_id(repo: &Repository) -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut id = format!("{millis}");
    let mut n = 1;
    // Two checkpoints in the same millisecond (before/after a no-op turn).
    while repo.find_reference(&ref_name(&id)).is_ok() {
        n += 1;
        id = format!("{millis}-{n}");
    }
    id
}

/// Take a checkpoint of `repo`'s working tree with optional agent metadata
/// and deduplication against the most recent checkpoint.
pub fn create_checkpoint_with_options(
    repo: &Repository,
    label: Option<&str>,
    session_id: Option<&str>,
    agent: Option<&str>,
    skip_if_unchanged: bool,
) -> Result<Option<Checkpoint>> {
    if let Some(session) = session_id {
        validate_id(session)
            .map_err(|_| GitdudaError::OperationFailed(format!("Invalid session id: {session}")))?;
    }
    let head_commit = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
    // Before snapshot_tree, which stages everything into the shared in-memory
    // index (and reloads it from disk afterwards).
    let index_tree_oid = snapshot_index_tree(repo, head_commit.as_ref())?;
    let tree_oid = snapshot_tree(repo)?;

    if skip_if_unchanged && latest_checkpoint_state(repo)? == Some((tree_oid, index_tree_oid)) {
        return Ok(None);
    }

    let index_commit = index_tree_oid
        .map(|oid| commit_index_tree(repo, head_commit.as_ref(), oid))
        .transpose()?
        .map(|oid| repo.find_commit(oid))
        .transpose()?;
    let tree = repo.find_tree(tree_oid)?;
    let branch = repo
        .head()
        .ok()
        .filter(|h| h.is_branch())
        .and_then(|h| h.shorthand().ok().map(str::to_string));

    let label = label
        .map(|l| l.lines().next().unwrap_or("").trim().to_string())
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| "Checkpoint".to_string());
    let label: String = label.chars().take(MAX_LABEL_LEN).collect();

    let agent = agent
        .map(|a| a.lines().next().unwrap_or("").trim().to_string())
        .filter(|a| !a.is_empty());

    let mut message = format!("{label}\n\n");
    if let Some(session) = session_id {
        message.push_str(&format!("Session: {session}\n"));
    }
    if let Some(agent_name) = &agent {
        message.push_str(&format!("Agent: {agent_name}\n"));
    }
    if let Some(head) = &head_commit {
        message.push_str(&format!("Head: {}\n", head.id()));
    }
    if let Some(branch) = &branch {
        message.push_str(&format!("Branch: {branch}\n"));
    }
    if let Some(index) = &index_commit {
        message.push_str(&format!("{INDEX_TRAILER}: {}\n", index.id()));
    }

    let sig = signature(repo)?;
    // The index snapshot is a parent too, purely so gc keeps it alive.
    let parents: Vec<&git2::Commit<'_>> = head_commit.iter().chain(index_commit.iter()).collect();
    // update_ref = None: the commit is written without moving HEAD.
    let oid = repo.commit(None, &sig, &sig, &message, &tree, &parents)?;

    let id = new_id(repo);
    repo.reference(&ref_name(&id), oid, false, "gitduda: checkpoint")?;
    let commit = repo.find_commit(oid)?;
    Ok(Some(checkpoint_from_commit(repo, &id, &commit)?))
}

/// Take a checkpoint of `repo`'s working tree.
pub fn create_checkpoint_in(
    repo: &Repository,
    label: Option<&str>,
    session_id: Option<&str>,
) -> Result<Checkpoint> {
    create_checkpoint_with_options(repo, label, session_id, None, false)?
        .ok_or_else(|| GitdudaError::OperationFailed("Failed to create checkpoint".to_string()))
}

/// All checkpoints, newest first.
pub fn list_checkpoints_in(repo: &Repository) -> Result<Vec<Checkpoint>> {
    let mut out = Vec::new();
    for reference in repo
        .references_glob(&format!("{CHECKPOINT_REF_PREFIX}*"))?
        .flatten()
    {
        let Ok(name) = reference.name() else {
            continue;
        };
        let id = name.trim_start_matches(CHECKPOINT_REF_PREFIX).to_string();
        if validate_id(&id).is_err() {
            continue;
        }
        if let Ok(commit) = reference.peel_to_commit() {
            out.push(checkpoint_from_commit(repo, &id, &commit)?);
        }
    }
    out.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(b.id.cmp(&a.id)));
    Ok(out)
}

/// Make the working tree match checkpoint `id`; HEAD stays put.
pub fn restore_checkpoint_in(repo: &Repository, id: &str) -> Result<RestoreCheckpointResult> {
    let target = find_checkpoint(repo, id)?;
    if repo.index()?.has_conflicts() {
        return Err(GitdudaError::OperationFailed(
            "Resolve merge conflicts before restoring a checkpoint".to_string(),
        ));
    }
    let restored = checkpoint_from_commit(repo, id, &target)?;
    let backup = create_checkpoint_in(
        repo,
        Some(&format!("Before restoring \"{}\"", restored.label)),
        None,
    )?;

    let mut checkout = CheckoutBuilder::new();
    checkout.force().remove_untracked(true);
    repo.checkout_tree(target.as_object(), Some(&mut checkout))?;

    // checkout_tree also loaded the snapshot into the index. Put back the
    // index the checkpoint recorded — what was staged — when HEAD is still
    // the commit it was staged against; otherwise (HEAD moved, or an older
    // checkpoint with no index snapshot) reset it to HEAD so the restored
    // state shows up as unstaged changes rather than silently staged ones.
    // Either way the backup above holds the index that was replaced.
    let head_now = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
    let head_now_id = head_now.as_ref().map(|c| c.id().to_string());
    let staged_tree = trailer(target.message().unwrap_or(""), INDEX_TRAILER)
        .filter(|_| restored.head_oid == head_now_id)
        .and_then(|oid| Oid::from_str(oid).ok())
        .and_then(|oid| repo.find_commit(oid).ok())
        .map(|c| c.tree())
        .transpose()?;
    let mut index = repo.index()?;
    match staged_tree.or(head_now.map(|c| c.tree()).transpose()?) {
        Some(tree) => index.read_tree(&tree)?,
        None => index.clear()?,
    }
    index.write()?;

    Ok(RestoreCheckpointResult { restored, backup })
}

fn validate_relative_path(file_path: &str) -> Result<String> {
    if file_path.is_empty() || file_path.contains('\0') {
        return Err(GitdudaError::InvalidPath(format!(
            "Invalid file path: {file_path}"
        )));
    }
    let path = Path::new(file_path);
    if path.is_absolute() {
        return Err(GitdudaError::InvalidPath(format!(
            "Invalid file path: {file_path}"
        )));
    }
    let mut parts: Vec<&str> = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(seg) => {
                let Some(segment) = seg.to_str() else {
                    return Err(GitdudaError::InvalidPath(format!(
                        "Invalid file path: {file_path}"
                    )));
                };
                if segment.is_empty() || segment.eq_ignore_ascii_case(".git") {
                    return Err(GitdudaError::InvalidPath(format!(
                        "Invalid file path: {file_path}"
                    )));
                }
                parts.push(segment);
            }
            Component::ParentDir
            | Component::RootDir
            | Component::Prefix(_)
            | Component::CurDir => {
                return Err(GitdudaError::InvalidPath(format!(
                    "Invalid file path: {file_path}"
                )));
            }
        }
    }
    if parts.is_empty() {
        return Err(GitdudaError::InvalidPath(format!(
            "Invalid file path: {file_path}"
        )));
    }
    Ok(parts.join("/"))
}

fn sync_index_entry(
    repo: &Repository,
    index: &mut git2::Index,
    source_tree: Option<&git2::Tree<'_>>,
    git_path: &str,
) -> Result<()> {
    let path = Path::new(git_path);
    if let Some(entry) = source_tree.and_then(|tree| tree.get_path(path).ok()) {
        let file_size = repo
            .find_blob(entry.id())
            .map(|b| u32::try_from(b.size()).unwrap_or(u32::MAX))
            .unwrap_or(0);
        index.add(&IndexEntry {
            ctime: IndexTime::new(0, 0),
            mtime: IndexTime::new(0, 0),
            dev: 0,
            ino: 0,
            mode: entry.filemode() as u32,
            uid: 0,
            gid: 0,
            file_size,
            id: entry.id(),
            flags: 0,
            flags_extended: 0,
            path: git_path.as_bytes().to_vec(),
        })?;
    } else {
        let _ = index.remove_path(path);
    }
    Ok(())
}

/// Diff two checkpoints, or one checkpoint against the current working tree
/// when `to_id` is `None`.
pub fn diff_checkpoints_in(
    repo: &Repository,
    from_id: &str,
    to_id: Option<&str>,
) -> Result<Vec<DiffFile>> {
    let from_tree = find_checkpoint(repo, from_id)?.tree()?;
    let to_tree = match to_id {
        Some(id) => find_checkpoint(repo, id)?.tree()?,
        None => repo.find_tree(snapshot_tree(repo)?)?,
    };
    let mut diff = repo.diff_tree_to_tree(Some(&from_tree), Some(&to_tree), None)?;
    diff.find_similar(None)?;
    crate::commands::diff::parse_diff(&diff)
}

/// Restore a single file (and its `old_path` in case of rename) from
/// checkpoint `id`, creating an automatic backup checkpoint first.
pub fn restore_checkpoint_file_in(
    repo: &Repository,
    id: &str,
    file_path: &str,
    old_path: Option<&str>,
) -> Result<RestoreCheckpointResult> {
    let workdir = repo.workdir().ok_or_else(|| {
        GitdudaError::OperationFailed("Checkpoints need a working tree".to_string())
    })?;
    let target = find_checkpoint(repo, id)?;
    let git_path = validate_relative_path(file_path)?;
    let mut paths = Vec::new();
    if let Some(old) = old_path {
        let old_git_path = validate_relative_path(old)?;
        if old_git_path != git_path {
            paths.push(old_git_path);
        }
    }
    paths.push(git_path.clone());

    if repo.index()?.has_conflicts() {
        return Err(GitdudaError::OperationFailed(
            "Resolve merge conflicts before restoring a checkpoint".to_string(),
        ));
    }

    let restored = checkpoint_from_commit(repo, id, &target)?;
    let backup = create_checkpoint_in(
        repo,
        Some(&format!(
            "Before restoring \"{git_path}\" from \"{}\"",
            restored.label
        )),
        None,
    )?;

    let target_tree = target.tree()?;
    let head_now = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
    let head_now_id = head_now.as_ref().map(|c| c.id().to_string());
    let head_tree = head_now.as_ref().map(|c| c.tree()).transpose()?;
    let staged_tree = trailer(target.message().unwrap_or(""), INDEX_TRAILER)
        .filter(|_| restored.head_oid == head_now_id)
        .and_then(|oid| Oid::from_str(oid).ok())
        .and_then(|oid| repo.find_commit(oid).ok())
        .map(|c| c.tree())
        .transpose()?;

    let mut path_in_target = Vec::with_capacity(paths.len());
    for p in &paths {
        let in_target = target_tree.get_path(Path::new(p)).is_ok();
        if in_target {
            let mut checkout = CheckoutBuilder::new();
            checkout
                .force()
                .disable_pathspec_match(true)
                .path(Path::new(p))?;
            repo.checkout_tree(target.as_object(), Some(&mut checkout))?;
        } else {
            let full_path = workdir.join(p);
            if let Ok(meta) = std::fs::symlink_metadata(&full_path) {
                if !meta.is_dir() {
                    std::fs::remove_file(&full_path)?;
                }
            }
        }
        path_in_target.push(in_target);
    }

    let mut index = repo.index()?;
    for (p, in_target) in paths.iter().zip(path_in_target) {
        let source_tree = if in_target {
            staged_tree.as_ref().or(head_tree.as_ref())
        } else {
            head_tree.as_ref()
        };
        sync_index_entry(repo, &mut index, source_tree, p)?;
    }
    index.write()?;

    Ok(RestoreCheckpointResult { restored, backup })
}

fn open(path: &str) -> Result<Repository> {
    Ok(Repository::open(Path::new(path))?)
}

#[command]
pub async fn create_checkpoint(
    path: String,
    label: Option<String>,
    session_id: Option<String>,
) -> Result<Checkpoint> {
    crate::utils::blocking_git(move || {
        let repo = open(&path)?;
        create_checkpoint_in(&repo, label.as_deref(), session_id.as_deref())
    })
    .await
}

#[command]
pub async fn list_checkpoints(path: String) -> Result<Vec<Checkpoint>> {
    crate::utils::blocking_git(move || list_checkpoints_in(&open(&path)?)).await
}

#[command]
pub async fn get_checkpoint_files(path: String, id: String) -> Result<Vec<CheckpointFile>> {
    crate::utils::blocking_git(move || {
        let repo = open(&path)?;
        let commit = find_checkpoint(&repo, &id)?;
        changed_files(&repo, &commit)
    })
    .await
}

#[command]
pub async fn diff_checkpoints(
    path: String,
    from_id: String,
    to_id: Option<String>,
) -> Result<Vec<DiffFile>> {
    crate::utils::blocking_git(move || {
        diff_checkpoints_in(&open(&path)?, &from_id, to_id.as_deref())
    })
    .await
}

#[command]
pub async fn restore_checkpoint(path: String, id: String) -> Result<RestoreCheckpointResult> {
    crate::utils::blocking_git(move || restore_checkpoint_in(&open(&path)?, &id)).await
}

#[command]
pub async fn restore_checkpoint_file(
    path: String,
    id: String,
    file_path: String,
    old_path: Option<String>,
) -> Result<RestoreCheckpointResult> {
    crate::utils::blocking_git(move || {
        restore_checkpoint_file_in(&open(&path)?, &id, &file_path, old_path.as_deref())
    })
    .await
}

#[command]
pub async fn delete_checkpoint(path: String, id: String) -> Result<()> {
    crate::utils::blocking_git(move || {
        let repo = open(&path)?;
        validate_id(&id)?;
        let mut reference = repo
            .find_reference(&ref_name(&id))
            .map_err(|_| GitdudaError::OperationFailed(format!("Checkpoint {id} not found")))?;
        reference.delete()?;
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_utils::TestRepo;
    use std::fs;

    #[test]
    fn trailer_ignores_subject_line() {
        assert_eq!(
            trailer("Head: label value\n\nHead: actual value", "Head"),
            Some("actual value")
        );
        assert_eq!(trailer("Head: label value", "Head"), None);
    }

    fn read(t: &TestRepo, name: &str) -> Option<String> {
        fs::read_to_string(t.path.join(name)).ok()
    }

    #[tokio::test]
    async fn create_snapshots_tracked_and_untracked_without_touching_index_or_head() {
        let t = TestRepo::with_initial_commit();
        let head_before = t.head_oid();
        fs::write(t.path.join("README.md"), "edited").unwrap();
        fs::write(t.path.join("new.txt"), "untracked").unwrap();
        fs::write(t.path.join(".gitignore"), "ignored.log\n").unwrap();
        fs::write(t.path.join("ignored.log"), "noise").unwrap();
        let index_before = fs::read(t.path.join(".git/index")).unwrap();

        let cp = create_checkpoint(
            t.path_str(),
            Some("Before turn".into()),
            Some("sess-1".into()),
        )
        .await
        .unwrap();

        assert_eq!(cp.label, "Before turn");
        assert_eq!(cp.session_id.as_deref(), Some("sess-1"));
        assert_eq!(cp.head_oid, Some(head_before.to_string()));
        assert_eq!(cp.branch.as_deref(), Some("main"));
        assert_eq!(t.head_oid(), head_before, "HEAD must not move");
        assert_eq!(
            fs::read(t.path.join(".git/index")).unwrap(),
            index_before,
            "the on-disk index must be untouched"
        );

        let files = get_checkpoint_files(t.path_str(), cp.id.clone())
            .await
            .unwrap();
        let paths: Vec<_> = files
            .iter()
            .map(|f| (f.path.as_str(), f.status.as_str()))
            .collect();
        assert!(paths.contains(&("README.md", "modified")));
        assert!(paths.contains(&("new.txt", "added")));
        assert!(paths.contains(&(".gitignore", "added")));
        assert!(
            !paths.iter().any(|(p, _)| *p == "ignored.log"),
            "ignored files are not captured"
        );
        assert_eq!(cp.files_changed, files.len());

        // The working tree status is unchanged (still untracked / unstaged).
        let repo = t.repo();
        let st = repo.status_file(Path::new("new.txt")).unwrap();
        assert!(st.contains(git2::Status::WT_NEW));
    }

    #[tokio::test]
    async fn checkpoints_are_listed_newest_first_and_hidden_from_history() {
        let t = TestRepo::with_initial_commit();
        let a = create_checkpoint(t.path_str(), Some("first".into()), None)
            .await
            .unwrap();
        fs::write(t.path.join("x.txt"), "x").unwrap();
        let b = create_checkpoint(t.path_str(), Some("second".into()), None)
            .await
            .unwrap();
        assert_ne!(a.id, b.id);

        let list = list_checkpoints(t.path_str()).await.unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, b.id);
        assert_eq!(list[1].id, a.id);

        // Not shown as a ref label in the sidebar/graph.
        let refs = crate::commands::refs::get_refs_by_commit(t.path_str())
            .await
            .unwrap();
        let json = serde_json::to_string(&refs).unwrap();
        assert!(
            !json.contains("refs/gitduda"),
            "checkpoint leaked into refs: {json}"
        );
    }

    #[tokio::test]
    async fn checkpoint_commits_never_appear_in_the_graph_or_search() {
        let t = TestRepo::with_initial_commit();
        fs::write(t.path.join("x.txt"), "x").unwrap();
        let cp = create_checkpoint(t.path_str(), Some("secret-label".into()), None)
            .await
            .unwrap();

        let graph = crate::commands::commit::get_commit_history(
            t.path_str(),
            None,
            Some(100),
            None,
            Some(true),
        )
        .await
        .unwrap();
        assert!(graph.iter().all(|c| c.oid != cp.oid), "checkpoint in graph");
        assert_eq!(
            crate::commands::commit::get_commit_total(t.path_str())
                .await
                .unwrap(),
            1
        );
    }

    #[tokio::test]
    async fn restore_brings_back_the_snapshot_and_removes_later_files() {
        let t = TestRepo::with_initial_commit();
        fs::write(t.path.join("README.md"), "agent turn 1").unwrap();
        fs::write(t.path.join("kept.txt"), "kept").unwrap();
        fs::write(t.path.join(".gitignore"), "build/\n").unwrap();
        let cp = create_checkpoint(t.path_str(), Some("after turn 1".into()), None)
            .await
            .unwrap();

        // Agent turn 2 makes a mess.
        fs::write(t.path.join("README.md"), "agent turn 2").unwrap();
        fs::remove_file(t.path.join("kept.txt")).unwrap();
        fs::write(t.path.join("junk.txt"), "junk").unwrap();
        fs::create_dir_all(t.path.join("build")).unwrap();
        fs::write(t.path.join("build/out.bin"), "artifact").unwrap();
        let head = t.head_oid();

        let result = restore_checkpoint(t.path_str(), cp.id.clone())
            .await
            .unwrap();

        assert_eq!(read(&t, "README.md").as_deref(), Some("agent turn 1"));
        assert_eq!(read(&t, "kept.txt").as_deref(), Some("kept"));
        assert_eq!(
            read(&t, "junk.txt"),
            None,
            "files created after the checkpoint are removed"
        );
        assert_eq!(
            read(&t, "build/out.bin").as_deref(),
            Some("artifact"),
            "ignored files are never touched"
        );
        assert_eq!(t.head_oid(), head, "HEAD stays put");

        // Restored changes are unstaged, not staged.
        let repo = t.repo();
        let st = repo.status_file(Path::new("README.md")).unwrap();
        assert!(st.contains(git2::Status::WT_MODIFIED));
        assert!(!st.contains(git2::Status::INDEX_MODIFIED));

        // The replaced state was backed up and can be restored in turn.
        assert!(result.backup.label.starts_with("Before restoring"));
        restore_checkpoint(t.path_str(), result.backup.id.clone())
            .await
            .unwrap();
        assert_eq!(read(&t, "README.md").as_deref(), Some("agent turn 2"));
        assert_eq!(read(&t, "junk.txt").as_deref(), Some("junk"));
        assert_eq!(read(&t, "kept.txt"), None);
    }

    #[tokio::test]
    async fn restore_works_after_head_moved() {
        let t = TestRepo::with_initial_commit();
        fs::write(t.path.join("a.txt"), "draft").unwrap();
        let cp = create_checkpoint(t.path_str(), None, None).await.unwrap();
        // The agent then commits something else.
        t.create_commit("agent commit", &[("b.txt", "b")]);
        let head = t.head_oid();

        restore_checkpoint(t.path_str(), cp.id).await.unwrap();
        assert_eq!(read(&t, "a.txt").as_deref(), Some("draft"));
        assert_eq!(t.head_oid(), head);
        // b.txt is committed at HEAD but absent from the snapshot: it shows as
        // a working-tree deletion rather than vanishing from history.
        let st = t.repo().status_file(Path::new("b.txt")).unwrap();
        assert!(st.contains(git2::Status::WT_DELETED));
    }

    /// Content of `name` as recorded in the on-disk index.
    fn staged(t: &TestRepo, name: &str) -> Option<String> {
        let repo = t.repo();
        let mut index = repo.index().unwrap();
        index.read(true).unwrap();
        let entry = index.get_path(Path::new(name), 0)?;
        let blob = repo.find_blob(entry.id).unwrap();
        Some(String::from_utf8(blob.content().to_vec()).unwrap())
    }

    #[tokio::test]
    async fn restore_brings_back_staged_only_content() {
        let t = TestRepo::with_initial_commit();
        // Partially staged: the index and the working tree disagree, and the
        // staged version exists nowhere else.
        t.create_file("README.md", "staged");
        t.stage_file("README.md");
        t.create_file("README.md", "worktree");
        let cp = create_checkpoint(t.path_str(), None, None).await.unwrap();
        assert_eq!(cp.files_changed, 1, "index snapshot is not a changed file");

        // Lose the staged version: unstage and edit.
        let repo = t.repo();
        let head_tree = repo.head().unwrap().peel_to_tree().unwrap();
        let mut index = repo.index().unwrap();
        index.read_tree(&head_tree).unwrap();
        index.write().unwrap();
        t.create_file("README.md", "later");

        let result = restore_checkpoint(t.path_str(), cp.id).await.unwrap();
        assert_eq!(read(&t, "README.md").as_deref(), Some("worktree"));
        assert_eq!(staged(&t, "README.md").as_deref(), Some("staged"));

        // And the replaced state comes back too, via the backup.
        restore_checkpoint(t.path_str(), result.backup.id)
            .await
            .unwrap();
        assert_eq!(read(&t, "README.md").as_deref(), Some("later"));
        assert_ne!(staged(&t, "README.md").as_deref(), Some("staged"));
    }

    #[tokio::test]
    async fn undoing_a_restore_brings_back_what_was_staged() {
        let t = TestRepo::with_initial_commit();
        let clean = create_checkpoint(t.path_str(), None, None).await.unwrap();
        t.create_file("README.md", "staged");
        t.stage_file("README.md");
        t.create_file("README.md", "worktree");

        let result = restore_checkpoint(t.path_str(), clean.id).await.unwrap();
        assert_ne!(staged(&t, "README.md").as_deref(), Some("staged"));

        restore_checkpoint(t.path_str(), result.backup.id)
            .await
            .unwrap();
        assert_eq!(read(&t, "README.md").as_deref(), Some("worktree"));
        assert_eq!(staged(&t, "README.md").as_deref(), Some("staged"));
    }

    #[tokio::test]
    async fn staged_snapshot_is_not_reapplied_once_head_moved() {
        let t = TestRepo::with_initial_commit();
        t.create_file("README.md", "staged");
        t.stage_file("README.md");
        let cp = create_checkpoint(t.path_str(), None, None).await.unwrap();
        // Unstage first: the helper commits the whole index.
        let repo = t.repo();
        let head_tree = repo.head().unwrap().peel_to_tree().unwrap();
        let mut index = repo.index().unwrap();
        index.read_tree(&head_tree).unwrap();
        index.write().unwrap();
        t.create_commit("moved", &[("b.txt", "b")]);

        restore_checkpoint(t.path_str(), cp.id).await.unwrap();
        // Staged against a HEAD that is gone: shown unstaged against the new one.
        let st = t.repo().status_file(Path::new("README.md")).unwrap();
        assert!(st.contains(git2::Status::WT_MODIFIED));
        assert!(!st.contains(git2::Status::INDEX_MODIFIED));
    }

    #[tokio::test]
    async fn unborn_branch_with_staged_file_keeps_it_staged() {
        let t = TestRepo::new();
        t.create_file("first.txt", "hello");
        t.stage_file("first.txt");
        let cp = create_checkpoint(t.path_str(), None, None).await.unwrap();
        assert_eq!(cp.head_oid, None);
        assert_eq!(cp.files_changed, 1);

        let repo = t.repo();
        let mut index = repo.index().unwrap();
        index.clear().unwrap();
        index.write().unwrap();

        restore_checkpoint(t.path_str(), cp.id).await.unwrap();
        assert_eq!(staged(&t, "first.txt").as_deref(), Some("hello"));
    }

    #[tokio::test]
    async fn delete_removes_the_ref() {
        let t = TestRepo::with_initial_commit();
        let cp = create_checkpoint(t.path_str(), None, None).await.unwrap();
        assert_eq!(cp.label, "Checkpoint");
        delete_checkpoint(t.path_str(), cp.id.clone())
            .await
            .unwrap();
        assert!(list_checkpoints(t.path_str()).await.unwrap().is_empty());
        assert!(delete_checkpoint(t.path_str(), cp.id).await.is_err());
    }

    #[tokio::test]
    async fn works_on_an_unborn_branch() {
        let t = TestRepo::new();
        fs::write(t.path.join("first.txt"), "hello").unwrap();
        let cp = create_checkpoint(t.path_str(), None, None).await.unwrap();
        assert_eq!(cp.head_oid, None);
        assert_eq!(cp.files_changed, 1);
        fs::write(t.path.join("first.txt"), "changed").unwrap();
        restore_checkpoint(t.path_str(), cp.id).await.unwrap();
        assert_eq!(read(&t, "first.txt").as_deref(), Some("hello"));
    }

    #[tokio::test]
    async fn rejects_bad_ids_and_unknown_checkpoints() {
        let t = TestRepo::with_initial_commit();
        for bad in ["", "../heads/main", "a/b", "x y"] {
            assert!(
                restore_checkpoint(t.path_str(), bad.into()).await.is_err(),
                "{bad:?}"
            );
            assert!(
                delete_checkpoint(t.path_str(), bad.into()).await.is_err(),
                "{bad:?}"
            );
        }
        let err = restore_checkpoint(t.path_str(), "123".into())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("not found"), "{err}");
        assert!(
            create_checkpoint(t.path_str(), None, Some("bad/session".into()))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn multi_line_label_keeps_the_first_line() {
        let t = TestRepo::with_initial_commit();
        let cp = create_checkpoint(t.path_str(), Some("line one\nSession: forged".into()), None)
            .await
            .unwrap();
        assert_eq!(cp.label, "line one");
        assert_eq!(cp.session_id, None, "a label cannot forge trailers");
    }

    #[test]
    fn checkpoint_serializes_camel_case() {
        let cp = Checkpoint {
            id: "1".into(),
            oid: "abc".into(),
            label: "l".into(),
            session_id: Some("s".into()),
            agent: Some("Claude Code".into()),
            head_oid: None,
            branch: None,
            created_at: 1,
            files_changed: 2,
        };
        let json = serde_json::to_string(&cp).unwrap();
        for key in ["sessionId", "agent", "headOid", "createdAt", "filesChanged"] {
            assert!(json.contains(key), "{json}");
        }
    }

    #[tokio::test]
    async fn diff_checkpoints_between_before_and_after_returns_hunks() {
        let t = TestRepo::with_initial_commit();
        fs::write(t.path.join("README.md"), "line 1\nline 2\n").unwrap();
        let before = create_checkpoint(
            t.path_str(),
            Some("Before agent turn".into()),
            Some("sess-diff".into()),
        )
        .await
        .unwrap();

        fs::write(t.path.join("README.md"), "line 1\nline 2 updated\n").unwrap();
        fs::write(t.path.join("added.txt"), "brand new\n").unwrap();
        let after = create_checkpoint(
            t.path_str(),
            Some("After agent turn".into()),
            Some("sess-diff".into()),
        )
        .await
        .unwrap();

        let files = diff_checkpoints(t.path_str(), before.id.clone(), Some(after.id.clone()))
            .await
            .unwrap();
        assert_eq!(files.len(), 2);

        let readme = files.iter().find(|f| f.path == "README.md").unwrap();
        assert_eq!(readme.additions, 1);
        assert_eq!(readme.deletions, 1);
        assert!(!readme.hunks.is_empty());

        let added = files.iter().find(|f| f.path == "added.txt").unwrap();
        assert_eq!(added.additions, 1);
        assert_eq!(added.deletions, 0);
        assert!(!added.hunks.is_empty());
    }

    #[tokio::test]
    async fn diff_checkpoints_against_working_tree_does_not_touch_index() {
        let t = TestRepo::with_initial_commit();
        let before = create_checkpoint(t.path_str(), Some("Before".into()), None)
            .await
            .unwrap();

        fs::write(t.path.join("README.md"), "working tree edit\n").unwrap();
        let index_before = fs::read(t.path.join(".git/index")).unwrap();

        let files = diff_checkpoints(t.path_str(), before.id, None)
            .await
            .unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "README.md");
        assert!(!files[0].hunks.is_empty());
        assert_eq!(
            fs::read(t.path.join(".git/index")).unwrap(),
            index_before,
            "diff against working tree must not mutate the on-disk index"
        );
    }

    #[tokio::test]
    async fn restore_checkpoint_file_restores_nested_file_and_creates_backup() {
        let t = TestRepo::with_initial_commit();
        t.create_commit(
            "add nested file",
            &[("nested/dir/file.txt", "before"), ("other.txt", "other-v1")],
        );
        let cp = create_checkpoint(t.path_str(), Some("Before turn".into()), None)
            .await
            .unwrap();

        fs::write(t.path.join("nested/dir/file.txt"), "after").unwrap();
        fs::write(t.path.join("other.txt"), "other-v2").unwrap();

        let result = restore_checkpoint_file(
            t.path_str(),
            cp.id.clone(),
            "nested/dir/file.txt".into(),
            None,
        )
        .await
        .unwrap();

        assert_eq!(read(&t, "nested/dir/file.txt").as_deref(), Some("before"));
        assert_eq!(
            read(&t, "other.txt").as_deref(),
            Some("other-v2"),
            "unrelated files must remain untouched"
        );
        assert!(result
            .backup
            .label
            .contains("Before restoring \"nested/dir/file.txt\""));

        // Restoring the automatic backup brings back the replaced version.
        restore_checkpoint(t.path_str(), result.backup.id)
            .await
            .unwrap();
        assert_eq!(read(&t, "nested/dir/file.txt").as_deref(), Some("after"));
        assert_eq!(read(&t, "other.txt").as_deref(), Some("other-v2"));
    }

    #[tokio::test]
    async fn restore_checkpoint_file_keeps_untracked_file_untracked_in_index() {
        let t = TestRepo::with_initial_commit();
        fs::write(t.path.join("draft.txt"), "v1").unwrap();
        let cp = create_checkpoint(t.path_str(), Some("With untracked".into()), None)
            .await
            .unwrap();

        fs::write(t.path.join("draft.txt"), "v2").unwrap();

        restore_checkpoint_file(t.path_str(), cp.id, "draft.txt".into(), None)
            .await
            .unwrap();

        assert_eq!(read(&t, "draft.txt").as_deref(), Some("v1"));
        assert_eq!(
            staged(&t, "draft.txt"),
            None,
            "untracked file restored from checkpoint must not be staged in the index"
        );
        let st = t.repo().status_file(Path::new("draft.txt")).unwrap();
        assert!(st.contains(git2::Status::WT_NEW));
    }

    #[tokio::test]
    async fn restore_checkpoint_file_handles_rename_under_single_backup() {
        let t = TestRepo::with_initial_commit();
        t.create_commit("add old", &[("old.txt", "original content")]);
        let cp = create_checkpoint(t.path_str(), Some("Before rename".into()), None)
            .await
            .unwrap();

        fs::remove_file(t.path.join("old.txt")).unwrap();
        fs::write(t.path.join("new.txt"), "original content").unwrap();
        let before_count = list_checkpoints(t.path_str()).await.unwrap().len();

        let result = restore_checkpoint_file(
            t.path_str(),
            cp.id,
            "new.txt".into(),
            Some("old.txt".into()),
        )
        .await
        .unwrap();

        assert_eq!(read(&t, "old.txt").as_deref(), Some("original content"));
        assert_eq!(read(&t, "new.txt"), None);
        assert_eq!(staged(&t, "new.txt"), None);
        assert_eq!(staged(&t, "old.txt").as_deref(), Some("original content"));
        assert_eq!(
            list_checkpoints(t.path_str()).await.unwrap().len(),
            before_count + 1,
            "rename restore must create exactly one backup checkpoint"
        );
        assert!(result.backup.label.starts_with("Before restoring"));
    }

    #[tokio::test]
    async fn restore_checkpoint_file_removes_file_created_after_checkpoint() {
        let t = TestRepo::with_initial_commit();
        let cp = create_checkpoint(t.path_str(), Some("Clean".into()), None)
            .await
            .unwrap();

        t.create_file("created-later.txt", "temp");
        t.stage_file("created-later.txt");

        restore_checkpoint_file(t.path_str(), cp.id, "created-later.txt".into(), None)
            .await
            .unwrap();

        assert_eq!(read(&t, "created-later.txt"), None);
        assert_eq!(staged(&t, "created-later.txt"), None);
    }

    #[tokio::test]
    async fn restore_checkpoint_file_rejects_path_traversal() {
        let t = TestRepo::with_initial_commit();
        let cp = create_checkpoint(t.path_str(), Some("Safe".into()), None)
            .await
            .unwrap();

        for bad in [
            "",
            "../secret",
            "a/../b",
            "/etc/passwd",
            "./README.md",
            ".git/config",
            ".GIT/HEAD",
        ] {
            assert!(
                restore_checkpoint_file(t.path_str(), cp.id.clone(), bad.into(), None)
                    .await
                    .is_err(),
                "expected error for file_path={bad:?}"
            );
            assert!(
                restore_checkpoint_file(
                    t.path_str(),
                    cp.id.clone(),
                    "README.md".into(),
                    Some(bad.into()),
                )
                .await
                .is_err(),
                "expected error for old_path={bad:?}"
            );
        }
        // No backup checkpoints should have been created on rejected paths.
        assert_eq!(list_checkpoints(t.path_str()).await.unwrap().len(), 1);
    }
}
