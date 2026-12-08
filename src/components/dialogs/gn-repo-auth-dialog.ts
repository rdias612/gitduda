/**
 * Repository Authentication & SSH Management Dialog (Global)
 *
 * Consolidates repository profile assignments, transport policies, per-repo
 * SSH key overrides, guided HTTPS <-> SSH remote conversion, and SSH testing
 * across all registered repositories without requiring an open repository tab.
 */

import { css, html, LitElement, nothing } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import { showConfirm } from '../../services/dialog.service.ts'
import * as gitService from '../../services/git.service.ts'
import type { SshKey } from '../../services/git.service.ts'
import { showToast } from '../../services/notification.service.ts'
import * as unifiedProfileService from '../../services/unified-profile.service.ts'
import type { RegisteredRemoteAuthSummary, RegisteredRepositoryAuthSummary } from '../../services/unified-profile.service.ts'
import { dialogs } from '../../stores/dialog.store.ts'
import { repositoryStore } from '../../stores/repository.store.ts'
import { unifiedProfileStore } from '../../stores/unified-profile.store.ts'
import { sharedStyles } from '../../styles/shared-styles.ts'
import type { RemoteTransportPolicy, RepoTransportOverride, UnifiedProfile } from '../../types/unified-profile.types.ts'
import { isTopOverlay, pushOverlay, removeOverlay } from '../../utils/overlay-stack.ts'
import { samePath } from '../../utils/path-compare.ts'

type FilterMode = 'all' | 'ssh' | 'https' | 'issues'

interface RepoDraft {
  policy: RemoteTransportPolicy | ''
  sshKeyPath: string
}

interface ConversionPreview {
  remoteName: string
  fromUrl: string
  toUrl: string
  direction: 'to-ssh' | 'to-https'
  hasSeparatePushUrl: boolean
  pushUrl: string | null
  profileSshHostAlias: string | null
}

interface InlineSshTestState {
  remoteName: string
  target: string
  success: boolean
  message: string
  username?: string | null
}

@customElement('gn-repo-auth-dialog')
export class GnRepoAuthDialog extends LitElement {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: none;
        position: fixed;
        inset: 0;
        z-index: var(--z-modal, 200);
      }

      :host([open]) {
        display: flex;
        align-items: center;
        justify-content: center;
      }

      .overlay {
        position: absolute;
        inset: 0;
        background: rgba(0, 0, 0, 0.52);
        backdrop-filter: blur(2px);
      }

      .dialog {
        position: relative;
        display: flex;
        flex-direction: column;
        width: 960px;
        max-width: 94vw;
        max-height: 88vh;
        background: var(--color-bg-secondary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-lg);
        box-shadow: var(--shadow-lg);
        overflow: hidden;
      }

      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-md);
        padding: var(--spacing-md) var(--spacing-lg);
        border-bottom: 1px solid var(--color-border);
        background: var(--color-bg-tertiary);
      }

      .header-left {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        min-width: 0;
      }

      .header-icon {
        width: 20px;
        height: 20px;
        color: var(--color-primary);
        flex-shrink: 0;
      }

      .title-wrap {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }

      .title {
        font-size: var(--font-size-lg);
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
        margin: 0;
      }

      .subtitle {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .header-actions {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        flex-shrink: 0;
      }

      .close-btn {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        border: none;
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--color-text-secondary);
        cursor: pointer;
        transition: all var(--transition-fast);
      }

      .close-btn:hover {
        background: var(--color-bg-hover);
        color: var(--color-text-primary);
      }

      .close-btn svg {
        width: 16px;
        height: 16px;
      }

      .toolbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm) var(--spacing-lg);
        border-bottom: 1px solid var(--color-border);
        background: var(--color-bg-secondary);
      }

      .search-input {
        flex: 1;
        min-width: 220px;
        padding: var(--spacing-xs) var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-primary);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
      }

      .search-input:focus {
        outline: none;
        border-color: var(--color-primary);
      }

      .filter-chips {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }

      .filter-chip {
        padding: 4px 10px;
        border: 1px solid var(--color-border);
        border-radius: 999px;
        background: var(--color-bg-tertiary);
        color: var(--color-text-secondary);
        font-size: var(--font-size-xs);
        cursor: pointer;
        transition: all var(--transition-fast);
      }

      .filter-chip:hover {
        color: var(--color-text-primary);
        background: var(--color-bg-hover);
      }

      .filter-chip.active {
        background: color-mix(in srgb, var(--color-primary) 18%, transparent);
        border-color: var(--color-primary);
        color: var(--color-primary);
        font-weight: var(--font-weight-semibold);
      }

      .content {
        flex: 1;
        overflow-y: auto;
        padding: var(--spacing-md) var(--spacing-lg);
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
      }

      .btn {
        display: inline-flex;
        align-items: center;
        gap: var(--spacing-xs);
        padding: 6px var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-tertiary);
        color: var(--color-text-primary);
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        cursor: pointer;
        transition: all var(--transition-fast);
        white-space: nowrap;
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

      .btn-danger-outline {
        border-color: color-mix(in srgb, var(--color-error) 45%, transparent);
        color: var(--color-error);
        background: transparent;
      }

      .btn-danger-outline:hover:not(:disabled) {
        background: var(--color-error-bg);
      }

      .btn-link {
        border: none;
        background: transparent;
        color: var(--color-primary);
        padding: 2px 4px;
        font-size: var(--font-size-xs);
        cursor: pointer;
        text-decoration: underline;
      }

      .banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm) var(--spacing-md);
        border-radius: var(--radius-md);
        font-size: var(--font-size-sm);
        border: 1px solid var(--color-border);
        background: var(--color-bg-tertiary);
      }

      .banner.error {
        background: var(--color-error-bg);
        border-color: color-mix(in srgb, var(--color-error) 35%, transparent);
        color: var(--color-error);
      }

      .banner.info {
        background: color-mix(in srgb, var(--color-primary) 10%, transparent);
        border-color: color-mix(in srgb, var(--color-primary) 30%, transparent);
        color: var(--color-text-primary);
      }

      .banner.success {
        background: color-mix(in srgb, var(--color-success) 12%, transparent);
        border-color: color-mix(in srgb, var(--color-success) 35%, transparent);
        color: var(--color-success);
      }

      .banner.warning {
        background: var(--color-warning-bg);
        border-color: color-mix(in srgb, var(--color-warning) 35%, transparent);
        color: var(--color-warning);
      }

      .loading-state,
      .empty-state {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        text-align: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-xl) var(--spacing-lg);
        color: var(--color-text-secondary);
        background: var(--color-bg-tertiary);
        border: 1px dashed var(--color-border);
        border-radius: var(--radius-md);
      }

      .spinner {
        width: 24px;
        height: 24px;
        border: 2px solid var(--color-border);
        border-top-color: var(--color-primary);
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
      }

      @keyframes spin {
        to {
          transform: rotate(360deg);
        }
      }

      .repo-list {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
      }

      .repo-card {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
        padding: var(--spacing-md);
        background: var(--color-bg-tertiary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
      }

      .repo-card.has-issue {
        border-color: color-mix(in srgb, var(--color-warning) 50%, var(--color-border));
      }

      .repo-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: var(--spacing-md);
        flex-wrap: wrap;
      }

      .repo-identity {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
        flex: 1;
      }

      .repo-title-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        flex-wrap: wrap;
      }

      .repo-name {
        font-size: var(--font-size-base);
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
      }

      .repo-path {
        font-family: var(--font-mono);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        word-break: break-all;
      }

      .badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 7px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: var(--font-weight-medium);
        border: 1px solid var(--color-border);
        background: var(--color-bg-secondary);
        color: var(--color-text-secondary);
        white-space: nowrap;
      }

      .badge.source {
        text-transform: lowercase;
      }

      .badge.ssh {
        background: color-mix(in srgb, var(--color-primary) 14%, transparent);
        color: var(--color-primary);
        border-color: color-mix(in srgb, var(--color-primary) 30%, transparent);
      }

      .badge.https {
        background: color-mix(in srgb, var(--color-success) 14%, transparent);
        color: var(--color-success);
        border-color: color-mix(in srgb, var(--color-success) 30%, transparent);
      }

      .badge.warn {
        background: var(--color-warning-bg);
        color: var(--color-warning);
        border-color: color-mix(in srgb, var(--color-warning) 35%, transparent);
      }

      .badge.error {
        background: var(--color-error-bg);
        color: var(--color-error);
        border-color: color-mix(in srgb, var(--color-error) 35%, transparent);
      }

      .profile-control {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 220px;
      }

      .control-label {
        font-size: 11px;
        font-weight: var(--font-weight-medium);
        color: var(--color-text-secondary);
      }

      .form-select {
        width: 100%;
        padding: 6px var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-secondary);
        color: var(--color-text-primary);
        font-size: var(--font-size-xs);
      }

      .form-select:focus {
        outline: none;
        border-color: var(--color-primary);
      }

      .remotes-box {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: var(--spacing-sm);
        background: var(--color-bg-secondary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
      }

      .remotes-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-xs);
      }

      .remote-row {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: var(--spacing-sm);
        padding: 6px 0;
        border-top: 1px solid color-mix(in srgb, var(--color-border) 60%, transparent);
      }

      .remote-row:first-of-type {
        border-top: none;
        padding-top: 0;
      }

      .remote-main {
        display: flex;
        flex-direction: column;
        gap: 3px;
        min-width: 0;
        flex: 1;
      }

      .remote-title-line {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }

      .remote-name {
        font-weight: var(--font-weight-semibold);
        font-size: var(--font-size-xs);
        color: var(--color-text-primary);
      }

      .remote-url {
        font-family: var(--font-mono);
        font-size: 11px;
        color: var(--color-text-secondary);
        word-break: break-all;
      }

      .push-url-warning {
        font-size: 11px;
        color: var(--color-warning);
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }

      .remote-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }

      .auth-controls-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: var(--spacing-sm);
      }

      .auth-field {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }

      .origin-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .origin-badges {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }

      .repo-actions-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
        padding-top: var(--spacing-xs);
        border-top: 1px solid color-mix(in srgb, var(--color-border) 60%, transparent);
      }

      .action-group {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        flex-wrap: wrap;
      }

      .convert-panel {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: var(--spacing-sm);
        background: color-mix(in srgb, var(--color-warning) 10%, var(--color-bg-secondary));
        border: 1px solid color-mix(in srgb, var(--color-warning) 45%, transparent);
        border-radius: var(--radius-sm);
        font-size: var(--font-size-xs);
      }

      .convert-panel-title {
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
      }

      .convert-urls {
        font-family: var(--font-mono);
        font-size: 11px;
        color: var(--color-text-secondary);
        display: flex;
        flex-direction: column;
        gap: 2px;
        word-break: break-all;
      }

      .convert-actions {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        justify-content: flex-end;
      }

      .inline-message {
        padding: 6px var(--spacing-sm);
        border-radius: var(--radius-sm);
        font-size: var(--font-size-xs);
        border: 1px solid var(--color-border);
      }

      .inline-message.error {
        background: var(--color-error-bg);
        border-color: color-mix(in srgb, var(--color-error) 35%, transparent);
        color: var(--color-error);
      }

      .inline-message.success {
        background: color-mix(in srgb, var(--color-success) 12%, transparent);
        border-color: color-mix(in srgb, var(--color-success) 35%, transparent);
        color: var(--color-success);
      }

      .inline-message.info {
        background: color-mix(in srgb, var(--color-primary) 10%, transparent);
        border-color: color-mix(in srgb, var(--color-primary) 30%, transparent);
        color: var(--color-text-primary);
      }

      .footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm) var(--spacing-lg);
        border-top: 1px solid var(--color-border);
        background: var(--color-bg-tertiary);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }
    `,
  ]

  @property({ type: Boolean, reflect: true }) open = false

  @state() private loading = false
  @state() private error: string | null = null
  @state() private repositories: RegisteredRepositoryAuthSummary[] = []
  @state() private sshKeys: SshKey[] = []
  @state() private profiles: UnifiedProfile[] = []

  @state() private searchQuery = ''
  @state() private filterMode: FilterMode = 'all'
  @state() private drafts: Record<string, RepoDraft> = {}
  @state() private expandedRemotes: Record<string, boolean> = {}
  @state() private conversionPreviews: Record<string, ConversionPreview | null> = {}
  @state() private testResults: Record<string, InlineSshTestState | null> = {}
  @state() private removalNotices: Record<string, string | null> = {}

  @state() private savingRepo: string | null = null
  @state() private removingKeyRepo: string | null = null
  @state() private convertingRepo: string | null = null
  @state() private testingRepo: string | null = null
  @state() private assigningRepo: string | null = null
  @state() private pruningStale = false

  private loadGeneration = 0
  private unsubscribeProfileStore: (() => void) | null = null

  connectedCallback(): void {
    super.connectedCallback()
    document.addEventListener('keydown', this.handleKeyDown)
    this.profiles = unifiedProfileStore.getState().profiles
    this.unsubscribeProfileStore = unifiedProfileStore.subscribe(state => {
      this.profiles = state.profiles
    })
  }

  disconnectedCallback(): void {
    super.disconnectedCallback()
    document.removeEventListener('keydown', this.handleKeyDown)
    this.unsubscribeProfileStore?.()
    this.unsubscribeProfileStore = null
    removeOverlay(this)
  }

  override async updated(changedProps: Map<string, unknown>): Promise<void> {
    if (changedProps.has('open')) {
      if (this.open) {
        pushOverlay(this)
        this.error = null
        this.conversionPreviews = {}
        this.testResults = {}
        this.removalNotices = {}
        await this.loadData()
      } else {
        removeOverlay(this)
        this.loadGeneration++
      }
    }
  }

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (!this.open || !isTopOverlay(this)) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      this.close()
    }
  }

  private handleOverlayClick(e: MouseEvent): void {
    if (e.target === e.currentTarget) {
      this.close()
    }
  }

  private close(): void {
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }))
  }

  private async loadData(options?: { silent?: boolean }): Promise<void> {
    const gen = ++this.loadGeneration
    if (!options?.silent) {
      this.loading = true
    }
    this.error = null

    try {
      if (!unifiedProfileStore.getState().config) {
        await unifiedProfileService.loadUnifiedProfiles().catch(() => {})
      }
      if (gen !== this.loadGeneration) return

      this.profiles = unifiedProfileStore.getState().profiles

      const openRepoPaths = repositoryStore.getState().openRepositories.map(r => r.repository.path)
      const recentRepoPaths = repositoryStore.getState().recentRepositories.map(r => r.path)

      const [reposResult, sshKeysResult] = await Promise.allSettled([
        unifiedProfileService.inspectRegisteredRepositoriesAuth(openRepoPaths, recentRepoPaths),
        gitService.getSshKeys(),
      ])

      if (gen !== this.loadGeneration) return

      if (sshKeysResult.status === 'fulfilled' && sshKeysResult.value.success && sshKeysResult.value.data) {
        this.sshKeys = sshKeysResult.value.data
      } else {
        this.sshKeys = []
      }

      if (reposResult.status === 'fulfilled') {
        this.repositories = reposResult.value
        const nextDrafts: Record<string, RepoDraft> = {}
        for (const repo of reposResult.value) {
          nextDrafts[repo.path] = {
            policy: repo.overrideConfig?.policy ?? '',
            sshKeyPath: repo.overrideConfig?.sshKeyPath ?? '',
          }
        }
        this.drafts = nextDrafts
      } else {
        this.repositories = []
        this.error = reposResult.reason instanceof Error ? reposResult.reason.message : 'Failed to inspect repository authentication'
      }
    } catch (err) {
      if (gen !== this.loadGeneration) return
      this.repositories = []
      this.error = err instanceof Error ? err.message : 'Failed to inspect repository authentication'
    } finally {
      if (gen === this.loadGeneration) {
        this.loading = false
      }
    }
  }

  private getDraft(repo: RegisteredRepositoryAuthSummary): RepoDraft {
    return (
      this.drafts[repo.path] ?? {
        policy: repo.overrideConfig?.policy ?? '',
        sshKeyPath: repo.overrideConfig?.sshKeyPath ?? '',
      }
    )
  }

  private updateDraft(repo: RegisteredRepositoryAuthSummary, patch: Partial<RepoDraft>): void {
    const current = this.getDraft(repo)
    this.drafts = {
      ...this.drafts,
      [repo.path]: {
        ...current,
        ...patch,
      },
    }
  }

  private buildOverridePayload(draft: RepoDraft): RepoTransportOverride | null {
    const policy = draft.policy || null
    const sshKeyPath = draft.sshKeyPath.trim() || null
    if (policy === null && sshKeyPath === null) {
      return null
    }
    return { policy, sshKeyPath }
  }

  private repoHasIssue(repo: RegisteredRepositoryAuthSummary): boolean {
    return (
      !repo.existsOnDisk ||
      !repo.isValidRepo ||
      Boolean(repo.error) ||
      repo.remotes.some(remote => Boolean(remote.blockingError) || remote.credentialSource === 'none')
    )
  }

  private getFilteredRepositories(): RegisteredRepositoryAuthSummary[] {
    const query = this.searchQuery.trim().toLowerCase()

    return this.repositories.filter(repo => {
      if (this.filterMode === 'ssh') {
        const hasSsh = repo.remotes.some(r => r.protocol === 'ssh' || r.effectiveTransport === 'ssh')
        if (!hasSsh) return false
      } else if (this.filterMode === 'https') {
        const hasHttps = repo.remotes.some(r => r.protocol === 'https' || r.effectiveTransport === 'https')
        if (!hasHttps) return false
      } else if (this.filterMode === 'issues') {
        if (!this.repoHasIssue(repo)) return false
      }

      if (!query) return true

      if (repo.name.toLowerCase().includes(query) || repo.path.toLowerCase().includes(query)) {
        return true
      }

      return repo.remotes.some(
        r =>
          r.remoteName.toLowerCase().includes(query) ||
          r.remoteUrl.toLowerCase().includes(query) ||
          (r.pushUrl?.toLowerCase().includes(query) ?? false),
      )
    })
  }

  private emitRepoEvent(eventName: 'remotes-changed' | 'repo-auth-changed', repositoryPath: string): void {
    this.dispatchEvent(
      new CustomEvent(eventName, {
        detail: { repositoryPath },
        bubbles: true,
        composed: true,
      }),
    )
  }

  private async handleProfileChange(repo: RegisteredRepositoryAuthSummary, selectedProfileId: string): Promise<void> {
    if (this.assigningRepo) return
    this.assigningRepo = repo.path

    try {
      if (selectedProfileId) {
        await unifiedProfileService.assignUnifiedProfileToRepository(repo.path, selectedProfileId)
        showToast(`Assigned profile to ${repo.name}`, 'success')
      } else {
        await unifiedProfileService.unassignUnifiedProfileFromRepository(repo.path)
        showToast(`Cleared manual profile assignment for ${repo.name}`, 'success')
      }

      const activeRepoPath = unifiedProfileStore.getState().currentRepositoryPath
      if (activeRepoPath && samePath(activeRepoPath, repo.path)) {
        await unifiedProfileService.loadUnifiedProfileForRepository(activeRepoPath).catch(() => {})
      }

      await this.loadData({ silent: true })
      this.emitRepoEvent('repo-auth-changed', repo.path)
    } catch (err) {
      showToast(`Failed to update profile assignment: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error')
    } finally {
      this.assigningRepo = null
    }
  }

  private async handleSaveOverride(repo: RegisteredRepositoryAuthSummary): Promise<void> {
    if (this.savingRepo) return
    this.savingRepo = repo.path

    try {
      const payload = this.buildOverridePayload(this.getDraft(repo))
      await unifiedProfileService.setRepoTransportOverride(repo.path, payload)
      this.removalNotices = { ...this.removalNotices, [repo.path]: null }
      await this.loadData({ silent: true })
      this.emitRepoEvent('repo-auth-changed', repo.path)
      showToast(`Saved authentication override for ${repo.name}`, 'success')
    } catch (err) {
      showToast(`Failed to save override: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error')
    } finally {
      this.savingRepo = null
    }
  }

  private describeInheritedOrigin(repo: RegisteredRepositoryAuthSummary | undefined): string {
    if (!repo) return 'profile or system defaults'
    const primary = repo.remotes[0]
    if (!primary) {
      return repo.effectiveProfileName ? `profile "${repo.effectiveProfileName}"` : 'system SSH defaults'
    }
    switch (primary.credentialSource) {
      case 'profile-ssh-key':
        return repo.effectiveProfileName ? `profile "${repo.effectiveProfileName}" SSH key` : 'profile SSH key'
      case 'https-profile-token':
        return repo.effectiveProfileName ? `profile "${repo.effectiveProfileName}" HTTPS token` : 'profile HTTPS token'
      case 'ssh-config':
        return '~/.ssh/config'
      case 'ssh-agent':
        return 'ssh-agent'
      case 'default-key':
        return 'default ~/.ssh key'
      case 'manual-core-ssh-command':
        return 'core.sshCommand / GIT_SSH_COMMAND'
      default:
        return repo.effectiveProfileName ? `profile "${repo.effectiveProfileName}" or system defaults` : 'system defaults'
    }
  }

  private async handleRemoveRepoSshKey(repo: RegisteredRepositoryAuthSummary): Promise<void> {
    if (this.removingKeyRepo || !repo.overrideConfig?.sshKeyPath) return
    this.removingKeyRepo = repo.path

    try {
      const preservedPolicy = repo.overrideConfig.policy ?? null
      const payload: RepoTransportOverride | null = preservedPolicy !== null ? { policy: preservedPolicy, sshKeyPath: null } : null
      await unifiedProfileService.setRepoTransportOverride(repo.path, payload)
      await this.loadData({ silent: true })

      const updatedRepo = this.repositories.find(r => samePath(r.path, repo.path))
      const inheritedOrigin = this.describeInheritedOrigin(updatedRepo)
      const notice = `Repository SSH key override cleared (files in ~/.ssh were not modified). Now inheriting from ${inheritedOrigin}.`

      this.removalNotices = { ...this.removalNotices, [repo.path]: notice }
      this.emitRepoEvent('repo-auth-changed', repo.path)
      showToast(`Removed repository SSH key override for ${repo.name}`, 'success')
    } catch (err) {
      showToast(`Failed to remove repository SSH key: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error')
    } finally {
      this.removingKeyRepo = null
    }
  }

  private startConversionPreview(repo: RegisteredRepositoryAuthSummary, remote: RegisteredRemoteAuthSummary, direction: 'to-ssh' | 'to-https'): void {
    const toUrl = direction === 'to-ssh' ? remote.suggestedSshUrl : remote.canonicalHttpsUrl
    if (!toUrl) return
    this.conversionPreviews = {
      ...this.conversionPreviews,
      [repo.path]: {
        remoteName: remote.remoteName,
        fromUrl: remote.remoteUrl,
        toUrl,
        direction,
        hasSeparatePushUrl: remote.hasSeparatePushUrl,
        pushUrl: remote.pushUrl,
        profileSshHostAlias: remote.profileSshHostAlias,
      },
    }
  }

  private getGuidedConversionTarget(repo: RegisteredRepositoryAuthSummary): ConversionPreview | null {
    const explicit = this.conversionPreviews[repo.path]
    if (explicit) return explicit

    const draft = this.getDraft(repo)
    const sshIntended = draft.policy === 'sshOnly' || Boolean(draft.sshKeyPath.trim())

    for (const remote of repo.remotes) {
      const blockedSshOnlyOnHttps = remote.protocol === 'https' && remote.policy === 'sshOnly' && Boolean(remote.blockingError)
      if (remote.protocol === 'https' && remote.suggestedSshUrl && (sshIntended || blockedSshOnlyOnHttps)) {
        return {
          remoteName: remote.remoteName,
          fromUrl: remote.remoteUrl,
          toUrl: remote.suggestedSshUrl,
          direction: 'to-ssh',
          hasSeparatePushUrl: remote.hasSeparatePushUrl,
          pushUrl: remote.pushUrl,
          profileSshHostAlias: remote.profileSshHostAlias,
        }
      }
    }

    return null
  }

  private async handleSaveAndConvertRemote(repo: RegisteredRepositoryAuthSummary, preview: ConversionPreview): Promise<void> {
    if (this.convertingRepo) return
    this.convertingRepo = repo.path

    try {
      const payload = this.buildOverridePayload(this.getDraft(repo))
      await unifiedProfileService.setRepoTransportOverride(repo.path, payload)

      const result = await gitService.setRemoteUrl(repo.path, preview.remoteName, preview.toUrl, false)
      if (!result.success) {
        await this.loadData({ silent: true })
        this.emitRepoEvent('repo-auth-changed', repo.path)
        showToast(`Override saved, but failed to convert remote "${preview.remoteName}": ${result.error?.message ?? 'Unknown error'}`, 'error')
        return
      }

      this.conversionPreviews = { ...this.conversionPreviews, [repo.path]: null }
      await this.loadData({ silent: true })
      this.emitRepoEvent('remotes-changed', repo.path)
      this.emitRepoEvent('repo-auth-changed', repo.path)
      showToast(`Saved override and converted "${preview.remoteName}" to ${preview.direction === 'to-ssh' ? 'SSH' : 'HTTPS'}`, 'success')
    } catch (err) {
      showToast(`Failed to save and convert remote: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error')
    } finally {
      this.convertingRepo = null
    }
  }

  private getTestableRemote(repo: RegisteredRepositoryAuthSummary): RegisteredRemoteAuthSummary | null {
    const sshRemote = repo.remotes.find(r => r.protocol === 'ssh')
    if (sshRemote) return sshRemote
    return repo.remotes.find(r => Boolean(r.suggestedSshUrl)) ?? null
  }

  private async handleTestSsh(repo: RegisteredRepositoryAuthSummary, targetRemote?: RegisteredRemoteAuthSummary): Promise<void> {
    if (this.testingRepo) return
    const remote = targetRemote ?? this.getTestableRemote(repo)
    if (!remote) return

    const sshTarget = remote.protocol === 'ssh' ? remote.remoteUrl : remote.suggestedSshUrl
    if (!sshTarget) return

    this.testingRepo = repo.path
    try {
      const result = await gitService.testSshConnection(sshTarget, {
        identityKeyPath: remote.effectiveSshKeyPath,
      })

      if (result.success && result.data) {
        this.testResults = {
          ...this.testResults,
          [repo.path]: {
            remoteName: remote.remoteName,
            target: result.data.host || sshTarget,
            success: result.data.success,
            message: result.data.message,
            username: result.data.username,
          },
        }
      } else {
        this.testResults = {
          ...this.testResults,
          [repo.path]: {
            remoteName: remote.remoteName,
            target: sshTarget,
            success: false,
            message: result.error?.message || 'SSH connection test failed',
          },
        }
      }
    } catch (err) {
      this.testResults = {
        ...this.testResults,
        [repo.path]: {
          remoteName: remote.remoteName,
          target: sshTarget,
          success: false,
          message: err instanceof Error ? err.message : 'SSH connection test failed',
        },
      }
    } finally {
      this.testingRepo = null
    }
  }

  private async handlePreviewAndCleanUp(): Promise<void> {
    if (this.pruningStale) return
    this.pruningStale = true

    try {
      const preview = await unifiedProfileService.pruneStaleRepositoryMappings(true)
      const uniquePaths = Array.from(new Set([...preview.staleAssignmentPaths, ...preview.staleOverridePaths]))

      if (uniquePaths.length === 0) {
        showToast('No stale profile assignments or transport overrides found for missing repositories.', 'info')
        return
      }

      const details: string[] = []
      if (preview.staleAssignmentPaths.length > 0) {
        details.push(`Profile assignments (${preview.staleAssignmentPaths.length}):\n${preview.staleAssignmentPaths.map(p => `• ${p}`).join('\n')}`)
      }
      if (preview.staleOverridePaths.length > 0) {
        details.push(`Transport overrides (${preview.staleOverridePaths.length}):\n${preview.staleOverridePaths.map(p => `• ${p}`).join('\n')}`)
      }

      const confirmed = await showConfirm(
        'Clean Up Stale Repository Mappings',
        `Remove ${uniquePaths.length} stale mapping${uniquePaths.length === 1 ? '' : 's'} for repositories missing on disk?\n\n${details.join('\n\n')}`,
        'warning',
      )
      if (!confirmed) {
        return
      }

      const result = await unifiedProfileService.pruneStaleRepositoryMappings(false, uniquePaths)
      await this.loadData({ silent: true })
      this.dispatchEvent(
        new CustomEvent('repo-auth-changed', {
          detail: { repositoryPath: null },
          bubbles: true,
          composed: true,
        }),
      )
      showToast(`Cleaned up ${result.removedCount} stale repository mapping${result.removedCount === 1 ? '' : 's'}`, 'success')
    } catch (err) {
      showToast(`Failed to clean up stale mappings: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error')
    } finally {
      this.pruningStale = false
    }
  }

  private getAuthBadge(remote: RegisteredRemoteAuthSummary): { label: string; cssClass: string } {
    if (remote.blockingError) {
      return {
        label: remote.effectiveTransport === 'https' ? 'HTTPS · Blocked' : 'SSH · Blocked',
        cssClass: 'error',
      }
    }

    switch (remote.credentialSource) {
      case 'repo-override-key':
        return { label: 'SSH · Repo Key', cssClass: 'ssh' }
      case 'profile-ssh-key':
        return { label: 'SSH · Profile Key', cssClass: 'ssh' }
      case 'ssh-config':
        return { label: 'SSH · ~/.ssh/config', cssClass: 'ssh' }
      case 'ssh-agent':
        return { label: 'SSH · Agent', cssClass: 'ssh' }
      case 'default-key':
        return { label: 'SSH · Default Key', cssClass: 'ssh' }
      case 'manual-core-ssh-command':
        return { label: 'SSH · Manual', cssClass: 'ssh' }
      case 'https-profile-token':
        return { label: 'HTTPS · Profile', cssClass: 'https' }
      default:
        return {
          label: remote.protocol === 'ssh' ? 'SSH · Unconfigured' : remote.protocol === 'https' ? 'HTTPS · No Token' : 'Other',
          cssClass: 'warn',
        }
    }
  }

  private renderOriginSummary(repo: RegisteredRepositoryAuthSummary) {
    const primary = repo.remotes[0]
    if (!primary) {
      if (repo.effectiveProfileName) {
        return html`
          <div class="origin-badges">
            <span class="badge">Profile: ${repo.effectiveProfileName}</span>
            <button class="btn-link" @click=${() => dialogs.open('profileManager')}>Profiles &amp; Accounts…</button>
          </div>
        `
      }
      return html`<span class="badge">No profile assigned</span>`
    }

    const source = primary.credentialSource
    if (source === 'repo-override-key') {
      return html`
        <div class="origin-badges">
          <span class="badge ssh">Repo Override Key</span>
          ${primary.effectiveSshKeyPath ? html`<code>${primary.effectiveSshKeyPath}</code>` : nothing}
        </div>
      `
    }

    if (source === 'profile-ssh-key' || source === 'https-profile-token') {
      return html`
        <div class="origin-badges">
          <span class="badge ${source === 'profile-ssh-key' ? 'ssh' : 'https'}">Inherited from profile ${repo.effectiveProfileName || 'Default'}</span>
          <button class="btn-link" @click=${() => dialogs.open('profileManager')}>Profiles &amp; Accounts…</button>
        </div>
      `
    }

    if (source === 'ssh-config' || source === 'ssh-agent' || source === 'default-key' || source === 'manual-core-ssh-command') {
      const originLabel =
        source === 'ssh-config'
          ? 'System: ~/.ssh/config'
          : source === 'ssh-agent'
            ? 'System: ssh-agent'
            : source === 'default-key'
              ? 'System: default key'
              : 'System: core.sshCommand'
      return html`
        <div class="origin-badges">
          <span class="badge ssh">${originLabel}</span>
          ${primary.effectiveSshKeyPath ? html`<code>${primary.effectiveSshKeyPath}</code>` : nothing}
          ${repo.effectiveProfileName ? html`<button class="btn-link" @click=${() => dialogs.open('profileManager')}>Profiles &amp; Accounts…</button>` : nothing}
        </div>
      `
    }

    return html`
      <div class="origin-badges">
        <span class="badge warn">No active credential resolved</span>
        ${repo.effectiveProfileName ? html`<button class="btn-link" @click=${() => dialogs.open('profileManager')}>Profiles &amp; Accounts…</button>` : nothing}
      </div>
    `
  }

  private renderRemoteRow(repo: RegisteredRepositoryAuthSummary, remote: RegisteredRemoteAuthSummary) {
    const badge = this.getAuthBadge(remote)
    const canConvertToSsh = repo.existsOnDisk && repo.isValidRepo && remote.protocol === 'https' && Boolean(remote.suggestedSshUrl)
    const canConvertToHttps = repo.existsOnDisk && repo.isValidRepo && remote.protocol === 'ssh' && Boolean(remote.canonicalHttpsUrl)
    const canTestSsh = repo.existsOnDisk && repo.isValidRepo && (remote.protocol === 'ssh' || Boolean(remote.suggestedSshUrl))

    return html`
      <div class="remote-row">
        <div class="remote-main">
          <div class="remote-title-line">
            <span class="remote-name">${remote.remoteName}</span>
            <span class="badge ${badge.cssClass}">${badge.label}</span>
            ${remote.sshHostDetails?.alias ? html`<span class="badge">Host: ${remote.sshHostDetails.alias}</span>` : nothing}
          </div>
          <div class="remote-url">${remote.remoteUrl || '(empty URL)'}</div>
          ${
            remote.hasSeparatePushUrl && remote.pushUrl
              ? html`
                  <div class="push-url-warning">
                    <span class="badge warn">Separate push URL</span>
                    <span>${remote.pushUrl}</span>
                  </div>
                `
              : nothing
          }
          ${remote.blockingError ? html`<div class="inline-message error">${remote.blockingError}</div>` : nothing}
        </div>
        <div class="remote-actions">
          ${
            canTestSsh
              ? html`<button class="btn remote-test-ssh-btn" ?disabled=${this.testingRepo !== null} @click=${() => this.handleTestSsh(repo, remote)}>Test SSH</button>`
              : nothing
          }
          ${
            canConvertToSsh
              ? html`<button class="btn" ?disabled=${this.convertingRepo !== null} @click=${() => this.startConversionPreview(repo, remote, 'to-ssh')}>→ SSH</button>`
              : canConvertToHttps
                ? html`<button class="btn" ?disabled=${this.convertingRepo !== null} @click=${() => this.startConversionPreview(repo, remote, 'to-https')}>→ HTTPS</button>`
                : nothing
          }
        </div>
      </div>
    `
  }

  private renderRemotesSection(repo: RegisteredRepositoryAuthSummary) {
    if (!repo.existsOnDisk) {
      return html`<div class="remotes-box"><span class="subtitle">Repository directory does not exist on disk.</span></div>`
    }
    if (!repo.isValidRepo) {
      return html`<div class="remotes-box"><span class="subtitle">Directory is not a valid Git repository.</span></div>`
    }
    if (repo.remotes.length === 0) {
      return html`<div class="remotes-box"><span class="subtitle">No remote configured</span></div>`
    }

    const isExpanded = Boolean(this.expandedRemotes[repo.path])
    const visibleRemotes = isExpanded ? repo.remotes : [repo.remotes[0]]
    const extraCount = repo.remotes.length - 1

    return html`
      <div class="remotes-box">
        <div class="remotes-header">
          <span class="control-label">Remotes (${repo.remotes.length})</span>
          ${
            extraCount > 0
              ? html`
                  <button
                    class="btn"
                    aria-expanded=${isExpanded ? 'true' : 'false'}
                    @click=${() => {
                      this.expandedRemotes = { ...this.expandedRemotes, [repo.path]: !isExpanded }
                    }}
                  >
                    ${isExpanded ? 'Show primary only' : `+${extraCount}`}
                  </button>
                `
              : nothing
          }
        </div>
        ${visibleRemotes.map(remote => this.renderRemoteRow(repo, remote))}
      </div>
    `
  }

  private renderRepositoryCard(repo: RegisteredRepositoryAuthSummary) {
    const draft = this.getDraft(repo)
    const isHttpsForced = draft.policy === 'httpsProfile'
    const hasUnknownSavedKey = Boolean(draft.sshKeyPath) && !this.sshKeys.some(k => k.path === draft.sshKeyPath)
    const hasExplicitRepoSshKey = Boolean(repo.overrideConfig?.sshKeyPath)
    const conversionPreview = repo.existsOnDisk && repo.isValidRepo ? this.getGuidedConversionTarget(repo) : null
    const testableRemote = repo.existsOnDisk && repo.isValidRepo ? this.getTestableRemote(repo) : null
    const testResult = this.testResults[repo.path]
    const removalNotice = this.removalNotices[repo.path]
    const hasIssue = this.repoHasIssue(repo)

    return html`
      <article class="repo-card ${hasIssue ? 'has-issue' : ''}" data-repo-path=${repo.path}>
        <div class="repo-header">
          <div class="repo-identity">
            <div class="repo-title-row">
              <span class="repo-name">${repo.name}</span>
              ${repo.sources.map(source => html`<span class="badge source">${source}</span>`)}
              ${!repo.existsOnDisk ? html`<span class="badge error">Missing on disk</span>` : !repo.isValidRepo ? html`<span class="badge warn">Not a Git repository</span>` : nothing}
            </div>
            <div class="repo-path">${repo.path}</div>
          </div>

          <div class="profile-control">
            <label class="control-label">Assigned Profile</label>
            <select
              class="form-select profile-select"
              aria-label="Assigned profile for ${repo.name}"
              .value=${repo.assignedProfileId ?? ''}
              ?disabled=${this.assigningRepo !== null}
              @change=${(e: Event) => this.handleProfileChange(repo, (e.target as HTMLSelectElement).value)}
            >
              <option value="" ?selected=${!repo.assignedProfileId}>Auto-detect (${repo.effectiveProfileName ? `using ${repo.effectiveProfileName}` : 'none'})</option>
              ${this.profiles.map(profile => html`<option value=${profile.id} ?selected=${repo.assignedProfileId === profile.id}>${profile.name}</option>`)}
            </select>
          </div>
        </div>

        ${repo.error ? html`<div class="inline-message error">Inspection error: ${repo.error}</div>` : nothing}

        ${this.renderRemotesSection(repo)}

        <div class="auth-controls-grid">
          <div class="auth-field">
            <label class="control-label">Transport Policy</label>
            <select
              class="form-select policy-select"
              aria-label="Transport policy for ${repo.name}"
              .value=${draft.policy}
              ?disabled=${this.savingRepo !== null}
              @change=${(e: Event) => this.updateDraft(repo, { policy: (e.target as HTMLSelectElement).value as RemoteTransportPolicy | '' })}
            >
              <option value="" ?selected=${draft.policy === ''}>Inherit from Profile</option>
              <option value="auto" ?selected=${draft.policy === 'auto'}>Auto (SSH → Profile HTTPS)</option>
              <option value="sshOnly" ?selected=${draft.policy === 'sshOnly'}>SSH Only (Fail-Closed)</option>
              <option value="httpsProfile" ?selected=${draft.policy === 'httpsProfile'}>Force Profile HTTPS</option>
            </select>
          </div>

          <div class="auth-field">
            <label class="control-label">Repository SSH Key (~/.ssh)</label>
            <select
              class="form-select ssh-key-select"
              aria-label="Repository SSH key for ${repo.name}"
              .value=${draft.sshKeyPath}
              ?disabled=${this.savingRepo !== null || isHttpsForced}
              @change=${(e: Event) => this.updateDraft(repo, { sshKeyPath: (e.target as HTMLSelectElement).value })}
            >
              <option value="" ?selected=${draft.sshKeyPath === ''}>Inherit from Profile / System default</option>
              ${hasUnknownSavedKey ? html`<option value=${draft.sshKeyPath} selected>${draft.sshKeyPath}</option>` : nothing}
              ${this.sshKeys.map(key => html`<option value=${key.path} ?selected=${draft.sshKeyPath === key.path}>${key.name} (${key.keyType})</option>`)}
            </select>
          </div>
        </div>

        <div class="origin-row">
          ${this.renderOriginSummary(repo)}
        </div>

        ${
          conversionPreview
            ? html`
                <div class="convert-panel">
                  <div class="convert-panel-title">
                    ${
                      conversionPreview.direction === 'to-ssh'
                        ? `Remote "${conversionPreview.remoteName}" uses HTTPS while SSH is selected or required. Convert fetch URL to SSH?`
                        : `Convert remote "${conversionPreview.remoteName}" fetch URL to HTTPS?`
                    }
                  </div>
                  <div class="convert-urls">
                    <div>From: ${conversionPreview.fromUrl}</div>
                    <div>To: ${conversionPreview.toUrl}</div>
                  </div>
                  ${
                    conversionPreview.direction === 'to-ssh' && conversionPreview.profileSshHostAlias
                      ? html`<div>Uses Profile SSH host alias: ${conversionPreview.profileSshHostAlias}</div>`
                      : nothing
                  }
                  ${
                    conversionPreview.hasSeparatePushUrl
                      ? html`<div>Separate push URL will be preserved${conversionPreview.pushUrl ? ` (${conversionPreview.pushUrl})` : ''}.</div>`
                      : nothing
                  }
                  <div class="convert-actions">
                    ${
                      this.conversionPreviews[repo.path]
                        ? html`
                            <button
                              class="btn"
                              ?disabled=${this.convertingRepo !== null}
                              @click=${() => {
                                this.conversionPreviews = { ...this.conversionPreviews, [repo.path]: null }
                              }}
                            >
                              Cancel
                            </button>
                          `
                        : nothing
                    }
                    <button
                      class="btn btn-primary save-convert-btn"
                      ?disabled=${this.convertingRepo !== null}
                      @click=${() => this.handleSaveAndConvertRemote(repo, conversionPreview)}
                    >
                      ${
                        this.convertingRepo === repo.path
                          ? 'Converting...'
                          : conversionPreview.direction === 'to-ssh'
                            ? 'Save & Convert Remote to SSH'
                            : 'Save & Convert Remote to HTTPS'
                      }
                    </button>
                  </div>
                </div>
              `
            : nothing
        }

        ${removalNotice ? html`<div class="inline-message info">${removalNotice}</div>` : nothing}

        ${
          testResult
            ? html`
                <div class="inline-message ${testResult.success ? 'success' : 'error'}">
                  <strong>${testResult.success ? 'SSH connection succeeded' : 'SSH connection failed'}</strong>
                  (${testResult.remoteName} · ${testResult.target})${testResult.username ? ` as ${testResult.username}` : ''}: ${testResult.message}
                </div>
              `
            : nothing
        }

        <div class="repo-actions-bar">
          <div class="action-group">
            <button class="btn btn-primary save-override-btn" ?disabled=${this.savingRepo !== null} @click=${() => this.handleSaveOverride(repo)}>
              ${this.savingRepo === repo.path ? 'Saving...' : 'Save Override'}
            </button>
            <button
              class="btn btn-danger-outline remove-repo-key-btn"
              title="Clear repository SSH key override without deleting files in ~/.ssh"
              ?disabled=${!hasExplicitRepoSshKey || this.removingKeyRepo !== null}
              @click=${() => this.handleRemoveRepoSshKey(repo)}
            >
              ${this.removingKeyRepo === repo.path ? 'Removing...' : 'Remove Repo SSH Key'}
            </button>
          </div>
          <div class="action-group">
            <button
              class="btn test-ssh-btn"
              ?disabled=${!testableRemote || this.testingRepo !== null}
              @click=${() => this.handleTestSsh(repo, testableRemote ?? undefined)}
            >
              ${this.testingRepo === repo.path ? 'Testing SSH...' : 'Test SSH'}
            </button>
          </div>
        </div>
      </article>
    `
  }

  private renderContent() {
    if (this.loading && this.repositories.length === 0) {
      return html`
        <div class="loading-state">
          <div class="spinner"></div>
          <div>Inspecting repository authentication settings...</div>
        </div>
      `
    }

    if (this.error) {
      return html`
        <div class="banner error">
          <span>${this.error}</span>
          <button class="btn" @click=${() => this.loadData()}>Retry</button>
        </div>
      `
    }

    if (this.repositories.length === 0) {
      return html`
        <div class="empty-state">
          <div>No registered repositories found yet.</div>
          <div class="subtitle">Open or clone a repository to manage per-repository SSH keys, transport policies, and profile authentication here.</div>
          <button class="btn btn-primary" @click=${() => dialogs.open('ssh')}>SSH Key Management</button>
        </div>
      `
    }

    const missingCount = this.repositories.filter(r => !r.existsOnDisk).length
    const missingBanner =
      missingCount > 0
        ? html`
            <div class="banner warning stale-cleanup-banner">
              <span>${missingCount} registered ${missingCount === 1 ? 'repository is' : 'repositories are'} missing on disk.</span>
              <button class="btn preview-cleanup-btn" ?disabled=${this.pruningStale} @click=${this.handlePreviewAndCleanUp}>
                ${this.pruningStale ? 'Cleaning Up...' : 'Preview & Clean Up'}
              </button>
            </div>
          `
        : nothing

    const filtered = this.getFilteredRepositories()
    if (filtered.length === 0) {
      return html`
        ${missingBanner}
        <div class="empty-state">
          <div>No repositories match the current search or filter.</div>
          <button
            class="btn"
            @click=${() => {
              this.searchQuery = ''
              this.filterMode = 'all'
            }}
          >
            Clear Filters
          </button>
        </div>
      `
    }

    return html`
      ${missingBanner}
      <div class="repo-list">${filtered.map(repo => this.renderRepositoryCard(repo))}</div>
    `
  }

  render() {
    if (!this.open) return nothing

    const issuesCount = this.repositories.filter(r => this.repoHasIssue(r)).length

    return html`
      <div class="overlay" @click=${this.handleOverlayClick}></div>
      <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="repo-auth-title">
        <header class="header">
          <div class="header-left">
            <svg class="header-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
              <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
            </svg>
            <div class="title-wrap">
              <h2 class="title" id="repo-auth-title">Repository Authentication &amp; SSH</h2>
              <span class="subtitle">Manage per-repository profiles, transport policies, SSH key overrides, and remote URL conversions</span>
            </div>
          </div>
          <div class="header-actions">
            <button class="btn" ?disabled=${this.loading} @click=${() => this.loadData()}>${this.loading ? 'Refreshing...' : 'Refresh'}</button>
            <button class="btn" @click=${() => dialogs.open('ssh')}>SSH Key Management</button>
            <button class="close-btn" aria-label="Close" @click=${this.close}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18"></line>
                <line x1="6" y1="6" x2="18" y2="18"></line>
              </svg>
            </button>
          </div>
        </header>

        <div class="toolbar">
          <input
            type="search"
            class="search-input"
            placeholder="Search repositories by name, path, or remote URL..."
            .value=${this.searchQuery}
            @input=${(e: Event) => {
              this.searchQuery = (e.target as HTMLInputElement).value
            }}
          />
          <div class="filter-chips">
            <button class="filter-chip ${this.filterMode === 'all' ? 'active' : ''}" @click=${() => (this.filterMode = 'all')}>
              All (${this.repositories.length})
            </button>
            <button class="filter-chip ${this.filterMode === 'ssh' ? 'active' : ''}" @click=${() => (this.filterMode = 'ssh')}>SSH</button>
            <button class="filter-chip ${this.filterMode === 'https' ? 'active' : ''}" @click=${() => (this.filterMode = 'https')}>HTTPS</button>
            <button class="filter-chip ${this.filterMode === 'issues' ? 'active' : ''}" @click=${() => (this.filterMode = 'issues')}>
              Issues / Missing${issuesCount > 0 ? ` (${issuesCount})` : ''}
            </button>
          </div>
        </div>

        <div class="content">${this.renderContent()}</div>

        <footer class="footer">
          <span>${this.sshKeys.length} SSH key${this.sshKeys.length === 1 ? '' : 's'} discovered in ~/.ssh</span>
          <button class="btn" @click=${this.close}>Close</button>
        </footer>
      </div>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-repo-auth-dialog': GnRepoAuthDialog
  }
}
