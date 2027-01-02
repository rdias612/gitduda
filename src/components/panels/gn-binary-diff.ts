import { css, html, LitElement, nothing } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import * as gitService from '../../services/git.service.ts'
import { sharedStyles } from '../../styles/shared-styles.ts'
import type { BinaryDiffInfo, BinaryFileMeta, BinaryHexPreview, BinaryHexSlice, LfsPointerInfo } from '../../types/git.types.ts'
import { buildHexRows, decodeBase64Bytes, formatSizeDelta, type HexDiffRow } from '../../utils/binary-diff.ts'
import { formatFileSize, formatSha } from '../../utils/format.ts'

/**
 * Binary file diff metadata card with opt-in, bounded side-by-side hex inspection.
 */
@customElement('gn-binary-diff')
export class GnBinaryDiff extends LitElement {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: flex;
        flex-direction: column;
        height: 100%;
        overflow: hidden;
        background: var(--color-bg-secondary);
        color: var(--color-text-primary);
      }

      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        padding: var(--spacing-sm) var(--spacing-md);
        background: var(--color-bg-tertiary);
        border-bottom: 1px solid var(--color-border);
        flex-shrink: 0;
      }

      .file-info {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        min-width: 0;
      }

      .file-status {
        padding: 2px 6px;
        border-radius: var(--radius-sm);
        font-size: 10px;
        font-weight: var(--font-weight-bold);
        text-transform: uppercase;
        flex-shrink: 0;
      }

      .file-status.new,
      .file-status.untracked {
        background: var(--color-success-bg);
        color: var(--color-success);
      }

      .file-status.modified {
        background: var(--color-warning-bg);
        color: var(--color-warning);
      }

      .file-status.deleted {
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      .file-status.renamed,
      .file-status.copied,
      .file-status.typechange {
        background: var(--color-info-bg);
        color: var(--color-info);
      }

      .file-path {
        font-weight: var(--font-weight-medium);
        font-size: var(--font-size-sm);
        color: var(--color-text-primary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .file-path .arrow {
        color: var(--color-text-muted);
        margin: 0 var(--spacing-xs);
      }

      .content {
        flex: 1;
        overflow: auto;
        padding: var(--spacing-md);
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
      }

      .card {
        background: var(--color-bg-primary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        padding: var(--spacing-md);
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
        max-width: 960px;
        width: 100%;
        margin: 0 auto;
      }

      .card-title {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
      }

      .card-subtitle {
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
        font-weight: var(--font-weight-normal);
      }

      .meta-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
        gap: var(--spacing-sm);
      }

      .meta-item {
        background: var(--color-bg-secondary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        padding: var(--spacing-sm);
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
      }

      .meta-label {
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
        text-transform: uppercase;
        letter-spacing: 0.03em;
      }

      .meta-value {
        font-size: var(--font-size-sm);
        color: var(--color-text-primary);
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: var(--spacing-xs);
      }

      .mono {
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
      }

      .arrow {
        color: var(--color-text-muted);
      }

      .delta-badge {
        padding: 1px 6px;
        border-radius: var(--radius-sm);
        font-size: var(--font-size-xs);
        font-family: var(--font-family-mono);
        font-weight: var(--font-weight-medium);
      }

      .delta-badge.positive {
        background: var(--color-success-bg);
        color: var(--color-success);
      }

      .delta-badge.negative {
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      .delta-badge.neutral {
        background: var(--color-bg-tertiary);
        color: var(--color-text-secondary);
      }

      .lfs-banner {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
        padding: var(--spacing-sm) var(--spacing-md);
        background: var(--color-info-bg);
        border: 1px solid var(--color-info);
        border-radius: var(--radius-sm);
        color: var(--color-info);
        font-size: var(--font-size-xs);
      }

      .lfs-banner strong {
        font-weight: var(--font-weight-semibold);
      }

      .lfs-details {
        display: flex;
        flex-wrap: wrap;
        gap: var(--spacing-sm);
        color: var(--color-text-primary);
      }

      .actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--spacing-sm);
        padding-top: var(--spacing-xs);
        border-top: 1px solid var(--color-border);
      }

      .action-buttons {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .action-btn {
        padding: var(--spacing-xs) var(--spacing-sm);
        background: var(--color-bg-tertiary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        color: var(--color-text-primary);
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        cursor: pointer;
        transition:
          background var(--transition-fast),
          border-color var(--transition-fast);
      }

      .action-btn:hover:not(:disabled) {
        background: var(--color-bg-hover);
        border-color: var(--color-border-strong);
      }

      .action-btn.primary {
        background: var(--color-primary-bg);
        border-color: var(--color-primary);
        color: var(--color-primary);
      }

      .action-btn.primary:hover:not(:disabled) {
        background: var(--color-primary-light);
      }

      .action-btn:disabled {
        opacity: 0.6;
        cursor: not-allowed;
      }

      .difftool-hint {
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
      }

      .status-message {
        font-size: var(--font-size-sm);
        color: var(--color-text-muted);
      }

      .status-message.error {
        color: var(--color-error);
      }

      .hex-panel {
        background: var(--color-bg-primary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        overflow: hidden;
        display: flex;
        flex-direction: column;
      }

      .hex-notices {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
        padding: var(--spacing-sm) var(--spacing-md);
        background: var(--color-bg-tertiary);
        border-bottom: 1px solid var(--color-border);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .hex-notice.warning {
        color: var(--color-warning);
      }

      .hex-notice.info {
        color: var(--color-info);
      }

      .hex-scroll {
        overflow: auto;
        max-height: 460px;
      }

      .hex-table {
        width: 100%;
        border-collapse: collapse;
        font-family: var(--font-family-mono);
        font-size: 11px;
        line-height: 1.5;
        white-space: nowrap;
      }

      .hex-table thead th {
        position: sticky;
        top: 0;
        background: var(--color-bg-tertiary);
        border-bottom: 1px solid var(--color-border);
        padding: var(--spacing-xs) var(--spacing-sm);
        text-align: left;
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-secondary);
        z-index: 1;
      }

      .hex-table td {
        padding: 1px var(--spacing-sm);
        vertical-align: top;
        border-right: 1px solid var(--color-border);
      }

      .hex-table td:last-child,
      .hex-table th:last-child {
        border-right: none;
      }

      .hex-row.row-diff .hex-offset {
        color: var(--color-text-primary);
        font-weight: var(--font-weight-semibold);
      }

      .hex-offset {
        color: var(--color-text-muted);
        background: var(--color-bg-secondary);
        user-select: none;
      }

      .hex-bytes {
        display: inline-flex;
        gap: 3px;
      }

      .hex-byte {
        display: inline-block;
        min-width: 16px;
        text-align: center;
        border-radius: 2px;
      }

      .hex-byte.empty {
        color: transparent;
        user-select: none;
      }

      .hex-byte.changed.old {
        background: var(--color-diff-del-bg);
        color: var(--color-error);
      }

      .hex-byte.changed.new {
        background: var(--color-diff-add-bg);
        color: var(--color-success);
      }

      .hex-ascii {
        color: var(--color-text-secondary);
        letter-spacing: 0.04em;
        white-space: pre;
      }

      .hex-empty {
        padding: var(--spacing-md);
        text-align: center;
        font-size: var(--font-size-sm);
        color: var(--color-text-muted);
      }
    `,
  ]

  @property({ type: String }) repositoryPath = ''
  @property({ type: String }) filePath = ''
  @property({ type: String }) oldFilePath: string | null = null
  @property({ type: String }) status = 'modified'
  @property({ type: Boolean }) staged = false
  @property({ type: String }) commitOid?: string
  @property({ type: Boolean }) hasDiffTool = false
  @property({ type: Boolean }) launchingDiffTool = false

  @state() private loading = false
  @state() private info: BinaryDiffInfo | null = null
  @state() private infoError: string | null = null

  @state() private hexOpen = false
  @state() private hexLoading = false
  @state() private hexPreview: BinaryHexPreview | null = null
  @state() private hexError: string | null = null
  @state() private hexRows: HexDiffRow[] = []
  @state() private hexCompareSides = true

  private infoRequestId = 0
  private hexRequestId = 0

  disconnectedCallback(): void {
    super.disconnectedCallback()
    this.infoRequestId++
    this.hexRequestId++
  }

  updated(changedProperties: Map<string, unknown>): void {
    const contextChanged =
      changedProperties.has('repositoryPath') ||
      changedProperties.has('filePath') ||
      changedProperties.has('oldFilePath') ||
      changedProperties.has('staged') ||
      changedProperties.has('commitOid')

    if (contextChanged) {
      this.resetHexState()
      void this.loadBinaryInfo()
    }
  }

  private resetHexState(): void {
    this.hexRequestId++
    this.hexOpen = false
    this.hexLoading = false
    this.hexPreview = null
    this.hexError = null
    this.hexRows = []
    this.hexCompareSides = true
  }

  private async loadBinaryInfo(): Promise<void> {
    const requestId = ++this.infoRequestId

    if (!this.repositoryPath || !this.filePath) {
      this.info = null
      this.infoError = null
      this.loading = false
      return
    }

    const repoPath = this.repositoryPath
    const filePath = this.filePath
    const oldFilePath = this.oldFilePath
    const staged = this.staged
    const commitOid = this.commitOid

    this.loading = true
    this.infoError = null

    try {
      const result = await gitService.getBinaryDiffInfo(repoPath, filePath, {
        oldFilePath,
        staged,
        commitOid,
      })
      if (!this.isConnected || requestId !== this.infoRequestId) return

      if (result.success && result.data) {
        this.info = result.data
        this.infoError = null
      } else {
        this.info = null
        this.infoError = result.error?.message ?? 'Binary metadata unavailable'
      }
    } catch (err) {
      if (!this.isConnected || requestId !== this.infoRequestId) return
      this.info = null
      this.infoError = err instanceof Error ? err.message : 'Binary metadata unavailable'
    } finally {
      if (this.isConnected && requestId === this.infoRequestId) {
        this.loading = false
      }
    }
  }

  private async loadHexPreview(): Promise<void> {
    const requestId = ++this.hexRequestId
    if (!this.repositoryPath || !this.filePath) return

    const repoPath = this.repositoryPath
    const filePath = this.filePath
    const oldFilePath = this.oldFilePath
    const staged = this.staged
    const commitOid = this.commitOid

    this.hexLoading = true
    this.hexError = null

    try {
      const result = await gitService.getBinaryHexPreview(repoPath, filePath, {
        oldFilePath,
        staged,
        commitOid,
      })
      if (!this.isConnected || requestId !== this.hexRequestId) return

      if (result.success && result.data) {
        const preview = result.data
        const oldUnavailable = preview.oldSlice != null && preview.oldSlice.dataBase64 === null
        const newUnavailable = preview.newSlice != null && preview.newSlice.dataBase64 === null
        const compareSides = !(oldUnavailable || newUnavailable)
        const oldBytes = preview.oldSlice?.dataBase64 != null ? decodeBase64Bytes(preview.oldSlice.dataBase64) : null
        const newBytes = preview.newSlice?.dataBase64 != null ? decodeBase64Bytes(preview.newSlice.dataBase64) : null

        this.hexPreview = preview
        this.hexCompareSides = compareSides
        this.hexRows = buildHexRows(oldBytes, newBytes, 16, compareSides)
      } else {
        this.hexPreview = null
        this.hexRows = []
        this.hexError = result.error?.message ?? 'Failed to load hex preview'
      }
    } catch (err) {
      if (!this.isConnected || requestId !== this.hexRequestId) return
      this.hexPreview = null
      this.hexRows = []
      this.hexError = err instanceof Error ? err.message : 'Failed to load hex preview'
    } finally {
      if (this.isConnected && requestId === this.hexRequestId) {
        this.hexLoading = false
      }
    }
  }

  private handleToggleHex = (): void => {
    if (this.hexOpen) {
      this.hexOpen = false
      return
    }
    this.hexOpen = true
    if (!this.hexPreview && !this.hexLoading) {
      void this.loadHexPreview()
    }
  }

  private handleOpenDiffTool = (): void => {
    this.dispatchEvent(new CustomEvent('open-diff-tool', { bubbles: true, composed: true }))
  }

  private renderDetectedType(oldMeta: BinaryFileMeta | null, newMeta: BinaryFileMeta | null) {
    const oldType = oldMeta?.detectedType
    const newType = newMeta?.detectedType
    if (oldType && newType && oldType !== newType) {
      return html`<span>${oldType}</span><span class="arrow">→</span><span>${newType}</span>`
    }
    return html`${newType ?? oldType ?? 'Unknown binary'}`
  }

  private renderSizeValue(info: BinaryDiffInfo) {
    const { oldMeta, newMeta, sizeDelta } = info
    const deltaClass = sizeDelta === null || sizeDelta === 0 ? 'neutral' : sizeDelta > 0 ? 'positive' : 'negative'

    return html`
      <span>${oldMeta ? formatFileSize(oldMeta.size) : '—'}</span>
      <span class="arrow">→</span>
      <span>${newMeta ? formatFileSize(newMeta.size) : '—'}</span>
      ${sizeDelta !== null ? html`<span class="delta-badge ${deltaClass}">${formatSizeDelta(sizeDelta)}</span>` : nothing}
    `
  }

  private renderOid(oid: string | null | undefined) {
    if (!oid) return html`<span>—</span>`
    return html`<span class="mono" title=${oid}>${formatSha(oid)}</span>`
  }

  private renderLfsEntry(label: string, pointer: LfsPointerInfo) {
    const digest = pointer.oid.replace(/^sha256:/, '')
    return html`
      <span>
        ${label}: <strong>${formatFileSize(pointer.size)}</strong>
        <span class="mono" title=${pointer.oid}>(${formatSha(digest, 12)})</span>
      </span>
    `
  }

  private renderLfsBanner(info: BinaryDiffInfo) {
    const oldPtr = info.oldMeta?.lfsPointer
    const newPtr = info.newMeta?.lfsPointer
    if (!oldPtr && !newPtr) return nothing

    return html`
      <div class="lfs-banner">
        <strong>Git LFS pointer detected</strong>
        <div class="lfs-details">
          ${oldPtr ? this.renderLfsEntry('Old object', oldPtr) : nothing}
          ${newPtr ? this.renderLfsEntry('New object', newPtr) : nothing}
        </div>
      </div>
    `
  }

  private renderUnavailableReason(sideLabel: string, slice: BinaryHexSlice) {
    if (slice.dataBase64 !== null) return nothing

    let message: string
    if (slice.unavailableReason === 'too_large') {
      message = `${sideLabel} version exceeds the size limit for inline hex inspection (${formatFileSize(slice.totalSize)}).`
    } else if (slice.unavailableReason === 'lfs_pointer') {
      message = `${sideLabel} version is a Git LFS pointer — raw object bytes are not stored in the repository.`
    } else {
      const reason = slice.unavailableReason ?? 'unknown reason'
      message = `${sideLabel} version hex preview unavailable (${reason}).`
    }

    return html`<div class="hex-notice warning">${message}</div>`
  }

  private renderTruncationNotice(sideLabel: string, slice: BinaryHexSlice) {
    if (!slice.truncated) return nothing
    return html`
      <div class="hex-notice info">
        ${sideLabel} version truncated: showing first ${formatFileSize(slice.shownBytes)} of ${formatFileSize(slice.totalSize)}
        (${slice.shownBytes.toLocaleString()} / ${slice.totalSize.toLocaleString()} bytes).
      </div>
    `
  }

  private renderHexPanel() {
    if (!this.hexOpen) return nothing

    if (this.hexLoading) {
      return html`
        <div class="hex-panel">
          <div class="hex-empty">Loading hex preview...</div>
        </div>
      `
    }

    if (this.hexError) {
      return html`
        <div class="hex-panel">
          <div class="hex-empty status-message error">${this.hexError}</div>
        </div>
      `
    }

    if (!this.hexPreview) return nothing

    const { oldSlice, newSlice } = this.hexPreview
    const hasNotices =
      !this.hexCompareSides ||
      (oldSlice != null && (oldSlice.dataBase64 === null || oldSlice.truncated)) ||
      (newSlice != null && (newSlice.dataBase64 === null || newSlice.truncated))

    return html`
      <div class="hex-panel">
        ${hasNotices
          ? html`
              <div class="hex-notices">
                ${oldSlice ? this.renderUnavailableReason('Old', oldSlice) : nothing}
                ${newSlice ? this.renderUnavailableReason('New', newSlice) : nothing}
                ${!this.hexCompareSides
                  ? html`<div class="hex-notice warning">Byte difference highlighting is disabled because one side is unavailable.</div>`
                  : nothing}
                ${oldSlice ? this.renderTruncationNotice('Old', oldSlice) : nothing}
                ${newSlice ? this.renderTruncationNotice('New', newSlice) : nothing}
              </div>
            `
          : nothing}
        ${this.hexRows.length > 0
          ? html`
              <div class="hex-scroll">
                <table class="hex-table">
                  <thead>
                    <tr>
                      <th>Offset</th>
                      <th>Old (Hex)</th>
                      <th>ASCII</th>
                      <th>New (Hex)</th>
                      <th>ASCII</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${this.hexRows.map(
                      row => html`
                        <tr class="hex-row ${row.hasDiff ? 'row-diff' : ''}">
                          <td class="hex-offset">${row.offset}</td>
                          <td>
                            <span class="hex-bytes">
                              ${row.oldCells.map(
                                cell => html`
                                  <span class="hex-byte old ${cell.changed ? 'changed' : ''} ${cell.hex === null ? 'empty' : ''}">
                                    ${cell.hex ?? '--'}
                                  </span>
                                `,
                              )}
                            </span>
                          </td>
                          <td class="hex-ascii">${row.oldAscii}</td>
                          <td>
                            <span class="hex-bytes">
                              ${row.newCells.map(
                                cell => html`
                                  <span class="hex-byte new ${cell.changed ? 'changed' : ''} ${cell.hex === null ? 'empty' : ''}">
                                    ${cell.hex ?? '--'}
                                  </span>
                                `,
                              )}
                            </span>
                          </td>
                          <td class="hex-ascii">${row.newAscii}</td>
                        </tr>
                      `,
                    )}
                  </tbody>
                </table>
              </div>
            `
          : html`<div class="hex-empty">No byte preview available to display.</div>`}
      </div>
    `
  }

  render() {
    const showRename = this.oldFilePath && this.oldFilePath !== this.filePath

    return html`
      <div class="header">
        <div class="file-info">
          <span class="file-status ${this.status}">${this.status}</span>
          <span class="file-path" title=${this.filePath}>
            ${showRename ? html`${this.oldFilePath}<span class="arrow">→</span>${this.filePath}` : this.filePath}
          </span>
        </div>
      </div>

      <div class="content">
        <div class="card">
          <div class="card-title">
            <span>Binary file</span>
            <span class="card-subtitle">Cannot display inline text diff</span>
          </div>

          ${this.loading
            ? html`<div class="status-message">Loading binary metadata...</div>`
            : this.info
              ? html`
                  <div class="meta-grid">
                    <div class="meta-item">
                      <span class="meta-label">Detected type</span>
                      <span class="meta-value">${this.renderDetectedType(this.info.oldMeta, this.info.newMeta)}</span>
                    </div>
                    <div class="meta-item">
                      <span class="meta-label">Size</span>
                      <span class="meta-value">${this.renderSizeValue(this.info)}</span>
                    </div>
                    <div class="meta-item">
                      <span class="meta-label">Git OID</span>
                      <span class="meta-value">
                        ${this.renderOid(this.info.oldMeta?.oid)}
                        <span class="arrow">→</span>
                        ${this.renderOid(this.info.newMeta?.oid)}
                      </span>
                    </div>
                  </div>
                  ${this.renderLfsBanner(this.info)}
                `
              : this.infoError
                ? html`<div class="status-message error">${this.infoError}</div>`
                : nothing}

          <div class="actions">
            <div>
              ${this.hasDiffTool
                ? html`
                    <button
                      type="button"
                      class="action-btn"
                      ?disabled=${this.launchingDiffTool}
                      @click=${this.handleOpenDiffTool}
                    >
                      ${this.launchingDiffTool ? 'Opening diff tool...' : 'Open in external diff tool'}
                    </button>
                  `
                : html`<span class="difftool-hint">Configure an external diff tool (git config diff.tool) to compare binary files visually.</span>`}
            </div>
            <div class="action-buttons">
              <button type="button" class="action-btn primary" @click=${this.handleToggleHex}>
                ${this.hexOpen ? 'Hide Hex' : 'Inspect in Hex'}
              </button>
            </div>
          </div>
        </div>

        ${this.renderHexPanel()}
      </div>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-binary-diff': GnBinaryDiff
  }
}
