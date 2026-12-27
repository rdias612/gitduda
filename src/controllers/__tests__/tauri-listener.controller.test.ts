import { expect } from '@open-wc/testing'
import type { ReactiveController, ReactiveControllerHost } from 'lit'
import { TauriListenerController } from '../tauri-listener.controller.ts'

class FakeHost implements ReactiveControllerHost {
  controllers: ReactiveController[] = []

  addController(controller: ReactiveController): void {
    this.controllers.push(controller)
  }

  removeController(controller: ReactiveController): void {
    this.controllers = this.controllers.filter(c => c !== controller)
  }

  requestUpdate(): void {}

  get updateComplete(): Promise<boolean> {
    return Promise.resolve(true)
  }

  connect(): void {
    for (const c of this.controllers) c.hostConnected?.()
  }

  disconnect(): void {
    for (const c of this.controllers) c.hostDisconnected?.()
  }
}

describe('TauriListenerController', () => {
  it('immediately unlistens when host disconnects before registration resolves', async () => {
    const host = new FakeHost()
    const ctrl = new TauriListenerController(host)
    host.connect()

    let resolveSubscribe!: (fn: () => void) => void
    let unlistenCalls = 0

    const pending = ctrl.register(
      'test-event',
      () =>
        new Promise<() => void>(resolve => {
          resolveSubscribe = resolve
        }),
    )

    host.disconnect()
    resolveSubscribe(() => {
      unlistenCalls++
    })

    const attached = await pending
    expect(attached).to.be.false
    expect(unlistenCalls).to.equal(1)
    expect(ctrl.has('test-event')).to.be.false
    expect(ctrl.size).to.equal(0)
  })

  it('deduplicates concurrent registrations for the same key', async () => {
    const host = new FakeHost()
    const ctrl = new TauriListenerController(host)
    host.connect()

    let subscribeCalls = 0
    let unlistenCalls = 0
    let resolveSubscribe!: (fn: () => void) => void

    const subscribe = () => {
      subscribeCalls++
      return new Promise<() => void>(resolve => {
        resolveSubscribe = resolve
      })
    }

    const p1 = ctrl.register('dup-key', subscribe)
    const p2 = ctrl.register('dup-key', subscribe)
    expect(subscribeCalls).to.equal(1)

    resolveSubscribe(() => {
      unlistenCalls++
    })

    expect(await p1).to.be.true
    expect(await p2).to.be.true
    expect(ctrl.has('dup-key')).to.be.true
    expect(ctrl.size).to.equal(1)

    // Subsequent call after attached is also a no-op
    expect(await ctrl.register('dup-key', subscribe)).to.be.true
    expect(subscribeCalls).to.equal(1)

    host.disconnect()
    expect(unlistenCalls).to.equal(1)
    expect(ctrl.size).to.equal(0)
  })

  it('invalidates in-flight registration when unlisten(key) or clear() is called', async () => {
    const host = new FakeHost()
    const ctrl = new TauriListenerController(host)
    host.connect()

    let resolveFirst!: (fn: () => void) => void
    let firstUnlistened = 0
    let secondUnlistened = 0

    const first = ctrl.register(
      'k',
      () =>
        new Promise<() => void>(resolve => {
          resolveFirst = resolve
        }),
    )

    ctrl.unlisten('k')

    const second = ctrl.register('k', async () => () => {
      secondUnlistened++
    })

    resolveFirst(() => {
      firstUnlistened++
    })

    expect(await first).to.be.false
    expect(await second).to.be.true
    expect(firstUnlistened).to.equal(1)
    expect(secondUnlistened).to.equal(0)
    expect(ctrl.has('k')).to.be.true

    ctrl.clear()
    expect(secondUnlistened).to.equal(1)
    expect(ctrl.size).to.equal(0)
  })
})
