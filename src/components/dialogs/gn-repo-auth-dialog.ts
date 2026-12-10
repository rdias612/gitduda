/**
 * Repository Authentication & SSH Management Dialog (Global)
 *
 * Consolidates repository profile assignments, transport policies, per-repo
 * SSH key overrides, guided HTTPS <-> SSH remote conversion, and SSH testing
 * across all registered repositories without requiring an open repository tab.
 */

import { localized, msg, str } from '@lit/localize'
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
import { samePath } from '../../utils/path-compare.ts'
import {
  buildOverridePayload,
  createRepoDraft,
  describeInheritedOrigin,
  type FilterMode,
  filterRepositories,
  getAuthBadge,
  getRepoSummaryBadge,
  isDraftDirty,
  isHttpsForced,
  type RepoDraft,
  repoHasIssue,
  resolveSelectedProfile,
  sortRepositories,
} from '../../utils/repo-auth-utils.ts'
import './gn-modal.ts'

type RepoPendingOp = 'saving' | 'removingKey' | 'converting' | 'testing'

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
  testedKeyPath?: string | null
  testingDraftKey?: boolean
}

export interface SshKeysChangedDetail {
  generatedKeyPath?: string | null
  deletedKeyName?: string | null
  targetRepoPath?: string | null
}

@localized()
@customElement('gn-repo-auth-dialog')
export class GnRepoAuthDialog extends LitElement {
  static styles = [
    sharedStyles,
    css`
      gn-modal {
        --gn-modal-width: 960px;
        --gn-modal-max-width: 94vw;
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

      gn-modal::part(footer) {
        justify-content: space-between;
        padding: var(--spacing-sm) var(--spacing-lg);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .dialog-subtitle {
        padding: var(--spacing-xs) var(--spacing-lg);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        border-bottom: 1px solid var(--color-border);
        background: var(--color-bg-secondary);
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
        min-height: 0;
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

      .master-detail {
        flex: 1;
        min-height: 0;
        display: grid;
        grid-template-columns: minmax(240px, 36%) minmax(0, 1fr);
        gap: var(--spacing-md);
      }

      .master-list {
        display: flex;
        flex-direction: column;
        gap: 6px;
        min-height: 0;
        overflow-y: auto;
        padding-right: 2px;
      }

      .repo-list-item {
        display: flex;
        flex-direction: column;
        gap: 4px;
        width: 100%;
        padding: 9px var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-tertiary);
        color: var(--color-text-primary);
        text-align: left;
        cursor: pointer;
        transition: all var(--transition-fast);
      }

      .repo-list-item:hover {
        background: var(--color-bg-hover);
      }

      .repo-list-item.selected {
        background: color-mix(in srgb, var(--color-primary) 12%, var(--color-bg-tertiary));
        border-color: var(--color-primary);
      }

      .repo-list-item.has-issue:not(.selected) {
        border-color: color-mix(in srgb, var(--color-warning) 50%, var(--color-border));
      }

      .repo-list-item-top {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }

      .health-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        flex-shrink: 0;
        background: var(--color-success);
      }

      .health-dot.warn {
        background: var(--color-warning);
      }

      .health-dot.error {
        background: var(--color-error);
      }

      .repo-list-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-semibold);
      }

      .dirty-indicator {
        color: var(--color-primary);
        font-size: 10px;
        line-height: 1;
        flex-shrink: 0;
      }

      .repo-list-item-sub {
        font-size: 11px;
        color: var(--color-text-secondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        padding-left: 14px;
      }

      .detail-pane {
        min-width: 0;
        min-height: 0;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
      }

      .repo-inspector {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
        padding: var(--spacing-md);
        background: var(--color-bg-tertiary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
      }

      .repo-inspector.has-issue {
        border-color: color-mix(in srgb, var(--color-warning) 50%, var(--color-border));
      }

      .inspector-section {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
        padding-top: var(--spacing-sm);
        border-top: 1px solid color-mix(in srgb, var(--color-border) 60%, transparent);
      }

      .inspector-section:first-child {
        padding-top: 0;
        border-top: none;
      }

      .section-title {
        font-size: 11px;
        font-weight: var(--font-weight-semibold);
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--color-text-secondary);
      }

      .field-hint {
        font-size: 11px;
        color: var(--color-text-secondary);
        line-height: 1.35;
      }

      .extra-remotes-details {
        margin-top: 4px;
        border-top: 1px solid color-mix(in srgb, var(--color-border) 60%, transparent);
        padding-top: 6px;
      }

      .extra-remotes-summary {
        cursor: pointer;
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        color: var(--color-primary);
        user-select: none;
        padding: 2px 0;
      }

      .extra-remotes-list {
        display: flex;
        flex-direction: column;
        gap: 6px;
        margin-top: 6px;
      }

      .inspector-dirty-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
        padding: var(--spacing-sm) var(--spacing-md);
        border-radius: var(--radius-sm);
        border: 1px solid color-mix(in srgb, var(--color-primary) 40%, var(--color-border));
        background: color-mix(in srgb, var(--color-primary) 10%, var(--color-bg-secondary));
      }

      .dirty-bar-text {
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
      }

      @media (max-width: 760px) {
        .master-detail {
          grid-template-columns: 1fr;
          flex: initial;
        }

        .master-list {
          max-height: 220px;
        }

        .detail-pane {
          overflow-y: visible;
        }
      }

      @media (max-width: 560px) {
        .auth-controls-grid {
          grid-template-columns: 1fr;
        }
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
        font-family: var(--font-family-mono);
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

      .badge.explicit {
        background: color-mix(in srgb, var(--color-primary) 16%, transparent);
        color: var(--color-primary);
        border-color: color-mix(in srgb, var(--color-primary) 40%, transparent);
        font-weight: var(--font-weight-semibold);
      }

      .badge.system-fallback {
        background: transparent;
        color: var(--color-text-secondary);
        border-style: dashed;
        border-color: var(--color-border);
      }

      .badge.system-fallback-detail {
        background: var(--color-bg-secondary);
        color: var(--color-text-secondary);
        border-style: dashed;
        border-color: var(--color-border);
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
        font-family: var(--font-family-mono);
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
        align-items: start;
        gap: var(--spacing-sm);
      }

      .auth-field {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }

      .manage-ssh-keys-link {
        align-self: flex-start;
        padding: 2px 0;
        text-align: left;
        white-space: nowrap;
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

      .origin-badges code {
        font-family: var(--font-family-mono);
        font-size: 11px;
        padding: 1px 5px;
        border-radius: var(--radius-sm);
        background: var(--color-bg-secondary);
        border: 1px solid var(--color-border);
        color: var(--color-text-primary);
        word-break: break-all;
      }

      .btn-compact {
        display: inline-flex;
        align-items: center;
        padding: 1px 6px;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-secondary);
        color: var(--color-text-secondary);
        font-size: 11px;
        font-weight: var(--font-weight-medium);
        cursor: pointer;
        transition: all var(--transition-fast);
        white-space: nowrap;
        flex-shrink: 0;
      }

      .btn-compact:hover {
        background: var(--color-bg-hover);
        color: var(--color-text-primary);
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
        font-family: var(--font-family-mono);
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

      .inline-message-row {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: var(--spacing-sm);
      }

      .inline-message-body {
        min-width: 0;
        word-break: break-word;
      }

      .inline-message-actions {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        flex-wrap: wrap;
        flex-shrink: 0;
      }

      .quick-key-suggestion {
        margin-top: 4px;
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
  @state() private selectedRepoPath: string | null = null
  @state() private drafts: Record<string, RepoDraft> = {}
  @state() private conversionPreviews: Record<string, ConversionPreview | null> = {}
  @state() private testResults: Record<string, InlineSshTestState | null> = {}
  @state() private removalNotices: Record<string, string | null> = {}

  @state() private pendingOps: Record<string, Partial<Record<RepoPendingOp, boolean>>> = {}
  @state() private pruningStale = false
  @state() private copiedItemId: string | null = null
  @state() private recentGeneratedKeys: Record<string, string> = {}

  private loadGeneration = 0
  private copyFeedbackTimer: number | null = null
  private unsubscribeProfileStore: (() => void) | null = null
  private lastSyncedSshRevision = unifiedProfileStore.getState().sshCatalogRevision
  private lastSyncedProfilesRef: UnifiedProfile[] = unifiedProfileStore.getState().profiles
  private isBootstrappingProfiles = false
  private silentRefreshScheduled = false
  private silentRefreshPromise: Promise<void> | null = null
  private pendingSilentRefreshAfterCurrent = false
  private modalObserver: MutationObserver | null = null
  private wasModalDemoted = false
  /** A just-generated key waiting to be pre-selected into a repository's draft. */
  private pendingGeneratedKeyPreselect: { repoPath: string; keyPath: string } | null = null

  private handleWindowSshKeysChanged = (e: Event): void => {
    this.handleSshKeysChanged((e as CustomEvent<SshKeysChangedDetail>).detail)
  }

  connectedCallback(): void {
    super.connectedCallback()
    const initialStoreState = unifiedProfileStore.getState()
    this.profiles = initialStoreState.profiles
    this.lastSyncedSshRevision = initialStoreState.sshCatalogRevision
    this.lastSyncedProfilesRef = initialStoreState.profiles
    this.unsubscribeProfileStore = unifiedProfileStore.subscribe(state => {
      this.profiles = state.profiles
      if (!this.open || this.isBootstrappingProfiles) return
      if (state.sshCatalogRevision !== this.lastSyncedSshRevision || state.profiles !== this.lastSyncedProfilesRef) {
        this.scheduleSilentRefresh()
      }
    })
    window.addEventListener('ssh-keys-changed', this.handleWindowSshKeysChanged)
    this.addEventListener('ssh-keys-changed', this.handleWindowSshKeysChanged)
  }

  firstUpdated(): void {
    const modal = this.shadowRoot?.querySelector('gn-modal')
    if (modal) {
      this.wasModalDemoted = modal.hasAttribute('demoted')
      this.modalObserver = new MutationObserver(() => {
        const isDemoted = modal.hasAttribute('demoted')
        if (this.wasModalDemoted && !isDemoted && this.open) {
          this.scheduleSilentRefresh()
        }
        this.wasModalDemoted = isDemoted
      })
      this.modalObserver.observe(modal, { attributes: true, attributeFilter: ['demoted'] })
    }
  }

  disconnectedCallback(): void {
    super.disconnectedCallback()
    this.unsubscribeProfileStore?.()
    this.unsubscribeProfileStore = null
    this.modalObserver?.disconnect()
    this.modalObserver = null
    window.removeEventListener('ssh-keys-changed', this.handleWindowSshKeysChanged)
    this.removeEventListener('ssh-keys-changed', this.handleWindowSshKeysChanged)
    if (this.copyFeedbackTimer !== null) {
      window.clearTimeout(this.copyFeedbackTimer)
      this.copyFeedbackTimer = null
    }
  }

  override async updated(changedProps: Map<string, unknown>): Promise<void> {
    if (changedProps.has('open')) {
      if (this.open) {
        this.error = null
        this.selectedRepoPath = null
        this.conversionPreviews = {}
        this.testResults = {}
        this.removalNotices = {}
        this.copiedItemId = null
        this.recentGeneratedKeys = {}
        this.pendingGeneratedKeyPreselect = null
        this.wasModalDemoted = Boolean(this.shadowRoot?.querySelector('gn-modal')?.hasAttribute('demoted'))
        await this.loadData()
      } else {
        this.loadGeneration++
      }
    }
  }

  public handleSshKeysChanged(detail?: SshKeysChangedDetail): void {
    if (detail?.generatedKeyPath) {
      const targetRepoPath = detail.targetRepoPath ?? dialogs.context('ssh')?.targetRepoPath ?? null
      if (targetRepoPath) {
        const next: Record<string, string> = {}
        for (const [repoPath, keyPath] of Object.entries(this.recentGeneratedKeys)) {
          if (!samePath(repoPath, targetRepoPath)) {
            next[repoPath] = keyPath
          }
        }
        next[targetRepoPath] = detail.generatedKeyPath
        this.recentGeneratedKeys = next
        // Pre-select in the target repository's draft once the silent refresh
        // has loaded the new key into the selector (see applyGeneratedKeyPreselect).
        this.pendingGeneratedKeyPreselect = { repoPath: targetRepoPath, keyPath: detail.generatedKeyPath }
      }
    }
    if (detail?.deletedKeyName) {
      const deletedName = detail.deletedKeyName
      const next: Record<string, string> = {}
      for (const [repoPath, keyPath] of Object.entries(this.recentGeneratedKeys)) {
        if (!keyPath.endsWith(`/${deletedName}`) && !keyPath.endsWith(`\\${deletedName}`)) {
          next[repoPath] = keyPath
        }
      }
      this.recentGeneratedKeys = next
      if (
        this.pendingGeneratedKeyPreselect &&
        (this.pendingGeneratedKeyPreselect.keyPath.endsWith(`/${deletedName}`) || this.pendingGeneratedKeyPreselect.keyPath.endsWith(`\\${deletedName}`))
      ) {
        this.pendingGeneratedKeyPreselect = null
      }
    }
    if (this.open) {
      this.scheduleSilentRefresh()
    }
  }

  private clearRecentGeneratedKey(repoPath: string): void {
    const next: Record<string, string> = {}
    for (const [p, keyPath] of Object.entries(this.recentGeneratedKeys)) {
      if (!samePath(p, repoPath)) {
        next[p] = keyPath
      }
    }
    this.recentGeneratedKeys = next
  }

  /**
   * Pre-select a just-generated key in the target repository's DRAFT only —
   * no override is saved and no remote is touched until the user applies it.
   * A draft with a manual, unsaved sshKeyPath edit wins over the pre-selection;
   * the recent key then stays available through the "use generated key"
   * suggestion fallback.
   */
  private applyGeneratedKeyPreselect(): void {
    const preselect = this.pendingGeneratedKeyPreselect
    if (!preselect) return
    this.pendingGeneratedKeyPreselect = null
    const repo = this.repositories.find(r => samePath(r.path, preselect.repoPath))
    if (!repo || !this.sshKeys.some(k => k.path === preselect.keyPath)) return
    const baseline = createRepoDraft(repo)
    const draft = this.drafts[repo.path]
    if (!draft || draft.sshKeyPath !== baseline.sshKeyPath) return
    this.drafts = {
      ...this.drafts,
      [repo.path]: { ...draft, sshKeyPath: preselect.keyPath },
    }
  }

  private scheduleSilentRefresh(): void {
    if (!this.open) return
    if (this.silentRefreshPromise) {
      this.pendingSilentRefreshAfterCurrent = true
      return
    }
    if (this.silentRefreshScheduled) return
    this.silentRefreshScheduled = true
    queueMicrotask(() => {
      this.silentRefreshScheduled = false
      if (!this.open) return
      const run = this.loadData({ silent: true }).finally(() => {
        if (this.silentRefreshPromise === run) {
          this.silentRefreshPromise = null
        }
        if (this.pendingSilentRefreshAfterCurrent && this.open) {
          this.pendingSilentRefreshAfterCurrent = false
          this.scheduleSilentRefresh()
        }
      })
      this.silentRefreshPromise = run
    })
  }

  private handleModalClose = (e: Event): void => {
    e.stopPropagation()
    this.close()
  }

  private close(): void {
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }))
  }

  private isOpPending(repoPath: string, op: RepoPendingOp): boolean {
    return Boolean(this.pendingOps[repoPath]?.[op])
  }

  private hasAnyPendingOp(repoPath: string, ops: RepoPendingOp[]): boolean {
    const entry = this.pendingOps[repoPath]
    if (!entry) return false
    return ops.some(op => Boolean(entry[op]))
  }

  private setPendingOp(repoPath: string, op: RepoPendingOp, active: boolean): void {
    const current = this.pendingOps[repoPath] ?? {}
    const nextEntry: Partial<Record<RepoPendingOp, boolean>> = {
      ...current,
      [op]: active,
    }
    if (!active) {
      delete nextEntry[op]
    }
    const nextOps = { ...this.pendingOps }
    if (Object.keys(nextEntry).length === 0) {
      delete nextOps[repoPath]
    } else {
      nextOps[repoPath] = nextEntry
    }
    this.pendingOps = nextOps
  }

  private async copyText(value: string, feedbackId: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value)
      if (this.copyFeedbackTimer !== null) {
        window.clearTimeout(this.copyFeedbackTimer)
      }
      this.copiedItemId = feedbackId
      this.copyFeedbackTimer = window.setTimeout(() => {
        this.copiedItemId = null
        this.copyFeedbackTimer = null
      }, 1800)
    } catch (err) {
      const reason = err instanceof Error ? err.message : msg('Unknown error')
      showToast(msg(str`Failed to copy to clipboard: ${reason}`), 'error')
    }
  }

  private formatTestResultForCopy(testResult: InlineSshTestState): string {
    const prefix = testResult.success ? msg('SSH connection succeeded') : msg('SSH connection failed')
    const draftPart = testResult.testingDraftKey ? ` (${msg('testing draft key')})` : ''
    const userPart = testResult.username ? ` ${msg(str`as ${testResult.username}`)}` : ''
    return `${prefix} (${testResult.remoteName} · ${testResult.target})${draftPart}${userPart}: ${testResult.message}`
  }

  private async loadData(options?: { silent?: boolean; resetDraftsForPaths?: string[] }): Promise<void> {
    const gen = ++this.loadGeneration
    if (!options?.silent) {
      this.loading = true
    }
    this.error = null

    try {
      if (!unifiedProfileStore.getState().config) {
        this.isBootstrappingProfiles = true
        try {
          await unifiedProfileService.loadUnifiedProfiles().catch(() => {})
        } finally {
          this.isBootstrappingProfiles = false
        }
      }
      if (gen !== this.loadGeneration) return

      const storeState = unifiedProfileStore.getState()
      this.profiles = storeState.profiles
      const syncedSshRevision = storeState.sshCatalogRevision
      const syncedProfilesRef = storeState.profiles

      const openRepoPaths = repositoryStore.getState().openRepositories.map(r => r.repository.path)
      const recentRepoPaths = repositoryStore.getState().recentRepositories.map(r => r.path)

      const [reposResult, sshKeysResult] = await Promise.allSettled([
        unifiedProfileService.inspectRegisteredRepositoriesAuth(openRepoPaths, recentRepoPaths),
        gitService.getSshKeys(),
      ])

      if (gen !== this.loadGeneration) return

      this.lastSyncedSshRevision = syncedSshRevision
      this.lastSyncedProfilesRef = syncedProfilesRef

      // Paths of keys that actually exist on disk right now. Null means the
      // listing failed — stale-draft reverts are skipped rather than applied
      // against an empty (falsely all-missing) set.
      let availableKeyPaths: Set<string> | null = null
      if (sshKeysResult.status === 'fulfilled' && sshKeysResult.value.success && sshKeysResult.value.data) {
        this.sshKeys = sshKeysResult.value.data
        availableKeyPaths = new Set(this.sshKeys.map(k => k.path))
        const filteredRecent: Record<string, string> = {}
        for (const [repoPath, keyPath] of Object.entries(this.recentGeneratedKeys)) {
          if (availableKeyPaths.has(keyPath)) {
            filteredRecent[repoPath] = keyPath
          }
        }
        this.recentGeneratedKeys = filteredRecent
      } else {
        this.sshKeys = []
      }

      if (reposResult.status === 'fulfilled') {
        const previousByPath = new Map(this.repositories.map(r => [r.path, r]))
        const resetPaths = options?.resetDraftsForPaths ?? []
        this.repositories = reposResult.value
        const nextDrafts: Record<string, RepoDraft> = {}
        for (const repo of reposResult.value) {
          const serverDraft = createRepoDraft(repo)
          const existingDraft = this.drafts[repo.path]
          const prevRepo = previousByPath.get(repo.path)
          const baselineDraft = prevRepo ? createRepoDraft(prevRepo) : serverDraft
          const hasUnsavedChanges =
            Boolean(existingDraft) &&
            (existingDraft.assignedProfileId !== baselineDraft.assignedProfileId ||
              existingDraft.policy !== baselineDraft.policy ||
              existingDraft.sshKeyPath !== baselineDraft.sshKeyPath)
          const shouldReset = resetPaths.some(p => samePath(p, repo.path))

          let draft = options?.silent && hasUnsavedChanges && !shouldReset ? existingDraft : serverDraft
          // A pending sshKeyPath edit pointing at a key that no longer exists
          // (deleted in the SSH dialog) reverts to the baseline so the draft
          // can't cling to a missing file — other pending edits survive, and
          // saved overrides keep surfacing via hasUnknownSavedKey.
          if (
            draft === existingDraft &&
            existingDraft &&
            availableKeyPaths !== null &&
            existingDraft.sshKeyPath !== baselineDraft.sshKeyPath &&
            existingDraft.sshKeyPath !== '' &&
            !availableKeyPaths.has(existingDraft.sshKeyPath)
          ) {
            draft = { ...existingDraft, sshKeyPath: baselineDraft.sshKeyPath }
          }
          nextDrafts[repo.path] = draft
        }
        this.drafts = nextDrafts
        this.applyGeneratedKeyPreselect()

        const activeRepoPath = this.getActiveRepoPath()
        const sorted = sortRepositories(reposResult.value, activeRepoPath)
        const currentSelected = this.selectedRepoPath ? sorted.find(r => samePath(r.path, this.selectedRepoPath!)) : undefined
        if (currentSelected) {
          this.selectedRepoPath = currentSelected.path
        } else if (sorted.length > 0) {
          const activeMatch = activeRepoPath ? sorted.find(r => samePath(r.path, activeRepoPath)) : undefined
          this.selectedRepoPath = activeMatch ? activeMatch.path : sorted[0].path
        } else {
          this.selectedRepoPath = null
        }
      } else {
        this.repositories = []
        this.selectedRepoPath = null
        this.error = reposResult.reason instanceof Error ? reposResult.reason.message : msg('Failed to inspect repository authentication')
      }
    } catch (err) {
      if (gen !== this.loadGeneration) return
      this.repositories = []
      this.error = err instanceof Error ? err.message : msg('Failed to inspect repository authentication')
    } finally {
      if (gen === this.loadGeneration) {
        this.loading = false
      }
    }
  }

  private getActiveRepoPath(): string | null {
    return repositoryStore.getState().getActiveRepository()?.repository.path ?? unifiedProfileStore.getState().currentRepositoryPath ?? null
  }

  private getDraft(repo: RegisteredRepositoryAuthSummary): RepoDraft {
    return this.drafts[repo.path] ?? createRepoDraft(repo)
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

  private handleDiscardDraft(repo: RegisteredRepositoryAuthSummary): void {
    this.drafts = {
      ...this.drafts,
      [repo.path]: createRepoDraft(repo),
    }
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

  private async handleSaveRepositoryAuth(repo: RegisteredRepositoryAuthSummary): Promise<void> {
    if (this.hasAnyPendingOp(repo.path, ['saving', 'removingKey', 'converting'])) return
    const draft = this.getDraft(repo)
    const profileChanged = draft.assignedProfileId !== (repo.assignedProfileId ?? '')
    const overrideChanged =
      draft.policy !== (repo.overrideConfig?.policy ?? '') || draft.sshKeyPath !== (repo.overrideConfig?.sshKeyPath ?? '')
    if (!profileChanged && !overrideChanged) return

    this.setPendingOp(repo.path, 'saving', true)
    let profileUpdated = false

    try {
      if (profileChanged) {
        if (draft.assignedProfileId) {
          await unifiedProfileService.assignUnifiedProfileToRepository(repo.path, draft.assignedProfileId)
        } else {
          await unifiedProfileService.unassignUnifiedProfileFromRepository(repo.path)
        }
        profileUpdated = true

        const activeRepoPath = unifiedProfileStore.getState().currentRepositoryPath
        if (activeRepoPath && samePath(activeRepoPath, repo.path)) {
          await unifiedProfileService.loadUnifiedProfileForRepository(activeRepoPath).catch(() => {})
        }
      }

      if (overrideChanged) {
        const payload = buildOverridePayload(draft)
        await unifiedProfileService.setRepoTransportOverride(repo.path, payload)
      }

      this.removalNotices = { ...this.removalNotices, [repo.path]: null }
      await this.loadData({ silent: true, resetDraftsForPaths: [repo.path] })
      this.emitRepoEvent('repo-auth-changed', repo.path)
      showToast(msg(str`Saved authentication settings for ${repo.name}`), 'success')
    } catch (err) {
      if (profileUpdated) {
        await this.loadData({ silent: true }).catch(() => {})
      }
      const reason = err instanceof Error ? err.message : msg('Unknown error')
      showToast(msg(str`Failed to save authentication settings: ${reason}`), 'error')
    } finally {
      this.setPendingOp(repo.path, 'saving', false)
    }
  }

  private async handleRemoveRepoSshKey(repo: RegisteredRepositoryAuthSummary): Promise<void> {
    if (this.hasAnyPendingOp(repo.path, ['saving', 'removingKey', 'converting']) || !repo.overrideConfig?.sshKeyPath) return
    this.setPendingOp(repo.path, 'removingKey', true)

    try {
      const preservedPolicy = repo.overrideConfig.policy ?? null
      const payload: RepoTransportOverride | null = preservedPolicy !== null ? { policy: preservedPolicy, sshKeyPath: null } : null
      await unifiedProfileService.setRepoTransportOverride(repo.path, payload)
      await this.loadData({ silent: true, resetDraftsForPaths: [repo.path] })

      const updatedRepo = this.repositories.find(r => samePath(r.path, repo.path))
      const inheritedOrigin = describeInheritedOrigin(updatedRepo)
      const notice = msg(str`Repository SSH key override cleared (files in ~/.ssh were not modified). Now inheriting from ${inheritedOrigin}.`)

      this.removalNotices = { ...this.removalNotices, [repo.path]: notice }
      this.emitRepoEvent('repo-auth-changed', repo.path)
      showToast(msg(str`Removed repository SSH key override for ${repo.name}`), 'success')
    } catch (err) {
      const reason = err instanceof Error ? err.message : msg('Unknown error')
      showToast(msg(str`Failed to remove repository SSH key: ${reason}`), 'error')
    } finally {
      this.setPendingOp(repo.path, 'removingKey', false)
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
    const draftForcesSshBlock = draft.policy === 'sshOnly'

    for (const remote of repo.remotes) {
      const blockedSshOnlyOnHttps = remote.protocol === 'https' && remote.policy === 'sshOnly' && Boolean(remote.blockingError)
      if (remote.protocol === 'https' && remote.suggestedSshUrl && (draftForcesSshBlock || blockedSshOnlyOnHttps)) {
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
    if (this.hasAnyPendingOp(repo.path, ['saving', 'removingKey', 'converting'])) return
    this.setPendingOp(repo.path, 'converting', true)

    try {
      const draft = this.getDraft(repo)
      const profileChanged = draft.assignedProfileId !== (repo.assignedProfileId ?? '')
      if (profileChanged) {
        if (draft.assignedProfileId) {
          await unifiedProfileService.assignUnifiedProfileToRepository(repo.path, draft.assignedProfileId)
        } else {
          await unifiedProfileService.unassignUnifiedProfileFromRepository(repo.path)
        }
        const activeRepoPath = unifiedProfileStore.getState().currentRepositoryPath
        if (activeRepoPath && samePath(activeRepoPath, repo.path)) {
          await unifiedProfileService.loadUnifiedProfileForRepository(activeRepoPath).catch(() => {})
        }
      }

      const payload = buildOverridePayload(draft)
      await unifiedProfileService.setRepoTransportOverride(repo.path, payload)

      const result = await gitService.setRemoteUrl(repo.path, preview.remoteName, preview.toUrl, false)
      if (!result.success) {
        await this.loadData({ silent: true, resetDraftsForPaths: [repo.path] })
        this.emitRepoEvent('repo-auth-changed', repo.path)
        const reason = result.error?.message ?? msg('Unknown error')
        showToast(msg(str`Settings saved, but failed to convert remote "${preview.remoteName}": ${reason}`), 'error')
        return
      }

      this.conversionPreviews = { ...this.conversionPreviews, [repo.path]: null }
      await this.loadData({ silent: true, resetDraftsForPaths: [repo.path] })
      this.emitRepoEvent('remotes-changed', repo.path)
      this.emitRepoEvent('repo-auth-changed', repo.path)
      const protocolLabel = preview.direction === 'to-ssh' ? 'SSH' : 'HTTPS'
      showToast(msg(str`Saved settings and converted "${preview.remoteName}" to ${protocolLabel}`), 'success')
    } catch (err) {
      const reason = err instanceof Error ? err.message : msg('Unknown error')
      showToast(msg(str`Failed to save and convert remote: ${reason}`), 'error')
    } finally {
      this.setPendingOp(repo.path, 'converting', false)
    }
  }

  private getTestableRemote(repo: RegisteredRepositoryAuthSummary): RegisteredRemoteAuthSummary | null {
    const sshRemote = repo.remotes.find(r => r.protocol === 'ssh')
    if (sshRemote) return sshRemote
    return repo.remotes.find(r => Boolean(r.suggestedSshUrl)) ?? null
  }

  private async handleTestSsh(repo: RegisteredRepositoryAuthSummary, targetRemote?: RegisteredRemoteAuthSummary): Promise<void> {
    if (this.isOpPending(repo.path, 'testing')) return
    const remote = targetRemote ?? this.getTestableRemote(repo)
    if (!remote) return

    const sshTarget = remote.protocol === 'ssh' ? remote.remoteUrl : remote.suggestedSshUrl
    if (!sshTarget) return

    const draft = this.getDraft(repo)
    const selectedProfile = resolveSelectedProfile(repo, draft, this.profiles)
    const httpsForced = isHttpsForced(draft, selectedProfile)
    const draftKeyPath = draft.sshKeyPath.trim()
    const savedOverrideKeyPath = (repo.overrideConfig?.sshKeyPath ?? '').trim()
    const identityKeyPath = httpsForced ? remote.effectiveSshKeyPath : (draftKeyPath || remote.effectiveSshKeyPath)
    const testingDraftKey = !httpsForced && Boolean(draftKeyPath) && draftKeyPath !== savedOverrideKeyPath

    this.setPendingOp(repo.path, 'testing', true)
    try {
      const result = await gitService.testSshConnection(sshTarget, {
        identityKeyPath,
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
            testedKeyPath: identityKeyPath ?? null,
            testingDraftKey,
          },
        }
      } else {
        this.testResults = {
          ...this.testResults,
          [repo.path]: {
            remoteName: remote.remoteName,
            target: sshTarget,
            success: false,
            message: result.error?.message || msg('SSH connection test failed'),
            testedKeyPath: identityKeyPath ?? null,
            testingDraftKey,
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
          message: err instanceof Error ? err.message : msg('SSH connection test failed'),
          testedKeyPath: identityKeyPath ?? null,
          testingDraftKey,
        },
      }
    } finally {
      this.setPendingOp(repo.path, 'testing', false)
    }
  }

  private async handleRemoveMissingRecent(repo: RegisteredRepositoryAuthSummary): Promise<void> {
    const store = repositoryStore.getState()
    const matches = store.recentRepositories.filter(r => samePath(r.path, repo.path))
    for (const entry of matches) {
      store.removeRecentRepository(entry.path)
    }
    await this.loadData({ silent: true })
    showToast(msg(str`Removed "${repo.name}" from recent repositories`), 'success')
  }

  private async handlePreviewAndCleanUp(): Promise<void> {
    if (this.pruningStale) return
    this.pruningStale = true

    try {
      const preview = await unifiedProfileService.pruneStaleRepositoryMappings(true)
      const uniqueMappingPaths = Array.from(new Set([...preview.staleAssignmentPaths, ...preview.staleOverridePaths]))
      const missingRepos = this.repositories.filter(r => !r.existsOnDisk)
      const recentState = repositoryStore.getState().recentRepositories
      const staleRecentPaths = recentState.filter(rec => missingRepos.some(m => samePath(m.path, rec.path))).map(rec => rec.path)
      const staleBookmarkPaths = missingRepos.filter(m => m.sources.includes('bookmark')).map(m => m.path)

      const totalItems = uniqueMappingPaths.length + staleRecentPaths.length + staleBookmarkPaths.length
      if (totalItems === 0) {
        showToast(msg('No stale mappings, recents, or bookmarks found for missing repositories.'), 'info')
        return
      }

      const details: string[] = []
      if (preview.staleAssignmentPaths.length > 0) {
        const assignmentList = preview.staleAssignmentPaths.map(p => `• ${p}`).join('\n')
        details.push(msg(str`Profile assignments (${preview.staleAssignmentPaths.length}):\n${assignmentList}`))
      }
      if (preview.staleOverridePaths.length > 0) {
        const overrideList = preview.staleOverridePaths.map(p => `• ${p}`).join('\n')
        details.push(msg(str`Transport overrides (${preview.staleOverridePaths.length}):\n${overrideList}`))
      }
      if (staleRecentPaths.length > 0) {
        const recentList = staleRecentPaths.map(p => `• ${p}`).join('\n')
        details.push(msg(str`Recent repositories (${staleRecentPaths.length}):\n${recentList}`))
      }
      if (staleBookmarkPaths.length > 0) {
        const bookmarkList = staleBookmarkPaths.map(p => `• ${p}`).join('\n')
        details.push(msg(str`Bookmarks (${staleBookmarkPaths.length}):\n${bookmarkList}`))
      }

      const detailsText = details.join('\n\n')
      const confirmBody =
        totalItems === 1
          ? msg(str`Remove 1 stale entry for repositories missing on disk?\n\n${detailsText}`)
          : msg(str`Remove ${totalItems} stale entries for repositories missing on disk?\n\n${detailsText}`)
      const confirmed = await showConfirm(msg('Clean Up Stale Repository Mappings'), confirmBody, 'warning')
      if (!confirmed) {
        return
      }

      let removedCount = 0
      if (uniqueMappingPaths.length > 0) {
        const result = await unifiedProfileService.pruneStaleRepositoryMappings(false, uniqueMappingPaths)
        removedCount += result.removedCount
      }
      if (staleRecentPaths.length > 0) {
        const store = repositoryStore.getState()
        for (const path of staleRecentPaths) {
          store.removeRecentRepository(path)
        }
        removedCount += staleRecentPaths.length
      }
      for (const path of staleBookmarkPaths) {
        const res = await gitService.removeBookmark(path)
        if (res.success) {
          removedCount += 1
        }
      }

      await this.loadData({ silent: true })
      this.dispatchEvent(
        new CustomEvent('repo-auth-changed', {
          detail: { repositoryPath: null },
          bubbles: true,
          composed: true,
        }),
      )
      showToast(
        removedCount === 1
          ? msg('Cleaned up 1 stale repository entry')
          : msg(str`Cleaned up ${removedCount} stale repository entries`),
        'success',
      )
    } catch (err) {
      const reason = err instanceof Error ? err.message : msg('Unknown error')
      showToast(msg(str`Failed to clean up stale mappings: ${reason}`), 'error')
    } finally {
      this.pruningStale = false
    }
  }

  private renderCopyableKeyPath(repoPath: string, keyPath: string | null) {
    if (!keyPath) return nothing
    const feedbackId = `key:${repoPath}`
    const isCopied = this.copiedItemId === feedbackId
    return html`
      <code>${keyPath}</code>
      <button
        type="button"
        class="btn-compact copy-key-path-btn"
        aria-label=${msg('Copy SSH key path')}
        title=${msg('Copy SSH key path')}
        @click=${() => this.copyText(keyPath, feedbackId)}
      >
        ${isCopied ? msg('Copied') : msg('Copy')}
      </button>
    `
  }

  private renderOriginSummary(repo: RegisteredRepositoryAuthSummary) {
    const primary = repo.remotes[0]
    if (!primary) {
      if (repo.effectiveProfileName) {
        return html`
          <div class="origin-badges">
            <span class="badge">${msg(str`Profile: ${repo.effectiveProfileName}`)}</span>
            <button class="btn-link" @click=${() => dialogs.open('profileManager')}>${msg('Profiles & Accounts…')}</button>
          </div>
        `
      }
      return html`<span class="badge">${msg('No profile assigned')}</span>`
    }

    const source = primary.credentialSource
    if (source === 'repo-override-key') {
      return html`
        <div class="origin-badges">
          <span class="badge explicit">${msg('Explicit')}</span>
          <span class="badge ssh">${msg('Repo Override Key')}</span>
          ${this.renderCopyableKeyPath(repo.path, primary.effectiveSshKeyPath)}
        </div>
      `
    }

    if (source === 'profile-ssh-key' || source === 'https-profile-token') {
      const profileName = repo.effectiveProfileName || msg('Default')
      return html`
        <div class="origin-badges">
          <span class="badge explicit">${msg('Explicit')}</span>
          <span class="badge ${source === 'profile-ssh-key' ? 'ssh' : 'https'}">${msg(str`Inherited from profile ${profileName}`)}</span>
          ${source === 'profile-ssh-key' ? this.renderCopyableKeyPath(repo.path, primary.effectiveSshKeyPath) : nothing}
          <button class="btn-link" @click=${() => dialogs.open('profileManager')}>${msg('Profiles & Accounts…')}</button>
        </div>
      `
    }

    if (source === 'ssh-config' || source === 'ssh-agent' || source === 'default-key' || source === 'manual-core-ssh-command') {
      const originLabel =
        source === 'ssh-config'
          ? msg('System: ~/.ssh/config')
          : source === 'ssh-agent'
            ? msg('System: ssh-agent')
            : source === 'default-key'
              ? msg('System: default key')
              : msg('System: core.sshCommand')
      return html`
        <div class="origin-badges">
          <span class="badge system-fallback">${msg('System Fallback')}</span>
          <span class="badge system-fallback-detail">${originLabel}</span>
          ${this.renderCopyableKeyPath(repo.path, primary.effectiveSshKeyPath)}
          ${repo.effectiveProfileName ? html`<button class="btn-link" @click=${() => dialogs.open('profileManager')}>${msg('Profiles & Accounts…')}</button>` : nothing}
        </div>
      `
    }

    return html`
      <div class="origin-badges">
        <span class="badge warn">${msg('No active credential resolved')}</span>
        ${repo.effectiveProfileName ? html`<button class="btn-link" @click=${() => dialogs.open('profileManager')}>${msg('Profiles & Accounts…')}</button>` : nothing}
      </div>
    `
  }

  private renderRemoteRow(repo: RegisteredRepositoryAuthSummary, remote: RegisteredRemoteAuthSummary) {
    const badge = getAuthBadge(remote)
    const canConvertToSsh = repo.existsOnDisk && repo.isValidRepo && remote.protocol === 'https' && Boolean(remote.suggestedSshUrl)
    const canConvertToHttps = repo.existsOnDisk && repo.isValidRepo && remote.protocol === 'ssh' && Boolean(remote.canonicalHttpsUrl)
    const canTestSsh = repo.existsOnDisk && repo.isValidRepo && (remote.protocol === 'ssh' || Boolean(remote.suggestedSshUrl))
    const isTesting = this.isOpPending(repo.path, 'testing')
    const isMutatingOverride = this.hasAnyPendingOp(repo.path, ['saving', 'removingKey', 'converting'])
    const isBlockedHttpsSshOnly = Boolean(remote.blockingError) && remote.protocol === 'https' && remote.policy === 'sshOnly' && Boolean(remote.suggestedSshUrl)

    return html`
      <div class="remote-row">
        <div class="remote-main">
          <div class="remote-title-line">
            <span class="remote-name">${remote.remoteName}</span>
            <span class="badge ${badge.cssClass}">${badge.label}</span>
            ${remote.sshHostDetails?.alias ? html`<span class="badge">${msg(str`Host: ${remote.sshHostDetails.alias}`)}</span>` : nothing}
          </div>
          <div class="remote-url">${remote.remoteUrl || msg('(empty URL)')}</div>
          ${
            remote.hasSeparatePushUrl && remote.pushUrl
              ? html`
                  <div class="push-url-warning">
                    <span class="badge warn">${msg('Separate push URL')}</span>
                    <span>${remote.pushUrl}</span>
                  </div>
                `
              : nothing
          }
          ${
            remote.blockingError
              ? html`
                  <div class="inline-message error ${isBlockedHttpsSshOnly ? 'inline-message-row' : ''}">
                    <span class="inline-message-body">${remote.blockingError}</span>
                    ${
                      isBlockedHttpsSshOnly
                        ? html`
                            <div class="inline-message-actions">
                              <button
                                type="button"
                                class="btn-compact preview-convert-ssh-btn"
                                ?disabled=${isMutatingOverride}
                                @click=${() => this.startConversionPreview(repo, remote, 'to-ssh')}
                              >
                                ${msg('Preview Conversion to SSH')}
                              </button>
                            </div>
                          `
                        : nothing
                    }
                  </div>
                `
              : nothing
          }
        </div>
        <div class="remote-actions">
          ${
            canTestSsh
              ? html`<button class="btn remote-test-ssh-btn test-ssh-btn" ?disabled=${isTesting} @click=${() => this.handleTestSsh(repo, remote)}>${isTesting ? msg('Testing SSH...') : msg('Test SSH')}</button>`
              : nothing
          }
          ${
            canConvertToSsh
              ? html`<button class="btn" ?disabled=${isMutatingOverride} @click=${() => this.startConversionPreview(repo, remote, 'to-ssh')}>${msg('→ SSH')}</button>`
              : canConvertToHttps
                ? html`<button class="btn" ?disabled=${isMutatingOverride} @click=${() => this.startConversionPreview(repo, remote, 'to-https')}>${msg('→ HTTPS')}</button>`
                : nothing
          }
        </div>
      </div>
    `
  }

  private renderRemotesSection(repo: RegisteredRepositoryAuthSummary) {
    if (!repo.existsOnDisk) {
      return html`<div class="remotes-box"><span class="subtitle">${msg('Repository directory does not exist on disk.')}</span></div>`
    }
    if (!repo.isValidRepo) {
      return html`<div class="remotes-box"><span class="subtitle">${msg('Directory is not a valid Git repository.')}</span></div>`
    }
    if (repo.remotes.length === 0) {
      return html`<div class="remotes-box"><span class="subtitle">${msg('No remote configured')}</span></div>`
    }

    const primaryRemote = repo.remotes[0]
    const extraRemotes = repo.remotes.slice(1)

    return html`
      <div class="remotes-box">
        <div class="remotes-header">
          <span class="control-label">${msg(str`Remotes (${repo.remotes.length})`)}</span>
        </div>
        ${this.renderRemoteRow(repo, primaryRemote)}
        ${
          extraRemotes.length > 0
            ? html`
                <details class="extra-remotes-details">
                  <summary class="extra-remotes-summary">
                    ${extraRemotes.length === 1 ? msg('+1 additional remote') : msg(str`+${extraRemotes.length} additional remotes`)}
                  </summary>
                  <div class="extra-remotes-list">
                    ${extraRemotes.map(remote => this.renderRemoteRow(repo, remote))}
                  </div>
                </details>
              `
            : nothing
        }
      </div>
    `
  }

  private renderRepoListItem(repo: RegisteredRepositoryAuthSummary, isSelected: boolean) {
    const draft = this.getDraft(repo)
    const dirty = isDraftDirty(repo, draft)
    const hasIssue = repoHasIssue(repo)
    const summaryBadge = getRepoSummaryBadge(repo)
    const healthClass =
      !repo.existsOnDisk || Boolean(repo.error) || repo.remotes.some(r => Boolean(r.blockingError))
        ? 'error'
        : !repo.isValidRepo || repo.remotes.length === 0 || repo.remotes.some(r => r.credentialSource === 'none')
          ? 'warn'
          : 'ok'

    const selectedProfile = draft.assignedProfileId ? this.profiles.find(p => p.id === draft.assignedProfileId) : undefined
    const effectiveProfileLabel = selectedProfile
      ? selectedProfile.name
      : draft.assignedProfileId === '' && repo.assignedProfileId
        ? msg('Auto-detect (pending)')
        : repo.effectiveProfileName || msg('No profile')

    return html`
      <button
        type="button"
        class="repo-list-item ${isSelected ? 'selected' : ''} ${hasIssue ? 'has-issue' : ''}"
        data-repo-path=${repo.path}
        aria-current=${isSelected ? 'true' : 'false'}
        @click=${() => {
          this.selectedRepoPath = repo.path
        }}
      >
        <div class="repo-list-item-top">
          <span class="health-dot ${healthClass}" aria-hidden="true"></span>
          <span class="repo-list-name">${repo.name}</span>
          ${dirty ? html`<span class="dirty-indicator" title=${msg('Unsaved changes')} aria-label=${msg('Unsaved changes')}>●</span>` : nothing}
          <span class="badge ${summaryBadge.cssClass}">${summaryBadge.label}</span>
        </div>
        <div class="repo-list-item-sub">${msg(str`Profile: ${effectiveProfileLabel}`)}</div>
      </button>
    `
  }

  private renderRepositoryInspector(repo: RegisteredRepositoryAuthSummary) {
    const draft = this.getDraft(repo)
    const selectedProfile = resolveSelectedProfile(repo, draft, this.profiles)
    const httpsForced = isHttpsForced(draft, selectedProfile)
    const dirty = isDraftDirty(repo, draft)
    const hasUnknownSavedKey = Boolean(draft.sshKeyPath) && !this.sshKeys.some(k => k.path === draft.sshKeyPath)
    const hasExplicitRepoSshKey = Boolean(repo.overrideConfig?.sshKeyPath)
    const conversionPreview = repo.existsOnDisk && repo.isValidRepo ? this.getGuidedConversionTarget(repo) : null
    const testResult = this.testResults[repo.path]
    const removalNotice = this.removalNotices[repo.path]
    const hasIssue = repoHasIssue(repo)
    const suggestedKeyPath = Object.entries(this.recentGeneratedKeys).find(([p]) => samePath(p, repo.path))?.[1] ?? null
    const suggestedKey = suggestedKeyPath ? this.sshKeys.find(k => k.path === suggestedKeyPath) ?? null : null
    const findSshKey = (keyPath?: string | null): SshKey | undefined =>
      keyPath ? this.sshKeys.find(k => k.path === keyPath) : undefined

    const testedKey = testResult
      ? findSshKey(testResult.testedKeyPath) ??
        findSshKey(draft.sshKeyPath.trim()) ??
        findSshKey(repo.remotes.find(r => r.remoteName === testResult.remoteName)?.effectiveSshKeyPath) ??
        null
      : null

    const profileSelectId = 'repo-inspector-profile'
    const policySelectId = 'repo-inspector-policy'
    const sshKeySelectId = 'repo-inspector-ssh-key'
    const isSaving = this.isOpPending(repo.path, 'saving')
    const isRemovingKey = this.isOpPending(repo.path, 'removingKey')
    const isConverting = this.isOpPending(repo.path, 'converting')
    const isMutatingOverride = this.hasAnyPendingOp(repo.path, ['saving', 'removingKey', 'converting'])

    const profileName = selectedProfile?.name ?? repo.effectiveProfileName ?? msg('Selected')
    const httpsForcedHint =
      draft.policy === 'httpsProfile'
        ? msg('Disabled because Transport Policy forces Profile HTTPS.')
        : msg(str`Disabled because profile "${profileName}" uses Profile HTTPS.`)
    const autoDetectDetail =
      repo.effectiveProfileName && !repo.assignedProfileId ? msg(str`using ${repo.effectiveProfileName}`) : msg('automatic')

    return html`
      <article class="repo-inspector ${hasIssue ? 'has-issue' : ''}" data-repo-path=${repo.path}>
        <section class="inspector-section">
          <div class="section-title">${msg('Identity & Profile')}</div>
          <div class="repo-header">
            <div class="repo-identity">
              <div class="repo-title-row">
                <span class="repo-name">${repo.name}</span>
                ${repo.sources.map(source => html`<span class="badge source">${source}</span>`)}
                ${!repo.existsOnDisk ? html`<span class="badge error">${msg('Missing on disk')}</span>` : !repo.isValidRepo ? html`<span class="badge warn">${msg('Not a Git repository')}</span>` : nothing}
              </div>
              <div class="repo-path">${repo.path}</div>
              ${
                !repo.existsOnDisk && repo.sources.includes('recent')
                  ? html`
                      <div>
                        <button type="button" class="btn btn-compact remove-recent-btn" @click=${() => this.handleRemoveMissingRecent(repo)}>
                          ${msg('Remove from Recents')}
                        </button>
                      </div>
                    `
                  : nothing
              }
            </div>

            <div class="profile-control">
              <label class="control-label" for=${profileSelectId}>${msg('Assigned Profile')}</label>
              <select
                id=${profileSelectId}
                class="form-select profile-select"
                aria-label=${msg(str`Assigned profile for ${repo.name}`)}
                .value=${draft.assignedProfileId}
                ?disabled=${isMutatingOverride}
                @change=${(e: Event) => this.updateDraft(repo, { assignedProfileId: (e.target as HTMLSelectElement).value })}
              >
                <option value="" ?selected=${draft.assignedProfileId === ''}>
                  ${msg(str`Auto-detect (${autoDetectDetail})`)}
                </option>
                ${this.profiles.map(profile => html`<option value=${profile.id} ?selected=${draft.assignedProfileId === profile.id}>${profile.name}</option>`)}
              </select>
            </div>
          </div>

          ${repo.error ? html`<div class="inline-message error">${msg(str`Inspection error: ${repo.error}`)}</div>` : nothing}
        </section>

        <section class="inspector-section">
          <div class="section-title">${msg('Effective Authentication')}</div>
          <div class="auth-controls-grid">
            <div class="auth-field">
              <label class="control-label" for=${policySelectId}>${msg('Transport Policy')}</label>
              <select
                id=${policySelectId}
                class="form-select policy-select"
                aria-label=${msg(str`Transport policy for ${repo.name}`)}
                .value=${draft.policy}
                ?disabled=${isMutatingOverride}
                @change=${(e: Event) => this.updateDraft(repo, { policy: (e.target as HTMLSelectElement).value as RemoteTransportPolicy | '' })}
              >
                <option value="" ?selected=${draft.policy === ''}>${msg('Inherit from Profile')}</option>
                <option value="auto" ?selected=${draft.policy === 'auto'}>${msg('Auto (SSH → Profile HTTPS)')}</option>
                <option value="sshOnly" ?selected=${draft.policy === 'sshOnly'}>${msg('SSH Only (Fail-Closed)')}</option>
                <option value="httpsProfile" ?selected=${draft.policy === 'httpsProfile'}>${msg('Force Profile HTTPS')}</option>
              </select>
            </div>

            <div class="auth-field">
              <label class="control-label" for=${sshKeySelectId}>${msg('Repository SSH Key (~/.ssh)')}</label>
              <select
                id=${sshKeySelectId}
                class="form-select ssh-key-select"
                aria-label=${msg(str`Repository SSH key for ${repo.name}`)}
                .value=${draft.sshKeyPath}
                ?disabled=${isMutatingOverride || httpsForced}
                @change=${(e: Event) => this.updateDraft(repo, { sshKeyPath: (e.target as HTMLSelectElement).value })}
              >
                <option value="" ?selected=${draft.sshKeyPath === ''}>${msg('Inherit from Profile / System default')}</option>
                ${hasUnknownSavedKey ? html`<option value=${draft.sshKeyPath} selected>${draft.sshKeyPath}</option>` : nothing}
                ${this.sshKeys.map(key => html`<option value=${key.path} ?selected=${draft.sshKeyPath === key.path}>${key.name} (${key.keyType})</option>`)}
              </select>
              <button
                type="button"
                class="btn-link manage-ssh-keys-link"
                @click=${() => dialogs.open('ssh', { returnTo: 'repoAuth', initialTab: 'keys', targetRepoPath: repo.path })}
              >
                ${msg('Generate or manage keys…')}
              </button>
              ${httpsForced ? html`<div class="field-hint ssh-forced-https-hint">${httpsForcedHint}</div>` : nothing}
              ${
                suggestedKey && draft.sshKeyPath !== suggestedKey.path
                  ? html`
                      <div class="inline-message info quick-key-suggestion" role="status" aria-live="polite">
                        <button
                          type="button"
                          class="btn-link use-generated-key-btn"
                          ?disabled=${isMutatingOverride || httpsForced}
                          @click=${() => {
                            this.updateDraft(repo, { sshKeyPath: suggestedKey.path })
                            this.clearRecentGeneratedKey(repo.path)
                          }}
                        >
                          ${msg(str`Use ${suggestedKey.name} in this repository`)}
                        </button>
                      </div>
                    `
                  : nothing
              }
            </div>
          </div>

          <div class="origin-row">
            ${this.renderOriginSummary(repo)}
            ${
              hasExplicitRepoSshKey
                ? html`
                    <button
                      type="button"
                      class="btn btn-danger-outline remove-repo-key-btn"
                      title=${msg('Clear repository SSH key override without deleting files in ~/.ssh')}
                      ?disabled=${isMutatingOverride}
                      @click=${() => this.handleRemoveRepoSshKey(repo)}
                    >
                      ${isRemovingKey ? msg('Removing...') : msg('Remove Repo SSH Key')}
                    </button>
                  `
                : nothing
            }
          </div>

          ${removalNotice ? html`<div class="inline-message info" role="status" aria-live="polite">${removalNotice}</div>` : nothing}
        </section>

        <section class="inspector-section">
          <div class="section-title">${msg('Remotes & Conversion')}</div>
          ${this.renderRemotesSection(repo)}

          ${
            conversionPreview
              ? html`
                  <div class="convert-panel">
                    <div class="convert-panel-title">
                      ${
                        conversionPreview.direction === 'to-ssh'
                          ? msg(str`Remote "${conversionPreview.remoteName}" uses HTTPS while SSH is selected or required. Convert fetch URL to SSH?`)
                          : msg(str`Convert remote "${conversionPreview.remoteName}" fetch URL to HTTPS?`)
                      }
                    </div>
                    <div class="convert-urls">
                      <div>${msg(str`From: ${conversionPreview.fromUrl}`)}</div>
                      <div>${msg(str`To: ${conversionPreview.toUrl}`)}</div>
                    </div>
                    ${
                      conversionPreview.direction === 'to-ssh' && conversionPreview.profileSshHostAlias
                        ? html`<div>${msg(str`Uses Profile SSH host alias: ${conversionPreview.profileSshHostAlias}`)}</div>`
                        : nothing
                    }
                    ${
                      conversionPreview.hasSeparatePushUrl
                        ? html`<div>${conversionPreview.pushUrl ? msg(str`Separate push URL will be preserved (${conversionPreview.pushUrl}).`) : msg('Separate push URL will be preserved.')}</div>`
                        : nothing
                    }
                    <div class="convert-actions">
                      ${
                        this.conversionPreviews[repo.path]
                          ? html`
                              <button
                                class="btn"
                                ?disabled=${isConverting}
                                @click=${() => {
                                  this.conversionPreviews = { ...this.conversionPreviews, [repo.path]: null }
                                }}
                              >
                                ${msg('Cancel')}
                              </button>
                            `
                          : nothing
                      }
                      <button
                        class="btn btn-primary save-convert-btn"
                        ?disabled=${isMutatingOverride}
                        @click=${() => this.handleSaveAndConvertRemote(repo, conversionPreview)}
                      >
                        ${
                          isConverting
                            ? msg('Converting...')
                            : conversionPreview.direction === 'to-ssh'
                              ? msg('Save & Convert Remote to SSH')
                              : msg('Save & Convert Remote to HTTPS')
                        }
                      </button>
                    </div>
                  </div>
                `
              : nothing
          }

          ${
            testResult
              ? html`
                  <div class="inline-message inline-message-row ${testResult.success ? 'success' : 'error'}" role="status" aria-live="polite">
                    <div class="inline-message-body">
                      <strong>${testResult.success ? msg('SSH connection succeeded') : msg('SSH connection failed')}</strong>
                      (${testResult.remoteName} · ${testResult.target})${testResult.testingDraftKey ? ` (${msg('testing draft key')})` : ''}${testResult.username ? ` ${msg(str`as ${testResult.username}`)}` : ''}: ${testResult.message}
                    </div>
                    <div class="inline-message-actions">
                      <button
                        type="button"
                        class="btn-compact copy-test-result-btn"
                        aria-label=${msg('Copy SSH test result')}
                        title=${msg('Copy SSH test result')}
                        @click=${() => this.copyText(this.formatTestResultForCopy(testResult), `test:${repo.path}`)}
                      >
                        ${this.copiedItemId === `test:${repo.path}` ? msg('Copied') : msg('Copy')}
                      </button>
                      ${
                        !testResult.success && testedKey?.publicKey
                          ? html`
                              <button
                                type="button"
                                class="btn-compact copy-test-public-key-btn"
                                @click=${() => this.copyText(testedKey.publicKey!, `pubkey:${repo.path}`)}
                              >
                                ${this.copiedItemId === `pubkey:${repo.path}` ? msg('Copied Public Key') : msg('Copy Public Key')}
                              </button>
                            `
                          : nothing
                      }
                      ${
                        !testResult.success
                          ? html`
                              <button
                                type="button"
                                class="btn-compact open-ssh-management-btn"
                                @click=${() => dialogs.open('ssh', { returnTo: 'repoAuth', initialTab: 'keys', targetRepoPath: repo.path })}
                              >
                                ${msg('Open in SSH Key Management')}
                              </button>
                            `
                          : nothing
                      }
                    </div>
                  </div>
                `
              : nothing
          }
        </section>

        ${
          dirty
            ? html`
                <div class="inspector-dirty-bar" role="status" aria-live="polite">
                  <span class="dirty-bar-text">${msg('Unsaved changes')}</span>
                  <div class="action-group">
                    <button
                      type="button"
                      class="btn discard-changes-btn"
                      ?disabled=${isMutatingOverride}
                      @click=${() => this.handleDiscardDraft(repo)}
                    >
                      ${msg('Discard')}
                    </button>
                    <button
                      type="button"
                      class="btn btn-primary save-changes-btn"
                      ?disabled=${isMutatingOverride}
                      @click=${() => this.handleSaveRepositoryAuth(repo)}
                    >
                      ${isSaving ? msg('Saving...') : msg('Save Changes')}
                    </button>
                  </div>
                </div>
              `
            : nothing
        }
      </article>
    `
  }

  private renderContent() {
    if (this.loading && this.repositories.length === 0) {
      return html`
        <div class="loading-state" role="status" aria-live="polite">
          <div class="spinner"></div>
          <div>${msg('Inspecting repository authentication settings...')}</div>
        </div>
      `
    }

    if (this.error) {
      return html`
        <div class="banner error">
          <span>${this.error}</span>
          <button class="btn" @click=${() => this.loadData()}>${msg('Retry')}</button>
        </div>
      `
    }

    if (this.repositories.length === 0) {
      return html`
        <div class="empty-state">
          <div>${msg('No registered repositories found yet.')}</div>
          <div class="subtitle">${msg('Open or clone a repository to manage per-repository SSH keys, transport policies, and profile authentication here.')}</div>
          <button class="btn btn-primary" @click=${() => dialogs.open('ssh', { returnTo: 'repoAuth', initialTab: 'keys' })}>${msg('SSH Key Management')}</button>
        </div>
      `
    }

    const missingCount = this.repositories.filter(r => !r.existsOnDisk).length
    const missingBanner =
      missingCount > 0
        ? html`
            <div class="banner warning stale-cleanup-banner">
              <span>${missingCount === 1 ? msg('1 registered repository is missing on disk.') : msg(str`${missingCount} registered repositories are missing on disk.`)}</span>
              <button class="btn preview-cleanup-btn" ?disabled=${this.pruningStale} @click=${this.handlePreviewAndCleanUp}>
                ${this.pruningStale ? msg('Cleaning Up...') : msg('Preview & Clean Up')}
              </button>
            </div>
          `
        : nothing

    const filtered = filterRepositories(this.repositories, this.filterMode, this.searchQuery)
    if (filtered.length === 0) {
      return html`
        ${missingBanner}
        <div class="empty-state">
          <div>${msg('No repositories match the current search or filter.')}</div>
          <button
            class="btn"
            @click=${() => {
              this.searchQuery = ''
              this.filterMode = 'all'
            }}
          >
            ${msg('Clear Filters')}
          </button>
        </div>
      `
    }

    const sortedFiltered = sortRepositories(filtered, this.getActiveRepoPath())
    const selectedRepo =
      (this.selectedRepoPath ? sortedFiltered.find(r => samePath(r.path, this.selectedRepoPath!)) : undefined) ?? sortedFiltered[0]

    return html`
      ${missingBanner}
      <div class="master-detail">
        <div class="master-list" aria-label=${msg('Registered repositories')}>
          ${sortedFiltered.map(repo => this.renderRepoListItem(repo, samePath(repo.path, selectedRepo.path)))}
        </div>
        <div class="detail-pane">
          ${this.renderRepositoryInspector(selectedRepo)}
        </div>
      </div>
    `
  }

  render() {
    const issuesCount = this.repositories.filter(r => repoHasIssue(r)).length

    return html`
      <gn-modal ?open=${this.open} modalTitle=${msg('Repository Authentication & SSH')} @close=${this.handleModalClose}>
        <div slot="header-actions" class="header-actions">
          <button class="btn" ?disabled=${this.loading} @click=${() => this.loadData()}>${this.loading ? msg('Refreshing...') : msg('Refresh')}</button>
          <button class="btn" @click=${() => dialogs.open('ssh', { returnTo: 'repoAuth', initialTab: 'keys' })}>${msg('SSH Key Management')}</button>
        </div>

        <div class="dialog-subtitle">${msg('Manage per-repository profiles, transport policies, SSH key overrides, and remote URL conversions')}</div>

        <div class="toolbar">
          <input
            type="search"
            class="search-input"
            aria-label=${msg('Search repositories by name, path, or remote URL')}
            placeholder=${msg('Search repositories by name, path, or remote URL...')}
            .value=${this.searchQuery}
            @input=${(e: Event) => {
              this.searchQuery = (e.target as HTMLInputElement).value
            }}
          />
          <div class="filter-chips">
            <button class="filter-chip ${this.filterMode === 'all' ? 'active' : ''}" aria-pressed=${this.filterMode === 'all' ? 'true' : 'false'} @click=${() => (this.filterMode = 'all')}>
              ${msg(str`All (${this.repositories.length})`)}
            </button>
            <button class="filter-chip ${this.filterMode === 'ssh' ? 'active' : ''}" aria-pressed=${this.filterMode === 'ssh' ? 'true' : 'false'} @click=${() => (this.filterMode = 'ssh')}>SSH</button>
            <button class="filter-chip ${this.filterMode === 'https' ? 'active' : ''}" aria-pressed=${this.filterMode === 'https' ? 'true' : 'false'} @click=${() => (this.filterMode = 'https')}>HTTPS</button>
            <button class="filter-chip ${this.filterMode === 'issues' ? 'active' : ''}" aria-pressed=${this.filterMode === 'issues' ? 'true' : 'false'} @click=${() => (this.filterMode = 'issues')}>
              ${issuesCount > 0 ? msg(str`Issues / Missing (${issuesCount})`) : msg('Issues / Missing')}
            </button>
          </div>
        </div>

        <div class="content">${this.renderContent()}</div>

        <span slot="footer">${this.sshKeys.length === 1 ? msg('1 SSH key discovered in ~/.ssh') : msg(str`${this.sshKeys.length} SSH keys discovered in ~/.ssh`)}</span>
        <button slot="footer" class="btn" @click=${this.close}>${msg('Close')}</button>
      </gn-modal>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-repo-auth-dialog': GnRepoAuthDialog
  }
}
