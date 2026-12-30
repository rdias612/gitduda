import { waitUntil } from '@open-wc/testing'

type DialogTagName = 'gn-confirm-dialog' | 'gn-merge-confirm-dialog'

interface DialogOpenOptions {
  mode?: string
  kind?: string
  title?: string
  message?: string
  okLabel?: string
  cancelLabel?: string
  repoPath?: string
  sourceRef?: string
  targetLabel?: string
  intoRef?: string
  requiresCheckout?: boolean
  squash?: boolean
}

type DialogElement = HTMLElement & {
  open(options: DialogOpenOptions): Promise<boolean>
  updateComplete?: Promise<unknown>
}

export interface CapturedDialogCall {
  tag: DialogTagName
  mode?: string
  kind?: string
  title?: string
  message?: string
  okLabel?: string
  cancelLabel?: string
  repoPath?: string
  sourceRef?: string
  targetLabel?: string
  intoRef?: string
  requiresCheckout?: boolean
  squash?: boolean
}

export interface AutoConfirmDialogsOptions {
  confirm?: boolean
  hold?: boolean
  respond?: (call: CapturedDialogCall) => boolean | Promise<boolean>
}

export interface AutoConfirmDialogsController {
  calls: CapturedDialogCall[]
  readonly pendingCount: number
  release: (confirmed?: boolean) => void
  releaseAll: (confirmed?: boolean) => void
  dispose: () => void
}

interface PendingGate {
  resolve: (confirmed?: boolean) => void
}

const CONFIRM_SELECTOR = '.btn-confirm'
const CANCEL_SELECTOR = '.btn-cancel'
const DEFAULT_WAIT_TIMEOUT_MS = 3000

function getOpenModal(tag: DialogTagName): Element | null {
  return document.querySelector(tag)?.shadowRoot?.querySelector('gn-modal[open]') ?? null
}

function getHostOpenModal(host: Element): Element | null {
  return host.shadowRoot?.querySelector('gn-modal[open]') ?? null
}

function clickDialogButton(modal: Element, confirmed: boolean, mode?: string): void {
  const preferred = confirmed ? CONFIRM_SELECTOR : CANCEL_SELECTOR
  const button =
    modal.querySelector<HTMLButtonElement>(preferred) ??
    (mode === 'message' ? modal.querySelector<HTMLButtonElement>(CONFIRM_SELECTOR) : null)
  if (!button) {
    throw new Error(`Dialog button "${preferred}" not found in open modal`)
  }
  button.click()
}

export async function answerConfirmDialog(confirmed: boolean): Promise<string> {
  await waitUntil(() => getOpenModal('gn-confirm-dialog'), 'The confirm dialog should open')
  const modal = getOpenModal('gn-confirm-dialog')!
  const message = modal.querySelector('.message')?.textContent?.trim() ?? ''
  const hasCancel = Boolean(modal.querySelector(CANCEL_SELECTOR))
  clickDialogButton(modal, confirmed, hasCancel ? undefined : 'message')
  return message
}

export async function answerMergeConfirmDialog(confirmed: boolean): Promise<string> {
  await waitUntil(() => getOpenModal('gn-merge-confirm-dialog'), 'The merge confirm dialog should open')
  const modal = getOpenModal('gn-merge-confirm-dialog')!
  await waitUntil(() => !modal.querySelector('[aria-busy="true"]'), 'The merge preview should finish loading')
  const text = modal.textContent?.trim() ?? ''
  clickDialogButton(modal, confirmed)
  return text
}

async function waitForCondition(check: () => boolean, shouldAbort: () => boolean, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS): Promise<boolean> {
  const start = Date.now()
  while (!shouldAbort()) {
    if (check()) return true
    if (Date.now() - start >= timeoutMs) return false
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
  return false
}

function toCapturedCall(tag: DialogTagName, options: DialogOpenOptions): CapturedDialogCall {
  return {
    tag,
    mode: options.mode,
    kind: options.kind,
    title: options.title,
    message: options.message,
    okLabel: options.okLabel,
    cancelLabel: options.cancelLabel,
    repoPath: options.repoPath,
    sourceRef: options.sourceRef,
    targetLabel: options.targetLabel,
    intoRef: options.intoRef,
    requiresCheckout: options.requiresCheckout,
    squash: options.squash,
  }
}

export function installAutoConfirmDialogs(options: AutoConfirmDialogsOptions = {}): AutoConfirmDialogsController {
  const calls: CapturedDialogCall[] = []
  const pendingGates: PendingGate[] = []
  const restores: Array<() => void> = []
  let disposed = false

  const releaseGate = (gate: PendingGate, confirmed?: boolean): void => {
    const idx = pendingGates.indexOf(gate)
    if (idx !== -1) pendingGates.splice(idx, 1)
    gate.resolve(confirmed)
  }

  const patchElement = (tag: DialogTagName, ctor: CustomElementConstructor): void => {
    const proto = ctor.prototype as DialogElement
    const originalOpen = proto.open
    if (typeof originalOpen !== 'function') return

    const wrappedOpen = function (this: DialogElement, dialogOptions: DialogOpenOptions): Promise<boolean> {
      const entry = toCapturedCall(tag, dialogOptions)
      calls.push(entry)

      const promise = originalOpen.call(this, dialogOptions)
      let settled = false
      void promise.finally(() => {
        settled = true
      })

      const shouldAbort = () => disposed || settled || !this.isConnected

      void (async () => {
        if (this.updateComplete) {
          await this.updateComplete
        }
        const opened = await waitForCondition(() => Boolean(getHostOpenModal(this)), shouldAbort)
        if (!opened || shouldAbort()) return

        if (tag === 'gn-merge-confirm-dialog') {
          const ready = await waitForCondition(() => {
            const modal = getHostOpenModal(this)
            return Boolean(modal && !modal.querySelector('[aria-busy="true"]'))
          }, shouldAbort)
          if (!ready || shouldAbort()) return
        }

        let gateOverride: boolean | undefined
        if (options.hold) {
          gateOverride = await new Promise<boolean | undefined>(resolve => {
            pendingGates.push({ resolve })
          })
          if (shouldAbort()) return
        }

        const confirmed =
          gateOverride !== undefined
            ? gateOverride
            : options.respond
              ? await options.respond(entry)
              : (options.confirm ?? true)
        if (shouldAbort()) return

        const modal = getHostOpenModal(this)
        if (!modal) return
        clickDialogButton(modal, confirmed, dialogOptions.mode)
      })()

      return promise
    }

    proto.open = wrappedOpen
    restores.push(() => {
      if (proto.open === wrappedOpen) {
        proto.open = originalOpen
      }
    })
  }

  for (const tag of ['gn-confirm-dialog', 'gn-merge-confirm-dialog'] as const) {
    const existing = customElements.get(tag)
    if (existing) {
      patchElement(tag, existing)
    } else {
      void customElements.whenDefined(tag).then(ctor => {
        if (!disposed) {
          patchElement(tag, ctor)
        }
      })
    }
  }

  return {
    calls,
    get pendingCount(): number {
      return pendingGates.length
    },
    release(confirmed?: boolean): void {
      const gate = pendingGates[0]
      if (gate) releaseGate(gate, confirmed)
    },
    releaseAll(confirmed?: boolean): void {
      for (const gate of [...pendingGates]) {
        releaseGate(gate, confirmed)
      }
    },
    dispose(): void {
      disposed = true
      for (const gate of [...pendingGates]) {
        releaseGate(gate)
      }
      for (const restore of restores.splice(0)) {
        restore()
      }
    },
  }
}
