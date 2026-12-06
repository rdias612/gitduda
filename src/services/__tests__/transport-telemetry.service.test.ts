import { expect } from '@open-wc/testing'
import type { RemoteTransportUsedEvent } from '../git/security-credentials.ts'
import {
  clearTransportTelemetry,
  formatFallbackReason,
  getLatestTransportEvent,
  getRepoTransportEvents,
  recordTransportEvent,
  subscribeTransportTelemetry,
} from '../transport-telemetry.service.ts'

function makeEvent(overrides: Partial<RemoteTransportUsedEvent> = {}): RemoteTransportUsedEvent {
  return {
    repoPath: 'C:\\Users\\Dev\\Repos\\Sample',
    remoteName: 'origin',
    operation: 'fetch',
    effectiveTransport: 'ssh',
    fallbackOccurred: false,
    fallbackReason: null,
    decisionReason: 'sshConfigIdentityFile',
    timestampMs: 1_700_000_000_000,
    ...overrides,
  }
}

describe('transport-telemetry.service', () => {
  beforeEach(() => {
    clearTransportTelemetry()
  })

  afterEach(() => {
    clearTransportTelemetry()
  })

  it('normalizes Windows and POSIX repo paths consistently', () => {
    const first = makeEvent({ repoPath: 'C:\\Users\\Dev\\Repos\\App\\', timestampMs: 100 })
    const second = makeEvent({ repoPath: 'c:/users/dev/repos/app', operation: 'push', timestampMs: 200 })

    recordTransportEvent(first)
    recordTransportEvent(second)

    const events = getRepoTransportEvents('C:/Users/Dev/Repos/App/')
    expect(events).to.have.lengthOf(2)
    expect(events[0].operation).to.equal('push')
    expect(events[1].operation).to.equal('fetch')
  })

  it('keeps at most 10 most recent events per repository while isolating repositories', () => {
    for (let i = 1; i <= 12; i++) {
      recordTransportEvent(
        makeEvent({
          repoPath: '/repos/alpha',
          timestampMs: i * 1000,
        }),
      )
    }
    recordTransportEvent(makeEvent({ repoPath: '/repos/beta', timestampMs: 99_999 }))

    const alphaEvents = getRepoTransportEvents('/repos/alpha/')
    expect(alphaEvents).to.have.lengthOf(10)
    expect(alphaEvents[0].timestampMs).to.equal(12_000)
    expect(alphaEvents[9].timestampMs).to.equal(3_000)

    const betaEvents = getRepoTransportEvents('/repos/beta')
    expect(betaEvents).to.have.lengthOf(1)
    expect(betaEvents[0].timestampMs).to.equal(99_999)
  })

  it('filters getLatestTransportEvent by optional remoteName', () => {
    recordTransportEvent(makeEvent({ remoteName: 'origin', timestampMs: 100 }))
    recordTransportEvent(makeEvent({ remoteName: 'upstream', effectiveTransport: 'https', fallbackOccurred: true, fallbackReason: 'publickey_denied', timestampMs: 200 }))
    recordTransportEvent(makeEvent({ remoteName: 'origin', operation: 'pull', timestampMs: 300 }))

    expect(getLatestTransportEvent('C:\\Users\\Dev\\Repos\\Sample')?.timestampMs).to.equal(300)
    expect(getLatestTransportEvent('C:\\Users\\Dev\\Repos\\Sample', 'upstream')?.timestampMs).to.equal(200)
    expect(getLatestTransportEvent('C:\\Users\\Dev\\Repos\\Sample', 'nonexistent')).to.be.null
    expect(getLatestTransportEvent('/repos/unknown')).to.be.null
  })

  it('notifies subscribers on updates and stops after unsubscribe', () => {
    let calls = 0
    const unsubscribe = subscribeTransportTelemetry(() => {
      calls++
    })

    recordTransportEvent(makeEvent({ timestampMs: 1 }))
    expect(calls).to.equal(1)

    clearTransportTelemetry('c:/users/dev/repos/sample')
    expect(calls).to.equal(2)

    unsubscribe()
    recordTransportEvent(makeEvent({ timestampMs: 2 }))
    expect(calls).to.equal(2)
  })

  it('formats fallback reasons cleanly', () => {
    expect(formatFallbackReason('publickey_denied')).to.equal('SSH key rejected (publickey)')
    expect(formatFallbackReason('no_ssh_credentials')).to.equal('no SSH credentials found')
    expect(formatFallbackReason('explicit_https_profile_policy')).to.equal('Profile HTTPS policy')
    expect(formatFallbackReason(null)).to.equal('automatic fallback')
    expect(formatFallbackReason('custom_reason')).to.equal('custom reason')
  })
})
