/**
 * Dialog Service
 * Wrapper around Tauri dialog plugin for file/folder selection
 */

import { open, save } from '@tauri-apps/plugin-dialog'
import { settingsStore } from '../stores/settings.store.ts'
import { loggers } from '../utils/logger.ts'
import { hasUncommittedChanges } from './git/branches-tags.ts'

const log = loggers.dialog

/**
 * Check if running inside Tauri
 */
function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export interface OpenDialogOptions {
  title?: string
  defaultPath?: string
  directory?: boolean
  multiple?: boolean
  filters?: { name: string; extensions: string[] }[]
}

export interface SaveDialogOptions {
  title?: string
  defaultPath?: string
  filters?: { name: string; extensions: string[] }[]
}

/**
 * Open a file or folder picker dialog
 */
export async function openDialog(options: OpenDialogOptions = {}): Promise<string | string[] | null> {
  if (!isTauri()) {
    console.warn('Dialog API is only available in Tauri. Run with: npm run tauri:dev')
    alert('Dialog API is only available when running in Tauri.\n\nRun with: npm run tauri:dev')
    return null
  }

  log.debug('Opening dialog with options:', options)
  try {
    const result = await open({
      title: options.title,
      defaultPath: options.defaultPath,
      directory: options.directory ?? false,
      multiple: options.multiple ?? false,
      filters: options.filters,
    })
    log.debug('Dialog result:', result)
    return result
  } catch (error) {
    log.error('Dialog error:', error)
    throw error
  }
}

/**
 * Open a folder picker dialog specifically for repositories
 */
export async function openRepositoryDialog(): Promise<string[]> {
  return openRepositoriesDialog('Open Repository')
}

/**
 * Open a folder picker for adding repositories to a workspace.
 */
export async function openRepositoriesDialog(title = 'Select Repositories'): Promise<string[]> {
  const result = await openDialog({
    title,
    directory: true,
    multiple: true,
  })

  if (Array.isArray(result)) return result
  return result ? [result] : []
}

/**
 * Open a folder picker dialog for clone destination
 */
export async function openCloneDestinationDialog(defaultPath?: string): Promise<string | null> {
  const result = await openDialog({
    title: 'Select Clone Destination',
    directory: true,
    multiple: false,
    defaultPath,
  })

  if (Array.isArray(result)) {
    return result[0] ?? null
  }
  return result
}

/**
 * Open a save dialog
 */
export async function saveDialog(options: SaveDialogOptions = {}): Promise<string | null> {
  try {
    const result = await save({
      title: options.title,
      defaultPath: options.defaultPath,
      filters: options.filters,
    })
    return result
  } catch (error) {
    log.error('Save dialog error:', error)
    return null
  }
}

async function openConfirmDialog(options: import('../components/dialogs/gn-confirm-dialog.ts').ConfirmDialogOptions): Promise<boolean> {
  // A rejection here means we could not ask — the lazy chunk failed to load, or
  // the element blew up constructing — so the only safe answer is "no". It also
  // matters for the callers: every destructive handler claims the shared
  // working-tree lock BEFORE this confirm (a claim taken after it does not
  // serialize a double-click), and most of them do that outside the try/finally
  // that releases it. A throw from here would unwind past the release and leave
  // the repo's lock held for the rest of the session, disabling every ref
  // control in every surface. Swallowing it in the one shared place beats
  // wrapping each call site — that is the hand-enumerated list that goes stale.
  try {
    // Lazy-import to avoid circular dependencies; side-effect import registers the element
    await import('../components/dialogs/gn-confirm-dialog.ts')

    type ConfirmDialog = import('../components/dialogs/gn-confirm-dialog.ts').GnConfirmDialog

    let dialog = document.querySelector<ConfirmDialog>('gn-confirm-dialog')
    if (!dialog) {
      dialog = document.createElement('gn-confirm-dialog') as ConfirmDialog
      document.body.appendChild(dialog)
      await dialog.updateComplete
    }

    return await dialog.open(options)
  } catch {
    return false
  }
}

/**
 * Show a message dialog
 */
export async function showMessage(title: string, messageText: string, kind: 'info' | 'warning' | 'error' = 'info'): Promise<void> {
  await openConfirmDialog({ mode: 'message', title, message: messageText, kind })
}

/**
 * Show a confirmation dialog with Yes/No
 */
export async function showConfirm(title: string, messageText: string, kind: 'info' | 'warning' | 'error' = 'info'): Promise<boolean> {
  return await openConfirmDialog({ mode: 'confirm', title, message: messageText, kind })
}

/**
 * Show an ask dialog with OK/Cancel
 */
export async function showAsk(title: string, messageText: string, kind: 'info' | 'warning' | 'error' = 'info'): Promise<boolean> {
  return await openConfirmDialog({ mode: 'ask', title, message: messageText, kind })
}

/**
 * Show a themed prompt dialog using the gn-prompt-dialog singleton.
 * Returns the entered string, or null if cancelled.
 */
export async function showPrompt(title: string, messageText: string, defaultValue?: string, placeholder?: string): Promise<string | null> {
  // A rejection here means we could not ask — the lazy chunk failed to load, or
  // the element blew up constructing — so the only safe answer is "no input",
  // the same as a cancel. It also matters for the callers: several claim the
  // shared working-tree lock BEFORE this prompt (a claim taken after it does
  // not serialize a double-click) and do so outside the try/finally that
  // releases. A throw would unwind past the release and hold that repo's lock
  // for the rest of the session, disabling every ref control in every surface.
  // Swallowed here, in the one shared place, rather than at each call site —
  // that is the hand-enumerated list that goes stale. showConfirm does the same.
  try {
    // Lazy-import to avoid circular dependencies; side-effect import registers the element
    await import('../components/dialogs/gn-prompt-dialog.ts')

    type PromptDialog = import('../components/dialogs/gn-prompt-dialog.ts').GnPromptDialog

    let dialog = document.querySelector<PromptDialog>('gn-prompt-dialog')
    if (!dialog) {
      dialog = document.createElement('gn-prompt-dialog') as PromptDialog
      document.body.appendChild(dialog)
      await dialog.updateComplete
    }

    return await dialog.open({ title, message: messageText, defaultValue, placeholder })
  } catch {
    return null
  }
}

/**
 * Show a themed decision dialog when checking out a branch with uncommitted changes.
 * Returns the chosen action and remember flag, or null if cancelled or unavailable.
 */
export async function showCheckoutDirtyDialog(targetBranch: string): Promise<import('../components/dialogs/gn-checkout-dirty-dialog.ts').CheckoutDirtyDialogResult | null> {
  try {
    // Lazy-import to avoid circular dependencies; side-effect import registers the element
    await import('../components/dialogs/gn-checkout-dirty-dialog.ts')

    type CheckoutDirtyDialog = import('../components/dialogs/gn-checkout-dirty-dialog.ts').GnCheckoutDirtyDialog

    let dialog = document.querySelector<CheckoutDirtyDialog>('gn-checkout-dirty-dialog')
    if (!dialog) {
      dialog = document.createElement('gn-checkout-dirty-dialog') as CheckoutDirtyDialog
      document.body.appendChild(dialog)
      await dialog.updateComplete
    }

    return await dialog.open(targetBranch)
  } catch {
    return null
  }
}

/**
 * Show a themed merge / squash merge confirmation dialog with live in-memory preview.
 * Returns true if confirmed, false if cancelled or unavailable.
 */
export async function showMergeConfirm(options: import('../components/dialogs/gn-merge-confirm-dialog.ts').MergeConfirmOptions): Promise<boolean> {
  try {
    // Lazy-import to avoid circular dependencies; side-effect import registers the element
    await import('../components/dialogs/gn-merge-confirm-dialog.ts')

    type MergeConfirmDialog = import('../components/dialogs/gn-merge-confirm-dialog.ts').GnMergeConfirmDialog

    let dialog = document.querySelector<MergeConfirmDialog>('gn-merge-confirm-dialog')
    if (!dialog) {
      dialog = document.createElement('gn-merge-confirm-dialog') as MergeConfirmDialog
      document.body.appendChild(dialog)
      await dialog.updateComplete
    }

    return await dialog.open(options)
  } catch {
    return false
  }
}

/**
 * Resolve auto-stash options for a manual branch checkout.
 * - 'bring': stash and re-apply changes on the target branch
 * - 'stash': stash changes and leave them in the stash list
 * - 'ask': check for uncommitted changes and prompt the user when dirty
 * Returns null when the user cancels the dialog.
 */
export async function resolveManualCheckoutOptions(repoPath: string, targetBranch: string): Promise<{ autoStash: boolean; reapplyStash: boolean } | null> {
  const mode = settingsStore.getState().checkoutDirtyMode
  if (mode === 'bring') {
    return { autoStash: true, reapplyStash: true }
  }
  if (mode === 'stash') {
    return { autoStash: true, reapplyStash: false }
  }

  const dirty = await hasUncommittedChanges(repoPath)
  if (!(dirty.success && dirty.data === true)) {
    return { autoStash: true, reapplyStash: true }
  }

  const decision = await showCheckoutDirtyDialog(targetBranch)
  if (!decision) {
    return null
  }

  if (decision.remember) {
    settingsStore.getState().setCheckoutDirtyMode(decision.action)
  }

  return { autoStash: true, reapplyStash: decision.action === 'bring' }
}
