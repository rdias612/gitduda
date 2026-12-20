import { css, html, LitElement, nothing } from 'lit'
import { customElement, property, query, state } from 'lit/decorators.js'
import { sharedStyles } from '../../styles/shared-styles.ts'

/**
 * Searchable branch combobox allowing selection from a list of options
 * or typing a free-form branch name.
 */
@customElement('gn-branch-combobox')
export class GnBranchCombobox extends LitElement {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: block;
        position: relative;
        width: 100%;
      }

      .combobox-wrapper {
        position: relative;
        display: flex;
        align-items: center;
      }

      .combobox-input {
        width: 100%;
        padding: var(--spacing-sm);
        padding-right: 32px;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
        font-family: inherit;
        box-sizing: border-box;
      }

      .combobox-input:focus {
        outline: none;
        border-color: var(--color-primary);
      }

      .combobox-input:disabled {
        opacity: 0.6;
        cursor: not-allowed;
      }

      .toggle-button {
        position: absolute;
        right: 4px;
        top: 50%;
        transform: translateY(-50%);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 24px;
        padding: 0;
        border: none;
        border-radius: var(--radius-sm, 4px);
        background: transparent;
        color: var(--color-text-secondary);
        cursor: pointer;
      }

      .toggle-button:hover:not(:disabled) {
        color: var(--color-text-primary);
      }

      .toggle-button:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      .chevron {
        transition: transform 0.15s ease;
      }

      .chevron.open {
        transform: rotate(180deg);
      }

      .dropdown {
        position: absolute;
        top: calc(100% + 4px);
        left: 0;
        right: 0;
        z-index: 20;
        max-height: 220px;
        overflow-y: auto;
        margin: 0;
        padding: 4px 0;
        list-style: none;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
        box-shadow: var(--shadow-md, 0 4px 12px rgba(0, 0, 0, 0.25));
      }

      .option {
        padding: 6px var(--spacing-sm);
        font-size: var(--font-size-sm);
        color: var(--color-text-primary);
        cursor: pointer;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .option:hover,
      .option.active {
        background: var(--color-bg-hover, rgba(255, 255, 255, 0.08));
      }

      .option.selected {
        color: var(--color-primary);
        font-weight: var(--font-weight-medium, 500);
      }

      .status-message {
        padding: var(--spacing-sm);
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
      }

      .status-message.error {
        color: var(--color-error, #e5534b);
      }
    `,
  ]

  @property({ type: String }) value = ''
  @property({ type: Array }) options: string[] = []
  @property({ type: String }) placeholder = ''
  @property({ type: Boolean }) loading = false
  @property({ type: Boolean }) disabled = false
  @property({ type: String }) ariaLabel = ''
  @property({ type: String }) error: string | null = null

  @state() private open = false
  @state() private query = ''
  @state() private activeIndex = -1
  @state() private isFiltering = false

  @query('input') private inputEl!: HTMLInputElement

  private readonly listboxId = 'gn-branch-combobox-listbox'

  private get filteredOptions(): string[] {
    if (!this.isFiltering) {
      return this.options
    }
    const q = this.query.trim().toLowerCase()
    if (!q) {
      return this.options
    }
    return this.options.filter((option) => option.toLowerCase().includes(q))
  }

  render() {
    const filtered = this.filteredOptions
    const inputValue = this.isFiltering ? this.query : this.value
    const activeOptionId =
      this.open && this.activeIndex >= 0 && this.activeIndex < filtered.length
        ? `gn-branch-option-${this.activeIndex}`
        : nothing

    return html`
      <div class="combobox-wrapper">
        <input
          type="text"
          class="combobox-input"
          role="combobox"
          aria-expanded=${this.open ? 'true' : 'false'}
          aria-autocomplete="list"
          aria-controls=${this.listboxId}
          aria-activedescendant=${activeOptionId}
          aria-label=${this.ariaLabel || nothing}
          placeholder=${this.placeholder || nothing}
          ?disabled=${this.disabled}
          .value=${inputValue}
          @focus=${this.handleFocus}
          @blur=${this.handleBlur}
          @input=${this.handleInput}
          @keydown=${this.handleKeydown}
        />
        <button
          type="button"
          class="toggle-button"
          tabindex="-1"
          aria-label="Toggle branch list"
          ?disabled=${this.disabled}
          @mousedown=${this.handleToggleMousedown}
          @click=${this.handleToggleClick}
        >
          <svg
            class="chevron ${this.open ? 'open' : ''}"
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M4 6l4 4 4-4"></path>
          </svg>
        </button>
      </div>
      ${this.open ? this.renderDropdown(filtered) : nothing}
    `
  }

  private renderDropdown(filtered: string[]) {
    if (this.loading) {
      return html`
        <div id=${this.listboxId} class="dropdown" role="listbox">
          <div class="status-message">Loading branches...</div>
        </div>
      `
    }

    if (this.error && this.options.length === 0) {
      return html`
        <div id=${this.listboxId} class="dropdown" role="listbox">
          <div class="status-message error">${this.error}</div>
        </div>
      `
    }

    if (filtered.length === 0) {
      return html`
        <div id=${this.listboxId} class="dropdown" role="listbox">
          <div class="status-message">No matching branches</div>
        </div>
      `
    }

    return html`
      <ul id=${this.listboxId} class="dropdown" role="listbox">
        ${filtered.map(
          (option, index) => html`
            <li
              id=${`gn-branch-option-${index}`}
              class="option ${index === this.activeIndex ? 'active' : ''} ${option === this.value ? 'selected' : ''}"
              role="option"
              aria-selected=${option === this.value ? 'true' : 'false'}
              @mousedown=${(e: MouseEvent) => this.handleOptionMousedown(e, option)}
            >
              ${option}
            </li>
          `,
        )}
      </ul>
    `
  }

  private handleFocus(): void {
    if (this.disabled) return
    this.open = true
    this.activeIndex = -1
  }

  private handleBlur(): void {
    this.closeDropdown()
  }

  private handleInput(e: InputEvent): void {
    if (this.disabled) return
    const nextValue = (e.target as HTMLInputElement).value
    this.isFiltering = true
    this.query = nextValue
    this.value = nextValue
    this.open = true
    this.activeIndex = -1
    this.emitValueChange(nextValue)
  }

  private handleKeydown(e: KeyboardEvent): void {
    if (this.disabled) return
    const filtered = this.filteredOptions

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!this.open) {
        this.open = true
        this.activeIndex = filtered.length > 0 ? 0 : -1
        return
      }
      if (filtered.length > 0) {
        this.activeIndex = this.activeIndex < filtered.length - 1 ? this.activeIndex + 1 : 0
      }
      return
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (!this.open) {
        this.open = true
        this.activeIndex = filtered.length > 0 ? filtered.length - 1 : -1
        return
      }
      if (filtered.length > 0) {
        this.activeIndex = this.activeIndex > 0 ? this.activeIndex - 1 : filtered.length - 1
      }
      return
    }

    if (e.key === 'Enter') {
      if (this.open && this.activeIndex >= 0 && this.activeIndex < filtered.length) {
        e.preventDefault()
        this.selectOption(filtered[this.activeIndex])
      }
      return
    }

    if (e.key === 'Escape') {
      if (this.open) {
        e.preventDefault()
        this.closeDropdown()
      }
    }
  }

  private handleToggleMousedown(e: MouseEvent): void {
    e.preventDefault()
  }

  private handleToggleClick(): void {
    if (this.disabled) return
    if (this.open) {
      this.closeDropdown()
    } else {
      this.open = true
      this.activeIndex = -1
      this.inputEl?.focus()
    }
  }

  private handleOptionMousedown(e: MouseEvent, option: string): void {
    e.preventDefault()
    this.selectOption(option)
  }

  private selectOption(option: string): void {
    this.value = option
    this.closeDropdown()
    this.emitValueChange(option)
  }

  private closeDropdown(): void {
    this.open = false
    this.isFiltering = false
    this.query = ''
    this.activeIndex = -1
  }

  private emitValueChange(value: string): void {
    this.dispatchEvent(
      new CustomEvent('value-change', {
        detail: { value },
        bubbles: true,
        composed: true,
      }),
    )
  }

  focus(options?: FocusOptions): void {
    this.inputEl?.focus(options)
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-branch-combobox': GnBranchCombobox
  }
}
