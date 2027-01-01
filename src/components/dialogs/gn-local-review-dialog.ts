/**
 * Local AI Review Dialog (Pre-Push)
 *
 * Hosts `<gn-ai-review-panel>` for streaming AI + local secret/debug review of
 * the current working tree (`all`, `staged`, or `unstaged`), independent of any
 * remote or pull request.
 */

import { css, html } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import { TauriListenerController } from '../../controllers/tauri-listener.controller.ts'
import * as aiReviewService from '../../services/ai-review.service.ts'
import type { AiBranchReviewResult, AiReviewFinding, AiReviewTokenEvent, CommentResolutionPatch, WorkingTreeReviewScope } from '../../services/ai-review.service.ts'
import * as gitService from '../../services/git.service.ts'
import { showToast } from '../../services/notification.service.ts'
import { handleOpenEditorFailure } from '../../services/open-location.service.ts'
import { invokeCommand } from '../../services/tauri-api.ts'
import { buttonStyles, sharedStyles } from '../../styles/shared-styles.ts'
import './gn-ai-review-panel.ts'
import './gn-modal.ts'
import { GnRepoScopedDialogBase } from './gn-repo-scoped-dialog-base.ts'

@customElement('gn-local-review-dialog')
export class GnLocalReviewDialog extends GnRepoScopedDialogBase {
  static styles = [
    sharedStyles,
    buttonStyles,
    css`
      :host {
        display: block;
      }

      gn-modal {
        --gn-modal-width: 720px;
      }

      .content {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
      }

      .intro {
        margin: 0;
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        line-height: 1.5;
      }

      .controls-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .scope-label {
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        color: var(--color-text-secondary);
      }

      .scope-select {
        flex: 1;
        min-width: 200px;
        padding: 5px 10px;
        font-size: var(--font-size-xs);
        color: var(--color-text-primary);
        background: var(--color-bg-primary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
      }

      .scope-select:focus {
        outline: none;
        border-color: var(--color-primary);
      }
    `,
  ]

  @state() private scope: WorkingTreeReviewScope = 'all'
  @state() private reviewResult: AiBranchReviewResult | null = null
  @state() private reviewLoading = false
  @state() private reviewStreamBuffer = ''
  @state() private reviewCancelled = false
  @state() private reviewError: string | null = null
  @state() private patchPreview: CommentResolutionPatch | null = null
  @state() private patchLoading = false
  @state() private generatingFixIndex: number | null = null
  @state() private applyingPatch = false

  private readonly tauriListeners = new TauriListenerController(this)
  private pinnedRepoPath = ''
  private pendingClose = false
  private activeReviewOpId: string | null = null
  private reviewGeneration = 0
  private patchGeneration = 0
  private reviewOpCounter = 0

  public get pinnedRepositoryPathIfOpen(): string | null {
    return this.open ? this.pinnedRepoPath : null
  }

  /**
   * Only on-disk patch application blocks dismissal; streaming reviews are
   * read-only and cancelled on close via `cancel_operation`.
   */
  public get operationInFlight(): boolean {
    return this.applyingPatch
  }

  public closeWhenIdle(): void {
    if (this.applyingPatch) {
      this.pendingClose = true
      return
    }
    this.close()
  }

  public close(): void {
    this.pendingClose = false
    this.open = false
    this.resetReviewState()
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }))
  }

  override disconnectedCallback(): void {
    this.cancelActiveReviewOperation()
    super.disconnectedCallback()
  }

  override willUpdate(changed: Map<string, unknown>): void {
    super.willUpdate(changed)
    if (changed.has('open') && this.open) {
      this.pinnedRepoPath = this.repositoryPath
      this.pendingClose = false
    } else if (this.open && !this.pinnedRepoPath && this.repositoryPath) {
      this.pinnedRepoPath = this.repositoryPath
    }
  }

  protected override onRepositoryPathChanged(prevPath: string | undefined): void {
    if (prevPath !== undefined && prevPath !== this.repositoryPath) {
      this.resetReviewState()
      if (!this.applyingPatch && this.open) {
        this.pinnedRepoPath = this.repositoryPath
      }
    }
  }

  private isReviewCancelledError(error: { code?: string; message?: string } | null | undefined): boolean {
    if (!error) return false
    if (gitService.isOperationCancelled(error)) return true
    return Boolean(error.message?.toLowerCase().includes('cancelled by user'))
  }

  private cancelActiveReviewOperation(): void {
    const opId = this.activeReviewOpId
    this.activeReviewOpId = null
    if (!opId) return
    void invokeCommand<boolean>('cancel_operation', { operationId: opId }).catch((err: unknown) => {
      console.debug('[gn-local-review-dialog] cancel_operation failed', err)
    })
  }

  private resetReviewState(): void {
    this.reviewGeneration++
    this.patchGeneration++
    this.cancelActiveReviewOperation()
    this.reviewResult = null
    this.reviewLoading = false
    this.reviewStreamBuffer = ''
    this.reviewCancelled = false
    this.reviewError = null
    this.patchPreview = null
    this.patchLoading = false
    this.generatingFixIndex = null
  }

  private async ensureStreamListener(): Promise<void> {
    await this.tauriListeners.listen<AiReviewTokenEvent>(
      'ai-review-token',
      payload => {
        if (!payload || !this.activeReviewOpId) return
        if (!payload.operationId || payload.operationId !== this.activeReviewOpId) return
        if (!payload.done && payload.token) {
          this.reviewStreamBuffer += payload.token
        }
      },
      { requireTauriBridge: true },
    )
  }

  private handleScopeChange(e: Event): void {
    const nextScope = (e.target as HTMLSelectElement).value as WorkingTreeReviewScope
    if (nextScope === this.scope) return
    this.scope = nextScope
    this.resetReviewState()
  }

  private handleStopReview(): void {
    if (!this.reviewLoading && !this.activeReviewOpId) return
    this.reviewCancelled = true
    this.reviewGeneration++
    this.reviewLoading = false
    this.cancelActiveReviewOperation()
  }

  private handleDismissReview(): void {
    this.reviewGeneration++
    this.cancelActiveReviewOperation()
    this.reviewResult = null
    this.reviewLoading = false
    this.reviewStreamBuffer = ''
    this.reviewCancelled = false
    this.reviewError = null
  }

  private handleDismissPatch(): void {
    this.patchGeneration++
    this.patchPreview = null
    this.patchLoading = false
    this.generatingFixIndex = null
  }

  private async handleRunReview(): Promise<void> {
    const targetRepoPath = this.pinnedRepoPath
    if (!targetRepoPath || this.reviewLoading || this.applyingPatch) return

    const scope = this.scope
    const gen = ++this.reviewGeneration
    const operationId = `local-review-${Date.now()}-${++this.reviewOpCounter}`
    this.cancelActiveReviewOperation()
    this.activeReviewOpId = operationId
    this.reviewLoading = true
    this.reviewError = null
    this.reviewCancelled = false
    this.reviewStreamBuffer = ''
    this.reviewResult = null

    await this.ensureStreamListener()
    if (!this.open || this.pinnedRepoPath !== targetRepoPath || this.reviewGeneration !== gen) return

    try {
      const result = await aiReviewService.reviewWorkingTreeDiffStream(targetRepoPath, scope, operationId)
      if (!this.open || this.pinnedRepoPath !== targetRepoPath || this.reviewGeneration !== gen) return

      if (result.success && result.data) {
        this.reviewResult = result.data
        this.reviewCancelled = false
      } else if (this.reviewCancelled || this.isReviewCancelledError(result.error)) {
        this.reviewCancelled = true
      } else {
        const message = result.error?.message ?? 'Failed to run local AI review'
        this.reviewError = message
        if (!gitService.isNetworkGateRefusal(result.error)) {
          showToast(message, 'error')
        }
      }
    } catch (err) {
      if (!this.open || this.pinnedRepoPath !== targetRepoPath || this.reviewGeneration !== gen) return
      const message = err instanceof Error ? err.message : 'Failed to run local AI review'
      if (this.reviewCancelled || message.toLowerCase().includes('cancelled by user')) {
        this.reviewCancelled = true
      } else {
        this.reviewError = message
        showToast(message, 'error')
      }
    } finally {
      if (this.activeReviewOpId === operationId) {
        this.activeReviewOpId = null
      }
      if (this.reviewGeneration === gen) {
        this.reviewLoading = false
      }
    }
  }

  private async handleOpenAtLine(e: CustomEvent<{ filePath: string; line: number | null }>): Promise<void> {
    const targetRepoPath = this.pinnedRepoPath
    const { filePath, line } = e.detail
    if (!targetRepoPath || !filePath) return
    const result = await gitService.openInConfiguredEditor(targetRepoPath, filePath, line ?? undefined)
    if (!result.success || !result.data?.success) {
      handleOpenEditorFailure(result, 'Failed to open file in editor')
    } else if (result.data.notice) {
      showToast(result.data.notice, 'info')
    }
  }

  private async handleGenerateFindingFix(e: CustomEvent<{ finding: AiReviewFinding; index: number }>): Promise<void> {
    const targetRepoPath = this.pinnedRepoPath
    if (!targetRepoPath || this.patchLoading) return

    const { finding, index } = e.detail
    const gen = ++this.patchGeneration
    this.patchLoading = true
    this.generatingFixIndex = index
    this.reviewError = null

    const parts = [finding.title, finding.message]
    if (finding.suggestedFix) {
      parts.push(`Suggested fix:\n${finding.suggestedFix}`)
    }
    const prompt = parts.filter(Boolean).join('\n\n')

    try {
      const result = await aiReviewService.suggestCommentResolutionPatch(targetRepoPath, finding.filePath, finding.line, prompt)
      if (!this.open || this.pinnedRepoPath !== targetRepoPath || this.patchGeneration !== gen) return
      if (result.success && result.data) {
        this.patchPreview = result.data
      } else {
        const message = result.error?.message ?? 'Failed to generate fix patch with AI'
        this.reviewError = message
        if (!gitService.isNetworkGateRefusal(result.error)) {
          showToast(message, 'error')
        }
      }
    } catch (err) {
      if (!this.open || this.pinnedRepoPath !== targetRepoPath || this.patchGeneration !== gen) return
      const message = err instanceof Error ? err.message : 'Failed to generate fix patch with AI'
      this.reviewError = message
      showToast(message, 'error')
    } finally {
      if (this.patchGeneration === gen) {
        this.patchLoading = false
        this.generatingFixIndex = null
      }
    }
  }

  private async handleApplyPatch(e: CustomEvent<{ patch: CommentResolutionPatch }>): Promise<void> {
    const targetRepoPath = this.pinnedRepoPath
    if (!targetRepoPath || this.applyingPatch) return

    const { patch } = e.detail
    const gen = this.patchGeneration
    this.applyingPatch = true

    try {
      const label = patch.filePath ? `Before AI review patch: ${patch.filePath}` : 'Before AI review patch'
      const result = await aiReviewService.applyPatchWithCheckpoint(targetRepoPath, patch.unifiedDiff, label)
      if (result.success) {
        showToast('Applied suggested patch to working tree', 'success')
        if (this.patchGeneration === gen) {
          this.patchPreview = null
        }
        this.dispatchRepoEvent('local-review-applied', targetRepoPath)
      } else {
        const message = result.error?.message ?? 'Failed to apply patch to working tree'
        if (this.patchGeneration === gen) {
          this.reviewError = message
        }
        showToast(message, 'error')
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to apply patch to working tree'
      if (this.patchGeneration === gen) {
        this.reviewError = message
      }
      showToast(message, 'error')
    } finally {
      this.applyingPatch = false
      if (this.pendingClose) {
        this.pendingClose = false
        this.close()
      }
    }
  }

  render() {
    return html`
      <gn-modal
        .open=${this.open}
        .modalTitle=${'Local AI Review (Pre-Push)'}
        @close=${() => {
          if (this.applyingPatch) {
            this.requestUpdate()
            return
          }
          this.close()
        }}
      >
        <div class="content">
          <p class="intro">Review local working-tree changes before committing or pushing. Works without a remote or pull request. A safety checkpoint is created before any suggested patch is applied.</p>

          <div class="controls-row">
            <label class="scope-label" for="local-review-scope-select">Scope</label>
            <select id="local-review-scope-select" class="scope-select" data-testid="local-review-scope-select" .value=${this.scope} ?disabled=${this.applyingPatch} @change=${(e: Event) => this.handleScopeChange(e)}>
              <option value="all">All changes (staged + unstaged)</option>
              <option value="staged">Staged only</option>
              <option value="unstaged">Unstaged &amp; untracked</option>
            </select>
            <button type="button" class="btn btn-primary" data-testid="local-review-run-btn" ?disabled=${!this.pinnedRepoPath || this.reviewLoading || this.applyingPatch} @click=${() => void this.handleRunReview()}>
              ${this.reviewLoading ? 'Reviewing...' : 'Run Review'}
            </button>
          </div>

          <gn-ai-review-panel
            .reviewResult=${this.reviewResult}
            .reviewLoading=${this.reviewLoading}
            .reviewStreamBuffer=${this.reviewStreamBuffer}
            .reviewCancelled=${this.reviewCancelled}
            .patchPreview=${this.patchPreview}
            .patchLoading=${this.patchLoading}
            .applyingPatch=${this.applyingPatch}
            .generatingFixIndex=${this.generatingFixIndex}
            .error=${this.reviewError}
            .canPostComment=${false}
            .canLocalActions=${true}
            @stop-review=${() => this.handleStopReview()}
            @retry-review=${() => void this.handleRunReview()}
            @dismiss-review=${() => this.handleDismissReview()}
            @dismiss-patch=${() => this.handleDismissPatch()}
            @open-at-line=${(e: CustomEvent<{ filePath: string; line: number | null }>) => void this.handleOpenAtLine(e)}
            @generate-finding-fix=${(e: CustomEvent<{ finding: AiReviewFinding; index: number }>) => void this.handleGenerateFindingFix(e)}
            @apply-patch=${(e: CustomEvent<{ patch: CommentResolutionPatch }>) => void this.handleApplyPatch(e)}
          ></gn-ai-review-panel>
        </div>
      </gn-modal>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-local-review-dialog': GnLocalReviewDialog
  }
}
