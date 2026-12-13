/**
 * System Git Accounts Dialog Tests
 *
 * Covers dynamic multi-provider CLI tab rendering (including future `glab`/`az`),
 * `gh` account details (active/inactive/scopes/invalid), switching active account,
 * PAT and Web/Device Flow login with one-time code + cancellation on button and
 * modal close, confirmed logout, uninstalled CLI state without breaking HTTPS tab,
 * host discovery via `inspectRegisteredRepositoriesAuth` (and fallback on error),
 * HTTPS credential inspect/save/erase (with username), and `import-to-profiles`.
 */

import { expect, fixture, html } from '@open-wc/testing'
import { SYSTEM_CLI_LOGIN_EVENT, type SystemCliLoginEvent, type SystemCliProviderStatus, type SystemGitCredentialEntry, type SystemGitCredentialOverview } from '../../../services/system-accounts.service.ts'
import { repositoryStore } from '../../../stores/repository.store.ts'
import { settingsStore } from '../../../stores/settings.store.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import { unifiedProfileStore } from '../../../stores/unified-profile.store.ts'
import type { GnSystemAccountsDialog, ImportToProfilesDetail } from '../gn-system-accounts-dialog.ts'
import '../gn-system-accounts-dialog.ts'

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

interface InvokedCall {
  command: string
  args?: unknown
}

let mockProviders: SystemCliProviderStatus[] = []
let mockHttpsOverview: SystemGitCredentialOverview = {
  configuredHelpers: ['manager'],
  gcmAvailable: true,
  gcmVersion: '2.5.0',
  entries: [],
}
let mockCustomCredentials: Map<string, SystemGitCredentialEntry> = new Map()
let mockRegisteredRepos: Array<{
  path: string
  name: string
  sources: string[]
  existsOnDisk: boolean
  isValidRepo: boolean
  assignedProfileId: string | null
  effectiveProfileId: string | null
  effectiveProfileName: string | null
  overrideConfig: null
  remotes: Array<{
    remoteName: string
    remoteUrl: string
    pushUrl: string | null
    hasSeparatePushUrl: boolean
    protocol: 'https' | 'ssh' | 'other'
    effectiveTransport: 'https' | 'ssh' | 'unknown'
    policy: 'auto'
    credentialSource: 'none'
    decisionReason: null
    sshHostDetails: null
    effectiveSshKeyPath: null
    canonicalHttpsUrl: null
    suggestedSshUrl: null
    profileSshHostAlias: null
    fallbackAvailable: false
    blockingError: null
    hasProfileToken: boolean
  }>
  error: null
}> = []

let failCommands: Set<string> = new Set()
let confirmAccepted = true
let lastConfirmMessage = ''
let invokedCalls: InvokedCall[] = []
let clipboardText = ''
let openedExternalUrls: string[] = []

let nextCallbackId = 1
const callbacks = new Map<number, (payload: unknown) => void>()
const eventListeners = new Map<string, Array<(e: { event: string; id: number; payload: unknown }) => void>>()

function emitBackendEvent(event: string, payload: unknown): void {
  const handlers = eventListeners.get(event) ?? []
  for (const handler of handlers) {
    handler({ event, id: 1, payload })
  }
}

const mockInvoke: MockInvoke = async (command: string, args?: unknown) => {
  invokedCalls.push({ command, args })

  if (command === 'plugin:event|listen') {
    const payload = (args ?? {}) as { event?: string; handler?: number }
    const handler = payload.handler ? callbacks.get(payload.handler) : undefined
    if (payload.event && handler) {
      const existing = eventListeners.get(payload.event) ?? []
      eventListeners.set(payload.event, [...existing, handler as (e: { event: string; id: number; payload: unknown }) => void])
    }
    return nextCallbackId++
  }
  if (command === 'plugin:event|unlisten') {
    return null
  }
  if (command === 'plugin:dialog|message') {
    lastConfirmMessage = (args as { message?: string } | undefined)?.message ?? ''
    return confirmAccepted ? 'Ok' : 'Cancel'
  }
  if (command === 'plugin:dialog|confirm') {
    lastConfirmMessage = (args as { message?: string } | undefined)?.message ?? ''
    return confirmAccepted
  }
  if (command === 'plugin:shell|open') {
    const path = (args as { path?: string } | undefined)?.path
    if (path) openedExternalUrls.push(path)
    return null
  }

  if (failCommands.has(command)) {
    throw { code: 'COMMAND_ERROR', message: `${command} failed` }
  }

  switch (command) {
    case 'list_system_cli_providers':
      return mockProviders
    case 'switch_system_cli_account':
      return null
    case 'login_system_cli_with_token':
      return null
    case 'start_system_cli_web_login': {
      const payload = (args ?? {}) as { providerId: string; host: string; gitProtocol: string }
      return {
        sessionId: 'session-web-1',
        providerId: payload.providerId,
        host: payload.host,
        gitProtocol: payload.gitProtocol,
      }
    }
    case 'cancel_system_cli_login':
      return true
    case 'logout_system_cli_account':
      return null
    case 'inspect_registered_repositories_auth':
      return mockRegisteredRepos
    case 'get_system_git_credential_overview':
      return mockHttpsOverview
    case 'inspect_system_git_credential': {
      const payload = (args ?? {}) as { host: string; protocol?: string }
      return (
        mockCustomCredentials.get(payload.host) ?? {
          host: payload.host,
          protocol: payload.protocol ?? 'https',
          username: null,
          hasCredential: false,
          error: null,
        }
      )
    }
    case 'save_system_git_credential':
      return null
    case 'erase_system_git_credential':
      return null
    default:
      return null
  }
}

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: mockInvoke,
  transformCallback: (cb: (payload: unknown) => void) => {
    const id = nextCallbackId++
    callbacks.set(id, cb)
    return id
  },
}

Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: {
    writeText: async (text: string) => {
      clipboardText = text
    },
    readText: async () => clipboardText,
  },
})

function flush(ms = 30): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function makeGhProvider(overrides: Partial<SystemCliProviderStatus> = {}): SystemCliProviderStatus {
  return {
    info: {
      id: 'github',
      displayName: 'GitHub CLI',
      cliName: 'gh',
      installUrl: 'https://cli.github.com/',
      defaultHost: 'github.com',
      supportsWebLogin: true,
      supportsTokenLogin: true,
      supportsSwitchActive: true,
      integrationType: 'github',
    },
    installed: true,
    version: 'gh version 2.65.0',
    accounts: [
      {
        host: 'github.com',
        username: 'octocat',
        active: true,
        gitProtocol: 'https',
        tokenSource: 'keyring',
        tokenPreview: 'gho_****1234',
        scopes: ['repo', 'read:org', 'gist'],
        state: 'authenticated',
        errorMessage: null,
      },
      {
        host: 'github.com',
        username: 'work-user',
        active: false,
        gitProtocol: 'ssh',
        tokenSource: 'hosts.yml',
        tokenPreview: 'ghp_****9999',
        scopes: ['repo'],
        state: 'authenticated',
        errorMessage: null,
      },
    ],
    error: null,
    ...overrides,
  }
}

describe('gn-system-accounts-dialog', () => {
  beforeEach(() => {
    failCommands = new Set()
    confirmAccepted = true
    lastConfirmMessage = ''
    invokedCalls = []
    clipboardText = ''
    openedExternalUrls = []
    eventListeners.clear()
    callbacks.clear()
    mockCustomCredentials = new Map()
    mockRegisteredRepos = []
    mockProviders = [makeGhProvider()]
    mockHttpsOverview = {
      configuredHelpers: ['manager'],
      gcmAvailable: true,
      gcmVersion: '2.5.0',
      entries: [
        {
          host: 'github.com',
          protocol: 'https',
          username: 'octocat',
          hasCredential: true,
          error: null,
        },
        {
          host: 'gitlab.com',
          protocol: 'https',
          username: null,
          hasCredential: false,
          error: null,
        },
      ],
    }

    repositoryStore.getState().reset()
    unifiedProfileStore.getState().reset()
    uiStore.setState({ toasts: [] })
    settingsStore.setState({ offlineMode: false, remoteAllowlist: [] })
  })

  afterEach(() => {
    settingsStore.setState({ offlineMode: false, remoteAllowlist: [] })
  })

  it('dynamically renders tabs for multiple CLI providers including future providers like glab and az', async () => {
    mockProviders = [
      makeGhProvider(),
      {
        info: {
          id: 'gitlab',
          displayName: 'GitLab CLI',
          cliName: 'glab',
          installUrl: 'https://gitlab.com/gitlab-org/cli',
          defaultHost: 'gitlab.com',
          supportsWebLogin: false,
          supportsTokenLogin: true,
          supportsSwitchActive: false,
          integrationType: 'gitlab',
        },
        installed: true,
        version: 'glab version 1.48.0',
        accounts: [
          {
            host: 'gitlab.com',
            username: 'tanuki',
            active: true,
            gitProtocol: 'https',
            tokenSource: 'config.yml',
            tokenPreview: 'glpat-****',
            scopes: ['api'],
            state: 'authenticated',
            errorMessage: null,
          },
        ],
        error: null,
      },
      {
        info: {
          id: 'azure',
          displayName: 'Azure CLI',
          cliName: 'az',
          installUrl: 'https://learn.microsoft.com/cli/azure/',
          defaultHost: 'dev.azure.com',
          supportsWebLogin: true,
          supportsTokenLogin: false,
          supportsSwitchActive: false,
          integrationType: 'azure-devops',
        },
        installed: false,
        version: null,
        accounts: [],
        error: null,
      },
    ]

    const el = await fixture<GnSystemAccountsDialog>(html`<gn-system-accounts-dialog ?open=${true}></gn-system-accounts-dialog>`)
    await flush()
    await el.updateComplete

    const tabs = Array.from(el.shadowRoot!.querySelectorAll('[role="tab"]'))
    expect(tabs.map(t => t.textContent?.trim())).to.deep.equal([
      'GitHub CLI (gh)',
      'GitLab CLI (glab)',
      'Azure CLI (az)',
      'Git HTTPS Credentials',
    ])

    // Switch to GitLab CLI (glab) tab dynamically
    ;(tabs[1] as HTMLButtonElement).click()
    await el.updateComplete
    expect(el.shadowRoot!.textContent).to.include('@tanuki')
    expect(el.shadowRoot!.textContent).to.include('glab version 1.48.0')

    // Switch to Azure CLI (az) tab dynamically
    ;(tabs[2] as HTMLButtonElement).click()
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('[data-testid="cli-not-installed"]')).to.not.be.null
  })

  it('displays gh accounts with active/inactive state, scopes, and switches active account', async () => {
    const el = await fixture<GnSystemAccountsDialog>(html`<gn-system-accounts-dialog ?open=${true}></gn-system-accounts-dialog>`)
    await flush()
    await el.updateComplete

    const cards = el.shadowRoot!.querySelectorAll('[data-testid="cli-account-card"]')
    expect(cards.length).to.equal(2)
    expect(cards[0].textContent).to.include('@octocat')
    expect(cards[0].textContent).to.include('Active')
    expect(cards[0].textContent).to.include('repo')
    expect(cards[0].textContent).to.include('read:org')
    expect(cards[0].textContent).to.include('gho_****1234')

    expect(cards[1].textContent).to.include('@work-user')
    const setActiveBtn = Array.from(cards[1].querySelectorAll('button')).find(b => b.textContent?.includes('Set active'))
    expect(setActiveBtn).to.not.be.undefined

    setActiveBtn!.click()
    await flush()

    const switchCall = invokedCalls.find(c => c.command === 'switch_system_cli_account')
    expect(switchCall).to.not.be.undefined
    expect(switchCall!.args).to.deep.equal({
      providerId: 'github',
      host: 'github.com',
      username: 'work-user',
    })
  })

  it('authenticates via PAT via stdin command and clears token input after completion', async () => {
    const el = await fixture<GnSystemAccountsDialog>(html`<gn-system-accounts-dialog ?open=${true}></gn-system-accounts-dialog>`)
    await flush()
    await el.updateComplete

    const addBtn = Array.from(el.shadowRoot!.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Add account')
    addBtn!.click()
    await el.updateComplete

    const patTabBtn = Array.from(el.shadowRoot!.querySelectorAll('.method-btn')).find(b => b.textContent?.includes('Token (PAT)')) as HTMLButtonElement
    patTabBtn.click()
    await el.updateComplete

    const tokenInput = el.shadowRoot!.querySelector('#cli-login-token') as HTMLInputElement
    expect(tokenInput.type).to.equal('password')
    tokenInput.value = 'ghp_secret_pat_123'
    tokenInput.dispatchEvent(new Event('input', { bubbles: true }))
    await el.updateComplete

    const form = el.shadowRoot!.querySelector('[data-testid="cli-add-account-panel"] form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()

    const loginCall = invokedCalls.find(c => c.command === 'login_system_cli_with_token')
    expect(loginCall).to.not.be.undefined
    expect(loginCall!.args).to.deep.equal({
      providerId: 'github',
      host: 'github.com',
      gitProtocol: 'https',
      token: 'ghp_secret_pat_123',
    })
    expect((el as unknown as { loginToken: string }).loginToken).to.equal('')
  })

  it('runs Web / Device Flow, displays one-time code, copies it, and cancels via Cancel button', async () => {
    const el = await fixture<GnSystemAccountsDialog>(html`<gn-system-accounts-dialog ?open=${true}></gn-system-accounts-dialog>`)
    await flush()
    await el.updateComplete

    const addBtn = Array.from(el.shadowRoot!.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Add account')
    addBtn!.click()
    await el.updateComplete

    const startBtn = Array.from(el.shadowRoot!.querySelectorAll('button')).find(b => b.textContent?.includes('Start Web Login')) as HTMLButtonElement
    startBtn.click()
    await flush()
    await el.updateComplete

    emitBackendEvent(SYSTEM_CLI_LOGIN_EVENT, {
      sessionId: 'session-web-1',
      providerId: 'github',
      host: 'github.com',
      status: 'code_ready',
      oneTimeCode: 'ABCD-1234',
      verificationUrl: 'https://github.com/login/device',
      message: 'Enter code in browser',
    } satisfies SystemCliLoginEvent)
    await el.updateComplete

    const codeBox = el.shadowRoot!.querySelector('[data-testid="device-code-box"]')
    expect(codeBox).to.not.be.null
    expect(codeBox!.textContent).to.include('ABCD-1234')

    const copyBtn = Array.from(codeBox!.querySelectorAll('button')).find(b => b.textContent?.includes('Copy code')) as HTMLButtonElement
    copyBtn.click()
    await flush()
    expect(clipboardText).to.equal('ABCD-1234')

    const cancelBtn = Array.from(el.shadowRoot!.querySelectorAll('[data-testid="cli-add-account-panel"] button')).find(
      b => b.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement
    cancelBtn.click()
    await flush()

    const cancelCall = invokedCalls.find(c => c.command === 'cancel_system_cli_login')
    expect(cancelCall).to.not.be.undefined
    expect(cancelCall!.args).to.deep.equal({ sessionId: 'session-web-1' })
  })

  it('cancels active Web / Device Flow automatically when the modal is closed', async () => {
    const el = await fixture<GnSystemAccountsDialog>(html`<gn-system-accounts-dialog ?open=${true}></gn-system-accounts-dialog>`)
    await flush()
    await el.updateComplete

    const addBtn = Array.from(el.shadowRoot!.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Add account')
    addBtn!.click()
    await el.updateComplete

    const startBtn = Array.from(el.shadowRoot!.querySelectorAll('button')).find(b => b.textContent?.includes('Start Web Login')) as HTMLButtonElement
    startBtn.click()
    await flush()
    await el.updateComplete

    // Simulate closing the modal via property change or gn-modal close event
    const modal = el.shadowRoot!.querySelector('gn-modal')!
    modal.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }))
    await flush()

    const cancelCall = invokedCalls.find(c => c.command === 'cancel_system_cli_login')
    expect(cancelCall).to.not.be.undefined
    expect(cancelCall!.args).to.deep.equal({ sessionId: 'session-web-1' })
  })

  it('logs out a CLI account only after user confirmation', async () => {
    const el = await fixture<GnSystemAccountsDialog>(html`<gn-system-accounts-dialog ?open=${true}></gn-system-accounts-dialog>`)
    await flush()
    await el.updateComplete

    // First reject confirmation
    confirmAccepted = false
    const firstLogoutBtn = Array.from(el.shadowRoot!.querySelectorAll('[data-testid="cli-account-card"] button')).find(
      b => b.textContent?.trim() === 'Log out',
    ) as HTMLButtonElement
    firstLogoutBtn.click()
    await flush()

    expect(lastConfirmMessage).to.include('@octocat')
    expect(invokedCalls.some(c => c.command === 'logout_system_cli_account')).to.equal(false)

    // Now accept confirmation
    confirmAccepted = true
    firstLogoutBtn.click()
    await flush()

    const logoutCall = invokedCalls.find(c => c.command === 'logout_system_cli_account')
    expect(logoutCall).to.not.be.undefined
    expect(logoutCall!.args).to.deep.equal({
      providerId: 'github',
      host: 'github.com',
      username: 'octocat',
    })
  })

  it('shows install prompt when gh is not installed while keeping Git HTTPS Credentials tab working', async () => {
    mockProviders = [
      makeGhProvider({
        installed: false,
        version: null,
        accounts: [],
      }),
    ]

    const el = await fixture<GnSystemAccountsDialog>(html`<gn-system-accounts-dialog ?open=${true}></gn-system-accounts-dialog>`)
    await flush()
    await el.updateComplete

    const notInstalled = el.shadowRoot!.querySelector('[data-testid="cli-not-installed"]')
    expect(notInstalled).to.not.be.null
    expect(notInstalled!.textContent).to.include('not installed')

    // Switch to HTTPS Credentials tab
    const tabs = Array.from(el.shadowRoot!.querySelectorAll('[role="tab"]'))
    const httpsTab = tabs.find(t => t.textContent?.includes('Git HTTPS Credentials')) as HTMLButtonElement
    httpsTab.click()
    await flush()
    await el.updateComplete

    expect(el.shadowRoot!.querySelector('[data-testid="https-overview"]')).to.not.be.null
    expect(el.shadowRoot!.textContent).to.include('2.5.0')
  })

  it('discovers hosts from openRepositories and inspectRegisteredRepositoriesAuth, and degrades gracefully on error', async () => {
    repositoryStore.setState({
      openRepositories: [
        {
          repository: { path: '/repos/one', name: 'one', isBare: false, isValid: true, head: null },
          branches: [],
          currentBranch: null,
          remotes: [{ name: 'origin', url: 'https://git.corp.local/org/repo.git', pushUrl: null }],
          remotesLoaded: true,
          tags: [],
          stashes: [],
          status: [],
          stagedFiles: [],
          unstagedFiles: [],
        },
      ] as never,
      recentRepositories: [{ path: '/repos/recent', name: 'recent', lastOpened: Date.now() }],
    })

    mockRegisteredRepos = [
      {
        path: '/repos/recent',
        name: 'recent',
        sources: ['recent'],
        existsOnDisk: true,
        isValidRepo: true,
        assignedProfileId: null,
        effectiveProfileId: null,
        effectiveProfileName: null,
        overrideConfig: null,
        remotes: [
          {
            remoteName: 'origin',
            remoteUrl: 'https://code.example.org/team/app.git',
            pushUrl: null,
            hasSeparatePushUrl: false,
            protocol: 'https',
            effectiveTransport: 'https',
            policy: 'auto',
            credentialSource: 'none',
            decisionReason: null,
            sshHostDetails: null,
            effectiveSshKeyPath: null,
            canonicalHttpsUrl: null,
            suggestedSshUrl: null,
            profileSshHostAlias: null,
            fallbackAvailable: false,
            blockingError: null,
            hasProfileToken: false,
          },
        ],
        error: null,
      },
    ]

    const el = await fixture<GnSystemAccountsDialog>(html`<gn-system-accounts-dialog ?open=${true}></gn-system-accounts-dialog>`)
    await flush()
    await el.updateComplete

    const httpsTab = Array.from(el.shadowRoot!.querySelectorAll('[role="tab"]')).find(t => t.textContent?.includes('Git HTTPS Credentials')) as HTMLButtonElement
    httpsTab.click()
    await flush()

    const overviewCall = invokedCalls.find(c => c.command === 'get_system_git_credential_overview')
    expect(overviewCall).to.not.be.undefined
    expect(overviewCall!.args).to.deep.equal({
      knownHosts: ['git.corp.local', 'code.example.org'],
    })

    // Now simulate inspectRegisteredRepositoriesAuth failing and click Refresh
    invokedCalls = []
    failCommands.add('inspect_registered_repositories_auth')
    const refreshBtn = Array.from(el.shadowRoot!.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Refresh') as HTMLButtonElement
    refreshBtn.click()
    await flush()

    const fallbackOverviewCall = invokedCalls.find(c => c.command === 'get_system_git_credential_overview')
    expect(fallbackOverviewCall).to.not.be.undefined
    expect(fallbackOverviewCall!.args).to.deep.equal({
      knownHosts: ['git.corp.local'],
    })
  })

  it('inspects a custom host, saves an HTTPS credential, and erases an existing credential with username', async () => {
    mockCustomCredentials.set('git.custom.dev', {
      host: 'git.custom.dev',
      protocol: 'https',
      username: 'custom-user',
      hasCredential: true,
      error: null,
    })

    const el = await fixture<GnSystemAccountsDialog>(html`<gn-system-accounts-dialog ?open=${true}></gn-system-accounts-dialog>`)
    await flush()
    await el.updateComplete

    const httpsTab = Array.from(el.shadowRoot!.querySelectorAll('[role="tab"]')).find(t => t.textContent?.includes('Git HTTPS Credentials')) as HTMLButtonElement
    httpsTab.click()
    await flush()
    await el.updateComplete

    // Inspect custom host
    const customInput = el.shadowRoot!.querySelector('#custom-credential-host') as HTMLInputElement
    customInput.value = 'git.custom.dev'
    customInput.dispatchEvent(new Event('input', { bubbles: true }))
    const customForm = customInput.closest('form') as HTMLFormElement
    customForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    await el.updateComplete

    const inspectCall = invokedCalls.find(c => c.command === 'inspect_system_git_credential')
    expect(inspectCall).to.not.be.undefined
    expect(inspectCall!.args).to.deep.equal({ host: 'git.custom.dev', protocol: 'https' })
    expect(el.shadowRoot!.textContent).to.include('@custom-user')

    // Save credential on gitlab.com (no credential yet)
    const cards = Array.from(el.shadowRoot!.querySelectorAll('[data-testid="https-credential-card"]'))
    const gitlabCard = cards.find(c => c.textContent?.includes('gitlab.com'))!
    const saveBtn = Array.from(gitlabCard.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Save') as HTMLButtonElement
    saveBtn.click()
    await el.updateComplete

    const userInput = el.shadowRoot!.querySelector('#cred-username') as HTMLInputElement
    const secretInput = el.shadowRoot!.querySelector('#cred-secret') as HTMLInputElement
    expect(secretInput.type).to.equal('password')
    userInput.value = 'gl-user'
    userInput.dispatchEvent(new Event('input', { bubbles: true }))
    secretInput.value = 'gl-secret-token'
    secretInput.dispatchEvent(new Event('input', { bubbles: true }))
    await el.updateComplete

    const credForm = el.shadowRoot!.querySelector('[data-testid="https-credential-form"]') as HTMLFormElement
    credForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()

    const saveCall = invokedCalls.find(c => c.command === 'save_system_git_credential')
    expect(saveCall).to.not.be.undefined
    expect(saveCall!.args).to.deep.equal({
      host: 'gitlab.com',
      username: 'gl-user',
      password: 'gl-secret-token',
      protocol: 'https',
    })

    // Erase github.com credential (with username passed through)
    await el.updateComplete
    const githubCard = Array.from(el.shadowRoot!.querySelectorAll('[data-testid="https-credential-card"]')).find(c => c.textContent?.includes('github.com'))!
    const eraseBtn = Array.from(githubCard.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Erase') as HTMLButtonElement
    eraseBtn.click()
    await flush()

    const eraseCall = invokedCalls.find(c => c.command === 'erase_system_git_credential')
    expect(eraseCall).to.not.be.undefined
    expect(eraseCall!.args).to.deep.equal({
      host: 'github.com',
      username: 'octocat',
      protocol: 'https',
    })
  })

  it('dispatches import-to-profiles event with providerId, integrationType, host, and username', async () => {
    const el = await fixture<GnSystemAccountsDialog>(html`<gn-system-accounts-dialog ?open=${true}></gn-system-accounts-dialog>`)
    await flush()
    await el.updateComplete

    let capturedDetail: ImportToProfilesDetail | null = null
    el.addEventListener('import-to-profiles', (e: Event) => {
      capturedDetail = (e as CustomEvent<ImportToProfilesDetail>).detail
    })

    const importBtn = Array.from(el.shadowRoot!.querySelectorAll('[data-testid="cli-account-card"] button')).find(b =>
      b.textContent?.includes('Import to Profiles & Accounts'),
    ) as HTMLButtonElement
    expect(importBtn).to.not.be.undefined
    importBtn.click()

    expect(capturedDetail).to.deep.equal({
      providerId: 'github',
      integrationType: 'github',
      host: 'github.com',
      username: 'octocat',
    })
  })
})
