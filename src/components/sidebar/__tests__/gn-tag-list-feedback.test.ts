// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html, waitUntil } from '@open-wc/testing'
import type { GnTagList } from '../gn-tag-list.ts'
import '../gn-tag-list.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import { installAutoConfirmDialogs, type AutoConfirmDialogsController } from '../../../test-utils/confirm-dialog.ts'
import { answerTagDeleteDialog } from '../../../test-utils/tag-delete-dialog.ts'

/**
 * Tests for user feedback in gn-tag-list.
 *
 * - handleCheckoutTag failure must show the backend error message, not
 *   "[object Object]" (result.error is a CommandError object).
 * - handlePushTag success must show a confirmation toast.
 */

// ── Tauri mock (must be set before any imports) ────────────────────────────
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
let mockInvoke: MockInvoke = () => Promise.resolve(null)

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => mockInvoke(command, args),
  transformCallback: () => cbId++,
}

// ── Helpers ────────────────────────────────────────────────────────────────
const REPO_PATH = '/test/repo'

function makeTag(name = 'v1.0.0') {
  return { name, targetOid: 'abc123', message: null, tagger: null, isAnnotated: false }
}

function defaultMockInvoke(command: string): Promise<unknown> {
  if (command === 'get_tags') return Promise.resolve([])
  if (command === 'get_tag_sort_mode') return Promise.resolve('name')
  if (command === 'get_push_remote') return Promise.resolve('origin')
  return Promise.resolve(null)
}

type MockRemote = { name: string; url: string; pushUrl: string | null }

function deleteFlowMock(options: { remotes?: MockRemote[]; deleteRemoteTag?: () => Promise<unknown>; getRemotes?: () => Promise<unknown>; getPushRemote?: () => Promise<unknown> }) {
  const invokes: Array<{ command: string; args?: unknown }> = []

  const mock: MockInvoke = (command: string, args?: unknown) => {
    invokes.push({ command, args })
    if (command === 'get_remotes') {
      return options.getRemotes ? options.getRemotes() : Promise.resolve(options.remotes ?? [])
    }
    if (command === 'get_push_remote' && options.getPushRemote) {
      return options.getPushRemote()
    }
    if (command === 'delete_tag') return Promise.resolve(null)
    if (command === 'delete_remote_tag') {
      return options.deleteRemoteTag ? options.deleteRemoteTag() : Promise.resolve(null)
    }
    return defaultMockInvoke(command)
  }

  return { mock, invokes }
}

/** Run handleDeleteTag against a tag the context menu is open on. */
async function runDeleteTag(el: GnTagList, tagName: string, ...answers: boolean[]): Promise<string[]> {
  const tag = makeTag(tagName)
  ;(el as unknown as { contextMenu: { visible: boolean; x: number; y: number; tag: typeof tag | null } }).contextMenu = {
    visible: true,
    x: 0,
    y: 0,
    tag,
  }
  const operation = (el as unknown as { handleDeleteTag: () => Promise<void> }).handleDeleteTag()
  const messages: string[] = []
  for (const answer of answers) messages.push(await answerTagDeleteDialog(answer))
  await operation
  return messages
}

async function createComponent(): Promise<GnTagList> {
  mockInvoke = defaultMockInvoke
  const el = await fixture<GnTagList>(html`<gn-tag-list .repositoryPath=${REPO_PATH}></gn-tag-list>`)
  await el.updateComplete
  return el
}

// ── Tests ──────────────────────────────────────────────────────────────────
describe('gn-tag-list feedback', () => {
  let dialogs: AutoConfirmDialogsController

  beforeEach(() => {
    const state = uiStore.getState()
    state.toasts.forEach(t => state.removeToast(t.id))
    dialogs = installAutoConfirmDialogs()
  })

  afterEach(() => {
    dialogs.dispose()
  })

  it('handleCheckoutTag failure shows the backend message, not [object Object]', async () => {
    const el = await createComponent()

    mockInvoke = (command: string) => {
      if (command === 'checkout_with_autostash') {
        return Promise.reject({ code: 'CHECKOUT_ERROR', message: 'Local changes would be overwritten' })
      }
      return defaultMockInvoke(command)
    }

    const tag = makeTag('v1.0.0')
    ;(el as unknown as { contextMenu: { visible: boolean; x: number; y: number; tag: typeof tag | null } }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      tag,
    }

    await (el as unknown as { handleCheckoutTag: () => Promise<void> }).handleCheckoutTag()

    const errorToast = uiStore.getState().toasts.find(t => t.type === 'error')
    expect(errorToast, 'an error toast should be shown').to.not.be.undefined
    expect(errorToast!.message).to.contain('Local changes would be overwritten')
    expect(errorToast!.message).to.not.contain('[object Object]')
  })

  it('handlePushTag success shows a confirmation toast', async () => {
    const el = await createComponent()

    mockInvoke = (command: string) => {
      if (command === 'push_tag') return Promise.resolve(null)
      return defaultMockInvoke(command)
    }

    const tag = makeTag('v2.0.0')
    ;(el as unknown as { contextMenu: { visible: boolean; x: number; y: number; tag: typeof tag | null } }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      tag,
    }

    await (el as unknown as { handlePushTag: () => Promise<void> }).handlePushTag()

    const successToast = uiStore.getState().toasts.find(t => t.type === 'success')
    expect(successToast, 'a success toast should be shown').to.not.be.undefined
    expect(successToast!.message).to.equal('Pushed tag v2.0.0 to origin')
  })

  it('deleting a tag confirms the destructive operation happened', async () => {
    // The identical delete from the graph's ref menu toasts. Here the only
    // signal was a row disappearing from a list that is often filtered or
    // scrolled away from the deleted row — i.e. no signal at all.
    const el = await createComponent()

    mockInvoke = (command: string) => {
      if (command === 'delete_tag') return Promise.resolve(null)
      return defaultMockInvoke(command)
    }

    await runDeleteTag(el, 'v3.0.0', true)

    const successToast = uiStore.getState().toasts.find(t => t.type === 'success')
    expect(successToast, 'the delete is acknowledged').to.not.be.undefined
    expect(successToast!.message).to.equal('Deleted tag v3.0.0')
  })

  // ── Remote follow-up ──────────────────────────────────────────────────────
  // delete_tag removes the local ref only, and the tag fetch refspec
  // (refs/tags/*:refs/tags/*) copies a pushed tag straight back — so a
  // "deleted" tag reappeared on the next fetch under a confirm that promised
  // the delete could not be undone.

  const ORIGIN: MockRemote[] = [{ name: 'origin', url: 'https://example.test/r.git', pushUrl: null }]

  it('cancelling the local modal leaves both copies untouched', async () => {
    const el = await createComponent()
    const flow = deleteFlowMock({ remotes: ORIGIN })
    mockInvoke = flow.mock

    const [localMessage] = await runDeleteTag(el, 'v3.0.0', false)

    expect(localMessage).to.equal('Delete tag "v3.0.0" from this repository?')
    expect(flow.invokes.some(({ command }) => command === 'delete_tag' || command === 'delete_remote_tag')).to.be.false
  })

  it('confirming the follow-up deletes the tag on the remote', async () => {
    const el = await createComponent()
    const flow = deleteFlowMock({ remotes: ORIGIN })
    mockInvoke = flow.mock

    await runDeleteTag(el, 'v3.0.0', true, true)

    const remoteDelete = flow.invokes.filter(i => i.command === 'delete_remote_tag')
    expect(remoteDelete.length, 'the remote copy is deleted too').to.equal(1)
    expect(remoteDelete[0].args).to.deep.include({
      path: REPO_PATH,
      name: 'v3.0.0',
      remote: 'origin',
    })

    const toasts = uiStore.getState().toasts
    expect(
      toasts.some(t => t.type === 'success' && t.message === 'Deleted tag v3.0.0 on origin'),
      'the remote delete is acknowledged',
    ).to.be.true
  })

  it('declining the follow-up leaves the remote tag alone', async () => {
    const el = await createComponent()
    const flow = deleteFlowMock({ remotes: ORIGIN })
    mockInvoke = flow.mock

    const [, remoteMessage] = await runDeleteTag(el, 'v3.0.0', true, false)

    expect(remoteMessage).to.contain('a future fetch can restore it locally')
    expect(flow.invokes.filter(i => i.command === 'delete_remote_tag')).to.have.length(0)
    // The local delete is not conditional on the follow-up's answer.
    expect(flow.invokes.filter(i => i.command === 'delete_tag')).to.have.length(1)
  })

  it('a repo with no remotes is not asked about one', async () => {
    const el = await createComponent()
    const flow = deleteFlowMock({ remotes: [] })
    mockInvoke = flow.mock

    await runDeleteTag(el, 'v3.0.0', true)

    expect(document.querySelector('gn-tag-delete-dialog')).to.be.null
    expect(flow.invokes.filter(i => i.command === 'delete_remote_tag')).to.have.length(0)
  })

  it('an unreadable remote list warns instead of silently skipping the follow-up', async () => {
    // A failed get_remotes is not "no remotes": the local delete already
    // toasted success, so a silent return tells the user the tag is gone while
    // the remote copy survives and the next fetch restores it.
    const el = await createComponent()
    const flow = deleteFlowMock({
      getRemotes: () => Promise.reject({ code: 'COMMAND_ERROR', message: 'could not read remote config' }),
    })
    mockInvoke = flow.mock

    await runDeleteTag(el, 'v3.0.0', true)

    const warning = uiStore.getState().toasts.find(t => t.type === 'warning')
    expect(warning, 'the user is told the remote copy may survive').to.not.be.undefined
    expect(warning!.message).to.contain('v3.0.0')
    expect(warning!.message).to.contain('remote')
    expect(flow.invokes.filter(i => i.command === 'delete_remote_tag')).to.have.length(0)
  })

  it('an unresolvable push destination still offers the follow-up on a known remote', async () => {
    // `resolve_push_remote` answers from config and falls back to the literal
    // "origin", so a stale `remote.pushDefault` fails `get_push_remote` on a
    // repo that plainly has remotes. The remote list was read a moment ago —
    // dropping the follow-up would leave NO surface for deleting the remote
    // tag, and the next fetch would restore it.
    const el = await createComponent()
    const flow = deleteFlowMock({
      remotes: ORIGIN,
      getPushRemote: () => Promise.reject({ code: 'REMOTE_NOT_FOUND', message: 'Remote not found: gone' }),
    })
    mockInvoke = flow.mock

    const [, remoteMessage] = await runDeleteTag(el, 'v4.0.0', true, true)

    const remoteDeletes = flow.invokes.filter(i => i.command === 'delete_remote_tag')
    expect(remoteDeletes, 'the remote copy is still deletable').to.have.length(1)
    expect((remoteDeletes[0].args as { remote: string }).remote).to.equal('origin')
    expect(remoteMessage, 'and the confirm names where it goes').to.contain('origin')
    expect(
      uiStore.getState().toasts.find(t => t.type === 'warning'),
      'no dead end',
    ).to.be.undefined
  })

  it('falls back to the first remote when none is named origin', async () => {
    // Two remotes, no `origin`, and a detached HEAD (which checking out a tag
    // puts you in) leaves `resolve_push_remote` guessing "origin" — a name
    // `find_remote` rejects. The first configured remote is the same pick this
    // followed before `get_push_remote` existed.
    const el = await createComponent()
    const flow = deleteFlowMock({
      remotes: [
        { name: 'upstream', url: 'https://example.test/u.git', pushUrl: null },
        { name: 'fork', url: 'https://example.test/f.git', pushUrl: null },
      ],
      getPushRemote: () => Promise.reject({ code: 'REMOTE_NOT_FOUND', message: 'Remote not found: origin' }),
    })
    mockInvoke = flow.mock

    await runDeleteTag(el, 'v5.0.0', true, true)

    const remoteDeletes = flow.invokes.filter(i => i.command === 'delete_remote_tag')
    expect(remoteDeletes).to.have.length(1)
    expect((remoteDeletes[0].args as { remote: string }).remote).to.equal('upstream')
  })

  it('a failed remote delete is reported to the user', async () => {
    const el = await createComponent()
    const flow = deleteFlowMock({
      remotes: ORIGIN,
      deleteRemoteTag: () => Promise.reject({ code: 'OPERATION_FAILED', message: 'remote ref does not exist' }),
    })
    mockInvoke = flow.mock

    await runDeleteTag(el, 'v3.0.0', true, true)

    const errorToast = uiStore.getState().toasts.find(t => t.type === 'error')
    expect(errorToast, 'the failure is not swallowed').to.not.be.undefined
    expect(errorToast!.message).to.contain('Failed to delete tag v3.0.0 on origin')
    expect(errorToast!.message).to.contain('remote ref does not exist')
  })

  it('a rejected tag push carries the tag name to the Force Push Tag action', async () => {
    // Without it the suggestion renders a button that dispatches an undefined
    // target — a dead affordance on the recovery path.
    const el = await createComponent()

    mockInvoke = (command: string) => {
      if (command === 'push_tag') {
        return Promise.reject({
          code: 'COMMAND_ERROR',
          message: 'cannot push non-fastforwardable reference',
        })
      }
      return defaultMockInvoke(command)
    }

    const tag = makeTag('v5.0.0')
    ;(el as unknown as { contextMenu: { visible: boolean; x: number; y: number; tag: typeof tag | null } }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      tag,
    }

    await (el as unknown as { handlePushTag: () => Promise<void> }).handlePushTag()

    const toast = uiStore.getState().toasts.find(t => t.action?.label === 'Force Push Tag')
    expect(toast, 'the recovery action is offered').to.not.be.undefined

    let detail: { tagName?: string } | null = null
    const handler = (e: Event): void => {
      detail = (e as CustomEvent<{ tagName?: string }>).detail
    }
    window.addEventListener('force-push-tag', handler)
    try {
      toast!.action!.callback()
    } finally {
      window.removeEventListener('force-push-tag', handler)
    }
    expect(detail!.tagName).to.equal('v5.0.0')
  })

  it('handlePushTag pins push + tags-changed to the origin repo after a mid-push tab switch', async () => {
    // Pushing is a slow network op; a tab switch during it rebinds
    // this.repositoryPath. Both the push and the tags-changed refresh must pin
    // to the origin repo so the host refreshes the right (backgrounded) tab.
    const el = await createComponent()

    let resolvePush!: (v: unknown) => void
    let pushArgs: { path?: string } | null = null
    mockInvoke = (command: string, args?: unknown) => {
      if (command === 'push_tag') {
        pushArgs = args as { path?: string }
        return new Promise(resolve => {
          resolvePush = resolve
        })
      }
      return defaultMockInvoke(command)
    }

    let detail: { repositoryPath?: string } | null = null
    el.addEventListener('tags-changed', e => {
      detail = (e as CustomEvent<{ repositoryPath?: string }>).detail
    })

    const tag = makeTag('v4.0.0')
    ;(el as unknown as { contextMenu: { visible: boolean; x: number; y: number; tag: typeof tag | null } }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      tag,
    }

    const promise = (el as unknown as { handlePushTag: () => Promise<void> }).handlePushTag()
    await new Promise(r => setTimeout(r, 10))
    ;(el as unknown as { repositoryPath: string }).repositoryPath = '/other/repo'

    resolvePush(null)
    await promise

    expect(pushArgs, 'push_tag called').to.not.be.null
    expect(pushArgs!.path).to.equal(REPO_PATH)
    expect(detail, 'tags-changed dispatched').to.not.be.null
    expect(detail!.repositoryPath).to.equal(REPO_PATH)
  })

  it('tag-checkout carries the repo the checkout ran on, even after a mid-op tab switch', async () => {
    // repoPath is captured BEFORE the checkout await; if .repositoryPath
    // rebinds mid-flight (tab switch), the event must still name the origin
    // repo so the host pins its refresh there, not to the newly-active tab.
    const el = await createComponent()

    let resolveCheckout!: (v: unknown) => void
    mockInvoke = (command: string) => {
      if (command === 'checkout_with_autostash') {
        return new Promise(resolve => {
          resolveCheckout = resolve
        })
      }
      return defaultMockInvoke(command)
    }

    let detail: { repositoryPath?: string } | null = null
    el.addEventListener('tag-checkout', e => {
      detail = (e as CustomEvent<{ repositoryPath?: string }>).detail
    })

    const tag = makeTag('v3.0.0')
    ;(el as unknown as { contextMenu: { visible: boolean; x: number; y: number; tag: typeof tag | null } }).contextMenu = {
      visible: true,
      x: 0,
      y: 0,
      tag,
    }

    const promise = (el as unknown as { handleCheckoutTag: () => Promise<void> }).handleCheckoutTag()
    // Let the confirm resolve and the checkout await begin, then switch tabs.
    await waitUntil(() => typeof resolveCheckout === 'function', 'expected checkout_with_autostash to be invoked')
    ;(el as unknown as { repositoryPath: string }).repositoryPath = '/other/repo'

    resolveCheckout({ success: true, data: { success: true, message: 'ok', stashed: false, stashApplied: false, stashConflict: false } })
    await promise

    expect(detail, 'tag-checkout dispatched').to.not.be.null
    expect(detail!.repositoryPath).to.equal(REPO_PATH)
  })
})
