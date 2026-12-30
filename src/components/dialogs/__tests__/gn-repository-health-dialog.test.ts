// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html, waitUntil } from '@open-wc/testing'
import { installAutoConfirmDialogs, type AutoConfirmDialogsController } from '../../../test-utils/confirm-dialog.ts'
import '../gn-repository-health-dialog.ts'
import { clearTransportHistory, recordTransportEvent } from '../../../services/transport-history.service.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import { unifiedProfileStore } from '../../../stores/unified-profile.store.ts'
import { UNIFIED_PROFILES_CONFIG_VERSION } from '../../../types/unified-profile.types.ts'
import { releaseMaintenance, resetMaintenanceLocks, tryAcquireMaintenance } from '../../../utils/maintenance-confirms.ts'
import { releaseRefOp, tryAcquireRefOp } from '../../../utils/ref-lock.ts'
import type { GnRepositoryHealthDialog } from '../gn-repository-health-dialog.ts'

/**
 * Repository Health Dialog — destructive action gating.
 *
 * `run_gc` and `run_prune` are reachable from BOTH this dialog and the command
 * palette. They remove unreachable objects irreversibly, so both surfaces must
 * gate them behind the same confirmation — a gate on only one surface just
 * moves the unguarded route rather than closing it.
 */

// ── Tauri mock (must be set before any imports) ────────────────────────────
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
const invokeHistory: Array<{ command: string; args?: unknown }> = []
let confirmResult = true
let dialogs: AutoConfirmDialogsController

const defaultMockInvoke: MockInvoke = async (command: string) => {
  if (command === 'plugin:notification|is_permission_granted') return false
  if (command === 'get_repository_health') {
    return { objectCount: 10, packCount: 1, looseObjectCount: 9, repositorySize: 1024, hasReflog: true }
  }
  return null
}

let mockInvoke: MockInvoke = defaultMockInvoke

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => {
    invokeHistory.push({ command, args })
    return mockInvoke(command, args)
  },
  transformCallback: () => cbId++,
}

const REPO_PATH = '/test/repo'

function findCommands(name: string): Array<{ command: string; args?: unknown }> {
  return invokeHistory.filter(h => h.command === name)
}

async function render(): Promise<GnRepositoryHealthDialog> {
  const el = await fixture<GnRepositoryHealthDialog>(html` <gn-repository-health-dialog .repositoryPath=${REPO_PATH} ?open=${true}></gn-repository-health-dialog> `)
  await el.updateComplete
  return el
}

interface Internal {
  runGc: (aggressive: boolean) => Promise<void>
  runPrune: () => Promise<void>
}

function internalOf(el: GnRepositoryHealthDialog): Internal {
  return el as unknown as Internal
}

// ── Tests ──────────────────────────────────────────────────────────────────
describe('gn-repository-health-dialog destructive actions', () => {
  beforeEach(() => {
    invokeHistory.length = 0
    confirmResult = true
    dialogs = installAutoConfirmDialogs({ respond: () => confirmResult })
  })

  afterEach(() => {
    dialogs.dispose()
  })

  it('does not run GC when the confirm is declined', async () => {
    confirmResult = false
    const el = await render()
    invokeHistory.length = 0

    await internalOf(el).runGc(false)

    expect(findCommands('run_gc')).to.have.length(0)
  })

  it('runs GC once confirmed', async () => {
    const el = await render()
    invokeHistory.length = 0

    await internalOf(el).runGc(false)

    expect(findCommands('run_gc')).to.have.length(1)
  })

  it('does not run prune when the confirm is declined', async () => {
    confirmResult = false
    const el = await render()
    invokeHistory.length = 0

    await internalOf(el).runPrune()

    expect(findCommands('run_prune')).to.have.length(0)
  })

  it('runs prune once confirmed', async () => {
    const el = await render()
    invokeHistory.length = 0

    await internalOf(el).runPrune()

    expect(findCommands('run_prune')).to.have.length(1)
  })
})

describe('gn-repository-health-dialog deferred close', () => {
  beforeEach(() => {
    resetMaintenanceLocks()
    invokeHistory.length = 0
    confirmResult = true
    dialogs = installAutoConfirmDialogs({ respond: () => confirmResult })
    mockInvoke = defaultMockInvoke
  })

  afterEach(() => {
    dialogs.dispose()
    resetMaintenanceLocks()
    mockInvoke = defaultMockInvoke
  })

  // Closing this dialog DESTROYS the element, so the host refuses while gc is
  // in flight. Refusing alone left it open and pinned to a repo whose tab was
  // gone — and its own guard (!pinnedRepoPath || runningAction) then allowed a
  // SECOND gc against that repo once the first finished.
  it('closes immediately when idle', async () => {
    const el = await render()
    let closed = 0
    el.addEventListener('close', () => {
      closed++
    })

    el.closeWhenIdle()

    expect(closed).to.equal(1)
  })

  it('defers the close until the running action lands, and blocks new ones', async () => {
    let resolveGc!: (v: unknown) => void
    mockInvoke = async (command: string) => {
      if (command === 'run_gc')
        return new Promise(r => {
          resolveGc = r
        })
      return null
    }

    const el = await render()
    let closed = 0
    el.addEventListener('close', () => {
      closed++
    })

    const gc = internalOf(el).runGc(true)
    await waitUntil(() => Boolean(resolveGc), 'gc started')
    await el.updateComplete
    expect(el.isRunning, 'gc in flight').to.be.true

    el.closeWhenIdle()
    await el.updateComplete
    expect(closed, 'not closed while gc runs').to.equal(0)

    // A second action must be refused while the close is pending.
    invokeHistory.length = 0
    await internalOf(el).runPrune()
    expect(findCommands('run_prune'), 'no new action once closing').to.have.length(0)

    resolveGc(null)
    await gc
    await el.updateComplete

    expect(closed, 'closed once the gc landed').to.equal(1)
  })

  // gc and prune claim `runningAction` BEFORE the confirm, so a double-click
  // cannot stack two "permanently deletes unreachable objects" warnings. That
  // makes the declined confirm — and a lost claim race — two more ways out of
  // "running", and settleClosePending was wired only into the `finally`. A tab
  // closed during the confirm therefore left closePending stuck true with
  // nothing running: the dialog stayed open pinned to a repo with no tab,
  // having just promised in a toast that it would close.
  it('closes when the confirm that was up during the tab close is declined', async () => {
    dialogs.dispose()
    dialogs = installAutoConfirmDialogs({ hold: true })
    mockInvoke = async () => null

    const el = await render()
    let closed = 0
    el.addEventListener('close', () => {
      closed++
    })

    const gc = internalOf(el).runGc(false)
    await waitUntil(() => dialogs.pendingCount > 0, 'gc confirm opened')
    expect(el.isRunning, 'claimed before the confirm').to.be.true

    // The pinned repo's tab closes while the confirm is still up.
    el.closeWhenIdle()
    await el.updateComplete
    expect(closed, 'cannot close with an action claimed').to.equal(0)

    dialogs.release(false)
    await gc
    await el.updateComplete

    expect(findCommands('run_gc'), 'declined, so nothing ran').to.have.length(0)
    expect(closed, 'the deferred close must still be honoured').to.equal(1)
  })

  it('closes when prune loses the maintenance claim after the tab closed', async () => {
    dialogs.dispose()
    dialogs = installAutoConfirmDialogs({ hold: true })
    mockInvoke = async () => null

    const el = await render()
    let closed = 0
    el.addEventListener('close', () => {
      closed++
    })

    const prune = internalOf(el).runPrune()
    await waitUntil(() => dialogs.pendingCount > 0, 'prune confirm opened')

    el.closeWhenIdle()
    await el.updateComplete
    expect(closed, 'cannot close with an action claimed').to.equal(0)

    // Another surface takes the maintenance slot while the confirm is up.
    expect(tryAcquireMaintenance(REPO_PATH), 'other surface wins the slot').to.be.true

    dialogs.release(true)
    await prune
    await el.updateComplete

    expect(findCommands('run_prune'), 'refused, so nothing ran').to.have.length(0)
    expect(closed, 'the deferred close must still be honoured').to.equal(1)

    releaseMaintenance(REPO_PATH)
  })
})

describe('gn-repository-health-dialog maintenance lock', () => {
  beforeEach(() => {
    resetMaintenanceLocks()
    // An earlier suite swaps in a hanging gc mock; restore the default so
    // these tests are not left waiting on it.
    mockInvoke = defaultMockInvoke
    dialogs = installAutoConfirmDialogs()
  })

  afterEach(() => {
    dialogs.dispose()
  })

  // gc/prune/fsck have two implementations — this dialog and the command
  // palette — and only this one tracked concurrency, so a palette run could
  // start a second maintenance command against the same repo. git's pid lock
  // catches gc-vs-gc with a raw error; it does not serialise gc-vs-prune.
  it('refuses to start when the palette already holds the repo', async () => {
    const el = await render()
    invokeHistory.length = 0

    // The palette claims the slot first.
    expect(tryAcquireMaintenance(REPO_PATH)).to.be.true

    await internalOf(el).runGc(true)

    expect(findCommands('run_gc'), 'no second gc while one is running').to.have.length(0)
  })

  it('releases the slot so the next run is allowed', async () => {
    const el = await render()
    invokeHistory.length = 0

    await internalOf(el).runGc(false)
    expect(findCommands('run_gc')).to.have.length(1)

    // Slot released in the finally, so the palette can claim it afterwards.
    expect(tryAcquireMaintenance(REPO_PATH), 'slot free after the run').to.be.true
    releaseMaintenance(REPO_PATH)
  })

  it('renders error state instead of fabricated healthy stats when loading stats fails', async () => {
    uiStore.setState({ toasts: [] })
    mockInvoke = async (command: string) => {
      if (command === 'get_repository_stats' || command === 'get_pack_info') {
        throw { code: 'COMMAND_ERROR', message: 'Corrupt git repository' }
      }
      return null
    }

    const el = await render()
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    expect(el.shadowRoot!.textContent).to.include('Failed to load health information')
    expect(el.shadowRoot!.textContent).to.not.include('Repository is healthy')
    expect(uiStore.getState().toasts.some(t => t.type === 'error')).to.be.true
  })
})

describe('gn-repository-health-dialog compact layout', () => {
  beforeEach(() => {
    resetMaintenanceLocks()
    mockInvoke = defaultMockInvoke
    invokeHistory.length = 0
    dialogs = installAutoConfirmDialogs()
  })

  afterEach(() => {
    dialogs.dispose()
    resetMaintenanceLocks()
    mockInvoke = defaultMockInvoke
  })

  /** Stats mock that yields `recs` recommendations and warned tiles. */
  function statsMock(opts: { loose: number; packs: number }): MockInvoke {
    return async (command: string) => {
      if (command === 'plugin:notification|is_permission_granted') return false
      if (command === 'get_repository_stats') return { count: 1000, loose: opts.loose, sizeKb: 2048 }
      if (command === 'get_pack_info') return { packCount: opts.packs, packSizeKb: 1024 }
      if (command === 'get_branches' || command === 'get_tags' || command === 'get_stashes') return []
      if (command === 'get_repo_stats') {
        // Commit times arrive from the backend in seconds.
        return { totalCommits: 42, totalContributors: 3, firstCommitDate: 0, latestCommitDate: Math.floor(Date.now() / 1000) - 3_600 }
      }
      return null
    }
  }

  async function settle(el: GnRepositoryHealthDialog): Promise<void> {
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete
  }

  it('lays statistics out as eight tiles in a single grid', async () => {
    mockInvoke = statsMock({ loose: 10, packs: 1 })
    const el = await render()
    await settle(el)

    const tiles = el.shadowRoot!.querySelectorAll('.stats-grid .stat-card')
    expect(tiles.length, 'eight metrics, four per row').to.equal(8)
    expect(el.shadowRoot!.querySelector('.stat-card.has-warning'), 'nothing above threshold').to.be.null
  })

  it('flags loose objects and pack files above their thresholds', async () => {
    mockInvoke = statsMock({ loose: 800, packs: 14 })
    const el = await render()
    await settle(el)

    const warned = el.shadowRoot!.querySelectorAll('.stat-card.has-warning')
    expect(warned.length).to.equal(2)
    expect(el.shadowRoot!.textContent).to.include('>500')
    expect(el.shadowRoot!.textContent).to.include('>10')
  })

  it('puts the diagnosis in a banner above the statistics', async () => {
    mockInvoke = statsMock({ loose: 800, packs: 1 })
    const el = await render()
    await settle(el)

    const banner = el.shadowRoot!.querySelector('.health-banner.warning')
    expect(banner, 'a recommendation renders the warning banner').to.not.be.null
    expect(banner!.querySelectorAll('.rec-list li').length).to.equal(1)

    // The banner leads: it precedes the stats grid in document order.
    const content = el.shadowRoot!.querySelector('.content')!
    expect(content.firstElementChild).to.equal(banner)
  })

  it('renders the healthy banner when nothing is recommended', async () => {
    mockInvoke = statsMock({ loose: 10, packs: 1 })
    const el = await render()
    await settle(el)

    const banner = el.shadowRoot!.querySelector('.health-banner.healthy')
    expect(banner, 'healthy banner').to.not.be.null
    expect(banner!.textContent).to.include('Repository is healthy')
    expect(el.shadowRoot!.querySelector('.health-meta')?.textContent).to.include('Latest commit 1h ago')
    expect(el.shadowRoot!.querySelector('.health-banner-text')?.textContent).to.include('no maintenance needed')
  })

  it('labels GC as recommended when loose objects exceed the threshold', async () => {
    mockInvoke = statsMock({ loose: 800, packs: 1 })
    const el = await render()
    await settle(el)

    const gc = Array.from(el.shadowRoot!.querySelectorAll('.action-btn')).find(b => /Garbage Collection/.test(b.textContent ?? ''))!
    expect(gc.classList.contains('recommended')).to.be.true
    expect(gc.querySelector('.action-pill.rec')?.textContent).to.include('Recommended')
  })

  it('marks fsck read-only and prune destructive', async () => {
    mockInvoke = statsMock({ loose: 10, packs: 1 })
    const el = await render()
    await settle(el)

    const card = (title: RegExp): Element => Array.from(el.shadowRoot!.querySelectorAll('.action-btn')).find(b => title.test(b.textContent ?? ''))!

    expect(card(/File System Check/).querySelector('.action-pill.safe')?.textContent).to.include('Read-only')
    expect(card(/Prune/).classList.contains('destructive')).to.be.true
    expect(card(/Prune/).querySelector('.action-pill.caution')?.textContent).to.include('Destructive')
  })

  it('Refresh reloads the stats and keeps the dialog open', async () => {
    mockInvoke = statsMock({ loose: 10, packs: 1 })
    const el = await render()
    await settle(el)
    invokeHistory.length = 0

    const refresh = Array.from(el.shadowRoot!.querySelectorAll('button.secondary')).find(b => /Refresh/.test(b.textContent ?? '')) as HTMLButtonElement
    refresh.click()
    await settle(el)

    expect(findCommands('get_repository_stats').length).to.be.greaterThan(0)
    expect(el.isRunning, 'a reload is not a maintenance run').to.equal(false)
  })

  it('disables Refresh and Done while an action runs', async () => {
    let resolveGc!: (v: unknown) => void
    mockInvoke = async (command: string) => {
      if (command === 'run_gc')
        return new Promise(r => {
          resolveGc = r
        })
      if (command === 'get_repository_stats') return { count: 1000, loose: 10, sizeKb: 2048 }
      if (command === 'get_pack_info') return { packCount: 1, packSizeKb: 1024 }
      return null
    }

    const el = await render()
    await settle(el)

    const gc = internalOf(el).runGc(false)
    await waitUntil(() => Boolean(resolveGc), 'gc started')
    await settle(el)
    expect(el.isRunning).to.be.true

    const refresh = Array.from(el.shadowRoot!.querySelectorAll('button.secondary')).find(b => /Refresh/.test(b.textContent ?? '')) as HTMLButtonElement
    const done = el.shadowRoot!.querySelector('button.primary') as HTMLButtonElement
    expect(refresh.disabled).to.be.true
    expect(done.disabled).to.be.true
    expect(el.shadowRoot!.querySelector('.health-banner.running'), 'running banner').to.not.be.null

    resolveGc(null)
    await gc
    // runGc reloads the stats on success. That reload flips `loading`, which
    // swaps the whole template through the loading branch and BACK — so the
    // footer is re-created and a button captured earlier is a detached node.
    await settle(el)
    const doneAfter = el.shadowRoot!.querySelector('button.primary') as HTMLButtonElement
    expect(doneAfter.disabled, 'Done revives once the run lands').to.equal(false)
  })

  it('keeps fsck clickable while only the working tree is locked', async () => {
    mockInvoke = statsMock({ loose: 10, packs: 1 })
    const el = await render()
    await settle(el)

    expect(tryAcquireRefOp(REPO_PATH)).to.be.true
    await el.updateComplete

    const card = (title: RegExp): HTMLButtonElement => Array.from(el.shadowRoot!.querySelectorAll('.action-btn')).find(b => title.test(b.textContent ?? '')) as HTMLButtonElement

    expect(card(/Garbage Collection/).disabled).to.be.true
    expect(card(/Prune/).disabled).to.be.true
    expect(card(/File System Check/).disabled, 'fsck writes nothing').to.equal(false)

    releaseRefOp(REPO_PATH)
    await el.updateComplete
    expect(card(/Garbage Collection/).disabled).to.equal(false)
  })
})

describe('gn-repository-health-dialog transport inspector', () => {
  beforeEach(() => {
    resetMaintenanceLocks()
    clearTransportHistory()
    invokeHistory.length = 0
  })

  afterEach(() => {
    resetMaintenanceLocks()
    clearTransportHistory()
    unifiedProfileStore.getState().reset()
    mockInvoke = defaultMockInvoke
  })

  it('passes resolved hasProfileToken from unified profile store to inspect_remote_transport', async () => {
    unifiedProfileStore.getState().setConfig({
      version: UNIFIED_PROFILES_CONFIG_VERSION,
      profiles: [
        {
          id: 'p-work',
          name: 'Work',
          gitName: 'Alice',
          gitEmail: 'alice@work.example',
          signingKey: null,
          urlPatterns: [],
          isDefault: true,
          color: '#3b82f6',
          defaultAccounts: { github: 'acc-gh' },
        },
      ],
      accounts: [
        {
          id: 'acc-gh',
          name: 'Work GitHub',
          integrationType: 'github',
          config: { type: 'github' },
          color: null,
          cachedUser: null,
          urlPatterns: [],
          isDefault: true,
        },
      ],
      repositoryAssignments: { [REPO_PATH]: 'p-work' },
    })

    mockInvoke = async (command: string) => {
      if (command === 'plugin:notification|is_permission_granted') return false
      if (command === 'get_repository_stats') return { count: 100, loose: 5, sizeKb: 512 }
      if (command === 'get_pack_info') return { packCount: 1, packSizeKb: 256 }
      if (command === 'get_branches' || command === 'get_tags' || command === 'get_stashes') return []
      if (command === 'get_repo_stats') return { totalCommits: 10, totalContributors: 2, firstCommitDate: 0, latestCommitDate: 0 }
      if (command === 'get_remotes') {
        return [{ name: 'origin', url: 'https://github.com/acme/repo.git', pushUrl: null }]
      }
      if (command === 'get_keyring_token') {
        return 'ghp_test_token'
      }
      if (command === 'inspect_remote_transport') {
        return {
          remoteName: 'origin',
          remoteUrl: 'https://github.com/acme/repo.git',
          pushUrl: null,
          hasSeparatePushUrl: false,
          protocol: 'https',
          effectiveTransport: 'https',
          policy: 'auto',
          credentialSource: 'https-profile-token',
          decisionReason: 'noSshCredentialsUsingHttpsFallback',
          sshHostDetails: null,
          effectiveSshKeyPath: null,
          canonicalHttpsUrl: 'https://github.com/acme/repo.git',
          suggestedSshUrl: 'git@github.com:acme/repo.git',
          profileSshHostAlias: null,
          fallbackAvailable: false,
          blockingError: null,
        }
      }
      return null
    }

    const el = await render()
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    const inspectCalls = findCommands('inspect_remote_transport')
    expect(inspectCalls).to.have.length(1)
    expect(inspectCalls[0].args).to.deep.equal({
      repoPath: REPO_PATH,
      remoteName: 'origin',
      hasProfileToken: true,
    })
  })

  it('displays read-only transport inspection, updates reactively on history events, and dispatches open-remote-dialog for pinnedRepoPath', async () => {
    mockInvoke = async (command: string) => {
      if (command === 'plugin:notification|is_permission_granted') return false
      if (command === 'get_repository_stats') return { count: 100, loose: 5, sizeKb: 512 }
      if (command === 'get_pack_info') return { packCount: 1, packSizeKb: 256 }
      if (command === 'get_branches' || command === 'get_tags' || command === 'get_stashes') return []
      if (command === 'get_repo_stats') return { totalCommits: 10, totalContributors: 2, firstCommitDate: 0, latestCommitDate: 0 }
      if (command === 'get_remotes') {
        return [{ name: 'origin', url: 'git@github-work:acme/repo.git', pushUrl: null }]
      }
      if (command === 'inspect_remote_transport') {
        return {
          remoteName: 'origin',
          remoteUrl: 'git@github-work:acme/repo.git',
          pushUrl: null,
          hasSeparatePushUrl: false,
          protocol: 'ssh',
          effectiveTransport: 'ssh',
          policy: 'auto',
          credentialSource: 'profile-ssh-key',
          decisionReason: 'profileSshKey',
          sshHostDetails: { alias: 'github-work', hostname: 'github.com', port: 22, user: 'git', proxyJump: null },
          effectiveSshKeyPath: '/home/user/.ssh/id_work',
          canonicalHttpsUrl: 'https://github.com/acme/repo.git',
          suggestedSshUrl: null,
          profileSshHostAlias: 'github-work',
          fallbackAvailable: true,
          blockingError: null,
        }
      }
      return null
    }

    const el = await render()
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    const section = el.shadowRoot!.querySelector('.transport-section')
    expect(section).to.not.be.null
    expect(section!.textContent).to.include('Remote Transport & Effective Auth')
    expect(section!.textContent).to.include('origin (SSH)')
    expect(section!.textContent).to.include('Profile SSH Key')
    expect(section!.textContent).to.include('github-work → github.com:22')

    // Simulate live repositoryPath switch (Ctrl+Tab): dialog stays pinned to REPO_PATH
    el.repositoryPath = '/other/repo'
    await el.updateComplete

    recordTransportEvent({
      repoPath: REPO_PATH,
      remoteName: 'origin',
      operation: 'fetch',
      effectiveTransport: 'https',
      fallbackOccurred: true,
      fallbackReason: 'publickey_denied',
      decisionReason: 'noSshCredentialsUsingHttpsFallback',
      timestampMs: Date.now(),
    })
    await el.updateComplete

    expect(section!.querySelector('.transport-fallback-badge')?.textContent).to.include('Fallback')
    expect(section!.textContent).to.include('SSH key rejected (publickey)')

    const openRemoteEvents: Array<{ repoPath?: string }> = []
    const onOpenRemote = (e: Event) => {
      openRemoteEvents.push((e as CustomEvent<{ repoPath?: string }>).detail)
    }
    window.addEventListener('open-remote-dialog', onOpenRemote)
    try {
      const manageBtn = section!.querySelector('.transport-manage-btn') as HTMLButtonElement
      manageBtn.click()
      expect(openRemoteEvents).to.deep.equal([{ repoPath: REPO_PATH }])
    } finally {
      window.removeEventListener('open-remote-dialog', onOpenRemote)
    }

    // Disconnecting unsubscribes from history updates without throwing on subsequent events
    el.remove()
    recordTransportEvent({
      repoPath: REPO_PATH,
      remoteName: 'origin',
      operation: 'push',
      effectiveTransport: 'ssh',
      fallbackOccurred: false,
      fallbackReason: null,
      decisionReason: 'profileSshKey',
      timestampMs: Date.now(),
    })
  })
})
