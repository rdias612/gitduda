// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html } from '@open-wc/testing'
import { uiStore } from '../../../stores/index.ts'
import type { GnBranchList } from '../gn-branch-list.ts'
// Import the actual component
import '../gn-branch-list.ts'
import { resetRefOpLocks, tryAcquireRefOp } from '../../../utils/ref-lock.ts'

/**
 * Tests for the folder (local prefix group) context menu in gn-branch-list.
 *
 * The "pasta" menu opened over a subgroup header must offer a LOCAL-only bulk
 * delete of the folder's branches: HEAD and worktree branches are skipped,
 * remotes are never touched, and the outcome is reported.
 */

// ── Tauri mock (must be set before any imports) ────────────────────────────
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
let mockInvoke: MockInvoke = () => Promise.resolve(null)
const invokeCalls: Array<{ command: string; args?: unknown }> = []

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => {
    invokeCalls.push({ command, args })
    return mockInvoke(command, args)
  },
  transformCallback: () => cbId++,
}

// ── Helpers ────────────────────────────────────────────────────────────────
const REPO_PATH = '/test/repo'

function makeBranch(name: string, overrides: Partial<{ isHead: boolean }> = {}) {
  return {
    name,
    shorthand: name,
    isHead: overrides.isHead ?? false,
    isRemote: false,
    upstream: null,
    targetOid: 'abc123',
    isStale: false,
  }
}

/** plugin-dialog's confirm() treats the OK button label as "confirmed". */
let confirmAnswers: string[] = []

function defaultMockInvoke(command: string): Promise<unknown> {
  // plugin-dialog's confirm() routes through messageCommand: the command is
  // 'plugin:dialog|message' and its result is compared to the Ok label.
  if (command === 'plugin:dialog|message') {
    return Promise.resolve(confirmAnswers.shift() ?? 'Cancel')
  }
  // invokeCommand wraps whatever invoke resolves with as {success, data}, so
  // these mocks return the RAW payloads the backend command would return.
  if (command === 'get_branches') {
    return Promise.resolve([makeBranch('main', { isHead: true }), makeBranch('codex/one'), makeBranch('codex/two')])
  }
  if (command === 'get_worktrees') {
    return Promise.resolve([
      {
        path: '/test/repo',
        headOid: 'abc123',
        branch: 'main',
        isMain: true,
        isLocked: false,
        lockReason: null,
        isBare: false,
        isPrunable: false,
        isCurrent: true,
      },
    ])
  }
  if (command === 'get_remotes' || command === 'get_stacks' || command === 'get_cleanup_candidates') {
    return Promise.resolve([])
  }
  return Promise.resolve(null)
}

async function createComponent(): Promise<GnBranchList> {
  mockInvoke = defaultMockInvoke
  const el = await fixture<GnBranchList>(html`<gn-branch-list .repositoryPath=${REPO_PATH}></gn-branch-list>`)
  await el.updateComplete
  return el
}

/** Wait for the branch load (and the group render) to settle. */
async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !predicate(); i++) {
    await new Promise(r => setTimeout(r, 10))
  }
}

function contextMenuOf(el: GnBranchList) {
  return (
    el as unknown as {
      contextMenu: { visible: boolean; x: number; y: number; branch: unknown; groupPrefix: string | null }
    }
  ).contextMenu
}

// ── Tests ──────────────────────────────────────────────────────────────────
describe('gn-branch-list folder context menu', () => {
  beforeEach(() => {
    resetRefOpLocks()
    invokeCalls.length = 0
    confirmAnswers = ['Ok']
    uiStore.setState({ toasts: [] })
  })

  it('right-clicking a folder header opens the folder context menu', async () => {
    const el = await createComponent()
    await waitUntil(() => (el as unknown as { localBranchGroups: Array<{ prefix: string | null }> }).localBranchGroups.some(g => g.prefix === 'codex'))
    await el.updateComplete

    const header = el.shadowRoot!.querySelector('.subgroup-header') as HTMLElement
    expect(header, 'codex folder header rendered').to.exist
    header.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true }))
    await el.updateComplete

    const menu = contextMenuOf(el)
    expect(menu.visible, 'menu open').to.be.true
    expect(menu.groupPrefix, 'menu targets the folder').to.equal('codex')
    expect(menu.branch, 'no branch target').to.be.null

    const menuEl = el.shadowRoot!.querySelector('.context-menu')
    expect(menuEl, 'folder menu rendered').to.exist
    const label = menuEl!.querySelector('.context-menu-item')!.textContent!.trim()
    expect(label).to.include('Delete 2 branches locally')
  })

  it('labels the delete entry for a single-branch folder', async () => {
    const el = await createComponent()
    await waitUntil(() => (el as unknown as { localBranchGroups: Array<{ prefix: string | null }> }).localBranchGroups.some(g => g.prefix === 'codex'))
    const internal = el as unknown as { localBranchGroups: Array<{ prefix: string | null; displayName: string; branches: ReturnType<typeof makeBranch>[] }> }
    internal.localBranchGroups = [{ prefix: 'solo', displayName: 'solo', branches: [makeBranch('solo/only')] }]
    await el.updateComplete

    ;(el as unknown as { contextMenu: unknown }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      branch: null,
      groupPrefix: 'solo',
    }
    await el.updateComplete

    const label = el.shadowRoot!.querySelector('.context-menu .context-menu-item')!.textContent!.trim()
    expect(label).to.include('Delete 1 branch locally')
  })

  it('right-clicking a branch still opens the BRANCH menu, not the folder one', async () => {
    const el = await createComponent()
    await waitUntil(() => (el as unknown as { localBranchGroups: Array<{ prefix: string | null }> }).localBranchGroups.some(g => g.prefix === 'codex'))
    await el.updateComplete

    const item = el.shadowRoot!.querySelector('.branch-item') as HTMLElement
    item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true }))
    await el.updateComplete

    const menu = contextMenuOf(el)
    expect(menu.visible).to.be.true
    expect(menu.branch, 'branch menu target').to.not.be.null
    expect(menu.groupPrefix, 'no folder target').to.be.null
  })

  it('delete is disabled while an operation is in flight', async () => {
    const el = await createComponent()
    await waitUntil(() => (el as unknown as { localBranchGroups: Array<{ prefix: string | null }> }).localBranchGroups.some(g => g.prefix === 'codex'))
    await el.updateComplete

    const header = el.shadowRoot!.querySelector('.subgroup-header') as HTMLElement
    header.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true }))
    await el.updateComplete
    tryAcquireRefOp(REPO_PATH)
    await el.updateComplete

    const btn = el.shadowRoot!.querySelector('.context-menu .context-menu-item') as HTMLButtonElement
    expect(btn.disabled, 'disabled during an in-flight operation').to.be.true
  })
})

describe('gn-branch-list delete folder branches', () => {
  beforeEach(() => {
    resetRefOpLocks()
    invokeCalls.length = 0
    confirmAnswers = ['Ok']
    uiStore.setState({ toasts: [] })
  })

  it('deletes every folder branch LOCALLY, skipping HEAD and worktree branches', async () => {
    // codex/one and codex/two are deletable; main is HEAD but lives outside
    // the folder, and a worktree branch inside the folder must be skipped —
    // git refuses to delete a branch checked out in a worktree.
    const el = await createComponent()
    await waitUntil(() => (el as unknown as { localBranchGroups: Array<{ prefix: string | null }> }).localBranchGroups.some(g => g.prefix === 'codex'))
    const internal = el as unknown as {
      worktreesByBranch: Map<string, unknown>
      handleDeleteGroupBranches: () => Promise<void>
    }
    internal.worktreesByBranch = new Map([['codex/two', { path: '/wt/two', isPrunable: false }]])
    ;(el as unknown as { contextMenu: unknown }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      branch: null,
      groupPrefix: 'codex',
    }

    invokeCalls.length = 0
    await internal.handleDeleteGroupBranches()

    const deleteCalls = invokeCalls.filter(c => c.command === 'delete_branch')
    expect(deleteCalls, 'one delete per deletable branch').to.have.length(1)
    expect((deleteCalls[0].args as { path: string }).path, 'delete runs on the bound repo').to.equal(REPO_PATH)
    expect((deleteCalls[0].args as { name: string }).name, 'deletes codex/one').to.equal('codex/one')
    expect((deleteCalls[0].args as { force?: boolean }).force, 'plain delete, never force').to.not.equal(true)
    expect(
      invokeCalls.some(c => c.command === 'push' || c.command === 'delete_remote_branch'),
      'no remote mutation',
    ).to.be.false
  })

  it('confirm lists the folder branches, the kept ones, and says the remote is untouched', async () => {
    const el = await createComponent()
    await waitUntil(() => (el as unknown as { localBranchGroups: Array<{ prefix: string | null }> }).localBranchGroups.some(g => g.prefix === 'codex'))
    const internal = el as unknown as {
      worktreesByBranch: Map<string, unknown>
      handleDeleteGroupBranches: () => Promise<void>
    }
    internal.worktreesByBranch = new Map([['codex/two', { path: '/wt/two', isPrunable: false }]])
    ;(el as unknown as { contextMenu: unknown }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      branch: null,
      groupPrefix: 'codex',
    }

    let confirmText = ''
    mockInvoke = (command: string, args?: unknown) => {
      if (command === 'plugin:dialog|message') {
        confirmText = (args as { message: string }).message
        return Promise.resolve('Cancel')
      }
      return defaultMockInvoke(command)
    }

    await internal.handleDeleteGroupBranches()

    expect(confirmText).to.include('codex/one')
    expect(confirmText).to.include('codex/two')
    expect(confirmText).to.include('Remote branches are not touched')
    expect(
      invokeCalls.filter(c => c.command === 'delete_branch'),
      'declined confirm deletes nothing',
    ).to.have.length(0)
    expect((el as unknown as { operationInProgress: boolean }).operationInProgress, 'lock released on decline').to.equal(false)
  })

  it('does not take the lock when the folder has nothing deletable', async () => {
    const el = await createComponent()
    const internal = el as unknown as {
      localBranchGroups: Array<{ prefix: string | null; displayName: string; branches: ReturnType<typeof makeBranch>[] }>
      handleDeleteGroupBranches: () => Promise<void>
    }
    internal.localBranchGroups = [{ prefix: 'main', displayName: 'main', branches: [makeBranch('main', { isHead: true })] }]
    ;(el as unknown as { contextMenu: unknown }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      branch: null,
      groupPrefix: 'main',
    }

    await internal.handleDeleteGroupBranches()

    expect(
      invokeCalls.filter(c => c.command === 'delete_branch'),
      'nothing deleted',
    ).to.have.length(0)
    expect((el as unknown as { operationInProgress: boolean }).operationInProgress, 'no stuck lock').to.equal(false)
    expect(
      uiStore.getState().toasts.some(t => t.type === 'info'),
      'explains why',
    ).to.be.true
  })

  it('offers ONE force-delete escalation for not-fully-merged branches', async () => {
    const el = await createComponent()
    await waitUntil(() => (el as unknown as { localBranchGroups: Array<{ prefix: string | null }> }).localBranchGroups.some(g => g.prefix === 'codex'))
    ;(el as unknown as { contextMenu: unknown }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      branch: null,
      groupPrefix: 'codex',
    }

    const confirmMessages: string[] = []
    mockInvoke = (command: string, args?: unknown) => {
      if (command === 'plugin:dialog|message') {
        confirmMessages.push((args as { message: string }).message)
        return Promise.resolve('Ok')
      }
      if (command === 'delete_branch') {
        const { name, force } = args as { name: string; force?: boolean }
        if (!force) {
          // invokeCommand turns a REJECTION into {success:false, error}
          return Promise.reject({ code: 'COMMAND_ERROR', message: `branch '${name}' is not fully merged` })
        }
        return Promise.resolve(null)
      }
      return defaultMockInvoke(command)
    }

    await (el as unknown as { handleDeleteGroupBranches: () => Promise<void> }).handleDeleteGroupBranches()

    expect(confirmMessages, 'two confirms: bulk delete, then the escalation').to.have.length(2)
    expect(confirmMessages[1]).to.include('not fully merged')
    expect(confirmMessages[1]).to.include('codex/one')

    const deleteCalls = invokeCalls.filter(c => c.command === 'delete_branch')
    expect(deleteCalls, 'plain delete then force delete per branch').to.have.length(4)
    const forced = deleteCalls.filter(c => (c.args as { force?: boolean }).force === true)
    expect(forced, 'both branches force-deleted').to.have.length(2)
    expect(forced.map(c => (c.args as { name: string }).name).sort()).to.deep.equal(['codex/one', 'codex/two'])

    const success = uiStore.getState().toasts.find(t => t.type === 'success')
    expect(success, 'deletion acknowledged').to.not.be.undefined
    expect(success!.message).to.include('Deleted 2 branches from "codex"')
  })

  it('declining the escalation keeps the unmerged branches and says so', async () => {
    const el = await createComponent()
    await waitUntil(() => (el as unknown as { localBranchGroups: Array<{ prefix: string | null }> }).localBranchGroups.some(g => g.prefix === 'codex'))
    ;(el as unknown as { contextMenu: unknown }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      branch: null,
      groupPrefix: 'codex',
    }

    const confirmQueue = ['Ok', 'Cancel']
    mockInvoke = (command: string, args?: unknown) => {
      if (command === 'plugin:dialog|message') {
        void (args as { message: string }).message
        return Promise.resolve(confirmQueue.shift() ?? 'Cancel')
      }
      if (command === 'delete_branch') {
        const { name, force } = args as { name: string; force?: boolean }
        if (!force) {
          return Promise.reject({ code: 'COMMAND_ERROR', message: `branch '${name}' is not fully merged` })
        }
        return Promise.resolve(null)
      }
      return defaultMockInvoke(command)
    }

    await (el as unknown as { handleDeleteGroupBranches: () => Promise<void> }).handleDeleteGroupBranches()

    expect(
      invokeCalls.filter(c => c.command === 'delete_branch' && (c.args as { force?: boolean }).force === true),
      'no force delete',
    ).to.have.length(0)
    const warning = uiStore.getState().toasts.find(t => t.type === 'warning')
    expect(warning, 'kept branches are named').to.not.be.undefined
    expect(warning!.message).to.include('codex/one')
    expect((el as unknown as { operationInProgress: boolean }).operationInProgress, 'lock released').to.equal(false)
  })

  it('reports a failed delete instead of a success toast', async () => {
    const el = await createComponent()
    await waitUntil(() => (el as unknown as { localBranchGroups: Array<{ prefix: string | null }> }).localBranchGroups.some(g => g.prefix === 'codex'))
    ;(el as unknown as { contextMenu: unknown }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      branch: null,
      groupPrefix: 'codex',
    }

    mockInvoke = (command: string, args?: unknown) => {
      if (command === 'delete_branch') {
        const { name } = args as { name: string }
        if (name === 'codex/one') {
          return Promise.reject({ code: 'COMMAND_ERROR', message: 'locked by another process' })
        }
        return Promise.resolve(null)
      }
      return defaultMockInvoke(command)
    }

    await (el as unknown as { handleDeleteGroupBranches: () => Promise<void> }).handleDeleteGroupBranches()

    expect(
      uiStore.getState().toasts.some(t => t.type === 'success'),
      'no success on failure',
    ).to.be.false
    const error = uiStore.getState().toasts.find(t => t.type === 'error')
    expect(error, 'failure is reported').to.not.be.undefined
    expect(error!.message).to.include('codex/one')
    expect(error!.message).to.include('locked by another process')
  })

  it('branches-changed carries the originating repositoryPath', async () => {
    const el = await createComponent()
    await waitUntil(() => (el as unknown as { localBranchGroups: Array<{ prefix: string | null }> }).localBranchGroups.some(g => g.prefix === 'codex'))
    ;(el as unknown as { contextMenu: unknown }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      branch: null,
      groupPrefix: 'codex',
    }

    let detail: { repositoryPath?: string } | null = null
    el.addEventListener('branches-changed', e => {
      detail = (e as CustomEvent<{ repositoryPath?: string }>).detail
    })

    await (el as unknown as { handleDeleteGroupBranches: () => Promise<void> }).handleDeleteGroupBranches()

    expect(detail).to.not.be.null
    expect(detail!.repositoryPath).to.equal(REPO_PATH)
  })

  it('acts on the CURRENT group contents, not the menu-open snapshot', async () => {
    // A refresh between opening the menu and clicking Delete rewrites
    // localBranchGroups — the delete must cover the folder as it is at click
    // time, not as it was when the menu opened.
    const el = await createComponent()
    await waitUntil(() => (el as unknown as { localBranchGroups: Array<{ prefix: string | null }> }).localBranchGroups.some(g => g.prefix === 'codex'))
    const internal = el as unknown as {
      localBranchGroups: Array<{ prefix: string | null; displayName: string; branches: ReturnType<typeof makeBranch>[] }>
      handleDeleteGroupBranches: () => Promise<void>
    }
    ;(el as unknown as { contextMenu: unknown }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      branch: null,
      groupPrefix: 'codex',
    }

    internal.localBranchGroups = [
      { prefix: null, displayName: 'Branches', branches: [makeBranch('main', { isHead: true })] },
      { prefix: 'codex', displayName: 'codex', branches: [makeBranch('codex/one'), makeBranch('codex/two'), makeBranch('codex/newcomer')] },
    ]

    await internal.handleDeleteGroupBranches()

    const names = invokeCalls
      .filter(c => c.command === 'delete_branch')
      .map(c => (c.args as { name: string }).name)
      .sort()
    expect(names).to.deep.equal(['codex/newcomer', 'codex/one', 'codex/two'])
  })
})
