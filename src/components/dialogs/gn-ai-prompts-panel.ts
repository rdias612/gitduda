import { localized, msg, str } from '@lit/localize'
import { css, html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import * as aiService from '../../services/ai.service.ts'
import type { AiPromptCategory, AiPromptInfo, AiPromptKey } from '../../services/ai.service.ts'
import { sharedStyles } from '../../styles/shared-styles.ts'

const PROMPT_CATEGORY_ORDER: readonly AiPromptCategory[] = ['commits_staging', 'review_pr_release', 'conflicts_diagnostics_explain']

@customElement('gn-ai-prompts-panel')
@localized()
export class GnAiPromptsPanel extends LitElement {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: block;
      }

      .prompts-root {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
      }

      .prompts-toolbar {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
        padding: var(--spacing-sm) var(--spacing-md);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
      }

      .prompts-toolbar-meta {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        flex: 1 1 200px;
      }

      .prompts-summary-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .prompts-summary-title {
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
      }

      .prompts-custom-count {
        display: inline-flex;
        align-items: center;
        padding: 1px 8px;
        border-radius: var(--radius-full);
        border: 1px solid var(--color-border);
        background: var(--color-bg-primary);
        color: var(--color-text-secondary);
        font-size: var(--font-size-xs);
        font-variant-numeric: tabular-nums;
      }

      .prompts-custom-count.has-custom {
        border-color: var(--color-primary);
        background: var(--color-primary-bg);
        color: var(--color-primary);
        font-weight: var(--font-weight-medium);
      }

      .prompts-summary-desc {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .prompts-toolbar-actions {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        flex-shrink: 0;
      }

      .search-bar {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        padding: 0 var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-primary);
      }

      .search-bar:focus-within {
        border-color: var(--color-primary);
      }

      .search-icon {
        width: 15px;
        height: 15px;
        color: var(--color-text-tertiary);
        flex-shrink: 0;
      }

      .search-input {
        flex: 1 1 auto;
        min-width: 0;
        padding: 8px 4px;
        border: none;
        background: transparent;
        color: var(--color-text-primary);
        font-family: inherit;
        font-size: var(--font-size-sm);
      }

      .search-input:focus {
        outline: none;
      }

      .search-clear-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 24px;
        padding: 0;
        border: none;
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--color-text-tertiary);
        cursor: pointer;
      }

      .search-clear-btn:hover {
        background: var(--color-bg-hover);
        color: var(--color-text-primary);
      }

      .prompt-category {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
      }

      .prompt-category-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        padding: 0 2px;
      }

      .prompt-category-title {
        margin: 0;
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-semibold);
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--color-text-secondary);
      }

      .prompt-category-count {
        font-size: var(--font-size-xs);
        color: var(--color-text-tertiary);
        font-variant-numeric: tabular-nums;
      }

      .ai-prompt-accordion {
        display: flex;
        flex-direction: column;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
        overflow: hidden;
      }

      .ai-prompt-card + .ai-prompt-card {
        border-top: 1px solid var(--color-border);
      }

      .ai-prompt-card-header {
        --gn-focus-ring-offset: -2px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        width: 100%;
        padding: 10px 14px;
        border: none;
        border-radius: 0;
        background: transparent;
        color: var(--color-text-primary);
        text-align: start;
        cursor: pointer;
        transition: background var(--transition-fast);
      }

      .ai-prompt-card-header:hover {
        background: var(--color-bg-hover);
      }

      .ai-prompt-card[data-open='true'] .ai-prompt-card-header {
        background: var(--color-bg-hover);
      }

      .ai-prompt-header-text {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        flex: 1 1 0;
      }

      .ai-prompt-title-row {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        flex-wrap: wrap;
      }

      .ai-prompt-name {
        font-size: 13px;
        font-weight: var(--font-weight-medium);
        color: var(--color-text-primary);
      }

      .ai-prompt-custom-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 6px;
        border: 1px solid var(--color-primary);
        border-radius: var(--radius-sm);
        background: var(--color-primary-bg);
        color: var(--color-primary);
        font-size: 10px;
        font-weight: var(--font-weight-semibold);
        flex-shrink: 0;
      }

      .ai-prompt-draft-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 6px;
        border: 1px solid var(--color-warning);
        border-radius: var(--radius-sm);
        background: var(--color-warning-bg);
        color: var(--color-warning);
        font-size: 10px;
        font-weight: var(--font-weight-semibold);
        flex-shrink: 0;
      }

      .ai-prompt-description {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .ai-accordion-chevron {
        width: 16px;
        height: 16px;
        color: var(--color-text-tertiary);
        flex-shrink: 0;
        transition: transform var(--transition-normal);
      }

      .ai-prompt-card[data-open='true'] .ai-accordion-chevron {
        transform: rotate(180deg);
      }

      .ai-accordion-content {
        display: grid;
        grid-template-rows: 0fr;
        transition: grid-template-rows 220ms cubic-bezier(0.22, 1, 0.36, 1);
      }

      .ai-prompt-card[data-open='true'] .ai-accordion-content {
        grid-template-rows: 1fr;
      }

      .ai-accordion-inner {
        overflow: hidden;
      }

      .ai-prompt-card-body {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
        padding: var(--spacing-md);
        border-top: 1px solid var(--color-border);
        background: var(--color-bg-primary);
      }

      .prompt-editor-meta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .prompt-key-label {
        font-family: var(--font-family-mono);
        color: var(--color-text-tertiary);
      }

      .ai-prompt-counter {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }

      .ai-prompt-card-body textarea {
        width: 100%;
        box-sizing: border-box;
        min-height: 120px;
        padding: var(--spacing-sm);
        font-family: var(--font-family-mono);
        font-size: var(--font-size-xs);
        line-height: 1.45;
        resize: vertical;
        background: var(--color-bg-secondary);
        color: var(--color-text-primary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
      }

      .protected-contract-box {
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: var(--spacing-xs) var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-secondary);
      }

      .protected-contract-note {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .protected-contract-details summary {
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        color: var(--color-primary);
        cursor: pointer;
        user-select: none;
      }

      .protected-contract-pre {
        margin: var(--spacing-xs) 0 0;
        padding: var(--spacing-xs) var(--spacing-sm);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-primary);
        color: var(--color-text-secondary);
        font-family: var(--font-family-mono);
        font-size: 11px;
        line-height: 1.4;
        white-space: pre-wrap;
        word-break: break-word;
        overflow-x: auto;
      }

      .ai-prompt-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .ai-prompt-feedback {
        font-size: var(--font-size-xs);
      }

      .ai-prompt-feedback.success {
        color: var(--color-success);
      }

      .ai-prompt-feedback.error {
        color: var(--color-error);
      }

      .ai-prompt-actions {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: var(--spacing-xs);
        margin-left: auto;
      }

      button {
        padding: 5px 12px;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-secondary);
        color: var(--color-text-primary);
        font-family: inherit;
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        cursor: pointer;
        transition:
          background var(--transition-fast),
          border-color var(--transition-fast);
      }

      button:hover:not(:disabled) {
        background: var(--color-bg-hover);
      }

      button:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      button.primary {
        border-color: var(--color-primary);
        background: var(--color-primary);
        color: var(--color-text-inverse);
      }

      button.primary:hover:not(:disabled) {
        filter: brightness(1.08);
      }

      button.danger {
        border-color: var(--color-error);
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      button.danger:hover:not(:disabled) {
        filter: brightness(0.96);
      }

      .prompts-state-box {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--spacing-sm);
        padding: var(--spacing-xl) var(--spacing-md);
        border: 1px dashed var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
        color: var(--color-text-secondary);
        font-size: var(--font-size-sm);
        text-align: center;
      }

      .prompts-state-box.error {
        border-style: solid;
        border-color: var(--color-error);
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      .global-feedback {
        padding: var(--spacing-xs) var(--spacing-sm);
        border-radius: var(--radius-sm);
        font-size: var(--font-size-xs);
      }

      .global-feedback.success {
        border: 1px solid var(--color-success);
        background: var(--color-success-bg);
        color: var(--color-success);
      }

      .global-feedback.error {
        border: 1px solid var(--color-error);
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      @media (forced-colors: active) {
        .ai-prompt-custom-badge,
        .ai-prompt-draft-badge,
        .prompts-custom-count {
          border-color: CanvasText;
        }

        .ai-prompt-card[data-open='true'] {
          outline: 1px solid Highlight;
        }
      }

      @container (max-width: 460px) {
        .ai-prompt-card-header {
          padding: 10px 12px;
        }

        .ai-prompt-footer {
          flex-direction: column;
          align-items: stretch;
        }

        .ai-prompt-actions {
          margin-left: 0;
          justify-content: stretch;
        }

        .ai-prompt-actions button {
          flex: 1 1 auto;
        }
      }
    `,
  ]

  @property({ type: Boolean }) active = false

  @state() private prompts: AiPromptInfo[] = []
  @state() private loading = false
  @state() private loaded = false
  @state() private loadError: string | null = null
  @state() private searchQuery = ''
  @state() private expandedKey: AiPromptKey | null = null
  @state() private drafts: Partial<Record<AiPromptKey, string>> = {}
  @state() private savingKey: AiPromptKey | null = null
  @state() private resettingKey: AiPromptKey | null = null
  @state() private resettingAll = false
  @state() private confirmResetAll = false
  @state() private itemFeedback: Partial<Record<AiPromptKey, { kind: 'success' | 'error'; message: string }>> = {}
  @state() private globalFeedback: { kind: 'success' | 'error'; message: string } | null = null

  private loadToken = 0

  connectedCallback(): void {
    super.connectedCallback()
    if (this.active && !this.loaded && !this.loading) {
      void this.loadPrompts()
    }
  }

  protected willUpdate(changedProperties: PropertyValues): void {
    if (changedProperties.has('active') && this.active && !this.loaded && !this.loading) {
      void this.loadPrompts()
    }
  }

  private async loadPrompts(): Promise<void> {
    const token = ++this.loadToken
    this.loading = true
    this.loadError = null

    try {
      const res = await aiService.getAiPrompts()
      if (token !== this.loadToken || !this.isConnected) return

      if (res.success && Array.isArray(res.data)) {
        this.prompts = res.data
        this.loaded = true
      } else {
        this.loadError = res.error?.message ?? msg('Failed to load AI prompts')
      }
    } catch (error) {
      if (token !== this.loadToken || !this.isConnected) return
      this.loadError = error instanceof Error ? error.message : msg('Failed to load AI prompts')
    } finally {
      if (token === this.loadToken) {
        this.loading = false
      }
    }
  }

  private getCategoryLabel(category: AiPromptCategory): string {
    switch (category) {
      case 'commits_staging':
        return msg('Commits & Staging')
      case 'review_pr_release':
        return msg('Review, PR & Release')
      case 'conflicts_diagnostics_explain':
        return msg('Conflicts, Diagnostics & Explain')
    }
  }

  private getPromptLabel(prompt: AiPromptInfo): string {
    switch (prompt.key) {
      case 'commit_message':
        return msg('Commit message')
      case 'stash_message':
        return msg('Stash message')
      case 'branch_name':
        return msg('Branch name')
      case 'commit_split':
        return msg('Commit split')
      case 'recompose':
        return msg('Commit composer')
      case 'hunk_split':
        return msg('Hunk split')
      case 'fixup_target':
        return msg('Fixup target')
      case 'vibe_check':
        return msg('Pre-commit check')
      case 'branch_review':
        return msg('Branch / PR review')
      case 'comment_resolution':
        return msg('Review comment patch')
      case 'pr_description':
        return msg('PR description')
      case 'changelog':
        return msg('Changelog')
      case 'conflict_resolution':
        return msg('Conflict resolution')
      case 'conflict_explain':
        return msg('Conflict explanation')
      case 'ci_failure_explain':
        return msg('CI failure diagnosis')
      case 'reflog_match':
        return msg('Reflog match')
      case 'explain':
        return msg('Explain git target')
      case 'mcp_explain_commit':
        return msg('MCP explain commit')
      default:
        return prompt.label
    }
  }

  private getPromptDescription(prompt: AiPromptInfo): string {
    switch (prompt.key) {
      case 'commit_message':
        return msg('Instructions for generating commit messages from staged diffs.')
      case 'stash_message':
        return msg('Instructions for summarizing working tree changes into a stash label.')
      case 'branch_name':
        return msg('Guidelines for suggesting conventional branch names from changes.')
      case 'commit_split':
        return msg('Criteria for detecting tangled staged diffs that should be split.')
      case 'recompose':
        return msg('Guidance for regrouping changes into an ordered series of commits.')
      case 'hunk_split':
        return msg('Rules for clustering diff hunks into atomic commits.')
      case 'fixup_target':
        return msg('Instructions for matching uncommitted changes to a fixup commit.')
      case 'vibe_check':
        return msg('Checks performed on staged diffs before committing.')
      case 'branch_review':
        return msg('Code review focus for branch and working tree diffs.')
      case 'comment_resolution':
        return msg('Guidelines for turning review comments into suggested patches.')
      case 'pr_description':
        return msg('Structure and tone rules for generating PR titles and bodies.')
      case 'changelog':
        return msg('Formatting and tone rules for generating Markdown release notes.')
      case 'conflict_resolution':
        return msg('Guidance for merging conflicting ours/theirs code sections.')
      case 'conflict_explain':
        return msg('Style rules for explaining why a merge conflict occurred.')
      case 'ci_failure_explain':
        return msg('Instructions for diagnosing failing CI checks and suggesting fixes.')
      case 'reflog_match':
        return msg('Rules for mapping natural language recovery queries to reflog entries.')
      case 'explain':
        return msg('Guidance for explaining commits, branches, stashes, and diffs (JSON and streaming Markdown).')
      case 'mcp_explain_commit':
        return msg('Instructions used by the built-in MCP commit explanation tool.')
      default:
        return prompt.description
    }
  }

  private getDraft(prompt: AiPromptInfo): string {
    return this.drafts[prompt.key] ?? prompt.prompt
  }

  private hasUnsavedChanges(prompt: AiPromptInfo): boolean {
    const draft = this.drafts[prompt.key]
    return draft !== undefined && draft !== prompt.prompt
  }

  private getCustomCount(): number {
    return this.prompts.filter(prompt => prompt.isCustom).length
  }

  private getFilteredPrompts(): AiPromptInfo[] {
    const query = this.searchQuery.trim().toLowerCase()
    if (!query) return this.prompts

    return this.prompts.filter(prompt => {
      const haystacks = [this.getPromptLabel(prompt), this.getPromptDescription(prompt), this.getCategoryLabel(prompt.category), prompt.label, prompt.description, prompt.key, prompt.category]
      return haystacks.some(value => value.toLowerCase().includes(query))
    })
  }

  private togglePrompt(key: AiPromptKey): void {
    this.expandedKey = this.expandedKey === key ? null : key
  }

  private handleDraftInput(key: AiPromptKey, value: string): void {
    this.drafts = { ...this.drafts, [key]: value }
    if (this.itemFeedback[key]) {
      const next = { ...this.itemFeedback }
      delete next[key]
      this.itemFeedback = next
    }
  }

  private clearSearch(): void {
    this.searchQuery = ''
  }

  private async handleSavePrompt(prompt: AiPromptInfo): Promise<void> {
    if (this.savingKey || this.resettingKey || this.resettingAll) return

    const draft = this.getDraft(prompt)
    const trimmed = draft.trim()
    const isDefault = trimmed === '' || trimmed === prompt.defaultPrompt.trim()

    this.savingKey = prompt.key
    this.globalFeedback = null
    const clearedFeedback = { ...this.itemFeedback }
    delete clearedFeedback[prompt.key]
    this.itemFeedback = clearedFeedback

    try {
      const res = await aiService.setAiPrompt(prompt.key, isDefault ? null : trimmed)
      if (!this.isConnected) return

      if (res.success) {
        const nextPromptText = isDefault ? prompt.defaultPrompt : trimmed
        this.prompts = this.prompts.map(item => (item.key === prompt.key ? { ...item, prompt: nextPromptText, isCustom: !isDefault } : item))
        const nextDrafts = { ...this.drafts }
        delete nextDrafts[prompt.key]
        this.drafts = nextDrafts
        this.itemFeedback = { ...this.itemFeedback, [prompt.key]: { kind: 'success', message: msg('Saved') } }
        window.dispatchEvent(new CustomEvent('ai-settings-changed'))
      } else {
        this.itemFeedback = {
          ...this.itemFeedback,
          [prompt.key]: { kind: 'error', message: res.error?.message ?? msg('Failed to save prompt') },
        }
      }
    } catch (error) {
      if (!this.isConnected) return
      this.itemFeedback = {
        ...this.itemFeedback,
        [prompt.key]: { kind: 'error', message: error instanceof Error ? error.message : msg('Failed to save prompt') },
      }
    } finally {
      this.savingKey = null
    }
  }

  private async handleResetPrompt(prompt: AiPromptInfo): Promise<void> {
    if (this.savingKey || this.resettingKey || this.resettingAll) return

    this.resettingKey = prompt.key
    this.globalFeedback = null
    const clearedFeedback = { ...this.itemFeedback }
    delete clearedFeedback[prompt.key]
    this.itemFeedback = clearedFeedback

    try {
      const res = await aiService.setAiPrompt(prompt.key, null)
      if (!this.isConnected) return

      if (res.success) {
        this.prompts = this.prompts.map(item => (item.key === prompt.key ? { ...item, prompt: item.defaultPrompt, isCustom: false } : item))
        const nextDrafts = { ...this.drafts }
        delete nextDrafts[prompt.key]
        this.drafts = nextDrafts
        this.itemFeedback = { ...this.itemFeedback, [prompt.key]: { kind: 'success', message: msg('Reset to default') } }
        window.dispatchEvent(new CustomEvent('ai-settings-changed'))
      } else {
        this.itemFeedback = {
          ...this.itemFeedback,
          [prompt.key]: { kind: 'error', message: res.error?.message ?? msg('Failed to reset prompt') },
        }
      }
    } catch (error) {
      if (!this.isConnected) return
      this.itemFeedback = {
        ...this.itemFeedback,
        [prompt.key]: { kind: 'error', message: error instanceof Error ? error.message : msg('Failed to reset prompt') },
      }
    } finally {
      this.resettingKey = null
    }
  }

  private async handleConfirmResetAll(): Promise<void> {
    if (this.resettingAll || this.savingKey || this.resettingKey) return

    this.resettingAll = true
    this.globalFeedback = null

    try {
      const res = await aiService.resetAllAiPrompts()
      if (!this.isConnected) return

      if (res.success) {
        this.prompts = this.prompts.map(item => ({ ...item, prompt: item.defaultPrompt, isCustom: false }))
        this.drafts = {}
        this.itemFeedback = {}
        this.confirmResetAll = false
        this.globalFeedback = { kind: 'success', message: msg('All prompts reset to defaults.') }
        window.dispatchEvent(new CustomEvent('ai-settings-changed'))
      } else {
        this.confirmResetAll = false
        this.globalFeedback = { kind: 'error', message: res.error?.message ?? msg('Failed to reset prompts') }
      }
    } catch (error) {
      if (!this.isConnected) return
      this.confirmResetAll = false
      this.globalFeedback = { kind: 'error', message: error instanceof Error ? error.message : msg('Failed to reset prompts') }
    } finally {
      this.resettingAll = false
    }
  }

  private renderPromptCard(prompt: AiPromptInfo): TemplateResult {
    const isOpen = this.expandedKey === prompt.key
    const panelId = `ai-prompt-panel-${prompt.key}`
    const label = this.getPromptLabel(prompt)
    const description = this.getPromptDescription(prompt)
    const draft = this.getDraft(prompt)
    const isBusy = this.savingKey === prompt.key || this.resettingKey === prompt.key || this.resettingAll
    const resetDisabled = isBusy || (!prompt.isCustom && draft.trim() === prompt.defaultPrompt.trim())
    const feedback = this.itemFeedback[prompt.key]
    const dirty = this.hasUnsavedChanges(prompt)

    return html`
      <div class="ai-prompt-card" id=${`ai-prompt-card-${prompt.key}`} data-prompt-key=${prompt.key} data-open=${isOpen ? 'true' : 'false'}>
        <button type="button" class="ai-prompt-card-header" id=${`ai-prompt-header-${prompt.key}`} aria-expanded=${isOpen ? 'true' : 'false'} aria-controls=${panelId} @click=${() => this.togglePrompt(prompt.key)}>
          <div class="ai-prompt-header-text">
            <div class="ai-prompt-title-row">
              <span class="ai-prompt-name">${label}</span>
              ${prompt.isCustom ? html`<span class="ai-prompt-custom-badge">${msg('Custom')}</span>` : nothing}
              ${dirty ? html`<span class="ai-prompt-draft-badge">${msg('Unsaved')}</span>` : nothing}
            </div>
            <span class="ai-prompt-description">${description}</span>
          </div>
          <svg class="ai-accordion-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>

        <div class="ai-accordion-content" id=${panelId} ?inert=${!isOpen} aria-hidden=${isOpen ? 'false' : 'true'}>
          <div class="ai-accordion-inner">
            <div class="ai-prompt-card-body">
              <div class="prompt-editor-meta">
                <span class="prompt-key-label">${prompt.key}</span>
                <span class="ai-prompt-counter">${msg(str`${draft.length} chars`)}</span>
              </div>

              <textarea
                id=${`ai-prompt-input-${prompt.key}`}
                rows="6"
                aria-label=${label}
                .value=${draft}
                @input=${(e: Event) => this.handleDraftInput(prompt.key, (e.target as HTMLTextAreaElement).value)}
              ></textarea>

              ${
                prompt.protectedOutputContract !== null
                  ? html`
                      <div class="protected-contract-box">
                        <span class="protected-contract-note">${msg('Structured output format is enforced automatically by Gitduda.')}</span>
                        <details class="protected-contract-details">
                          <summary>${msg('View protected output contract')}</summary>
                          <pre class="protected-contract-pre"><code>${prompt.protectedOutputContract}</code></pre>
                        </details>
                      </div>
                    `
                  : nothing
              }

              <div class="ai-prompt-footer">
                ${
                  feedback
                    ? html`<span class="ai-prompt-feedback ${feedback.kind}" role=${feedback.kind === 'error' ? 'alert' : 'status'}>${feedback.message}</span>`
                    : nothing
                }
                <div class="ai-prompt-actions">
                  <button id=${`ai-prompt-reset-${prompt.key}`} type="button" ?disabled=${resetDisabled} @click=${() => void this.handleResetPrompt(prompt)}>${this.resettingKey === prompt.key ? msg('Resetting...') : msg('Reset to Default')}</button>
                  <button id=${`ai-prompt-save-${prompt.key}`} class="primary" type="button" ?disabled=${isBusy} @click=${() => void this.handleSavePrompt(prompt)}>${this.savingKey === prompt.key ? msg('Saving...') : msg('Save')}</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `
  }

  render(): TemplateResult {
    const customCount = this.getCustomCount()
    const filteredPrompts = this.getFilteredPrompts()
    const hasSearch = this.searchQuery.trim().length > 0

    return html`
      <div class="prompts-root">
        <div class="prompts-toolbar">
          <div class="prompts-toolbar-meta">
            <div class="prompts-summary-row">
              <span class="prompts-summary-title">${msg('Prompt Templates')}</span>
              <span class="prompts-custom-count ${customCount > 0 ? 'has-custom' : ''}" id="ai-prompts-custom-count">
                ${customCount === 1 ? msg('1 custom prompt') : msg(str`${customCount} custom prompts`)}
              </span>
            </div>
            <span class="prompts-summary-desc">${msg('Customize the system instructions used across Gitduda AI features. Protected output formats are appended automatically.')}</span>
          </div>

          <div class="prompts-toolbar-actions">
            ${
              this.confirmResetAll
                ? html`
                    <button id="ai-prompts-reset-all-cancel" type="button" ?disabled=${this.resettingAll} @click=${() => { this.confirmResetAll = false }}>${msg('Cancel')}</button>
                    <button id="ai-prompts-reset-all-confirm" class="danger" type="button" ?disabled=${this.resettingAll} @click=${() => void this.handleConfirmResetAll()}>${this.resettingAll ? msg('Resetting...') : msg('Confirm reset')}</button>
                  `
                : html`
                    <button
                      id="ai-prompts-reset-all"
                      type="button"
                      ?disabled=${customCount === 0 || this.loading || this.resettingAll || this.savingKey !== null || this.resettingKey !== null}
                      @click=${() => {
                        this.globalFeedback = null
                        this.confirmResetAll = true
                      }}
                    >
                      ${msg('Reset all')}
                    </button>
                  `
            }
          </div>
        </div>

        ${
          this.globalFeedback
            ? html`<div class="global-feedback ${this.globalFeedback.kind}" role=${this.globalFeedback.kind === 'error' ? 'alert' : 'status'}>${this.globalFeedback.message}</div>`
            : nothing
        }

        <div class="search-bar">
          <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            id="ai-prompts-search"
            class="search-input"
            type="search"
            aria-label=${msg('Search prompts')}
            placeholder=${msg('Search prompts by name, description, key, or category...')}
            .value=${this.searchQuery}
            @input=${(e: Event) => {
              this.searchQuery = (e.target as HTMLInputElement).value
            }}
          />
          ${
            hasSearch
              ? html`
                  <button type="button" class="search-clear-btn" id="ai-prompts-search-clear" aria-label=${msg('Clear search')} @click=${this.clearSearch}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M18 6 6 18M6 6l12 12" />
                    </svg>
                  </button>
                `
              : nothing
          }
        </div>

        ${
          this.loading && !this.loaded
            ? html`<div class="prompts-state-box" role="status">${msg('Loading prompts...')}</div>`
            : this.loadError && !this.loaded
              ? html`
                  <div class="prompts-state-box error" role="alert">
                    <span>${this.loadError}</span>
                    <button type="button" @click=${() => void this.loadPrompts()}>${msg('Retry')}</button>
                  </div>
                `
              : filteredPrompts.length === 0
                ? html`
                    <div class="prompts-state-box" id="ai-prompts-empty-state" role="status">
                      <span>${hasSearch ? msg(str`No prompts found for '${this.searchQuery.trim()}'`) : msg('No prompts available.')}</span>
                      ${hasSearch ? html`<button type="button" id="ai-prompts-clear-filter" @click=${this.clearSearch}>${msg('Clear filter')}</button>` : nothing}
                    </div>
                  `
                : PROMPT_CATEGORY_ORDER.map(category => {
                    const items = filteredPrompts.filter(item => item.category === category)
                    if (items.length === 0) return nothing
                    return html`
                      <section class="prompt-category" data-category=${category}>
                        <div class="prompt-category-header">
                          <h3 class="prompt-category-title">${this.getCategoryLabel(category)}</h3>
                          <span class="prompt-category-count">${items.length}</span>
                        </div>
                        <div class="ai-prompt-accordion">${items.map(prompt => this.renderPromptCard(prompt))}</div>
                      </section>
                    `
                  })
        }
      </div>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-ai-prompts-panel': GnAiPromptsPanel
  }
}
