import { expect, fixture, html } from '@open-wc/testing'
import { deepActiveElement } from '../../../utils/focus.ts'
import { resetOverlayStack } from '../../../utils/overlay-stack.ts'
import '../gn-confirm-dialog.ts'
import type { GnConfirmDialog } from '../gn-confirm-dialog.ts'
import '../gn-modal.ts'
import type { GnModal } from '../gn-modal.ts'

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

describe('gn-confirm-dialog', () => {
  afterEach(() => {
    resetOverlayStack()
  })

  it('renders confirm mode with Cancel and OK buttons and focuses OK for info kind', async () => {
    const el = await fixture<GnConfirmDialog>(html`<gn-confirm-dialog></gn-confirm-dialog>`)
    const promise = el.open({
      mode: 'confirm',
      kind: 'info',
      title: 'Confirm action',
      message: 'Proceed with operation?',
    })
    await el.updateComplete
    await afterFocusPass()

    const cancelBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!
    const confirmBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-confirm')!

    expect(cancelBtn.textContent?.trim()).to.equal('Cancel')
    expect(confirmBtn.textContent?.trim()).to.equal('OK')
    expect(confirmBtn.classList.contains('btn-primary')).to.be.true
    expect(el.shadowRoot!.querySelector('.icon-info')).to.not.be.null
    expect(deepActiveElement()).to.equal(confirmBtn)

    confirmBtn.click()
    expect(await promise).to.be.true
  })

  it('renders ask mode with No and Yes buttons and focuses No for warning kind', async () => {
    const el = await fixture<GnConfirmDialog>(html`<gn-confirm-dialog></gn-confirm-dialog>`)
    const promise = el.open({
      mode: 'ask',
      kind: 'warning',
      title: 'Warning',
      message: 'Continue anyway?',
    })
    await el.updateComplete
    await afterFocusPass()

    const cancelBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!
    const confirmBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-confirm')!

    expect(cancelBtn.textContent?.trim()).to.equal('No')
    expect(confirmBtn.textContent?.trim()).to.equal('Yes')
    expect(confirmBtn.classList.contains('btn-warning')).to.be.true
    expect(el.shadowRoot!.querySelector('.icon-warning')).to.not.be.null
    expect(deepActiveElement()).to.equal(cancelBtn)

    cancelBtn.click()
    expect(await promise).to.be.false
  })

  it('renders error kind with btn-danger and focuses Cancel', async () => {
    const el = await fixture<GnConfirmDialog>(html`<gn-confirm-dialog></gn-confirm-dialog>`)
    const promise = el.open({
      mode: 'confirm',
      kind: 'error',
      title: 'Delete branch',
      message: 'This cannot be undone.',
      okLabel: 'Delete',
      cancelLabel: 'Keep',
    })
    await el.updateComplete
    await afterFocusPass()

    const cancelBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-cancel')!
    const confirmBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-confirm')!

    expect(cancelBtn.textContent?.trim()).to.equal('Keep')
    expect(confirmBtn.textContent?.trim()).to.equal('Delete')
    expect(confirmBtn.classList.contains('btn-danger')).to.be.true
    expect(el.shadowRoot!.querySelector('.icon-error')).to.not.be.null
    expect(deepActiveElement()).to.equal(cancelBtn)

    confirmBtn.click()
    expect(await promise).to.be.true
  })

  it('renders message mode with only OK button, focuses OK even for error kind, and resolves true on Escape and close button', async () => {
    const el = await fixture<GnConfirmDialog>(html`<gn-confirm-dialog></gn-confirm-dialog>`)

    const first = el.open({
      mode: 'message',
      kind: 'error',
      title: 'Failure',
      message: 'Something went wrong.',
    })
    await el.updateComplete
    await afterFocusPass()

    expect(el.shadowRoot!.querySelector('.btn-cancel')).to.be.null
    const confirmBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-confirm')!
    expect(confirmBtn.textContent?.trim()).to.equal('OK')
    expect(confirmBtn.classList.contains('btn-danger')).to.be.true
    expect(deepActiveElement()).to.equal(confirmBtn)

    pressEscape()
    expect(await first).to.be.true

    const second = el.open({
      mode: 'message',
      kind: 'info',
      title: 'Done',
      message: 'Completed.',
    })
    await el.updateComplete

    const modal = el.shadowRoot!.querySelector<GnModal>('gn-modal')!
    modal.shadowRoot!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()
    expect(await second).to.be.true
  })

  it('preserves line breaks and wraps long strings', async () => {
    const el = await fixture<GnConfirmDialog>(html`<gn-confirm-dialog></gn-confirm-dialog>`)
    const message = 'First line\n\n/very/long/path/without/spaces/segment-segment-segment-segment'
    const promise = el.open({ mode: 'message', message })
    await el.updateComplete

    const messageEl = el.shadowRoot!.querySelector<HTMLElement>('.message')!
    expect(messageEl.textContent).to.equal(message)
    const styles = getComputedStyle(messageEl)
    expect(styles.whiteSpace).to.equal('pre-line')
    expect(styles.overflowWrap).to.equal('anywhere')

    el.shadowRoot!.querySelector<HTMLButtonElement>('.btn-confirm')!.click()
    await promise
  })

  it('resolves false on Escape for confirm and ask modes', async () => {
    const el = await fixture<GnConfirmDialog>(html`<gn-confirm-dialog></gn-confirm-dialog>`)

    const confirmPromise = el.open({ mode: 'confirm', message: 'Confirm?' })
    await el.updateComplete
    pressEscape()
    expect(await confirmPromise).to.be.false

    const askPromise = el.open({ mode: 'ask', message: 'Ask?' })
    await el.updateComplete
    pressEscape()
    expect(await askPromise).to.be.false
  })

  it('resolves superseded promise as false and promotes modal back to front on reentrant open', async () => {
    const el = await fixture<GnConfirmDialog>(html`<gn-confirm-dialog></gn-confirm-dialog>`)
    const otherModal = await fixture<GnModal>(html`<gn-modal modalTitle="Overlay"></gn-modal>`)

    const first = el.open({ mode: 'confirm', kind: 'info', title: 'First', message: 'First message' })
    await el.updateComplete

    const modal = el.shadowRoot!.querySelector<GnModal>('gn-modal')!
    expect(modal.open).to.be.true
    expect(modal.demoted).to.be.false

    // Push another modal on top so confirm modal becomes demoted.
    otherModal.open = true
    await otherModal.updateComplete
    expect(modal.demoted).to.be.true

    // Reentrant open should resolve first as false and bring confirm modal back to top.
    const second = el.open({ mode: 'confirm', kind: 'warning', title: 'Second', message: 'Second message' })
    expect(await first).to.be.false
    await el.updateComplete
    await afterFocusPass()

    expect(modal.demoted).to.be.false
    expect(otherModal.demoted).to.be.true
    expect(deepActiveElement()).to.equal(el.shadowRoot!.querySelector('.btn-cancel'))

    pressEscape()
    expect(await second).to.be.false
    expect(otherModal.open).to.be.true
    expect(otherModal.demoted).to.be.false
  })

  it('resolves pending promise as false when disconnected', async () => {
    const el = await fixture<GnConfirmDialog>(html`<gn-confirm-dialog></gn-confirm-dialog>`)
    const promise = el.open({ mode: 'confirm', message: 'Still open?' })
    await el.updateComplete

    el.remove()
    expect(await promise).to.be.false
  })
})
