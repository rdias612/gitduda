/**
 * Checkout Dirty Tree Dialog Component
 * Asks the user what to do with uncommitted changes before switching branches.
 * Managed as a singleton by dialog.service.ts.
 */

import { localized, msg, str } from '@lit/localize'
import { css, html, LitElement } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import { buttonStyles, sharedStyles } from '../../styles/shared-styles.ts'
import './gn-modal.ts'
import type { GnModal } from './gn-modal.ts'

export type CheckoutDirtyAction = 'stash' | 'bring'

export interface CheckoutDirtyDialogResult {
  action: CheckoutDirtyAction
  remember: boolean
}

@localized()
@customElement('gn-checkout-dirty-dialog')
export class GnCheckoutDirtyDialog extends LitElement {
  static styles = [
    sharedStyles,
    buttonStyles,
    css`
      .dialog-body {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
        max-width: 460px;
      }

      .dialog-message {
        margin: 0;
        font-size: var(--font-size-sm);
        line-height: 1.5;
        color: var(--color-text-secondary);
        overflow-wrap: anywhere;
      }

      .remember-option {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        font-size: var(--font-size-sm);
        color: var(--color-text-primary);
        cursor: pointer;
        user-select: none;
      }

      .remember-option input[type='checkbox'] {
        margin: 0;
        cursor: pointer;
        accent-color: var(--color-primary);
      }
    `,
  ]

  @state() private targetBranch = ''
  @state() private remember = false

  private resolve: ((value: CheckoutDirtyDialogResult | null) => void) | null = null

  open(targetBranch: string): Promise<CheckoutDirtyDialogResult | null> {
    if (this.resolve) {
      const superseded = this.resolve
      this.resolve = null
      superseded(null)
    }

    this.targetBranch = targetBranch
    this.remember = false

    const modal = this.shadowRoot?.querySelector<GnModal>('gn-modal')
    if (modal) {
      modal.open = true
    }

    return new Promise<CheckoutDirtyDialogResult | null>(resolve => {
      this.resolve = resolve
    })
  }

  private handleChoice(action: CheckoutDirtyAction): void {
    if (!this.resolve) return
    const resolve = this.resolve
    this.resolve = null
    const result: CheckoutDirtyDialogResult = {
      action,
      remember: this.remember,
    }
    const modal = this.shadowRoot?.querySelector<GnModal>('gn-modal')
    if (modal) {
      modal.open = false
    }
    resolve(result)
  }

  private handleCancel(): void {
    if (!this.resolve) return
    const resolve = this.resolve
    this.resolve = null
    const modal = this.shadowRoot?.querySelector<GnModal>('gn-modal')
    if (modal) {
      modal.open = false
    }
    resolve(null)
  }

  private handleModalClose(): void {
    // Idempotent — no-op if resolve is already null (e.g., Cancel or action click already resolved)
    if (!this.resolve) return
    const resolve = this.resolve
    this.resolve = null
    resolve(null)
  }

  private handleRememberChange(e: Event): void {
    this.remember = (e.target as HTMLInputElement).checked
  }

  render() {
    return html`
      <gn-modal .modalTitle=${msg('Uncommitted Changes')} @close=${this.handleModalClose}>
        <div class="dialog-body">
          <p class="dialog-message">${msg(str`You have uncommitted changes in the working tree. What would you like to do before switching to "${this.targetBranch}"?`)}</p>
          <label class="remember-option">
            <input type="checkbox" .checked=${this.remember} @change=${this.handleRememberChange} />
            <span>${msg('Remember my choice (can be changed in Settings)')}</span>
          </label>
        </div>
        <button slot="footer" class="btn btn-secondary" data-action="cancel" @click=${this.handleCancel}>${msg('Cancel')}</button>
        <button slot="footer" class="btn btn-secondary" data-action="stash" @click=${() => this.handleChoice('stash')}>${msg('Stash')}</button>
        <button slot="footer" class="btn btn-primary" data-action="bring" @click=${() => this.handleChoice('bring')}>${msg('Bring changes')}</button>
      </gn-modal>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-checkout-dirty-dialog': GnCheckoutDirtyDialog
  }
}
