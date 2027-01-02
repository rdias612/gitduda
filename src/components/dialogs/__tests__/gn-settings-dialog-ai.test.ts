/**
 * Settings Dialog AI Tests
 *
 * Tests that handleModelChange dispatches ai-settings-changed event, and that
 * handleTestProvider reports the tested provider by name.
 */

import { expect, fixture, html, waitUntil } from '@open-wc/testing'
// Import AFTER setting up the mock
import '../gn-settings-dialog.ts'
import type { AiPromptInfo, AiProviderInfo } from '../../../services/ai.service.ts'
import { settingsStore } from '../../../stores/settings.store.ts'
import { providerStatusLabel, type GnSettingsDialog } from '../gn-settings-dialog.ts'

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

/** Result returned or thrown by the mocked `test_ai_provider` command. */
let testProviderResult: unknown = null
let testProviderError: string | null = null

/**
 * Result returned by the mocked `get_ai_providers` command.
 *
 * Mutable so a test can change what the BACKEND says between two loads, which
 * is the only way to drive the real "flip the setting, watch the label" path:
 * `probed` is the backend's answer and the dialog re-asks for it.
 */
let aiProvidersResult: unknown[] = []
let activeAiProviderResult: unknown = null
let aiPromptsResult: AiPromptInfo[] = [
  {
    key: 'commit_message',
    category: 'commits_staging',
    label: 'Commit message',
    description: 'Instructions for generating commit messages from staged diffs.',
    prompt: 'Default commit prompt',
    defaultPrompt: 'Default commit prompt',
    isCustom: false,
    protectedOutputContract: null,
  },
]
let getAiProvidersHandler: ((args?: { probe?: boolean }) => Promise<unknown> | unknown) | null = null
let invokedCalls: Array<{ command: string; args?: unknown }> = []

const mockInvoke: MockInvoke = async (command: string, args?: unknown) => {
  invokedCalls.push({ command, args })
  if (command === 'plugin:notification|is_permission_granted') return false

  switch (command) {
    case 'get_ai_providers':
      return getAiProvidersHandler ? getAiProvidersHandler(args as { probe?: boolean } | undefined) : aiProvidersResult
    case 'get_active_ai_provider':
      return activeAiProviderResult
    case 'test_ai_provider':
      if (testProviderError) {
        throw new Error(testProviderError)
      }
      return testProviderResult
    case 'set_ai_model':
      return null
    case 'set_ai_provider':
      return null
    case 'set_ai_api_key':
      return null
    case 'set_ai_billing_mode':
      return null
    case 'set_ai_executable_path':
      return null
    case 'get_ai_prompts':
      return aiPromptsResult
    case 'set_ai_prompt':
      return null
    case 'reset_all_ai_prompts':
      return null
    case 'get_ai_commit_prompt': {
      const commitPrompt = aiPromptsResult.find(p => p.key === 'commit_message')
      return commitPrompt ? { prompt: commitPrompt.prompt, defaultPrompt: commitPrompt.defaultPrompt, isCustom: commitPrompt.isCustom } : { prompt: 'Default commit prompt', defaultPrompt: 'Default commit prompt', isCustom: false }
    }
    case 'set_ai_commit_prompt':
      return null
    case 'get_app_version':
      return '0.1.0'
    case 'get_settings':
      return {}
    case 'get_mcp_status':
      return { servers: [], totalTools: 0 }
    case 'get_available_diff_tools':
      return []
    case 'get_merge_tool_info':
      return null
    case 'get_graph_color_schemes':
      return []
    default:
      return null
  }
}

;(globalThis as unknown as { __TAURI_INTERNALS__: { invoke: MockInvoke } }).__TAURI_INTERNALS__ = {
  invoke: mockInvoke,
}

function makeProvider(overrides: Partial<AiProviderInfo> = {}): AiProviderInfo {
  return {
    providerType: 'open_ai',
    name: 'OpenAI',
    available: false,
    probed: false,
    requiresApiKey: true,
    hasApiKey: false,
    endpoint: 'https://api.openai.com/v1',
    models: [],
    selectedModel: null,
    ...overrides,
  }
}

function makeCopilot(overrides: Partial<AiProviderInfo> = {}): AiProviderInfo {
  return makeProvider({
    providerType: 'github_copilot',
    name: 'GitHub Copilot CLI',
    requiresApiKey: false,
    hasApiKey: false,
    endpoint: 'https://api.githubcopilot.com',
    executablePath: 'copilot',
    cliStatus: {
      state: 'unchecked',
      resolvedPath: '/usr/bin/copilot',
      accountLabel: null,
      message: null,
    },
    ...overrides,
  })
}

function findAiProviderCard(el: GnSettingsDialog, providerType: string): Element | null {
  return el.shadowRoot?.querySelector(`#ai-providers-section [data-provider="${providerType}"]`) ?? null
}

describe('gn-settings-dialog AI events', () => {
  it('dispatches ai-settings-changed on model change', async () => {
    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)

    let eventFired = false
    window.addEventListener(
      'ai-settings-changed',
      () => {
        eventFired = true
      },
      { once: true },
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleModelChange('ollama', 'llama3')

    expect(eventFired).to.be.true
  })

  it('dispatches ai-settings-changed on provider select', async () => {
    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)

    let eventFired = false
    window.addEventListener(
      'ai-settings-changed',
      () => {
        eventFired = true
      },
      { once: true },
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleProviderSelect('ollama')

    expect(eventFired).to.be.true
  })
})

describe('gn-settings-dialog provider test feedback', () => {
  beforeEach(() => {
    testProviderResult = null
    testProviderError = null
  })

  it('names the provider in the failure message', async () => {
    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)

    testProviderResult = false
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleTestProvider('open_ai')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const aiError = (el as any).aiError as string | null
    expect(aiError).to.equal('OpenAI is not available. Check your API key and try again.')
    expect(aiError).to.not.contain('undefined')
  })

  it('records a failed status for the tested provider', async () => {
    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)

    testProviderResult = false
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleTestProvider('open_ai')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).providerTestStatus['open_ai']).to.equal('failed')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).testingProvider).to.be.null
  })

  it('clears the error and records success when the test passes', async () => {
    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)

    testProviderResult = true
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).aiError = 'stale error'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleTestProvider('open_ai')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).aiError).to.be.null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).providerTestStatus['open_ai']).to.equal('success')
  })

  it('surfaces backend cliStatus error details when Copilot CLI test fails with an error', async () => {
    const prevProviders = aiProvidersResult
    aiProvidersResult = [
      {
        providerType: 'github_copilot',
        name: 'GitHub Copilot CLI',
        endpoint: '',
        requiresApiKey: false,
        hasApiKey: false,
        available: false,
        probed: true,
        models: [],
        selectedModel: null,
        cliStatus: {
          state: 'error',
          resolvedPath: 'C:\\WinGet\\copilot.exe',
          accountLabel: null,
          message: 'GitHub Copilot CLI timed out',
        },
      },
    ]
    try {
      const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)

      testProviderResult = false
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (el as any).handleTestProvider('github_copilot')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((el as any).aiError).to.equal('GitHub Copilot CLI failed: GitHub Copilot CLI timed out')
    } finally {
      aiProvidersResult = prevProviders
    }
  })

  it('surfaces needs_auth guidance when Copilot CLI requires login', async () => {
    const prevProviders = aiProvidersResult
    aiProvidersResult = [
      {
        providerType: 'github_copilot',
        name: 'GitHub Copilot CLI',
        endpoint: '',
        requiresApiKey: false,
        hasApiKey: false,
        available: false,
        probed: true,
        models: [],
        selectedModel: null,
        cliStatus: {
          state: 'needs_auth',
          resolvedPath: 'C:\\WinGet\\copilot.exe',
          accountLabel: null,
          message: 'Run `copilot login` in a terminal to authenticate.',
        },
      },
    ]
    try {
      const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)

      testProviderResult = false
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (el as any).handleTestProvider('github_copilot')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((el as any).aiError).to.equal('GitHub Copilot CLI requires authentication. Run copilot login in a terminal.')
    } finally {
      aiProvidersResult = prevProviders
    }
  })
})

/**
 * With offline mode on, the backend deliberately does NOT probe a cloud
 * provider — listing providers is what Settings renders in order to offer the
 * switch that turns that provider off, and probing it would be an outbound
 * request from the very screen the user opened to stop them. `probed: false`
 * says "not checked", which must not read as "your provider is broken".
 *
 * `probed: false` also comes back when offline mode is OFF and the provider's
 * host is simply not in the remote allowlist (`provider_network_allowed` ->
 * `security::endpoint_allowed` is false for either policy), so the label has to
 * name the policy that actually refused rather than always blaming offline
 * mode — otherwise it sends the user to a switch they never turned on.
 *
 * And it must name it from ONE evaluation of the live policy. `probed` is a
 * backend answer fetched when the dialog opens; offline mode is a switch in the
 * section directly above. Pairing the cached verdict with the live flag made
 * the label blame a remote allowlist that did not exist the instant offline
 * mode was switched off — the same complaint inverted.
 */
describe('gn-settings-dialog provider status label', () => {
  function provider(overrides: Partial<AiProviderInfo>): AiProviderInfo {
    return {
      providerType: 'open_ai',
      name: 'OpenAI',
      available: false,
      probed: true,
      requiresApiKey: true,
      hasApiKey: true,
      endpoint: 'https://api.openai.com/v1',
      models: [],
      selectedModel: null,
      ...overrides,
    }
  }

  /** Every policy that is not the one under test, switched off. */
  const nothingBlocking = { offlineMode: false, remoteAllowlist: [] as string[] }

  it('says a provider was not checked rather than calling it unavailable', () => {
    expect(
      providerStatusLabel(provider({ probed: false }), {
        offlineMode: true,
        remoteAllowlist: [],
      }),
    ).to.equal('(Not checked - offline)')
  })

  it('blames the remote allowlist, not offline mode, when offline mode is off', () => {
    expect(
      providerStatusLabel(provider({ probed: false }), {
        offlineMode: false,
        remoteAllowlist: ['github.com'],
      }),
    ).to.equal('(Not checked - not in your remote allowlist)')
  })

  // The state between flipping a policy off and the fresh backend verdict
  // arriving. Naming either policy here is the bug: neither is in force.
  it('blames neither policy when neither is in force', () => {
    expect(providerStatusLabel(provider({ probed: false }), nothingBlocking)).to.equal('(Not checked)')
  })

  // An allowlist the provider's host IS on cannot be what refused it either.
  it('does not blame an allowlist that names the provider host', () => {
    expect(
      providerStatusLabel(provider({ probed: false }), {
        offlineMode: false,
        remoteAllowlist: ['api.openai.com'],
      }),
    ).to.equal('(Not checked)')
  })

  // `endpoint_allowed` waves loopback through, so a locally hosted model is
  // never unprobed BECAUSE of these settings — blaming them would send the user
  // to a switch that would not have changed anything.
  it('never blames a policy for a provider that never leaves the machine', () => {
    const local = provider({
      providerType: 'ollama',
      name: 'Ollama',
      requiresApiKey: false,
      hasApiKey: false,
      probed: false,
      endpoint: 'http://localhost:11434',
    })
    expect(providerStatusLabel(local, { offlineMode: true, remoteAllowlist: ['github.com'] })).to.equal('(Not checked)')
  })

  it('reads the policy from the settings store when none is passed', () => {
    const store = settingsStore.getState()
    const originalOffline = store.offlineMode
    const originalAllowlist = store.remoteAllowlist
    try {
      settingsStore.getState().setOfflineMode(true)
      expect(providerStatusLabel(provider({ probed: false }))).to.equal('(Not checked - offline)')
      settingsStore.getState().setOfflineMode(false)
      settingsStore.getState().setRemoteAllowlist(['github.com'])
      expect(providerStatusLabel(provider({ probed: false }))).to.equal('(Not checked - not in your remote allowlist)')
      settingsStore.getState().setRemoteAllowlist([])
      expect(providerStatusLabel(provider({ probed: false }))).to.equal('(Not checked)')
    } finally {
      settingsStore.getState().setOfflineMode(originalOffline)
      settingsStore.getState().setRemoteAllowlist(originalAllowlist)
    }
  })

  it('still reports a probed provider as unavailable', () => {
    for (const offlineMode of [true, false]) {
      expect(providerStatusLabel(provider({ probed: true }), { offlineMode, remoteAllowlist: [] })).to.equal('(Unavailable)')
    }
  })

  it('reads as unavailable when the payload has no probed field at all', () => {
    const legacy = provider({}) as Partial<AiProviderInfo>
    delete legacy.probed
    for (const offlineMode of [true, false]) {
      expect(providerStatusLabel(legacy as AiProviderInfo, { offlineMode, remoteAllowlist: [] })).to.equal('(Unavailable)')
    }
  })

  it('reports an available provider as available', () => {
    for (const offlineMode of [true, false]) {
      expect(providerStatusLabel(provider({ available: true }), { offlineMode, remoteAllowlist: [] })).to.equal('(Available)')
    }
  })

  it('still asks for a missing API key before anything else', () => {
    for (const offlineMode of [true, false]) {
      expect(
        providerStatusLabel(provider({ hasApiKey: false, probed: false }), {
          offlineMode,
          remoteAllowlist: [],
        }),
      ).to.equal('(API key required)')
    }
  })

  it('reports Copilot CLI installation, login, and offline states', () => {
    const copilot = provider({
      providerType: 'github_copilot',
      name: 'GitHub Copilot CLI',
      requiresApiKey: false,
      hasApiKey: false,
      cliStatus: {
        state: 'not_installed',
        resolvedPath: null,
        accountLabel: null,
        message: null,
      },
    })
    expect(providerStatusLabel(copilot, nothingBlocking)).to.equal('(Not installed)')

    copilot.cliStatus = {
      state: 'needs_auth',
      resolvedPath: '/tmp/copilot',
      accountLabel: null,
      message: null,
    }
    expect(providerStatusLabel(copilot, nothingBlocking)).to.equal('(Login required)')

    copilot.cliStatus = {
      state: 'offline_blocked',
      resolvedPath: '/tmp/copilot',
      accountLabel: null,
      message: null,
    }
    expect(providerStatusLabel(copilot, { offlineMode: true, remoteAllowlist: [] })).to.equal('(Blocked - offline)')
  })
})

/**
 * The label as the user actually meets it: rendered inside the open dialog,
 * with the Security section one scroll above it on the SAME page.
 *
 * Calling the exported helper with both arguments supplied consistently is what
 * hid the defect — the component paired a `probed` fetched once on open with an
 * `offlineMode` the switch above rewrites immediately, so the moment the user
 * did what the label told them, it started blaming a remote allowlist they had
 * never configured. These drive the real path: open, toggle, read the label.
 */
describe('gn-settings-dialog provider status label, driven through the dialog', () => {
  const OPEN_AI_OPTION = 'option[value="open_ai"]'

  function unprobedOpenAi(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      providerType: 'open_ai',
      name: 'OpenAI',
      available: false,
      probed: false,
      requiresApiKey: true,
      hasApiKey: true,
      endpoint: 'https://api.openai.com/v1',
      models: [],
      selectedModel: null,
      ...overrides,
    }
  }

  let originalOffline: boolean
  let originalAllowlist: string[]

  beforeEach(() => {
    const store = settingsStore.getState()
    originalOffline = store.offlineMode
    originalAllowlist = store.remoteAllowlist
  })

  afterEach(() => {
    aiProvidersResult = []
    settingsStore.getState().setOfflineMode(originalOffline)
    settingsStore.getState().setRemoteAllowlist(originalAllowlist)
  })

  /** The rendered text of the OpenAI entry in the provider picker. */
  async function openAiOptionText(el: GnSettingsDialog): Promise<string> {
    await el.updateComplete
    return el.shadowRoot?.querySelector(OPEN_AI_OPTION)?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
  }

  /** Click the switch in the row whose visible name is `name`, as a user does. */
  async function clickToggle(el: GnSettingsDialog, name: string): Promise<void> {
    const row = Array.from(el.shadowRoot?.querySelectorAll('.setting-row') ?? []).find(candidate => candidate.querySelector('.setting-name')?.textContent?.trim() === name)
    expect(row, `no setting row named ${name}`).to.exist
    const toggle = row!.querySelector('gn-toggle') as
      | (HTMLElement & {
          updateComplete: Promise<unknown>
        })
      | null
    expect(toggle, `no switch in the ${name} row`).to.exist
    await toggle!.updateComplete
    const button = toggle!.shadowRoot?.querySelector('button')
    expect(button, `no button in the ${name} switch`).to.exist
    button!.click()
    await el.updateComplete
  }

  async function openDialog(): Promise<GnSettingsDialog> {
    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector(OPEN_AI_OPTION) !== null, 'the provider picker never listed OpenAI')
    return el
  }

  it('stops blaming offline mode the moment the user turns it off — and blames nothing else', async () => {
    settingsStore.getState().setOfflineMode(true)
    settingsStore.getState().setRemoteAllowlist([])
    aiProvidersResult = [unprobedOpenAi()]

    const el = await openDialog()
    expect(await openAiOptionText(el)).to.contain('(Not checked - offline)')

    // The backend has not answered again yet, so `probed` is still false. What
    // must NOT happen is the label inventing a policy to blame.
    await clickToggle(el, 'Offline Mode')

    const label = await openAiOptionText(el)
    expect(label).to.not.contain('remote allowlist')
    expect(label).to.contain('(Not checked)')
  })

  it('re-asks the backend after the switch, so the label stops saying "not checked"', async () => {
    settingsStore.getState().setOfflineMode(true)
    settingsStore.getState().setRemoteAllowlist([])
    aiProvidersResult = [unprobedOpenAi()]

    const el = await openDialog()
    expect(await openAiOptionText(el)).to.contain('(Not checked - offline)')

    // With the policy lifted the backend probes the provider for real.
    aiProvidersResult = [unprobedOpenAi({ probed: true, available: true })]
    await clickToggle(el, 'Offline Mode')

    await waitUntil(async () => (await openAiOptionText(el)).includes('(Available)'), 'the provider label never picked up the fresh backend verdict')
  })

  it('names the allowlist, and only while it is the policy in force', async () => {
    settingsStore.getState().setOfflineMode(false)
    settingsStore.getState().setRemoteAllowlist(['github.com'])
    aiProvidersResult = [unprobedOpenAi()]

    const el = await openDialog()
    expect(await openAiOptionText(el)).to.contain('(Not checked - not in your remote allowlist)')

    // Clearing the field is the other way out of this state, and it goes
    // through the same handler the Security row is bound to.
    const input = el.shadowRoot?.querySelector<HTMLInputElement>('input[placeholder="github.com, gitlab.com"]')
    expect(input, 'no remote allowlist field').to.exist
    input!.value = ''
    input!.dispatchEvent(new Event('change'))

    const label = await openAiOptionText(el)
    expect(label).to.not.contain('remote allowlist')
    expect(label).to.not.contain('offline')
    expect(label).to.contain('(Not checked)')
  })
})

describe('gn-settings-dialog progressive AI loading and UX', () => {
  let originalOffline: boolean
  let originalAllowlist: string[]

  beforeEach(() => {
    const store = settingsStore.getState()
    originalOffline = store.offlineMode
    originalAllowlist = store.remoteAllowlist
    invokedCalls = []
    aiProvidersResult = []
    activeAiProviderResult = null
    aiPromptsResult = [
      {
        key: 'commit_message',
        category: 'commits_staging',
        label: 'Commit message',
        description: 'Instructions for generating commit messages from staged diffs.',
        prompt: 'Default commit prompt',
        defaultPrompt: 'Default commit prompt',
        isCustom: false,
        protectedOutputContract: null,
      },
    ]
    getAiProvidersHandler = null
    testProviderResult = null
    testProviderError = null
  })

  afterEach(() => {
    aiProvidersResult = []
    activeAiProviderResult = null
    aiPromptsResult = [
      {
        key: 'commit_message',
        category: 'commits_staging',
        label: 'Commit message',
        description: 'Instructions for generating commit messages from staged diffs.',
        prompt: 'Default commit prompt',
        defaultPrompt: 'Default commit prompt',
        isCustom: false,
        protectedOutputContract: null,
      },
    ]
    getAiProvidersHandler = null
    invokedCalls = []
    settingsStore.getState().setOfflineMode(originalOffline)
    settingsStore.getState().setRemoteAllowlist(originalAllowlist)
  })

  it('calls get_ai_providers with { probe: false } once on open and renders API key and Copilot CLI inputs immediately', async () => {
    aiProvidersResult = [
      makeCopilot(),
      makeProvider({ providerType: 'open_ai', name: 'OpenAI' }),
      makeProvider({
        providerType: 'anthropic',
        name: 'Anthropic Claude',
        endpoint: 'https://api.anthropic.com',
      }),
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#ai-providers-section input[type="password"]') !== null, 'API key inputs did not render immediately from snapshot')
    const ledgers = Array.from(el.shadowRoot?.querySelectorAll('gn-ai-routing-ledger') ?? []) as Array<HTMLElement & { updateComplete: Promise<unknown> }>
    expect(ledgers.length).to.be.greaterThan(0)
    await Promise.all(ledgers.map(ledger => ledger.updateComplete))
    await el.updateComplete
    await new Promise(r => setTimeout(r, 0))

    const getProvidersCalls = invokedCalls.filter(c => c.command === 'get_ai_providers')
    expect(getProvidersCalls).to.deep.equal([{ command: 'get_ai_providers', args: { probe: false } }])
    const getActiveCalls = invokedCalls.filter(c => c.command === 'get_active_ai_provider')
    expect(getActiveCalls).to.have.length(1)

    const apiKeyInputs = el.shadowRoot!.querySelectorAll('#ai-providers-section input[type="password"]')
    expect(apiKeyInputs.length).to.equal(2)
    const copilotInput = el.shadowRoot!.querySelector<HTMLInputElement>('#ai-providers-section input[placeholder="copilot (PATH)"]')
    expect(copilotInput).to.exist
    expect(copilotInput!.value).to.equal('copilot')
  })

  it('triggers a single progressive probe on switching to ai-providers while keeping inputs visible and showing Checking...', async () => {
    const snapshotProviders = [makeCopilot(), makeProvider({ providerType: 'open_ai', name: 'OpenAI' })]
    let resolveProbe!: (value: unknown[]) => void
    const pendingProbe = new Promise<unknown[]>(resolve => {
      resolveProbe = resolve
    })

    getAiProvidersHandler = args => (args?.probe ? pendingProbe : snapshotProviders)

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#ai-providers-section input[type="password"]') !== null, 'snapshot inputs did not render')
    await el.updateComplete

    expect(invokedCalls.filter(c => c.command === 'get_ai_providers' && (c.args as { probe?: boolean } | undefined)?.probe === true)).to.have.length(0)

    const aiTab = el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-providers-tab')
    expect(aiTab).to.exist
    aiTab!.click()
    await el.updateComplete

    const probeCalls = invokedCalls.filter(c => c.command === 'get_ai_providers' && (c.args as { probe?: boolean } | undefined)?.probe === true)
    expect(probeCalls).to.have.length(1)

    const aiSection = el.shadowRoot!.querySelector<HTMLElement>('#ai-providers-section')
    expect(aiSection).to.exist
    expect(aiSection!.hidden).to.be.false
    expect(el.shadowRoot!.querySelector('#ai-providers-section input[type="password"]')).to.exist
    expect(el.shadowRoot!.querySelector('#ai-providers-section input[placeholder="copilot (PATH)"]')).to.exist

    const refreshBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-local-refresh-btn')
    expect(refreshBtn).to.exist
    expect(refreshBtn!.disabled).to.be.true
    expect(refreshBtn!.textContent?.trim()).to.equal('Checking...')

    resolveProbe([
      makeCopilot({
        available: true,
        probed: true,
        cliStatus: {
          state: 'authenticated',
          resolvedPath: '/usr/bin/copilot',
          accountLabel: 'octocat',
          message: null,
        },
      }),
      makeProvider({ providerType: 'open_ai', name: 'OpenAI', probed: true }),
    ])

    await waitUntil(() => el.shadowRoot?.querySelector<HTMLButtonElement>('#ai-local-refresh-btn')?.textContent?.trim() === 'Refresh', 'Refresh button did not return from Checking...')
    expect(el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-local-refresh-btn')!.disabled).to.be.false

    // Switching away and back does not re-trigger the automatic probe.
    el.shadowRoot!.querySelector<HTMLButtonElement>('#appearance-tab')?.click()
    await el.updateComplete
    aiTab!.click()
    await el.updateComplete

    expect(invokedCalls.filter(c => c.command === 'get_ai_providers' && (c.args as { probe?: boolean } | undefined)?.probe === true)).to.have.length(1)
  })

  it('shows Not checked and keeps Test enabled for unchecked Copilot CLI, disabling only when offline or allowlist blocks', async () => {
    settingsStore.getState().setOfflineMode(false)
    settingsStore.getState().setRemoteAllowlist([])
    aiProvidersResult = [makeCopilot()]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => findAiProviderCard(el, 'github_copilot') !== null, 'GitHub Copilot CLI card never rendered')
    await el.updateComplete

    const copilotCard = findAiProviderCard(el, 'github_copilot')!
    expect(copilotCard.querySelector('.ai-provider-pill')?.textContent?.trim()).to.equal('Not checked')
    expect(copilotCard.querySelector('.ai-card-footer-status')?.textContent?.trim()).to.equal('Click Test to verify Copilot CLI authentication')
    expect(providerStatusLabel(makeCopilot(), { offlineMode: false, remoteAllowlist: [] })).to.equal('(Not checked)')

    const testButton = Array.from(copilotCard.querySelectorAll('.ai-card-footer-actions button')).find(btn => btn.textContent?.trim() === 'Test') as HTMLButtonElement | undefined
    expect(testButton).to.exist
    expect(testButton!.disabled).to.be.false

    // Offline mode disables the Copilot CLI Test button.
    settingsStore.getState().setOfflineMode(true)
    const offlineEl = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => findAiProviderCard(offlineEl, 'github_copilot') !== null, 'GitHub Copilot CLI card never rendered in offline mode')
    await offlineEl.updateComplete

    const offlineTestBtn = Array.from(findAiProviderCard(offlineEl, 'github_copilot')!.querySelectorAll('.ai-card-footer-actions button')).find(btn => btn.textContent?.trim() === 'Test') as HTMLButtonElement | undefined
    expect(offlineTestBtn).to.exist
    expect(offlineTestBtn!.disabled).to.be.true

    // A remote allowlist that omits api.githubcopilot.com also disables the Test button.
    settingsStore.getState().setOfflineMode(false)
    settingsStore.getState().setRemoteAllowlist(['github.com'])
    const allowlistEl = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => findAiProviderCard(allowlistEl, 'github_copilot') !== null, 'GitHub Copilot CLI card never rendered with allowlist')
    await allowlistEl.updateComplete

    const allowlistTestBtn = Array.from(findAiProviderCard(allowlistEl, 'github_copilot')!.querySelectorAll('.ai-card-footer-actions button')).find(btn => btn.textContent?.trim() === 'Test') as HTMLButtonElement | undefined
    expect(allowlistTestBtn).to.exist
    expect(allowlistTestBtn!.disabled).to.be.true
  })

  it('syncs #ai-provider-select value when activeProvider and aiProviders arrive in the same update', async () => {
    aiProvidersResult = [
      makeProvider({
        providerType: 'ollama',
        name: 'Ollama',
        requiresApiKey: false,
        probed: true,
        available: true,
        endpoint: 'http://localhost:11434',
      }),
      makeProvider({
        providerType: 'anthropic',
        name: 'Anthropic Claude',
        hasApiKey: true,
        probed: true,
        available: true,
        endpoint: 'https://api.anthropic.com',
      }),
      makeCopilot(),
    ]
    activeAiProviderResult = 'anthropic'

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#ai-provider-select option[value="anthropic"]') !== null, '#ai-provider-select options never rendered')
    await el.updateComplete

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('#ai-provider-select')
    expect(select).to.exist
    expect(select!.value).to.equal('anthropic')
  })

  it('renders Copilot CLI model selector with probed models and syncs selectedModel', async () => {
    aiProvidersResult = [
      makeCopilot({
        available: true,
        probed: true,
        models: ['auto', 'claude-sonnet-5.5', 'claude-haiku-5.5'],
        selectedModel: 'claude-haiku-5.5',
      }),
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#copilot-model-select') !== null, '#copilot-model-select never rendered')
    await el.updateComplete

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-model-select')
    expect(select).to.exist
    expect(Array.from(select!.options).map(o => o.value)).to.deep.equal(['', 'auto', 'claude-sonnet-5.5', 'claude-haiku-5.5'])
    expect(select!.value).to.equal('claude-haiku-5.5')
  })

  it('preserves saved Copilot CLI selectedModel in #copilot-model-select before probing', async () => {
    aiProvidersResult = [
      makeCopilot({
        probed: false,
        models: [],
        selectedModel: 'gpt-5.3-codex',
      }),
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#copilot-model-select') !== null, '#copilot-model-select never rendered')
    await el.updateComplete

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-model-select')
    expect(select).to.exist
    expect(Array.from(select!.options).map(o => o.value)).to.deep.equal(['', 'gpt-5.3-codex'])
    expect(select!.value).to.equal('gpt-5.3-codex')
  })

  it('persists Copilot CLI model changes and clears to null on default selection', async () => {
    aiProvidersResult = [
      makeCopilot({
        available: true,
        probed: true,
        models: ['auto', 'claude-haiku-5.5'],
        selectedModel: null,
      }),
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#copilot-model-select') !== null, '#copilot-model-select never rendered')
    await el.updateComplete

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-model-select')!
    let settingsChangedCount = 0
    const listener = () => {
      settingsChangedCount += 1
    }
    window.addEventListener('ai-settings-changed', listener)
    try {
      select.value = 'claude-haiku-5.5'
      select.dispatchEvent(new Event('change'))

      await waitUntil(() => settingsChangedCount === 1, 'ai-settings-changed was not dispatched after setting Copilot model')
      const setCall = invokedCalls.find(c => c.command === 'set_ai_model')
      expect(setCall?.args).to.deep.equal({
        providerType: 'github_copilot',
        model: 'claude-haiku-5.5',
      })

      invokedCalls = []
      select.value = ''
      select.dispatchEvent(new Event('change'))
      await waitUntil(() => settingsChangedCount === 2, 'ai-settings-changed was not dispatched after resetting Copilot model')
      const clearCall = invokedCalls.find(c => c.command === 'set_ai_model')
      expect(clearCall?.args).to.deep.equal({
        providerType: 'github_copilot',
        model: null,
      })
    } finally {
      window.removeEventListener('ai-settings-changed', listener)
    }
  })

  it('renders #copilot-effort-select and #copilot-context-select dynamically using defaultModel and disables them for unsupported models', async () => {
    const capabilities = {
      'claude-sonnet-4.6': {
        effortLevels: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
        contextTiers: [
          { value: '200k', name: '200K' },
          { value: '936k', name: '936K' },
          { value: '1m', name: '1M' },
        ],
      },
      auto: {
        effortLevels: [],
        contextTiers: [],
      },
      'claude-haiku-4.5': {
        effortLevels: [],
        contextTiers: [],
      },
    }

    aiProvidersResult = [
      makeCopilot({
        available: true,
        probed: true,
        models: ['auto', 'claude-sonnet-4.6', 'claude-haiku-4.5'],
        selectedModel: null,
        defaultModel: 'claude-sonnet-4.6',
        modelCapabilities: capabilities,
      }),
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#copilot-effort-select') !== null, '#copilot-effort-select never rendered')
    await el.updateComplete

    const effortSelect = el.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-effort-select')!
    const contextSelect = el.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-context-select')!
    expect(effortSelect.disabled).to.be.false
    expect(Array.from(effortSelect.options).map(o => o.value)).to.deep.equal(['', 'low', 'medium', 'high'])
    expect(contextSelect.disabled).to.be.false
    expect(Array.from(contextSelect.options).map(o => o.value)).to.deep.equal(['', '200k', '936k', '1m'])
    expect(Array.from(contextSelect.options).map(o => o.textContent!.trim())).to.deep.equal(['Default', '200K', '936K', '1M'])

    for (const unsupportedModel of ['auto', 'claude-haiku-4.5']) {
      aiProvidersResult = [
        makeCopilot({
          available: true,
          probed: true,
          models: ['auto', 'claude-sonnet-4.6', 'claude-haiku-4.5'],
          selectedModel: unsupportedModel,
          defaultModel: 'claude-sonnet-4.6',
          modelCapabilities: capabilities,
        }),
      ]
      const unsupportedEl = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
      await waitUntil(() => unsupportedEl.shadowRoot?.querySelector('#copilot-effort-select') !== null, '#copilot-effort-select never rendered')
      await unsupportedEl.updateComplete

      const disabledEffort = unsupportedEl.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-effort-select')!
      const disabledContext = unsupportedEl.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-context-select')!
      expect(disabledEffort.disabled).to.be.true
      expect(Array.from(disabledEffort.options).map(o => o.value)).to.deep.equal([''])
      expect(disabledContext.disabled).to.be.true
      expect(Array.from(disabledContext.options).map(o => o.value)).to.deep.equal([''])
    }
  })

  it('persists Copilot CLI reasoning effort and context tier changes via IPC and resets to null on Default', async () => {
    aiProvidersResult = [
      makeCopilot({
        available: true,
        probed: true,
        models: ['claude-sonnet-4.6'],
        selectedModel: 'claude-sonnet-4.6',
        modelCapabilities: {
          'claude-sonnet-4.6': {
            effortLevels: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
            contextTiers: [
              { value: '200k', name: '200K' },
              { value: '936k', name: '936K' },
            ],
          },
        },
      }),
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#copilot-effort-select') !== null, '#copilot-effort-select never rendered')
    await el.updateComplete

    let settingsChangedCount = 0
    const listener = () => {
      settingsChangedCount += 1
    }
    window.addEventListener('ai-settings-changed', listener)
    try {
      const effortSelect = el.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-effort-select')!
      effortSelect.value = 'high'
      effortSelect.dispatchEvent(new Event('change'))
      await waitUntil(() => settingsChangedCount === 1, 'ai-settings-changed was not dispatched after setting Copilot effort')
      expect(invokedCalls.find(c => c.command === 'set_ai_reasoning_effort')?.args).to.deep.equal({
        providerType: 'github_copilot',
        effort: 'high',
      })

      invokedCalls = []
      effortSelect.value = ''
      effortSelect.dispatchEvent(new Event('change'))
      await waitUntil(() => settingsChangedCount === 2, 'ai-settings-changed was not dispatched after resetting Copilot effort')
      expect(invokedCalls.find(c => c.command === 'set_ai_reasoning_effort')?.args).to.deep.equal({
        providerType: 'github_copilot',
        effort: null,
      })

      invokedCalls = []
      const contextSelect = el.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-context-select')!
      contextSelect.value = '936k'
      contextSelect.dispatchEvent(new Event('change'))
      await waitUntil(() => settingsChangedCount === 3, 'ai-settings-changed was not dispatched after setting Copilot context tier')
      expect(invokedCalls.find(c => c.command === 'set_ai_context_tier')?.args).to.deep.equal({
        providerType: 'github_copilot',
        contextTier: '936k',
      })

      invokedCalls = []
      contextSelect.value = ''
      contextSelect.dispatchEvent(new Event('change'))
      await waitUntil(() => settingsChangedCount === 4, 'ai-settings-changed was not dispatched after resetting Copilot context tier')
      expect(invokedCalls.find(c => c.command === 'set_ai_context_tier')?.args).to.deep.equal({
        providerType: 'github_copilot',
        contextTier: null,
      })
    } finally {
      window.removeEventListener('ai-settings-changed', listener)
    }
  })

  it('preserves Copilot CLI effort and context tier pre-probe and clears incompatible values post-probe on model switch', async () => {
    aiProvidersResult = [
      makeCopilot({
        probed: false,
        models: [],
        selectedModel: 'claude-opus-4.6',
        selectedReasoningEffort: 'xhigh',
        selectedContextTier: '1m',
      }),
    ]

    const preProbeEl = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => preProbeEl.shadowRoot?.querySelector('#copilot-effort-select') !== null, '#copilot-effort-select never rendered pre-probe')
    await preProbeEl.updateComplete

    const preEffort = preProbeEl.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-effort-select')!
    const preContext = preProbeEl.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-context-select')!
    expect(preEffort.disabled).to.be.true
    expect(Array.from(preEffort.options).map(o => o.value)).to.deep.equal(['', 'xhigh'])
    expect(preEffort.value).to.equal('xhigh')
    expect(preContext.disabled).to.be.true
    expect(Array.from(preContext.options).map(o => o.value)).to.deep.equal(['', '1m'])
    expect(preContext.value).to.equal('1m')

    invokedCalls = []
    await (preProbeEl as unknown as { handleModelChange: (providerType: string, model: string) => Promise<void> }).handleModelChange('github_copilot', 'claude-haiku-4.5')
    expect(invokedCalls.find(c => c.command === 'set_ai_model')?.args).to.deep.equal({
      providerType: 'github_copilot',
      model: 'claude-haiku-4.5',
    })
    expect(invokedCalls.some(c => c.command === 'set_ai_reasoning_effort')).to.be.false
    expect(invokedCalls.some(c => c.command === 'set_ai_context_tier')).to.be.false

    aiProvidersResult = [
      makeCopilot({
        available: true,
        probed: true,
        models: ['claude-opus-4.6', 'claude-haiku-4.5'],
        selectedModel: 'claude-opus-4.6',
        selectedReasoningEffort: 'xhigh',
        selectedContextTier: '1m',
        modelCapabilities: {
          'claude-opus-4.6': {
            effortLevels: [{ value: 'xhigh', name: 'Extra High' }],
            contextTiers: [{ value: '1m', name: '1M' }],
          },
          'claude-haiku-4.5': {
            effortLevels: [],
            contextTiers: [],
          },
        },
      }),
    ]

    const probedEl = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => probedEl.shadowRoot?.querySelector('#copilot-model-select option[value="claude-haiku-4.5"]') !== null, 'Copilot model options never rendered')
    await probedEl.updateComplete

    invokedCalls = []
    let settingsChanged = false
    const listener = () => {
      settingsChanged = true
    }
    window.addEventListener('ai-settings-changed', listener, { once: true })
    try {
      const modelSelect = probedEl.shadowRoot!.querySelector<HTMLSelectElement>('#copilot-model-select')!
      modelSelect.value = 'claude-haiku-4.5'
      modelSelect.dispatchEvent(new Event('change'))

      await waitUntil(() => settingsChanged, 'ai-settings-changed was not dispatched on post-probe model switch')
      expect(invokedCalls.find(c => c.command === 'set_ai_model')?.args).to.deep.equal({
        providerType: 'github_copilot',
        model: 'claude-haiku-4.5',
      })
      expect(invokedCalls.find(c => c.command === 'set_ai_reasoning_effort')?.args).to.deep.equal({
        providerType: 'github_copilot',
        effort: null,
      })
      expect(invokedCalls.find(c => c.command === 'set_ai_context_tier')?.args).to.deep.equal({
        providerType: 'github_copilot',
        contextTier: null,
      })
    } finally {
      window.removeEventListener('ai-settings-changed', listener)
    }
  })

  it('renders #ai-effort-select-<provider> for API key providers (OpenAI, Anthropic, Gemini, Z.AI, DeepSeek) and persists changes', async () => {
    aiProvidersResult = [
      makeProvider({
        providerType: 'open_ai',
        name: 'OpenAI',
        available: true,
        probed: true,
        hasApiKey: true,
        selectedReasoningEffort: 'high',
      }),
      makeProvider({
        providerType: 'anthropic',
        name: 'Anthropic Claude',
        available: true,
        probed: true,
        hasApiKey: true,
        endpoint: 'https://api.anthropic.com',
        selectedReasoningEffort: 'max',
      }),
      makeProvider({
        providerType: 'google_gemini',
        name: 'Google Gemini',
        available: true,
        probed: true,
        hasApiKey: true,
        endpoint: 'https://generativelanguage.googleapis.com',
        selectedReasoningEffort: 'minimal',
      }),
      makeProvider({
        providerType: 'zai',
        name: 'Z.AI',
        available: true,
        probed: true,
        hasApiKey: true,
        endpoint: 'https://api.z.ai/api/paas/v4',
        selectedReasoningEffort: 'high',
      }),
      makeProvider({
        providerType: 'deepseek',
        name: 'DeepSeek',
        available: true,
        probed: true,
        hasApiKey: true,
        endpoint: 'https://api.deepseek.com',
        selectedReasoningEffort: 'max',
      }),
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#ai-effort-select-deepseek') !== null, 'API key effort selects did not render')
    await el.updateComplete

    const openAiEffort = el.shadowRoot!.querySelector<HTMLSelectElement>('#ai-effort-select-open_ai')!
    expect(Array.from(openAiEffort.options).map(o => o.value)).to.deep.equal(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'])
    expect(openAiEffort.value).to.equal('high')

    const anthropicEffort = el.shadowRoot!.querySelector<HTMLSelectElement>('#ai-effort-select-anthropic')!
    expect(Array.from(anthropicEffort.options).map(o => o.value)).to.deep.equal(['', 'low', 'medium', 'high', 'xhigh', 'max'])
    expect(anthropicEffort.value).to.equal('max')

    const geminiEffort = el.shadowRoot!.querySelector<HTMLSelectElement>('#ai-effort-select-google_gemini')!
    expect(Array.from(geminiEffort.options).map(o => o.value)).to.deep.equal(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'])
    expect(geminiEffort.value).to.equal('minimal')

    const zaiEffort = el.shadowRoot!.querySelector<HTMLSelectElement>('#ai-effort-select-zai')!
    expect(Array.from(zaiEffort.options).map(o => o.value)).to.deep.equal(['', 'low', 'high', 'max'])
    expect(zaiEffort.value).to.equal('high')

    const deepseekEffort = el.shadowRoot!.querySelector<HTMLSelectElement>('#ai-effort-select-deepseek')!
    expect(Array.from(deepseekEffort.options).map(o => o.value)).to.deep.equal(['', 'none', 'low', 'high', 'max'])
    expect(deepseekEffort.value).to.equal('max')

    let settingsChangedCount = 0
    const listener = () => {
      settingsChangedCount += 1
    }
    window.addEventListener('ai-settings-changed', listener)
    try {
      invokedCalls = []
      anthropicEffort.value = 'medium'
      anthropicEffort.dispatchEvent(new Event('change'))
      await waitUntil(() => settingsChangedCount === 1, 'ai-settings-changed was not dispatched for Anthropic effort')
      expect(invokedCalls.find(c => c.command === 'set_ai_reasoning_effort')?.args).to.deep.equal({
        providerType: 'anthropic',
        effort: 'medium',
      })

      invokedCalls = []
      openAiEffort.value = ''
      openAiEffort.dispatchEvent(new Event('change'))
      await waitUntil(() => settingsChangedCount === 2, 'ai-settings-changed was not dispatched for OpenAI effort reset')
      expect(invokedCalls.find(c => c.command === 'set_ai_reasoning_effort')?.args).to.deep.equal({
        providerType: 'open_ai',
        effort: null,
      })
    } finally {
      window.removeEventListener('ai-settings-changed', listener)
    }
  })

  it('pre-fills default commit prompt, saves edits, and resets to default in AI Prompts settings', async () => {
    aiPromptsResult = [
      {
        key: 'commit_message',
        category: 'commits_staging',
        label: 'Commit message',
        description: 'Instructions for generating commit messages from staged diffs.',
        prompt: 'Generate a concise git commit message for the following diff.',
        defaultPrompt: 'Generate a concise git commit message for the following diff.',
        isCustom: false,
        protectedOutputContract: null,
      },
    ]
    aiProvidersResult = [makeCopilot()]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-tab')!.click()
    await el.updateComplete

    const promptsPanel = el.shadowRoot!.querySelector<HTMLElement & { updateComplete: Promise<unknown> }>('gn-ai-prompts-panel')!
    expect(promptsPanel).to.exist
    await waitUntil(() => promptsPanel.shadowRoot?.querySelector('#ai-prompt-header-commit_message') !== null, 'commit_message prompt card did not render')

    promptsPanel.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompt-header-commit_message')!.click()
    await promptsPanel.updateComplete

    const textarea = promptsPanel.shadowRoot!.querySelector<HTMLTextAreaElement>('#ai-prompt-input-commit_message')!
    const saveBtn = promptsPanel.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompt-save-commit_message')!
    const resetBtn = promptsPanel.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompt-reset-commit_message')!
    expect(textarea.value).to.equal('Generate a concise git commit message for the following diff.')
    expect(resetBtn.disabled).to.be.true
    expect(textarea.getAttribute('placeholder')).to.be.null

    textarea.value = '  Custom prompt with detailed bullet points.  '
    textarea.dispatchEvent(new Event('input'))
    await promptsPanel.updateComplete
    expect(resetBtn.disabled).to.be.false

    invokedCalls = []
    saveBtn.click()
    await waitUntil(() => promptsPanel.shadowRoot?.querySelector('#ai-prompt-card-commit_message .ai-prompt-custom-badge') !== null && !resetBtn.disabled, 'commit_message save did not finish')
    expect(invokedCalls.find(c => c.command === 'set_ai_prompt')?.args).to.deep.equal({
      key: 'commit_message',
      prompt: 'Custom prompt with detailed bullet points.',
    })

    invokedCalls = []
    resetBtn.click()
    await waitUntil(() => textarea.value === 'Generate a concise git commit message for the following diff.', 'textarea did not restore default prompt after clicking Reset to Default')
    expect(invokedCalls.find(c => c.command === 'set_ai_prompt')?.args).to.deep.equal({
      key: 'commit_message',
      prompt: null,
    })
    expect(resetBtn.disabled).to.be.true
  })

  it('renders the 4 AI sections under a non-interactive AI header and skips it during keyboard navigation', async () => {
    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await el.updateComplete

    const groupLabel = el.shadowRoot!.querySelector<HTMLElement>('.settings-nav-group-label')
    expect(groupLabel).to.exist
    expect(groupLabel!.getAttribute('aria-hidden')).to.equal('true')
    expect(groupLabel!.textContent?.trim()).to.equal('AI')

    const nestedTabs = Array.from(el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.settings-tab-nested'))
    expect(nestedTabs.map(tab => tab.id)).to.deep.equal(['ai-providers-tab', 'ai-routing-tab', 'ai-prompts-tab', 'ai-logs-tab'])

    expect(el.shadowRoot!.querySelector('.ai-subtabs')).to.be.null
    expect(el.shadowRoot!.querySelector('#ai-features-section')).to.be.null

    const behaviorTab = el.shadowRoot!.querySelector<HTMLButtonElement>('#behavior-tab')!
    behaviorTab.click()
    await el.updateComplete

    const sidebar = el.shadowRoot!.querySelector<HTMLElement>('.settings-sidebar')!
    sidebar.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('#ai-providers-tab')?.getAttribute('aria-selected')).to.equal('true')

    sidebar.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('#ai-routing-tab')?.getAttribute('aria-selected')).to.equal('true')

    sidebar.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('#ai-providers-tab')?.getAttribute('aria-selected')).to.equal('true')

    sidebar.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('#behavior-tab')?.getAttribute('aria-selected')).to.equal('true')
  })

  it('redirects legacy focusSection ai-features to ai-providers and triggers a single progressive probe', async () => {
    aiProvidersResult = [makeCopilot(), makeProvider({ providerType: 'open_ai', name: 'OpenAI' })]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog focussection="ai-features"></gn-settings-dialog>`)
    await el.updateComplete

    expect(el.shadowRoot!.querySelector('#ai-providers-tab')?.getAttribute('aria-selected')).to.equal('true')
    expect(el.shadowRoot!.querySelector<HTMLElement>('#ai-providers-section')?.hidden).to.be.false

    const probeCalls = invokedCalls.filter(c => c.command === 'get_ai_providers' && (c.args as { probe?: boolean } | undefined)?.probe === true)
    expect(probeCalls).to.have.length(1)
    expect(invokedCalls.filter(c => c.command === 'get_ai_providers')).to.have.length(1)

    // Updating focusSection dynamically also keeps a single probe total.
    el.focusSection = 'ai-routing'
    await el.updateComplete
    expect(invokedCalls.filter(c => c.command === 'get_ai_providers' && (c.args as { probe?: boolean } | undefined)?.probe === true)).to.have.length(1)
  })

  it('triggers a single progressive probe when focusSection changes to ai-features after initial open', async () => {
    aiProvidersResult = [makeCopilot(), makeProvider({ providerType: 'open_ai', name: 'OpenAI' })]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#ai-providers-section input[type="password"]') !== null, 'snapshot inputs did not render')
    expect(invokedCalls.filter(c => c.command === 'get_ai_providers' && (c.args as { probe?: boolean } | undefined)?.probe === true)).to.have.length(0)

    el.focusSection = 'ai-features'
    await el.updateComplete

    expect(el.shadowRoot!.querySelector('#ai-providers-tab')?.getAttribute('aria-selected')).to.equal('true')
    expect(el.shadowRoot!.querySelector<HTMLElement>('#ai-providers-section')?.hidden).to.be.false
    expect(invokedCalls.filter(c => c.command === 'get_ai_providers' && (c.args as { probe?: boolean } | undefined)?.probe === true)).to.have.length(1)
  })
})

describe('gn-settings-dialog DeepSeek and Z.AI providers', () => {
  afterEach(() => {
    aiProvidersResult = []
    activeAiProviderResult = null
    getAiProvidersHandler = null
    invokedCalls = []
    testProviderResult = null
    testProviderError = null
  })

  it('renders DeepSeek and Z.AI, switches Z.AI billing mode, clears typed API key, and updates endpoint', async () => {
    let currentZaiBillingMode: 'standard' | 'coding_plan' = 'standard'
    let currentZaiEndpoint = 'https://api.z.ai/api/paas/v4'
    let currentZaiHasKey = true

    getAiProvidersHandler = () => [
      {
        providerType: 'deepseek',
        name: 'DeepSeek',
        available: false,
        probed: false,
        requiresApiKey: true,
        hasApiKey: false,
        endpoint: 'https://api.deepseek.com',
        models: [],
        selectedModel: null,
      },
      {
        providerType: 'zai',
        name: 'Z.AI',
        available: currentZaiHasKey,
        probed: true,
        requiresApiKey: true,
        hasApiKey: currentZaiHasKey,
        endpoint: currentZaiEndpoint,
        models: [],
        selectedModel: 'glm-5.3-flash',
        billingMode: currentZaiBillingMode,
      },
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#zai-billing-mode-select') !== null, 'Z.AI billing mode select did not render')
    await el.updateComplete

    const providerSelect = el.shadowRoot!.querySelector<HTMLSelectElement>('#ai-provider-select')!
    expect(Array.from(providerSelect.options).map(o => o.value)).to.include.members(['deepseek', 'zai'])

    const billingSelect = el.shadowRoot!.querySelector<HTMLSelectElement>('#zai-billing-mode-select')!
    expect(billingSelect.value).to.equal('standard')
    expect(el.shadowRoot!.textContent).to.include('Endpoint: https://api.z.ai/api/paas/v4')

    const passwordInputs = el.shadowRoot!.querySelectorAll<HTMLInputElement>('#ai-providers-section input[type="password"]')
    expect(passwordInputs.length).to.equal(2)
    passwordInputs[1].value = 'zai-standard-key'
    passwordInputs[1].dispatchEvent(new Event('input'))
    await el.updateComplete
    expect(passwordInputs[1].value).to.equal('zai-standard-key')

    invokedCalls = []
    currentZaiBillingMode = 'coding_plan'
    currentZaiEndpoint = 'https://api.z.ai/api/coding/paas/v4'
    currentZaiHasKey = false

    billingSelect.value = 'coding_plan'
    billingSelect.dispatchEvent(new Event('change'))

    await waitUntil(() => invokedCalls.some(c => c.command === 'set_ai_billing_mode'), 'set_ai_billing_mode was not invoked')
    expect(invokedCalls.find(c => c.command === 'set_ai_billing_mode')?.args).to.deep.equal({
      providerType: 'zai',
      billingMode: 'coding_plan',
    })

    await waitUntil(() => el.shadowRoot?.textContent?.includes('Endpoint: https://api.z.ai/api/coding/paas/v4') ?? false, 'Z.AI endpoint did not update after billing mode change')
    expect(passwordInputs[1].value).to.equal('')
  })

  it('supports DeepSeek preset selection, API model options, and manual custom model ID entry', async () => {
    aiProvidersResult = [
      {
        providerType: 'deepseek',
        name: 'DeepSeek',
        available: true,
        probed: true,
        requiresApiKey: true,
        hasApiKey: true,
        endpoint: 'https://api.deepseek.com',
        models: [],
        selectedModel: null,
      },
      {
        providerType: 'zai',
        name: 'Z.AI',
        available: true,
        probed: true,
        requiresApiKey: true,
        hasApiKey: true,
        endpoint: 'https://api.z.ai/api/paas/v4',
        models: ['glm-5.3-flash', 'glm-5.3-flash-air'],
        selectedModel: 'glm-5.3-flash',
        billingMode: 'standard',
      },
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#ai-model-select-deepseek') !== null, 'DeepSeek model select did not render')
    await el.updateComplete

    const deepseekSelect = el.shadowRoot!.querySelector<HTMLSelectElement>('#ai-model-select-deepseek')!
    expect(Array.from(deepseekSelect.options).map(o => o.value)).to.deep.equal(['', 'deepseek-flash', 'deepseek-v4-pro'])

    const zaiSelect = el.shadowRoot!.querySelector<HTMLSelectElement>('#ai-model-select-zai')!
    expect(Array.from(zaiSelect.options).map(o => o.value)).to.deep.equal(['', 'glm-5.3-flash', 'glm-5.3-flash-air'])

    invokedCalls = []
    deepseekSelect.value = 'deepseek-v4-pro'
    deepseekSelect.dispatchEvent(new Event('change'))
    await waitUntil(() => invokedCalls.some(c => c.command === 'set_ai_model') && invokedCalls.some(c => c.command === 'get_ai_providers'), 'set_ai_model and reload get_ai_providers did not complete on preset select')
    await el.updateComplete
    expect(invokedCalls.find(c => c.command === 'set_ai_model')?.args).to.deep.equal({
      providerType: 'deepseek',
      model: 'deepseek-v4-pro',
    })

    invokedCalls = []
    const deepseekCard = findAiProviderCard(el, 'deepseek')!
    const customIdBtn = Array.from(deepseekCard.querySelectorAll<HTMLButtonElement>('button.ai-link-btn')).find(btn => btn.textContent?.trim() === 'Custom ID')
    expect(customIdBtn).to.exist
    customIdBtn!.click()
    await el.updateComplete

    const manualInput = el.shadowRoot!.querySelector<HTMLInputElement>('#ai-model-input-deepseek')!
    expect(manualInput).to.exist
    manualInput.value = 'deepseek-custom-r1'
    manualInput.dispatchEvent(new Event('input'))
    await el.updateComplete
    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-model-save-deepseek')!.click()

    await waitUntil(() => invokedCalls.some(c => c.command === 'set_ai_model'), 'set_ai_model was not invoked on manual model save')
    expect(invokedCalls.find(c => c.command === 'set_ai_model')?.args).to.deep.equal({
      providerType: 'deepseek',
      model: 'deepseek-custom-r1',
    })

    const usePresetBtn = Array.from(deepseekCard.querySelectorAll<HTMLButtonElement>('button.ai-link-btn')).find(btn => btn.textContent?.trim() === 'Use preset')
    expect(usePresetBtn).to.exist
    usePresetBtn!.click()
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('#ai-model-select-deepseek')).to.exist
    expect(el.shadowRoot!.querySelector('#ai-model-input-deepseek')).to.be.null
  })

  it('removes an API key via the Remove button and displays provider keyError', async () => {
    aiProvidersResult = [
      {
        providerType: 'deepseek',
        name: 'DeepSeek',
        available: false,
        probed: false,
        requiresApiKey: true,
        hasApiKey: true,
        keyError: 'Keyring access denied',
        endpoint: 'https://api.deepseek.com',
        models: [],
        selectedModel: null,
      },
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#ai-key-remove-deepseek') !== null, 'Remove API key button did not render')
    await el.updateComplete

    expect(el.shadowRoot!.textContent).to.include('Keyring access denied')

    invokedCalls = []
    el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-key-remove-deepseek')!.click()
    await waitUntil(() => invokedCalls.some(c => c.command === 'set_ai_api_key'), 'set_ai_api_key was not invoked on Remove')
    expect(invokedCalls.find(c => c.command === 'set_ai_api_key')?.args).to.deep.equal({
      providerType: 'deepseek',
      apiKey: null,
    })
  })

  it('preserves specific backend error messages during handleTestProvider', async () => {
    aiProvidersResult = [
      {
        providerType: 'deepseek',
        name: 'DeepSeek',
        available: false,
        probed: true,
        requiresApiKey: true,
        hasApiKey: true,
        endpoint: 'https://api.deepseek.com',
        models: [],
        selectedModel: null,
      },
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await el.updateComplete

    testProviderError = 'DeepSeek insufficient balance (HTTP 402): Please top up your account.'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleTestProvider('deepseek')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).aiError).to.equal('DeepSeek insufficient balance (HTTP 402): Please top up your account.')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).providerTestStatus['deepseek']).to.equal('failed')
  })

  it('keeps provider accordion exclusive, expanding the clicked provider and collapsing the previous one', async () => {
    activeAiProviderResult = 'open_ai'
    aiProvidersResult = [makeProvider({ providerType: 'open_ai', name: 'OpenAI' }), makeProvider({ providerType: 'anthropic', name: 'Anthropic Claude', endpoint: 'https://api.anthropic.com' })]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => findAiProviderCard(el, 'open_ai') !== null, 'OpenAI card never rendered')
    await el.updateComplete

    const openAiCard = findAiProviderCard(el, 'open_ai')!
    const anthropicCard = findAiProviderCard(el, 'anthropic')!
    const openAiContent = openAiCard.querySelector<HTMLElement>('.ai-accordion-content')!
    const anthropicContent = anthropicCard.querySelector<HTMLElement>('.ai-accordion-content')!

    expect(openAiCard.getAttribute('data-open')).to.equal('true')
    expect(openAiContent.inert).to.be.false
    expect(anthropicCard.getAttribute('data-open')).to.equal('false')
    expect(anthropicContent.inert).to.be.true

    anthropicCard.querySelector<HTMLButtonElement>('.ai-provider-card-header')!.click()
    await el.updateComplete

    expect(anthropicCard.getAttribute('data-open')).to.equal('true')
    expect(anthropicContent.inert).to.be.false
    expect(openAiCard.getAttribute('data-open')).to.equal('false')
    expect(openAiContent.inert).to.be.true
  })

  it('toggles API key visibility between password and text on Show/Hide click', async () => {
    aiProvidersResult = [makeProvider({ providerType: 'open_ai', name: 'OpenAI' })]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await waitUntil(() => el.shadowRoot?.querySelector('#ai-key-input-open_ai') !== null, 'OpenAI API key input never rendered')
    await el.updateComplete

    const openAiCard = findAiProviderCard(el, 'open_ai')!
    const keyInput = openAiCard.querySelector<HTMLInputElement>('#ai-key-input-open_ai')!
    const revealBtn = openAiCard.querySelector<HTMLButtonElement>('.ai-reveal-btn')!

    expect(keyInput.type).to.equal('password')
    expect(revealBtn.textContent?.trim()).to.equal('Show')

    revealBtn.click()
    await el.updateComplete

    expect(keyInput.type).to.equal('text')
    expect(revealBtn.textContent?.trim()).to.equal('Hide')

    revealBtn.click()
    await el.updateComplete

    expect(keyInput.type).to.equal('password')
    expect(revealBtn.textContent?.trim()).to.equal('Show')
  })

  it('preserves unsaved commit prompt draft when switching AI settings sections', async () => {
    aiProvidersResult = [makeProvider({ providerType: 'open_ai', name: 'OpenAI' })]
    aiPromptsResult = [
      {
        key: 'commit_message',
        category: 'commits_staging',
        label: 'Commit message',
        description: 'Instructions for generating commit messages from staged diffs.',
        prompt: 'Default commit prompt',
        defaultPrompt: 'Default commit prompt',
        isCustom: false,
        protectedOutputContract: null,
      },
    ]

    const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await el.updateComplete

    const providersTab = el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-providers-tab')!
    const routingTab = el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-routing-tab')!
    const promptsTab = el.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompts-tab')!

    const providersSection = el.shadowRoot!.querySelector<HTMLElement>('#ai-providers-section')!
    const routingSection = el.shadowRoot!.querySelector<HTMLElement>('#ai-routing-section')!
    const promptsSection = el.shadowRoot!.querySelector<HTMLElement>('#ai-prompts-section')!

    promptsTab.click()
    await el.updateComplete
    expect(promptsSection.hidden).to.be.false
    expect(providersSection.hidden).to.be.true

    const promptsPanel = el.shadowRoot!.querySelector<HTMLElement & { updateComplete: Promise<unknown> }>('gn-ai-prompts-panel')!
    await waitUntil(() => promptsPanel.shadowRoot?.querySelector('#ai-prompt-header-commit_message') !== null, 'Commit prompt card never rendered')
    promptsPanel.shadowRoot!.querySelector<HTMLButtonElement>('#ai-prompt-header-commit_message')!.click()
    await promptsPanel.updateComplete

    const promptInput = promptsPanel.shadowRoot!.querySelector<HTMLTextAreaElement>('#ai-prompt-input-commit_message')!
    promptInput.value = 'Custom draft commit prompt'
    promptInput.dispatchEvent(new Event('input'))
    await promptsPanel.updateComplete

    routingTab.click()
    await el.updateComplete
    expect(routingSection.hidden).to.be.false
    expect(promptsSection.hidden).to.be.true

    providersTab.click()
    await el.updateComplete
    expect(providersSection.hidden).to.be.false
    expect(routingSection.hidden).to.be.true

    promptsTab.click()
    await el.updateComplete
    expect(promptsSection.hidden).to.be.false
    expect(promptsPanel.shadowRoot!.querySelector<HTMLTextAreaElement>('#ai-prompt-input-commit_message')!.value).to.equal('Custom draft commit prompt')
  })
})
