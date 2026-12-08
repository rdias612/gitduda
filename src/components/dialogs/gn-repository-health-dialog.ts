/**
 * Repository Health Dialog
 * Shows repository health information and provides maintenance actions
 */

import { localized } from '@lit/localize'
import { css, html, LitElement, nothing, type TemplateResult } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import { getAppLocale } from '../../i18n/index.ts'
import * as gitService from '../../services/git.service.ts'
import type { EffectiveCredentialSource, RemoteTransportResolution, RemoteTransportUsedEvent } from '../../services/git.service.ts'
import { showToast } from '../../services/notification.service.ts'
import { formatFallbackReason, getRepoTransportEvents, subscribeTransportTelemetry } from '../../services/transport-telemetry.service.ts'
import { sharedStyles } from '../../styles/shared-styles.ts'
import type { RemoteTransportPolicy } from '../../types/unified-profile.types.ts'
import { confirmGarbageCollection, confirmPrune, isMaintenanceBlocked, isMaintenanceRunning, releaseMaintenance, summariseFsck, tryAcquireMaintenance, tryAcquireMaintenanceReadOnly } from '../../utils/maintenance-confirms.ts'
import { resolveRepositoryHasProfileToken } from '../../utils/profile-token-resolution.ts'
import { subscribeRefOps, warnRepositoryBusy } from '../../utils/ref-lock.ts'

interface HealthStats {
  objectCount: number
  packCount: number
  looseObjectCount: number
  sizeKb: number
  branchCount: number | null
  tagCount: number | null
  stashCount: number | null
  lastGcDate: string | null
  recommendations: string[]
  // Overview stats from getRepoStats
  totalCommits: number | null
  totalContributors: number | null
  firstCommitDate: number | null
  latestCommitDate: number | null
}

/** Same thresholds the recommendation engine uses to flag a stat. */
const LOOSE_OBJECT_WARN_THRESHOLD = 500
const PACK_COUNT_WARN_THRESHOLD = 10

const STAT_ICONS: Record<string, TemplateResult> = {
  commit: html`<circle cx="12" cy="12" r="3"></circle><line x1="3" y1="12" x2="9" y2="12"></line><line x1="15" y1="12" x2="21" y2="12"></line>`,
  users: html`<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path>`,
  branch: html`<line x1="6" y1="3" x2="6" y2="15"></line><circle cx="18" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><path d="M18 9a9 9 0 0 1-9 9"></path>`,
  tag: html`<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path><line x1="7" y1="7" x2="7.01" y2="7"></line>`,
  harddrive: html`<line x1="22" y1="12" x2="2" y2="12"></line><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"></path>`,
  box: html`<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path>`,
  layers: html`<polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline>`,
  archive: html`<polyline points="21 8 21 21 3 21 3 8"></polyline><rect x="1" y="3" width="22" height="5"></rect><line x1="10" y1="12" x2="14" y2="12"></line>`,
  check: html`<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline>`,
  warn: html`<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line>`,
  gc: html`<polyline points="23 4 23 10 17 10"></polyline><path d="M21 12a9 9 0 1 1-6.219-8.56"></path>`,
  'gc-aggressive': html`<circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line>`,
  fsck: html`<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="12" y1="18" x2="12" y2="12"></line><line x1="9" y1="15" x2="15" y2="15"></line>`,
  prune: html`<polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>`,
  refresh: html`<polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>`,
  'chevron-right': html`<polyline points="9 18 15 12 9 6"></polyline>`,
}

/** Display names for the running banner; keyed by runningAction. */
const ACTION_LABELS: Record<string, string> = {
  gc: 'Garbage Collection',
  'gc-aggressive': 'Aggressive GC',
  fsck: 'File System Check',
  prune: 'Prune',
}

function icon(name: string, cls?: string): TemplateResult {
  return html`<svg class=${cls ?? ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${STAT_ICONS[name]}</svg>`
}

@customElement('gn-repository-health-dialog')
@localized()
export class GnRepositoryHealthDialog extends LitElement {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: block;
        width: 100%;
      }

      .content {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
      }

      /* Health banner: the diagnosis leads, so it is read first. */
      .health-banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 6px 12px;
        border-radius: var(--radius-md);
        border: 1px solid transparent;
      }

      .health-banner.healthy {
        background: var(--color-success-bg);
        border-color: color-mix(in srgb, var(--color-success) 25%, transparent);
      }

      .health-banner.warning {
        background: var(--color-warning-bg);
        border-color: color-mix(in srgb, var(--color-warning) 30%, transparent);
      }

      .health-banner.running {
        background: var(--color-primary-bg);
        border-color: color-mix(in srgb, var(--color-primary) 30%, transparent);
      }

      .health-banner-main {
        display: flex;
        align-items: baseline;
        gap: 8px;
        min-width: 0;
        flex: 1;
      }

      .health-banner-icon {
        width: 15px;
        height: 15px;
        flex-shrink: 0;
        align-self: center;
      }

      .health-banner.healthy .health-banner-icon {
        color: var(--color-success);
      }
      .health-banner.warning .health-banner-icon {
        color: var(--color-warning);
      }
      .health-banner.running .health-banner-icon {
        color: var(--color-primary);
      }

      .health-banner-text {
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        gap: 0 6px;
        min-width: 0;
      }

      .health-banner-title {
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-semibold);
        line-height: 1.4;
      }

      .health-banner.healthy .health-banner-title {
        color: var(--color-success);
      }
      .health-banner.warning .health-banner-title {
        color: var(--color-warning);
      }
      .health-banner.running .health-banner-title {
        color: var(--color-primary);
      }

      .health-banner-sub {
        font-size: var(--font-size-sm);
        color: var(--color-text-secondary);
        line-height: 1.4;
      }

      .rec-list {
        flex-basis: 100%;
        margin: 2px 0 0;
        padding: 0;
        list-style: none;
        display: flex;
        flex-direction: column;
        gap: 3px;
      }

      .rec-list li {
        position: relative;
        padding-left: 12px;
        font-size: var(--font-size-sm);
        color: var(--color-text-primary);
        line-height: 1.4;
      }

      .rec-list li::before {
        content: '•';
        position: absolute;
        left: 0;
        color: var(--color-warning);
        font-weight: bold;
      }

      .health-meta {
        flex-shrink: 0;
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        white-space: nowrap;
        padding-top: 1px;
      }

      .section-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
      }

      .section-hint {
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
      }

      .section-block {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
      }

      .stats-grid {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: 6px;
      }

      .stat-card {
        display: flex;
        flex-direction: column;
        justify-content: center;
        gap: 2px;
        padding: 7px 10px;
        background: var(--color-bg-primary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
      }

      .stat-card.has-warning {
        border-color: color-mix(in srgb, var(--color-warning) 50%, transparent);
        background: linear-gradient(180deg, var(--color-warning-bg) 0%, var(--color-bg-primary) 100%);
      }

      .stat-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 4px;
      }

      .stat-icon {
        width: 12px;
        height: 12px;
        color: var(--color-text-muted);
        flex-shrink: 0;
      }

      .stat-bottom {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 4px;
      }

      .stat-label {
        font-size: 10px;
        font-weight: var(--font-weight-medium);
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--color-text-secondary);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .stat-value {
        font-size: 15px;
        font-weight: var(--font-weight-semibold);
        font-variant-numeric: tabular-nums;
        color: var(--color-text-primary);
        line-height: 1.2;
      }

      .stat-value.warning {
        color: var(--color-warning);
      }

      .stat-tag {
        font-size: 9.5px;
        font-weight: var(--font-weight-semibold);
        padding: 0 4px;
        border-radius: var(--radius-sm);
        background: var(--color-warning-bg);
        color: var(--color-warning);
        white-space: nowrap;
        line-height: 1.4;
      }

      .section-title {
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-semibold);
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: var(--color-text-secondary);
      }

      .actions-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: var(--spacing-sm);
      }

      .action-btn {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 11px 12px;
        width: 100%;
        background: var(--color-bg-primary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        color: var(--color-text-primary);
        font-family: inherit;
        text-align: left;
        cursor: pointer;
        transition:
          background var(--transition-fast),
          border-color var(--transition-fast);
      }

      .action-btn:hover:not(:disabled) {
        background: var(--color-bg-hover);
        border-color: var(--color-primary);
      }

      .action-btn:disabled {
        opacity: 0.48;
        cursor: not-allowed;
      }

      .action-btn.recommended {
        border-color: color-mix(in srgb, var(--color-warning) 55%, transparent);
      }

      .action-btn.running {
        opacity: 1;
        border-color: var(--color-primary);
        background: var(--color-primary-bg);
        cursor: wait;
      }

      .action-icon-wrap {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 34px;
        height: 34px;
        border-radius: var(--radius-md);
        background: var(--color-bg-tertiary);
        border: 1px solid var(--color-border);
        color: var(--color-text-secondary);
        flex-shrink: 0;
      }

      .action-icon-wrap svg {
        width: 17px;
        height: 17px;
      }

      .action-btn:hover:not(:disabled) .action-icon-wrap {
        color: var(--color-primary);
        border-color: color-mix(in srgb, var(--color-primary) 40%, transparent);
        background: var(--color-primary-bg);
      }

      .action-btn.recommended .action-icon-wrap {
        color: var(--color-warning);
        background: var(--color-warning-bg);
        border-color: color-mix(in srgb, var(--color-warning) 35%, transparent);
      }

      .action-btn.destructive:hover:not(:disabled) .action-icon-wrap {
        color: var(--color-error);
        background: var(--color-error-bg);
        border-color: color-mix(in srgb, var(--color-error) 40%, transparent);
      }

      .action-btn.running .action-icon-wrap {
        color: var(--color-primary);
        background: transparent;
        border-color: transparent;
      }

      .action-info {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }

      .action-title-row {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }

      .action-title {
        font-size: 13px;
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
        line-height: 1.25;
      }

      .action-pill {
        font-size: 10px;
        font-weight: var(--font-weight-semibold);
        padding: 1px 6px;
        border-radius: var(--radius-full);
        letter-spacing: 0.02em;
        line-height: 1.35;
      }

      .action-pill.rec {
        background: var(--color-warning-bg);
        color: var(--color-warning);
      }
      .action-pill.safe {
        background: var(--color-bg-tertiary);
        color: var(--color-text-secondary);
        border: 1px solid var(--color-border);
      }
      .action-pill.caution {
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      .action-desc {
        font-size: 11.5px;
        color: var(--color-text-secondary);
        line-height: 1.3;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .action-chevron {
        width: 15px;
        height: 15px;
        color: var(--color-text-muted);
        flex-shrink: 0;
        transition:
          transform var(--transition-fast),
          color var(--transition-fast);
      }

      .action-btn:hover:not(:disabled) .action-chevron {
        color: var(--color-primary);
        transform: translateX(2px);
      }

      .loading {
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 40px;
        color: var(--color-text-muted);
      }

      .footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        width: 100%;
      }

      .footer-status {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        font-size: var(--font-size-sm);
        color: var(--color-text-secondary);
        min-width: 0;
      }

      .status-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex-shrink: 0;
        background: var(--color-success);
      }

      .status-dot.warning {
        background: var(--color-warning);
      }
      .status-dot.running {
        background: var(--color-primary);
      }

      .footer-buttons {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-shrink: 0;
      }

      button.primary {
        background: var(--color-primary);
        color: var(--color-text-inverse);
        border: none;
        padding: 7px 18px;
        border-radius: var(--radius-sm);
        cursor: pointer;
        font-family: inherit;
        font-size: 13px;
        font-weight: var(--font-weight-semibold);
      }

      button.primary:hover:not(:disabled) {
        background: var(--color-primary-hover);
      }

      button.primary:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }

      button.secondary {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 7px 12px;
        font-family: inherit;
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-medium);
        color: var(--color-text-primary);
        background: var(--color-bg-secondary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        cursor: pointer;
        transition: all var(--transition-fast);
      }

      button.secondary svg {
        width: 13px;
        height: 13px;
      }

      button.secondary:hover:not(:disabled) {
        background: var(--color-bg-hover);
        border-color: var(--color-border-strong);
      }

      button.secondary:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }

      @keyframes spin {
        to {
          transform: rotate(360deg);
        }
      }

      .spin {
        animation: spin 0.85s linear infinite;
      }

      .transport-card {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
        padding: 10px 12px;
        background: var(--color-bg-primary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
      }

      .transport-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 6px 12px;
      }

      .transport-field {
        display: flex;
        flex-direction: column;
        gap: 1px;
        min-width: 0;
      }

      .transport-label {
        font-size: 10px;
        font-weight: var(--font-weight-medium);
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--color-text-secondary);
      }

      .transport-value {
        font-size: 12px;
        color: var(--color-text-primary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .transport-value.mono {
        font-family: var(--font-family-mono);
      }

      .transport-error {
        font-size: 11.5px;
        color: var(--color-error);
        padding-top: 2px;
      }

      .transport-telemetry {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        padding-top: 6px;
        margin-top: 2px;
        border-top: 1px solid var(--color-border);
        font-size: 11.5px;
        color: var(--color-text-secondary);
      }

      .transport-telemetry-text {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .transport-fallback-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 6px;
        border-radius: var(--radius-full);
        font-size: 10px;
        font-weight: var(--font-weight-semibold);
        background: var(--color-warning-bg);
        color: var(--color-warning);
        margin-right: 6px;
      }

      .transport-manage-btn {
        padding: 3px 8px;
        font-size: 11px;
        font-weight: var(--font-weight-medium);
        font-family: inherit;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-tertiary);
        color: var(--color-text-primary);
        cursor: pointer;
        white-space: nowrap;
        transition: all var(--transition-fast);
      }

      .transport-manage-btn:hover {
        background: var(--color-bg-hover);
        border-color: var(--color-border-strong);
      }

      @media (max-width: 680px) {
        .stats-grid {
          grid-template-columns: repeat(2, minmax(0, 1fr));
        }

        .actions-grid,
        .transport-grid {
          grid-template-columns: 1fr;
        }
      }
    `,
  ]

  @property({ type: String }) repositoryPath = ''

  @state() private loading = false
  @state() private runningAction: string | null = null
  @state() private stats: HealthStats | null = null
  @state() private primaryTransport: RemoteTransportResolution | null = null
  @state() private recentTransportEvents: RemoteTransportUsedEvent[] = []

  /**
   * Repo captured when the dialog opened. app-shell recreates this element on
   * every open, so connectedCallback IS the open moment. `repositoryPath` is
   * live-bound to the ACTIVE repository and rebinds the instant the user
   * Ctrl+Tabs — a document-level shortcut this dialog's overlay does not
   * block — while the stats on screen still describe the repo that was active
   * at open. Reading the live prop ran `git gc`/`git prune` against a
   * different repository than the one whose loose-object count justified it,
   * destroying unreachable objects the user never chose to expire.
   */
  private pinnedRepoPath = ''
  private unsubscribeRefOps?: () => void
  private unsubscribeTransport?: () => void
  /** Bumped by the ref-lock subscription; read by `repositoryBusy` so Lit
   * re-renders when another surface claims or releases this repo. */
  @state() private refOpsVersion = 0

  /**
   * True while a working-tree operation holds this repo.
   *
   * Maintenance takes that lock too now (see maintenance-confirms.ts), so
   * without this the buttons would stay enabled and then refuse on click.
   */
  /**
   * True when an EXCLUSIVE maintenance claim would be refused.
   *
   * Mirrors tryAcquireMaintenance rather than just the ref lock. After the
   * claim was split into exclusive (gc/prune) and read-only (fsck), one shared
   * predicate described the wrong condition in BOTH directions: fsck greyed
   * out by a lock it deliberately does not take, and gc/prune left clickable
   * when they were going to refuse. A gate that does not mirror its own claim
   * is how "grey out rather than refuse on click" quietly stops holding.
   */
  private get maintenanceBlocked(): boolean {
    void this.refOpsVersion
    return isMaintenanceBlocked(this.pinnedRepoPath)
  }

  /**
   * True while gc / prune / fsck is running. The host must refuse to close on
   * it: this dialog is inside an `${cond ? html : ''}` block, so dismissing it
   * DESTROYS the element rather than hiding it — an aggressive gc kept running
   * with no surface, and reopening built a fresh element with runningAction
   * null, re-enabling every button for a second concurrent gc on the same repo.
   */
  public get isRunning(): boolean {
    return this.runningAction !== null
  }

  /**
   * The pinned repo's tab was closed while an action was in flight. We cannot
   * close now — that destroys the element and orphans the running gc — so
   * refuse any FURTHER action and dismiss as soon as the current one lands.
   * Without this the host's refusal merely deferred the problem: the dialog
   * stayed open pinned to a repo with no tab, and its guard
   * (`!pinnedRepoPath || runningAction`) happily allowed a second gc on it
   * once the first finished.
   */
  @state() private closePending = false

  public closeWhenIdle(): void {
    if (!this.runningAction) {
      this.handleClose()
      return
    }
    this.closePending = true
  }

  /** Called from every action's finally: honour a deferred close. */
  private settleClosePending(): void {
    if (this.closePending && !this.runningAction) {
      this.closePending = false
      this.handleClose()
    }
  }

  /**
   * The ONE way an action stops running.
   *
   * settleClosePending used to be wired only into the `finally` blocks, on the
   * assumption that the operation's own completion was the only exit from
   * "running". It is not: gc and prune claim `runningAction` BEFORE the confirm
   * (so a double-click cannot stack two warnings), and so they also clear it on
   * a declined confirm and on a lost claim race. Closing the pinned repo's tab
   * during that window left closePending stuck true with nothing running — the
   * dialog stayed open pinned to a repo with no tab, promising in a toast that
   * it would close, with every action button rendering enabled and silently
   * no-opping against the `closePending` guard.
   */
  private clearRunningAction(): void {
    this.runningAction = null
    this.settleClosePending()
  }

  /** The repo this dialog is pinned to, for the host's tab-close sweep. */
  public get pinnedRepositoryPathIfOpen(): string | null {
    return this.pinnedRepoPath || null
  }

  /**
   * The shared name the host's tab-close sweep reads. Aliases `isRunning` so
   * this dialog participates in the one sweep rather than a bespoke arm.
   */
  public get operationInFlight(): boolean {
    return this.isRunning
  }

  async connectedCallback(): Promise<void> {
    super.connectedCallback()
    this.unsubscribeRefOps = subscribeRefOps(() => {
      this.refOpsVersion++
    })
    this.pinnedRepoPath = this.repositoryPath
    this.unsubscribeTransport = subscribeTransportTelemetry(() => {
      if (this.pinnedRepoPath) {
        this.recentTransportEvents = getRepoTransportEvents(this.pinnedRepoPath)
      }
    })
    await this.loadHealthStats()
  }

  disconnectedCallback(): void {
    super.disconnectedCallback()
    this.unsubscribeRefOps?.()
    this.unsubscribeRefOps = undefined
    this.unsubscribeTransport?.()
    this.unsubscribeTransport = undefined
  }

  private async loadHealthStats(): Promise<void> {
    if (!this.pinnedRepoPath) return
    const targetRepo = this.pinnedRepoPath

    this.loading = true
    this.stats = null
    this.primaryTransport = null

    try {
      // Get repository statistics
      const [countResult, packsResult, branchesResult, tagsResult, stashesResult, repoStatsResult, remotesResult] = await Promise.all([
        gitService.getRepositoryStats(targetRepo),
        gitService.getPackInfo(targetRepo),
        gitService.getBranches(targetRepo),
        gitService.getTags(targetRepo),
        gitService.getStashes(targetRepo),
        gitService.getRepoStats(targetRepo, 10000),
        gitService.getRemotes(targetRepo).catch(() => ({ success: false as const, data: undefined })),
      ])

      if (targetRepo !== this.pinnedRepoPath) return

      if (!countResult.success || !packsResult.success) {
        showToast(countResult.error?.message || packsResult.error?.message || 'Failed to load repository health information', 'error')
        return
      }

      // Inspect primary remote transport (100% read-only local, zero network)
      const remotes = remotesResult.success && Array.isArray(remotesResult.data) ? remotesResult.data : []
      const primaryRemote = remotes.find(r => r.name === 'origin') ?? remotes[0]
      let primaryTransport: RemoteTransportResolution | null = null
      if (primaryRemote) {
        try {
          const hasToken = await resolveRepositoryHasProfileToken(targetRepo, primaryRemote.url)
          if (targetRepo !== this.pinnedRepoPath) return
          const transportResult = await gitService.inspectRemoteTransport(targetRepo, primaryRemote.name, hasToken)
          if (targetRepo !== this.pinnedRepoPath) return
          if (transportResult.success && transportResult.data) {
            primaryTransport = transportResult.data
          }
        } catch {
          // Local transport inspection failure must not block health stats
        }
      }
      this.primaryTransport = primaryTransport
      this.recentTransportEvents = getRepoTransportEvents(targetRepo)

      // Calculate recommendations
      const recommendations: string[] = []
      let looseObjectCount = 0
      let totalObjects = 0
      let sizeKb = 0
      let packCount = 0

      if (countResult.success && countResult.data) {
        totalObjects = countResult.data.count
        looseObjectCount = countResult.data.loose
        sizeKb = countResult.data.sizeKb

        // Recommend GC if too many loose objects
        if (looseObjectCount > LOOSE_OBJECT_WARN_THRESHOLD) {
          recommendations.push('Many loose objects detected. Running garbage collection will improve performance.')
        }
      }

      if (packsResult.success && packsResult.data) {
        packCount = packsResult.data.packCount

        // Recommend repack if too many pack files
        if (packCount > PACK_COUNT_WARN_THRESHOLD) {
          recommendations.push('Multiple pack files detected. Repacking will consolidate data and save space.')
        }
      }

      const branchCount = branchesResult.success && branchesResult.data ? branchesResult.data.length : null

      // Recommend cleanup if many branches
      if (branchCount != null && branchCount > 50) {
        recommendations.push('Many branches detected. Consider cleaning up merged branches.')
      }

      const tagCount = tagsResult.success && tagsResult.data ? tagsResult.data.length : null

      const stashCount = stashesResult.success && stashesResult.data ? stashesResult.data.length : null

      // Recommend stash cleanup if many stashes
      if (stashCount != null && stashCount > 10) {
        recommendations.push('Many stashes detected. Consider cleaning up old stashes.')
      }

      // Extract overview stats
      const totalCommits = repoStatsResult.success && repoStatsResult.data ? repoStatsResult.data.totalCommits : null
      const totalContributors = repoStatsResult.success && repoStatsResult.data ? repoStatsResult.data.totalContributors : null
      const firstCommitDate = repoStatsResult.success && repoStatsResult.data ? repoStatsResult.data.firstCommitDate : null
      const latestCommitDate = repoStatsResult.success && repoStatsResult.data ? repoStatsResult.data.latestCommitDate : null

      this.stats = {
        objectCount: totalObjects,
        packCount,
        looseObjectCount,
        sizeKb,
        branchCount,
        tagCount,
        stashCount,
        lastGcDate: null, // Would need to check git logs
        recommendations,
        totalCommits,
        totalContributors,
        firstCommitDate,
        latestCommitDate,
      }
    } catch (error) {
      if (targetRepo === this.pinnedRepoPath) {
        console.error('Failed to load health stats:', error)
        showToast('Failed to load repository health information', 'error')
      }
    } finally {
      if (targetRepo === this.pinnedRepoPath) {
        this.loading = false
      }
    }
  }

  private async runGc(aggressive: boolean): Promise<void> {
    if (!this.pinnedRepoPath || this.runningAction || this.closePending) return

    // Checked BEFORE the confirm. The claim below is what actually
    // serialises, but taking it only after the prompt meant the user read a
    // full "this permanently deletes unreachable objects" warning, clicked
    // through it, and only then got told the run was refused.
    if (isMaintenanceBlocked(this.pinnedRepoPath)) {
      warnRepositoryBusy()
      return
    }

    // Pinned before the confirm await: this dialog is bound to the active
    // repository and rebinds live on a tab switch.
    const repoPath = this.pinnedRepoPath

    // Claimed BEFORE the confirm, not just checked. showConfirm is an IPC round
    // trip before the native dialog takes focus, and the button stays live
    // through it — so a double-click read and dismissed the same "permanently
    // deletes unreachable objects" warning twice for one gesture, the second
    // then refused by the cross-surface lock. Released on decline so a
    // declined run does not hold the slot.
    this.runningAction = aggressive ? 'gc-aggressive' : 'gc'

    // Same gate as the command palette (shared helper) — this dialog reaches
    // the identical irreversible command and must not be the unguarded route.
    if (!(await confirmGarbageCollection(aggressive))) {
      this.clearRunningAction()
      return
    }

    // Shared with the command palette, which reaches these same three
    // commands: runningAction only ever covered THIS dialog, so a palette run
    // could start a second maintenance command against the same repo.
    if (!tryAcquireMaintenance(repoPath)) {
      this.clearRunningAction()
      warnRepositoryBusy()
      return
    }

    try {
      const result = await gitService.runGc({
        path: repoPath,
        aggressive,
        // silent: the service toasts by default; this dialog owns the message.
        silent: true,
      })

      if (result.success) {
        showToast(aggressive ? 'Aggressive garbage collection completed' : 'Garbage collection completed', 'success')
        await this.loadHealthStats()
      } else {
        showToast(`Garbage collection failed: ${result.error?.message}`, 'error')
      }
    } finally {
      releaseMaintenance(repoPath)
      this.clearRunningAction()
    }
  }

  private async runFsck(): Promise<void> {
    if (!this.pinnedRepoPath || this.runningAction || this.closePending) return

    // Checked BEFORE the confirm. The claim below is what actually
    // serialises, but taking it only after the prompt meant the user read a
    // full "this permanently deletes unreachable objects" warning, clicked
    // through it, and only then got told the run was refused.
    if (isMaintenanceRunning(this.pinnedRepoPath)) {
      warnRepositoryBusy()
      return
    }

    const repoPath = this.pinnedRepoPath
    // Shared with the command palette, which reaches these same three
    // commands: runningAction only ever covered THIS dialog, so a palette run
    // could start a second maintenance command against the same repo.
    // Read-only: fsck writes nothing, so it must not take the exclusive
    // working-tree lock — see tryAcquireMaintenanceReadOnly.
    if (!tryAcquireMaintenanceReadOnly(repoPath)) {
      warnRepositoryBusy()
      return
    }

    this.runningAction = 'fsck'

    try {
      const result = await gitService.runFsck({
        path: this.pinnedRepoPath,
        full: true,
        // silent: the service toasts by default; this dialog owns the message.
        silent: true,
      })

      if (result.success) {
        // `git fsck` exits 0 while reporting dangling/unreachable objects, so
        // show its actual output rather than asserting "no issues found" —
        // summarised, because that output can run to dozens of lines.
        showToast(summariseFsck(result.data?.message), 'success')
      } else {
        showToast(`File system check failed: ${result.error?.message}`, 'error')
      }
    } finally {
      releaseMaintenance(repoPath)
      this.clearRunningAction()
    }
  }

  private async runPrune(): Promise<void> {
    if (!this.pinnedRepoPath || this.runningAction || this.closePending) return

    // Checked BEFORE the confirm. The claim below is what actually
    // serialises, but taking it only after the prompt meant the user read a
    // full "this permanently deletes unreachable objects" warning, clicked
    // through it, and only then got told the run was refused.
    if (isMaintenanceBlocked(this.pinnedRepoPath)) {
      warnRepositoryBusy()
      return
    }

    const repoPath = this.pinnedRepoPath

    // Claimed before the confirm — see runGc.
    this.runningAction = 'prune'

    if (!(await confirmPrune())) {
      this.clearRunningAction()
      return
    }

    // Shared with the command palette, which reaches these same three
    // commands: runningAction only ever covered THIS dialog, so a palette run
    // could start a second maintenance command against the same repo.
    if (!tryAcquireMaintenance(repoPath)) {
      this.clearRunningAction()
      warnRepositoryBusy()
      return
    }

    try {
      const result = await gitService.runPrune({
        path: repoPath,
        // silent: the service toasts by default; this dialog owns the message.
        silent: true,
      })

      if (result.success) {
        showToast('Pruned unreachable objects', 'success')
        await this.loadHealthStats()
      } else {
        showToast(`Prune failed: ${result.error?.message}`, 'error')
      }
    } finally {
      releaseMaintenance(repoPath)
      this.clearRunningAction()
    }
  }

  private handleClose(): void {
    this.dispatchEvent(new CustomEvent('close'))
  }

  private formatSize(kb: number): string {
    if (kb < 1024) return `${kb} KB`
    if (kb < 1024 * 1024) return `${(kb / 1024).toFixed(1)} MB`
    return `${(kb / (1024 * 1024)).toFixed(2)} GB`
  }

  /** Relative label for the banner's "latest commit" context. */
  private formatRelativeTime(ts: number | null): string | null {
    if (!ts) return null
    // The backend reports commit times in seconds, not milliseconds.
    const minutes = Math.round((Date.now() - ts * 1000) / 60000)
    if (minutes < 1) return 'just now'
    if (minutes < 60) return `${minutes}m ago`
    const hours = Math.round(minutes / 60)
    if (hours < 24) return `${hours}h ago`
    return `${Math.round(hours / 24)}d ago`
  }

  private renderBanner(): TemplateResult {
    const stats = this.stats!
    const running = this.runningAction

    if (running) {
      const action = ACTION_LABELS[running] ?? running
      return html`
        <div class="health-banner running" role="status">
          <div class="health-banner-main">
            ${icon('gc', 'health-banner-icon spin')}
            <div class="health-banner-text">
              <span class="health-banner-title">Running ${action}…</span>
            </div>
          </div>
        </div>
      `
    }

    if (stats.recommendations.length > 0) {
      const count = stats.recommendations.length
      return html`
        <div class="health-banner warning" role="status">
          <div class="health-banner-main">
            ${icon('warn', 'health-banner-icon')}
            <div class="health-banner-text">
              <span class="health-banner-title"> ${count} maintenance recommendation${count === 1 ? '' : 's'} </span>
              <ul class="rec-list">
                ${stats.recommendations.map(rec => html`<li>${rec}</li>`)}
              </ul>
            </div>
          </div>
        </div>
      `
    }

    const latest = this.formatRelativeTime(stats.latestCommitDate)
    return html`
      <div class="health-banner healthy" role="status">
        <div class="health-banner-main">
          ${icon('check', 'health-banner-icon')}
          <div class="health-banner-text">
            <span class="health-banner-title">Repository is healthy</span>
            <span class="health-banner-sub">- no maintenance needed</span>
          </div>
        </div>
        ${latest ? html`<span class="health-meta">Latest commit ${latest}</span>` : ''}
      </div>
    `
  }

  private renderActionCard(id: string, title: string, desc: string, onRun: () => void, opts: { readOnly?: boolean; destructive?: boolean } = {}): TemplateResult {
    const running = this.runningAction === id
    // fsck writes nothing, so it only waits on another maintenance run — the
    // same split the click handlers apply (tryAcquireMaintenanceReadOnly).
    const blocked = id === 'fsck' ? isMaintenanceRunning(this.pinnedRepoPath) : this.maintenanceBlocked
    const disabled = !!this.runningAction || blocked
    // The recommendation engine flags loose objects for GC; surface that link.
    const recommended = !this.runningAction && id === 'gc' && this.stats!.looseObjectCount > LOOSE_OBJECT_WARN_THRESHOLD

    let pill: TemplateResult = html``
    if (recommended) {
      pill = html`<span class="action-pill rec">Recommended</span>`
    } else if (opts.readOnly) {
      pill = html`<span class="action-pill safe">Read-only</span>`
    } else if (opts.destructive) {
      pill = html`<span class="action-pill caution">Destructive</span>`
    }

    return html`
      <button class="action-btn ${recommended ? 'recommended' : ''} ${opts.destructive ? 'destructive' : ''} ${running ? 'running' : ''}" @click=${onRun} ?disabled=${disabled}>
        <span class="action-icon-wrap"> ${running ? icon('gc', 'spin') : icon(id)} </span>
        <span class="action-info">
          <span class="action-title-row">
            <span class="action-title">${running ? 'Running…' : title}</span>
            ${pill}
          </span>
          <span class="action-desc">${desc}</span>
        </span>
        ${icon('chevron-right', 'action-chevron')}
      </button>
    `
  }

  private footerStatusClass(): string {
    if (this.runningAction) return 'running'
    if (this.stats?.recommendations.length) return 'warning'
    return ''
  }

  private footerStatusText(): string {
    if (this.runningAction) return 'Maintenance in progress - Done is disabled until it completes'
    const count = this.stats?.recommendations.length ?? 0
    if (count > 0) return `${count} recommendation${count === 1 ? '' : 's'} - see above`
    return 'All checks passed - no maintenance needed'
  }

  private formatTransportPolicy(policy: RemoteTransportPolicy): string {
    switch (policy) {
      case 'sshOnly':
        return 'SSH Only (Fail-Closed)'
      case 'httpsProfile':
        return 'Force Profile HTTPS'
      default:
        return 'Auto (SSH → Profile HTTPS)'
    }
  }

  private formatCredentialSource(source: EffectiveCredentialSource): string {
    switch (source) {
      case 'repo-override-key':
        return 'Repository Override SSH Key'
      case 'profile-ssh-key':
        return 'Profile SSH Key'
      case 'ssh-config':
        return '~/.ssh/config IdentityFile'
      case 'ssh-agent':
        return 'SSH Agent'
      case 'default-key':
        return 'Default SSH Key (~/.ssh)'
      case 'manual-core-ssh-command':
        return 'Manual core.sshCommand / GIT_SSH_COMMAND'
      case 'https-profile-token':
        return 'Profile HTTPS Token'
      default:
        return 'None / Unconfigured'
    }
  }

  private handleManageRemotes(): void {
    if (!this.pinnedRepoPath) return
    window.dispatchEvent(new CustomEvent('open-remote-dialog', { detail: { repoPath: this.pinnedRepoPath } }))
  }

  private renderTransportSection() {
    const transport = this.primaryTransport
    const latestEvent = this.recentTransportEvents[0] ?? null
    const aliasText = transport?.sshHostDetails
      ? transport.sshHostDetails.hostname
        ? `${transport.sshHostDetails.alias} → ${transport.sshHostDetails.hostname}${transport.sshHostDetails.port ? `:${transport.sshHostDetails.port}` : ''}`
        : transport.sshHostDetails.alias
      : null

    return html`
      <div class="section-block transport-section">
        <div class="section-header">
          <span class="section-title">Remote Transport & Effective Auth</span>
          <span class="section-hint">Read-only local inspection</span>
        </div>
        <div class="transport-card">
          ${
            transport
              ? html`
                  <div class="transport-grid">
                    <div class="transport-field">
                      <span class="transport-label">Primary Remote</span>
                      <span class="transport-value mono" title="${transport.remoteUrl}">${transport.remoteName} (${transport.protocol.toUpperCase()})</span>
                    </div>
                    <div class="transport-field">
                      <span class="transport-label">Effective Policy</span>
                      <span class="transport-value">${this.formatTransportPolicy(transport.policy)}</span>
                    </div>
                    <div class="transport-field">
                      <span class="transport-label">Credential Source</span>
                      <span class="transport-value" title="${transport.effectiveSshKeyPath ?? ''}">${this.formatCredentialSource(transport.credentialSource)}</span>
                    </div>
                    ${
                      aliasText
                        ? html`
                            <div class="transport-field">
                              <span class="transport-label">SSH Host Alias</span>
                              <span class="transport-value mono" title="${aliasText}">${aliasText}</span>
                            </div>
                          `
                        : html`
                            <div class="transport-field">
                              <span class="transport-label">Effective Transport</span>
                              <span class="transport-value">${transport.effectiveTransport.toUpperCase()}</span>
                            </div>
                          `
                    }
                  </div>
                  ${transport.blockingError ? html`<div class="transport-error">${transport.blockingError}</div>` : nothing}
                `
              : html`<div class="section-hint">No primary remote configured for transport inspection.</div>`
          }

          <div class="transport-telemetry">
            <div class="transport-telemetry-text">
              ${
                latestEvent
                  ? html`
                      ${latestEvent.fallbackOccurred ? html`<span class="transport-fallback-badge">Fallback</span>` : nothing} Last ${latestEvent.operation} on ${latestEvent.remoteName}:
                      ${latestEvent.effectiveTransport.toUpperCase()}${latestEvent.fallbackOccurred ? ` (${formatFallbackReason(latestEvent.fallbackReason)})` : ''}
                    `
                  : html`No fetch/pull/push transport events recorded in this session.`
              }
            </div>
            <button class="transport-manage-btn" @click=${() => this.handleManageRemotes()}>Manage Remotes</button>
          </div>
        </div>
      </div>
    `
  }

  private renderStatTile(label: string, value: string | number | null, icon_: string, warning = false, warnThreshold: number | null = null): TemplateResult {
    const shown = value == null ? '—' : String(value)
    return html`
      <div class="stat-card ${warning ? 'has-warning' : ''}">
        <div class="stat-top">
          <span class="stat-label">${label}</span>
          ${icon(icon_, 'stat-icon')}
        </div>
        <div class="stat-bottom">
          <span class="stat-value ${warning ? 'warning' : ''}">${shown}</span>
          ${warning && warnThreshold != null ? html`<span class="stat-tag">>${warnThreshold}</span>` : ''}
        </div>
      </div>
    `
  }

  render() {
    if (this.loading) {
      return html` <div class="loading">Loading repository health information...</div> `
    }

    if (!this.stats) {
      return html`
        <div class="loading">
          <span>Failed to load health information</span>
          <button class="action-btn" style="margin-left: var(--spacing-sm);" @click=${() => this.loadHealthStats()}>Retry</button>
        </div>
      `
    }

    return html`
      <div class="content">
        ${this.renderBanner()}

        <div class="section-block">
          <div class="section-header">
            <span class="section-title">Repository Statistics</span>
            <span class="section-hint"> ${this.stats.stashCount != null && this.stats.stashCount > 0 ? html`${this.stats.stashCount} stash${this.stats.stashCount === 1 ? '' : 'es'} saved` : 'Overview & object store'} </span>
          </div>
          <div class="stats-grid">
            ${this.renderStatTile('Total Commits', this.stats.totalCommits != null ? this.stats.totalCommits.toLocaleString(getAppLocale()) : '—', 'commit')}
            ${this.renderStatTile('Contributors', this.stats.totalContributors != null ? this.stats.totalContributors.toLocaleString(getAppLocale()) : '—', 'users')}
            ${this.renderStatTile('Branches', this.stats.branchCount != null ? this.stats.branchCount : '—', 'branch')} ${this.renderStatTile('Tags', this.stats.tagCount != null ? this.stats.tagCount : '—', 'tag')}
            ${this.renderStatTile('Repository Size', this.formatSize(this.stats.sizeKb), 'harddrive')} ${this.renderStatTile('Total Objects', this.stats.objectCount.toLocaleString(getAppLocale()), 'box')}
            ${this.renderStatTile('Loose Objects', this.stats.looseObjectCount.toLocaleString(getAppLocale()), 'layers', this.stats.looseObjectCount > LOOSE_OBJECT_WARN_THRESHOLD, LOOSE_OBJECT_WARN_THRESHOLD)}
            ${this.renderStatTile('Pack Files', String(this.stats.packCount), 'archive', this.stats.packCount > PACK_COUNT_WARN_THRESHOLD, PACK_COUNT_WARN_THRESHOLD)}
          </div>
        </div>
        <div class="section-block">
          <div class="section-header">
            <span class="section-title">Maintenance Actions</span>
            <span class="section-hint">Click an action to run it</span>
          </div>
          <div class="actions-grid">
            ${this.renderActionCard('gc', 'Garbage Collection', 'Clean up loose objects and optimize repository', this.runGc.bind(this, false))}
            ${this.renderActionCard('gc-aggressive', 'Aggressive GC', 'Thorough cleanup - may take longer', this.runGc.bind(this, true))}
            ${this.renderActionCard('fsck', 'File System Check', 'Verify repository integrity', this.runFsck.bind(this), { readOnly: true })}
            ${this.renderActionCard('prune', 'Prune Unreachable Objects', 'Remove orphaned objects not reachable from any ref', this.runPrune.bind(this), { destructive: true })}
          </div>
        </div>
        ${this.renderTransportSection()}
      </div>

      <div class="footer">
        <!-- Disabled while an action runs: the host refuses to close mid-gc
             (closing destroys this element and would orphan the operation), so
             an enabled Done was a button that silently did nothing. NOT gated
             on repositoryBusy: Done destroys nothing, and greying it out
             because something elsewhere touched the repo kills the button the
             user aims at for a reason that has nothing to do with it — the
             same copy-paste reverted on gn-clean-dialog's Cancel. -->
        <div class="footer-status">
          <span class="status-dot ${this.footerStatusClass()}"></span>
          <span>${this.footerStatusText()}</span>
        </div>
        <div class="footer-buttons">
          <button class="secondary" ?disabled=${!!this.runningAction || this.loading} @click=${() => this.loadHealthStats()}>${icon('refresh')} Refresh</button>
          <button class="primary" ?disabled=${!!this.runningAction} @click=${this.handleClose}>Done</button>
        </div>
      </div>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-repository-health-dialog': GnRepositoryHealthDialog
  }
}
