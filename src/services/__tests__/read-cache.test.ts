import { expect } from '@open-wc/testing'
import type { Remote } from '../../types/git.types.ts'
import {
  addRemote,
  addWorktree,
  clearGitReadCaches,
  detectGitHubRepo,
  getRemotes,
  getWorktrees,
  invalidateRemotesAndGitHubRepoCache,
  lockWorktree,
  pruneWorktrees,
  removeRemote,
  removeWorktree,
  renameRemote,
  setRemoteUrl,
  unlockWorktree,
  type DetectedGitHubRepo,
  type Worktree,
} from '../git.service.ts'
import { GIT_READ_CACHE_TTL_MS } from '../git/read-cache.ts'

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>
let mockInvoke: MockInvoke = () => Promise.resolve(null)
const invokeHistory: Array<{ command: string; args: unknown }> = []

;(globalThis as unknown as { __TAURI_INTERNALS__: { invoke: MockInvoke } }).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => {
    invokeHistory.push({ command, args })
    return mockInvoke(command, args)
  },
}

const sampleRemotes: Remote[] = [{ name: 'origin', url: 'https://github.com/org/repo.git', pushUrl: null }]
const sampleWorktrees: Worktree[] = [
  {
    path: '/repo/a',
    headOid: 'abc123',
    branch: 'main',
    isMain: true,
    isLocked: false,
    lockReason: null,
    isBare: false,
    isPrunable: false,
  },
]
const sampleGitHubRepo: DetectedGitHubRepo = {
  owner: 'org',
  repo: 'repo',
  remoteName: 'origin',
}

describe('git read cache (coalescing, TTL, invalidation)', () => {
  const realDateNow = Date.now
  let fakeNow = 1_000_000

  beforeEach(() => {
    fakeNow = 1_000_000
    Date.now = () => fakeNow
    clearGitReadCaches()
    invokeHistory.length = 0
    mockInvoke = () => Promise.resolve(null)
  })

  afterEach(() => {
    Date.now = realDateNow
    clearGitReadCaches()
  })

  it('coalesces concurrent getRemotes calls into a single IPC and caches within TTL', async () => {
    let resolveInvoke!: (value: Remote[]) => void
    mockInvoke = () =>
      new Promise<Remote[]>(resolve => {
        resolveInvoke = resolve
      })

    const p1 = getRemotes('/repo/a')
    const p2 = getRemotes('/repo/a')
    expect(invokeHistory.filter(i => i.command === 'get_remotes')).to.have.length(1)

    resolveInvoke(sampleRemotes)
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.success).to.be.true
    expect(r2.data).to.deep.equal(sampleRemotes)

    // Within TTL: served from cache without a second IPC
    fakeNow += GIT_READ_CACHE_TTL_MS - 1
    const r3 = await getRemotes('/repo/a')
    expect(r3.success).to.be.true
    expect(invokeHistory.filter(i => i.command === 'get_remotes')).to.have.length(1)

    // After TTL expires: re-fetches
    fakeNow += 2
    mockInvoke = () => Promise.resolve(sampleRemotes)
    await getRemotes('/repo/a')
    expect(invokeHistory.filter(i => i.command === 'get_remotes')).to.have.length(2)
  })

  it('coalesces concurrent getWorktrees calls and invalidates on all worktree mutations', async () => {
    let resolveInvoke!: (value: Worktree[]) => void
    mockInvoke = (cmd: string) => {
      if (cmd === 'get_worktrees') {
        return new Promise<Worktree[]>(resolve => {
          resolveInvoke = resolve
        })
      }
      return Promise.resolve(null)
    }

    const p1 = getWorktrees('/repo/wt')
    const p2 = getWorktrees('/repo/wt')
    expect(invokeHistory.filter(i => i.command === 'get_worktrees')).to.have.length(1)
    resolveInvoke(sampleWorktrees)
    await Promise.all([p1, p2])

    // Cached read does not re-invoke
    await getWorktrees('/repo/wt')
    expect(invokeHistory.filter(i => i.command === 'get_worktrees')).to.have.length(1)

    // Every worktree mutation invalidates the cache
    mockInvoke = (cmd: string) => (cmd === 'get_worktrees' ? Promise.resolve(sampleWorktrees) : Promise.resolve(null))

    await addWorktree('/repo/wt', '/repo/wt-2', { branch: 'feat' })
    await getWorktrees('/repo/wt')
    expect(invokeHistory.filter(i => i.command === 'get_worktrees')).to.have.length(2)

    await removeWorktree('/repo/wt', '/repo/wt-2')
    await getWorktrees('/repo/wt')
    expect(invokeHistory.filter(i => i.command === 'get_worktrees')).to.have.length(3)

    await pruneWorktrees('/repo/wt')
    await getWorktrees('/repo/wt')
    expect(invokeHistory.filter(i => i.command === 'get_worktrees')).to.have.length(4)

    await lockWorktree('/repo/wt', '/repo/wt-2', 'busy')
    await getWorktrees('/repo/wt')
    expect(invokeHistory.filter(i => i.command === 'get_worktrees')).to.have.length(5)

    await unlockWorktree('/repo/wt', '/repo/wt-2')
    await getWorktrees('/repo/wt')
    expect(invokeHistory.filter(i => i.command === 'get_worktrees')).to.have.length(6)
  })

  it('keys detectGitHubRepo by `${path}::${remoteName ?? ""}` and invalidates by prefix on remote mutations', async () => {
    mockInvoke = (cmd: string, args?: unknown) => {
      if (cmd === 'detect_github_repo') {
        const remoteName = (args as { remoteName?: string })?.remoteName ?? 'origin'
        return Promise.resolve({ ...sampleGitHubRepo, remoteName })
      }
      if (cmd === 'get_remotes') return Promise.resolve(sampleRemotes)
      return Promise.resolve(sampleRemotes[0])
    }

    // Default remote and named remote use distinct cache keys
    await Promise.all([detectGitHubRepo('/repo/gh'), detectGitHubRepo('/repo/gh')])
    await detectGitHubRepo('/repo/gh', 'upstream')
    await detectGitHubRepo('/repo/other')

    expect(invokeHistory.filter(i => i.command === 'detect_github_repo')).to.have.length(3)

    // Repeat reads within TTL hit cache
    await detectGitHubRepo('/repo/gh')
    await detectGitHubRepo('/repo/gh', 'upstream')
    expect(invokeHistory.filter(i => i.command === 'detect_github_repo')).to.have.length(3)

    // Remote mutations invalidate both getRemotes and all detectGitHubRepo keys for that repo only
    await getRemotes('/repo/gh')
    expect(invokeHistory.filter(i => i.command === 'get_remotes')).to.have.length(1)

    await addRemote('/repo/gh', 'fork', 'https://github.com/me/repo.git')
    await getRemotes('/repo/gh')
    await detectGitHubRepo('/repo/gh')
    await detectGitHubRepo('/repo/gh', 'upstream')
    await detectGitHubRepo('/repo/other') // still cached

    expect(invokeHistory.filter(i => i.command === 'get_remotes')).to.have.length(2)
    expect(invokeHistory.filter(i => i.command === 'detect_github_repo')).to.have.length(5)

    // Verify remaining remote mutations also invalidate
    await removeRemote('/repo/gh', 'fork')
    await getRemotes('/repo/gh')
    expect(invokeHistory.filter(i => i.command === 'get_remotes')).to.have.length(3)

    await renameRemote('/repo/gh', 'origin', 'upstream')
    await getRemotes('/repo/gh')
    expect(invokeHistory.filter(i => i.command === 'get_remotes')).to.have.length(4)

    await setRemoteUrl('/repo/gh', 'upstream', 'https://github.com/org/new.git')
    await getRemotes('/repo/gh')
    expect(invokeHistory.filter(i => i.command === 'get_remotes')).to.have.length(5)

    // Explicit invalidation helper (used on config-changed)
    invalidateRemotesAndGitHubRepoCache('/repo/gh')
    await getRemotes('/repo/gh')
    await detectGitHubRepo('/repo/gh')
    expect(invokeHistory.filter(i => i.command === 'get_remotes')).to.have.length(6)
    expect(invokeHistory.filter(i => i.command === 'detect_github_repo')).to.have.length(6)
  })
})
