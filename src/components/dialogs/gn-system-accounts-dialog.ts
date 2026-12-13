/**
 * System Git Accounts Dialog (Global)
 *
 * Inspects and manages system Git CLI accounts (dynamically rendered per
 * provider returned by `listSystemCliProviders()`, e.g. `gh`, future `glab`/`az`)
 * and global Git HTTPS credentials (`credential.helper` / GCM), with an
 * optional bridge to import/connect a CLI account in Profiles & Accounts.
 */

import { localized, msg, str } from '@lit/localize'
import type { UnlistenFn } from '@tauri-apps/api/event'
import { css, html, LitElement, nothing } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import { showConfirm } from '../../services/dialog.service.ts'
import { showToast } from '../../services/notification.service.ts'
import * as systemAccountsService from '../../services/system-accounts.service.ts'
import type {
  SystemCliAccount,
  SystemCliLoginEvent,
  SystemCliProviderId,
  SystemCliProviderStatus,
  SystemGitCredentialEntry,
  SystemGitCredentialOverview,
} from '../../services/system-accounts.service.ts'
import * as unifiedProfileService from '../../services/unified-profile.service.ts'
import { repositoryStore } from '../../stores/repository.store.ts'
import { animationStyles, sharedStyles } from '../../styles/shared-styles.ts'
import type { IntegrationType } from '../../types/integration-accounts.types.ts'
import { openExternalUrl } from '../../utils/external-link.ts'
import './gn-modal.ts'

const HTTPS_TAB_ID = '__https-credentials__'

export interface ImportToProfilesDetail {
  providerId: SystemCliProviderId
  integrationType: IntegrationType
  host: string
  username: string
}

interface ActiveWebLoginState {
  sessionId: string
  providerId: SystemCliProviderId
  host: string
  oneTimeCode: string | null
  verificationUrl: string | null
  statusMessage: string | null
}

function providerTabId(providerId: SystemCliProviderId): string {
  return `cli:${providerId}`
}

function groupAccountsByHost(accounts: readonly SystemCliAccount[]): Array<{ host: string; accounts: SystemCliAccount[] }> {
  const groups = new Map<string, SystemCliAccount[]>()
  for (const account of accounts) {
    const existing = groups.get(account.host)
    if (existing) {
      existing.push(account)
    } else {
      groups.set(account.host, [account])
    }
  }
  return Array.from(groups.entries(), ([host, groupedAccounts]) => ({
    host,
    accounts: groupedAccounts,
  }))
}

@localized()
@customElement('gn-system-accounts-dialog')
export class GnSystemAccountsDialog extends LitElement {
  static styles = [
    sharedStyles,
    animationStyles,
    css`
      gn-modal {
        --gn-modal-width: 760px;
        --gn-modal-max-width: 92vw;
      }

      gn-modal::part(dialog) {
        max-height: 88vh;
      }

      gn-modal::part(content) {
        padding: 0;
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }

      .content {
        padding: var(--spacing-md) var(--spacing-lg);
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
        overflow-y: auto;
        min-height: 360px;
      }

      .tabs {
        display: flex;
        gap: var(--spacing-xs);
        border-bottom: 1px solid var(--color-border);
        padding-bottom: var(--spacing-xs);
        flex-wrap: wrap;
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

      .section-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .provider-meta {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .provider-title {
        font-size: var(--font-size-md);
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
      }

      .toolbar-actions {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        flex-wrap: wrap;
      }

      .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: var(--spacing-xs);
        padding: var(--spacing-xs) var(--spacing-md);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
        cursor: pointer;
        transition: all var(--transition-fast);
      }

      .btn:hover:not(:disabled) {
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

      .btn-danger {
        color: var(--color-error);
        border-color: color-mix(in srgb, var(--color-error) 45%, var(--color-border));
      }

      .btn-danger:hover:not(:disabled) {
        background: var(--color-error-bg);
      }

      .btn-sm {
        padding: 4px var(--spacing-sm);
        font-size: var(--font-size-xs);
      }

      .btn-link {
        background: none;
        border: none;
        padding: 0;
        color: var(--color-primary);
        font-size: var(--font-size-sm);
        cursor: pointer;
        text-decoration: underline;
      }

      .btn-link:hover {
        opacity: 0.85;
      }

      .badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 8px;
        border-radius: 999px;
        font-size: var(--font-size-xs);
        border: 1px solid var(--color-border);
        background: var(--color-bg-secondary);
        color: var(--color-text-secondary);
      }

      .badge.success {
        color: var(--color-success);
        border-color: var(--color-success);
        background: color-mix(in srgb, var(--color-success) 10%, transparent);
      }

      .badge.warning {
        color: var(--color-warning);
        border-color: var(--color-warning);
        background: color-mix(in srgb, var(--color-warning) 10%, transparent);
      }

      .badge.error {
        color: var(--color-error);
        border-color: var(--color-error);
        background: var(--color-error-bg);
      }

      .badge.mono {
        font-family: var(--font-family-mono);
      }

      .status-banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm) var(--spacing-md);
        border-radius: var(--radius-md);
        border: 1px solid var(--color-border);
        background: var(--color-bg-tertiary);
        font-size: var(--font-size-sm);
        color: var(--color-text-secondary);
      }

      .status-banner.error {
        background: var(--color-error-bg);
        border-color: color-mix(in srgb, var(--color-error) 50%, var(--color-border));
        color: var(--color-error);
      }

      .status-banner.warning {
        background: color-mix(in srgb, var(--color-warning) 12%, var(--color-bg-tertiary));
        border-color: color-mix(in srgb, var(--color-warning) 45%, var(--color-border));
        color: var(--color-text-primary);
      }

      .info-card,
      .empty-state,
      .inline-panel {
        padding: var(--spacing-md);
        border-radius: var(--radius-md);
        border: 1px solid var(--color-border);
        background: var(--color-bg-tertiary);
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
      }

      .empty-state {
        align-items: center;
        text-align: center;
        padding: var(--spacing-lg);
        color: var(--color-text-secondary);
      }

      .info-card-actions {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .host-group {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
      }

      .host-group-title {
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-secondary);
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }

      .account-list,
      .credential-list {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
      }

      .account-card,
      .credential-card {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
        padding: var(--spacing-sm) var(--spacing-md);
        border-radius: var(--radius-md);
        border: 1px solid var(--color-border);
        background: var(--color-bg-tertiary);
      }

      .card-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .card-title-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        flex-wrap: wrap;
      }

      .username {
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
      }

      .card-actions {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        flex-wrap: wrap;
      }

      .meta-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .scopes-row {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }

      .scope-tag {
        font-family: var(--font-family-mono);
        font-size: 11px;
        padding: 1px 6px;
        border-radius: var(--radius-sm);
        background: var(--color-bg-secondary);
        border: 1px solid var(--color-border);
        color: var(--color-text-secondary);
      }

      .method-tabs {
        display: flex;
        gap: var(--spacing-xs);
      }

      .method-btn {
        padding: 4px var(--spacing-sm);
        border-radius: var(--radius-sm);
        border: 1px solid var(--color-border);
        background: var(--color-bg-secondary);
        color: var(--color-text-secondary);
        font-size: var(--font-size-xs);
        cursor: pointer;
      }

      .method-btn.active {
        border-color: var(--color-primary);
        color: var(--color-primary);
        background: color-mix(in srgb, var(--color-primary) 12%, transparent);
        font-weight: var(--font-weight-medium);
      }

      .form-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
        gap: var(--spacing-sm);
      }

      .form-group {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }

      .form-group label {
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        color: var(--color-text-secondary);
      }

      .form-group input,
      .form-group select {
        padding: var(--spacing-xs) var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-primary);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
      }

      .form-actions {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: var(--spacing-xs);
        flex-wrap: wrap;
      }

      .device-code-box {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm) var(--spacing-md);
        border-radius: var(--radius-md);
        background: var(--color-bg-primary);
        border: 1px dashed var(--color-primary);
        flex-wrap: wrap;
      }

      .device-code {
        font-family: var(--font-family-mono);
        font-size: var(--font-size-lg);
        font-weight: var(--font-weight-bold);
        letter-spacing: 0.08em;
        color: var(--color-text-primary);
      }

      .loading-indicator {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-md);
        color: var(--color-text-secondary);
        font-size: var(--font-size-sm);
      }

      .spinner {
        width: 16px;
        height: 16px;
        border: 2px solid var(--color-border);
        border-top-color: var(--color-primary);
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
        flex-shrink: 0;
      }

      @keyframes spin {
        to {
          transform: rotate(360deg);
        }
      }

      .overview-box {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
        padding: var(--spacing-sm) var(--spacing-md);
        border-radius: var(--radius-md);
        border: 1px solid var(--color-border);
        background: var(--color-bg-tertiary);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .overview-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        flex-wrap: wrap;
      }

      .custom-host-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        flex-wrap: wrap;
      }

      .custom-host-row input {
        flex: 1;
        min-width: 200px;
        padding: var(--spacing-xs) var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-primary);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
      }
    `,
  ]

  @property({ type: Boolean }) open = false

  @state() private activeTab: string = ''
  @state() private providers: SystemCliProviderStatus[] = []
  @state() private cliLoading = false
  @state() private cliError: string | null = null
  @state() private switchingAccountKey: string | null = null
  @state() private loggingOutAccountKey: string | null = null

  @state() private addAccountProviderId: SystemCliProviderId | null = null
  @state() private loginMethod: 'web' | 'token' = 'web'
  @state() private loginHost = ''
  @state() private loginProtocol: 'https' | 'ssh' = 'https'
  @state() private loginToken = ''
  @state() private tokenSubmitting = false
  @state() private loginFormError: string | null = null
  @state() private activeWebLogin: ActiveWebLoginState | null = null
  @state() private copiedCode = false

  @state() private httpsLoading = false
  @state() private httpsLoaded = false
  @state() private httpsError: string | null = null
  @state() private httpsOverview: SystemGitCredentialOverview | null = null
  @state() private customHostInput = ''
  @state() private customHostLoading = false
  @state() private customHostEntry: SystemGitCredentialEntry | null = null
  @state() private customHostError: string | null = null
  @state() private editingCredentialHost: string | null = null
  @state() private editingCredentialProtocol = 'https'
  @state() private editingCredentialUsername = ''
  @state() private editingCredentialSecret = ''
  @state() private savingCredential = false
  @state() private erasingCredentialKey: string | null = null
  @state() private credentialFormError: string | null = null

  private loadGeneration = 0
  private httpsLoadGeneration = 0
  private unlistenLoginEvents: UnlistenFn | null = null
  private copyTimer: number | null = null

  disconnectedCallback(): void {
    super.disconnectedCallback()
    this.loadGeneration++
    this.httpsLoadGeneration++
    void this.cancelActiveWebLogin(true)
    this.teardownLoginListener()
    this.clearTransientTimers()
    this.clearSensitiveState()
  }

  updated(changedProperties: Map<string, unknown>): void {
    if (changedProperties.has('open')) {
      if (this.open) {
        this.onOpen()
      } else {
        this.onCloseCleanup()
      }
    }
  }

  private onOpen(): void {
    void this.ensureLoginListener()
    void this.loadCliProviders()
  }

  private onCloseCleanup(): void {
    this.loadGeneration++
    this.httpsLoadGeneration++
    void this.cancelActiveWebLogin(true)
    this.teardownLoginListener()
    this.clearTransientTimers()
    this.clearSensitiveState()
    this.activeTab = ''
    this.httpsLoaded = false
    this.httpsOverview = null
    this.httpsError = null
    this.customHostInput = ''
    this.customHostEntry = null
    this.customHostError = null
  }

  private clearTransientTimers(): void {
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer)
      this.copyTimer = null
    }
  }

  private clearSensitiveState(): void {
    this.loginToken = ''
    this.loginFormError = null
    this.addAccountProviderId = null
    this.tokenSubmitting = false
    this.editingCredentialHost = null
    this.editingCredentialUsername = ''
    this.editingCredentialSecret = ''
    this.credentialFormError = null
    this.copiedCode = false
  }

  private async ensureLoginListener(): Promise<void> {
    if (this.unlistenLoginEvents) return
    try {
      const unlisten = await systemAccountsService.onSystemCliLoginEvent(event => {
        this.handleCliLoginEvent(event)
      })
      if (!this.open && !this.isConnected) {
        unlisten()
        return
      }
      this.unlistenLoginEvents = unlisten
    } catch (err) {
      this.loginFormError = err instanceof Error ? err.message : msg('Failed to subscribe to CLI login events')
    }
  }

  private teardownLoginListener(): void {
    if (this.unlistenLoginEvents) {
      const unlisten = this.unlistenLoginEvents
      this.unlistenLoginEvents = null
      unlisten()
    }
  }

  private handleCliLoginEvent(event: SystemCliLoginEvent): void {
    if (!this.activeWebLogin || event.sessionId !== this.activeWebLogin.sessionId) {
      return
    }

    switch (event.status) {
      case 'code_ready':
        this.activeWebLogin = {
          ...this.activeWebLogin,
          oneTimeCode: event.oneTimeCode ?? this.activeWebLogin.oneTimeCode,
          verificationUrl: event.verificationUrl ?? this.activeWebLogin.verificationUrl,
          statusMessage: event.message ?? msg('Complete sign-in in your browser'),
        }
        break
      case 'completed':
        this.activeWebLogin = null
        this.addAccountProviderId = null
        this.loginFormError = null
        showToast(msg('CLI account authenticated'), 'success')
        void this.loadCliProviders()
        break
      case 'failed':
        this.activeWebLogin = null
        this.loginFormError = event.message || msg('CLI authentication failed')
        showToast(this.loginFormError, 'error')
        break
      case 'cancelled':
        this.activeWebLogin = null
        break
    }
  }

  private async loadCliProviders(): Promise<void> {
    const gen = ++this.loadGeneration
    this.cliLoading = true
    this.cliError = null

    try {
      const result = await systemAccountsService.listSystemCliProviders()
      if (gen !== this.loadGeneration) return

      if (result.success && result.data) {
        this.providers = result.data
        const validTabIds = [...this.providers.map(p => providerTabId(p.info.id)), HTTPS_TAB_ID]
        if (!this.activeTab || !validTabIds.includes(this.activeTab)) {
          this.activeTab = this.providers.length > 0 ? providerTabId(this.providers[0].info.id) : HTTPS_TAB_ID
        }
      } else {
        this.providers = []
        this.cliError = result.error?.message || msg('Failed to detect system Git CLIs')
        if (!this.activeTab) {
          this.activeTab = HTTPS_TAB_ID
        }
      }

      if (this.activeTab === HTTPS_TAB_ID && !this.httpsLoaded && !this.httpsLoading) {
        void this.loadHttpsCredentials()
      }
    } catch (err) {
      if (gen !== this.loadGeneration) return
      this.providers = []
      this.cliError = err instanceof Error ? err.message : msg('Failed to detect system Git CLIs')
      if (!this.activeTab) {
        this.activeTab = HTTPS_TAB_ID
      }
      if (this.activeTab === HTTPS_TAB_ID && !this.httpsLoaded && !this.httpsLoading) {
        void this.loadHttpsCredentials()
      }
    } finally {
      if (gen === this.loadGeneration) {
        this.cliLoading = false
      }
    }
  }

  private async collectKnownHosts(): Promise<string[]> {
    const remoteUrls: string[] = []
    const repoState = repositoryStore.getState()

    for (const repo of repoState.openRepositories) {
      for (const remote of repo.remotes) {
        if (remote.url) remoteUrls.push(remote.url)
        if (remote.pushUrl) remoteUrls.push(remote.pushUrl)
      }
    }

    const openRepoPaths = repoState.openRepositories.map(r => r.repository.path)
    const recentRepoPaths = repoState.recentRepositories.map(r => r.path)

    try {
      const registered = await unifiedProfileService.inspectRegisteredRepositoriesAuth(openRepoPaths, recentRepoPaths)
      for (const repo of registered) {
        for (const remote of repo.remotes) {
          if (remote.remoteUrl) remoteUrls.push(remote.remoteUrl)
          if (remote.pushUrl) remoteUrls.push(remote.pushUrl)
        }
      }
    } catch {
      // Degrade gracefully to hosts already gathered from openRepositories + backend defaults.
    }

    return systemAccountsService.extractHostsFromRemoteUrls(remoteUrls)
  }

  private async loadHttpsCredentials(): Promise<void> {
    const gen = ++this.httpsLoadGeneration
    this.httpsLoading = true
    this.httpsError = null

    try {
      const knownHosts = await this.collectKnownHosts()
      if (gen !== this.httpsLoadGeneration) return

      const result = await systemAccountsService.getSystemGitCredentialOverview(knownHosts)
      if (gen !== this.httpsLoadGeneration) return

      if (result.success && result.data) {
        this.httpsOverview = result.data
        this.httpsLoaded = true
      } else {
        this.httpsOverview = null
        this.httpsError = result.error?.message || msg('Failed to inspect Git HTTPS credentials')
      }
    } catch (err) {
      if (gen !== this.httpsLoadGeneration) return
      this.httpsOverview = null
      this.httpsError = err instanceof Error ? err.message : msg('Failed to inspect Git HTTPS credentials')
    } finally {
      if (gen === this.httpsLoadGeneration) {
        this.httpsLoading = false
      }
    }
  }

  private switchTab(tabId: string): void {
    if (this.activeTab === tabId) return
    this.activeTab = tabId
    this.loginToken = ''
    this.loginFormError = null
    this.editingCredentialSecret = ''
    this.credentialFormError = null

    if (tabId === HTTPS_TAB_ID && !this.httpsLoaded && !this.httpsLoading) {
      void this.loadHttpsCredentials()
    }
  }

  private handleTabKeyDown = (e: KeyboardEvent): void => {
    const tabIds = [...this.providers.map(p => providerTabId(p.info.id)), HTTPS_TAB_ID]
    const currentIndex = tabIds.indexOf(this.activeTab)
    if (currentIndex === -1 || tabIds.length === 0) return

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
    void this.updateComplete.then(() => {
      const btn = this.shadowRoot?.querySelector(`#sysacc-tab-${CSS.escape(nextTab)}`) as HTMLElement | null
      btn?.focus()
    })
  }

  private handleClose(): void {
    void this.cancelActiveWebLogin(true)
    this.clearSensitiveState()
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }))
  }

  private openAddAccountPanel(status: SystemCliProviderStatus): void {
    this.addAccountProviderId = status.info.id
    this.loginHost = status.info.defaultHost
    this.loginProtocol = 'https'
    this.loginToken = ''
    this.loginFormError = null
    this.loginMethod = status.info.supportsWebLogin ? 'web' : 'token'
  }

  private closeAddAccountPanel(): void {
    void this.cancelActiveWebLogin(false)
    this.addAccountProviderId = null
    this.loginToken = ''
    this.loginFormError = null
  }

  private async cancelActiveWebLogin(silent: boolean): Promise<void> {
    const current = this.activeWebLogin
    if (!current) return
    this.activeWebLogin = null
    try {
      await systemAccountsService.cancelSystemCliLogin(current.sessionId)
      if (!silent) {
        showToast(msg('CLI login cancelled'), 'info')
      }
    } catch (err) {
      if (!silent) {
        const message = err instanceof Error ? err.message : msg('Failed to cancel CLI login')
        showToast(message, 'error')
      }
    }
  }

  private async handleStartWebLogin(status: SystemCliProviderStatus): Promise<void> {
    const host = this.loginHost.trim() || status.info.defaultHost
    this.loginFormError = null
    await this.ensureLoginListener()

    try {
      const result = await systemAccountsService.startSystemCliWebLogin(status.info.id, host, this.loginProtocol)
      if (!result.success || !result.data) {
        if (result.error?.code !== 'CANCELLED') {
          this.loginFormError = result.error?.message || msg('Failed to start browser login')
        }
        return
      }

      this.activeWebLogin = {
        sessionId: result.data.sessionId,
        providerId: result.data.providerId,
        host: result.data.host,
        oneTimeCode: null,
        verificationUrl: null,
        statusMessage: msg('Waiting for verification code...'),
      }
    } catch (err) {
      this.loginFormError = err instanceof Error ? err.message : msg('Failed to start browser login')
    }
  }

  private async handleTokenLogin(status: SystemCliProviderStatus, e: Event): Promise<void> {
    e.preventDefault()
    const host = this.loginHost.trim() || status.info.defaultHost
    const token = this.loginToken.trim()
    if (!token) {
      this.loginFormError = msg('Personal access token is required')
      return
    }

    this.tokenSubmitting = true
    this.loginFormError = null
    try {
      const result = await systemAccountsService.loginSystemCliWithToken(status.info.id, host, this.loginProtocol, token)
      this.loginToken = ''
      if (result.success) {
        this.addAccountProviderId = null
        showToast(msg('CLI account authenticated'), 'success')
        await this.loadCliProviders()
      } else if (result.error?.code !== 'CANCELLED') {
        this.loginFormError = result.error?.message || msg('Failed to authenticate with token')
      }
    } catch (err) {
      this.loginToken = ''
      this.loginFormError = err instanceof Error ? err.message : msg('Failed to authenticate with token')
    } finally {
      this.tokenSubmitting = false
    }
  }

  private async handleCopyOneTimeCode(code: string): Promise<void> {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code)
      }
      this.copiedCode = true
      this.clearTransientTimers()
      this.copyTimer = window.setTimeout(() => {
        this.copiedCode = false
      }, 2000)
    } catch (err) {
      showToast(err instanceof Error ? err.message : msg('Failed to copy code to clipboard'), 'error')
    }
  }

  private async handleSwitchActive(status: SystemCliProviderStatus, account: SystemCliAccount): Promise<void> {
    const key = `${status.info.id}:${account.host}:${account.username}`
    this.switchingAccountKey = key
    try {
      const result = await systemAccountsService.switchSystemCliAccount(status.info.id, account.host, account.username)
      if (result.success) {
        showToast(msg(str`Switched active account to @${account.username}`), 'success')
        await this.loadCliProviders()
      } else {
        showToast(result.error?.message || msg('Failed to switch active account'), 'error')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : msg('Failed to switch active account'), 'error')
    } finally {
      this.switchingAccountKey = null
    }
  }

  private async handleLogoutAccount(status: SystemCliProviderStatus, account: SystemCliAccount): Promise<void> {
    const confirmed = await showConfirm(
      msg('Log out account'),
      msg(str`Are you sure you want to log out @${account.username} from ${account.host}?`),
      'warning',
    )
    if (!confirmed) return

    const key = `${status.info.id}:${account.host}:${account.username}`
    this.loggingOutAccountKey = key
    try {
      const result = await systemAccountsService.logoutSystemCliAccount(status.info.id, account.host, account.username)
      if (result.success) {
        showToast(msg(str`Logged out @${account.username}`), 'success')
        await this.loadCliProviders()
      } else if (result.error?.code !== 'CANCELLED') {
        showToast(result.error?.message || msg('Failed to log out account'), 'error')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : msg('Failed to log out account'), 'error')
    } finally {
      this.loggingOutAccountKey = null
    }
  }

  private handleImportToProfiles(status: SystemCliProviderStatus, account: SystemCliAccount): void {
    if (!status.info.integrationType) return
    const detail: ImportToProfilesDetail = {
      providerId: status.info.id,
      integrationType: status.info.integrationType,
      host: account.host,
      username: account.username,
    }
    this.dispatchEvent(
      new CustomEvent<ImportToProfilesDetail>('import-to-profiles', {
        detail,
        bubbles: true,
        composed: true,
      }),
    )
  }

  private async handleInspectCustomHost(e: Event): Promise<void> {
    e.preventDefault()
    const host = this.customHostInput.trim()
    if (!host) {
      this.customHostError = msg('Enter a host name to inspect')
      return
    }

    this.customHostLoading = true
    this.customHostError = null
    try {
      const result = await systemAccountsService.inspectSystemGitCredential(host, 'https')
      if (result.success && result.data) {
        this.customHostEntry = result.data
        if (this.httpsOverview) {
          const idx = this.httpsOverview.entries.findIndex(entry => entry.host === result.data!.host && entry.protocol === result.data!.protocol)
          if (idx !== -1) {
            const nextEntries = [...this.httpsOverview.entries]
            nextEntries[idx] = result.data
            this.httpsOverview = { ...this.httpsOverview, entries: nextEntries }
          }
        }
      } else if (result.error?.code !== 'CANCELLED') {
        this.customHostEntry = null
        this.customHostError = result.error?.message || msg('Failed to inspect host credentials')
      }
    } catch (err) {
      this.customHostEntry = null
      this.customHostError = err instanceof Error ? err.message : msg('Failed to inspect host credentials')
    } finally {
      this.customHostLoading = false
    }
  }

  private openCredentialEdit(entry: SystemGitCredentialEntry): void {
    this.editingCredentialHost = entry.host
    this.editingCredentialProtocol = entry.protocol || 'https'
    this.editingCredentialUsername = entry.username ?? ''
    this.editingCredentialSecret = ''
    this.credentialFormError = null
  }

  private cancelCredentialEdit(): void {
    this.editingCredentialHost = null
    this.editingCredentialUsername = ''
    this.editingCredentialSecret = ''
    this.credentialFormError = null
  }

  private async handleSaveCredential(e: Event): Promise<void> {
    e.preventDefault()
    const host = this.editingCredentialHost
    if (!host) return

    const username = this.editingCredentialUsername.trim()
    const secret = this.editingCredentialSecret
    if (!username || !secret) {
      this.credentialFormError = msg('Username and token or password are required')
      return
    }

    this.savingCredential = true
    this.credentialFormError = null
    try {
      const result = await systemAccountsService.saveSystemGitCredential(host, username, secret, this.editingCredentialProtocol)
      this.editingCredentialSecret = ''
      if (result.success) {
        const savedHost = host
        this.cancelCredentialEdit()
        showToast(msg(str`Saved credential for ${savedHost}`), 'success')
        await this.loadHttpsCredentials()
        if (this.customHostEntry?.host === savedHost) {
          const refreshed = await systemAccountsService.inspectSystemGitCredential(savedHost, 'https')
          if (refreshed.success && refreshed.data) {
            this.customHostEntry = refreshed.data
          }
        }
      } else {
        this.credentialFormError = result.error?.message || msg('Failed to save credential')
      }
    } catch (err) {
      this.editingCredentialSecret = ''
      this.credentialFormError = err instanceof Error ? err.message : msg('Failed to save credential')
    } finally {
      this.savingCredential = false
    }
  }

  private async handleEraseCredential(entry: SystemGitCredentialEntry): Promise<void> {
    const confirmed = await showConfirm(
      msg('Erase credential'),
      msg(str`Are you sure you want to erase the saved HTTPS credential for ${entry.host}?`),
      'warning',
    )
    if (!confirmed) return

    const key = `${entry.protocol}:${entry.host}`
    this.erasingCredentialKey = key
    try {
      const result = await systemAccountsService.eraseSystemGitCredential(entry.host, entry.username ?? undefined, entry.protocol)
      if (result.success) {
        showToast(msg(str`Erased credential for ${entry.host}`), 'success')
        if (this.editingCredentialHost === entry.host) {
          this.cancelCredentialEdit()
        }
        await this.loadHttpsCredentials()
        if (this.customHostEntry?.host === entry.host) {
          this.customHostEntry = {
            ...this.customHostEntry,
            username: null,
            hasCredential: false,
            error: null,
          }
        }
      } else {
        showToast(result.error?.message || msg('Failed to erase credential'), 'error')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : msg('Failed to erase credential'), 'error')
    } finally {
      this.erasingCredentialKey = null
    }
  }

  private renderAddAccountPanel(status: SystemCliProviderStatus) {
    const isThisWebLogin = this.activeWebLogin?.providerId === status.info.id
    const webLogin = isThisWebLogin ? this.activeWebLogin : null
    const canChooseMethod = status.info.supportsWebLogin && status.info.supportsTokenLogin

    return html`
      <div class="inline-panel" data-testid="cli-add-account-panel">
        <div class="card-header">
          <strong>${msg(str`Add ${status.info.displayName} account`)}</strong>
          <button type="button" class="btn btn-sm" @click=${this.closeAddAccountPanel}>${msg('Close')}</button>
        </div>

        ${
          canChooseMethod
            ? html`
                <div class="method-tabs" role="group" aria-label=${msg('Authentication method')}>
                  <button
                    type="button"
                    class="method-btn ${this.loginMethod === 'web' ? 'active' : ''}"
                    ?disabled=${Boolean(webLogin) || this.tokenSubmitting}
                    @click=${() => {
                      this.loginMethod = 'web'
                      this.loginFormError = null
                    }}
                  >
                    ${msg('Web / Device Flow')}
                  </button>
                  <button
                    type="button"
                    class="method-btn ${this.loginMethod === 'token' ? 'active' : ''}"
                    ?disabled=${Boolean(webLogin) || this.tokenSubmitting}
                    @click=${() => {
                      this.loginMethod = 'token'
                      this.loginFormError = null
                    }}
                  >
                    ${msg('Token (PAT)')}
                  </button>
                </div>
              `
            : nothing
        }

        <div class="form-grid">
          <div class="form-group">
            <label for="cli-login-host">${msg('Host')}</label>
            <input
              id="cli-login-host"
              type="text"
              .value=${this.loginHost}
              placeholder=${status.info.defaultHost}
              ?disabled=${Boolean(webLogin) || this.tokenSubmitting}
              @input=${(e: Event) => {
                this.loginHost = (e.target as HTMLInputElement).value
              }}
            />
          </div>
          <div class="form-group">
            <label for="cli-login-protocol">${msg('Git protocol')}</label>
            <select
              id="cli-login-protocol"
              .value=${this.loginProtocol}
              ?disabled=${Boolean(webLogin) || this.tokenSubmitting}
              @change=${(e: Event) => {
                this.loginProtocol = (e.target as HTMLSelectElement).value as 'https' | 'ssh'
              }}
            >
              <option value="https" ?selected=${this.loginProtocol === 'https'}>HTTPS</option>
              <option value="ssh" ?selected=${this.loginProtocol === 'ssh'}>SSH</option>
            </select>
          </div>
        </div>

        ${
          this.loginFormError
            ? html`<div class="status-banner error" role="alert"><span>${this.loginFormError}</span></div>`
            : nothing
        }

        ${
          this.loginMethod === 'web' && status.info.supportsWebLogin
            ? webLogin
              ? html`
                  <div class="status-banner" role="status" aria-live="polite">
                    <div class="provider-meta">
                      <div class="spinner"></div>
                      <span>${webLogin.statusMessage || msg('Waiting for browser authentication...')}</span>
                    </div>
                    <button type="button" class="btn btn-secondary btn-sm" @click=${() => this.cancelActiveWebLogin(false)}>${msg('Cancel')}</button>
                  </div>
                  ${
                    webLogin.oneTimeCode
                      ? html`
                          <div class="device-code-box" data-testid="device-code-box">
                            <div>
                              <div class="meta-row">${msg('One-time verification code')}</div>
                              <div class="device-code">${webLogin.oneTimeCode}</div>
                            </div>
                            <div class="card-actions">
                              <button type="button" class="btn btn-secondary btn-sm" @click=${() => this.handleCopyOneTimeCode(webLogin.oneTimeCode!)}>
                                ${this.copiedCode ? msg('Copied!') : msg('Copy code')}
                              </button>
                              ${
                                webLogin.verificationUrl
                                  ? html`
                                      <button type="button" class="btn btn-primary btn-sm" @click=${() => void openExternalUrl(webLogin.verificationUrl!)}>
                                        ${msg('Open verification page')}
                                      </button>
                                    `
                                  : nothing
                              }
                            </div>
                          </div>
                        `
                      : nothing
                  }
                `
              : html`
                  <div class="form-actions">
                    <button type="button" class="btn btn-primary" @click=${() => this.handleStartWebLogin(status)}>${msg('Start Web Login')}</button>
                  </div>
                `
            : status.info.supportsTokenLogin
              ? html`
                  <form @submit=${(e: Event) => this.handleTokenLogin(status, e)}>
                    <div class="form-group">
                      <label for="cli-login-token">${msg('Personal Access Token')}</label>
                      <input
                        id="cli-login-token"
                        type="password"
                        autocomplete="off"
                        .value=${this.loginToken}
                        ?disabled=${this.tokenSubmitting}
                        @input=${(e: Event) => {
                          this.loginToken = (e.target as HTMLInputElement).value
                        }}
                      />
                    </div>
                    <div class="form-actions" style="margin-top: var(--spacing-sm);">
                      <button type="submit" class="btn btn-primary" ?disabled=${this.tokenSubmitting || !this.loginToken.trim()}>
                        ${this.tokenSubmitting ? msg('Signing in...') : msg('Sign in with token')}
                      </button>
                    </div>
                  </form>
                `
              : nothing
        }
      </div>
    `
  }

  private renderCliAccountCard(status: SystemCliProviderStatus, account: SystemCliAccount) {
    const accountKey = `${status.info.id}:${account.host}:${account.username}`
    const isSwitching = this.switchingAccountKey === accountKey
    const isLoggingOut = this.loggingOutAccountKey === accountKey

    return html`
      <div class="account-card" data-testid="cli-account-card">
        <div class="card-header">
          <div class="card-title-row">
            <span class="username">@${account.username}</span>
            ${account.active ? html`<span class="badge success">${msg('Active')}</span>` : nothing}
            ${account.state === 'invalid' ? html`<span class="badge error">${msg('Invalid')}</span>` : nothing}
          </div>
          <div class="card-actions">
            ${
              !account.active && status.info.supportsSwitchActive
                ? html`
                    <button type="button" class="btn btn-secondary btn-sm" ?disabled=${isSwitching || isLoggingOut} @click=${() => this.handleSwitchActive(status, account)}>
                      ${isSwitching ? msg('Switching...') : msg('Set active')}
                    </button>
                  `
                : nothing
            }
            ${
              status.info.integrationType
                ? html`
                    <button type="button" class="btn btn-secondary btn-sm" ?disabled=${isSwitching || isLoggingOut} @click=${() => this.handleImportToProfiles(status, account)}>
                      ${msg('Import to Profiles & Accounts')}
                    </button>
                  `
                : nothing
            }
            <button type="button" class="btn btn-danger btn-sm" ?disabled=${isSwitching || isLoggingOut} @click=${() => this.handleLogoutAccount(status, account)}>
              ${isLoggingOut ? msg('Logging out...') : msg('Log out')}
            </button>
          </div>
        </div>

        <div class="meta-row">
          ${account.gitProtocol ? html`<span>${msg(str`Protocol: ${account.gitProtocol}`)}</span>` : nothing}
          ${account.tokenPreview ? html`<span class="badge mono">${account.tokenPreview}</span>` : nothing}
          ${account.tokenSource ? html`<span>${msg(str`Source: ${account.tokenSource}`)}</span>` : nothing}
        </div>

        ${
          account.scopes.length > 0
            ? html`
                <div class="scopes-row">
                  ${account.scopes.map(scope => html`<span class="scope-tag">${scope}</span>`)}
                </div>
              `
            : nothing
        }

        ${
          account.state === 'invalid'
            ? html`
                <div class="status-banner error" role="alert">
                  <span>${account.errorMessage || msg('This account credential is invalid or expired.')}</span>
                </div>
              `
            : nothing
        }
      </div>
    `
  }

  private renderCliProviderTab(status: SystemCliProviderStatus) {
    const canLogin = status.info.supportsWebLogin || status.info.supportsTokenLogin
    const isAdding = this.addAccountProviderId === status.info.id
    const grouped = groupAccountsByHost(status.accounts)

    return html`
      <div class="section-toolbar">
        <div class="provider-meta">
          <span class="provider-title">${status.info.displayName} (${status.info.cliName})</span>
          ${status.installed && status.version ? html`<span class="badge mono">${status.version}</span>` : nothing}
        </div>
        <div class="toolbar-actions">
          ${
            status.installed && canLogin && !isAdding
              ? html`<button type="button" class="btn btn-primary btn-sm" @click=${() => this.openAddAccountPanel(status)}>${msg('Add account')}</button>`
              : nothing
          }
          <button type="button" class="btn btn-secondary btn-sm" ?disabled=${this.cliLoading} @click=${() => this.loadCliProviders()}>${msg('Refresh')}</button>
        </div>
      </div>

      ${status.error ? html`<div class="status-banner warning" role="alert"><span>${status.error}</span></div>` : nothing}

      ${
        !status.installed
          ? html`
              <div class="info-card" data-testid="cli-not-installed">
                <strong>${msg(str`${status.info.displayName} (${status.info.cliName}) is not installed.`)}</strong>
                <span>${msg('Install the CLI on your system to manage its authenticated accounts from Gitduda.')}</span>
                <div class="info-card-actions">
                  ${
                    status.info.installUrl
                      ? html`
                          <button type="button" class="btn btn-primary btn-sm" @click=${() => void openExternalUrl(status.info.installUrl)}>
                            ${msg(str`Install ${status.info.cliName}`)}
                          </button>
                        `
                      : nothing
                  }
                  <button type="button" class="btn btn-secondary btn-sm" ?disabled=${this.cliLoading} @click=${() => this.loadCliProviders()}>
                    ${msg('Check again')}
                  </button>
                </div>
              </div>
            `
          : html`
              ${isAdding ? this.renderAddAccountPanel(status) : nothing}
              ${
                status.accounts.length === 0
                  ? html`
                      <div class="empty-state" data-testid="cli-empty-accounts">
                        <p>${msg(str`No authenticated accounts found in ${status.info.cliName}.`)}</p>
                        ${
                          canLogin && !isAdding
                            ? html`<button type="button" class="btn btn-primary btn-sm" @click=${() => this.openAddAccountPanel(status)}>${msg('Add account')}</button>`
                            : nothing
                        }
                      </div>
                    `
                  : grouped.map(
                      group => html`
                        <div class="host-group" data-testid="cli-host-group">
                          <div class="host-group-title">${group.host}</div>
                          <div class="account-list">${group.accounts.map(account => this.renderCliAccountCard(status, account))}</div>
                        </div>
                      `,
                    )
              }
            `
      }
    `
  }

  private renderCredentialCard(entry: SystemGitCredentialEntry) {
    const isEditing = this.editingCredentialHost === entry.host
    const key = `${entry.protocol}:${entry.host}`
    const isErasing = this.erasingCredentialKey === key

    return html`
      <div class="credential-card" data-testid="https-credential-card">
        <div class="card-header">
          <div class="card-title-row">
            <span class="username">${entry.host}</span>
            <span class="badge mono">${entry.protocol}</span>
            ${
              entry.error
                ? html`<span class="badge error">${msg('Blocked / Error')}</span>`
                : entry.hasCredential
                  ? html`<span class="badge success">${entry.username ? msg(str`@${entry.username}`) : msg('Saved')}</span>`
                  : html`<span class="badge">${msg('No credential')}</span>`
            }
          </div>
          <div class="card-actions">
            <button type="button" class="btn btn-secondary btn-sm" ?disabled=${isErasing} @click=${() => this.openCredentialEdit(entry)}>
              ${entry.hasCredential ? msg('Update') : msg('Save')}
            </button>
            ${
              entry.hasCredential
                ? html`
                    <button type="button" class="btn btn-danger btn-sm" ?disabled=${isErasing} @click=${() => this.handleEraseCredential(entry)}>
                      ${isErasing ? msg('Erasing...') : msg('Erase')}
                    </button>
                  `
                : nothing
            }
          </div>
        </div>

        ${entry.error ? html`<div class="status-banner error" role="alert"><span>${entry.error}</span></div>` : nothing}

        ${
          isEditing
            ? html`
                <form class="inline-panel" @submit=${this.handleSaveCredential} data-testid="https-credential-form">
                  <div class="form-grid">
                    <div class="form-group">
                      <label for="cred-username">${msg('Username')}</label>
                      <input
                        id="cred-username"
                        type="text"
                        .value=${this.editingCredentialUsername}
                        ?disabled=${this.savingCredential}
                        @input=${(e: Event) => {
                          this.editingCredentialUsername = (e.target as HTMLInputElement).value
                        }}
                      />
                    </div>
                    <div class="form-group">
                      <label for="cred-secret">${msg('Token or password')}</label>
                      <input
                        id="cred-secret"
                        type="password"
                        autocomplete="off"
                        .value=${this.editingCredentialSecret}
                        ?disabled=${this.savingCredential}
                        @input=${(e: Event) => {
                          this.editingCredentialSecret = (e.target as HTMLInputElement).value
                        }}
                      />
                    </div>
                  </div>
                  ${this.credentialFormError ? html`<div class="status-banner error" role="alert"><span>${this.credentialFormError}</span></div>` : nothing}
                  <div class="form-actions">
                    <button type="button" class="btn btn-secondary btn-sm" ?disabled=${this.savingCredential} @click=${this.cancelCredentialEdit}>${msg('Cancel')}</button>
                    <button type="submit" class="btn btn-primary btn-sm" ?disabled=${this.savingCredential || !this.editingCredentialUsername.trim() || !this.editingCredentialSecret}>
                      ${this.savingCredential ? msg('Saving...') : msg('Save credential')}
                    </button>
                  </div>
                </form>
              `
            : nothing
        }
      </div>
    `
  }

  private renderHttpsTab() {
    const overview = this.httpsOverview
    const extraCustomEntry =
      this.customHostEntry && !overview?.entries.some(entry => entry.host === this.customHostEntry!.host && entry.protocol === this.customHostEntry!.protocol)
        ? this.customHostEntry
        : null

    return html`
      <div class="section-toolbar">
        <div class="provider-meta">
          <span class="provider-title">${msg('Git HTTPS Credentials')}</span>
        </div>
        <div class="toolbar-actions">
          <button type="button" class="btn btn-secondary btn-sm" ?disabled=${this.httpsLoading} @click=${() => this.loadHttpsCredentials()}>${msg('Refresh')}</button>
        </div>
      </div>

      ${
        this.httpsLoading && !overview
          ? html`
              <div class="loading-indicator" role="status" aria-live="polite">
                <div class="spinner"></div>
                <span>${msg('Inspecting Git HTTPS credentials...')}</span>
              </div>
            `
          : nothing
      }

      ${this.httpsError ? html`<div class="status-banner error" role="alert"><span>${this.httpsError}</span></div>` : nothing}

      ${
        overview
          ? html`
              <div class="overview-box" data-testid="https-overview">
                <div class="overview-row">
                  <strong>${msg('Credential helpers:')}</strong>
                  ${
                    overview.configuredHelpers.length > 0
                      ? overview.configuredHelpers.map(helper => html`<span class="badge mono">${helper}</span>`)
                      : html`<span>${msg('None configured')}</span>`
                  }
                </div>
                <div class="overview-row">
                  <strong>${msg('Git Credential Manager:')}</strong>
                  ${
                    overview.gcmAvailable
                      ? html`<span class="badge success">${overview.gcmVersion ? msg(str`Available (${overview.gcmVersion})`) : msg('Available')}</span>`
                      : html`<span class="badge">${msg('Not detected')}</span>`
                  }
                </div>
              </div>

              <form class="inline-panel" @submit=${this.handleInspectCustomHost}>
                <label for="custom-credential-host"><strong>${msg('Inspect or manage another host')}</strong></label>
                <div class="custom-host-row">
                  <input
                    id="custom-credential-host"
                    type="text"
                    placeholder="git.example.com"
                    .value=${this.customHostInput}
                    ?disabled=${this.customHostLoading}
                    @input=${(e: Event) => {
                      this.customHostInput = (e.target as HTMLInputElement).value
                    }}
                  />
                  <button type="submit" class="btn btn-secondary btn-sm" ?disabled=${this.customHostLoading}>
                    ${this.customHostLoading ? msg('Inspecting...') : msg('Inspect')}
                  </button>
                </div>
                ${this.customHostError ? html`<div class="status-banner error" role="alert"><span>${this.customHostError}</span></div>` : nothing}
                ${extraCustomEntry ? this.renderCredentialCard(extraCustomEntry) : nothing}
              </form>

              <div class="credential-list">
                ${overview.entries.map(entry => this.renderCredentialCard(entry))}
              </div>
            `
          : nothing
      }
    `
  }

  render() {
    const tabs = [
      ...this.providers.map(provider => ({
        id: providerTabId(provider.info.id),
        label: `${provider.info.displayName} (${provider.info.cliName})`,
      })),
      {
        id: HTTPS_TAB_ID,
        label: msg('Git HTTPS Credentials'),
      },
    ]
    const currentTab = tabs.some(t => t.id === this.activeTab) ? this.activeTab : (tabs[0]?.id ?? HTTPS_TAB_ID)
    const activeProvider = this.providers.find(provider => providerTabId(provider.info.id) === currentTab) ?? null

    return html`
      <gn-modal modalTitle=${msg('System Git Accounts')} ?open=${this.open} @close=${this.handleClose}>
        <div class="content">
          ${
            this.cliError
              ? html`
                  <div class="status-banner error" role="alert">
                    <span>${this.cliError}</span>
                    <button type="button" class="btn btn-sm" @click=${() => this.loadCliProviders()}>${msg('Retry')}</button>
                  </div>
                `
              : nothing
          }

          <div class="tabs" role="tablist" aria-label=${msg('System Git Accounts')} @keydown=${this.handleTabKeyDown}>
            ${tabs.map(
              tab => html`
                <button
                  id="sysacc-tab-${tab.id}"
                  type="button"
                  class="tab ${currentTab === tab.id ? 'active' : ''}"
                  role="tab"
                  aria-selected=${currentTab === tab.id ? 'true' : 'false'}
                  aria-controls="sysacc-tabpanel"
                  tabindex=${currentTab === tab.id ? '0' : '-1'}
                  @click=${() => this.switchTab(tab.id)}
                >
                  ${tab.label}
                </button>
              `,
            )}
          </div>

          <div id="sysacc-tabpanel" role="tabpanel" aria-labelledby="sysacc-tab-${currentTab}">
            ${
              this.cliLoading && this.providers.length === 0 && currentTab !== HTTPS_TAB_ID
                ? html`
                    <div class="loading-indicator" role="status" aria-live="polite">
                      <div class="spinner"></div>
                      <span>${msg('Detecting system Git CLIs...')}</span>
                    </div>
                  `
                : currentTab === HTTPS_TAB_ID
                  ? this.renderHttpsTab()
                  : activeProvider
                    ? this.renderCliProviderTab(activeProvider)
                    : nothing
            }
          </div>
        </div>
      </gn-modal>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-system-accounts-dialog': GnSystemAccountsDialog
  }
}
