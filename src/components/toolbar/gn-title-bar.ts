import { localized, msg } from '@lit/localize'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { css, html, LitElement, nothing, svg } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import appIcon from '../../../src-tauri/icons/32x32.png'
import { buildMenuUpdates, toAccelerator } from '../../services/app-menu.service.ts'
import { keyboardService } from '../../services/keyboard.service.ts'
import { sharedStyles } from '../../styles/shared-styles.ts'
import { loggers } from '../../utils/logger.ts'
import { isOverlayOpen, isTopOverlay, pushOverlay, removeOverlay } from '../../utils/overlay-stack.ts'

type MenuEntry = [action: string, label: string] | null
type MenuSection = { label: string; entries: MenuEntry[] } | { label: string; action: () => void }

function formatAccelerator(accelerator: string | null | undefined): string | null {
  return accelerator ? accelerator.replace('CmdOrCtrl', 'Ctrl').replace('Backquote', '`') : null
}

function menuSections(openSettings: () => void): MenuSection[] {
  return [
    {
      label: msg('Open'),
      entries: [
        ['open-repository', msg('Open Repository')],
        ['clone-repository', msg('Clone Repository')],
        ['init-repository', msg('New Repository')],
        null,
        ['workspaces', msg('Workspaces')],
        null,
        ['close-repository-tab', msg('Close Repository Tab')],
      ],
    },
    {
      label: msg('Git'),
      entries: [
        ['git-config', msg('Configuration')],
        null,
        ['ssh-keys', msg('SSH Key Management')],
        ['repo-auth', msg('Repository Authentication')],
        ['profiles', msg('Profiles & Accounts')],
      ],
    },
    {
      label: msg('Repository'),
      entries: [
        ['fetch', msg('Fetch')],
        ['pull', msg('Pull')],
        ['push', msg('Push')],
        null,
        ['sync-branches', msg('Sync Branches with Remote')],
        ['sync-tags', msg('Sync Tags with Remote')],
        null,
        ['remotes', msg('Remotes')],
        ['clean', msg('Clean Working Directory')],
        ['bisect', msg('Bisect')],
        null,
        ['worktrees', msg('Worktrees')],
        ['submodules', msg('Submodules')],
        ['lfs', msg('Git LFS')],
        ['hooks', msg('Hooks')],
        null,
        ['config', msg('Repository Configuration')],
        ['gitignore', msg('.gitignore & .gitattributes')],
        ['repository-health', msg('Repository Health & Maintenance')],
        null,
        ['toggle-output-panel', msg('Toggle Output Panel')],
        ['toggle-terminal', msg('Toggle Terminal')],
      ],
    },
    {
      label: msg('Branch'),
      entries: [['create-branch', msg('New Branch')], ['switch-branch', msg('Switch Branch')], null, ['compare-branches', msg('Compare Branches')], ['branch-cleanup', msg('Clean Up Branches')]],
    },
    { label: msg('Settings'), action: openSettings },
    {
      label: msg('Help'),
      entries: [
        ['keyboard-shortcuts', msg('Keyboard Shortcuts')],
        ['about', msg('About Gitduda')],
      ],
    },
  ]
}

@localized()
@customElement('gn-title-bar')
export class GnTitleBar extends LitElement {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: block;
        flex-shrink: 0;
        background: var(--color-bg-secondary);
        border-bottom: 1px solid color-mix(in srgb, var(--color-border) 60%, transparent);
        user-select: none;
      }

      header {
        display: flex;
        align-items: center;
        height: 35px;
        padding-inline-start: 12px;
      }
      .brand {
        display: flex;
        align-items: center;
        gap: 7px;
        margin-inline-end: 16px;
        font-weight: var(--font-weight-semibold);
      }
      .brand img {
        flex: none;
        pointer-events: none;
      }
      button {
        border: 0;
        background: transparent;
        color: var(--color-text-secondary);
        font: inherit;
        cursor: pointer;
      }
      button:hover,
      button[aria-expanded='true'] {
        background: var(--color-bg-hover);
        color: var(--color-text-primary);
      }
      .menubar {
        display: flex;
        gap: 1px;
      }
      .menu-anchor {
        position: relative;
      }
      .trigger {
        height: 26px;
        padding: 0 9px;
        border-radius: var(--radius-sm);
        font-size: var(--font-size-sm);
        white-space: nowrap;
      }
      .drag-area {
        align-self: stretch;
        flex: 1 0 8px;
      }
      .panel-toggles {
        display: flex;
        align-items: center;
        flex-shrink: 0;
        gap: 3px;
        padding-inline: 8px 4px;
      }
      .panel-toggles::after {
        content: '';
        width: 1px;
        height: 16px;
        margin-inline-start: 5px;
        background: color-mix(in srgb, var(--color-border) 80%, transparent);
      }
      .panel-toggle {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 24px;
        padding: 0 8px;
        border: 1px solid transparent;
        border-radius: var(--radius-sm);
        font-size: var(--font-size-xs);
        white-space: nowrap;
        transition:
          background var(--transition-fast),
          color var(--transition-fast),
          border-color var(--transition-fast);
      }
      .panel-toggle svg {
        width: 13px;
        height: 13px;
        flex-shrink: 0;
        pointer-events: none;
      }
      .panel-toggle.active {
        background: var(--color-primary-bg);
        color: var(--color-primary);
        border-color: color-mix(in srgb, var(--color-primary) 35%, transparent);
      }
      .panel-toggle.active:hover {
        background: color-mix(in srgb, var(--color-primary) 16%, transparent);
        color: var(--color-primary);
      }
      .controls {
        display: flex;
        align-self: stretch;
      }
      .controls button {
        display: grid;
        place-items: center;
        width: 46px;
      }
      .controls svg {
        width: 12px;
        height: 12px;
        pointer-events: none;
      }
      .controls .close:hover {
        background: #c42b36;
        color: #fff;
      }

      .menu {
        position: absolute;
        z-index: var(--z-dropdown);
        inset: calc(100% + 5px) auto auto 0;
        display: grid;
        gap: 2px;
        box-sizing: border-box;
        min-width: 220px;
        max-height: calc(100dvh - 44px);
        overflow-y: auto;
        padding: 4px;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-tertiary);
        box-shadow: var(--shadow-lg);
      }

      .menu button {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 14px;
        min-height: 27px;
        padding: 3px 8px;
        border-radius: var(--radius-sm);
        color: var(--color-text-primary);
        text-align: start;
        white-space: nowrap;
        font-size: var(--font-size-sm);
      }
      .menu button[aria-disabled='true'] {
        color: var(--color-text-muted);
        cursor: default;
      }
      .menu hr {
        width: 100%;
        border: 0;
        border-top: 1px solid var(--color-border);
        margin-block: 2px;
      }
      kbd {
        color: var(--color-text-secondary);
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
      }
    `,
  ]

  @property({ type: Boolean }) hasRepository = false
  @property({ type: Boolean }) outputOpen = false
  @property({ type: Boolean }) terminalOpen = false
  @state() private openMenu: number | null = null
  @state() private activeTrigger = 0
  @state() private maximized = false
  private stopWatchingShortcuts?: () => void

  connectedCallback(): void {
    super.connectedCallback()
    this.stopWatchingShortcuts = keyboardService.addSettingsChangeListener(() => this.requestUpdate())
    window.addEventListener('resize', this.refreshMaximized)
    window.addEventListener('blur', this.dismiss)
    document.addEventListener('pointerdown', this.handleOutsidePointer)
    document.addEventListener('keydown', this.handleMenuShortcut)
    this.refreshMaximized()
  }

  disconnectedCallback(): void {
    super.disconnectedCallback()
    this.stopWatchingShortcuts?.()
    window.removeEventListener('resize', this.refreshMaximized)
    window.removeEventListener('blur', this.dismiss)
    document.removeEventListener('pointerdown', this.handleOutsidePointer)
    document.removeEventListener('keydown', this.handleMenuShortcut)
    this.dismiss()
  }

  private refreshMaximized = (): void => {
    void getCurrentWindow()
      .isMaximized()
      .then(maximized => {
        this.maximized = maximized
      })
      .catch((error: unknown) => loggers.ui.warn('Could not read the window state:', error))
  }

  private changeWindow = async (action: 'minimize' | 'toggleMaximize' | 'close'): Promise<void> => {
    try {
      await getCurrentWindow()[action]()
      if (action === 'toggleMaximize') this.refreshMaximized()
    } catch (error) {
      loggers.ui.error('Could not change the window state:', error)
    }
  }

  private handleOutsidePointer = (event: PointerEvent): void => {
    if (!event.composedPath().includes(this)) this.dismiss()
  }

  private handleMenuShortcut = (event: KeyboardEvent): void => {
    if (event.key !== 'F10' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || isOverlayOpen()) return
    event.preventDefault()
    void this.showMenu(this.activeTrigger)
  }

  private get triggers(): HTMLButtonElement[] {
    return [...this.renderRoot.querySelectorAll<HTMLButtonElement>('.trigger')]
  }

  private get menuButtons(): HTMLButtonElement[] {
    return [...this.renderRoot.querySelectorAll<HTMLButtonElement>('.menu button')]
  }

  private dismiss = (): void => {
    if (this.openMenu === null) return
    this.openMenu = null
    removeOverlay(this)
  }

  private closeMenu(): void {
    this.dismiss()
    this.triggers[this.activeTrigger]?.focus()
  }

  private async showMenu(index: number, lastItem = false): Promise<void> {
    const trigger = this.triggers[index]
    if (!trigger) return
    this.activeTrigger = index
    if (!trigger.hasAttribute('aria-haspopup')) {
      this.closeMenu()
      return
    }
    this.openMenu = index
    pushOverlay(this)
    await this.updateComplete
    if (this.openMenu === index) this.menuButtons.at(lastItem ? -1 : 0)?.focus()
  }

  private handleFocusOut(event: FocusEvent): void {
    const menubar = event.currentTarget as HTMLElement
    if (event.relatedTarget instanceof Node && !menubar.contains(event.relatedTarget)) {
      this.dismiss()
    }
  }

  private handleMenuKeydown(event: KeyboardEvent): void {
    const target = event.target
    if (!(target instanceof HTMLButtonElement)) return
    const { key } = event
    const triggers = this.triggers
    if (key === 'Tab' && this.openMenu !== null) {
      this.closeMenu()
      return
    }
    if (key === 'Escape' && this.openMenu !== null) {
      if (!isTopOverlay(this)) return
      this.closeMenu()
    } else if (key === 'ArrowRight' || key === 'ArrowLeft') {
      const direction = key === 'ArrowRight' ? 1 : -1
      const next = (this.activeTrigger + direction + triggers.length) % triggers.length
      if (this.openMenu === null) {
        this.activeTrigger = next
        triggers[next]?.focus()
      } else {
        void this.showMenu(next)
      }
    } else if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
      const atEnd = key === 'End' || key === 'ArrowUp'
      if (target.classList.contains('trigger')) {
        if (key === 'Home' || key === 'End') {
          this.activeTrigger = atEnd ? triggers.length - 1 : 0
          triggers[this.activeTrigger]?.focus()
        } else {
          void this.showMenu(this.activeTrigger, atEnd)
        }
      } else {
        const items = this.menuButtons
        const index = items.indexOf(target)
        const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1 : (index + (atEnd ? -1 : 1) + items.length) % items.length
        items[next]?.focus()
      }
    } else {
      return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  private selectAction(action: string, enabled: boolean, restoreFocus = true): void {
    if (!enabled) return
    if (restoreFocus) this.closeMenu()
    else this.dismiss()
    this.dispatchEvent(
      new CustomEvent('app-menu-select', {
        detail: action,
        bubbles: true,
        composed: true,
      }),
    )
  }

  private openSettings = (): void => {
    this.dismiss()
    this.dispatchEvent(new CustomEvent('open-settings', { bubbles: true, composed: true }))
  }

  private panelTooltip(label: string, shortcutId?: string): string {
    const shortcut = shortcutId ? formatAccelerator(toAccelerator(keyboardService.getBinding(shortcutId))) : null
    return shortcut ? `${label} (${shortcut})` : label
  }

  private renderMenu(entries: MenuEntry[], index: number) {
    if (index !== this.openMenu) return nothing
    const updates = new Map(buildMenuUpdates(this.hasRepository).map(item => [item.id, item]))
    return html`
      <div class="menu" id="menu-${index}" role="menu" aria-labelledby="trigger-${index}">
        ${entries.map(entry => {
          if (!entry) return html`<hr role="separator" />`
          const [action, label] = entry
          const update = updates.get(action)
          const enabled = update?.enabled ?? false
          const shortcut = formatAccelerator(update?.accelerator)
          return html` <button type="button" role="menuitem" tabindex="-1" aria-disabled=${!enabled} @click=${() => this.selectAction(action, enabled)}><span>${label}</span>${shortcut ? html`<kbd>${shortcut}</kbd>` : nothing}</button> `
        })}
      </div>
    `
  }

  render() {
    const sizeLabel = this.maximized ? msg('Restore Down') : msg('Maximize')
    return html`
      <header>
        <div class="brand" data-tauri-drag-region="deep">
          <img src=${appIcon} width="20" height="20" alt="" draggable="false" />
          Gitduda
        </div>
        <div class="menubar" role="menubar" aria-label=${msg('Application Menu')} data-keyboard-nav @keydown=${this.handleMenuKeydown} @focusout=${this.handleFocusOut}>
          ${menuSections(this.openSettings).map((section, index) => {
            const hasMenu = 'entries' in section
            return html`
              <div class="menu-anchor" role="none">
                <button
                  class="trigger"
                  type="button"
                  role="menuitem"
                  id="trigger-${index}"
                  tabindex=${index === this.activeTrigger ? 0 : -1}
                  aria-haspopup=${hasMenu ? 'menu' : nothing}
                  aria-expanded=${hasMenu ? index === this.openMenu : nothing}
                  @focus=${() => {
                    this.activeTrigger = index
                  }}
                  @pointerenter=${() => {
                    if (hasMenu && this.openMenu !== null && this.openMenu !== index) void this.showMenu(index)
                  }}
                  @click=${() => {
                    if (!hasMenu) section.action()
                    else if (this.openMenu === index) this.closeMenu()
                    else void this.showMenu(index)
                  }}
                >
                  ${section.label}
                </button>
                ${hasMenu ? this.renderMenu(section.entries, index) : nothing}
              </div>
            `
          })}
        </div>
        <div class="drag-area" data-tauri-drag-region aria-hidden="true" @pointerdown=${this.dismiss}></div>
        ${
          this.hasRepository
            ? html`
                <div class="panel-toggles" role="group" aria-label=${msg('Repository panels')}>
                  <button
                    class="panel-toggle ${this.outputOpen ? 'active' : ''}"
                    type="button"
                    aria-pressed=${this.outputOpen}
                    title=${this.panelTooltip(msg('Toggle Output Panel'))}
                    @click=${() => this.selectAction('toggle-output-panel', true, false)}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <rect x="3" y="4" width="18" height="16" rx="2" />
                      <path d="M3 14h18" />
                      <path d="M7 8h6" />
                      <path d="M7 11h4" />
                    </svg>
                    <span>${msg('Output')}</span>
                  </button>
                  <button
                    class="panel-toggle ${this.terminalOpen ? 'active' : ''}"
                    type="button"
                    aria-pressed=${this.terminalOpen}
                    title=${this.panelTooltip(msg('Toggle Terminal'), 'toggle-terminal')}
                    @click=${() => this.selectAction('toggle-terminal', true, false)}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <polyline points="4 17 10 11 4 5" />
                      <line x1="12" y1="19" x2="20" y2="19" />
                    </svg>
                    <span>${msg('Terminal')}</span>
                  </button>
                </div>
              `
            : nothing
        }
        <div class="controls" role="group" aria-label=${msg('Window Controls')}>
          <button type="button" title=${msg('Minimize')} aria-label=${msg('Minimize')} @click=${() => this.changeWindow('minimize')}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">
              <path d="M2 8h12" />
            </svg>
          </button>
          <button type="button" title=${sizeLabel} aria-label=${sizeLabel} @click=${() => this.changeWindow('toggleMaximize')}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">
              ${
                this.maximized
                  ? svg`<path d="M6 6V2.5h7.5V10H10" /><rect
                        x="2.5"
                        y="6"
                        width="7.5"
                        height="7.5"
                      />`
                  : svg`<rect x="2.5" y="2.5" width="11" height="11" />`
              }
            </svg>
          </button>
          <button class="close" type="button" title=${msg('Close Window')} aria-label=${msg('Close Window')} @click=${() => this.changeWindow('close')}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" aria-hidden="true">
              <path d="m3 3 10 10M13 3 3 13" />
            </svg>
          </button>
        </div>
      </header>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-title-bar': GnTitleBar
  }
}
