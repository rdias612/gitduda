/**
 * Settings Dialog — Graph section display defaults tests
 *
 * The graph toolbar and this dialog write the same settings
 * (`showAuthorColumn`, `showDateColumn`, `showMinimap`). These tests render
 * the real dialog and drive the real switches so the rows stay discoverable
 * and keep writing the shared store.
 */

import { expect, fixture, html } from '@open-wc/testing'
// Import AFTER setting up the mock
import '../gn-settings-dialog.ts'
import { setAppLocale } from '../../../i18n/index.ts'
import { settingsStore } from '../../../stores/settings.store.ts'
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

describe('gn-settings-dialog Graph display settings', () => {
  let el: GnSettingsDialog

  beforeEach(async () => {
    await setAppLocale('en')
    settingsStore.getState().setShowHashColumn(false)
    settingsStore.getState().setShowAuthorColumn(false)
    settingsStore.getState().setShowDateColumn(false)
    settingsStore.getState().setShowMinimap(true)
    el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
    await el.updateComplete
  })

  afterEach(async () => {
    settingsStore.getState().setShowHashColumn(false)
    settingsStore.getState().setShowAuthorColumn(false)
    settingsStore.getState().setShowDateColumn(false)
    settingsStore.getState().setShowMinimap(true)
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
})
