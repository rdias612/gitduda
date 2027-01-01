//! Persistent SQLite FTS5 commit search index with BM25 ranking.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;

use crate::error::{GitdudaError, Result};

/// Ceiling on how many commits an index holds, shared by the full build and the
/// incremental refresh so one cannot outgrow the other.
const MAX_INDEXED_COMMITS: usize = 100_000;

/// Maximum number of repository indexes kept resident in memory. Evicting an
/// index only drops its in-memory handle — the persistent SQLite files stay
/// on disk, so an evicted repo reopens from the cache on next use.
const MAX_RESIDENT_INDEXES: usize = 8;

/// Maximum number of changed file paths indexed per commit.
const MAX_DIFF_FILES: usize = 100;

/// Commits collected in memory and written per SQLite transaction while
/// indexing, so peak memory stays flat regardless of repository size.
#[cfg(not(test))]
const INDEX_BATCH_SIZE: usize = 1_000;
#[cfg(test)]
const INDEX_BATCH_SIZE: usize = 3;

/// Bumped whenever the on-disk layout changes; older databases are migrated in
/// `init_schema`.
const SCHEMA_VERSION: i64 = 3;

/// An indexed commit for fast search.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedCommit {
    pub oid: String,
    pub short_oid: String,
    pub summary: String,
    pub author_name: String,
    pub author_email: String,
    pub author_date: i64,
    pub parent_count: usize,
    #[serde(default)]
    pub matched_files: Vec<String>,
    #[serde(default)]
    pub score: Option<f64>,
}

/// Internal row captured from git2 before batch insertion into SQLite.
struct CommitRecord {
    oid: String,
    short_oid: String,
    summary: String,
    body: String,
    author_name: String,
    author_email: String,
    author_date: i64,
    parent_count: i64,
    files_text: String,
}

/// Persistent SQLite FTS5 commit index for a single repository.
///
/// Wraps `rusqlite::Connection` in `Arc<Mutex<Connection>>` so the index is
/// `Clone + Send + Sync` and callers can clone a lightweight handle out of the
/// async `RwLock` before running blocking SQLite queries via `spawn_blocking`.
#[derive(Clone)]
pub struct CommitIndex {
    conn: Arc<Mutex<Connection>>,
    repo_path: String,
    base_dir: Option<PathBuf>,
}

impl CommitIndex {
    /// Open or create a persistent SQLite FTS5 index for `repo_path` inside `base_dir`.
    /// A database file that reports `SQLITE_CORRUPT`/`SQLITE_NOTADB` (garbage
    /// bytes, truncated file, foreign format) is deleted together with its
    /// WAL sidecars and rebuilt once from the repository — the index is a
    /// cache, so losing it costs one rewalk, not data.
    pub fn open_persistent(repo_path: &str, base_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(base_dir)?;
        let db_path = db_path_for_repo(base_dir, repo_path);
        let conn = match open_and_init(&db_path) {
            Ok(conn) => conn,
            Err(err) if is_corrupt_db_error(&err) => {
                tracing::warn!(
                    "Commit index for {repo_path} is corrupt; deleting and rebuilding: {err}"
                );
                // The failed connection was dropped inside `open_and_init`,
                // so no handle blocks the removal (relevant on Windows).
                if let Err(remove_err) = remove_db_files(&db_path) {
                    tracing::warn!(
                        "Failed to remove corrupt commit index {}: {}",
                        db_path.display(),
                        remove_err
                    );
                    return Err(err);
                }
                open_and_init(&db_path)?
            }
            Err(err) => return Err(err),
        };

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            repo_path: repo_path.to_string(),
            base_dir: Some(base_dir.to_path_buf()),
        })
    }

    /// Open an in-memory SQLite FTS5 index (used in unit tests and fallback mode).
    pub fn open_in_memory(repo_path: &str) -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        init_schema(&conn)?;

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            repo_path: repo_path.to_string(),
            base_dir: None,
        })
    }

    /// Build an in-memory index from a repository path.
    pub fn build(repo_path: &str) -> Result<Self> {
        Self::build_in_dir(repo_path, None)
    }

    /// Open (persistent when `base_dir` is `Some`, otherwise in-memory) and
    /// index all reachable commits not yet present in the SQLite database.
    pub fn build_in_dir(repo_path: &str, base_dir: Option<&Path>) -> Result<Self> {
        let mut index = match base_dir {
            Some(dir) => Self::open_persistent(repo_path, dir)?,
            None => Self::open_in_memory(repo_path)?,
        };
        index.index_missing_commits(repo_path)?;
        Ok(index)
    }

    /// Search the index with optional FTS5 query, SHA prefix lookup, and
    /// structured filters (`author`, `date_from`, `date_to`).
    pub fn search(
        &self,
        query: Option<&str>,
        author: Option<&str>,
        date_from: Option<i64>,
        date_to: Option<i64>,
        limit: Option<usize>,
    ) -> Result<Vec<IndexedCommit>> {
        let limit = limit.unwrap_or(500);
        if limit == 0 {
            return Ok(Vec::new());
        }

        let trimmed_query = query.map(str::trim).filter(|q| !q.is_empty());
        let author_pattern = author
            .map(str::trim)
            .filter(|a| !a.is_empty())
            .map(|a| format!("%{}%", escape_like_pattern(&a.to_lowercase())));

        let conn = self.lock_conn()?;

        let Some(raw_query) = trimmed_query else {
            return search_structured_only(
                &conn,
                author_pattern.as_deref(),
                date_from,
                date_to,
                limit,
            );
        };

        let mut results = Vec::new();
        let mut seen_oids = HashSet::new();

        // When the query looks like a hexadecimal SHA prefix (4..=40 hex chars),
        // prioritize prefix matches against `commits_meta.oid`.
        if is_sha_prefix(raw_query) {
            let sha_matches = search_by_sha_prefix(
                &conn,
                raw_query,
                author_pattern.as_deref(),
                date_from,
                date_to,
                limit,
            )?;
            for commit in sha_matches {
                if seen_oids.insert(commit.oid.clone()) {
                    results.push(commit);
                }
            }
        }

        if results.len() < limit {
            let fts_matches = search_fts_with_fallback(
                &conn,
                raw_query,
                author_pattern.as_deref(),
                date_from,
                date_to,
                limit,
            )?;

            for commit in fts_matches {
                if results.len() >= limit {
                    break;
                }
                if seen_oids.insert(commit.oid.clone()) {
                    results.push(commit);
                }
            }
        }

        Ok(results)
    }

    /// Incrementally update the index with new commits from `repo_path`.
    pub fn update_incremental(&mut self, repo_path: &str) -> Result<usize> {
        // If this index was built for a different repository, rebuild for the
        // target repository instead of merging unrelated histories.
        if self.repo_path != repo_path {
            let rebuilt = Self::build_in_dir(repo_path, self.base_dir.as_deref())?;
            let count = rebuilt.len();
            *self = rebuilt;
            return Ok(count);
        }

        let added = self.index_missing_commits(repo_path)?;
        self.repo_path = repo_path.to_string();
        Ok(added)
    }

    /// Number of indexed commits.
    pub fn len(&self) -> usize {
        match self.count_commits() {
            Ok(count) => count,
            Err(err) => {
                tracing::warn!("Failed to count indexed commits: {}", err);
                0
            }
        }
    }

    /// Whether the index is empty.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn count_commits(&self) -> Result<usize> {
        let conn = self.lock_conn()?;
        let count: i64 =
            conn.query_row("SELECT COUNT(*) FROM commits_meta", [], |row| row.get(0))?;
        Ok(usize::try_from(count).unwrap_or(0))
    }

    /// Cheap schema probe used to detect a handle whose database turned
    /// corrupt after opening: preparing a query against `commits_meta`
    /// reads the schema without scanning rows, so empty indexes pass.
    fn probe(&self) -> Result<()> {
        let conn = self.lock_conn()?;
        conn.prepare("SELECT 1 FROM commits_meta LIMIT 1")?;
        Ok(())
    }

    fn lock_conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| GitdudaError::OperationFailed("Search index lock poisoned".to_string()))
    }

    /// Walk all visible refs in `repo_path`, skip commits already stored in
    /// SQLite, extract changed file paths without patch/symbol parsing, and
    /// insert the new commits in fixed-size batches, one transaction each.
    fn index_missing_commits(&mut self, repo_path: &str) -> Result<usize> {
        let existing_oids = {
            let conn = self.lock_conn()?;
            load_existing_oids(&conn)?
        };
        let existing_count = existing_oids.len();

        let repo = git2::Repository::open(repo_path)?;
        let mut revwalk = repo.revwalk()?;

        let tips = crate::utils::visible_ref_tips(&repo)?;
        for (_name, oid) in &tips {
            revwalk.push(*oid)?;
        }

        // Incremental frontier: hide the ancestors of every ref tip recorded
        // by the last complete walk. Hiding the union (not per-ref pairings)
        // stays correct across force-push, rebase, and branch renames —
        // rewritten commits are not ancestors of the old tips, so they are
        // still walked and indexed. Falls back to a full walk when no
        // frontier was recorded or a recorded OID no longer exists.
        let prev_refs = {
            let conn = self.lock_conn()?;
            load_indexed_refs(&conn)?
        };
        if let Some(hide_oids) = incremental_hide_oids(existing_count, &prev_refs, &repo) {
            for oid in hide_oids {
                revwalk.hide(oid)?;
            }
        }
        revwalk.set_sorting(git2::Sort::TIME)?;

        let mut batch = Vec::with_capacity(INDEX_BATCH_SIZE);
        let mut inserted = 0usize;
        let mut walked = 0usize;
        let mut saw_walk_error = false;

        for oid_result in revwalk.take(MAX_INDEXED_COMMITS) {
            walked += 1;
            let oid = match oid_result {
                Ok(o) => o,
                Err(_) => {
                    saw_walk_error = true;
                    continue;
                }
            };

            if existing_oids.contains(&oid) {
                continue;
            }
            let oid_str = oid.to_string();

            let commit = match repo.find_commit(oid) {
                Ok(c) => c,
                Err(_) => continue,
            };

            let short_oid = oid_str[..7.min(oid_str.len())].to_string();
            let summary = commit.summary().ok().flatten().unwrap_or("").to_string();
            let body = commit.body().ok().flatten().unwrap_or("").to_string();
            let author = commit.author();
            let author_name = author.name().ok().unwrap_or("").to_string();
            let author_email = author.email().ok().unwrap_or("").to_string();
            let author_date = author.when().seconds();
            let parent_count = i64::try_from(commit.parent_count()).unwrap_or(0);
            let files_text = extract_changed_files(&repo, &commit);

            batch.push(CommitRecord {
                oid: oid_str,
                short_oid,
                summary,
                body,
                author_name,
                author_email,
                author_date,
                parent_count,
                files_text,
            });

            if batch.len() >= INDEX_BATCH_SIZE {
                inserted += self.insert_batch(&batch)?;
                batch.clear();
            }
        }

        if !batch.is_empty() {
            inserted += self.insert_batch(&batch)?;
        }

        // Only a complete walk may advance the recorded frontier: a walk
        // truncated by MAX_INDEXED_COMMITS or marred by errors could hide
        // commits that were never indexed. The frontier is synced after the
        // batches commit, so a crash before this point simply re-walks.
        let total = existing_count + inserted;
        if walked < MAX_INDEXED_COMMITS && !saw_walk_error && total <= MAX_INDEXED_COMMITS {
            self.sync_indexed_refs(&tips)?;
        }

        if inserted == 0 {
            return Ok(0);
        }

        self.trim_to_limit(total)?;
        self.release_memory();
        Ok(inserted)
    }

    /// Replace the recorded ref frontier with the tips seen by a complete walk.
    fn sync_indexed_refs(&self, tips: &[(String, git2::Oid)]) -> Result<()> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM indexed_refs", [])?;
        for (name, oid) in tips {
            tx.execute(
                "INSERT INTO indexed_refs (ref_name, oid) VALUES (?1, ?2)",
                params![name, oid.to_string()],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Write one batch in its own transaction and return how many rows were
    /// new. The `commits_meta` triggers keep `commits_fts` in sync.
    fn insert_batch(&self, batch: &[CommitRecord]) -> Result<usize> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;

        let mut inserted = 0usize;
        {
            let mut insert_meta = tx.prepare_cached(
                "INSERT OR IGNORE INTO commits_meta (
                    oid, short_oid, summary, body, author_name, author_email,
                    author_date, parent_count, files_text
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )?;

            for record in batch {
                inserted += insert_meta.execute(params![
                    record.oid,
                    record.short_oid,
                    record.summary,
                    record.body,
                    record.author_name,
                    record.author_email,
                    record.author_date,
                    record.parent_count,
                    record.files_text,
                ])?;
            }
        }

        tx.commit()?;
        Ok(inserted)
    }

    /// Drop the oldest commits once the index exceeds `MAX_INDEXED_COMMITS`.
    fn trim_to_limit(&self, total: usize) -> Result<()> {
        if total <= MAX_INDEXED_COMMITS {
            return Ok(());
        }
        let max_commits = i64::try_from(MAX_INDEXED_COMMITS).unwrap_or(i64::MAX);
        let conn = self.lock_conn()?;
        conn.execute(
            "DELETE FROM commits_meta WHERE oid IN (
                SELECT oid FROM commits_meta
                ORDER BY author_date DESC
                LIMIT -1 OFFSET ?1
            )",
            params![max_commits],
        )?;
        Ok(())
    }

    /// Truncate the WAL and hand SQLite's page caches back to the allocator
    /// after a bulk write. Best effort: a busy checkpoint is not an error.
    fn release_memory(&self) {
        let Ok(conn) = self.lock_conn() else {
            return;
        };
        if let Err(err) = conn.execute_batch(
            "PRAGMA wal_checkpoint(TRUNCATE);
             PRAGMA shrink_memory;",
        ) {
            tracing::warn!("Failed to release commit index memory: {}", err);
        }
    }

    #[cfg(test)]
    fn contains_oid(&self, oid: &str) -> bool {
        let Ok(conn) = self.lock_conn() else {
            return false;
        };
        conn.query_row(
            "SELECT 1 FROM commits_meta WHERE oid = ?1 LIMIT 1",
            params![oid],
            |_| Ok(()),
        )
        .is_ok()
    }
}

/// Open the on-disk index file and initialize its schema. Any connection
/// opened here is dropped by the caller on error, before it may delete files.
fn open_and_init(db_path: &Path) -> Result<Connection> {
    let conn = Connection::open(db_path)?;
    init_schema(&conn)?;
    Ok(conn)
}

/// True when the error is `SQLITE_CORRUPT` (11) or `SQLITE_NOTADB` (26) —
/// extended codes share these primary codes in their low byte.
pub(crate) fn is_corrupt_db_error(err: &GitdudaError) -> bool {
    matches!(
        err,
        GitdudaError::Database(rusqlite::Error::SqliteFailure(ffi, _))
            if matches!(ffi.extended_code & 0xFF, 11 | 26)
    )
}

/// Compute `<base_dir>/<sha256(canonical_repo_path)>.db`.
pub(crate) fn db_path_for_repo(base_dir: &Path, repo_path: &str) -> PathBuf {
    let canonical = std::fs::canonicalize(repo_path).unwrap_or_else(|_| PathBuf::from(repo_path));
    let canonical_str = canonical.to_string_lossy();

    let mut hasher = Sha256::new();
    hasher.update(canonical_str.as_bytes());
    let digest = hasher.finalize();

    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }

    base_dir.join(format!("{hex}.db"))
}

/// Initialize SQLite pragmas, metadata table, date index, and the external-content
/// FTS5 table (migrating databases created before it existed).
fn init_schema(conn: &Connection) -> Result<()> {
    // Small page cache, no mmap and a bounded journal keep the resident size of
    // an idle index close to its working set instead of its file size.
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 3000;
        PRAGMA synchronous = NORMAL;
        PRAGMA cache_size = -1024;
        PRAGMA mmap_size = 0;
        PRAGMA journal_size_limit = 4194304;
        PRAGMA temp_store = FILE;

        CREATE TABLE IF NOT EXISTS commits_meta (
            oid TEXT PRIMARY KEY,
            short_oid TEXT NOT NULL,
            summary TEXT NOT NULL,
            body TEXT NOT NULL,
            author_name TEXT NOT NULL,
            author_email TEXT NOT NULL,
            author_date INTEGER NOT NULL,
            parent_count INTEGER NOT NULL,
            files_text TEXT NOT NULL,
            author TEXT GENERATED ALWAYS AS (TRIM(author_name || ' ' || author_email)) VIRTUAL,
            files TEXT GENERATED ALWAYS AS (files_text) VIRTUAL
        );

        CREATE INDEX IF NOT EXISTS idx_commits_meta_author_date
            ON commits_meta (author_date DESC);

        CREATE TABLE IF NOT EXISTS indexed_refs (
            ref_name TEXT PRIMARY KEY,
            oid TEXT NOT NULL
        );
        ",
    )?;

    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version < 2 {
        migrate_to_external_content_fts(conn)?;
    }
    if version < SCHEMA_VERSION {
        // v3 adds only `indexed_refs` (created above); an empty table makes
        // the next walk a full one that then records the ref frontier.
        conn.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION};"))?;
    }
    Ok(())
}

/// Replace the self-contained `commits_fts` table (which stored a second copy
/// of every message, author and file list) with an external-content one that
/// indexes `commits_meta` in place, and rebuild it from the existing rows.
///
/// The FTS rowid is the `commits_meta` rowid. That is stable as long as the
/// database is never `VACUUM`ed, which nothing here does.
fn migrate_to_external_content_fts(conn: &Connection) -> Result<()> {
    let has_generated_columns: bool = conn.query_row(
        "SELECT COUNT(*) = 2 FROM pragma_table_xinfo('commits_meta')
         WHERE name IN ('author', 'files')",
        [],
        |row| row.get(0),
    )?;

    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(
        "
        DROP TRIGGER IF EXISTS commits_meta_ai;
        DROP TRIGGER IF EXISTS commits_meta_ad;
        DROP TABLE IF EXISTS commits_fts;
        ",
    )?;
    if !has_generated_columns {
        tx.execute_batch(
            "
            ALTER TABLE commits_meta ADD COLUMN author TEXT
                GENERATED ALWAYS AS (TRIM(author_name || ' ' || author_email)) VIRTUAL;
            ALTER TABLE commits_meta ADD COLUMN files TEXT
                GENERATED ALWAYS AS (files_text) VIRTUAL;
            ",
        )?;
    }
    tx.execute_batch(
        "
        CREATE VIRTUAL TABLE commits_fts USING fts5(
            summary,
            body,
            author,
            files,
            content = 'commits_meta',
            content_rowid = 'rowid',
            tokenize = 'porter unicode61 remove_diacritics 2'
        );

        CREATE TRIGGER commits_meta_ai AFTER INSERT ON commits_meta BEGIN
            INSERT INTO commits_fts (rowid, summary, body, author, files)
            VALUES (
                new.rowid, new.summary, new.body,
                TRIM(new.author_name || ' ' || new.author_email), new.files_text
            );
        END;

        CREATE TRIGGER commits_meta_ad AFTER DELETE ON commits_meta BEGIN
            INSERT INTO commits_fts (commits_fts, rowid, summary, body, author, files)
            VALUES (
                'delete', old.rowid, old.summary, old.body,
                TRIM(old.author_name || ' ' || old.author_email), old.files_text
            );
        END;

        INSERT INTO commits_fts (commits_fts) VALUES ('rebuild');

        PRAGMA user_version = 2;
        ",
    )?;
    tx.commit()?;
    Ok(())
}

/// Ref frontier recorded by the last complete walk (`indexed_refs` table).
fn load_indexed_refs(conn: &Connection) -> Result<HashMap<String, String>> {
    let mut stmt = conn.prepare("SELECT ref_name, oid FROM indexed_refs")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut refs = HashMap::new();
    for row in rows {
        let (name, oid) = row?;
        refs.insert(name, oid);
    }
    Ok(refs)
}

/// OIDs to hide from the revwalk for an incremental pass, or `None` for a
/// full walk. Applicable only when a previous complete walk recorded a
/// frontier, the index is below the commit cap (a capped index may be
/// missing ancestors of the frontier), and every recorded OID still exists
/// in the object database (it may have been pruned after a force-push).
fn incremental_hide_oids(
    existing_count: usize,
    prev_refs: &HashMap<String, String>,
    repo: &git2::Repository,
) -> Option<Vec<git2::Oid>> {
    if prev_refs.is_empty() || existing_count >= MAX_INDEXED_COMMITS {
        return None;
    }
    let mut hide = Vec::with_capacity(prev_refs.len());
    let mut seen = HashSet::new();
    for oid_str in prev_refs.values() {
        let oid = git2::Oid::from_str(oid_str).ok()?;
        if repo.find_commit(oid).is_err() {
            return None;
        }
        if seen.insert(oid) {
            hide.push(oid);
        }
    }
    Some(hide)
}

fn load_existing_oids(conn: &Connection) -> Result<HashSet<git2::Oid>> {
    let mut stmt = conn.prepare("SELECT oid FROM commits_meta")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut oids = HashSet::new();
    for oid in rows {
        if let Ok(parsed) = git2::Oid::from_str(&oid?) {
            oids.insert(parsed);
        }
    }
    Ok(oids)
}

/// Extract changed file paths for a commit via tree-to-tree diff deltas only
/// (no patch generation, no blob loading, no symbol parsing).
fn extract_changed_files(repo: &git2::Repository, commit: &git2::Commit<'_>) -> String {
    let Ok(tree) = commit.tree() else {
        return String::new();
    };
    let parent_tree = if commit.parent_count() > 0 {
        commit.parent(0).ok().and_then(|p| p.tree().ok())
    } else {
        None
    };

    let mut diff_opts = git2::DiffOptions::new();
    diff_opts.skip_binary_check(true);

    let Ok(diff) = repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), Some(&mut diff_opts))
    else {
        return String::new();
    };

    let mut files = Vec::new();
    for delta in diff.deltas().take(MAX_DIFF_FILES) {
        let path = delta.new_file().path().or_else(|| delta.old_file().path());
        if let Some(p) = path {
            let path_str = p.to_string_lossy();
            if !path_str.is_empty() {
                files.push(path_str.into_owned());
            }
        }
    }

    files.join("\n")
}

fn is_sha_prefix(query: &str) -> bool {
    (4..=40).contains(&query.len()) && query.bytes().all(|b| b.is_ascii_hexdigit())
}

fn escape_like_pattern(input: &str) -> String {
    let mut escaped = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn escape_fts5_query(raw: &str) -> Option<String> {
    let tokens: Vec<String> = raw
        .split_whitespace()
        .filter(|t| !t.is_empty())
        .map(|token| format!("\"{}\"", token.replace('"', "\"\"")))
        .collect();
    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" "))
    }
}

fn extract_file_match_terms(query: &str) -> Vec<String> {
    let mut terms = Vec::new();
    for raw_token in query.split_whitespace() {
        if matches!(raw_token, "AND" | "OR" | "NOT" | "NEAR") {
            continue;
        }

        let token = if let Some(rest) = raw_token.strip_prefix("files:") {
            rest
        } else if raw_token.starts_with("summary:")
            || raw_token.starts_with("body:")
            || raw_token.starts_with("author:")
        {
            continue;
        } else {
            raw_token
        };

        let cleaned = token.trim_matches(['"', '*', '(', ')']);
        if cleaned.len() >= 2 {
            terms.push(cleaned.to_lowercase());
        }
    }
    terms
}

fn compute_matched_files(files_text: &str, query: &str) -> Vec<String> {
    if files_text.is_empty() {
        return Vec::new();
    }
    let terms = extract_file_match_terms(query);
    if terms.is_empty() {
        return Vec::new();
    }

    files_text
        .lines()
        .filter(|file| {
            let lower = file.to_lowercase();
            terms.iter().any(|term| lower.contains(term.as_str()))
        })
        .map(ToString::to_string)
        .collect()
}

fn append_structured_filters(
    sql: &mut String,
    params: &mut Vec<Value>,
    table_alias: &str,
    author_pattern: Option<&str>,
    date_from: Option<i64>,
    date_to: Option<i64>,
) {
    if let Some(pattern) = author_pattern {
        let _ = write!(
            sql,
            " AND (LOWER({table_alias}.author_name) LIKE ? ESCAPE '\\' OR LOWER({table_alias}.author_email) LIKE ? ESCAPE '\\')"
        );
        params.push(Value::Text(pattern.to_string()));
        params.push(Value::Text(pattern.to_string()));
    }
    if let Some(from) = date_from {
        let _ = write!(sql, " AND {table_alias}.author_date >= ?");
        params.push(Value::Integer(from));
    }
    if let Some(to) = date_to {
        let _ = write!(sql, " AND {table_alias}.author_date <= ?");
        params.push(Value::Integer(to));
    }
}

fn search_structured_only(
    conn: &Connection,
    author_pattern: Option<&str>,
    date_from: Option<i64>,
    date_to: Option<i64>,
    limit: usize,
) -> Result<Vec<IndexedCommit>> {
    let mut sql = String::from(
        "SELECT m.oid, m.short_oid, m.summary, m.author_name, m.author_email,
                m.author_date, m.parent_count
         FROM commits_meta m
         WHERE 1 = 1",
    );
    let mut params = Vec::new();
    append_structured_filters(
        &mut sql,
        &mut params,
        "m",
        author_pattern,
        date_from,
        date_to,
    );
    sql.push_str(" ORDER BY m.author_date DESC LIMIT ?");
    params.push(Value::Integer(i64::try_from(limit).unwrap_or(i64::MAX)));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(params.iter()), |row| {
        let parent_count: i64 = row.get(6)?;
        Ok(IndexedCommit {
            oid: row.get(0)?,
            short_oid: row.get(1)?,
            summary: row.get(2)?,
            author_name: row.get(3)?,
            author_email: row.get(4)?,
            author_date: row.get(5)?,
            parent_count: usize::try_from(parent_count).unwrap_or(0),
            matched_files: Vec::new(),
            score: None,
        })
    })?;

    let mut results = Vec::new();
    for item in rows {
        results.push(item?);
    }
    Ok(results)
}

fn search_by_sha_prefix(
    conn: &Connection,
    sha_prefix: &str,
    author_pattern: Option<&str>,
    date_from: Option<i64>,
    date_to: Option<i64>,
    limit: usize,
) -> Result<Vec<IndexedCommit>> {
    let mut sql = String::from(
        "SELECT m.oid, m.short_oid, m.summary, m.author_name, m.author_email,
                m.author_date, m.parent_count
         FROM commits_meta m
         WHERE m.oid LIKE ? ESCAPE '\\'",
    );
    let mut params = vec![Value::Text(format!(
        "{}%",
        escape_like_pattern(&sha_prefix.to_ascii_lowercase())
    ))];
    append_structured_filters(
        &mut sql,
        &mut params,
        "m",
        author_pattern,
        date_from,
        date_to,
    );
    sql.push_str(" ORDER BY m.author_date DESC LIMIT ?");
    params.push(Value::Integer(i64::try_from(limit).unwrap_or(i64::MAX)));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(params.iter()), |row| {
        let parent_count: i64 = row.get(6)?;
        Ok(IndexedCommit {
            oid: row.get(0)?,
            short_oid: row.get(1)?,
            summary: row.get(2)?,
            author_name: row.get(3)?,
            author_email: row.get(4)?,
            author_date: row.get(5)?,
            parent_count: usize::try_from(parent_count).unwrap_or(0),
            matched_files: Vec::new(),
            score: None,
        })
    })?;

    let mut results = Vec::new();
    for item in rows {
        results.push(item?);
    }
    Ok(results)
}

fn execute_fts_query(
    conn: &Connection,
    fts_expr: &str,
    original_query: &str,
    author_pattern: Option<&str>,
    date_from: Option<i64>,
    date_to: Option<i64>,
    limit: usize,
) -> rusqlite::Result<Vec<IndexedCommit>> {
    let mut sql = String::from(
        "SELECT m.oid, m.short_oid, m.summary, m.author_name, m.author_email,
                m.author_date, m.parent_count, m.files_text,
                bm25(commits_fts, 10.0, 4.0, 3.0, 2.0) AS rank
         FROM commits_fts
         JOIN commits_meta m ON m.rowid = commits_fts.rowid
         WHERE commits_fts MATCH ?",
    );
    let mut params = vec![Value::Text(fts_expr.to_string())];
    append_structured_filters(
        &mut sql,
        &mut params,
        "m",
        author_pattern,
        date_from,
        date_to,
    );
    sql.push_str(" ORDER BY rank ASC, m.author_date DESC LIMIT ?");
    params.push(Value::Integer(i64::try_from(limit).unwrap_or(i64::MAX)));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(params.iter()), |row| {
        let parent_count: i64 = row.get(6)?;
        let files_text: String = row.get(7)?;
        let rank: f64 = row.get(8)?;
        Ok(IndexedCommit {
            oid: row.get(0)?,
            short_oid: row.get(1)?,
            summary: row.get(2)?,
            author_name: row.get(3)?,
            author_email: row.get(4)?,
            author_date: row.get(5)?,
            parent_count: usize::try_from(parent_count).unwrap_or(0),
            matched_files: compute_matched_files(&files_text, original_query),
            score: Some(rank),
        })
    })?;

    let mut results = Vec::new();
    for item in rows {
        results.push(item?);
    }
    Ok(results)
}

fn search_fts_with_fallback(
    conn: &Connection,
    raw_query: &str,
    author_pattern: Option<&str>,
    date_from: Option<i64>,
    date_to: Option<i64>,
    limit: usize,
) -> Result<Vec<IndexedCommit>> {
    match execute_fts_query(
        conn,
        raw_query,
        raw_query,
        author_pattern,
        date_from,
        date_to,
        limit,
    ) {
        Ok(results) => Ok(results),
        Err(first_err) => {
            let Some(escaped) = escape_fts5_query(raw_query) else {
                return Ok(Vec::new());
            };
            if escaped == raw_query {
                return Err(first_err.into());
            }
            execute_fts_query(
                conn,
                &escaped,
                raw_query,
                author_pattern,
                date_from,
                date_to,
                limit,
            )
            .map_err(Into::into)
        }
    }
}

/// Summary of persisted SQLite FTS5 search index files on disk.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexStorageInfo {
    pub index_count: usize,
    pub total_bytes: u64,
    pub current_repo_indexed: bool,
    pub current_repo_bytes: u64,
}

fn sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

fn is_sqlite_index_file(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    name.ends_with(".db") || name.ends_with(".db-wal") || name.ends_with(".db-shm")
}

fn remove_file_if_exists(path: &Path) -> Result<bool> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.into()),
    }
}

/// Remove `<db>`, `<db>-wal`, and `<db>-shm` if present. Returns `true` if at
/// least one file was deleted.
pub fn remove_db_files(db_path: &Path) -> Result<bool> {
    let mut removed_any = false;
    for candidate in [
        db_path.to_path_buf(),
        sidecar_path(db_path, "-wal"),
        sidecar_path(db_path, "-shm"),
    ] {
        if remove_file_if_exists(&candidate)? {
            removed_any = true;
        }
    }
    Ok(removed_any)
}

/// Remove all `.db`, `.db-wal`, and `.db-shm` files inside `base_dir`, leaving
/// any unrelated files untouched. Returns the number of `.db` files deleted.
pub fn clear_all_db_files(base_dir: &Path) -> Result<usize> {
    let entries = match std::fs::read_dir(base_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(err) => return Err(err.into()),
    };

    let mut removed_db_count = 0usize;
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        if !path.is_file() || !is_sqlite_index_file(&path) {
            continue;
        }
        let is_main_db = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.ends_with(".db"));
        if remove_file_if_exists(&path)? && is_main_db {
            removed_db_count += 1;
        }
    }
    Ok(removed_db_count)
}

/// Inspect disk usage of persisted SQLite FTS5 index files in `base_dir`.
pub fn storage_info_in_dir(
    base_dir: &Path,
    current_repo_path: Option<&str>,
) -> SearchIndexStorageInfo {
    let mut info = SearchIndexStorageInfo::default();
    let Ok(entries) = std::fs::read_dir(base_dir) else {
        return info;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() || !is_sqlite_index_file(&path) {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            info.total_bytes += meta.len();
        }
        if path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.ends_with(".db"))
        {
            info.index_count += 1;
        }
    }

    if let Some(repo_path) = current_repo_path {
        let db_path = db_path_for_repo(base_dir, repo_path);
        for candidate in [
            db_path.clone(),
            sidecar_path(&db_path, "-wal"),
            sidecar_path(&db_path, "-shm"),
        ] {
            if let Ok(meta) = std::fs::metadata(&candidate) {
                if meta.is_file() {
                    info.current_repo_indexed = true;
                    info.current_repo_bytes += meta.len();
                }
            }
        }
    }

    info
}

/// Commit index store: the per-path indexes, generation counters, the optional
/// base directory where persistent SQLite index files live, and an `io_gate`
/// that lets disk deletion wait for active SQLite connections to close (avoiding
/// sharing violations on Windows and post-delete recreation races).
///
/// Lock order: whenever both are acquired, lock `io_gate` BEFORE `CommitIndexStore`.
#[derive(Default)]
pub struct CommitIndexStore {
    indexes: HashMap<String, CommitIndex>,
    generations: HashMap<String, u64>,
    global_generation: u64,
    indexes_dir: Option<PathBuf>,
    io_gate: Arc<RwLock<()>>,
    /// Per-path locks serializing index builds/refreshes for the same repo.
    /// Builds for different repos still run concurrently. Entries live as
    /// long as the store (like `generations`); removing one while a caller
    /// waits on it would let a third caller start a parallel build.
    build_locks: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    /// Monotonic counter + per-path recency stamps for LRU eviction. Behind a
    /// `Mutex` so `get()` (called under the store read lock) can stamp access
    /// without requiring a store write lock on every search.
    last_access: Mutex<(u64, HashMap<String, u64>)>,
}

impl CommitIndexStore {
    /// Configure the base directory for persistent SQLite FTS5 index files.
    pub fn set_indexes_dir(&mut self, dir: PathBuf) {
        self.indexes_dir = Some(dir);
    }

    /// Base directory for persistent SQLite FTS5 index files, if configured.
    pub fn indexes_dir(&self) -> Option<PathBuf> {
        self.indexes_dir.clone()
    }

    /// Shared I/O gate coordinating readers/builders with destructive file deletions.
    pub fn io_gate(&self) -> Arc<RwLock<()>> {
        Arc::clone(&self.io_gate)
    }

    /// Lock serializing builds/refreshes for one path, created on demand.
    /// Callers must NOT hold the store lock while awaiting this lock, so the
    /// brief store write taken here is always released before the await.
    pub fn build_lock_for(&mut self, path: &str) -> Arc<tokio::sync::Mutex<()>> {
        Arc::clone(
            self.build_locks
                .entry(path.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    /// Current generation for a path (sum of global and per-path counters).
    pub fn generation(&self, path: &str) -> u64 {
        self.global_generation + self.generations.get(path).copied().unwrap_or(0)
    }

    /// Insert an index for a path only if `expected_generation` still matches
    /// the current generation — i.e. the path was not dropped while this
    /// index was being built. Returns true if the index was stored.
    pub fn insert_if_current(
        &mut self,
        path: String,
        index: CommitIndex,
        expected_generation: u64,
    ) -> bool {
        if self.generation(&path) != expected_generation {
            return false;
        }
        self.touch(&path);
        self.indexes.insert(path.clone(), index);
        self.evict_lru_except(&path);
        true
    }

    /// Stamp `path` as most recently used (best effort if the lock is poisoned).
    fn touch(&self, path: &str) {
        if let Ok(mut acc) = self.last_access.lock() {
            acc.0 += 1;
            let stamp = acc.0;
            acc.1.insert(path.to_string(), stamp);
        }
    }

    /// Drop least-recently-used resident indexes until within
    /// `MAX_RESIDENT_INDEXES`, never evicting `keep`. Eviction does not bump
    /// the victim's generation and does not touch files on disk: in-flight
    /// clones keep their connection alive, and the repo reopens from its
    /// persistent cache on next use.
    fn evict_lru_except(&mut self, keep: &str) {
        while self.indexes.len() > MAX_RESIDENT_INDEXES {
            let victim = {
                let Ok(acc) = self.last_access.lock() else {
                    return;
                };
                self.indexes
                    .keys()
                    .filter(|key| key.as_str() != keep)
                    .min_by_key(|key| acc.1.get(*key).copied().unwrap_or(0))
                    .cloned()
            };
            let Some(victim) = victim else { return };
            self.indexes.remove(&victim);
            if let Ok(mut acc) = self.last_access.lock() {
                acc.1.remove(&victim);
            }
        }
    }

    /// Take a path's index out for updating (used by incremental refresh).
    pub fn take(&mut self, path: &str) -> Option<CommitIndex> {
        if let Ok(mut acc) = self.last_access.lock() {
            acc.1.remove(path);
        }
        self.indexes.remove(path)
    }

    /// Look up a path's index (for searching). Stamps recency for LRU.
    pub fn get(&self, path: &str) -> Option<&CommitIndex> {
        let index = self.indexes.get(path);
        if index.is_some() {
            self.touch(path);
        }
        index
    }

    /// Drop a path's index and bump its generation so any in-flight build or
    /// refresh for that path discards its result on completion. Does NOT delete
    /// the persistent SQLite files on disk (used when closing a tab).
    pub fn drop_index(&mut self, path: &str) {
        self.indexes.remove(path);
        if let Ok(mut acc) = self.last_access.lock() {
            acc.1.remove(path);
        }
        *self.generations.entry(path.to_string()).or_insert(0) += 1;
    }

    /// Drop every in-memory index and bump the global generation so any
    /// in-flight build or refresh (including first-time builds) discards its
    /// result on completion. Does NOT delete files on disk.
    pub fn drop_all_indexes(&mut self) {
        self.indexes.clear();
        if let Ok(mut acc) = self.last_access.lock() {
            acc.1.clear();
        }
        self.global_generation += 1;
    }

    /// Drop a path's in-memory index, bump its generation, and permanently remove
    /// its `.db`, `-wal`, and `-shm` files from disk if a base directory is set.
    /// Callers with concurrent async tasks should hold `io_gate().write()` across
    /// this call so no SQLite connection remains open on Windows.
    pub fn remove_index_and_files(&mut self, path: &str) -> Result<bool> {
        self.drop_index(path);
        match self.indexes_dir.as_deref() {
            Some(dir) => remove_db_files(&db_path_for_repo(dir, path)),
            None => Ok(false),
        }
    }

    /// Drop every in-memory index, bump the global generation, and permanently
    /// remove all `.db`, `.db-wal`, and `.db-shm` files from the indexes directory.
    /// Callers with concurrent async tasks should hold `io_gate().write()` across
    /// this call so no SQLite connection remains open on Windows.
    pub fn clear_all_indexes_and_files(&mut self) -> Result<usize> {
        self.drop_all_indexes();
        match self.indexes_dir.as_deref() {
            Some(dir) => clear_all_db_files(dir),
            None => Ok(0),
        }
    }

    /// Compute storage usage for persisted SQLite FTS5 indexes on disk.
    pub fn storage_info(&self, current_repo_path: Option<&str>) -> SearchIndexStorageInfo {
        match self.indexes_dir.as_deref() {
            Some(dir) => storage_info_in_dir(dir, current_repo_path),
            None => SearchIndexStorageInfo::default(),
        }
    }
}

/// Shared commit index state, keyed by repository path so that every open
/// repository keeps its own independent index.
pub type SharedCommitIndex = Arc<RwLock<CommitIndexStore>>;

/// Return an existing index handle for `repo_path` or open/build it on demand,
/// holding an `io_gate` read guard so concurrent deletions wait for the caller
/// to finish using and drop the SQLite connection.
pub async fn get_or_build_index(
    store: &SharedCommitIndex,
    repo_path: &str,
) -> Result<(CommitIndex, tokio::sync::OwnedRwLockReadGuard<()>)> {
    let io_gate = store.read().await.io_gate();
    let io_guard = io_gate.read_owned().await;

    let existing = {
        let guard = store.read().await;
        guard.get(repo_path).cloned()
    };

    if let Some(index) = existing {
        match index.probe() {
            Ok(()) => return Ok((index, io_guard)),
            Err(err) if is_corrupt_db_error(&err) => {
                // Evict the corrupt handle and fall through to the build
                // path below, where `open_persistent` deletes and rebuilds
                // the database file.
                tracing::warn!("Stored commit index for {repo_path} is corrupt: {err}");
                store.write().await.drop_index(repo_path);
            }
            Err(err) => return Err(err),
        }
    }

    // Deduplicate concurrent builds for the same repo: only the first caller
    // builds; the others wait on the per-path lock and then reuse its result
    // instead of running a second full revwalk against the same database.
    let build_lock = {
        let mut guard = store.write().await;
        guard.build_lock_for(repo_path)
    };
    let _build_guard = build_lock.lock().await;

    let (existing, start_generation, base_dir) = {
        let guard = store.read().await;
        (
            guard.get(repo_path).cloned(),
            guard.generation(repo_path),
            guard.indexes_dir(),
        )
    };
    if let Some(index) = existing {
        return Ok((index, io_guard));
    }

    let path_owned = repo_path.to_string();
    let built = tokio::task::spawn_blocking(move || {
        CommitIndex::build_in_dir(&path_owned, base_dir.as_deref())
    })
    .await
    .map_err(|e| GitdudaError::Custom(format!("Index build failed: {}", e)))??;

    let mut guard = store.write().await;
    if let Some(already) = guard.get(repo_path) {
        let handle = already.clone();
        drop(guard);
        drop(built);
        return Ok((handle, io_guard));
    }
    let handle = built.clone();
    let _ = guard.insert_if_current(repo_path.to_string(), built, start_generation);
    drop(guard);
    Ok((handle, io_guard))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_utils::TestRepo;

    #[test]
    fn test_build_index() {
        let repo = TestRepo::with_initial_commit();
        let index = CommitIndex::build(&repo.path_str()).unwrap();
        assert!(!index.is_empty());
    }

    /// A fetched commit older than the newest local one must still be indexed.
    #[test]
    fn test_update_incremental_indexes_older_commits_on_other_refs() {
        let test_repo = TestRepo::with_initial_commit();

        let local_tip = commit_at(&test_repo, "Local latest", "local.txt", 2_000_000_000);
        let mut index = CommitIndex::build(&test_repo.path_str()).unwrap();
        assert!(index.contains_oid(&local_tip.to_string()));

        let fetched = commit_at(&test_repo, "Fetched upstream work", "up.txt", 1_000_000_000);
        {
            let repo = test_repo.repo();
            repo.reference("refs/remotes/origin/main", fetched, true, "test")
                .unwrap();
        }

        let added = index.update_incremental(&test_repo.path_str()).unwrap();

        assert!(
            index.contains_oid(&fetched.to_string()),
            "a fetched commit older than the local tip must be indexed, \
             otherwise search cannot find what was just fetched"
        );
        assert!(added >= 1, "the refresh must report the commit it added");
    }

    /// Structured search without a text query must stay newest-first even after
    /// backfilling older fetched commits.
    #[test]
    fn test_update_incremental_keeps_the_index_newest_first() {
        let test_repo = TestRepo::with_initial_commit();

        let newest = commit_at(&test_repo, "Local latest", "local.txt", 2_000_000_000);
        let mut index = CommitIndex::build(&test_repo.path_str()).unwrap();

        let older = commit_at(&test_repo, "Fetched older work", "up.txt", 1_500_000_000);
        {
            let repo = test_repo.repo();
            repo.reference("refs/remotes/origin/main", older, true, "test")
                .unwrap();
        }

        index.update_incremental(&test_repo.path_str()).unwrap();

        let all = index.search(None, None, None, None, None).unwrap();
        let newest_pos = all
            .iter()
            .position(|c| c.oid == newest.to_string())
            .expect("newest commit must be indexed");
        let older_pos = all
            .iter()
            .position(|c| c.oid == older.to_string())
            .expect("older commit must be indexed");
        assert!(
            newest_pos < older_pos,
            "the newer local commit must still rank ahead of the older fetched one"
        );

        let dates: Vec<i64> = all.iter().map(|c| c.author_date).collect();
        let mut sorted = dates.clone();
        sorted.sort_by(|a, b| b.cmp(a));
        assert_eq!(dates, sorted, "structured search must stay newest-first");
    }

    /// A refresh with nothing new must add nothing.
    #[test]
    fn test_update_incremental_adds_nothing_when_unchanged() {
        let test_repo = TestRepo::with_initial_commit();
        test_repo.create_commit("Second", &[("a.txt", "a")]);

        let mut index = CommitIndex::build(&test_repo.path_str()).unwrap();
        let before = index.len();

        assert_eq!(
            index.update_incremental(&test_repo.path_str()).unwrap(),
            0,
            "skipping known commits must not re-add them"
        );
        assert_eq!(index.len(), before, "the index must not grow or duplicate");
    }

    /// Commit on the current branch with an explicit timestamp and author.
    fn commit_with_author_at(
        repo: &TestRepo,
        message: &str,
        file: &str,
        author_name: &str,
        author_email: &str,
        seconds: i64,
    ) -> git2::Oid {
        let git_repo = repo.repo();
        let full_path = repo.path.join(file);
        if let Some(parent) = full_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&full_path, "content").unwrap();
        let mut index = git_repo.index().unwrap();
        index.add_path(Path::new(file)).unwrap();
        index.write().unwrap();
        let tree = git_repo.find_tree(index.write_tree().unwrap()).unwrap();

        let when = git2::Time::new(seconds, 0);
        let sig = git2::Signature::new(author_name, author_email, &when).unwrap();
        let parent = git_repo.head().unwrap().peel_to_commit().unwrap();

        git_repo
            .commit(Some("HEAD"), &sig, &sig, message, &tree, &[&parent])
            .unwrap()
    }

    /// Commit on the current branch with an explicit timestamp.
    fn commit_at(repo: &TestRepo, message: &str, file: &str, seconds: i64) -> git2::Oid {
        commit_with_author_at(
            repo,
            message,
            file,
            "Test User",
            "test@example.com",
            seconds,
        )
    }

    #[test]
    fn test_store_insert_if_current_respects_generation() {
        let repo = TestRepo::with_initial_commit();
        let mut store = CommitIndexStore::default();

        let idx0 = CommitIndex::build(&repo.path_str()).unwrap();
        assert!(store.insert_if_current(repo.path_str(), idx0, 0));
        assert!(store.get(&repo.path_str()).is_some());

        store.drop_index(&repo.path_str());
        assert!(store.get(&repo.path_str()).is_none());
        assert_eq!(store.generation(&repo.path_str()), 1);

        let reopen = CommitIndex::build(&repo.path_str()).unwrap();
        assert!(store.insert_if_current(repo.path_str(), reopen, 1));
        assert!(store.get(&repo.path_str()).is_some());

        let stale = CommitIndex::build(&repo.path_str()).unwrap();
        assert!(!store.insert_if_current(repo.path_str(), stale, 0));
        assert!(
            store.get(&repo.path_str()).is_some(),
            "the reopen index must survive the stale build's late completion"
        );
    }

    #[test]
    fn test_search_by_message() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Add feature X", &[("feature.txt", "content")]);

        let index = CommitIndex::build(&repo.path_str()).unwrap();
        let results = index
            .search(Some("feature X"), None, None, None, None)
            .unwrap();
        assert!(!results.is_empty());
        assert!(results[0].summary.contains("feature X"));
    }

    #[test]
    fn test_search_by_author() {
        let repo = TestRepo::with_initial_commit();
        let index = CommitIndex::build(&repo.path_str()).unwrap();
        let results = index
            .search(None, Some("Test User"), None, None, None)
            .unwrap();
        assert!(!results.is_empty());
    }

    #[test]
    fn test_search_no_match() {
        let repo = TestRepo::with_initial_commit();
        let index = CommitIndex::build(&repo.path_str()).unwrap();
        let results = index
            .search(Some("nonexistent_query_12345"), None, None, None, None)
            .unwrap();
        assert!(results.is_empty());
    }

    #[test]
    fn test_search_with_limit() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Second", &[("a.txt", "a")]);
        repo.create_commit("Third", &[("b.txt", "b")]);

        let index = CommitIndex::build(&repo.path_str()).unwrap();
        let results = index.search(None, None, None, None, Some(1)).unwrap();
        assert_eq!(results.len(), 1);
    }

    #[test]
    fn test_incremental_update() {
        let repo = TestRepo::with_initial_commit();
        let mut index = CommitIndex::build(&repo.path_str()).unwrap();
        let initial_count = index.len();

        repo.create_commit("New commit", &[("new.txt", "new")]);

        let new_count = index.update_incremental(&repo.path_str()).unwrap();
        assert_eq!(new_count, 1);
        assert_eq!(index.len(), initial_count + 1);
    }

    #[test]
    fn test_incremental_update_no_new() {
        let repo = TestRepo::with_initial_commit();
        let mut index = CommitIndex::build(&repo.path_str()).unwrap();

        let new_count = index.update_incremental(&repo.path_str()).unwrap();
        assert_eq!(new_count, 0);
    }

    #[test]
    fn test_incremental_update_different_repo_rebuilds_instead_of_merging() {
        let repo_a = TestRepo::with_initial_commit();
        repo_a.create_commit("Repo A feature", &[("a.txt", "a")]);
        let repo_b = TestRepo::with_initial_commit();
        repo_b.create_commit("Repo B feature", &[("b.txt", "b")]);

        let mut index = CommitIndex::build(&repo_a.path_str()).unwrap();
        assert!(!index
            .search(Some("Repo A feature"), None, None, None, None)
            .unwrap()
            .is_empty());

        index.update_incremental(&repo_b.path_str()).unwrap();

        assert!(!index
            .search(Some("Repo B feature"), None, None, None, None)
            .unwrap()
            .is_empty());
        assert!(
            index
                .search(Some("Repo A feature"), None, None, None, None)
                .unwrap()
                .is_empty(),
            "index must not contain commits from a different repository"
        );
    }

    #[test]
    fn test_search_by_oid_prefix() {
        let repo = TestRepo::with_initial_commit();
        let index = CommitIndex::build(&repo.path_str()).unwrap();

        let all = index.search(None, None, None, None, None).unwrap();
        let short_oid = &all[0].short_oid;
        let results = index
            .search(Some(short_oid), None, None, None, None)
            .unwrap();
        assert!(!results.is_empty());
        assert_eq!(results[0].short_oid, *short_oid);
    }

    #[test]
    fn test_search_diacritics_insensitive() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit(
            "Correção de autenticação",
            &[("src/auth.rs", "fn auth() {}")],
        );

        let index = CommitIndex::build(&repo.path_str()).unwrap();
        let results = index
            .search(Some("correcao autenticacao"), None, None, None, None)
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].summary, "Correção de autenticação");
    }

    #[test]
    fn test_search_porter_stemming() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit(
            "Refactoring connection handlers",
            &[("src/conn.rs", "fn handle() {}")],
        );

        let index = CommitIndex::build(&repo.path_str()).unwrap();
        let results = index
            .search(Some("refactor handler"), None, None, None, None)
            .unwrap();
        assert_eq!(results.len(), 1);
        assert!(results[0].summary.contains("Refactoring"));
    }

    #[test]
    fn test_search_phrases_prefixes_and_columns() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit(
            "Implement OAuth login flow\n\nDetailed body about tokens",
            &[("src/oauth/client.rs", "code")],
        );
        repo.create_commit("Unrelated login helper", &[("src/utils/helper.rs", "code")]);

        let index = CommitIndex::build(&repo.path_str()).unwrap();

        // Exact phrase
        let phrase = index
            .search(Some("\"OAuth login\""), None, None, None, None)
            .unwrap();
        assert_eq!(phrase.len(), 1);
        assert!(phrase[0].summary.contains("OAuth login"));

        // Prefix
        let prefix = index.search(Some("oaut*"), None, None, None, None).unwrap();
        assert_eq!(prefix.len(), 1);

        // Column filters
        let by_file = index
            .search(Some("files:client"), None, None, None, None)
            .unwrap();
        assert_eq!(by_file.len(), 1);
        assert_eq!(by_file[0].matched_files, vec!["src/oauth/client.rs"]);

        let by_summary = index
            .search(Some("summary:helper"), None, None, None, None)
            .unwrap();
        assert_eq!(by_summary.len(), 1);
        assert!(by_summary[0].summary.contains("helper"));
    }

    #[test]
    fn test_search_special_characters_fallback() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit(
            "Merge branch with --no-ff",
            &[("src/app-shell.ts", "export class AppShell {}")],
        );

        let index = CommitIndex::build(&repo.path_str()).unwrap();

        let by_path = index
            .search(Some("src/app-shell.ts"), None, None, None, None)
            .unwrap();
        assert_eq!(by_path.len(), 1);
        assert_eq!(by_path[0].matched_files, vec!["src/app-shell.ts"]);

        let by_flag = index
            .search(Some("--no-ff"), None, None, None, None)
            .unwrap();
        assert_eq!(by_flag.len(), 1);
        assert!(by_flag[0].summary.contains("--no-ff"));
    }

    #[test]
    fn test_search_bm25_ranking_vs_chronological() {
        let repo = TestRepo::with_initial_commit();

        // Older commit matches directly in `summary` (weight 10.0)
        let summary_oid = commit_at(
            &repo,
            "Fix cache invalidation bug",
            "src/cache.rs",
            1_700_000_000,
        );
        // Newer commit only mentions the term in `body` (weight 4.0)
        let body_oid = commit_at(
            &repo,
            "Routine cleanup\n\nMentions cache briefly in body",
            "src/other.rs",
            1_800_000_000,
        );

        let index = CommitIndex::build(&repo.path_str()).unwrap();

        // Full-text query ranks by BM25 (summary match beats newer body match)
        let ranked = index.search(Some("cache"), None, None, None, None).unwrap();
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].oid, summary_oid.to_string());
        assert_eq!(ranked[1].oid, body_oid.to_string());
        assert!(ranked[0].score.is_some());

        // Empty query ranks chronologically (newest first)
        let chrono = index.search(None, None, None, None, None).unwrap();
        let body_pos = chrono
            .iter()
            .position(|c| c.oid == body_oid.to_string())
            .unwrap();
        let summary_pos = chrono
            .iter()
            .position(|c| c.oid == summary_oid.to_string())
            .unwrap();
        assert!(body_pos < summary_pos);
    }

    #[test]
    fn test_search_date_range_and_author_filters() {
        let repo = TestRepo::with_initial_commit();
        let alice_oid = commit_with_author_at(
            &repo,
            "Sync database index",
            "db.rs",
            "Alice Dev",
            "alice@example.com",
            1_700_000_100,
        );
        let _bob_oid = commit_with_author_at(
            &repo,
            "Sync database schema",
            "schema.rs",
            "Bob Ops",
            "bob@example.com",
            1_700_000_500,
        );

        let index = CommitIndex::build(&repo.path_str()).unwrap();

        let filtered = index
            .search(
                Some("database"),
                Some("alice"),
                Some(1_700_000_000),
                Some(1_700_000_200),
                None,
            )
            .unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].oid, alice_oid.to_string());

        let date_only = index
            .search(None, None, Some(1_700_000_300), Some(1_700_000_600), None)
            .unwrap();
        assert_eq!(date_only.len(), 1);
        assert_eq!(date_only[0].author_name, "Bob Ops");
    }

    #[test]
    fn test_indexes_across_multiple_batches() {
        let repo = TestRepo::with_initial_commit();
        let extra = INDEX_BATCH_SIZE * 2 + 1;
        for i in 0..extra {
            repo.create_commit(
                &format!("Batched commit {i}"),
                &[(&format!("f{i}.txt"), "x")],
            );
        }

        let index = CommitIndex::build(&repo.path_str()).unwrap();
        assert_eq!(index.len(), extra + 1);

        let found = index
            .search(Some("Batched"), None, None, None, Some(1000))
            .unwrap();
        assert_eq!(found.len(), extra);
        assert_fts_in_sync(&index);
    }

    #[test]
    fn test_deleting_a_commit_removes_it_from_the_fts_index() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Ephemeral zebra commit", &[("z.txt", "z")]);
        let index = CommitIndex::build(&repo.path_str()).unwrap();
        assert_eq!(
            index
                .search(Some("zebra"), None, None, None, None)
                .unwrap()
                .len(),
            1
        );

        index
            .lock_conn()
            .unwrap()
            .execute("DELETE FROM commits_meta WHERE summary LIKE '%zebra%'", [])
            .unwrap();

        assert!(index
            .search(Some("zebra"), None, None, None, None)
            .unwrap()
            .is_empty());
        assert_fts_in_sync(&index);
    }

    #[test]
    fn test_legacy_schema_is_migrated_to_external_content_fts() {
        let repo = TestRepo::with_initial_commit();
        let temp_dir = tempfile::tempdir().unwrap();
        let db_path = db_path_for_repo(temp_dir.path(), &repo.path_str());
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE commits_meta (
                    oid TEXT PRIMARY KEY, short_oid TEXT NOT NULL, summary TEXT NOT NULL,
                    body TEXT NOT NULL, author_name TEXT NOT NULL, author_email TEXT NOT NULL,
                    author_date INTEGER NOT NULL, parent_count INTEGER NOT NULL,
                    files_text TEXT NOT NULL
                );
                CREATE VIRTUAL TABLE commits_fts USING fts5(
                    oid UNINDEXED, summary, body, author, files,
                    tokenize = 'porter unicode61 remove_diacritics 2'
                );
                INSERT INTO commits_meta VALUES
                    ('0000000000000000000000000000000000000001', '0000000', 'Legacy walrus',
                     '', 'Old Author', 'old@example.com', 1, 0, 'legacy.txt');
                INSERT INTO commits_fts VALUES
                    ('0000000000000000000000000000000000000001', 'Legacy walrus', '',
                     'Old Author old@example.com', 'legacy.txt');",
            )
            .unwrap();
        }

        let index = CommitIndex::open_persistent(&repo.path_str(), temp_dir.path()).unwrap();

        let by_summary = index
            .search(Some("walrus"), None, None, None, None)
            .unwrap();
        assert_eq!(by_summary.len(), 1);
        let by_author = index
            .search(Some("author:old"), None, None, None, None)
            .unwrap();
        assert_eq!(by_author.len(), 1);
        let version: i64 = index
            .lock_conn()
            .unwrap()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        assert_fts_in_sync(&index);
    }

    fn assert_fts_in_sync(index: &CommitIndex) {
        let conn = index.lock_conn().unwrap();
        conn.execute(
            "INSERT INTO commits_fts (commits_fts, rank) VALUES ('integrity-check', 1)",
            [],
        )
        .expect("external-content FTS index must match commits_meta");
    }

    #[test]
    fn test_persistence_across_reopen_and_incremental_update() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Persisted search commit", &[("src/search.rs", "fn s() {}")]);

        let temp_dir = tempfile::tempdir().unwrap();
        {
            let index = CommitIndex::build_in_dir(&repo.path_str(), Some(temp_dir.path())).unwrap();
            assert_eq!(index.len(), 2);
        }

        // Reopen without rebuilding — data must already be on disk.
        let mut reopened = CommitIndex::open_persistent(&repo.path_str(), temp_dir.path()).unwrap();
        assert_eq!(reopened.len(), 2);
        let found = reopened
            .search(Some("Persisted"), None, None, None, None)
            .unwrap();
        assert_eq!(found.len(), 1);

        // Add another commit and incrementally update the reopened persistent DB.
        repo.create_commit("After reopen commit", &[("src/after.rs", "fn a() {}")]);
        let added = reopened.update_incremental(&repo.path_str()).unwrap();
        assert_eq!(added, 1);
        assert_eq!(reopened.len(), 3);

        let after = reopened
            .search(Some("After reopen"), None, None, None, None)
            .unwrap();
        assert_eq!(after.len(), 1);
    }

    /// Create an empty SQLite sidecar without truncating it. The store keeps
    /// the index connection open, and Windows refuses to truncate a
    /// memory-mapped `-shm` (ERROR_USER_MAPPED_FILE) while SQLite holds it.
    fn touch_sidecar(path: &std::path::Path) {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
    }

    #[test]
    fn test_remove_index_and_files_deletes_db_wal_shm_and_preserves_other_repos() {
        let repo_a = TestRepo::with_initial_commit();
        let repo_b = TestRepo::with_initial_commit();
        repo_a.create_commit("Alpha commit", &[("a.txt", "a")]);
        repo_b.create_commit("Beta commit", &[("b.txt", "b")]);

        let temp_dir = tempfile::tempdir().unwrap();
        let mut store = CommitIndexStore::default();
        store.set_indexes_dir(temp_dir.path().to_path_buf());

        let idx_a = CommitIndex::build_in_dir(&repo_a.path_str(), Some(temp_dir.path())).unwrap();
        let idx_b = CommitIndex::build_in_dir(&repo_b.path_str(), Some(temp_dir.path())).unwrap();
        let gen_a = store.generation(&repo_a.path_str());
        let gen_b = store.generation(&repo_b.path_str());
        assert!(store.insert_if_current(repo_a.path_str(), idx_a, gen_a));
        assert!(store.insert_if_current(repo_b.path_str(), idx_b, gen_b));

        let db_a = db_path_for_repo(temp_dir.path(), &repo_a.path_str());
        let wal_a = sidecar_path(&db_a, "-wal");
        let shm_a = sidecar_path(&db_a, "-shm");
        let db_b = db_path_for_repo(temp_dir.path(), &repo_b.path_str());

        // Ensure WAL/SHM sidecars exist before deletion (covers explicit cleanup
        // even when SQLite leaves them around after a checkpoint). The -shm is
        // memory-mapped by the open index connection, so it must be created
        // without truncating — Windows refuses to truncate a mapped file.
        std::fs::write(&wal_a, b"wal-bytes").unwrap();
        touch_sidecar(&shm_a);
        assert!(db_a.exists() && wal_a.exists() && shm_a.exists());
        assert!(db_b.exists());

        let removed = store.remove_index_and_files(&repo_a.path_str()).unwrap();
        assert!(removed);
        assert!(!db_a.exists());
        assert!(!wal_a.exists());
        assert!(!shm_a.exists());
        assert!(store.get(&repo_a.path_str()).is_none());
        assert!(store.generation(&repo_a.path_str()) > gen_a);

        // Unrelated repo stays untouched both in memory and on disk.
        assert!(db_b.exists());
        assert!(store.get(&repo_b.path_str()).is_some());
        assert_eq!(store.generation(&repo_b.path_str()), gen_b);

        // Deleting again when files do not exist is a safe no-op.
        let removed_again = store.remove_index_and_files(&repo_a.path_str()).unwrap();
        assert!(!removed_again);
    }

    #[test]
    fn test_clear_all_indexes_and_files_invalidates_first_time_builds_and_keeps_unrelated_files() {
        let repo_a = TestRepo::with_initial_commit();
        let repo_b = TestRepo::with_initial_commit();
        let temp_dir = tempfile::tempdir().unwrap();

        let mut store = CommitIndexStore::default();
        store.set_indexes_dir(temp_dir.path().to_path_buf());

        let idx_a = CommitIndex::build_in_dir(&repo_a.path_str(), Some(temp_dir.path())).unwrap();
        let gen_a = store.generation(&repo_a.path_str());
        assert!(store.insert_if_current(repo_a.path_str(), idx_a, gen_a));

        // Simulate a first-time build for repo_b that captured generation 0
        // before clear_all ran (never inserted or dropped previously).
        let gen_b_before = store.generation(&repo_b.path_str());
        let in_flight_b =
            CommitIndex::build_in_dir(&repo_b.path_str(), Some(temp_dir.path())).unwrap();

        let db_a = db_path_for_repo(temp_dir.path(), &repo_a.path_str());
        let db_b = db_path_for_repo(temp_dir.path(), &repo_b.path_str());
        let wal_b = sidecar_path(&db_b, "-wal");
        let shm_b = sidecar_path(&db_b, "-shm");
        std::fs::write(&wal_b, b"wal").unwrap();
        // The -shm is memory-mapped by the open index connection, so it must
        // be created without truncating — Windows refuses to truncate a
        // mapped file.
        touch_sidecar(&shm_b);

        let unrelated = temp_dir.path().join("keep-me.txt");
        std::fs::write(&unrelated, b"unrelated").unwrap();

        // Windows cannot delete the -shm of a connection that is still open
        // (ERROR_USER_MAPPED_FILE), and the in-flight build deliberately holds
        // one. Settle the in-flight rejection BEFORE deleting files: bump the
        // generations (the same bump clear_all applies), prove the stale
        // first-time insert is discarded — which drops the build and closes
        // its connection — and only then delete the files from disk.
        store.drop_all_indexes();
        assert!(store.generation(&repo_b.path_str()) > gen_b_before);
        assert!(!store.insert_if_current(repo_b.path_str(), in_flight_b, gen_b_before));
        assert!(store.get(&repo_b.path_str()).is_none());
        assert!(store.get(&repo_a.path_str()).is_none());

        let removed_count = store.clear_all_indexes_and_files().unwrap();
        assert_eq!(removed_count, 2);
        assert!(!db_a.exists());
        assert!(!db_b.exists());
        assert!(!wal_b.exists());
        assert!(!shm_b.exists());
        assert!(unrelated.exists());
    }

    #[test]
    fn test_clear_all_and_storage_info_on_missing_directory() {
        let temp_dir = tempfile::tempdir().unwrap();
        let missing = temp_dir.path().join("does-not-exist");

        assert_eq!(clear_all_db_files(&missing).unwrap(), 0);
        let info = storage_info_in_dir(&missing, Some("/nonexistent/repo"));
        assert_eq!(info, SearchIndexStorageInfo::default());
    }

    #[test]
    fn test_rebuild_after_delete_and_storage_info() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Rebuilt commit", &[("src/rebuild.rs", "fn r() {}")]);
        let temp_dir = tempfile::tempdir().unwrap();

        let mut store = CommitIndexStore::default();
        store.set_indexes_dir(temp_dir.path().to_path_buf());

        let idx = CommitIndex::build_in_dir(&repo.path_str(), Some(temp_dir.path())).unwrap();
        let gen0 = store.generation(&repo.path_str());
        assert!(store.insert_if_current(repo.path_str(), idx, gen0));

        let info_before = store.storage_info(Some(&repo.path_str()));
        assert_eq!(info_before.index_count, 1);
        assert!(info_before.total_bytes > 0);
        assert!(info_before.current_repo_indexed);
        assert!(info_before.current_repo_bytes > 0);

        let info_other = store.storage_info(Some("/some/other/repo"));
        assert_eq!(info_other.index_count, 1);
        assert!(!info_other.current_repo_indexed);
        assert_eq!(info_other.current_repo_bytes, 0);

        assert!(store.remove_index_and_files(&repo.path_str()).unwrap());
        let info_after_delete = store.storage_info(Some(&repo.path_str()));
        assert_eq!(info_after_delete, SearchIndexStorageInfo::default());

        // Rebuilding on demand after deletion restores full searchability.
        let rebuilt = CommitIndex::build_in_dir(&repo.path_str(), Some(temp_dir.path())).unwrap();
        let found = rebuilt
            .search(Some("Rebuilt"), None, None, None, None)
            .unwrap();
        assert_eq!(found.len(), 1);
        let gen1 = store.generation(&repo.path_str());
        assert!(store.insert_if_current(repo.path_str(), rebuilt, gen1));
        assert!(
            store
                .storage_info(Some(&repo.path_str()))
                .current_repo_indexed
        );
    }

    #[test]
    fn test_drop_index_preserves_files_on_disk() {
        let repo = TestRepo::with_initial_commit();
        let temp_dir = tempfile::tempdir().unwrap();
        let mut store = CommitIndexStore::default();
        store.set_indexes_dir(temp_dir.path().to_path_buf());

        let idx = CommitIndex::build_in_dir(&repo.path_str(), Some(temp_dir.path())).unwrap();
        let gen0 = store.generation(&repo.path_str());
        assert!(store.insert_if_current(repo.path_str(), idx, gen0));

        let db_path = db_path_for_repo(temp_dir.path(), &repo.path_str());
        assert!(db_path.exists());

        store.drop_index(&repo.path_str());
        assert!(store.get(&repo.path_str()).is_none());
        assert!(
            db_path.exists(),
            "closing a tab (drop_index) must keep the persistent cache on disk"
        );
    }

    #[tokio::test]
    async fn test_io_gate_serializes_delete_after_active_reader() {
        let repo = TestRepo::with_initial_commit();
        let temp_dir = tempfile::tempdir().unwrap();
        let store: SharedCommitIndex = Arc::new(RwLock::new(CommitIndexStore::default()));
        store
            .write()
            .await
            .set_indexes_dir(temp_dir.path().to_path_buf());

        let (handle, read_guard) = get_or_build_index(&store, &repo.path_str()).await.unwrap();
        let db_path = db_path_for_repo(temp_dir.path(), &repo.path_str());
        assert!(db_path.exists());

        let store_clone = Arc::clone(&store);
        let path_clone = repo.path_str();
        let deleter = tokio::spawn(async move {
            let io_gate = {
                let mut guard = store_clone.write().await;
                guard.drop_index(&path_clone);
                guard.io_gate()
            };
            let _write_guard = io_gate.write().await;
            let mut guard = store_clone.write().await;
            guard.remove_index_and_files(&path_clone)
        });

        // Give the deleter task a chance to invalidate generation and block on io_gate.
        tokio::task::yield_now().await;
        assert!(
            store.read().await.get(&repo.path_str()).is_none(),
            "handle should already be dropped from store"
        );
        assert!(
            db_path.exists(),
            "files must not be deleted while an active reader holds io_gate"
        );

        // Release the handle before dropping the read guard (mirrors search_index / MCP).
        drop(handle);
        drop(read_guard);

        let removed = deleter.await.unwrap().unwrap();
        assert!(removed);
        assert!(!db_path.exists());
    }

    #[test]
    fn test_build_lock_for_is_per_path() {
        let mut store = CommitIndexStore::default();
        let a1 = store.build_lock_for("/repo/a");
        let a2 = store.build_lock_for("/repo/a");
        let b = store.build_lock_for("/repo/b");
        assert!(Arc::ptr_eq(&a1, &a2), "same repo must share the build lock");
        assert!(
            !Arc::ptr_eq(&a1, &b),
            "different repos must not share a lock"
        );
    }

    /// Concurrent `get_or_build_index` calls for the same repo must all
    /// succeed and converge on the single stored handle (one shared
    /// connection), instead of each running its own full build.
    #[tokio::test]
    async fn test_get_or_build_index_deduplicates_concurrent_builds() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Feature", &[("feature.txt", "x")]);
        let store: SharedCommitIndex = Arc::new(RwLock::new(CommitIndexStore::default()));

        let mut handles = Vec::new();
        for _ in 0..3 {
            let store_clone = Arc::clone(&store);
            let path = repo.path_str();
            handles.push(tokio::spawn(async move {
                get_or_build_index(&store_clone, &path).await
            }));
        }

        let mut results = Vec::new();
        for handle in handles {
            let (index, _io_guard) = handle.await.unwrap().unwrap();
            results.push(index);
        }

        for other in &results[1..] {
            assert!(
                Arc::ptr_eq(&results[0].conn, &other.conn),
                "concurrent builds must converge on one stored index"
            );
        }
        assert!(!results[0]
            .search(Some("Feature"), None, None, None, None)
            .unwrap()
            .is_empty());
    }

    /// Inserting beyond `MAX_RESIDENT_INDEXES` evicts the least recently used
    /// index, and a `get()` protects its entry from eviction.
    #[test]
    fn test_store_evicts_lru_beyond_max_resident() {
        let repo = TestRepo::with_initial_commit();
        let idx = CommitIndex::build(&repo.path_str()).unwrap();
        let mut store = CommitIndexStore::default();

        for i in 0..=MAX_RESIDENT_INDEXES {
            let path = format!("/repo/{i}");
            let gen = store.generation(&path);
            assert!(store.insert_if_current(path, idx.clone(), gen));
        }
        assert_eq!(store.indexes.len(), MAX_RESIDENT_INDEXES);
        assert!(
            store.get("/repo/0").is_none(),
            "oldest entry must be evicted"
        );
        assert!(store
            .get(&format!("/repo/{MAX_RESIDENT_INDEXES}"))
            .is_some());

        // Touching /repo/1 makes /repo/2 the least recently used.
        assert!(store.get("/repo/1").is_some());
        let gen = store.generation("/repo/new");
        assert!(store.insert_if_current("/repo/new".to_string(), idx, gen));
        assert_eq!(store.indexes.len(), MAX_RESIDENT_INDEXES);
        assert!(
            store.get("/repo/1").is_some(),
            "recently used entry must survive"
        );
        assert!(
            store.get("/repo/2").is_none(),
            "new LRU entry must be evicted"
        );
    }

    /// A garbage database file is detected on open, deleted, and rebuilt.
    #[test]
    fn test_build_recovers_from_corrupt_db_file() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Recoverable feature", &[("r.txt", "r")]);
        let temp_dir = tempfile::tempdir().unwrap();
        let db_path = db_path_for_repo(temp_dir.path(), &repo.path_str());
        std::fs::write(&db_path, b"this is not a sqlite database").unwrap();

        let index = CommitIndex::build_in_dir(&repo.path_str(), Some(temp_dir.path())).unwrap();

        let results = index
            .search(Some("Recoverable"), None, None, None, None)
            .unwrap();
        assert!(
            !results.is_empty(),
            "rebuilt index must contain the repo's commits"
        );
    }

    #[test]
    fn test_is_corrupt_db_error_classifies_sqlite_codes() {
        let corrupt = GitdudaError::Database(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(11),
            None,
        ));
        let notadb = GitdudaError::Database(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(26),
            None,
        ));
        let busy = GitdudaError::Database(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(5),
            None,
        ));
        assert!(is_corrupt_db_error(&corrupt));
        assert!(is_corrupt_db_error(&notadb));
        assert!(!is_corrupt_db_error(&busy));
        assert!(!is_corrupt_db_error(&GitdudaError::OperationFailed(
            "boom".to_string()
        )));
    }

    /// After a build, `indexed_refs` must record the current ref tips so the
    /// next refresh can walk incrementally.
    #[test]
    fn test_build_records_indexed_refs_frontier() {
        let repo = TestRepo::with_initial_commit();
        let head = repo.repo().head().unwrap().peel_to_commit().unwrap().id();
        let index = CommitIndex::build(&repo.path_str()).unwrap();
        let conn = index.lock_conn().unwrap();
        let refs = load_indexed_refs(&conn).unwrap();
        assert!(!refs.is_empty(), "build must record the ref frontier");
        assert!(
            refs.values().any(|oid| *oid == head.to_string()),
            "frontier must contain the current HEAD tip"
        );
    }

    #[test]
    fn test_incremental_hide_oids_requires_frontier_below_cap_and_existing_oids() {
        let repo = TestRepo::with_initial_commit();
        let git_repo = repo.repo();
        let head = git_repo
            .head()
            .unwrap()
            .peel_to_commit()
            .unwrap()
            .id()
            .to_string();

        let mut prev: HashMap<String, String> = HashMap::new();
        assert!(
            incremental_hide_oids(0, &prev, &git_repo).is_none(),
            "no recorded frontier means a full walk"
        );

        prev.insert("refs/heads/main".to_string(), head.clone());
        assert!(
            incremental_hide_oids(1, &prev, &git_repo).is_some(),
            "recorded frontier below the cap applies"
        );
        assert!(
            incremental_hide_oids(MAX_INDEXED_COMMITS, &prev, &git_repo).is_none(),
            "an index at the cap may be missing frontier ancestors"
        );

        prev.insert(
            "refs/heads/gone".to_string(),
            "0000000000000000000000000000000000000000".to_string(),
        );
        assert!(
            incremental_hide_oids(1, &prev, &git_repo).is_none(),
            "a frontier OID pruned from the ODB forces a full walk"
        );
    }

    /// A rewritten tip (rebase/force-push) is not an ancestor of the recorded
    /// frontier, so the incremental walk must still find and index it.
    #[test]
    fn test_update_incremental_indexes_rewritten_tip() {
        let test_repo = TestRepo::with_initial_commit();
        let initial = test_repo
            .repo()
            .head()
            .unwrap()
            .peel_to_commit()
            .unwrap()
            .id();
        test_repo.create_commit("Second", &[("a.txt", "a")]);

        let mut index = CommitIndex::build(&test_repo.path_str()).unwrap();

        let git_repo = test_repo.repo();
        let initial_commit = git_repo.find_commit(initial).unwrap();
        let tree = initial_commit.tree().unwrap();
        let sig = git_repo.signature().unwrap();
        let rewritten = git_repo
            .commit(
                Some("refs/heads/rewritten"),
                &sig,
                &sig,
                "Rewritten second",
                &tree,
                &[&initial_commit],
            )
            .unwrap();

        let added = index.update_incremental(&test_repo.path_str()).unwrap();
        assert!(added >= 1, "rewritten commit must be reported as added");
        assert!(
            index.contains_oid(&rewritten.to_string()),
            "rewritten tip must be indexed by the incremental walk"
        );
    }

    /// Deleting a recorded branch and later recreating it under the same name
    /// must not break or skip indexing.
    #[test]
    fn test_update_incremental_handles_deleted_and_recreated_branch() {
        let test_repo = TestRepo::with_initial_commit();
        let head = test_repo
            .repo()
            .head()
            .unwrap()
            .peel_to_commit()
            .unwrap()
            .id();
        test_repo
            .repo()
            .reference("refs/heads/feature", head, true, "test")
            .unwrap();

        let mut index = CommitIndex::build(&test_repo.path_str()).unwrap();
        index.update_incremental(&test_repo.path_str()).unwrap();

        let git_repo = test_repo.repo();
        let mut feature_ref = git_repo.find_reference("refs/heads/feature").unwrap();
        feature_ref.delete().unwrap();

        let new_commit = test_repo.create_commit("After delete", &[("b.txt", "b")]);
        index.update_incremental(&test_repo.path_str()).unwrap();
        assert!(index.contains_oid(&new_commit.to_string()));

        test_repo
            .repo()
            .reference("refs/heads/feature", new_commit, true, "recreated")
            .unwrap();
        let recreated = commit_at(&test_repo, "On recreated feature", "c.txt", 1_900_000_000);
        test_repo
            .repo()
            .reference("refs/heads/feature", recreated, true, "test")
            .unwrap();

        index.update_incremental(&test_repo.path_str()).unwrap();
        assert!(
            index.contains_oid(&recreated.to_string()),
            "commit on a recreated branch must be indexed"
        );
    }

    /// A recorded frontier OID that no longer exists in the ODB (pruned after
    /// a force-push) must fall back to a full walk instead of failing.
    #[test]
    fn test_update_incremental_falls_back_when_frontier_oid_missing() {
        let test_repo = TestRepo::with_initial_commit();
        let mut index = CommitIndex::build(&test_repo.path_str()).unwrap();

        {
            let conn = index.lock_conn().unwrap();
            conn.execute(
                "UPDATE indexed_refs SET oid = '0000000000000000000000000000000000000000'",
                [],
            )
            .unwrap();
        }

        let new_commit = test_repo.create_commit("Fallback commit", &[("f.txt", "f")]);
        index.update_incremental(&test_repo.path_str()).unwrap();
        assert!(
            index.contains_oid(&new_commit.to_string()),
            "full-walk fallback must index new commits"
        );

        let conn = index.lock_conn().unwrap();
        let refs = load_indexed_refs(&conn).unwrap();
        assert!(
            refs.values().any(|oid| *oid == new_commit.to_string()),
            "fallback walk must re-record a valid frontier"
        );
    }
}
