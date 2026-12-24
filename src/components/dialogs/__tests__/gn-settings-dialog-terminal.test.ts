/**
 * Settings Dialog — Terminal Shell selector tests (Behavior section)
 *
 * The "Terminal Shell" setting is Windows-only. These tests pin
 * `navigator.userAgent` explicitly so both Windows and non-Windows branches
 * are exercised regardless of the host OS running the test suite.
 */

import { expect, fixture, html } from '@open-wc/testing'
// Import AFTER setting up the mock
import '../gn-settings-dialog.ts'
import { settingsStore } from '../../../stores/settings.store.ts'
import type { GnSettingsDialog } from '../gn-settings-dialog.ts'

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let nextId = 1

const mockInvoke: MockInvoke = async (command: string) => {
  if (command === 'plugin:notification|is_permission_granted') return false
  // The dialog listens for model-download events on connect and unlistens on
  // disconnect; answer both so the event plugin does not throw outside a test.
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

// `unlisten()` pokes the event plugin's own internals before the IPC call.
;(globalThis as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
  unregisterListener: () => {},
}

const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
const MACOS_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'

async function withUserAgent(ua: string, fn: () => Promise<void>): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(navigator, 'userAgent')
  Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true })
  try {
    await fn()
  } finally {
    if (original) Object.defineProperty(navigator, 'userAgent', original)
    else delete (navigator as unknown as Record<string, unknown>).userAgent
  }
}

describe('gn-settings-dialog Terminal Shell selector', () => {
  beforeEach(() => {
    settingsStore.getState().setTerminalShell('powershell')
  })

  afterEach(() => {
    settingsStore.getState().setTerminalShell('powershell')
  })

  it('offers PowerShell, Command Prompt and WSL on Windows', async () => {
    await withUserAgent(WINDOWS_UA, async () => {
      const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
      await el.updateComplete

      const select = el.shadowRoot!.querySelector<HTMLSelectElement>('#terminal-shell-select')
      expect(select, 'the Terminal Shell select exists on Windows').to.not.be.null
      const values = Array.from(select!.options).map(o => o.value)
      expect(values).to.deep.equal(['powershell', 'cmd', 'wsl'])
    })
  })

  it('is not rendered outside Windows', async () => {
    for (const ua of [MACOS_UA, LINUX_UA]) {
      await withUserAgent(ua, async () => {
        const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
        await el.updateComplete

        const select = el.shadowRoot!.querySelector<HTMLSelectElement>('#terminal-shell-select')
        expect(select, `selector must be absent for UA: ${ua}`).to.be.null
      })
    }
  })

  it('shows the persisted shell and stores a new choice', async () => {
    settingsStore.getState().setTerminalShell('wsl')

    await withUserAgent(WINDOWS_UA, async () => {
      const el = await fixture<GnSettingsDialog>(html`<gn-settings-dialog></gn-settings-dialog>`)
      await el.updateComplete

      const select = el.shadowRoot!.querySelector<HTMLSelectElement>('#terminal-shell-select')
      expect(select).to.not.be.null
      expect(select!.value).to.equal('wsl')

      let eventFired = false
      window.addEventListener(
        'settings-changed',
        () => {
          eventFired = true
        },
        { once: true },
      )

      select!.value = 'cmd'
      select!.dispatchEvent(new Event('change'))
      await el.updateComplete

      expect(settingsStore.getState().terminalShell).to.equal('cmd')
      expect(eventFired).to.be.true
    })
  })
})
