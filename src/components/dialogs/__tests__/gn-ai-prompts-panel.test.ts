/**
 * AI Prompts Panel Tests
 *
 * Verifies lazy loading, grouping of all 18 prompts across the 3 categories,
 * search/filtering, empty state clearing, editing/saving, draft preservation on
 * search and error, individual/global resets, and protected output contract UI.
 */

import { expect, fixture, html, waitUntil } from '@open-wc/testing'
import type { AiPromptInfo } from '../../../services/ai.service.ts'
// Import AFTER setting up the mock
import '../gn-ai-prompts-panel.ts'
import type { GnAiPromptsPanel } from '../gn-ai-prompts-panel.ts'

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let promptsPayload: AiPromptInfo[] = []
let setPromptError: string | null = null
let resetAllError: string | null = null
let invokedCalls: Array<{ command: string; args?: unknown }> = []

const mockInvoke: MockInvoke = async (command: string, args?: unknown) => {
  invokedCalls.push({ command, args })

  switch (command) {
    case 'get_ai_prompts':
      return promptsPayload
    case 'set_ai_prompt':
      if (setPromptError) {
        throw new Error(setPromptError)
      }
      return null
    case 'reset_all_ai_prompts':
      if (resetAllError) {
        throw new Error(resetAllError)
      }
      return null
    default:
      return null
  }
}

;(globalThis as unknown as { __TAURI_INTERNALS__: { invoke: MockInvoke } }).__TAURI_INTERNALS__ = {
  invoke: mockInvoke,
}

function buildAllPrompts(): AiPromptInfo[] {
  return [
    // Commits & Staging (7)
    {
      key: 'commit_message',
      category: 'commits_staging',
      label: 'Commit message',
      description: 'Instructions for generating commit messages from staged diffs.',
      prompt: 'Default commit message instructions.',
      defaultPrompt: 'Default commit message instructions.',
      isCustom: false,
      protectedOutputContract: null,
    },
    {
      key: 'stash_message',
      category: 'commits_staging',
      label: 'Stash message',
      description: 'Instructions for summarizing working tree changes into a stash label.',
      prompt: 'Default stash message instructions.',
      defaultPrompt: 'Default stash message instructions.',
      isCustom: false,
      protectedOutputContract: null,
    },
    {
      key: 'branch_name',
      category: 'commits_staging',
      label: 'Branch name',
      description: 'Guidelines for suggesting conventional branch names from changes.',
      prompt: 'Default branch name instructions.',
      defaultPrompt: 'Default branch name instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY JSON: {"name":"feat/example"}',
    },
    {
      key: 'commit_split',
      category: 'commits_staging',
      label: 'Commit split',
      description: 'Criteria for detecting tangled staged diffs that should be split.',
      prompt: 'Default commit split instructions.',
      defaultPrompt: 'Default commit split instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY JSON: {"shouldSplit":true}',
    },
    {
      key: 'recompose',
      category: 'commits_staging',
      label: 'Commit composer',
      description: 'Guidance for regrouping changes into an ordered series of commits.',
      prompt: 'Default recompose instructions.',
      defaultPrompt: 'Default recompose instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY JSON: {"groups":[]}',
    },
    {
      key: 'hunk_split',
      category: 'commits_staging',
      label: 'Hunk split',
      description: 'Rules for clustering diff hunks into atomic commits.',
      prompt: 'Default hunk split instructions.',
      defaultPrompt: 'Default hunk split instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY a JSON array of hunk groups.',
    },
    {
      key: 'fixup_target',
      category: 'commits_staging',
      label: 'Fixup target',
      description: 'Instructions for matching uncommitted changes to a fixup commit.',
      prompt: 'Default fixup target instructions.',
      defaultPrompt: 'Default fixup target instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY JSON with commitOid matches.',
    },
    // Review, PR & Release (5)
    {
      key: 'vibe_check',
      category: 'review_pr_release',
      label: 'Pre-commit check',
      description: 'Checks performed on staged diffs before committing.',
      prompt: 'Default vibe check instructions.',
      defaultPrompt: 'Default vibe check instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY JSON with findings array.',
    },
    {
      key: 'branch_review',
      category: 'review_pr_release',
      label: 'Branch / PR review',
      description: 'Code review focus for branch and working tree diffs.',
      prompt: 'Default branch review instructions.',
      defaultPrompt: 'Default branch review instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY JSON review summary.',
    },
    {
      key: 'comment_resolution',
      category: 'review_pr_release',
      label: 'Review comment patch',
      description: 'Guidelines for turning review comments into suggested patches.',
      prompt: 'Default comment resolution instructions.',
      defaultPrompt: 'Default comment resolution instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY JSON patch suggestion.',
    },
    {
      key: 'pr_description',
      category: 'review_pr_release',
      label: 'PR description',
      description: 'Structure and tone rules for generating PR titles and bodies.',
      prompt: 'Default PR description instructions.',
      defaultPrompt: 'Default PR description instructions.',
      isCustom: false,
      protectedOutputContract: 'Use exact placeholder {title}.',
    },
    {
      key: 'changelog',
      category: 'review_pr_release',
      label: 'Changelog',
      description: 'Formatting and tone rules for generating Markdown release notes.',
      prompt: 'Default changelog instructions.',
      defaultPrompt: 'Default changelog instructions.',
      isCustom: false,
      protectedOutputContract: null,
    },
    // Conflicts, Diagnostics & Explain (6)
    {
      key: 'conflict_resolution',
      category: 'conflicts_diagnostics_explain',
      label: 'Conflict resolution',
      description: 'Guidance for merging conflicting ours/theirs code sections.',
      prompt: 'Default conflict resolution instructions.',
      defaultPrompt: 'Default conflict resolution instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY JSON merged content.',
    },
    {
      key: 'conflict_explain',
      category: 'conflicts_diagnostics_explain',
      label: 'Conflict explanation',
      description: 'Style rules for explaining why a merge conflict occurred.',
      prompt: 'Default conflict explain instructions.',
      defaultPrompt: 'Default conflict explain instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY JSON conflict explanation.',
    },
    {
      key: 'ci_failure_explain',
      category: 'conflicts_diagnostics_explain',
      label: 'CI failure diagnosis',
      description: 'Instructions for diagnosing failing CI checks and suggesting fixes.',
      prompt: 'Default CI failure instructions.',
      defaultPrompt: 'Default CI failure instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY JSON failure diagnosis.',
    },
    {
      key: 'reflog_match',
      category: 'conflicts_diagnostics_explain',
      label: 'Reflog match',
      description: 'Rules for mapping natural language recovery queries to reflog entries.',
      prompt: 'Default reflog match instructions.',
      defaultPrompt: 'Default reflog match instructions.',
      isCustom: false,
      protectedOutputContract: 'Include placeholder {query} and return JSON.',
    },
    {
      key: 'explain',
      category: 'conflicts_diagnostics_explain',
      label: 'Explain git target',
      description: 'Guidance for explaining commits, branches, stashes, and diffs (JSON and streaming Markdown).',
      prompt: 'Default explain instructions.',
      defaultPrompt: 'Default explain instructions.',
      isCustom: false,
      protectedOutputContract: 'Return ONLY JSON explanation object.',
    },
    {
      key: 'mcp_explain_commit',
      category: 'conflicts_diagnostics_explain',
      label: 'MCP explain commit',
      description: 'Instructions used by the built-in MCP commit explanation tool.',
      prompt: 'Default MCP explain commit instructions.',
      defaultPrompt: 'Default MCP explain commit instructions.',
      isCustom: false,
      protectedOutputContract: null,
    },
  ]
}

async function openActivePanel(): Promise<GnAiPromptsPanel> {
  const el = await fixture<GnAiPromptsPanel>(html`<gn-ai-prompts-panel .active=${true}></gn-ai-prompts-panel>`)
  await waitUntil(() => el.shadowRoot?.querySelectorAll('.ai-prompt-card').length === promptsPayload.length, 'prompts did not finish loading')
  await el.updateComplete
  return el
}

describe('gn-ai-prompts-panel', () => {
  beforeEach(() => {
    promptsPayload = buildAllPrompts()
    setPromptError = null
    resetAllError = null
    invokedCalls = []
  })

  it('loads prompts lazily only after active becomes true', async () => {
    const el = await fixture<GnAiPromptsPanel>(html`<gn-ai-prompts-panel .active=${false}></gn-ai-prompts-panel>`)
    await el.updateComplete

    expect(invokedCalls.filter(c => c.command === 'get_ai_prompts')).to.have.length(0)
    expect(el.shadowRoot!.querySelectorAll('.ai-prompt-card')).to.have.length(0)

    el.active = true
    await waitUntil(() => el.shadowRoot?.querySelectorAll('.ai-prompt-card').length === 18, 'prompts did not load after activation')
    expect(invokedCalls.filter(c => c.command === 'get_ai_prompts')).to.have.length(1)

    // Toggling active off and back on does not re-fetch.
    el.active = false
    await el.updateComplete
    el.active = true
    await el.updateComplete
    expect(invokedCalls.filter(c => c.command === 'get_ai_prompts')).to.have.length(1)
  })

  it('renders all 18 prompts grouped into the 3 categories', async () => {
    const el = await openActivePanel()

    const categories = Array.from(el.shadowRoot!.querySelectorAll<HTMLElement>('.prompt-category'))
    expect(categories.map(c => c.dataset.category)).to.deep.equal(['commits_staging', 'review_pr_release', 'conflicts_diagnostics_explain'])
    expect(categories[0].querySelectorAll('.ai-prompt-card')).to.have.length(7)
    expect(categories[1].querySelectorAll('.ai-prompt-card')).to.have.length(5)
    expect(categories[2].querySelectorAll('.ai-prompt-card')).to.have.length(6)
    expect(el.shadowRoot!.querySelectorAll('.ai-prompt-card')).to.have.length(18)
  })

  it('filters prompts by name, description, key, and category and supports clearing empty state', async () => {
    const el = await openActivePanel()
    const searchInput = el.shadowRoot!.querySelector<HTMLInputElement>('#ai-prompts-search')!

    const setSearch = async (query: string) => {
      searchInput.value = query
      searchInput.dispatchEvent(new Event('input'))
      await el.updateComplete
    }

    // By name
    await setSearch('Changelog')
    expect(Array.from(el.shadowRoot!.querySelectorAll<HTMLElement>('.ai-prompt-card')).map(c => c.dataset.promptKey)).to.deep.equal(['changelog'])

    // By description
    await setSearch('recovery queries')
    expect(Array.from(el.shadowRoot!.querySelectorAll<HTMLElement>('.ai-prompt-card')).map(c => c.dataset.promptKey)).to.deep.equal(['reflog_match'])

    // By key
    await setSearch('mcp_explain_commit')
    expect(Array.from(el.shadowRoot!.querySelectorAll<HTMLElement>('.ai-prompt-card')).map(c => c.dataset.promptKey)).to.deep.equal(['mcp_explain_commit'])

    // By category
    await setSearch('review_pr_release')
    expect(el.shadowRoot!.querySelectorAll('.ai-prompt-card')).to.have.length(5)

    // Empty state + Clear filter button
    await setSearch('definitely-no-match-xyz')
    expect(el.shadowRoot!.querySelector('#ai-prompts-empty-state')).to.exist
    expect(el.shadowRoot!.querySelectorAll('.ai-prompt-card')).to.have.length(0)

    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-clear-filter')!.click()
    await el.updateComplete
    expect(searchInput.value).to.equal('')
    expect(el.shadowRoot!.querySelectorAll('.ai-prompt-card')).to.have.length(18)
  })

  it('edits and saves a prompt and updates the Custom badge and counter', async () => {
    const el = await openActivePanel()

    expect(el.shadowRoot!.querySelector('#ai-prompts-custom-count')?.textContent?.trim()).to.equal('0 custom prompts')
    expect(el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all')!.disabled).to.be.true

    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompt-header-branch_name')!.click()
    await el.updateComplete

    const textarea = el.shadowRoot!.querySelector<HTMLTextAreaElement>('#ai-prompt-input-branch_name')!
    textarea.value = 'Use team prefixes like feature/ or bugfix/.'
    textarea.dispatchEvent(new Event('input'))
    await el.updateComplete

    expect(el.shadowRoot!.querySelector('#ai-prompt-card-branch_name .ai-prompt-draft-badge')).to.exist

    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompt-save-branch_name')!.click()
    await waitUntil(() => el.shadowRoot?.querySelector('#ai-prompt-card-branch_name .ai-prompt-custom-badge') !== null, 'Custom badge did not appear after save')
    await el.updateComplete

    expect(invokedCalls.find(c => c.command === 'set_ai_prompt')?.args).to.deep.equal({
      key: 'branch_name',
      prompt: 'Use team prefixes like feature/ or bugfix/.',
    })
    expect(el.shadowRoot!.querySelector('#ai-prompt-card-branch_name .ai-prompt-draft-badge')).to.be.null
    expect(el.shadowRoot!.querySelector('#ai-prompts-custom-count')?.textContent?.trim()).to.equal('1 custom prompt')
    expect(el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all')!.disabled).to.be.false
  })

  it('preserves unsaved drafts when searching/clearing filter and when set_ai_prompt fails', async () => {
    const el = await openActivePanel()

    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompt-header-commit_message')!.click()
    await el.updateComplete

    const textarea = el.shadowRoot!.querySelector<HTMLTextAreaElement>('#ai-prompt-input-commit_message')!
    textarea.value = 'Draft instructions kept across filter.'
    textarea.dispatchEvent(new Event('input'))
    await el.updateComplete

    // Filter hides commit_message, then clearing brings it back with draft intact.
    const searchInput = el.shadowRoot!.querySelector<HTMLInputElement>('#ai-prompts-search')!
    searchInput.value = 'changelog'
    searchInput.dispatchEvent(new Event('input'))
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('#ai-prompt-card-commit_message')).to.be.null

    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-search-clear')!.click()
    await el.updateComplete
    expect(el.shadowRoot!.querySelector<HTMLTextAreaElement>('#ai-prompt-input-commit_message')!.value).to.equal('Draft instructions kept across filter.')

    // Failing save displays error and keeps the draft.
    setPromptError = 'Disk write failed'
    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompt-save-commit_message')!.click()
    await waitUntil(() => el.shadowRoot?.querySelector('#ai-prompt-card-commit_message .ai-prompt-feedback.error') !== null, 'error feedback did not appear')
    await el.updateComplete

    expect(el.shadowRoot!.querySelector('#ai-prompt-card-commit_message .ai-prompt-feedback.error')?.textContent).to.include('Disk write failed')
    expect(el.shadowRoot!.querySelector<HTMLTextAreaElement>('#ai-prompt-input-commit_message')!.value).to.equal('Draft instructions kept across filter.')
    expect(el.shadowRoot!.querySelector('#ai-prompt-card-commit_message .ai-prompt-custom-badge')).to.be.null
  })

  it('resets a single prompt and supports two-click confirmation for Reset all', async () => {
    promptsPayload = buildAllPrompts().map(item => (item.key === 'commit_message' || item.key === 'pr_description' ? { ...item, prompt: `Custom ${item.key}`, isCustom: true } : item))
    const el = await openActivePanel()

    expect(el.shadowRoot!.querySelector('#ai-prompts-custom-count')?.textContent?.trim()).to.equal('2 custom prompts')
    const resetAllBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all')!
    expect(resetAllBtn.disabled).to.be.false

    // Individual reset on commit_message
    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompt-header-commit_message')!.click()
    await el.updateComplete
    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompt-reset-commit_message')!.click()

    await waitUntil(() => el.shadowRoot?.querySelector('#ai-prompts-custom-count')?.textContent?.trim() === '1 custom prompt', 'custom count did not drop to 1 after individual reset')
    expect(invokedCalls.find(c => c.command === 'set_ai_prompt')?.args).to.deep.equal({
      key: 'commit_message',
      prompt: null,
    })
    expect(el.shadowRoot!.querySelector('#ai-prompt-card-commit_message .ai-prompt-custom-badge')).to.be.null
    expect(el.shadowRoot!.querySelector<HTMLTextAreaElement>('#ai-prompt-input-commit_message')!.value).to.equal('Default commit message instructions.')

    // Two-click Reset all confirmation
    invokedCalls = []
    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all')!.click()
    await el.updateComplete
    expect(invokedCalls.filter(c => c.command === 'reset_all_ai_prompts')).to.have.length(0)

    const cancelBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all-cancel')
    const confirmBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all-confirm')
    expect(cancelBtn).to.exist
    expect(confirmBtn).to.exist

    cancelBtn!.click()
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('#ai-prompts-reset-all')).to.exist
    expect(invokedCalls.filter(c => c.command === 'reset_all_ai_prompts')).to.have.length(0)

    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all')!.click()
    await el.updateComplete
    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all-confirm')!.click()

    await waitUntil(() => el.shadowRoot?.querySelector('#ai-prompts-custom-count')?.textContent?.trim() === '0 custom prompts', 'custom count did not drop to 0 after Reset all')
    expect(invokedCalls.filter(c => c.command === 'reset_all_ai_prompts')).to.have.length(1)
    expect(el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all')!.disabled).to.be.true
    expect(el.shadowRoot!.querySelectorAll('.ai-prompt-custom-badge')).to.have.length(0)
  })

  it('displays global error feedback and preserves custom prompts when reset_all_ai_prompts fails', async () => {
    promptsPayload = buildAllPrompts().map(item => (item.key === 'commit_message' ? { ...item, prompt: 'Custom commit prompt', isCustom: true } : item))
    resetAllError = 'Failed to clear prompts config'
    const el = await openActivePanel()

    expect(el.shadowRoot!.querySelector('#ai-prompts-custom-count')?.textContent?.trim()).to.equal('1 custom prompt')

    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all')!.click()
    await el.updateComplete
    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all-confirm')!.click()

    await waitUntil(() => el.shadowRoot?.querySelector('.global-feedback.error') !== null, 'global error feedback did not appear')
    await el.updateComplete

    expect(el.shadowRoot!.querySelector('.global-feedback.error')?.textContent).to.include('Failed to clear prompts config')
    expect(el.shadowRoot!.querySelector('#ai-prompts-custom-count')?.textContent?.trim()).to.equal('1 custom prompt')
    expect(el.shadowRoot!.querySelector('#ai-prompt-card-commit_message .ai-prompt-custom-badge')).to.exist
    expect(el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-reset-all')!.disabled).to.be.false
  })

  it('shows read-only protected output contract details only for the 14 structured prompts', async () => {
    const el = await openActivePanel()

    const freeKeys = new Set(['commit_message', 'stash_message', 'changelog', 'mcp_explain_commit'])
    let structuredCount = 0
    let freeCount = 0

    for (const prompt of promptsPayload) {
      const card = el.shadowRoot!.querySelector<HTMLElement>(`#ai-prompt-card-${prompt.key}`)!
      const details = card.querySelector<HTMLDetailsElement>('.protected-contract-details')

      if (freeKeys.has(prompt.key)) {
        freeCount++
        expect(details, `expected no protected contract for ${prompt.key}`).to.be.null
      } else {
        structuredCount++
        expect(details, `expected protected contract for ${prompt.key}`).to.exist
        expect(details!.querySelector('pre code')?.textContent).to.equal(prompt.protectedOutputContract)
        expect(details!.querySelector('textarea')).to.be.null
      }
    }

    expect(structuredCount).to.equal(14)
    expect(freeCount).to.equal(4)
  })
})
