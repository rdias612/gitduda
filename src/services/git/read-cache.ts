import type { CommandResult } from '../../types/api.types.ts'
import type { Remote } from '../../types/git.types.ts'
import type { DetectedGitHubRepo } from './providers.ts'
import type { Worktree } from './remotes.ts'

export const GIT_READ_CACHE_TTL_MS = 1_500
export const GIT_READ_CACHE_MAX_ENTRIES = 64

interface CacheEntry<T> {
  value: CommandResult<T>
  expiresAt: number
}

export interface GitReadCache<T> {
  get(key: string, fetcher: () => Promise<CommandResult<T>>): Promise<CommandResult<T>>
  invalidate(key: string): void
  invalidatePrefix(prefix: string): void
  clear(): void
}

const registeredCaches: Array<{ clear(): void }> = []
let lastInvokeRef: unknown = undefined

function syncInvokeEpoch(): void {
  const currentInvoke = (globalThis as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke
  if (currentInvoke !== lastInvokeRef) {
    lastInvokeRef = currentInvoke
    clearGitReadCaches()
  }
}

export function createGitReadCache<T>(ttlMs = GIT_READ_CACHE_TTL_MS, maxEntries = GIT_READ_CACHE_MAX_ENTRIES): GitReadCache<T> {
  const inFlight = new Map<string, Promise<CommandResult<T>>>()
  const entries = new Map<string, CacheEntry<T>>()

  const cache: GitReadCache<T> = {
    get(key: string, fetcher: () => Promise<CommandResult<T>>): Promise<CommandResult<T>> {
      syncInvokeEpoch()
      const now = Date.now()
      const cached = entries.get(key)
      if (cached) {
        if (now < cached.expiresAt) {
          // Refresh LRU position
          entries.delete(key)
          entries.set(key, cached)
          return Promise.resolve(cached.value)
        }
        entries.delete(key)
      }

      const existing = inFlight.get(key)
      if (existing) {
        return existing
      }

      const promise = fetcher().then(
        result => {
          if (inFlight.get(key) === promise) {
            inFlight.delete(key)
            if (result.success) {
              entries.delete(key)
              while (entries.size >= maxEntries) {
                const oldestKey = entries.keys().next().value
                if (oldestKey === undefined) break
                entries.delete(oldestKey)
              }
              entries.set(key, {
                value: result,
                expiresAt: Date.now() + ttlMs,
              })
            }
          }
          return result
        },
        error => {
          if (inFlight.get(key) === promise) {
            inFlight.delete(key)
          }
          throw error
        },
      )

      inFlight.set(key, promise)
      return promise
    },

    invalidate(key: string): void {
      syncInvokeEpoch()
      entries.delete(key)
      inFlight.delete(key)
    },

    invalidatePrefix(prefix: string): void {
      syncInvokeEpoch()
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) {
          entries.delete(key)
        }
      }
      for (const key of inFlight.keys()) {
        if (key.startsWith(prefix)) {
          inFlight.delete(key)
        }
      }
    },

    clear(): void {
      entries.clear()
      inFlight.clear()
    },
  }

  registeredCaches.push(cache)
  return cache
}

export const remotesReadCache = createGitReadCache<Remote[]>()
export const worktreesReadCache = createGitReadCache<Worktree[]>()
export const githubRepoReadCache = createGitReadCache<DetectedGitHubRepo | null>()

export function invalidateRemotesAndGitHubRepoCache(repoPath: string): void {
  remotesReadCache.invalidate(repoPath)
  githubRepoReadCache.invalidatePrefix(`${repoPath}::`)
}

export function invalidateWorktreesCache(repoPath: string): void {
  worktreesReadCache.invalidate(repoPath)
}

export function clearGitReadCaches(): void {
  for (const cache of registeredCaches) {
    cache.clear()
  }
}

const mochaAfterEach = (globalThis as { afterEach?: (fn: () => void) => void }).afterEach
if (typeof mochaAfterEach === 'function') {
  mochaAfterEach(() => clearGitReadCaches())
}
