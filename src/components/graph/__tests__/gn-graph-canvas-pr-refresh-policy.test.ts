// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html, waitUntil } from '@open-wc/testing'
import { mergeRefreshSource } from '../../../app-shell.ts'
import { clearGitReadCaches } from '../../../services/git.service.ts'
import type { Commit, RefsByCommit } from '../../../types/git.types.ts'
import '../gn-graph-canvas.ts'
import {
  clearGraphCacheForTests,
  evictGraphCache,
  mergePrRefreshPolicy,
  PR_REFRESH_TTL_MS,
  refreshSourceToPrPolicy,
  type GnGraphCanvas,
} from '../gn-graph-canvas.ts'

// ── Tauri mock ─────────────────────────────────────────────────────────────
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
let mockInvoke: MockInvoke = () => Promise.resolve(null)
const invokedCommands: string[] = []

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => {
    invokedCommands.push(command)
    return mockInvoke(command, args)
  },
  transformCallback: () => cbId++,
}

const REPO_PATH = '/test/pr-policy-repo'

const commitA: Commit = {
  oid: 'a'.repeat(40),
  shortId: 'aaaaaaa',
  message: 'Initial commit',
  summary: 'Initial commit',
  body: '',
  author: { name: 'Dev', email: 'dev@example.com', timestamp: 1700000000 },
  committer: { name: 'Dev', email: 'dev@example.com', timestamp: 1700000000 },
  parentIds: [],
  timestamp: 1700000000,
}

const refs: RefsByCommit = {
  [commitA.oid]: [{ name: 'refs/heads/main', shorthand: 'main', refType: 'localBranch', isHead: true }],
}

function countCommand(cmd: string): number {
  return invokedCommands.filter(c => c === cmd).length
}

function installDefaultMocks(): void {
  mockInvoke = async (command: string) => {
    switch (command) {
      case 'get_commit_history':
        return [commitA]
      case 'get_commit_total':
        return 1
      case 'get_refs_by_commit':
        return refs
      case 'detect_github_repo':
        return {
          owner: 'octo',
          repo: 'demo',
          remoteName: 'origin',
          remoteUrl: 'https://github.com/octo/demo.git',
        }
      case 'check_github_connection':
        return { connected: true, user: { login: 'octo' } }
      case 'list_pull_requests':
        return [
          {
            number: 42,
            state: 'open',
            draft: false,
            htmlUrl: 'https://github.com/octo/demo/pull/42',
            headSha: commitA.oid,
            headRef: 'main',
            mergedAt: null,
          },
        ]
      default:
        return null
    }
  }
}

describe('RefreshSource & PR refresh policy', () => {
  describe('mergeRefreshSource precedence (manual > remote > default > watcher)', () => {
    it('never downgrades a stronger pending source', () => {
      expect(mergeRefreshSource(null, 'watcher')).to.equal('watcher')
      expect(mergeRefreshSource('manual', 'watcher')).to.equal('manual')
      expect(mergeRefreshSource('manual', 'remote')).to.equal('manual')
      expect(mergeRefreshSource('manual', 'default')).to.equal('manual')
      expect(mergeRefreshSource('remote', 'watcher')).to.equal('remote')
      expect(mergeRefreshSource('remote', 'default')).to.equal('remote')
      expect(mergeRefreshSource('default', 'watcher')).to.equal('default')
    })

    it('upgrades a weaker pending source when a stronger one arrives', () => {
      expect(mergeRefreshSource('watcher', 'default')).to.equal('default')
      expect(mergeRefreshSource('watcher', 'remote')).to.equal('remote')
      expect(mergeRefreshSource('watcher', 'manual')).to.equal('manual')
      expect(mergeRefreshSource('default', 'remote')).to.equal('remote')
      expect(mergeRefreshSource('remote', 'manual')).to.equal('manual')
    })
  })

  describe('PrRefreshPolicy mapping & precedence (force > ttl > skip)', () => {
    it('maps RefreshSource to PrRefreshPolicy', () => {
      expect(refreshSourceToPrPolicy('watcher')).to.equal('skip')
      expect(refreshSourceToPrPolicy('default')).to.equal('ttl')
      expect(refreshSourceToPrPolicy('remote')).to.equal('ttl')
      expect(refreshSourceToPrPolicy(undefined)).to.equal('ttl')
      expect(refreshSourceToPrPolicy('manual')).to.equal('force')
    })

    it('preserves the strongest policy when coalescing queued reloads', () => {
      expect(mergePrRefreshPolicy(null, 'skip')).to.equal('skip')
      expect(mergePrRefreshPolicy('force', 'skip')).to.equal('force')
      expect(mergePrRefreshPolicy('force', 'ttl')).to.equal('force')
      expect(mergePrRefreshPolicy('ttl', 'skip')).to.equal('ttl')
      expect(mergePrRefreshPolicy('skip', 'ttl')).to.equal('ttl')
      expect(mergePrRefreshPolicy('skip', 'force')).to.equal('force')
      expect(mergePrRefreshPolicy('ttl', 'force')).to.equal('force')
    })
  })

  describe('gn-graph-canvas PR refresh throttling', () => {
    const realDateNow = Date.now
    let fakeNow = 2_000_000

    beforeEach(() => {
      fakeNow = 2_000_000
      Date.now = () => fakeNow
      clearGraphCacheForTests()
      clearGitReadCaches()
      invokedCommands.length = 0
      installDefaultMocks()
    })

    afterEach(() => {
      Date.now = realDateNow
      clearGraphCacheForTests()
      clearGitReadCaches()
    })

    it('skips GitHub PR calls on watcher refresh, enforces 2-min TTL on automatic refreshes, and bypasses TTL on manual refresh', async () => {
      const el = await fixture<GnGraphCanvas>(
        html`<gn-graph-canvas .repositoryPath=${REPO_PATH} .commitCount=${100}></gn-graph-canvas>`,
      )

      // Initial load uses 'ttl' and populates PRs once
      await waitUntil(() => countCommand('list_pull_requests') === 2, 'initial PR fetch should complete')
      expect(countCommand('check_github_connection')).to.equal(1)

      // 1. Watcher refresh: 0 calls to detect_github_repo, check_github_connection, or list_pull_requests
      invokedCommands.length = 0
      clearGitReadCaches()
      el.refresh({ source: 'watcher' })
      await waitUntil(() => countCommand('get_commit_history') === 1, 'watcher reload should complete')
      // Give background microtasks a chance to run if anything mistakenly fired
      await new Promise(r => setTimeout(r, 20))
      expect(countCommand('detect_github_repo')).to.equal(0)
      expect(countCommand('check_github_connection')).to.equal(0)
      expect(countCommand('list_pull_requests')).to.equal(0)

      // 2. Automatic refreshes ('default' and 'remote') within TTL: 0 GitHub PR calls
      invokedCommands.length = 0
      fakeNow += PR_REFRESH_TTL_MS - 10_000
      el.refresh({ source: 'default' })
      await waitUntil(() => countCommand('get_commit_history') === 1, 'default reload should complete')
      el.refresh({ source: 'remote' })
      await waitUntil(() => countCommand('get_commit_history') === 2, 'remote reload should complete')
      await new Promise(r => setTimeout(r, 20))
      expect(countCommand('check_github_connection')).to.equal(0)
      expect(countCommand('list_pull_requests')).to.equal(0)

      // 3. Manual refresh within TTL: bypasses TTL and fetches PRs
      invokedCommands.length = 0
      el.refresh({ source: 'manual' })
      await waitUntil(() => countCommand('list_pull_requests') === 2, 'manual refresh should force PR fetch')
      expect(countCommand('check_github_connection')).to.equal(1)

      // 4. After TTL expires, automatic refresh fetches PRs again
      invokedCommands.length = 0
      fakeNow += PR_REFRESH_TTL_MS + 1
      el.refresh({ source: 'default' })
      await waitUntil(() => countCommand('list_pull_requests') === 2, 'expired TTL should fetch PRs')
      expect(countCommand('check_github_connection')).to.equal(1)

      // 5. evictGraphCache clears PR TTL for the repo
      invokedCommands.length = 0
      evictGraphCache(REPO_PATH)
      el.refresh({ source: 'default' })
      await waitUntil(() => countCommand('list_pull_requests') === 2, 'evicted repo should fetch PRs')
      expect(countCommand('check_github_connection')).to.equal(1)
    })

    it('preserves stronger queued policy when manual and watcher refreshes coalesce mid-load', async () => {
      const el = await fixture<GnGraphCanvas>(
        html`<gn-graph-canvas .repositoryPath=${REPO_PATH} .commitCount=${100}></gn-graph-canvas>`,
      )
      await waitUntil(() => countCommand('list_pull_requests') === 2, 'initial PR fetch should complete')

      // Block the next get_commit_history so we can queue manual + watcher while in flight
      let releaseFirstReload!: () => void
      let historyCalls = 0
      const baseMocks = mockInvoke
      mockInvoke = (command: string, args?: unknown) => {
        if (command === 'get_commit_history') {
          historyCalls++
          if (historyCalls === 1) {
            return new Promise(resolve => {
              releaseFirstReload = () => resolve([commitA])
            })
          }
        }
        return baseMocks(command, args)
      }

      invokedCommands.length = 0
      el.refresh({ source: 'watcher' }) // starts in-flight load (policy = skip)
      await waitUntil(() => historyCalls === 1, 'first reload should be in flight')

      // Queue manual, then watcher — manual must win over watcher
      el.refresh({ source: 'manual' })
      el.refresh({ source: 'watcher' })

      releaseFirstReload()
      await waitUntil(() => countCommand('list_pull_requests') === 2, 'queued manual refresh should force PR fetch')
      expect(countCommand('check_github_connection')).to.equal(1)
    })
  })
})
