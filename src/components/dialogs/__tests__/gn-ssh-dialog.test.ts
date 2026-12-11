/**
 * SSH Key Management Dialog Tests
 *
 * Covers error surfacing on initial load, clearing sensitive form state
 * (passphrase, email, filename, test host) on close, and toast feedback
 * when deleting an SSH key.
 */

import { expect, fixture, html } from '@open-wc/testing'
import type { GitHubConnectionStatus, GitHubSshKey, SshConfig, SshKey, SshKeyUsage } from '../../../services/git.service.ts'
import * as oauthService from '../../../services/oauth.service.ts'
import '../gn-ssh-dialog.ts'
import { settingsStore } from '../../../stores/settings.store.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import { unifiedProfileStore } from '../../../stores/unified-profile.store.ts'
import type { OAuthFlowState, OAuthTokenResponse } from '../../../types/oauth.types.ts'
import { UNIFIED_PROFILES_CONFIG_VERSION, type IntegrationAccount, type UnifiedProfilesConfig } from '../../../types/unified-profile.types.ts'
import type { GnSshDialog } from '../gn-ssh-dialog.ts'

let failCommands: Set<string> = new Set()
let mockKeys: SshKey[] = []
let mockAgentKeys: string[] = []
let mockUsage: SshKeyUsage = { profiles: [], repositories: [] }
let mockConfig: SshConfig = {
  sshAvailable: true,
  sshVersion: 'OpenSSH_9.0',
  sshDir: '/home/user/.ssh',
  gitSshCommand: null,
  sshAgentAvailable: true,
}
let mockProfilesConfig: UnifiedProfilesConfig = {
  version: UNIFIED_PROFILES_CONFIG_VERSION,
  profiles: [],
  accounts: [],
  repositoryAssignments: {},
  repositoryTransportOverrides: {},
}
let mockKeyring: Map<string, string> = new Map()
let mockGithubKeysByToken: Map<string, GitHubSshKey[]> = new Map()
let mockGithubPermissionErrorTokens: Set<string> = new Set()
let mockGithubStatusByToken: Map<string, GitHubConnectionStatus> = new Map()
let listGithubHandler: ((token: string | null) => GitHubSshKey[]) | null = null
let mockPollTokens: OAuthTokenResponse = {
  accessToken: 'reauth-token-123',
  tokenType: 'bearer',
  scope: 'repo read:user workflow write:public_key',
}
let invokedCommands: string[] = []
let listGithubCalls: Array<string | null> = []
let createGithubCalls: Array<{ title: string; publicKey: string; token: string | null }> = []
let oauthStartCalls: Array<{ clientId: string; githubWorkflowAccess?: boolean; githubSshKeyAccess?: boolean }> = []
let lastGenerateArgs: { keyType?: string; email?: string; filename?: string; passphrase?: string } | null = null
let lastConfirmMessage = ''
let lastDeleteArgs: { keyName?: string; force?: boolean } | null = null

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

const mockInvoke: MockInvoke = async (command: string, args?: unknown) => {
  invokedCommands.push(command)
  if (command === 'plugin:notification|is_permission_granted') return false
  if (command === 'plugin:dialog|message') {
    lastConfirmMessage = (args as { message?: string } | undefined)?.message ?? ''
    return 'Ok'
  }
  if (command === 'plugin:shell|open') return null

  if (failCommands.has(command)) {
    throw { code: 'COMMAND_ERROR', message: `${command} failed` }
  }

  switch (command) {
    case 'get_ssh_config':
      return mockConfig
    case 'get_ssh_keys':
      return mockKeys
    case 'list_agent_keys':
      return mockAgentKeys
    case 'add_key_to_agent': {
      const keyPath = (args as { keyPath?: string } | undefined)?.keyPath
      const key = mockKeys.find(k => k.path === keyPath)
      if (key?.fingerprint && !mockAgentKeys.some(line => line.includes(key.fingerprint!))) {
        mockAgentKeys = [...mockAgentKeys, `256 ${key.fingerprint} ${key.comment ?? ''} (ED25519)`]
      }
      return null
    }
    case 'generate_ssh_key': {
      const payload = (args as { keyType?: string; email?: string; filename?: string; passphrase?: string } | undefined) ?? {}
      lastGenerateArgs = payload
      const name = payload.filename || `id_${payload.keyType || 'ed25519'}`
      const comment = payload.email?.trim() || null
      const created: SshKey = {
        name,
        path: `/home/user/.ssh/${name}`,
        publicPath: `/home/user/.ssh/${name}.pub`,
        keyType: payload.keyType || 'ed25519',
        fingerprint: `SHA256:${name}`,
        comment,
        publicKey: comment ? `ssh-ed25519 AAAAC3_${name} ${comment}` : `ssh-ed25519 AAAAC3_${name}`,
      }
      mockKeys = [...mockKeys, created]
      return created
    }
    case 'get_ssh_key_usage':
      return mockUsage
    case 'get_unified_profiles_config':
      return mockProfilesConfig
    case 'get_keyring_token': {
      const key = (args as { key: string }).key
      return mockKeyring.get(key) ?? null
    }
    case 'store_keyring_token': {
      const { key, value } = args as { key: string; value: string }
      mockKeyring.set(key, value)
      return null
    }
    case 'delete_keyring_token': {
      const { key } = args as { key: string }
      mockKeyring.delete(key)
      return null
    }
    case 'list_github_ssh_keys': {
      const token = (args as { token?: string | null } | undefined)?.token ?? null
      listGithubCalls.push(token)
      if (listGithubHandler) {
        return listGithubHandler(token)
      }
      if (token && mockGithubPermissionErrorTokens.has(token)) {
        throw {
          code: 'OPERATION_FAILED',
          message: "GitHub permission error (403) while listing SSH keys. Re-authorize your account with the 'write:public_key' OAuth scope.",
        }
      }
      return (token ? mockGithubKeysByToken.get(token) : undefined) ?? []
    }
    case 'create_github_ssh_key': {
      const payload = args as { title: string; publicKey: string; token: string | null }
      createGithubCalls.push(payload)
      if (payload.token && mockGithubPermissionErrorTokens.has(payload.token)) {
        throw {
          code: 'OPERATION_FAILED',
          message: "GitHub permission error (403) while registering SSH keys. Re-authorize your account with the 'write:public_key' OAuth scope.",
        }
      }
      const created: GitHubSshKey = {
        id: 9001,
        key: payload.publicKey,
        title: payload.title,
        createdAt: '2026-12-11T00:00:00Z',
        readOnly: false,
      }
      if (payload.token) {
        const existing = mockGithubKeysByToken.get(payload.token) ?? []
        mockGithubKeysByToken.set(payload.token, [...existing, created])
      }
      return created
    }
    case 'check_github_connection': {
      const token = (args as { token?: string | null } | undefined)?.token ?? null
      if (token && mockGithubStatusByToken.has(token)) {
        return mockGithubStatusByToken.get(token)!
      }
      return {
        connected: Boolean(token),
        user: token ? { id: 42, login: 'octocat', avatarUrl: '', name: 'Octo Cat', email: 'octo@example.com' } : null,
        scopes: ['repo', 'read:user'],
      } satisfies GitHubConnectionStatus
    }
    case 'oauth_start_github_device_flow': {
      const payload = args as { clientId: string; githubWorkflowAccess?: boolean; githubSshKeyAccess?: boolean }
      oauthStartCalls.push(payload)
      return {
        deviceCode: 'dev-code-1',
        userCode: 'ABCD-EFGH',
        expiresIn: 600,
        interval: 0,
      }
    }
    case 'oauth_poll_github_device_flow':
      return {
        status: 'complete',
        tokens: mockPollTokens,
      }
    case 'delete_ssh_key':
      lastDeleteArgs = (args as { keyName?: string; force?: boolean } | undefined) ?? null
      mockKeys = []
      mockProfilesConfig = {
        ...mockProfilesConfig,
        profiles: mockProfilesConfig.profiles.map(p => ({ ...p, sshKeyPath: null })),
        repositoryTransportOverrides: {},
      }
      return null
    default:
      return null
  }
}

;(globalThis as unknown as { __TAURI_INTERNALS__: { invoke: MockInvoke } }).__TAURI_INTERNALS__ = {
  invoke: mockInvoke,
}

function flush(ms = 35): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}

function makeGithubAccount(id: string, login: string, name = `GitHub (${login})`): IntegrationAccount {
  return {
    id,
    name,
    integrationType: 'github',
    urlPatterns: [],
    isDefault: false,
    color: null,
    config: { type: 'github' },
    cachedUser: {
      username: login,
      displayName: login,
      avatarUrl: null,
      email: null,
    },
  }
}

function seedGithubAccount(options: {
  id: string
  login: string
  name?: string
  oauthToken?: string
  patToken?: string
}): IntegrationAccount {
  const account = makeGithubAccount(options.id, options.login, options.name)
  mockProfilesConfig = {
    ...mockProfilesConfig,
    accounts: [...mockProfilesConfig.accounts, account],
  }
  unifiedProfileStore.getState().setConfig(mockProfilesConfig)
  if (options.oauthToken) {
    mockKeyring.set(`github_token_${options.id}`, options.oauthToken)
    mockKeyring.set(
      `github_token_${options.id}_oauth`,
      JSON.stringify({
        accessToken: options.oauthToken,
        refreshToken: 'refresh-1',
        expiresAt: Date.now() + 3600_000,
      }),
    )
  } else if (options.patToken) {
    mockKeyring.set(`github_token_${options.id}`, options.patToken)
  }
  return account
}

describe('gn-ssh-dialog', () => {
  beforeEach(() => {
    failCommands = new Set()
    invokedCommands = []
    listGithubCalls = []
    createGithubCalls = []
    oauthStartCalls = []
    lastGenerateArgs = null
    mockAgentKeys = []
    mockUsage = { profiles: [], repositories: [] }
    mockConfig = {
      sshAvailable: true,
      sshVersion: 'OpenSSH_9.0',
      sshDir: '/home/user/.ssh',
      gitSshCommand: null,
      sshAgentAvailable: true,
    }
    mockProfilesConfig = {
      version: UNIFIED_PROFILES_CONFIG_VERSION,
      profiles: [],
      accounts: [],
      repositoryAssignments: {},
      repositoryTransportOverrides: {},
    }
    mockKeyring = new Map()
    mockGithubKeysByToken = new Map()
    mockGithubPermissionErrorTokens = new Set()
    mockGithubStatusByToken = new Map()
    listGithubHandler = null
    mockPollTokens = {
      accessToken: 'reauth-token-123',
      tokenType: 'bearer',
      scope: 'repo read:user workflow write:public_key',
    }
    lastConfirmMessage = ''
    lastDeleteArgs = null
    mockKeys = [
      {
        name: 'id_ed25519',
        path: '/home/user/.ssh/id_ed25519',
        publicPath: '/home/user/.ssh/id_ed25519.pub',
        keyType: 'ed25519',
        fingerprint: 'SHA256:abc',
        comment: 'user@example.com',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 user@example.com',
      },
    ]
    unifiedProfileStore.getState().reset()
    uiStore.setState({ toasts: [] })
    settingsStore.setState({ offlineMode: false, remoteAllowlist: [] })
  })

  afterEach(() => {
    oauthService.cancelOAuth('github')
    settingsStore.setState({ offlineMode: false, remoteAllowlist: [] })
  })

  it('surfaces an error banner when loading SSH keys or config fails', async () => {
    failCommands.add('get_ssh_keys')

    const el = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    const banner = el.shadowRoot!.querySelector('.status-banner.error')
    expect(banner).to.not.be.null
    expect(banner!.textContent).to.include('get_ssh_keys failed')
  })

  it('clears passphrase and form inputs when closed', async () => {
    const el = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    const internal = el as unknown as {
      generateEmail: string
      generateFilename: string
      generatePassphrase: string
      testHost: string
      copiedKey: string | null
      error: string | null
      handleClose: () => void
    }

    internal.generateEmail = 'secret@example.com'
    internal.generateFilename = 'id_custom'
    internal.generatePassphrase = 'super-secret-passphrase'
    internal.testHost = 'git@custom.host'
    internal.copiedKey = 'id_ed25519'
    internal.error = 'Previous error'

    internal.handleClose()

    expect(internal.generateEmail).to.equal('')
    expect(internal.generateFilename).to.equal('')
    expect(internal.generatePassphrase).to.equal('')
    expect(internal.testHost).to.equal('')
    expect(internal.copiedKey).to.be.null
    expect(internal.error).to.be.null
  })

  it('shows a success toast when an SSH key is deleted', async () => {
    const el = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    const internal = el as unknown as {
      handleDeleteKey: (key: SshKey) => Promise<void>
    }
    await internal.handleDeleteKey(mockKeys[0])

    expect(lastDeleteArgs).to.deep.equal({ keyName: 'id_ed25519', force: false })
    const toasts = uiStore.getState().toasts
    expect(toasts.some(t => t.type === 'success' && t.message.includes('id_ed25519'))).to.be.true
  })

  it('lists impacted profiles and repositories, explains automatic reference cleanup, and reloads unifiedProfileStore when deleting a key in use', async () => {
    mockUsage = {
      profiles: ['Work Profile'],
      repositories: ['/repos/service-api'],
    }
    mockProfilesConfig = {
      version: UNIFIED_PROFILES_CONFIG_VERSION,
      profiles: [
        {
          id: 'work-id',
          name: 'Work Profile',
          gitName: 'Work',
          gitEmail: 'work@example.com',
          signingKey: null,
          urlPatterns: [],
          isDefault: false,
          color: '#3b82f6',
          defaultAccounts: {},
          sshKeyPath: '/home/user/.ssh/id_ed25519',
        },
      ],
      accounts: [],
      repositoryAssignments: {},
      repositoryTransportOverrides: {
        '/repos/service-api': { policy: 'sshOnly', sshKeyPath: '/home/user/.ssh/id_ed25519' },
      },
    }
    unifiedProfileStore.getState().setConfig(mockProfilesConfig)

    const el = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete
    invokedCommands = []

    const internal = el as unknown as {
      handleDeleteKey: (key: SshKey) => Promise<void>
    }
    await internal.handleDeleteKey(mockKeys[0])

    expect(lastConfirmMessage).to.include('Work Profile')
    expect(lastConfirmMessage).to.include('/repos/service-api')
    expect(lastConfirmMessage).to.include('automatically clear')
    expect(lastConfirmMessage).to.include('repositories themselves intact')
    expect(lastDeleteArgs).to.deep.equal({ keyName: 'id_ed25519', force: true })
    expect(invokedCommands).to.include('get_unified_profiles_config')
    expect(unifiedProfileStore.getState().profiles[0].sshKeyPath).to.be.null
    expect(unifiedProfileStore.getState().config?.repositoryTransportOverrides).to.deep.equal({})
  })

  it('renders private and public key paths separately and reflects ssh-agent status including immediate update after add-to-agent', async () => {
    const el = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await flush()
    await el.updateComplete

    const paths = Array.from(el.shadowRoot!.querySelectorAll('.key-paths .key-path')).map(p => p.textContent ?? '')
    expect(paths).to.have.lengthOf(2)
    expect(paths[0]).to.include('Private key:')
    expect(paths[0]).to.include('/home/user/.ssh/id_ed25519')
    expect(paths[1]).to.include('Public key:')
    expect(paths[1]).to.include('/home/user/.ssh/id_ed25519.pub')

    let badges = Array.from(el.shadowRoot!.querySelectorAll('.key-badges .key-badge')).map(b => b.textContent?.trim())
    expect(badges).to.deep.equal(['Not loaded'])

    const addBtn = el.shadowRoot!.querySelector('button[title="Add key to ssh-agent"]') as HTMLButtonElement
    expect(addBtn).to.not.be.null
    addBtn.click()
    await flush()
    await el.updateComplete

    expect(invokedCommands).to.include('add_key_to_agent')
    badges = Array.from(el.shadowRoot!.querySelectorAll('.key-badges .key-badge')).map(b => b.textContent?.trim())
    expect(badges).to.deep.equal(['Loaded in ssh-agent'])

    // Agent unavailable when sshAgentAvailable is false
    mockConfig = { ...mockConfig, sshAgentAvailable: false }
    const elUnavailable = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await flush()
    await elUnavailable.updateComplete
    const unavailableBadges = Array.from(elUnavailable.shadowRoot!.querySelectorAll('.key-badges .key-badge')).map(b => b.textContent?.trim())
    expect(unavailableBadges).to.deep.equal(['Agent unavailable'])

    // Agent unavailable without breaking the modal when list_agent_keys fails
    mockConfig = { ...mockConfig, sshAgentAvailable: true }
    failCommands.add('list_agent_keys')
    const elFailedAgent = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await flush()
    await elFailedAgent.updateComplete
    expect(elFailedAgent.shadowRoot!.querySelector('.global-error-banner')).to.be.null
    const failedBadges = Array.from(elFailedAgent.shadowRoot!.querySelectorAll('.key-badges .key-badge')).map(b => b.textContent?.trim())
    expect(failedBadges).to.deep.equal(['Agent unavailable'])
  })

  it('generates a key without email comment while showing a non-blocking passphrase warning', async () => {
    const el = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await flush()
    await el.updateComplete

    const generateTabBtn = el.shadowRoot!.querySelector('#ssh-tab-generate') as HTMLButtonElement
    generateTabBtn.click()
    await el.updateComplete

    const emailInput = el.shadowRoot!.querySelector('#ssh-generate-email') as HTMLInputElement
    expect(emailInput.value).to.equal('')

    const passphraseInput = el.shadowRoot!.querySelector('#ssh-generate-passphrase') as HTMLInputElement
    const submitBtn = el.shadowRoot!.querySelector('.form-actions button.btn-primary') as HTMLButtonElement
    expect(submitBtn.disabled).to.be.false
    expect(el.shadowRoot!.querySelector('.passphrase-warning')).to.not.be.null

    passphraseInput.value = 'my-passphrase'
    passphraseInput.dispatchEvent(new Event('input'))
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('.passphrase-warning')).to.be.null

    passphraseInput.value = ''
    passphraseInput.dispatchEvent(new Event('input'))
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('.passphrase-warning')).to.not.be.null

    submitBtn.click()
    await flush()
    await el.updateComplete

    expect(lastGenerateArgs).to.not.be.null
    expect(lastGenerateArgs!.email).to.be.undefined
    expect(invokedCommands).to.not.include('add_key_to_agent')

    const postGenPaths = Array.from(el.shadowRoot!.querySelectorAll('.test-result.success .key-paths .key-path')).map(p => p.textContent ?? '')
    expect(postGenPaths).to.have.lengthOf(2)
    expect(postGenPaths[0]).to.include('/home/user/.ssh/id_ed25519')
    expect(postGenPaths[1]).to.include('/home/user/.ssh/id_ed25519.pub')
    const actionLabels = Array.from(el.shadowRoot!.querySelectorAll('.test-result.success .form-actions button')).map(b => b.textContent?.trim())
    expect(actionLabels).to.include('Add to ssh-agent')
    expect(actionLabels).to.include('Copy Public Key')
    expect(actionLabels).to.include('Test Connection')
    expect(actionLabels).to.include('Generate Another')
  })

  it('registers a public key on a single selected GitHub account and detects duplicate keys', async () => {
    seedGithubAccount({ id: 'gh-1', login: 'octocat', oauthToken: 'tok-1' })
    mockKeys = [
      {
        name: 'id_work',
        path: '/home/user/.ssh/id_work',
        publicPath: '/home/user/.ssh/id_work.pub',
        keyType: 'ed25519',
        fingerprint: 'SHA256:work',
        comment: 'dev@laptop',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWork dev@laptop',
      },
    ]

    const el = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await flush(50)
    await el.updateComplete

    let badges = Array.from(el.shadowRoot!.querySelectorAll('.key-badges .key-badge')).map(b => b.textContent?.trim())
    expect(badges).to.include('Not registered')

    const addGithubBtn = Array.from(el.shadowRoot!.querySelectorAll('.key-actions button')).find(
      b => b.textContent?.trim() === 'Add to GitHub',
    ) as HTMLButtonElement
    expect(addGithubBtn).to.not.be.undefined
    addGithubBtn.click()
    await el.updateComplete

    const panel = el.shadowRoot!.querySelector('.github-add-panel')!
    expect(panel).to.not.be.null
    const titleInput = panel.querySelector('#ssh-github-title') as HTMLInputElement
    expect(titleInput.value).to.equal('id_work (laptop)')
    expect(panel.textContent).to.include('Not registered on this account yet.')

    const registerBtn = Array.from(panel.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Register Key',
    ) as HTMLButtonElement
    expect(registerBtn.disabled).to.be.false
    registerBtn.click()
    await flush(50)
    await el.updateComplete

    expect(createGithubCalls).to.deep.equal([
      {
        title: 'id_work (laptop)',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWork dev@laptop',
        token: 'tok-1',
      },
    ])
    expect(el.shadowRoot!.querySelector('.github-add-panel')).to.be.null
    badges = Array.from(el.shadowRoot!.querySelectorAll('.key-badges .key-badge')).map(b => b.textContent?.trim())
    expect(badges).to.include('GitHub: @octocat')
    const addGithubBtnAfterRegister = Array.from(el.shadowRoot!.querySelectorAll('.key-actions button')).find(
      b => b.textContent?.trim() === 'Add to GitHub',
    )
    expect(addGithubBtnAfterRegister).to.be.undefined

    // With a second unregistered GitHub account, Add to GitHub remains available and
    // selecting the first account detects duplicates even with a different comment
    seedGithubAccount({ id: 'gh-2', login: 'work-octo', oauthToken: 'tok-2' })
    mockGithubKeysByToken.set('tok-1', [
      {
        id: 9001,
        key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWork other-comment@remote',
        title: 'id_work (laptop)',
        createdAt: null,
        readOnly: false,
      },
    ])
    mockGithubKeysByToken.set('tok-2', [])
    el.open = false
    await el.updateComplete
    el.open = true
    await flush(50)
    await el.updateComplete

    const addGithubBtnAgain = Array.from(el.shadowRoot!.querySelectorAll('.key-actions button')).find(
      b => b.textContent?.trim() === 'Add to GitHub',
    ) as HTMLButtonElement
    expect(addGithubBtnAgain).to.not.be.undefined
    addGithubBtnAgain.click()
    await el.updateComplete

    const dupPanel = el.shadowRoot!.querySelector('.github-add-panel')!
    expect(dupPanel.textContent).to.include('Already registered on this account.')
    const dupRegisterBtn = Array.from(dupPanel.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Register Key',
    ) as HTMLButtonElement
    expect(dupRegisterBtn.disabled).to.be.true
  })

  it('handles 403 permission error and completes isolated OAuth reauthorization with source ssh-dialog preserving workflow', async function () {
    this.timeout(5000)

    seedGithubAccount({ id: 'gh-1', login: 'octocat', oauthToken: 'old-tok' })
    mockGithubPermissionErrorTokens.add('old-tok')
    mockGithubStatusByToken.set('old-tok', {
      connected: true,
      user: { id: 42, login: 'octocat', avatarUrl: '', name: 'Octo', email: null },
      scopes: ['repo', 'read:user', 'workflow'],
    })
    mockGithubStatusByToken.set('reauth-token-123', {
      connected: true,
      user: { id: 42, login: 'octocat', avatarUrl: '', name: 'Octo', email: null },
      scopes: ['repo', 'read:user', 'workflow', 'write:public_key'],
    })

    const observedOAuthStates: OAuthFlowState[] = []
    const unsub = oauthService.onOAuthStateChange(state => observedOAuthStates.push(state))

    try {
      const el = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
      await flush(50)
      await el.updateComplete

      // 403 must surface as a neutral badge, never a global error banner
      expect(el.shadowRoot!.querySelector('.global-error-banner')).to.be.null
      let badges = Array.from(el.shadowRoot!.querySelectorAll('.key-badges .key-badge')).map(b => b.textContent?.trim())
      expect(badges).to.include('Permission pending')

      const addGithubBtn = Array.from(el.shadowRoot!.querySelectorAll('.key-actions button')).find(
        b => b.textContent?.trim() === 'Add to GitHub',
      ) as HTMLButtonElement
      addGithubBtn.click()
      await el.updateComplete

      const panel = el.shadowRoot!.querySelector('.github-add-panel')!
      const reauthBtn = Array.from(panel.querySelectorAll('button')).find(b =>
        b.textContent?.includes('Reauthorize account for SSH keys'),
      ) as HTMLButtonElement
      expect(reauthBtn).to.not.be.undefined

      reauthBtn.click()
      await flush(50)
      await el.updateComplete

      // Foreign completion from github-dialog must be ignored while ssh-dialog reauth is active
      window.dispatchEvent(
        new CustomEvent('oauth-complete', {
          detail: {
            provider: 'github',
            source: 'github-dialog',
            tokens: { accessToken: 'foreign-token', tokenType: 'bearer', scope: 'repo' },
          },
        }),
      )
      await flush(20)
      expect(mockKeyring.get('github_token_gh-1')).to.equal('old-tok')

      // Wait for the real device flow poll to complete with source: 'ssh-dialog'
      await flush(1150)
      await el.updateComplete

      expect(oauthStartCalls).to.have.lengthOf(1)
      expect(oauthStartCalls[0].githubWorkflowAccess).to.be.true
      expect(oauthStartCalls[0].githubSshKeyAccess).to.be.true
      expect(observedOAuthStates.length).to.be.greaterThan(0)
      expect(observedOAuthStates.every(s => s.source === 'ssh-dialog')).to.be.true
      expect(mockKeyring.get('github_token_gh-1')).to.equal('reauth-token-123')
      expect(listGithubCalls).to.include('reauth-token-123')

      badges = Array.from(el.shadowRoot!.querySelectorAll('.key-badges .key-badge')).map(b => b.textContent?.trim())
      expect(badges).to.include('Not registered')
    } finally {
      unsub()
    }
  })

  it('filters out github-app-* accounts and skips network calls for accounts with null tokens', async () => {
    seedGithubAccount({ id: 'github-app-1', login: 'my-app', patToken: 'app-tok' })
    const elAppOnly = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await flush(50)
    await elAppOnly.updateComplete

    expect(listGithubCalls).to.deep.equal([])
    const appAddBtn = Array.from(elAppOnly.shadowRoot!.querySelectorAll('.key-actions button')).find(
      b => b.textContent?.trim() === 'Add to GitHub',
    )
    expect(appAddBtn).to.be.undefined

    // Eligible account with missing token (null) must not call list_github_ssh_keys
    seedGithubAccount({ id: 'gh-no-tok', login: 'ghost' })
    const elMissingToken = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await flush(50)
    await elMissingToken.updateComplete

    expect(listGithubCalls).to.deep.equal([])
    const addBtn = Array.from(elMissingToken.shadowRoot!.querySelectorAll('.key-actions button')).find(
      b => b.textContent?.trim() === 'Add to GitHub',
    ) as HTMLButtonElement
    expect(addBtn).to.not.be.undefined
    addBtn.click()
    await elMissingToken.updateComplete

    const panel = elMissingToken.shadowRoot!.querySelector('.github-add-panel')!
    expect((panel.textContent ?? '').replace(/\s+/g, ' ')).to.include('Token is missing')
    const registerBtn = Array.from(panel.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Register Key',
    ) as HTMLButtonElement
    expect(registerBtn.disabled).to.be.true
  })

  it('keeps local SSH management working offline without making GitHub requests', async () => {
    seedGithubAccount({ id: 'gh-1', login: 'octocat', oauthToken: 'tok-1' })
    settingsStore.setState({ offlineMode: true })

    const el = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await flush(50)
    await el.updateComplete

    expect(listGithubCalls).to.deep.equal([])
    expect(el.shadowRoot!.querySelector('.key-paths')?.textContent).to.include('/home/user/.ssh/id_ed25519')
    expect(el.shadowRoot!.querySelector('.key-paths')?.textContent).to.include('/home/user/.ssh/id_ed25519.pub')
    const addGithubBtn = Array.from(el.shadowRoot!.querySelectorAll('.key-actions button')).find(
      b => b.textContent?.trim() === 'Add to GitHub',
    )
    expect(addGithubBtn).to.be.undefined

    const addAgentBtn = el.shadowRoot!.querySelector('button[title="Add key to ssh-agent"]') as HTMLButtonElement
    addAgentBtn.click()
    await flush()
    await el.updateComplete

    expect(invokedCommands).to.include('add_key_to_agent')
    const badges = Array.from(el.shadowRoot!.querySelectorAll('.key-badges .key-badge')).map(b => b.textContent?.trim())
    expect(badges).to.deep.equal(['Loaded in ssh-agent'])
    const addAgentBtnAfter = el.shadowRoot!.querySelector('button[title="Add key to ssh-agent"]')
    expect(addAgentBtnAfter).to.be.null
  })

  it('surfaces the lookup error detail and Retry button when checking GitHub keys fails', async () => {
    seedGithubAccount({ id: 'gh-1', login: 'octocat', oauthToken: 'tok-1' })

    let attempts = 0
    listGithubHandler = () => {
      attempts++
      if (attempts === 1) {
        throw new Error('GitHub API error (502 Bad Gateway)')
      }
      return []
    }

    const el = await fixture<GnSshDialog>(html`<gn-ssh-dialog ?open=${true}></gn-ssh-dialog>`)
    await flush(50)
    await el.updateComplete

    const addBtn = Array.from(el.shadowRoot!.querySelectorAll('.key-actions button')).find(
      b => b.textContent?.trim() === 'Add to GitHub',
    ) as HTMLButtonElement
    addBtn.click()
    await flush()
    await el.updateComplete

    const panel = el.shadowRoot!.querySelector('.github-add-panel')!
    expect((panel.textContent ?? '').replace(/\s+/g, ' ')).to.include('GitHub API error (502 Bad Gateway)')
    const registerBtn = Array.from(panel.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Register Key',
    ) as HTMLButtonElement
    expect(registerBtn.disabled).to.be.true

    const retryBtn = Array.from(panel.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Retry',
    ) as HTMLButtonElement
    expect(retryBtn).to.exist
    retryBtn.click()
    await flush(50)
    await el.updateComplete

    expect(attempts).to.equal(2)
    expect(registerBtn.disabled).to.be.false
  })
})
