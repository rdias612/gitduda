import type { Page } from '@playwright/test'

/**
 * Shared test helpers for E2E tests.
 * Eliminates repetitive boilerplate for command capture, event waiting, and dialog navigation.
 */

export interface CapturedDialog {
  tag: string
  title: string
  message: string
  kind?: string
}

type DialogAutoWindow = Window & {
  __GN_DIALOG_AUTO_INSTALLED__?: boolean
  __AUTO_DIALOG_RESPONSE__?: boolean
  __CAPTURED_DIALOGS__?: CapturedDialog[]
}

/**
 * Self-contained browser routine serialized via both page.evaluate() and
 * page.addInitScript(). Must not reference any outer module bindings.
 */
function installDialogAutoResponder(confirmed: boolean): void {
  const win = window as DialogAutoWindow
  win.__AUTO_DIALOG_RESPONSE__ = confirmed
  if (!Array.isArray(win.__CAPTURED_DIALOGS__)) {
    win.__CAPTURED_DIALOGS__ = []
  }

  if (win.__GN_DIALOG_AUTO_INSTALLED__) return
  win.__GN_DIALOG_AUTO_INSTALLED__ = true

  const DIALOG_TAGS = new Set(['gn-confirm-dialog', 'gn-merge-confirm-dialog'])
  const observedModals = new WeakSet<Element>()
  const handledModals = new WeakSet<Element>()
  const waitingHosts = new WeakSet<Element>()
  const openGenerations = new WeakMap<Element, number>()

  const getNextGeneration = (modal: Element): number => {
    const next = (openGenerations.get(modal) ?? 0) + 1
    openGenerations.set(modal, next)
    return next
  }

  const waitForReadyToInteract = async (host: Element, modal: Element, generation: number): Promise<boolean> => {
    const litHost = host as Element & { updateComplete?: Promise<unknown> }
    const litModal = modal as Element & { updateComplete?: Promise<unknown> }

    if (litHost.updateComplete) {
      await litHost.updateComplete
    }
    if (litModal.updateComplete) {
      await litModal.updateComplete
    }
    if (!modal.hasAttribute('open') || openGenerations.get(modal) !== generation) {
      return false
    }

    if (host.tagName.toLowerCase() === 'gn-merge-confirm-dialog' && modal.querySelector('[aria-busy="true"]')) {
      const previewSettled = await new Promise<boolean>(resolve => {
        let observer: MutationObserver | null = null
        const check = (): boolean => {
          if (!modal.hasAttribute('open') || openGenerations.get(modal) !== generation) {
            observer?.disconnect()
            resolve(false)
            return true
          }
          if (!modal.querySelector('[aria-busy="true"]')) {
            observer?.disconnect()
            resolve(true)
            return true
          }
          return false
        }

        observer = new MutationObserver(() => {
          check()
        })
        observer.observe(modal, {
          attributes: true,
          attributeFilter: ['open', 'aria-busy'],
          childList: true,
          subtree: true,
        })
        check()
      })

      if (!previewSettled) return false
      if (litHost.updateComplete) {
        await litHost.updateComplete
      }
      if (litModal.updateComplete) {
        await litModal.updateComplete
      }
      if (!modal.hasAttribute('open') || openGenerations.get(modal) !== generation) {
        return false
      }
    }

    return true
  }

  const handleModalState = (host: Element, modal: Element): void => {
    if (!modal.hasAttribute('open')) {
      getNextGeneration(modal)
      handledModals.delete(modal)
      return
    }
    if (handledModals.has(modal)) return

    const generation = getNextGeneration(modal)
    void waitForReadyToInteract(host, modal, generation).then(ready => {
      if (!ready) return
      if (!modal.hasAttribute('open') || openGenerations.get(modal) !== generation || handledModals.has(modal)) {
        return
      }

      handledModals.add(modal)

      const tag = host.tagName.toLowerCase()
      const title = modal.shadowRoot?.querySelector('#modal-title')?.textContent?.trim() ?? ''
      const message = (tag === 'gn-confirm-dialog' ? modal.querySelector('.message') : modal)?.textContent?.trim() ?? ''

      const entry: CapturedDialog = { tag, title, message }
      if (tag === 'gn-confirm-dialog') {
        if (modal.querySelector('.icon-error')) entry.kind = 'error'
        else if (modal.querySelector('.icon-warning')) entry.kind = 'warning'
        else if (modal.querySelector('.icon-info')) entry.kind = 'info'
      }

      if (!Array.isArray(win.__CAPTURED_DIALOGS__)) {
        win.__CAPTURED_DIALOGS__ = []
      }
      win.__CAPTURED_DIALOGS__.push(entry)

      const cancelBtn = modal.querySelector<HTMLButtonElement>('.btn-cancel')
      const confirmBtn = modal.querySelector<HTMLButtonElement>('.btn-confirm')
      const shouldConfirm = win.__AUTO_DIALOG_RESPONSE__ !== false || !cancelBtn
      ;(shouldConfirm ? confirmBtn : cancelBtn)?.click()
    })
  }

  const observeModal = (host: Element, modal: Element): void => {
    if (observedModals.has(modal)) return
    observedModals.add(modal)

    const modalObserver = new MutationObserver(mutations => {
      if (modal.hasAttribute('open') && mutations.some(m => m.oldValue === null)) {
        handledModals.delete(modal)
      }
      handleModalState(host, modal)
    })
    modalObserver.observe(modal, { attributes: true, attributeFilter: ['open'], attributeOldValue: true })

    if (modal.hasAttribute('open')) {
      handleModalState(host, modal)
    }
  }

  const attachHost = (host: Element): void => {
    const existingModal = host.shadowRoot?.querySelector('gn-modal')
    if (existingModal) {
      observeModal(host, existingModal)
      return
    }
    if (waitingHosts.has(host)) return
    waitingHosts.add(host)

    const tryAttach = (): boolean => {
      const modal = host.shadowRoot?.querySelector('gn-modal')
      if (modal) {
        waitingHosts.delete(host)
        observeModal(host, modal)
        return true
      }
      return false
    }

    const litHost = host as Element & { updateComplete?: Promise<unknown> }
    if (litHost.updateComplete) {
      void litHost.updateComplete.then(() => {
        if (tryAttach()) return
        if (host.shadowRoot) {
          const shadowObserver = new MutationObserver(() => {
            if (tryAttach()) {
              shadowObserver.disconnect()
            }
          })
          shadowObserver.observe(host.shadowRoot, { childList: true, subtree: true })
        }
      })
      return
    }

    let attempts = 0
    const poll = (): void => {
      if (tryAttach() || !host.isConnected || attempts++ >= 60) {
        waitingHosts.delete(host)
        return
      }
      requestAnimationFrame(poll)
    }
    requestAnimationFrame(poll)
  }

  const startObservingBody = (): void => {
    for (const host of Array.from(document.body.querySelectorAll('gn-confirm-dialog, gn-merge-confirm-dialog'))) {
      attachHost(host)
    }
    const bodyObserver = new MutationObserver(mutations => {
      for (const mutation of mutations) {
        for (const node of Array.from(mutation.addedNodes)) {
          if (node instanceof Element && DIALOG_TAGS.has(node.tagName.toLowerCase())) {
            attachHost(node)
          }
        }
      }
    })
    bodyObserver.observe(document.body, { childList: true })
  }

  if (document.body) {
    startObservingBody()
  } else {
    document.addEventListener('DOMContentLoaded', startObservingBody, { once: true })
  }
}

/**
 * Start recording all Tauri invoke calls.
 * Must be called before the actions you want to capture.
 * Also resets captured in-app dialogs so getCapturedDialogs stays synced per test.
 */
export async function startCommandCapture(page: Page): Promise<void> {
  await page.evaluate(() => {
    const originalInvoke = (
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__.invoke

    ;(
      window as unknown as {
        __INVOKED_COMMANDS__: { command: string; args: unknown }[]
      }
    ).__INVOKED_COMMANDS__ = []
    ;(window as DialogAutoWindow).__CAPTURED_DIALOGS__ = []

    ;(
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__.invoke = async (command: string, args?: unknown) => {
      ;(window as unknown as { __INVOKED_COMMANDS__: { command: string; args: unknown }[] }).__INVOKED_COMMANDS__.push({ command, args })
      return originalInvoke(command, args)
    }
  })
}

/**
 * Get all captured commands since startCommandCapture was called.
 */
export async function getCapturedCommands(page: Page): Promise<Array<{ command: string; args?: unknown }>> {
  return page.evaluate(() => {
    return (window as unknown as { __INVOKED_COMMANDS__?: { command: string; args: unknown }[] }).__INVOKED_COMMANDS__ || []
  })
}

/**
 * Find captured commands by name.
 */
export async function findCommand(page: Page, commandName: string): Promise<Array<{ command: string; args?: unknown }>> {
  const commands = await getCapturedCommands(page)
  return commands.filter(c => c.command === commandName)
}

/**
 * Wait for a repository-changed event to fire during an action.
 * Returns true if the event was received within timeout, false otherwise.
 */
export async function waitForRepositoryChanged(page: Page, action: () => Promise<void>, timeout = 3000): Promise<boolean> {
  // Two signals mean "the app refreshed for this repo": `repository-changed`,
  // which sidebar components bubble to their host, and the `repository-refresh`
  // window event app-shell's own handleRefresh() dispatches. Operations driven
  // by an app-shell-owned dialog produce only the second. Accept either.
  const eventPromise = page.evaluate((ms: number) => {
    return new Promise<boolean>(resolve => {
      const done = (): void => {
        document.removeEventListener('repository-changed', done)
        window.removeEventListener('repository-refresh', done)
        resolve(true)
      }
      document.addEventListener('repository-changed', done, { once: true })
      window.addEventListener('repository-refresh', done, { once: true })
      setTimeout(() => resolve(false), ms)
    })
  }, timeout)

  await action()

  return eventPromise
}

/**
 * Override a specific Tauri command to throw an error.
 * Call this after setupOpenRepository to inject error behavior for specific commands.
 *
 * Pass `code` to reproduce a Rust error the frontend branches on: commands
 * that fail in the backend reject with `{ code, message }`, not an Error, and
 * a plain Error reaches the app as the generic COMMAND_ERROR code.
 */
export async function injectCommandError(page: Page, command: string, message: string, code?: string): Promise<void> {
  await page.evaluate(
    ({ cmd, msg, errCode }) => {
      const originalInvoke = (
        window as unknown as {
          __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
        }
      ).__TAURI_INTERNALS__.invoke

      ;(
        window as unknown as {
          __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
        }
      ).__TAURI_INTERNALS__.invoke = async (command: string, args?: unknown) => {
        if (command === cmd) {
          // Record the command for waitForCommand/findCommand if capture is active
          const captured = (window as unknown as { __INVOKED_COMMANDS__?: { command: string; args: unknown }[] }).__INVOKED_COMMANDS__
          if (captured) {
            captured.push({ command, args })
          }
          if (errCode) throw { code: errCode, message: msg }
          throw new Error(msg)
        }
        return originalInvoke(command, args)
      }
    },
    { cmd: command, msg: message, errCode: code },
  )
}

/**
 * Override multiple Tauri commands to return custom responses.
 * Useful for mocking specific commands within a test.
 */
export async function injectCommandMock(page: Page, overrides: Record<string, unknown>): Promise<void> {
  await page.evaluate(mocks => {
    const originalInvoke = (
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__.invoke

    ;(
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__.invoke = async (command: string, args?: unknown) => {
      if (command in mocks) {
        // Record the command for waitForCommand/findCommand if capture is active,
        // since we short-circuit and don't call originalInvoke which may have its own recording
        const captured = (window as unknown as { __INVOKED_COMMANDS__?: { command: string; args: unknown }[] }).__INVOKED_COMMANDS__
        if (captured) {
          captured.push({ command, args })
        }
        const val = mocks[command]
        if (val instanceof Error || (typeof val === 'object' && val !== null && '__error__' in val)) {
          throw new Error(typeof val === 'object' && val !== null && '__error__' in val ? (val as { __error__: string }).__error__ : (val as Error).message)
        }
        return val
      }
      return originalInvoke(command, args)
    }
  }, overrides)
}

/**
 * Make a command hang forever, so the caller stays in its "in flight" state
 * for the rest of the test. Use this to exercise mid-operation guards — the
 * affordances a component must refuse while a destructive command is running.
 */
export async function injectCommandHang(page: Page, command: string): Promise<void> {
  await page.evaluate(cmd => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (c: string, args?: unknown) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__
    const originalInvoke = internals.invoke

    internals.invoke = (c: string, args?: unknown) => {
      if (c === cmd) {
        const captured = (
          window as unknown as {
            __INVOKED_COMMANDS__?: { command: string; args: unknown }[]
          }
        ).__INVOKED_COMMANDS__
        if (captured) {
          captured.push({ command: c, args })
        }
        return new Promise<unknown>(() => {})
      }
      return originalInvoke(c, args)
    }
  }, command)
}

/**
 * Wait for a specific Tauri command to be invoked.
 * Useful when you need to wait for an async action to trigger a backend call.
 */
export async function waitForCommand(page: Page, commandName: string, timeout = 5000): Promise<void> {
  await page.waitForFunction(cmd => (window as unknown as { __INVOKED_COMMANDS__?: { command: string }[] }).__INVOKED_COMMANDS__?.some(c => c.command === cmd), commandName, { timeout })
}

/**
 * Auto-confirm all themed in-app dialogs (gn-confirm-dialog / gn-merge-confirm-dialog).
 * Executes immediately on the current document and registers via addInitScript for future reloads.
 */
export async function autoConfirmDialogs(page: Page): Promise<void> {
  await page.evaluate(installDialogAutoResponder, true)
  await page.addInitScript(installDialogAutoResponder, true)
}

/**
 * Auto-cancel all themed in-app dialogs (gn-confirm-dialog / gn-merge-confirm-dialog).
 * Message-mode dialogs without a cancel button still click their confirm button.
 * Executes immediately on the current document and registers via addInitScript for future reloads.
 */
export async function autoCancelDialogs(page: Page): Promise<void> {
  await page.evaluate(installDialogAutoResponder, false)
  await page.addInitScript(installDialogAutoResponder, false)
}

/**
 * Get all captured in-app dialogs recorded by autoConfirmDialogs / autoCancelDialogs.
 */
export async function getCapturedDialogs(page: Page): Promise<CapturedDialog[]> {
  return page.evaluate(() => {
    return (window as DialogAutoWindow).__CAPTURED_DIALOGS__ ?? []
  })
}

/**
 * Clear all captured in-app dialogs without affecting the auto-responder installation.
 */
export async function clearCapturedDialogs(page: Page): Promise<void> {
  await page.evaluate(() => {
    ;(window as DialogAutoWindow).__CAPTURED_DIALOGS__ = []
  })
}

/**
 * Wait for a captured in-app dialog matching the optional filter criteria.
 */
export async function waitForDialog(page: Page, options?: { tag?: string; title?: string; message?: string; timeout?: number }): Promise<CapturedDialog> {
  const { tag, title, message, timeout = 5000 } = options ?? {}
  const handle = await page.waitForFunction(
    ({ matchTag, matchTitle, matchMessage }) => {
      const dialogs = (window as DialogAutoWindow).__CAPTURED_DIALOGS__ ?? []
      return (
        dialogs.find(d => {
          if (matchTag && d.tag !== matchTag) return false
          if (matchTitle && !d.title.includes(matchTitle)) return false
          if (matchMessage && !d.message.includes(matchMessage)) return false
          return true
        }) ?? null
      )
    },
    { matchTag: tag, matchTitle: title, matchMessage: message },
    { timeout },
  )
  return (await handle.jsonValue()) as CapturedDialog
}

/**
 * Open a dialog via the command palette.
 */
export async function openViaCommandPalette(page: Page, commandName: string): Promise<void> {
  await page.keyboard.press('Meta+p')
  await page.locator('gn-command-palette[open]').waitFor({ state: 'visible' })
  await page.locator('gn-command-palette[open] .search-input').fill(commandName)
  await page.locator('gn-command-palette[open] .command').first().waitFor({ state: 'visible' })
  await page.keyboard.press('Enter')
}

/**
 * Start command capture with mock overrides combined.
 * Captures all commands AND overrides specific ones.
 *
 * A mocked `save_global_account` behaves like the real backend and persists:
 * accounts it returns are included in later `get_unified_profiles_config`
 * reloads (unless that command is mocked explicitly). Without this, a dialog
 * that saves an account and then reloads profiles sees the account vanish and
 * drops its selection, which never happens against the real backend.
 */
export async function startCommandCaptureWithMocks(page: Page, overrides: Record<string, unknown>): Promise<void> {
  await page.evaluate(mocks => {
    const originalInvoke = (
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__.invoke

    ;(
      window as unknown as {
        __INVOKED_COMMANDS__: { command: string; args: unknown }[]
      }
    ).__INVOKED_COMMANDS__ = []
    // Keep captured dialogs synced with command capture per test
    ;(window as DialogAutoWindow).__CAPTURED_DIALOGS__ = []

    const savedAccounts = new Map<string, Record<string, unknown>>()

    ;(
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__.invoke = async (command: string, args?: unknown) => {
      ;(window as unknown as { __INVOKED_COMMANDS__: { command: string; args: unknown }[] }).__INVOKED_COMMANDS__.push({ command, args })

      if (command === 'get_unified_profiles_config' && !(command in mocks) && savedAccounts.size > 0) {
        const config = (await originalInvoke(command, args)) as {
          accounts?: Record<string, unknown>[]
        } | null
        if (config && typeof config === 'object') {
          const accounts = (config.accounts ?? []).filter(a => !savedAccounts.has(a.id as string))
          return { ...config, accounts: [...accounts, ...savedAccounts.values()] }
        }
        return config
      }

      if (command in mocks) {
        const val = mocks[command]
        if (typeof val === 'object' && val !== null && '__error__' in val) {
          throw new Error((val as { __error__: string }).__error__)
        }
        if (command === 'save_global_account' && typeof val === 'object' && val !== null && typeof (val as { id?: unknown }).id === 'string') {
          const saved = val as Record<string, unknown>
          savedAccounts.set(saved.id as string, saved)
        }
        return val
      }
      return originalInvoke(command, args)
    }
  }, overrides)
}

/**
 * Deliver a backend Tauri event to every listener the app registered.
 *
 * Backend-driven flows (e.g. a model download that fails minutes after the
 * command returned) can only be exercised by emitting the event the Rust side
 * would emit. Requires the mock installed by `setupTauriMocks`.
 */
export async function emitBackendEvent(page: Page, event: string, payload: unknown): Promise<void> {
  await page.evaluate(
    ({ event: name, payload: data }) => {
      const emit = (
        window as unknown as {
          __EMIT_TAURI_EVENT__?: (event: string, payload: unknown) => void
        }
      ).__EMIT_TAURI_EVENT__
      if (!emit) throw new Error('Tauri event mock is not installed')
      emit(name, data)
    },
    { event, payload },
  )
}

/**
 * Open one of app-shell's dialogs/views through the dialog store.
 *
 * A few specs need a pane on screen that has no reachable UI affordance in a
 * mocked run (file history and blame are opened from a context menu that needs
 * a real commit selection). They used to set app-shell's `show*` properties
 * directly; those live in the dialog store now, so this goes through the store
 * the app itself uses. Prefer a real user gesture where one exists.
 */
export async function openAppDialog(page: Page, id: string, context?: Record<string, unknown>): Promise<void> {
  await page.evaluate(
    ({ id: dialogId, context: ctx }) => {
      const stores = (window as unknown as Record<string, unknown>).__GITDUDA_STORES__ as {
        dialogStore: {
          getState: () => { open: (id: string, context?: unknown) => void }
        }
      }
      if (!stores?.dialogStore) throw new Error('dialog store is not exposed')
      stores.dialogStore.getState().open(dialogId, ctx)
    },
    { id, context },
  )
}

/** Whether one of app-shell's dialogs/views is currently open. */
export async function isAppDialogOpen(page: Page, id: string): Promise<boolean> {
  return page.evaluate(dialogId => {
    const stores = (window as unknown as Record<string, unknown>).__GITDUDA_STORES__ as {
      dialogStore: { getState: () => { isOpen: (id: string) => boolean } }
    }
    if (!stores?.dialogStore) throw new Error('dialog store is not exposed')
    return stores.dialogStore.getState().isOpen(dialogId)
  }, id)
}
