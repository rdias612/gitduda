/**
 * Confirm Dialog Component
 * Themed replacement for native confirm(), ask(), and message() — managed as a singleton by dialog.service.ts
 */

import { localized, msg } from '@lit/localize'
import { css, html, LitElement, nothing } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import { buttonStyles, sharedStyles } from '../../styles/shared-styles.ts'
import './gn-modal.ts'
import type { GnModal } from './gn-modal.ts'

export type ConfirmDialogMode = 'confirm' | 'ask' | 'message'
export type ConfirmDialogKind = 'info' | 'warning' | 'error'

export interface ConfirmDialogOptions {
  mode?: ConfirmDialogMode
  kind?: ConfirmDialogKind
  title?: string
  message: string
  okLabel?: string
  cancelLabel?: string
}

@customElement('gn-confirm-dialog')
@localized()
export class GnConfirmDialog extends LitElement {
  static styles = [
    sharedStyles,
    buttonStyles,
    css`
      .confirm-body {
        display: flex;
        align-items: flex-start;
        gap: var(--spacing-md);
        max-width: 480px;
      }

      .icon {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 32px;
        height: 32px;
        border-radius: var(--radius-full, 9999px);
        flex-shrink: 0;
      }

      .icon svg {
        width: 18px;
        height: 18px;
      }

      .icon-info {
        color: var(--color-info);
        background: var(--color-info-bg);
      }

      .icon-warning {
        color: var(--color-warning);
        background: var(--color-warning-bg);
      }

      .icon-error {
        color: var(--color-error);
        background: var(--color-error-bg);
      }

      .message {
        flex: 1;
        min-width: 0;
        margin: 0;
        font-size: var(--font-size-sm);
        line-height: var(--line-height-normal);
        color: var(--color-text-primary);
        white-space: pre-line;
        overflow-wrap: anywhere;
      }

      .footer-actions {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: var(--spacing-sm);
      }

      .btn-warning {
        border: 1px solid var(--color-warning);
        background: var(--color-warning-bg);
        color: var(--color-text-primary);
      }

      .btn-warning:hover:not(:disabled) {
        filter: brightness(0.9);
      }

      .btn-danger {
        border: 1px solid var(--color-error);
        background: var(--color-error-bg);
        color: var(--color-text-primary);
      }

      .btn-danger:hover:not(:disabled) {
        filter: brightness(0.9);
      }
    `,
  ]

  @state() private isOpen = false
  @state() private mode: ConfirmDialogMode = 'confirm'
  @state() private kind: ConfirmDialogKind = 'info'
  @state() private dialogTitle = ''
  @state() private message = ''
  @state() private okLabel?: string
  @state() private cancelLabel?: string

  private resolve: ((value: boolean) => void) | null = null

  disconnectedCallback(): void {
    super.disconnectedCallback()
    if (this.resolve) {
      const pending = this.resolve
      this.resolve = null
      pending(false)
    }
  }

  open(options: ConfirmDialogOptions): Promise<boolean> {
    if (this.resolve) {
      const superseded = this.resolve
      this.resolve = null
      superseded(false)
    }

    this.mode = options.mode ?? 'confirm'
    this.kind = options.kind ?? 'info'
    this.dialogTitle = options.title ?? ''
    this.message = options.message
    this.okLabel = options.okLabel
    this.cancelLabel = options.cancelLabel
    this.isOpen = true

    const modal = this.shadowRoot?.querySelector<GnModal>('gn-modal')
    if (modal) {
      if (modal.open) {
        modal.bringToFront()
      } else {
        modal.open = true
      }
    }

    return new Promise<boolean>(resolve => {
      this.resolve = resolve
      void this.updateComplete.then(() => {
        if (this.resolve !== resolve) return
        const selector = this.mode === 'message' || this.kind === 'info' ? '.btn-confirm' : '.btn-cancel'
        const target =
          this.shadowRoot?.querySelector<HTMLButtonElement>(selector) ?? this.shadowRoot?.querySelector<HTMLButtonElement>('.btn-confirm')
        target?.focus()
      })
    })
  }

  private getResolvedTitle(): string {
    if (this.dialogTitle) return this.dialogTitle
    if (this.mode === 'message') {
      if (this.kind === 'error') return msg('Error')
      if (this.kind === 'warning') return msg('Warning')
      return msg('Notice')
    }
    return msg('Confirm')
  }

  private getConfirmLabel(): string {
    if (this.okLabel) return this.okLabel
    return this.mode === 'ask' ? msg('Yes') : msg('OK')
  }

  private getCancelLabel(): string {
    if (this.cancelLabel) return this.cancelLabel
    return this.mode === 'ask' ? msg('No') : msg('Cancel')
  }

  private getConfirmButtonClass(): string {
    if (this.kind === 'error') return 'btn btn-danger btn-confirm'
    if (this.kind === 'warning') return 'btn btn-warning btn-confirm'
    return 'btn btn-primary btn-confirm'
  }

  private settle(confirmed: boolean): void {
    this.isOpen = false
    const modal = this.shadowRoot?.querySelector<GnModal>('gn-modal')
    if (modal) {
      modal.open = false
    }
    if (!this.resolve) return
    const resolve = this.resolve
    this.resolve = null
    resolve(confirmed)
  }

  private handleConfirm(): void {
    this.settle(true)
  }

  private handleCancel(): void {
    this.settle(false)
  }

  private handleModalClose(): void {
    this.isOpen = false
    // Idempotent — no-op if resolve is already null (e.g., button click already resolved)
    if (!this.resolve) return
    const resolve = this.resolve
    this.resolve = null
    resolve(this.mode === 'message')
  }

  private renderIcon() {
    if (this.kind === 'error') {
      return html`
        <span class="icon icon-error" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="15" y1="9" x2="9" y2="15"></line>
            <line x1="9" y1="9" x2="15" y2="15"></line>
          </svg>
        </span>
      `
    }

    if (this.kind === 'warning') {
      return html`
        <span class="icon icon-warning" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
            <line x1="12" y1="9" x2="12" y2="13"></line>
            <line x1="12" y1="17" x2="12.01" y2="17"></line>
          </svg>
        </span>
      `
    }

    return html`
      <span class="icon icon-info" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="12" y1="16" x2="12" y2="12"></line>
          <line x1="12" y1="8" x2="12.01" y2="8"></line>
        </svg>
      </span>
    `
  }

  render() {
    return html`
      <gn-modal ?open=${this.isOpen} .modalTitle=${this.getResolvedTitle()} @close=${this.handleModalClose}>
        <div class="confirm-body">
          ${this.renderIcon()}
          <p class="message">${this.message}</p>
        </div>
        <div slot="footer" class="footer-actions">
          ${
            this.mode !== 'message'
              ? html`<button class="btn btn-secondary btn-cancel" @click=${this.handleCancel}>${this.getCancelLabel()}</button>`
              : nothing
          }
          <button class=${this.getConfirmButtonClass()} @click=${this.handleConfirm}>${this.getConfirmLabel()}</button>
        </div>
      </gn-modal>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-confirm-dialog': GnConfirmDialog
  }
}
