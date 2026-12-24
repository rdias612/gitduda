import { expect, fixture, html, waitUntil } from '@open-wc/testing'
import '../gn-terminal-panel.ts'
import { getTerminalSessions, handlePtyExit, resetTerminalsForTests } from '../../../services/terminal.service.ts'
import { repositoryStore, type OpenRepository } from '../../../stores/repository.store.ts'
import { settingsStore } from '../../../stores/settings.store.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import type { GnTerminalPanel } from '../gn-terminal-panel.ts'

/**
 * Embedded terminal panel tests (fixture-based). Only Tauri invoke is mocked.
 */

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>
const invokeCalls: Array<{ command: string; args?: unknown }> = []
let worktrees: unknown[] = []
let spawnError: string | null = null
let openTerminalError: string | null = null
let nextPtyId = 1
let cbId = 0
let clipboardText = ''
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

const mockInvoke: MockInvoke = (command, args) => {
  invokeCalls.push({ command, args })
  switch (command) {
    case 'pty_spawn': {
      if (spawnError) return Promise.reject(new Error(spawnError))
      const opts = (args as { options: { cwd: string } }).options
      return Promise.resolve({
        id: nextPtyId++,
        cwd: opts.cwd,
        program: '/bin/zsh',
        pid: 99,
        cols: 80,
        rows: 24,
        startedAt: 0,
      })
    }
    case 'open_terminal':
      if (openTerminalError) return Promise.reject(new Error(openTerminalError))
      return Promise.resolve(null)
    case 'get_worktrees':
      return Promise.resolve(worktrees)
    case 'plugin:notification|is_permission_granted':
      return Promise.resolve(false)
    default:
      return Promise.resolve(null)
  }
}

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => mockInvoke(command, args),
  transformCallback: () => cbId++,
}

const REPO = '/repo/main'

function calls(command: string) {
  return invokeCalls.filter(c => c.command === command)
}

function openRepos(...paths: string[]): void {
  repositoryStore.setState({
    openRepositories: paths.map(path => ({ repository: { path } }) as unknown as OpenRepository),
    activeIndex: paths.length ? 0 : -1,
  })
}

async function renderPanel(repoPath = REPO): Promise<GnTerminalPanel> {
  const el = await fixture<GnTerminalPanel>(html`
    <div style="height: 300px; width: 700px; display: flex; flex-direction: column;">
      <gn-terminal-panel .repositoryPath=${repoPath}></gn-terminal-panel>
    </div>
  `)
  const panel = el.querySelector('gn-terminal-panel')!
  await panel.updateComplete
  return panel
}

function tabs(panel: GnTerminalPanel): HTMLElement[] {
  return Array.from(panel.shadowRoot!.querySelectorAll<HTMLElement>('.tab'))
}

describe('gn-terminal-panel', () => {
  beforeEach(() => {
    invokeCalls.length = 0
    worktrees = []
    spawnError = null
    openTerminalError = null
    nextPtyId = 1
    clipboardText = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: () => Promise.resolve(clipboardText),
        writeText: (text: string) => {
          clipboardText = text
          return Promise.resolve()
        },
      },
    })
    uiStore.setState({ toasts: [] })
    openRepos(REPO, '/repo/other')
  })

  afterEach(() => {
    resetTerminalsForTests()
    openRepos()
  })

  after(() => {
    if (originalClipboard) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard)
    } else {
      delete (navigator as { clipboard?: Clipboard }).clipboard
    }
  })

  it('starts a first terminal in the repository root when opened', async () => {
    const panel = await renderPanel()
    await waitUntil(() => tabs(panel).length === 1, 'no terminal tab')

    const spawn = calls('pty_spawn')[0].args as { options: { cwd: string } }
    expect(spawn.options.cwd).to.equal(REPO)
    expect(tabs(panel)[0].classList.contains('active')).to.be.true
    expect(tabs(panel)[0].textContent).to.contain('main')
    // The xterm renders inside the panel.
    await waitUntil(() => panel.shadowRoot!.querySelector('.terminal-container .xterm'))
  })

  it('starts terminals with the shell chosen in Settings on Windows', async () => {
    const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent')
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      configurable: true,
    })
    settingsStore.getState().setTerminalShell('wsl')
    try {
      const panel = await renderPanel()
      await waitUntil(() => calls('pty_spawn').length === 1, 'no pty_spawn call')
      await panel.updateComplete
      const spawn = calls('pty_spawn')[0].args as { options: { shell?: string } }
      expect(spawn.options.shell).to.equal('wsl')
    } finally {
      settingsStore.getState().setTerminalShell('powershell')
      if (originalUserAgent) {
        Object.defineProperty(navigator, 'userAgent', originalUserAgent)
      } else {
        delete (navigator as unknown as Record<string, unknown>).userAgent
      }
    }
  })

  it('adds another tab with the + button and makes it active', async () => {
    const panel = await renderPanel()
    await waitUntil(() => tabs(panel).length === 1)

    panel.shadowRoot!.querySelector<HTMLButtonElement>('.new-terminal-btn')!.click()
    await waitUntil(() => tabs(panel).length === 2, 'second tab missing')
    await panel.updateComplete

    expect(calls('pty_spawn')).to.have.length(2)
    expect(tabs(panel)[1].classList.contains('active')).to.be.true
  })

  it('switches the visible terminal when a tab is clicked', async () => {
    const panel = await renderPanel()
    await waitUntil(() => tabs(panel).length === 1)
    await panel.newTerminal()
    await panel.updateComplete

    tabs(panel)[0].click()
    await panel.updateComplete
    expect(tabs(panel)[0].getAttribute('aria-selected')).to.equal('true')
    const [first] = getTerminalSessions(REPO)
    expect(panel.shadowRoot!.querySelector('.terminal-container')!.contains(first.host)).to.be.true
  })

  it('closing a tab kills its shell and shows the empty state after the last one', async () => {
    const panel = await renderPanel()
    await waitUntil(() => tabs(panel).length === 1)

    panel.shadowRoot!.querySelector<HTMLButtonElement>('.tab-close')!.click()
    await waitUntil(() => tabs(panel).length === 0, 'tab not removed')
    await panel.updateComplete

    expect(calls('pty_kill').map(c => c.args)).to.deep.equal([{ id: 1 }])
    const empty = panel.shadowRoot!.querySelector('.empty-state')
    expect(empty?.textContent).to.contain('No terminals open')
    // Closing the last tab must not respawn a shell on its own.
    expect(calls('pty_spawn')).to.have.length(1)

    empty!.querySelector('button')!.click()
    await waitUntil(() => tabs(panel).length === 1, 'New Terminal button did nothing')
  })

  it('marks an exited session on its tab', async () => {
    const panel = await renderPanel()
    await waitUntil(() => tabs(panel).length === 1)
    handlePtyExit({ id: 1, exitCode: 2 })
    await panel.updateComplete
    const tab = tabs(panel)[0]
    expect(tab.classList.contains('exited')).to.be.true
    expect(tab.title).to.contain('exited with code 2')
  })

  it('shows an error toast and a failed tab when the shell cannot start', async () => {
    spawnError = 'Failed to start /bin/zsh: No such file'
    const panel = await renderPanel()
    await waitUntil(() => uiStore.getState().toasts.some(t => t.type === 'error'), 'no toast')

    const toast = uiStore.getState().toasts.find(t => t.type === 'error')!
    expect(toast.message).to.contain('Could not start terminal')
    expect(toast.message).to.contain('No such file')
    await panel.updateComplete
    expect(tabs(panel)[0].classList.contains('failed')).to.be.true
  })

  it('offers worktrees as the directory for new terminals', async () => {
    worktrees = [
      { path: REPO, branch: 'main', isMain: true, isBare: false, isPrunable: false, isLocked: false, headOid: null, lockReason: null },
      { path: '/wt/feature', branch: 'feature', isMain: false, isBare: false, isPrunable: false, isLocked: false, headOid: null, lockReason: null },
      { path: '/wt/stale', branch: 'stale', isMain: false, isBare: false, isPrunable: true, isLocked: false, headOid: null, lockReason: null },
    ]
    const panel = await renderPanel()
    await waitUntil(() => panel.shadowRoot!.querySelector('.cwd-select'), 'no worktree picker')

    const select = panel.shadowRoot!.querySelector<HTMLSelectElement>('.cwd-select')!
    const values = Array.from(select.options).map(o => o.value)
    expect(values).to.deep.equal([REPO, '/wt/feature'])

    select.value = '/wt/feature'
    select.dispatchEvent(new Event('change'))
    await panel.newTerminal()

    const last = calls('pty_spawn').at(-1)!.args as { options: { cwd: string } }
    expect(last.options.cwd).to.equal('/wt/feature')
  })

  it('hides the worktree picker when there is only one place to open a shell', async () => {
    worktrees = [{ path: REPO, branch: 'main', isMain: true, isBare: false, isPrunable: false, isLocked: false, headOid: null, lockReason: null }]
    const panel = await renderPanel()
    await waitUntil(() => calls('get_worktrees').length === 1)
    await panel.updateComplete
    expect(panel.shadowRoot!.querySelector('.cwd-select')).to.be.null
  })

  it('shows only the active repository terminals and keeps others running', async () => {
    const panel = await renderPanel()
    await waitUntil(() => tabs(panel).length === 1)

    panel.repositoryPath = '/repo/other'
    await waitUntil(() => calls('pty_spawn').length === 2, 'other repo got no terminal')
    await panel.updateComplete
    expect(tabs(panel)).to.have.length(1)
    expect(getTerminalSessions(REPO)).to.have.length(1)
    expect(calls('pty_kill')).to.have.length(0)

    panel.repositoryPath = REPO
    await panel.updateComplete
    // Coming back reuses the existing shell rather than starting another.
    expect(calls('pty_spawn')).to.have.length(2)
    expect(tabs(panel)).to.have.length(1)
  })

  it('dispatches close from the hide button without killing shells', async () => {
    const panel = await renderPanel()
    await waitUntil(() => tabs(panel).length === 1)
    let closed = false
    panel.addEventListener('close', () => (closed = true))
    panel.shadowRoot!.querySelector<HTMLButtonElement>('.close-panel-btn')!.click()
    expect(closed).to.be.true
    expect(calls('pty_kill')).to.have.length(0)
  })

  it('opens a terminal menu with Paste but not Copy when nothing is selected', async () => {
    const panel = await renderPanel()
    await waitUntil(() => tabs(panel).length === 1)
    const container = panel.shadowRoot!.querySelector<HTMLElement>('.terminal-container')!

    container.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true, clientX: 40, clientY: 60 }))
    await panel.updateComplete

    expect(panel.shadowRoot!.querySelector('.terminal-context-menu')).to.exist
    expect(panel.shadowRoot!.querySelector('.copy-terminal-selection')).to.be.null
    expect(panel.shadowRoot!.querySelector('.paste-into-terminal')?.textContent).to.equal('Paste')
  })

  it('copies selected terminal text from the context menu', async () => {
    const panel = await renderPanel()
    await waitUntil(() => tabs(panel).length === 1)
    const [session] = getTerminalSessions(REPO)
    session.term.hasSelection = () => true
    session.term.getSelection = () => 'right-click copy'
    const container = panel.shadowRoot!.querySelector<HTMLElement>('.terminal-container')!

    container.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true }))
    await panel.updateComplete
    panel.shadowRoot!.querySelector<HTMLButtonElement>('.copy-terminal-selection')!.click()

    await waitUntil(() => clipboardText === 'right-click copy')
    expect(panel.shadowRoot!.querySelector('.terminal-context-menu')).to.be.null
    expect(calls('pty_write')).to.have.length(0)
  })

  it('pastes into the terminal from the context menu', async () => {
    const panel = await renderPanel()
    await waitUntil(() => tabs(panel).length === 1)
    clipboardText = 'echo pasted'
    const container = panel.shadowRoot!.querySelector<HTMLElement>('.terminal-container')!

    container.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true }))
    await panel.updateComplete
    panel.shadowRoot!.querySelector<HTMLButtonElement>('.paste-into-terminal')!.click()

    await waitUntil(() => calls('pty_write').length > 0, 'paste did not reach the PTY')
    expect(
      calls('pty_write')
        .map(c => (c.args as { data: string }).data)
        .join(''),
    ).to.equal('echo pasted')
    expect(panel.shadowRoot!.querySelector('.terminal-context-menu')).to.be.null
  })

  it('opens an external terminal via icon button with tooltip and reports errors', async () => {
    const panel = await renderPanel()
    await waitUntil(() => tabs(panel).length === 1)

    const btn = panel.shadowRoot!.querySelector<HTMLButtonElement>('.open-external-terminal-btn')!
    expect(btn).to.exist
    expect(btn.title).to.equal('External Terminal')
    expect(btn.getAttribute('aria-label')).to.equal('External Terminal')
    expect(btn.textContent!.trim()).to.equal('')
    expect(btn.querySelector('svg')).to.exist

    btn.click()
    await waitUntil(() => calls('open_terminal').length === 1)
    expect(calls('open_terminal')[0].args).to.deep.equal({ path: REPO })

    openTerminalError = 'Terminal launch failed'
    btn.click()
    await waitUntil(() => uiStore.getState().toasts.some(t => t.type === 'error'))
    expect(uiStore.getState().toasts.find(t => t.type === 'error')!.message).to.contain('Terminal launch failed')
  })
})
