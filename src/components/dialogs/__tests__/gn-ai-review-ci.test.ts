/**
 * Unit tests for Wave 2 Track 4 (`ai-review-ci-diagnostics`):
 * - Local AI Branch / PR Review (#623)
 * - PR Review Comment -> Suggested Patch (#624)
 * - "Explain This CI Failure" (#626)
 * - `<gn-ai-review-panel>` and `GnProviderDialogBase` integration
 * - Outbound network policy gating in `ai-review.service.ts`
 */

import { expect, fixture, html } from '@open-wc/testing'
import { customElement } from 'lit/decorators.js'
import type { GnAiReviewPanel } from '../gn-ai-review-panel.ts'
import { GnProviderDialogBase, providerDialogBaseStyles, type PrReviewComment } from '../gn-provider-dialog-base.ts'
import '../gn-ai-review-panel.ts'
import {
  applyPatchWithCheckpoint,
  explainCiFailure,
  reviewBranchDiff,
  reviewBranchDiffStream,
  reviewWorkingTreeDiffStream,
  suggestCommentResolutionPatch,
  type AiBranchReviewResult,
  type CiFailureExplanation,
  type CommentResolutionPatch,
} from '../../../services/ai-review.service.ts'
import { settingsStore } from '../../../stores/settings.store.ts'
import type { CommandResult } from '../../../types/api.types.ts'

type TauriGlobal = {
  __TAURI_INTERNALS__?: {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>
    transformCallback?: (callback: (event: { event: string; id: number; payload: unknown }) => void) => number
  }
  __TAURI_EVENT_PLUGIN_INTERNALS__?: {
    convertCallback: (callback: unknown, once: boolean) => number
    unregisterListener: (event: string, eventId: number) => void
  }
}

interface FakeRepo {
  owner: string
  repo: string
}

interface FakeStatus {
  connected: boolean
}

@customElement('test-ai-provider-dialog')
class TestAiProviderDialog extends GnProviderDialogBase<FakeRepo, FakeStatus, 'connection' | 'prs' | 'ci'> {
  static styles = [providerDialogBaseStyles]

  protected readonly providerDisplayName = 'TestHost'
  protected readonly integrationType = 'github' as const

  public postedComments: Array<{
    prNumber: number
    body: string
    path?: string
    line?: number
    commitId?: string
  }> = []

  public mockComments: PrReviewComment[] = []

  protected async loadInitialData(): Promise<void> {}
  protected async detectRepo(): Promise<void> {}
  protected resetProviderRepoScopedState(): void {}

  protected async getTokenForComments(): Promise<string | null> {
    return 'test-token'
  }

  protected getCommentsOutboundHost(): string {
    return 'api.github.com'
  }

  protected async fetchPrComments(): Promise<CommandResult<PrReviewComment[]>> {
    return { success: true, data: this.mockComments }
  }

  protected async postPrComment(_repo: FakeRepo, prNumber: number, body: string, path: string | undefined, line: number | undefined, commitId: string | undefined): Promise<CommandResult<PrReviewComment>> {
    this.postedComments.push({ prNumber, body, path, line, commitId })
    const created: PrReviewComment = {
      id: `posted-${this.postedComments.length}`,
      body,
      author: 'ai-bot',
      createdAt: '2026-03-01T12:00:00Z',
      filePath: path ?? null,
      line: line ?? null,
    }
    this.mockComments = [...this.mockComments, created]
    return { success: true, data: created }
  }

  public openTestDrawer(prNumber: number, comments: PrReviewComment[]): void {
    this.detectedRepo = { owner: 'octocat', repo: 'hello-world' }
    this.connectionStatus = { connected: true }
    this.expandedPrNumber = prNumber
    this.mockComments = comments
    this.prComments = { [prNumber]: comments }
  }

  override render() {
    return html`
      <div>
        ${
          this.expandedPrNumber !== null
            ? this.renderPrCommentDrawer(this.expandedPrNumber, 'sha-head-123', {
                baseRef: 'main',
                headRef: 'feature/ai-review',
              })
            : ''
        }
        <div class="ci-row">${this.renderCiFailureExplainerButton('cargo test', 'cargo test #45 on feature/ai-review: failure in tests::auth_token')}</div>
      </div>
    `
  }
}

describe('AI Review & CI Diagnostics (Issues #623, #624, #626)', () => {
  let originalTauri: TauriGlobal['__TAURI_INTERNALS__']
  let originalEventInternals: TauriGlobal['__TAURI_EVENT_PLUGIN_INTERNALS__']
  let invokeCalls: Array<{ command: string; args?: Record<string, unknown> }> = []
  let invokeResponder: (command: string, args?: Record<string, unknown>) => unknown | Promise<unknown>
  let nextCbId = 1
  let callbacks = new Map<number, (event: { event: string; id: number; payload: unknown }) => void>()
  let eventListeners = new Map<string, Set<number>>()

  const emitMockEvent = (event: string, payload: unknown): void => {
    const ids = eventListeners.get(event)
    if (!ids) return
    for (const id of ids) {
      const cb = callbacks.get(id)
      if (cb) cb({ event, id, payload })
    }
  }

  beforeEach(() => {
    invokeCalls = []
    nextCbId = 1
    callbacks = new Map()
    eventListeners = new Map()
    originalTauri = (globalThis as unknown as TauriGlobal).__TAURI_INTERNALS__
    originalEventInternals = (globalThis as unknown as TauriGlobal).__TAURI_EVENT_PLUGIN_INTERNALS__
    invokeResponder = () => null
    ;(globalThis as unknown as TauriGlobal).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      convertCallback: () => 0,
      unregisterListener: (event: string, eventId: number) => {
        eventListeners.get(event)?.delete(eventId)
        callbacks.delete(eventId)
      },
    }
    ;(globalThis as unknown as TauriGlobal).__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        invokeCalls.push({ command, args })
        if (command === 'plugin:event|listen') {
          const { event, handler } = args as { event: string; handler: number }
          if (!eventListeners.has(event)) eventListeners.set(event, new Set())
          eventListeners.get(event)!.add(handler)
          return handler
        }
        if (command === 'plugin:event|unlisten') {
          const { event, eventId } = args as { event: string; eventId: number }
          eventListeners.get(event)?.delete(eventId)
          callbacks.delete(eventId)
          return null
        }
        return await invokeResponder(command, args)
      },
      transformCallback: cb => {
        const id = nextCbId++
        callbacks.set(id, cb)
        return id
      },
    }
    settingsStore.setState({ offlineMode: false, remoteAllowlist: [] })
  })

  afterEach(() => {
    settingsStore.setState({ offlineMode: false, remoteAllowlist: [] })
    if (originalTauri === undefined) {
      delete (globalThis as unknown as TauriGlobal).__TAURI_INTERNALS__
    } else {
      ;(globalThis as unknown as TauriGlobal).__TAURI_INTERNALS__ = originalTauri
    }
    if (originalEventInternals === undefined) {
      delete (globalThis as unknown as TauriGlobal).__TAURI_EVENT_PLUGIN_INTERNALS__
    } else {
      ;(globalThis as unknown as TauriGlobal).__TAURI_EVENT_PLUGIN_INTERNALS__ = originalEventInternals
    }
  })

  describe('<gn-ai-review-panel>', () => {
    it('renders AI Branch Review findings and emits post-finding-comment (#623)', async () => {
      const reviewResult: AiBranchReviewResult = {
        summary: 'Found 1 high-priority issue in src/auth.ts.',
        riskLevel: 'high',
        filesReviewed: 2,
        findings: [
          {
            filePath: 'src/auth.ts',
            line: 27,
            severity: 'critical',
            category: 'security',
            title: 'Unvalidated token payload',
            message: 'Token signature must be verified before decoding claims.',
            suggestedFix: 'verifyJwtSignature(token, secret);',
          },
        ],
      }

      const el = await fixture<GnAiReviewPanel>(html` <gn-ai-review-panel .reviewResult=${reviewResult} .canPostComment=${true}></gn-ai-review-panel> `)

      const riskBadge = el.shadowRoot!.querySelector('[data-testid="ai-review-risk-badge"]')
      expect(riskBadge?.textContent?.trim()).to.include('high risk')

      const summary = el.shadowRoot!.querySelector('[data-testid="ai-review-summary"]')
      expect(summary?.textContent?.trim()).to.equal('Found 1 high-priority issue in src/auth.ts.')

      let postedFinding: unknown = null
      el.addEventListener('post-finding-comment', ((e: CustomEvent) => {
        postedFinding = e.detail.finding
      }) as EventListener)

      const postBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-finding-post-comment-0"]')
      expect(postBtn).to.exist
      postBtn!.click()

      expect(postedFinding).to.deep.equal(reviewResult.findings[0])
    })

    it('renders Comment-to-Patch unified diff preview and emits apply-patch (#624)', async () => {
      const patchPreview: CommentResolutionPatch = {
        filePath: 'src/lib.ts',
        explanation: 'Guard against null input before reading length.',
        unifiedDiff: '--- a/src/lib.ts\n+++ b/src/lib.ts\n@@ -1,2 +1,3 @@\n+if (!input) return 0;\n return input.length;\n',
        canApplyCleanly: true,
      }

      const el = await fixture<GnAiReviewPanel>(html` <gn-ai-review-panel .patchPreview=${patchPreview}></gn-ai-review-panel> `)

      const cleanBadge = el.shadowRoot!.querySelector('[data-testid="ai-patch-clean-badge"]')
      expect(cleanBadge?.textContent?.trim()).to.equal('Applies cleanly')

      let appliedPatch: unknown = null
      el.addEventListener('apply-patch', ((e: CustomEvent) => {
        appliedPatch = e.detail.patch
      }) as EventListener)

      const applyBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-patch-apply-btn"]')
      expect(applyBtn).to.exist
      applyBtn!.click()

      expect(appliedPatch).to.deep.equal(patchPreview)
    })

    it('renders CI Failure Diagnosis with root cause, failing step, and suggested fix (#626)', async () => {
      const ciExplanation: CiFailureExplanation = {
        checkName: 'Build & Test',
        rootCause: 'Missing environment variable DATABASE_URL during migration step.',
        failingStep: 'Run DB migrations',
        suggestedFix: 'Configure DATABASE_URL in the workflow env section.',
        relevantFiles: ['.github/workflows/ci.yml', 'src/db.rs'],
      }

      const el = await fixture<GnAiReviewPanel>(html` <gn-ai-review-panel .ciExplanation=${ciExplanation}></gn-ai-review-panel> `)

      expect(el.shadowRoot!.querySelector('[data-testid="ai-ci-root-cause"]')?.textContent?.trim()).to.equal(ciExplanation.rootCause)
      expect(el.shadowRoot!.querySelector('[data-testid="ai-ci-failing-step"]')?.textContent?.trim()).to.equal('Run DB migrations')
      expect(el.shadowRoot!.querySelector('[data-testid="ai-ci-suggested-fix"]')?.textContent?.trim()).to.equal(ciExplanation.suggestedFix)
    })

    it('renders local Open at Line and Generate Fix actions independently of canPostComment', async () => {
      const reviewResult: AiBranchReviewResult = {
        summary: 'Found 2 issues.',
        riskLevel: 'medium',
        filesReviewed: 2,
        findings: [
          {
            filePath: 'src/auth.ts',
            line: 27,
            severity: 'warning',
            category: 'bug',
            title: 'Missing null guard',
            message: 'Check user before access.',
            suggestedFix: 'if (!user) return;',
          },
          {
            filePath: 'src/util.ts',
            line: null,
            severity: 'suggestion',
            category: 'maintainability',
            title: 'Rename helper',
            message: 'Use a clearer name.',
            suggestedFix: null,
          },
        ],
      }

      const el = await fixture<GnAiReviewPanel>(html` <gn-ai-review-panel .reviewResult=${reviewResult} .canPostComment=${false} .canLocalActions=${true}></gn-ai-review-panel> `)

      expect(el.shadowRoot!.querySelector('[data-testid="ai-finding-post-comment-0"]')).to.be.null

      let openEvent: { filePath: string; line: number | null } | null = null
      el.addEventListener('open-at-line', ((e: CustomEvent<{ filePath: string; line: number | null }>) => {
        openEvent = e.detail
      }) as EventListener)

      let fixEvent: { finding: unknown; index: number } | null = null
      el.addEventListener('generate-finding-fix', ((e: CustomEvent<{ finding: unknown; index: number }>) => {
        fixEvent = e.detail
      }) as EventListener)

      const openBtn0 = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-finding-open-line-0"]')
      const fixBtn0 = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-finding-generate-fix-0"]')
      expect(openBtn0).to.exist
      expect(fixBtn0).to.exist

      openBtn0!.click()
      expect(openEvent).to.deep.equal({ filePath: 'src/auth.ts', line: 27 })

      const openBtn1 = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-finding-open-line-1"]')
      openBtn1!.click()
      expect(openEvent).to.deep.equal({ filePath: 'src/util.ts', line: null })

      fixBtn0!.click()
      expect(fixEvent).to.deep.equal({ finding: reviewResult.findings[0], index: 0 })
    })

    it('hides local action buttons when canLocalActions is false', async () => {
      const reviewResult: AiBranchReviewResult = {
        summary: 'Found 1 issue.',
        riskLevel: 'low',
        filesReviewed: 1,
        findings: [
          {
            filePath: 'src/auth.ts',
            line: 10,
            severity: 'suggestion',
            category: 'maintainability',
            title: 'Minor cleanup',
            message: 'Simplify expression.',
            suggestedFix: null,
          },
        ],
      }
      const patchPreview: CommentResolutionPatch = {
        filePath: 'src/auth.ts',
        explanation: 'Simplify.',
        unifiedDiff: '--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -10,1 +10,1 @@\n-a\n+b\n',
        canApplyCleanly: true,
      }

      const el = await fixture<GnAiReviewPanel>(html` <gn-ai-review-panel .reviewResult=${reviewResult} .patchPreview=${patchPreview} .canLocalActions=${false}></gn-ai-review-panel> `)

      expect(el.shadowRoot!.querySelector('[data-testid="ai-finding-open-line-0"]')).to.be.null
      expect(el.shadowRoot!.querySelector('[data-testid="ai-finding-generate-fix-0"]')).to.be.null
      expect(el.shadowRoot!.querySelector('[data-testid="ai-patch-open-line-btn"]')).to.be.null
    })

    it('disables Generate Fix buttons and shows Generating... for generatingFixIndex', async () => {
      const reviewResult: AiBranchReviewResult = {
        summary: 'Found 2 issues.',
        riskLevel: 'medium',
        filesReviewed: 1,
        findings: [
          {
            filePath: 'src/a.ts',
            line: 5,
            severity: 'warning',
            category: 'bug',
            title: 'First issue',
            message: 'First message.',
            suggestedFix: null,
          },
          {
            filePath: 'src/a.ts',
            line: 12,
            severity: 'warning',
            category: 'bug',
            title: 'Second issue',
            message: 'Second message.',
            suggestedFix: null,
          },
        ],
      }

      const el = await fixture<GnAiReviewPanel>(html` <gn-ai-review-panel .reviewResult=${reviewResult} .canLocalActions=${true} .patchLoading=${true} .generatingFixIndex=${1}></gn-ai-review-panel> `)

      const fixBtn0 = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-finding-generate-fix-0"]')!
      const fixBtn1 = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-finding-generate-fix-1"]')!

      expect(fixBtn0.disabled).to.be.true
      expect(fixBtn0.textContent?.trim()).to.equal('Generate Fix')
      expect(fixBtn1.disabled).to.be.true
      expect(fixBtn1.textContent?.trim()).to.equal('Generating...')
    })

    it('emits open-at-line from patch preview using first hunk +N or null fallback', async () => {
      const patchWithHunk: CommentResolutionPatch = {
        filePath: 'src/lib.ts',
        explanation: 'Guard null.',
        unifiedDiff: '--- a/src/lib.ts\n+++ b/src/lib.ts\n@@ -10,2 +42,3 @@\n+if (!x) return;\n',
        canApplyCleanly: true,
      }
      const el = await fixture<GnAiReviewPanel>(html` <gn-ai-review-panel .patchPreview=${patchWithHunk} .canLocalActions=${true}></gn-ai-review-panel> `)

      let openEvent: { filePath: string; line: number | null } | null = null
      el.addEventListener('open-at-line', ((e: CustomEvent<{ filePath: string; line: number | null }>) => {
        openEvent = e.detail
      }) as EventListener)

      const patchOpenBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-patch-open-line-btn"]')
      expect(patchOpenBtn).to.exist
      patchOpenBtn!.click()
      expect(openEvent).to.deep.equal({ filePath: 'src/lib.ts', line: 42 })

      el.patchPreview = {
        ...patchWithHunk,
        unifiedDiff: 'no hunk header here',
      }
      await el.updateComplete

      el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-patch-open-line-btn"]')!.click()
      expect(openEvent).to.deep.equal({ filePath: 'src/lib.ts', line: null })
    })
  })

  describe('GnProviderDialogBase integration', () => {
    it('runs AI Branch Review from the PR drawer and posts a finding as a PR comment (#623)', async () => {
      const mockReview: AiBranchReviewResult = {
        summary: 'Detected 1 potential null dereference.',
        riskLevel: 'medium',
        filesReviewed: 1,
        findings: [
          {
            filePath: 'src/handler.ts',
            line: 14,
            severity: 'warning',
            category: 'bug',
            title: 'Unchecked optional user',
            message: 'Verify user is defined before accessing user.id.',
            suggestedFix: 'if (!user) return;',
          },
        ],
      }

      invokeResponder = command => {
        if (command === 'review_branch_diff_stream') return mockReview
        return null
      }

      const dialog = await fixture<TestAiProviderDialog>(html` <test-ai-provider-dialog .open=${true} .repositoryPath=${'/tmp/test-repo'}></test-ai-provider-dialog> `)

      dialog.openTestDrawer(42, [])
      await dialog.updateComplete

      const reviewBtn = dialog.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-review-branch-btn-42"]')
      expect(reviewBtn).to.exist
      reviewBtn!.click()

      await new Promise(r => setTimeout(r, 20))
      await dialog.updateComplete

      const reviewCall = invokeCalls.find(c => c.command === 'review_branch_diff_stream')
      expect(reviewCall).to.exist
      expect(reviewCall?.args?.path).to.equal('/tmp/test-repo')
      expect(reviewCall?.args?.baseRef).to.equal('main')
      expect(reviewCall?.args?.headRef).to.equal('feature/ai-review')
      expect(reviewCall?.args?.operationId).to.be.a('string').and.not.be.empty

      const panel = dialog.shadowRoot!.querySelector<GnAiReviewPanel>('gn-ai-review-panel')
      expect(panel).to.exist
      await panel!.updateComplete

      const postBtn = panel!.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-finding-post-comment-0"]')
      expect(postBtn).to.exist
      postBtn!.click()

      await new Promise(r => setTimeout(r, 20))
      await dialog.updateComplete

      expect(dialog.postedComments.length).to.equal(1)
      expect(dialog.postedComments[0].prNumber).to.equal(42)
      expect(dialog.postedComments[0].path).to.equal('src/handler.ts')
      expect(dialog.postedComments[0].line).to.equal(14)
      expect(dialog.postedComments[0].body).to.include('Unchecked optional user')
    })

    it('streams tokens during AI Branch Review, cancels via Stop, preserves partial output, and retries', async () => {
      let resolveStream!: (value: AiBranchReviewResult) => void
      let streamAttempt = 0
      const finalReview: AiBranchReviewResult = {
        summary: 'Clean diff after retry.',
        riskLevel: 'low',
        filesReviewed: 1,
        findings: [],
      }

      invokeResponder = command => {
        if (command === 'review_branch_diff_stream') {
          streamAttempt++
          if (streamAttempt === 1) {
            return new Promise<AiBranchReviewResult>(resolve => {
              resolveStream = resolve
            })
          }
          return finalReview
        }
        if (command === 'cancel_operation') return true
        return null
      }

      const dialog = await fixture<TestAiProviderDialog>(html` <test-ai-provider-dialog .open=${true} .repositoryPath=${'/tmp/test-repo'}></test-ai-provider-dialog> `)
      dialog.openTestDrawer(42, [])
      await dialog.updateComplete

      const reviewBtn = dialog.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-review-branch-btn-42"]')
      reviewBtn!.click()
      await new Promise(r => setTimeout(r, 20))
      await dialog.updateComplete

      const firstCall = invokeCalls.find(c => c.command === 'review_branch_diff_stream')
      expect(firstCall).to.exist
      const opId = firstCall!.args!.operationId as string

      emitMockEvent('ai-review-token', { operationId: opId, token: 'Checking ', done: false })
      emitMockEvent('ai-review-token', { operationId: opId, token: 'src/handler.ts...', done: false })
      await dialog.updateComplete

      const panel = dialog.shadowRoot!.querySelector<GnAiReviewPanel>('gn-ai-review-panel')!
      await panel.updateComplete
      expect(panel.shadowRoot!.querySelector('[data-testid="ai-review-stream-preview"]')?.textContent).to.equal('Checking src/handler.ts...')

      const stopBtn = panel.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-review-stop-btn"]')
      expect(stopBtn).to.exist
      stopBtn!.click()
      await dialog.updateComplete
      await panel.updateComplete

      const cancelCall = invokeCalls.find(c => c.command === 'cancel_operation')
      expect(cancelCall).to.exist
      expect(cancelCall!.args).to.deep.equal({ operationId: opId })
      expect(panel.shadowRoot!.querySelector('[data-testid="ai-review-stopped"]')?.textContent).to.include('Generation stopped')
      expect(panel.shadowRoot!.querySelector('[data-testid="ai-review-stream-preview"]')?.textContent).to.equal('Checking src/handler.ts...')

      // Late resolution from the cancelled attempt must not overwrite stopped state
      resolveStream(finalReview)
      await new Promise(r => setTimeout(r, 10))
      await dialog.updateComplete
      await panel.updateComplete
      expect(panel.shadowRoot!.querySelector('[data-testid="ai-review-stopped"]')).to.exist

      // Retry runs a fresh review stream and renders final result
      const retryBtn = panel.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-review-retry-btn"]')
      expect(retryBtn).to.exist
      retryBtn!.click()
      await new Promise(r => setTimeout(r, 20))
      await dialog.updateComplete
      await panel.updateComplete

      expect(panel.shadowRoot!.querySelector('[data-testid="ai-review-summary"]')?.textContent?.trim()).to.equal('Clean diff after retry.')
    })

    it('generates a comment resolution patch and applies it to the working tree (#624)', async () => {
      const mockPatch: CommentResolutionPatch = {
        filePath: 'src/utils.ts',
        explanation: 'Replaced var with const as requested.',
        unifiedDiff: '--- a/src/utils.ts\n+++ b/src/utils.ts\n@@ -1,1 +1,1 @@\n-var x = 1;\n+const x = 1;\n',
        canApplyCleanly: true,
      }

      invokeResponder = command => {
        if (command === 'suggest_comment_resolution_patch') return mockPatch
        if (command === 'apply_comment_resolution_patch') return null
        return null
      }

      const dialog = await fixture<TestAiProviderDialog>(html` <test-ai-provider-dialog .open=${true} .repositoryPath=${'/tmp/test-repo'}></test-ai-provider-dialog> `)

      dialog.openTestDrawer(7, [
        {
          id: 'c-101',
          author: 'reviewer',
          body: 'Please use const instead of var here.',
          createdAt: '2026-03-01T10:00:00Z',
          filePath: 'src/utils.ts',
          line: 1,
        },
      ])
      await dialog.updateComplete

      const genFixBtn = dialog.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="generate-fix-btn-c-101"]')
      expect(genFixBtn).to.exist
      genFixBtn!.click()

      await new Promise(r => setTimeout(r, 20))
      await dialog.updateComplete

      const suggestCall = invokeCalls.find(c => c.command === 'suggest_comment_resolution_patch')
      expect(suggestCall).to.exist
      expect(suggestCall?.args).to.deep.equal({
        path: '/tmp/test-repo',
        filePath: 'src/utils.ts',
        line: 1,
        commentBody: 'Please use const instead of var here.',
      })

      const panel = dialog.shadowRoot!.querySelector<GnAiReviewPanel>('gn-ai-review-panel')
      expect(panel).to.exist
      await panel!.updateComplete

      let refreshEvents = 0
      const onRefresh = () => {
        refreshEvents++
      }
      window.addEventListener('repository-refresh', onRefresh)

      try {
        const applyBtn = panel!.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="ai-patch-apply-btn"]')
        expect(applyBtn).to.exist
        applyBtn!.click()

        await new Promise(r => setTimeout(r, 20))
        await dialog.updateComplete

        const applyCall = invokeCalls.find(c => c.command === 'apply_comment_resolution_patch')
        expect(applyCall).to.exist
        expect(applyCall?.args).to.deep.equal({
          path: '/tmp/test-repo',
          unifiedDiff: mockPatch.unifiedDiff,
        })
        expect(refreshEvents).to.be.greaterThan(0)
      } finally {
        window.removeEventListener('repository-refresh', onRefresh)
      }
    })

    it('explains a failing CI check via renderCiFailureExplainerButton (#626)', async () => {
      const mockExplanation: CiFailureExplanation = {
        checkName: 'cargo test',
        rootCause: 'Assertion failed in tests::auth_token due to expired fixture timestamp.',
        failingStep: 'cargo test --workspace',
        suggestedFix: 'Update fixture timestamp in src/auth_test.rs.',
        relevantFiles: ['src/auth_test.rs'],
      }

      invokeResponder = command => {
        if (command === 'explain_ci_failure') return mockExplanation
        return null
      }

      const dialog = await fixture<TestAiProviderDialog>(html` <test-ai-provider-dialog .open=${true} .repositoryPath=${'/tmp/test-repo'}></test-ai-provider-dialog> `)
      await dialog.updateComplete

      const explainBtn = dialog.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="explain-ci-failure-btn"]')
      expect(explainBtn).to.exist
      explainBtn!.click()

      await new Promise(r => setTimeout(r, 20))
      await dialog.updateComplete

      const explainCall = invokeCalls.find(c => c.command === 'explain_ci_failure')
      expect(explainCall).to.exist
      expect(explainCall?.args?.checkName).to.equal('cargo test')

      const panels = dialog.shadowRoot!.querySelectorAll<GnAiReviewPanel>('gn-ai-review-panel')
      const ciPanel = Array.from(panels).find(p => p.ciExplanation !== null)
      expect(ciPanel).to.exist
      await ciPanel!.updateComplete

      expect(ciPanel!.shadowRoot!.querySelector('[data-testid="ai-ci-root-cause"]')?.textContent?.trim()).to.include('Assertion failed in tests::auth_token')
    })
  })

  describe('ai-review.service network policy gate', () => {
    it('blocks cloud AI provider calls when offlineMode is enabled', async () => {
      settingsStore.setState({ offlineMode: true, remoteAllowlist: [] })
      invokeResponder = command => {
        if (command === 'get_active_ai_provider') return 'open_ai'
        if (command === 'get_ai_providers') {
          return [
            {
              providerType: 'open_ai',
              name: 'OpenAI',
              available: true,
              requiresApiKey: true,
              hasApiKey: true,
              endpoint: 'https://api.openai.com/v1',
              models: ['gpt-4o'],
              selectedModel: 'gpt-4o',
            },
          ]
        }
        return null
      }

      const reviewRes = await reviewBranchDiff('/tmp/repo', 'main', 'HEAD')
      expect(reviewRes.success).to.be.false
      expect(reviewRes.error?.code).to.equal('BLOCKED')

      const reviewStreamRes = await reviewBranchDiffStream('/tmp/repo', 'main', 'HEAD', 'op-1')
      expect(reviewStreamRes.success).to.be.false
      expect(reviewStreamRes.error?.code).to.equal('BLOCKED')

      const workingTreeStreamRes = await reviewWorkingTreeDiffStream('/tmp/repo', 'staged', 'op-2')
      expect(workingTreeStreamRes.success).to.be.false
      expect(workingTreeStreamRes.error?.code).to.equal('BLOCKED')

      const patchRes = await suggestCommentResolutionPatch('/tmp/repo', 'src/a.ts', 1, 'Fix this')
      expect(patchRes.success).to.be.false
      expect(patchRes.error?.code).to.equal('BLOCKED')

      const ciRes = await explainCiFailure('test', 'failed log', '/tmp/repo')
      expect(ciRes.success).to.be.false
      expect(ciRes.error?.code).to.equal('BLOCKED')
    })

    it('blocks reviewWorkingTreeDiffStream when provider endpoint is not in remoteAllowlist', async () => {
      settingsStore.setState({ offlineMode: false, remoteAllowlist: ['allowed.example.com'] })
      invokeResponder = command => {
        if (command === 'get_active_ai_provider') return 'open_ai'
        if (command === 'get_ai_providers') {
          return [
            {
              providerType: 'open_ai',
              name: 'OpenAI',
              available: true,
              requiresApiKey: true,
              hasApiKey: true,
              endpoint: 'https://api.openai.com/v1',
              models: ['gpt-4o'],
              selectedModel: 'gpt-4o',
            },
          ]
        }
        return null
      }

      const res = await reviewWorkingTreeDiffStream('/tmp/repo', 'unstaged', 'op-allow')
      expect(res.success).to.be.false
      expect(res.error?.code).to.equal('BLOCKED')
      expect(res.error?.message).to.include('allowlist')
      expect(invokeCalls.find(c => c.command === 'review_working_tree_diff_stream')).to.be.undefined
    })

    it('invokes review_working_tree_diff_stream with scope and operationId', async () => {
      const mockResult: AiBranchReviewResult = {
        summary: 'Working tree looks clean.',
        riskLevel: 'low',
        filesReviewed: 2,
        findings: [],
      }
      invokeResponder = command => {
        if (command === 'review_working_tree_diff_stream') return mockResult
        return null
      }

      const defaultRes = await reviewWorkingTreeDiffStream('/tmp/repo')
      expect(defaultRes.success).to.be.true
      expect(defaultRes.data).to.deep.equal(mockResult)

      const explicitRes = await reviewWorkingTreeDiffStream('/tmp/repo', 'staged', 'op-wt-1')
      expect(explicitRes.success).to.be.true

      const calls = invokeCalls.filter(c => c.command === 'review_working_tree_diff_stream')
      expect(calls.length).to.equal(2)
      expect(calls[0].args).to.deep.equal({
        path: '/tmp/repo',
        scope: 'all',
        operationId: null,
      })
      expect(calls[1].args).to.deep.equal({
        path: '/tmp/repo',
        scope: 'staged',
        operationId: 'op-wt-1',
      })
    })
  })

  describe('applyPatchWithCheckpoint', () => {
    const sampleDiff = '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 2\n'

    it('creates a checkpoint before calling apply_comment_resolution_patch', async () => {
      invokeResponder = command => {
        if (command === 'create_checkpoint') {
          return {
            id: 'cp-1',
            oid: 'abc123',
            label: 'Before AI review patch',
            sessionId: null,
            headOid: 'def456',
            branch: 'main',
            createdAt: 1700000000,
            filesChanged: 1,
          }
        }
        if (command === 'apply_comment_resolution_patch') return null
        return null
      }

      const defaultRes = await applyPatchWithCheckpoint('/tmp/repo', sampleDiff)
      expect(defaultRes.success).to.be.true

      expect(invokeCalls.map(c => c.command)).to.deep.equal(['create_checkpoint', 'apply_comment_resolution_patch'])
      expect(invokeCalls[0].args?.label).to.equal('Before AI review patch')
      expect(invokeCalls[0].args?.path).to.equal('/tmp/repo')
      expect(invokeCalls[1].args).to.deep.equal({ path: '/tmp/repo', unifiedDiff: sampleDiff })

      invokeCalls.length = 0
      const labeledRes = await applyPatchWithCheckpoint('/tmp/repo', sampleDiff, 'Custom pre-patch checkpoint')
      expect(labeledRes.success).to.be.true
      expect(invokeCalls[0].args?.label).to.equal('Custom pre-patch checkpoint')
    })

    it('aborts without applying patch when create_checkpoint fails', async () => {
      invokeResponder = command => {
        if (command === 'create_checkpoint') {
          throw { code: 'DISK_FULL', message: 'No space left on device' }
        }
        return null
      }

      const res = await applyPatchWithCheckpoint('/tmp/repo', sampleDiff)
      expect(res.success).to.be.false
      expect(res.error?.code).to.equal('DISK_FULL')
      expect(res.error?.message).to.equal('No space left on device')
      expect(invokeCalls.find(c => c.command === 'apply_comment_resolution_patch')).to.be.undefined
    })
  })
})
