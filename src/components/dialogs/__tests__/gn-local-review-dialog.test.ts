// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html } from '@open-wc/testing'
import type { AiBranchReviewResult, CommentResolutionPatch, WorkingTreeReviewScope } from '../../../services/ai-review.service.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import type { GnLocalReviewDialog } from '../gn-local-review-dialog.ts'
import '../gn-local-review-dialog.ts'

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

const SAMPLE_REVIEW: AiBranchReviewResult = {
  summary: 'Found one potential issue in local changes.',
  riskLevel: 'medium',
  filesReviewed: 2,
  findings: [
    {
      filePath: 'src/local.ts',
      line: 18,
      severity: 'warning',
      category: 'bug',
      title: 'Missing guard',
      message: 'Input may be undefined here.',
      suggestedFix: 'if (!input) return',
    },
  ],
}

const SAMPLE_PATCH: CommentResolutionPatch = {
  filePath: 'src/local.ts',
  explanation: 'Add guard for undefined input.',
  unifiedDiff: '--- a/src/local.ts\n+++ b/src/local.ts\n@@ -17,2 +17,3 @@\n+  if (!input) return\n',
  canApplyCleanly: true,
}

async function settle(el: GnLocalReviewDialog): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
  await el.updateComplete
  await new Promise(resolve => setTimeout(resolve, 0))
  await el.updateComplete
}

async function makeDialog(repoPath = '/local-only/repo'): Promise<GnLocalReviewDialog> {
  const el = await fixture<GnLocalReviewDialog>(html`<gn-local-review-dialog open .repositoryPath=${repoPath}></gn-local-review-dialog>`)
  await settle(el)
  return el
}

function clearToasts(): void {
  const state = uiStore.getState()
  for (const t of [...state.toasts]) {
    state.removeToast(t.id)
  }
}

describe('gn-local-review-dialog', () => {
  beforeEach(() => {
    invoked.length = 0
    eventListeners.clear()
    callbacks.clear()
    mockInvoke = () => Promise.resolve(null)
    clearToasts()
  })

  it('supports all three review scopes (all, staged, unstaged) and resets state on scope change', async () => {
    const requestedScopes: WorkingTreeReviewScope[] = []
    mockInvoke = (command: string, args?: unknown) => {
      if (command === 'review_working_tree_diff_stream') {
        requestedScopes.push((args as { scope: WorkingTreeReviewScope }).scope)
        return Promise.resolve(SAMPLE_REVIEW)
      }
      return Promise.resolve(null)
    }

    const el = await makeDialog()
    const select = el.renderRoot.querySelector('[data-testid="local-review-scope-select"]') as HTMLSelectElement
    const runBtn = el.renderRoot.querySelector('[data-testid="local-review-run-btn"]') as HTMLButtonElement
    const panel = el.renderRoot.querySelector('gn-ai-review-panel')!

    expect(select.value).to.equal('all')
    runBtn.click()
    await settle(el)
    expect(panel.reviewResult).to.deep.equal(SAMPLE_REVIEW)

    for (const nextScope of ['staged', 'unstaged'] as const) {
      select.value = nextScope
      select.dispatchEvent(new Event('change'))
      await settle(el)
      expect(panel.reviewResult).to.be.null

      runBtn.click()
      await settle(el)
      expect(panel.reviewResult).to.deep.equal(SAMPLE_REVIEW)
    }

    expect(requestedScopes).to.deep.equal(['all', 'staged', 'unstaged'])
  })

  it('works on a repository without remote or PR', async () => {
    mockInvoke = (command: string) => {
      if (command === 'review_working_tree_diff_stream') {
        return Promise.resolve({ ...SAMPLE_REVIEW, summary: 'Local-only repository reviewed.' })
      }
      if (command === 'get_remotes' || command === 'list_pull_requests') {
        return Promise.reject(new Error(`Unexpected remote/PR call: ${command}`))
      }
      return Promise.resolve(null)
    }

    const el = await makeDialog('/no-remote/repo')
    ;(el.renderRoot.querySelector('[data-testid="local-review-run-btn"]') as HTMLButtonElement).click()
    await settle(el)

    const panel = el.renderRoot.querySelector('gn-ai-review-panel')!
    expect(panel.reviewResult?.summary).to.equal('Local-only repository reviewed.')
    expect(invoked.some(c => c.command === 'get_remotes' || c.command === 'list_pull_requests')).to.be.false
  })

  it('streams ai-review-token filtered by operationId and supports cancellation', async () => {
    let capturedOpId = ''
    let resolveStream!: (value: AiBranchReviewResult) => void
    mockInvoke = (command: string, args?: unknown) => {
      if (command === 'review_working_tree_diff_stream') {
        capturedOpId = (args as { operationId: string }).operationId
        return new Promise<AiBranchReviewResult>(resolve => {
          resolveStream = resolve
        })
      }
      if (command === 'cancel_operation') return Promise.resolve(true)
      return Promise.resolve(null)
    }

    const el = await makeDialog()
    ;(el.renderRoot.querySelector('[data-testid="local-review-run-btn"]') as HTMLButtonElement).click()
    await settle(el)

    expect(capturedOpId).to.be.a('string').and.not.be.empty
    expect(el.operationInFlight).to.be.false

    emitTauriEvent('ai-review-token', { operationId: 'other-op', token: 'IGNORE', done: false })
    emitTauriEvent('ai-review-token', { operationId: capturedOpId, token: 'Analyzing ', done: false })
    emitTauriEvent('ai-review-token', { operationId: capturedOpId, token: 'changes...', done: false })
    await el.updateComplete

    const panel = el.renderRoot.querySelector('gn-ai-review-panel')!
    expect(panel.reviewStreamBuffer).to.equal('Analyzing changes...')

    panel.dispatchEvent(new CustomEvent('stop-review', { bubbles: true, composed: true }))
    await settle(el)

    const cancelCall = invoked.find(c => c.command === 'cancel_operation')
    expect(cancelCall).to.exist
    expect((cancelCall!.args as { operationId: string }).operationId).to.equal(capturedOpId)
    expect(panel.reviewCancelled).to.be.true
    expect(panel.reviewLoading).to.be.false

    resolveStream(SAMPLE_REVIEW)
    await settle(el)
    expect(panel.reviewResult).to.be.null
    expect(panel.reviewCancelled).to.be.true
  })

  it('handles open-at-line failures and success notices', async () => {
    mockInvoke = (command: string) => {
      if (command === 'open_in_configured_editor') {
        return Promise.resolve({ success: false, message: 'No editor configured', notConfigured: true })
      }
      return Promise.resolve(null)
    }

    const el = await makeDialog()
    const panel = el.renderRoot.querySelector('gn-ai-review-panel')!
    panel.dispatchEvent(
      new CustomEvent('open-at-line', {
        detail: { filePath: 'src/local.ts', line: 18 },
        bubbles: true,
        composed: true,
      }),
    )
    await settle(el)

    const openCall = invoked.find(c => c.command === 'open_in_configured_editor')
    expect(openCall?.args).to.deep.equal({ path: '/local-only/repo', filePath: 'src/local.ts', line: 18 })
    expect(uiStore.getState().toasts.some(t => t.message === 'No editor configured')).to.be.true

    clearToasts()
    mockInvoke = (command: string) => {
      if (command === 'open_in_configured_editor') {
        return Promise.resolve({ success: true, message: '', notice: 'Opened via fallback editor' })
      }
      return Promise.resolve(null)
    }
    panel.dispatchEvent(
      new CustomEvent('open-at-line', {
        detail: { filePath: 'src/local.ts', line: null },
        bubbles: true,
        composed: true,
      }),
    )
    await settle(el)
    expect(uiStore.getState().toasts.some(t => t.type === 'info' && t.message === 'Opened via fallback editor')).to.be.true
  })

  it('generates a finding fix and enforces checkpoint before applying patch without dispatching repository-refresh', async () => {
    const order: string[] = []
    mockInvoke = (command: string) => {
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
    expect((suggestCall!.args as { path: string }).path).to.equal('/local-only/repo')
    expect((suggestCall!.args as { filePath: string }).filePath).to.equal('src/local.ts')
    expect((suggestCall!.args as { line: number }).line).to.equal(18)
    expect(panel.patchPreview).to.deep.equal(SAMPLE_PATCH)

    let appliedDetail: unknown = null
    let refreshFired = false
    const onApplied = (e: Event) => {
      appliedDetail = (e as CustomEvent).detail
    }
    const onRefresh = () => {
      refreshFired = true
    }
    el.addEventListener('local-review-applied', onApplied)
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
      el.removeEventListener('local-review-applied', onApplied)
      window.removeEventListener('repository-refresh', onRefresh)
    }

    expect(order).to.deep.equal(['create_checkpoint', 'apply_comment_resolution_patch'])
    expect(appliedDetail).to.deep.equal({ repositoryPath: '/local-only/repo' })
    expect(refreshFired).to.be.false
    expect(panel.patchPreview).to.be.null
  })

  it('aborts patch apply when checkpoint creation fails', async () => {
    mockInvoke = (command: string) => {
      if (command === 'create_checkpoint') {
        return Promise.reject({ code: 'CHECKPOINT_FAILED', message: 'disk full' })
      }
      if (command === 'apply_comment_resolution_patch') {
        return Promise.reject(new Error('Should not be invoked'))
      }
      return Promise.resolve(null)
    }

    const el = await makeDialog()
    const panel = el.renderRoot.querySelector('gn-ai-review-panel')!
    panel.dispatchEvent(
      new CustomEvent('apply-patch', {
        detail: { patch: SAMPLE_PATCH },
        bubbles: true,
        composed: true,
      }),
    )
    await settle(el)

    expect(invoked.some(c => c.command === 'create_checkpoint')).to.be.true
    expect(invoked.some(c => c.command === 'apply_comment_resolution_patch')).to.be.false
    expect(panel.error).to.include('disk full')
  })

  it('reports operationInFlight during applyingPatch and defers closeWhenIdle() until completion', async () => {
    let resolvePatch!: () => void
    mockInvoke = (command: string) => {
      if (command === 'create_checkpoint') {
        return Promise.resolve({ id: 'cp-2', refName: 'refs/checkpoints/cp-2', label: 'Before AI review patch', timestamp: 1700000000 })
      }
      if (command === 'apply_comment_resolution_patch') {
        return new Promise<void>(resolve => {
          resolvePatch = resolve
        })
      }
      return Promise.resolve(null)
    }

    const el = await makeDialog('/repo-a')
    expect(el.pinnedRepositoryPathIfOpen).to.equal('/repo-a')
    expect(el.operationInFlight).to.be.false

    let closedCount = 0
    el.addEventListener('close', () => {
      closedCount++
    })

    const panel = el.renderRoot.querySelector('gn-ai-review-panel')!
    panel.dispatchEvent(
      new CustomEvent('apply-patch', {
        detail: { patch: SAMPLE_PATCH },
        bubbles: true,
        composed: true,
      }),
    )
    await settle(el)

    expect(el.operationInFlight).to.be.true

    // Switching live repositoryPath while applying must not retarget pinnedRepoPath
    el.repositoryPath = '/repo-b'
    await el.updateComplete
    expect(el.pinnedRepositoryPathIfOpen).to.equal('/repo-a')

    el.closeWhenIdle()
    expect(el.open).to.be.true
    expect(closedCount).to.equal(0)

    resolvePatch()
    await settle(el)

    expect(el.operationInFlight).to.be.false
    expect(el.open).to.be.false
    expect(el.pinnedRepositoryPathIfOpen).to.be.null
    expect(closedCount).to.equal(1)
  })

  it('cancels active review and clears state on close() and repositoryPath change', async () => {
    mockInvoke = (command: string) => {
      if (command === 'review_working_tree_diff_stream') {
        return new Promise<AiBranchReviewResult>(() => {
          // keep pending
        })
      }
      if (command === 'cancel_operation') return Promise.resolve(true)
      return Promise.resolve(null)
    }

    const el = await makeDialog('/repo-1')
    const runBtn = el.renderRoot.querySelector('[data-testid="local-review-run-btn"]') as HTMLButtonElement
    runBtn.click()
    await settle(el)

    el.repositoryPath = '/repo-2'
    await settle(el)
    expect(invoked.filter(c => c.command === 'cancel_operation').length).to.equal(1)
    expect(el.pinnedRepositoryPathIfOpen).to.equal('/repo-2')

    runBtn.click()
    await settle(el)
    el.close()
    await settle(el)

    expect(invoked.filter(c => c.command === 'cancel_operation').length).to.equal(2)
    expect(el.open).to.be.false
    expect(el.pinnedRepositoryPathIfOpen).to.be.null
  })

  it('surfaces network gate refusal inline without a duplicate toast', async () => {
    mockInvoke = (command: string) => {
      if (command === 'review_working_tree_diff_stream') {
        return Promise.reject({ code: 'BLOCKED', message: 'Offline mode is enabled' })
      }
      return Promise.resolve(null)
    }

    const el = await makeDialog()
    ;(el.renderRoot.querySelector('[data-testid="local-review-run-btn"]') as HTMLButtonElement).click()
    await settle(el)

    const panel = el.renderRoot.querySelector('gn-ai-review-panel')!
    expect(panel.error).to.include('Offline mode is enabled')
    expect(uiStore.getState().toasts.length).to.equal(0)
  })
})
