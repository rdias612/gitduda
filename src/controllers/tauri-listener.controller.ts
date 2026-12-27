import type { UnlistenFn } from '@tauri-apps/api/event'
import type { ReactiveController, ReactiveControllerHost } from 'lit'
import { listenToEvent, safeUnlisten } from '../services/tauri-api.ts'

export interface TauriListenerOptions {
  /** Unique key for deduplication (defaults to the event name). */
  key?: string
  /** Skip registration when the Tauri event plugin bridge is absent (e.g. unit tests). */
  requireTauriBridge?: boolean
}

/**
 * Lit ReactiveController that manages Tauri event listeners with:
 * - Automatic teardown via `safeUnlisten` on `hostDisconnected`
 * - In-flight promise deduplication per key
 * - Generation guarding so listeners that resolve after disconnect or clear
 *   are immediately unlistened instead of leaking.
 */
export class TauriListenerController implements ReactiveController {
  private readonly host: ReactiveControllerHost
  private connected = false
  private gen = 0
  private readonly keyGen = new Map<string, number>()
  private readonly unlisteners = new Map<string, UnlistenFn>()
  private readonly inFlight = new Map<string, Promise<boolean>>()

  constructor(host: ReactiveControllerHost) {
    this.host = host
    if (typeof HTMLElement !== 'undefined' && host instanceof HTMLElement) {
      this.connected = host.isConnected
    }
    host.addController(this)
  }

  hostConnected(): void {
    this.connected = true
  }

  hostDisconnected(): void {
    this.connected = false
    this.clear()
  }

  private isHostConnected(): boolean {
    if (!this.connected) return false
    if (typeof HTMLElement !== 'undefined' && this.host instanceof HTMLElement) {
      return this.host.isConnected
    }
    return true
  }

  /** Whether a listener is currently attached for `key`. */
  has(key: string): boolean {
    return this.unlisteners.has(key)
  }

  /** Number of currently attached listeners. */
  get size(): number {
    return this.unlisteners.size
  }

  /**
   * Subscribe to a Tauri event by name. Deduplicates concurrent calls for the
   * same key and automatically unlistens if the host disconnects before the
   * subscription resolves.
   */
  listen<T>(event: string, handler: (payload: T) => void, options?: TauriListenerOptions): Promise<boolean> {
    const key = options?.key ?? event
    const myGen = this.gen
    const myKeyGen = this.keyGen.get(key) ?? 0
    return this.register(
      key,
      () =>
        listenToEvent<T>(event, payload => {
          if (!this.isHostConnected() || myGen !== this.gen || myKeyGen !== (this.keyGen.get(key) ?? 0)) {
            return
          }
          handler(payload)
        }),
      options,
    )
  }

  /**
   * Register a custom async subscription (e.g. a service wrapper returning an
   * `UnlistenFn`) under `key` with the same deduplication and lifecycle safety.
   */
  register(key: string, subscribe: () => Promise<UnlistenFn>, options?: Pick<TauriListenerOptions, 'requireTauriBridge'>): Promise<boolean> {
    if (this.unlisteners.has(key)) return Promise.resolve(true)
    const pending = this.inFlight.get(key)
    if (pending) return pending
    if (!this.isHostConnected()) return Promise.resolve(false)
    if (options?.requireTauriBridge && !(globalThis as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__) {
      return Promise.resolve(false)
    }

    const myGen = this.gen
    const myKeyGen = this.keyGen.get(key) ?? 0

    const promise = subscribe()
      .then(unlisten => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key)
        }
        if (!this.isHostConnected() || myGen !== this.gen || myKeyGen !== (this.keyGen.get(key) ?? 0)) {
          safeUnlisten(unlisten)
          return false
        }
        this.unlisteners.set(key, unlisten)
        return true
      })
      .catch(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key)
        }
        return false
      })

    this.inFlight.set(key, promise)
    return promise
  }

  /** Unlisten a single key and cancel any in-flight registration for it. */
  unlisten(key: string): void {
    this.keyGen.set(key, (this.keyGen.get(key) ?? 0) + 1)
    this.inFlight.delete(key)
    const fn = this.unlisteners.get(key)
    if (fn) {
      this.unlisteners.delete(key)
      safeUnlisten(fn)
    }
  }

  /** Unlisten all active listeners and invalidate all in-flight registrations. */
  clear(): void {
    this.gen++
    this.inFlight.clear()
    for (const fn of this.unlisteners.values()) {
      safeUnlisten(fn)
    }
    this.unlisteners.clear()
  }
}
