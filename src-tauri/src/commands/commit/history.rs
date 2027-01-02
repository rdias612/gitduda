//! Commit history, walk cache, search, and file history commands

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use tauri::command;

use crate::error::{GitdudaError, Result};
use crate::models::{Commit, FileHistoryEntry};

/// Cache the walked order so graph pagination costs O(page size).
struct WalkCache {
    fingerprint: u64,
    oids: Vec<git2::Oid>,
    unpushed: HashSet<git2::Oid>,
    /// Recency marker for LRU eviction — refreshed on every hit
    last_used: std::time::Instant,
}

#[derive(Hash)]
enum WalkScope {
    Repository,
    Branch {
        head: git2::Oid,
        upstream: Option<git2::Oid>,
    },
}

struct WalkPage {
    oids: Vec<git2::Oid>,
    total: usize,
    ahead: usize,
    unpushed_oids: Vec<String>,
}

impl WalkCache {
    fn page(&self, skip: usize, limit: usize) -> WalkPage {
        let oids: Vec<_> = self.oids.iter().skip(skip).take(limit).copied().collect();
        let unpushed_oids = oids
            .iter()
            .filter(|oid| self.unpushed.contains(oid))
            .map(ToString::to_string)
            .collect();
        WalkPage {
            oids,
            total: self.oids.len(),
            ahead: self.unpushed.len(),
            unpushed_oids,
        }
    }
}

const WALK_CACHE_MAX_ENTRIES: usize = 8;
/// Soft global budget for cached OIDs across all repositories (~10 MiB at 20 bytes/Oid).
const WALK_CACHE_MAX_TOTAL_OIDS: usize = 500_000;
const MAX_INSPECTED_COMMITS: usize = 25_000;

type WalkCacheKey = (String, bool); // repository path and whether the walk is scoped to HEAD

fn walk_cache() -> &'static Mutex<HashMap<WalkCacheKey, WalkCache>> {
    static CACHE: OnceLock<Mutex<HashMap<WalkCacheKey, WalkCache>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalize_cache_repo_path(path: &str) -> &str {
    path.trim_end_matches(['/', '\\'])
}

/// Remove all cached commit walks (repository-wide and branch-scoped) for `repo_path`.
pub fn evict_walk_cache(repo_path: &str) {
    let target = normalize_cache_repo_path(repo_path);
    let mut cache = walk_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.retain(|(cached_path, _), _| normalize_cache_repo_path(cached_path) != target);
    if cache.is_empty() {
        cache.shrink_to_fit();
    }
}

/// Drop cached commit walks for a repository (e.g., when its tab is closed).
#[command]
pub async fn drop_walk_cache(path: String) -> Result<()> {
    evict_walk_cache(&path);
    Ok(())
}

/// One consistent snapshot of the repository's ref state: the fingerprint
/// and the walk tips come from the SAME enumeration, so a ref changing
/// between "compute fingerprint" and "seed the walk" can't produce a cache
/// entry whose fingerprint matches a different ref state than its walk.
fn refs_snapshot(repo: &git2::Repository) -> (u64, Vec<git2::Oid>) {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    let mut tips: Vec<git2::Oid> = Vec::new();

    // HEAD is a pseudo-ref that references() does NOT enumerate. It must be
    // a walk tip too: commits created on a detached HEAD are reachable from
    // nothing else and would otherwise vanish from the graph and the total.
    if let Ok(head) = repo.head() {
        head.name().unwrap_or("").hash(&mut hasher);
        if let Ok(commit) = head.peel_to_commit() {
            let oid = commit.id();
            oid.as_bytes().hash(&mut hasher);
            tips.push(oid);
        }
    }

    if let Ok(refs) = repo.references() {
        for reference in refs.flatten() {
            // Checkpoints are Gitduda's bookkeeping, not history the user made.
            if reference.name().is_ok_and(crate::utils::is_internal_ref) {
                continue;
            }
            reference.name().unwrap_or("").hash(&mut hasher);
            if let Ok(commit) = reference.peel_to_commit() {
                let oid = commit.id();
                oid.as_bytes().hash(&mut hasher);
                tips.push(oid);
            }
        }
    }
    (hasher.finish(), tips)
}

/// Get one page and the true total, rebuilding the walk when its tips change.
fn cached_walk_page(
    repo: &git2::Repository,
    path: &str,
    scope: WalkScope,
    skip: usize,
    limit: usize,
) -> Result<WalkPage> {
    let key = (path.to_string(), matches!(scope, WalkScope::Branch { .. }));
    let (fingerprint, tips) = match scope {
        WalkScope::Repository => refs_snapshot(repo),
        WalkScope::Branch { head, .. } => {
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            scope.hash(&mut hasher);
            (hasher.finish(), vec![head])
        }
    };

    // Fast path: serve a warm entry under a short lock
    {
        let mut cache = walk_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = cache.get_mut(&key) {
            if entry.fingerprint == fingerprint {
                entry.last_used = std::time::Instant::now();
                return Ok(entry.page(skip, limit));
            }
        }
    }

    // Cold or stale: walk WITHOUT holding the lock — a multi-second walk on
    // a large repository must not block history/total calls for every OTHER
    // open repository whose entry is warm. A concurrent duplicate walk of
    // the same repo is possible and acceptable (last writer wins with an
    // identical result).
    let mut revwalk = repo.revwalk()?;
    revwalk.set_sorting(git2::Sort::TIME | git2::Sort::TOPOLOGICAL)?;
    // Seed from the SAME snapshot the fingerprint was computed from
    for tip in &tips {
        let _ = revwalk.push(*tip);
    }
    let mut oids: Vec<git2::Oid> = revwalk.flatten().collect();
    oids.shrink_to_fit();

    // Compare reachability, which still identifies the exact outgoing commits
    // if upstream diverged or a merge brought in commits from another lane.
    let mut unpushed = HashSet::new();
    if let WalkScope::Branch {
        head,
        upstream: Some(upstream),
    } = scope
    {
        if head != upstream {
            let mut outgoing = repo.revwalk()?;
            outgoing.push(head)?;
            outgoing.hide(upstream)?;
            unpushed = outgoing.collect::<std::result::Result<_, _>>()?;
        }
    }
    unpushed.shrink_to_fit();

    let entry = WalkCache {
        fingerprint,
        oids,
        unpushed,
        last_used: std::time::Instant::now(),
    };
    let page = entry.page(skip, limit);

    let mut cache = walk_cache().lock().unwrap_or_else(|e| e.into_inner());
    insert_walk_cache_entry(
        &mut cache,
        key,
        entry,
        WALK_CACHE_MAX_ENTRIES,
        WALK_CACHE_MAX_TOTAL_OIDS,
    );

    Ok(page)
}

fn insert_walk_cache_entry(
    cache: &mut HashMap<WalkCacheKey, WalkCache>,
    key: WalkCacheKey,
    entry: WalkCache,
    max_entries: usize,
    max_total_oids: usize,
) {
    // Replace any existing entry for this key first so its OIDs aren't double-counted.
    cache.remove(&key);

    let new_oids = entry.oids.len().saturating_add(entry.unpushed.len());
    let mut total_oids: usize = cache
        .values()
        .map(|e| e.oids.len().saturating_add(e.unpushed.len()))
        .sum();

    while !cache.is_empty()
        && (cache.len() >= max_entries || total_oids.saturating_add(new_oids) > max_total_oids)
    {
        // Evict the least-recently-used entry (HashMap iteration order is
        // arbitrary, so recency is tracked explicitly)
        let Some(lru_key) = cache
            .iter()
            .min_by_key(|(_, entry)| entry.last_used)
            .map(|(key, _)| key.clone())
        else {
            break;
        };
        if let Some(evicted) = cache.remove(&lru_key) {
            total_oids = total_oids
                .saturating_sub(evicted.oids.len().saturating_add(evicted.unpushed.len()));
        }
    }

    cache.insert(key, entry);
}

/// Get commit history
#[command]
pub async fn get_commit_history(
    path: String,
    start_oid: Option<String>,
    limit: Option<usize>,
    skip: Option<usize>,
    all_branches: Option<bool>,
) -> Result<Vec<Commit>> {
    crate::utils::blocking_git(move || {
        let repo = git2::Repository::open(Path::new(&path))?;

        let skip_count = skip.unwrap_or(0);
        let limit_count = limit.unwrap_or(100);

        if all_branches.unwrap_or(false) {
            // All-branches graph walk: served from the cached walk so deep
            // pagination doesn't re-walk from the roots on every page
            let page =
                cached_walk_page(&repo, &path, WalkScope::Repository, skip_count, limit_count)?;
            let commits: Vec<Commit> = page
                .oids
                .into_iter()
                .filter_map(|oid| repo.find_commit(oid).ok().map(|c| Commit::from_git2(&c)))
                .collect();
            return Ok(commits);
        }

        let mut revwalk = repo.revwalk()?;
        revwalk.set_sorting(git2::Sort::TIME | git2::Sort::TOPOLOGICAL)?;

        if let Some(ref oid_str) = start_oid {
            let start = git2::Oid::from_str(oid_str)?;
            revwalk.push(start)?;
        } else {
            let head = match repo.head() {
                Ok(head) => head,
                Err(e) if e.code() == git2::ErrorCode::UnbornBranch => return Ok(vec![]),
                Err(e) => return Err(e.into()),
            };
            let Some(start) = head.target() else {
                return Ok(vec![]);
            };
            revwalk.push(start)?;
        }

        let commits: Vec<Commit> = revwalk
            .skip(skip_count)
            .take(limit_count)
            .filter_map(|oid_result| {
                oid_result
                    .ok()
                    .and_then(|oid| repo.find_commit(oid).ok().map(|c| Commit::from_git2(&c)))
            })
            .collect();

        Ok(commits)
    })
    .await
}

/// Get the total number of commits reachable from any ref (the size of the
/// all-branches graph walk). Served from the same cached walk as
/// `get_commit_history`, so it is O(1) when the cache is warm.
#[command]
pub async fn get_commit_total(path: String) -> Result<usize> {
    crate::utils::blocking_git(move || {
        let repo = git2::Repository::open(Path::new(&path))?;
        Ok(cached_walk_page(&repo, &path, WalkScope::Repository, 0, 0)?.total)
    })
    .await
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchHistoryPage {
    pub commits: Vec<Commit>,
    pub total: usize,
    pub upstream: Option<String>,
    pub ahead: Option<usize>,
    pub unpushed_oids: Vec<String>,
    pub snapshot: String,
}

/// Commit ancestry of the checked-out HEAD, with commits ahead of its upstream.
#[command]
pub async fn get_branch_history(
    path: String,
    limit: usize,
    skip: Option<usize>,
) -> Result<BranchHistoryPage> {
    crate::utils::blocking_git(move || {
        let repo = git2::Repository::open(Path::new(&path))?;
        let head = match repo.head() {
            Ok(head) => head,
            Err(e) if e.code() == git2::ErrorCode::UnbornBranch => {
                return Ok(BranchHistoryPage::default())
            }
            Err(e) => return Err(e.into()),
        };
        let head_oid = head.peel_to_commit()?.id();
        let upstream = if head.is_branch() {
            git2::Branch::wrap(head.clone())
                .upstream()
                .ok()
                .and_then(|branch| {
                    let reference = branch.get();
                    Some((reference.name().ok()?.to_owned(), reference.target()?))
                })
        } else {
            None
        };
        let upstream_oid = upstream.as_ref().map(|(_, oid)| *oid);
        let scope = WalkScope::Branch {
            head: head_oid,
            upstream: upstream_oid,
        };
        let page = cached_walk_page(&repo, &path, scope, skip.unwrap_or(0), limit)?;
        let commits = page
            .oids
            .into_iter()
            .map(|oid| {
                repo.find_commit(oid)
                    .map(|commit| Commit::from_git2(&commit))
            })
            .collect::<std::result::Result<_, _>>()?;
        Ok(BranchHistoryPage {
            commits,
            total: page.total,
            upstream: upstream.map(|(name, _)| name),
            ahead: upstream_oid.map(|_| page.ahead),
            unpushed_oids: page.unpushed_oids,
            snapshot: format!(
                "{}:{head_oid}:{upstream_oid:?}",
                head.name().unwrap_or("HEAD")
            ),
        })
    })
    .await
}

/// Get a single commit by OID
#[command]
pub async fn get_commit(path: String, oid: String) -> Result<Commit> {
    crate::utils::blocking_git(move || {
        let repo = git2::Repository::open(Path::new(&path))?;
        let oid = git2::Oid::from_str(&oid)?;
        let commit = repo
            .find_commit(oid)
            .map_err(|_| GitdudaError::CommitNotFound(oid.to_string()))?;

        Ok(Commit::from_git2(&commit))
    })
    .await
}

/// Search commits with filters
#[command]
#[allow(clippy::too_many_arguments)]
pub async fn search_commits(
    path: String,
    query: Option<String>,
    author: Option<String>,
    date_from: Option<i64>,
    date_to: Option<i64>,
    file_path: Option<String>,
    branch: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<Commit>> {
    crate::utils::blocking_git(move || {
        let repo = git2::Repository::open(Path::new(&path))?;

        let mut revwalk = repo.revwalk()?;
        revwalk.set_sorting(git2::Sort::TIME | git2::Sort::TOPOLOGICAL)?;

        if let Some(ref branch_name) = branch {
            // Push only the specified branch/ref
            let reference = repo
                .resolve_reference_from_short_name(branch_name)
                .map_err(|_| crate::error::GitdudaError::BranchNotFound(branch_name.clone()))?;
            if let Ok(commit) = reference.peel_to_commit() {
                revwalk.push(commit.id())?;
            }
        } else {
            // Push all branch heads for complete search
            for reference in repo.references()?.flatten() {
                if reference.name().is_ok_and(crate::utils::is_internal_ref) {
                    continue;
                }
                if let Ok(commit) = reference.peel_to_commit() {
                    let _ = revwalk.push(commit.id());
                }
            }
        }

        let limit_count = limit.unwrap_or(500);
        let query_lower = query.as_ref().map(|q| q.to_lowercase());
        let author_lower = author.as_ref().map(|a| a.to_lowercase());

        let mut results = Vec::new();

        for oid_result in revwalk.take(MAX_INSPECTED_COMMITS) {
            if results.len() >= limit_count {
                break;
            }

            let oid = match oid_result {
                Ok(oid) => oid,
                Err(_) => continue,
            };

            let commit = match repo.find_commit(oid) {
                Ok(c) => c,
                Err(_) => continue,
            };

            // Check query filter (message, SHA)
            if let Some(ref q) = query_lower {
                let message = commit.message().ok().unwrap_or("").to_lowercase();
                let sha = commit.id().to_string().to_lowercase();
                if !message.contains(q) && !sha.starts_with(q) {
                    continue;
                }
            }

            // Check author filter
            if let Some(ref a) = author_lower {
                let author_name = commit.author().name().ok().unwrap_or("").to_lowercase();
                let author_email = commit.author().email().ok().unwrap_or("").to_lowercase();
                if !author_name.contains(a) && !author_email.contains(a) {
                    continue;
                }
            }

            // Check date range
            let commit_time = commit.time().seconds();
            if let Some(from) = date_from {
                if commit_time < from {
                    continue;
                }
            }
            if let Some(to) = date_to {
                if commit_time > to {
                    continue;
                }
            }

            // Check file path filter
            if let Some(ref fp) = file_path {
                let tree = match commit.tree() {
                    Ok(t) => t,
                    Err(_) => continue,
                };
                let parent_tree = commit.parent(0).ok().and_then(|p| p.tree().ok());

                let mut diff_opts = git2::DiffOptions::new();
                if diff_opts.pathspec(fp).is_err() {
                    continue;
                }

                let diff = match repo.diff_tree_to_tree(
                    parent_tree.as_ref(),
                    Some(&tree),
                    Some(&mut diff_opts),
                ) {
                    Ok(d) => d,
                    Err(_) => continue,
                };

                if diff.deltas().count() == 0 {
                    continue;
                }
            }

            results.push(Commit::from_git2(&commit));
        }

        Ok(results)
    })
    .await
}

/// Get all commits that modified a specific file, each paired with the path
/// the file had in that commit.
///
/// The path is per-entry, not per-request: following a rename backwards means
/// older entries refer to the file under its old name, and a caller that
/// diffed or blamed them under the file's current name would get
/// "File not found in commit" for a commit this very list says touched it.
#[command]
pub async fn get_file_history(
    path: String,
    file_path: String,
    limit: Option<usize>,
    follow_renames: Option<bool>,
) -> Result<Vec<FileHistoryEntry>> {
    crate::utils::blocking_git(move || {
        let repo = git2::Repository::open(Path::new(&path))?;

        let mut revwalk = repo.revwalk()?;
        // TOPOLOGICAL as well as TIME. Following a rename rewrites current_path
        // when the walk REACHES the renaming commit, so every commit before the
        // rename must be visited after it. Sorting by time alone does not
        // guarantee that — commits made within the same second (a scripted commit,
        // a rebase, an import) tie, and a tie can put the renaming commit last, by
        // which point the pre-rename history has already been tested against the
        // new name and discarded. Topological order makes children precede parents
        // no matter what the timestamps say.
        revwalk.set_sorting(git2::Sort::TIME | git2::Sort::TOPOLOGICAL)?;

        // Start from HEAD
        let head_ref = match repo.head() {
            Ok(head) => head,
            Err(e) if e.code() == git2::ErrorCode::UnbornBranch => return Ok(vec![]),
            Err(e) => return Err(e.into()),
        };
        let Some(head) = head_ref.target() else {
            return Ok(vec![]);
        };
        revwalk.push(head)?;

        let limit_count = limit.unwrap_or(500);
        let should_follow = follow_renames.unwrap_or(true);
        let mut entries: Vec<FileHistoryEntry> = Vec::new();
        let mut current_path = file_path.clone();

        for oid_result in revwalk.take(MAX_INSPECTED_COMMITS) {
            if entries.len() >= limit_count {
                break;
            }

            let oid = match oid_result {
                Ok(oid) => oid,
                Err(_) => continue,
            };

            let commit = match repo.find_commit(oid) {
                Ok(c) => c,
                Err(_) => continue,
            };

            if commit.parent_count() > 1 {
                continue;
            }

            let tree = match commit.tree() {
                Ok(t) => t,
                Err(_) => continue,
            };

            // Check if file exists in this commit
            let file_in_commit = tree.get_path(std::path::Path::new(&current_path)).is_ok();

            if !file_in_commit && !should_follow {
                continue;
            }

            // Get parent tree for diff
            let parent_tree = commit.parent(0).ok().and_then(|p| p.tree().ok());

            // Create diff options
            let mut diff_opts = git2::DiffOptions::new();
            diff_opts.disable_pathspec_match(true);
            if diff_opts.pathspec(&current_path).is_err() {
                continue;
            }

            let diff = match repo.diff_tree_to_tree(
                parent_tree.as_ref(),
                Some(&tree),
                Some(&mut diff_opts),
            ) {
                Ok(d) => d,
                Err(_) => continue,
            };

            // Check if file was modified in this commit
            let mut file_modified;
            let mut renamed_from: Option<String> = None;

            if should_follow {
                // The pathspec above filters deltas at diff-GENERATION time, so at
                // the commit that renamed old -> current this diff holds only the
                // Added(current) half. find_similar had no Deleted(old) to pair it
                // with, delta.status() was therefore never Renamed, renamed_from
                // was never set, and the walk stopped dead at the rename — the one
                // thing follow_renames exists to get past.
                //
                // Detect the modification from the cheap filtered diff, then pay
                // for an UNFILTERED diff only where a rename could actually be
                // hiding: the commit that introduces the path. That is once per
                // rename, not once per commit.
                let introduced_here = diff.deltas().any(|d| {
                    d.status() == git2::Delta::Added || d.status() == git2::Delta::Renamed
                });
                file_modified = diff.deltas().count() > 0;

                // `if let Ok`, not an early `continue`: the filtered diff has
                // already established the file was touched by this commit. Skipping
                // the iteration on a failed diff dropped the commit from the
                // history entirely — losing a real entry to report a rename we
                // could not look for. Without the unfiltered diff we simply do not
                // detect a rename here, and the walk stops following the path,
                // which is the old behaviour rather than a missing commit.
                if introduced_here {
                    if let Ok(mut unfiltered) =
                        repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None)
                    {
                        let mut find_opts = git2::DiffFindOptions::new();
                        find_opts.renames(true);
                        find_opts.copies(false);
                        let _ = unfiltered.find_similar(Some(&mut find_opts));

                        for delta in unfiltered.deltas() {
                            if delta.status() != git2::Delta::Renamed {
                                continue;
                            }
                            let is_ours = delta
                                .new_file()
                                .path()
                                .is_some_and(|p| p.to_string_lossy() == current_path);
                            if is_ours {
                                file_modified = true;
                                if let Some(old_file) = delta.old_file().path() {
                                    renamed_from = Some(old_file.to_string_lossy().to_string());
                                }
                                break;
                            }
                        }
                    }
                }
            } else {
                file_modified = diff.deltas().count() > 0;
            }

            if file_modified {
                // Recorded BEFORE the rename is followed: at the renaming commit
                // the file already exists in that commit's tree under the NEW
                // name, so the new name is the right path there. Only commits
                // older than the rename get the old name. This is also the
                // historical path a caller restoring the file to this commit must
                // use — the file's CURRENT name is not in that commit's tree at
                // all before the rename.
                entries.push(FileHistoryEntry {
                    commit: Commit::from_git2(&commit),
                    path_at_commit: current_path.clone(),
                });

                // Follow the rename backwards
                if let Some(old_path) = renamed_from {
                    current_path = old_path;
                }
            }
        }

        Ok(entries)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_utils::TestRepo;
    use std::time::{Duration, Instant};

    fn synthetic_entry(oid_count: usize, age_secs: u64) -> WalkCache {
        let mut oids = Vec::with_capacity(oid_count);
        for i in 0..oid_count {
            let mut bytes = [0u8; 20];
            bytes[..8].copy_from_slice(&(i as u64).to_be_bytes());
            oids.push(git2::Oid::from_bytes(&bytes).unwrap());
        }
        oids.shrink_to_fit();
        WalkCache {
            fingerprint: oid_count as u64,
            oids,
            unpushed: HashSet::new(),
            last_used: Instant::now() - Duration::from_secs(age_secs),
        }
    }

    #[tokio::test]
    async fn test_drop_walk_cache_evicts_target_repo_only() {
        let repo_a = TestRepo::with_initial_commit();
        let repo_b = TestRepo::with_initial_commit();

        // Populate both Repository-scoped and Branch-scoped cache entries for both repos.
        let _ = get_commit_history(repo_a.path_str(), None, Some(10), Some(0), Some(true))
            .await
            .unwrap();
        let _ = get_branch_history(repo_a.path_str(), 10, None)
            .await
            .unwrap();
        let _ = get_commit_history(repo_b.path_str(), None, Some(10), Some(0), Some(true))
            .await
            .unwrap();

        {
            let cache = walk_cache().lock().unwrap_or_else(|e| e.into_inner());
            assert!(cache.contains_key(&(repo_a.path_str(), false)));
            assert!(cache.contains_key(&(repo_a.path_str(), true)));
            assert!(cache.contains_key(&(repo_b.path_str(), false)));
        }

        // Drop with a trailing slash to verify path normalization.
        drop_walk_cache(format!("{}/", repo_a.path_str()))
            .await
            .unwrap();

        {
            let cache = walk_cache().lock().unwrap_or_else(|e| e.into_inner());
            assert!(!cache.contains_key(&(repo_a.path_str(), false)));
            assert!(!cache.contains_key(&(repo_a.path_str(), true)));
            assert!(cache.contains_key(&(repo_b.path_str(), false)));
        }

        drop_walk_cache(repo_b.path_str()).await.unwrap();
    }

    #[test]
    fn test_walk_cache_evicts_lru_by_entry_count_and_oid_budget() {
        let mut cache = HashMap::new();

        // Insert 2 entries totaling 150 OIDs with a budget of 200 OIDs.
        insert_walk_cache_entry(
            &mut cache,
            ("/repo/oldest".to_string(), false),
            synthetic_entry(80, 30),
            8,
            200,
        );
        insert_walk_cache_entry(
            &mut cache,
            ("/repo/middle".to_string(), false),
            synthetic_entry(70, 20),
            8,
            200,
        );
        assert_eq!(cache.len(), 2);

        // Inserting 100 more OIDs exceeds the 200-OID budget, so the LRU entry ("oldest") is evicted.
        insert_walk_cache_entry(
            &mut cache,
            ("/repo/newest".to_string(), false),
            synthetic_entry(100, 5),
            8,
            200,
        );
        assert!(!cache.contains_key(&("/repo/oldest".to_string(), false)));
        assert!(cache.contains_key(&("/repo/middle".to_string(), false)));
        assert!(cache.contains_key(&("/repo/newest".to_string(), false)));

        // Entry-count cap (max_entries = 2) evicts the next LRU ("middle").
        insert_walk_cache_entry(
            &mut cache,
            ("/repo/extra".to_string(), false),
            synthetic_entry(10, 1),
            2,
            200,
        );
        assert_eq!(cache.len(), 2);
        assert!(!cache.contains_key(&("/repo/middle".to_string(), false)));
        assert!(cache.contains_key(&("/repo/newest".to_string(), false)));
        assert!(cache.contains_key(&("/repo/extra".to_string(), false)));
    }
}
