import { css, html, LitElement } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import { live } from 'lit/directives/live.js'
import { showConfirm } from '../../services/dialog.service.ts'
import * as gitService from '../../services/git.service.ts'
import type { ConfigEntry, GitAlias, UserIdentity } from '../../services/git.service.ts'
import { showToast } from '../../services/notification.service.ts'
import { sharedStyles } from '../../styles/shared-styles.ts'
import './gn-modal.ts'

export type ConfigScope = 'global' | 'local'
type TabId = 'identity' | 'settings' | 'aliases'

interface PendingSetting {
  value: string
  operation: 'set' | 'unset'
}

/**
 * The values git accepts for the common settings that take a fixed set. Keys
 * absent from this map are free-form (an editor command, a branch name) and
 * get a text input instead.
 */
const SETTING_CHOICES: Record<string, readonly string[]> = {
  'core.autocrlf': ['true', 'false', 'input'],
  'core.filemode': ['true', 'false'],
  'core.ignorecase': ['true', 'false'],
  'pull.rebase': ['true', 'false', 'merges', 'interactive'],
  'push.default': ['nothing', 'current', 'upstream', 'simple', 'matching'],
  'push.autoSetupRemote': ['true', 'false'],
  'fetch.prune': ['true', 'false'],
  'merge.ff': ['true', 'false', 'only'],
  'merge.conflictstyle': ['merge', 'diff3', 'zdiff3'],
  'rebase.autoStash': ['true', 'false'],
  'diff.colorMoved': ['no', 'default', 'plain', 'blocks', 'zebra', 'dimmed-zebra'],
}

/**
 * Git Configuration Dialog
 * Manage git configuration settings, identity, and aliases
 */
@customElement('gn-config-dialog')
export class GnConfigDialog extends LitElement {
  static styles = [
    sharedStyles,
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

      .error-banner {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm);
        background: var(--color-error-bg);
        color: var(--color-error);
        border-radius: var(--radius-md);
        margin-bottom: var(--spacing-md);
        font-size: var(--font-size-sm);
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

      .scope-badge {
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
        background: var(--color-bg-secondary);
        padding: 2px 6px;
        border-radius: var(--radius-sm);
        margin-left: var(--spacing-xs);
      }

      .form-actions {
        display: flex;
        justify-content: flex-end;
        gap: var(--spacing-sm);
        margin-top: var(--spacing-lg);
      }

      .settings-list {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
        max-height: 350px;
        overflow-y: auto;
      }

      .setting-item {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: var(--spacing-sm);
        background: var(--color-bg-tertiary);
        border-radius: var(--radius-md);
        border: 1px solid var(--color-border);
      }

      .setting-item.pending {
        border-color: var(--color-primary);
      }

      .pending-badge {
        color: var(--color-primary);
        font-size: var(--font-size-xs);
        margin-left: var(--spacing-xs);
      }

      .setting-key {
        font-family: var(--font-family-mono);
        font-size: var(--font-size-sm);
        color: var(--color-text-primary);
      }

      .setting-value {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
      }

      .setting-value input,
      .setting-value select {
        width: 200px;
        padding: var(--spacing-xs) var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-primary);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
        font-family: var(--font-family-mono);
      }

      .alias-list {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
        max-height: 300px;
        overflow-y: auto;
        margin-bottom: var(--spacing-md);
      }

      .alias-item {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
        padding: var(--spacing-sm);
        background: var(--color-bg-tertiary);
        border-radius: var(--radius-md);
        border: 1px solid var(--color-border);
      }

      .alias-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
      }

      .alias-name {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        font-weight: var(--font-weight-medium);
        color: var(--color-text-primary);
        font-family: var(--font-family-mono);
      }

      .alias-command {
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        white-space: pre-wrap;
        word-break: break-all;
        padding: var(--spacing-xs);
        background: var(--color-bg-primary);
        border-radius: var(--radius-sm);
      }

      .add-alias-form {
        padding: var(--spacing-md);
        background: var(--color-bg-tertiary);
        border-radius: var(--radius-md);
        border: 1px solid var(--color-border);
      }

      .add-alias-form h4 {
        margin: 0 0 var(--spacing-md) 0;
        font-size: var(--font-size-sm);
        color: var(--color-text-primary);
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

      .btn-icon:hover:not(:disabled) {
        background: var(--color-bg-hover);
        color: var(--color-text-primary);
      }

      .btn-icon.danger:hover:not(:disabled) {
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      .btn-icon:disabled {
        opacity: 0.4;
        cursor: not-allowed;
      }

      .btn-icon svg {
        width: 16px;
        height: 16px;
      }

      .empty-state {
        text-align: center;
        padding: var(--spacing-xl);
        color: var(--color-text-muted);
      }

      .loading-indicator {
        display: flex;
        align-items: center;
        justify-content: center;
        padding: var(--spacing-lg);
        color: var(--color-text-muted);
      }

      .inline-form {
        display: flex;
        gap: var(--spacing-sm);
        margin-bottom: var(--spacing-sm);
      }

      .inline-form input {
        flex: 1;
        padding: var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-primary);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
      }

      .inline-form input:focus {
        outline: none;
        border-color: var(--color-primary);
      }
    `,
  ]

  @property({ type: Boolean }) open = false
  @property({ type: String }) repositoryPath = ''
  @property({ type: String, reflect: true }) scope: ConfigScope = 'local'

  @state() private activeTab: TabId = 'identity'
  @state() private loading = false
  @state() private error: string | null = null

  // Identity state
  @state() private identity: UserIdentity | null = null
  @state() private editName = ''
  @state() private editEmail = ''
  @state() private saving = false

  // Settings state
  @state() private settings: ConfigEntry[] = []
  @state() private pendingSettings = new Map<string, PendingSetting>()
  @state() private applyingSettings = false
  private settingsNeedReload = false
  private confirmingClose = false

  // Aliases state
  @state() private aliases: GitAlias[] = []
  @state() private newAliasName = ''
  @state() private newAliasCommand = ''
  @state() private addingAlias = false

  async connectedCallback(): Promise<void> {
    super.connectedCallback()
  }

  /**
   * Repo captured when the dialog opened. `repositoryPath` is live-bound to
   * the ACTIVE repository and rebinds the instant the user Ctrl+Tabs — a
   * document-level shortcut this dialog's overlay does not block — while the
   * data on screen still belongs to the repo that was active at open. Every
   * read and every mutation must use THIS value, or the dialog acts on a
   * repository the user is not looking at.
   */
  private pinnedRepoPath = ''

  /** The repo this dialog is pinned to while open in local scope, or null when closed or global. */
  public get pinnedRepositoryPathIfOpen(): string | null {
    return this.open && this.scope === 'local' ? this.pinnedRepoPath : null
  }

  /**
   * True while a configuration write is in flight. The host's tab-close sweep must
   * not report "configuration closed" over a config write still landing.
   */
  public get operationInFlight(): boolean {
    return this.saving || this.applyingSettings || this.addingAlias
  }

  updated(changedProperties: Map<string, unknown>): void {
    if (changedProperties.has('open') || changedProperties.has('scope')) {
      this.pendingSettings = new Map()
      this.settingsNeedReload = false
    }
    if ((changedProperties.has('open') || changedProperties.has('scope')) && this.open) {
      this.pinnedRepoPath = this.scope === 'global' ? '' : this.repositoryPath
      this.newAliasName = ''
      this.newAliasCommand = ''
      this.error = null
      this.loadData()
    }
  }

  private async loadData(): Promise<void> {
    const targetScope = this.scope
    const pinned = this.pinnedRepoPath
    const isGlobal = targetScope === 'global'
    const targetRepo = isGlobal ? null : pinned
    this.loading = true
    this.error = null

    try {
      const [identityResult, settingsResult, aliasesResult] = await Promise.all([
        gitService.getUserIdentity(targetRepo, isGlobal),
        gitService.getCommonSettings(targetRepo, isGlobal),
        gitService.getAliases(targetRepo, isGlobal),
      ])

      if (pinned !== this.pinnedRepoPath || targetScope !== this.scope) return

      if (identityResult.success && identityResult.data) {
        this.identity = identityResult.data
        this.editName = identityResult.data.name || ''
        this.editEmail = identityResult.data.email || ''
      } else if (!identityResult.success) {
        this.identity = null
        this.editName = ''
        this.editEmail = ''
        this.error = identityResult.error?.message || 'Failed to load user identity'
      }

      if (settingsResult.success && settingsResult.data) {
        this.settings = settingsResult.data
      } else if (!settingsResult.success) {
        this.settings = []
        if (!this.error) {
          this.error = settingsResult.error?.message || 'Failed to load settings'
        }
      }

      if (aliasesResult.success && aliasesResult.data) {
        this.aliases = aliasesResult.data
      } else if (!aliasesResult.success) {
        this.aliases = []
        if (!this.error) {
          this.error = aliasesResult.error?.message || 'Failed to load aliases'
        }
      }
    } catch (e) {
      if (pinned === this.pinnedRepoPath && targetScope === this.scope) {
        this.error = e instanceof Error ? e.message : 'Failed to load configuration'
      }
    } finally {
      if (pinned === this.pinnedRepoPath && targetScope === this.scope) {
        this.loading = false
      }
    }
  }

  private async handleClose(event: Event): Promise<void> {
    event.stopPropagation()
    if (this.operationInFlight || this.pendingSettings.size > 0) {
      const modal = this.shadowRoot?.querySelector('gn-modal')
      if (modal) modal.open = true
      if (this.operationInFlight || this.confirmingClose) return
      this.confirmingClose = true
      const confirmed = await showConfirm('Discard Changes', 'Discard pending settings changes?', 'warning')
      this.confirmingClose = false
      if (!confirmed || !this.open) return
      this.pendingSettings = new Map()
    }
    this.dispatchEvent(new CustomEvent('close'))
  }

  private async handleSaveIdentity(): Promise<void> {
    this.saving = true
    this.error = null
    // What is being written, captured before loadData() below rewrites the
    // edit fields from the reloaded config.
    const savedName = this.editName
    const savedEmail = this.editEmail
    const savedScope = this.scope
    const isGlobal = savedScope === 'global'

    try {
      const result = await gitService.setUserIdentity(isGlobal ? null : this.pinnedRepoPath, this.editName, this.editEmail, isGlobal)

      if (result.success) {
        showToast('Identity saved', 'success')
        await this.loadData()
        // Announce the new identity so the rest of the app stops acting on the
        // old one. Without this, a user who opened this dialog FROM the commit
        // panel's "No git identity configured" hint went back to the same
        // disabled Sign off control they came to fix. Composed + bubbling so it
        // reaches both the host (which refreshes the repository) and the commit
        // panel's window listener.
        this.dispatchEvent(
          new CustomEvent('git-identity-changed', {
            detail: { name: savedName, email: savedEmail, scope: savedScope },
            bubbles: true,
            composed: true,
          }),
        )
      } else {
        this.error = result.error?.message || 'Failed to save identity'
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : 'Failed to save identity'
    } finally {
      this.saving = false
    }
  }

  private handleDiscardIdentity(): void {
    this.editName = this.identity?.name ?? ''
    this.editEmail = this.identity?.email ?? ''
    this.error = null
  }

  private handleDraftSetting(key: string, value: string): void {
    if (this.applyingSettings) return
    const setting = this.settings.find(entry => entry.key === key)
    if (!setting) return
    const normalized = value.trim()
    const pending = new Map(this.pendingSettings)
    if (!this.settingsNeedReload && normalized === setting.value) {
      pending.delete(key)
    } else {
      pending.set(key, { value: normalized, operation: normalized ? 'set' : 'unset' })
    }
    this.pendingSettings = pending
  }

  private async handleConfirmSettings(): Promise<void> {
    if (this.applyingSettings || this.pendingSettings.size === 0) return
    const scope = this.scope
    const pinned = this.pinnedRepoPath
    const isGlobal = scope === 'global'
    const path = isGlobal ? null : pinned
    const batch = new Map(this.pendingSettings)
    const applied: string[] = []
    this.applyingSettings = true
    this.error = null

    try {
      for (const [key, draft] of batch) {
        if (!this.open || this.scope !== scope || this.pinnedRepoPath !== pinned) break
        const result = draft.operation === 'unset'
          ? await gitService.unsetConfigValue(path, key, isGlobal)
          : await gitService.setConfigValue(path, key, draft.value, isGlobal)
        if (!result.success) {
          this.error = result.error?.message || 'Failed to apply setting'
          break
        }
        applied.push(key)
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : 'Failed to apply setting'
    }

    try {
      if (applied.length > 0) {
        const result = await gitService.getCommonSettings(path, isGlobal)
        if (!result.success || !result.data) {
          const message = result.error?.message || 'Failed to load settings'
          this.settingsNeedReload = true
          this.error = this.error ? `${this.error}; ${message}` : message
        } else if (this.open && this.scope === scope && this.pinnedRepoPath === pinned) {
          this.settings = result.data
          this.settingsNeedReload = false
          const pending = new Map(this.pendingSettings)
          for (const key of applied) pending.delete(key)
          this.pendingSettings = pending
          showToast(this.error ? 'Some settings applied' : 'Settings applied', 'success')
        }
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to load settings'
      this.settingsNeedReload = true
      this.error = this.error ? `${this.error}; ${message}` : message
    } finally {
      this.applyingSettings = false
    }
  }

  private async handleDiscardSettings(): Promise<void> {
    if (this.applyingSettings) return
    if (this.settingsNeedReload) {
      const scope = this.scope
      const pinned = this.pinnedRepoPath
      this.applyingSettings = true
      try {
        const result = await gitService.getCommonSettings(scope === 'global' ? null : pinned, scope === 'global')
        if (!result.success || !result.data) {
          this.error = result.error?.message || 'Failed to load settings'
          return
        }
        if (!this.open || this.scope !== scope || this.pinnedRepoPath !== pinned) return
        this.settings = result.data
        this.settingsNeedReload = false
      } catch (e) {
        this.error = e instanceof Error ? e.message : 'Failed to load settings'
        return
      } finally {
        this.applyingSettings = false
      }
    }
    this.pendingSettings = new Map()
    this.error = null
  }

  private async handleAddAlias(): Promise<void> {
    if (this.addingAlias || !this.newAliasName || !this.newAliasCommand) return

    this.addingAlias = true
    this.error = null
    const isGlobal = this.scope === 'global'

    try {
      const result = await gitService.setAlias(isGlobal ? null : this.pinnedRepoPath, this.newAliasName, this.newAliasCommand, isGlobal)

      if (result.success) {
        showToast('Alias added', 'success')
        this.newAliasName = ''
        this.newAliasCommand = ''
        await this.loadData()
      } else {
        this.error = result.error?.message || 'Failed to add alias'
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : 'Failed to add alias'
    } finally {
      this.addingAlias = false
    }
  }

  private handleDiscardAlias(): void {
    this.newAliasName = ''
    this.newAliasCommand = ''
    this.error = null
  }

  private getAliasScope(alias: GitAlias): string {
    return alias.scope ?? (alias.isGlobal ? 'global' : 'local')
  }

  private async handleDeleteAlias(alias: GitAlias): Promise<void> {
    const isGlobal = this.scope === 'global'
    const aliasScope = this.getAliasScope(alias)
    if (!isGlobal && aliasScope !== 'local') {
      this.error = `Cannot delete ${aliasScope} alias from repository configuration`
      return
    }

    const confirmed = await showConfirm('Delete Alias', `Delete alias "${alias.name}"?`, 'warning')
    if (!confirmed) return

    this.error = null

    try {
      const result = await gitService.deleteAlias(isGlobal ? null : this.pinnedRepoPath, alias.name, isGlobal)

      if (result.success) {
        showToast('Alias deleted', 'success')
        await this.loadData()
      } else {
        this.error = result.error?.message || 'Failed to delete alias'
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : 'Failed to delete alias'
    }
  }

  private renderIdentityScopeBadge(resolvedScope: string | null | undefined) {
    if (!resolvedScope || resolvedScope === 'unset') return ''
    const label = resolvedScope !== this.scope ? `from ${resolvedScope}` : resolvedScope
    return html`<span class="scope-badge">${label}</span>`
  }

  private renderIdentityTab() {
    if (this.loading) {
      return html`<div class="loading-indicator">Loading...</div>`
    }

    const isGlobal = this.scope === 'global'
    const nameScope = this.identity?.nameScope ?? (this.identity?.nameIsGlobal ? 'global' : undefined)
    const emailScope = this.identity?.emailScope ?? (this.identity?.emailIsGlobal ? 'global' : undefined)
    const identityChanged = this.editName !== (this.identity?.name ?? '') || this.editEmail !== (this.identity?.email ?? '')

    return html`
      <div class="form-group">
        <label> Name ${this.renderIdentityScopeBadge(nameScope)} </label>
        <input type="text" placeholder="Your Name" .value=${this.editName} @input=${(e: Event) => (this.editName = (e.target as HTMLInputElement).value)} />
        <div class="hint">
          ${isGlobal ? 'The default name that will appear in your commits across repositories (~/.gitconfig)' : 'The name that will appear in your commits for this repository (.git/config)'}
        </div>
      </div>

      <div class="form-group">
        <label> Email ${this.renderIdentityScopeBadge(emailScope)} </label>
        <input type="email" placeholder="you@example.com" .value=${this.editEmail} @input=${(e: Event) => (this.editEmail = (e.target as HTMLInputElement).value)} />
        <div class="hint">
          ${isGlobal ? 'The default email that will appear in your commits across repositories (~/.gitconfig)' : 'The email that will appear in your commits for this repository (.git/config)'}
        </div>
      </div>

      <div class="form-actions">
        <button class="btn btn-secondary" ?disabled=${this.saving || !identityChanged} @click=${this.handleDiscardIdentity}>Discard Changes</button>
        <button class="btn btn-primary" ?disabled=${this.saving} @click=${this.handleSaveIdentity}>
          ${this.saving ? 'Saving...' : isGlobal ? 'Save to global' : 'Save to repository'}
        </button>
      </div>
    `
  }

  /**
   * Editor for one common setting. Keys with a fixed set of accepted values get
   * a dropdown — including a "Not set" entry, so the state of an unconfigured
   * key is representable — and everything else a free-text input. A value that
   * came from outside the known set (a legacy or hand-edited config) is added
   * as an extra option, so the dropdown shows what is really configured instead
   * of silently reading back as something else.
   */
  private renderSettingControl(setting: ConfigEntry) {
    const choices = SETTING_CHOICES[setting.key]
    const value = this.pendingSettings.get(setting.key)?.value ?? setting.value

    if (!choices) {
      return html` <input type="text" placeholder="Not set" .value=${live(value)} ?disabled=${this.applyingSettings} @change=${(e: Event) => this.handleDraftSetting(setting.key, (e.target as HTMLInputElement).value)} /> `
    }

    const options = value && !choices.includes(value) ? [...choices, value] : choices

    // Bind selectedness per option because the select value is set before its options exist.
    return html`
      <select .value=${live(value)} ?disabled=${this.applyingSettings} @change=${(e: Event) => this.handleDraftSetting(setting.key, (e.target as HTMLSelectElement).value)}>
        <option value="" .selected=${live(value === '')}>Not set</option>
        ${options.map(choice => html` <option value=${choice} .selected=${live(value === choice)}>${choice}</option> `)}
      </select>
    `
  }

  private renderSettingsTab() {
    if (this.loading) {
      return html`<div class="loading-indicator">Loading...</div>`
    }

    if (this.settings.length === 0) {
      return html`
        <div class="empty-state">
          <p>No common settings configured</p>
        </div>
      `
    }

    return html`
      <div class="settings-list">
        ${this.settings.map(
          setting => html`
            <div class="setting-item ${this.pendingSettings.has(setting.key) ? 'pending' : ''}">
              <div>
                <span class="setting-key">${setting.key}</span>
                <span class="scope-badge">${setting.scope === 'unset' ? 'not set' : setting.scope}</span>
                ${this.pendingSettings.has(setting.key) ? html`<span class="pending-badge">Pending</span>` : ''}
              </div>
              <div class="setting-value">${this.renderSettingControl(setting)}</div>
            </div>
          `,
        )}
      </div>

      <div class="form-group" style="margin-top: var(--spacing-md)">
        <div class="hint">
          Changes remain pending until confirmed. Confirm applies all pending settings to the selected scope.
        </div>
      </div>
      <div class="form-actions">
        <button class="btn btn-secondary" ?disabled=${this.pendingSettings.size === 0 || this.applyingSettings} @click=${this.handleDiscardSettings}>Discard Changes</button>
        <button class="btn btn-primary" ?disabled=${this.pendingSettings.size === 0 || this.applyingSettings} @click=${this.handleConfirmSettings}>Confirm Changes</button>
      </div>
    `
  }

  private renderAliasesTab() {
    if (this.loading) {
      return html`<div class="loading-indicator">Loading...</div>`
    }

    const isGlobal = this.scope === 'global'

    return html`
      ${
        this.aliases.length > 0
          ? html`
              <div class="alias-list">
                ${this.aliases.map(alias => {
                  const aliasScope = this.getAliasScope(alias)
                  const canDelete = isGlobal || aliasScope === 'local'
                  return html`
                    <div class="alias-item">
                      <div class="alias-header">
                        <span class="alias-name">
                          git ${alias.name}
                          <span class="scope-badge">${aliasScope}</span>
                        </span>
                        <button
                          class="btn-icon danger"
                          title=${canDelete ? 'Delete alias' : `Cannot delete ${aliasScope} alias from repository configuration`}
                          ?disabled=${!canDelete}
                          @click=${() => this.handleDeleteAlias(alias)}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="3 6 5 6 21 6"></polyline>
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                          </svg>
                        </button>
                      </div>
                      <div class="alias-command">${alias.command}</div>
                    </div>
                  `
                })}
              </div>
            `
          : html`
              <div class="empty-state" style="padding: var(--spacing-md)">
                <p>${isGlobal ? 'No global aliases configured' : 'No repository aliases configured'}</p>
              </div>
            `
      }

      <div class="add-alias-form">
        <h4>${isGlobal ? 'Add Global Alias' : 'Add Repository Alias'}</h4>
        <div class="inline-form">
          <input type="text" placeholder="Alias name (e.g., co)" .value=${this.newAliasName} ?disabled=${this.addingAlias} @input=${(e: Event) => (this.newAliasName = (e.target as HTMLInputElement).value)} style="flex: 0 0 150px" />
          <input type="text" placeholder="Command (e.g., checkout)" .value=${this.newAliasCommand} ?disabled=${this.addingAlias} @input=${(e: Event) => (this.newAliasCommand = (e.target as HTMLInputElement).value)} />
        </div>
        <div class="hint" style="margin-top: var(--spacing-xs)">
          ${
            isGlobal
              ? 'Example: name "co" with command "checkout" creates a global "git co" alias for "git checkout" (~/.gitconfig)'
              : 'Example: name "co" with command "checkout" creates a repository "git co" alias for "git checkout" (.git/config)'
          }
        </div>
        <div class="form-actions">
          <button class="btn btn-secondary" ?disabled=${this.addingAlias || (!this.newAliasName && !this.newAliasCommand)} @click=${this.handleDiscardAlias}>Discard Changes</button>
          <button class="btn btn-primary" ?disabled=${this.addingAlias || !this.newAliasName || !this.newAliasCommand} @click=${this.handleAddAlias}>
            ${isGlobal ? 'Add global alias' : 'Add repository alias'}
          </button>
        </div>
      </div>
    `
  }

  render() {
    if (!this.open) return null

    const modalTitle = this.scope === 'global' ? 'Git Configuration' : 'Repository Configuration'

    return html`
      <gn-modal modalTitle=${modalTitle} open @close=${this.handleClose}>
        <div class="content">
          ${
            this.error
              ? html`
                  <div class="error-banner">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <circle cx="12" cy="12" r="10"></circle>
                      <line x1="15" y1="9" x2="9" y2="15"></line>
                      <line x1="9" y1="9" x2="15" y2="15"></line>
                    </svg>
                    ${this.error}
                  </div>
                `
              : ''
          }

          <div class="tabs">
            <button class="tab ${this.activeTab === 'identity' ? 'active' : ''}" ?disabled=${this.applyingSettings} @click=${() => (this.activeTab = 'identity')}>Identity</button>
            <button class="tab ${this.activeTab === 'settings' ? 'active' : ''}" ?disabled=${this.applyingSettings} @click=${() => (this.activeTab = 'settings')}>Settings</button>
            <button class="tab ${this.activeTab === 'aliases' ? 'active' : ''}" ?disabled=${this.applyingSettings} @click=${() => (this.activeTab = 'aliases')}>Aliases</button>
          </div>

          ${this.activeTab === 'identity' ? this.renderIdentityTab() : this.activeTab === 'settings' ? this.renderSettingsTab() : this.renderAliasesTab()}
        </div>
      </gn-modal>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-config-dialog': GnConfigDialog
  }
}
