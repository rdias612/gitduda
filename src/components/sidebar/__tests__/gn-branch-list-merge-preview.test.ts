// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html } from '@open-wc/testing'
import { answerMergeConfirmDialog, installAutoConfirmDialogs, type AutoConfirmDialogsController, type CapturedDialogCall } from '../../../test-utils/confirm-dialog.ts'
import type { GnBranchList } from '../gn-branch-list.ts'
import '../gn-branch-list.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import { isRefOpRunning, resetRefOpLocks } from '../../../utils/ref-lock.ts'

/**
 * Tests for the merge-conflict prediction shown in gn-branch-list's merge confirm dialog.
 *
 * Every surface that starts a merge has to open `gn-merge-confirm-dialog` and
 * predict it BEFORE the user commits to it — the context menu and both
 * drag-to-merge arms. The prediction must also never gate the merge: if
 * preview_merge fails, the dialog still appears and the merge still runs.
 */

// ── Tauri mock (must be set before any imports) ────────────────────────────
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
let mockInvoke: MockInvoke = () => Promise.resolve(null)
const invokeCalls: Array<{ command: string; args?: unknown }> = []
const timeline: string[] = []

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => {
    invokeCalls.push({ command, args })
    if (command === 'preview_merge' || command === 'merge' || command === 'checkout_with_autostash') {
      timeline.push(command)
    }
    return mockInvoke(command, args)
  },
  transformCallback: () => cbId++,
}

const REPO_PATH = '/test/repo'

interface PreviewShape {
  outcome: string
  conflictCount: number
  conflictingFiles: string[]
  unrelatedHistories: boolean
  operationInProgress: string | null
}

function preview(overrides: Partial<PreviewShape> = {}): PreviewShape {
  return {
    outcome: 'normal',
    conflictCount: 0,
    conflictingFiles: [],
    unrelatedHistories: false,
    operationInProgress: null,
    ...overrides,
  }
}

function makeBranch(name: string, isHead = false) {
  return {
    name,
    shorthand: name,
    isHead,
    isRemote: false,
    upstream: null,
    targetOid: 'abc123',
    isStale: false,
  }
}

function baseMock(command: string, _args?: unknown): Promise<unknown> {
  if (command === 'get_branches') return Promise.resolve([])
  if (command === 'get_remotes') return Promise.resolve([])
  if (command === 'get_hidden_branches') return Promise.resolve([])
  if (command === 'get_branch_sort_mode') return Promise.resolve('name')
  return Promise.resolve(null)
}

async function createComponent(): Promise<GnBranchList> {
  mockInvoke = baseMock
  const el = await fixture<GnBranchList>(html`<gn-branch-list .repositoryPath=${REPO_PATH}></gn-branch-list>`)
  await el.updateComplete
  invokeCalls.length = 0
  timeline.length = 0
  return el
}

function getMergeModal(): Element | null {
  return document.querySelector('gn-merge-confirm-dialog')?.shadowRoot?.querySelector('gn-modal[open]') ?? null
}

function getRefChips(): string[] {
  const modal = getMergeModal()
  if (!modal) return []
  return Array.from(modal.querySelectorAll('.ref-chip')).map(el => el.textContent?.trim() ?? '')
}

function indexOfCommand(command: string): number {
  return invokeCalls.findIndex(c => c.command === command)
}

function fakeDragEvent(altKey = false): DragEvent {
  return { preventDefault() {}, altKey } as unknown as DragEvent
}

type MergeMenuHost = {
  contextMenu: { branch: unknown; visible: boolean; x?: number; y?: number }
  handleMergeBranch(): Promise<void>
  handleSquashMergeBranch(): Promise<void>
}
type DropHost = { draggingBranch: unknown; handleDrop(e: DragEvent, b: unknown): Promise<void> }

async function mergeFromContextMenu(el: GnBranchList, branchName: string): Promise<void> {
  const host = el as unknown as MergeMenuHost
  host.contextMenu = { branch: makeBranch(branchName), visible: true }
  await host.handleMergeBranch()
}

async function squashMergeFromContextMenu(el: GnBranchList, branchName: string, shorthand = branchName): Promise<void> {
  const host = el as unknown as MergeMenuHost
  host.contextMenu = { branch: { ...makeBranch(branchName), shorthand }, visible: true }
  await host.handleSquashMergeBranch()
}

describe('gn-branch-list merge preview', () => {
  let dialogs: AutoConfirmDialogsController | null = null
  let lastConfirmText = ''
  let lastChips: string[] = []
  let lastCall: CapturedDialogCall | undefined

  function setupAutoDialog(confirm = true): void {
    dialogs?.dispose()
    dialogs = installAutoConfirmDialogs({
      respond: call => {
        lastCall = call
        const modal = getMergeModal()
        expect(modal, 'gn-merge-confirm-dialog modal should be open').to.not.be.null
        lastConfirmText = modal?.textContent?.trim() ?? ''
        lastChips = getRefChips()
        timeline.push('merge_modal_ready')
        return confirm
      },
    })
  }

  beforeEach(() => {
    resetRefOpLocks()
    invokeCalls.length = 0
    timeline.length = 0
    lastConfirmText = ''
    lastChips = []
    lastCall = undefined
    uiStore.setState({ toasts: [] })
  })

  afterEach(() => {
    dialogs?.dispose()
    dialogs = null
    document.querySelector('gn-merge-confirm-dialog')?.remove()
    resetRefOpLocks()
  })

  it('names the conflicting files in the modal BEFORE the merge runs', async () => {
    const el = await createComponent()
    mockInvoke = (command, args) => {
      if (command === 'preview_merge') {
        return Promise.resolve(preview({ conflictCount: 2, conflictingFiles: ['src/a.ts', 'src/b.ts'] }))
      }
      return baseMock(command, args)
    }

    const pending = mergeFromContextMenu(el, 'feature')
    const text = await answerMergeConfirmDialog(true)
    await pending

    expect(text).to.contain('2 files would conflict:')
    expect(text).to.contain('src/a.ts')
    expect(text).to.contain('src/b.ts')
    expect(invokeCalls.some(c => c.command === 'plugin:dialog|message')).to.be.false

    // The prediction is worthless if it arrives after the merge started.
    const previewAt = indexOfCommand('preview_merge')
    const mergeAt = indexOfCommand('merge')
    expect(previewAt).to.be.greaterThan(-1)
    expect(mergeAt).to.be.greaterThan(previewAt)
  })

  it('enforces order preview_merge -> modal open -> merge and shows ref chips', async () => {
    setupAutoDialog(true)
    const el = await createComponent()
    mockInvoke = (command, args) => {
      if (command === 'preview_merge') {
        return Promise.resolve(preview({ conflictCount: 1, conflictingFiles: ['src/a.ts'] }))
      }
      return baseMock(command, args)
    }

    await mergeFromContextMenu(el, 'origin/feature')

    expect(timeline).to.deep.equal(['preview_merge', 'merge_modal_ready', 'merge'])
    expect(lastChips).to.deep.equal(['origin/feature', 'HEAD'])
    expect(lastCall).to.include({
      tag: 'gn-merge-confirm-dialog',
      repoPath: REPO_PATH,
      sourceRef: 'origin/feature',
      targetLabel: 'HEAD',
    })
  })

  it('previews against HEAD, using the full ref name of the row', async () => {
    setupAutoDialog(true)
    const el = await createComponent()
    mockInvoke = (command, args) => {
      if (command === 'preview_merge') return Promise.resolve(preview())
      return baseMock(command, args)
    }

    await mergeFromContextMenu(el, 'origin/feature')

    const call = invokeCalls.find(c => c.command === 'preview_merge')
    expect(call!.args).to.deep.equal({
      path: REPO_PATH,
      sourceRef: 'origin/feature',
      intoRef: undefined,
    })
  })

  it('says a fast-forward will fast-forward', async () => {
    setupAutoDialog(true)
    const el = await createComponent()
    mockInvoke = (command, args) => {
      if (command === 'preview_merge') {
        return Promise.resolve(preview({ outcome: 'fastForward' }))
      }
      return baseMock(command, args)
    }

    await mergeFromContextMenu(el, 'feature')
    expect(lastConfirmText).to.contain('fast-forward')
  })

  it('says a divergent clean merge will create a merge commit', async () => {
    setupAutoDialog(true)
    const el = await createComponent()
    mockInvoke = (command, args) => {
      if (command === 'preview_merge') return Promise.resolve(preview())
      return baseMock(command, args)
    }

    await mergeFromContextMenu(el, 'feature')
    expect(lastConfirmText).to.contain('merge commit')
  })

  it('still confirms and merges when the preview fails', async () => {
    setupAutoDialog(true)
    const el = await createComponent()
    mockInvoke = (command, args) => {
      if (command === 'preview_merge') return Promise.reject(new Error('no preview'))
      return baseMock(command, args)
    }

    await mergeFromContextMenu(el, 'feature')

    expect(lastChips).to.deep.equal(['feature', 'HEAD'])
    expect(lastConfirmText).to.not.contain('would conflict')
    expect(
      invokeCalls.some(c => c.command === 'merge'),
      'merge still ran',
    ).to.be.true
  })

  it('does not merge when the user declines the predicted conflict', async () => {
    setupAutoDialog(false)
    const el = await createComponent()
    mockInvoke = (command, args) => {
      if (command === 'preview_merge') {
        return Promise.resolve(preview({ conflictCount: 1, conflictingFiles: ['src/a.ts'] }))
      }
      return baseMock(command, args)
    }

    await mergeFromContextMenu(el, 'feature')

    expect(lastConfirmText).to.contain('1 file would conflict:')
    expect(
      invokeCalls.some(c => c.command === 'merge'),
      'merge NOT called',
    ).to.be.false
  })

  it('predicts a drag-merge onto the current branch', async () => {
    setupAutoDialog(true)
    const el = await createComponent()
    mockInvoke = (command, args) => {
      if (command === 'preview_merge') {
        return Promise.resolve(preview({ conflictCount: 1, conflictingFiles: ['shared.txt'] }))
      }
      return baseMock(command, args)
    }

    ;(el as unknown as DropHost).draggingBranch = makeBranch('feature')
    await (el as unknown as DropHost).handleDrop(fakeDragEvent(false), makeBranch('main', true))

    const call = invokeCalls.find(c => c.command === 'preview_merge')
    expect(call, 'the drop path previews too').to.not.be.undefined
    expect((call!.args as { intoRef?: string }).intoRef).to.be.undefined
    expect(lastChips).to.deep.equal(['feature', 'main'])
    expect(lastCall?.requiresCheckout).to.not.be.true
    expect(lastConfirmText).to.contain('shared.txt')
  })

  it('predicts a drag-merge onto another branch against THAT branch', async () => {
    setupAutoDialog(true)
    const el = await createComponent()
    mockInvoke = (command, args) => {
      if (command === 'preview_merge') {
        return Promise.resolve(preview({ conflictCount: 1, conflictingFiles: ['shared.txt'] }))
      }
      if (command === 'checkout_with_autostash') {
        return Promise.resolve({ success: true, stashed: false, message: '' })
      }
      return baseMock(command, args)
    }

    ;(el as unknown as DropHost).draggingBranch = makeBranch('feature')
    await (el as unknown as DropHost).handleDrop(fakeDragEvent(false), makeBranch('develop'))

    const call = invokeCalls.find(c => c.command === 'preview_merge')
    expect(call, 'the checkout-then-merge arm previews too').to.not.be.undefined
    expect(call!.args).to.deep.equal({
      path: REPO_PATH,
      sourceRef: 'feature',
      intoRef: 'develop',
    })

    // Predicted BEFORE the checkout, which is the point of no return here.
    expect(timeline).to.deep.equal(['preview_merge', 'merge_modal_ready', 'checkout_with_autostash', 'merge'])
    expect(lastCall).to.include({
      repoPath: REPO_PATH,
      sourceRef: 'feature',
      targetLabel: 'develop',
      intoRef: 'develop',
      requiresCheckout: true,
    })
    expect(lastChips).to.deep.equal(['feature', 'develop'])
    expect(lastConfirmText).to.contain('shared.txt')
    expect(lastConfirmText).to.contain('"develop" will be checked out before merging.')
  })

  it('does not preview an alt-drag rebase', async () => {
    setupAutoDialog(true)
    const el = await createComponent()
    el.addEventListener('request-rebase-confirm', event => {
      ;(event as CustomEvent<{ resolve: (confirmed: boolean) => void }>).detail.resolve(false)
    })
    mockInvoke = (command, args) => {
      if (command === 'checkout_with_autostash') {
        return Promise.resolve({ success: true, stashed: false, message: '' })
      }
      return baseMock(command, args)
    }

    ;(el as unknown as DropHost).draggingBranch = makeBranch('feature')
    await (el as unknown as DropHost).handleDrop(fakeDragEvent(true), makeBranch('develop'))

    expect(
      invokeCalls.some(c => c.command === 'preview_merge'),
      'a rebase is not a merge',
    ).to.be.false
    expect(dialogs!.calls).to.have.lengthOf(0)
  })

  describe('squash merge from context menu', () => {
    it('renders "Squash into current branch" only when the branch is not HEAD', async () => {
      const el = await createComponent()
      const host = el as unknown as MergeMenuHost

      host.contextMenu = { branch: makeBranch('feature', false), visible: true, x: 0, y: 0 }
      await el.updateComplete
      const nonHeadItems = Array.from(el.shadowRoot!.querySelectorAll('.context-menu-item')).map(b => b.textContent?.trim() ?? '')
      expect(nonHeadItems.some(text => text.includes('Squash into current branch'))).to.be.true

      host.contextMenu = { branch: makeBranch('main', true), visible: true, x: 0, y: 0 }
      await el.updateComplete
      const headItems = Array.from(el.shadowRoot!.querySelectorAll('.context-menu-item')).map(b => b.textContent?.trim() ?? '')
      expect(headItems.some(text => text.includes('Squash into current branch'))).to.be.false
    })

    it('previews before confirm and merge, sends branch.name with squash: true, and shows staged toast', async () => {
      setupAutoDialog(true)
      const el = await createComponent()
      mockInvoke = (command, args) => {
        if (command === 'preview_merge') {
          return Promise.resolve(preview({ conflictCount: 1, conflictingFiles: ['src/a.ts'] }))
        }
        return baseMock(command, args)
      }

      await squashMergeFromContextMenu(el, 'origin/feature', 'feature')

      expect(lastCall?.squash).to.be.true
      expect(lastChips).to.deep.equal(['origin/feature', 'HEAD'])
      expect(lastConfirmText).to.contain('origin/feature')
      expect(lastConfirmText).to.contain('1 file would conflict:')
      expect(lastConfirmText).to.contain('You can still squash merge and resolve the conflicts.')

      expect(timeline).to.deep.equal(['preview_merge', 'merge_modal_ready', 'merge'])

      const mergeCall = invokeCalls.find(c => c.command === 'merge')
      expect(mergeCall!.args).to.deep.equal({
        path: REPO_PATH,
        sourceRef: 'origin/feature',
        squash: true,
      })

      const toasts = uiStore.getState().toasts
      expect(toasts.some(t => t.type === 'success' && t.message === 'Squashed origin/feature into staged changes — ready to commit')).to.be.true
      expect(isRefOpRunning(REPO_PATH)).to.be.false
    })

    it('does not call merge and releases the lock when cancelled', async () => {
      setupAutoDialog(false)
      const el = await createComponent()
      mockInvoke = (command, args) => {
        if (command === 'preview_merge') return Promise.resolve(preview())
        return baseMock(command, args)
      }

      await squashMergeFromContextMenu(el, 'feature')

      expect(invokeCalls.some(c => c.command === 'merge')).to.be.false
      expect(isRefOpRunning(REPO_PATH)).to.be.false
    })
  })
})
