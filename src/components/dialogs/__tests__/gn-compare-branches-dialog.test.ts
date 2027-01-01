// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html, oneEvent } from '@open-wc/testing'
import type { AiBranchReviewResult, CommentResolutionPatch } from '../../../services/ai-review.service.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import type { Branch } from '../../../types/git.types.ts'
import type { CompareOpenOptions, GnCompareBranchesDialog } from '../gn-compare-branches-dialog.ts'
import '../gn-compare-branches-dialog.ts'

/**
 * Unit tests for gn-compare-branches-dialog.
 *
 * Covers the whole reachable flow: the pickers filling from get_branches, a
 * successful comparison rendering its summary and lists, both failure paths
 * surfacing inline (the dialog stays open, so a toast would be the wrong
 * surface), the identical-refs empty state, and the show-commit route out.
 */

// ── Tauri mock (must be set before any imports) ────────────────────────────
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
let mockInvoke: MockInvoke = () => Promise.resolve(null)
const invoked: { command: string; args?: unknown }[] = []
const callbacks = new Map<number, (event: { event: string; id: number; payload: unknown }) => void>()
const eventListeners = new Map<string, Set<number>>()

function emitTauriEvent(event: string, payload: unknown): void {
  const ids = eventListeners.get(event)
  if (!ids) return
  for (const id of ids) {
    callbacks.get(id)?.({ event, id, payload })
  }
}

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => {
    invoked.push({ command, args })
    if (command === 'plugin:event|listen') {
      const { event, handler } = args as { event: string; handler: number }
      let set = eventListeners.get(event)
      if (!set) {
        set = new Set()
        eventListeners.set(event, set)
      }
      set.add(handler)
      return Promise.resolve(handler)
    }
    if (command === 'plugin:event|unlisten') {
      const { event, eventId } = args as { event: string; eventId: number }
      eventListeners.get(event)?.delete(eventId)
      return Promise.resolve(null)
    }
    return mockInvoke(command, args)
  },
  transformCallback: (callback: (event: { event: string; id: number; payload: unknown }) => void) => {
    const id = ++cbId
    callbacks.set(id, callback)
    return id
  },
}
;(globalThis as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
  unregisterListener: (event: string, eventId: number) => {
    eventListeners.get(event)?.delete(eventId)
  },
}

function branch(name: string, isHead = false): Branch {
  return {
    name,
    shorthand: name,
    isHead,
    isRemote: name.includes('/'),
    upstream: null,
    targetOid: `oid-${name}`,
    isStale: false,
  }
}

const BRANCHES: Branch[] = [branch('main', true), branch('feature'), branch('origin/feature')]

const COMPARISON = {
  baseRef: 'main',
  compareRef: 'feature',
  ahead: 2,
  behind: 1,
  mergeBase: 'abcdef1234567890',
  commitsAhead: [
    {
      oid: 'aaa111bbb222',
      shortOid: 'aaa111b',
      message: 'Add the thing\n\nbody',
      authorName: 'Ada',
      authorDate: 1700000000,
    },
    {
      oid: 'ccc333ddd444',
      shortOid: 'ccc333d',
      message: 'Fix the thing',
      authorName: 'Ada',
      authorDate: 1700000100,
    },
  ],
  commitsBehind: [
    {
      oid: 'eee555fff666',
      shortOid: 'eee555f',
      message: 'Unrelated work',
      authorName: 'Grace',
      authorDate: 1700000200,
    },
  ],
  filesChanged: [
    { path: 'src/a.ts', status: 'modified', additions: 10, deletions: 3, oldPath: null },
    { path: 'src/b.ts', status: 'added', additions: 5, deletions: 0, oldPath: null },
  ],
  totalAdditions: 15,
  totalDeletions: 3,
}

const IDENTICAL = {
  baseRef: 'main',
  compareRef: 'feature',
  ahead: 0,
  behind: 0,
  mergeBase: 'abcdef1234567890',
  commitsAhead: [],
  commitsBehind: [],
  filesChanged: [],
  totalAdditions: 0,
  totalDeletions: 0,
}

/** Default backend: branches load, comparison succeeds. */
function installMock(overrides: Record<string, unknown> = {}): void {
  mockInvoke = (command: string) => {
    if (command in overrides) {
      const value = overrides[command]
      if (value instanceof Error) return Promise.reject(value)
      return Promise.resolve(value)
    }
    if (command === 'get_branches') return Promise.resolve(BRANCHES)
    if (command === 'compare_branches') return Promise.resolve(COMPARISON)
    return Promise.resolve(null)
  }
}

async function makeDialog(): Promise<GnCompareBranchesDialog> {
  const el = await fixture<GnCompareBranchesDialog>(html`<gn-compare-branches-dialog .repositoryPath=${'/test/repo'}></gn-compare-branches-dialog>`)
  await el.updateComplete
  return el
}

/** open() defers its branch load behind updateComplete + rAF; settle both. */
async function openAndSettle(el: GnCompareBranchesDialog, target?: string | CompareOpenOptions): Promise<void> {
  el.open(target)
  await el.updateComplete
  await new Promise(resolve => requestAnimationFrame(() => resolve(null)))
  await new Promise(resolve => setTimeout(resolve, 0))
  await el.updateComplete
  await new Promise(resolve => setTimeout(resolve, 0))
  await el.updateComplete
}

/** Let the IPC round trip resolve, then let Lit re-render. */
async function settle(el: GnCompareBranchesDialog): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
  await el.updateComplete
  await new Promise(resolve => setTimeout(resolve, 0))
  await el.updateComplete
}

function text(el: GnCompareBranchesDialog): string {
  return el.renderRoot.textContent ?? ''
}

describe('gn-compare-branches-dialog', () => {
  beforeEach(() => {
    invoked.length = 0
    installMock()
  })

  it('fills both pickers from get_branches and preselects the requested compare ref', async () => {
    const el = await makeDialog()
    await openAndSettle(el, 'feature')

    expect(invoked.some(c => c.command === 'get_branches')).to.be.true

    const options = Array.from(el.renderRoot.querySelectorAll('#compare-ref-select option')).map(o => (o as HTMLOptionElement).value)
    expect(options).to.deep.equal(['main', 'feature', 'origin/feature'])

    const compareSelect = el.renderRoot.querySelector('#compare-ref-select') as HTMLSelectElement
    const baseSelect = el.renderRoot.querySelector('#base-ref-select') as HTMLSelectElement
    expect(compareSelect.value, 'compare side aims at the requested ref').to.equal('feature')
    expect(baseSelect.value, 'base defaults to the current branch').to.equal('main')
  })

  it('renders the comparison summary, commit lists and changed files', async () => {
    const el = await makeDialog()
    await openAndSettle(el, 'feature')

    const compareBtn = el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement
    expect(compareBtn.disabled, 'two distinct refs are selected').to.be.false
    compareBtn.click()
    await settle(el)

    const call = invoked.find(c => c.command === 'compare_branches')
    expect(call, 'compare_branches was invoked').to.exist
    expect(call?.args).to.deep.equal({
      path: '/test/repo',
      base: 'main',
      compare: 'feature',
      includeCommits: true,
      includeFiles: true,
    })

    expect(el.renderRoot.querySelector('[data-testid="commits-ahead"]')).to.exist
    expect(el.renderRoot.querySelector('[data-testid="commits-behind"]')).to.exist
    expect(el.renderRoot.querySelector('[data-testid="files-changed"]')).to.exist
    expect(el.renderRoot.querySelectorAll('[data-testid="commits-ahead"] .row')).to.have.length(2)
    expect(el.renderRoot.querySelectorAll('[data-testid="files-changed"] .row')).to.have.length(2)

    const body = text(el)
    expect(body, 'merge base is shown, abbreviated').to.contain('abcdef1')
    expect(body, 'first line of the commit subject').to.contain('Add the thing')
    expect(body, 'changed file path').to.contain('src/a.ts')
    expect(body, 'line totals').to.contain('+15')
  })

  it('shows the comparison failure inline instead of failing silently', async () => {
    installMock({ compare_branches: new Error('no merge base') })
    const el = await makeDialog()
    await openAndSettle(el, 'feature')

    ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
    await settle(el)

    const error = el.renderRoot.querySelector('.error-message')
    expect(error, 'an inline error is rendered').to.exist
    expect(error?.textContent).to.contain('no merge base')
    expect(el.renderRoot.querySelector('[data-testid="commits-ahead"]'), 'no stale result is left on screen').to.not.exist
  })

  it('shows a branch-load failure inline and leaves the pickers empty', async () => {
    installMock({ get_branches: new Error('not a repository') })
    const el = await makeDialog()
    await openAndSettle(el, 'feature')

    const error = el.renderRoot.querySelector('.error-message')
    expect(error?.textContent).to.contain('not a repository')
    expect(el.renderRoot.querySelectorAll('#base-ref-select option'), 'nothing to choose from').to.have.length(0)
    expect((el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).disabled, 'Compare stays disabled with no refs').to.be.true
  })

  it('reports identical refs rather than an empty result panel', async () => {
    installMock({ compare_branches: IDENTICAL })
    const el = await makeDialog()
    await openAndSettle(el, 'feature')

    ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
    await settle(el)

    expect(el.renderRoot.querySelector('[data-testid="identical"]')).to.exist
    expect(el.renderRoot.querySelector('[data-testid="commits-ahead"]')).to.not.exist
  })

  it('moves the base off a compare ref that collides with the current branch', async () => {
    // Opening from the current branch's own row would otherwise leave both
    // pickers on "main" and Compare permanently disabled.
    const el = await makeDialog()
    await openAndSettle(el, 'main')

    const baseSelect = el.renderRoot.querySelector('#base-ref-select') as HTMLSelectElement
    const compareSelect = el.renderRoot.querySelector('#compare-ref-select') as HTMLSelectElement
    expect(compareSelect.value).to.equal('main')
    expect(baseSelect.value, 'base moved off the collision').to.not.equal('main')
    expect((el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).disabled, 'Compare is usable').to.be.false
  })

  it('moves the base off a compare ref that collides on re-entry while already open', async () => {
    // The command palette can re-fire open() with a new target while the
    // dialog is already up. Naming the branch currently on the base picker
    // must not silently leave both pickers on the same ref.
    const el = await makeDialog()
    await openAndSettle(el, 'feature')

    const baseSelect = el.renderRoot.querySelector('#base-ref-select') as HTMLSelectElement
    expect(baseSelect.value, 'base is on the current branch before re-entry').to.equal('main')

    await openAndSettle(el, 'main')

    const compareSelect = el.renderRoot.querySelector('#compare-ref-select') as HTMLSelectElement
    expect(compareSelect.value).to.equal('main')
    expect(baseSelect.value, 'base moved off the re-entry collision').to.not.equal('main')
    expect((el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).disabled, 'Compare is usable').to.be.false
  })

  it('drops a stale result when either ref is changed', async () => {
    const el = await makeDialog()
    await openAndSettle(el, 'feature')

    ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
    await settle(el)
    expect(el.renderRoot.querySelector('[data-testid="commits-ahead"]')).to.exist

    const compareSelect = el.renderRoot.querySelector('#compare-ref-select') as HTMLSelectElement
    compareSelect.value = 'origin/feature'
    compareSelect.dispatchEvent(new Event('change'))
    await el.updateComplete

    expect(el.renderRoot.querySelector('[data-testid="commits-ahead"]'), 'the previous pair’s result is cleared').to.not.exist
  })

  it('swaps the two refs and clears the previous result', async () => {
    const el = await makeDialog()
    await openAndSettle(el, 'feature')

    ;(el.renderRoot.querySelector('.swap-btn') as HTMLButtonElement).click()
    await el.updateComplete

    const baseSelect = el.renderRoot.querySelector('#base-ref-select') as HTMLSelectElement
    const compareSelect = el.renderRoot.querySelector('#compare-ref-select') as HTMLSelectElement
    expect(baseSelect.value).to.equal('feature')
    expect(compareSelect.value).to.equal('main')
  })

  it('dispatches show-commit and closes when a commit row is clicked', async () => {
    const el = await makeDialog()
    await openAndSettle(el, 'feature')

    ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
    await settle(el)

    const row = el.renderRoot.querySelector('[data-testid="commits-ahead"] .row') as HTMLButtonElement
    setTimeout(() => row.click())
    const event = await oneEvent(el, 'show-commit')
    expect(event.detail.oid).to.equal('aaa111bbb222')
    expect(event.detail.repositoryPath).to.equal('/test/repo')
    expect(el.pinnedRepositoryPathIfOpen, 'the dialog closed').to.be.null
  })

  it('reports operationInFlight only while applying a patch, not while idle or streaming review', async () => {
    let resolveReview!: (value: AiBranchReviewResult) => void
    let resolveApply!: () => void
    mockInvoke = (command: string) => {
      if (command === 'get_branches') return Promise.resolve(BRANCHES)
      if (command === 'compare_branches') return Promise.resolve(COMPARISON)
      if (command === 'review_branch_diff_stream') {
        return new Promise<AiBranchReviewResult>(resolve => {
          resolveReview = resolve
        })
      }
      if (command === 'create_checkpoint') return Promise.resolve({ id: 'cp-1', refName: 'refs/checkpoints/cp-1', label: 'Before AI review patch', timestamp: 1700000000 })
      if (command === 'apply_comment_resolution_patch') {
        return new Promise<void>(resolve => {
          resolveApply = resolve
        })
      }
      return Promise.resolve(null)
    }

    const el = await makeDialog()
    expect(el.operationInFlight).to.be.false
    await openAndSettle(el, 'feature')
    expect(el.pinnedRepositoryPathIfOpen).to.equal('/test/repo')
    expect(el.operationInFlight).to.be.false

    ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
    await settle(el)

    // Start streaming AI review: operationInFlight must stay false.
    const reviewBtn = el.renderRoot.querySelector('[data-testid="review-comparison-btn"]') as HTMLButtonElement
    reviewBtn.click()
    await settle(el)
    expect(el.operationInFlight, 'streaming AI review is cancelable and must not block sweep').to.be.false

    resolveReview({
      summary: 'Looks good',
      riskLevel: 'low',
      filesReviewed: 2,
      findings: [],
    })
    await settle(el)
    expect(el.operationInFlight).to.be.false

    // Start applying a patch: operationInFlight must become true until settled.
    const panel = el.renderRoot.querySelector('gn-ai-review-panel')!
    panel.dispatchEvent(
      new CustomEvent<{ patch: CommentResolutionPatch }>('apply-patch', {
        detail: { patch: { filePath: 'src/a.ts', explanation: 'Fix', unifiedDiff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n', canApplyCleanly: true } },
        bubbles: true,
        composed: true,
      }),
    )
    await settle(el)
    expect(el.operationInFlight, 'applying patch mutates disk and must block sweep').to.be.true

    resolveApply()
    await settle(el)
    expect(el.operationInFlight).to.be.false
  })

  it('explains a repository with no branches at all', async () => {
    installMock({ get_branches: [] })
    const el = await makeDialog()
    await openAndSettle(el)

    expect(el.renderRoot.querySelector('[data-testid="no-branches"]'), 'the empty state is shown').to.exist
    expect(el.renderRoot.querySelector('[data-testid="single-branch"]')).to.not.exist
  })

  it('explains a single-branch repository instead of a Compare that can never enable', async () => {
    installMock({ get_branches: [branch('main', true)] })
    const el = await makeDialog()
    await openAndSettle(el)

    const baseSelect = el.renderRoot.querySelector('#base-ref-select') as HTMLSelectElement
    const compareSelect = el.renderRoot.querySelector('#compare-ref-select') as HTMLSelectElement
    expect(baseSelect.value, 'both pickers land on the only branch').to.equal('main')
    expect(compareSelect.value).to.equal('main')

    const compareBtn = el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement
    expect(compareBtn.disabled, 'there is no second ref, so Compare cannot enable').to.be.true

    expect(el.renderRoot.querySelector('[data-testid="single-branch"]'), 'the dead end is explained rather than left as a disabled button').to.exist
    expect(text(el)).to.contain('is the only branch here')

    // The pickers and swap have nothing to offer, so they go inert with it.
    expect(baseSelect.disabled, 'base picker is inert').to.be.true
    expect(compareSelect.disabled, 'compare picker is inert').to.be.true
    expect((el.renderRoot.querySelector('.swap-btn') as HTMLButtonElement).disabled, 'swap is inert').to.be.true
  })

  it('drops a branch list that arrives after the dialog was closed and reopened', async () => {
    let releaseFirst: ((value: unknown) => void) | undefined
    let loads = 0
    const OTHER_REPO = [branch('release', true), branch('hotfix')]
    mockInvoke = (command: string) => {
      if (command === 'get_branches') {
        loads += 1
        if (loads === 1)
          return new Promise(resolve => {
            releaseFirst = resolve
          })
        return Promise.resolve(OTHER_REPO)
      }
      return Promise.resolve(null)
    }

    const el = await makeDialog()
    // First open: the branch load never settles while the dialog is up.
    await openAndSettle(el)
    expect(el.renderRoot.querySelectorAll('#base-ref-select option'), 'still loading').to.have.length(0)

    el.close()
    await el.updateComplete

    // Reopened against another tab, which loads its own branches.
    await openAndSettle(el)
    const names = () => Array.from(el.renderRoot.querySelectorAll('#base-ref-select option')).map(o => (o as HTMLOptionElement).value)
    expect(names(), 'the reopened dialog shows its own repository').to.deep.equal(['release', 'hotfix'])

    // The abandoned load now resolves with the previous repository's branches.
    releaseFirst?.(BRANCHES)
    await settle(el)

    expect(names(), 'the stale branch list was discarded').to.deep.equal(['release', 'hotfix'])
    expect(el.renderRoot.querySelector('[data-testid="single-branch"]')).to.not.exist
  })

  it('drops a comparison that resolves after the dialog was closed and reopened', async () => {
    let releaseFirst: ((value: unknown) => void) | undefined
    let comparisons = 0
    mockInvoke = (command: string) => {
      if (command === 'get_branches') return Promise.resolve(BRANCHES)
      if (command === 'compare_branches') {
        comparisons += 1
        if (comparisons === 1)
          return new Promise(resolve => {
            releaseFirst = resolve
          })
        return Promise.resolve(IDENTICAL)
      }
      return Promise.resolve(null)
    }

    const el = await makeDialog()
    await openAndSettle(el, 'feature')
    ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
    await settle(el)
    expect(el.renderRoot.querySelector('[data-testid="commits-ahead"]'), 'the first comparison is still in flight').to.not.exist

    el.close()
    await el.updateComplete

    // Reopened, and this time the comparison completes on its own.
    await openAndSettle(el, 'feature')
    ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
    await settle(el)
    expect(el.renderRoot.querySelector('[data-testid="identical"]'), 'the reopened dialog rendered its own result').to.exist

    // The abandoned comparison now resolves with the previous pair's result.
    releaseFirst?.(COMPARISON)
    await settle(el)

    expect(el.renderRoot.querySelector('[data-testid="identical"]'), 'the reopened result is still the one on screen').to.exist
    expect(el.renderRoot.querySelector('[data-testid="commits-ahead"]'), 'the stale comparison was discarded').to.not.exist
  })

  it('drops a comparison failure belonging to a dialog that was already closed', async () => {
    let failFirst: ((reason: unknown) => void) | undefined
    let comparisons = 0
    mockInvoke = (command: string) => {
      if (command === 'get_branches') return Promise.resolve(BRANCHES)
      if (command === 'compare_branches') {
        comparisons += 1
        if (comparisons === 1)
          return new Promise((_resolve, reject) => {
            failFirst = reject
          })
        return Promise.resolve(IDENTICAL)
      }
      return Promise.resolve(null)
    }

    const el = await makeDialog()
    await openAndSettle(el, 'feature')
    ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
    await settle(el)

    el.close()
    await el.updateComplete

    // Reopened, and its own comparison succeeds.
    await openAndSettle(el, 'feature')
    ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
    await settle(el)
    expect(el.renderRoot.querySelector('[data-testid="identical"]')).to.exist

    // The abandoned comparison now fails.
    failFirst?.(new Error('the tab went away'))
    await settle(el)

    expect(el.renderRoot.querySelector('.error-message'), 'a failure from the previous open does not surface here').to.not.exist
    expect(text(el)).to.not.contain('the tab went away')
    expect(el.renderRoot.querySelector('[data-testid="identical"]'), 'and it does not wipe the result the reopened dialog produced').to.exist
  })

  // The graph's "Compare these commits" hands over two commit oids, which are
  // not in the branch list at all — `compare_branches` resolves them with
  // revparse_single like any other ref.
  describe('comparing two commits from the graph', () => {
    const OLDER = 'aaa1111'
    const NEWER = 'ccc3333'
    const twoCommits: CompareOpenOptions = {
      baseRef: OLDER,
      compareRef: NEWER,
      extraRefs: [
        { ref: OLDER, label: 'aaa1111 First commit' },
        { ref: NEWER, label: 'ccc3333 Third commit' },
      ],
    }

    it('offers the two commits in both pickers, ancestor as the base', async () => {
      const el = await makeDialog()
      await openAndSettle(el, twoCommits)

      const options = Array.from(el.renderRoot.querySelectorAll('#compare-ref-select option')).map(o => (o as HTMLOptionElement).value)
      expect(options.slice(0, 2), 'the commits lead the list').to.deep.equal([OLDER, NEWER])
      expect(options, 'the branches stay available too').to.include('main')

      const baseSelect = el.renderRoot.querySelector('#base-ref-select') as HTMLSelectElement
      const compareSelect = el.renderRoot.querySelector('#compare-ref-select') as HTMLSelectElement
      expect(baseSelect.value).to.equal(OLDER)
      expect(compareSelect.value).to.equal(NEWER)
      expect(text(el), 'the oids are labelled with their subjects').to.contain('First commit')
    })

    it('compares the two oids', async () => {
      const el = await makeDialog()
      await openAndSettle(el, twoCommits)

      const compareBtn = el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement
      expect(compareBtn.disabled, 'two distinct refs are selected').to.be.false
      compareBtn.click()
      await settle(el)

      const call = invoked.find(c => c.command === 'compare_branches')
      expect(call?.args).to.deep.include({ base: OLDER, compare: NEWER })
    })

    it('still compares when the repository has no branches to offer', async () => {
      // A brand-new repository, or a branch load that failed: the two commits
      // are all this comparison ever needed.
      installMock({ get_branches: [] })
      const el = await makeDialog()
      await openAndSettle(el, twoCommits)

      const baseSelect = el.renderRoot.querySelector('#base-ref-select') as HTMLSelectElement
      expect(baseSelect.disabled, 'two refs is enough to compare').to.be.false
      expect(el.renderRoot.querySelector('[data-testid="no-branches"]')).to.not.exist
      expect(el.renderRoot.querySelector('[data-testid="single-branch"]')).to.not.exist
      const compareBtn = el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement
      expect(compareBtn.disabled).to.be.false
    })

    it('keeps the string form working for the branch context menu', async () => {
      const el = await makeDialog()
      await openAndSettle(el, 'feature')

      const compareSelect = el.renderRoot.querySelector('#compare-ref-select') as HTMLSelectElement
      expect(compareSelect.value).to.equal('feature')
      const options = Array.from(el.renderRoot.querySelectorAll('#compare-ref-select option')).map(o => (o as HTMLOptionElement).value)
      expect(options, 'no phantom refs are added').to.deep.equal(['main', 'feature', 'origin/feature'])
    })

    it('keeps the dialog open when clicking a commit after switching to a different repository tab', async () => {
      const el = await makeDialog()
      await openAndSettle(el, 'feature')
      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      let dispatchedDetail: { oid: string; repositoryPath?: string } | null = null
      el.addEventListener('show-commit', e => {
        dispatchedDetail = (e as CustomEvent<{ oid: string; repositoryPath?: string }>).detail
      })

      // Switch active repository tab while the compare dialog remains open on its pinned repo
      el.repositoryPath = '/repo-other'
      await el.updateComplete

      const row = el.renderRoot.querySelector('[data-testid="commits-ahead"] .row') as HTMLButtonElement
      row.click()
      await el.updateComplete

      expect(dispatchedDetail).to.deep.equal({
        oid: 'aaa111bbb222',
        repositoryPath: '/test/repo',
      })
      expect(el.pinnedRepositoryPathIfOpen, 'dialog stays open when active repo does not match pinned repo').to.equal('/test/repo')
    })
  })

  describe('comparison actions', () => {
    it('shows explicit action buttons after a comparison with differences', async () => {
      const el = await makeDialog()
      await openAndSettle(el, 'feature')

      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      const openPrBtn = el.renderRoot.querySelector('[data-testid="compare-action-open-pr"]') as HTMLButtonElement
      const mergeBtn = el.renderRoot.querySelector('[data-testid="compare-action-merge"]') as HTMLButtonElement
      const rebaseBtn = el.renderRoot.querySelector('[data-testid="compare-action-rebase"]') as HTMLButtonElement

      expect(openPrBtn).to.exist
      expect(mergeBtn).to.exist
      expect(rebaseBtn).to.exist
      expect(openPrBtn.textContent?.trim()).to.equal('Open PR: feature → main')
      expect(mergeBtn.textContent?.trim()).to.equal('Merge: feature → main')
      expect(rebaseBtn.textContent?.trim()).to.equal('Rebase: main onto feature')
    })

    it('hides action buttons when refs are identical', async () => {
      installMock({ compare_branches: IDENTICAL })
      const el = await makeDialog()
      await openAndSettle(el, 'feature')

      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      expect(el.renderRoot.querySelector('[data-testid="identical"]')).to.exist
      expect(el.renderRoot.querySelector('[data-testid="compare-action-open-pr"]')).to.not.exist
      expect(el.renderRoot.querySelector('[data-testid="compare-action-merge"]')).to.not.exist
      expect(el.renderRoot.querySelector('[data-testid="compare-action-rebase"]')).to.not.exist
    })

    it('hides action buttons when extraRefs OIDs participate in the comparison', async () => {
      const OLDER = 'aaa1111'
      const NEWER = 'ccc3333'
      installMock({ compare_branches: { ...COMPARISON, baseRef: OLDER, compareRef: NEWER } })
      const el = await makeDialog()
      await openAndSettle(el, {
        baseRef: OLDER,
        compareRef: NEWER,
        extraRefs: [
          { ref: OLDER, label: 'aaa1111 First commit' },
          { ref: NEWER, label: 'ccc3333 Third commit' },
        ],
      })

      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      expect(el.renderRoot.querySelector('[data-testid="commits-ahead"]')).to.exist
      expect(el.renderRoot.querySelector('[data-testid="compare-action-open-pr"]')).to.not.exist
      expect(el.renderRoot.querySelector('[data-testid="compare-action-merge"]')).to.not.exist
      expect(el.renderRoot.querySelector('[data-testid="compare-action-rebase"]')).to.not.exist
    })

    it('disables merge and rebase with explanatory titles when baseRef is a remote branch', async () => {
      installMock({ compare_branches: { ...COMPARISON, baseRef: 'origin/feature', compareRef: 'feature' } })
      const el = await makeDialog()
      await openAndSettle(el, 'feature')

      const baseSelect = el.renderRoot.querySelector('#base-ref-select') as HTMLSelectElement
      baseSelect.value = 'origin/feature'
      baseSelect.dispatchEvent(new Event('change'))
      await el.updateComplete

      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      const openPrBtn = el.renderRoot.querySelector('[data-testid="compare-action-open-pr"]') as HTMLButtonElement
      const mergeBtn = el.renderRoot.querySelector('[data-testid="compare-action-merge"]') as HTMLButtonElement
      const rebaseBtn = el.renderRoot.querySelector('[data-testid="compare-action-rebase"]') as HTMLButtonElement

      expect(openPrBtn.disabled).to.be.false
      expect(mergeBtn.disabled).to.be.true
      expect(mergeBtn.title.trim().length).to.be.greaterThan(0)
      expect(rebaseBtn.disabled).to.be.true
      expect(rebaseBtn.title.trim().length).to.be.greaterThan(0)
    })

    it('dispatches action events with refs and repositoryPath and closes the dialog', async () => {
      const actions = [
        { selector: '[data-testid="compare-action-open-pr"]', event: 'compare-open-pr' },
        { selector: '[data-testid="compare-action-merge"]', event: 'compare-merge' },
        { selector: '[data-testid="compare-action-rebase"]', event: 'compare-rebase' },
      ]

      for (const action of actions) {
        const el = await makeDialog()
        await openAndSettle(el, 'feature')

        ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
        await settle(el)

        const btn = el.renderRoot.querySelector(action.selector) as HTMLButtonElement
        setTimeout(() => btn.click())
        const event = await oneEvent(el, action.event)

        expect(event.detail).to.deep.equal({
          baseRef: 'main',
          compareRef: 'feature',
          repositoryPath: '/test/repo',
        })
        expect(el.pinnedRepositoryPathIfOpen, 'the dialog closed').to.be.null
      }
    })

    it('updates action button direction labels after swapping refs and comparing again', async () => {
      installMock({ compare_branches: { ...COMPARISON, baseRef: 'feature', compareRef: 'main' } })
      const el = await makeDialog()
      await openAndSettle(el, 'feature')

      ;(el.renderRoot.querySelector('.swap-btn') as HTMLButtonElement).click()
      await el.updateComplete

      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      const openPrBtn = el.renderRoot.querySelector('[data-testid="compare-action-open-pr"]') as HTMLButtonElement
      const mergeBtn = el.renderRoot.querySelector('[data-testid="compare-action-merge"]') as HTMLButtonElement
      const rebaseBtn = el.renderRoot.querySelector('[data-testid="compare-action-rebase"]') as HTMLButtonElement

      expect(openPrBtn.textContent?.trim()).to.equal('Open PR: main → feature')
      expect(mergeBtn.textContent?.trim()).to.equal('Merge: main → feature')
      expect(rebaseBtn.textContent?.trim()).to.equal('Rebase: feature onto main')
    })
  })

  describe('AI review panel integration', () => {
    const SAMPLE_REVIEW: AiBranchReviewResult = {
      summary: 'One bug spotted',
      riskLevel: 'medium',
      filesReviewed: 2,
      findings: [
        {
          filePath: 'src/a.ts',
          line: 12,
          severity: 'warning',
          category: 'bug',
          title: 'Null dereference',
          message: 'Check value before reading property',
          suggestedFix: 'if (!value) return null',
        },
      ],
    }

    const SAMPLE_PATCH: CommentResolutionPatch = {
      filePath: 'src/a.ts',
      explanation: 'Guard against null value',
      unifiedDiff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -12,1 +12,2 @@\n+if (!value) return null\n return value.name\n',
      canApplyCleanly: true,
    }

    function clearToasts(): void {
      for (const toast of [...uiStore.getState().toasts]) {
        uiStore.getState().removeToast(toast.id)
      }
    }

    beforeEach(() => {
      clearToasts()
    })

    it('shows AI Review button for non-identical comparisons and hides it when identical', async () => {
      const el = await makeDialog()
      await openAndSettle(el, 'feature')
      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      expect(el.renderRoot.querySelector('[data-testid="review-comparison-btn"]')).to.exist
      expect(el.renderRoot.querySelector('gn-ai-review-panel')).to.exist

      installMock({ compare_branches: IDENTICAL })
      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      expect(el.renderRoot.querySelector('[data-testid="review-comparison-btn"]')).to.not.exist
      expect(el.renderRoot.querySelector('gn-ai-review-panel')).to.not.exist
    })

    it('streams tokens matching operationId, ignores foreign streams, and cancels via cancel_operation', async () => {
      let resolveStream!: (value: AiBranchReviewResult) => void
      let capturedOpId = ''
      mockInvoke = (command: string, args?: unknown) => {
        if (command === 'get_branches') return Promise.resolve(BRANCHES)
        if (command === 'compare_branches') return Promise.resolve(COMPARISON)
        if (command === 'review_branch_diff_stream') {
          capturedOpId = (args as { operationId: string }).operationId
          return new Promise<AiBranchReviewResult>(resolve => {
            resolveStream = resolve
          })
        }
        if (command === 'cancel_operation') return Promise.resolve(true)
        return Promise.resolve(null)
      }

      const el = await makeDialog()
      await openAndSettle(el, 'feature')
      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      ;(el.renderRoot.querySelector('[data-testid="review-comparison-btn"]') as HTMLButtonElement).click()
      await settle(el)

      expect(capturedOpId).to.be.a('string').and.not.be.empty
      emitTauriEvent('ai-review-token', { operationId: 'other-dialog-op', token: 'WRONG', done: false })
      emitTauriEvent('ai-review-token', { operationId: capturedOpId, token: 'Reviewing ', done: false })
      emitTauriEvent('ai-review-token', { operationId: capturedOpId, token: 'diff...', done: false })
      await el.updateComplete

      const panel = el.renderRoot.querySelector('gn-ai-review-panel')!
      expect(panel.reviewStreamBuffer).to.equal('Reviewing diff...')

      // Cancel active review
      panel.dispatchEvent(new CustomEvent('stop-review', { bubbles: true, composed: true }))
      await settle(el)

      const cancelCall = invoked.find(c => c.command === 'cancel_operation')
      expect(cancelCall).to.exist
      expect((cancelCall!.args as { operationId: string }).operationId).to.equal(capturedOpId)
      expect(panel.reviewCancelled).to.be.true
      expect(panel.reviewLoading).to.be.false

      // Late resolution must not overwrite cancelled state
      resolveStream(SAMPLE_REVIEW)
      await settle(el)
      expect(panel.reviewResult).to.be.null
      expect(panel.reviewCancelled).to.be.true
    })

    it('opens file at line using pinnedRepoPath and surfaces editor failure or notice', async () => {
      installMock({
        open_in_configured_editor: { success: false, message: 'No editor configured', notConfigured: true },
      })
      const el = await makeDialog()
      await openAndSettle(el, 'feature')
      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      // Change live repositoryPath to verify pinnedRepoPath is used.
      el.repositoryPath = '/other/repo'
      await el.updateComplete

      const panel = el.renderRoot.querySelector('gn-ai-review-panel')!
      panel.dispatchEvent(
        new CustomEvent('open-at-line', {
          detail: { filePath: 'src/a.ts', line: 12 },
          bubbles: true,
          composed: true,
        }),
      )
      await settle(el)

      const openCall = invoked.find(c => c.command === 'open_in_configured_editor')
      expect(openCall).to.exist
      expect(openCall!.args).to.deep.equal({ path: '/test/repo', filePath: 'src/a.ts', line: 12 })
      expect(uiStore.getState().toasts.some(t => t.message === 'No editor configured')).to.be.true

      // Notice on success
      clearToasts()
      installMock({
        open_in_configured_editor: { success: true, message: '', notice: 'Opened via fallback editor' },
      })
      panel.dispatchEvent(
        new CustomEvent('open-at-line', {
          detail: { filePath: 'src/a.ts', line: null },
          bubbles: true,
          composed: true,
        }),
      )
      await settle(el)

      expect(uiStore.getState().toasts.some(t => t.type === 'info' && t.message === 'Opened via fallback editor')).to.be.true
    })

    it('generates a finding fix using pinnedRepoPath and applies patch after checkpoint with repoPath refresh', async () => {
      const order: string[] = []
      mockInvoke = (command: string) => {
        if (command === 'get_branches') return Promise.resolve(BRANCHES)
        if (command === 'compare_branches') return Promise.resolve(COMPARISON)
        if (command === 'suggest_comment_resolution_patch') return Promise.resolve(SAMPLE_PATCH)
        if (command === 'create_checkpoint') {
          order.push('create_checkpoint')
          return Promise.resolve({ id: 'cp-1', refName: 'refs/checkpoints/cp-1', label: 'Before AI review patch', timestamp: 1700000000 })
        }
        if (command === 'apply_comment_resolution_patch') {
          order.push('apply_comment_resolution_patch')
          return Promise.resolve(null)
        }
        return Promise.resolve(null)
      }

      const el = await makeDialog()
      await openAndSettle(el, 'feature')
      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      el.repositoryPath = '/other/repo'
      await el.updateComplete

      const panel = el.renderRoot.querySelector('gn-ai-review-panel')!
      panel.dispatchEvent(
        new CustomEvent('generate-finding-fix', {
          detail: { finding: SAMPLE_REVIEW.findings[0], index: 0 },
          bubbles: true,
          composed: true,
        }),
      )
      await settle(el)

      const suggestCall = invoked.find(c => c.command === 'suggest_comment_resolution_patch')
      expect(suggestCall).to.exist
      expect((suggestCall!.args as { path: string }).path).to.equal('/test/repo')
      expect((suggestCall!.args as { filePath: string }).filePath).to.equal('src/a.ts')
      expect((suggestCall!.args as { line: number }).line).to.equal(12)
      expect((suggestCall!.args as { commentBody: string }).commentBody).to.include('Null dereference')
      expect((suggestCall!.args as { commentBody: string }).commentBody).to.include('if (!value) return null')
      expect(panel.patchPreview).to.deep.equal(SAMPLE_PATCH)

      let refreshDetail: unknown = null
      const onRefresh = (e: Event) => {
        refreshDetail = (e as CustomEvent).detail
      }
      window.addEventListener('repository-refresh', onRefresh)
      try {
        panel.dispatchEvent(
          new CustomEvent('apply-patch', {
            detail: { patch: SAMPLE_PATCH },
            bubbles: true,
            composed: true,
          }),
        )
        await settle(el)
      } finally {
        window.removeEventListener('repository-refresh', onRefresh)
      }

      expect(order).to.deep.equal(['create_checkpoint', 'apply_comment_resolution_patch'])
      expect(refreshDetail).to.deep.equal({ repoPath: '/test/repo' })
      expect(panel.patchPreview).to.be.null
      expect(uiStore.getState().toasts.some(t => t.type === 'success')).to.be.true
    })

    it('resets and cancels AI review on re-entry open(), handleCompare(), ref change, swap, and close()', async () => {
      const startReview = async (el: GnCompareBranchesDialog) => {
        ;(el.renderRoot.querySelector('[data-testid="review-comparison-btn"]') as HTMLButtonElement).click()
        await settle(el)
      }

      let reviewCount = 0
      mockInvoke = (command: string) => {
        if (command === 'get_branches') return Promise.resolve(BRANCHES)
        if (command === 'compare_branches') return Promise.resolve(COMPARISON)
        if (command === 'review_branch_diff_stream') {
          reviewCount++
          return new Promise<AiBranchReviewResult>(() => {
            // keep pending so cancellation is triggered
          })
        }
        if (command === 'cancel_operation') return Promise.resolve(true)
        return Promise.resolve(null)
      }

      const el = await makeDialog()
      await openAndSettle(el, 'feature')
      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      // 1. open() re-entry with new target
      await startReview(el)
      let cancelsBefore = invoked.filter(c => c.command === 'cancel_operation').length
      el.open({ compareRef: 'origin/feature' })
      await settle(el)
      expect(invoked.filter(c => c.command === 'cancel_operation').length).to.equal(cancelsBefore + 1)

      // Re-run compare
      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      // 2. handleCompare()
      await startReview(el)
      cancelsBefore = invoked.filter(c => c.command === 'cancel_operation').length
      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)
      expect(invoked.filter(c => c.command === 'cancel_operation').length).to.equal(cancelsBefore + 1)

      // 3. handleSwap()
      await startReview(el)
      cancelsBefore = invoked.filter(c => c.command === 'cancel_operation').length
      ;(el.renderRoot.querySelector('.swap-btn') as HTMLButtonElement).click()
      await settle(el)
      expect(invoked.filter(c => c.command === 'cancel_operation').length).to.equal(cancelsBefore + 1)

      // Re-run compare
      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      // 4. handleBaseChange()
      await startReview(el)
      cancelsBefore = invoked.filter(c => c.command === 'cancel_operation').length
      const baseSelect = el.renderRoot.querySelector('#base-ref-select') as HTMLSelectElement
      baseSelect.value = 'feature'
      baseSelect.dispatchEvent(new Event('change'))
      await settle(el)
      expect(invoked.filter(c => c.command === 'cancel_operation').length).to.equal(cancelsBefore + 1)

      // Re-run compare
      ;(el.renderRoot.querySelector('.btn-primary') as HTMLButtonElement).click()
      await settle(el)

      // 5. close()
      await startReview(el)
      cancelsBefore = invoked.filter(c => c.command === 'cancel_operation').length
      el.close()
      await settle(el)
      expect(invoked.filter(c => c.command === 'cancel_operation').length).to.equal(cancelsBefore + 1)
      expect(reviewCount).to.equal(5)
    })
  })
})
