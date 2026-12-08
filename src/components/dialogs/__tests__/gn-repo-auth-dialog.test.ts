/**
 * Repository Authentication & SSH Dialog Tests
 */

import { expect, fixture, html } from '@open-wc/testing'
import '../gn-repo-auth-dialog.ts'
import type { SshKey } from '../../../services/git.service.ts'
import type { RegisteredRepositoryAuthSummary } from '../../../services/unified-profile.service.ts'
import { repositoryStore } from '../../../stores/repository.store.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import { unifiedProfileStore } from '../../../stores/unified-profile.store.ts'
import { UNIFIED_PROFILES_CONFIG_VERSION, type UnifiedProfilesConfig } from '../../../types/unified-profile.types.ts'
import { pushOverlay, removeOverlay } from '../../../utils/overlay-stack.ts'
import type { GnRepoAuthDialog } from '../gn-repo-auth-dialog.ts'

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

interface InvokedCall {
  command: string
  args: unknown
}

let cbId = 0
let invokedCalls: InvokedCall[] = []
let failCommands: Set<string> = new Set()
let mockRepos: unknown[] = []
let mockSshKeys: unknown[] = []
let mockKeyringTokens: Record<string, string | null> = {}
let mockConfirmAnswer: 'Ok' | 'Cancel' = 'Ok'
let mockPrunePreviewResult = {
  staleAssignmentPaths: [] as string[],
  staleOverridePaths: [] as string[],
  removedCount: 0,
}
let mockPruneApplyResult = {
  staleAssignmentPaths: [] as string[],
  staleOverridePaths: [] as string[],
  removedCount: 0,
}
const mockSshTestResult: unknown = {
  success: true,
  host: 'git@github.com',
  message: 'Hi octocat! You have successfully authenticated.',
  username: 'octocat',
}
let mockProfilesConfig: Record<string, unknown> = {
  version: 3,
  profiles: [],
  accounts: [],
  repositoryAssignments: {},
  repositoryTransportOverrides: {},
}

const mockInvoke: MockInvoke = async (command: string, args?: unknown) => {
  invokedCalls.push({ command, args })
  if (command === 'plugin:notification|is_permission_granted') return false

  if (failCommands.has(command)) {
    throw { code: 'COMMAND_ERROR', message: `${command} failed` }
  }

  switch (command) {
    case 'get_unified_profiles_config':
      return mockProfilesConfig
    case 'inspect_registered_repositories_auth':
      return mockRepos
    case 'get_ssh_keys':
      return mockSshKeys
    case 'get_keyring_token': {
      const key = (args as { key?: string } | undefined)?.key ?? ''
      return mockKeyringTokens[key] ?? null
    }
    case 'test_ssh_connection':
      return mockSshTestResult
    case 'prune_stale_repository_mappings': {
      const dryRun = Boolean((args as { dryRun?: boolean } | undefined)?.dryRun)
      return dryRun ? mockPrunePreviewResult : mockPruneApplyResult
    }
    case 'plugin:dialog|message':
    case 'plugin:dialog|confirm':
      return mockConfirmAnswer
    default:
      return null
  }
}

;(globalThis as unknown as { __TAURI_INTERNALS__: { invoke: MockInvoke; transformCallback: () => number } }).__TAURI_INTERNALS__ = {
  invoke: mockInvoke,
  transformCallback: () => cbId++,
}

function flush(): Promise<void> {
  return new Promise(r => setTimeout(r, 25))
}

function makeRepo(overrides: Partial<RegisteredRepositoryAuthSummary> = {}): RegisteredRepositoryAuthSummary {
  return {
    path: '/repos/app',
    name: 'app',
    sources: ['open'],
    existsOnDisk: true,
    isValidRepo: true,
    assignedProfileId: null,
    effectiveProfileId: 'profile-work',
    effectiveProfileName: 'Work',
    overrideConfig: null,
    remotes: [
      {
        remoteName: 'origin',
        remoteUrl: 'git@github.com:acme/app.git',
        pushUrl: null,
        hasSeparatePushUrl: false,
        protocol: 'ssh',
        effectiveTransport: 'ssh',
        policy: 'auto',
        credentialSource: 'profile-ssh-key',
        decisionReason: 'profileSshKey',
        sshHostDetails: null,
        effectiveSshKeyPath: '/home/user/.ssh/id_work',
        canonicalHttpsUrl: 'https://github.com/acme/app.git',
        suggestedSshUrl: null,
        profileSshHostAlias: null,
        fallbackAvailable: false,
        blockingError: null,
        hasProfileToken: true,
      },
    ],
    error: null,
    ...overrides,
  }
}

describe('gn-repo-auth-dialog', () => {
  const defaultKeys: SshKey[] = [
    {
      name: 'id_work',
      path: '/home/user/.ssh/id_work',
      publicPath: '/home/user/.ssh/id_work.pub',
      keyType: 'ed25519',
      fingerprint: 'SHA256:work',
      comment: 'work@example.com',
      publicKey: 'ssh-ed25519 AAA work@example.com',
    },
    {
      name: 'id_personal',
      path: '/home/user/.ssh/id_personal',
      publicPath: '/home/user/.ssh/id_personal.pub',
      keyType: 'ed25519',
      fingerprint: 'SHA256:personal',
      comment: 'personal@example.com',
      publicKey: 'ssh-ed25519 BBB personal@example.com',
    },
  ]

  const baseConfig: UnifiedProfilesConfig = {
    version: UNIFIED_PROFILES_CONFIG_VERSION,
    profiles: [
      {
        id: 'profile-work',
        name: 'Work',
        gitName: 'Work User',
        gitEmail: 'work@example.com',
        signingKey: null,
        urlPatterns: [],
        isDefault: true,
        color: '#3b82f6',
        defaultAccounts: {},
        sshKeyPath: '/home/user/.ssh/id_work',
      },
      {
        id: 'profile-personal',
        name: 'Personal',
        gitName: 'Personal User',
        gitEmail: 'personal@example.com',
        signingKey: null,
        urlPatterns: [],
        isDefault: false,
        color: '#10b981',
        defaultAccounts: {},
        sshKeyPath: '/home/user/.ssh/id_personal',
      },
    ],
    accounts: [
      {
        id: 'acc-connected',
        name: 'Connected GH',
        integrationType: 'github',
        config: { type: 'github' },
        urlPatterns: [],
        color: null,
        cachedUser: null,
        isDefault: true,
      },
      {
        id: 'acc-check',
        name: 'Keyring GH',
        integrationType: 'github',
        config: { type: 'github' },
        urlPatterns: [],
        color: null,
        cachedUser: null,
        isDefault: false,
      },
    ],
    repositoryAssignments: {},
    repositoryTransportOverrides: {},
  }

  beforeEach(() => {
    invokedCalls = []
    failCommands = new Set()
    mockRepos = []
    mockSshKeys = [...defaultKeys]
    mockKeyringTokens = { 'github_token_acc-check': 'secret-token' }
    mockConfirmAnswer = 'Ok'
    mockPrunePreviewResult = { staleAssignmentPaths: [], staleOverridePaths: [], removedCount: 0 }
    mockPruneApplyResult = { staleAssignmentPaths: [], staleOverridePaths: [], removedCount: 0 }
    mockProfilesConfig = baseConfig as unknown as Record<string, unknown>

    repositoryStore.getState().reset()
    unifiedProfileStore.getState().reset()
    unifiedProfileStore.getState().setConfig(baseConfig)
    unifiedProfileStore.getState().setAccountConnectionStatus('acc-connected', 'connected')
    uiStore.setState({ toasts: [] })
  })

  it('renders empty state when no registered repositories exist and works with zero open repositories', async () => {
    const el = await fixture<GnRepoAuthDialog>(html`<gn-repo-auth-dialog ?open=${true}></gn-repo-auth-dialog>`)
    await flush()
    await el.updateComplete

    const empty = el.shadowRoot!.querySelector('.empty-state')
    expect(empty).to.not.be.null
    expect(empty!.textContent).to.include('No registered repositories found')
    expect(empty!.textContent).to.include('SSH Key Management')

    const inspectCalls = invokedCalls.filter(c => c.command === 'inspect_registered_repositories_auth')
    expect(inspectCalls).to.have.lengthOf(1)
    expect(inspectCalls[0].args).to.deep.equal({
      openRepoPaths: [],
      recentRepoPaths: [],
      connectedAccountIds: ['acc-connected', 'acc-check'],
    })

    // Connected account used fast-path and did not hit keyring; non-connected account checked once.
    const keyringCalls = invokedCalls.filter(c => c.command === 'get_keyring_token')
    expect(keyringCalls).to.have.lengthOf(1)
  })

  it('shows a global error banner with Retry when batch inspection fails', async () => {
    failCommands.add('inspect_registered_repositories_auth')

    const el = await fixture<GnRepoAuthDialog>(html`<gn-repo-auth-dialog ?open=${true}></gn-repo-auth-dialog>`)
    await flush()
    await el.updateComplete

    const banner = el.shadowRoot!.querySelector('.banner.error')
    expect(banner).to.not.be.null
    expect(banner!.textContent).to.include('inspect_registered_repositories_auth failed')
    expect(banner!.textContent).to.include('Retry')
  })

  it('displays 0 remotes, expandable +N remotes, separate pushUrl warning, missing-on-disk, per-row errors, and supports search & filters', async () => {
    mockRepos = [
      makeRepo({
        path: '/repos/multi',
        name: 'multi',
        sources: ['open', 'bookmark'],
        remotes: [
          {
            remoteName: 'origin',
            remoteUrl: 'git@github.com:acme/multi.git',
            pushUrl: 'git@github.com:acme/multi-push.git',
            hasSeparatePushUrl: true,
            protocol: 'ssh',
            effectiveTransport: 'ssh',
            policy: 'auto',
            credentialSource: 'repo-override-key',
            decisionReason: 'repoOverrideSshKey',
            sshHostDetails: null,
            effectiveSshKeyPath: '/home/user/.ssh/id_work',
            canonicalHttpsUrl: 'https://github.com/acme/multi.git',
            suggestedSshUrl: null,
            profileSshHostAlias: null,
            fallbackAvailable: false,
            blockingError: null,
            hasProfileToken: true,
          },
          {
            remoteName: 'upstream',
            remoteUrl: 'https://github.com/upstream/multi.git',
            pushUrl: null,
            hasSeparatePushUrl: false,
            protocol: 'https',
            effectiveTransport: 'https',
            policy: 'auto',
            credentialSource: 'https-profile-token',
            decisionReason: 'noSshCredentialsUsingHttpsFallback',
            sshHostDetails: null,
            effectiveSshKeyPath: null,
            canonicalHttpsUrl: null,
            suggestedSshUrl: 'git@github.com:upstream/multi.git',
            profileSshHostAlias: null,
            fallbackAvailable: false,
            blockingError: null,
            hasProfileToken: true,
          },
        ],
      }),
      makeRepo({
        path: '/repos/no-remotes',
        name: 'no-remotes',
        sources: ['recent'],
        remotes: [],
        error: 'Partial inspection warning',
      }),
      makeRepo({
        path: '/repos/gone',
        name: 'gone',
        sources: ['assigned'],
        existsOnDisk: false,
        isValidRepo: false,
        remotes: [],
      }),
    ]

    const el = await fixture<GnRepoAuthDialog>(html`<gn-repo-auth-dialog ?open=${true}></gn-repo-auth-dialog>`)
    await flush()
    await el.updateComplete

    const cards = el.shadowRoot!.querySelectorAll('.repo-card')
    expect(cards).to.have.lengthOf(3)

    // Multi-remote card shows separate pushUrl warning and +1 toggle
    const multiCard = cards[0]
    expect(multiCard.textContent).to.include('Separate push URL')
    expect(multiCard.textContent).to.include('git@github.com:acme/multi-push.git')
    const expandBtn = multiCard.querySelector('button[aria-expanded]') as HTMLButtonElement
    expect(expandBtn.textContent?.trim()).to.equal('+1')
    expect(multiCard.textContent).to.not.include('upstream')

    expandBtn.click()
    await el.updateComplete
    expect(multiCard.textContent).to.include('upstream')

    // 0 remotes & per-row error
    expect(cards[1].textContent).to.include('No remote configured')
    expect(cards[1].textContent).to.include('Partial inspection warning')

    // Missing on disk
    expect(cards[2].textContent).to.include('Missing on disk')

    // Filter to Issues / Missing
    const chips = Array.from(el.shadowRoot!.querySelectorAll('.filter-chip')) as HTMLButtonElement[]
    const issuesChip = chips.find(c => c.textContent?.includes('Issues / Missing'))!
    issuesChip.click()
    await el.updateComplete
    expect(el.shadowRoot!.querySelectorAll('.repo-card')).to.have.lengthOf(2)

    // Filter back to All and search
    chips[0].click()
    await el.updateComplete
    const searchInput = el.shadowRoot!.querySelector('.search-input') as HTMLInputElement
    searchInput.value = 'upstream'
    searchInput.dispatchEvent(new Event('input'))
    await el.updateComplete
    expect(el.shadowRoot!.querySelectorAll('.repo-card')).to.have.lengthOf(1)
  })

  it('removes repo SSH key override while preserving explicit policy and never deleting ~/.ssh files', async () => {
    const repo = makeRepo({
      overrideConfig: { policy: 'sshOnly', sshKeyPath: '/home/user/.ssh/id_work' },
    })
    mockRepos = [repo]

    const el = await fixture<GnRepoAuthDialog>(html`<gn-repo-auth-dialog ?open=${true}></gn-repo-auth-dialog>`)
    await flush()
    await el.updateComplete

    const authChangedPaths: Array<string | undefined> = []
    el.addEventListener('repo-auth-changed', (e: Event) => {
      authChangedPaths.push((e as CustomEvent<{ repositoryPath?: string }>).detail?.repositoryPath)
    })

    // Simulate backend clearing sshKeyPath on re-inspect
    mockRepos = [
      makeRepo({
        overrideConfig: { policy: 'sshOnly', sshKeyPath: null },
      }),
    ]

    const removeBtn = el.shadowRoot!.querySelector('.remove-repo-key-btn') as HTMLButtonElement
    expect(removeBtn.disabled).to.be.false
    removeBtn.click()
    await flush()
    await el.updateComplete

    const overrideCall = invokedCalls.find(c => c.command === 'set_repo_transport_override')
    expect(overrideCall).to.not.be.undefined
    expect(overrideCall!.args).to.deep.equal({
      repoPath: '/repos/app',
      overrideConfig: { policy: 'sshOnly', sshKeyPath: null },
    })
    expect(invokedCalls.some(c => c.command === 'delete_ssh_key')).to.be.false
    expect(authChangedPaths).to.deep.equal(['/repos/app'])
    expect(el.shadowRoot!.querySelector('.repo-card')!.textContent).to.include('files in ~/.ssh were not modified')
  })

  it('shows guided HTTPS to SSH conversion preview without mutating .git/config until explicitly clicked, then preserves pushUrl and emits events', async () => {
    mockRepos = [
      makeRepo({
        path: '/repos/https-repo',
        name: 'https-repo',
        remotes: [
          {
            remoteName: 'origin',
            remoteUrl: 'https://github.com/acme/https-repo.git',
            pushUrl: 'https://github.com/acme/push-only.git',
            hasSeparatePushUrl: true,
            protocol: 'https',
            effectiveTransport: 'https',
            policy: 'auto',
            credentialSource: 'https-profile-token',
            decisionReason: 'noSshCredentialsUsingHttpsFallback',
            sshHostDetails: null,
            effectiveSshKeyPath: null,
            canonicalHttpsUrl: null,
            suggestedSshUrl: 'git@github.com:acme/https-repo.git',
            profileSshHostAlias: 'github-work',
            fallbackAvailable: false,
            blockingError: null,
            hasProfileToken: true,
          },
        ],
      }),
    ]

    const el = await fixture<GnRepoAuthDialog>(html`<gn-repo-auth-dialog ?open=${true}></gn-repo-auth-dialog>`)
    await flush()
    await el.updateComplete

    const policySelect = el.shadowRoot!.querySelector('.policy-select') as HTMLSelectElement
    policySelect.value = 'sshOnly'
    policySelect.dispatchEvent(new Event('change'))
    await el.updateComplete

    // Preview must appear with From -> To and pushUrl preservation note, without calling set_remote_url yet
    const convertPanel = el.shadowRoot!.querySelector('.convert-panel')
    expect(convertPanel).to.not.be.null
    expect(convertPanel!.textContent).to.include('From: https://github.com/acme/https-repo.git')
    expect(convertPanel!.textContent).to.include('To: git@github.com:acme/https-repo.git')
    expect(convertPanel!.textContent).to.include('Separate push URL will be preserved')
    expect(invokedCalls.some(c => c.command === 'set_remote_url')).to.be.false

    const events: Array<{ type: string; path?: string }> = []
    el.addEventListener('remotes-changed', (e: Event) => {
      events.push({ type: 'remotes-changed', path: (e as CustomEvent<{ repositoryPath?: string }>).detail?.repositoryPath })
    })
    el.addEventListener('repo-auth-changed', (e: Event) => {
      events.push({ type: 'repo-auth-changed', path: (e as CustomEvent<{ repositoryPath?: string }>).detail?.repositoryPath })
    })

    const convertBtn = el.shadowRoot!.querySelector('.save-convert-btn') as HTMLButtonElement
    convertBtn.click()
    await flush()
    await el.updateComplete

    const setOverrideCall = invokedCalls.find(c => c.command === 'set_repo_transport_override')
    expect(setOverrideCall?.args).to.deep.equal({
      repoPath: '/repos/https-repo',
      overrideConfig: { policy: 'sshOnly', sshKeyPath: null },
    })
    const setRemoteCall = invokedCalls.find(c => c.command === 'set_remote_url')
    expect(setRemoteCall?.args).to.deep.equal({
      path: '/repos/https-repo',
      name: 'origin',
      url: 'git@github.com:acme/https-repo.git',
      push: false,
    })
    expect(events).to.deep.equal([
      { type: 'remotes-changed', path: '/repos/https-repo' },
      { type: 'repo-auth-changed', path: '/repos/https-repo' },
    ])
  })

  it('tests SSH connection using the resolved effectiveSshKeyPath and updates store on profile assignment', async () => {
    mockRepos = [
      makeRepo({
        path: '/repos/ssh-repo',
        name: 'ssh-repo',
      }),
    ]

    const el = await fixture<GnRepoAuthDialog>(html`<gn-repo-auth-dialog ?open=${true}></gn-repo-auth-dialog>`)
    await flush()
    await el.updateComplete

    const testBtn = el.shadowRoot!.querySelector('.test-ssh-btn') as HTMLButtonElement
    testBtn.click()
    await flush()
    await el.updateComplete

    const sshTestCall = invokedCalls.find(c => c.command === 'test_ssh_connection')
    expect(sshTestCall?.args).to.deep.equal({
      host: 'git@github.com:acme/app.git',
      identityKeyPath: '/home/user/.ssh/id_work',
    })
    expect(el.shadowRoot!.querySelector('.repo-card')!.textContent).to.include('SSH connection succeeded')
    expect(el.shadowRoot!.querySelector('.repo-card')!.textContent).to.include('octocat')

    // Assign profile and verify store update
    const profileSelect = el.shadowRoot!.querySelector('.profile-select') as HTMLSelectElement
    profileSelect.value = 'profile-personal'
    profileSelect.dispatchEvent(new Event('change'))
    await flush()
    await el.updateComplete

    expect(unifiedProfileStore.getState().config?.repositoryAssignments['/repos/ssh-repo']).to.equal('profile-personal')
  })

  it('closes on Escape only when it is the top overlay', async () => {
    const el = await fixture<GnRepoAuthDialog>(html`<gn-repo-auth-dialog ?open=${true}></gn-repo-auth-dialog>`)
    await flush()
    await el.updateComplete

    let closedCount = 0
    el.addEventListener('close', () => {
      closedCount++
    })

    const upperOverlay = document.createElement('div')
    pushOverlay(upperOverlay)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closedCount).to.equal(0)

    removeOverlay(upperOverlay)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closedCount).to.equal(1)
  })

  it('shows orphan cleanup banner when repositories are missing on disk and prunes after preview and confirmation', async () => {
    mockRepos = [
      makeRepo({ path: '/repos/present', name: 'present', existsOnDisk: true }),
      makeRepo({
        path: '/repos/missing-gone',
        name: 'missing-gone',
        sources: ['assigned', 'override'],
        existsOnDisk: false,
        isValidRepo: false,
        assignedProfileId: 'profile-work',
        overrideConfig: { policy: 'sshOnly', sshKeyPath: null },
        remotes: [],
      }),
    ]
    mockPrunePreviewResult = {
      staleAssignmentPaths: ['/repos/missing-gone'],
      staleOverridePaths: ['/repos/missing-gone'],
      removedCount: 0,
    }
    mockPruneApplyResult = {
      staleAssignmentPaths: ['/repos/missing-gone'],
      staleOverridePaths: ['/repos/missing-gone'],
      removedCount: 2,
    }

    const el = await fixture<GnRepoAuthDialog>(html`<gn-repo-auth-dialog ?open=${true}></gn-repo-auth-dialog>`)
    await flush()
    await el.updateComplete

    const banner = el.shadowRoot!.querySelector('.stale-cleanup-banner')
    expect(banner).to.not.be.null
    expect(banner!.textContent).to.include('1 registered repository is missing on disk')

    // Cancelling confirmation must NOT execute destructive prune
    mockConfirmAnswer = 'Cancel'
    const previewBtn = el.shadowRoot!.querySelector('.preview-cleanup-btn') as HTMLButtonElement
    previewBtn.click()
    await flush()
    await el.updateComplete

    const pruneCallsAfterCancel = invokedCalls.filter(c => c.command === 'prune_stale_repository_mappings')
    expect(pruneCallsAfterCancel).to.have.lengthOf(1)
    expect(pruneCallsAfterCancel[0].args).to.deep.equal({ dryRun: true })

    // Confirming executes non-dry-run prune, reloads profiles & inventory, and emits repo-auth-changed
    mockConfirmAnswer = 'Ok'
    mockRepos = [makeRepo({ path: '/repos/present', name: 'present', existsOnDisk: true })]
    let authChangedCount = 0
    el.addEventListener('repo-auth-changed', () => {
      authChangedCount++
    })

    previewBtn.click()
    await flush()
    await el.updateComplete

    const pruneCallsAfterConfirm = invokedCalls.filter(c => c.command === 'prune_stale_repository_mappings')
    expect(pruneCallsAfterConfirm).to.have.lengthOf(3)
    expect(pruneCallsAfterConfirm[1].args).to.deep.equal({ dryRun: true })
    expect(pruneCallsAfterConfirm[2].args).to.deep.equal({ dryRun: false, paths: ['/repos/missing-gone'] })
    expect(invokedCalls.filter(c => c.command === 'get_unified_profiles_config')).to.have.lengthOf(1)
    expect(invokedCalls.filter(c => c.command === 'inspect_registered_repositories_auth')).to.have.lengthOf(2)
    expect(authChangedCount).to.equal(1)
    expect(el.shadowRoot!.querySelector('.stale-cleanup-banner')).to.be.null
  })
})
