import { expect, fixture, html } from '@open-wc/testing'
import '../gn-branch-combobox.ts'
import type { GnBranchCombobox } from '../gn-branch-combobox.ts'

describe('gn-branch-combobox', () => {
  const sampleBranches = ['main', 'develop', 'feature/login', 'feature/search', 'release/v1.0']

  it('opens on focus and closes on blur', async () => {
    const el = await fixture<GnBranchCombobox>(html`
      <gn-branch-combobox .options=${sampleBranches} ariaLabel="Base Branch"></gn-branch-combobox>
    `)
    const input = el.shadowRoot!.querySelector('input')!

    expect(input.getAttribute('role')).to.equal('combobox')
    expect(input.getAttribute('aria-expanded')).to.equal('false')
    expect(el.shadowRoot!.querySelector('.dropdown')).to.be.null

    input.dispatchEvent(new FocusEvent('focus'))
    await el.updateComplete

    expect(input.getAttribute('aria-expanded')).to.equal('true')
    const options = el.shadowRoot!.querySelectorAll('[role="option"]')
    expect(options.length).to.equal(sampleBranches.length)

    input.dispatchEvent(new FocusEvent('blur'))
    await el.updateComplete

    expect(input.getAttribute('aria-expanded')).to.equal('false')
    expect(el.shadowRoot!.querySelector('.dropdown')).to.be.null
  })

  it('toggles dropdown with the chevron button', async () => {
    const el = await fixture<GnBranchCombobox>(html`
      <gn-branch-combobox .options=${sampleBranches}></gn-branch-combobox>
    `)
    const button = el.shadowRoot!.querySelector('button.toggle-button') as HTMLButtonElement

    button.click()
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('.dropdown')).to.not.be.null

    button.click()
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('.dropdown')).to.be.null
  })

  it('shows all options when opened with a pre-filled value before typing', async () => {
    const el = await fixture<GnBranchCombobox>(html`
      <gn-branch-combobox .value=${'main'} .options=${sampleBranches}></gn-branch-combobox>
    `)
    const input = el.shadowRoot!.querySelector('input')!
    input.dispatchEvent(new FocusEvent('focus'))
    await el.updateComplete

    const options = el.shadowRoot!.querySelectorAll('[role="option"]')
    expect(options.length).to.equal(sampleBranches.length)
  })

  it('filters options case-insensitively when typing', async () => {
    const el = await fixture<GnBranchCombobox>(html`
      <gn-branch-combobox .options=${sampleBranches}></gn-branch-combobox>
    `)
    const input = el.shadowRoot!.querySelector('input')!
    let lastValue: string | undefined
    el.addEventListener('value-change', (e: Event) => {
      lastValue = (e as CustomEvent<{ value: string }>).detail.value
    })

    input.value = 'FEATURE'
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await el.updateComplete

    const options = Array.from(el.shadowRoot!.querySelectorAll('[role="option"]')).map((node) =>
      node.textContent?.trim(),
    )
    expect(options).to.deep.equal(['feature/login', 'feature/search'])
    expect(lastValue).to.equal('FEATURE')
  })

  it('selects an option on mousedown and emits value-change', async () => {
    const el = await fixture<GnBranchCombobox>(html`
      <gn-branch-combobox .options=${sampleBranches}></gn-branch-combobox>
    `)
    const input = el.shadowRoot!.querySelector('input')!
    let emitted: string | undefined
    el.addEventListener('value-change', (e: Event) => {
      emitted = (e as CustomEvent<{ value: string }>).detail.value
    })

    input.dispatchEvent(new FocusEvent('focus'))
    await el.updateComplete

    const option = el.shadowRoot!.querySelectorAll('[role="option"]')[2] as HTMLElement
    option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    await el.updateComplete

    expect(emitted).to.equal('feature/login')
    expect(el.value).to.equal('feature/login')
    expect(input.value).to.equal('feature/login')
    expect(el.shadowRoot!.querySelector('.dropdown')).to.be.null
  })

  it('supports keyboard navigation with ArrowDown, Enter, and Escape', async () => {
    const el = await fixture<GnBranchCombobox>(html`
      <gn-branch-combobox .options=${sampleBranches}></gn-branch-combobox>
    `)
    const input = el.shadowRoot!.querySelector('input')!
    let emitted: string | undefined
    el.addEventListener('value-change', (e: Event) => {
      emitted = (e as CustomEvent<{ value: string }>).detail.value
    })

    input.dispatchEvent(new FocusEvent('focus'))
    await el.updateComplete

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await el.updateComplete

    const activeOption = el.shadowRoot!.querySelector('.option.active')
    expect(activeOption?.textContent?.trim()).to.equal('develop')

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await el.updateComplete

    expect(emitted).to.equal('develop')
    expect(el.value).to.equal('develop')
    expect(el.shadowRoot!.querySelector('.dropdown')).to.be.null

    input.dispatchEvent(new FocusEvent('focus'))
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('.dropdown')).to.not.be.null

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('.dropdown')).to.be.null
  })

  it('preserves free-typed and pre-filled values outside the options list', async () => {
    const el = await fixture<GnBranchCombobox>(html`
      <gn-branch-combobox .value=${'custom/branch'} .options=${sampleBranches}></gn-branch-combobox>
    `)
    const input = el.shadowRoot!.querySelector('input')!
    expect(input.value).to.equal('custom/branch')

    let emitted: string | undefined
    el.addEventListener('value-change', (e: Event) => {
      emitted = (e as CustomEvent<{ value: string }>).detail.value
    })

    input.value = 'hotfix/urgent'
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await el.updateComplete

    expect(emitted).to.equal('hotfix/urgent')
    expect(el.value).to.equal('hotfix/urgent')
    expect(el.shadowRoot!.textContent).to.include('No matching branches')
  })

  it('renders loading, error, and empty states clearly', async () => {
    const el = await fixture<GnBranchCombobox>(html`
      <gn-branch-combobox .loading=${true} .options=${[]}></gn-branch-combobox>
    `)
    const input = el.shadowRoot!.querySelector('input')!
    input.dispatchEvent(new FocusEvent('focus'))
    await el.updateComplete

    expect(el.shadowRoot!.textContent).to.include('Loading branches...')

    el.loading = false
    el.error = 'Failed to load branches'
    await el.updateComplete
    expect(el.shadowRoot!.textContent).to.include('Failed to load branches')

    el.error = null
    await el.updateComplete
    expect(el.shadowRoot!.textContent).to.include('No matching branches')
  })
})
