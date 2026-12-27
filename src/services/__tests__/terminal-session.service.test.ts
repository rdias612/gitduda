import { expect, waitUntil } from '@open-wc/testing'
import { repositoryStore, type OpenRepository } from '../../stores/repository.store.ts'
import { settingsStore } from '../../stores/settings.store.ts'
import { uiStore } from '../../stores/ui.store.ts'
import {
  attachTerminalSession,
  closeTerminalSession,
  createTerminalSession,
  DEFAULT_TERMINAL_SCROLLBACK,
  getPendingTerminalStatsForTests,
  getTerminalSessions,
  handlePtyExit,
  handlePtyOutput,
  handleTerminalClipboardKeyEvent,
  MAX_TERMINAL_SESSIONS,
  PENDING_OUTPUT_MAX_BYTES,
  resetTerminalsForTests,
  shellPreference,
  subscribeTerminals,
  type CreateTerminalOptions,
  type TerminalSession,
} from '../terminal.service.ts'

async function createRequiredSession(options: CreateTerminalOptions): Promise<TerminalSession> {
  const session = await createTerminalSession(options)
  expect(session).to.not.be.null
  return session!
}

// Mock the Tauri IPC bridge before importing anything that reaches for it.
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>
const invokeCalls: Array<{ command: string; args?: unknown }> = []
let spawnResult: unknown = null
let spawnError: string | null = null
let nextPtyId = 1
let cbId = 0
let clipboardText = ''
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

const tauriInternals: { invoke: MockInvoke; transformCallback: () => number } = {
  invoke: (command: string, args?: unknown) => {
    invokeCalls.push({ command, args })
    if (command === 'pty_spawn') {
      if (spawnError) return Promise.reject(new Error(spawnError))
      const opts = (args as { options: { cwd: string; cols: number; rows: number } }).options
      return Promise.resolve(
        spawnResult ?? {
          id: nextPtyId++,
          cwd: opts.cwd,
          program: '/bin/bash',
          pid: 1234,
          cols: opts.cols,
          rows: opts.rows,
          startedAt: 0,
        },
      )
    }
    return Promise.resolve(null)
  },
  transformCallback: () => cbId++,
}
;(globalThis as unknown as { __TAURI_INTERNALS__: typeof tauriInternals }).__TAURI_INTERNALS__ = tauriInternals

function openRepos(...paths: string[]): void {
  repositoryStore.setState({
    openRepositories: paths.map(path => ({ repository: { path } }) as unknown as OpenRepository),
    activeIndex: paths.length > 0 ? 0 : -1,
  })
}

function calls(command: string) {
  return invokeCalls.filter(c => c.command === command)
}

/** Text currently in the terminal's active buffer. */
function bufferText(session: { term: { buffer: { active: { length: number; getLine: (i: number) => { translateToString: (t?: boolean) => string } | undefined } } } }): string {
  const buf = session.term.buffer.active
  const lines: string[] = []
  for (let i = 0; i < buf.length; i++) {
    lines.push(buf.getLine(i)?.translateToString(true) ?? '')
  }
  return lines.join('\n')
}

/** xterm parses writes asynchronously. */
async function flushWrites(session: { term: { write: (d: string, cb?: () => void) => void } }): Promise<void> {
  await new Promise<void>(r => session.term.write('', r))
}

describe('terminal.service', () => {
  beforeEach(() => {
    invokeCalls.length = 0
    spawnResult = null
    spawnError = null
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
    openRepos('/repo/a', '/repo/b')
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

  it('spawns a PTY in the repository root with camelCase options', async () => {
    const session = await createRequiredSession({ repoPath: '/repo/a' })

    const [spawn] = calls('pty_spawn')
    const opts = (spawn.args as { options: Record<string, unknown> }).options
    expect(opts.cwd).to.equal('/repo/a')
    expect(opts.cols).to.be.a('number')
    expect(opts.rows).to.be.a('number')
    expect(session.status).to.equal('running')
    expect(session.ptyId).to.equal(1)
    expect(session.program).to.equal('/bin/bash')
    expect(session.label).to.equal('a')
  })

  it('spawns in a chosen worktree and numbers labels per repository', async () => {
    await createRequiredSession({ repoPath: '/repo/a' })
    const second = await createRequiredSession({ repoPath: '/repo/a', cwd: '/wt/feature' })
    expect((calls('pty_spawn')[1].args as { options: { cwd: string } }).options.cwd).to.equal('/wt/feature')
    expect(second.label).to.equal('feature (2)')
    expect(getTerminalSessions('/repo/a')).to.have.length(2)
    expect(getTerminalSessions('/repo/b')).to.have.length(0)
  })

  it('passes an explicit command through to the backend', async () => {
    await createRequiredSession({ repoPath: '/repo/a', command: ['claude', '--help'] })
    const opts = (calls('pty_spawn')[0].args as { options: { command: string[] } }).options
    expect(opts.command).to.deep.equal(['claude', '--help'])
  })

  it('marks a session failed and shows the reason when spawn fails', async () => {
    spawnError = 'Invalid path: /gone'
    const session = await createRequiredSession({ repoPath: '/repo/a', cwd: '/gone' })
    expect(session.status).to.equal('failed')
    expect(session.error).to.contain('Invalid path')
    attachTerminalSession(session, document.body.appendChild(document.createElement('div')))
    await flushWrites(session)
    expect(bufferText(session)).to.contain('Invalid path')
  })

  it('writes backend output into the matching terminal only', async () => {
    const a = await createRequiredSession({ repoPath: '/repo/a' })
    const b = await createRequiredSession({ repoPath: '/repo/b' })
    const host = document.body.appendChild(document.createElement('div'))
    attachTerminalSession(a, host)

    handlePtyOutput({ id: a.ptyId!, data: 'hello from a' })
    await flushWrites(a)
    await flushWrites(b)
    expect(bufferText(a)).to.contain('hello from a')
    expect(bufferText(b)).to.not.contain('hello from a')
  })

  it('replays output and exit that arrive before spawn resolves', async () => {
    // The backend can start streaming before the IPC reply carrying the id.
    handlePtyOutput({ id: 1, data: 'early prompt$ ' })
    handlePtyExit({ id: 1, exitCode: 0 })
    const session = await createRequiredSession({ repoPath: '/repo/a' })
    await flushWrites(session)
    expect(bufferText(session)).to.contain('early prompt$')
    expect(session.status).to.equal('exited')
    expect(session.exitCode).to.equal(0)
  })

  it('marks a session exited, prints the exit code, and notifies listeners', async () => {
    const session = await createRequiredSession({ repoPath: '/repo/a' })
    let notified = 0
    const unsubscribe = subscribeTerminals(() => notified++)
    handlePtyExit({ id: session.ptyId!, exitCode: 130 })
    await flushWrites(session)
    unsubscribe()

    expect(session.status).to.equal('exited')
    expect(bufferText(session)).to.contain('exited with code 130')
    expect(notified).to.be.greaterThan(0)
  })

  it('sends typed input to the PTY while running, and not after exit', async () => {
    const session = await createRequiredSession({ repoPath: '/repo/a' })
    session.term.input('ls\r')
    expect(calls('pty_write').map(c => c.args)).to.deep.equal([{ id: session.ptyId, data: 'ls\r' }])

    handlePtyExit({ id: session.ptyId!, exitCode: 0 })
    session.term.input('x')
    expect(calls('pty_write')).to.have.length(1)
  })

  it('copies a selected terminal range for Ctrl+C instead of sending SIGINT', async () => {
    const session = await createRequiredSession({ repoPath: '/repo/a' })
    session.term.hasSelection = () => true
    session.term.getSelection = () => 'selected output'
    const event = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true, composed: true })

    expect(handleTerminalClipboardKeyEvent(session, event)).to.be.false
    expect(event.defaultPrevented).to.be.true
    await waitUntil(() => clipboardText === 'selected output')
    expect(calls('pty_write')).to.have.length(0)
  })

  it('leaves Ctrl+C to xterm when there is no selection', async () => {
    const session = await createRequiredSession({ repoPath: '/repo/a' })
    const event = new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true, cancelable: true, composed: true })

    expect(handleTerminalClipboardKeyEvent(session, event)).to.be.true
    expect(event.defaultPrevented).to.be.false

    session.term.input('\x03')
    expect(calls('pty_write')[0].args).to.deep.equal({ id: session.ptyId, data: '\x03' })
  })

  it('pastes clipboard text through xterm for Ctrl+V', async () => {
    const session = await createRequiredSession({ repoPath: '/repo/a' })
    clipboardText = 'git status\r\n'
    const event = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, cancelable: true, composed: true })

    expect(handleTerminalClipboardKeyEvent(session, event)).to.be.false
    expect(event.defaultPrevented).to.be.true
    await waitUntil(() => calls('pty_write').length > 0, 'clipboard was not pasted')
    expect(
      calls('pty_write')
        .map(c => (c.args as { data: string }).data)
        .join(''),
    ).to.contain('git status')
  })

  it('kills a running session when it is closed', async () => {
    const session = await createRequiredSession({ repoPath: '/repo/a' })
    await closeTerminalSession(session.key)
    expect(calls('pty_kill').map(c => c.args)).to.deep.equal([{ id: session.ptyId }])
    expect(getTerminalSessions('/repo/a')).to.have.length(0)
  })

  it('does not kill an already-exited session when closing it', async () => {
    const session = await createRequiredSession({ repoPath: '/repo/a' })
    handlePtyExit({ id: session.ptyId!, exitCode: 0 })
    await closeTerminalSession(session.key)
    expect(calls('pty_kill')).to.have.length(0)
  })

  it('terminates the sessions of a repository tab when that tab closes', async () => {
    const a = await createRequiredSession({ repoPath: '/repo/a' })
    await createRequiredSession({ repoPath: '/repo/b' })

    openRepos('/repo/b')
    await waitUntil(() => calls('pty_kill').length === 1, 'session of closed tab not killed')

    expect(calls('pty_kill')[0].args).to.deep.equal({ id: a.ptyId })
    expect(getTerminalSessions('/repo/a')).to.have.length(0)
    expect(getTerminalSessions('/repo/b')).to.have.length(1)
  })

  it('resizes the PTY to the fitted terminal size when attached', async () => {
    const session = await createRequiredSession({ repoPath: '/repo/a' })
    const host = document.body.appendChild(document.createElement('div'))
    host.style.width = '600px'
    host.style.height = '300px'
    attachTerminalSession(session, host)
    const resizes = calls('pty_resize')
    expect(resizes.length).to.be.greaterThan(0)
    const last = resizes.at(-1)!.args as { id: number; cols: number; rows: number }
    expect(last.id).to.equal(session.ptyId)
    expect(last.cols).to.equal(session.term.cols)
    expect(last.rows).to.equal(session.term.rows)
    host.remove()
  })

  describe('terminal shell preference', () => {
    const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'
    let originalUserAgent: PropertyDescriptor | undefined

    function setUserAgent(ua: string): void {
      Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true })
    }

    beforeEach(() => {
      originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent')
      settingsStore.getState().setTerminalShell('powershell')
    })

    afterEach(() => {
      settingsStore.getState().setTerminalShell('powershell')
      if (originalUserAgent) {
        Object.defineProperty(navigator, 'userAgent', originalUserAgent)
      } else {
        delete (navigator as unknown as Record<string, unknown>).userAgent
      }
    })

    it('returns the shell only on Windows', () => {
      expect(shellPreference('wsl', 'windows')).to.equal('wsl')
      expect(shellPreference('cmd', 'windows')).to.equal('cmd')
      expect(shellPreference('powershell', 'windows')).to.equal('powershell')
      expect(shellPreference('wsl', 'linux')).to.be.undefined
      expect(shellPreference('wsl', 'macos')).to.be.undefined
    })

    it('sends the configured shell on Windows when useShellSetting is set', async () => {
      setUserAgent(WINDOWS_UA)
      settingsStore.getState().setTerminalShell('wsl')

      await createRequiredSession({ repoPath: '/repo/a', useShellSetting: true })
      const opts = (calls('pty_spawn')[0].args as { options: { shell?: string } }).options
      expect(opts.shell).to.equal('wsl')
    })

    it('omits the configured shell on Linux even when useShellSetting is set', async () => {
      setUserAgent(LINUX_UA)
      settingsStore.getState().setTerminalShell('wsl')

      await createRequiredSession({ repoPath: '/repo/a', useShellSetting: true })
      const opts = (calls('pty_spawn')[0].args as { options: { shell?: string } }).options
      expect(opts.shell).to.be.undefined
    })

    it('omits the shell without useShellSetting and lets explicit command win', async () => {
      setUserAgent(WINDOWS_UA)
      settingsStore.getState().setTerminalShell('wsl')

      await createRequiredSession({ repoPath: '/repo/a' })
      const plainOpts = (calls('pty_spawn')[0].args as { options: { shell?: string } }).options
      expect(plainOpts.shell).to.be.undefined

      await createRequiredSession({ repoPath: '/repo/a', command: ['claude', '--help'], useShellSetting: true })
      const cmdOpts = (calls('pty_spawn')[1].args as { options: { shell?: string } }).options
      expect(cmdOpts.shell).to.be.undefined
    })

    it('prints a fallback notice only when the backend started a different shell', async () => {
      setUserAgent(WINDOWS_UA)
      spawnResult = {
        id: 1,
        cwd: '/repo/a',
        program: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        requestedShell: 'wsl',
        shell: 'powershell',
        pid: 1234,
        cols: 80,
        rows: 24,
        startedAt: 0,
      }

      const fallbackSession = await createRequiredSession({ repoPath: '/repo/a', useShellSetting: true })
      await flushWrites(fallbackSession)
      expect(bufferText(fallbackSession)).to.contain('WSL is not available')

      spawnResult = {
        id: 2,
        cwd: '/repo/a',
        program: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        requestedShell: 'powershell',
        shell: 'powershell',
        pid: 1235,
        cols: 80,
        rows: 24,
        startedAt: 0,
      }

      const normalSession = await createRequiredSession({ repoPath: '/repo/a', useShellSetting: true })
      await flushWrites(normalSession)
      expect(bufferText(normalSession)).to.not.contain('WSL is not available')
      expect(bufferText(normalSession)).to.not.contain('PowerShell was not found')
    })
  })

  describe('PR 4 memory bounds & D5 terminal limits', () => {
    it('uses DEFAULT_TERMINAL_SCROLLBACK (1500) and disables cursorBlink on exit (D5)', async () => {
      const session = await createRequiredSession({ repoPath: '/repo/a' })
      expect(DEFAULT_TERMINAL_SCROLLBACK).to.equal(1500)
      expect(session.term.options.scrollback).to.equal(1500)
      expect(session.term.options.cursorBlink).to.equal(true)

      handlePtyExit({ id: session.ptyId!, exitCode: 0 })
      expect(session.status).to.equal('exited')
      expect(session.term.options.cursorBlink).to.equal(false)
    })

    it('drops late pty-output and pty-exit after closeTerminalSession so pending buffers stay empty', async () => {
      const session = await createRequiredSession({ repoPath: '/repo/a' })
      const ptyId = session.ptyId!
      await closeTerminalSession(session.key)

      handlePtyOutput({ id: ptyId, data: 'late output after close' })
      handlePtyExit({ id: ptyId, exitCode: 0 })

      const stats = getPendingTerminalStatsForTests()
      expect(stats.pendingOutputSize).to.equal(0)
      expect(stats.pendingExitSize).to.equal(0)
      expect(stats.pendingOutputBytes).to.equal(0)
    })

    it('caps pendingOutput per PTY at 256 KiB (PENDING_OUTPUT_MAX_BYTES)', () => {
      expect(PENDING_OUTPUT_MAX_BYTES).to.equal(256 * 1024)
      const chunk = 'x'.repeat(100 * 1024)
      handlePtyOutput({ id: 999, data: chunk })
      handlePtyOutput({ id: 999, data: chunk })
      handlePtyOutput({ id: 999, data: chunk })
      handlePtyOutput({ id: 999, data: chunk })

      const stats = getPendingTerminalStatsForTests()
      expect(stats.pendingOutputSize).to.equal(1)
      expect(stats.pendingOutputBytes).to.be.at.most(PENDING_OUTPUT_MAX_BYTES)
    })

    it('enforces MAX_TERMINAL_SESSIONS (8) with a friendly warning toast (D5)', async () => {
      expect(MAX_TERMINAL_SESSIONS).to.equal(8)
      uiStore.setState({ toasts: [] })

      for (let i = 0; i < MAX_TERMINAL_SESSIONS; i++) {
        const s = await createTerminalSession({ repoPath: '/repo/a' })
        expect(s).to.not.be.null
      }

      const ninth = await createTerminalSession({ repoPath: '/repo/a' })
      expect(ninth).to.be.null
      expect(getTerminalSessions('/repo/a')).to.have.length(MAX_TERMINAL_SESSIONS)
      const warning = uiStore.getState().toasts.find(t => t.type === 'warning')
      expect(warning?.message).to.contain(String(MAX_TERMINAL_SESSIONS))
    })
  })
})
