import { expect, fixture, html, waitUntil } from '@open-wc/testing'
import { installAutoConfirmDialogs, type AutoConfirmDialogsController } from '../../../test-utils/confirm-dialog.ts'
import '../gn-worktree-dialog.ts'
import '../gn-submodule-dialog.ts'
import '../gn-lfs-dialog.ts'
import '../gn-remote-dialog.ts'
import '../gn-workspace-manager-dialog.ts'
import '../gn-reflog-dialog.ts'
import '../../sidebar/gn-file-status.ts'

/**
 * Every destructive button must claim its in-flight flag BEFORE its confirm.
 *
 * `showConfirm` opens the lazy singleton `gn-confirm-dialog` asynchronously.
 * A flag claimed after that await leaves the button live through the whole
 * window, so a double-click re-enters the handler, stacks a second prompt for
 * the same target, and — if both are accepted — runs the operation twice. The
 * second run then fails against a target that is already gone and contradicts
 * the success the user just read.
 *
 * The context-menu surfaces (branch/tag/stash lists, the graph ref menu) are
 * deliberately not covered here: they close the menu synchronously at the top
 * of the handler, so the item cannot be clicked a second time.
 */

const invoked: string[] = []
let statusEntries: unknown[] = []
let dialogs: AutoConfirmDialogsController

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: async (command: string) => {
    invoked.push(command)
    if (command === 'get_status') return statusEntries
    if (command === 'get_worktrees') return []
    if (command === 'get_submodules') return []
    if (command === 'get_remotes') return []
    if (command === 'get_workspaces') return []
    if (command === 'get_lfs_status') {
      return { installed: true, version: '3.0.0', enabled: true, patterns: [] }
    }
    return null
  },
  transformCallback: () => 0,
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Fire `call` twice with the first confirm still pending, then release it.
 * Returns how many confirm prompts were raised.
 */
async function doubleClick(call: () => Promise<void>): Promise<number> {
  const before = dialogs.calls.length
  const first = call()
  await waitUntil(() => dialogs.pendingCount > 0, 'the first confirm dialog should open and wait on the gate')
  const second = call()
  await new Promise(r => setTimeout(r, 10))
  dialogs.releaseAll(true)
  await Promise.all([first, second])
  return dialogs.calls.length - before
}

describe('destructive buttons claim their guard before the confirm', () => {
  beforeEach(() => {
    invoked.length = 0
    statusEntries = []
    dialogs = installAutoConfirmDialogs({ hold: true })
  })

  afterEach(() => {
    dialogs.dispose()
    document.querySelector('gn-confirm-dialog')?.remove()
  })

  it('worktree removal', async () => {
    const el = await fixture<any>(html`<gn-worktree-dialog ?open=${true} .repositoryPath=${'/repo/a'}></gn-worktree-dialog>`)
    await el.updateComplete
    const wt = { path: '/repo/a/wt', branch: 'feature', isMain: false, isLocked: false }

    const prompts = await doubleClick(() => el.handleRemove(wt))

    expect(prompts, 'one prompt for one gesture').to.equal(1)
    expect(invoked.filter(c => c === 'remove_worktree').length).to.equal(1)
  })

  it('submodule removal', async () => {
    const el = await fixture<any>(html`<gn-submodule-dialog ?open=${true} .repositoryPath=${'/repo/a'}></gn-submodule-dialog>`)
    await el.updateComplete
    const sm = { name: 'lib', path: 'lib', url: 'u', status: 'current', headOid: 'a', branch: null, initialized: true }

    const prompts = await doubleClick(() => el.handleRemove(sm))

    expect(prompts).to.equal(1)
    expect(invoked.filter(c => c === 'remove_submodule').length).to.equal(1)
  })

  it('LFS prune', async () => {
    const el = await fixture<any>(html`<gn-lfs-dialog ?open=${true} .repositoryPath=${'/repo/a'}></gn-lfs-dialog>`)
    await el.updateComplete

    const prompts = await doubleClick(() => el.handlePrune())

    // The warning names an irreversible deletion — showing it twice for one
    // gesture is its own defect, even though the second prune is a no-op.
    expect(prompts).to.equal(1)
    expect(invoked.filter(c => c === 'lfs_prune').length).to.equal(1)
  })

  it('remote removal', async () => {
    const el = await fixture<any>(html`<gn-remote-dialog ?open=${true} .repositoryPath=${'/repo/a'}></gn-remote-dialog>`)
    await el.updateComplete
    const remote = { name: 'origin', url: 'https://example.com/r.git', pushUrl: null }

    const prompts = await doubleClick(() => el.handleRemove(remote))

    expect(prompts).to.equal(1)
    expect(invoked.filter(c => c === 'remove_remote').length).to.equal(1)
  })

  it('workspace deletion', async () => {
    const el = await fixture<any>(html`<gn-workspace-manager-dialog ?open=${true}></gn-workspace-manager-dialog>`)
    await el.updateComplete
    el.workspaces = [{ id: 'ws1', name: 'Team', repositories: [], color: null, description: '' }]
    el.selectedWorkspaceId = 'ws1'
    await el.updateComplete

    const prompts = await doubleClick(() => el.handleDelete())

    expect(prompts).to.equal(1)
    expect(invoked.filter(c => c === 'delete_workspace').length).to.equal(1)
  })

  it('the file-status discard controls', async () => {
    // The row × and the "Discard" toolbar button stay on screen through the
    // confirm — unlike the context menus, which close synchronously — so this
    // component needed the claim too and was missed by the round-29 sweep.
    statusEntries = [
      { path: 'untracked.txt', status: 'untracked', isStaged: false, isConflicted: false },
      { path: 'other.txt', status: 'untracked', isStaged: false, isConflicted: false },
    ]
    const el = await fixture<any>(html`<gn-file-status .repositoryPath=${'/repo/a'}></gn-file-status>`)
    await el.updateComplete
    await new Promise(r => setTimeout(r, 50))
    el.unstagedFiles = statusEntries
    el.selectedFiles = new Set(['untracked.txt', 'other.txt'])
    await el.updateComplete

    const prompts = await doubleClick(() => el.handleDiscardSelected())

    expect(prompts, 'one "permanently delete" prompt, not two').to.equal(1)
    expect(invoked.filter(c => c === 'discard_changes').length).to.equal(1)
  })

  it('reflog hard reset', async () => {
    // The one non-context-menu reset surface: its rows stay on screen through
    // the confirm, and a hard reset run twice discards uncommitted work against
    // a branch that has already moved.
    const el = await fixture<any>(html`<gn-reflog-dialog ?open=${true} .repositoryPath=${'/repo/a'}></gn-reflog-dialog>`)
    await el.updateComplete
    const entry = { index: 0, oid: 'abc123', shortId: 'abc123', message: 'commit', time: 0 }

    const prompts = await doubleClick(() => el.handleReset(entry, 'hard'))

    expect(prompts).to.equal(1)
    expect(invoked.filter(c => c === 'reset_to_reflog').length).to.equal(1)
  })
})
