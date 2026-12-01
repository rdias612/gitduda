import { LitElement, html, css, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { localized, msg, str } from '@lit/localize';
import { sharedStyles } from '../../styles/shared-styles.ts';
import {
  getAppVersion,
  checkForUpdate,
  type UpdateCheckEvent,
} from '../../services/update.service.ts';

@localized()
@customElement('gn-about-dialog')
export class GnAboutDialog extends LitElement {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md, 16px);
        min-width: 360px;
        max-width: 440px;
      }

      .about-header {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }

      .app-name {
        margin: 0;
        font-size: var(--font-size-lg, 18px);
        font-weight: var(--font-weight-semibold, 600);
        color: var(--color-text-primary);
      }

      .app-description {
        margin: 0;
        font-size: var(--font-size-sm, 13px);
        line-height: 1.5;
        color: var(--color-text-secondary);
      }

      .version-section {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 12px;
        border-radius: var(--radius-md, 6px);
        background: var(--color-bg-secondary);
        border: 1px solid var(--color-border);
      }

      .version-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
      }

      .version-info {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
      }

      .version-text {
        font-size: var(--font-size-sm, 13px);
        color: var(--color-text-secondary);
      }

      .version-number {
        font-weight: 600;
        color: var(--color-text-primary);
      }

      .update-status {
        font-size: 12px;
        color: var(--color-text-secondary);
      }

      .update-status.available {
        color: var(--color-accent, var(--accent-color));
      }

      .error-text.update-error {
        font-size: 12px;
        color: var(--color-error, var(--error-color));
      }

      .check-update-btn {
        padding: 6px 12px;
        font-size: 12px;
        border-radius: var(--radius-sm, 4px);
        border: 1px solid var(--color-border);
        background: var(--color-bg-tertiary);
        color: var(--color-text-primary);
        cursor: pointer;
        white-space: nowrap;
      }

      .check-update-btn:hover:not(:disabled) {
        background: var(--color-bg-hover);
      }

      .check-update-btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
    `,
  ];

  @state() private appVersion = '';
  @state() private updateStatus: 'idle' | 'checking' | 'available' | 'up-to-date' | 'failed' =
    'idle';
  @state() private updateError: string | null = null;
  @state() private latestVersion = '';

  connectedCallback(): void {
    super.connectedCallback();
    void this.loadVersion();
  }

  private async loadVersion(): Promise<void> {
    this.appVersion = await getAppVersion();
  }

  private async handleCheckForUpdate(): Promise<void> {
    this.updateStatus = 'checking';
    this.updateError = null;
    const result = await checkForUpdate();
    if (result.success && result.data) {
      if (result.data.updateAvailable) {
        this.updateStatus = 'available';
        this.latestVersion = result.data.latestVersion ?? '';
        this.dispatchEvent(
          new CustomEvent<UpdateCheckEvent>('update-found', {
            detail: result.data,
            bubbles: true,
            composed: true,
          }),
        );
      } else {
        this.updateStatus = 'up-to-date';
      }
      return;
    }
    this.updateStatus = 'failed';
    this.updateError =
      result.error?.message ?? msg('Could not check for updates. Try again later.');
  }

  render() {
    return html`
      <div class="about-header">
        <h3 class="app-name">Gitduda</h3>
        <p class="app-description">
          ${msg('A fully-featured, open-source, cross-platform Git GUI client.')}
        </p>
      </div>

      <div class="version-section">
        <div class="version-row">
          <div class="version-info">
            <span class="version-text">
              ${msg('Version:')}
              <span class="version-number">${this.appVersion || msg('Loading...')}</span>
            </span>
            ${this.updateStatus === 'checking'
              ? html`<span class="update-status">${msg('Checking for updates...')}</span>`
              : this.updateStatus === 'available'
                ? html`<span class="update-status available"
                    >${msg(str`Update available: v${this.latestVersion}`)}</span
                  >`
                : this.updateStatus === 'up-to-date'
                  ? html`<span class="update-status">${msg("You're up to date!")}</span>`
                  : this.updateStatus === 'failed'
                    ? html`<span class="error-text update-error">${this.updateError}</span>`
                    : nothing}
          </div>
          <button
            class="check-update-btn"
            @click=${this.handleCheckForUpdate}
            ?disabled=${this.updateStatus === 'checking'}
          >
            ${this.updateStatus === 'checking' ? msg('Checking...') : msg('Check for Updates')}
          </button>
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-about-dialog': GnAboutDialog;
  }
}
