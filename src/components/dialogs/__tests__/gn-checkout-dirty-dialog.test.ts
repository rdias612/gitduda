// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html } from '@open-wc/testing'
import { showCheckoutDirtyDialog } from '../../../services/dialog.service.ts'
import '../gn-checkout-dirty-dialog.ts'
import type { GnCheckoutDirtyDialog } from '../gn-checkout-dirty-dialog.ts'

/**
 * Checkout Dirty Tree Dialog Tests
 *
 * Tests the gn-checkout-dirty-dialog component and its dialog.service.ts singleton helper.
 */

// ── Tauri mock (must be set before any imports) ────────────────────────────
let cbId = 0

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: () => Promise.resolve(null),
  transformCallback: () => cbId++,
}

describe('gn-checkout-dirty-dialog', () => {
  let el: GnCheckoutDirtyDialog

  beforeEach(async () => {
    el = await fixture<GnCheckoutDirtyDialog>(html`<gn-checkout-dirty-dialog></gn-checkout-dirty-dialog>`)
  })

  it('renders target branch name, title, checkbox and action buttons', async () => {
    const resultPromise = el.open('feature/login')
    await el.updateComplete

    const modal = el.shadowRoot!.querySelector('gn-modal')!
    expect(modal.open).to.be.true
    expect(modal.modalTitle).to.equal('Uncommitted Changes')

    const message = el.shadowRoot!.querySelector('.dialog-message')!
    expect(message.textContent).to.include('feature/login')

    const checkbox = el.shadowRoot!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(checkbox).to.exist
    expect(checkbox.checked).to.be.false

    const cancelBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="cancel"]')!
    const stashBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="stash"]')!
    const bringBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="bring"]')!
    expect(cancelBtn.textContent?.trim()).to.equal('Cancel')
    expect(stashBtn.textContent?.trim()).to.equal('Stash')
    expect(bringBtn.textContent?.trim()).to.equal('Bring changes')

    cancelBtn.click()
    expect(await resultPromise).to.be.null
  })

  it('resolves with stash and remember=false when Stash is clicked without checking remember', async () => {
    const resultPromise = el.open('main')
    await el.updateComplete

    const stashBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="stash"]')!
    stashBtn.click()

    const result = await resultPromise
    expect(result).to.deep.equal({ action: 'stash', remember: false })

    const modal = el.shadowRoot!.querySelector('gn-modal')!
    expect(modal.open).to.be.false
  })

  it('resolves with stash and remember=true when Remember is checked and Stash is clicked', async () => {
    const resultPromise = el.open('main')
    await el.updateComplete

    const checkbox = el.shadowRoot!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    checkbox.click()
    await el.updateComplete

    const stashBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="stash"]')!
    stashBtn.click()

    const result = await resultPromise
    expect(result).to.deep.equal({ action: 'stash', remember: true })
  })

  it('resolves with bring and remember=false when Bring changes is clicked', async () => {
    const resultPromise = el.open('develop')
    await el.updateComplete

    const bringBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="bring"]')!
    bringBtn.click()

    const result = await resultPromise
    expect(result).to.deep.equal({ action: 'bring', remember: false })
  })

  it('resolves with bring and remember=true when Remember is checked and Bring changes is clicked', async () => {
    const resultPromise = el.open('develop')
    await el.updateComplete

    const checkbox = el.shadowRoot!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    checkbox.click()
    await el.updateComplete

    const bringBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="bring"]')!
    bringBtn.click()

    const result = await resultPromise
    expect(result).to.deep.equal({ action: 'bring', remember: true })
  })

  it('resolves null on Cancel button click even if Remember was checked', async () => {
    const resultPromise = el.open('release/1.0')
    await el.updateComplete

    const checkbox = el.shadowRoot!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    checkbox.click()
    await el.updateComplete

    const cancelBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="cancel"]')!
    cancelBtn.click()

    expect(await resultPromise).to.be.null
  })

  it('resolves null when gn-modal dispatches close event (Esc / backdrop / close button)', async () => {
    const resultPromise = el.open('release/1.0')
    await el.updateComplete

    const modal = el.shadowRoot!.querySelector('gn-modal')!
    modal.dispatchEvent(new CustomEvent('close'))

    expect(await resultPromise).to.be.null
  })

  it('resets the Remember checkbox on each subsequent open()', async () => {
    const first = el.open('branch-a')
    await el.updateComplete

    const checkbox = el.shadowRoot!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    checkbox.click()
    await el.updateComplete
    expect(checkbox.checked).to.be.true

    el.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="stash"]')!.click()
    expect(await first).to.deep.equal({ action: 'stash', remember: true })

    const second = el.open('branch-b')
    await el.updateComplete

    const checkboxAfter = el.shadowRoot!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(checkboxAfter.checked).to.be.false

    el.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="bring"]')!.click()
    expect(await second).to.deep.equal({ action: 'bring', remember: false })
  })

  it('settles a superseded open() call with null instead of orphaning it', async () => {
    const first = el.open('first-branch')

    let firstSettled = false
    let firstValue: unknown = 'pending'
    void first.then(v => {
      firstSettled = true
      firstValue = v
    })

    const second = el.open('second-branch')
    await el.updateComplete
    await Promise.resolve()

    expect(firstSettled, 'the superseded dialog promise must settle').to.be.true
    expect(firstValue, 'superseded call resolves as cancelled').to.be.null

    const message = el.shadowRoot!.querySelector('.dialog-message')!
    expect(message.textContent).to.include('second-branch')

    el.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="bring"]')!.click()
    expect(await second).to.deep.equal({ action: 'bring', remember: false })
  })
})

describe('showCheckoutDirtyDialog', () => {
  afterEach(() => {
    document.querySelectorAll('gn-checkout-dirty-dialog').forEach(node => node.remove())
  })

  it('creates a singleton dialog and resolves with user choice', async () => {
    const decisionPromise = showCheckoutDirtyDialog('feat/singleton')

    // Wait for lazy import and initial render
    await new Promise(resolve => setTimeout(resolve, 0))
    const dialog = document.querySelector<GnCheckoutDirtyDialog>('gn-checkout-dirty-dialog')!
    expect(dialog).to.exist
    await dialog.updateComplete

    const stashBtn = dialog.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="stash"]')!
    stashBtn.click()

    expect(await decisionPromise).to.deep.equal({ action: 'stash', remember: false })
  })
})
