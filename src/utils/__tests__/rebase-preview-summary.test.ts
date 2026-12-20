import { expect } from '@open-wc/testing'

type MockInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>

let cbId = 0
let mockInvoke: MockInvoke = () => Promise.resolve(null)
const invokeCalls: Array<{ command: string; args?: Record<string, unknown> }> = []

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: Record<string, unknown>) => {
    invokeCalls.push({ command, args })
    return mockInvoke(command, args)
  },
  transformCallback: () => cbId++,
}

import { loadRebasePreview } from '../rebase-preview-summary.ts'
import type { CommitFileEntry, RebaseCommit } from '../../types/git.types.ts'
import type { RebasePreview } from '../../services/git/merge-rebase.ts'

const REPO_PATH = '/test/repo'

function makeCommit(oid: string, summary: string, shortId = oid.slice(0, 7)): RebaseCommit {
  return {
    oid,
    shortId,
    summary,
    body: '',
    action: 'pick',
  }
}

function makeFile(
  path: string,
  status: CommitFileEntry['status'],
  additions: number,
  deletions: number,
  oldPath: string | null = null
): CommitFileEntry {
  return { path, oldPath, status, additions, deletions }
}

function makePreview(overrides: Partial<RebasePreview> = {}): RebasePreview {
  return {
    totalCommits: 0,
    cleanCommits: 0,
    conflictingCommits: 0,
    conflicts: [],
    ...overrides,
  }
}

describe('loadRebasePreview', () => {
  beforeEach(() => {
    invokeCalls.length = 0
    mockInvoke = () => Promise.resolve(null)
  })

  it('returns immediately without invoking backend when requiresCheckout is true', async () => {
    const result = await loadRebasePreview(REPO_PATH, 'origin/main', { requiresCheckout: true })

    expect(result).to.deep.equal({
      commits: [],
      uniqueFiles: [],
      totalAdditions: 0,
      totalDeletions: 0,
      mergeCount: 0,
      preview: null,
      error: null,
    })
    expect(invokeCalls).to.have.length(0)
  })

  it('aggregates unique files with FileStatus precedence, oldPath preservation, and summed stats', async () => {
    const commits = [
      makeCommit('1111111aaa', 'first commit'),
      makeCommit('2222222bbb', 'second commit'),
      makeCommit('3333333ccc', 'third commit'),
    ]

    mockInvoke = async (command, args) => {
      if (command === 'get_rebase_commits') {
        return { commits, mergeCount: 1 }
      }
      if (command === 'preview_rebase') {
        return makePreview({ totalCommits: 3, cleanCommits: 3 })
      }
      if (command === 'get_commit_files') {
        if (args?.commitOid === '1111111aaa') {
          return [
            makeFile('src/renamed.ts', 'renamed', 10, 2, 'src/old.ts'),
            makeFile('src/lifecycle.ts', 'new', 20, 0),
          ]
        }
        if (args?.commitOid === '2222222bbb') {
          return [
            makeFile('src/renamed.ts', 'modified', 5, 1),
            makeFile('src/lifecycle.ts', 'modified', 3, 4),
          ]
        }
        if (args?.commitOid === '3333333ccc') {
          return [
            makeFile('src/lifecycle.ts', 'deleted', 0, 19),
            makeFile('src/copied.ts', 'copied', 7, 0, 'src/template.ts'),
          ]
        }
      }
      return null
    }

    const result = await loadRebasePreview(REPO_PATH, 'main')

    expect(result.error).to.be.null
    expect(result.mergeCount).to.equal(1)
    expect(result.commits).to.have.length(3)
    expect(result.uniqueFiles).to.deep.equal([
      { path: 'src/copied.ts', oldPath: 'src/template.ts', status: 'copied', additions: 7, deletions: 0 },
      { path: 'src/lifecycle.ts', oldPath: null, status: 'deleted', additions: 23, deletions: 23 },
      { path: 'src/renamed.ts', oldPath: 'src/old.ts', status: 'renamed', additions: 15, deletions: 3 },
    ])
    expect(result.totalAdditions).to.equal(45)
    expect(result.totalDeletions).to.equal(26)
  })

  it('matches predicted conflicts only for exact unique commit summaries', async () => {
    const commits = [
      makeCommit('aaaa1111', 'Unique feature commit'),
      makeCommit('bbbb2222', 'Duplicate message'),
      makeCommit('cccc3333', 'Duplicate message'),
    ]

    mockInvoke = async (command) => {
      if (command === 'get_rebase_commits') {
        return { commits, mergeCount: 0 }
      }
      if (command === 'preview_rebase') {
        return makePreview({
          totalCommits: 3,
          cleanCommits: 0,
          conflictingCommits: 3,
          conflicts: [
            { commitSummary: 'Unique feature commit', filePath: 'src/a.ts' },
            { commitSummary: '  Unique feature commit  ', filePath: 'src/a.ts' },
            { commitSummary: 'Duplicate message', filePath: 'src/ambiguous.ts' },
            { commitSummary: '   ', filePath: 'src/blank.ts' },
          ],
        })
      }
      if (command === 'get_commit_files') {
        return []
      }
      return null
    }

    const result = await loadRebasePreview(REPO_PATH, 'main')

    expect(result.commits[0].hasConflict).to.be.true
    expect(result.commits[0].conflictFiles).to.deep.equal(['src/a.ts'])

    // Ambiguous and empty summaries must NOT be attached to individual commits.
    expect(result.commits[1].hasConflict).to.be.false
    expect(result.commits[1].conflictFiles).to.deep.equal([])
    expect(result.commits[2].hasConflict).to.be.false
    expect(result.commits[2].conflictFiles).to.deep.equal([])

    // Full conflict list remains available on preview for banner/files tab highlighting.
    expect(result.preview?.conflicts).to.have.length(4)
  })

  it('fetches commit files in batches of at most 8', async () => {
    const commits = Array.from({ length: 10 }, (_, idx) =>
      makeCommit(`oid-${String(idx).padStart(4, '0')}`, `commit ${idx}`)
    )

    let inFlight = 0
    let maxInFlight = 0
    const deferreds: Array<() => void> = []

    mockInvoke = (command) => {
      if (command === 'get_rebase_commits') {
        return Promise.resolve({ commits, mergeCount: 0 })
      }
      if (command === 'preview_rebase') {
        return Promise.resolve(makePreview({ totalCommits: 10, cleanCommits: 10 }))
      }
      if (command === 'get_commit_files') {
        inFlight++
        if (inFlight > maxInFlight) maxInFlight = inFlight
        return new Promise((resolve) => {
          deferreds.push(() => {
            inFlight--
            resolve([])
          })
          // Release a batch once 8 are queued (or after the remaining 2).
          if (deferreds.length === 8) {
            deferreds.splice(0).forEach((fn) => fn())
          }
        })
      }
      return Promise.resolve(null)
    }

    const promise = loadRebasePreview(REPO_PATH, 'main')
    // Flush microtasks so the second batch of 2 starts and can be resolved.
    await new Promise((r) => setTimeout(r, 0))
    deferreds.splice(0).forEach((fn) => fn())

    const result = await promise
    expect(result.commits).to.have.length(10)
    expect(maxInFlight).to.equal(8)
  })

  it('tolerates failures in previewRebase and individual getCommitFiles calls', async () => {
    const commits = [
      makeCommit('1111111', 'ok commit'),
      makeCommit('2222222', 'failing files commit'),
    ]

    mockInvoke = async (command, args) => {
      if (command === 'get_rebase_commits') {
        return { commits, mergeCount: 0 }
      }
      if (command === 'preview_rebase') {
        throw new Error('worktree failed')
      }
      if (command === 'get_commit_files') {
        if (args?.commitOid === '2222222') {
          throw new Error('diff failed')
        }
        return [makeFile('src/ok.ts', 'modified', 4, 2)]
      }
      return null
    }

    const result = await loadRebasePreview(REPO_PATH, 'main')

    expect(result.error).to.be.null
    expect(result.preview).to.be.null
    expect(result.commits[0].files).to.have.length(1)
    expect(result.commits[1].files).to.deep.equal([])
    expect(result.totalAdditions).to.equal(4)
    expect(result.totalDeletions).to.equal(2)
  })

  it('handles empty rebase plan', async () => {
    mockInvoke = async (command) => {
      if (command === 'get_rebase_commits') {
        return { commits: [], mergeCount: 0 }
      }
      if (command === 'preview_rebase') {
        return makePreview({ totalCommits: 0, cleanCommits: 0 })
      }
      return null
    }

    const result = await loadRebasePreview(REPO_PATH, 'main')

    expect(result.error).to.be.null
    expect(result.commits).to.deep.equal([])
    expect(result.uniqueFiles).to.deep.equal([])
    expect(result.totalAdditions).to.equal(0)
    expect(result.totalDeletions).to.equal(0)
  })

  it('returns error when getRebaseCommits fails while preserving preview if available', async () => {
    mockInvoke = async (command) => {
      if (command === 'get_rebase_commits') {
        throw new Error('cannot compute commits')
      }
      if (command === 'preview_rebase') {
        return makePreview({ totalCommits: 1, cleanCommits: 0, conflictingCommits: 1 })
      }
      return null
    }

    const result = await loadRebasePreview(REPO_PATH, 'main')

    expect(result.error).to.equal('cannot compute commits')
    expect(result.commits).to.deep.equal([])
    expect(result.preview?.conflictingCommits).to.equal(1)
  })
})
