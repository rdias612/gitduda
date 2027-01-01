//! Search index command handlers
//!
//! Indexes are kept per repository path so multiple open repositories never
//! share (or corrupt) each other's index.

use tauri::command;

use crate::error::{GitdudaError, Result};
use crate::services::commit_index::{
    clear_all_db_files, db_path_for_repo, remove_db_files, storage_info_in_dir, CommitIndex,
    IndexedCommit, SearchIndexStorageInfo, SharedCommitIndex,
};

async fn build_search_index_guarded(
    index_state: &SharedCommitIndex,
    path: String,
    _io_guard: tokio::sync::OwnedRwLockReadGuard<()>,
) -> Result<usize> {
    // Capture the path's generation BEFORE the (slow) blocking build. If the
    // tab is closed or index data is deleted while we build, the generation is
    // bumped and our result is discarded on insert — so a build that started
    // before a close/delete can't clobber the index a later build creates.
    let (start_generation, base_dir) = {
        let guard = index_state.read().await;
        (guard.generation(&path), guard.indexes_dir())
    };

    let path_clone = path.clone();
    let index = tokio::task::spawn_blocking(move || {
        CommitIndex::build_in_dir(&path_clone, base_dir.as_deref())
    })
    .await
    .map_err(|e| GitdudaError::Custom(format!("Index build failed: {}", e)))??;

    let count = index.len();
    let mut guard = index_state.write().await;
    if !guard.insert_if_current(path, index, start_generation) {
        drop(guard);
        // A drop or deletion bumped the generation while we were building, so
        // this index was NOT stored. Report it so the frontend leaves the
        // repo un-ready instead of marking it ready over an empty backend
        // slot — it will rebuild on next activation.
        return Err(GitdudaError::OperationFailed(
            "Search index build superseded by a newer generation".to_string(),
        ));
    }
    Ok(count)
}

/// Build the search index for a repository
#[command]
pub async fn build_search_index(
    index_state: tauri::State<'_, SharedCommitIndex>,
    path: String,
) -> Result<usize> {
    let io_gate = index_state.read().await.io_gate();
    let io_guard = io_gate.read_owned().await;
    build_search_index_guarded(index_state.inner(), path, io_guard).await
}

/// Search the commit index of a specific repository
#[command]
pub async fn search_index(
    index_state: tauri::State<'_, SharedCommitIndex>,
    path: String,
    query: Option<String>,
    author: Option<String>,
    date_from: Option<i64>,
    date_to: Option<i64>,
    limit: Option<usize>,
) -> Result<Vec<IndexedCommit>> {
    let io_gate = index_state.read().await.io_gate();
    let _io_guard = io_gate.read_owned().await;

    let index = {
        let guard = index_state.read().await;
        guard.get(&path).cloned().ok_or_else(|| {
            GitdudaError::OperationFailed("Search index not built yet".to_string())
        })?
    };

    tokio::task::spawn_blocking(move || {
        index.search(
            query.as_deref(),
            author.as_deref(),
            date_from,
            date_to,
            limit,
        )
    })
    .await
    .map_err(|e| GitdudaError::Custom(format!("Index search failed: {}", e)))?
}

/// Refresh the search index of a repository incrementally
#[command]
pub async fn refresh_search_index(
    index_state: tauri::State<'_, SharedCommitIndex>,
    path: String,
) -> Result<usize> {
    let io_gate = index_state.read().await.io_gate();
    let io_guard = io_gate.read_owned().await;

    // Take this repo's index out for updating so the lock isn't held across
    // the blocking revwalk; other repos' indexes stay available meanwhile.
    // Capture the generation with it so a close or deletion during the walk
    // discards the reinsert (same guard as build_search_index).
    let (existing, start_generation) = {
        let mut guard = index_state.write().await;
        (guard.take(&path), guard.generation(&path))
    };

    if let Some(mut index) = existing {
        let path_clone = path.clone();
        let updated = tokio::task::spawn_blocking(move || {
            index.update_incremental(&path_clone)?;
            Ok::<_, GitdudaError>(index)
        })
        .await
        .map_err(|e| GitdudaError::Custom(format!("Index refresh failed: {}", e)))??;

        let count = updated.len();
        let mut guard = index_state.write().await;
        if !guard.insert_if_current(path, updated, start_generation) {
            drop(guard);
            return Err(GitdudaError::OperationFailed(
                "Search index refresh superseded by a newer generation".to_string(),
            ));
        }
        Ok(count)
    } else {
        // No index exists, build from scratch while reusing the held io_guard
        build_search_index_guarded(index_state.inner(), path, io_guard).await
    }
}

/// Drop the search index of a repository from memory (e.g., when its tab is closed).
/// Persisted SQLite files on disk are intentionally preserved for fast reopen.
#[command]
pub async fn drop_search_index(
    index_state: tauri::State<'_, SharedCommitIndex>,
    path: String,
) -> Result<()> {
    let mut guard = index_state.write().await;
    guard.drop_index(&path);
    Ok(())
}

/// Drop a repository's in-memory search index, invalidate in-flight builds, and
/// permanently delete its `<sha256>.db`, `-wal`, and `-shm` files from disk.
#[command]
pub async fn delete_search_index_data(
    index_state: tauri::State<'_, SharedCommitIndex>,
    path: String,
) -> Result<bool> {
    let io_gate = {
        let mut guard = index_state.write().await;
        // Invalidate in-flight builds/refreshes before waiting for active I/O.
        guard.drop_index(&path);
        guard.io_gate()
    };

    // Wait for active build/search/refresh/MCP tasks to release SQLite handles.
    let _io_guard = io_gate.write().await;
    let base_dir = {
        let mut guard = index_state.write().await;
        guard.drop_index(&path);
        guard.indexes_dir()
    };

    let Some(dir) = base_dir else {
        return Ok(false);
    };
    let db_path = db_path_for_repo(&dir, &path);
    tokio::task::spawn_blocking(move || remove_db_files(&db_path))
        .await
        .map_err(|e| GitdudaError::Custom(format!("Failed to delete search index: {}", e)))?
}

/// Drop every in-memory search index, invalidate all in-flight builds, and
/// permanently delete all `.db`, `.db-wal`, and `.db-shm` files from disk.
#[command]
pub async fn clear_all_search_indexes(
    index_state: tauri::State<'_, SharedCommitIndex>,
) -> Result<usize> {
    let io_gate = {
        let mut guard = index_state.write().await;
        // Invalidate in-flight builds/refreshes before waiting for active I/O.
        guard.drop_all_indexes();
        guard.io_gate()
    };

    // Wait for active build/search/refresh/MCP tasks to release SQLite handles.
    let _io_guard = io_gate.write().await;
    let base_dir = {
        let mut guard = index_state.write().await;
        guard.drop_all_indexes();
        guard.indexes_dir()
    };

    let Some(dir) = base_dir else {
        return Ok(0);
    };
    tokio::task::spawn_blocking(move || clear_all_db_files(&dir))
        .await
        .map_err(|e| GitdudaError::Custom(format!("Failed to clear search indexes: {}", e)))?
}

/// Return disk usage information for persisted SQLite FTS5 search indexes.
#[command]
pub async fn get_search_index_storage_info(
    index_state: tauri::State<'_, SharedCommitIndex>,
    current_repo_path: Option<String>,
) -> Result<SearchIndexStorageInfo> {
    let base_dir = index_state.read().await.indexes_dir();
    let Some(dir) = base_dir else {
        return Ok(SearchIndexStorageInfo::default());
    };
    tokio::task::spawn_blocking(move || storage_info_in_dir(&dir, current_repo_path.as_deref()))
        .await
        .map_err(|e| GitdudaError::Custom(format!("Failed to inspect search index storage: {}", e)))
}
