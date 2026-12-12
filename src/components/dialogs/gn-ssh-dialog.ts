import { localized, msg, str } from '@lit/localize'
import { css, html, LitElement } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import * as credentialService from '../../services/credential.service.ts'
import { showConfirm } from '../../services/dialog.service.ts'
import * as gitService from '../../services/git.service.ts'
import type { GitHubSshKey, SshConfig, SshKey, SshKeyUsage, SshTestResult } from '../../services/git.service.ts'
import { showToast } from '../../services/notification.service.ts'
import * as oauthService from '../../services/oauth.service.ts'
import * as unifiedProfileService from '../../services/unified-profile.service.ts'
import { getAccountsByType, unifiedProfileStore } from '../../stores/unified-profile.store.ts'
import { animationStyles, sharedStyles } from '../../styles/shared-styles.ts'
import type { OAuthFlowSource, OAuthFlowState, OAuthTokenResponse } from '../../types/oauth.types.ts'
import type { IntegrationAccount } from '../../types/unified-profile.types.ts'
import { extractAgentFingerprints, matchKeyInGitHub } from '../../utils/ssh-key-matching.ts'
import './gn-modal.ts'

type TabId = 'keys' | 'generate' | 'test'

/** Host every GitHub REST call in this dialog targets (network-gated). */
const GITHUB_API_HOST = 'https://api.github.com'

/**
 * Marker of the backend's mapped `401`/`403` error for the SSH key endpoints
 * (`map_github_ssh_key_http_error` in `src-tauri/src/commands/github.rs`):
 * it means the account token lacks `write:public_key`, not that the request
 * itself failed — so it surfaces as "permission pending", never as a global
 * error banner.
 */
const GITHUB_SSH_PERMISSION_ERROR = 'GitHub permission error'

/** Per-account state of the GitHub SSH key lookup (`GET /user/keys`). */
type GithubAccountKeyState = 'checking' | 'ok' | 'permission-pending' | 'disconnected' | 'error'

interface GithubAccountKeys {
  accountId: string
  accountName: string
  login: string | null
  /** True when the account holds an OAuth bundle (reauthorization is possible). */
  isOAuth: boolean
  state: GithubAccountKeyState
  keys: GitHubSshKey[] | null
  errorMessage?: string | null
}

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

      .key-badges {
        display: flex;
        flex-wrap: wrap;
        gap: var(--spacing-xs);
      }

      .key-badge {
        display: inline-flex;
        align-items: center;
        font-size: var(--font-size-xs);
        padding: 2px 6px;
        border-radius: var(--radius-sm);
        border: 1px solid var(--color-border);
        background: var(--color-bg-secondary);
        color: var(--color-text-secondary);
      }

      .key-badge.success {
        color: var(--color-success);
        border-color: var(--color-success);
      }

      .key-badge.warning {
        color: var(--color-warning);
        border-color: var(--color-warning);
      }

      .key-badge.muted {
        color: var(--color-text-muted);
      }

      .key-paths {
        display: flex;
        flex-direction: column;
        gap: 2px;
      }

      .key-path {
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
      }

      .key-path code {
        font-family: var(--font-family-mono);
        color: var(--color-text-secondary);
        word-break: break-all;
      }

      .github-add-panel {
        margin-top: var(--spacing-sm);
        padding: var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
      }

      .github-add-panel .form-group {
        margin-bottom: var(--spacing-sm);
      }

      .github-add-panel .form-actions {
        margin-top: var(--spacing-sm);
      }

      .inline-message {
        padding: var(--spacing-xs) var(--spacing-sm);
        border-radius: var(--radius-md);
        font-size: var(--font-size-xs);
        margin-top: var(--spacing-xs);
      }

      .inline-message.info {
        background: var(--color-bg-tertiary);
        color: var(--color-text-secondary);
      }

      .inline-message.warning {
        background: var(--color-warning-bg);
        color: var(--color-warning);
      }

      .inline-message.error {
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      .ssh-oauth-inline {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .passphrase-warning {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        font-size: var(--font-size-xs);
        color: var(--color-warning);
        margin-top: var(--spacing-xs);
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

  // ssh-agent badge state (`ssh-add -l` output lines)
  @state() private agentKeys: string[] = []
  @state() private agentKeysFailed = false

  // Per-account GitHub SSH key status (empty while offline / no accounts)
  @state() private githubAccounts: GithubAccountKeys[] = []
  @state() private githubLookupBlocked = false

  // Inline "Add to GitHub" panel
  @state() private addGitHubKeyPath: string | null = null
  @state() private addGitHubAccountId: string | null = null
  @state() private addGitHubTitle = ''
  @state() private addGitHubSubmitting = false
  @state() private addGitHubError: string | null = null

  // OAuth reauthorization started by this dialog (source: 'ssh-dialog')
  @state() private sshOauthState: OAuthFlowState | null = null
  private sshReauthTarget: { accountId: string; knownUserId: number | null } | null = null
  private oauthUnsubscribe?: () => void
  private boundSshOAuthComplete = this.handleSshOAuthComplete.bind(this)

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

    // Only GitHub OAuth flows started by THIS dialog (source: 'ssh-dialog')
    // are ours; sign-ins started elsewhere must not move this UI.
    this.oauthUnsubscribe = oauthService.onOAuthStateChange(state => {
      if (state.source !== 'ssh-dialog' || state.provider !== 'github') return
      this.sshOauthState = state
      if (state.status === 'error') {
        this.sshReauthTarget = null
        this.addGitHubError = state.error ?? msg('GitHub sign-in failed')
      }
    })
    window.addEventListener('oauth-complete', this.boundSshOAuthComplete as unknown as EventListener)
  }

  disconnectedCallback(): void {
    super.disconnectedCallback()
    this.oauthUnsubscribe?.()
    window.removeEventListener('oauth-complete', this.boundSshOAuthComplete as unknown as EventListener)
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
          if (this.initialTab === 'generate') this.prefillGenerateComment()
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
    if (tab === 'generate') this.prefillGenerateComment()
  }

  /**
   * Pre-fill the optional key comment with the active profile's email — but
   * only while the field is empty, so a cleared/edited value is never
   * stomped on re-entry.
   */
  private prefillGenerateComment(): void {
    if (this.generateEmail) return
    const email = unifiedProfileStore.getState().activeProfile?.gitEmail
    if (email) this.generateEmail = email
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
    this.agentKeys = []
    this.agentKeysFailed = false
    this.githubAccounts = []
    this.githubLookupBlocked = false
    this.addGitHubKeyPath = null
    this.addGitHubAccountId = null
    this.addGitHubTitle = ''
    this.addGitHubSubmitting = false
    this.addGitHubError = null
    this.sshOauthState = null
    // `sshReauthTarget` deliberately survives a close: a reauthorization the
    // user completes in the browser after closing this dialog must still have
    // its token stored by `handleSshOAuthComplete`.
  }

  private async loadData(): Promise<void> {
    const gen = ++this.loadGeneration
    this.loading = true
    this.globalError = null

    try {
      // The agent listing is a badge input, not a load gate: a failure marks
      // the agent as unavailable without breaking the dialog.
      const [configResult, keysResult] = await Promise.all([gitService.getSshConfig(), gitService.getSshKeys(), this.reloadAgentKeys()])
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

      // GitHub status is advisory: fire-and-forget so the modal opens fully
      // usable offline, without accounts, or while the lookup is in flight.
      void this.refreshGithubKeyStatus()
    } catch (e) {
      if (gen !== this.loadGeneration) return
      this.globalError = e instanceof Error ? e.message : msg('Failed to load SSH data')
    } finally {
      if (gen === this.loadGeneration) {
        this.loading = false
      }
    }
  }

  /** Refresh the `ssh-add -l` lines backing the ssh-agent badge. */
  private async reloadAgentKeys(): Promise<void> {
    const gen = this.loadGeneration
    try {
      const result = await gitService.listAgentKeys()
      if (gen !== this.loadGeneration) return
      if (result.success && result.data) {
        this.agentKeys = result.data
        this.agentKeysFailed = false
      } else {
        this.agentKeys = []
        this.agentKeysFailed = true
      }
    } catch {
      if (gen !== this.loadGeneration) return
      this.agentKeys = []
      this.agentKeysFailed = true
    }
  }

  /**
   * Query `GET /user/keys` for every eligible GitHub account (OAuth or PAT —
   * GitHub App installations hold user-agnostic installation tokens and are
   * not supported for user SSH keys) without blocking the dialog. Offline /
   * allowlist refusals omit the badges entirely, and per-account permission
   * failures surface as a neutral "permission pending" state instead of a
   * global error banner.
   */
  private async refreshGithubKeyStatus(): Promise<void> {
    const gen = this.loadGeneration
    const blocked = await gitService.checkOutboundHostAllowed(GITHUB_API_HOST)
    if (gen !== this.loadGeneration) return
    this.githubLookupBlocked = blocked !== null
    if (blocked) {
      this.githubAccounts = []
      return
    }

    const accounts = getAccountsByType('github').filter(account => !account.id.startsWith('github-app-'))
    if (accounts.length === 0) {
      this.githubAccounts = []
      return
    }

    const bundles = await Promise.all(accounts.map(account => credentialService.getAccountOAuthToken('github', account.id)))
    if (gen !== this.loadGeneration) return
    this.githubAccounts = accounts.map((account, index) => ({
      accountId: account.id,
      accountName: account.name,
      login: account.cachedUser?.username ?? null,
      isOAuth: bundles[index] !== null,
      state: 'checking',
      keys: null,
    }))

    await Promise.all(accounts.map(account => this.queryGithubAccountKeys(account, gen)))
  }

  /** Token + `GET /user/keys` for one account, mapped onto its badge state. */
  private async queryGithubAccountKeys(account: IntegrationAccount, gen: number): Promise<void> {
    const token = await credentialService.getFreshTokenForAccount(account)
    if (gen !== this.loadGeneration) return
    if (!token) {
      // No usable token — mark the account disconnected without any network call.
      this.updateGithubAccount(account.id, { state: 'disconnected', keys: null, errorMessage: null })
      return
    }
    const result = await gitService.listGitHubSshKeys(token)
    if (gen !== this.loadGeneration) return
    if (result.success && result.data) {
      this.updateGithubAccount(account.id, { state: 'ok', keys: result.data, errorMessage: null })
    } else if ((result.error?.message ?? '').includes(GITHUB_SSH_PERMISSION_ERROR)) {
      this.updateGithubAccount(account.id, { state: 'permission-pending', keys: null, errorMessage: null })
    } else {
      this.updateGithubAccount(account.id, {
        state: 'error',
        keys: null,
        errorMessage: result.error?.message || null,
      })
    }
  }

  /** Re-query one account's keys (e.g. after reauthorization or registration). */
  private async refetchGithubAccountKeys(accountId: string): Promise<void> {
    const account = getAccountsByType('github').find(a => a.id === accountId)
    if (!account || account.id.startsWith('github-app-')) return
    this.updateGithubAccount(accountId, { state: 'checking', errorMessage: null })
    await this.queryGithubAccountKeys(account, this.loadGeneration)
  }

  private updateGithubAccount(accountId: string, patch: Partial<GithubAccountKeys>): void {
    this.githubAccounts = this.githubAccounts.map(status => (status.accountId === accountId ? { ...status, ...patch } : status))
  }

  private get agentFingerprints(): string[] {
    return extractAgentFingerprints(this.agentKeys)
  }

  /** True when the GitHub integration is usable at all (online + accounts). */
  private get canUseGitHub(): boolean {
    return !this.githubLookupBlocked && this.githubAccounts.length > 0
  }

  private get sshOauthPending(): boolean {
    return this.sshOauthState?.status === 'pending' || this.sshOauthState?.status === 'exchanging'
  }

  private handleClose = (e?: Event): void => {
    e?.stopPropagation()
    this.loadGeneration++
    this.resetTransientState()
    this.dispatchEvent(new CustomEvent('close'))
  }

  private async handleGenerateKey(): Promise<void> {
    this.generating = true
    this.setTabError('generate', null)

    try {
      // The comment is optional: an empty field generates a key with no comment.
      const result = await gitService.generateSshKey(this.generateKeyType, this.generateEmail || undefined, this.generateFilename || undefined, this.generatePassphrase || undefined)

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
        // Refresh the agent listing so the badge flips to "loaded" immediately.
        void this.reloadAgentKeys()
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

      const githubNote = msg('Only the local files are removed — the key is not deleted from GitHub or unloaded from the ssh-agent.')
      let confirmMessage = msg(str`Are you sure you want to delete the SSH key "${key.name}"?\n\nThis will delete both the private and public key files.\n\n${githubNote}`)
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
          str`The SSH key "${key.name}" is currently referenced by:\n\n${impactedList}\n\nDeleting this key will automatically clear these SSH key references from the listed profiles and repository overrides while keeping the repositories themselves intact. Are you sure you want to delete both the private and public key files?\n\n${githubNote}`,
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

  // ========================================================================
  // "Add to GitHub" — register a PUBLIC key (`.pub` content only) on one
  // connected GitHub account per action. The private key is never read,
  // displayed or transmitted by this flow.
  // ========================================================================

  /** `<key.name> (<hostname>)` from a `user@host` comment, else `<key.name> (Gitduda)`. */
  private githubTitleSuffix(key: SshKey): string {
    const match = /^[\w.-]+@([A-Za-z0-9][A-Za-z0-9-]*)$/.exec(key.comment ?? '')
    return match ? match[1] : 'Gitduda'
  }

  private handleOpenAddToGitHub(key: SshKey): void {
    if (this.addGitHubSubmitting || this.sshOauthPending) return
    if (this.addGitHubKeyPath === key.path) {
      this.addGitHubKeyPath = null
      return
    }
    const accounts = this.githubAccounts
    const preferred = accounts.find(status => status.state === 'ok') ?? accounts[0]
    this.addGitHubKeyPath = key.path
    this.addGitHubAccountId = preferred?.accountId ?? null
    this.addGitHubTitle = `${key.name} (${this.githubTitleSuffix(key)})`
    this.addGitHubError = null
  }

  private async handleAddToGitHubSubmit(key: SshKey): Promise<void> {
    const status = this.githubAccounts.find(s => s.accountId === this.addGitHubAccountId)
    if (!status || !key.publicKey) return
    const title = this.addGitHubTitle.trim()
    if (!title) return
    const integration = getAccountsByType('github').find(a => a.id === status.accountId)
    if (!integration) return

    this.addGitHubSubmitting = true
    this.addGitHubError = null
    try {
      const token = await credentialService.getFreshTokenForAccount(integration)
      if (!token) {
        this.updateGithubAccount(status.accountId, { state: 'disconnected', keys: null })
        this.addGitHubError = msg('This account is disconnected — its token is missing. Reauthorize it (or re-add its token) and try again.')
        return
      }
      // Re-check duplicates against the freshest list we have before sending.
      if (status.keys && matchKeyInGitHub(key.publicKey, status.keys)) {
        this.addGitHubError = msg('This key is already registered on the selected account.')
        return
      }
      const result = await gitService.createGitHubSshKey(title, key.publicKey, token)
      if (result.success && result.data) {
        showToast(msg(str`Registered "${key.name}" on GitHub`), 'success')
        this.addGitHubKeyPath = null
        await this.refetchGithubAccountKeys(status.accountId)
      } else {
        this.addGitHubError = result.error?.message ?? msg('Failed to register the key on GitHub')
        // A 401/403 from the write endpoint means the token lacks
        // `write:public_key`: flip the account to "permission pending" so the
        // panel offers the reauthorization / PAT guidance.
        if ((result.error?.message ?? '').includes(GITHUB_SSH_PERMISSION_ERROR)) {
          this.updateGithubAccount(status.accountId, { state: 'permission-pending' })
        }
      }
    } catch (e) {
      this.addGitHubError = e instanceof Error ? e.message : msg('Failed to register the key on GitHub')
    } finally {
      this.addGitHubSubmitting = false
    }
  }

  /**
   * Inline `write:public_key` reauthorization for the selected account. An
   * existing `workflow` grant is preserved by re-requesting it, and the flow is
   * tagged `source: 'ssh-dialog'` so the GitHub dialog ignores it entirely.
   */
  private async handleReauthorizeForSshKeys(): Promise<void> {
    const status = this.githubAccounts.find(s => s.accountId === this.addGitHubAccountId)
    if (!status || this.sshOauthPending) return
    const clientId = oauthService.getClientId('github')
    if (!clientId) {
      this.addGitHubError = msg('GitHub OAuth is not configured, so this app cannot request SSH key access. Update the token manually with "write:public_key".')
      return
    }
    const integration = getAccountsByType('github').find(a => a.id === status.accountId)
    if (!integration) return

    this.addGitHubError = null
    let preserveWorkflowAccess = false
    let knownUserId: number | null = null
    const token = await credentialService.getFreshTokenForAccount(integration)
    if (token) {
      // Preserve an existing workflow grant so reauthorizing for SSH keys
      // never silently drops it (GitHub returns the union of granted scopes).
      const connection = await gitService.checkGitHubConnectionWithToken(token)
      if (connection.success && connection.data?.connected) {
        preserveWorkflowAccess = connection.data.scopes.includes('workflow')
        knownUserId = connection.data.user?.id ?? null
      }
    }
    this.sshReauthTarget = { accountId: status.accountId, knownUserId }
    await oauthService.startOAuth('github', clientId, undefined, preserveWorkflowAccess, true, 'ssh-dialog')
  }

  private handleCancelSshOauth(): void {
    oauthService.cancelOAuth('github')
    this.sshReauthTarget = null
    this.sshOauthState = null
    this.addGitHubError = null
  }

  private async handleSshOAuthComplete(event: CustomEvent<{ provider: string; tokens: OAuthTokenResponse; source?: OAuthFlowSource }>): Promise<void> {
    // Completions of flows started by another surface are not ours.
    if (event.detail.source !== 'ssh-dialog' || event.detail.provider !== 'github') return
    const target = this.sshReauthTarget
    if (!target) return
    this.sshReauthTarget = null

    const { tokens } = event.detail
    try {
      const verify = await gitService.checkGitHubConnectionWithToken(tokens.accessToken)
      if (!verify.success || !verify.data?.connected) {
        this.sshOauthState = { status: 'idle' }
        this.addGitHubError = verify.error?.message ?? msg('Failed to verify the reauthorized GitHub account.')
        return
      }
      const grantedScopes = tokens.scope?.split(/[,\s]+/) ?? verify.data.scopes
      if (!grantedScopes.includes('write:public_key')) {
        this.sshOauthState = { status: 'idle' }
        this.addGitHubError = msg('GitHub did not grant SSH key access. Sign in again and approve the SSH key permission.')
        return
      }
      if (target.knownUserId !== null && verify.data.user?.id !== target.knownUserId) {
        this.sshOauthState = { status: 'idle' }
        this.addGitHubError = msg('You signed in with a different GitHub account. Sign in again with the account you are reauthorizing.')
        return
      }

      await credentialService.storeAccountOAuthToken('github', target.accountId, tokens.accessToken, tokens.refreshToken, tokens.expiresIn)
      if (verify.data.user) {
        await unifiedProfileService.updateGlobalAccountCachedUser(target.accountId, {
          username: verify.data.user.login,
          displayName: verify.data.user.name ?? null,
          email: verify.data.user.email ?? null,
          avatarUrl: verify.data.user.avatarUrl ?? null,
        })
        unifiedProfileStore.getState().setAccountConnectionStatus(target.accountId, 'connected')
      }
      showToast(msg('GitHub account reauthorized for SSH keys'), 'success')
      this.sshOauthState = { status: 'idle' }
      this.addGitHubError = null
      await this.refetchGithubAccountKeys(target.accountId)
    } catch (e) {
      this.sshOauthState = { status: 'idle' }
      this.addGitHubError = e instanceof Error ? e.message : msg('Failed to reauthorize the GitHub account.')
    }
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

  private isKeyLoadedInAgent(key: SshKey): boolean {
    return Boolean(this.config?.sshAgentAvailable && !this.agentKeysFailed && key.fingerprint !== null && this.agentFingerprints.includes(key.fingerprint))
  }

  private isKeyRegisteredOnAllGitHubAccounts(key: SshKey): boolean {
    return this.githubAccounts.length > 0 && this.githubAccounts.every(status => status.state === 'ok' && Boolean(status.keys && matchKeyInGitHub(key.publicKey, status.keys)))
  }

  /** ssh-agent badge: unavailable wins over loaded/not-loaded. */
  private renderAgentBadge(key: SshKey) {
    if (!this.config?.sshAgentAvailable || this.agentKeysFailed) {
      return html`<span class="key-badge muted">${msg('Agent unavailable')}</span>`
    }
    return this.isKeyLoadedInAgent(key) ? html`<span class="key-badge success">${msg('Loaded in ssh-agent')}</span>` : html`<span class="key-badge">${msg('Not loaded')}</span>`
  }

  /**
   * GitHub badge per connected account. Omitted entirely while offline or
   * without accounts; otherwise "registered on @login", "not registered", or
   * "permission pending" when every eligible account lacks the scope.
   */
  private renderGithubBadge(key: SshKey) {
    if (this.githubLookupBlocked || this.githubAccounts.length === 0) return ''
    const registered = this.githubAccounts.filter(status => status.state === 'ok' && status.keys && matchKeyInGitHub(key.publicKey, status.keys))
    if (registered.length > 0) {
      return registered.map(status => html`<span class="key-badge success">${msg(str`GitHub: @${status.login ?? status.accountName}`)}</span>`)
    }
    if (this.githubAccounts.some(status => status.state === 'ok')) {
      return html`<span class="key-badge">${msg('Not registered')}</span>`
    }
    if (this.githubAccounts.some(status => status.state === 'permission-pending')) {
      return html`<span class="key-badge warning">${msg('Permission pending')}</span>`
    }
    return ''
  }

  private renderAddToGitHubPanel(key: SshKey) {
    const selected = this.githubAccounts.find(status => status.accountId === this.addGitHubAccountId) ?? null
    const duplicate = selected?.keys ? matchKeyInGitHub(key.publicKey, selected.keys) : null
    const publicKeyAvailable = Boolean(key.publicKey)
    const submitDisabled = !selected || selected.state !== 'ok' || duplicate !== null || !publicKeyAvailable || !this.addGitHubTitle.trim() || this.addGitHubSubmitting || this.sshOauthPending
    const needsReauthorize = selected !== null && (selected.state === 'permission-pending' || selected.state === 'disconnected') && selected.isOAuth

    return html`
      <div class="github-add-panel">
        <div class="form-group">
          <label for="ssh-github-account">${msg('GitHub account')}</label>
          <select
            id="ssh-github-account"
            .value=${this.addGitHubAccountId ?? ''}
            ?disabled=${this.sshOauthPending}
            @change=${(e: Event) => {
              this.addGitHubAccountId = (e.target as HTMLSelectElement).value || null
              this.addGitHubError = null
            }}
          >
            ${this.githubAccounts.map(status => html`<option value=${status.accountId} ?selected=${this.addGitHubAccountId === status.accountId}>${status.accountName}</option>`)}
          </select>
          <div class="hint">${msg('One account per registration — the key is sent only to the selected account')}</div>
        </div>

        <div class="form-group">
          <label for="ssh-github-title">${msg('Title on GitHub')}</label>
          <input id="ssh-github-title" type="text" .value=${this.addGitHubTitle} ?disabled=${this.sshOauthPending} @input=${(e: Event) => (this.addGitHubTitle = (e.target as HTMLInputElement).value)} />
          <div class="hint">${msg('Shown next to the key on github.com — editable before sending')}</div>
        </div>

        ${!publicKeyAvailable ? html`<div class="inline-message warning">${msg('The public key file could not be read, so it cannot be registered on GitHub.')}</div>` : ''}
        ${selected?.state === 'ok' ? (duplicate ? html`<div class="inline-message info">${msg('Already registered on this account.')}</div>` : html`<div class="inline-message info">${msg('Not registered on this account yet.')}</div>`) : ''}
        ${
          selected?.state === 'permission-pending'
            ? html`<div class="inline-message warning">
                ${
                  selected.isOAuth
                    ? msg('This account cannot manage SSH keys yet. Reauthorize it with the SSH key permission to continue.')
                    : msg(`This Personal Access Token cannot manage SSH keys. Edit it on github.com to include "Git SSH keys: Read and write" (fine-grained) or "write:public_key" (classic), then update the token in the GitHub account settings.`)
                }
              </div>`
            : ''
        }
        ${
          selected?.state === 'disconnected'
            ? html`<div class="inline-message warning">
                ${
                  selected.isOAuth
                    ? msg('This account is disconnected — its token is missing. Reauthorize it to reconnect.')
                    : msg('This account is disconnected — its Personal Access Token is missing. Re-add the token from the GitHub account settings.')
                }
              </div>`
            : ''
        }
        ${selected?.state === 'checking' ? html`<div class="inline-message info">${msg('Checking this account…')}</div>` : ''}
        ${
          selected?.state === 'error'
            ? html`<div class="inline-message info">
                <span>${msg('Could not check this account — try again later.')}${selected.errorMessage ? html` ${selected.errorMessage}` : ''}</span>
                <button class="btn btn-sm" @click=${() => this.refetchGithubAccountKeys(selected.accountId)}>${msg('Retry')}</button>
              </div>`
            : ''
        }
        ${this.addGitHubError ? html`<div class="inline-message error" role="alert">${this.addGitHubError}</div>` : ''}
        ${
          this.sshOauthPending
            ? html`<div class="inline-message info ssh-oauth-inline">
                <span>${this.sshOauthState?.deviceUserCode ? msg(str`Enter this code on GitHub: ${this.sshOauthState.deviceUserCode}`) : msg('Waiting for a GitHub sign-in code…')}</span>
                <button class="btn btn-sm" @click=${this.handleCancelSshOauth}>${msg('Cancel')}</button>
              </div>`
            : ''
        }

        <div class="form-actions">
          <button class="btn btn-secondary" ?disabled=${this.addGitHubSubmitting || this.sshOauthPending} @click=${() => (this.addGitHubKeyPath = null)}>${msg('Cancel')}</button>
          ${needsReauthorize ? html`<button class="btn btn-primary" ?disabled=${this.sshOauthPending || this.addGitHubSubmitting} @click=${() => this.handleReauthorizeForSshKeys()}>${msg('Reauthorize account for SSH keys')}</button>` : ''}
          <button class="btn btn-primary" ?disabled=${submitDisabled} @click=${() => this.handleAddToGitHubSubmit(key)}>${this.addGitHubSubmitting ? msg('Registering...') : msg('Register Key')}</button>
        </div>
      </div>
    `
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
                  ${
                    !this.isKeyLoadedInAgent(key)
                      ? html`<button class="btn btn-secondary btn-sm" title=${msg('Add key to ssh-agent')} ?disabled=${this.addingKey !== null} @click=${() => this.handleAddToAgent(key)}>
                          ${this.addingKey === key.path ? msg('Adding...') : msg('Add to ssh-agent')}
                        </button>`
                      : ''
                  }
                  ${this.canUseGitHub && key.publicKey && !this.isKeyRegisteredOnAllGitHubAccounts(key) ? html`<button class="btn btn-secondary btn-sm" @click=${() => this.handleOpenAddToGitHub(key)}>${msg('Add to GitHub')}</button>` : ''}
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
              <div class="key-badges">${this.renderAgentBadge(key)} ${this.renderGithubBadge(key)}</div>
              <div class="key-paths">
                <div class="key-path">${msg('Private key:')} <code>${key.path}</code></div>
                <div class="key-path">${msg('Public key:')} <code>${key.publicPath}</code></div>
              </div>
              ${key.fingerprint ? html`<span class="key-fingerprint">${key.fingerprint}</span>` : ''} ${key.comment ? html`<span class="key-comment">${key.comment}</span>` : ''}
              ${key.publicKey ? html`<div class="public-key-display">${key.publicKey}</div>` : ''} ${this.addGitHubKeyPath === key.path ? this.renderAddToGitHubPanel(key) : ''}
            </div>
          `,
        )}
      </div>
    `
  }

  private renderGenerateTab() {
    if (this.generatedKey) {
      const generatedKey = this.generatedKey
      return html`
        <div class="test-result success">
          <div class="test-result-header success">
            <svg class="status-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
              <polyline points="22 4 12 14.01 9 11.01"></polyline>
            </svg>
            ${msg('SSH Key Generated Successfully')}
          </div>
          <p style="margin-bottom: var(--spacing-sm)">${msg(str`Your new ${generatedKey.keyType} key has been created:`)}</p>
          <div class="key-paths" style="margin-bottom: var(--spacing-sm)">
            <div class="key-path">${msg('Private key:')} <code>${generatedKey.path}</code></div>
            <div class="key-path">${msg('Public key:')} <code>${generatedKey.publicPath}</code></div>
          </div>
          <p style="margin-bottom: var(--spacing-sm)">${msg('Public key:')}</p>
          <div class="public-key-display">${generatedKey.publicKey ?? ''}</div>
          <div class="form-actions">
            ${
              this.canUseGitHub && generatedKey.publicKey && !this.isKeyRegisteredOnAllGitHubAccounts(generatedKey)
                ? html`<button class="btn btn-secondary" ?disabled=${this.addGitHubSubmitting || this.sshOauthPending} @click=${() => this.handleOpenAddToGitHub(generatedKey)}>${msg('Add to GitHub')}</button>`
                : ''
            }
            ${
              !this.isKeyLoadedInAgent(generatedKey)
                ? html`<button class="btn btn-secondary" ?disabled=${this.addingKey !== null} @click=${() => this.handleAddToAgent(generatedKey)}>${this.addingKey === generatedKey.path ? msg('Adding...') : msg('Add to ssh-agent')}</button>`
                : ''
            }
            <button class="btn btn-secondary" @click=${() => this.handleCopyPublicKey(generatedKey)}>${this.copiedKey === generatedKey.name ? msg('Copied!') : msg('Copy Public Key')}</button>
            <button
              class="btn btn-secondary"
              @click=${() => {
                this.testKeyPath = generatedKey.path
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
          ${this.addGitHubKeyPath === generatedKey.path ? this.renderAddToGitHubPanel(generatedKey) : ''}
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
        <label for="ssh-generate-email">${msg('Comment (optional)')}</label>
        <input id="ssh-generate-email" type="text" placeholder="you@example.com" .value=${this.generateEmail} @input=${(e: Event) => (this.generateEmail = (e.target as HTMLInputElement).value)} />
        <div class="hint">${msg('Pre-filled with your profile email; used to identify the key')}</div>
      </div>

      <div class="form-group">
        <label for="ssh-generate-filename">${msg('Filename (optional)')}</label>
        <input id="ssh-generate-filename" type="text" placeholder="id_ed25519" .value=${this.generateFilename} @input=${(e: Event) => (this.generateFilename = (e.target as HTMLInputElement).value)} />
        <div class="hint">${msg('Leave empty for default name based on key type')}</div>
      </div>

      <div class="form-group">
        <label for="ssh-generate-passphrase">${msg('Passphrase (optional)')}</label>
        <input id="ssh-generate-passphrase" type="password" placeholder=${msg('Leave empty for no passphrase')} .value=${this.generatePassphrase} @input=${(e: Event) => (this.generatePassphrase = (e.target as HTMLInputElement).value)} />
        <div class="hint">${msg('Recommended — a passphrase protects the key if the file is ever copied')}</div>
      </div>

      <div class="form-actions">
        <button class="btn btn-primary" ?disabled=${this.generating} @click=${this.handleGenerateKey}>${this.generating ? msg('Generating...') : msg('Generate Key')}</button>
      </div>
      ${!this.generating && !this.generatePassphrase ? html`<div class="passphrase-warning">${msg('Generating without a passphrase — the key file will be unprotected if copied.')}</div>` : ''}
    `
  }

  private renderTestTab() {
    const selectedTestKey = this.testKeyPath ? (this.keys.find(k => k.path === this.testKeyPath) ?? null) : null

    return html`
      <div class="quick-hosts">
        <button class="quick-host-btn" @click=${() => this.setQuickHost('github.com')}>GitHub</button>
        <button class="quick-host-btn" @click=${() => this.setQuickHost('gitlab.com')}>GitLab</button>
        <button class="quick-host-btn" @click=${() => this.setQuickHost('bitbucket.org')}>Bitbucket</button>
      </div>

      <div class="form-group">
        <label for="ssh-test-host">${msg('Host')}</label>
        <input
          id="ssh-test-host"
          type="text"
          placeholder="github.com"
          .value=${this.testHost}
          @input=${(e: Event) => (this.testHost = (e.target as HTMLInputElement).value)}
          @keydown=${(e: KeyboardEvent) => e.key === 'Enter' && this.handleTestConnection()}
        />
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
                          ${
                            !this.isKeyLoadedInAgent(selectedTestKey)
                              ? html`
                                  <button class="btn btn-secondary btn-sm" ?disabled=${this.addingKey !== null} @click=${() => this.handleAddToAgent(selectedTestKey)}>
                                    ${this.addingKey === selectedTestKey.path ? msg('Adding...') : msg('Add to ssh-agent')}
                                  </button>
                                `
                              : ''
                          }
                          ${
                            selectedTestKey.publicKey
                              ? html` <button class="btn btn-secondary btn-sm" @click=${() => this.handleCopyPublicKey(selectedTestKey)}>${this.copiedKey === selectedTestKey.name ? msg('Copied!') : msg('Copy Public Key')}</button> `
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
