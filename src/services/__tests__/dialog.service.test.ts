import { expect } from '@open-wc/testing'
import { answerConfirmDialog, installAutoConfirmDialogs, type AutoConfirmDialogsController } from '../../test-utils/confirm-dialog.ts'
import { openCloneDestinationDialog, openDialog, openRepositoriesDialog, openRepositoryDialog, saveDialog, showAsk, showConfirm, showMessage, showPrompt } from '../dialog.service.ts'

// Track invocations of the Tauri dialog commands
const invokeLog: { command: string; args: unknown }[] = []
let invokeResult: unknown = null
let invokeShouldThrow = false

// Mock Tauri internals before importing dialog.service
if (!(globalThis as Record<string, unknown>).__TAURI_INTERNALS__) {
  ;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke: (command: string, args?: unknown): Promise<unknown> => {
      invokeLog.push({ command, args })
      if (invokeShouldThrow) return Promise.reject(new Error('mock error'))
      return Promise.resolve(invokeResult)
    },
    transformCallback: () => 0,
  }
}

// Must mark the window as Tauri to pass isTauri() check
;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__

describe('dialog.service', () => {
  let dialogs: AutoConfirmDialogsController | null = null

  beforeEach(() => {
    invokeLog.length = 0
    invokeResult = null
    invokeShouldThrow = false
  })

  afterEach(() => {
    dialogs?.dispose()
    dialogs = null
    document.querySelector('gn-confirm-dialog')?.remove()
    document.querySelector('gn-prompt-dialog')?.remove()
  })

  describe('showConfirm', () => {
    it('returns false when the confirm dialog cannot be created, rather than throwing', async () => {
      // Every destructive handler claims the shared working-tree lock BEFORE
      // this confirm — a claim taken after it does not serialize a double-click
      // — and most claim outside the try/finally that releases. A throw from
      // here would unwind past the release and leave the repo's lock held for
      // the rest of the session, disabling every ref control in every surface.
      // Not being able to ask also means the only safe answer is "no".
      const original = document.createElement.bind(document)
      ;(document as unknown as { createElement: unknown }).createElement = ((tag: string) => {
        if (tag === 'gn-confirm-dialog') throw new Error('chunk load failed')
        return original(tag)
      }) as typeof document.createElement

      try {
        const result = await showConfirm('Delete Branch', 'Are you sure?', 'warning')
        expect(result, 'an unaskable confirm must read as declined').to.equal(false)
      } finally {
        ;(document as unknown as { createElement: unknown }).createElement = original
      }
    })

    it('opens the real gn-confirm-dialog in confirm mode and returns the user choice', async () => {
      const pendingAccept = showConfirm('Confirm', 'Are you sure?')
      expect(await answerConfirmDialog(true)).to.equal('Are you sure?')
      expect(await pendingAccept).to.be.true
      expect(invokeLog.some(c => c.command === 'plugin:dialog|message')).to.be.false

      const pendingDecline = showConfirm('Delete', 'Remove file?', 'warning')
      expect(await answerConfirmDialog(false)).to.equal('Remove file?')
      expect(await pendingDecline).to.be.false
    })

    it('passes title, message, mode, and kind to gn-confirm-dialog', async () => {
      dialogs = installAutoConfirmDialogs({ confirm: true })
      expect(await showConfirm('Delete', 'Remove file?', 'warning')).to.be.true
      expect(dialogs.calls).to.have.lengthOf(1)
      expect(dialogs.calls[0]).to.include({
        tag: 'gn-confirm-dialog',
        mode: 'confirm',
        kind: 'warning',
        title: 'Delete',
        message: 'Remove file?',
      })
    })
  })

  describe('showPrompt', () => {
    it('returns null instead of rejecting when the prompt cannot be shown', async () => {
      // Several callers claim the shared working-tree lock BEFORE this prompt
      // and do so outside the try/finally that releases it, so a throw would
      // unwind past the release and hold that repo's lock for the session —
      // disabling every ref control in every surface. Being unable to ask is
      // the same as a cancel.
      const el = document.querySelector('gn-prompt-dialog')
      el?.remove()
      const original = document.createElement.bind(document)
      ;(document as unknown as { createElement: unknown }).createElement = ((tag: string) => {
        if (tag === 'gn-prompt-dialog') throw new Error('chunk load failed')
        return original(tag)
      }) as typeof document.createElement

      try {
        const result = await showPrompt('Rename Branch', 'New name:')
        expect(result, 'an unaskable prompt must read as cancelled').to.equal(null)
      } finally {
        ;(document as unknown as { createElement: unknown }).createElement = original
      }
    })
  })

  describe('openDialog', () => {
    it('should return null when dialog is cancelled', async () => {
      invokeResult = null
      const result = await openDialog()
      expect(result).to.be.null
    })

    it('should return a file path when selected', async () => {
      invokeResult = '/test/repo'
      const result = await openDialog({ directory: true })
      expect(result).to.equal('/test/repo')
    })

    it('should return array for multiple selection', async () => {
      invokeResult = ['/path/one', '/path/two']
      const result = await openDialog({ multiple: true })
      expect(result).to.deep.equal(['/path/one', '/path/two'])
    })

    it('should propagate errors', async () => {
      invokeShouldThrow = true
      try {
        await openDialog()
        expect.fail('Should have thrown')
      } catch (e) {
        expect((e as Error).message).to.equal('mock error')
      }
    })
  })

  describe('openRepositoryDialog', () => {
    it('should return all selected repository paths and request multiple directory selection', async () => {
      invokeResult = ['/first/repo', '/second/repo']
      const result = await openRepositoryDialog()
      expect(result).to.deep.equal(['/first/repo', '/second/repo'])
      expect(invokeLog[0].args).to.have.property('options').that.includes({
        title: 'Open Repository',
        directory: true,
        multiple: true,
      })
    })

    it('should normalize a single string path to an array', async () => {
      invokeResult = '/home/user/repo'
      const result = await openRepositoryDialog()
      expect(result).to.deep.equal(['/home/user/repo'])
    })

    it('should return empty array on cancel', async () => {
      invokeResult = null
      const result = await openRepositoryDialog()
      expect(result).to.deep.equal([])
    })

    it('should return empty array for empty array result', async () => {
      invokeResult = []
      const result = await openRepositoryDialog()
      expect(result).to.deep.equal([])
    })
  })

  describe('openRepositoriesDialog', () => {
    it('opens the directory picker with multiple selection', async () => {
      invokeResult = ['/repos/alpha', '/repos/beta']
      expect(await openRepositoriesDialog()).to.deep.equal(invokeResult)
      expect(invokeLog[0].args).to.have.property('options').that.includes({
        directory: true,
        multiple: true,
      })
    })

    it('normalizes single and cancelled selections to arrays', async () => {
      invokeResult = '/repos/alpha'
      expect(await openRepositoriesDialog()).to.deep.equal(['/repos/alpha'])
      invokeResult = null
      expect(await openRepositoriesDialog()).to.deep.equal([])
    })
  })

  describe('openCloneDestinationDialog', () => {
    it('should return selected directory', async () => {
      invokeResult = '/clone/destination'
      const result = await openCloneDestinationDialog()
      expect(result).to.equal('/clone/destination')
    })

    it('should return null on cancel', async () => {
      invokeResult = null
      const result = await openCloneDestinationDialog()
      expect(result).to.be.null
    })

    it('should return first element when result is array', async () => {
      invokeResult = ['/first/path']
      const result = await openCloneDestinationDialog()
      expect(result).to.equal('/first/path')
    })

    it('should accept a default path', async () => {
      invokeResult = '/some/path'
      const result = await openCloneDestinationDialog('/default/path')
      expect(result).to.equal('/some/path')
    })
  })

  describe('saveDialog', () => {
    it('should return a file path when saved', async () => {
      invokeResult = '/save/file.txt'
      const result = await saveDialog({ title: 'Save' })
      expect(result).to.equal('/save/file.txt')
    })

    it('should return null on cancel or error', async () => {
      invokeShouldThrow = true
      const result = await saveDialog()
      expect(result).to.be.null
    })
  })

  describe('showMessage', () => {
    it('opens gn-confirm-dialog in message mode without a cancel button', async () => {
      const pending = showMessage('Title', 'Body')
      expect(await answerConfirmDialog(true)).to.equal('Body')
      await pending
      const modal = document.querySelector('gn-confirm-dialog')?.shadowRoot?.querySelector('gn-modal')
      expect(modal?.querySelector('.btn-cancel')).to.be.null
      expect(invokeLog.some(c => c.command === 'plugin:dialog|message')).to.be.false
    })

    it('accepts kind parameter', async () => {
      dialogs = installAutoConfirmDialogs({ confirm: true })
      await showMessage('Warning', 'Careful!', 'warning')
      expect(dialogs.calls[0]).to.include({
        tag: 'gn-confirm-dialog',
        mode: 'message',
        kind: 'warning',
        title: 'Warning',
        message: 'Careful!',
      })
    })

    it('does not throw when gn-confirm-dialog cannot be created', async () => {
      const original = document.createElement.bind(document)
      ;(document as unknown as { createElement: unknown }).createElement = ((tag: string) => {
        if (tag === 'gn-confirm-dialog') throw new Error('chunk load failed')
        return original(tag)
      }) as typeof document.createElement

      try {
        await showMessage('Notice', 'Hello')
      } finally {
        ;(document as unknown as { createElement: unknown }).createElement = original
      }
    })
  })

  describe('showAsk', () => {
    it('opens gn-confirm-dialog in ask mode and returns true when accepted', async () => {
      const pending = showAsk('Question', 'Proceed?')
      expect(await answerConfirmDialog(true)).to.equal('Proceed?')
      expect(await pending).to.be.true
      expect(invokeLog.some(c => c.command === 'plugin:dialog|message')).to.be.false
    })

    it('returns false when declined', async () => {
      const pending = showAsk('Question', 'Proceed?')
      expect(await answerConfirmDialog(false)).to.equal('Proceed?')
      expect(await pending).to.be.false
    })

    it('passes kind parameter', async () => {
      dialogs = installAutoConfirmDialogs({ confirm: false })
      expect(await showAsk('Error', 'Retry?', 'error')).to.be.false
      expect(dialogs.calls[0]).to.include({
        tag: 'gn-confirm-dialog',
        mode: 'ask',
        kind: 'error',
        title: 'Error',
        message: 'Retry?',
      })
    })

    it('returns false when gn-confirm-dialog cannot be created', async () => {
      const original = document.createElement.bind(document)
      ;(document as unknown as { createElement: unknown }).createElement = ((tag: string) => {
        if (tag === 'gn-confirm-dialog') throw new Error('chunk load failed')
        return original(tag)
      }) as typeof document.createElement

      try {
        expect(await showAsk('Question', 'Proceed?')).to.equal(false)
      } finally {
        ;(document as unknown as { createElement: unknown }).createElement = original
      }
    })
  })
})
