import { expect, fixture, html } from '@open-wc/testing'
import type { MergePreview } from '../../../services/git.service.ts'
import { deepActiveElement } from '../../../utils/focus.ts'
import { resetOverlayStack } from '../../../utils/overlay-stack.ts'
import '../gn-merge-confirm-dialog.ts'
import type { GnMergeConfirmDialog } from '../gn-merge-confirm-dialog.ts'
import '../gn-modal.ts'
import type { GnModal } from '../gn-modal.ts'

// ── Tauri mock (must be set before any imports) ────────────────────────────
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
let mockInvoke: MockInvoke = () => Promise.resolve(null)
const invokeHistory: Array<{ command: string; args?: unknown }> = []

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => {
    invokeHistory.push({ command, args })
    return mockInvoke(command, args)
  },
  transformCallback: () => cbId++,
}

const REPO_PATH = '/test/repo'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makePreview(overrides: Partial<MergePreview> = {}): MergePreview {
  return {
    outcome: 'normal',
    conflictCount: 0,
    conflictingFiles: [],
    unrelatedHistories: false,
    operationInProgress: null,
    ...overrides,
  }
}

function afterFocusPass(): Promise<void> {
  return new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)))
}

function pressEscape(): void {
  document.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    }),
  )
}

async function waitForPreviewIdle(el: GnMergeConfirmDialog): Promise<void> {
  await el.updateComplete
  for (let i = 0; i < 20; i++) {
    if (!el.shadowRoot?.querySelector('[aria-busy="true"]')) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 0))
    await el.updateComplete
  }
}

describe('gn-merge-confirm-dialog', () => {
  beforeEach(() => {
    invokeHistory.length = 0
    mockInvoke = async () => makePreview()
  })

  afterEach(() => {
    resetOverlayStack()
  })

  it('starts focused on Cancel while loading with aria-busy and moves focus to Confirm when clean preview resolves', async () => {
    const deferred = createDeferred<MergePreview>()
    mockInvoke = async command => {
      if (command === 'preview_merge') return deferred.promise
      return null
    }

    const el = await fixture<GnMergeConfirmDialog>(html`<gn-merge-confirm-dialog></gn-merge-confirm-dialog>`)
    const promise = el.open({
      repoPath: REPO_PATH,
      sourceRef: 'feature',
      targetLabel: 'main',
    })
    await el.updateComplete
    await afterFocusPass()

    const cancelBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!
    const confirmBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-confirm')!
    expect(confirmBtn.disabled).to.be.false
    expect(el.shadowRoot!.querySelector('[aria-busy="true"]')).to.not.be.null
    expect(deepActiveElement()).to.equal(cancelBtn)

    deferred.resolve(makePreview({ outcome: 'normal' }))
    await waitForPreviewIdle(el)
    await afterFocusPass()

    expect(el.shadowRoot!.querySelector('[aria-busy="true"]')).to.be.null
    expect(el.textContent ?? '').to.equal('')
    expect(el.shadowRoot!.textContent).to.contain('This will create a merge commit. No conflicts predicted.')
    expect(deepActiveElement()).to.equal(confirmBtn)

    confirmBtn.click()
    expect(await promise).to.be.true
  })

  it('renders fast-forward, upToDate, and unborn outcomes (merge and squash)', async () => {
    const el = await fixture<GnMergeConfirmDialog>(html`<gn-merge-confirm-dialog></gn-merge-confirm-dialog>`)

    mockInvoke = async () => makePreview({ outcome: 'fastForward' })
    const ffPromise = el.open({ repoPath: REPO_PATH, sourceRef: 'feat', targetLabel: 'main' })
    await waitForPreviewIdle(el)
    expect(el.shadowRoot!.textContent).to.contain('This will fast-forward — no merge commit, no conflicts.')
    el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!.click()
    expect(await ffPromise).to.be.false

    mockInvoke = async () => makePreview({ outcome: 'upToDate' })
    const upToDatePromise = el.open({ repoPath: REPO_PATH, sourceRef: 'feat', targetLabel: 'main' })
    await waitForPreviewIdle(el)
    expect(el.shadowRoot!.textContent).to.contain('Already up to date — this merge would do nothing.')
    expect(el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-confirm')!.disabled).to.be.false
    el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!.click()
    await upToDatePromise

    mockInvoke = async () => makePreview({ outcome: 'unborn' })
    const unbornMerge = el.open({ repoPath: REPO_PATH, sourceRef: 'feat', targetLabel: 'main' })
    await waitForPreviewIdle(el)
    expect(el.shadowRoot!.textContent).to.contain('it will be set to "feat"')
    el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!.click()
    await unbornMerge

    const unbornSquashDeferred = createDeferred<MergePreview>()
    mockInvoke = async () => unbornSquashDeferred.promise
    const unbornSquash = el.open({ repoPath: REPO_PATH, sourceRef: 'feat', targetLabel: 'main', squash: true })
    await el.updateComplete
    await afterFocusPass()

    const cancelBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!
    expect(deepActiveElement()).to.equal(cancelBtn)

    unbornSquashDeferred.resolve(makePreview({ outcome: 'unborn' }))
    await waitForPreviewIdle(el)
    await afterFocusPass()

    expect(el.shadowRoot!.querySelector('gn-modal')!.modalTitle).to.equal('Squash Merge Branch')
    expect(el.shadowRoot!.textContent).to.contain('Changes will be consolidated and staged for a manual commit.')
    expect(el.shadowRoot!.textContent).to.contain('Cannot squash merge into a branch with no commits yet.')
    expect(el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-confirm')!.textContent?.trim()).to.equal('Squash Merge')
    expect(deepActiveElement()).to.equal(cancelBtn)
    cancelBtn.click()
    await unbornSquash
  })

  it('lists up to 8 conflicting files with overflow summary, keeps Confirm enabled, and keeps focus on Cancel', async () => {
    const files = Array.from({ length: 11 }, (_, i) => `src/conflict-${i}.ts`)
    const deferred = createDeferred<MergePreview>()
    mockInvoke = async () => deferred.promise

    const el = await fixture<GnMergeConfirmDialog>(html`<gn-merge-confirm-dialog></gn-merge-confirm-dialog>`)
    const promise = el.open({ repoPath: REPO_PATH, sourceRef: 'feat', targetLabel: 'main' })
    await el.updateComplete
    await afterFocusPass()

    const cancelBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!
    const confirmBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-confirm')!
    expect(deepActiveElement()).to.equal(cancelBtn)

    deferred.resolve(makePreview({ outcome: 'normal', conflictCount: 11, conflictingFiles: files }))
    await waitForPreviewIdle(el)
    await afterFocusPass()

    const listItems = el.shadowRoot!.querySelectorAll('.conflict-file-list li')
    expect(listItems).to.have.lengthOf(8)
    expect(el.shadowRoot!.textContent).to.contain('11 files would conflict:')
    expect(el.shadowRoot!.textContent).to.contain('…and 3 more')
    expect(el.shadowRoot!.querySelector('.notice-error')).to.not.be.null
    expect(confirmBtn.disabled).to.be.false
    expect(deepActiveElement()).to.equal(cancelBtn)

    confirmBtn.click()
    expect(await promise).to.be.true
  })

  it('keeps focus on Cancel for unrelatedHistories and operationInProgress warnings', async () => {
    const el = await fixture<GnMergeConfirmDialog>(html`<gn-merge-confirm-dialog></gn-merge-confirm-dialog>`)

    const unrelatedDeferred = createDeferred<MergePreview>()
    mockInvoke = async () => unrelatedDeferred.promise
    const p1 = el.open({ repoPath: REPO_PATH, sourceRef: 'orphan', targetLabel: 'main' })
    await el.updateComplete
    await afterFocusPass()
    unrelatedDeferred.resolve(makePreview({ unrelatedHistories: true }))
    await waitForPreviewIdle(el)
    await afterFocusPass()
    expect(el.shadowRoot!.textContent).to.contain('no common history')
    expect(deepActiveElement()).to.equal(el.shadowRoot!.querySelector('.btn-cancel'))
    el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!.click()
    await p1

    const opDeferred = createDeferred<MergePreview>()
    mockInvoke = async () => opDeferred.promise
    const p2 = el.open({ repoPath: REPO_PATH, sourceRef: 'feat', targetLabel: 'main' })
    await el.updateComplete
    await afterFocusPass()
    opDeferred.resolve(makePreview({ operationInProgress: 'Rebase' }))
    await waitForPreviewIdle(el)
    await afterFocusPass()
    expect(el.shadowRoot!.textContent).to.contain('rebase is already in progress')
    expect(el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-confirm')!.disabled).to.be.false
    expect(deepActiveElement()).to.equal(el.shadowRoot!.querySelector('.btn-cancel'))
    el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!.click()
    await p2
  })

  it('shows checkout note when requiresCheckout is true and passes intoRef to preview_merge', async () => {
    mockInvoke = async () => makePreview({ outcome: 'fastForward' })
    const el = await fixture<GnMergeConfirmDialog>(html`<gn-merge-confirm-dialog></gn-merge-confirm-dialog>`)

    const promise = el.open({
      repoPath: REPO_PATH,
      sourceRef: 'feature',
      targetLabel: 'develop',
      intoRef: 'develop',
      requiresCheckout: true,
    })
    await waitForPreviewIdle(el)

    expect(el.shadowRoot!.textContent).to.contain('"develop" will be checked out before merging.')
    const calls = invokeHistory.filter(c => c.command === 'preview_merge')
    expect(calls).to.have.lengthOf(1)
    expect(calls[0].args).to.deep.equal({
      path: REPO_PATH,
      sourceRef: 'feature',
      intoRef: 'develop',
    })

    el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!.click()
    await promise
  })

  it('hides preview silently and keeps focus on Cancel when previewMerge fails', async () => {
    const deferred = createDeferred<MergePreview>()
    mockInvoke = async () => deferred.promise

    const el = await fixture<GnMergeConfirmDialog>(html`<gn-merge-confirm-dialog></gn-merge-confirm-dialog>`)
    const promise = el.open({ repoPath: REPO_PATH, sourceRef: 'feat', targetLabel: 'main' })
    await el.updateComplete
    await afterFocusPass()

    const cancelBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!
    const confirmBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-confirm')!
    expect(deepActiveElement()).to.equal(cancelBtn)

    deferred.reject(new Error('preview exploded'))
    await waitForPreviewIdle(el)
    await afterFocusPass()

    expect(el.shadowRoot!.querySelector('[aria-busy="true"]')).to.be.null
    expect(el.shadowRoot!.querySelector('.preview-region')).to.be.null
    expect(confirmBtn.disabled).to.be.false
    expect(deepActiveElement()).to.equal(cancelBtn)

    confirmBtn.click()
    expect(await promise).to.be.true
  })

  it('does not steal focus if the user moved focus away before clean preview resolves', async () => {
    const deferred = createDeferred<MergePreview>()
    mockInvoke = async () => deferred.promise

    const el = await fixture<GnMergeConfirmDialog>(html`<gn-merge-confirm-dialog></gn-merge-confirm-dialog>`)
    const promise = el.open({ repoPath: REPO_PATH, sourceRef: 'feat', targetLabel: 'main' })
    await el.updateComplete
    await afterFocusPass()

    const modal = el.shadowRoot!.querySelector<GnModal>('gn-modal')!
    const closeBtn = modal.shadowRoot!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!
    closeBtn.focus()
    expect(deepActiveElement()).to.equal(closeBtn)

    deferred.resolve(makePreview({ outcome: 'fastForward' }))
    await waitForPreviewIdle(el)
    await afterFocusPass()

    expect(deepActiveElement()).to.equal(closeBtn)

    closeBtn.click()
    expect(await promise).to.be.false
  })

  it('ignores stale preview responses and promotes modal back to front on reentrant open', async () => {
    const firstDeferred = createDeferred<MergePreview>()
    const secondDeferred = createDeferred<MergePreview>()
    let callCount = 0
    mockInvoke = async () => {
      callCount++
      return callCount === 1 ? firstDeferred.promise : secondDeferred.promise
    }

    const el = await fixture<GnMergeConfirmDialog>(html`<gn-merge-confirm-dialog></gn-merge-confirm-dialog>`)
    const otherModal = await fixture<GnModal>(html`<gn-modal modalTitle="Overlay"></gn-modal>`)

    const first = el.open({ repoPath: REPO_PATH, sourceRef: 'old-branch', targetLabel: 'main' })
    await el.updateComplete

    const modal = el.shadowRoot!.querySelector<GnModal>('gn-modal')!
    otherModal.open = true
    await otherModal.updateComplete
    expect(modal.demoted).to.be.true

    const second = el.open({ repoPath: REPO_PATH, sourceRef: 'new-branch', targetLabel: 'main' })
    expect(await first).to.be.false
    await el.updateComplete
    await afterFocusPass()

    expect(modal.demoted).to.be.false
    expect(otherModal.demoted).to.be.true
    expect(deepActiveElement()).to.equal(el.shadowRoot!.querySelector('.btn-cancel'))

    // Resolve stale first response with conflicts — must be ignored.
    firstDeferred.resolve(makePreview({ outcome: 'normal', conflictCount: 3, conflictingFiles: ['a.ts', 'b.ts', 'c.ts'] }))
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('[aria-busy="true"]')).to.not.be.null

    secondDeferred.resolve(makePreview({ outcome: 'fastForward' }))
    await waitForPreviewIdle(el)
    expect(el.shadowRoot!.textContent).to.contain('This will fast-forward — no merge commit, no conflicts.')
    expect(el.shadowRoot!.textContent).to.not.contain('3 files would conflict')

    pressEscape()
    expect(await second).to.be.false
    expect(otherModal.open).to.be.true
    expect(otherModal.demoted).to.be.false
  })

  it('resolves pending promise as false when disconnected', async () => {
    const deferred = createDeferred<MergePreview>()
    mockInvoke = async () => deferred.promise

    const el = await fixture<GnMergeConfirmDialog>(html`<gn-merge-confirm-dialog></gn-merge-confirm-dialog>`)
    const promise = el.open({ repoPath: REPO_PATH, sourceRef: 'feat', targetLabel: 'main' })
    await el.updateComplete

    el.remove()
    expect(await promise).to.be.false
  })
})
