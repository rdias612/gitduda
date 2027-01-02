/**
 * Checkpoints Dialog (roadmap 4.1, issue #607)
 *
 * Lists working-tree checkpoints (snapshots taken before/after agent turns or
 * by hand), shows which files each one captured, and restores or deletes
 * them. Restoring backs up the current state first, so it is undoable from
 * this same list.
 */

import { localized, msg, str } from '@lit/localize'
import { css, html, nothing } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import { showConfirm } from '../../services/dialog.service.ts'
import * as gitService from '../../services/git.service.ts'
import type { AgentHookAdapterStatus, Checkpoint, CheckpointFile } from '../../services/git.service.ts'
import { showToast } from '../../services/notification.service.ts'
import { buttonStyles, sharedStyles } from '../../styles/shared-styles.ts'
import type { DiffFile, DiffLineOrigin } from '../../types/git.types.ts'
import { releaseRefOp, tryAcquireRefOpOrWarn } from '../../utils/ref-lock.ts'
import { GnRepoScopedDialogBase } from './gn-repo-scoped-dialog-base.ts'
import './gn-modal.ts'

export type CheckpointTimelineItem =
  | {
      kind: 'turn'
      id: string
      sessionId: string
      agent: string | null
      before: Checkpoint
      after: Checkpoint
    }
  | {
      kind: 'single'
      id: string
      checkpoint: Checkpoint
    }

const BEFORE_TURN_LABEL = 'Before agent turn'
const AFTER_TURN_LABEL = 'After agent turn'

/**
 * Groups checkpoints (ordered newest-first) into Before → After agent turns.
 *
 * Each "After agent turn" pairs with the most recent preceding "Before agent
 * turn" of the same `sessionId` without crossing another "After agent turn"
 * from that session. Interleaved manual checkpoints (or turns from other
 * sessions) do not break the pair.
 */
export function groupCheckpointsIntoTimeline(checkpoints: Checkpoint[]): CheckpointTimelineItem[] {
  const consumed = new Set<number>()
  const items: CheckpointTimelineItem[] = []

  for (let i = 0; i < checkpoints.length; i++) {
    if (consumed.has(i)) continue
    const cp = checkpoints[i]

    if (cp.sessionId && cp.label === AFTER_TURN_LABEL) {
      let matchIdx = -1
      for (let j = i + 1; j < checkpoints.length; j++) {
        if (consumed.has(j)) continue
        const candidate = checkpoints[j]
        if (candidate.sessionId !== cp.sessionId) continue
        if (candidate.label === AFTER_TURN_LABEL) break
        if (candidate.label === BEFORE_TURN_LABEL) {
          matchIdx = j
          break
        }
      }

      if (matchIdx !== -1) {
        const before = checkpoints[matchIdx]
        consumed.add(i)
        consumed.add(matchIdx)
        items.push({
          kind: 'turn',
          id: `turn:${before.id}:${cp.id}`,
          sessionId: cp.sessionId,
          agent: cp.agent ?? before.agent ?? null,
          before,
          after: cp,
        })
        continue
      }
    }

    items.push({
      kind: 'single',
      id: cp.id,
      checkpoint: cp,
    })
  }

  return items
}

function timeAgo(seconds: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - seconds)
  if (diff < 60) return msg('just now')
  if (diff < 3600) return msg(str`${Math.floor(diff / 60)}m ago`)
  if (diff < 86400) return msg(str`${Math.floor(diff / 3600)}h ago`)
  return msg(str`${Math.floor(diff / 86400)}d ago`)
}

@localized()
@customElement('gn-checkpoints-dialog')
export class GnCheckpointsDialog extends GnRepoScopedDialogBase {
  static styles = [
    sharedStyles,
    buttonStyles,
    css`
      .content {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
        min-width: min(640px, 88vw);
      }

      .intro {
        margin: 0;
        font-size: var(--font-size-sm);
        color: var(--color-text-secondary);
      }

      .create-row {
        display: flex;
        gap: var(--spacing-sm);
      }

      .create-row input {
        flex: 1;
        padding: var(--spacing-xs) var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-primary);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
      }

      .list {
        list-style: none;
        margin: 0;
        padding: 0;
        max-height: 50vh;
        overflow-y: auto;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
      }

      .checkpoint {
        border-bottom: 1px solid var(--color-border);
      }

      .checkpoint:last-child {
        border-bottom: none;
      }

      .checkpoint-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm);
      }

      .expand-btn {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 2px;
        border: none;
        background: none;
        padding: 0;
        text-align: left;
        color: inherit;
        cursor: pointer;
      }

      .label {
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-medium);
        color: var(--color-text-primary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-width: 100%;
        display: inline-flex;
        align-items: center;
        gap: var(--spacing-xs);
      }

      .turn-badge {
        font-size: var(--font-size-xs);
        font-weight: normal;
        padding: 1px 6px;
        border-radius: var(--radius-sm);
        border: 1px solid var(--color-border);
        background: var(--color-bg-secondary);
        color: var(--color-text-secondary);
      }

      .meta {
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
      }

      .session {
        font-family: var(--font-family-mono);
      }

      .files {
        list-style: none;
        margin: 0;
        padding: 0 var(--spacing-sm) var(--spacing-sm) var(--spacing-lg);
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .file-status {
        display: inline-block;
        width: 1.5em;
        font-weight: var(--font-weight-medium);
        flex-shrink: 0;
      }

      .file-status.added,
      .file-status.new {
        color: var(--color-success);
      }
      .file-status.deleted {
        color: var(--color-error);
      }
      .file-status.modified,
      .file-status.renamed,
      .file-status.copied,
      .file-status.typechange {
        color: var(--color-warning);
      }

      .turn-diff {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
        padding: 0 var(--spacing-sm) var(--spacing-sm) var(--spacing-md);
      }

      .diff-file {
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        overflow: hidden;
        background: var(--color-bg-primary);
      }

      .diff-file-header {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-xs) var(--spacing-sm);
        background: var(--color-bg-secondary);
        border-bottom: 1px solid var(--color-border);
        font-size: var(--font-size-xs);
      }

      .diff-file-path {
        flex: 1;
        min-width: 0;
        font-family: var(--font-family-mono);
        color: var(--color-text-primary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .diff-stats {
        font-family: var(--font-family-mono);
        flex-shrink: 0;
        display: inline-flex;
        gap: 6px;
      }

      .stat-add {
        color: var(--color-success);
      }

      .stat-del {
        color: var(--color-error);
      }

      .revert-file-btn {
        padding: 2px 8px;
        font-size: var(--font-size-xs);
        flex-shrink: 0;
      }

      .diff-hunks {
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        overflow-x: auto;
        max-height: 240px;
        overflow-y: auto;
      }

      .diff-hunk-header {
        padding: 2px var(--spacing-sm);
        background: var(--color-bg-secondary);
        color: var(--color-text-muted);
        border-bottom: 1px solid var(--color-border);
      }

      .diff-line {
        display: flex;
        white-space: pre;
        padding: 0 var(--spacing-sm);
        line-height: 1.45;
      }

      .diff-line.addition {
        background: color-mix(in srgb, var(--color-success) 12%, transparent);
        color: var(--color-success);
      }

      .diff-line.deletion {
        background: color-mix(in srgb, var(--color-error) 12%, transparent);
        color: var(--color-error);
      }

      .diff-line.context {
        color: var(--color-text-secondary);
      }

      .diff-prefix {
        width: 1.2em;
        flex-shrink: 0;
        user-select: none;
      }

      .diff-content {
        flex: 1;
      }

      .diff-binary {
        padding: var(--spacing-xs) var(--spacing-sm);
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
      }

      .empty-state,
      .loading,
      .error-state {
        padding: var(--spacing-lg);
        text-align: center;
        font-size: var(--font-size-sm);
        color: var(--color-text-muted);
      }

      .error-state {
        color: var(--color-error);
      }

      .hooks-panel {
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-secondary);
        overflow: hidden;
      }

      .hooks-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        padding: var(--spacing-xs) var(--spacing-sm);
        border-bottom: 1px solid var(--color-border);
      }

      .hooks-panel.collapsed .hooks-header {
        border-bottom: none;
      }

      .hooks-header-title {
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-medium);
        color: var(--color-text-primary);
      }

      .hooks-toggle-btn {
        padding: 2px 8px;
        font-size: var(--font-size-xs);
      }

      .hooks-list {
        display: flex;
        flex-direction: column;
      }

      .hooks-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-md);
        padding: var(--spacing-xs) var(--spacing-sm);
        border-bottom: 1px solid var(--color-border);
        background: var(--color-bg-secondary);
      }

      .hooks-list .hooks-row:last-child {
        border-bottom: none;
      }

      .hooks-row.standalone {
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        padding: var(--spacing-sm);
      }

      .hooks-row.error .hooks-status {
        color: var(--color-error);
      }

      .hooks-text {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }

      .hooks-title {
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-medium);
        color: var(--color-text-primary);
      }

      .hooks-status {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .hooks-actions {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        flex-shrink: 0;
      }

      .hooks-btn,
      .copy-snippet-btn {
        flex-shrink: 0;
        padding: 2px 10px;
        font-size: var(--font-size-xs);
      }

      .checkpoint-row .btn {
        padding: 2px 10px;
        font-size: var(--font-size-xs);
        flex-shrink: 0;
      }

      .delete-btn {
        color: var(--color-error);
      }
    `,
  ]

  @state() private checkpoints: Checkpoint[] = []
  @state() private loading = false
  @state() private loadError: string | null = null
  @state() private newLabel = ''
  @state() private busy = false
  @state() private expandedId: string | null = null
  @state() private files = new Map<string, CheckpointFile[] | 'error'>()
  @state() private turnDiffs = new Map<string, DiffFile[] | 'error'>()
  @state() private adapters: AgentHookAdapterStatus[] = []
  @state() private hooksLoading = false
  @state() private hooksError: string | null = null
  @state() private hooksBusyAgentId: string | null = null
  @state() private hooksExpanded = true

  /** Repository captured at open(); every action targets it. */
  private pinnedRepoPath = ''

  public get pinnedRepositoryPathIfOpen(): string | null {
    return this.open ? this.pinnedRepoPath : null
  }

  public get operationInFlight(): boolean {
    return this.busy || this.hooksBusyAgentId !== null
  }

  override updated(changed: Map<string, unknown>): void {
    super.updated(changed)
    if (changed.has('open') && this.open) {
      this.pinnedRepoPath = this.repositoryPath
      this.expandedId = null
      this.files = new Map()
      this.turnDiffs = new Map()
      this.newLabel = ''
      this.adapters = []
      this.hooksError = null
      this.hooksBusyAgentId = null
      void this.load()
      void this.loadHooksStatus()
    }
  }

  private async loadHooksStatus(): Promise<void> {
    const repoPath = this.pinnedRepoPath
    this.hooksLoading = true
    const result = await gitService.listAgentHooksStatus(repoPath)
    if (repoPath !== this.pinnedRepoPath) return
    this.hooksLoading = false
    if (result.success && result.data) {
      this.adapters = result.data
      this.hooksError = null
    } else {
      this.adapters = []
      this.hooksError = result.error?.message ?? msg('Could not read the agent hook settings')
    }
  }

  private async handleToggleHooks(adapter: AgentHookAdapterStatus, enable: boolean): Promise<void> {
    if (this.hooksBusyAgentId !== null) return
    const repoPath = this.pinnedRepoPath
    this.hooksBusyAgentId = adapter.agentId
    try {
      const result = enable ? await gitService.installAgentHooks(repoPath, adapter.agentId) : await gitService.uninstallAgentHooks(repoPath, adapter.agentId)
      if (!result.success || !result.data) {
        const detail = result.error?.message ?? msg('Unknown error')
        showToast(enable ? msg(str`Failed to enable ${adapter.agentName} checkpoints: ${detail}`) : msg(str`Failed to disable ${adapter.agentName} checkpoints: ${detail}`), 'error')
        return
      }
      if (repoPath === this.pinnedRepoPath) {
        const updated = result.data
        this.adapters = this.adapters.map(a =>
          a.agentId === adapter.agentId
            ? {
                ...a,
                installed: updated.installed,
                partial: updated.partial,
                settingsPath: updated.settingsPath || a.settingsPath,
              }
            : a,
        )
        this.hooksError = null
      }
      showToast(enable ? msg(str`${adapter.agentName} will now take a checkpoint before and after every turn in this repository`) : msg(str`Automatic ${adapter.agentName} checkpoints turned off`), 'success')
    } finally {
      this.hooksBusyAgentId = null
    }
  }

  private async handleCopySnippet(adapter: AgentHookAdapterStatus): Promise<void> {
    try {
      await navigator.clipboard.writeText(adapter.snippet)
      showToast(msg(str`Copied ${adapter.agentName} hook snippet`), 'success')
    } catch (err) {
      const detail = err instanceof Error ? err.message : msg('Unknown error')
      showToast(msg(str`Failed to copy snippet: ${detail}`), 'error')
    }
  }

  close(): void {
    if (this.busy || this.hooksBusyAgentId !== null) return
    this.open = false
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }))
  }

  private async load(): Promise<void> {
    const repoPath = this.pinnedRepoPath
    const gen = this.nextLoadGeneration()
    this.loading = true
    this.loadError = null
    const result = await gitService.listCheckpoints(repoPath)
    if (gen !== this.loadGeneration || repoPath !== this.pinnedRepoPath) return
    this.loading = false
    if (!result.success || !result.data) {
      this.loadError = result.error?.message ?? msg('Failed to load checkpoints')
      this.checkpoints = []
      return
    }
    this.checkpoints = result.data
  }

  private notifyChanged(repoPath: string, workingTreeChanged: boolean): void {
    this.dispatchRepoEvent('checkpoints-changed', repoPath, { workingTreeChanged })
  }

  private async handleCreate(): Promise<void> {
    if (this.busy) return
    const repoPath = this.pinnedRepoPath
    this.busy = true
    try {
      const result = await gitService.createCheckpoint(repoPath, this.newLabel.trim() || undefined)
      if (!result.success || !result.data) {
        showToast(msg(str`Failed to create checkpoint: ${result.error?.message ?? msg('Unknown error')}`), 'error')
        return
      }
      showToast(msg(str`Checkpoint "${result.data.label}" created`), 'success')
      this.newLabel = ''
      this.notifyChanged(repoPath, false)
      await this.load()
    } finally {
      this.busy = false
    }
  }

  private async toggleFiles(cp: Checkpoint): Promise<void> {
    if (this.expandedId === cp.id) {
      this.expandedId = null
      return
    }
    this.expandedId = cp.id
    if (this.files.has(cp.id)) return
    const repoPath = this.pinnedRepoPath
    const result = await gitService.getCheckpointFiles(repoPath, cp.id)
    if (repoPath !== this.pinnedRepoPath) return
    const next = new Map(this.files)
    next.set(cp.id, result.success && result.data ? result.data : 'error')
    this.files = next
  }

  private async toggleTurn(before: Checkpoint, after: Checkpoint, turnId: string): Promise<void> {
    if (this.expandedId === turnId) {
      this.expandedId = null
      return
    }
    this.expandedId = turnId
    const cacheKey = `${before.id}:${after.id}`
    if (this.turnDiffs.has(cacheKey)) return
    const repoPath = this.pinnedRepoPath
    const result = await gitService.diffCheckpoints(repoPath, before.id, after.id)
    if (repoPath !== this.pinnedRepoPath) return
    const next = new Map(this.turnDiffs)
    next.set(cacheKey, result.success && result.data ? result.data : 'error')
    this.turnDiffs = next
  }

  private async handleRestore(cp: Checkpoint): Promise<void> {
    if (this.busy) return
    const repoPath = this.pinnedRepoPath
    const confirmed = await showConfirm(
      msg('Restore checkpoint'),
      msg(
        str`Make the working tree match "${cp.label}"?\n\nFiles created since then are removed and changed files are reverted. HEAD and your commits are not touched, and the current state is saved as a new checkpoint first, so this can be undone.`,
      ),
      'warning',
    )
    if (!confirmed) return
    if (!tryAcquireRefOpOrWarn(repoPath)) return
    this.busy = true
    try {
      const result = await gitService.restoreCheckpoint(repoPath, cp.id)
      if (!result.success || !result.data) {
        showToast(msg(str`Failed to restore checkpoint: ${result.error?.message ?? msg('Unknown error')}`), 'error')
        return
      }
      showToast(msg(str`Restored "${cp.label}". The previous state was saved as "${result.data.backup.label}".`), 'success')
      this.notifyChanged(repoPath, true)
      await this.load()
    } finally {
      this.busy = false
      releaseRefOp(repoPath)
    }
  }

  private async handleRevertFile(before: Checkpoint, file: DiffFile): Promise<void> {
    if (this.busy) return
    const repoPath = this.pinnedRepoPath
    const confirmed = await showConfirm(
      msg('Revert file to before turn'),
      msg(str`Revert "${file.path}" to its state before this turn ("${before.label}")?\n\nThe current working tree state is saved as a backup checkpoint first, so this can be undone.`),
      'warning',
    )
    if (!confirmed) return
    if (!tryAcquireRefOpOrWarn(repoPath)) return
    this.busy = true
    try {
      const result = await gitService.restoreCheckpointFile(repoPath, before.id, file.path, file.oldPath ?? undefined)
      if (!result.success || !result.data) {
        showToast(msg(str`Failed to revert file: ${result.error?.message ?? msg('Unknown error')}`), 'error')
        return
      }
      showToast(msg(str`Reverted "${file.path}". The previous state was saved as "${result.data.backup.label}".`), 'success')
      this.turnDiffs = new Map()
      this.notifyChanged(repoPath, true)
      await this.load()
    } finally {
      this.busy = false
      releaseRefOp(repoPath)
    }
  }

  private async handleDelete(cp: Checkpoint): Promise<void> {
    if (this.busy) return
    const repoPath = this.pinnedRepoPath
    const confirmed = await showConfirm(msg('Delete checkpoint'), msg(str`Delete checkpoint "${cp.label}"? This cannot be undone.`), 'warning')
    if (!confirmed) return
    this.busy = true
    try {
      const result = await gitService.deleteCheckpoint(repoPath, cp.id)
      if (!result.success) {
        showToast(msg(str`Failed to delete checkpoint: ${result.error?.message ?? msg('Unknown error')}`), 'error')
        return
      }
      showToast(msg(str`Checkpoint "${cp.label}" deleted`), 'success')
      this.notifyChanged(repoPath, false)
      await this.load()
    } finally {
      this.busy = false
    }
  }

  /**
   * Human label for a checkpoint or diff file's `status`, shown as the badge's tooltip.
   */
  private fileStatusLabel(status: string): string {
    switch (status) {
      case 'added':
      case 'new':
        return msg('Added')
      case 'deleted':
        return msg('Deleted')
      case 'modified':
        return msg('Modified')
      case 'renamed':
        return msg('Renamed')
      case 'copied':
        return msg('Copied')
      case 'typechange':
        return msg('Type changed')
      default:
        return status
    }
  }

  private fileStatusMark(status: string): string {
    const mark: Record<string, string> = {
      added: 'A',
      new: 'A',
      deleted: 'D',
      modified: 'M',
      renamed: 'R',
      copied: 'C',
      typechange: 'T',
    }
    return mark[status] ?? '?'
  }

  private diffLineClass(origin: DiffLineOrigin): 'addition' | 'deletion' | 'context' {
    if (origin === 'addition' || origin === 'add-eofnl') return 'addition'
    if (origin === 'deletion' || origin === 'del-eofnl') return 'deletion'
    return 'context'
  }

  private diffLinePrefix(origin: DiffLineOrigin): string {
    if (origin === 'addition' || origin === 'add-eofnl') return '+'
    if (origin === 'deletion' || origin === 'del-eofnl') return '-'
    return ' '
  }

  private renderFiles(cp: Checkpoint) {
    if (this.expandedId !== cp.id) return nothing
    const files = this.files.get(cp.id)
    if (files === undefined) return html`<div class="loading">${msg('Loading files…')}</div>`
    if (files === 'error') return html`<div class="error-state">${msg('Could not load the files in this checkpoint')}</div>`
    if (files.length === 0) {
      return html`<div class="empty-state">${msg('No changes compared to the commit it was taken on')}</div>`
    }
    return html`
      <ul class="files">
        ${files.map(f => html`<li><span class="file-status ${f.status}" title=${this.fileStatusLabel(f.status)}>${this.fileStatusMark(f.status)}</span>${f.path}</li>`)}
      </ul>
    `
  }

  private renderTurnDiff(before: Checkpoint, after: Checkpoint, turnId: string) {
    if (this.expandedId !== turnId) return nothing
    const cacheKey = `${before.id}:${after.id}`
    const diffFiles = this.turnDiffs.get(cacheKey)
    if (diffFiles === undefined) return html`<div class="loading">${msg('Loading diff…')}</div>`
    if (diffFiles === 'error') return html`<div class="error-state">${msg('Could not load diff for this turn')}</div>`
    if (diffFiles.length === 0) {
      return html`<div class="empty-state">${msg('No file changes between before and after this turn')}</div>`
    }
    return html`
      <div class="turn-diff">
        ${diffFiles.map(file => {
          const displayPath = file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path
          return html`
            <div class="diff-file" data-path=${file.path}>
              <div class="diff-file-header">
                <span class="file-status ${file.status}" title=${this.fileStatusLabel(file.status)}>${this.fileStatusMark(file.status)}</span>
                <span class="diff-file-path" title=${displayPath}>${displayPath}</span>
                <span class="diff-stats">
                  <span class="stat-add">+${file.additions}</span>
                  <span class="stat-del">-${file.deletions}</span>
                </span>
                <button class="btn btn-secondary revert-file-btn" ?disabled=${this.busy} @click=${() => void this.handleRevertFile(before, file)}>${msg('Revert File to Before Turn')}</button>
              </div>
              ${
                file.isBinary
                  ? html`<div class="diff-binary">${msg('Binary file')}</div>`
                  : html`
                      <div class="diff-hunks">
                        ${file.hunks.map(
                          hunk => html`
                            <div class="diff-hunk">
                              <div class="diff-hunk-header">${hunk.header}</div>
                              ${hunk.lines.map(line => html` <div class="diff-line ${this.diffLineClass(line.origin)}"><span class="diff-prefix">${this.diffLinePrefix(line.origin)}</span><span class="diff-content">${line.content}</span></div> `)}
                            </div>
                          `,
                        )}
                      </div>
                    `
              }
            </div>
          `
        })}
      </div>
    `
  }

  private renderAdapterRow(adapter: AgentHookAdapterStatus) {
    let statusText: string
    let action: 'enable' | 'disable' | 'repair'
    if (adapter.installed) {
      statusText = msg('On')
      action = 'disable'
    } else if (adapter.partial) {
      statusText = msg('Incomplete')
      action = 'repair'
    } else {
      statusText = msg('Off')
      action = 'enable'
    }
    const isBusy = this.hooksBusyAgentId !== null
    return html`
      <div class="hooks-row" data-agent-id=${adapter.agentId}>
        <div class="hooks-text">
          <span class="hooks-title">${adapter.agentName}</span>
          <span class="hooks-status">${statusText}</span>
        </div>
        <div class="hooks-actions">
          ${adapter.snippet ? html`<button class="btn btn-ghost copy-snippet-btn" title=${msg('Copy manual hook configuration snippet')} @click=${() => void this.handleCopySnippet(adapter)}>${msg('Copy Snippet')}</button>` : nothing}
          ${
            // prettier-ignore
            adapter.supportsAutoInstall
              ? html`<button
                  class="btn ${action === 'disable' ? 'btn-secondary' : 'btn-primary'} hooks-btn"
                  ?disabled=${isBusy}
                  title=${adapter.settingsPath}
                  @click=${() => void this.handleToggleHooks(adapter, action !== 'disable')}
                >${action === 'enable' ? msg('Turn On') : action === 'repair' ? msg('Repair') : msg('Turn Off')}</button>`
              : nothing
          }
        </div>
      </div>
    `
  }

  private renderHooks() {
    if (this.hooksError) {
      return html`
        <div class="hooks-row standalone error">
          <div class="hooks-text">
            <span class="hooks-title">${msg('Automatic checkpoints for coding agents')}</span>
            <span class="hooks-status">${this.hooksError}</span>
          </div>
        </div>
      `
    }
    if (this.hooksLoading && this.adapters.length === 0) {
      return html`
        <div class="hooks-row standalone">
          <div class="hooks-text">
            <span class="hooks-title">${msg('Automatic checkpoints for coding agents')}</span>
            <span class="hooks-status">${msg('Checking agent hooks…')}</span>
          </div>
        </div>
      `
    }
    if (this.adapters.length === 0) return nothing
    return html`
      <div class="hooks-panel ${this.hooksExpanded ? '' : 'collapsed'}">
        <div class="hooks-header">
          <span class="hooks-header-title">${msg('Automatic checkpoints for coding agents')}</span>
          <button
            class="btn btn-ghost hooks-toggle-btn"
            aria-expanded=${this.hooksExpanded ? 'true' : 'false'}
            @click=${() => {
              this.hooksExpanded = !this.hooksExpanded
            }}
          >
            ${this.hooksExpanded ? msg('Hide') : msg('Show')}
          </button>
        </div>
        ${this.hooksExpanded ? html`<div class="hooks-list">${this.adapters.map(a => this.renderAdapterRow(a))}</div>` : nothing}
      </div>
    `
  }

  private renderTurnItem(item: Extract<CheckpointTimelineItem, { kind: 'turn' }>) {
    const { before, after, sessionId, agent, id } = item
    const agentLabel = agent ?? msg('Agent')
    const cacheKey = `${before.id}:${after.id}`
    const cachedDiff = this.turnDiffs.get(cacheKey)
    const fileCount = Array.isArray(cachedDiff) ? cachedDiff.length : after.filesChanged
    const branch = after.branch ?? before.branch
    return html`
      <li class="checkpoint turn-card" data-id=${id} data-session-id=${sessionId}>
        <div class="checkpoint-row">
          <button class="expand-btn" aria-expanded=${this.expandedId === id ? 'true' : 'false'} @click=${() => void this.toggleTurn(before, after, id)}>
            <span class="label">
              <span>${msg(str`${agentLabel} turn`)}</span>
              <span class="turn-badge">${msg('Before → After')}</span>
            </span>
            <span class="meta"> ${timeAgo(after.createdAt)} · ${fileCount === 1 ? msg('1 file') : msg(str`${fileCount} files`)} ${branch ? html` · ${msg(str`on ${branch}`)}` : nothing} · <span class="session">${sessionId}</span> </span>
          </button>
          <button class="btn btn-secondary restore-btn" ?disabled=${this.busy} @click=${() => void this.handleRestore(before)}>${msg('Restore Before')}</button>
          <button class="btn btn-secondary restore-after-btn" ?disabled=${this.busy} @click=${() => void this.handleRestore(after)}>${msg('Restore After')}</button>
        </div>
        ${this.renderTurnDiff(before, after, id)}
      </li>
    `
  }

  private renderSingleItem(cp: Checkpoint) {
    return html`
      <li class="checkpoint" data-id=${cp.id}>
        <div class="checkpoint-row">
          <button class="expand-btn" aria-expanded=${this.expandedId === cp.id ? 'true' : 'false'} @click=${() => void this.toggleFiles(cp)}>
            <span class="label">${cp.label}</span>
            <span class="meta">
              ${timeAgo(cp.createdAt)} · ${cp.filesChanged === 1 ? msg('1 file') : msg(str`${cp.filesChanged} files`)} ${cp.branch ? html` · ${msg(str`on ${cp.branch}`)}` : nothing}
              ${cp.sessionId ? html` · ${cp.agent ?? msg('agent')} <span class="session">${cp.sessionId}</span>` : nothing}
            </span>
          </button>
          <button class="btn btn-secondary restore-btn" ?disabled=${this.busy} @click=${() => void this.handleRestore(cp)}>${msg('Restore')}</button>
          <button class="btn btn-ghost delete-btn" aria-label=${msg(str`Delete checkpoint ${cp.label}`)} ?disabled=${this.busy} @click=${() => void this.handleDelete(cp)}>${msg('Delete')}</button>
        </div>
        ${this.renderFiles(cp)}
      </li>
    `
  }

  private renderList() {
    if (this.loading && this.checkpoints.length === 0) {
      return html`<div class="loading">${msg('Loading checkpoints…')}</div>`
    }
    if (this.loadError) {
      return html`
        <div class="error-state">
          ${this.loadError}
          <div><button class="btn btn-secondary retry-btn" @click=${() => void this.load()}>${msg('Retry')}</button></div>
        </div>
      `
    }
    if (this.checkpoints.length === 0) {
      return html` <div class="empty-state">${msg('No checkpoints yet. Create one before trying something risky, or let an agent session create them for you.')}</div> `
    }
    const timeline = groupCheckpointsIntoTimeline(this.checkpoints)
    return html`
      <ul class="list">
        ${timeline.map(item => (item.kind === 'turn' ? this.renderTurnItem(item) : this.renderSingleItem(item.checkpoint)))}
      </ul>
    `
  }

  render() {
    return html`
      <gn-modal
        .open=${this.open}
        .modalTitle=${msg('Checkpoints')}
        @close=${() => {
          if (this.busy || this.hooksBusyAgentId !== null) {
            // Keep the modal up: a restore is rewriting the working tree.
            this.requestUpdate()
            return
          }
          this.close()
        }}
      >
        <div class="content">
          <p class="intro">${msg('Snapshots of the working tree, including untracked files. Restoring one never changes your commits.')}</p>
          ${this.renderHooks()}
          <div class="create-row">
            <input
              type="text"
              class="label-input"
              placeholder=${msg('Checkpoint name (optional)')}
              aria-label=${msg('Checkpoint name')}
              maxlength="200"
              .value=${this.newLabel}
              @input=${(e: Event) => {
                this.newLabel = (e.target as HTMLInputElement).value
              }}
              @keydown=${(e: KeyboardEvent) => {
                if (e.key === 'Enter') void this.handleCreate()
              }}
            />
            <button class="btn btn-primary create-btn" ?disabled=${this.busy} @click=${() => void this.handleCreate()}>${msg('Create Checkpoint')}</button>
          </div>
          ${this.renderList()}
        </div>
      </gn-modal>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-checkpoints-dialog': GnCheckpointsDialog
  }
}
