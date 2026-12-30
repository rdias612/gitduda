/**
 * Merge Confirm Dialog Component
 * Lightweight themed confirmation dialog for merge and squash merge operations with non-blocking preview.
 */

import { localized, msg, str } from '@lit/localize'
import { css, html, LitElement, nothing } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import * as gitService from '../../services/git.service.ts'
import type { MergePreview } from '../../services/git.service.ts'
import { animationStyles, buttonStyles, sharedStyles } from '../../styles/shared-styles.ts'
import { deepActiveElement } from '../../utils/focus.ts'
import { loggers } from '../../utils/logger.ts'
import { describeMergePreview } from '../../utils/merge-preview.ts'
import './gn-modal.ts'
import type { GnModal } from './gn-modal.ts'

export interface MergeConfirmOptions {
  repoPath: string
  sourceRef: string
  targetLabel: string
  intoRef?: string
  requiresCheckout?: boolean
  squash?: boolean
}

@customElement('gn-merge-confirm-dialog')
@localized()
export class GnMergeConfirmDialog extends LitElement {
  static styles = [
    sharedStyles,
    buttonStyles,
    animationStyles,
    css`
      :host {
        --gn-modal-width: min(560px, 92vw);
        --gn-modal-max-width: 94vw;
      }

      .body {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
      }

      .branch-flow {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--spacing-sm);
        font-size: var(--font-size-sm);
        color: var(--color-text-secondary);
      }

      .ref-chip {
        display: inline-flex;
        align-items: center;
        padding: 2px var(--spacing-sm);
        border-radius: var(--radius-sm);
        background: var(--color-bg-tertiary);
        border: 1px solid var(--color-border);
        color: var(--color-text-primary);
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .arrow {
        color: var(--color-text-tertiary);
        font-weight: var(--font-weight-semibold);
      }

      .preview-region {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
      }

      .notice {
        display: flex;
        align-items: flex-start;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm) var(--spacing-md);
        border-radius: var(--radius-md);
        font-size: var(--font-size-sm);
        line-height: var(--line-height-normal);
        border: 1px solid transparent;
      }

      .notice-icon {
        flex-shrink: 0;
        width: 16px;
        height: 16px;
        margin-top: 2px;
      }

      .notice-content {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
      }

      .notice-warning {
        background: var(--color-warning-bg);
        border-color: var(--color-warning);
        color: var(--color-text-primary);
      }

      .notice-warning .notice-icon {
        color: var(--color-warning);
      }

      .notice-error {
        background: var(--color-error-bg);
        border-color: var(--color-error);
        color: var(--color-text-primary);
      }

      .notice-error .notice-icon {
        color: var(--color-error);
      }

      .notice-info {
        background: var(--color-info-bg);
        border-color: var(--color-info);
        color: var(--color-text-primary);
      }

      .notice-info .notice-icon {
        color: var(--color-info);
      }

      .conflict-file-list {
        margin: 0;
        padding-left: var(--spacing-md);
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        word-break: break-all;
      }

      .conflict-more {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .state-box {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-md);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-primary);
        color: var(--color-text-secondary);
        font-size: var(--font-size-sm);
        text-align: center;
      }

      .spinner {
        width: 16px;
        height: 16px;
        border: 2px solid var(--color-border);
        border-top-color: var(--color-primary);
        border-radius: var(--radius-full);
      }

      .footer-actions {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: var(--spacing-sm);
      }
    `,
  ]

  @state() private isOpen = false
  @state() private options: MergeConfirmOptions | null = null
  @state() private loading = false
  @state() private preview: MergePreview | null = null

  private requestId = 0
  private resolver: ((confirmed: boolean) => void) | null = null

  override disconnectedCallback(): void {
    super.disconnectedCallback()
    if (this.resolver) {
      this.requestId++
      const resolve = this.resolver
      this.resolver = null
      resolve(false)
    }
  }

  public open(options: MergeConfirmOptions): Promise<boolean> {
    if (this.resolver) {
      const superseded = this.resolver
      this.resolver = null
      superseded(false)
    }

    const currentRequestId = ++this.requestId
    this.options = options
    this.preview = null
    this.loading = true
    this.isOpen = true

    const modal = this.shadowRoot?.querySelector<GnModal>('gn-modal')
    if (modal) {
      if (modal.open) {
        modal.bringToFront()
      } else {
        modal.open = true
      }
    }

    void this.fetchPreview(currentRequestId, options)

    return new Promise<boolean>(resolve => {
      this.resolver = resolve
      void this.updateComplete.then(() => {
        if (this.resolver !== resolve) return
        const cancelBtn = this.shadowRoot?.querySelector<HTMLButtonElement>('.btn-cancel')
        cancelBtn?.focus()
      })
    })
  }

  private async fetchPreview(requestId: number, options: MergeConfirmOptions): Promise<void> {
    let loadedPreview: MergePreview | null = null
    try {
      const result = await gitService.previewMerge(options.repoPath, options.sourceRef, options.intoRef)
      if (requestId !== this.requestId) return
      if (!result.success || !result.data) {
        loggers.git.warn('Merge preview unavailable:', result.error)
      } else {
        loadedPreview = result.data
      }
    } catch (error) {
      if (requestId !== this.requestId) return
      loggers.git.warn('Merge preview failed:', error)
    }

    if (requestId !== this.requestId) return

    this.preview = loadedPreview
    this.loading = false

    await this.updateComplete
    if (requestId !== this.requestId || !this.isOpen || !loadedPreview) return

    const description = describeMergePreview(loadedPreview, options.sourceRef, { squash: options.squash })
    const isClean = description.severity === 'info' && description.outcomeSummary !== null
    if (!isClean) return

    const cancelBtn = this.shadowRoot?.querySelector<HTMLButtonElement>('.btn-cancel')
    if (cancelBtn && deepActiveElement() === cancelBtn) {
      const confirmBtn = this.shadowRoot?.querySelector<HTMLButtonElement>('.btn-confirm')
      confirmBtn?.focus()
    }
  }

  private finish(confirmed: boolean): void {
    this.requestId++
    this.isOpen = false
    this.loading = false
    const modal = this.shadowRoot?.querySelector<GnModal>('gn-modal')
    if (modal) {
      modal.open = false
    }
    if (!this.resolver) return
    const resolve = this.resolver
    this.resolver = null
    resolve(confirmed)
  }

  private handleCancel(): void {
    this.finish(false)
  }

  private handleConfirm(): void {
    this.finish(true)
  }

  private handleModalClose(): void {
    this.requestId++
    this.isOpen = false
    this.loading = false
    // Idempotent — no-op if resolver is already null
    if (!this.resolver) return
    const resolve = this.resolver
    this.resolver = null
    resolve(false)
  }

  private renderWarningIcon() {
    return html`
      <svg class="notice-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
        <line x1="12" y1="9" x2="12" y2="13"></line>
        <line x1="12" y1="17" x2="12.01" y2="17"></line>
      </svg>
    `
  }

  private renderInfoIcon() {
    return html`
      <svg class="notice-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <circle cx="12" cy="12" r="10"></circle>
        <line x1="12" y1="16" x2="12" y2="12"></line>
        <line x1="12" y1="8" x2="12.01" y2="8"></line>
      </svg>
    `
  }

  private renderPreview() {
    if (this.loading) {
      return html`
        <div class="preview-region" aria-busy="true">
          <div class="state-box">
            <div class="spinner animate-spin" aria-hidden="true"></div>
            <span>${msg('Loading merge preview...')}</span>
          </div>
        </div>
      `
    }

    if (!this.preview || !this.options) {
      return nothing
    }

    const description = describeMergePreview(this.preview, this.options.sourceRef, { squash: this.options.squash })
    if (!description.outcomeSummary && !description.hasConflicts && description.warnings.length === 0) {
      return nothing
    }

    const outcomeNoticeClass = description.severity === 'warning' ? 'notice notice-warning' : 'notice notice-info'

    return html`
      <div class="preview-region">
        ${
          description.hasConflicts
            ? html`
                <div class="notice notice-error" role="alert">
                  ${this.renderWarningIcon()}
                  <div class="notice-content">
                    <strong>${description.outcomeSummary}</strong>
                    ${
                      description.shownFiles.length > 0
                        ? html`
                            <ul class="conflict-file-list">
                              ${description.shownFiles.map(filePath => html`<li>${filePath}</li>`)}
                            </ul>
                          `
                        : nothing
                    }
                    ${description.remainingText ? html`<span class="conflict-more">${description.remainingText}</span>` : nothing}
                    ${description.conflictActionHint ? html`<span>${description.conflictActionHint}</span>` : nothing}
                  </div>
                </div>
              `
            : description.outcomeSummary
              ? html`
                  <div class=${outcomeNoticeClass}>
                    ${description.severity === 'warning' ? this.renderWarningIcon() : this.renderInfoIcon()}
                    <div class="notice-content">
                      <span>${description.outcomeSummary}</span>
                    </div>
                  </div>
                `
              : nothing
        }
        ${description.warnings.map(
          warning => html`
            <div class="notice notice-warning">
              ${this.renderWarningIcon()}
              <div class="notice-content">
                <span>${warning}</span>
              </div>
            </div>
          `,
        )}
      </div>
    `
  }

  override render() {
    const sourceRef = this.options?.sourceRef ?? ''
    const targetLabel = this.options?.targetLabel ?? ''
    const squash = Boolean(this.options?.squash)
    const requiresCheckout = Boolean(this.options?.requiresCheckout)
    const title = squash ? msg('Squash Merge Branch') : msg('Merge Branch')
    const confirmLabel = squash ? msg('Squash Merge') : msg('Merge')

    return html`
      <gn-modal ?open=${this.isOpen} .modalTitle=${title} @close=${this.handleModalClose}>
        <div class="body">
          ${
            this.options
              ? html`
                  <div class="branch-flow">
                    <span>${squash ? msg('Squash merge') : msg('Merge')}</span>
                    <span class="ref-chip" title=${sourceRef}>${sourceRef}</span>
                    <span class="arrow" aria-hidden="true">→</span>
                    <span>${msg('into')}</span>
                    <span class="ref-chip" title=${targetLabel}>${targetLabel}</span>
                  </div>
                `
              : nothing
          }
          ${
            requiresCheckout
              ? html`
                  <div class="notice notice-info">
                    ${this.renderInfoIcon()}
                    <div class="notice-content">
                      <span>${msg(str`"${targetLabel}" will be checked out before merging.`)}</span>
                    </div>
                  </div>
                `
              : nothing
          }
          ${
            squash
              ? html`
                  <div class="notice notice-info">
                    ${this.renderInfoIcon()}
                    <div class="notice-content">
                      <span>${msg('Changes will be consolidated and staged for a manual commit.')}</span>
                    </div>
                  </div>
                `
              : nothing
          }
          ${this.renderPreview()}
        </div>

        <div slot="footer" class="footer-actions">
          <button type="button" class="btn btn-secondary btn-cancel" @click=${this.handleCancel}>${msg('Cancel')}</button>
          <button type="button" class="btn btn-primary btn-confirm" @click=${this.handleConfirm}>${confirmLabel}</button>
        </div>
      </gn-modal>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-merge-confirm-dialog': GnMergeConfirmDialog
  }
}
