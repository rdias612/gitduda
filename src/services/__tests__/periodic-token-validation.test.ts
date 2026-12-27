import { expect } from '@open-wc/testing'
import { unifiedProfileStore } from '../../stores/unified-profile.store.ts'
import type { IntegrationAccount } from '../../types/unified-profile.types.ts'
import { refreshAccountCachedUser, startPeriodicTokenValidation, stopPeriodicTokenValidation } from '../unified-profile.service.ts'

const invoked: Array<{ command: string; args?: unknown }> = []
;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => {
    invoked.push({ command, args })
    if (command === 'get_keyring_token') return Promise.resolve('tok-123')
    if (command === 'check_github_connection_with_token') {
      return Promise.resolve({
        connected: true,
        user: { login: 'octocat', name: 'Octo Cat', avatarUrl: 'https://a.test/1.png', email: 'octo@test.dev' },
      })
    }
    return Promise.resolve(null)
  },
  transformCallback: () => 0,
}

describe('periodic token validation & cached user dedup', () => {
  afterEach(() => {
    stopPeriodicTokenValidation()
    invoked.length = 0
    unifiedProfileStore.getState().reset()
  })

  it('skips updateGlobalAccountCachedUser when cachedUser is unchanged', async () => {
    const account: IntegrationAccount = {
      id: 'acc-1',
      name: 'GitHub',
      integrationType: 'github',
      config: { type: 'github' },
      color: null,
      cachedUser: {
        username: 'octocat',
        displayName: 'Octo Cat',
        avatarUrl: 'https://a.test/1.png',
        email: 'octo@test.dev',
      },
      urlPatterns: [],
      isDefault: true,
    }
    unifiedProfileStore.setState({ accounts: [account] })

    await refreshAccountCachedUser(account)
    expect(invoked.some(c => c.command === 'update_global_account_cached_user')).to.be.false
  })

  it('does not schedule setInterval while document.hidden is true and resumes on visibilitychange', () => {
    const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden')
    const origSetInterval = window.setInterval
    const origClearInterval = window.clearInterval
    let setCalls = 0
    let clearCalls = 0
    window.setInterval = ((...args: Parameters<typeof setInterval>) => {
      setCalls++
      return origSetInterval(...args)
    }) as typeof setInterval
    window.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      clearCalls++
      return origClearInterval(id)
    }) as typeof clearInterval

    try {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
      startPeriodicTokenValidation()
      expect(setCalls).to.equal(0)

      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
      document.dispatchEvent(new Event('visibilitychange'))
      expect(setCalls).to.equal(1)

      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
      document.dispatchEvent(new Event('visibilitychange'))
      expect(clearCalls).to.equal(1)
    } finally {
      stopPeriodicTokenValidation()
      window.setInterval = origSetInterval
      window.clearInterval = origClearInterval
      if (origHidden) {
        Object.defineProperty(document, 'hidden', origHidden)
      } else {
        delete (document as unknown as Record<string, unknown>).hidden
      }
    }
  })
})
