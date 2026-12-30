import '../app-shell.ts'
import '../components/sidebar/gn-branch-list.ts'
import { expect } from '@open-wc/testing'
import { installAutoConfirmDialogs, type AutoConfirmDialogsController } from '../test-utils/confirm-dialog.ts'
import type { AppShell } from '../app-shell.ts'
import type { GnCheckoutDirtyDialog } from '../components/dialogs/gn-checkout-dirty-dialog.ts'
import type { GnModal } from '../components/dialogs/gn-modal.ts'
import type { GnBranchList } from '../components/sidebar/gn-branch-list.ts'
import { dialogs } from '../stores/dialog.store.ts'
import type { OpenRepository } from '../stores/index.ts'
import { settingsStore } from '../stores/settings.store.ts'
import { uiStore } from '../stores/ui.store.ts'
import type { Branch, Repository } from '../types/git.types.ts'
import { isRefOpRunning } from '../utils/ref-lock.ts'

// ── Tauri mock ─────────────────────────────────────────────────────────────
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
const invokeHistory: Array<{ command: string; args?: unknown }> = []
let mockInvoke: MockInvoke = () => Promise.resolve(null)

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => {
    invokeHistory.push({ command, args })
    return mockInvoke(command, args)
  },
  transformCallback: () => cbId++,
}

// ── Test fixtures ──────────────────────────────────────────────────────────
const REPO_PATH = '/test/dirty-checkout-repo'

const mainBranch: Branch = {
  name: 'main',
  shorthand: 'main',
  isHead: true,
  isRemote: false,
  upstream: null,
  targetOid: 'aaaa111',
  aheadBehind: undefined,
  lastCommitTimestamp: 1700000000,
  isStale: false,
}

const featureBranch: Branch = {
  name: 'feature/dirty-modal',
  shorthand: 'feature/dirty-modal',
  isHead: false,
  isRemote: false,
  upstream: null,
  targetOid: 'bbbb222',
  aheadBehind: undefined,
  lastCommitTimestamp: 1700000100,
  isStale: false,
}

const mockRepository: Repository = {
  path: REPO_PATH,
  name: 'dirty-checkout-repo',
  isValid: true,
  isBare: false,
  headRef: 'refs/heads/main',
  detachedHeadOid: null,
  state: 'clean',
  isShallow: false,
  isPartialClone: false,
  cloneFilter: null,
}

const mockOpenRepository: OpenRepository = {
  repository: mockRepository,
  branches: [mainBranch, featureBranch],
  currentBranch: mainBranch,
  remotes: [],
  status: [],
  stagedFiles: [],
  unstagedFiles: [],
}

// ── Helpers ────────────────────────────────────────────────────────────────
function clearHistory(): void {
  invokeHistory.length = 0
}

function findCommands(name: string): Array<{ command: string; args?: unknown }> {
  return invokeHistory.filter(h => h.command === name)
}

interface MockConfig {
  dirty?: boolean
  checkoutResult?: {
    success: boolean
    stashed: boolean
    stashApplied: boolean
    stashConflict: boolean
    stashKept?: boolean
    stashOid: string | null
    message: string
  }
}

function setupMocks(config: MockConfig = {}): void {
  const dirty = config.dirty ?? false
  const checkoutResult = config.checkoutResult ?? {
    success: true,
    stashed: false,
    stashApplied: false,
    stashConflict: false,
    stashKept: false,
    stashOid: null,
    message: 'Switched to feature/dirty-modal',
  }

  mockInvoke = async (command: string) => {
    switch (command) {
      case 'has_uncommitted_changes':
        return dirty
      case 'checkout_with_autostash':
        return checkoutResult
      case 'open_repository':
        return mockOpenRepository
      case 'get_branches':
        return [mainBranch, featureBranch]
      case 'get_worktrees':
        return []
      case 'get_remotes':
        return []
      default:
        return null
    }
  }
}

function createAppShell(): AppShell {
  const el = document.createElement('gn-app-shell') as AppShell
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(el as any).activeRepository = mockOpenRepository
  return el
}

function createBranchList(): GnBranchList {
  const el = document.createElement('gn-branch-list') as GnBranchList
  el.repositoryPath = REPO_PATH
  return el
}

function setRefContextMenu(el: AppShell, refName: string, refType: 'localBranch' | 'remoteBranch' | 'tag' = 'localBranch', fullName = refName, isHead = false): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(el as any).refContextMenu = {
    visible: true,
    x: 100,
    y: 100,
    refName,
    fullName,
    refType,
    isHead,
  }
}

async function waitForDirtyDialog(): Promise<GnCheckoutDirtyDialog> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const dialog = document.querySelector<GnCheckoutDirtyDialog>('gn-checkout-dirty-dialog')
    if (dialog) {
      await dialog.updateComplete
      const modal = dialog.shadowRoot?.querySelector<GnModal>('gn-modal')
      if (modal?.open) {
        return dialog
      }
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for gn-checkout-dirty-dialog to open')
}

async function answerDirtyDialog(action: 'stash' | 'bring' | 'cancel', remember = false): Promise<string> {
  const dialog = await waitForDirtyDialog()
  const messageText = dialog.shadowRoot?.querySelector('.dialog-message')?.textContent ?? ''
  if (remember) {
    const checkbox = dialog.shadowRoot?.querySelector<HTMLInputElement>('input[type="checkbox"]')
    expect(checkbox).to.exist
    checkbox!.checked = true
    checkbox!.dispatchEvent(new Event('change', { bubbles: true }))
    await dialog.updateComplete
  }
  const btn = dialog.shadowRoot?.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)
  expect(btn).to.exist
  btn!.click()
  return messageText
}

function cleanupDialogs(): void {
  document.querySelectorAll('gn-checkout-dirty-dialog').forEach(el => el.remove())
}

let confirmDialogs: AutoConfirmDialogsController

// ── Tests ──────────────────────────────────────────────────────────────────
describe('checkout dirty working tree decision flow (integration)', () => {
  beforeEach(() => {
    clearHistory()
    cleanupDialogs()
    dialogs.reset()
    uiStore.setState({ toasts: [] })
    settingsStore.getState().setCheckoutDirtyMode('ask')
    setupMocks()
    confirmDialogs = installAutoConfirmDialogs()
  })

  afterEach(() => {
    confirmDialogs.dispose()
    cleanupDialogs()
    dialogs.reset()
  })

  describe('clean working tree', () => {
    it('does not open the decision dialog and proceeds directly on handleRefCheckout', async () => {
      setupMocks({ dirty: false })
      const shell = createAppShell()
      setRefContextMenu(shell, featureBranch.name, 'localBranch')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (shell as any).handleRefCheckout()

      expect(document.querySelector('gn-checkout-dirty-dialog')).to.be.null
      expect(findCommands('has_uncommitted_changes')).to.have.length(1)
      const calls = findCommands('checkout_with_autostash')
      expect(calls).to.have.length(1)
      expect(calls[0].args).to.deep.equal({
        path: REPO_PATH,
        refName: featureBranch.name,
        autoStash: true,
        reapplyStash: true,
      })
    })

    it('does not open the decision dialog and proceeds directly on gn-branch-list handleCheckout', async () => {
      setupMocks({ dirty: false })
      const list = createBranchList()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (list as any).handleCheckout(featureBranch)

      expect(document.querySelector('gn-checkout-dirty-dialog')).to.be.null
      expect(findCommands('has_uncommitted_changes')).to.have.length(1)
      const calls = findCommands('checkout_with_autostash')
      expect(calls).to.have.length(1)
      expect(calls[0].args).to.deep.equal({
        path: REPO_PATH,
        refName: featureBranch.name,
        autoStash: true,
        reapplyStash: true,
      })
    })
  })

  describe('dirty working tree with checkoutDirtyMode = "ask"', () => {
    it('chooses Stash on handleRefCheckout, passes reapplyStash: false, and shows info toast for stashKept', async () => {
      setupMocks({
        dirty: true,
        checkoutResult: {
          success: true,
          stashed: true,
          stashApplied: false,
          stashConflict: false,
          stashKept: true,
          stashOid: 'deadbeef',
          message: 'Switched to feature/dirty-modal. Your uncommitted changes were saved to the stash list.',
        },
      })
      const shell = createAppShell()
      setRefContextMenu(shell, featureBranch.name, 'localBranch')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const checkoutPromise = (shell as any).handleRefCheckout()
      const message = await answerDirtyDialog('stash')
      await checkoutPromise

      expect(message).to.include(featureBranch.name)
      const calls = findCommands('checkout_with_autostash')
      expect(calls).to.have.length(1)
      expect(calls[0].args).to.deep.equal({
        path: REPO_PATH,
        refName: featureBranch.name,
        autoStash: true,
        reapplyStash: false,
      })
      const toasts = uiStore.getState().toasts
      expect(toasts).to.have.length(1)
      expect(toasts[0].type).to.equal('info')
      expect(toasts[0].message).to.include('saved to the stash list')
    })

    it('chooses Stash on gn-branch-list handleCheckout and shows info toast for stashKept', async () => {
      setupMocks({
        dirty: true,
        checkoutResult: {
          success: true,
          stashed: true,
          stashApplied: false,
          stashConflict: false,
          stashKept: true,
          stashOid: 'deadbeef',
          message: 'Switched to feature/dirty-modal. Your uncommitted changes were saved to the stash list.',
        },
      })
      const list = createBranchList()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const checkoutPromise = (list as any).handleCheckout(featureBranch)
      const message = await answerDirtyDialog('stash')
      await checkoutPromise

      expect(message).to.include(featureBranch.shorthand)
      const calls = findCommands('checkout_with_autostash')
      expect(calls).to.have.length(1)
      expect(calls[0].args).to.deep.equal({
        path: REPO_PATH,
        refName: featureBranch.name,
        autoStash: true,
        reapplyStash: false,
      })
      const toasts = uiStore.getState().toasts
      expect(toasts).to.have.length(1)
      expect(toasts[0].type).to.equal('info')
    })

    it('chooses Bring changes and passes reapplyStash: true', async () => {
      setupMocks({
        dirty: true,
        checkoutResult: {
          success: true,
          stashed: true,
          stashApplied: true,
          stashConflict: false,
          stashKept: false,
          stashOid: null,
          message: 'Switched to feature/dirty-modal and re-applied your uncommitted changes.',
        },
      })
      const shell = createAppShell()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const checkoutPromise = (shell as any).handleCheckoutBranchFromGraph(new CustomEvent('checkout-branch', { detail: { branchName: featureBranch.name } }))
      await answerDirtyDialog('bring')
      await checkoutPromise

      const calls = findCommands('checkout_with_autostash')
      expect(calls).to.have.length(1)
      expect(calls[0].args).to.deep.equal({
        path: REPO_PATH,
        refName: featureBranch.name,
        autoStash: true,
        reapplyStash: true,
      })
    })

    it('persists "stash" when Remember my choice is checked and skips the modal on subsequent checkouts', async () => {
      setupMocks({ dirty: true })
      const shell = createAppShell()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const firstCheckout = (shell as any).handleCheckoutBranch(new CustomEvent('checkout-branch', { detail: { branch: featureBranch.name, repositoryPath: REPO_PATH } }))
      await answerDirtyDialog('stash', true)
      await firstCheckout

      expect(settingsStore.getState().checkoutDirtyMode).to.equal('stash')

      clearHistory()
      cleanupDialogs()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (shell as any).handleCheckoutBranch(new CustomEvent('checkout-branch', { detail: { branch: featureBranch.name, repositoryPath: REPO_PATH } }))

      expect(document.querySelector('gn-checkout-dirty-dialog')).to.be.null
      expect(findCommands('has_uncommitted_changes')).to.have.length(0)
      const calls = findCommands('checkout_with_autostash')
      expect(calls).to.have.length(1)
      expect(calls[0].args).to.deep.equal({
        path: REPO_PATH,
        refName: featureBranch.name,
        autoStash: true,
        reapplyStash: false,
      })
    })

    it('persists "bring" when Remember my choice is checked and skips the modal on subsequent checkouts', async () => {
      setupMocks({ dirty: true })
      const shell = createAppShell()
      setRefContextMenu(shell, featureBranch.name, 'localBranch')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const firstCheckout = (shell as any).handleRefCheckout()
      await answerDirtyDialog('bring', true)
      await firstCheckout

      expect(settingsStore.getState().checkoutDirtyMode).to.equal('bring')

      clearHistory()
      cleanupDialogs()
      setRefContextMenu(shell, featureBranch.name, 'localBranch')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (shell as any).handleRefCheckout()

      expect(document.querySelector('gn-checkout-dirty-dialog')).to.be.null
      expect(findCommands('has_uncommitted_changes')).to.have.length(0)
      const calls = findCommands('checkout_with_autostash')
      expect(calls).to.have.length(1)
      expect(calls[0].args).to.deep.equal({
        path: REPO_PATH,
        refName: featureBranch.name,
        autoStash: true,
        reapplyStash: true,
      })
    })
  })

  describe('cancel releases repository lock across all 4 manual surfaces', () => {
    it('releases lock on cancel in gn-branch-list handleCheckout and allows immediate retry', async () => {
      setupMocks({ dirty: true })
      const list = createBranchList()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cancelled = (list as any).handleCheckout(featureBranch)
      await answerDirtyDialog('cancel')
      await cancelled

      expect(findCommands('checkout_with_autostash')).to.have.length(0)
      expect(isRefOpRunning(REPO_PATH)).to.be.false
      expect(settingsStore.getState().checkoutDirtyMode).to.equal('ask')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const retry = (list as any).handleCheckout(featureBranch)
      await answerDirtyDialog('bring')
      await retry

      expect(findCommands('checkout_with_autostash')).to.have.length(1)
      expect(isRefOpRunning(REPO_PATH)).to.be.false
    })

    it('releases lock on cancel in app-shell handleRefCheckout and allows immediate retry', async () => {
      setupMocks({ dirty: true })
      const shell = createAppShell()
      setRefContextMenu(shell, featureBranch.name, 'localBranch')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cancelled = (shell as any).handleRefCheckout()
      await answerDirtyDialog('cancel')
      await cancelled

      expect(findCommands('checkout_with_autostash')).to.have.length(0)
      expect(isRefOpRunning(REPO_PATH)).to.be.false

      setRefContextMenu(shell, featureBranch.name, 'localBranch')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const retry = (shell as any).handleRefCheckout()
      await answerDirtyDialog('stash')
      await retry

      expect(findCommands('checkout_with_autostash')).to.have.length(1)
      expect(isRefOpRunning(REPO_PATH)).to.be.false
    })

    it('releases lock on cancel in app-shell checkoutBranchFromGraph and allows immediate retry', async () => {
      setupMocks({ dirty: true })
      const shell = createAppShell()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cancelled = (shell as any).handleCheckoutBranchFromGraph(new CustomEvent('checkout-branch', { detail: { branchName: featureBranch.name } }))
      await answerDirtyDialog('cancel')
      await cancelled

      expect(findCommands('checkout_with_autostash')).to.have.length(0)
      expect(isRefOpRunning(REPO_PATH)).to.be.false

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const retry = (shell as any).handleCheckoutBranchFromGraph(new CustomEvent('checkout-branch', { detail: { branchName: featureBranch.name } }))
      await answerDirtyDialog('bring')
      await retry

      expect(findCommands('checkout_with_autostash')).to.have.length(1)
      expect(isRefOpRunning(REPO_PATH)).to.be.false
    })

    it('releases lock on cancel in app-shell checkoutBranchFromPalette and allows immediate retry', async () => {
      setupMocks({ dirty: true })
      const shell = createAppShell()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cancelled = (shell as any).handleCheckoutBranch(new CustomEvent('checkout-branch', { detail: { branch: featureBranch.name, repositoryPath: REPO_PATH } }))
      await answerDirtyDialog('cancel')
      await cancelled

      expect(findCommands('checkout_with_autostash')).to.have.length(0)
      expect(isRefOpRunning(REPO_PATH)).to.be.false

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const retry = (shell as any).handleCheckoutBranch(new CustomEvent('checkout-branch', { detail: { branch: featureBranch.name, repositoryPath: REPO_PATH } }))
      await answerDirtyDialog('stash')
      await retry

      expect(findCommands('checkout_with_autostash')).to.have.length(1)
      expect(isRefOpRunning(REPO_PATH)).to.be.false
    })
  })

  describe('stash conflict opens conflict resolution dialog', () => {
    it('opens gn-conflict-resolution-dialog via dialogStore in app-shell when bringing changes causes conflicts', async () => {
      setupMocks({
        dirty: true,
        checkoutResult: {
          success: true,
          stashed: true,
          stashApplied: false,
          stashConflict: true,
          stashKept: false,
          stashOid: 'abc1234',
          message: 'Switched to feature/dirty-modal with stash conflicts',
        },
      })
      const shell = createAppShell()
      setRefContextMenu(shell, featureBranch.name, 'localBranch')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const checkoutPromise = (shell as any).handleRefCheckout()
      await answerDirtyDialog('bring')
      await checkoutPromise

      expect(dialogs.isOpen('conflict')).to.be.true
      const conflictCtx = dialogs.context('conflict')
      expect(conflictCtx).to.deep.include({
        repoPath: REPO_PATH,
        operationType: 'stash',
        stashOid: 'abc1234',
        dropStashOnComplete: true,
      })
      const toasts = uiStore.getState().toasts
      expect(toasts.some(t => t.type === 'warning' && t.message.includes('stash conflicts'))).to.be.true
    })

    it('dispatches open-conflict-dialog in gn-branch-list when bringing changes causes conflicts', async () => {
      setupMocks({
        dirty: true,
        checkoutResult: {
          success: true,
          stashed: true,
          stashApplied: false,
          stashConflict: true,
          stashKept: false,
          stashOid: 'def5678',
          message: 'Switched to feature/dirty-modal with stash conflicts',
        },
      })
      const list = createBranchList()
      let conflictEventDetail: Record<string, unknown> | null = null
      list.addEventListener('open-conflict-dialog', (e: Event) => {
        conflictEventDetail = (e as CustomEvent).detail
      })

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const checkoutPromise = (list as any).handleCheckout(featureBranch)
      await answerDirtyDialog('bring')
      await checkoutPromise

      expect(conflictEventDetail).to.deep.include({
        operationType: 'stash',
        stashOid: 'def5678',
        dropStashOnComplete: true,
        repositoryPath: REPO_PATH,
      })
    })
  })

  describe('guards and excluded scopes', () => {
    it('does not open the modal when checking out a tag via handleRefCheckout', async () => {
      setupMocks({ dirty: true })
      const shell = createAppShell()
      setRefContextMenu(shell, 'v1.0.0', 'tag', 'refs/tags/v1.0.0')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (shell as any).handleRefCheckout()

      expect(document.querySelector('gn-checkout-dirty-dialog')).to.be.null
      expect(findCommands('has_uncommitted_changes')).to.have.length(0)
      const calls = findCommands('checkout_with_autostash')
      expect(calls).to.have.length(1)
      expect(calls[0].args).to.deep.equal({
        path: REPO_PATH,
        refName: 'refs/tags/v1.0.0',
        autoStash: true,
        reapplyStash: true,
      })
    })

    it('skips modal and checkout when checkoutBranchFromGraph targets the current branch', async () => {
      setupMocks({ dirty: true })
      const shell = createAppShell()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (shell as any).handleCheckoutBranchFromGraph(new CustomEvent('checkout-branch', { detail: { branchName: mainBranch.name } }))

      expect(document.querySelector('gn-checkout-dirty-dialog')).to.be.null
      expect(findCommands('has_uncommitted_changes')).to.have.length(0)
      expect(findCommands('checkout_with_autostash')).to.have.length(0)
    })

    it('skips modal and shows info toast when checkoutBranchFromPalette targets the current branch', async () => {
      setupMocks({ dirty: true })
      const shell = createAppShell()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (shell as any).handleCheckoutBranch(new CustomEvent('checkout-branch', { detail: { branch: mainBranch.shorthand, repositoryPath: REPO_PATH } }))

      expect(document.querySelector('gn-checkout-dirty-dialog')).to.be.null
      expect(findCommands('has_uncommitted_changes')).to.have.length(0)
      expect(findCommands('checkout_with_autostash')).to.have.length(0)
      const toasts = uiStore.getState().toasts
      expect(toasts).to.have.length(1)
      expect(toasts[0].type).to.equal('info')
      expect(toasts[0].message).to.equal('Already on this branch')
    })
  })
})
