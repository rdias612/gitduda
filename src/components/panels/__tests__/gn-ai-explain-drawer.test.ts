/**
 * Unit tests for `<gn-ai-explain-drawer>` and AI Explain / Branch Naming integrations (#621, #622)
 */

import { expect, fixture, html } from '@open-wc/testing'
import type { AiExplanation, BranchNameSuggestion } from '../../../services/ai-explain.service.ts'
import { settingsStore } from '../../../stores/settings.store.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import '../gn-ai-explain-drawer.ts'
import type { GnAiExplainDrawer } from '../gn-ai-explain-drawer.ts'
import '../../dialogs/gn-create-branch-dialog.ts'
import type { GnCreateBranchDialog } from '../../dialogs/gn-create-branch-dialog.ts'

const invokeHistory: Array<{ command: string; args?: unknown }> = []
let shouldFailExplain = false
let activeProvider: string | null = 'ollama'
const mockExplanation: AiExplanation = {
  title: 'Validate OAuth PKCE state parameter',
  intent: 'Prevent cross-site request forgery during OAuth login callbacks.',
  summary: 'Compares the callback state token against the stored PKCE session before token exchange.',
  keyChanges: ['Added state token verification in OAuth callback handler', 'Returned HTTP 403 when state parameter is missing or mismatched'],
  risks: ['In-flight OAuth sessions started before upgrade will need to re-authenticate'],
  providerUsed: 'Ollama',
  isLocal: true,
}

const mockBranchSuggestion: BranchNameSuggestion = {
  name: 'feat/oauth-pkce-state-check',
  alternatives: ['fix/oauth-csrf-state', 'refactor/oauth-callback-guard'],
  rationale: 'Reflects the new OAuth PKCE state validation in the working tree.',
}

let cbId = 1
const callbacks = new Map<number, (event: { event: string; id: number; payload: unknown }) => void>()
const eventListeners = new Map<string, Set<number>>()

interface DeferredExplain {
  resolve: (value: AiExplanation) => void
  reject: (err: unknown) => void
}
let nextExplainDeferred: DeferredExplain | null = null
let deferNextExplain = false

function emitMockEvent(event: string, payload: unknown): void {
  const ids = eventListeners.get(event)
  if (!ids) return
  for (const id of ids) {
    const cb = callbacks.get(id)
    if (cb) {
      cb({ event, id, payload })
    }
  }
}

;(globalThis as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
  convertCallback: (callback: unknown, once: boolean) => {
    void once
    void callback
    return 0
  },
  unregisterListener: (event: string, eventId: number) => {
    eventListeners.get(event)?.delete(eventId)
    callbacks.delete(eventId)
  },
}

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: async (command: string, args?: unknown) => {
    invokeHistory.push({ command, args })
    if (command === 'plugin:notification|is_permission_granted') return false
    if (command === 'plugin:event|listen') {
      const { event, handler } = args as { event: string; handler: number }
      if (!eventListeners.has(event)) {
        eventListeners.set(event, new Set())
      }
      eventListeners.get(event)!.add(handler)
      return handler
    }
    if (command === 'plugin:event|unlisten') {
      const { event, eventId } = args as { event: string; eventId: number }
      eventListeners.get(event)?.delete(eventId)
      callbacks.delete(eventId)
      return null
    }
    if (command === 'cancel_operation') {
      return true
    }
    if (command === 'get_active_ai_provider') return activeProvider
    if (command === 'get_ai_providers') {
      return [
        {
          providerType: 'ollama',
          name: 'Ollama',
          available: true,
          probed: true,
          requiresApiKey: false,
          hasApiKey: false,
          endpoint: 'http://localhost:11434',
          models: ['llama3.2'],
          selectedModel: 'llama3.2',
        },
        {
          providerType: 'open_ai',
          name: 'OpenAI',
          available: true,
          probed: true,
          requiresApiKey: true,
          hasApiKey: true,
          endpoint: 'https://api.openai.com/v1',
          models: ['gpt-6-luna'],
          selectedModel: 'gpt-6-luna',
        },
      ]
    }
    if (command === 'explain_git_target_stream' || command === 'explain_git_target') {
      if (deferNextExplain) {
        deferNextExplain = false
        return new Promise<AiExplanation>((resolve, reject) => {
          nextExplainDeferred = { resolve, reject }
        })
      }
      if (shouldFailExplain) {
        throw { code: 'OPERATION_FAILED', message: 'Model inference failed' }
      }
      return mockExplanation
    }
    if (command === 'suggest_branch_name') {
      return mockBranchSuggestion
    }
    return null
  },
  transformCallback: (callback?: (event: { event: string; id: number; payload: unknown }) => void) => {
    const id = cbId++
    if (callback) {
      callbacks.set(id, callback)
    }
    return id
  },
}

let copiedText = ''
Object.defineProperty(navigator, 'clipboard', {
  value: {
    writeText: async (text: string) => {
      copiedText = text
    },
    readText: async () => copiedText,
  },
  configurable: true,
  writable: true,
})

describe('gn-ai-explain-drawer', () => {
  beforeEach(() => {
    invokeHistory.length = 0
    shouldFailExplain = false
    deferNextExplain = false
    nextExplainDeferred = null
    callbacks.clear()
    eventListeners.clear()
    activeProvider = 'ollama'
    copiedText = ''
    uiStore.setState({ toasts: [] })
    settingsStore.getState().resetToDefaults()
  })

  afterEach(() => {
    settingsStore.getState().resetToDefaults()
  })

  it('loads and renders a structured AI explanation when opened', async () => {
    const el = await fixture<GnAiExplainDrawer>(html` <gn-ai-explain-drawer .repositoryPath=${'/test/repo'} .targetType=${'commit'} .targetId=${'abc1234567890'} .open=${true}></gn-ai-explain-drawer> `)

    await el.updateComplete
    // Allow async loadExplanation to settle
    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    const pill = el.shadowRoot!.querySelector('[data-testid="provider-pill"]')
    expect(pill).to.not.be.null
    expect(pill!.textContent).to.contain('Local · Ollama')

    const title = el.shadowRoot!.querySelector('[data-testid="explanation-title"]')
    expect(title!.textContent).to.equal('Validate OAuth PKCE state parameter')

    const intent = el.shadowRoot!.querySelector('[data-testid="explanation-intent"]')
    expect(intent!.textContent).to.contain('Prevent cross-site request forgery')

    const keyChanges = el.shadowRoot!.querySelectorAll('[data-testid="explanation-key-changes"] li')
    expect(keyChanges.length).to.equal(2)

    const risks = el.shadowRoot!.querySelectorAll('[data-testid="explanation-risks"] li')
    expect(risks.length).to.equal(1)
  })

  it('copies formatted Markdown to the clipboard', async () => {
    const el = await fixture<GnAiExplainDrawer>(html` <gn-ai-explain-drawer .repositoryPath=${'/test/repo'} .targetType=${'commit'} .targetId=${'abc1234567890'} .open=${true}></gn-ai-explain-drawer> `)

    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    const copyBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="copy-markdown-btn"]')
    expect(copyBtn).to.not.be.null
    copyBtn!.click()
    await new Promise(r => setTimeout(r, 10))

    expect(copiedText).to.contain('## Validate OAuth PKCE state parameter')
    expect(copiedText).to.contain('### Key Changes')
    expect(copiedText).to.contain('### Potential Risks')
  })

  it('shows error state and retries when Regenerate/Retry is clicked', async () => {
    shouldFailExplain = true

    const el = await fixture<GnAiExplainDrawer>(html` <gn-ai-explain-drawer .repositoryPath=${'/test/repo'} .targetType=${'commit'} .targetId=${'abc1234567890'} .open=${true}></gn-ai-explain-drawer> `)

    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    const errBox = el.shadowRoot!.querySelector('[data-testid="explain-error"]')
    expect(errBox).to.not.be.null
    expect(errBox!.textContent).to.contain('Model inference failed')

    shouldFailExplain = false
    const regenBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="regenerate-btn"]')
    regenBtn!.click()

    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    const body = el.shadowRoot!.querySelector('[data-testid="explanation-body"]')
    expect(body).to.not.be.null
  })

  it('blocks cloud AI provider explanations when offlineMode is enabled', async () => {
    activeProvider = 'open_ai'
    settingsStore.getState().setOfflineMode(true)

    const el = await fixture<GnAiExplainDrawer>(html` <gn-ai-explain-drawer .repositoryPath=${'/test/repo'} .targetType=${'commit'} .targetId=${'abc1234567890'} .open=${true}></gn-ai-explain-drawer> `)

    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    const errBox = el.shadowRoot!.querySelector('[data-testid="explain-error"]')
    expect(errBox).to.not.be.null
    expect(errBox!.textContent).to.contain('Offline mode is enabled')
    expect(invokeHistory.some(c => c.command === 'explain_git_target_stream' || c.command === 'explain_git_target')).to.be.false
  })

  it('streams Markdown tokens incrementally by operationId including filePath', async () => {
    deferNextExplain = true

    const el = await fixture<GnAiExplainDrawer>(
      html` <gn-ai-explain-drawer .repositoryPath=${'/test/repo'} .targetType=${'commit'} .targetId=${'abc1234567890'} .filePath=${'src/auth.ts'} .open=${true}></gn-ai-explain-drawer> `,
    )

    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    const streamCall = invokeHistory.find(c => c.command === 'explain_git_target_stream')
    expect(streamCall).to.not.be.undefined
    const streamArgs = streamCall!.args as { filePath?: string | null; operationId?: string | null }
    expect(streamArgs.filePath).to.equal('src/auth.ts')
    expect(streamArgs.operationId).to.be.a('string').and.not.be.empty

    const opId = streamArgs.operationId!
    emitMockEvent('ai-explain-token', { targetId: 'abc1234567890', operationId: 'other-op', token: 'IGNORED', done: false })
    emitMockEvent('ai-explain-token', { targetId: 'abc1234567890', operationId: opId, token: '# Validate PKCE\n\n', done: false })
    emitMockEvent('ai-explain-token', { targetId: 'abc1234567890', operationId: opId, token: '## Intent\nPrevent CSRF.', done: false })
    await el.updateComplete

    const preview = el.shadowRoot!.querySelector('[data-testid="stream-preview"]')
    expect(preview).to.not.be.null
    expect(preview!.textContent).to.equal('# Validate PKCE\n\n## Intent\nPrevent CSRF.')

    nextExplainDeferred!.resolve(mockExplanation)
    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    expect(el.shadowRoot!.querySelector('[data-testid="explain-loading"]')).to.be.null
    expect(el.shadowRoot!.querySelector('[data-testid="explanation-title"]')!.textContent).to.equal('Validate OAuth PKCE state parameter')
  })

  it('stops generation on Stop click, preserves partial text with stopped notice, and recovers via Regenerate', async () => {
    deferNextExplain = true

    const el = await fixture<GnAiExplainDrawer>(html` <gn-ai-explain-drawer .repositoryPath=${'/test/repo'} .targetType=${'commit'} .targetId=${'abc1234567890'} .open=${true}></gn-ai-explain-drawer> `)

    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    const streamCall = invokeHistory.find(c => c.command === 'explain_git_target_stream')
    const opId = (streamCall!.args as { operationId: string }).operationId

    emitMockEvent('ai-explain-token', { targetId: 'abc1234567890', operationId: opId, token: '# Partial explanation\n\n## Intent\nIn progress...', done: false })
    await el.updateComplete

    const stopBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="stop-btn"]')
    expect(stopBtn).to.not.be.null
    stopBtn!.click()
    await el.updateComplete

    const cancelCall = invokeHistory.find(c => c.command === 'cancel_operation')
    expect(cancelCall).to.not.be.undefined
    expect((cancelCall!.args as { operationId: string }).operationId).to.equal(opId)

    // Late tokens after stop must be ignored
    emitMockEvent('ai-explain-token', { targetId: 'abc1234567890', operationId: opId, token: ' LATE TOKEN', done: false })
    nextExplainDeferred!.reject({ code: 'OPERATION_FAILED', message: 'Cancelled by user' })
    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    expect(el.shadowRoot!.querySelector('[data-testid="explain-loading"]')).to.be.null
    expect(el.shadowRoot!.querySelector('[data-testid="explain-error"]')).to.be.null

    const preview = el.shadowRoot!.querySelector('[data-testid="stream-preview"]')
    expect(preview).to.not.be.null
    expect(preview!.textContent).to.equal('# Partial explanation\n\n## Intent\nIn progress...')

    const stoppedBanner = el.shadowRoot!.querySelector('[data-testid="explain-stopped"]')
    expect(stoppedBanner).to.not.be.null
    expect(stoppedBanner!.textContent).to.contain('Generation stopped')

    const regenBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="stopped-regenerate-btn"]')
    expect(regenBtn).to.not.be.null
    regenBtn!.click()
    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    expect(el.shadowRoot!.querySelector('[data-testid="explain-stopped"]')).to.be.null
    expect(el.shadowRoot!.querySelector('[data-testid="explanation-body"]')).to.not.be.null
  })

  it('cancels active operation and discards late events when switching target or closing drawer', async () => {
    deferNextExplain = true

    const el = await fixture<GnAiExplainDrawer>(html` <gn-ai-explain-drawer .repositoryPath=${'/test/repo'} .targetType=${'commit'} .targetId=${'commit-aaa'} .open=${true}></gn-ai-explain-drawer> `)

    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    const firstCall = invokeHistory.find(c => c.command === 'explain_git_target_stream')
    const firstOpId = (firstCall!.args as { operationId: string }).operationId

    // Switch target while first request is still in-flight
    deferNextExplain = true
    el.targetId = 'commit-bbb'
    await el.updateComplete
    await new Promise(r => setTimeout(r, 10))
    await el.updateComplete

    const cancelCallsAfterSwitch = invokeHistory.filter(c => c.command === 'cancel_operation')
    expect(cancelCallsAfterSwitch.some(c => (c.args as { operationId: string }).operationId === firstOpId)).to.be.true

    const secondCall = invokeHistory.filter(c => c.command === 'explain_git_target_stream')[1]
    const secondOpId = (secondCall.args as { operationId: string }).operationId

    // Late token for first operation is discarded; token for second operation is rendered
    emitMockEvent('ai-explain-token', { targetId: 'commit-aaa', operationId: firstOpId, token: 'STALE', done: false })
    emitMockEvent('ai-explain-token', { targetId: 'commit-bbb', operationId: secondOpId, token: '# Second commit', done: false })
    await el.updateComplete

    const preview = el.shadowRoot!.querySelector('[data-testid="stream-preview"]')
    expect(preview).to.not.be.null
    expect(preview!.textContent).to.equal('# Second commit')

    // Closing drawer cancels the second operation
    const closeBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="close-explain-btn"]')
    closeBtn!.click()
    await el.updateComplete

    const cancelCallsAfterClose = invokeHistory.filter(c => c.command === 'cancel_operation')
    expect(cancelCallsAfterClose.some(c => (c.args as { operationId: string }).operationId === secondOpId)).to.be.true
  })

  it('populates branch name and alternatives via Suggest with AI in gn-create-branch-dialog', async () => {
    const dialog = await fixture<GnCreateBranchDialog>(html` <gn-create-branch-dialog .repositoryPath=${'/test/repo'}></gn-create-branch-dialog> `)

    dialog.open()
    await dialog.updateComplete

    const suggestBtn = dialog.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="suggest-branch-ai-btn"]')
    expect(suggestBtn).to.not.be.null
    suggestBtn!.click()

    await new Promise(r => setTimeout(r, 10))
    await dialog.updateComplete

    const input = dialog.shadowRoot!.querySelector<HTMLInputElement>('#branch-name-input')
    expect(input!.value).to.equal('feat/oauth-pkce-state-check')

    const altChips = dialog.shadowRoot!.querySelectorAll<HTMLButtonElement>('.alt-chip')
    expect(altChips.length).to.equal(2)
    altChips[0].click()
    await dialog.updateComplete

    expect(input!.value).to.equal('fix/oauth-csrf-state')
  })
})
