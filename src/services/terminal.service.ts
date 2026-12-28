/**
 * Embedded terminal sessions (roadmap 4.6, issue #628).
 *
 * Each session pairs an xterm.js `Terminal` with a backend PTY started by
 * `pty_spawn`. Sessions live HERE rather than in the panel component so that
 * hiding the panel or switching repository tabs never kills a running shell or
 * loses its scrollback: the panel only attaches a session's host element while
 * it is visible.
 *
 * A repository tab owns its sessions — closing the tab terminates them, so no
 * shell outlives the repository it was opened for.
 */

import { msg, str } from '@lit/localize'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { repositoryStore } from '../stores/repository.store.ts'
import { settingsStore } from '../stores/settings.store.ts'
import type { TerminalShell } from '../types/api.types.ts'
import { getPlatform, type Platform } from '../utils/platform.ts'
import { copyToClipboard } from './git/ai-workspace.ts'
import { showToast } from './notification.service.ts'
import { invokeCommand } from './tauri-api.ts'

export type TerminalStatus = 'starting' | 'running' | 'exited' | 'failed'

/** Default xterm.js scrollback lines (decision D5). */
export const DEFAULT_TERMINAL_SCROLLBACK = 1500
/** Maximum simultaneous embedded terminal sessions per window (decision D5). */
export const MAX_TERMINAL_SESSIONS = 8
/** Per-PTY byte cap for output buffered before `pty_spawn` resolves. */
export const PENDING_OUTPUT_MAX_BYTES = 256 * 1024
/** TTL for orphaned pending output/exit entries before eviction. */
export const PENDING_OUTPUT_TTL_MS = 30_000
const MAX_CLOSED_PTY_IDS = 256

/** Backend description of a running session (`PtySessionInfo`). */
export interface PtySessionInfo {
  id: number
  cwd: string
  program: string
  /**
   * Shell preference this session was started from. Undefined for an explicit
   * `command` and on systems that always start the login shell.
   */
  requestedShell?: TerminalShell
  /**
   * Shell that is actually running. Undefined whenever `requestedShell` is;
   * differs from it when the preferred shell is not available.
   */
  shell?: TerminalShell
  pid: number | null
  cols: number
  rows: number
  startedAt: number
}

export interface PtyOutputPayload {
  id: number
  data: string
}

export interface PtyExitPayload {
  id: number
  exitCode: number | null
}

export interface TerminalSession {
  /** Stable frontend key (the backend id is unknown until spawn resolves). */
  key: string
  /** Backend PTY id, once started. */
  ptyId: number | null
  /** Repository tab that owns the session. */
  repoPath: string
  /** Directory the shell runs in (the repo root or one of its worktrees). */
  cwd: string
  label: string
  status: TerminalStatus
  exitCode: number | null
  error: string | null
  program: string | null
  term: Terminal
  fit: FitAddon
  /** Element xterm renders into; moved between containers by the panel. */
  host: HTMLDivElement
  opened: boolean
}

export interface CreateTerminalOptions {
  repoPath: string
  cwd?: string
  label?: string
  /** Program and arguments to run instead of the user's shell. */
  command?: string[]
  /** Start the shell chosen in Settings instead of the platform default; only for interactive user terminals. */
  useShellSetting?: boolean
  /** Explicit shell preference, taking precedence over the setting; ignored when `command` is given (used by agent sessions to pin cmd). */
  shell?: TerminalShell
  /** Extra environment variables for the session. */
  env?: Record<string, string>
}

type Listener = () => void

interface PendingOutputEntry {
  chunks: string[]
  bytes: number
  updatedAt: number
}

interface PendingExitEntry {
  exitCode: number | null
  updatedAt: number
}

const sessions: TerminalSession[] = []
const listeners = new Set<Listener>()
/** Output/exit that arrived before `pty_spawn` resolved with the id. */
const pendingOutput = new Map<number, PendingOutputEntry>()
const pendingExit = new Map<number, PendingExitEntry>()
/** PTY ids already closed or cancelled; late events for these are discarded. */
const closedPtyIds = new Set<number>()
/** Last `{ cols, rows }` synced to the backend per session to avoid redundant `pty_resize` IPCs. */
const lastSyncedSize = new WeakMap<TerminalSession, { cols: number; rows: number }>()
const textEncoder = new TextEncoder()
let keyCounter = 0
let eventUnlisteners: UnlistenFn[] = []
let eventsStarting: Promise<void> | null = null
let unsubscribeRepos: (() => void) | null = null
const CLIPBOARD_READ_TIMEOUT_MS = 2000

function markPtyClosed(id: number): void {
  closedPtyIds.add(id)
  if (closedPtyIds.size > MAX_CLOSED_PTY_IDS) {
    const oldest = closedPtyIds.values().next().value
    if (oldest !== undefined) closedPtyIds.delete(oldest)
  }
  pendingOutput.delete(id)
  pendingExit.delete(id)
}

function pruneExpiredPending(now: number): void {
  for (const [id, entry] of pendingOutput) {
    if (now - entry.updatedAt > PENDING_OUTPUT_TTL_MS) {
      pendingOutput.delete(id)
    }
  }
  for (const [id, entry] of pendingExit) {
    if (now - entry.updatedAt > PENDING_OUTPUT_TTL_MS) {
      pendingExit.delete(id)
    }
  }
}

function truncateTailToBytes(data: string, maxBytes: number): { text: string; bytes: number } {
  const encoded = textEncoder.encode(data)
  if (encoded.byteLength <= maxBytes) {
    return { text: data, bytes: encoded.byteLength }
  }
  const sliced = encoded.subarray(encoded.byteLength - maxBytes)
  const text = new TextDecoder('utf-8', { fatal: false }).decode(sliced)
  return { text, bytes: textEncoder.encode(text).byteLength }
}

function notify(): void {
  for (const listener of listeners) listener()
}

function isPrimaryClipboardShortcut(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
}

/** Handle copy/paste before xterm or global shortcuts process the key. */
export function handleTerminalClipboardKeyEvent(session: TerminalSession, event: KeyboardEvent): boolean {
  if (event.type !== 'keydown' || !isPrimaryClipboardShortcut(event)) return true

  const key = event.key.toLowerCase()
  if (key === 'c' && session.term.hasSelection()) {
    event.preventDefault()
    event.stopPropagation()
    void copyTerminalSelection(session)
    return false
  }
  if (key === 'v') {
    event.preventDefault()
    event.stopPropagation()
    void pasteClipboardIntoTerminal(session)
    return false
  }
  return true
}

/** Copy the active xterm selection to the system clipboard. */
export async function copyTerminalSelection(session: TerminalSession): Promise<boolean> {
  if (!session.term.hasSelection()) return false
  const selection = session.term.getSelection()
  if (!selection) return false

  const result = await copyToClipboard(selection)
  if (!result.success) {
    showToast(result.error?.message ?? 'Failed to copy terminal selection', 'error')
    return false
  }
  return true
}

/** Read the system clipboard and paste it through xterm's paste pipeline. */
export async function pasteClipboardIntoTerminal(session: TerminalSession): Promise<boolean> {
  if (session.status !== 'running' || session.ptyId === null) {
    showToast('The terminal is not running', 'error')
    return false
  }
  if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
    showToast('Clipboard access is not available', 'error')
    return false
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const text = await Promise.race<string | undefined>([
      navigator.clipboard.readText(),
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), CLIPBOARD_READ_TIMEOUT_MS)
      }),
    ])
    if (text === undefined) {
      showToast('Timed out while reading the clipboard', 'error')
      return false
    }
    session.term.paste(text)
    return true
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : ''
    showToast(`Failed to paste into terminal${detail}`, 'error')
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Subscribe to session list / status changes. Returns an unsubscribe. */
export function subscribeTerminals(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Sessions owned by a repository tab, in creation order. */
export function getTerminalSessions(repoPath?: string): TerminalSession[] {
  return repoPath ? sessions.filter(s => s.repoPath === repoPath) : [...sessions]
}

export function getTerminalSession(key: string): TerminalSession | undefined {
  return sessions.find(s => s.key === key)
}

function findByPtyId(id: number): TerminalSession | undefined {
  return sessions.find(s => s.ptyId === id)
}

/** Feed backend output into its terminal (exported for tests). */
export function handlePtyOutput(payload: PtyOutputPayload): void {
  if (closedPtyIds.has(payload.id)) return
  const session = findByPtyId(payload.id)
  if (session) {
    session.term.write(payload.data)
    return
  }
  const now = Date.now()
  pruneExpiredPending(now)
  const entry = pendingOutput.get(payload.id) ?? { chunks: [], bytes: 0, updatedAt: now }
  const { text, bytes } = truncateTailToBytes(payload.data, PENDING_OUTPUT_MAX_BYTES)
  while (entry.chunks.length > 0 && entry.bytes + bytes > PENDING_OUTPUT_MAX_BYTES) {
    const dropped = entry.chunks.shift()!
    entry.bytes -= textEncoder.encode(dropped).byteLength
  }
  if (bytes > 0 || text.length === 0) {
    entry.chunks.push(text)
    entry.bytes += bytes
  }
  entry.updatedAt = now
  pendingOutput.set(payload.id, entry)
}

/** Mark a session as exited (exported for tests). */
export function handlePtyExit(payload: PtyExitPayload): void {
  if (closedPtyIds.has(payload.id)) return
  const session = findByPtyId(payload.id)
  if (!session) {
    const now = Date.now()
    pruneExpiredPending(now)
    pendingExit.set(payload.id, { exitCode: payload.exitCode, updatedAt: now })
    return
  }
  markExited(session, payload.exitCode)
}

function markExited(session: TerminalSession, exitCode: number | null): void {
  if (session.status === 'exited') return
  session.status = 'exited'
  session.exitCode = exitCode
  // Stop the cursor blink timer on exited terminals (decision D5).
  session.term.options.cursorBlink = false
  const detail = exitCode === null ? 'terminated' : `exited with code ${exitCode}`
  session.term.write(`\r\n\x1b[2m[Process ${detail}]\x1b[0m\r\n`)
  notify()
}

function shellFallbackNotice(requested: TerminalShell, launched: TerminalShell): string | null {
  if (requested === launched) return null
  if (requested === 'wsl') {
    return msg('WSL is not available on this machine, so this terminal opened another shell instead. Install WSL or choose another shell in the Behavior settings.')
  }
  return msg('PowerShell was not found on this machine, so this terminal runs the Command Prompt instead.')
}

/** Start listening for backend PTY events. Idempotent. */
export async function startTerminalEvents(): Promise<void> {
  ensureRepoWatch()
  if (eventUnlisteners.length > 0) return
  if (eventsStarting) return eventsStarting
  eventsStarting = Promise.all([listen<PtyOutputPayload>('pty-output', e => handlePtyOutput(e.payload)), listen<PtyExitPayload>('pty-exit', e => handlePtyExit(e.payload))])
    .then(fns => {
      eventUnlisteners = fns
    })
    .catch(() => {
      // No Tauri event bridge (plain browser). Sessions still start; output
      // simply never arrives, which the panel shows as an empty terminal.
    })
    .finally(() => {
      eventsStarting = null
    })
  return eventsStarting
}

/** Close the sessions of repository tabs that are no longer open. */
function ensureRepoWatch(): void {
  if (unsubscribeRepos) return
  unsubscribeRepos = repositoryStore.subscribe((state, prevState) => {
    const repoListChanged = state.openRepositories.length !== prevState.openRepositories.length || state.openRepositories.some((r, idx) => r.repository.path !== prevState.openRepositories[idx]?.repository.path)
    if (!repoListChanged) return
    const open = new Set(state.openRepositories.map(r => r.repository.path))
    for (const session of [...sessions]) {
      if (!open.has(session.repoPath)) {
        void closeTerminalSession(session.key)
      }
    }
  })
}

/** xterm takes concrete values, not CSS variables: resolve app tokens now. */
function cssToken(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

function labelFor(cwd: string, repoPath: string): string {
  const base = cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd
  const count = sessions.filter(s => s.repoPath === repoPath).length + 1
  return count > 1 ? `${base} (${count})` : base
}

/**
 * Shell preference sent with a user terminal. The "Terminal Shell" setting
 * is Windows-only; elsewhere nothing is sent, so the backend payload is
 * exactly what it was before the setting existed.
 */
export function shellPreference(shell: TerminalShell, platform: Platform = getPlatform()): TerminalShell | undefined {
  return platform === 'windows' ? shell : undefined
}

/**
 * Create a session and start its PTY. Resolves once the backend has answered;
 * a failure leaves the session in the 'failed' state with the error shown in
 * the terminal so the user sees why, rather than an empty pane.
 *
 * Returns `null` (with a friendly toast) when the per-window session limit
 * (`MAX_TERMINAL_SESSIONS`) has already been reached.
 */
export async function createTerminalSession(options: CreateTerminalOptions): Promise<TerminalSession | null> {
  if (sessions.length >= MAX_TERMINAL_SESSIONS) {
    showToast(msg(str`Maximum of ${MAX_TERMINAL_SESSIONS} terminal sessions reached. Close an existing terminal to open a new one.`), 'warning')
    return null
  }

  await startTerminalEvents()

  if (sessions.length >= MAX_TERMINAL_SESSIONS) {
    showToast(msg(str`Maximum of ${MAX_TERMINAL_SESSIONS} terminal sessions reached. Close an existing terminal to open a new one.`), 'warning')
    return null
  }

  const cwd = options.cwd ?? options.repoPath
  const term = new Terminal({
    cursorBlink: true,
    fontFamily: cssToken('--font-family-mono', 'monospace'),
    fontSize: 13,
    scrollback: DEFAULT_TERMINAL_SCROLLBACK,
    theme: {
      background: cssToken('--color-bg-primary', '#1e1e1e'),
      foreground: cssToken('--color-text-primary', '#e4e4e4'),
    },
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  const host = document.createElement('div')
  host.className = 'terminal-host'

  const session: TerminalSession = {
    key: `term-${++keyCounter}`,
    ptyId: null,
    repoPath: options.repoPath,
    cwd,
    label: options.label ?? labelFor(cwd, options.repoPath),
    status: 'starting',
    exitCode: null,
    error: null,
    program: null,
    term,
    fit,
    host,
    opened: false,
  }
  sessions.push(session)
  notify()

  term.attachCustomKeyEventHandler(event => handleTerminalClipboardKeyEvent(session, event))
  term.onData(data => {
    if (session.status !== 'running' || session.ptyId === null) return
    void invokeCommand<void>('pty_write', { id: session.ptyId, data })
  })

  const shell = options.command === undefined ? (options.shell ?? (options.useShellSetting ? shellPreference(settingsStore.getState().terminalShell) : undefined)) : undefined

  const result = await invokeCommand<PtySessionInfo>('pty_spawn', {
    options: {
      cwd,
      cols: term.cols,
      rows: term.rows,
      command: options.command,
      shell,
      env: options.env,
    },
  })

  // Closed while the spawn was in flight: terminate what just started and
  // discard any buffered or late PTY events for this id.
  if (!sessions.includes(session)) {
    if (result.success && result.data) {
      markPtyClosed(result.data.id)
      void invokeCommand<void>('pty_kill', { id: result.data.id })
    }
    return session
  }

  if (!result.success || !result.data) {
    session.status = 'failed'
    session.error = result.error?.message ?? 'Failed to start terminal'
    term.write(`\x1b[31m${session.error}\x1b[0m\r\n`)
    notify()
    return session
  }

  closedPtyIds.delete(result.data.id)
  session.ptyId = result.data.id
  session.program = result.data.program
  session.status = 'running'

  if (result.data.requestedShell && result.data.shell) {
    const notice = shellFallbackNotice(result.data.requestedShell, result.data.shell)
    if (notice) {
      term.write(`\x1b[2m${notice}\x1b[0m\r\n`)
    }
  }

  const queued = pendingOutput.get(session.ptyId)
  if (queued) {
    pendingOutput.delete(session.ptyId)
    for (const chunk of queued.chunks) term.write(chunk)
  }
  if (pendingExit.has(session.ptyId)) {
    const entry = pendingExit.get(session.ptyId)
    pendingExit.delete(session.ptyId)
    markExited(session, entry?.exitCode ?? null)
  } else {
    notify()
  }
  // The panel may have attached and fitted the terminal before the id existed.
  syncSize(session)
  return session
}

/**
 * Render a session inside `container` (moving it there if it was elsewhere)
 * and fit it to the container's size.
 */
export function attachTerminalSession(session: TerminalSession, container: HTMLElement): void {
  if (session.host.parentElement !== container) {
    container.replaceChildren(session.host)
  }
  if (!session.opened) {
    session.term.open(session.host)
    session.opened = true
  }
  fitTerminalSession(session)
}

/** Fit a visible session to its container and tell the PTY its new size. */
export function fitTerminalSession(session: TerminalSession): void {
  if (!session.opened || !session.host.isConnected) return
  try {
    session.fit.fit()
  } catch {
    // Zero-sized container (panel collapsed mid-layout); try again next fit.
    return
  }
  syncSize(session)
}

function syncSize(session: TerminalSession): void {
  if (session.status !== 'running' || session.ptyId === null) return
  const cols = session.term.cols
  const rows = session.term.rows
  const prev = lastSyncedSize.get(session)
  if (prev && prev.cols === cols && prev.rows === rows) return
  lastSyncedSize.set(session, { cols, rows })
  void invokeCommand<void>('pty_resize', {
    id: session.ptyId,
    cols,
    rows,
  })
}

/**
 * Send text to a running session as if typed. Returns false when the session
 * is not running (still starting, exited or failed).
 */
export async function writeToTerminal(session: TerminalSession, data: string): Promise<boolean> {
  if (session.status !== 'running' || session.ptyId === null) return false
  const result = await invokeCommand<void>('pty_write', { id: session.ptyId, data })
  return result.success
}

/** Terminate (if running) and discard a session. */
export async function closeTerminalSession(key: string): Promise<void> {
  const index = sessions.findIndex(s => s.key === key)
  if (index === -1) return
  const [session] = sessions.splice(index, 1)
  if (session.ptyId !== null) {
    markPtyClosed(session.ptyId)
  }
  notify()
  if (session.ptyId !== null && session.status === 'running') {
    await invokeCommand<void>('pty_kill', { id: session.ptyId })
  }
  session.term.dispose()
  session.host.remove()
}

/** Test hook: inspect pending buffer counts and total buffered bytes. */
export function getPendingTerminalStatsForTests(): { pendingOutputSize: number; pendingExitSize: number; pendingOutputBytes: number } {
  let pendingOutputBytes = 0
  for (const entry of pendingOutput.values()) {
    pendingOutputBytes += entry.bytes
  }
  return {
    pendingOutputSize: pendingOutput.size,
    pendingExitSize: pendingExit.size,
    pendingOutputBytes,
  }
}

/** Test hook: drop every session and listener without touching the backend. */
export function resetTerminalsForTests(): void {
  for (const session of sessions.splice(0)) {
    session.term.dispose()
    session.host.remove()
  }
  pendingOutput.clear()
  pendingExit.clear()
  closedPtyIds.clear()
  listeners.clear()
  // The pty-output/pty-exit listeners stay attached: they are idempotent and
  // route by id, so a fresh test simply never matches a stale session.
  unsubscribeRepos?.()
  unsubscribeRepos = null
  keyCounter = 0
}
