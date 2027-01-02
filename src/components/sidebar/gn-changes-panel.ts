import { localized, msg } from '@lit/localize'
import { css, html, LitElement, nothing } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import { repositoryStore } from '../../stores/index.ts'
import { sharedStyles } from '../../styles/shared-styles.ts'
import type { StatusEntry } from '../../types/git.types.ts'
import './gn-file-status.ts'
import './gn-commit-panel.ts'

const COMMIT_PANEL_HEIGHT_KEY = 'gn-commit-panel-height'
const FILE_STATUS_MIN_HEIGHT = 100
const COMMIT_HANDLE_HEIGHT = 6
const COMMIT_HANDLE_STEP = 16
const COMMIT_HEIGHTS = { compact: 175, standard: 250, expanded: 335 } as const

@localized()
@customElement('gn-changes-panel')
export class GnChangesPanel extends LitElement {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: flex;
        flex-direction: column;
        height: 100%;
        min-height: 0;
        overflow: hidden;
        background: var(--color-bg-secondary);
      }

      .changes-panel {
        display: flex;
        flex-direction: column;
        flex: 1;
        min-height: 0;
        overflow: auto;
      }

      .changes-panel.resizing {
        user-select: none;
      }

      .file-status-container {
        flex: 1;
        overflow: auto;
        min-height: ${FILE_STATUS_MIN_HEIGHT}px;
      }

      .commit-resize-handle {
        --gn-focus-ring-offset: -2px;
        display: grid;
        place-items: center;
        height: ${COMMIT_HANDLE_HEIGHT}px;
        cursor: row-resize;
        background: var(--color-bg-tertiary);
        border-block: 1px solid var(--color-border);
        flex-shrink: 0;
      }

      .commit-resize-handle:hover,
      .commit-resize-handle.dragging {
        background: var(--color-primary-bg);
      }

      .resizer-grip {
        width: 26px;
        height: 2px;
        border-radius: var(--radius-full);
        background: var(--color-text-muted);
      }

      .commit-panel-container {
        box-sizing: border-box;
        flex-shrink: 0;
        height: ${COMMIT_HEIGHTS.standard}px;
        min-height: min-content;
        max-height: calc(100% - ${FILE_STATUS_MIN_HEIGHT + COMMIT_HANDLE_HEIGHT}px);
      }

      .height-presets {
        display: inline-flex;
        flex-shrink: 0;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
      }

      .height-preset {
        min-width: 20px;
        padding: 2px 4px;
        color: var(--color-text-secondary);
        font-size: var(--font-size-xs);
        cursor: pointer;
      }

      .height-preset + .height-preset {
        border-inline-start: 1px solid var(--color-border);
      }

      .height-preset:hover {
        background: var(--color-bg-hover);
      }

      .height-preset[aria-pressed='true'] {
        background: var(--color-primary-bg);
        color: var(--color-primary);
      }
    `,
  ]

  @state() private repositoryPath: string | null = null
  @state() private stagedCount = 0
  @state() private stagedFiles: StatusEntry[] = []
  @state() private commitPanelHeight: number | null = null
  @state() private isResizingCommitPanel = false

  private unsubscribe?: () => void
  private commitResizeStartY = 0
  private commitResizeStartHeight = 0

  connectedCallback(): void {
    super.connectedCallback()
    this.commitPanelHeight = this.loadCommitPanelHeight()
    this.syncRepository(repositoryStore.getState())
    this.unsubscribe = repositoryStore.subscribe(this.syncRepository)
  }

  disconnectedCallback(): void {
    super.disconnectedCallback()
    this.unsubscribe?.()
    document.removeEventListener('mousemove', this.handleCommitResizeMove)
    document.removeEventListener('mouseup', this.handleCommitResizeEnd)
    this.isResizingCommitPanel = false
  }

  private syncRepository = (state: ReturnType<typeof repositoryStore.getState>): void => {
    const activeRepo = state.getActiveRepository()
    const path = activeRepo?.repository.path ?? null
    if (path === this.repositoryPath) return

    this.repositoryPath = path
    this.stagedFiles = activeRepo?.stagedFiles ?? []
    this.stagedCount = this.stagedFiles.length
  }

  private loadCommitPanelHeight(): number | null {
    try {
      const saved = Number(localStorage.getItem(COMMIT_PANEL_HEIGHT_KEY))
      return Number.isFinite(saved) && saved > 0 ? saved : null
    } catch {
      return null
    }
  }

  private saveCommitPanelHeight(height: number | null): void {
    try {
      if (height === null) {
        localStorage.removeItem(COMMIT_PANEL_HEIGHT_KEY)
      } else {
        localStorage.setItem(COMMIT_PANEL_HEIGHT_KEY, String(height))
      }
    } catch {
      // The resize still applies for this session if storage is unavailable.
    }
  }

  private clampCommitPanelHeight(height: number): number {
    const panelHeight = this.shadowRoot?.querySelector('.changes-panel')?.clientHeight ?? 0
    const availableHeight = panelHeight - FILE_STATUS_MIN_HEIGHT - COMMIT_HANDLE_HEIGHT
    return Math.max(COMMIT_HEIGHTS.compact, Math.round(Math.min(height, availableHeight)))
  }

  private handleCommitResizeStart = (e: MouseEvent): void => {
    if (e.button !== 0) return
    const container = this.shadowRoot?.querySelector('.commit-panel-container')
    if (!container) return
    e.preventDefault()
    this.isResizingCommitPanel = true
    this.commitResizeStartY = e.clientY
    this.commitResizeStartHeight = container.getBoundingClientRect().height
    document.addEventListener('mousemove', this.handleCommitResizeMove)
    document.addEventListener('mouseup', this.handleCommitResizeEnd)
  }

  private handleCommitResizeMove = (e: MouseEvent): void => {
    const height = this.commitResizeStartHeight + this.commitResizeStartY - e.clientY
    this.commitPanelHeight = this.clampCommitPanelHeight(height)
  }

  private handleCommitResizeEnd = (): void => {
    this.isResizingCommitPanel = false
    document.removeEventListener('mousemove', this.handleCommitResizeMove)
    document.removeEventListener('mouseup', this.handleCommitResizeEnd)
    this.saveCommitPanelHeight(this.commitPanelHeight)
  }

  private setCommitPanelHeight(height: number | null): void {
    this.commitPanelHeight = height
    this.saveCommitPanelHeight(height)
  }

  private handleCommitResizeKeyDown(e: KeyboardEvent): void {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    const container = this.shadowRoot?.querySelector('.commit-panel-container')
    if (!container) return
    e.preventDefault()
    const delta = e.key === 'ArrowUp' ? COMMIT_HANDLE_STEP : -COMMIT_HANDLE_STEP
    const height = this.clampCommitPanelHeight(container.getBoundingClientRect().height + delta)
    this.setCommitPanelHeight(height)
  }

  private renderHeightPresets() {
    const heights = [
      { height: COMMIT_HEIGHTS.compact, label: msg('Compact commit panel'), text: msg('S') },
      { height: COMMIT_HEIGHTS.standard, label: msg('Default commit panel'), text: 'M' },
      { height: COMMIT_HEIGHTS.expanded, label: msg('Expanded commit panel'), text: msg('L') },
    ]

    return html`
      <div slot="header-controls" class="height-presets" role="group" aria-label=${msg('Commit panel height')}>
        ${heights.map(
          ({ height, label, text }) => html`
            <button type="button" class="height-preset" aria-pressed=${(this.commitPanelHeight ?? COMMIT_HEIGHTS.standard) === height} title=${label} @click=${() => this.setCommitPanelHeight(height)}>
              <span aria-hidden="true">${text}</span><span class="visually-hidden">${label}</span>
            </button>
          `,
        )}
      </div>
    `
  }

  render() {
    if (!this.repositoryPath) return nothing

    const valueNow = Math.max(COMMIT_HEIGHTS.compact, this.commitPanelHeight ?? COMMIT_HEIGHTS.standard)
    const panelHeight = this.shadowRoot?.querySelector('.changes-panel')?.clientHeight ?? 0
    const available = panelHeight > 0 ? panelHeight - FILE_STATUS_MIN_HEIGHT - COMMIT_HANDLE_HEIGHT : COMMIT_HEIGHTS.expanded
    const valueMax = Math.max(COMMIT_HEIGHTS.expanded, valueNow, available)

    return html`
      <div class="changes-panel ${this.isResizingCommitPanel ? 'resizing' : ''}">
        <div class="file-status-container">
          <gn-file-status .repositoryPath=${this.repositoryPath} @status-changed=${this.handleStatusChanged}></gn-file-status>
        </div>
        <div
          class="commit-resize-handle ${this.isResizingCommitPanel ? 'dragging' : ''}"
          role="separator"
          aria-orientation="horizontal"
          aria-label=${msg('Resize commit panel')}
          aria-controls="commit-panel-container"
          aria-valuemin=${COMMIT_HEIGHTS.compact}
          aria-valuemax=${valueMax}
          aria-valuenow=${valueNow}
          tabindex="0"
          data-keyboard-nav
          title=${msg('Drag to resize the commit panel (double-click to reset)')}
          @mousedown=${this.handleCommitResizeStart}
          @dblclick=${() => this.setCommitPanelHeight(null)}
          @keydown=${this.handleCommitResizeKeyDown}
        >
          <span class="resizer-grip" aria-hidden="true"></span>
        </div>
        <div id="commit-panel-container" class="commit-panel-container ${this.commitPanelHeight !== null ? 'custom-height' : ''}" style=${this.commitPanelHeight !== null ? `height: ${this.commitPanelHeight}px` : nothing}>
          <gn-commit-panel .repositoryPath=${this.repositoryPath} .stagedCount=${this.stagedCount} .stagedFiles=${this.stagedFiles} @commit-created=${this.handleCommitCreated}>${this.renderHeightPresets()}</gn-commit-panel>
        </div>
      </div>
    `
  }

  private handleStatusChanged(e: CustomEvent<{ stagedCount: number; stagedFiles?: StatusEntry[] }>): void {
    this.stagedCount = e.detail.stagedCount
    if (e.detail.stagedFiles !== undefined || this.stagedCount === 0) {
      this.stagedFiles = e.detail.stagedFiles ?? []
    }
  }

  private handleCommitCreated(e: CustomEvent<{ repositoryPath?: string }>): void {
    const repoPath = e.detail?.repositoryPath
    this.dispatchEvent(
      new CustomEvent('repository-changed', {
        detail: repoPath ? { repositoryPath: repoPath } : undefined,
        bubbles: true,
        composed: true,
      }),
    )
    window.dispatchEvent(
      new CustomEvent('repository-refresh', {
        detail: { ...(repoPath ? { repoPath } : {}), source: 'sidebar-panel' },
      }),
    )
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-changes-panel': GnChangesPanel
  }
}
