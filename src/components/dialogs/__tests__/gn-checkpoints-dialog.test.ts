import { expect, fixture, html, waitUntil } from '@open-wc/testing'
import { installAutoConfirmDialogs, type AutoConfirmDialogsController } from '../../../test-utils/confirm-dialog.ts'
import '../gn-checkpoints-dialog.ts'
import type { AgentHookAdapterStatus, Checkpoint } from '../../../services/git.service.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import type { DiffFile } from '../../../types/git.types.ts'
import { releaseRefOp, tryAcquireRefOp } from '../../../utils/ref-lock.ts'
import { groupCheckpointsIntoTimeline, type GnCheckpointsDialog } from '../gn-checkpoints-dialog.ts'

/**
 * Checkpoints dialog tests (fixture-based). Only Tauri invoke is mocked.
 */

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>
const invokeCalls: Array<{ command: string; args?: unknown }> = []
let cbId = 0
let mockInvoke: MockInvoke = () => Promise.resolve(null)

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => {
    invokeCalls.push({ command, args })
    return mockInvoke(command, args)
  },
  transformCallback: () => cbId++,
}

const REPO = '/repo/a'
const now = Math.floor(Date.now() / 1000)

function cp(id: string, label: string, extra: Partial<Checkpoint> = {}): Checkpoint {
  return {
    id,
    oid: `oid-${id}`,
    label,
    sessionId: null,
    headOid: 'abc',
    branch: 'main',
    createdAt: now - 120,
    filesChanged: 2,
    ...extra,
  }
}

function defaultAdapters(overrides: Partial<Record<string, Partial<AgentHookAdapterStatus>>> = {}): AgentHookAdapterStatus[] {
  const base: AgentHookAdapterStatus[] = [
    {
      agentId: 'claude-code',
      agentName: 'Claude Code',
      installed: false,
      partial: false,
      supportsAutoInstall: true,
      settingsPath: '/repo/a/.claude/settings.local.json',
      snippet: '{"hooks":{}}',
    },
    {
      agentId: 'gemini-cli',
      agentName: 'Gemini CLI',
      installed: false,
      partial: false,
      supportsAutoInstall: true,
      settingsPath: '/repo/a/.gemini/settings.json',
      snippet: '{"hooks":{}}',
    },
    {
      agentId: 'cursor-agent',
      agentName: 'Cursor Agent',
      installed: false,
      partial: false,
      supportsAutoInstall: true,
      settingsPath: '/repo/a/.cursor/hooks.json',
      snippet: '{"version":1,"hooks":{}}',
    },
    {
      agentId: 'copilot-cli',
      agentName: 'Copilot CLI',
      installed: false,
      partial: false,
      supportsAutoInstall: true,
      settingsPath: '/repo/a/.github/hooks/gitduda-agent.json',
      snippet: '{"hooks":{}}',
    },
  ]
  return base.map(a => ({ ...a, ...(overrides[a.agentId] ?? {}) }))
}

interface MockState {
  list: Checkpoint[] | Error
  confirm: boolean
  create?: Checkpoint | Error
  restore?: { restored: Checkpoint; backup: Checkpoint } | Error
  restoreFile?: { restored: Checkpoint; backup: Checkpoint } | Error
  deleteError?: string
  files?: unknown
  diff?: DiffFile[] | Error
  adapters?: AgentHookAdapterStatus[]
  hooksError?: string
  installResult?: unknown
}

let state: MockState

function install(): void {
  mockInvoke = async (command, args) => {
    switch (command) {
      case 'list_checkpoints':
        if (state.list instanceof Error) throw state.list
        return state.list
      case 'create_checkpoint':
        if (state.create instanceof Error) throw state.create
        return state.create ?? cp('new', (args as { label?: string }).label ?? 'Checkpoint')
      case 'restore_checkpoint':
        if (state.restore instanceof Error) throw state.restore
        return state.restore
      case 'restore_checkpoint_file':
        if (state.restoreFile instanceof Error) throw state.restoreFile
        return state.restoreFile
      case 'delete_checkpoint':
        if (state.deleteError) throw new Error(state.deleteError)
        return null
      case 'get_checkpoint_files':
        if (state.files instanceof Error) throw state.files
        return state.files ?? []
      case 'diff_checkpoints':
        if (state.diff instanceof Error) throw state.diff
        return state.diff ?? []
      case 'list_agent_hooks_status':
        if (state.hooksError) throw new Error(state.hooksError)
        return state.adapters ?? defaultAdapters()
      case 'install_agent_hooks':
      case 'uninstall_agent_hooks':
        if (state.installResult instanceof Error) throw state.installResult
        return state.installResult
      case 'plugin:notification|is_permission_granted':
        return false
      default:
        return null
    }
  }
}

function calls(command: string) {
  return invokeCalls.filter(c => c.command === command)
}

function toasts(type: string) {
  return uiStore
    .getState()
    .toasts.filter(t => t.type === type)
    .map(t => t.message)
}

async function render(): Promise<GnCheckpointsDialog> {
  const el = await fixture<GnCheckpointsDialog>(html`<gn-checkpoints-dialog .repositoryPath=${REPO}></gn-checkpoints-dialog>`)
  el.open = true
  await el.updateComplete
  await waitUntil(() => calls('list_checkpoints').length > 0)
  await new Promise(r => setTimeout(r, 0))
  await el.updateComplete
  return el
}

const $ = (el: GnCheckpointsDialog, sel: string) => el.shadowRoot!.querySelector<HTMLElement>(sel)
const $$ = (el: GnCheckpointsDialog, sel: string) => Array.from(el.shadowRoot!.querySelectorAll<HTMLElement>(sel))

describe('gn-checkpoints-dialog', () => {
  let dialogs: AutoConfirmDialogsController

  beforeEach(() => {
    invokeCalls.length = 0
    uiStore.setState({ toasts: [] })
    state = { list: [], confirm: true }
    install()
    dialogs = installAutoConfirmDialogs({ respond: () => state.confirm })
  })

  afterEach(() => {
    dialogs.dispose()
  })

  it('lists checkpoints with label, age, file count, branch and agent session', async () => {
    state.list = [cp('2', 'After turn 3', { sessionId: 'claude-42', filesChanged: 1 }), cp('1', 'Manual', { filesChanged: 5 })]
    const el = await render()

    const rows = $$(el, '.checkpoint')
    expect(rows).to.have.length(2)
    expect(rows[0].textContent).to.contain('After turn 3')
    expect(rows[0].textContent).to.contain('1 file')
    expect(rows[0].textContent).to.contain('on main')
    expect(rows[0].textContent).to.contain('claude-42')
    expect(rows[0].textContent).to.contain('2m ago')
    expect(rows[1].textContent).to.contain('5 files')
    expect((calls('list_checkpoints')[0].args as { path: string }).path).to.equal(REPO)
  })

  it('shows an empty state when there are no checkpoints', async () => {
    const el = await render()
    expect($(el, '.empty-state')!.textContent).to.contain('No checkpoints yet')
  })

  it('shows a load error with a working retry', async () => {
    state.list = new Error('repository is locked')
    const el = await render()
    expect($(el, '.error-state')!.textContent).to.contain('repository is locked')

    state.list = [cp('1', 'Recovered')]
    $(el, '.retry-btn')!.click()
    await waitUntil(() => $$(el, '.checkpoint').length === 1, 'retry did not reload')
  })

  it('creates a named checkpoint, toasts, notifies and reloads', async () => {
    const el = await render()
    const events: CustomEvent[] = []
    el.addEventListener('checkpoints-changed', e => events.push(e as CustomEvent))

    const input = $(el, '.label-input') as HTMLInputElement
    input.value = '  before refactor  '
    input.dispatchEvent(new Event('input'))
    state.list = [cp('new', 'before refactor')]
    $(el, '.create-btn')!.click()

    await waitUntil(() => $$(el, '.checkpoint').length === 1, 'list not reloaded')
    expect(calls('create_checkpoint')[0].args).to.deep.equal({
      path: REPO,
      label: 'before refactor',
      sessionId: undefined,
    })
    expect(toasts('success')[0]).to.contain('before refactor')
    expect(events[0].detail).to.deep.equal({ repositoryPath: REPO, workingTreeChanged: false })
    expect(input.value).to.equal('')
  })

  it('reports a failed create', async () => {
    state.create = new Error('Checkpoints need a working tree')
    const el = await render()
    $(el, '.create-btn')!.click()
    await waitUntil(() => toasts('error').length > 0)
    expect(toasts('error')[0]).to.contain('Checkpoints need a working tree')
  })

  it('expands a checkpoint to show its files, and reports a failure to load them', async () => {
    state.list = [cp('1', 'One'), cp('2', 'Two')]
    state.files = [
      { path: 'src/a.ts', status: 'modified' },
      { path: 'new.txt', status: 'added' },
    ]
    const el = await render()

    $$(el, '.expand-btn')[0].click()
    await waitUntil(() => $(el, '.files'), 'files not shown')
    expect($(el, '.files')!.textContent).to.contain('src/a.ts')
    expect($(el, '.file-status.added')).to.exist
    expect($$(el, '.expand-btn')[0].getAttribute('aria-expanded')).to.equal('true')

    state.files = new Error('boom')
    $$(el, '.expand-btn')[1].click()
    await waitUntil(() => $(el, '.checkpoint[data-id="2"] .error-state'), 'no error state')
  })

  it('restores after confirmation, toasts the backup, and asks the shell to refresh', async () => {
    const target = cp('1', 'After turn 1')
    state.list = [target]
    state.restore = { restored: target, backup: cp('3', 'Before restoring "After turn 1"') }
    const el = await render()
    const events: CustomEvent[] = []
    el.addEventListener('checkpoints-changed', e => events.push(e as CustomEvent))

    $(el, '.restore-btn')!.click()
    await waitUntil(() => toasts('success').length > 0, 'no success toast')

    expect(calls('restore_checkpoint')[0].args).to.deep.equal({ path: REPO, id: '1' })
    expect(toasts('success')[0]).to.contain('Before restoring')
    expect(events.map(e => e.detail)).to.deep.equal([{ repositoryPath: REPO, workingTreeChanged: true }])
  })

  it('does nothing when the restore is not confirmed', async () => {
    state.list = [cp('1', 'One')]
    state.confirm = false
    const el = await render()
    $(el, '.restore-btn')!.click()
    await waitUntil(() => dialogs.calls.length > 0)
    await new Promise(r => setTimeout(r, 10))
    expect(calls('restore_checkpoint')).to.have.length(0)
  })

  it('reports a failed restore and releases the repository lock', async () => {
    state.list = [cp('1', 'One')]
    state.restore = new Error('Resolve merge conflicts before restoring a checkpoint')
    const el = await render()
    $(el, '.restore-btn')!.click()
    await waitUntil(() => toasts('error').length > 0)
    expect(toasts('error')[0]).to.contain('Resolve merge conflicts')
    expect(tryAcquireRefOp(REPO), 'lock must be released').to.be.true
    releaseRefOp(REPO)
  })

  it('refuses to restore while another operation holds the repository', async () => {
    state.list = [cp('1', 'One')]
    const el = await render()
    tryAcquireRefOp(REPO)
    try {
      $(el, '.restore-btn')!.click()
      await waitUntil(() => toasts('warning').length > 0, 'no busy warning')
      expect(calls('restore_checkpoint')).to.have.length(0)
    } finally {
      releaseRefOp(REPO)
    }
  })

  it('deletes after confirmation and reports failures', async () => {
    state.list = [cp('1', 'Old')]
    const el = await render()

    state.list = []
    $(el, '.delete-btn')!.click()
    await waitUntil(() => $(el, '.empty-state'), 'list not reloaded after delete')
    expect(calls('delete_checkpoint')[0].args).to.deep.equal({ path: REPO, id: '1' })
    expect(toasts('success')[0]).to.contain('deleted')

    state.list = [cp('2', 'Other')]
    el.open = false
    await el.updateComplete
    el.open = true
    await waitUntil(() => $$(el, '.checkpoint').length === 1)
    state.deleteError = 'reference is locked'
    $(el, '.delete-btn')!.click()
    await waitUntil(() => toasts('error').length > 0)
    expect(toasts('error')[0]).to.contain('reference is locked')
  })

  it('exposes the repo-scoped dialog contract for the tab-close sweep', async () => {
    const el = await render()
    expect(el.pinnedRepositoryPathIfOpen).to.equal(REPO)
    expect(el.operationInFlight).to.be.false
    el.close()
    await el.updateComplete
    expect(el.pinnedRepositoryPathIfOpen).to.be.null
  })

  describe('multi-agent hooks panel', () => {
    it('renders all four agent adapters with status and actions', async () => {
      const el = await render()
      await waitUntil(() => $$(el, '.hooks-row[data-agent-id]').length === 4, 'adapters not rendered')

      const ids = $$(el, '.hooks-row[data-agent-id]').map(r => r.getAttribute('data-agent-id'))
      expect(ids).to.deep.equal(['claude-code', 'gemini-cli', 'cursor-agent', 'copilot-cli'])
    })

    it('toggles a specific adapter on and off with its agent id', async () => {
      state.installResult = { installed: true, partial: false, settingsPath: '/repo/a/.gemini/settings.json', scriptPath: '' }
      const el = await render()
      await waitUntil(() => $(el, '.hooks-row[data-agent-id="gemini-cli"] .hooks-btn'), 'no gemini hooks button')

      const row = $(el, '.hooks-row[data-agent-id="gemini-cli"]')!
      expect(row.querySelector('.hooks-status')!.textContent).to.contain('Off')
      expect(row.querySelector('.hooks-btn')!.textContent).to.equal('Turn On')

      row.querySelector<HTMLElement>('.hooks-btn')!.click()
      await waitUntil(() => toasts('success').length > 0)
      expect(calls('install_agent_hooks')[0].args).to.deep.equal({ path: REPO, agent: 'gemini-cli' })
      expect(toasts('success')[0]).to.contain('Gemini CLI')
      await el.updateComplete
      expect(row.querySelector('.hooks-status')!.textContent).to.contain('On')
      expect(row.querySelector('.hooks-btn')!.textContent).to.equal('Turn Off')

      state.installResult = { installed: false, partial: false, settingsPath: '/repo/a/.gemini/settings.json', scriptPath: '' }
      row.querySelector<HTMLElement>('.hooks-btn')!.click()
      await waitUntil(() => toasts('success').length >= 2)
      expect(calls('uninstall_agent_hooks')[0].args).to.deep.equal({ path: REPO, agent: 'gemini-cli' })
      await el.updateComplete
      expect(row.querySelector('.hooks-status')!.textContent).to.contain('Off')
    })

    it('offers a repair for a partial install', async () => {
      state.adapters = defaultAdapters({ 'claude-code': { installed: false, partial: true } })
      const el = await render()
      await waitUntil(() => $(el, '.hooks-row[data-agent-id="claude-code"] .hooks-btn')?.textContent === 'Repair')
      expect($(el, '.hooks-row[data-agent-id="claude-code"] .hooks-status')!.textContent).to.contain('Incomplete')
    })

    it('reports a failed install without changing the status', async () => {
      state.installResult = new Error('.claude/settings.local.json is not a valid JSON object')
      const el = await render()
      await waitUntil(() => $(el, '.hooks-row[data-agent-id="claude-code"] .hooks-btn'))
      $(el, '.hooks-row[data-agent-id="claude-code"] .hooks-btn')!.click()
      await waitUntil(() => toasts('error').length > 0)
      expect(toasts('error')[0]).to.contain('not a valid JSON object')
      expect($(el, '.hooks-row[data-agent-id="claude-code"] .hooks-btn')!.textContent).to.equal('Turn On')
    })

    it('shows why the status could not be read', async () => {
      state.hooksError = 'Agent hooks need a working tree'
      const el = await render()
      await waitUntil(() => $(el, '.hooks-row.error'), 'no error state')
      expect($(el, '.hooks-status')!.textContent).to.contain('need a working tree')
      expect($(el, '.hooks-btn')).to.be.null
    })
  })

  describe('Before → After turns, hunks and selective file revert', () => {
    it('groups Before → After pairs per session even with an interleaved manual checkpoint', () => {
      const items = groupCheckpointsIntoTimeline([
        cp('4', 'After agent turn', { sessionId: 'sess-1', agent: 'Claude Code', createdAt: now - 10 }),
        cp('3', 'Manual snapshot', { sessionId: null, createdAt: now - 20 }),
        cp('2', 'Before agent turn', { sessionId: 'sess-1', agent: 'Claude Code', createdAt: now - 30 }),
        cp('1', 'Before agent turn', { sessionId: 'sess-2', agent: 'Gemini CLI', createdAt: now - 40 }),
      ])

      expect(items).to.have.length(3)
      expect(items[0].kind).to.equal('turn')
      if (items[0].kind === 'turn') {
        expect(items[0].before.id).to.equal('2')
        expect(items[0].after.id).to.equal('4')
        expect(items[0].agent).to.equal('Claude Code')
        expect(items[0].sessionId).to.equal('sess-1')
      }
      expect(items[1].kind).to.equal('single')
      if (items[1].kind === 'single') {
        expect(items[1].checkpoint.id).to.equal('3')
      }
      expect(items[2].kind).to.equal('single')
      if (items[2].kind === 'single') {
        expect(items[2].checkpoint.id).to.equal('1')
      }
    })

    it('does not cross another After turn of the same session when pairing', () => {
      const items = groupCheckpointsIntoTimeline([
        cp('3', 'After agent turn', { sessionId: 'sess-1', agent: 'Claude Code' }),
        cp('2', 'After agent turn', { sessionId: 'sess-1', agent: 'Claude Code' }),
        cp('1', 'Before agent turn', { sessionId: 'sess-1', agent: 'Claude Code' }),
      ])

      expect(items).to.have.length(2)
      expect(items[0].kind).to.equal('single')
      expect(items[1].kind).to.equal('turn')
      if (items[1].kind === 'turn') {
        expect(items[1].before.id).to.equal('1')
        expect(items[1].after.id).to.equal('2')
      }
    })

    it('expands a turn to render diff_checkpoints hunks and new/renamed file badges', async () => {
      state.list = [cp('after-1', 'After agent turn', { sessionId: 's-9', agent: 'Gemini CLI', filesChanged: 2 }), cp('before-1', 'Before agent turn', { sessionId: 's-9', agent: 'Gemini CLI', filesChanged: 0 })]
      state.diff = [
        {
          path: 'src/new-feature.ts',
          oldPath: null,
          status: 'new',
          isBinary: false,
          isImage: false,
          imageType: null,
          additions: 2,
          deletions: 0,
          hunks: [
            {
              header: '@@ -0,0 +1,2 @@',
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: 2,
              lines: [
                { content: 'export const x = 1', origin: 'addition', oldLineNo: null, newLineNo: 1 },
                { content: 'export const y = 2', origin: 'addition', oldLineNo: null, newLineNo: 2 },
              ],
            },
          ],
        },
        {
          path: 'src/renamed.ts',
          oldPath: 'src/original.ts',
          status: 'renamed',
          isBinary: false,
          isImage: false,
          imageType: null,
          additions: 1,
          deletions: 1,
          hunks: [
            {
              header: '@@ -1,1 +1,1 @@',
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              lines: [
                { content: 'const oldVal = 0', origin: 'deletion', oldLineNo: 1, newLineNo: null },
                { content: 'const newVal = 1', origin: 'addition', oldLineNo: null, newLineNo: 1 },
              ],
            },
          ],
        },
      ]

      const el = await render()
      const turnCard = $(el, '.turn-card')
      expect(turnCard).to.exist
      expect(turnCard!.textContent).to.contain('Gemini CLI')
      expect(turnCard!.textContent).to.contain('s-9')

      turnCard!.querySelector<HTMLElement>('.expand-btn')!.click()
      await waitUntil(() => $$(el, '.diff-file').length === 2, 'diff files not rendered')

      expect(calls('diff_checkpoints')[0].args).to.deep.equal({ path: REPO, fromId: 'before-1', toId: 'after-1' })
      expect($(el, '.file-status.new')!.textContent).to.equal('A')
      expect($(el, '.turn-diff')!.textContent).to.contain('export const x = 1')
      expect($(el, '.turn-diff')!.textContent).to.contain('src/original.ts → src/renamed.ts')
    })

    it('reverts a single renamed file to before turn with oldPath, confirmation, and ref lock', async () => {
      const before = cp('before-1', 'Before agent turn', { sessionId: 's-1', agent: 'Claude Code' })
      const after = cp('after-1', 'After agent turn', { sessionId: 's-1', agent: 'Claude Code' })
      state.list = [after, before]
      state.diff = [
        {
          path: 'src/new.ts',
          oldPath: 'src/old.ts',
          status: 'renamed',
          isBinary: false,
          isImage: false,
          imageType: null,
          additions: 1,
          deletions: 1,
          hunks: [],
        },
      ]
      state.restoreFile = { restored: before, backup: cp('backup-1', 'Before restoring "src/new.ts"') }

      const el = await render()
      const events: CustomEvent[] = []
      el.addEventListener('checkpoints-changed', e => events.push(e as CustomEvent))

      $(el, '.turn-card .expand-btn')!.click()
      await waitUntil(() => $(el, '.revert-file-btn'), 'revert button not rendered')

      // Refuses while ref lock is held
      tryAcquireRefOp(REPO)
      try {
        $(el, '.revert-file-btn')!.click()
        await waitUntil(() => toasts('warning').length > 0, 'expected lock warning')
        expect(calls('restore_checkpoint_file')).to.have.length(0)
      } finally {
        releaseRefOp(REPO)
      }

      // Succeeds when ref lock is free
      $(el, '.revert-file-btn')!.click()
      await waitUntil(() => toasts('success').length > 0, 'no success toast')

      expect(calls('restore_checkpoint_file')[0].args).to.deep.equal({
        path: REPO,
        id: 'before-1',
        filePath: 'src/new.ts',
        oldPath: 'src/old.ts',
      })
      expect(toasts('success')[0]).to.contain('Before restoring "src/new.ts"')
      expect(events[0].detail).to.deep.equal({ repositoryPath: REPO, workingTreeChanged: true })
      expect(tryAcquireRefOp(REPO), 'lock must be released').to.be.true
      releaseRefOp(REPO)
    })
  })
})
