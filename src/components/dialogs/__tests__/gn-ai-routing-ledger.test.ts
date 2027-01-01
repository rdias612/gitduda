import { expect, fixture, html, waitUntil } from '@open-wc/testing'
import '../gn-ai-routing-ledger.ts'
import type { GnAiRoutingLedger } from '../gn-ai-routing-ledger.ts'

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>
let invokedCommands: Array<{ command: string; args?: unknown }> = []
let mockResponses: Record<string, unknown> = {}

;(globalThis as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  invoke: ((command: string, args?: unknown) => {
    invokedCommands.push({ command, args })
    if (command in mockResponses) {
      const value = mockResponses[command]
      return Promise.resolve(typeof value === 'function' ? (value as (a?: unknown) => unknown)(args) : value)
    }
    return Promise.resolve(null)
  }) as MockInvoke,
  transformCallback: () => 0,
}

describe('gn-ai-routing-ledger', () => {
  beforeEach(() => {
    invokedCommands = []
    mockResponses = {
      get_ai_providers: [
        {
          providerType: 'ollama',
          name: 'Ollama',
          available: true,
          probed: true,
          requiresApiKey: false,
          hasApiKey: false,
          endpoint: 'http://localhost:11434',
          models: ['qwen-2.5-coder-7b-q4km'],
          selectedModel: 'qwen-2.5-coder-7b-q4km',
        },
        {
          providerType: 'anthropic',
          name: 'Anthropic Claude',
          available: true,
          probed: true,
          requiresApiKey: true,
          hasApiKey: true,
          endpoint: 'https://api.anthropic.com',
          models: ['claude-haiku-5-5'],
          selectedModel: 'claude-haiku-5-5',
        },
      ],
      get_active_ai_provider: 'ollama',
      get_ai_task_routes: {},
      get_ai_ledger: [
        {
          id: 1,
          timestamp: 1710000000,
          feature: 'commit_message',
          taskTier: 'fast_text',
          providerType: 'ollama',
          model: 'qwen-2.5-coder-7b-q4km',
          isLocal: true,
          promptBytes: 400,
          responseBytes: 80,
          estimatedTokens: 120,
          durationMs: 245,
          success: true,
          errorMessage: null,
          promptPreview: 'diff --git a/src/main.rs b/src/main.rs',
        },
      ],
      get_ai_privacy_summary: {
        totalCalls: 1,
        localCalls: 1,
        cloudCalls: 0,
        totalEstimatedTokens: 120,
        localPercentage: 100,
        redactedSecretsCount: 0,
      },
    }
  })

  it('renders 100% Local privacy badge and ledger entry when all calls are local', async () => {
    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    const badge = el.shadowRoot!.querySelector('#privacy-guarantee-badge')
    expect(badge).to.exist
    expect(badge!.textContent!.trim()).to.equal('100% Local')

    const rows = el.shadowRoot!.querySelectorAll('.ledger-row')
    expect(rows.length).to.equal(1)
    expect(rows[0].textContent).to.include('commit_message')
    expect(rows[0].textContent).to.include('~120')
  })

  it('updates task route when user selects a provider for a tier', async () => {
    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    await el.handleTierProviderChange('reasoning_merge', 'anthropic')
    await el.updateComplete

    const setRouteCall = invokedCommands.find(c => c.command === 'set_ai_task_route')
    expect(setRouteCall).to.exist
    expect(setRouteCall!.args).to.deep.equal({
      tier: 'reasoning_merge',
      route: { provider: 'anthropic', model: null },
    })
  })

  it('clears the ledger when Clear Ledger button is clicked', async () => {
    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    const clearBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('#clear-ledger-btn')
    expect(clearBtn).to.exist
    await el.handleClearLedger()
    await el.updateComplete

    const clearCall = invokedCommands.find(c => c.command === 'clear_ai_ledger')
    expect(clearCall).to.exist
    expect(el.ledgerEntries.length).to.equal(0)
  })

  it('renders clean tier select controls without horizontal overflow and supports override and reset', async () => {
    mockResponses.get_ai_providers = [
      { providerType: 'ollama', name: 'Ollama', available: true, probed: true, requiresApiKey: false, hasApiKey: false, endpoint: 'http://localhost:11434', models: [], selectedModel: null },
      { providerType: 'lm_studio', name: 'LM Studio', available: false, probed: true, requiresApiKey: false, hasApiKey: false, endpoint: 'http://localhost:1234', models: [], selectedModel: null },
      { providerType: 'open_ai', name: 'OpenAI', available: false, probed: true, requiresApiKey: true, hasApiKey: false, endpoint: 'https://api.openai.com', models: [], selectedModel: null },
      {
        providerType: 'anthropic',
        name: 'Anthropic Claude',
        available: true,
        probed: true,
        requiresApiKey: true,
        hasApiKey: true,
        endpoint: 'https://api.anthropic.com',
        models: [],
        selectedModel: null,
      },
      {
        providerType: 'github_copilot',
        name: 'GitHub Copilot CLI',
        available: false,
        probed: true,
        requiresApiKey: false,
        hasApiKey: false,
        endpoint: 'https://api.githubcopilot.com',
        models: [],
        selectedModel: null,
      },
      {
        providerType: 'google_gemini',
        name: 'Google Gemini',
        available: false,
        probed: true,
        requiresApiKey: true,
        hasApiKey: false,
        endpoint: 'https://generativelanguage.googleapis.com',
        models: [],
        selectedModel: null,
      },
    ]
    mockResponses.get_active_ai_provider = 'anthropic'

    const wrapper = await fixture<HTMLDivElement>(html`<div style="width: 560px;"><gn-ai-routing-ledger></gn-ai-routing-ledger></div>`)
    const el = wrapper.querySelector('gn-ai-routing-ledger') as GnAiRoutingLedger
    await el.refreshAll()
    await el.updateComplete

    const card = el.shadowRoot!.querySelector<HTMLElement>('#per-task-routing-card')!
    const cardRect = card.getBoundingClientRect()
    const tierRows = Array.from(el.shadowRoot!.querySelectorAll<HTMLElement>('.tier-row'))
    expect(tierRows.length).to.equal(3)
    expect(card.querySelector('.routing-custom-count')).to.be.null
    expect(card.querySelector('#reset-all-routes-btn')).to.be.null

    for (const row of tierRows) {
      const select = row.querySelector<HTMLSelectElement>('select.tier-provider-select')!
      expect(select).to.exist
      expect(select.options.length).to.equal(7)
      expect(select.options[0].value).to.equal('')
      expect(select.options[0].textContent!.trim()).to.equal('Default (Anthropic Claude)')
      expect(select.options[1].textContent!.trim()).to.equal('Ollama')
      expect(select.textContent).to.not.include('Local')
      expect(select.textContent).to.not.include('Cloud')

      const controlsRect = row.querySelector<HTMLElement>('.tier-controls')!.getBoundingClientRect()
      expect(controlsRect.right).to.be.at.most(cardRect.right + 1)
      expect(row.querySelector('.tier-model-input')).to.be.null
    }

    const fastSelect = tierRows[0].querySelector<HTMLSelectElement>('select.tier-provider-select')!
    fastSelect.value = 'open_ai'
    fastSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await waitUntil(() => el.taskRoutes.fast_text?.provider === 'open_ai')
    await el.updateComplete

    expect(card.querySelector('.routing-custom-count')!.textContent!.trim()).to.equal('1 customized')
    expect(card.querySelector('#reset-all-routes-btn')).to.exist

    const modelInput = tierRows[0].querySelector<HTMLInputElement>('.tier-model-input')!
    expect(modelInput).to.exist
    expect(modelInput.getBoundingClientRect().right).to.be.at.most(cardRect.right + 1)
    modelInput.value = 'gpt-6-luna'
    modelInput.dispatchEvent(new Event('change', { bubbles: true }))
    await waitUntil(() => el.taskRoutes.fast_text?.model === 'gpt-6-luna')

    const rowResetBtn = tierRows[0].querySelector<HTMLButtonElement>('.tier-reset-btn')!
    expect(rowResetBtn).to.exist
    rowResetBtn.click()
    await waitUntil(() => !el.taskRoutes.fast_text)
    await el.updateComplete

    expect(card.querySelector('.routing-custom-count')).to.be.null

    await el.handleTierProviderChange('code_review', 'google_gemini')
    await el.updateComplete
    expect(card.querySelector('.routing-custom-count')!.textContent!.trim()).to.equal('1 customized')

    card.querySelector<HTMLButtonElement>('#reset-all-routes-btn')!.click()
    await waitUntil(() => !el.taskRoutes.code_review)
    await el.updateComplete
    expect(card.querySelector('.routing-custom-count')).to.be.null
  })

  it('does not invoke get_ai_providers or get_active_ai_provider when managedByParent is true', async () => {
    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger .managedByParent=${true}></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    expect(invokedCommands.some(c => c.command === 'get_ai_providers')).to.be.false
    expect(invokedCommands.some(c => c.command === 'get_active_ai_provider')).to.be.false
    expect(invokedCommands.some(c => c.command === 'get_ai_task_routes')).to.be.true
    expect(invokedCommands.some(c => c.command === 'get_ai_ledger')).to.be.true
    expect(invokedCommands.some(c => c.command === 'get_ai_privacy_summary')).to.be.true
  })

  it('shows Loading... instead of 100% Local on #privacy-guarantee-badge before routing data loads', async () => {
    let resolveSummary!: (value: unknown) => void
    const pendingSummary = new Promise(resolve => {
      resolveSummary = resolve
    })
    mockResponses.get_ai_privacy_summary = () => pendingSummary
    mockResponses.get_ai_ledger = []

    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger .managedByParent=${true}></gn-ai-routing-ledger>`)
    await el.updateComplete

    const badge = el.shadowRoot!.querySelector('#privacy-guarantee-badge')
    expect(badge).to.exist
    expect(badge!.textContent!.trim()).to.equal('Loading...')
    expect(badge!.textContent).to.not.include('100% Local')
    expect(badge!.classList.contains('local')).to.be.false

    resolveSummary({
      totalCalls: 0,
      localCalls: 0,
      cloudCalls: 0,
      totalEstimatedTokens: 0,
      localPercentage: 100,
      redactedSecretsCount: 0,
    })

    await waitUntil(() => el.shadowRoot?.querySelector('#privacy-guarantee-badge')?.textContent?.trim() === '100% Local', 'privacy badge did not transition from Loading... once routing data loaded')
    expect(el.shadowRoot!.querySelector('#privacy-guarantee-badge')!.classList.contains('local')).to.be.true
  })

  it('expands a ledger entry to inspect Prompt and Response tabs and failed error details', async () => {
    mockResponses.get_ai_ledger = [
      {
        id: 1,
        timestamp: 1710000000,
        feature: 'commit_message',
        taskTier: 'fast_text',
        providerType: 'github_copilot',
        model: 'mai-code-2-flash',
        isLocal: false,
        promptBytes: 600,
        responseBytes: 42,
        estimatedTokens: 160,
        durationMs: 850,
        success: true,
        errorMessage: null,
        promptPreview: 'Generate commit message...',
        promptText: 'Full prompt with 14 staged files',
        responseText: 'feat(ai): inspect full prompt and response',
      },
      {
        id: 2,
        timestamp: 1710000010,
        feature: 'vibe_check',
        taskTier: 'code_review',
        providerType: 'github_copilot',
        model: 'mai-code-2-flash',
        isLocal: false,
        promptBytes: 300,
        responseBytes: 0,
        estimatedTokens: 75,
        durationMs: 410,
        success: false,
        errorMessage: 'Empty response from AI',
        promptPreview: 'Check staged diff...',
        promptText: '=== System Prompt ===\nCheck diff',
        responseText: null,
      },
    ]

    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger .managedByParent=${true}></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    const inspectButtons = el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.toggle-preview-btn')
    expect(inspectButtons.length).to.equal(2)
    expect(inspectButtons[0].textContent!.trim()).to.equal('Inspect')

    inspectButtons[0].click()
    await el.updateComplete

    const detailRow = el.shadowRoot!.querySelector<HTMLElement>('.ledger-detail-row[data-detail-entry-id="1"]')
    expect(detailRow).to.exist
    expect(detailRow!.querySelector('.ledger-payload')!.textContent).to.equal('Full prompt with 14 staged files')

    const responseTab = detailRow!.querySelector<HTMLButtonElement>('.ledger-tab-btn[data-tab="response"]')!
    responseTab.click()
    await el.updateComplete

    expect(detailRow!.querySelector('.ledger-payload')!.textContent).to.equal('feat(ai): inspect full prompt and response')

    inspectButtons[1].click()
    await el.updateComplete
    const failedRow = el.shadowRoot!.querySelector<HTMLElement>('.ledger-detail-row[data-detail-entry-id="2"]')!
    failedRow.querySelector<HTMLButtonElement>('.ledger-tab-btn[data-tab="response"]')!.click()
    await el.updateComplete
    expect(failedRow.querySelector('.ledger-error-banner')!.textContent).to.equal('Empty response from AI')
  })

  it('renders a model dropdown when the selected provider has models and updates task route on change', async () => {
    mockResponses.get_ai_providers = [
      {
        providerType: 'github_copilot',
        name: 'GitHub Copilot CLI',
        available: true,
        probed: true,
        requiresApiKey: false,
        hasApiKey: false,
        endpoint: 'https://api.githubcopilot.com',
        models: ['gpt-4.1', 'claude-sonnet-4'],
        selectedModel: 'gpt-4.1',
      },
      {
        providerType: 'open_ai',
        name: 'OpenAI',
        available: false,
        probed: true,
        requiresApiKey: true,
        hasApiKey: false,
        endpoint: 'https://api.openai.com',
        models: [],
        selectedModel: null,
      },
    ]
    mockResponses.get_active_ai_provider = 'open_ai'

    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    await el.handleTierProviderChange('fast_text', 'github_copilot')
    await el.updateComplete

    const fastRow = el.shadowRoot!.querySelector<HTMLElement>('.tier-row[data-tier="fast_text"]')!
    const modelSelect = fastRow.querySelector<HTMLSelectElement>('select.tier-model-select')!
    expect(modelSelect).to.exist
    expect(fastRow.querySelector('.tier-model-input')).to.be.null
    expect(Array.from(modelSelect.options).map(o => o.textContent!.trim())).to.deep.equal(['Default (gpt-4.1)', 'gpt-4.1', 'claude-sonnet-4'])

    invokedCommands = []
    modelSelect.value = 'claude-sonnet-4'
    modelSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await waitUntil(() => el.taskRoutes.fast_text?.model === 'claude-sonnet-4')

    const setRouteCall = invokedCommands.find(c => c.command === 'set_ai_task_route')
    expect(setRouteCall).to.exist
    expect(setRouteCall!.args).to.deep.equal({
      tier: 'fast_text',
      route: { provider: 'github_copilot', model: 'claude-sonnet-4' },
    })
  })

  it('supports DeepSeek and Z.AI in per-task routing and displays Cloud entries in the ledger', async () => {
    mockResponses.get_ai_providers = [
      {
        providerType: 'ollama',
        name: 'Ollama',
        available: true,
        probed: true,
        requiresApiKey: false,
        hasApiKey: false,
        endpoint: 'http://localhost:11434',
        models: ['qwen-2.5-coder-7b-q4km'],
        selectedModel: 'qwen-2.5-coder-7b-q4km',
      },
      {
        providerType: 'deepseek',
        name: 'DeepSeek',
        available: true,
        probed: true,
        requiresApiKey: true,
        hasApiKey: true,
        endpoint: 'https://api.deepseek.com',
        models: [],
        selectedModel: 'deepseek-flash',
      },
      {
        providerType: 'zai',
        name: 'Z.AI',
        available: true,
        probed: true,
        requiresApiKey: true,
        hasApiKey: true,
        endpoint: 'https://api.z.ai/api/coding/paas/v4',
        models: ['glm-5.3-flash', 'glm-5.3-flash-air'],
        selectedModel: 'glm-5.3-flash',
        billingMode: 'coding_plan',
      },
    ]
    mockResponses.get_active_ai_provider = 'deepseek'
    mockResponses.get_ai_ledger = [
      {
        id: 10,
        timestamp: 1710000100,
        feature: 'commit_message',
        taskTier: 'fast_text',
        providerType: 'deepseek',
        model: 'deepseek-flash',
        isLocal: false,
        promptBytes: 350,
        responseBytes: 60,
        estimatedTokens: 102,
        durationMs: 310,
        success: true,
        errorMessage: null,
        promptPreview: 'diff --git a/README.md b/README.md',
      },
      {
        id: 11,
        timestamp: 1710000200,
        feature: 'vibe_check',
        taskTier: 'code_review',
        providerType: 'zai',
        model: 'glm-5.3-flash',
        isLocal: false,
        promptBytes: 500,
        responseBytes: 120,
        estimatedTokens: 155,
        durationMs: 420,
        success: true,
        errorMessage: null,
        promptPreview: 'review staged diff...',
      },
    ]
    mockResponses.get_ai_privacy_summary = {
      totalCalls: 2,
      localCalls: 0,
      cloudCalls: 2,
      totalEstimatedTokens: 257,
      localPercentage: 0,
      redactedSecretsCount: 0,
    }

    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    const badge = el.shadowRoot!.querySelector('#privacy-guarantee-badge')!
    expect(badge.textContent!.trim()).to.equal('Cloud Routing')

    const ledgerRows = el.shadowRoot!.querySelectorAll('.ledger-row')
    expect(ledgerRows.length).to.equal(2)
    expect(ledgerRows[0].textContent).to.include('DeepSeek (deepseek-flash)')
    expect(ledgerRows[0].querySelector('.route-pill.cloud')!.textContent!.trim()).to.equal('Cloud')
    expect(ledgerRows[1].textContent).to.include('Z.AI (glm-5.3-flash)')
    expect(ledgerRows[1].querySelector('.route-pill.cloud')!.textContent!.trim()).to.equal('Cloud')

    // Routing to DeepSeek without probed models renders manual model input with selectedModel placeholder
    await el.handleTierProviderChange('fast_text', 'deepseek')
    await el.updateComplete

    const fastRow = el.shadowRoot!.querySelector<HTMLElement>('.tier-row[data-tier="fast_text"]')!
    const deepseekInput = fastRow.querySelector<HTMLInputElement>('.tier-model-input')!
    expect(deepseekInput).to.exist
    expect(deepseekInput.placeholder).to.equal('Default (deepseek-flash)')

    invokedCommands = []
    deepseekInput.value = 'deepseek-v4-pro'
    deepseekInput.dispatchEvent(new Event('change', { bubbles: true }))
    await waitUntil(() => el.taskRoutes.fast_text?.model === 'deepseek-v4-pro')
    expect(invokedCommands.find(c => c.command === 'set_ai_task_route')?.args).to.deep.equal({
      tier: 'fast_text',
      route: { provider: 'deepseek', model: 'deepseek-v4-pro' },
    })

    // Routing to Z.AI with probed models renders model select
    await el.handleTierProviderChange('code_review', 'zai')
    await el.updateComplete

    const reviewRow = el.shadowRoot!.querySelector<HTMLElement>('.tier-row[data-tier="code_review"]')!
    const zaiSelect = reviewRow.querySelector<HTMLSelectElement>('select.tier-model-select')!
    expect(zaiSelect).to.exist
    expect(Array.from(zaiSelect.options).map(o => o.textContent!.trim())).to.deep.equal(['Default (glm-5.3-flash)', 'glm-5.3-flash', 'glm-5.3-flash-air'])

    invokedCommands = []
    zaiSelect.value = 'glm-5.3-flash-air'
    zaiSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await waitUntil(() => el.taskRoutes.code_review?.model === 'glm-5.3-flash-air')
    expect(invokedCommands.find(c => c.command === 'set_ai_task_route')?.args).to.deep.equal({
      tier: 'code_review',
      route: { provider: 'zai', model: 'glm-5.3-flash-air' },
    })
  })

  it('supports per-tier effort and context window selection for Copilot CLI and omits null keys in AiTaskRoute', async () => {
    mockResponses.get_ai_providers = [
      {
        providerType: 'ollama',
        name: 'Ollama',
        available: true,
        probed: true,
        requiresApiKey: false,
        hasApiKey: false,
        endpoint: 'http://localhost:11434',
        models: ['qwen-2.5-coder-7b-q4km'],
        selectedModel: 'qwen-2.5-coder-7b-q4km',
      },
      {
        providerType: 'anthropic',
        name: 'Anthropic Claude',
        available: true,
        probed: true,
        requiresApiKey: true,
        hasApiKey: true,
        endpoint: 'https://api.anthropic.com',
        models: ['claude-sonnet-4-6'],
        selectedModel: 'claude-sonnet-4-6',
      },
      {
        providerType: 'github_copilot',
        name: 'GitHub Copilot CLI',
        available: true,
        probed: true,
        requiresApiKey: false,
        hasApiKey: false,
        endpoint: 'https://api.githubcopilot.com',
        models: ['claude-sonnet-4.6', 'claude-haiku-4.5'],
        selectedModel: null,
        defaultModel: 'claude-sonnet-4.6',
        modelCapabilities: {
          'claude-sonnet-4.6': {
            effortLevels: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
            contextTiers: [
              { value: '200k', name: '200K' },
              { value: '936k', name: '936K' },
              { value: '1m', name: '1M' },
            ],
          },
          'claude-haiku-4.5': {
            effortLevels: [],
            contextTiers: [],
          },
        },
      },
    ]

    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    // Ollama does not render effort or context selectors
    await el.handleTierProviderChange('fast_text', 'ollama')
    await el.updateComplete
    const fastRow = el.shadowRoot!.querySelector<HTMLElement>('.tier-row[data-tier="fast_text"]')!
    expect(fastRow.querySelector('select.tier-effort-select')).to.be.null
    expect(fastRow.querySelector('select.tier-context-select')).to.be.null

    // Copilot with selectedModel=null uses defaultModel capabilities
    await el.handleTierProviderChange('reasoning_merge', 'github_copilot')
    await el.updateComplete
    const reasoningRow = el.shadowRoot!.querySelector<HTMLElement>('.tier-row[data-tier="reasoning_merge"]')!
    const effortSelect = reasoningRow.querySelector<HTMLSelectElement>('select.tier-effort-select')!
    const contextSelect = reasoningRow.querySelector<HTMLSelectElement>('select.tier-context-select')!
    expect(effortSelect).to.exist
    expect(contextSelect).to.exist
    expect(Array.from(effortSelect.options).map(o => o.value)).to.deep.equal(['', 'low', 'high'])
    expect(Array.from(contextSelect.options).map(o => o.value)).to.deep.equal(['', '200k', '936k', '1m'])
    expect(Array.from(contextSelect.options).map(o => o.textContent!.trim())).to.deep.equal(['Default context', '200K', '936K', '1M'])

    // Persist effort selection
    invokedCommands = []
    effortSelect.value = 'high'
    effortSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await waitUntil(() => el.taskRoutes.reasoning_merge?.reasoningEffort === 'high')
    let routeCall = invokedCommands.find(c => c.command === 'set_ai_task_route')!
    expect(routeCall.args).to.deep.equal({
      tier: 'reasoning_merge',
      route: { provider: 'github_copilot', model: null, reasoningEffort: 'high' },
    })
    expect('contextTier' in (routeCall.args as { route: Record<string, unknown> }).route).to.be.false

    // Persist context tier selection
    invokedCommands = []
    contextSelect.value = '1m'
    contextSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await waitUntil(() => el.taskRoutes.reasoning_merge?.contextTier === '1m')
    routeCall = invokedCommands.find(c => c.command === 'set_ai_task_route')!
    expect(routeCall.args).to.deep.equal({
      tier: 'reasoning_merge',
      route: { provider: 'github_copilot', model: null, reasoningEffort: 'high', contextTier: '1m' },
    })

    // Switching to an incompatible model clears effort & context and omits null keys
    invokedCommands = []
    await el.handleTierModelChange('reasoning_merge', 'claude-haiku-4.5')
    await el.updateComplete
    routeCall = invokedCommands.find(c => c.command === 'set_ai_task_route')!
    expect(routeCall.args).to.deep.equal({
      tier: 'reasoning_merge',
      route: { provider: 'github_copilot', model: 'claude-haiku-4.5' },
    })
    expect('reasoningEffort' in (routeCall.args as { route: Record<string, unknown> }).route).to.be.false
    expect('contextTier' in (routeCall.args as { route: Record<string, unknown> }).route).to.be.false
    expect(reasoningRow.querySelector('select.tier-effort-select')).to.be.null
    expect(reasoningRow.querySelector('select.tier-context-select')).to.be.null
  })

  it('clears contextTier when switching away from Copilot CLI, clears effort for Ollama, and preserves pre-probe Copilot values', async () => {
    mockResponses.get_ai_providers = [
      {
        providerType: 'ollama',
        name: 'Ollama',
        available: true,
        probed: true,
        requiresApiKey: false,
        hasApiKey: false,
        endpoint: 'http://localhost:11434',
        models: ['qwen-2.5-coder-7b-q4km'],
        selectedModel: 'qwen-2.5-coder-7b-q4km',
      },
      {
        providerType: 'anthropic',
        name: 'Anthropic Claude',
        available: true,
        probed: true,
        requiresApiKey: true,
        hasApiKey: true,
        endpoint: 'https://api.anthropic.com',
        models: ['claude-sonnet-4-6'],
        selectedModel: 'claude-sonnet-4-6',
      },
      {
        providerType: 'github_copilot',
        name: 'GitHub Copilot CLI',
        available: false,
        probed: false,
        requiresApiKey: false,
        hasApiKey: false,
        endpoint: 'https://api.githubcopilot.com',
        models: [],
        selectedModel: null,
      },
    ]
    mockResponses.get_ai_task_routes = {
      code_review: {
        provider: 'github_copilot',
        model: 'claude-opus-4.6',
        reasoningEffort: 'xhigh',
        contextTier: '1m',
      },
    }

    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    const reviewRow = el.shadowRoot!.querySelector<HTMLElement>('.tier-row[data-tier="code_review"]')!
    const preEffort = reviewRow.querySelector<HTMLSelectElement>('select.tier-effort-select')!
    const preContext = reviewRow.querySelector<HTMLSelectElement>('select.tier-context-select')!
    expect(preEffort).to.exist
    expect(preEffort.value).to.equal('xhigh')
    expect(preContext).to.exist
    expect(preContext.value).to.equal('1m')

    // Changing model pre-probe preserves saved effort and contextTier
    invokedCommands = []
    await el.handleTierModelChange('code_review', 'claude-sonnet-4.6')
    await el.updateComplete
    expect(invokedCommands.find(c => c.command === 'set_ai_task_route')?.args).to.deep.equal({
      tier: 'code_review',
      route: {
        provider: 'github_copilot',
        model: 'claude-sonnet-4.6',
        reasoningEffort: 'xhigh',
        contextTier: '1m',
      },
    })

    // Switching from github_copilot to anthropic clears contextTier while preserving reasoningEffort
    invokedCommands = []
    await el.handleTierProviderChange('code_review', 'anthropic')
    await el.updateComplete
    const anthropicCall = invokedCommands.find(c => c.command === 'set_ai_task_route')!
    expect(anthropicCall.args).to.deep.equal({
      tier: 'code_review',
      route: {
        provider: 'anthropic',
        model: 'claude-sonnet-4.6',
        reasoningEffort: 'xhigh',
      },
    })
    expect('contextTier' in (anthropicCall.args as { route: Record<string, unknown> }).route).to.be.false
    expect(reviewRow.querySelector('select.tier-context-select')).to.be.null
    expect(reviewRow.querySelector<HTMLSelectElement>('select.tier-effort-select')!.value).to.equal('xhigh')

    // Switching to ollama clears reasoningEffort as well and omits null keys
    invokedCommands = []
    await el.handleTierProviderChange('code_review', 'ollama')
    await el.updateComplete
    const ollamaCall = invokedCommands.find(c => c.command === 'set_ai_task_route')!
    expect(ollamaCall.args).to.deep.equal({
      tier: 'code_review',
      route: {
        provider: 'ollama',
        model: 'claude-sonnet-4.6',
      },
    })
    expect('reasoningEffort' in (ollamaCall.args as { route: Record<string, unknown> }).route).to.be.false
    expect('contextTier' in (ollamaCall.args as { route: Record<string, unknown> }).route).to.be.false
    expect(reviewRow.querySelector('select.tier-effort-select')).to.be.null
  })

  it('renders routing card before privacy card with proportional ratio bar and omits ledger when viewMode="routing"', async () => {
    mockResponses.get_ai_task_routes = {
      reasoning_merge: { provider: 'anthropic', model: 'claude-haiku-5-5' },
    }
    mockResponses.get_ai_privacy_summary = {
      totalCalls: 3,
      localCalls: 2,
      cloudCalls: 1,
      totalEstimatedTokens: 300,
      localPercentage: 67,
      redactedSecretsCount: 0,
    }

    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger .viewMode=${'routing'}></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    const cardIds = Array.from(el.shadowRoot!.querySelectorAll('.panel-card')).map(card => card.id)
    expect(cardIds).to.deep.equal(['per-task-routing-card', 'privacy-guarantee-card'])
    expect(el.shadowRoot!.querySelector('#ai-activity-ledger-card')).to.be.null

    const ratioBar = el.shadowRoot!.querySelector('.privacy-ratio-bar')
    expect(ratioBar).to.exist
    expect(ratioBar!.getAttribute('aria-label')).to.equal('Local 67%, Cloud 33%')

    const localFill = ratioBar!.querySelector<HTMLElement>('.privacy-ratio-local')
    const cloudFill = ratioBar!.querySelector<HTMLElement>('.privacy-ratio-cloud')
    expect(localFill).to.exist
    expect(cloudFill).to.exist
    expect(localFill!.style.width).to.equal('67%')
    expect(cloudFill!.style.width).to.equal('33%')
  })

  it('renders only activity ledger card and omits routing and privacy cards when viewMode="ledger"', async () => {
    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger .viewMode=${'ledger'}></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    const cardIds = Array.from(el.shadowRoot!.querySelectorAll('.panel-card')).map(card => card.id)
    expect(cardIds).to.deep.equal(['ai-activity-ledger-card'])
    expect(el.shadowRoot!.querySelector('#per-task-routing-card')).to.be.null
    expect(el.shadowRoot!.querySelector('#privacy-guarantee-card')).to.be.null
  })

  it('keeps fine-tuning controls collapsed behind Options button and expands one tier at a time', async () => {
    mockResponses.get_ai_providers = [
      {
        providerType: 'anthropic',
        name: 'Anthropic Claude',
        available: true,
        probed: true,
        requiresApiKey: true,
        hasApiKey: true,
        endpoint: 'https://api.anthropic.com',
        models: ['claude-sonnet-4-6'],
        selectedModel: 'claude-sonnet-4-6',
        selectedReasoningEffort: 'high',
      },
    ]
    mockResponses.get_ai_task_routes = {
      fast_text: { provider: 'anthropic', model: 'claude-sonnet-4-6', reasoningEffort: 'low' },
      code_review: { provider: 'anthropic', model: null },
    }

    const el = await fixture<GnAiRoutingLedger>(html`<gn-ai-routing-ledger .viewMode=${'routing'}></gn-ai-routing-ledger>`)
    await el.refreshAll()
    await el.updateComplete

    const fastRow = el.shadowRoot!.querySelector<HTMLElement>('.tier-row[data-tier="fast_text"]')!
    const reviewRow = el.shadowRoot!.querySelector<HTMLElement>('.tier-row[data-tier="code_review"]')!
    const fastPanel = fastRow.querySelector<HTMLElement>('#tier-tuning-fast_text')!
    const reviewPanel = reviewRow.querySelector<HTMLElement>('#tier-tuning-code_review')!

    expect(fastRow.querySelector('.tier-active-summary')?.textContent).to.include('claude-sonnet-4-6 · Low')
    expect(fastPanel.getAttribute('data-open')).to.equal('false')
    expect(fastPanel.hasAttribute('inert')).to.be.true

    fastRow.querySelector<HTMLButtonElement>('.tier-tune-btn')!.click()
    await el.updateComplete
    expect(fastPanel.getAttribute('data-open')).to.equal('true')
    expect(fastPanel.hasAttribute('inert')).to.be.false
    expect(reviewPanel.getAttribute('data-open')).to.equal('false')

    reviewRow.querySelector<HTMLButtonElement>('.tier-tune-btn')!.click()
    await el.updateComplete
    expect(fastPanel.getAttribute('data-open')).to.equal('false')
    expect(fastPanel.hasAttribute('inert')).to.be.true
    expect(reviewPanel.getAttribute('data-open')).to.equal('true')
    expect(reviewPanel.hasAttribute('inert')).to.be.false
  })
})
