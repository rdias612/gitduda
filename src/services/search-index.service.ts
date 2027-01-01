/**
 * Search Index Service
 * Provides fast commit searching via a Rust-side background index.
 * Indexes are per-repository: every open repo can have its own index at the
 * same time, and searching one repo never returns another repo's commits.
 */

import type { CommandResult } from '../types/api.types.ts'
import { createCacheKey, invalidateRepositorySearchCache, searchResultCache } from './cache.service.ts'
import { invokeCommand } from './tauri-api.ts'

export interface IndexedCommit {
  oid: string
  shortOid: string
  summary: string
  authorName: string
  authorEmail: string
  authorDate: number
  parentCount: number
  matchedFiles?: string[]
  score?: number
}

export interface SearchOptions {
  query?: string
  author?: string
  dateFrom?: number
  dateTo?: number
  limit?: number
}

export interface SearchIndexStorageInfo {
  indexCount: number
  totalBytes: number
  currentRepoIndexed: boolean
  currentRepoBytes: number
}

class SearchIndexService {
  private readyRepos = new Set<string>()
  // In-flight builds, keyed by path, storing the drop epoch and promise for
  // each build. Deduplication is epoch-aware: a build started BEFORE the repo
  // was dropped must not block a rebuild after the repo is reopened, while
  // callers in the SAME epoch await the in-flight build before searching.
  private buildingRepos = new Map<string, { epoch: number; token: symbol; promise: Promise<void> }>()
  // Bumped by drop()/deleteIndexData(); a build/refresh that finishes after its
  // repo was dropped or deleted must not resurrect readiness for that tab.
  private dropEpochs = new Map<string, number>()
  // Bumped by clearAllIndexData(); invalidates even first-time in-flight builds
  // whose repo path has never been dropped individually.
  private globalDropEpoch = 0
  // Paths with an in-flight refresh, to dedupe overlapping refreshes (the
  // backend takes the index out first, so a concurrent refresh would trigger
  // a redundant full rebuild)
  private refreshingRepos = new Set<string>()

  private currentEpoch(repoPath: string): number {
    return this.globalDropEpoch + (this.dropEpochs.get(repoPath) ?? 0)
  }

  /**
   * Build the search index for a repository.
   * Non-blocking - meant to be called fire-and-forget.
   * Builds for different repositories can run concurrently; only a build for
   * the SAME repository is deduplicated.
   */
  buildIndex(repoPath: string): Promise<void> {
    const epoch = this.currentEpoch(repoPath)
    // Dedupe only builds from the SAME epoch: a pre-drop build still in
    // flight must not block the rebuild for a reopened tab (it will discard
    // itself on completion via the epoch check below).
    const existing = this.buildingRepos.get(repoPath)
    if (existing && existing.epoch === epoch) return existing.promise

    const token = Symbol('build')
    const promise = (async () => {
      try {
        const result = await invokeCommand<number>('build_search_index', { path: repoPath })
        if (this.currentEpoch(repoPath) !== epoch) {
          // The repo was closed or cleared while this build ran. The BACKEND
          // guards its own insert by generation, so it already discarded this
          // stale build (and a reopen build's fresh index is untouched) — just
          // don't mark this closed/cleared epoch as ready.
          return
        }
        if (result.success) {
          this.readyRepos.add(repoPath)
          console.log(`[SearchIndex] Built index for ${repoPath} with ${result.data} commits`)
        } else {
          this.readyRepos.delete(repoPath)
          console.warn('[SearchIndex] Failed to build index:', result.error?.message)
        }
      } finally {
        // Only remove the marker if it still belongs to THIS build — a newer
        // (post-drop) build may have replaced it
        if (this.buildingRepos.get(repoPath)?.token === token) {
          this.buildingRepos.delete(repoPath)
        }
      }
    })()

    this.buildingRepos.set(repoPath, { epoch, token, promise })
    return promise
  }

  /**
   * Search commits using the repo's index if available, otherwise return null
   * to signal the caller should use the fallback.
   */
  async search(repoPath: string, options: SearchOptions): Promise<IndexedCommit[] | null> {
    // Check cache first
    const cacheKey = createCacheKey(repoPath, `search:${JSON.stringify(options)}`)
    const cached = searchResultCache.get(cacheKey) as IndexedCommit[] | undefined
    if (cached) return cached

    if (!this.readyRepos.has(repoPath)) return null

    const epoch = this.currentEpoch(repoPath)
    const result = await invokeCommand<IndexedCommit[]>('search_index', {
      path: repoPath,
      query: options.query || null,
      author: options.author || null,
      dateFrom: options.dateFrom || null,
      dateTo: options.dateTo || null,
      limit: options.limit || null,
    })

    if (this.currentEpoch(repoPath) !== epoch) {
      return null
    }

    if (result.success && result.data) {
      searchResultCache.set(cacheKey, result.data)
      return result.data
    }
    return null
  }

  /**
   * Refresh a repo's index incrementally after repo-mutating operations
   */
  async refresh(repoPath: string): Promise<void> {
    if (!this.readyRepos.has(repoPath)) return
    // Dedupe overlapping refreshes for the same repo: the backend's refresh
    // takes the index out before its incremental walk, so a second
    // concurrent refresh would find nothing and fall through to a full
    // (up to 100k-commit) rebuild running alongside the first.
    if (this.refreshingRepos.has(repoPath)) return
    this.refreshingRepos.add(repoPath)
    const epoch = this.currentEpoch(repoPath)

    try {
      const result = await invokeCommand<number>('refresh_search_index', { path: repoPath })
      if (this.currentEpoch(repoPath) !== epoch) {
        // The repo was closed or cleared while the refresh ran. The backend
        // guards its reinsert by generation (and discards the stale result),
        // so there is nothing to clean up here.
        return
      }
      if (result.success) {
        // Invalidate only this repository's cached search results
        invalidateRepositorySearchCache(repoPath)
      } else {
        // A genuine refresh failure (e.g. corrupt/locked repo) means the
        // backend took the index out and never reinserted it — the path is no
        // longer searchable. Clear readiness so the next activation rebuilds
        // from scratch instead of leaving the repo "ready" with no index.
        this.readyRepos.delete(repoPath)
        console.warn('[SearchIndex] Failed to refresh index:', result.error?.message)
      }
    } finally {
      this.refreshingRepos.delete(repoPath)
    }
  }

  /**
   * Drop a repo's index from memory (e.g., when its tab is closed).
   * The persisted SQLite FTS5 cache on disk is intentionally preserved.
   */
  async drop(repoPath: string): Promise<void> {
    this.dropEpochs.set(repoPath, (this.dropEpochs.get(repoPath) ?? 0) + 1)
    this.readyRepos.delete(repoPath)
    invalidateRepositorySearchCache(repoPath)
    const result = await invokeCommand<void>('drop_search_index', { path: repoPath })
    if (!result.success) {
      console.warn('[SearchIndex] Failed to drop index:', result.error?.message)
    }
  }

  /**
   * Drop a repo's in-memory index, invalidate in-flight builds/refreshes, and
   * permanently delete its persisted SQLite FTS5 files (`.db`, `-wal`, `-shm`).
   */
  async deleteIndexData(repoPath: string): Promise<CommandResult<boolean>> {
    this.dropEpochs.set(repoPath, (this.dropEpochs.get(repoPath) ?? 0) + 1)
    this.readyRepos.delete(repoPath)
    invalidateRepositorySearchCache(repoPath)
    return invokeCommand<boolean>('delete_search_index_data', { path: repoPath })
  }

  /**
   * Drop all in-memory indexes, invalidate every in-flight build/refresh, and
   * permanently delete all persisted SQLite FTS5 files from disk.
   */
  async clearAllIndexData(): Promise<CommandResult<number>> {
    this.globalDropEpoch += 1
    this.readyRepos.clear()
    searchResultCache.clear()
    return invokeCommand<number>('clear_all_search_indexes')
  }

  /**
   * Inspect disk usage of persisted SQLite FTS5 search indexes.
   */
  async getStorageInfo(currentRepoPath?: string | null): Promise<CommandResult<SearchIndexStorageInfo>> {
    return invokeCommand<SearchIndexStorageInfo>('get_search_index_storage_info', {
      currentRepoPath: currentRepoPath ?? null,
    })
  }

  /**
   * Invalidate readiness state — for one repo if a path is given, for all
   * repos otherwise. The backend index is kept; a later search simply won't
   * use it until buildIndex marks it ready again.
   */
  invalidate(repoPath?: string): void {
    if (repoPath) {
      this.readyRepos.delete(repoPath)
      invalidateRepositorySearchCache(repoPath)
    } else {
      this.readyRepos.clear()
      searchResultCache.clear()
    }
  }

  /**
   * Check if the index is ready — for a specific repo if a path is given,
   * for any repo otherwise.
   */
  isReady(repoPath?: string): boolean {
    if (repoPath) return this.readyRepos.has(repoPath)
    return this.readyRepos.size > 0
  }
}

export const searchIndexService = new SearchIndexService()
