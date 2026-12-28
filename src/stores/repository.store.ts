import { persist } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'
import type { Branch, Remote, Repository, StatusEntry } from '../types/git.types.ts'
import { samePath } from '../utils/path-compare.ts'

export interface RecentRepository {
  path: string
  name: string
  lastOpened: number
}

export interface RepoBadgeSummary {
  dirtyCount: number
  currentBranchName: string | null
  ahead: number
  behind: number
}

export interface OpenRepository {
  repository: Repository
  branches: Branch[]
  currentBranch: Branch | null
  remotes: Remote[]
  /**
   * Whether `remotes` above is an ANSWER or just the empty seed.
   *
   * A newly opened tab starts with `remotes: []` before anything has asked
   * git, which is the same value a repository with no remote at all ends up
   * with — so "no remote configured", the rule that greys out Fetch/Pull/Push
   * and refuses the shortcut, could not tell the two apart and briefly
   * asserted it about every repository the app had only just opened.
   *
   * Set by `updateRepoData` for any write that carries a real `remotes` list,
   * so a reader cannot mistake "not read yet" for "read, and empty" and no
   * writer has to remember to set it.
   */
  remotesLoaded?: boolean
  status: StatusEntry[]
  stagedFiles: StatusEntry[]
  unstagedFiles: StatusEntry[]
  /** Lightweight tab-badge snapshot preserved for background tabs. */
  badgeSummary?: RepoBadgeSummary
}

// Persisted state for open repositories (just paths, not full data)
export interface PersistedOpenRepo {
  path: string
  name: string
}

export interface RepositoryState {
  // Open repositories (tabs)
  openRepositories: OpenRepository[]
  activeIndex: number

  // Persisted open repos (restored on startup)
  persistedOpenRepos: PersistedOpenRepo[]
  // Path of the tab that was active when the app last persisted — restored
  // by restorePersistedRepositories so a restart lands on the same tab
  persistedActivePath: string | null

  // Loading state
  isLoading: boolean
  error: string | null

  // Recent repositories (persisted)
  recentRepositories: RecentRepository[]

  // Actions - Repository management
  /**
   * Open a repo as a tab. By default it becomes the active tab; pass
   * `{ activate: false }` when opening several repos in a batch (workspace
   * open) so each add doesn't fire the activation side effects (index
   * builds, integration checks) — activate the final one explicitly.
   */
  addRepository: (repo: Repository, options?: { activate?: boolean }) => void
  /** Replace the tab set while keeping the active repository when it is still present. */
  replaceRepositories: (repositories: readonly Repository[]) => void
  removeRepository: (path: string) => void
  /** Remove a repo from the persisted list only (e.g. it failed to restore) */
  prunePersistedRepo: (path: string) => void
  setActiveIndex: (index: number) => void
  setActiveByPath: (path: string) => void

  // Actions - Update repo data
  setLoading: (loading: boolean) => void
  setError: (error: string | null) => void
  /** Update any open repo's data by path — works for background tabs too */
  updateRepoData: (path: string, data: Partial<Omit<OpenRepository, 'repository'>>) => void
  updateActiveRepository: (repo: Repository) => void

  // Actions - Recent repositories
  addRecentRepository: (path: string, name: string) => void
  removeRecentRepository: (path: string) => void
  clearRecentRepositories: () => void

  // Getters
  getActiveRepository: () => OpenRepository | null
  getPersistedOpenRepos: () => PersistedOpenRepo[]
  reset: () => void
}

const MAX_RECENT = 10

const initialState = {
  openRepositories: [] as OpenRepository[],
  activeIndex: -1,
  persistedOpenRepos: [] as PersistedOpenRepo[],
  persistedActivePath: null as string | null,
  isLoading: false,
  error: null,
  recentRepositories: [] as RecentRepository[],
}

const createEmptyRepoData = (repo: Repository): OpenRepository => ({
  repository: repo,
  branches: [],
  currentBranch: null,
  // Seeded, NOT read: see `remotesLoaded`.
  remotes: [],
  remotesLoaded: false,
  status: [],
  stagedFiles: [],
  unstagedFiles: [],
})

function buildBadgeSummary(entry: OpenRepository): RepoBadgeSummary {
  const previous = entry.badgeSummary
  return {
    dirtyCount: entry.status.length > 0 ? entry.status.length : (previous?.dirtyCount ?? 0),
    currentBranchName: entry.currentBranch?.shorthand ?? previous?.currentBranchName ?? null,
    ahead: entry.currentBranch?.aheadBehind?.ahead ?? previous?.ahead ?? 0,
    behind: entry.currentBranch?.aheadBehind?.behind ?? previous?.behind ?? 0,
  }
}

function compactInactiveRepo(entry: OpenRepository): OpenRepository {
  const badgeSummary = buildBadgeSummary(entry)
  if (
    entry.branches.length === 0 &&
    entry.status.length === 0 &&
    entry.stagedFiles.length === 0 &&
    entry.unstagedFiles.length === 0 &&
    entry.currentBranch === null &&
    entry.badgeSummary?.dirtyCount === badgeSummary.dirtyCount &&
    entry.badgeSummary?.currentBranchName === badgeSummary.currentBranchName &&
    entry.badgeSummary?.ahead === badgeSummary.ahead &&
    entry.badgeSummary?.behind === badgeSummary.behind
  ) {
    return entry
  }
  return {
    ...entry,
    branches: [],
    currentBranch: null,
    status: [],
    stagedFiles: [],
    unstagedFiles: [],
    badgeSummary,
  }
}

function compactPreviousActive(repos: OpenRepository[], previousActiveIndex: number, nextActiveIndex: number): OpenRepository[] {
  if (previousActiveIndex === nextActiveIndex || previousActiveIndex < 0 || previousActiveIndex >= repos.length) {
    return repos
  }
  const compacted = compactInactiveRepo(repos[previousActiveIndex])
  if (compacted === repos[previousActiveIndex]) return repos
  const next = [...repos]
  next[previousActiveIndex] = compacted
  return next
}

function toPersistedOpenRepo(repo: Repository): PersistedOpenRepo {
  return {
    path: repo.path,
    name: repo.name || repo.path.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || repo.path,
  }
}

/** Checks if activeIndex is valid for the openRepositories array */
function isActiveIndexValid(state: Pick<RepositoryState, 'activeIndex' | 'openRepositories'>): boolean {
  return state.activeIndex >= 0 && state.activeIndex < state.openRepositories.length
}

export const repositoryStore = createStore<RepositoryState>()(
  persist(
    (set, get) => ({
      ...initialState,

      // Repository management
      addRepository: (repo, options) => {
        const persistedRepo = toPersistedOpenRepo(repo)
        const activate = options?.activate ?? true

        set(state => {
          const existingIndex = state.openRepositories.findIndex(r => r.repository.path === repo.path)

          if (existingIndex >= 0) {
            if (!activate) return state
            return {
              openRepositories: compactPreviousActive(state.openRepositories, state.activeIndex, existingIndex),
              activeIndex: existingIndex,
            }
          }

          const newIndex = state.openRepositories.length
          const baseRepos = activate ? compactPreviousActive(state.openRepositories, state.activeIndex, newIndex) : state.openRepositories
          const newRepos = [...baseRepos, createEmptyRepoData(repo)]
          const newPersistedRepos = state.persistedOpenRepos.some(r => r.path === repo.path) ? state.persistedOpenRepos : [...state.persistedOpenRepos, persistedRepo]

          return {
            openRepositories: newRepos,
            activeIndex: activate ? newIndex : state.activeIndex,
            persistedOpenRepos: newPersistedRepos,
            error: null,
          }
        })

        // Add to recent
        get().addRecentRepository(persistedRepo.path, persistedRepo.name)
      },

      replaceRepositories: repositories => {
        const state = get()
        const activeRepo = state.getActiveRepository()
        const openRepositories: OpenRepository[] = []
        for (const repo of repositories) {
          if (openRepositories.some(entry => samePath(entry.repository.path, repo.path))) {
            continue
          }
          const existing = activeRepo && samePath(activeRepo.repository.path, repo.path) ? activeRepo : state.openRepositories.find(entry => samePath(entry.repository.path, repo.path))
          openRepositories.push(existing ?? createEmptyRepoData(repo))
        }

        const retainedIndex = activeRepo ? openRepositories.indexOf(activeRepo) : -1
        const activeIndex = retainedIndex >= 0 ? retainedIndex : openRepositories.length - 1
        const compactedRepositories = openRepositories.map((entry, idx) => (idx === activeIndex ? entry : compactInactiveRepo(entry)))
        const persistedOpenRepos = compactedRepositories.map(entry => toPersistedOpenRepo(entry.repository))
        const activePath = compactedRepositories[activeIndex]?.repository.path ?? null
        set({
          openRepositories: compactedRepositories,
          persistedOpenRepos,
          activeIndex,
          persistedActivePath: activePath,
          error: null,
        })

        for (const { path, name } of persistedOpenRepos) {
          state.addRecentRepository(path, name)
        }
      },

      removeRepository: path => {
        set(state => {
          const index = state.openRepositories.findIndex(r => r.repository.path === path)
          if (index < 0) return state

          const newRepos = state.openRepositories.filter(r => r.repository.path !== path)
          const newPersistedRepos = state.persistedOpenRepos.filter(r => r.path !== path)
          let newActiveIndex = state.activeIndex

          if (newRepos.length === 0) {
            newActiveIndex = -1
          } else if (state.activeIndex === index) {
            // The active tab was closed. Prefer the tab that "shifted in" from
            // the right (matches browser/VS Code behaviour); fall back to the
            // tab on the left when the closed tab was the last one.
            newActiveIndex = Math.min(state.activeIndex, newRepos.length - 1)
          } else if (state.activeIndex > index) {
            // A tab to the left of active was closed; everything shifts down.
            newActiveIndex = state.activeIndex - 1
          }

          return {
            openRepositories: newRepos,
            persistedOpenRepos: newPersistedRepos,
            activeIndex: newActiveIndex,
          }
        })
      },

      prunePersistedRepo: path => {
        set(state => ({
          persistedOpenRepos: state.persistedOpenRepos.filter(r => r.path !== path),
        }))
      },

      setActiveIndex: index => {
        set(state => {
          if (index < 0 || index >= state.openRepositories.length) {
            return state
          }
          if (index === state.activeIndex) return state
          return {
            openRepositories: compactPreviousActive(state.openRepositories, state.activeIndex, index),
            activeIndex: index,
          }
        })
      },

      setActiveByPath: path => {
        set(state => {
          const index = state.openRepositories.findIndex(r => r.repository.path === path)
          if (index < 0) return state
          if (index === state.activeIndex) return state
          return {
            openRepositories: compactPreviousActive(state.openRepositories, state.activeIndex, index),
            activeIndex: index,
          }
        })
      },

      // Loading/error state
      setLoading: isLoading => set({ isLoading }),

      setError: error => set({ error, isLoading: false }),

      // Update repo data. All updates funnel through updateRepoData so any
      // open repo (active or background) can be updated by path without
      // touching activeIndex.
      updateRepoData: (path, data) => {
        set(state => {
          const index = state.openRepositories.findIndex(r => r.repository.path === path)
          if (index < 0) return state
          const current = state.openRepositories[index]
          const next: OpenRepository = {
            ...current,
            ...data,
            ...(data.remotes != null ? { remotesLoaded: true } : {}),
          }
          if (data.status !== undefined && data.stagedFiles === undefined && data.unstagedFiles === undefined) {
            next.stagedFiles = data.status.filter(s => s.isStaged)
            next.unstagedFiles = data.status.filter(s => !s.isStaged)
          }
          if (data.badgeSummary === undefined && (data.status !== undefined || data.currentBranch !== undefined)) {
            const prevBadge = current.badgeSummary
            next.badgeSummary = {
              dirtyCount: data.status !== undefined ? data.status.length : (prevBadge?.dirtyCount ?? current.status.length),
              currentBranchName: data.currentBranch !== undefined ? (data.currentBranch?.shorthand ?? null) : (prevBadge?.currentBranchName ?? current.currentBranch?.shorthand ?? null),
              ahead: data.currentBranch !== undefined ? (data.currentBranch?.aheadBehind?.ahead ?? 0) : (prevBadge?.ahead ?? current.currentBranch?.aheadBehind?.ahead ?? 0),
              behind: data.currentBranch !== undefined ? (data.currentBranch?.aheadBehind?.behind ?? 0) : (prevBadge?.behind ?? current.currentBranch?.aheadBehind?.behind ?? 0),
            }
          }
          const newRepos = [...state.openRepositories]
          newRepos[index] = next
          return { openRepositories: newRepos }
        })
      },

      updateActiveRepository: repo => {
        set(state => {
          if (!isActiveIndexValid(state)) return state
          const newRepos = [...state.openRepositories]
          newRepos[state.activeIndex] = {
            ...newRepos[state.activeIndex],
            repository: repo,
          }
          return { openRepositories: newRepos }
        })
      },

      // Recent repositories
      addRecentRepository: (path, name) => {
        set(state => {
          const filtered = state.recentRepositories.filter(r => r.path !== path)
          const newRecent: RecentRepository = {
            path,
            name,
            lastOpened: Date.now(),
          }
          return {
            recentRepositories: [newRecent, ...filtered].slice(0, MAX_RECENT),
          }
        })
      },

      removeRecentRepository: path => {
        set(state => ({
          recentRepositories: state.recentRepositories.filter(r => r.path !== path),
        }))
      },

      clearRecentRepositories: () => {
        set({ recentRepositories: [] })
      },

      // Getters
      getActiveRepository: () => {
        const state = get()
        if (state.activeIndex < 0 || state.activeIndex >= state.openRepositories.length) {
          return null
        }
        return state.openRepositories[state.activeIndex]
      },

      getPersistedOpenRepos: () => {
        return get().persistedOpenRepos
      },

      reset: () => {
        set(initialState)
      },
    }),
    {
      name: 'gitduda-repositories',
      partialize: state => ({
        recentRepositories: state.recentRepositories,
        persistedOpenRepos: state.persistedOpenRepos,
        activeIndex: state.activeIndex,
        // Derive the active PATH at persist time: activeIndex alone can't be
        // restored (openRepositories is rebuilt async at startup, so the
        // rehydrate hook clamps the index). Keep the previous value while no
        // repo is active (e.g. during the startup window before restore).
        persistedActivePath: state.openRepositories[state.activeIndex]?.repository.path ?? state.persistedActivePath,
      }),
      onRehydrateStorage: () => state => {
        // Clamp activeIndex to valid range — openRepositories starts empty
        // and is rebuilt async by restorePersistedRepositories()
        if (state && state.activeIndex >= state.openRepositories.length) {
          state.activeIndex = state.openRepositories.length > 0 ? 0 : -1
        }
      },
    },
  ),
)
