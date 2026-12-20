/**
 * Rebase Confirmation Dialog Component
 * Displays commits to be replayed, consolidated file changes, and predicted conflicts
 * before executing a rebase operation.
 */

import { localized, msg, str } from '@lit/localize'
import { css, html, LitElement, nothing } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import { animationStyles, buttonStyles, sharedStyles } from '../../styles/shared-styles.ts'
import type { CommitFileEntry, FileStatus } from '../../types/git.types.ts'
import {
  loadRebasePreview,
  type RebasePreviewCommit,
  type RebasePreviewData,
} from '../../utils/rebase-preview-summary.ts'
import './gn-modal.ts'

export interface RebaseConfirmOptions {
  repoPath: string
  baseRef: string
  onto: string
  requiresCheckout?: boolean
}

type ActiveTab = 'commits' | 'files'

function getStatusCode(status: FileStatus): string {
  switch (status) {
    case 'new':
      return 'A'
    case 'modified':
      return 'M'
    case 'deleted':
      return 'D'
    case 'renamed':
      return 'R'
    case 'copied':
      return 'C'
    case 'typechange':
      return 'T'
    case 'conflicted':
      return 'U'
    case 'untracked':
      return '?'
    case 'ignored':
      return '!'
  }
}

function getStatusClass(status: FileStatus): string {
  switch (status) {
    case 'new':
      return 'status-added'
    case 'deleted':
      return 'status-deleted'
    case 'renamed':
    case 'copied':
      return 'status-renamed'
    case 'conflicted':
      return 'status-conflicted'
    case 'modified':
    case 'typechange':
    default:
      return 'status-modified'
  }
}

function formatFilePath(file: CommitFileEntry): string {
  if ((file.status === 'renamed' || file.status === 'copied') && file.oldPath) {
    return `${file.oldPath} → ${file.path}`
  }
  return file.path
}

function emptyPreviewData(error: string | null = null): RebasePreviewData {
  return {
    commits: [],
    uniqueFiles: [],
    totalAdditions: 0,
    totalDeletions: 0,
    mergeCount: 0,
    preview: null,
    error,
  }
}

@localized()
@customElement('gn-rebase-confirm-dialog')
export class GnRebaseConfirmDialog extends LitElement {
  static styles = [
    sharedStyles,
    buttonStyles,
    animationStyles,
    css`
      :host {
        --gn-modal-width: min(680px, 92vw);
        --gn-modal-max-width: 94vw;
      }

      .body {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
      }

      .branch-flow {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--spacing-sm);
        font-size: var(--font-size-sm);
        color: var(--color-text-secondary);
      }

      .ref-chip {
        display: inline-flex;
        align-items: center;
        padding: 2px var(--spacing-sm);
        border-radius: var(--radius-sm);
        background: var(--color-bg-tertiary);
        border: 1px solid var(--color-border);
        color: var(--color-text-primary);
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .arrow {
        color: var(--color-text-tertiary);
        font-weight: var(--font-weight-semibold);
      }

      .notice {
        display: flex;
        align-items: flex-start;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm) var(--spacing-md);
        border-radius: var(--radius-md);
        font-size: var(--font-size-sm);
        line-height: var(--line-height-normal);
        border: 1px solid transparent;
      }

      .notice-icon {
        flex-shrink: 0;
        width: 16px;
        height: 16px;
        margin-top: 2px;
      }

      .notice-content {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
      }

      .notice-warning {
        background: var(--color-warning-bg);
        border-color: var(--color-warning);
        color: var(--color-text-primary);
      }

      .notice-warning .notice-icon {
        color: var(--color-warning);
      }

      .notice-error {
        background: var(--color-error-bg);
        border-color: var(--color-error);
        color: var(--color-text-primary);
      }

      .notice-error .notice-icon {
        color: var(--color-error);
      }

      .notice-info {
        background: var(--color-info-bg);
        border-color: var(--color-info);
        color: var(--color-text-primary);
      }

      .notice-info .notice-icon {
        color: var(--color-info);
      }

      .conflict-file-list {
        margin: 0;
        padding-left: var(--spacing-md);
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        word-break: break-all;
      }

      .state-box {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-lg);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-primary);
        color: var(--color-text-secondary);
        font-size: var(--font-size-sm);
        text-align: center;
      }

      .spinner {
        width: 16px;
        height: 16px;
        border: 2px solid var(--color-border);
        border-top-color: var(--color-primary);
        border-radius: var(--radius-full);
      }

      .tabs {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        border-bottom: 1px solid var(--color-border);
      }

      .tab-btn {
        position: relative;
        display: inline-flex;
        align-items: center;
        gap: var(--spacing-xs);
        padding: var(--spacing-xs) var(--spacing-sm);
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-medium);
        color: var(--color-text-secondary);
        border-bottom: 2px solid transparent;
        margin-bottom: -1px;
        transition: color var(--transition-fast), border-color var(--transition-fast);
      }

      .tab-btn:hover {
        color: var(--color-text-primary);
      }

      .tab-btn[aria-selected='true'] {
        color: var(--color-primary);
        border-bottom-color: var(--color-primary);
      }

      .tab-count {
        font-size: var(--font-size-xs);
        padding: 1px 6px;
        border-radius: var(--radius-full);
        background: var(--color-bg-tertiary);
        color: var(--color-text-secondary);
      }

      .tab-btn[aria-selected='true'] .tab-count {
        background: var(--color-primary-bg);
        color: var(--color-primary);
      }

      .panel-list {
        display: flex;
        flex-direction: column;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-primary);
        max-height: 300px;
        overflow-y: auto;
      }

      .commit-item + .commit-item {
        border-top: 1px solid var(--color-border);
      }

      .commit-header {
        width: 100%;
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm) var(--spacing-md);
        text-align: left;
        color: var(--color-text-primary);
        transition: background var(--transition-fast);
      }

      .commit-header:hover {
        background: var(--color-bg-hover);
      }

      .chevron {
        flex-shrink: 0;
        width: 14px;
        height: 14px;
        color: var(--color-text-tertiary);
        transition: transform var(--transition-fast);
      }

      .chevron.expanded {
        transform: rotate(90deg);
      }

      .commit-hash {
        flex-shrink: 0;
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        color: var(--color-primary);
        background: var(--color-primary-bg);
        padding: 1px 6px;
        border-radius: var(--radius-sm);
      }

      .commit-summary {
        flex: 1;
        min-width: 0;
        font-size: var(--font-size-sm);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .commit-file-count {
        flex-shrink: 0;
        font-size: var(--font-size-xs);
        color: var(--color-text-tertiary);
        white-space: nowrap;
      }

      .conflict-badge {
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        padding: 1px 6px;
        border-radius: var(--radius-full);
        background: var(--color-error-bg);
        color: var(--color-error);
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-semibold);
      }

      .commit-files {
        display: flex;
        flex-direction: column;
        padding: var(--spacing-xs) var(--spacing-md) var(--spacing-sm) calc(var(--spacing-md) + 22px);
        border-top: 1px solid var(--color-border);
        background: var(--color-bg-secondary);
        gap: 2px;
      }

      .empty-files {
        font-size: var(--font-size-xs);
        color: var(--color-text-tertiary);
        padding: var(--spacing-xs) 0;
      }

      .files-summary-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .stats {
        display: inline-flex;
        align-items: center;
        gap: var(--spacing-xs);
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        flex-shrink: 0;
      }

      .stat-add {
        color: var(--graph-stat-additions, var(--color-success));
      }

      .stat-del {
        color: var(--graph-stat-deletions, var(--color-error));
      }

      .file-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-xs) var(--spacing-sm);
        font-size: var(--font-size-xs);
        border-radius: var(--radius-sm);
      }

      .panel-list > .file-row {
        padding: var(--spacing-xs) var(--spacing-md);
        border-radius: 0;
      }

      .panel-list > .file-row + .file-row {
        border-top: 1px solid var(--color-border);
      }

      .file-status {
        flex-shrink: 0;
        width: 18px;
        text-align: center;
        font-family: var(--font-family-mono);
        font-weight: var(--font-weight-semibold);
        border-radius: var(--radius-sm);
        padding: 1px 0;
      }

      .status-added {
        color: var(--color-success);
        background: var(--color-success-bg);
      }

      .status-deleted {
        color: var(--color-error);
        background: var(--color-error-bg);
      }

      .status-renamed {
        color: var(--color-info);
        background: var(--color-info-bg);
      }

      .status-modified {
        color: var(--color-warning);
        background: var(--color-warning-bg);
      }

      .status-conflicted {
        color: var(--color-error);
        background: var(--color-error-bg);
      }

      .file-path {
        flex: 1;
        min-width: 0;
        font-family: var(--font-family-mono);
        color: var(--color-text-primary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    `,
  ]

  @state() private isOpen = false
  @state() private options: RebaseConfirmOptions | null = null
  @state() private loading = false
  @state() private data: RebasePreviewData | null = null
  @state() private activeTab: ActiveTab = 'commits'
  @state() private expandedOids: Set<string> = new Set()

  private requestId = 0
  private resolver: ((confirmed: boolean) => void) | null = null

  public get pinnedRepositoryPathIfOpen(): string | null {
    return this.isOpen ? (this.options?.repoPath ?? null) : null
  }

  public open(options: RebaseConfirmOptions): Promise<boolean> {
    if (this.resolver) {
      const prev = this.resolver
      this.resolver = null
      prev(false)
    }

    const currentRequestId = ++this.requestId
    this.options = options
    this.activeTab = 'commits'
    this.expandedOids = new Set()
    this.isOpen = true

    if (options.requiresCheckout) {
      this.loading = false
      this.data = emptyPreviewData()
    } else {
      this.loading = true
      this.data = null
      void this.fetchPreview(currentRequestId, options)
    }

    return new Promise<boolean>((resolve) => {
      this.resolver = resolve
    })
  }

  public close(): void {
    this.finish(false)
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback()
    if (this.resolver) {
      this.requestId++
      const resolve = this.resolver
      this.resolver = null
      resolve(false)
    }
  }

  private async fetchPreview(requestId: number, options: RebaseConfirmOptions): Promise<void> {
    try {
      const result = await loadRebasePreview(options.repoPath, options.onto, {
        requiresCheckout: options.requiresCheckout,
      })
      if (requestId !== this.requestId) return
      this.data = result
    } catch (error) {
      if (requestId !== this.requestId) return
      this.data = emptyPreviewData(error instanceof Error ? error.message : String(error))
    } finally {
      if (requestId === this.requestId) {
        this.loading = false
      }
    }
  }

  private finish(confirmed: boolean): void {
    this.requestId++
    this.isOpen = false
    this.loading = false
    const resolve = this.resolver
    this.resolver = null
    resolve?.(confirmed)
  }

  private handleModalClose(): void {
    this.finish(false)
  }

  private handleCancel(): void {
    this.finish(false)
  }

  private handleConfirm(): void {
    this.finish(true)
  }

  private toggleCommit(oid: string): void {
    const next = new Set(this.expandedOids)
    if (next.has(oid)) {
      next.delete(oid)
    } else {
      next.add(oid)
    }
    this.expandedOids = next
  }

  private getConflictFileSet(): Set<string> {
    const set = new Set<string>()
    for (const conflict of this.data?.preview?.conflicts ?? []) {
      if (conflict.filePath) {
        set.add(conflict.filePath)
      }
    }
    return set
  }

  private renderFileRow(file: CommitFileEntry, conflictFiles: Set<string>) {
    const hasConflict = conflictFiles.has(file.path)
    return html`
      <div class="file-row">
        <span class="file-status ${getStatusClass(file.status)}">${getStatusCode(file.status)}</span>
        <span class="file-path" title=${formatFilePath(file)}>${formatFilePath(file)}</span>
        ${hasConflict ? html`<span class="conflict-badge">${msg('Conflict')}</span>` : nothing}
        <span class="stats">
          <span class="stat-add">+${file.additions}</span>
          <span class="stat-del">-${file.deletions}</span>
        </span>
      </div>
    `
  }

  private renderCommitItem(commit: RebasePreviewCommit) {
    const expanded = this.expandedOids.has(commit.oid)
    const fileCount = commit.files.length
    const commitConflictSet = new Set(commit.conflictFiles)

    return html`
      <div class="commit-item">
        <button
          type="button"
          class="commit-header"
          aria-expanded=${String(expanded)}
          @click=${() => this.toggleCommit(commit.oid)}
        >
          <svg class="chevron ${expanded ? 'expanded' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="9 18 15 12 9 6"></polyline>
          </svg>
          <span class="commit-hash">${commit.shortId}</span>
          <span class="commit-summary" title=${commit.summary}>${commit.summary}</span>
          ${commit.hasConflict ? html`<span class="conflict-badge">${msg('Conflict')}</span>` : nothing}
          <span class="commit-file-count">
            ${fileCount === 1 ? msg('1 file') : msg(str`${fileCount} files`)}
          </span>
        </button>
        ${
          expanded
            ? html`
                <div class="commit-files">
                  ${
                    fileCount === 0
                      ? html`<div class="empty-files">${msg('No file changes')}</div>`
                      : commit.files.map((file) => this.renderFileRow(file, commitConflictSet))
                  }
                </div>
              `
            : nothing
        }
      </div>
    `
  }

  private renderPreviewContent() {
    if (!this.options || this.options.requiresCheckout) {
      return nothing
    }

    if (this.loading) {
      return html`
        <div class="state-box">
          <div class="spinner animate-spin" aria-hidden="true"></div>
          <span>${msg('Loading rebase preview...')}</span>
        </div>
      `
    }

    if (this.data?.error) {
      return html`
        <div class="notice notice-error" role="alert">
          <svg class="notice-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="12" y1="8" x2="12" y2="12"></line>
            <line x1="12" y1="16" x2="12.01" y2="16"></line>
          </svg>
          <div class="notice-content">
            <strong>${msg('Could not load rebase preview.')}</strong>
            <span>${this.data.error}</span>
            <span>${msg('You can cancel or continue with the rebase anyway.')}</span>
          </div>
        </div>
      `
    }

    if (!this.data || this.data.commits.length === 0) {
      return html`
        <div class="state-box">
          <span>${msg('No commits to replay onto the target branch.')}</span>
        </div>
      `
    }

    const conflictFiles = this.getConflictFileSet()

    return html`
      <div class="tabs" role="tablist">
        <button
          type="button"
          role="tab"
          class="tab-btn"
          aria-selected=${String(this.activeTab === 'commits')}
          @click=${() => {
            this.activeTab = 'commits'
          }}
        >
          ${msg('Commits')}
          <span class="tab-count">${this.data.commits.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="tab-btn"
          aria-selected=${String(this.activeTab === 'files')}
          @click=${() => {
            this.activeTab = 'files'
          }}
        >
          ${msg('Files changed')}
          <span class="tab-count">${this.data.uniqueFiles.length}</span>
        </button>
      </div>

      ${
        this.activeTab === 'commits'
          ? html`
              <div class="panel-list" role="tabpanel">
                ${this.data.commits.map((commit) => this.renderCommitItem(commit))}
              </div>
            `
          : html`
              <div class="files-summary-bar">
                <span>
                  ${
                    this.data.uniqueFiles.length === 1
                      ? msg('1 unique file changed')
                      : msg(str`${this.data.uniqueFiles.length} unique files changed`)
                  }
                </span>
                <span class="stats">
                  <span class="stat-add">+${this.data.totalAdditions}</span>
                  <span class="stat-del">-${this.data.totalDeletions}</span>
                </span>
              </div>
              <div class="panel-list" role="tabpanel">
                ${
                  this.data.uniqueFiles.length === 0
                    ? html`<div class="state-box">${msg('No file changes')}</div>`
                    : this.data.uniqueFiles.map((file) => this.renderFileRow(file, conflictFiles))
                }
              </div>
            `
      }
    `
  }

  override render() {
    const baseRef = this.options?.baseRef ?? ''
    const onto = this.options?.onto ?? ''
    const requiresCheckout = Boolean(this.options?.requiresCheckout)
    const preview = this.data?.preview ?? null
    const conflictingCommits = preview?.conflictingCommits ?? 0
    const conflictFileList = Array.from(this.getConflictFileSet())
    const mergeCount = this.data?.mergeCount ?? 0

    return html`
      <gn-modal .open=${this.isOpen} modalTitle=${msg('Rebase Branch')} @close=${this.handleModalClose}>
        <div class="body">
          ${
            this.options
              ? html`
                  <div class="branch-flow">
                    <span>${msg('Rebase')}</span>
                    <span class="ref-chip" title=${baseRef}>${baseRef}</span>
                    <span class="arrow" aria-hidden="true">→</span>
                    <span>${msg('onto')}</span>
                    <span class="ref-chip" title=${onto}>${onto}</span>
                  </div>
                `
              : nothing
          }

          <div class="notice notice-warning">
            <svg class="notice-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
              <line x1="12" y1="9" x2="12" y2="13"></line>
              <line x1="12" y1="17" x2="12.01" y2="17"></line>
            </svg>
            <div class="notice-content">
              <span>${msg('This action will rewrite commit history on the rebased branch.')}</span>
            </div>
          </div>

          ${
            requiresCheckout
              ? html`
                  <div class="notice notice-info">
                    <svg class="notice-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <circle cx="12" cy="12" r="10"></circle>
                      <line x1="12" y1="16" x2="12" y2="12"></line>
                      <line x1="12" y1="8" x2="12.01" y2="8"></line>
                    </svg>
                    <div class="notice-content">
                      <span>
                        ${msg(str`"${baseRef}" will be checked out before rebasing. Preview of commits and conflicts is unavailable before switching branches.`)}
                      </span>
                    </div>
                  </div>
                `
              : nothing
          }

          ${
            conflictingCommits > 0
              ? html`
                  <div class="notice notice-error" role="alert">
                    <svg class="notice-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
                      <line x1="12" y1="9" x2="12" y2="13"></line>
                      <line x1="12" y1="17" x2="12.01" y2="17"></line>
                    </svg>
                    <div class="notice-content">
                      <strong>
                        ${
                          conflictingCommits === 1
                            ? msg('Predicted conflicts in 1 commit')
                            : msg(str`Predicted conflicts in ${conflictingCommits} commits`)
                        }
                      </strong>
                      ${
                        conflictFileList.length > 0
                          ? html`
                              <ul class="conflict-file-list">
                                ${conflictFileList.map((filePath) => html`<li>${filePath}</li>`)}
                              </ul>
                            `
                          : nothing
                      }
                    </div>
                  </div>
                `
              : nothing
          }

          ${
            mergeCount > 0
              ? html`
                  <div class="notice notice-warning">
                    <svg class="notice-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <circle cx="12" cy="12" r="10"></circle>
                      <line x1="12" y1="8" x2="12" y2="12"></line>
                      <line x1="12" y1="16" x2="12.01" y2="16"></line>
                    </svg>
                    <div class="notice-content">
                      <span>
                        ${
                          mergeCount === 1
                            ? msg('This range includes 1 merge commit, which may be flattened or require manual resolution.')
                            : msg(str`This range includes ${mergeCount} merge commits, which may be flattened or require manual resolution.`)
                        }
                      </span>
                    </div>
                  </div>
                `
              : nothing
          }

          ${this.renderPreviewContent()}
        </div>

        <div slot="footer">
          <button type="button" class="btn btn-secondary" @click=${this.handleCancel}>
            ${msg('Cancel')}
          </button>
          <button type="button" class="btn btn-primary" @click=${this.handleConfirm}>
            ${msg('Rebase')}
          </button>
        </div>
      </gn-modal>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-rebase-confirm-dialog': GnRebaseConfirmDialog
  }
}
