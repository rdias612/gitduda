import { expect } from '@open-wc/testing'
import '../gn-commit-panel.ts'
import type { GnCommitPanel } from '../gn-commit-panel.ts'

let resolveTemplates: ((value: unknown) => void) | null = null
const invoked: string[] = []

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string) => {
    invoked.push(command)
    if (command === 'list_templates') {
      return new Promise(resolve => {
        resolveTemplates = resolve
      })
    }
    return Promise.resolve([])
  },
  transformCallback: () => 0,
}

describe('gn-commit-panel lifecycle', () => {
  beforeEach(() => {
    invoked.length = 0
    resolveTemplates = null
  })

  it('registers and tears down listeners synchronously when unmounted during async init', async () => {
    const el = document.createElement('gn-commit-panel') as GnCommitPanel
    document.body.appendChild(el)

    // Store subscriptions must be registered synchronously before any await settles.
    const internal = el as unknown as {
      unsubscribeStore?: () => void
      unsubscribeSettings?: () => void
    }
    expect(internal.unsubscribeStore).to.be.a('function')
    expect(internal.unsubscribeSettings).to.be.a('function')

    // Unmount while the first async IPC (list_templates) is still in flight.
    el.remove()
    expect(internal.unsubscribeStore).to.be.undefined
    expect(internal.unsubscribeSettings).to.be.undefined

    resolveTemplates?.([])
    await new Promise(resolve => setTimeout(resolve, 20))

    // Because the component disconnected, initializeData() must bail out and not
    // issue the remaining initialization IPCs or re-attach listeners.
    expect(invoked).to.not.include('get_conventional_types')
    expect(invoked).to.not.include('get_commit_rules')
    expect(internal.unsubscribeStore).to.be.undefined
    expect(internal.unsubscribeSettings).to.be.undefined
  })
})
