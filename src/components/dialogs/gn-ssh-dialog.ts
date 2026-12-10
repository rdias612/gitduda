import { localized, msg, str } from '@lit/localize'
import { css, html, LitElement } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import { showConfirm } from '../../services/dialog.service.ts'
import * as gitService from '../../services/git.service.ts'
import type { SshConfig, SshKey, SshKeyUsage, SshTestResult } from '../../services/git.service.ts'
import { showToast } from '../../services/notification.service.ts'
import * as unifiedProfileService from '../../services/unified-profile.service.ts'
import { unifiedProfileStore } from '../../stores/unified-profile.store.ts'
import { animationStyles, sharedStyles } from '../../styles/shared-styles.ts'
import './gn-modal.ts'

type TabId = 'keys' | 'generate' | 'test'

/**
 * SSH Key Management Dialog
 * View, generate, and test SSH keys
 */
@localized()
@customElement('gn-ssh-dialog')
export class GnSshDialog extends LitElement {
  static styles = [
    sharedStyles,
    animationStyles,
    css`
      .content {
        padding: var(--spacing-md);
        min-width: 550px;
      }

      .tabs {
        display: flex;
        gap: var(--spacing-xs);
        margin-bottom: var(--spacing-md);
        border-bottom: 1px solid var(--color-border);
        padding-bottom: var(--spacing-xs);
      }

      .tab {
        padding: var(--spacing-xs) var(--spacing-md);
        border: none;
        background: none;
        color: var(--color-text-secondary);
        cursor: pointer;
        font-size: var(--font-size-sm);
        border-radius: var(--radius-sm) var(--radius-sm) 0 0;
        transition: all var(--transition-fast);
      }

      .tab:hover {
        color: var(--color-text-primary);
        background: var(--color-bg-hover);
      }

      .tab.active {
        color: var(--color-primary);
        background: var(--color-bg-tertiary);
        font-weight: var(--font-weight-medium);
      }

      /* Button styles */
      .btn {
        display: inline-flex;
        align-items: center;
        gap: var(--spacing-xs);
        padding: var(--spacing-sm) var(--spacing-md);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
        cursor: pointer;
        transition: all var(--transition-fast);
      }

      .btn:hover {
        background: var(--color-bg-hover);
      }

      .btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      .btn-primary {
        background: var(--color-primary);
        border-color: var(--color-primary);
        color: white;
      }

      .btn-primary:hover:not(:disabled) {
        background: var(--color-primary-hover);
      }

      .btn-secondary {
        background: var(--color-bg-tertiary);
        border-color: var(--color-border);
        color: var(--color-text-primary);
      }

      .btn-secondary:hover:not(:disabled) {
        background: var(--color-bg-hover);
      }

      .btn-sm {
        padding: 2px var(--spacing-sm);
        font-size: var(--font-size-xs);
      }

      .status-banner {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm);
        background: var(--color-bg-tertiary);
        border-radius: var(--radius-md);
        margin-bottom: var(--spacing-md);
        font-size: var(--font-size-sm);
      }

      .status-banner.error {
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      .status-banner.global-error-banner {
        justify-content: space-between;
      }

      .status-banner-content {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        min-width: 0;
      }

      .status-icon {
        width: 20px;
        height: 20px;
      }

      .status-icon.success {
        color: var(--color-success);
      }

      .key-list {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
        max-height: 350px;
        overflow-y: auto;
      }

      .key-item {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
        padding: var(--spacing-sm);
        background: var(--color-bg-tertiary);
        border-radius: var(--radius-md);
        border: 1px solid var(--color-border);
      }

      .key-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
      }

      .key-name {
        font-weight: var(--font-weight-medium);
        color: var(--color-text-primary);
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
      }

      .key-type {
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
        background: var(--color-bg-secondary);
        padding: 2px 6px;
        border-radius: var(--radius-sm);
      }

      .key-fingerprint {
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .key-comment {
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
      }

      .key-actions {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
      }

      .empty-state {
        text-align: center;
        padding: var(--spacing-xl);
        color: var(--color-text-muted);
      }

      .form-group {
        margin-bottom: var(--spacing-md);
      }

      .form-group label {
        display: block;
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-medium);
        margin-bottom: var(--spacing-xs);
        color: var(--color-text-secondary);
      }

      .form-group input,
      .form-group select {
        width: 100%;
        padding: var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-primary);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
      }

      .form-group input:focus,
      .form-group select:focus {
        outline: none;
        border-color: var(--color-primary);
      }

      .form-group .hint {
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
        margin-top: var(--spacing-xs);
      }

      .form-actions {
        display: flex;
        justify-content: flex-end;
        flex-wrap: wrap;
        gap: var(--spacing-sm);
        margin-top: var(--spacing-lg);
      }

      .test-result {
        padding: var(--spacing-md);
        background: var(--color-bg-tertiary);
        border-radius: var(--radius-md);
        border: 1px solid var(--color-border);
        margin-top: var(--spacing-md);
      }

      .test-result.success {
        border-color: var(--color-success);
        background: rgba(46, 160, 67, 0.1);
      }

      .test-result.error {
        border-color: var(--color-error);
        background: var(--color-error-bg);
      }

      .test-result-header {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        margin-bottom: var(--spacing-sm);
        font-weight: var(--font-weight-medium);
      }

      .test-result-header.success {
        color: var(--color-success);
      }

      .test-result-header.error {
        color: var(--color-error);
      }

      .test-result-message {
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        white-space: pre-wrap;
        word-break: break-all;
      }

      .public-key-display {
        margin-top: var(--spacing-sm);
        padding: var(--spacing-sm);
        background: var(--color-bg-primary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        white-space: pre-wrap;
        word-break: break-all;
        max-height: 100px;
        overflow-y: auto;
      }

      .quick-hosts {
        display: flex;
        gap: var(--spacing-xs);
        margin-bottom: var(--spacing-md);
      }

      .quick-host-btn {
        padding: var(--spacing-xs) var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-tertiary);
        color: var(--color-text-secondary);
        font-size: var(--font-size-xs);
        cursor: pointer;
        transition: all var(--transition-fast);
      }

      .quick-host-btn:hover {
        border-color: var(--color-primary);
        color: var(--color-primary);
      }

      .loading-indicator {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-lg);
        color: var(--color-text-muted);
      }

      .spinner {
        width: 18px;
        height: 18px;
        border: 2px solid var(--color-border);
        border-top-color: var(--color-primary);
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
      }

      .copy-success {
        color: var(--color-success);
        font-size: var(--font-size-xs);
        margin-left: var(--spacing-xs);
      }

      .btn-icon {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        padding: 0;
        border: none;
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--color-text-secondary);
        cursor: pointer;
        transition: all var(--transition-fast);
      }

      .btn-icon:hover {
        background: var(--color-bg-hover);
        color: var(--color-text-primary);
      }

      .btn-icon.danger:hover {
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      .btn-icon svg {
        width: 16px;
        height: 16px;
      }
    `,
  ]

  @property({ type: Boolean, reflect: true }) open = false
  @property({ type: Boolean }) backButton = false
  @property({ type: String }) initialTab: TabId = 'keys'
  @property({ type: String }) targetRepoPath: string | null = null

  @state() private activeTab: TabId = 'keys'
  @state() private loading = false
  @state() private config: SshConfig | null = null
  @state() private keys: SshKey[] = []
  @state() private globalError: string | null = null
  @state() private tabErrors: Partial<Record<TabId, string | null>> = {}

  // Generate form state
  @state() private generateKeyType = 'ed25519'
  @state() private generateEmail = ''
  @state() private generateFilename = ''
  @state() private generatePassphrase = ''
  @state() private generating = false
  @state() private generatedKey: SshKey | null = null

  // Test connection state
  @state() private testHost = ''
  @state() private testKeyPath = ''
  @state() private testing = false
  @state() private testResult: SshTestResult | null = null

  // Copy & agent state
  @state() private copiedKey: string | null = null
  @state() private addingKey: string | null = null

  private loadGeneration = 0
  private copyTimer: number | null = null

  private get error(): string | null {
    return this.globalError ?? this.tabErrors[this.activeTab] ?? null
  }

  private set error(value: string | null) {
    this.globalError = value
  }

  async connectedCallback(): Promise<void> {
    super.connectedCallback()
  }

  disconnectedCallback(): void {
    super.disconnectedCallback()
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer)
      this.copyTimer = null
    }
  }

  updated(changedProperties: Map<string, unknown>): void {
    if (changedProperties.has('open')) {
      if (this.open) {
        if (this.initialTab === 'keys' || this.initialTab === 'generate' || this.initialTab === 'test') {
          this.activeTab = this.initialTab
        }
        this.loadData()
      } else {
        this.loadGeneration++
        this.resetTransientState()
      }
    }
  }

  private setTabError(tab: TabId, message: string | null): void {
    this.tabErrors = {
      ...this.tabErrors,
      [tab]: message,
    }
  }

  private switchTab(tab: TabId): void {
    if (this.activeTab !== tab) {
      this.setTabError(this.activeTab, null)
      this.setTabError(tab, null)
    }
    this.activeTab = tab
  }

  private resetTransientState(): void {
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer)
      this.copyTimer = null
    }
    this.activeTab = 'keys'
    this.loading = false
    this.globalError = null
    this.tabErrors = {}
    this.generatedKey = null
    this.generateKeyType = 'ed25519'
    this.generateEmail = ''
    this.generateFilename = ''
    this.generatePassphrase = ''
    this.generating = false
    this.testHost = ''
    this.testKeyPath = ''
    this.testing = false
    this.testResult = null
    this.copiedKey = null
    this.addingKey = null
  }

  private async loadData(): Promise<void> {
    const gen = ++this.loadGeneration
    this.loading = true
    this.globalError = null

    try {
      const [configResult, keysResult] = await Promise.all([gitService.getSshConfig(), gitService.getSshKeys()])
      if (gen !== this.loadGeneration) return

      if (configResult.success && configResult.data) {
        this.config = configResult.data
      } else if (!configResult.success) {
        this.config = null
        this.globalError = configResult.error?.message || msg('Failed to load SSH configuration')
      }

      if (keysResult.success && keysResult.data) {
        this.keys = keysResult.data
      } else if (!keysResult.success) {
        this.keys = []
        if (!this.globalError) {
          this.globalError = keysResult.error?.message || msg('Failed to load SSH keys')
        }
      }
    } catch (e) {
      if (gen !== this.loadGeneration) return
      this.globalError = e instanceof Error ? e.message : msg('Failed to load SSH data')
    } finally {
      if (gen === this.loadGeneration) {
        this.loading = false
      }
    }
  }

  private handleClose = (e?: Event): void => {
    e?.stopPropagation()
    this.loadGeneration++
    this.resetTransientState()
    this.dispatchEvent(new CustomEvent('close'))
  }

  private async handleGenerateKey(): Promise<void> {
    if (!this.generateEmail) return

    this.generating = true
    this.setTabError('generate', null)

    try {
      const result = await gitService.generateSshKey(this.generateKeyType, this.generateEmail, this.generateFilename || undefined, this.generatePassphrase || undefined)

      if (result.success && result.data) {
        this.generatedKey = result.data
        await this.loadData() // Refresh key list
        unifiedProfileStore.getState().bumpSshCatalogRevision()
        this.dispatchEvent(
          new CustomEvent('ssh-keys-changed', {
            detail: {
              generatedKeyPath: result.data.path,
              targetRepoPath: this.targetRepoPath ?? undefined,
            },
            bubbles: true,
            composed: true,
          }),
        )
      } else {
        this.setTabError('generate', result.error?.message || msg('Failed to generate key'))
      }
    } catch (e) {
      this.setTabError('generate', e instanceof Error ? e.message : msg('Failed to generate key'))
    } finally {
      this.generating = false
    }
  }

  private async handleTestConnection(): Promise<void> {
    if (!this.testHost) return

    this.testing = true
    this.setTabError('test', null)
    this.testResult = null

    try {
      const result = await gitService.testSshConnection(this.testHost, {
        identityKeyPath: this.testKeyPath || undefined,
      })

      if (result.success && result.data) {
        this.testResult = result.data
      } else {
        this.setTabError('test', result.error?.message || msg('Failed to test connection'))
      }
    } catch (e) {
      this.setTabError('test', e instanceof Error ? e.message : msg('Failed to test connection'))
    } finally {
      this.testing = false
    }
  }

  private async handleCopyPublicKey(key: SshKey): Promise<void> {
    if (key.publicKey) {
      try {
        await navigator.clipboard.writeText(key.publicKey)
        if (this.copyTimer !== null) {
          window.clearTimeout(this.copyTimer)
        }
        this.copiedKey = key.name
        this.copyTimer = window.setTimeout(() => {
          this.copiedKey = null
          this.copyTimer = null
        }, 2000)
      } catch (e) {
        this.setTabError(this.activeTab, e instanceof Error ? e.message : msg('Failed to copy to clipboard'))
      }
    }
  }

  private async handleAddToAgent(key: SshKey): Promise<void> {
    if (this.addingKey) return
    this.addingKey = key.path
    this.setTabError(this.activeTab, null)

    try {
      const result = await gitService.addKeyToAgent(key.path)
      if (result.success) {
        showToast(msg(str`Loaded "${key.name}" into ssh-agent`), 'success')
      } else {
        this.setTabError(this.activeTab, result.error?.message || msg(str`Failed to load "${key.name}" into ssh-agent`))
      }
    } catch (e) {
      this.setTabError(this.activeTab, e instanceof Error ? e.message : msg(str`Failed to load "${key.name}" into ssh-agent`))
    } finally {
      this.addingKey = null
    }
  }

  private async handleDeleteKey(key: SshKey): Promise<void> {
    this.setTabError('keys', null)
    try {
      const usageResult = await gitService.getSshKeyUsage(key.name)
      const usage: SshKeyUsage = usageResult.data ?? { profiles: [], repositories: [] }
      const hasUsage = usage.profiles.length > 0 || usage.repositories.length > 0

      let confirmMessage = msg(
        str`Are you sure you want to delete the SSH key "${key.name}"?\n\nThis will delete both the private and public key files.`,
      )
      if (hasUsage) {
        const impactedSections: string[] = []
        if (usage.profiles.length > 0) {
          const profileList = usage.profiles.join('\n- ')
          impactedSections.push(msg(str`Profiles:\n- ${profileList}`))
        }
        if (usage.repositories.length > 0) {
          const repoList = usage.repositories.join('\n- ')
          impactedSections.push(msg(str`Repositories:\n- ${repoList}`))
        }
        const impactedList = impactedSections.join('\n\n')
        confirmMessage = msg(
          str`The SSH key "${key.name}" is currently referenced by:\n\n${impactedList}\n\nDeleting this key will automatically clear these SSH key references from the listed profiles and repository overrides while keeping the repositories themselves intact. Are you sure you want to delete both the private and public key files?`,
        )
      }

      const confirmed = await showConfirm(msg('Delete SSH Key'), confirmMessage, 'warning')
      if (!confirmed) return

      const result = await gitService.deleteSshKey(key.name, hasUsage)

      if (result.success) {
        showToast(msg(str`Deleted SSH key "${key.name}"`), 'success')
        if (this.testKeyPath === key.path) {
          this.testKeyPath = ''
        }
        await Promise.all([unifiedProfileService.loadUnifiedProfiles(), this.loadData()])
        unifiedProfileStore.getState().bumpSshCatalogRevision()
        this.dispatchEvent(
          new CustomEvent('ssh-keys-changed', {
            detail: { deletedKeyName: key.name },
            bubbles: true,
            composed: true,
          }),
        )
      } else {
        this.setTabError('keys', result.error?.message || msg('Failed to delete key'))
      }
    } catch (e) {
      this.setTabError('keys', e instanceof Error ? e.message : msg('Failed to delete key'))
    }
  }

  private setQuickHost(host: string): void {
    this.testHost = host
  }

  private handleTabKeyDown = (e: KeyboardEvent): void => {
    const tabIds: TabId[] = ['keys', 'generate', 'test']
    const currentIndex = tabIds.indexOf(this.activeTab)
    let nextIndex = -1

    if (e.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % tabIds.length
    } else if (e.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + tabIds.length) % tabIds.length
    } else if (e.key === 'Home') {
      nextIndex = 0
    } else if (e.key === 'End') {
      nextIndex = tabIds.length - 1
    }

    if (nextIndex === -1) return

    e.preventDefault()
    const nextTab = tabIds[nextIndex]
    this.switchTab(nextTab)
    this.updateComplete.then(() => {
      const btn = this.shadowRoot?.querySelector(`#ssh-tab-${nextTab}`) as HTMLElement | null
      btn?.focus()
    })
  }

  private renderKeysTab() {
    if (this.loading) {
      return html`
        <div class="loading-indicator" role="status" aria-live="polite">
          <div class="spinner"></div>
          <span>${msg('Loading SSH keys...')}</span>
        </div>
      `
    }

    if (this.keys.length === 0) {
      const sshDir = this.config?.sshDir || '~/.ssh'
      return html`
        <div class="empty-state">
          <p>${msg(str`No SSH keys found in ${sshDir}`)}</p>
          <p style="margin-top: var(--spacing-sm)">
            <button class="btn btn-primary" @click=${() => this.switchTab('generate')}>${msg('Generate New Key')}</button>
          </p>
        </div>
      `
    }

    return html`
      <div class="key-list">
        ${this.keys.map(
          key => html`
            <div class="key-item">
              <div class="key-header">
                <span class="key-name">
                  ${key.name}
                  <span class="key-type">${key.keyType}</span>
                </span>
                <div class="key-actions">
                  <button class="btn btn-secondary btn-sm" title=${msg('Add key to ssh-agent')} ?disabled=${this.addingKey !== null} @click=${() => this.handleAddToAgent(key)}>${this.addingKey === key.path ? msg('Adding...') : msg('Add to ssh-agent')}</button>
                  <button class="btn-icon" title=${msg('Copy public key')} aria-label=${msg(str`Copy public key for ${key.name}`)} @click=${() => this.handleCopyPublicKey(key)}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                    </svg>
                  </button>
                  ${this.copiedKey === key.name ? html`<span class="copy-success">${msg('Copied!')}</span>` : ''}
                  <button class="btn-icon danger" title=${msg('Delete key')} aria-label=${msg(str`Delete key ${key.name}`)} @click=${() => this.handleDeleteKey(key)}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <polyline points="3 6 5 6 21 6"></polyline>
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                    </svg>
                  </button>
                </div>
              </div>
              ${key.fingerprint ? html`<span class="key-fingerprint">${key.fingerprint}</span>` : ''} ${key.comment ? html`<span class="key-comment">${key.comment}</span>` : ''}
              ${key.publicKey ? html`<div class="public-key-display">${key.publicKey}</div>` : ''}
            </div>
          `,
        )}
      </div>
    `
  }

  private renderGenerateTab() {
    if (this.generatedKey) {
      return html`
        <div class="test-result success">
          <div class="test-result-header success">
            <svg class="status-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
              <polyline points="22 4 12 14.01 9 11.01"></polyline>
            </svg>
            ${msg('SSH Key Generated Successfully')}
          </div>
          <p style="margin-bottom: var(--spacing-sm)">${msg(str`Your new ${this.generatedKey.keyType} key has been created at:`)}</p>
          <code style="display: block; margin-bottom: var(--spacing-sm)"> ${this.generatedKey.path} </code>
          <p style="margin-bottom: var(--spacing-sm)">${msg('Public key:')}</p>
          <div class="public-key-display">${this.generatedKey.publicKey}</div>
          <div class="form-actions">
            <button class="btn btn-secondary" @click=${() => this.handleCopyPublicKey(this.generatedKey!)}>
              ${this.copiedKey === this.generatedKey.name ? msg('Copied!') : msg('Copy Public Key')}
            </button>
            <button class="btn btn-secondary" ?disabled=${this.addingKey !== null} @click=${() => this.handleAddToAgent(this.generatedKey!)}>
              ${this.addingKey === this.generatedKey.path ? msg('Adding...') : msg('Add to ssh-agent')}
            </button>
            <button
              class="btn btn-secondary"
              @click=${() => {
                this.testKeyPath = this.generatedKey!.path
                this.switchTab('test')
              }}
            >
              ${msg('Test Connection')}
            </button>
            <button
              class="btn btn-primary"
              @click=${() => {
                this.generatedKey = null
                this.generateEmail = ''
                this.generateFilename = ''
                this.generatePassphrase = ''
              }}
            >
              ${msg('Generate Another')}
            </button>
          </div>
        </div>
      `
    }

    return html`
      <div class="form-group">
        <label for="ssh-generate-key-type">${msg('Key Type')}</label>
        <select id="ssh-generate-key-type" .value=${this.generateKeyType} @change=${(e: Event) => (this.generateKeyType = (e.target as HTMLSelectElement).value)}>
          <option value="ed25519">${msg('Ed25519 (Recommended)')}</option>
          <option value="rsa">${msg('RSA (4096 bits)')}</option>
          <option value="ecdsa">ECDSA</option>
        </select>
        <div class="hint">${msg('Ed25519 is recommended for most users')}</div>
      </div>

      <div class="form-group">
        <label for="ssh-generate-email">${msg('Email')}</label>
        <input id="ssh-generate-email" type="email" placeholder="you@example.com" .value=${this.generateEmail} @input=${(e: Event) => (this.generateEmail = (e.target as HTMLInputElement).value)} />
        <div class="hint">${msg('Used as a comment to identify the key')}</div>
      </div>

      <div class="form-group">
        <label for="ssh-generate-filename">${msg('Filename (optional)')}</label>
        <input id="ssh-generate-filename" type="text" placeholder="id_ed25519" .value=${this.generateFilename} @input=${(e: Event) => (this.generateFilename = (e.target as HTMLInputElement).value)} />
        <div class="hint">${msg('Leave empty for default name based on key type')}</div>
      </div>

      <div class="form-group">
        <label for="ssh-generate-passphrase">${msg('Passphrase (optional)')}</label>
        <input id="ssh-generate-passphrase" type="password" placeholder=${msg('Leave empty for no passphrase')} .value=${this.generatePassphrase} @input=${(e: Event) => (this.generatePassphrase = (e.target as HTMLInputElement).value)} />
        <div class="hint">${msg('A passphrase adds extra security but requires entry on each use')}</div>
      </div>

      <div class="form-actions">
        <button class="btn btn-primary" ?disabled=${!this.generateEmail || this.generating} @click=${this.handleGenerateKey}>${this.generating ? msg('Generating...') : msg('Generate Key')}</button>
      </div>
    `
  }

  private renderTestTab() {
    const selectedTestKey = this.testKeyPath ? this.keys.find(k => k.path === this.testKeyPath) ?? null : null

    return html`
      <div class="quick-hosts">
        <button class="quick-host-btn" @click=${() => this.setQuickHost('github.com')}>GitHub</button>
        <button class="quick-host-btn" @click=${() => this.setQuickHost('gitlab.com')}>GitLab</button>
        <button class="quick-host-btn" @click=${() => this.setQuickHost('bitbucket.org')}>Bitbucket</button>
      </div>

      <div class="form-group">
        <label for="ssh-test-host">${msg('Host')}</label>
        <input id="ssh-test-host" type="text" placeholder="github.com" .value=${this.testHost} @input=${(e: Event) => (this.testHost = (e.target as HTMLInputElement).value)} @keydown=${(e: KeyboardEvent) => e.key === 'Enter' && this.handleTestConnection()} />
        <div class="hint">${msg('Enter a hostname to test SSH connection')}</div>
      </div>

      <div class="form-group">
        <label for="ssh-test-identity-key">${msg('Identity Key (optional)')}</label>
        <select
          id="ssh-test-identity-key"
          .value=${this.testKeyPath}
          @change=${(e: Event) => {
            this.testKeyPath = (e.target as HTMLSelectElement).value
          }}
        >
          <option value="" ?selected=${this.testKeyPath === ''}>${msg('Default (~/.ssh/config or ssh-agent)')}</option>
          ${this.keys.map(key => html`<option value=${key.path} ?selected=${this.testKeyPath === key.path}>${key.name} (${key.keyType})</option>`)}
        </select>
        <div class="hint">${msg('Optionally test authentication with a specific private key')}</div>
      </div>

      <div class="form-actions">
        <button class="btn btn-primary" ?disabled=${!this.testHost || this.testing} @click=${this.handleTestConnection}>${this.testing ? msg('Testing...') : msg('Test Connection')}</button>
      </div>

      ${
        this.testResult
          ? html`
              <div class="test-result ${this.testResult.success ? 'success' : 'error'}">
                <div class="test-result-header ${this.testResult.success ? 'success' : 'error'}">
                  ${
                    this.testResult.success
                      ? html`
                          <svg class="status-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
                            <polyline points="22 4 12 14.01 9 11.01"></polyline>
                          </svg>
                          ${this.testResult.username ? msg(str`Connection Successful (as ${this.testResult.username})`) : msg('Connection Successful')}
                        `
                      : html`
                          <svg class="status-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <circle cx="12" cy="12" r="10"></circle>
                            <line x1="15" y1="9" x2="9" y2="15"></line>
                            <line x1="9" y1="9" x2="15" y2="15"></line>
                          </svg>
                          ${msg('Connection Failed')}
                        `
                  }
                </div>
                <div class="test-result-message">${this.testResult.message}</div>
                ${
                  !this.testResult.success && selectedTestKey
                    ? html`
                        <div class="form-actions" style="margin-top: var(--spacing-sm); justify-content: flex-start;">
                          <button class="btn btn-secondary btn-sm" ?disabled=${this.addingKey !== null} @click=${() => this.handleAddToAgent(selectedTestKey)}>
                            ${this.addingKey === selectedTestKey.path ? msg('Adding...') : msg('Add to ssh-agent')}
                          </button>
                          ${
                            selectedTestKey.publicKey
                              ? html`
                                  <button class="btn btn-secondary btn-sm" @click=${() => this.handleCopyPublicKey(selectedTestKey)}>
                                    ${this.copiedKey === selectedTestKey.name ? msg('Copied!') : msg('Copy Public Key')}
                                  </button>
                                `
                              : ''
                          }
                        </div>
                      `
                    : ''
                }
              </div>
            `
          : ''
      }
    `
  }

  render() {
    const tabs: Array<{ id: TabId; label: string }> = [
      { id: 'keys', label: msg('SSH Keys') },
      { id: 'generate', label: msg('Generate Key') },
      { id: 'test', label: msg('Test Connection') },
    ]
    const activeTabError = this.tabErrors[this.activeTab]

    return html`
      <gn-modal modalTitle=${msg('SSH Key Management')} ?open=${this.open} ?backButton=${this.backButton} @close=${this.handleClose}>
        <div class="content">
          ${
            this.config && !this.config.sshAvailable
              ? html`
                  <div class="status-banner error">
                    <svg class="status-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <circle cx="12" cy="12" r="10"></circle>
                      <line x1="12" y1="8" x2="12" y2="12"></line>
                      <line x1="12" y1="16" x2="12.01" y2="16"></line>
                    </svg>
                    ${msg('SSH is not available on this system')}
                  </div>
                `
              : this.config
                ? html`
                    <div class="status-banner">
                      <svg class="status-icon success" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
                        <polyline points="22 4 12 14.01 9 11.01"></polyline>
                      </svg>
                      <span>${this.config.sshVersion || msg('SSH available')}</span>
                    </div>
                  `
                : ''
          }
          ${
            this.globalError
              ? html`
                  <div class="status-banner error global-error-banner" role="alert">
                    <div class="status-banner-content">
                      <svg class="status-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <circle cx="12" cy="12" r="10"></circle>
                        <line x1="15" y1="9" x2="9" y2="15"></line>
                        <line x1="9" y1="9" x2="15" y2="15"></line>
                      </svg>
                      <span>${this.globalError}</span>
                    </div>
                    <button class="btn btn-sm" @click=${() => this.loadData()}>${msg('Retry')}</button>
                  </div>
                `
              : ''
          }

          <div class="tabs" role="tablist" aria-label=${msg('SSH Key Management')} @keydown=${this.handleTabKeyDown}>
            ${tabs.map(
              tab => html`
                <button
                  id="ssh-tab-${tab.id}"
                  class="tab ${this.activeTab === tab.id ? 'active' : ''}"
                  role="tab"
                  aria-selected=${this.activeTab === tab.id ? 'true' : 'false'}
                  aria-controls="ssh-tabpanel-${tab.id}"
                  tabindex=${this.activeTab === tab.id ? '0' : '-1'}
                  @click=${() => this.switchTab(tab.id)}
                >
                  ${tab.label}
                </button>
              `,
            )}
          </div>

          <div id="ssh-tabpanel-${this.activeTab}" role="tabpanel" aria-labelledby="ssh-tab-${this.activeTab}">
            ${
              activeTabError
                ? html`
                    <div class="status-banner error tab-error-banner" role="alert">
                      <div class="status-banner-content">
                        <svg class="status-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <circle cx="12" cy="12" r="10"></circle>
                          <line x1="15" y1="9" x2="9" y2="15"></line>
                          <line x1="9" y1="9" x2="15" y2="15"></line>
                        </svg>
                        <span>${activeTabError}</span>
                      </div>
                    </div>
                  `
                : ''
            }
            ${this.activeTab === 'keys' ? this.renderKeysTab() : this.activeTab === 'generate' ? this.renderGenerateTab() : this.renderTestTab()}
          </div>
        </div>
      </gn-modal>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-ssh-dialog': GnSshDialog
  }
}
