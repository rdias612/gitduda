/**
 * Settings Dialog — Graph section display defaults tests
 *
 * The graph toolbar and this dialog write the same settings
 * (`showAuthorColumn`, `showDateColumn`, `showMinimap`). These tests render
 * the real dialog and drive the real switches so the rows stay discoverable
 * and keep writing the shared store.
 *
 * The section also holds the default count for the graph's "Show Latest"
 * action. Editing it changes nothing on screen — it only feeds the next
 * opening of the Branch Visibility panel — so its tests cover the field
 * itself: clamping, the shared store and a reset.
 */

import { expect, fixture, html } from '@open-wc/testing'
// Import AFTER setting up the mock
import '../gn-settings-dialog.ts'
import { setAppLocale } from '../../../i18n/index.ts'
import { DEFAULT_RECENT_BRANCH_COUNT, settingsStore } from '../../../stores/settings.store.ts'
import type { GnSettingsDialog } from '../gn-settings-dialog.ts'

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let nextId = 1

const mockInvoke: MockInvoke = async (command: string) => {
  if (command === 'plugin:notification|is_permission_granted') return false
  if (command === 'plugin:event|listen') return nextId++
  if (command === 'plugin:event|unlisten') return null

  switch (command) {
    case 'get_ai_providers':
      return []
    case 'get_app_version':
      return '0.1.0'
    case 'get_mcp_status':
      return { servers: [], totalTools: 0 }
    case 'get_merge_tool_config':
      return { toolName: null, toolCmd: null }
    case 'get_diff_tool':
      return { tool: null, cmd: null, prompt: false }
    case 'get_available_merge_tools':
      return []
    case 'list_diff_tools':
      return []
    default:
      return null
  }
}

;(
  globalThis as unknown as {
    __TAURI_INTERNALS__: { invoke: MockInvoke; transformCallback: () => number }
  }
).__TAURI_INTERNALS__ = {
  invoke: mockInvoke,
  transformCallback: () => nextId++,
}

;(globalThis as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
  unregisterListener: () => {},
}

type ToggleElement = HTMLElement & { label: string; checked: boolean }

function findToggle(el: GnSettingsDialog, label: string): ToggleElement {
  const toggles = Array.from(el.shadowRoot?.querySelectorAll<ToggleElement>('gn-toggle') ?? [])
  const toggle = toggles.find(t => t.label === label)
  expect(toggle, `toggle "${label}" exists`).to.exist
  return toggle!
}

function toggleSwitch(toggle: ToggleElement): void {
  const button = toggle.shadowRoot?.querySelector<HTMLButtonElement>('[role="switch"]')
  expect(button, `switch button for "${toggle.label}" exists`).to.exist
  button!.click()
}

function findRecentBranchCountInput(el: GnSettingsDialog): HTMLInputElement {
  const input = el.shadowRoot?.querySelector<HTMLInputElement>('#recent-branch-count-input')
  expect(input, 'recent-branch count input exists').to.exist
  return input!
}

/** Enter a value and leave the field, the gesture that fires `change`. */
function changeRecentBranchCount(el: GnSettingsDialog, value: string): void {
  const input = findRecentBranchCountInput(el)
  input.value = value
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

describe('gn-settings-dialog Graph display settings', () => {
  let el: GnSettingsDialog

  beforeEach(async () => {
    await setAppLocale('en')
    settingsStore.getState().setShowHashColumn(false)
    settingsStore.getState().setShowAuthorColumn(false)
    settingsStore.getState().setShowDateColumn(false)
    settingsStore.getState().setShowMinimap(true)
    settingsStore.getState().setRecentBranchCount(DEFAULT_RECENT_BRANCH_COUNT)
    el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await el.updateComplete
  })

  afterEach(async () => {
    settingsStore.getState().setShowHashColumn(false)
    settingsStore.getState().setShowAuthorColumn(false)
    settingsStore.getState().setShowDateColumn(false)
    settingsStore.getState().setShowMinimap(true)
    settingsStore.getState().setRecentBranchCount(DEFAULT_RECENT_BRANCH_COUNT)
    await setAppLocale('en')
  })

  it('renders Hash Column, Author Column, Date Column and Minimap rows with default states', () => {
    const hashToggle = findToggle(el, 'Show Hash Column')
    const authorToggle = findToggle(el, 'Show Author Column')
    const dateToggle = findToggle(el, 'Show Date Column')
    const minimapToggle = findToggle(el, 'Show Minimap')

    expect(hashToggle.checked).to.be.false
    expect(authorToggle.checked).to.be.false
    expect(dateToggle.checked).to.be.false
    expect(minimapToggle.checked).to.be.true
  })

  it('reflects persisted store values when the dialog opens', async () => {
    settingsStore.getState().setShowHashColumn(true)
    settingsStore.getState().setShowAuthorColumn(true)
    settingsStore.getState().setShowDateColumn(true)
    settingsStore.getState().setShowMinimap(false)

    const reopened = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await reopened.updateComplete

    expect(findToggle(reopened, 'Show Hash Column').checked).to.be.true
    expect(findToggle(reopened, 'Show Author Column').checked).to.be.true
    expect(findToggle(reopened, 'Show Date Column').checked).to.be.true
    expect(findToggle(reopened, 'Show Minimap').checked).to.be.false
  })

  it('writes each toggle to the shared store and dispatches settings-changed', async () => {
    let changedCount = 0
    const onChanged = (): void => {
      changedCount += 1
    }
    window.addEventListener('settings-changed', onChanged)

    try {
      toggleSwitch(findToggle(el, 'Show Hash Column'))
      await el.updateComplete
      expect(settingsStore.getState().showHashColumn).to.be.true

      toggleSwitch(findToggle(el, 'Show Author Column'))
      await el.updateComplete
      expect(settingsStore.getState().showAuthorColumn).to.be.true

      toggleSwitch(findToggle(el, 'Show Date Column'))
      await el.updateComplete
      expect(settingsStore.getState().showDateColumn).to.be.true

      toggleSwitch(findToggle(el, 'Show Minimap'))
      await el.updateComplete
      expect(settingsStore.getState().showMinimap).to.be.false

      expect(changedCount).to.equal(4)
    } finally {
      window.removeEventListener('settings-changed', onChanged)
    }
  })

  it('mirrors external store updates while the dialog stays open', async () => {
    settingsStore.getState().setShowHashColumn(true)
    settingsStore.getState().setShowAuthorColumn(true)
    settingsStore.getState().setShowDateColumn(true)
    settingsStore.getState().setShowMinimap(false)
    await el.updateComplete

    expect(findToggle(el, 'Show Hash Column').checked).to.be.true
    expect(findToggle(el, 'Show Author Column').checked).to.be.true
    expect(findToggle(el, 'Show Date Column').checked).to.be.true
    expect(findToggle(el, 'Show Minimap').checked).to.be.false
  })

  describe('Default Number of Recent Branches', () => {
    it('renders with the shipped default, named by its label', () => {
      const input = findRecentBranchCountInput(el)

      expect(input.value).to.equal(String(DEFAULT_RECENT_BRANCH_COUNT))
      expect(input.type).to.equal('number')
      expect(input.getAttribute('min')).to.equal('1')
      expect(input.getAttribute('step')).to.equal('1')
      expect(input.getAttribute('aria-labelledby')).to.equal('recent-branch-count-label')
      expect(el.shadowRoot!.querySelector('#recent-branch-count-label')?.textContent?.trim()).to.equal('Default Number of Recent Branches')
    })

    it('reflects the persisted store value when the dialog opens', async () => {
      settingsStore.getState().setRecentBranchCount(5)

      const reopened = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
      await reopened.updateComplete

      expect(findRecentBranchCountInput(reopened).value).to.equal('5')
    })

    it('writes the entered count to the shared store and dispatches settings-changed', async () => {
      let changedCount = 0
      const onChanged = (): void => {
        changedCount += 1
      }
      window.addEventListener('settings-changed', onChanged)

      try {
        changeRecentBranchCount(el, '7')
        await el.updateComplete

        expect(settingsStore.getState().recentBranchCount).to.equal(7)
        expect(findRecentBranchCountInput(el).value).to.equal('7')
        expect(changedCount).to.equal(1)
      } finally {
        window.removeEventListener('settings-changed', onChanged)
      }
    })

    it('normalizes zero, empty and negative entries to 1, in the field and in the store', async () => {
      for (const entry of ['0', '', '-2']) {
        changeRecentBranchCount(el, entry)
        await el.updateComplete

        expect(findRecentBranchCountInput(el).value, `field after entering "${entry}"`).to.equal('1')
        expect(settingsStore.getState().recentBranchCount, `store after entering "${entry}"`).to.equal(1)
      }
    })

    it('truncates a fractional count', async () => {
      changeRecentBranchCount(el, '2.7')
      await el.updateComplete

      expect(findRecentBranchCountInput(el).value).to.equal('2')
      expect(settingsStore.getState().recentBranchCount).to.equal(2)
    })

    it('mirrors an external store update while the dialog stays open', async () => {
      settingsStore.getState().setRecentBranchCount(4)
      await el.updateComplete

      expect(findRecentBranchCountInput(el).value).to.equal('4')
    })

    it('returns to the default when the settings are reset', async () => {
      settingsStore.getState().setRecentBranchCount(6)
      await el.updateComplete
      expect(findRecentBranchCountInput(el).value).to.equal('6')

      settingsStore.getState().resetToDefaults()
      await el.updateComplete

      expect(findRecentBranchCountInput(el).value).to.equal(String(DEFAULT_RECENT_BRANCH_COUNT))
      expect(settingsStore.getState().recentBranchCount).to.equal(DEFAULT_RECENT_BRANCH_COUNT)
    })
  })
})
