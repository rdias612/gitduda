// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html, waitUntil } from '@open-wc/testing'
import type { BinaryDiffInfo, DiffFile, DiffHunk, DiffLine, StatusEntry } from '../../../types/git.types.ts'
import type { GnDiffView } from '../gn-diff-view.ts'
// Import the actual component — registers <gn-diff-view> custom element
import '../gn-diff-view.ts'
import { settingsStore } from '../../../stores/settings.store.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import { installAutoConfirmDialogs, type AutoConfirmDialogsController } from '../../../test-utils/confirm-dialog.ts'
import { releaseRefOp, resetRefOpLocks, tryAcquireRefOp } from '../../../utils/ref-lock.ts'
import { DIFF_LINE_HEIGHT } from '../diff-virtual-scroll.ts'
import { computeWordDiff, WORD_DIFF_MAX_CELLS } from '../gn-diff-view.ts'

/**
 * Unit tests for gn-diff-view component.
 *
 * Renders the REAL gn-diff-view component, mocks only the Tauri invoke
 * layer, and verifies the actual component behavior and DOM output.
 */

// ── Tauri mock (must be set before any imports) ────────────────────────────
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
const invokeHistory: Array<{ command: string; args?: unknown }> = []
let mockInvoke: MockInvoke = () => Promise.resolve(null)

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => {
    invokeHistory.push({ command, args })
    return mockInvoke(command, args)
  },
  transformCallback: () => cbId++,
}

// ── Test data ──────────────────────────────────────────────────────────────
const REPO_PATH = '/test/repo'

function makeStatusEntry(overrides: Partial<StatusEntry> = {}): StatusEntry {
  return {
    path: 'src/main.ts',
    status: 'modified',
    isStaged: false,
    isConflicted: false,
    ...overrides,
  }
}

function makeDiffLine(overrides: Partial<DiffLine> = {}): DiffLine {
  return {
    content: 'some content',
    origin: 'context',
    oldLineNo: 1,
    newLineNo: 1,
    ...overrides,
  }
}

function makeDiffHunk(overrides: Partial<DiffHunk> = {}): DiffHunk {
  return {
    header: '@@ -1,5 +1,6 @@',
    oldStart: 1,
    oldLines: 5,
    newStart: 1,
    newLines: 6,
    lines: [
      makeDiffLine({ content: 'unchanged line', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
      makeDiffLine({ content: 'old line', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
      makeDiffLine({ content: 'new line', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
      makeDiffLine({ content: 'another unchanged', origin: 'context', oldLineNo: 3, newLineNo: 3 }),
    ],
    ...overrides,
  }
}

function makeDiffFile(overrides: Partial<DiffFile> = {}): DiffFile {
  return {
    path: 'src/main.ts',
    oldPath: null,
    status: 'modified',
    hunks: [makeDiffHunk()],
    isBinary: false,
    isImage: false,
    imageType: null,
    additions: 1,
    deletions: 1,
    ...overrides,
  }
}

/**
 * The issue #59 shape: ONE merged hunk with three change blocks — an edit, a
 * 3-line insertion, another edit — separated by 1–2 context lines. The blocks
 * (indices into hunk.lines) are [1, 2], [4, 5, 6] and [9, 10].
 */
function makeMergedHunkDiff(): DiffFile {
  return makeDiffFile({
    additions: 5,
    deletions: 2,
    hunks: [
      makeDiffHunk({
        header: '@@ -1,7 +1,10 @@',
        oldStart: 1,
        oldLines: 7,
        newStart: 1,
        newLines: 10,
        lines: [
          makeDiffLine({ content: 'l1', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'l2', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
          makeDiffLine({ content: 'L2', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
          makeDiffLine({ content: 'l3', origin: 'context', oldLineNo: 3, newLineNo: 3 }),
          makeDiffLine({ content: 'n1', origin: 'addition', oldLineNo: null, newLineNo: 4 }),
          makeDiffLine({ content: 'n2', origin: 'addition', oldLineNo: null, newLineNo: 5 }),
          makeDiffLine({ content: 'n3', origin: 'addition', oldLineNo: null, newLineNo: 6 }),
          makeDiffLine({ content: 'l4', origin: 'context', oldLineNo: 4, newLineNo: 7 }),
          makeDiffLine({ content: 'l5', origin: 'context', oldLineNo: 5, newLineNo: 8 }),
          makeDiffLine({ content: 'l6', origin: 'deletion', oldLineNo: 6, newLineNo: null }),
          makeDiffLine({ content: 'L6', origin: 'addition', oldLineNo: null, newLineNo: 9 }),
          makeDiffLine({ content: 'l7', origin: 'context', oldLineNo: 7, newLineNo: 10 }),
        ],
      }),
    ],
  })
}

/**
 * A hunk whose only change is a pure-deletion block ([1, 2]): the new file
 * does not contain those lines anywhere, so a discard of the block is
 * described with the old-file (left gutter) range.
 */
function makeDeletionOnlyHunkDiff(): DiffFile {
  return makeDiffFile({
    additions: 0,
    deletions: 2,
    hunks: [
      makeDiffHunk({
        header: '@@ -1,7 +1,5 @@',
        oldStart: 1,
        oldLines: 7,
        newStart: 1,
        newLines: 5,
        lines: [
          makeDiffLine({ content: 'l1', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'l2', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
          makeDiffLine({ content: 'l3', origin: 'deletion', oldLineNo: 3, newLineNo: null }),
          makeDiffLine({ content: 'l4', origin: 'context', oldLineNo: 4, newLineNo: 2 }),
          makeDiffLine({ content: 'l5', origin: 'context', oldLineNo: 5, newLineNo: 3 }),
          makeDiffLine({ content: 'l6', origin: 'context', oldLineNo: 6, newLineNo: 4 }),
          makeDiffLine({ content: 'l7', origin: 'context', oldLineNo: 7, newLineNo: 5 }),
        ],
      }),
    ],
  })
}

const CONFLICT_CONTENT = ['line before conflict', '<<<<<<< HEAD', 'our change line 1', 'our change line 2', '=======', 'their change line 1', '>>>>>>> feature-branch', 'line after conflict'].join('\n')

// ── Helpers ────────────────────────────────────────────────────────────────
let dialogs: AutoConfirmDialogsController | null = null

function clearHistory(): void {
  invokeHistory.length = 0
  if (dialogs) dialogs.calls.length = 0
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushAsyncUpdates(el: GnDiffView): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
  await el.updateComplete
  await new Promise(resolve => setTimeout(resolve, 0))
}

/** Flush repeatedly so a chain of awaited invokes settles before asserting. */
async function settleAsyncUpdates(el: GnDiffView, times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await flushAsyncUpdates(el)
}

function findCommands(name: string): Array<{ command: string; args?: unknown }> {
  return invokeHistory.filter(h => h.command === name)
}

/** Answer for the next confirm dialog. 'Ok' confirms, anything else declines. */
let confirmAnswer = 'Ok'

function setupDefaultMocks(
  opts: {
    diff?: DiffFile
    fileContent?: string
    diffToolConfig?: { tool: string | null }
    binaryDiffInfo?: BinaryDiffInfo
    readFails?: { code?: string; message: string }
  } = {},
): void {
  const diff = opts.diff ?? makeDiffFile()
  mockInvoke = async (command: string) => {
    switch (command) {
      case 'get_file_diff':
        return diff
      case 'get_commit_file_diff':
        return diff
      case 'read_file_content':
        if (opts.readFails) throw opts.readFails
        return opts.fileContent ?? 'file content here'
      case 'write_file_content':
        return undefined
      case 'get_diff_tool':
        return opts.diffToolConfig ?? { tool: null }
      case 'get_binary_diff_info':
        return (
          opts.binaryDiffInfo ?? {
            path: diff.path,
            oldMeta: null,
            newMeta: { size: 0, oid: null, detectedType: null, lfsPointer: null },
            sizeDelta: 0,
          }
        )
      default:
        return null
    }
  }
}

async function renderDiffView(
  props: {
    file?: StatusEntry | null
    commitFile?: { commitOid: string; filePath: string } | null
    hasPartialStaging?: boolean
  } = {},
): Promise<GnDiffView> {
  const file = props.file !== undefined ? props.file : makeStatusEntry()
  const commitFile = props.commitFile ?? null
  const hasPartialStaging = props.hasPartialStaging ?? false

  const el = await fixture<GnDiffView>(html`<gn-diff-view .repositoryPath=${REPO_PATH} .file=${file} .commitFile=${commitFile} .hasPartialStaging=${hasPartialStaging}></gn-diff-view>`)

  // Wait for initial loadWorkingDiff / loadCommitDiff to complete
  // Shiki highlighter init can take longer than 100ms in test environment
  await el.updateComplete
  const maxWait = 3000
  const start = Date.now()
  while (Date.now() - start < maxWait) {
    await new Promise(r => setTimeout(r, 50))
    await el.updateComplete
    // Check if diff has loaded (loading is false and either diff is set or error is set)
    if (!(el as unknown as { loading: boolean }).loading) break
  }
  await el.updateComplete
  return el
}

function findWordWrapButton(el: GnDiffView): HTMLElement | null {
  const viewBtns = el.shadowRoot!.querySelectorAll('.view-btn')
  return (Array.from(viewBtns).find(btn => btn.getAttribute('title') === 'Toggle word wrap') as HTMLElement | undefined) ?? null
}

function clickWordWrapButton(el: GnDiffView): void {
  const btn = findWordWrapButton(el)
  expect(btn, 'the word wrap toolbar button exists').to.not.be.null
  btn!.click()
}

// ── Tests ──────────────────────────────────────────────────────────────────
describe('gn-diff-view', () => {
  beforeEach(() => {
    confirmAnswer = 'Ok'
    dialogs?.dispose()
    dialogs = installAutoConfirmDialogs({ respond: () => confirmAnswer === 'Ok' })
    clearHistory()
    setupDefaultMocks()
    // Word wrap is a shared setting now — start every test from a known off.
    settingsStore.getState().setWordWrap(false)
    // Whitespace mode and context lines are shared settings too — start every
    // test from the shipped defaults.
    settingsStore.getState().setDiffIgnoreWhitespace('none')
    settingsStore.getState().setDiffContextLines(3)
    localStorage.removeItem('gitduda-diff-word-wrap')
  })

  afterEach(() => {
    dialogs?.dispose()
    dialogs = null
  })

  describe('async diff context pinning', () => {
    it('ignores a working diff response for a file that is no longer selected', async () => {
      const el = document.createElement('gn-diff-view') as GnDiffView
      const first = deferred<DiffFile>()
      const second = deferred<DiffFile>()

      mockInvoke = async (command: string, args?: unknown) => {
        if (command === 'get_file_diff') {
          const filePath = (args as { filePath: string }).filePath
          return filePath === 'src/first.ts' ? first.promise : second.promise
        }
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      el.repositoryPath = REPO_PATH
      ;(el as unknown as { initCodeLanguage: () => Promise<void> }).initCodeLanguage = async () => {}
      el.file = makeStatusEntry({ path: 'src/first.ts' })
      const firstLoad = (el as unknown as { loadWorkingDiff: () => Promise<void> }).loadWorkingDiff()
      el.file = makeStatusEntry({ path: 'src/second.ts' })
      const secondLoad = (el as unknown as { loadWorkingDiff: () => Promise<void> }).loadWorkingDiff()

      second.resolve(makeDiffFile({ path: 'src/second.ts' }))
      first.resolve(makeDiffFile({ path: 'src/first.ts' }))
      await Promise.all([firstLoad, secondLoad])
      expect((el as unknown as { diff: DiffFile }).diff.path, 'the older response replaced the selected file diff').to.equal('src/second.ts')
    })

    it('ignores a commit diff response for a commit file that is no longer selected', async () => {
      const el = document.createElement('gn-diff-view') as GnDiffView
      const first = deferred<DiffFile>()
      const second = deferred<DiffFile>()

      mockInvoke = async (command: string, args?: unknown) => {
        if (command === 'get_commit_file_diff') {
          const filePath = (args as { filePath: string }).filePath
          return filePath === 'src/first.ts' ? first.promise : second.promise
        }
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      el.repositoryPath = REPO_PATH
      ;(el as unknown as { initCodeLanguage: () => Promise<void> }).initCodeLanguage = async () => {}
      el.commitFile = { commitOid: 'first', filePath: 'src/first.ts' }
      const firstLoad = (el as unknown as { loadCommitDiff: () => Promise<void> }).loadCommitDiff()
      el.commitFile = { commitOid: 'second', filePath: 'src/second.ts' }
      const secondLoad = (el as unknown as { loadCommitDiff: () => Promise<void> }).loadCommitDiff()

      second.resolve(makeDiffFile({ path: 'src/second.ts' }))
      first.resolve(makeDiffFile({ path: 'src/first.ts' }))
      await Promise.all([firstLoad, secondLoad])

      expect((el as unknown as { diff: DiffFile }).diff.path, 'the older commit response replaced the selected commit file diff').to.equal('src/second.ts')
    })

    it('does not stage a displayed hunk after the selection changes', async () => {
      const el = await renderDiffView()
      const oldDiff = (el as unknown as { diff: DiffFile }).diff

      mockInvoke = async (command: string) => {
        if (command === 'get_file_diff') return makeDiffFile({ path: 'src/next.ts' })
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      el.file = makeStatusEntry({ path: 'src/next.ts' })
      clearHistory()

      await (
        el as unknown as {
          handleStageHunk: (hunk: DiffHunk, event: Event) => Promise<void>
        }
      ).handleStageHunk(oldDiff.hunks[0], new Event('click'))

      expect(findCommands('stage_hunk').length, 'a hunk from the previous file was staged against the new selection').to.equal(0)
      await flushAsyncUpdates(el)
    })

    it('clears positional line selections before the replacement diff can use them', async () => {
      const el = await renderDiffView()
      ;(el as unknown as { selectedLines: Set<string> }).selectedLines = new Set(['0-1'])

      mockInvoke = async (command: string) => {
        if (command === 'get_file_diff') return makeDiffFile({ path: 'src/next.ts' })
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      el.file = makeStatusEntry({ path: 'src/next.ts' })
      await flushAsyncUpdates(el)

      clearHistory()
      await (el as unknown as { stageSelectedLines: () => Promise<boolean> }).stageSelectedLines()

      expect(findCommands('stage_hunk').length, 'line indexes selected in the previous file were applied to the new diff').to.equal(0)
    })

    it('does not let an older file read replace a newer edit buffer', async () => {
      const el = document.createElement('gn-diff-view') as GnDiffView
      const first = deferred<string>()
      const second = deferred<string>()
      let reads = 0

      mockInvoke = async (command: string) => {
        if (command === 'read_file_content') {
          reads++
          return reads === 1 ? first.promise : second.promise
        }
        return null
      }

      el.repositoryPath = REPO_PATH
      el.file = makeStatusEntry({ path: 'src/main.ts' })
      const view = el as unknown as {
        loadFileContent: () => Promise<void>
        editContent: string
      }
      const firstLoad = view.loadFileContent()
      const secondLoad = view.loadFileContent()

      second.resolve('newer content')
      await secondLoad
      view.editContent = 'typed after newer load'
      first.resolve('older content')
      await firstLoad

      expect(view.editContent).to.equal('typed after newer load')
    })

    it('keeps an edit load valid across a same-file status refresh', async () => {
      const el = await renderDiffView()
      const read = deferred<string>()
      mockInvoke = async (command: string) => {
        if (command === 'read_file_content') return read.promise
        if (command === 'get_file_diff') return makeDiffFile()
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const view = el as unknown as {
        loadFileContent: () => Promise<void>
        editMode: boolean
        editContent: string
      }
      const load = view.loadFileContent()
      el.file = makeStatusEntry({ path: 'src/main.ts', status: 'modified' })
      await flushAsyncUpdates(el)
      read.resolve('loaded content')
      await load

      expect(view.editMode).to.be.true
      expect(view.editContent).to.equal('loaded content')
    })

    it('invalidates an edit load when the same file becomes conflicted', async () => {
      const el = await renderDiffView()
      const read = deferred<string>()
      mockInvoke = async (command: string) => {
        if (command === 'read_file_content') return read.promise
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const view = el as unknown as {
        loadFileContent: () => Promise<void>
        editMode: boolean
      }
      const load = view.loadFileContent()
      el.file = makeStatusEntry({ path: 'src/main.ts', isConflicted: true })
      await flushAsyncUpdates(el)
      read.resolve('stale content')
      await load

      expect(view.editMode).to.be.false
    })

    it('does not restore an old selection when context-menu staging fails after a file switch', async () => {
      const el = await renderDiffView()
      const view = el as unknown as {
        diff: DiffFile
        selectedLines: Set<string>
        contextMenu: {
          visible: boolean
          x: number
          y: number
          line: DiffLine | null
          hunk: DiffHunk | null
        }
        handleContextStageLine: () => Promise<void>
      }
      const oldHunk = view.diff.hunks[0]
      const stage = deferred<unknown>()
      view.selectedLines = new Set(['0-2'])
      view.contextMenu = {
        visible: true,
        x: 0,
        y: 0,
        line: oldHunk.lines[1],
        hunk: oldHunk,
      }

      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return stage.promise
        if (command === 'get_file_diff') return makeDiffFile({ path: 'src/next.ts' })
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const operation = view.handleContextStageLine()
      el.file = makeStatusEntry({ path: 'src/next.ts' })
      await flushAsyncUpdates(el)
      view.selectedLines = new Set(['0-1'])
      stage.reject({ code: 'COMMAND_ERROR', message: 'patch does not apply' })
      await operation

      expect([...view.selectedLines]).to.deep.equal(['0-1'])
    })

    it('does not let an older save completion discard a newer edit buffer', async () => {
      const el = document.createElement('gn-diff-view') as GnDiffView
      const write = deferred<unknown>()
      mockInvoke = async (command: string) => {
        if (command === 'write_file_content') return write.promise
        return null
      }

      el.repositoryPath = REPO_PATH
      el.file = makeStatusEntry({ path: 'src/a.ts' })
      const view = el as unknown as {
        editMode: boolean
        editPath: string | null
        editRepositoryPath: string | null
        editRequestId: number
        editContent: string
        originalContent: string
        saveEdit: () => Promise<void>
      }
      view.editMode = true
      view.editPath = 'src/a.ts'
      view.editRepositoryPath = REPO_PATH
      view.editContent = 'save A'
      view.originalContent = 'old A'
      let editedEvents = 0
      el.addEventListener('file-edited', () => editedEvents++)

      const save = view.saveEdit()
      view.editRequestId++
      el.file = makeStatusEntry({ path: 'src/b.ts' })
      view.editPath = 'src/b.ts'
      view.editRepositoryPath = REPO_PATH
      view.editContent = 'unsaved B'
      view.originalContent = 'old B'
      write.resolve(undefined)
      await save

      expect(view.editMode).to.be.true
      expect(view.editContent).to.equal('unsaved B')
      expect(view.editPath).to.equal('src/b.ts')
      expect(editedEvents, 'a successful write must still refresh repository status').to.equal(1)
    })

    it('does not restore old line indexes after a same-file diff reload', async () => {
      const el = await renderDiffView()
      const view = el as unknown as {
        diff: DiffFile
        selectedLines: Set<string>
        contextMenu: {
          visible: boolean
          x: number
          y: number
          line: DiffLine | null
          hunk: DiffHunk | null
        }
        handleContextStageLine: () => Promise<void>
        loadWorkingDiff: () => Promise<void>
      }
      const oldHunk = view.diff.hunks[0]
      const stage = deferred<unknown>()
      view.selectedLines = new Set(['0-2'])
      view.contextMenu = {
        visible: true,
        x: 0,
        y: 0,
        line: oldHunk.lines[1],
        hunk: oldHunk,
      }

      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return stage.promise
        if (command === 'get_file_diff') return makeDiffFile()
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const operation = view.handleContextStageLine()
      await view.loadWorkingDiff()
      view.selectedLines = new Set(['0-1'])
      stage.reject({ code: 'COMMAND_ERROR', message: 'patch does not apply' })
      await operation

      expect([...view.selectedLines]).to.deep.equal(['0-1'])
    })

    it('clears positional selections when staging a whole hunk reloads the diff', async () => {
      const el = await renderDiffView()
      const view = el as unknown as {
        diff: DiffFile
        selectedLines: Set<string>
        handleStageHunk: (hunk: DiffHunk, event: Event) => Promise<void>
      }
      view.selectedLines = new Set(['0-1'])
      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return null
        if (command === 'get_file_diff') return makeDiffFile()
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      await view.handleStageHunk(view.diff.hunks[0], new Event('click'))

      expect(view.selectedLines.size).to.equal(0)
    })

    it('clears positional selections when a same-file reload starts mid-apply', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const view = el as unknown as {
        selectedLines: Set<string>
        stageSelectedLines: () => Promise<boolean>
        handleLoadFullDiff: () => Promise<void>
      }
      const stage = deferred<unknown>()
      const reload = deferred<DiffFile>()
      view.selectedLines = new Set(['0-2'])

      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return stage.promise
        if (command === 'get_file_diff') return reload.promise
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const apply = view.stageSelectedLines()
      // "Load full diff" is not disabled while a mutation is in flight, so it
      // can start a reload of the SAME file mid-apply. That leaves no loaded
      // context, but the pane still shows the file the stage was applied to.
      const full = view.handleLoadFullDiff()
      stage.resolve(undefined)
      // The apply now re-fetches once it lands, so the reload has to be able to
      // answer that request too.
      reload.resolve(makeDiffFile())
      expect(await apply, 'the stage was applied').to.be.true
      await full
      await flushAsyncUpdates(el)

      expect(view.selectedLines.size, 'line indexes invalidated by the apply survived into the renumbered diff').to.equal(0)
    })

    it('clears positional selections when a same-file reload starts mid hunk stage', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const view = el as unknown as {
        diff: DiffFile
        selectedLines: Set<string>
        handleStageHunk: (hunk: DiffHunk, event: Event) => Promise<void>
        handleLoadFullDiff: () => Promise<void>
      }
      const stage = deferred<unknown>()
      const reload = deferred<DiffFile>()
      view.selectedLines = new Set(['0-2'])

      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return stage.promise
        if (command === 'get_file_diff') return reload.promise
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const apply = view.handleStageHunk(view.diff.hunks[0], new Event('click'))
      const full = view.handleLoadFullDiff()
      stage.resolve(undefined)
      reload.resolve(makeDiffFile())
      await apply
      await full
      await flushAsyncUpdates(el)

      expect(view.selectedLines.size, 'line indexes invalidated by the hunk stage survived into the renumbered diff').to.equal(0)
    })

    it('re-fetches after a hunk stage that raced a same-file reload', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const view = el as unknown as {
        diff: DiffFile | null
        handleStageHunk: (hunk: DiffHunk, event: Event) => Promise<void>
        handleLoadFullDiff: () => Promise<void>
      }
      const stage = deferred<unknown>()
      const staleReload = deferred<DiffFile>()
      const staleRequested = deferred<void>()
      const preApply = makeDiffFile({ hunks: [makeDiffHunk({ header: '@@ pre-apply @@' })] })
      const postApply = makeDiffFile({ hunks: [makeDiffHunk({ header: '@@ post-apply @@' })] })
      let diffCalls = 0

      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return stage.promise
        if (command === 'get_file_diff') {
          diffCalls++
          // The first reload asked for the diff before the stage landed, so it
          // can only answer with the pre-apply content.
          if (diffCalls === 1) {
            staleRequested.resolve(undefined)
            return staleReload.promise
          }
          return postApply
        }
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const hunk = view.diff!.hunks[0]
      const apply = view.handleStageHunk(hunk, new Event('click'))
      const full = view.handleLoadFullDiff()
      await staleRequested.promise
      stage.resolve(undefined)
      await apply
      staleReload.resolve(preApply)
      await full
      await settleAsyncUpdates(el)

      expect(view.diff?.hunks[0]?.header, 'the pre-apply diff a racing reload had already asked for was left in the pane').to.equal('@@ post-apply @@')
    })

    it('clears the pane when a stage that raced a same-file reload emptied the file', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const view = el as unknown as {
        diff: DiffFile | null
        handleStageHunk: (hunk: DiffHunk, event: Event) => Promise<void>
        handleLoadFullDiff: () => Promise<void>
      }
      const stage = deferred<unknown>()
      const staleReload = deferred<DiffFile>()
      const staleRequested = deferred<void>()
      let cleared = 0
      el.addEventListener('file-cleared', () => cleared++)
      let diffCalls = 0

      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return stage.promise
        if (command === 'get_file_diff') {
          diffCalls++
          if (diffCalls === 1) {
            staleRequested.resolve(undefined)
            return staleReload.promise
          }
          // The stage took the file's last unstaged hunk, so there is no
          // unstaged diff left for the backend to answer with.
          throw {
            code: 'COMMAND_ERROR',
            message: "File 'src/main.ts' not found in diff. Staged: false. Found 0 files: []",
          }
        }
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const hunk = view.diff!.hunks[0]
      const apply = view.handleStageHunk(hunk, new Event('click'))
      const full = view.handleLoadFullDiff()
      await staleRequested.promise
      stage.resolve(undefined)
      await apply
      staleReload.resolve(makeDiffFile())
      await full
      await settleAsyncUpdates(el)

      expect(cleared, 'a fully applied file left the pane bound after a racing reload').to.equal(1)
      expect(el.file, 'the fully applied file stayed bound to the pane').to.be.null
      expect(view.diff, 'the emptied diff stayed painted in the pane').to.be.null
      expect(el.shadowRoot!.textContent, 'the backend\'s "not found in diff" text was painted into the pane').to.not.contain('not found in diff')
    })

    it('keeps a selection made in another file after an apply to the previous one', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const view = el as unknown as {
        selectedLines: Set<string>
        stageSelectedLines: () => Promise<boolean>
      }
      const stage = deferred<unknown>()
      view.selectedLines = new Set(['0-2'])

      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return stage.promise
        if (command === 'get_file_diff') return makeDiffFile({ path: 'src/next.ts' })
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const apply = view.stageSelectedLines()
      el.file = makeStatusEntry({ path: 'src/next.ts' })
      await flushAsyncUpdates(el)
      view.selectedLines = new Set(['0-1'])
      stage.resolve(undefined)
      await apply
      await flushAsyncUpdates(el)

      expect([...view.selectedLines], 'an apply to the previous file cleared a selection made in the new one').to.deep.equal(['0-1'])
    })

    it('serializes overlapping hunk staging operations', async () => {
      const el = await renderDiffView()
      const stage = deferred<unknown>()
      const view = el as unknown as {
        diff: DiffFile
        handleStageHunk: (hunk: DiffHunk, event: Event) => Promise<void>
      }
      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return stage.promise
        if (command === 'get_file_diff') return makeDiffFile()
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      clearHistory()
      const first = view.handleStageHunk(view.diff.hunks[0], new Event('click'))
      const second = view.handleStageHunk(view.diff.hunks[0], new Event('click'))
      expect(findCommands('stage_hunk').length).to.equal(1)

      stage.resolve(undefined)
      await Promise.all([first, second])
    })

    it('disables the hunk Stage button while its stage is in flight', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const stage = deferred<unknown>()
      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return stage.promise
        if (command === 'get_file_diff') return makeDiffFile()
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      clearHistory()
      const stageBtn = el.shadowRoot!.querySelector('.stage-btn.stage') as HTMLButtonElement
      expect(stageBtn, 'the hunk Stage button renders').to.not.be.null
      expect(stageBtn.disabled, 'enabled before any mutation').to.be.false

      stageBtn.click()
      await el.updateComplete

      expect((el.shadowRoot!.querySelector('.stage-btn.stage') as HTMLButtonElement).disabled, 'the in-flight stage is visible on the button instead of being silently swallowed').to.be.true

      // A second click on the now-disabled button cannot reach the handler.
      ;(el.shadowRoot!.querySelector('.stage-btn.stage') as HTMLButtonElement).click()
      expect(findCommands('stage_hunk').length).to.equal(1)

      stage.resolve(undefined)
      await flushAsyncUpdates(el)
      await el.updateComplete

      expect((el.shadowRoot!.querySelector('.stage-btn.stage') as HTMLButtonElement).disabled, 're-enabled once the stage completes').to.be.false
    })

    it('re-enables the hunk Unstage button after its unstage fails', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: true }) })
      const unstage = deferred<unknown>()
      mockInvoke = async (command: string) => {
        if (command === 'unstage_hunk') return unstage.promise
        if (command === 'get_file_diff') return makeDiffFile()
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const unstageBtn = el.shadowRoot!.querySelector('.stage-btn.unstage') as HTMLButtonElement
      expect(unstageBtn, 'the hunk Unstage button renders').to.not.be.null
      unstageBtn.click()
      await el.updateComplete

      expect((el.shadowRoot!.querySelector('.stage-btn.unstage') as HTMLButtonElement).disabled, 'disabled while the unstage is in flight').to.be.true

      unstage.reject(new Error('patch does not apply'))
      await flushAsyncUpdates(el)
      await el.updateComplete

      expect((el.shadowRoot!.querySelector('.stage-btn.unstage') as HTMLButtonElement).disabled, 'a failed unstage leaves the button usable again').to.be.false
    })

    it('disables Stage Selected while the bulk stage is in flight', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const selectionBtn = (): HTMLButtonElement => el.shadowRoot!.querySelector('.selection-actions .selection-btn.primary') as HTMLButtonElement

      const toggle = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(b => b.getAttribute('title') === 'Toggle line selection mode for staging individual lines') as HTMLElement
      expect(toggle, 'the line-selection toggle renders').to.not.be.undefined
      toggle.click()
      await el.updateComplete

      ;(el.shadowRoot!.querySelector('.line.code-addition') as HTMLElement).click()
      await el.updateComplete
      expect(selectionBtn(), 'the bulk selection bar renders').to.not.be.null
      expect(selectionBtn().disabled, 'enabled before any mutation').to.be.false

      const stage = deferred<unknown>()
      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return stage.promise
        if (command === 'get_file_diff') return makeDiffFile()
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      clearHistory()
      selectionBtn().click()
      await el.updateComplete

      expect(selectionBtn().disabled, 'the in-flight bulk stage is visible on the button').to.be.true

      selectionBtn().click()
      expect(findCommands('stage_hunk').length).to.equal(1)

      stage.resolve(undefined)
      await flushAsyncUpdates(el)
      await el.updateComplete
    })

    it('disables the context-menu stage items while a stage is in flight', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const stage = deferred<unknown>()
      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') return stage.promise
        if (command === 'get_file_diff') return makeDiffFile()
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      clearHistory()
      ;(el.shadowRoot!.querySelector('.stage-btn.stage') as HTMLButtonElement).click()
      await el.updateComplete

      // A contextmenu event never reaches the document click handler, so the
      // menu still opens while the stage is in flight.
      ;(el.shadowRoot!.querySelector('.line.code-addition') as HTMLElement).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await el.updateComplete

      const menuItem = (label: string): HTMLButtonElement => {
        const item = Array.from(el.shadowRoot!.querySelectorAll('.context-menu-item')).find(b => (b.textContent ?? '').includes(label)) as HTMLButtonElement | undefined
        expect(item, `the "${label}" context-menu item renders`).to.not.be.undefined
        return item!
      }

      expect(menuItem('Stage hunk').disabled, 'the in-flight stage is visible on the context menu instead of the click being dropped').to.be.true
      expect(menuItem('Stage line').disabled, 'the in-flight stage is visible on the context menu instead of the click being dropped').to.be.true
      expect(menuItem('Copy line').disabled, 'copy stays usable during a stage').to.be.false

      stage.resolve(undefined)
      await flushAsyncUpdates(el)
      await el.updateComplete

      expect(menuItem('Stage hunk').disabled, 're-enabled once the stage completes').to.be.false
      expect(menuItem('Stage line').disabled, 're-enabled once the stage completes').to.be.false
    })

    it('disables the context-menu unstage items while an unstage is in flight', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: true }) })
      const unstage = deferred<unknown>()
      mockInvoke = async (command: string) => {
        if (command === 'unstage_hunk') return unstage.promise
        if (command === 'get_file_diff') return makeDiffFile()
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      clearHistory()
      ;(el.shadowRoot!.querySelector('.stage-btn.unstage') as HTMLButtonElement).click()
      await el.updateComplete

      ;(el.shadowRoot!.querySelector('.line.code-addition') as HTMLElement).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await el.updateComplete

      const menuItem = (label: string): HTMLButtonElement => {
        const item = Array.from(el.shadowRoot!.querySelectorAll('.context-menu-item')).find(b => (b.textContent ?? '').includes(label)) as HTMLButtonElement | undefined
        expect(item, `the "${label}" context-menu item renders`).to.not.be.undefined
        return item!
      }

      expect(menuItem('Unstage hunk').disabled, 'the in-flight unstage is visible on the context menu').to.be.true
      expect(menuItem('Unstage line').disabled, 'the in-flight unstage is visible on the context menu').to.be.true

      unstage.reject(new Error('patch does not apply'))
      await flushAsyncUpdates(el)
      await el.updateComplete

      expect(menuItem('Unstage hunk').disabled, 'a failed unstage leaves the context-menu item usable again').to.be.false
    })

    it('does not clear a newly selected file when a superseded reload reports "not found in diff"', async () => {
      const el = await renderDiffView({
        file: makeStatusEntry({ path: 'src/main.ts', isStaged: false }),
      })
      const view = el as unknown as {
        diff: DiffFile
        error: string | null
        initCodeLanguage: (path: string) => Promise<void>
        handleStageHunk: (hunk: DiffHunk, event: Event) => Promise<void>
      }
      view.initCodeLanguage = async () => {}
      const hunk = view.diff.hunks[0]

      const reloadOfStagedFile = deferred<DiffFile>()
      mockInvoke = async (command: string, args?: unknown) => {
        if (command === 'stage_hunk') return null
        if (command === 'get_file_diff') {
          const filePath = (args as { filePath: string }).filePath
          if (filePath === 'src/main.ts') return reloadOfStagedFile.promise
          // The file the user switches to has nothing left to show on its own.
          throw {
            code: 'COMMAND_ERROR',
            message: "File 'src/next.ts' not found in diff. Staged: false.",
          }
        }
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      let cleared = 0
      el.addEventListener('file-cleared', () => cleared++)

      const operation = view.handleStageHunk(hunk, new Event('click'))
      // Let stage_hunk settle so the reload of src/main.ts is in flight.
      await flushAsyncUpdates(el)

      el.file = makeStatusEntry({ path: 'src/next.ts', isStaged: false })
      await flushAsyncUpdates(el)
      expect(view.error, 'the newly selected file reported its own load error').to.contain('not found in diff')

      reloadOfStagedFile.resolve(makeDiffFile({ path: 'src/main.ts' }))
      await operation
      await el.updateComplete

      expect(el.file?.path, 'the superseded reload cleared the file the user had switched to').to.equal('src/next.ts')
      expect(cleared, 'file-cleared was dispatched for a file that was never staged').to.equal(0)
    })

    it('clears the pane when unstaging the last staged hunk empties the staged diff', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: true }) })
      ;(el as unknown as { initCodeLanguage: (path: string) => Promise<void> }).initCodeLanguage = async () => {}

      let unstaged = false
      mockInvoke = async (command: string) => {
        if (command === 'unstage_hunk') {
          unstaged = true
          return null
        }
        if (command === 'get_file_diff') {
          // Nothing is staged for this file any more, so the backend has no
          // staged diff to return.
          if (unstaged) {
            throw {
              code: 'COMMAND_ERROR',
              message: "File 'src/main.ts' not found in diff. Staged: true. Found 1 files: [src/other.ts]",
            }
          }
          return makeDiffFile()
        }
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      let cleared = 0
      el.addEventListener('file-cleared', () => cleared++)

      ;(el.shadowRoot!.querySelector('.stage-btn.unstage') as HTMLButtonElement).click()
      await settleAsyncUpdates(el)

      expect(el.shadowRoot!.textContent, 'the backend\'s "not found in diff" text was painted into the pane').to.not.contain('not found in diff')
      expect(el.file, 'the emptied file stayed bound to the pane').to.be.null
      expect(el.shadowRoot!.querySelector('.empty')?.textContent, 'the pane should fall back to its empty state').to.contain('No file selected')
      expect(cleared, 'file-cleared closes the diff in app-shell').to.equal(1)
    })

    it('keeps the diff open when unstaging leaves other staged hunks', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: true }) })
      ;(el as unknown as { initCodeLanguage: (path: string) => Promise<void> }).initCodeLanguage = async () => {}

      mockInvoke = async (command: string) => {
        if (command === 'unstage_hunk') return null
        if (command === 'get_file_diff') return makeDiffFile()
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      let cleared = 0
      el.addEventListener('file-cleared', () => cleared++)

      ;(el.shadowRoot!.querySelector('.stage-btn.unstage') as HTMLButtonElement).click()
      await settleAsyncUpdates(el)

      expect(el.file?.path, 'a partial unstage must keep the file selected').to.equal('src/main.ts')
      expect(cleared, 'file-cleared was dispatched while hunks were still staged').to.equal(0)
      expect(el.shadowRoot!.querySelectorAll('.line.code-addition').length).to.be.greaterThan(0)
    })

    it('does not clear a newly selected file when a superseded unstage reload reports "not found in diff"', async () => {
      const el = await renderDiffView({
        file: makeStatusEntry({ path: 'src/main.ts', isStaged: true }),
      })
      const view = el as unknown as {
        diff: DiffFile
        error: string | null
        initCodeLanguage: (path: string) => Promise<void>
        handleUnstageHunk: (hunk: DiffHunk, event: Event) => Promise<void>
      }
      view.initCodeLanguage = async () => {}
      const hunk = view.diff.hunks[0]

      const reloadOfUnstagedFile = deferred<DiffFile>()
      mockInvoke = async (command: string, args?: unknown) => {
        if (command === 'unstage_hunk') return null
        if (command === 'get_file_diff') {
          const filePath = (args as { filePath: string }).filePath
          if (filePath === 'src/main.ts') return reloadOfUnstagedFile.promise
          // The file the user switches to has nothing left to show on its own.
          throw {
            code: 'COMMAND_ERROR',
            message: "File 'src/next.ts' not found in diff. Staged: true.",
          }
        }
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      let cleared = 0
      el.addEventListener('file-cleared', () => cleared++)

      const operation = view.handleUnstageHunk(hunk, new Event('click'))
      // Let unstage_hunk settle so the reload of src/main.ts is in flight.
      await flushAsyncUpdates(el)

      el.file = makeStatusEntry({ path: 'src/next.ts', isStaged: true })
      await flushAsyncUpdates(el)
      expect(view.error, 'the newly selected file reported its own load error').to.contain('not found in diff')

      reloadOfUnstagedFile.resolve(makeDiffFile({ path: 'src/main.ts' }))
      await operation
      await el.updateComplete

      expect(el.file?.path, 'the superseded reload cleared the file the user had switched to').to.equal('src/next.ts')
      expect(cleared, 'file-cleared was dispatched for a file that was never unstaged').to.equal(0)
    })

    it('disables every editor exit and input while saving', async () => {
      const el = await renderDiffView()
      ;(el.shadowRoot!.querySelector('.edit-btn') as HTMLElement).click()
      await new Promise(resolve => setTimeout(resolve, 100))
      await el.updateComplete

      ;(el as unknown as { saving: boolean }).saving = true
      el.requestUpdate()
      await el.updateComplete

      expect((el.shadowRoot!.querySelector('.edit-btn.active') as HTMLButtonElement).disabled).to.be.true
      expect((el.shadowRoot!.querySelector('.cancel-btn') as HTMLButtonElement).disabled).to.be.true
      expect((el.shadowRoot!.querySelector('.editor-textarea') as HTMLTextAreaElement).disabled).to.be.true
    })
  })

  // ── Rendering ──────────────────────────────────────────────────────────
  describe('rendering', () => {
    it('renders diff content with additions highlighted', async () => {
      const el = await renderDiffView()

      const additionLines = el.shadowRoot!.querySelectorAll('.line.code-addition')
      expect(additionLines.length).to.be.greaterThan(0)

      // Check that the + origin char is present
      const originSpan = additionLines[0].querySelector('.line-origin')
      expect(originSpan).to.not.be.null
      expect(originSpan!.textContent).to.equal('+')
    })

    it('renders diff content with deletions highlighted', async () => {
      const el = await renderDiffView()

      const deletionLines = el.shadowRoot!.querySelectorAll('.line.code-deletion')
      expect(deletionLines.length).to.be.greaterThan(0)

      // Check that the - origin char is present
      const originSpan = deletionLines[0].querySelector('.line-origin')
      expect(originSpan).to.not.be.null
      expect(originSpan!.textContent).to.equal('-')
    })

    it('renders context lines without addition/deletion classes', async () => {
      const el = await renderDiffView()

      const contextLines = el.shadowRoot!.querySelectorAll('.line.context')
      expect(contextLines.length).to.be.greaterThan(0)

      // Origin char should be a space for context lines
      const originSpan = contextLines[0].querySelector('.line-origin')
      expect(originSpan).to.not.be.null
      expect(originSpan!.textContent).to.equal(' ')
    })

    it('shows file additions and deletions stats in the header', async () => {
      const diff = makeDiffFile({ additions: 10, deletions: 5 })
      setupDefaultMocks({ diff })
      const el = await renderDiffView()

      const additions = el.shadowRoot!.querySelector('.additions')
      expect(additions).to.not.be.null
      expect(additions!.textContent).to.include('+10')

      const deletions = el.shadowRoot!.querySelector('.deletions')
      expect(deletions).to.not.be.null
      expect(deletions!.textContent).to.include('-5')
    })

    it('renders line numbers for old and new lines', async () => {
      const el = await renderDiffView()

      const lineNumbers = el.shadowRoot!.querySelectorAll('.line-no')
      expect(lineNumbers.length).to.be.greaterThan(0)
    })
  })

  // ── Empty state ──────────────────────────────────────────────────────────
  describe('empty state', () => {
    it('shows "No file selected" when no file or commitFile is set', async () => {
      const el = await renderDiffView({ file: null })

      const empty = el.shadowRoot!.querySelector('.empty')
      expect(empty).to.not.be.null
      expect(empty!.textContent).to.include('No file selected')
    })

    it('shows "No changes to display" when diff is null after loading', async () => {
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_file_diff':
            // Simulate a successful result but with no data to keep diff null
            // The invokeCommand wrapper returns { success: true, data } from invoke result
            // Since diff gets set to result.data when success is true, returning null
            // will mean diff = null (the raw invoke returns the value which becomes data)
            return null
          case 'get_diff_tool':
            return { tool: null }
          default:
            return null
        }
      }

      const el = await renderDiffView()

      const empty = el.shadowRoot!.querySelector('.empty')
      expect(empty).to.not.be.null
    })

    it('shows "No changes in this file" when diff has zero hunks', async () => {
      const diff = makeDiffFile({ hunks: [] })
      setupDefaultMocks({ diff })
      const el = await renderDiffView()

      const empty = el.shadowRoot!.querySelector('.empty')
      expect(empty).to.not.be.null
      expect(empty!.textContent).to.include('No changes in this file')
    })
  })

  // ── View mode toggle ──────────────────────────────────────────────────
  describe('view mode', () => {
    it('defaults to unified view mode', async () => {
      const el = await renderDiffView()

      // Unified view should be present
      const diffContent = el.shadowRoot!.querySelector('.diff-content')
      expect(diffContent).to.not.be.null

      // Unified button should be active
      const viewBtns = el.shadowRoot!.querySelectorAll('.view-btn')
      const unifiedBtn = Array.from(viewBtns).find(btn => btn.getAttribute('title') === 'Unified view')
      expect(unifiedBtn).to.not.be.null
      expect(unifiedBtn!.classList.contains('active')).to.be.true
    })

    it('toggles to split view when split button is clicked', async () => {
      const el = await renderDiffView()

      // Click the split view button
      const viewBtns = el.shadowRoot!.querySelectorAll('.view-btn')
      const splitBtn = Array.from(viewBtns).find(btn => btn.getAttribute('title') === 'Split view')
      expect(splitBtn).to.not.be.null
      ;(splitBtn as HTMLElement).click()
      await el.updateComplete

      // Split container should now be visible
      const splitContainer = el.shadowRoot!.querySelector('.split-container')
      expect(splitContainer).to.not.be.null

      // Split panes should have "Original" and "Modified" headers
      const paneHeaders = el.shadowRoot!.querySelectorAll('.split-pane-header')
      expect(paneHeaders.length).to.equal(2)
      expect(paneHeaders[0].textContent).to.include('Original')
      expect(paneHeaders[1].textContent).to.include('Modified')
    })

    it('toggles back to unified view from split view', async () => {
      const el = await renderDiffView()

      // Switch to split first
      const viewBtns = el.shadowRoot!.querySelectorAll('.view-btn')
      const splitBtn = Array.from(viewBtns).find(btn => btn.getAttribute('title') === 'Split view')
      ;(splitBtn as HTMLElement).click()
      await el.updateComplete

      // Now switch back to unified
      const updatedBtns = el.shadowRoot!.querySelectorAll('.view-btn')
      const unifiedBtn = Array.from(updatedBtns).find(btn => btn.getAttribute('title') === 'Unified view')
      ;(unifiedBtn as HTMLElement).click()
      await el.updateComplete

      // Unified diff-content should be present
      const diffContent = el.shadowRoot!.querySelector('.diff-content')
      expect(diffContent).to.not.be.null
    })
  })

  // ── Edit mode ──────────────────────────────────────────────────────────
  describe('edit mode', () => {
    it('shows Edit button for working directory files', async () => {
      const el = await renderDiffView()

      const editBtn = el.shadowRoot!.querySelector('.edit-btn')
      expect(editBtn).to.not.be.null
      expect(editBtn!.textContent).to.include('Edit')
    })

    it('does not show Edit button for commit diffs', async () => {
      const diff = makeDiffFile()
      setupDefaultMocks({ diff })
      const el = await renderDiffView({
        file: null,
        commitFile: { commitOid: 'abc123', filePath: 'src/main.ts' },
      })

      const editBtn = el.shadowRoot!.querySelector('.edit-btn')
      expect(editBtn).to.be.null
    })

    it('enters edit mode and shows save/cancel buttons when Edit is clicked', async () => {
      setupDefaultMocks({ fileContent: 'file content here' })
      const el = await renderDiffView()

      // Click Edit button
      const editBtn = el.shadowRoot!.querySelector('.edit-btn') as HTMLElement
      expect(editBtn).to.not.be.null
      editBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      // Should now see editor toolbar with Cancel and Save buttons
      const cancelBtn = el.shadowRoot!.querySelector('.cancel-btn')
      expect(cancelBtn).to.not.be.null
      expect(cancelBtn!.textContent).to.include('Cancel')

      const saveBtn = el.shadowRoot!.querySelector('.save-btn')
      expect(saveBtn).to.not.be.null
      expect(saveBtn!.textContent).to.include('Save')
    })

    it('says why when the file cannot be opened for editing', async () => {
      // Two reachable failures: the file was deleted or renamed on disk since
      // the last status refresh, or it is not valid UTF-8 despite passing the
      // diff's binary heuristic. Both left the Edit button doing nothing at
      // all — and read_file_content is excluded from the Output panel by its
      // `read_` prefix, so the failure was recorded nowhere.
      setupDefaultMocks({ readFails: { code: 'COMMAND_ERROR', message: 'stream did not contain valid UTF-8' } })
      const el = await renderDiffView()
      uiStore.setState({ toasts: [] })

      ;(el.shadowRoot!.querySelector('.edit-btn') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      expect(el.shadowRoot!.querySelector('.editor-textarea'), 'edit mode is not entered').to.be.null
      const errors = uiStore.getState().toasts.filter(t => t.type === 'error')
      expect(errors.length, 'the click is not silent').to.equal(1)
      expect(errors[0].message).to.contain('UTF-8')
    })

    it('a file that vanished from disk is named, not reported as a decode error', async () => {
      setupDefaultMocks({ readFails: { code: 'FILE_NOT_FOUND', message: 'src/main.ts' } })
      const el = await renderDiffView()
      uiStore.setState({ toasts: [] })

      ;(el.shadowRoot!.querySelector('.edit-btn') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const errors = uiStore.getState().toasts.filter(t => t.type === 'error')
      expect(errors.length).to.equal(1)
      expect(errors[0].message).to.contain('no longer on disk')
    })

    it('shows textarea in edit mode', async () => {
      setupDefaultMocks({ fileContent: 'file content here' })
      const el = await renderDiffView()

      const editBtn = el.shadowRoot!.querySelector('.edit-btn') as HTMLElement
      editBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const textarea = el.shadowRoot!.querySelector('.editor-textarea') as HTMLTextAreaElement
      expect(textarea).to.not.be.null
      expect(textarea.value).to.equal('file content here')
    })
  })

  // ── Unsaved changes indicator ──────────────────────────────────────────
  describe('unsaved changes', () => {
    it('shows unsaved indicator when edit content differs from original', async () => {
      setupDefaultMocks({ fileContent: 'original content' })
      const el = await renderDiffView()

      // Enter edit mode
      const editBtn = el.shadowRoot!.querySelector('.edit-btn') as HTMLElement
      editBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      // Modify content
      const textarea = el.shadowRoot!.querySelector('.editor-textarea') as HTMLTextAreaElement
      textarea.value = 'modified content'
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      await el.updateComplete

      const indicator = el.shadowRoot!.querySelector('.edit-indicator')
      expect(indicator).to.not.be.null
      expect(indicator!.textContent).to.include('Unsaved changes')
    })

    it('does not show unsaved indicator when edit content equals original', async () => {
      setupDefaultMocks({ fileContent: 'original content' })
      const el = await renderDiffView()

      // Enter edit mode
      const editBtn = el.shadowRoot!.querySelector('.edit-btn') as HTMLElement
      editBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      // Content is unchanged
      const indicator = el.shadowRoot!.querySelector('.edit-indicator')
      expect(indicator).to.be.null
    })

    it('cancel asks before throwing away typed text', async () => {
      // Every other editing surface in the app (gn-hooks-dialog,
      // gn-merge-editor) confirms this; Escape reaches the same handler, and
      // Escape is bound app-wide to "close diff", so it gets pressed
      // reflexively.
      setupDefaultMocks({ fileContent: 'original content' })
      const el = await renderDiffView()

      const editBtn = el.shadowRoot!.querySelector('.edit-btn') as HTMLElement
      editBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const textarea = el.shadowRoot!.querySelector('.editor-textarea') as HTMLTextAreaElement
      textarea.value = 'modified content'
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      await el.updateComplete

      confirmAnswer = 'Cancel'
      ;(el.shadowRoot!.querySelector('.cancel-btn') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      const stillEditing = el.shadowRoot!.querySelector('.editor-textarea') as HTMLTextAreaElement
      expect(stillEditing, 'declining keeps the editor open').to.not.be.null
      expect(stillEditing.value).to.equal('modified content')
    })

    it('cancel with no edits does not nag', async () => {
      setupDefaultMocks({ fileContent: 'original content' })
      const el = await renderDiffView()

      const editBtn = el.shadowRoot!.querySelector('.edit-btn') as HTMLElement
      editBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      clearHistory()
      confirmAnswer = 'Cancel'
      ;(el.shadowRoot!.querySelector('.cancel-btn') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      expect(dialogs!.calls.length, 'nothing is at stake, so nothing is asked').to.equal(0)
      expect(el.shadowRoot!.querySelector('.editor-textarea')).to.be.null
    })

    it('switching repositories closes the editor even when the file path is unchanged', async () => {
      setupDefaultMocks({ fileContent: 'contents from repository A' })
      const el = await renderDiffView({
        file: makeStatusEntry({ path: 'src/main.ts' }),
      })

      ;(el.shadowRoot!.querySelector('.edit-btn') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete
      expect(el.shadowRoot!.querySelector('.editor-textarea')).to.not.be.null

      el.repositoryPath = '/test/other-repo'
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      expect(el.shadowRoot!.querySelector('.editor-textarea'), 'the buffer from repository A remained writable in repository B').to.be.null
    })

    it('cancel restores to diff view and discards edits', async () => {
      setupDefaultMocks({ fileContent: 'original content' })
      const el = await renderDiffView()

      // Enter edit mode
      const editBtn = el.shadowRoot!.querySelector('.edit-btn') as HTMLElement
      editBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      // Modify content
      const textarea = el.shadowRoot!.querySelector('.editor-textarea') as HTMLTextAreaElement
      textarea.value = 'modified content'
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      await el.updateComplete

      // Click Cancel — now confirm-gated, so let the dialog round-trip settle.
      const cancelBtn = el.shadowRoot!.querySelector('.cancel-btn') as HTMLElement
      cancelBtn.click()
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      // Should be back in diff view
      const diffContent = el.shadowRoot!.querySelector('.diff-content')
      expect(diffContent).to.not.be.null

      // Editor should be gone
      const editorTextarea = el.shadowRoot!.querySelector('.editor-textarea')
      expect(editorTextarea).to.be.null
    })

    it('selecting another file closes the editor instead of retargeting it', async () => {
      // This pane is ONE reused element. With the editor open on A and B then
      // selected, the header named B while the textarea still held A's text —
      // and Save writes editContent to this.file.path, i.e. A's content over B,
      // destroying B's uncommitted changes with no git object to recover from.
      setupDefaultMocks({ fileContent: 'contents of A' })
      const el = await renderDiffView({ file: makeStatusEntry({ path: 'A.ts' }) })

      ;(el.shadowRoot!.querySelector('.edit-btn') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete
      expect(el.shadowRoot!.querySelector('.editor-textarea')).to.not.be.null

      el.file = makeStatusEntry({ path: 'B.ts' })
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      expect(el.shadowRoot!.querySelector('.editor-textarea'), 'the editor does not follow the selection').to.be.null
    })

    it('a stale buffer can never be written to the newly selected file', async () => {
      setupDefaultMocks({ fileContent: 'contents of A' })
      const el = await renderDiffView({ file: makeStatusEntry({ path: 'A.ts' }) })

      ;(el.shadowRoot!.querySelector('.edit-btn') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const textarea = el.shadowRoot!.querySelector('.editor-textarea') as HTMLTextAreaElement
      textarea.value = 'edits meant for A'
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      await el.updateComplete

      el.file = makeStatusEntry({ path: 'B.ts' })
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      invokeHistory.length = 0
      // Reach past the UI: even if a save were somehow triggered, the buffer no
      // longer belongs to the displayed file.
      await (el as unknown as { saveEdit: () => Promise<void> }).saveEdit()

      const writes = invokeHistory.filter(c => c.command === 'write_file_content')
      expect(writes.length, "B.ts is never written with A's content").to.equal(0)
    })

    it('closes the editor when the file being edited becomes conflicted', async () => {
      // A merge run elsewhere turns the open file conflicted; app-shell swaps in
      // the fresh status entry. The path still matches, so nothing else closes
      // the editor — and the conflict notice hides the textarea, parking the
      // pre-conflict buffer out of sight instead of reporting it.
      setupDefaultMocks({ fileContent: 'contents of main' })
      const el = await renderDiffView({ file: makeStatusEntry({ path: 'src/main.ts' }) })

      ;(el.shadowRoot!.querySelector('.edit-btn') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const textarea = el.shadowRoot!.querySelector('.editor-textarea') as HTMLTextAreaElement
      textarea.value = 'pre-conflict text'
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      await el.updateComplete

      uiStore.setState({ toasts: [] })
      el.file = makeStatusEntry({ path: 'src/main.ts', isConflicted: true, status: 'conflicted' })
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const view = el as unknown as { editMode: boolean; editContent: string }
      expect(view.editMode, 'the editor closes on the conflicted transition').to.be.false
      expect(view.editContent).to.equal('')
      const warnings = uiStore.getState().toasts.filter(t => t.type === 'warning')
      expect(
        warnings.some(t => t.message.includes('src/main.ts')),
        'the dropped text is reported, not silently parked behind the conflict notice',
      ).to.be.true

      // Resolving the conflict swaps the entry back — the editor must not
      // reappear holding text from before the merge.
      el.file = makeStatusEntry({ path: 'src/main.ts', isConflicted: false })
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      expect(el.shadowRoot!.querySelector('.editor-textarea'), 'the pre-conflict buffer does not come back over the resolved file').to.be.null
      expect(view.editContent).to.equal('')
    })

    it('does not report a save in flight as unsaved edits', async () => {
      // app-shell's teardowns (the x button, Escape, a repository tab switch)
      // read hasUnsavedEdits to warn. A write already on its way to disk is not
      // lost text — saveEdit reports its own failure.
      const write = deferred<unknown>()
      setupDefaultMocks({ fileContent: 'contents of main' })
      const el = await renderDiffView({ file: makeStatusEntry({ path: 'src/main.ts' }) })

      ;(el.shadowRoot!.querySelector('.edit-btn') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const textarea = el.shadowRoot!.querySelector('.editor-textarea') as HTMLTextAreaElement
      textarea.value = 'edited text'
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      await el.updateComplete
      expect(el.hasUnsavedEdits, 'typed text with no save started is unsaved').to.be.true

      mockInvoke = async (command: string) => {
        if (command === 'write_file_content') return write.promise
        if (command === 'get_file_diff') return makeDiffFile()
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const save = (el as unknown as { saveEdit: () => Promise<void> }).saveEdit()
      await el.updateComplete
      expect(el.hasUnsavedEdits, 'a write in flight is not discarded text').to.be.false

      write.reject({ code: 'COMMAND_ERROR', message: 'permission denied' })
      await save
      await el.updateComplete

      expect(el.hasUnsavedEdits, 'a failed write leaves the text unsaved again').to.be.true
    })
  })

  // ── Conflicted files ──────────────────────────────────────────────────
  describe('conflicted files', () => {
    it('shows the merge-editor redirect instead of a diff', async () => {
      const diff = makeDiffFile({ status: 'conflicted' })
      setupDefaultMocks({ diff, fileContent: CONFLICT_CONTENT })

      const el = await renderDiffView({
        file: makeStatusEntry({ isConflicted: true, status: 'conflicted' }),
      })

      const redirect = el.shadowRoot!.querySelector('.conflict-redirect')
      expect(redirect).to.not.be.null
      expect(redirect!.textContent).to.include('merge conflicts')
      // No diff body and no edit affordance for conflicted files.
      expect(el.shadowRoot!.querySelector('.diff-content')).to.be.null
      expect(el.shadowRoot!.querySelector('.edit-btn')).to.be.null
    })

    it('never renders raw conflict markers', async () => {
      const diff = makeDiffFile({ status: 'conflicted' })
      setupDefaultMocks({ diff, fileContent: CONFLICT_CONTENT })

      const el = await renderDiffView({
        file: makeStatusEntry({ isConflicted: true, status: 'conflicted' }),
      })

      const text = el.shadowRoot!.textContent ?? ''
      for (const marker of ['<<<<<<<', '=======', '>>>>>>>']) {
        expect(text, `UI must never contain "${marker}"`).to.not.include(marker)
      }
    })

    it('does not load the marker-laden diff at all', async () => {
      const diff = makeDiffFile({ status: 'conflicted' })
      setupDefaultMocks({ diff, fileContent: CONFLICT_CONTENT })

      clearHistory()
      await renderDiffView({
        file: makeStatusEntry({ isConflicted: true, status: 'conflicted' }),
      })

      expect(findCommands('get_file_diff').length).to.equal(0)
    })

    it('dispatches open-conflict-dialog when Open Merge Editor is clicked', async () => {
      const diff = makeDiffFile({ status: 'conflicted' })
      setupDefaultMocks({ diff, fileContent: CONFLICT_CONTENT })

      const el = await renderDiffView({
        file: makeStatusEntry({ isConflicted: true, status: 'conflicted' }),
      })

      let dispatched = false
      el.addEventListener('open-conflict-dialog', () => {
        dispatched = true
      })

      const btn = el.shadowRoot!.querySelector('.conflict-redirect-btn') as HTMLElement
      expect(btn).to.not.be.null
      btn.click()

      expect(dispatched).to.be.true
    })

    it('does not show the redirect for non-conflicted files', async () => {
      setupDefaultMocks()
      const el = await renderDiffView()

      expect(el.shadowRoot!.querySelector('.conflict-redirect')).to.be.null
    })
  })

  // ── Partial staging banner ──────────────────────────────────────────────
  describe('partial staging banner', () => {
    it('shows partial staging info when hasPartialStaging is true and file is unstaged', async () => {
      setupDefaultMocks()
      const el = await renderDiffView({
        file: makeStatusEntry({ isStaged: false }),
        hasPartialStaging: true,
      })

      const banner = el.shadowRoot!.querySelector('.partial-staging-info')
      expect(banner).to.not.be.null
      expect(banner!.textContent).to.include('staged changes')
    })

    it('does not show partial staging info when hasPartialStaging is false', async () => {
      setupDefaultMocks()
      const el = await renderDiffView({
        file: makeStatusEntry({ isStaged: false }),
        hasPartialStaging: false,
      })

      const banner = el.shadowRoot!.querySelector('.partial-staging-info')
      expect(banner).to.be.null
    })

    it('does not show partial staging info when file is staged', async () => {
      setupDefaultMocks()
      const el = await renderDiffView({
        file: makeStatusEntry({ isStaged: true }),
        hasPartialStaging: true,
      })

      const banner = el.shadowRoot!.querySelector('.partial-staging-info')
      expect(banner).to.be.null
    })
  })

  // ── Binary files ──────────────────────────────────────────────────────
  describe('file type detection', () => {
    it('shows binary diff component for binary non-image files', async () => {
      const diff = makeDiffFile({ isBinary: true, isImage: false })
      setupDefaultMocks({ diff })
      const el = await renderDiffView()

      const binaryDiff = el.shadowRoot!.querySelector('gn-binary-diff')
      expect(binaryDiff).to.not.be.null
    })

    it('does not show binary diff component for text files', async () => {
      setupDefaultMocks()
      const el = await renderDiffView()

      const binaryDiff = el.shadowRoot!.querySelector('gn-binary-diff')
      expect(binaryDiff).to.be.null
    })

    it('does not show Edit button for binary files', async () => {
      const diff = makeDiffFile({ isBinary: true, isImage: false })
      setupDefaultMocks({ diff })
      const el = await renderDiffView()

      // Binary notice replaces the entire header, so no edit button
      const editBtn = el.shadowRoot!.querySelector('.edit-btn')
      expect(editBtn).to.be.null
    })
  })

  // ── Error handling ──────────────────────────────────────────────────────
  describe('error handling', () => {
    it('shows error message when diff loading fails', async () => {
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_file_diff':
            throw new Error('Network error')
          case 'get_diff_tool':
            return { tool: null }
          default:
            return null
        }
      }

      const el = await renderDiffView()

      const errorDiv = el.shadowRoot!.querySelector('.error')
      expect(errorDiv).to.not.be.null
      expect(errorDiv!.textContent).to.include('Network error')
    })

    it('shows error from failed CommandResult', async () => {
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_file_diff':
            // invokeCommand wraps thrown errors into { success: false, error: ... }
            // but here we go through invoke directly, which throws and gets caught
            throw { code: 'DIFF_ERROR', message: 'Cannot diff deleted file' }
          case 'get_diff_tool':
            return { tool: null }
          default:
            return null
        }
      }

      const el = await renderDiffView()

      const errorDiv = el.shadowRoot!.querySelector('.error')
      expect(errorDiv).to.not.be.null
      expect(errorDiv!.textContent).to.include('Cannot diff deleted file')
    })
  })

  // ── Word wrap toggle ──────────────────────────────────────────────────
  describe('word wrap', () => {
    it('toggles word-wrap class on diff content when word wrap button is clicked', async () => {
      const el = await renderDiffView()

      // Initially no word-wrap
      let diffContent = el.shadowRoot!.querySelector('.diff-content')
      expect(diffContent).to.not.be.null
      expect(diffContent!.classList.contains('word-wrap')).to.be.false

      // Click word wrap button
      const viewBtns = el.shadowRoot!.querySelectorAll('.view-btn')
      const wordWrapBtn = Array.from(viewBtns).find(btn => btn.getAttribute('title') === 'Toggle word wrap')
      expect(wordWrapBtn).to.not.be.null
      ;(wordWrapBtn as HTMLElement).click()
      await el.updateComplete

      diffContent = el.shadowRoot!.querySelector('.diff-content')
      expect(diffContent).to.not.be.null
      expect(diffContent!.classList.contains('word-wrap')).to.be.true
    })

    it('toolbar button writes the shared Word Wrap setting', async () => {
      const el = await renderDiffView()

      clickWordWrapButton(el)
      await el.updateComplete

      expect(settingsStore.getState().wordWrap, 'the app setting is the source of truth').to.be.true
      const diffContent = el.shadowRoot!.querySelector('.diff-content')
      expect(diffContent!.classList.contains('word-wrap')).to.be.true
    })

    it('renders wrapped when the setting is already on', async () => {
      settingsStore.getState().setWordWrap(true)

      const el = await renderDiffView()

      const diffContent = el.shadowRoot!.querySelector('.diff-content')
      expect(diffContent!.classList.contains('word-wrap')).to.be.true
      const wordWrapBtn = findWordWrapButton(el)
      expect(wordWrapBtn!.classList.contains('active'), 'the toolbar button reflects it').to.be.true
    })

    it('follows the Settings dialog changing the setting while the diff is open', async () => {
      const el = await renderDiffView()
      let diffContent = el.shadowRoot!.querySelector('.diff-content')
      expect(diffContent!.classList.contains('word-wrap')).to.be.false

      settingsStore.getState().setWordWrap(true)
      await el.updateComplete

      diffContent = el.shadowRoot!.querySelector('.diff-content')
      expect(diffContent!.classList.contains('word-wrap')).to.be.true
    })

    it('no longer writes its own word-wrap storage key', async () => {
      const el = await renderDiffView()

      clickWordWrapButton(el)
      await el.updateComplete

      expect(localStorage.getItem('gitduda-diff-word-wrap')).to.be.null
    })

    it('stops following the setting once removed', async () => {
      const el = await renderDiffView()

      el.remove()
      settingsStore.getState().setWordWrap(true)

      expect((el as unknown as { wordWrap: boolean }).wordWrap, 'the subscription is torn down').to.be.false
    })
  })

  // ── Whitespace mode / context lines ───────────────────────────────────
  describe('diff render options', () => {
    function whitespaceSelect(el: GnDiffView): HTMLSelectElement {
      const select = el.shadowRoot!.querySelector<HTMLSelectElement>('#diff-ignore-whitespace')
      expect(select, 'the whitespace toolbar control exists').to.not.be.null
      return select!
    }

    function contextInput(el: GnDiffView): HTMLInputElement {
      const input = el.shadowRoot!.querySelector<HTMLInputElement>('#diff-context-lines')
      expect(input, 'the context-lines toolbar control exists').to.not.be.null
      return input!
    }

    function lastArgs(command: string): Record<string, unknown> {
      const calls = findCommands(command)
      expect(calls.length, `${command} was invoked`).to.be.greaterThan(0)
      return calls[calls.length - 1].args as Record<string, unknown>
    }

    it('sends both options on the unstaged working diff', async () => {
      settingsStore.getState().setDiffIgnoreWhitespace('change')
      settingsStore.getState().setDiffContextLines(7)

      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      await settleAsyncUpdates(el)

      const args = lastArgs('get_file_diff')
      expect(args.staged).to.be.false
      expect(args.ignoreWhitespace).to.equal('change')
      expect(args.contextLines).to.equal(7)
    })

    it('sends both options on the staged working diff', async () => {
      settingsStore.getState().setDiffIgnoreWhitespace('eol')
      settingsStore.getState().setDiffContextLines(1)

      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: true }) })
      await settleAsyncUpdates(el)

      const args = lastArgs('get_file_diff')
      expect(args.staged).to.be.true
      expect(args.ignoreWhitespace).to.equal('eol')
      expect(args.contextLines).to.equal(1)
    })

    it('sends both options on the commit-file diff', async () => {
      settingsStore.getState().setDiffIgnoreWhitespace('all')
      settingsStore.getState().setDiffContextLines(0)

      const el = await renderDiffView({
        file: null,
        commitFile: { commitOid: 'abc123', filePath: 'src/main.ts' },
      })
      await settleAsyncUpdates(el)

      const args = lastArgs('get_commit_file_diff')
      expect(args.commitOid).to.equal('abc123')
      expect(args.ignoreWhitespace).to.equal('all')
      expect(args.contextLines).to.equal(0)
    })

    it('sends no snake_case keys for the new options', async () => {
      const el = await renderDiffView()
      await settleAsyncUpdates(el)

      const args = lastArgs('get_file_diff')
      expect(Object.keys(args)).to.include('ignoreWhitespace')
      expect(Object.keys(args)).to.include('contextLines')
      expect(Object.keys(args)).to.not.include('ignore_whitespace')
      expect(Object.keys(args)).to.not.include('context_lines')
    })

    it('persists the whitespace choice and re-fetches with it', async () => {
      const el = await renderDiffView()
      await settleAsyncUpdates(el)
      clearHistory()

      const select = whitespaceSelect(el)
      select.value = 'all'
      select.dispatchEvent(new Event('change'))
      await settleAsyncUpdates(el)

      expect(settingsStore.getState().diffIgnoreWhitespace, 'written to the shared setting').to.equal('all')
      expect(lastArgs('get_file_diff').ignoreWhitespace).to.equal('all')
    })

    it('persists the context-line choice and re-fetches with it', async () => {
      const el = await renderDiffView()
      await settleAsyncUpdates(el)
      clearHistory()

      const input = contextInput(el)
      input.value = '9'
      input.dispatchEvent(new Event('change'))
      await settleAsyncUpdates(el)

      expect(settingsStore.getState().diffContextLines).to.equal(9)
      expect(lastArgs('get_file_diff').contextLines).to.equal(9)
    })

    it('clamps an out-of-range context-line entry and shows the clamped value', async () => {
      const el = await renderDiffView()
      await settleAsyncUpdates(el)
      clearHistory()

      const input = contextInput(el)
      input.value = '500'
      input.dispatchEvent(new Event('change'))
      await settleAsyncUpdates(el)

      expect(settingsStore.getState().diffContextLines).to.equal(20)
      expect(input.value, 'the field never shows a value the diff was not rendered with').to.equal('20')
      expect(lastArgs('get_file_diff').contextLines).to.equal(20)

      input.value = '-3'
      input.dispatchEvent(new Event('change'))
      await settleAsyncUpdates(el)

      expect(settingsStore.getState().diffContextLines).to.equal(0)
      expect(input.value).to.equal('0')
      expect(lastArgs('get_file_diff').contextLines).to.equal(0)
    })

    it('follows the Settings dialog changing either option while a diff is open', async () => {
      const el = await renderDiffView()
      await settleAsyncUpdates(el)
      clearHistory()

      settingsStore.getState().setDiffIgnoreWhitespace('all')
      await settleAsyncUpdates(el)
      expect(lastArgs('get_file_diff').ignoreWhitespace).to.equal('all')
      expect(whitespaceSelect(el).value, 'the toolbar control reflects it').to.equal('all')

      clearHistory()
      settingsStore.getState().setDiffContextLines(12)
      await settleAsyncUpdates(el)
      expect(lastArgs('get_file_diff').contextLines).to.equal(12)
      expect(contextInput(el).value).to.equal('12')
    })

    it('does not re-fetch when an unrelated setting changes', async () => {
      const el = await renderDiffView()
      await settleAsyncUpdates(el)
      clearHistory()

      settingsStore.getState().setWordWrap(true)
      await settleAsyncUpdates(el)

      expect(findCommands('get_file_diff').length, 'word wrap needs no new diff').to.equal(0)
    })

    it('shows the loading state while the re-fetch is in flight', async () => {
      const el = await renderDiffView()
      await settleAsyncUpdates(el)

      const pending = deferred<DiffFile>()
      mockInvoke = async (command: string) => {
        if (command === 'get_file_diff') return pending.promise
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const select = whitespaceSelect(el)
      select.value = 'all'
      select.dispatchEvent(new Event('change'))
      await flushAsyncUpdates(el)

      expect(el.shadowRoot!.querySelector('.loading'), 'the pane reports the re-fetch').to.not.be.null

      pending.resolve(makeDiffFile())
      await settleAsyncUpdates(el)
      expect(el.shadowRoot!.querySelector('.loading')).to.be.null
    })

    it('explains an empty diff caused by the whitespace mode', async () => {
      settingsStore.getState().setDiffIgnoreWhitespace('all')
      setupDefaultMocks({
        diff: makeDiffFile({ hunks: [], additions: 0, deletions: 0 }),
      })

      const el = await renderDiffView()
      await settleAsyncUpdates(el)

      const empty = el.shadowRoot!.querySelector('.empty')
      expect(empty, 'an empty diff is not a blank pane').to.not.be.null
      expect(empty!.textContent).to.contain('Ignore all whitespace')
    })

    it('explains an empty diff in split view too', async () => {
      settingsStore.getState().setDiffIgnoreWhitespace('all')
      setupDefaultMocks({
        diff: makeDiffFile({ hunks: [], additions: 0, deletions: 0 }),
      })

      const el = await renderDiffView()
      await settleAsyncUpdates(el)

      const splitBtn = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(btn => btn.getAttribute('title') === 'Split view')
      ;(splitBtn as HTMLElement).click()
      await el.updateComplete

      const empty = el.shadowRoot!.querySelector('.empty')
      expect(empty, 'split view must not show two blank panes').to.not.be.null
      expect(empty!.textContent).to.contain('Ignore all whitespace')
    })

    it('keeps the plain empty message when no whitespace mode is active', async () => {
      setupDefaultMocks({
        diff: makeDiffFile({ hunks: [], additions: 0, deletions: 0 }),
      })

      const el = await renderDiffView()
      await settleAsyncUpdates(el)

      expect(el.shadowRoot!.querySelector('.empty')!.textContent).to.contain('No changes in this file')
    })

    it('labels both controls for assistive technology', async () => {
      const el = await renderDiffView()

      expect(whitespaceSelect(el).getAttribute('aria-label')).to.equal('Whitespace handling')
      expect(contextInput(el).getAttribute('aria-label')).to.equal('Lines of context around each change')
      expect(contextInput(el).getAttribute('min')).to.equal('0')
      expect(contextInput(el).getAttribute('max')).to.equal('20')
    })

    it('shows the persisted whitespace mode on first render', async () => {
      settingsStore.getState().setDiffIgnoreWhitespace('change')

      const el = await renderDiffView()
      await settleAsyncUpdates(el)

      expect(whitespaceSelect(el).value, 'a restart keeps the choice visible').to.equal('change')
    })

    // ── Show entire file toggle ───────────────────────────────────────────
    describe('show entire file', () => {
      // Full new-file content: new lines 3-5 belong to the hunk below, the
      // rest are unchanged lines that only the entire-file view interpolates.
      const FULL_FILE_LINES = ['gap1', 'gap2', 'ctx3', 'new4', 'ctx5', 'gap6', 'gap7']
      const GAP_LINES = ['gap1', 'gap2', 'gap6', 'gap7']

      function makeEntireFileDiff(overrides: Partial<DiffFile> = {}): DiffFile {
        return makeDiffFile({
          hunks: [
            makeDiffHunk({
              header: '@@ -3,3 +3,3 @@',
              oldStart: 3,
              oldLines: 3,
              newStart: 3,
              newLines: 3,
              lines: [
                makeDiffLine({ content: 'ctx3', origin: 'context', oldLineNo: 3, newLineNo: 3 }),
                makeDiffLine({ content: 'old4', origin: 'deletion', oldLineNo: 4, newLineNo: null }),
                makeDiffLine({ content: 'new4', origin: 'addition', oldLineNo: null, newLineNo: 4 }),
                makeDiffLine({ content: 'ctx5', origin: 'context', oldLineNo: 5, newLineNo: 5 }),
              ],
            }),
          ],
          ...overrides,
        })
      }

      function setupEntireFileMocks(opts: { diff?: DiffFile; contentFails?: boolean } = {}): void {
        const diff = opts.diff ?? makeEntireFileDiff()
        mockInvoke = async (command: string) => {
          switch (command) {
            case 'get_file_diff':
            case 'get_commit_file_diff':
              return diff
            case 'get_diff_file_content':
              if (opts.contentFails) throw new Error('content unavailable')
              return FULL_FILE_LINES
            case 'get_diff_tool':
              return { tool: null }
            default:
              return null
          }
        }
      }

      function entireFileButton(el: GnDiffView): HTMLButtonElement | null {
        return el.shadowRoot!.querySelector<HTMLButtonElement>('button[aria-label="Show entire file"]')
      }

      async function toggleEntireFile(el: GnDiffView): Promise<void> {
        const btn = entireFileButton(el)
        expect(btn, 'the entire-file toolbar button exists').to.not.be.null
        btn!.click()
        await settleAsyncUpdates(el)
      }

      async function switchToSplit(el: GnDiffView): Promise<void> {
        const splitBtn = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(btn => btn.getAttribute('title') === 'Split view')
        expect(splitBtn, 'the split view button exists').to.not.be.undefined
        ;(splitBtn as HTMLElement).click()
        await el.updateComplete
      }

      it('places the button between the context input and the word wrap button', async () => {
        setupEntireFileMocks()
        const el = await renderDiffView()
        await settleAsyncUpdates(el)

        const btn = entireFileButton(el)
        expect(btn, 'the entire-file toolbar button exists').to.not.be.null
        expect(btn!.getAttribute('aria-pressed')).to.equal('false')
        expect(btn!.previousElementSibling, 'directly after the Context control').to.equal(contextInput(el).closest('.diff-option'))
        expect(btn!.nextElementSibling, 'directly before the word wrap button').to.equal(findWordWrapButton(el))
      })

      it('disables the context input, keeps the setting and skips the line cap when enabled', async () => {
        setupEntireFileMocks()
        const el = await renderDiffView()
        await settleAsyncUpdates(el)

        expect(lastArgs('get_file_diff').maxLines, 'the default diff is capped').to.be.a('number')
        expect(contextInput(el).disabled).to.be.false
        clearHistory()

        await toggleEntireFile(el)

        expect(entireFileButton(el)!.getAttribute('aria-pressed')).to.equal('true')
        expect(contextInput(el).disabled, 'context lines are meaningless for the whole file').to.be.true
        expect(settingsStore.getState().diffContextLines, 'the toggle is ephemeral and never touches Settings').to.equal(3)
        expect(lastArgs('get_file_diff').maxLines, 'the entire-file diff is not truncated').to.be.undefined
        expect(findCommands('get_diff_file_content').length, 'the full content is fetched').to.equal(1)
      })

      it('renders the unchanged gap lines in unified view', async () => {
        setupEntireFileMocks()
        const el = await renderDiffView()
        await settleAsyncUpdates(el)
        expect(el.shadowRoot!.querySelector('.full-file-gap'), 'no gap lines before the toggle').to.be.null

        await toggleEntireFile(el)

        const gapText = Array.from(el.shadowRoot!.querySelectorAll('.full-file-gap .line.context')).map(line => line.textContent ?? '')
        expect(gapText.length).to.equal(GAP_LINES.length)
        GAP_LINES.forEach((content, i) => expect(gapText[i]).to.include(content))
        // The real hunk is still rendered next to the gaps.
        expect(el.shadowRoot!.querySelector('.stage-btn.stage')).to.not.be.null
      })

      it('renders the unchanged gap lines in split view', async () => {
        setupEntireFileMocks()
        const el = await renderDiffView()
        await settleAsyncUpdates(el)
        await toggleEntireFile(el)
        await switchToSplit(el)

        const panes = el.shadowRoot!.querySelectorAll('.split-pane')
        expect(panes.length).to.equal(2)
        for (const pane of Array.from(panes)) {
          for (const content of GAP_LINES) {
            expect(pane.textContent, `${content} appears on both sides`).to.include(content)
          }
        }
      })

      it('resets the toggle when the selected file changes', async () => {
        setupEntireFileMocks()
        const el = await renderDiffView()
        await settleAsyncUpdates(el)
        await toggleEntireFile(el)
        expect(contextInput(el).disabled).to.be.true

        el.file = makeStatusEntry({ path: 'src/other.ts' })
        await settleAsyncUpdates(el)

        expect(entireFileButton(el)!.getAttribute('aria-pressed')).to.equal('false')
        expect(contextInput(el).disabled, 'the context input is usable again').to.be.false
        expect(el.shadowRoot!.querySelector('.full-file-gap')).to.be.null
      })

      it('resets the toggle when the selected commit file changes', async () => {
        setupEntireFileMocks()
        const el = await renderDiffView({
          file: null,
          commitFile: { commitOid: 'abc123', filePath: 'src/main.ts' },
        })
        await settleAsyncUpdates(el)
        await toggleEntireFile(el)
        expect(entireFileButton(el)!.getAttribute('aria-pressed')).to.equal('true')

        el.commitFile = { commitOid: 'def456', filePath: 'src/other.ts' }
        await settleAsyncUpdates(el)

        expect(entireFileButton(el)!.getAttribute('aria-pressed')).to.equal('false')
        expect(contextInput(el).disabled).to.be.false
      })

      it('keeps the normal diff visible and the state consistent when the file content fails to load', async () => {
        setupEntireFileMocks({ contentFails: true })
        const el = await renderDiffView()
        await settleAsyncUpdates(el)
        uiStore.setState({ toasts: [] })

        await toggleEntireFile(el)

        expect(el.shadowRoot!.querySelector('.stage-btn.stage'), 'the normal diff is still rendered').to.not.be.null
        expect(el.shadowRoot!.textContent).to.include('ctx3')
        expect(el.shadowRoot!.querySelector('.full-file-gap'), 'no gap lines without content').to.be.null
        expect(entireFileButton(el)!.getAttribute('aria-pressed'), 'the toggle falls back to off').to.equal('false')
        expect(entireFileButton(el)!.disabled).to.be.false
        expect(contextInput(el).disabled).to.be.false
        expect(uiStore.getState().toasts.filter(t => t.type === 'error').length, 'the failure is surfaced').to.equal(1)
      })

      it('stages only the real hunk lines, never the gap lines', async () => {
        setupEntireFileMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
        await settleAsyncUpdates(el)
        await toggleEntireFile(el)
        expect(el.shadowRoot!.querySelector('.full-file-gap'), 'gap lines are on screen').to.not.be.null
        clearHistory()

        ;(el.shadowRoot!.querySelector('.stage-btn.stage') as HTMLElement).click()
        await settleAsyncUpdates(el)

        const calls = findCommands('stage_hunk')
        expect(calls.length, 'stage_hunk was invoked once').to.equal(1)
        const args = calls[0].args as Record<string, unknown>
        const payload = (args?.args ?? args) as Record<string, unknown>
        const patchLines = String(payload.patch ?? '').split('\n')
        expect(patchLines).to.include('-old4')
        expect(patchLines).to.include('+new4')
        expect(
          patchLines.filter(line => line.includes('gap')),
          'no padding line leaks into the patch',
        ).to.deep.equal([])
        expect(patchLines.some(line => line.startsWith('@@ -3,3 +3,3 @@'))).to.be.true
      })

      for (const [label, diff] of [
        ['a binary file', makeEntireFileDiff({ isBinary: true, hunks: [] })],
        ['an image', makeEntireFileDiff({ isBinary: true, isImage: true, imageType: 'png', hunks: [] })],
        ['a deleted file', makeEntireFileDiff({ status: 'deleted' })],
      ] as const) {
        it(`is unavailable for ${label}`, async () => {
          setupEntireFileMocks({ diff })
          const el = await renderDiffView()
          await settleAsyncUpdates(el)

          const btn = entireFileButton(el)
          expect(btn === null || btn.disabled, 'the toggle is hidden or disabled').to.be.true
          if (btn) {
            btn.click()
            await settleAsyncUpdates(el)
            expect(btn.getAttribute('aria-pressed')).to.equal('false')
          }
          expect(findCommands('get_diff_file_content').length, 'no content is fetched').to.equal(0)
        })
      }
    })
  })

  // ── Split view rendering ──────────────────────────────────────────────
  describe('split view rendering', () => {
    it('renders deletion lines on the left pane and addition lines on the right pane', async () => {
      const el = await renderDiffView()

      // Switch to split view
      const viewBtns = el.shadowRoot!.querySelectorAll('.view-btn')
      const splitBtn = Array.from(viewBtns).find(btn => btn.getAttribute('title') === 'Split view')
      ;(splitBtn as HTMLElement).click()
      await el.updateComplete

      const splitPanes = el.shadowRoot!.querySelectorAll('.split-pane')
      expect(splitPanes.length).to.equal(2)

      // Left pane (Original) should have deletion lines
      const leftDeletions = splitPanes[0].querySelectorAll('.split-line.code-deletion')
      expect(leftDeletions.length).to.be.greaterThan(0)

      // Right pane (Modified) should have addition lines
      const rightAdditions = splitPanes[1].querySelectorAll('.split-line.code-addition')
      expect(rightAdditions.length).to.be.greaterThan(0)
    })
  })

  // ── Split view staging ────────────────────────────────────────────────
  // Split view used to be read-only: no hunk Stage/Unstage buttons, no line
  // checkboxes, no click-to-select and no selection actions bar — while the
  // header still offered the line-selection toggle that did nothing there.
  describe('split view staging', () => {
    function headerBtn(el: GnDiffView, title: string): HTMLElement {
      const btn = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(b => b.getAttribute('title') === title)
      expect(btn, `header button "${title}"`).to.not.be.undefined
      return btn as HTMLElement
    }

    async function switchToSplit(el: GnDiffView): Promise<void> {
      headerBtn(el, 'Split view').click()
      await el.updateComplete
    }

    async function enterLineSelectionMode(el: GnDiffView): Promise<void> {
      headerBtn(el, 'Toggle line selection mode for staging individual lines').click()
      await el.updateComplete
    }

    /** The Modified pane, which is where the hunk actions live. */
    function modifiedPane(el: GnDiffView): Element {
      const panes = el.shadowRoot!.querySelectorAll('.split-pane')
      expect(panes.length, 'both split panes render').to.equal(2)
      return panes[1]
    }

    function lastPatch(command: string): string {
      const calls = findCommands(command)
      expect(calls.length, `${command} should have been invoked once`).to.equal(1)
      const args = calls[0].args as Record<string, unknown>
      const payload = (args?.args ?? args) as Record<string, unknown>
      return String(payload.patch ?? '')
    }

    it('shows Stage buttons on split-view hunk separators for an unstaged file', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      await switchToSplit(el)

      const stageBtn = modifiedPane(el).querySelector('.stage-btn.stage')
      expect(stageBtn, 'the split view offers hunk staging').to.not.be.null
      expect(stageBtn!.textContent).to.include('Stage')
    })

    it('shows Unstage buttons on split-view hunk separators for a staged file', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: true }) })
      await switchToSplit(el)

      const unstageBtn = modifiedPane(el).querySelector('.stage-btn.unstage')
      expect(unstageBtn, 'the split view offers hunk unstaging').to.not.be.null
      expect(unstageBtn!.textContent).to.include('Unstage')
    })

    it('stages a hunk from split view', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      await switchToSplit(el)

      clearHistory()
      ;(modifiedPane(el).querySelector('.stage-btn.stage') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      const patch = lastPatch('stage_hunk')
      expect(patch).to.include('+new line')
      expect(patch).to.include('-old line')
    })

    it('does not show stage buttons in split view for commit diffs', async () => {
      const el = await renderDiffView({
        file: null,
        commitFile: { commitOid: 'abc123', filePath: 'src/main.ts' },
      })
      await switchToSplit(el)

      expect(el.shadowRoot!.querySelector('.stage-btn'), 'commit diffs cannot be staged').to.be.null
    })

    it('renders checkboxes on split changed lines in line-selection mode', async () => {
      const el = await renderDiffView()
      await enterLineSelectionMode(el)
      await switchToSplit(el)

      const addCheckbox = el.shadowRoot!.querySelector('.split-line.code-addition .line-checkbox')
      const delCheckbox = el.shadowRoot!.querySelector('.split-line.code-deletion .line-checkbox')
      expect(addCheckbox, 'addition rows are selectable').to.not.be.null
      expect(delCheckbox, 'deletion rows are selectable').to.not.be.null
    })

    it('clicking a changed line in split view selects it and shows the selection actions bar', async () => {
      const el = await renderDiffView()
      await enterLineSelectionMode(el)
      await switchToSplit(el)

      const addLine = el.shadowRoot!.querySelector('.split-line.code-addition') as HTMLElement
      expect(addLine).to.not.be.null
      addLine.click()
      await el.updateComplete

      expect(el.shadowRoot!.querySelector('.split-line.code-addition')!.classList.contains('selected'), 'the clicked row is marked selected').to.be.true

      const actions = el.shadowRoot!.querySelector('.selection-actions')
      expect(actions, 'the selection actions bar is reachable from split view').to.not.be.null
      expect(actions!.textContent).to.include('1 line selected')
    })

    it('Stage Selected stages only the lines picked in split view', async () => {
      const el = await renderDiffView()
      await enterLineSelectionMode(el)
      await switchToSplit(el)

      ;(el.shadowRoot!.querySelector('.split-line.code-addition') as HTMLElement).click()
      await el.updateComplete

      clearHistory()
      ;(el.shadowRoot!.querySelector('.selection-actions .selection-btn.primary') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      const lines = lastPatch('stage_hunk').split('\n')
      expect(lines).to.include('+new line')
      // The deletion was not selected, so it stays in the index as context.
      expect(lines.some(l => l.startsWith('-old line'))).to.be.false
      expect(lines).to.include(' old line')
    })

    it('a whitespace-only split row selects both of its lines', async () => {
      // One change shown on both sides — selecting it must select the
      // deletion AND the addition, the same rule the unified view applies.
      const diff = makeDiffFile({
        hunks: [
          makeDiffHunk({
            header: '@@ -1,2 +1,2 @@',
            oldStart: 1,
            oldLines: 2,
            newStart: 1,
            newLines: 2,
            lines: [
              makeDiffLine({ content: 'ctx', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
              makeDiffLine({
                content: '    indented',
                origin: 'deletion',
                oldLineNo: 2,
                newLineNo: null,
              }),
              makeDiffLine({
                content: '\tindented',
                origin: 'addition',
                oldLineNo: null,
                newLineNo: 2,
              }),
            ],
          }),
        ],
      })
      setupDefaultMocks({ diff })
      const el = await renderDiffView()
      await enterLineSelectionMode(el)
      await switchToSplit(el)

      const panes = el.shadowRoot!.querySelectorAll('.split-pane')
      const leftCell = panes[0].querySelector('.split-line.code-ws-change') as HTMLElement
      expect(leftCell, 'the whitespace-only row renders on the Original side').to.not.be.null
      leftCell.click()
      await el.updateComplete

      const selected = (el as unknown as { selectedLines: Set<string> }).selectedLines
      expect(Array.from(selected).sort()).to.deep.equal(['0-1', '0-2'])
      expect(panes[0].querySelector('.split-line.code-ws-change')!.classList.contains('selected')).to.be.true
      expect(panes[1].querySelector('.split-line.code-ws-change')!.classList.contains('selected')).to.be.true
    })

    it('surfaces an error when staging a hunk from split view fails', async () => {
      const diff = makeDiffFile()
      mockInvoke = async (command: string) => {
        if (command === 'stage_hunk') throw new Error('index.lock exists')
        if (command === 'get_file_diff') return diff
        return null
      }
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      await switchToSplit(el)
      uiStore.setState({ toasts: [] })

      ;(modifiedPane(el).querySelector('.stage-btn.stage') as HTMLElement).click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const errors = uiStore.getState().toasts.filter(t => t.type === 'error')
      expect(errors.length, 'the failure is not silent').to.equal(1)
      expect(errors[0].message).to.include('Failed to stage hunk')
    })
  })

  // ── Hunk stage/unstage buttons ────────────────────────────────────────
  describe('hunk staging', () => {
    it('shows Stage button for unstaged file hunks', async () => {
      setupDefaultMocks()
      const el = await renderDiffView({
        file: makeStatusEntry({ isStaged: false }),
      })

      const stageBtn = el.shadowRoot!.querySelector('.stage-btn.stage')
      expect(stageBtn).to.not.be.null
      expect(stageBtn!.textContent).to.include('Stage')
    })

    it('shows Unstage button for staged file hunks', async () => {
      setupDefaultMocks()
      const el = await renderDiffView({
        file: makeStatusEntry({ isStaged: true }),
      })

      const unstageBtn = el.shadowRoot!.querySelector('.stage-btn.unstage')
      expect(unstageBtn).to.not.be.null
      expect(unstageBtn!.textContent).to.include('Unstage')
    })

    it('does not show stage buttons for commit diffs', async () => {
      const diff = makeDiffFile()
      setupDefaultMocks({ diff })
      const el = await renderDiffView({
        file: null,
        commitFile: { commitOid: 'abc123', filePath: 'src/main.ts' },
      })

      const stageBtn = el.shadowRoot!.querySelector('.stage-btn')
      expect(stageBtn).to.be.null
    })
  })

  // ── Truncated / full diff ─────────────────────────────────────────────
  describe('truncated diff', () => {
    it('passes a default maxLines cap on the initial working diff fetch', async () => {
      setupDefaultMocks()
      await renderDiffView({ file: makeStatusEntry() })

      const calls = findCommands('get_file_diff')
      expect(calls.length).to.be.greaterThan(0)
      const args = calls[calls.length - 1].args as { maxLines?: number }
      expect(args.maxLines).to.equal(3000)
    })

    it('passes a default maxLines cap on the initial commit diff fetch', async () => {
      setupDefaultMocks()
      await renderDiffView({
        file: null,
        commitFile: { commitOid: 'abc123', filePath: 'src/main.ts' },
      })

      const calls = findCommands('get_commit_file_diff')
      expect(calls.length).to.be.greaterThan(0)
      const args = calls[calls.length - 1].args as { maxLines?: number }
      expect(args.maxLines).to.equal(3000)
    })

    it('shows the "Load full diff" banner when the diff is truncated', async () => {
      const diff = makeDiffFile({ truncated: true, totalLines: 50000 })
      setupDefaultMocks({ diff })
      const el = await renderDiffView()

      const banner = el.shadowRoot!.querySelector('.large-diff-info')
      expect(banner).to.not.be.null
      const btn = banner!.querySelector('.btn-link')
      expect(btn).to.not.be.null
      expect(btn!.textContent).to.include('Load full diff')
    })

    it('re-fetches without a maxLines cap and hides the banner when "Load full diff" is clicked', async () => {
      // First load: truncated. Second load (full): not truncated.
      let firstLoad = true
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_file_diff': {
            if (firstLoad) {
              firstLoad = false
              return makeDiffFile({ truncated: true, totalLines: 50000 })
            }
            return makeDiffFile({ truncated: false })
          }
          case 'get_diff_tool':
            return { tool: null }
          default:
            return null
        }
      }

      const el = await renderDiffView()

      // Banner present initially
      expect(el.shadowRoot!.querySelector('.large-diff-info')).to.not.be.null

      clearHistory()
      const btn = el.shadowRoot!.querySelector('.large-diff-info .btn-link') as HTMLElement
      btn.click()

      // Wait for the re-fetch to settle
      const start = Date.now()
      while (Date.now() - start < 2000) {
        await new Promise(r => setTimeout(r, 50))
        await el.updateComplete
        if (!(el as unknown as { loading: boolean }).loading) break
      }
      await el.updateComplete

      // The re-fetch used no maxLines cap
      const calls = findCommands('get_file_diff')
      expect(calls.length).to.be.greaterThan(0)
      const args = calls[calls.length - 1].args as { maxLines?: number }
      expect(args.maxLines).to.equal(undefined)

      // Banner is gone now that the full diff is loaded
      expect(el.shadowRoot!.querySelector('.large-diff-info')).to.be.null
    })

    it('does not dispatch a load-full-diff event (handled internally)', async () => {
      const diff = makeDiffFile({ truncated: true, totalLines: 50000 })
      setupDefaultMocks({ diff })
      const el = await renderDiffView()

      let eventFired = false
      el.addEventListener('load-full-diff', () => {
        eventFired = true
      })

      const btn = el.shadowRoot!.querySelector('.large-diff-info .btn-link') as HTMLElement
      btn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      expect(eventFired).to.be.false
    })
  })

  // ── File status badge ──────────────────────────────────────────────────
  describe('file status badge', () => {
    it('renders the file status badge with correct class', async () => {
      setupDefaultMocks()
      const el = await renderDiffView()

      const statusBadge = el.shadowRoot!.querySelector('.file-status')
      expect(statusBadge).to.not.be.null
      expect(statusBadge!.classList.contains('modified')).to.be.true
      expect(statusBadge!.textContent).to.include('modified')
    })

    it('renders "new" status for new files', async () => {
      const diff = makeDiffFile({ status: 'new' })
      setupDefaultMocks({ diff })
      const el = await renderDiffView({
        file: makeStatusEntry({ status: 'new' }),
      })

      const statusBadge = el.shadowRoot!.querySelector('.file-status')
      expect(statusBadge).to.not.be.null
      expect(statusBadge!.classList.contains('new')).to.be.true
    })
  })

  // ── Patch construction: no-newline markers and CRLF content ──────────────
  // Regression tests for hunk/line staging producing patches that byte-match
  // the index (findings: EOFNL markers and CR stripping).
  describe('patch construction', () => {
    async function bareView(): Promise<GnDiffView> {
      const el = await fixture<GnDiffView>(html`<gn-diff-view></gn-diff-view>`)
      await el.updateComplete
      return el
    }

    it('buildHunkPatch keeps the \\r in CRLF content lines', async () => {
      const el = await bareView()
      const hunk = makeDiffHunk({
        header: '@@ -1,2 +1,2 @@',
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [
          makeDiffLine({ content: 'ctx\r\n', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'old\r\n', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
          makeDiffLine({ content: 'new\r\n', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
        ],
      })
      ;(el as unknown as { file: unknown }).file = makeStatusEntry({ path: 'f.txt' })
      ;(el as unknown as { diff: unknown }).diff = makeDiffFile({ path: 'f.txt', hunks: [hunk] })

      const patch = (el as unknown as { buildHunkPatch: (h: DiffHunk) => string }).buildHunkPatch(hunk)
      const patchLines = patch.split('\n')
      // \r is preserved (part of the file bytes); only the \n terminator is stripped.
      expect(patchLines).to.include(' ctx\r')
      expect(patchLines).to.include('-old\r')
      expect(patchLines).to.include('+new\r')
    })

    // A hunk with BOTH a selected and an unselected change of each kind — the
    // shape that made partial unstaging fail on every mixed hunk.
    function mixedHunk() {
      return makeDiffHunk({
        header: '@@ -1,4 +1,4 @@',
        oldStart: 1,
        oldLines: 4,
        newStart: 1,
        newLines: 4,
        lines: [
          makeDiffLine({ content: 'ctx\n', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'del-sel\n', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
          makeDiffLine({ content: 'del-unsel\n', origin: 'deletion', oldLineNo: 3, newLineNo: null }),
          makeDiffLine({ content: 'add-sel\n', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
          makeDiffLine({ content: 'add-unsel\n', origin: 'addition', oldLineNo: null, newLineNo: 3 }),
        ],
      })
    }

    async function viewWithMixedHunk(): Promise<GnDiffView> {
      const el = await bareView()
      ;(el as unknown as { repositoryPath: string }).repositoryPath = REPO_PATH
      ;(el as unknown as { file: unknown }).file = makeStatusEntry({ path: 'f.txt' })
      await el.updateComplete
      ;(el as unknown as { diff: unknown }).diff = makeDiffFile({
        path: 'f.txt',
        hunks: [mixedHunk()],
      })
      ;(
        el as unknown as {
          loadedWorkingDiffContext: {
            repositoryPath: string
            filePath: string
            isStaged: boolean
          }
        }
      ).loadedWorkingDiffContext = {
        repositoryPath: REPO_PATH,
        filePath: 'f.txt',
        isStaged: false,
      }
      // Select the deletion at index 1 and the addition at index 3.
      ;(el as unknown as { selectedLines: Set<string> }).selectedLines = new Set(['0-1', '0-3'])
      return el
    }

    type PatchBuilder = { buildSelectedLinesPatch: (d?: 'stage' | 'unstage' | 'discard', selected?: ReadonlySet<string>) => string }

    it('staging keeps an unselected deletion as context and omits an unselected addition', async () => {
      const el = await viewWithMixedHunk()
      const patch = (el as unknown as PatchBuilder).buildSelectedLinesPatch('stage')
      const lines = patch.split('\n')

      expect(lines).to.include('-del-sel')
      expect(lines).to.include('+add-sel')
      // Still in the index, so it is context on both sides.
      expect(lines).to.include(' del-unsel')
      // Not in the index yet, so it must not appear at all.
      expect(lines.some(l => l.includes('add-unsel'))).to.be.false
    })

    it('unstaging omits an unselected deletion and keeps an unselected addition as context', async () => {
      const el = await viewWithMixedHunk()
      const patch = (el as unknown as PatchBuilder).buildSelectedLinesPatch('unstage')
      const lines = patch.split('\n')

      expect(lines).to.include('-del-sel')
      expect(lines).to.include('+add-sel')
      // The deletion is already in the index, so this line is NOT there —
      // emitting it as context makes the reverse apply reject the patch.
      expect(
        lines.some(l => l.includes('del-unsel')),
        'an unselected deletion must not appear in an unstage patch',
      ).to.be.false
      // The addition IS in the index and is staying, so it is context.
      expect(lines).to.include(' add-unsel')
    })

    it('discarding omits an unselected deletion and keeps an unselected addition as context, byte-identical to unstaging', async () => {
      const el = await viewWithMixedHunk()
      const view = el as unknown as PatchBuilder
      const patch = view.buildSelectedLinesPatch('discard')
      const lines = patch.split('\n')

      expect(lines).to.include('-del-sel')
      expect(lines).to.include('+add-sel')
      // Discarding reverse-applies against the worktree, exactly like unstaging
      // does against the index: the unselected deletion is not in the worktree
      // (emitting it as context would make the reverse apply reject the
      // patch), while the unselected addition is in it and stays as context.
      expect(
        lines.some(l => l.includes('del-unsel')),
        'an unselected deletion must not appear in a discard patch',
      ).to.be.false
      expect(lines).to.include(' add-unsel')
      expect(patch, "'discard' must be the same transformation as 'unstage'").to.equal(view.buildSelectedLinesPatch('unstage'))
    })

    it('buildSelectedLinesPatch uses the selection parameter without touching this.selectedLines', async () => {
      const el = await viewWithMixedHunk()
      const view = el as unknown as PatchBuilder

      const patch = view.buildSelectedLinesPatch('discard', new Set(['0-3']))
      const lines = patch.split('\n')

      expect(lines).to.include('+add-sel')
      expect(
        lines.some(l => l.includes('del-sel')),
        'only the addition was passed in the selection parameter',
      ).to.be.false
      expect([...(el as unknown as { selectedLines: Set<string> }).selectedLines], 'the user selection must be untouched').to.have.members(['0-1', '0-3'])
    })

    it('unstageSelectedLines sends an unstage-shaped patch to the backend', async () => {
      // The direction must be wired at the CALL SITE, not just supported by the
      // builder: unstage_hunk reverse-applies the patch, so a patch built with
      // the staging transformation is rejected for every mixed hunk.
      const el = await viewWithMixedHunk()
      ;(el as unknown as { repositoryPath: string }).repositoryPath = '/test/repo'

      clearHistory()
      mockInvoke = () => Promise.resolve(null)
      await (el as unknown as { unstageSelectedLines: () => Promise<boolean> }).unstageSelectedLines()

      const calls = findCommands('unstage_hunk')
      expect(calls.length, 'unstage_hunk should have been invoked').to.equal(1)

      const args = calls[0].args as Record<string, unknown>
      const payload = (args?.args ?? args) as Record<string, unknown>
      const patch = String(payload.patch ?? payload.patchText ?? '')
      const lines = patch.split('\n')

      expect(
        lines.some(l => l.includes('del-unsel')),
        'the patch sent to unstage_hunk still used the staging transformation',
      ).to.be.false
      expect(lines).to.include(' add-unsel')
    })

    it('hunk header counts match the emitted lines in every direction', async () => {
      const countFor = (patch: string) => {
        const lines = patch.split('\n')
        const header = lines.find(l => l.startsWith('@@'))!
        const m = /@@ -\d+,(\d+) \+\d+,(\d+) @@/.exec(header)!
        const body = lines.slice(lines.indexOf(header) + 1).filter(l => l.length > 0)
        const oldSide = body.filter(l => l.startsWith(' ') || l.startsWith('-')).length
        const newSide = body.filter(l => l.startsWith(' ') || l.startsWith('+')).length
        return { declaredOld: Number(m[1]), declaredNew: Number(m[2]), oldSide, newSide }
      }

      for (const direction of ['stage', 'unstage', 'discard'] as const) {
        const el = await viewWithMixedHunk()
        const c = countFor((el as unknown as PatchBuilder).buildSelectedLinesPatch(direction))
        expect(c.declaredOld, `${direction}: old count`).to.equal(c.oldSide)
        expect(c.declaredNew, `${direction}: new count`).to.equal(c.newSide)
      }
    })

    it('buildSelectedLinesPatch emits "\\ No newline at end of file" markers', async () => {
      const el = await bareView()
      // Mirrors libgit2 output for a file whose last line lacks a trailing
      // newline on both sides: the marker follows the annotated content line.
      const hunk = makeDiffHunk({
        header: '@@ -1,3 +1,3 @@',
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 3,
        lines: [
          makeDiffLine({ content: 'line1\n', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'line2\n', origin: 'context', oldLineNo: 2, newLineNo: 2 }),
          makeDiffLine({ content: 'last', origin: 'deletion', oldLineNo: 3, newLineNo: null }),
          makeDiffLine({ content: '\n\\ No newline at end of file\n', origin: 'add-eofnl', oldLineNo: null, newLineNo: null }),
          makeDiffLine({ content: 'CHANGED', origin: 'addition', oldLineNo: null, newLineNo: 3 }),
          makeDiffLine({ content: '\n\\ No newline at end of file\n', origin: 'del-eofnl', oldLineNo: null, newLineNo: null }),
        ],
      })
      ;(el as unknown as { file: unknown }).file = makeStatusEntry({ path: 'f.txt' })
      ;(el as unknown as { diff: unknown }).diff = makeDiffFile({ path: 'f.txt', hunks: [hunk] })
      // Select the deletion (index 2) and the addition (index 4).
      ;(el as unknown as { selectedLines: Set<string> }).selectedLines = new Set(['0-2', '0-4'])

      const patch = (el as unknown as { buildSelectedLinesPatch: () => string }).buildSelectedLinesPatch()

      // The marker must appear immediately after both the deleted and the added
      // last line — not be dropped.
      expect(patch).to.contain('-last\n\\ No newline at end of file\n')
      expect(patch).to.contain('+CHANGED\n\\ No newline at end of file')
    })

    it('buildSelectedLinesPatch skips the newline marker of an unselected addition', async () => {
      const el = await bareView()
      // Appending a line without a trailing newline: only the new side lacks
      // the newline. If the addition is not selected, its marker must not leak
      // into the patch (which would otherwise fail to apply).
      const hunk = makeDiffHunk({
        header: '@@ -1,1 +1,2 @@',
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 2,
        lines: [
          makeDiffLine({ content: 'line1\n', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'new', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
          makeDiffLine({ content: '\n\\ No newline at end of file\n', origin: 'del-eofnl', oldLineNo: null, newLineNo: null }),
        ],
      })
      ;(el as unknown as { file: unknown }).file = makeStatusEntry({ path: 'f.txt' })
      ;(el as unknown as { diff: unknown }).diff = makeDiffFile({ path: 'f.txt', hunks: [hunk] })
      // Select nothing meaningful — the addition (index 1) is NOT selected.
      ;(el as unknown as { selectedLines: Set<string> }).selectedLines = new Set(['0-0'])

      const patch = (el as unknown as { buildSelectedLinesPatch: () => string }).buildSelectedLinesPatch()
      // No change selected → empty patch, and certainly no stray marker.
      expect(patch).to.not.contain('No newline at end of file')
    })

    it('findChangeBlock returns exactly the clicked block of a merged hunk and null on non-change lines', async () => {
      const el = await bareView()
      const hunk = makeMergedHunkDiff().hunks[0]
      const findChangeBlock = (el as unknown as { findChangeBlock: (h: DiffHunk, i: number) => number[] | null }).findChangeBlock

      // The three blocks of the issue #59 fixture: edit, 3-line insertion, edit.
      for (const index of [1, 2]) expect(findChangeBlock(hunk, index), `line ${index} belongs to block 1`).to.deep.equal([1, 2])
      for (const index of [4, 5, 6]) expect(findChangeBlock(hunk, index), `line ${index} belongs to block 2`).to.deep.equal([4, 5, 6])
      for (const index of [9, 10]) expect(findChangeBlock(hunk, index), `line ${index} belongs to block 3`).to.deep.equal([9, 10])
      // Context lines are block boundaries, never blocks.
      for (const index of [0, 3, 7, 8, 11]) expect(findChangeBlock(hunk, index), `context line ${index} has no block`).to.be.null
    })

    it('findChangeBlock skips no-newline markers without splitting the block or returning them', async () => {
      const el = await bareView()
      const hunk = makeDiffHunk({
        header: '@@ -1,2 +1,2 @@',
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [
          makeDiffLine({ content: 'ctx\n', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'last', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
          makeDiffLine({ content: '\n\\ No newline at end of file\n', origin: 'add-eofnl', oldLineNo: null, newLineNo: null }),
          makeDiffLine({ content: 'CHANGED', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
          makeDiffLine({ content: '\n\\ No newline at end of file\n', origin: 'del-eofnl', oldLineNo: null, newLineNo: null }),
        ],
      })
      const findChangeBlock = (el as unknown as { findChangeBlock: (h: DiffHunk, i: number) => number[] | null }).findChangeBlock

      // "-last", marker, "+CHANGED" is ONE block: a marker annotates the line
      // right before it, so it neither breaks the run nor belongs to it.
      expect(findChangeBlock(hunk, 1)).to.deep.equal([1, 3])
      expect(findChangeBlock(hunk, 3)).to.deep.equal([1, 3])
      // The markers themselves are not changes.
      expect(findChangeBlock(hunk, 2)).to.be.null
      expect(findChangeBlock(hunk, 4)).to.be.null
    })

    it('discard block patches keep the \\r of CRLF content lines', async () => {
      const el = await bareView()
      const hunk = makeDiffHunk({
        header: '@@ -1,2 +1,2 @@',
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [
          makeDiffLine({ content: 'ctx\r\n', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'old\r\n', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
          makeDiffLine({ content: 'new\r\n', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
        ],
      })
      ;(el as unknown as { file: unknown }).file = makeStatusEntry({ path: 'f.txt' })
      ;(el as unknown as { diff: unknown }).diff = makeDiffFile({ path: 'f.txt', hunks: [hunk] })

      // Discard only the deletion; the unselected CRLF addition stays in the worktree, as context with its \r.
      const patch = (el as unknown as PatchBuilder).buildSelectedLinesPatch('discard', new Set(['0-1']))
      const lines = patch.split('\n')
      expect(lines).to.include(' ctx\r')
      expect(lines).to.include('-old\r')
      expect(lines).to.include(' new\r')
    })

    it('discard block patches keep "\\ No newline at end of file" right after each annotated line', async () => {
      const el = await bareView()
      const hunk = makeDiffHunk({
        header: '@@ -1,3 +1,3 @@',
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 3,
        lines: [
          makeDiffLine({ content: 'line1\n', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'last', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
          makeDiffLine({ content: '\n\\ No newline at end of file\n', origin: 'add-eofnl', oldLineNo: null, newLineNo: null }),
          makeDiffLine({ content: 'CHANGED', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
          makeDiffLine({ content: '\n\\ No newline at end of file\n', origin: 'del-eofnl', oldLineNo: null, newLineNo: null }),
        ],
      })
      ;(el as unknown as { file: unknown }).file = makeStatusEntry({ path: 'f.txt' })
      ;(el as unknown as { diff: unknown }).diff = makeDiffFile({ path: 'f.txt', hunks: [hunk] })

      const patch = (el as unknown as PatchBuilder).buildSelectedLinesPatch('discard', new Set(['0-1', '0-3']))

      expect(patch).to.contain('-last\n\\ No newline at end of file\n')
      expect(patch).to.contain('+CHANGED\n\\ No newline at end of file')
    })

    it('a selection confined to the second hunk emits a single @@ section and no line from the first', async () => {
      const el = await bareView()
      ;(el as unknown as { file: unknown }).file = makeStatusEntry({ path: 'f.txt' })
      ;(el as unknown as { diff: unknown }).diff = makeDiffFile({
        path: 'f.txt',
        hunks: [
          makeDiffHunk({
            header: '@@ -1,4 +1,5 @@',
            oldStart: 1,
            oldLines: 4,
            newStart: 1,
            newLines: 5,
            lines: [
              makeDiffLine({ content: 'alpha', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
              makeDiffLine({ content: 'old first', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
              makeDiffLine({ content: 'first hunk change', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
              makeDiffLine({ content: 'omega', origin: 'context', oldLineNo: 3, newLineNo: 3 }),
            ],
          }),
          makeDiffHunk({
            header: '@@ -80,4 +81,5 @@',
            oldStart: 80,
            oldLines: 4,
            newStart: 81,
            newLines: 5,
            lines: [
              makeDiffLine({ content: 'beta', origin: 'context', oldLineNo: 80, newLineNo: 81 }),
              makeDiffLine({ content: 'old second', origin: 'deletion', oldLineNo: 81, newLineNo: null }),
              makeDiffLine({ content: 'second hunk change', origin: 'addition', oldLineNo: null, newLineNo: 82 }),
              makeDiffLine({ content: 'zeta', origin: 'context', oldLineNo: 82, newLineNo: 83 }),
            ],
          }),
        ],
      })

      const patch = (el as unknown as PatchBuilder).buildSelectedLinesPatch('discard', new Set(['1-1', '1-2']))
      const lines = patch.split('\n')

      expect(lines.filter(l => l.startsWith('@@'))).to.have.lengthOf(1)
      expect(
        lines.some(l => l.includes('first hunk change') || l.includes('alpha') || l.includes('omega')),
        'a hunk with no selected line must not contribute anything',
      ).to.be.false
      expect(lines).to.include(' beta')
      expect(lines).to.include('-old second')
      expect(lines).to.include('+second hunk change')
      expect(lines).to.include(' zeta')
    })

    it('discarding every change of a single-block hunk matches the whole-hunk patch', async () => {
      const el = await bareView()
      const hunk = makeDiffHunk({
        header: '@@ -1,3 +1,3 @@',
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 3,
        lines: [
          makeDiffLine({ content: 'unchanged line', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'old line', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
          makeDiffLine({ content: 'new line', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
          makeDiffLine({ content: 'another unchanged', origin: 'context', oldLineNo: 3, newLineNo: 3 }),
        ],
      })
      ;(el as unknown as { file: unknown }).file = makeStatusEntry({ path: 'f.txt' })
      ;(el as unknown as { diff: unknown }).diff = makeDiffFile({ path: 'f.txt', hunks: [hunk] })
      const view = el as unknown as PatchBuilder & { buildHunkPatch: (h: DiffHunk) => string }

      // One block == the whole hunk: 'discard' with every change selected must send exactly what "Discard hunk" sends.
      expect(view.buildSelectedLinesPatch('discard', new Set(['0-1', '0-2']))).to.equal(view.buildHunkPatch(hunk))
    })
  })

  // ── Virtualized (very large) diffs ─────────────────────────────────────
  // Once the flattened diff exceeds the virtualization threshold the unified
  // view switches to renderVirtualizedUnifiedView(). That path must keep the
  // same staging affordances, otherwise "Load full diff" on a huge file is a
  // dead end: the user loaded it precisely to stage a hunk past the cap.
  describe('virtualized diff (large file)', () => {
    function makeVirtualizedDiffFile(overrides: Partial<DiffFile> = {}): DiffFile {
      const padLines: DiffLine[] = []
      for (let i = 0; i < 5100; i++) {
        padLines.push(makeDiffLine({ content: `pad ${i}`, origin: 'context', oldLineNo: 900 + i, newLineNo: 900 + i }))
      }
      return makeDiffFile({
        hunks: [
          makeDiffHunk({
            header: '@@ -1,4 +1,5 @@',
            oldStart: 1,
            oldLines: 4,
            newStart: 1,
            newLines: 5,
            lines: [
              makeDiffLine({ content: 'alpha', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
              makeDiffLine({ content: 'old first', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
              makeDiffLine({ content: 'first hunk change', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
              makeDiffLine({ content: 'omega', origin: 'context', oldLineNo: 3, newLineNo: 3 }),
            ],
          }),
          makeDiffHunk({
            header: '@@ -80,4 +81,5 @@',
            oldStart: 80,
            oldLines: 4,
            newStart: 81,
            newLines: 5,
            lines: [
              makeDiffLine({ content: 'beta', origin: 'context', oldLineNo: 80, newLineNo: 81 }),
              makeDiffLine({ content: 'old second', origin: 'deletion', oldLineNo: 81, newLineNo: null }),
              makeDiffLine({ content: 'second hunk change', origin: 'addition', oldLineNo: null, newLineNo: 82 }),
              makeDiffLine({ content: 'zeta', origin: 'context', oldLineNo: 82, newLineNo: 83 }),
            ],
          }),
          makeDiffHunk({
            header: '@@ -900,5100 +900,5100 @@',
            oldStart: 900,
            oldLines: 5100,
            newStart: 900,
            newLines: 5100,
            lines: padLines,
          }),
        ],
        ...overrides,
      })
    }

    /** The virtualized scroll container, which only exists on the virtualized path. */
    function container(el: GnDiffView): HTMLElement {
      const node = el.shadowRoot!.querySelector('.diff-virtualized-container')
      expect(node, 'expected the virtualized container to be rendered').to.not.be.null
      return node as HTMLElement
    }

    async function settle(el: GnDiffView): Promise<void> {
      const start = Date.now()
      while (Date.now() - start < 2000) {
        await new Promise(r => setTimeout(r, 25))
        await el.updateComplete
        if (!(el as unknown as { loading: boolean }).loading) break
      }
      await el.updateComplete
    }

    async function enableLineSelectionMode(el: GnDiffView): Promise<void> {
      const toggle = Array.from(el.shadowRoot!.querySelectorAll('button.view-btn')).find(b => (b.getAttribute('title') ?? '').startsWith('Toggle line selection mode')) as HTMLElement | undefined
      expect(toggle, 'line selection toggle should exist in the toolbar').to.not.be.undefined
      toggle!.click()
      await el.updateComplete
    }

    it('renders per-hunk Stage buttons in the virtualized view', async () => {
      setupDefaultMocks({ diff: makeVirtualizedDiffFile() })
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

      // Prove we really are on the virtualized path: no .hunk wrappers exist.
      const c = container(el)
      expect(el.shadowRoot!.querySelector('.hunk'), 'virtualized path should not render .hunk').to.be.null

      const stageBtns = c.querySelectorAll('.stage-btn.stage')
      expect(stageBtns.length, 'each visible hunk header needs a Stage button').to.be.at.least(2)
      expect(stageBtns[0].getAttribute('title')).to.equal('Stage this hunk')

      // The virtual scroll offsets assume every row is exactly DIFF_LINE_HEIGHT tall.
      const header = c.querySelector('.virtual-hunk-header') as HTMLElement
      expect(header, 'hunk headers should be rendered in the virtualized view').to.not.be.null
      expect(Math.round(header.getBoundingClientRect().height)).to.equal(20)
    })

    it('stages the hunk whose Stage button was clicked in the virtualized view', async () => {
      setupDefaultMocks({ diff: makeVirtualizedDiffFile() })
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

      let statusChanged = false
      el.addEventListener('status-changed', () => {
        statusChanged = true
      })

      const stageBtns = container(el).querySelectorAll('.stage-btn.stage')
      expect(stageBtns.length, 'need at least two Stage buttons to pick the second').to.be.at.least(2)
      clearHistory()
      ;(stageBtns[1] as HTMLElement).click()
      await settle(el)

      const calls = findCommands('stage_hunk')
      expect(calls.length, 'stage_hunk should have been invoked once').to.equal(1)
      const patch = (calls[0].args as { patch: string }).patch
      expect(patch).to.contain('second hunk change')
      expect(patch).to.not.contain('first hunk change')
      expect(statusChanged, 'status-changed should be dispatched').to.be.true
    })

    it('shows Unstage buttons in the virtualized view for a staged file', async () => {
      setupDefaultMocks({ diff: makeVirtualizedDiffFile() })
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: true }) })

      const c = container(el)
      const unstageBtn = c.querySelector('.stage-btn.unstage') as HTMLElement | null
      expect(unstageBtn, 'a staged file should offer Unstage in the virtualized view').to.not.be.null
      expect(c.querySelector('.stage-btn.stage')).to.be.null

      clearHistory()
      unstageBtn!.click()
      await settle(el)

      expect(findCommands('unstage_hunk').length).to.equal(1)
    })

    it('reports a failure to stage a hunk from the virtualized view', async () => {
      const diff = makeVirtualizedDiffFile()
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_file_diff':
            return diff
          case 'stage_hunk':
            throw { message: 'patch does not apply' }
          case 'get_diff_tool':
            return { tool: null }
          default:
            return null
        }
      }
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

      const stageBtn = container(el).querySelector('.stage-btn.stage') as HTMLElement | null
      expect(stageBtn, 'a Stage button is required to exercise the error path').to.not.be.null

      uiStore.setState({ toasts: [] })
      stageBtn!.click()
      await settle(el)

      const errors = uiStore.getState().toasts.filter(t => t.type === 'error')
      expect(errors.length, 'a failed hunk stage must surface an error toast').to.equal(1)
      expect(errors[0].message).to.contain('Failed to stage hunk')
      expect(errors[0].message).to.contain('patch does not apply')
    })

    it('selects and stages individual lines in the virtualized view', async () => {
      setupDefaultMocks({ diff: makeVirtualizedDiffFile() })
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

      await enableLineSelectionMode(el)

      const c = container(el)
      expect(c.classList.contains('line-selection-mode'), 'container needs the line-selection-mode class').to.be.true

      const addition = c.querySelector('.line.code-addition') as HTMLElement | null
      expect(addition, 'virtualized view should render addition lines').to.not.be.null
      const checkbox = addition!.querySelector('.line-checkbox') as HTMLInputElement | null
      expect(checkbox, 'addition lines need a selection checkbox').to.not.be.null
      expect(getComputedStyle(checkbox!).display).to.not.equal('none')

      checkbox!.click()
      await el.updateComplete

      const bars = el.shadowRoot!.querySelectorAll('.selection-actions')
      expect(bars.length, 'the bulk selection bar must be rendered exactly once in the virtualized view').to.equal(1)
      const bar = bars[0]
      expect(bar!.querySelector('.selection-info')!.textContent).to.contain('1 line selected')

      clearHistory()
      ;(bar!.querySelector('.selection-btn.primary') as HTMLElement).click()
      await settle(el)

      const calls = findCommands('stage_hunk')
      expect(calls.length, 'Stage Selected should invoke stage_hunk').to.equal(1)
      const patch = (calls[0].args as { patch: string }).patch
      expect(patch).to.contain('first hunk change')
      expect(patch).to.not.contain('second hunk change')
    })

    it('opens the line context menu in the virtualized view', async () => {
      setupDefaultMocks({ diff: makeVirtualizedDiffFile() })
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

      const addition = container(el).querySelector('.line.code-addition') as HTMLElement | null
      expect(addition).to.not.be.null
      addition!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true, clientX: 10, clientY: 10 }))
      await el.updateComplete

      const menu = el.shadowRoot!.querySelector('.context-menu')
      expect(menu, 'right-clicking a virtualized line should open the context menu').to.not.be.null
      expect(menu!.textContent).to.contain('Stage hunk')
      expect(menu!.textContent).to.contain('Stage line')
    })

    it('does not offer staging in the virtualized view of a commit diff', async () => {
      setupDefaultMocks({ diff: makeVirtualizedDiffFile() })
      const el = await renderDiffView({
        file: null,
        commitFile: { commitOid: 'abc123', filePath: 'src/main.ts' },
      })

      const c = container(el)
      expect(c.querySelector('.stage-btn'), 'commit diffs are read-only').to.be.null

      const line = c.querySelector('.line.code-addition') as HTMLElement | null
      expect(line).to.not.be.null
      line!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true, clientX: 10, clientY: 10 }))
      await el.updateComplete

      const menu = el.shadowRoot!.querySelector('.context-menu')
      expect(menu, 'the copy actions should still be available on a commit diff').to.not.be.null
      expect(menu!.textContent).to.contain('Copy line')
      expect(menu!.textContent).to.not.contain('Stage hunk')
    })
  })

  // ── Context-menu line staging ────────────────────────────────────────────
  // Selection keys are positional `${hunkIndex}-${lineIndex}` pairs. A stage or
  // unstage reloads the diff and renumbers those positions, so a selection
  // saved across the call would silently address different code.
  describe('context-menu line staging', () => {
    function stageableHunk(): DiffHunk {
      return makeDiffHunk({
        header: '@@ -1,4 +1,4 @@',
        oldStart: 1,
        oldLines: 4,
        newStart: 1,
        newLines: 4,
        lines: [
          makeDiffLine({ content: 'ctx\n', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'del-a\n', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
          makeDiffLine({ content: 'del-b\n', origin: 'deletion', oldLineNo: 3, newLineNo: null }),
          makeDiffLine({ content: 'add-a\n', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
          makeDiffLine({ content: 'add-b\n', origin: 'addition', oldLineNo: null, newLineNo: 3 }),
        ],
      })
    }

    // The same file after one change was applied: one hunk line fewer, so the
    // old key '0-2' now addresses an addition and '0-4' no longer exists.
    function reloadedHunk(): DiffHunk {
      return makeDiffHunk({
        header: '@@ -1,3 +1,3 @@',
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 3,
        lines: [
          makeDiffLine({ content: 'ctx\n', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
          makeDiffLine({ content: 'del-b\n', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
          makeDiffLine({ content: 'add-a\n', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
        ],
      })
    }

    type Handlers = {
      handleContextStageLine: () => Promise<void>
      handleContextUnstageLine: () => Promise<void>
      stageSelectedLines: () => Promise<boolean>
      selectedLines: Set<string>
      lineSelectionMode: boolean
      diff: DiffFile
      contextMenu: { visible: boolean; x: number; y: number; line: DiffLine | null; hunk: DiffHunk | null }
    }

    /**
     * Renders the view with two lines already selected by the user ('0-2' and
     * '0-4') and the context menu open on a third line.
     */
    async function viewWithOpenContextMenu(opts: { isStaged?: boolean; hunkFails?: boolean; emptyAfterApply?: boolean } = {}): Promise<GnDiffView> {
      const original = makeDiffFile({ hunks: [stageableHunk()] })
      const reloaded = makeDiffFile({ hunks: [reloadedHunk()] })
      let applied = false

      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_file_diff':
            if (applied && opts.emptyAfterApply) {
              // The apply took the file's last change on this side, so the
              // backend has no diff left to return for it.
              throw {
                code: 'COMMAND_ERROR',
                message: `File 'src/main.ts' not found in diff. Staged: ${opts.isStaged ?? false}. Found 0 files: []`,
              }
            }
            return applied ? reloaded : original
          case 'get_diff_tool':
            return { tool: null }
          case 'read_file_content':
            return 'file content here'
          case 'stage_hunk':
          case 'unstage_hunk':
            if (opts.hunkFails) throw { code: 'COMMAND_ERROR', message: 'patch does not apply' }
            applied = true
            return null
          default:
            return null
        }
      }

      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: opts.isStaged ?? false }) })
      const view = el as unknown as Handlers
      const loaded = view.diff
      view.lineSelectionMode = true
      // The user's own multi-line selection: del-b and add-b.
      view.selectedLines = new Set(['0-2', '0-4'])
      // The objects MUST come from el.diff — the handler locates them by indexOf.
      view.contextMenu = {
        visible: true,
        x: 0,
        y: 0,
        line: loaded.hunks[0].lines[1],
        hunk: loaded.hunks[0],
      }
      await el.updateComplete
      return el
    }

    it('clears the selection after a context-menu stage reloads the diff', async () => {
      const el = await viewWithOpenContextMenu()
      await (el as unknown as Handlers).handleContextStageLine()
      await el.updateComplete

      expect((el as unknown as Handlers).selectedLines.size, 'a stale positional selection was restored after the diff reloaded').to.equal(0)
      expect(el.shadowRoot!.querySelector('.selection-actions')).to.be.null
      expect(el.shadowRoot!.querySelectorAll('.line.selected').length).to.equal(0)
    })

    it('clears the selection after a context-menu unstage reloads the diff', async () => {
      const el = await viewWithOpenContextMenu({ isStaged: true })
      await (el as unknown as Handlers).handleContextUnstageLine()
      await el.updateComplete

      expect((el as unknown as Handlers).selectedLines.size, 'a stale positional selection was restored after the diff reloaded').to.equal(0)
      expect(el.shadowRoot!.querySelector('.selection-actions')).to.be.null
      expect(el.shadowRoot!.querySelectorAll('.line.selected').length).to.equal(0)
    })

    it("clears the pane when a context-menu stage takes the file's last unstaged line", async () => {
      const el = await viewWithOpenContextMenu({ emptyAfterApply: true })
      let cleared = 0
      el.addEventListener('file-cleared', () => cleared++)

      await (el as unknown as Handlers).handleContextStageLine()
      await el.updateComplete

      expect(el.shadowRoot!.textContent, 'the backend\'s "not found in diff" text was painted into the pane').to.not.contain('not found in diff')
      expect(el.file, 'the emptied file stayed bound to the pane').to.be.null
      expect(cleared, 'file-cleared closes the diff in app-shell').to.equal(1)
    })

    it("clears the pane when a context-menu unstage takes the file's last staged line", async () => {
      const el = await viewWithOpenContextMenu({ isStaged: true, emptyAfterApply: true })
      let cleared = 0
      el.addEventListener('file-cleared', () => cleared++)

      await (el as unknown as Handlers).handleContextUnstageLine()
      await el.updateComplete

      expect(el.shadowRoot!.textContent, 'the backend\'s "not found in diff" text was painted into the pane').to.not.contain('not found in diff')
      expect(el.file, 'the emptied file stayed bound to the pane').to.be.null
      expect(cleared, 'file-cleared closes the diff in app-shell').to.equal(1)
    })

    it('does not let a follow-up Stage Selected act on stale keys', async () => {
      const el = await viewWithOpenContextMenu()
      await (el as unknown as Handlers).handleContextStageLine()
      await el.updateComplete

      clearHistory()
      await (el as unknown as Handlers).stageSelectedLines()

      expect(findCommands('stage_hunk').length, 'a stale selection let a second stage send a patch built from renumbered keys').to.equal(0)
    })

    it('keeps the previous selection when the stage fails', async () => {
      const el = await viewWithOpenContextMenu({ hunkFails: true })
      await (el as unknown as Handlers).handleContextStageLine()
      await el.updateComplete

      // Nothing was applied, so the diff is untouched and the keys still valid.
      expect([...(el as unknown as Handlers).selectedLines]).to.have.members(['0-2', '0-4'])
      expect(findCommands('stage_hunk').length).to.equal(1)
    })

    it('keeps the previous selection when the clicked line produces no patch', async () => {
      const el = await viewWithOpenContextMenu()
      const view = el as unknown as Handlers
      // A context line yields an empty patch, so nothing is sent or reloaded.
      view.contextMenu = { ...view.contextMenu, line: view.diff.hunks[0].lines[0] }
      await el.updateComplete

      clearHistory()
      await view.handleContextStageLine()
      await el.updateComplete

      expect([...view.selectedLines]).to.have.members(['0-2', '0-4'])
      expect(findCommands('stage_hunk').length).to.equal(0)
    })

    it('dispatches status-refresh when loading a working diff reports "not found in diff"', async () => {
      mockInvoke = async (command: string) => {
        if (command === 'get_file_diff') {
          throw {
            code: 'COMMAND_ERROR',
            message: "File 'README.md' not found in diff. Staged: true. Found 0 files: []",
          }
        }
        if (command === 'get_diff_tool') return { tool: null }
        return null
      }

      const refreshedPaths: Array<string | undefined> = []
      const onStatusRefresh = (e: Event) => {
        refreshedPaths.push((e as CustomEvent<{ repoPath?: string }>).detail?.repoPath)
      }
      window.addEventListener('status-refresh', onStatusRefresh)
      try {
        await renderDiffView({ file: makeStatusEntry({ path: 'README.md', isStaged: true }) })
        expect(refreshedPaths).to.deep.equal([REPO_PATH])
      } finally {
        window.removeEventListener('status-refresh', onStatusRefresh)
      }
    })
  })

  // ── Context-menu discard hunk ─────────────────────────────────────────────
  describe('context-menu discard hunk', () => {
    beforeEach(() => {
      resetRefOpLocks()
      settingsStore.getState().setConfirmBeforeDiscard(true)
      uiStore.setState({ toasts: [] })
    })

    afterEach(() => {
      resetRefOpLocks()
      settingsStore.getState().setConfirmBeforeDiscard(true)
      uiStore.setState({ toasts: [] })
    })

    async function openLineContextMenu(el: GnDiffView, selector = '.line.code-addition'): Promise<HTMLElement> {
      const target = el.shadowRoot!.querySelector(selector) as HTMLElement | null
      expect(target, `expected context menu target "${selector}" to exist`).to.not.be.null
      target!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true, clientX: 10, clientY: 10 }))
      await el.updateComplete
      const menu = el.shadowRoot!.querySelector('.context-menu') as HTMLElement | null
      expect(menu, 'expected .context-menu to open').to.not.be.null
      return menu!
    }

    function findMenuButton(menu: HTMLElement, label: string): HTMLButtonElement | null {
      const buttons = Array.from(menu.querySelectorAll('button.context-menu-item')) as HTMLButtonElement[]
      return buttons.find(btn => btn.textContent?.includes(label)) ?? null
    }

    function makeLargeVirtualizedDiff(): DiffFile {
      const padLines: DiffLine[] = []
      for (let i = 0; i < 5100; i++) {
        padLines.push(makeDiffLine({ content: `pad ${i}`, origin: 'context', oldLineNo: 900 + i, newLineNo: 900 + i }))
      }
      return makeDiffFile({
        hunks: [
          makeDiffHunk(),
          makeDiffHunk({
            header: '@@ -900,5100 +900,5100 @@',
            oldStart: 900,
            oldLines: 5100,
            newStart: 900,
            newLines: 5100,
            lines: padLines,
          }),
        ],
      })
    }

    async function waitForDiffLoaded(el: GnDiffView): Promise<void> {
      const start = Date.now()
      while (Date.now() - start < 2000) {
        await new Promise(r => setTimeout(r, 25))
        await el.updateComplete
        if (!(el as unknown as { loading: boolean }).loading) break
      }
      await el.updateComplete
    }

    it('shows Discard hunk for tracked unstaged diffs in unified, split, and virtualized views', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const unifiedMenu = await openLineContextMenu(el, '.line.code-addition')
      expect(findMenuButton(unifiedMenu, 'Discard hunk')).to.not.be.null

      const splitBtn = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(btn => btn.getAttribute('title') === 'Split view') as HTMLElement | undefined
      expect(splitBtn).to.not.be.undefined
      splitBtn!.click()
      await el.updateComplete

      const splitMenu = await openLineContextMenu(el, '.split-line.code-addition')
      expect(findMenuButton(splitMenu, 'Discard hunk')).to.not.be.null

      setupDefaultMocks({ diff: makeLargeVirtualizedDiff() })
      const virtualizedEl = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      expect(virtualizedEl.shadowRoot!.querySelector('.diff-virtualized-container')).to.not.be.null
      const virtualizedMenu = await openLineContextMenu(virtualizedEl, '.diff-virtualized-container .line.code-addition')
      expect(findMenuButton(virtualizedMenu, 'Discard hunk')).to.not.be.null
    })

    it('hides Discard hunk for staged, commit, and untracked diffs', async () => {
      const stagedEl = await renderDiffView({ file: makeStatusEntry({ isStaged: true }) })
      const stagedMenu = await openLineContextMenu(stagedEl, '.line.code-addition')
      expect(findMenuButton(stagedMenu, 'Unstage hunk')).to.not.be.null
      expect(findMenuButton(stagedMenu, 'Discard hunk')).to.be.null

      const commitEl = await renderDiffView({
        file: null,
        commitFile: { commitOid: 'abc123', filePath: 'src/main.ts' },
      })
      const commitMenu = await openLineContextMenu(commitEl, '.line.code-addition')
      expect(findMenuButton(commitMenu, 'Copy line')).to.not.be.null
      expect(findMenuButton(commitMenu, 'Discard hunk')).to.be.null

      setupDefaultMocks({ diff: makeDiffFile({ status: 'untracked' }) })
      const untrackedEl = await renderDiffView({ file: makeStatusEntry({ status: 'untracked', isStaged: false }) })
      const untrackedMenu = await openLineContextMenu(untrackedEl, '.line.code-addition')
      expect(findMenuButton(untrackedMenu, 'Stage hunk')).to.not.be.null
      expect(findMenuButton(untrackedMenu, 'Discard hunk')).to.be.null
    })

    it('prompts when confirmBeforeDiscard is true and aborts without discarding when cancelled', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const statusDetails: Array<unknown> = []
      el.addEventListener('status-changed', (e: Event) => {
        statusDetails.push((e as CustomEvent).detail)
      })

      confirmAnswer = 'Cancel'
      const menu = await openLineContextMenu(el)
      const discardBtn = findMenuButton(menu, 'Discard hunk')
      expect(discardBtn).to.not.be.null

      clearHistory()
      discardBtn!.click()
      await waitUntil(() => dialogs!.calls.length === 1, 'expected confirm dialog to open')
      await settleAsyncUpdates(el)

      expect(dialogs!.calls.length).to.equal(1)
      expect(findCommands('discard_hunk').length).to.equal(0)
      expect(statusDetails.length).to.equal(0)
      expect(tryAcquireRefOp(REPO_PATH), 'cancelled discard must release the ref lock').to.be.true
    })

    it('calls discard_hunk, emits status-changed with repositoryPath, and reloads diff when confirmed', async () => {
      const initialDiff = makeDiffFile()
      const reloadedDiff = makeDiffFile({
        hunks: [
          makeDiffHunk({
            header: '@@ -10,3 +10,4 @@',
            oldStart: 10,
            oldLines: 3,
            newStart: 10,
            newLines: 4,
            lines: [makeDiffLine({ content: 'after discard ctx', origin: 'context', oldLineNo: 10, newLineNo: 10 }), makeDiffLine({ content: 'remaining addition', origin: 'addition', oldLineNo: null, newLineNo: 11 })],
          }),
        ],
      })
      let discarded = false

      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_file_diff':
            return discarded ? reloadedDiff : initialDiff
          case 'get_diff_tool':
            return { tool: null }
          case 'discard_hunk':
            discarded = true
            return null
          default:
            return null
        }
      }

      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const statusDetails: Array<{ repositoryPath?: string } | null> = []
      el.addEventListener('status-changed', (e: Event) => {
        statusDetails.push((e as CustomEvent<{ repositoryPath?: string }>).detail)
      })

      const menu = await openLineContextMenu(el)
      const discardBtn = findMenuButton(menu, 'Discard hunk')!
      clearHistory()
      discardBtn.click()
      await waitUntil(() => findCommands('discard_hunk').length === 1, 'expected discard_hunk to be called')
      await settleAsyncUpdates(el)

      expect(dialogs!.calls.length).to.equal(1)
      const discardCalls = findCommands('discard_hunk')
      expect(discardCalls.length).to.equal(1)
      const discardArgs = discardCalls[0].args as { repoPath: string; patch: string }
      expect(discardArgs.repoPath).to.equal(REPO_PATH)
      expect(discardArgs.patch).to.contain('--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1,5 +1,6 @@\n')
      expect(discardArgs.patch).to.contain('-old line\n+new line\n')

      expect(statusDetails).to.deep.equal([{ repositoryPath: REPO_PATH }])
      expect(findCommands('get_file_diff').length).to.equal(1)
      expect(el.shadowRoot!.textContent).to.contain('remaining addition')
    })

    it('calls discard_hunk directly without opening confirmation dialog when confirmBeforeDiscard is false', async () => {
      settingsStore.getState().setConfirmBeforeDiscard(false)
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const statusDetails: Array<{ repositoryPath?: string } | null> = []
      el.addEventListener('status-changed', (e: Event) => {
        statusDetails.push((e as CustomEvent<{ repositoryPath?: string }>).detail)
      })

      const menu = await openLineContextMenu(el)
      const discardBtn = findMenuButton(menu, 'Discard hunk')!
      clearHistory()
      discardBtn.click()
      await settleAsyncUpdates(el)

      expect(dialogs!.calls.length).to.equal(0)
      expect(findCommands('discard_hunk').length).to.equal(1)
      expect(statusDetails).to.deep.equal([{ repositoryPath: REPO_PATH }])
      expect(findCommands('get_file_diff').length).to.equal(1)
    })

    it('does not emit status-changed or clear the view when discard_hunk fails', async () => {
      settingsStore.getState().setConfirmBeforeDiscard(false)
      const initialDiff = makeDiffFile()
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_file_diff':
            return initialDiff
          case 'get_diff_tool':
            return { tool: null }
          case 'discard_hunk':
            throw { code: 'COMMAND_ERROR', message: 'patch does not apply' }
          default:
            return null
        }
      }

      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      const statusDetails: Array<unknown> = []
      el.addEventListener('status-changed', (e: Event) => {
        statusDetails.push((e as CustomEvent).detail)
      })

      const menu = await openLineContextMenu(el)
      const discardBtn = findMenuButton(menu, 'Discard hunk')!
      clearHistory()
      discardBtn.click()
      await settleAsyncUpdates(el)

      expect(findCommands('discard_hunk').length).to.equal(1)
      expect(statusDetails.length).to.equal(0)
      expect(el.file?.path).to.equal('src/main.ts')
      expect(el.shadowRoot!.querySelector('.diff-content')).to.not.be.null

      const errors = uiStore.getState().toasts.filter(t => t.type === 'error')
      expect(errors.length).to.equal(1)
      expect(errors[0].message).to.contain('Failed to discard hunk')
      expect(errors[0].message).to.contain('patch does not apply')
      expect(tryAcquireRefOp(REPO_PATH), 'failed discard must release the ref lock').to.be.true
    })

    it('disables Discard hunk and sibling controls while ref lock is active or discard_hunk is pending', async () => {
      settingsStore.getState().setConfirmBeforeDiscard(false)
      const pendingDiscard = deferred<null>()
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_file_diff':
            return makeDiffFile()
          case 'get_diff_tool':
            return { tool: null }
          case 'discard_hunk':
            return pendingDiscard.promise
          default:
            return null
        }
      }

      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

      expect(tryAcquireRefOp(REPO_PATH)).to.be.true
      await el.updateComplete
      const lockedMenu = await openLineContextMenu(el)
      expect(findMenuButton(lockedMenu, 'Discard hunk')!.disabled).to.be.true
      expect(findMenuButton(lockedMenu, 'Stage hunk')!.disabled).to.be.true
      expect(findMenuButton(lockedMenu, 'Stage line')!.disabled).to.be.true
      expect((el.shadowRoot!.querySelector('.stage-btn.stage') as HTMLButtonElement).disabled).to.be.true
      expect((el.shadowRoot!.querySelector('.edit-btn') as HTMLButtonElement).disabled).to.be.true

      releaseRefOp(REPO_PATH)
      await el.updateComplete
      expect(findMenuButton(lockedMenu, 'Discard hunk')!.disabled).to.be.false
      expect(findMenuButton(lockedMenu, 'Stage hunk')!.disabled).to.be.false
      expect(findMenuButton(lockedMenu, 'Stage line')!.disabled).to.be.false
      expect((el.shadowRoot!.querySelector('.stage-btn.stage') as HTMLButtonElement).disabled).to.be.false
      expect((el.shadowRoot!.querySelector('.edit-btn') as HTMLButtonElement).disabled).to.be.false

      findMenuButton(lockedMenu, 'Discard hunk')!.click()
      await flushAsyncUpdates(el)
      expect(findCommands('discard_hunk').length).to.equal(1)

      const pendingMenu = await openLineContextMenu(el)
      expect(findMenuButton(pendingMenu, 'Discard hunk')!.disabled).to.be.true
      expect(findMenuButton(pendingMenu, 'Stage hunk')!.disabled).to.be.true
      expect(findMenuButton(pendingMenu, 'Stage line')!.disabled).to.be.true
      expect((el.shadowRoot!.querySelector('.stage-btn.stage') as HTMLButtonElement).disabled).to.be.true
      expect((el.shadowRoot!.querySelector('.edit-btn') as HTMLButtonElement).disabled).to.be.true

      pendingDiscard.resolve(null)
      await settleAsyncUpdates(el)
      expect((el.shadowRoot!.querySelector('.stage-btn.stage') as HTMLButtonElement).disabled).to.be.false
      expect((el.shadowRoot!.querySelector('.edit-btn') as HTMLButtonElement).disabled).to.be.false
    })

    it('refuses handleContextDiscardHunk via tryAcquireRefOpOrWarn when ref lock is held', async () => {
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      await openLineContextMenu(el)

      expect(tryAcquireRefOp(REPO_PATH)).to.be.true
      clearHistory()
      uiStore.setState({ toasts: [] })

      await (el as unknown as { handleContextDiscardHunk: () => Promise<void> }).handleContextDiscardHunk()
      await el.updateComplete

      expect(dialogs!.calls.length).to.equal(0)
      expect(findCommands('discard_hunk').length).to.equal(0)
      const warnings = uiStore.getState().toasts.filter(t => t.type === 'warning')
      expect(warnings.length).to.equal(1)
      expect(warnings[0].message).to.contain('Another operation is already running in this repository.')
    })

    it('targets the original repository and does not lock or overwrite a newly selected repository while confirm is pending', async () => {
      const OTHER_REPO = '/test/other-repo'
      dialogs?.dispose()
      dialogs = installAutoConfirmDialogs({ hold: true })
      const repoADiff = makeDiffFile({
        path: 'src/first.ts',
        hunks: [
          makeDiffHunk({
            lines: [
              makeDiffLine({ content: 'ctx a', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
              makeDiffLine({ content: 'old a', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
              makeDiffLine({ content: 'new a', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
            ],
          }),
        ],
      })
      const repoBDiff = makeDiffFile({
        path: 'src/other.ts',
        hunks: [
          makeDiffHunk({
            lines: [makeDiffLine({ content: 'other repo line', origin: 'addition', oldLineNo: null, newLineNo: 1 })],
          }),
        ],
      })

      mockInvoke = async (command: string, args?: unknown) => {
        switch (command) {
          case 'get_file_diff': {
            const { path } = args as { path: string }
            return path === OTHER_REPO ? repoBDiff : repoADiff
          }
          case 'get_diff_tool':
            return { tool: null }
          case 'discard_hunk':
            return null
          default:
            return null
        }
      }

      const el = await renderDiffView({ file: makeStatusEntry({ path: 'src/first.ts', isStaged: false }) })
      const menu = await openLineContextMenu(el)
      findMenuButton(menu, 'Discard hunk')!.click()
      await waitUntil(() => dialogs!.pendingCount === 1, 'expected confirm dialog to open')
      expect(dialogs!.calls.length).to.equal(1)

      el.repositoryPath = OTHER_REPO
      el.file = makeStatusEntry({ path: 'src/other.ts', isStaged: false })
      await waitForDiffLoaded(el)

      expect((el.shadowRoot!.querySelector('.stage-btn.stage') as HTMLButtonElement).disabled, 'new repo UI must not be locked').to.be.false
      expect((el.shadowRoot!.querySelector('.edit-btn') as HTMLButtonElement).disabled, 'new repo edit button must not be locked').to.be.false
      const repoBMenu = await openLineContextMenu(el)
      expect(findMenuButton(repoBMenu, 'Discard hunk')!.disabled).to.be.false

      const statusDetails: Array<{ repositoryPath?: string } | null> = []
      el.addEventListener('status-changed', (e: Event) => {
        statusDetails.push((e as CustomEvent<{ repositoryPath?: string }>).detail)
      })
      clearHistory()

      dialogs.release(true)
      await settleAsyncUpdates(el)

      const discardCalls = findCommands('discard_hunk')
      expect(discardCalls.length).to.equal(1)
      const discardArgs = discardCalls[0].args as { repoPath: string; patch: string }
      expect(discardArgs.repoPath).to.equal(REPO_PATH)
      expect(discardArgs.patch).to.contain('--- a/src/first.ts')
      expect(statusDetails).to.deep.equal([{ repositoryPath: REPO_PATH }])
      expect(findCommands('get_file_diff').length).to.equal(0)
      expect(el.repositoryPath).to.equal(OTHER_REPO)
      expect(el.file?.path).to.equal('src/other.ts')
      expect((el as unknown as { diff: DiffFile }).diff.path).to.equal('src/other.ts')
      expect(el.shadowRoot!.textContent).to.contain('other repo line')
    })

    it('targets the original file and does not overwrite a newly selected file in the same repository while confirm is pending', async () => {
      dialogs?.dispose()
      dialogs = installAutoConfirmDialogs({ hold: true })
      const firstDiff = makeDiffFile({
        path: 'src/first.ts',
        hunks: [
          makeDiffHunk({
            lines: [makeDiffLine({ content: 'old first', origin: 'deletion', oldLineNo: 1, newLineNo: null }), makeDiffLine({ content: 'new first', origin: 'addition', oldLineNo: null, newLineNo: 1 })],
          }),
        ],
      })
      const secondDiff = makeDiffFile({
        path: 'src/second.ts',
        hunks: [
          makeDiffHunk({
            lines: [makeDiffLine({ content: 'second file content', origin: 'addition', oldLineNo: null, newLineNo: 1 })],
          }),
        ],
      })

      mockInvoke = async (command: string, args?: unknown) => {
        switch (command) {
          case 'get_file_diff': {
            const { filePath } = args as { filePath: string }
            return filePath === 'src/second.ts' ? secondDiff : firstDiff
          }
          case 'get_diff_tool':
            return { tool: null }
          case 'discard_hunk':
            return null
          default:
            return null
        }
      }

      const el = await renderDiffView({ file: makeStatusEntry({ path: 'src/first.ts', isStaged: false }) })
      const menu = await openLineContextMenu(el)
      findMenuButton(menu, 'Discard hunk')!.click()
      await waitUntil(() => dialogs!.pendingCount === 1, 'expected confirm dialog to open')
      expect(dialogs!.calls.length).to.equal(1)

      el.file = makeStatusEntry({ path: 'src/second.ts', isStaged: false })
      await waitForDiffLoaded(el)

      const statusDetails: Array<{ repositoryPath?: string } | null> = []
      el.addEventListener('status-changed', (e: Event) => {
        statusDetails.push((e as CustomEvent<{ repositoryPath?: string }>).detail)
      })
      clearHistory()

      dialogs.release(true)
      await settleAsyncUpdates(el)

      const discardCalls = findCommands('discard_hunk')
      expect(discardCalls.length).to.equal(1)
      const discardArgs = discardCalls[0].args as { repoPath: string; patch: string }
      expect(discardArgs.repoPath).to.equal(REPO_PATH)
      expect(discardArgs.patch).to.contain('--- a/src/first.ts')
      expect(statusDetails).to.deep.equal([{ repositoryPath: REPO_PATH }])
      expect(findCommands('get_file_diff').length).to.equal(0)
      expect(el.file?.path).to.equal('src/second.ts')
      expect((el as unknown as { diff: DiffFile }).diff.path).to.equal('src/second.ts')
      expect(el.shadowRoot!.textContent).to.contain('second file content')
    })

    it('clears the view and emits file-cleared when get_file_diff returns an empty unfiltered modified diff after discard_hunk', async () => {
      settingsStore.getState().setConfirmBeforeDiscard(false)
      const initialDiff = makeDiffFile()
      const emptyModifiedDiff = makeDiffFile({
        status: 'modified',
        hunks: [],
        additions: 0,
        deletions: 0,
      })
      let discarded = false

      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_file_diff':
            return discarded ? emptyModifiedDiff : initialDiff
          case 'get_diff_tool':
            return { tool: null }
          case 'discard_hunk':
            discarded = true
            return null
          default:
            return null
        }
      }

      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
      let fileClearedCount = 0
      el.addEventListener('file-cleared', () => {
        fileClearedCount++
      })

      const menu = await openLineContextMenu(el)
      const discardBtn = findMenuButton(menu, 'Discard hunk')!
      clearHistory()
      discardBtn.click()
      await settleAsyncUpdates(el)

      expect(findCommands('discard_hunk').length).to.equal(1)
      expect(findCommands('get_file_diff').length).to.equal(1)
      expect(fileClearedCount).to.equal(1)
      expect(el.file).to.be.null
      expect((el as unknown as { diff: DiffFile | null }).diff).to.be.null
      expect((el as unknown as { error: string | null }).error).to.be.null
    })

    // ── Discard block (issue #59) ─────────────────────────────────────────
    // A merged hunk holds several contiguous change blocks; "Discard block"
    // must revert only the one that was right-clicked — a 'discard' patch of
    // exactly those lines — and must say which lines it will touch before
    // asking for confirmation.
    describe('discard block', () => {
      // Byte-exact 'discard' patches for the three blocks of makeMergedHunkDiff().
      const BLOCK1_PATCH = ['--- a/src/main.ts', '+++ b/src/main.ts', '@@ -1,10 +1,10 @@', ' l1', '-l2', '+L2', ' l3', ' n1', ' n2', ' n3', ' l4', ' l5', ' L6', ' l7'].join('\n') + '\n'
      const BLOCK2_PATCH = ['--- a/src/main.ts', '+++ b/src/main.ts', '@@ -1,7 +1,10 @@', ' l1', ' L2', ' l3', '+n1', '+n2', '+n3', ' l4', ' l5', ' L6', ' l7'].join('\n') + '\n'
      const BLOCK3_PATCH = ['--- a/src/main.ts', '+++ b/src/main.ts', '@@ -1,10 +1,10 @@', ' l1', ' L2', ' l3', ' n1', ' n2', ' n3', ' l4', ' l5', '-l6', '+L6', ' l7'].join('\n') + '\n'

      /** Wire the mocked backend: get_file_diff answers `diff`, the confirm dialog answers `confirmAnswer`, discard_hunk can be made to fail. */
      function setupDiscardBlockMocks(opts: { diff?: DiffFile; failDiscard?: boolean } = {}): void {
        const diff = opts.diff ?? makeMergedHunkDiff()
        mockInvoke = async command => {
          switch (command) {
            case 'get_file_diff':
              return diff
            case 'get_diff_tool':
              return { tool: null }
            case 'discard_hunk':
              if (opts.failDiscard) throw { code: 'COMMAND_ERROR', message: 'patch does not apply' }
              return null
            default:
              return null
          }
        }
      }

      /** A virtualized diff that starts with the merged hunk, so its blocks can be right-clicked in that mode too. */
      function makeLargeVirtualizedMergedDiff(): DiffFile {
        return makeDiffFile({
          additions: 5,
          deletions: 2,
          hunks: [...makeMergedHunkDiff().hunks, makeLargeVirtualizedDiff().hunks[1]],
        })
      }

      /** Right-click the first rendered row matching `selector` whose text contains `text`, and return the open menu. */
      async function openRowContextMenu(el: GnDiffView, selector: string, text: string): Promise<HTMLElement> {
        const target = Array.from(el.shadowRoot!.querySelectorAll(selector)).find(row => row.textContent?.includes(text)) as HTMLElement | undefined
        expect(target, `expected a "${selector}" row containing "${text}"`).to.not.be.undefined
        target!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true, clientX: 10, clientY: 10 }))
        await el.updateComplete
        const menu = el.shadowRoot!.querySelector('.context-menu') as HTMLElement | null
        expect(menu, 'expected .context-menu to open').to.not.be.null
        return menu!
      }

      /** The args of the single confirmation dialog the last discard action opened. */
      function lastDialogArgs(): { message: string; title: string } {
        expect(dialogs!.calls.length, 'expected exactly one confirmation dialog').to.equal(1)
        const call = dialogs!.calls[0]
        return { message: call.message ?? '', title: call.title ?? '' }
      }

      /** Click a menu button, let the discard flow settle, and return the patch it sent to discard_hunk. */
      async function clickAndDiscard(el: GnDiffView, menu: HTMLElement, label: string): Promise<string> {
        clearHistory()
        findMenuButton(menu, label)!.click()
        await waitUntil(() => findCommands('discard_hunk').length === 1, `${label} should invoke discard_hunk once`)
        await settleAsyncUpdates(el)
        const calls = findCommands('discard_hunk')
        expect(calls.length, `${label} should invoke discard_hunk once`).to.equal(1)
        return (calls[0].args as { repoPath: string; patch: string }).patch
      }

      it('sends only the clicked block of a merged hunk to discard_hunk', async () => {
        setupDiscardBlockMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

        // Block 3 (the last edit): every other change survives — additions as context, the unselected deletion omitted.
        const block3Patch = await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'l6'), 'Discard block')
        expect(block3Patch).to.equal(BLOCK3_PATCH)

        // Block 1 (the first edit): same body shape with -l2/+L2, the later unselected L6 kept as context.
        const block1Patch = await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'l2'), 'Discard block')
        expect(block1Patch).to.equal(BLOCK1_PATCH)

        // Block 2 (the pure insertion): the two unselected deletions are omitted, the 3 additions are the change.
        const block2Patch = await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'n1'), 'Discard block')
        expect(block2Patch).to.equal(BLOCK2_PATCH)
      })

      it('offers Discard block next to Discard hunk in unified, split, and virtualized views', async () => {
        setupDiscardBlockMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
        const unifiedMenu = await openRowContextMenu(el, '.line', 'l6')
        expect(findMenuButton(unifiedMenu, 'Discard block')).to.not.be.null
        expect(findMenuButton(unifiedMenu, 'Discard hunk')).to.not.be.null

        const splitBtn = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(btn => btn.getAttribute('title') === 'Split view') as HTMLElement | undefined
        expect(splitBtn).to.not.be.undefined
        splitBtn!.click()
        await el.updateComplete
        const splitMenu = await openRowContextMenu(el, '.split-line', 'l6')
        expect(findMenuButton(splitMenu, 'Discard block')).to.not.be.null
        expect(findMenuButton(splitMenu, 'Discard hunk')).to.not.be.null

        setupDiscardBlockMocks({ diff: makeLargeVirtualizedMergedDiff() })
        const virtualizedEl = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
        expect(virtualizedEl.shadowRoot!.querySelector('.diff-virtualized-container'), 'expected the virtualized path to render').to.not.be.null
        const virtualizedMenu = await openRowContextMenu(virtualizedEl, '.diff-virtualized-container .line', 'n1')
        expect(findMenuButton(virtualizedMenu, 'Discard block')).to.not.be.null
        expect(findMenuButton(virtualizedMenu, 'Discard hunk')).to.not.be.null
      })

      it('hides Discard block on context lines and outside tracked unstaged diffs', async () => {
        setupDiscardBlockMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

        const contextMenu = await openRowContextMenu(el, '.line', 'l3')
        expect(findMenuButton(contextMenu, 'Discard block'), 'a context line has no block to discard').to.be.null
        expect(findMenuButton(contextMenu, 'Discard hunk'), 'Discard hunk stays on a context line').to.not.be.null

        const changedMenu = await openRowContextMenu(el, '.line', 'n2')
        expect(findMenuButton(changedMenu, 'Discard block'), 'an addition line has a block to discard').to.not.be.null

        const stagedEl = await renderDiffView({ file: makeStatusEntry({ isStaged: true }) })
        const stagedMenu = await openRowContextMenu(stagedEl, '.line', 'l6')
        expect(findMenuButton(stagedMenu, 'Discard block')).to.be.null
        expect(findMenuButton(stagedMenu, 'Discard hunk')).to.be.null

        setupDefaultMocks({ diff: makeMergedHunkDiff() })
        const commitEl = await renderDiffView({
          file: null,
          commitFile: { commitOid: 'abc123', filePath: 'src/main.ts' },
        })
        const commitMenu = await openRowContextMenu(commitEl, '.line', 'l6')
        expect(findMenuButton(commitMenu, 'Discard block')).to.be.null
        expect(findMenuButton(commitMenu, 'Discard hunk')).to.be.null

        setupDefaultMocks({ diff: makeDiffFile({ status: 'untracked' }) })
        const untrackedEl = await renderDiffView({ file: makeStatusEntry({ status: 'untracked', isStaged: false }) })
        const untrackedMenu = await openLineContextMenu(untrackedEl)
        expect(findMenuButton(untrackedMenu, 'Discard block')).to.be.null
        expect(findMenuButton(untrackedMenu, 'Discard hunk')).to.be.null
      })

      it('asks to discard a block with its exact line range and title', async () => {
        setupDiscardBlockMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

        // Block 3 reverts a single new-file line (L6 is new-file line 9).
        await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'l6'), 'Discard block')
        let dialog = lastDialogArgs()
        expect(dialog.title).to.equal('Discard Block')
        expect(dialog.message).to.equal('Discard changes in line 9 of "src/main.ts"? This cannot be undone.')

        // Block 2 spans new-file lines 4-6 (n1 through n3).
        await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'n1'), 'Discard block')
        dialog = lastDialogArgs()
        expect(dialog.title).to.equal('Discard Block')
        expect(dialog.message).to.equal('Discard changes in lines 4–6 of "src/main.ts"? This cannot be undone.')
      })

      it('asks to discard a hunk with the hunk-wide line range', async () => {
        setupDiscardBlockMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

        await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'l3'), 'Discard hunk')
        const dialog = lastDialogArgs()
        expect(dialog.title).to.equal('Discard Hunk')
        expect(dialog.message).to.equal('Discard changes in lines 2–9 of "src/main.ts"? This cannot be undone.')
      })

      it('describes a deletion-only block with the old-file range and discards it with context', async () => {
        setupDiscardBlockMocks({ diff: makeDeletionOnlyHunkDiff() })
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

        const patch = await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'l2'), 'Discard block')
        const dialog = lastDialogArgs()
        expect(dialog.title).to.equal('Discard Block')
        // The new file does not contain these lines anywhere, so the range is the old-file (left gutter) one.
        expect(dialog.message).to.equal('Discard changes in lines 2–3 of "src/main.ts"? This cannot be undone.')
        expect(patch).to.equal(['--- a/src/main.ts', '+++ b/src/main.ts', '@@ -1,7 +1,5 @@', ' l1', '-l2', '-l3', ' l4', ' l5', ' l6', ' l7'].join('\n') + '\n')
      })

      it('falls back to the generic block text when the diff carries no line numbers', async () => {
        const noNumbersDiff = makeDeletionOnlyHunkDiff()
        for (const line of noNumbersDiff.hunks[0].lines) {
          line.oldLineNo = null
          line.newLineNo = null
        }
        setupDiscardBlockMocks({ diff: noNumbersDiff })
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

        await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'l2'), 'Discard block')
        const dialog = lastDialogArgs()
        expect(dialog.title).to.equal('Discard Block')
        expect(dialog.message).to.equal('Discard changes in this block of "src/main.ts"? This cannot be undone.')
      })

      it('discards a block directly, without a dialog, when confirmBeforeDiscard is false', async () => {
        settingsStore.getState().setConfirmBeforeDiscard(false)
        setupDiscardBlockMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

        await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'l6'), 'Discard block')
        expect(dialogs!.calls.length).to.equal(0)
      })

      it('aborts a block discard on cancel with no command, no status-changed, and the lock released', async () => {
        setupDiscardBlockMocks()
        confirmAnswer = 'Cancel'
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
        const statusDetails: Array<unknown> = []
        el.addEventListener('status-changed', e => {
          statusDetails.push((e as CustomEvent).detail)
        })

        const menu = await openRowContextMenu(el, '.line', 'l6')
        clearHistory()
        findMenuButton(menu, 'Discard block')!.click()
        await waitUntil(() => dialogs!.calls.length === 1, 'expected confirm dialog to open')
        await settleAsyncUpdates(el)

        expect(dialogs!.calls.length).to.equal(1)
        expect(findCommands('discard_hunk').length).to.equal(0)
        expect(statusDetails.length).to.equal(0)
        expect(tryAcquireRefOp(REPO_PATH), 'a cancelled block discard must release the ref lock').to.be.true
      })

      it('toasts "Failed to discard block" and preserves the view when discard_hunk fails', async () => {
        setupDiscardBlockMocks({ failDiscard: true })
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
        const statusDetails: Array<unknown> = []
        el.addEventListener('status-changed', e => {
          statusDetails.push((e as CustomEvent).detail)
        })

        const menu = await openRowContextMenu(el, '.line', 'l6')
        clearHistory()
        findMenuButton(menu, 'Discard block')!.click()
        await settleAsyncUpdates(el)

        expect(findCommands('discard_hunk').length).to.equal(1)
        expect(statusDetails.length).to.equal(0)
        expect(el.file?.path).to.equal('src/main.ts')
        expect(el.shadowRoot!.querySelector('.diff-content')).to.not.be.null

        const errors = uiStore.getState().toasts.filter(t => t.type === 'error')
        expect(errors.length).to.equal(1)
        expect(errors[0].message).to.contain('Failed to discard block')
        expect(errors[0].message).to.contain('patch does not apply')
        expect(tryAcquireRefOp(REPO_PATH), 'a failed block discard must release the ref lock').to.be.true
      })

      it('disables Discard block while the ref lock is active or a discard is pending', async () => {
        settingsStore.getState().setConfirmBeforeDiscard(false)
        const pendingDiscard = deferred<null>()
        mockInvoke = async command => {
          switch (command) {
            case 'get_file_diff':
              return makeMergedHunkDiff()
            case 'get_diff_tool':
              return { tool: null }
            case 'discard_hunk':
              return pendingDiscard.promise
            default:
              return null
          }
        }

        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

        expect(tryAcquireRefOp(REPO_PATH)).to.be.true
        await el.updateComplete
        const lockedMenu = await openRowContextMenu(el, '.line', 'l6')
        expect(findMenuButton(lockedMenu, 'Discard block')!.disabled, 'Discard block must be disabled while the ref lock is held').to.be.true

        releaseRefOp(REPO_PATH)
        await el.updateComplete
        expect(findMenuButton(lockedMenu, 'Discard block')!.disabled).to.be.false

        findMenuButton(lockedMenu, 'Discard block')!.click()
        await flushAsyncUpdates(el)
        expect(findCommands('discard_hunk').length).to.equal(1)

        const pendingMenu = await openRowContextMenu(el, '.line', 'l2')
        expect(findMenuButton(pendingMenu, 'Discard block')!.disabled, 'Discard block must be disabled while a discard is pending').to.be.true

        pendingDiscard.resolve(null)
        await settleAsyncUpdates(el)
        const settledMenu = await openRowContextMenu(el, '.line', 'l2')
        expect(findMenuButton(settledMenu, 'Discard block')!.disabled).to.be.false
      })

      it('refuses handleContextDiscardBlock via tryAcquireRefOpOrWarn when the ref lock is held', async () => {
        setupDiscardBlockMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
        await openRowContextMenu(el, '.line', 'l6')

        expect(tryAcquireRefOp(REPO_PATH)).to.be.true
        clearHistory()
        uiStore.setState({ toasts: [] })

        await (el as unknown as { handleContextDiscardBlock: () => Promise<void> }).handleContextDiscardBlock()
        await el.updateComplete

        expect(dialogs!.calls.length).to.equal(0)
        expect(findCommands('discard_hunk').length).to.equal(0)
        const warnings = uiStore.getState().toasts.filter(t => t.type === 'warning')
        expect(warnings.length).to.equal(1)
        expect(warnings[0].message).to.contain('Another operation is already running in this repository.')
      })

      it('keeps an existing line selection after a failure and a cancel, and clears it on success', async () => {
        const SELECTION = ['0-1', '0-4']

        const renderSelected = async (): Promise<GnDiffView> => {
          const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
          ;(el as unknown as { selectedLines: Set<string> }).selectedLines = new Set(SELECTION)
          await el.updateComplete
          return el
        }

        // Failure: nothing was applied, the positional keys still address the same lines.
        setupDiscardBlockMocks({ failDiscard: true })
        let el = await renderSelected()
        await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'l6'), 'Discard block')
        expect([...(el as unknown as { selectedLines: Set<string> }).selectedLines]).to.have.members(SELECTION)

        // Success: the reload renumbers every positional key, so the shared flow clears the selection.
        setupDiscardBlockMocks()
        el = await renderSelected()
        await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'l6'), 'Discard block')
        expect((el as unknown as { selectedLines: Set<string> }).selectedLines.size, 'a successful discard must clear the stale positional selection').to.equal(0)

        // Cancel: nothing was sent, the selection is untouched.
        confirmAnswer = 'Cancel'
        el = await renderSelected()
        const menu = await openRowContextMenu(el, '.line', 'l6')
        clearHistory()
        findMenuButton(menu, 'Discard block')!.click()
        await waitUntil(() => dialogs!.calls.length === 1, 'expected confirm dialog to open')
        await settleAsyncUpdates(el)
        expect(findCommands('discard_hunk').length).to.equal(0)
        expect([...(el as unknown as { selectedLines: Set<string> }).selectedLines]).to.have.members(SELECTION)
      })

      it('sends the same block patch with word wrap on and off', async () => {
        setupDiscardBlockMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

        const wrapOffPatch = await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'l6'), 'Discard block')
        expect(wrapOffPatch).to.equal(BLOCK3_PATCH)

        clickWordWrapButton(el)
        await el.updateComplete

        const wrapOnPatch = await clickAndDiscard(el, await openRowContextMenu(el, '.line', 'l6'), 'Discard block')
        expect(wrapOnPatch, 'word wrap must not change the patch').to.equal(wrapOffPatch)
      })

      it('emits status-changed with repositoryPath and reloads the diff once on success', async () => {
        setupDiscardBlockMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
        const statusDetails: Array<{ repositoryPath?: string } | null> = []
        el.addEventListener('status-changed', e => {
          statusDetails.push((e as CustomEvent<{ repositoryPath?: string }>).detail)
        })

        const menu = await openRowContextMenu(el, '.line', 'l6')
        clearHistory()
        findMenuButton(menu, 'Discard block')!.click()
        await settleAsyncUpdates(el)

        expect(findCommands('discard_hunk').length).to.equal(1)
        expect(statusDetails).to.deep.equal([{ repositoryPath: REPO_PATH }])
        expect(findCommands('get_file_diff').length, 'the discard flow reloads the diff exactly once').to.equal(1)
      })

      it('highlights the target hunk and block in unified view while the menu is open, and clears on close', async () => {
        setupDiscardBlockMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

        // Block 2 (n1, n2, n3) has 3 changed lines in hunk 0.
        await openRowContextMenu(el, '.line', 'n1')
        const hunks = el.shadowRoot!.querySelectorAll('.hunk')
        expect(el.shadowRoot!.querySelectorAll('.hunk.context-target').length).to.equal(1)
        expect(hunks[0].classList.contains('context-target')).to.be.true
        expect(el.shadowRoot!.querySelectorAll('.line.context-block-target').length).to.equal(3)

        // Right-clicking a context line keeps the hunk highlighted with zero block lines.
        await openRowContextMenu(el, '.line', 'l3')
        expect(el.shadowRoot!.querySelectorAll('.hunk.context-target').length).to.equal(1)
        expect(el.shadowRoot!.querySelectorAll('.line.context-block-target').length).to.equal(0)

        // Closing the menu via a document click removes both highlights.
        document.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await el.updateComplete
        expect(el.shadowRoot!.querySelectorAll('.hunk.context-target').length).to.equal(0)
        expect(el.shadowRoot!.querySelectorAll('.line.context-block-target').length).to.equal(0)
      })

      it('highlights the target hunk and block cells in split view', async () => {
        setupDiscardBlockMocks()
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
        const splitBtn = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(btn => btn.getAttribute('title') === 'Split view') as HTMLElement
        splitBtn.click()
        await el.updateComplete

        // Block 2 has 3 additions on the right pane and empty cells on the left pane.
        await openRowContextMenu(el, '.split-line', 'n1')
        const totalCells = el.shadowRoot!.querySelectorAll('.split-line').length
        expect(el.shadowRoot!.querySelectorAll('.split-line.context-target').length).to.equal(totalCells)
        expect(el.shadowRoot!.querySelectorAll('.split-line.context-block-target').length).to.equal(3)

        // Right-clicking a context line keeps the hunk cells highlighted with zero block cells.
        await openRowContextMenu(el, '.split-line', 'l3')
        expect(el.shadowRoot!.querySelectorAll('.split-line.context-target').length).to.equal(totalCells)
        expect(el.shadowRoot!.querySelectorAll('.split-line.context-block-target').length).to.equal(0)
      })

      it('highlights the visible hunk rows and block in virtualized view', async () => {
        setupDiscardBlockMocks({ diff: makeLargeVirtualizedMergedDiff() })
        const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })
        expect(el.shadowRoot!.querySelector('.diff-virtualized-container')).to.not.be.null

        await openRowContextMenu(el, '.diff-virtualized-container .line', 'n1')
        // Hunk 0 has 1 header + 12 lines = 13 visible rows; block 2 has 3 addition lines.
        expect(el.shadowRoot!.querySelectorAll('.diff-virtualized-container .line.context-target').length).to.equal(13)
        expect(el.shadowRoot!.querySelectorAll('.diff-virtualized-container .line.context-block-target').length).to.equal(3)

        document.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await el.updateComplete
        expect(el.shadowRoot!.querySelectorAll('.diff-virtualized-container .line.context-target').length).to.equal(0)
        expect(el.shadowRoot!.querySelectorAll('.diff-virtualized-container .line.context-block-target').length).to.equal(0)
      })
    })
  })

  // ── Event delegation and listener lifecycle (N2) ──────────────────────
  describe('event delegation and listener lifecycle', () => {
    function makeWhitespaceOnlyDiff(): DiffFile {
      return makeDiffFile({
        additions: 1,
        deletions: 1,
        hunks: [
          makeDiffHunk({
            header: '@@ -1,3 +1,3 @@',
            oldStart: 1,
            oldLines: 3,
            newStart: 1,
            newLines: 3,
            lines: [
              makeDiffLine({ content: 'const a = 1', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
              makeDiffLine({ content: '  const b = 2', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
              makeDiffLine({ content: '    const b = 2', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
              makeDiffLine({ content: 'const c = 3', origin: 'context', oldLineNo: 3, newLineNo: 3 }),
            ],
          }),
        ],
      })
    }

    function makeLargeDiffForVirtualization(): DiffFile {
      const lines: DiffLine[] = [
        makeDiffLine({ content: 'first ctx', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
        makeDiffLine({ content: 'old virtual line', origin: 'deletion', oldLineNo: 2, newLineNo: null }),
        makeDiffLine({ content: 'new virtual line', origin: 'addition', oldLineNo: null, newLineNo: 2 }),
      ]
      for (let i = 3; i <= 5100; i++) {
        lines.push(makeDiffLine({ content: `padding ${i}`, origin: 'context', oldLineNo: i, newLineNo: i }))
      }
      return makeDiffFile({
        additions: 1,
        deletions: 1,
        hunks: [
          makeDiffHunk({
            header: '@@ -1,5100 +1,5100 @@',
            oldStart: 1,
            oldLines: 5100,
            newStart: 1,
            newLines: 5100,
            lines,
          }),
        ],
      })
    }

    async function enableLineSelection(el: GnDiffView): Promise<void> {
      const btn = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(b => b.getAttribute('title') === 'Toggle line selection mode for staging individual lines') as HTMLElement
      expect(btn).to.not.be.undefined
      btn.click()
      await el.updateComplete
    }

    async function switchToSplitView(el: GnDiffView): Promise<void> {
      const btn = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(b => b.getAttribute('title') === 'Split view') as HTMLElement
      expect(btn).to.not.be.undefined
      btn.click()
      await el.updateComplete
    }

    it('delegates row clicks in unified view and only calls preventDefault on selectable lines', async () => {
      const el = await renderDiffView()
      await enableLineSelection(el)

      const addLine = el.shadowRoot!.querySelector<HTMLElement>('.line.code-addition')!
      const ctxLine = el.shadowRoot!.querySelector<HTMLElement>('.line.context')!
      expect(addLine.dataset.hunkIndex).to.equal('0')
      expect(addLine.dataset.lineIndex).to.equal('2')

      // Selectable line: prevents default and toggles selection
      const addEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
      addLine.dispatchEvent(addEvent)
      await el.updateComplete
      expect(addEvent.defaultPrevented).to.be.true
      expect(addLine.classList.contains('selected')).to.be.true

      // Context line: must NOT prevent default (preserves native text selection) and must NOT select
      const ctxEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
      ctxLine.dispatchEvent(ctxEvent)
      await el.updateComplete
      expect(ctxEvent.defaultPrevented).to.be.false
      expect(ctxLine.classList.contains('selected')).to.be.false
    })

    it('toggles checkbox selection once without double-toggling in unified, split, and virtualized views', async () => {
      // Unified view
      const el = await renderDiffView()
      await enableLineSelection(el)

      const unifiedCheckbox = el.shadowRoot!.querySelector<HTMLInputElement>('.line.code-addition input.line-checkbox')!
      expect(unifiedCheckbox.checked).to.be.false
      unifiedCheckbox.click()
      await el.updateComplete
      expect(el.shadowRoot!.querySelector('.line.code-addition')!.classList.contains('selected')).to.be.true
      expect(el.shadowRoot!.querySelector<HTMLInputElement>('.line.code-addition input.line-checkbox')!.checked).to.be.true

      // Clicking again unselects cleanly
      el.shadowRoot!.querySelector<HTMLInputElement>('.line.code-addition input.line-checkbox')!.click()
      await el.updateComplete
      expect(el.shadowRoot!.querySelector('.line.code-addition')!.classList.contains('selected')).to.be.false

      // Split view
      await switchToSplitView(el)
      const splitCheckbox = el.shadowRoot!.querySelector<HTMLInputElement>('.split-line.code-addition input.line-checkbox')!
      expect(splitCheckbox.checked).to.be.false
      splitCheckbox.click()
      await el.updateComplete
      expect(el.shadowRoot!.querySelector('.split-line.code-addition')!.classList.contains('selected')).to.be.true
      expect(el.shadowRoot!.querySelector<HTMLInputElement>('.split-line.code-addition input.line-checkbox')!.checked).to.be.true

      // Virtualized view
      setupDefaultMocks({ diff: makeLargeDiffForVirtualization() })
      const vEl = await renderDiffView()
      await enableLineSelection(vEl)
      expect(vEl.shadowRoot!.querySelector('.diff-virtualized-container')).to.not.be.null
      const vCheckbox = vEl.shadowRoot!.querySelector<HTMLInputElement>('.diff-virtualized-container .line.code-addition input.line-checkbox')!
      expect(vCheckbox.checked).to.be.false
      vCheckbox.click()
      await vEl.updateComplete
      expect(vEl.shadowRoot!.querySelector('.diff-virtualized-container .line.code-addition')!.classList.contains('selected')).to.be.true
    })

    it('prioritizes delIndex/addIndex for whitespace-only rows on click, checkbox, and contextmenu in unified and split views', async () => {
      setupDefaultMocks({ diff: makeWhitespaceOnlyDiff() })
      const el = await renderDiffView()
      await enableLineSelection(el)

      // Unified whitespace-only row
      const wsRow = el.shadowRoot!.querySelector<HTMLElement>('.line.code-ws-change')!
      expect(wsRow).to.not.be.null
      expect(wsRow.dataset.hunkIndex).to.equal('0')
      expect(wsRow.dataset.delIndex).to.equal('1')
      expect(wsRow.dataset.addIndex).to.equal('2')
      expect(wsRow.dataset.lineIndex).to.be.undefined

      wsRow.click()
      await el.updateComplete
      expect([...(el as unknown as { selectedLines: Set<string> }).selectedLines]).to.have.members(['0-1', '0-2'])

      // Checkbox toggles both keys off together
      wsRow.querySelector<HTMLInputElement>('input.line-checkbox')!.click()
      await el.updateComplete
      expect((el as unknown as { selectedLines: Set<string> }).selectedLines.size).to.equal(0)

      // Context menu on unified whitespace-only row resolves addLine
      wsRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
      await el.updateComplete
      const unifiedMenu = el.shadowRoot!.querySelector('.context-menu')
      expect(unifiedMenu).to.not.be.null
      expect((el as unknown as { contextMenu: { line: DiffLine | null } }).contextMenu.line?.origin).to.equal('addition')

      // Close menu and switch to split view
      document.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await el.updateComplete
      await switchToSplitView(el)

      const splitWsRows = el.shadowRoot!.querySelectorAll<HTMLElement>('.split-line.code-ws-change')
      expect(splitWsRows.length).to.equal(2)
      // Both left and right cells carry delIndex + addIndex alongside their own lineIndex
      expect(splitWsRows[0].dataset.delIndex).to.equal('1')
      expect(splitWsRows[0].dataset.addIndex).to.equal('2')
      expect(splitWsRows[0].dataset.lineIndex).to.equal('1')

      // Clicking left whitespace-only cell must toggle BOTH 0-1 and 0-2 (delIndex/addIndex precedence)
      splitWsRows[0].click()
      await el.updateComplete
      expect([...(el as unknown as { selectedLines: Set<string> }).selectedLines]).to.have.members(['0-1', '0-2'])

      // Context menu on left split whitespace-only cell resolves the left (deletion) line
      splitWsRows[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 30 }))
      await el.updateComplete
      expect(el.shadowRoot!.querySelector('.context-menu')).to.not.be.null
      expect((el as unknown as { contextMenu: { line: DiffLine | null } }).contextMenu.line?.origin).to.equal('deletion')
    })

    it('opens context menu via event delegation in unified, split, and virtualized views', async () => {
      // Unified
      const el = await renderDiffView()
      const unifiedAdd = el.shadowRoot!.querySelector<HTMLElement>('.line.code-addition')!
      unifiedAdd.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }))
      await el.updateComplete
      expect(el.shadowRoot!.querySelector('.context-menu')).to.not.be.null

      // Split
      document.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await el.updateComplete
      await switchToSplitView(el)
      const splitDel = el.shadowRoot!.querySelector<HTMLElement>('.split-line.code-deletion')!
      splitDel.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 15, clientY: 15 }))
      await el.updateComplete
      expect(el.shadowRoot!.querySelector('.context-menu')).to.not.be.null

      // Virtualized
      setupDefaultMocks({ diff: makeLargeDiffForVirtualization() })
      const vEl = await renderDiffView()
      const vAdd = vEl.shadowRoot!.querySelector<HTMLElement>('.diff-virtualized-container .line.code-addition')!
      vAdd.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 25, clientY: 25 }))
      await vEl.updateComplete
      expect(vEl.shadowRoot!.querySelector('.context-menu')).to.not.be.null
    })

    it('cleans up settings subscriptions and listeners across repeated connect/disconnect cycles without leaks', async () => {
      const el = await renderDiffView()
      await settleAsyncUpdates(el)

      // Guard against duplicate connectedCallback invocations overwriting settingsUnsubscribe
      el.connectedCallback()
      el.connectedCallback()

      // Disconnect and verify settingsStore updates no longer trigger reloadDiff
      const parent = el.parentElement!
      el.remove()
      clearHistory()

      settingsStore.setState({ diffContextLines: 5 })
      await new Promise(r => setTimeout(r, 20))
      expect(findCommands('get_file_diff').length, 'disconnected diff view must not react to settingsStore').to.equal(0)

      // Reconnect multiple times cleanly
      parent.appendChild(el)
      await settleAsyncUpdates(el)
      el.remove()
      parent.appendChild(el)
      await settleAsyncUpdates(el)
      clearHistory()

      // A single settings change should trigger at most one diff reload (no duplicated subscriptions)
      settingsStore.setState({ diffContextLines: 4 })
      await settleAsyncUpdates(el)
      expect(findCommands('get_file_diff').length).to.equal(1)

      // Restore default context lines
      settingsStore.setState({ diffContextLines: 3 })
    })
  })

  // ── content-visibility: auto & extreme virtual scroll ─────────────────
  describe('content-visibility: auto and virtual scroll extreme diffs', () => {
    function makeMultiHunkDiff(hunkCount: number, linesPerHunk = 4): DiffFile {
      const hunks: DiffHunk[] = []
      let lineNo = 1
      for (let h = 0; h < hunkCount; h++) {
        const lines: DiffLine[] = []
        for (let i = 0; i < linesPerHunk; i++) {
          lines.push(makeDiffLine({ content: `hunk-${h}-line-${i}`, origin: i === 1 ? 'addition' : 'context', oldLineNo: i === 1 ? null : lineNo, newLineNo: lineNo }))
          lineNo++
        }
        hunks.push(
          makeDiffHunk({
            header: `@@ -${lineNo - linesPerHunk},${linesPerHunk} +${lineNo - linesPerHunk},${linesPerHunk} @@`,
            oldStart: lineNo - linesPerHunk,
            oldLines: linesPerHunk,
            newStart: lineNo - linesPerHunk,
            newLines: linesPerHunk,
            lines,
          }),
        )
        lineNo += 10
      }
      return makeDiffFile({ hunks, additions: hunkCount, deletions: 0 })
    }

    it('applies cv-auto and contain-intrinsic-block-size only to 2nd+ hunks in unified view', async () => {
      setupDefaultMocks({ diff: makeMultiHunkDiff(3, 5) })
      const el = await renderDiffView()

      const hunks = el.shadowRoot!.querySelectorAll<HTMLElement>('.diff-content .hunk')
      expect(hunks.length).to.equal(3)

      // 1st hunk must NEVER have cv-auto
      expect(hunks[0].classList.contains('cv-auto')).to.be.false
      expect(hunks[0].getAttribute('style')).to.be.null

      // 2nd and 3rd hunks must have cv-auto + contain-intrinsic-block-size
      for (let i = 1; i < hunks.length; i++) {
        expect(hunks[i].classList.contains('cv-auto')).to.be.true
        expect(hunks[i].getAttribute('style')).to.include(`contain-intrinsic-block-size: auto ${5 * DIFF_LINE_HEIGHT}px`)
      }
    })

    it('chunks split view rows into 50-line blocks with cv-auto only on 2nd+ chunks in both panes', async () => {
      // 120 lines + 1 hunk header = 121 split rows => 3 chunks (50, 50, 21)
      setupDefaultMocks({ diff: makeMultiHunkDiff(1, 120) })
      const el = await renderDiffView()

      const splitBtn = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(b => b.getAttribute('title') === 'Split view') as HTMLElement
      splitBtn.click()
      await el.updateComplete

      const panes = el.shadowRoot!.querySelectorAll<HTMLElement>('.split-pane')
      expect(panes.length).to.equal(2)

      for (const pane of panes) {
        // First chunk rows are rendered directly without cv-auto
        const cvChunks = pane.querySelectorAll<HTMLElement>('.diff-chunk.cv-auto')
        expect(cvChunks.length).to.equal(2)
        expect(cvChunks[0].getAttribute('style')).to.include(`contain-intrinsic-block-size: auto ${50 * DIFF_LINE_HEIGHT}px`)
        expect(cvChunks[1].getAttribute('style')).to.include(`contain-intrinsic-block-size: auto ${21 * DIFF_LINE_HEIGHT}px`)
        // First hunk separator / initial lines are outside .cv-auto
        const firstLine = pane.querySelector<HTMLElement>('.split-line')!
        expect(firstLine.closest('.cv-auto')).to.be.null
      }
    })

    it('virtualizes diffs above 2000 lines when wordWrap is false and falls back to unified with cv-auto when wordWrap is true', async () => {
      // 2 hunks x 1050 lines = 2102 flat items (> 2000 threshold)
      setupDefaultMocks({ diff: makeMultiHunkDiff(2, 1050) })
      const prevWordWrap = settingsStore.getState().wordWrap
      settingsStore.setState({ wordWrap: false })
      try {
        const el = await renderDiffView()
        expect(el.shadowRoot!.querySelector('.diff-virtualized-container')).to.not.be.null
        expect(el.shadowRoot!.querySelector('.diff-content')).to.be.null

        // Enabling wordWrap disables virtual scroll and restores unified view with cv-auto on 2nd hunk
        settingsStore.setState({ wordWrap: true })
        await el.updateComplete

        expect(el.shadowRoot!.querySelector('.diff-virtualized-container')).to.be.null
        const diffContent = el.shadowRoot!.querySelector('.diff-content')
        expect(diffContent).to.not.be.null
        expect(diffContent!.classList.contains('word-wrap')).to.be.true
        const hunks = diffContent!.querySelectorAll<HTMLElement>('.hunk')
        expect(hunks.length).to.equal(2)
        expect(hunks[0].classList.contains('cv-auto')).to.be.false
        expect(hunks[1].classList.contains('cv-auto')).to.be.true
      } finally {
        settingsStore.setState({ wordWrap: prevWordWrap })
      }
    })

    it('scrolls to the target hunk in virtualized mode via scrollToHunk', async () => {
      // Hunk 0: header (flatIndex 0) + 1050 lines (flatIndex 1..1050)
      // Hunk 1: header (flatIndex 1051) + 1050 lines
      setupDefaultMocks({ diff: makeMultiHunkDiff(2, 1050) })
      const prevWordWrap = settingsStore.getState().wordWrap
      settingsStore.setState({ wordWrap: false })
      try {
        const el = await renderDiffView()
        const container = el.shadowRoot!.querySelector<HTMLElement>('.diff-virtualized-container')!
        expect(container).to.not.be.null

        // Navigate to next hunk via ']' keyboard shortcut (triggers goToNextHunk -> scrollToHunk(1))
        el.dispatchEvent(new KeyboardEvent('keydown', { key: ']', bubbles: true, cancelable: true }))
        await el.updateComplete

        const expectedTop = 1051 * DIFF_LINE_HEIGHT
        expect((el as unknown as { diffScrollTop: number }).diffScrollTop).to.equal(expectedTop)
        expect(container.textContent).to.include('hunk-1-line-0')
      } finally {
        settingsStore.setState({ wordWrap: prevWordWrap })
      }
    })
  })

  describe('computeWordDiff & word-diff size guard', () => {
    it('highlights only changed tokens on short lines within the cell cap and handles empty sides', () => {
      const res = computeWordDiff('foo(bar, baz)', 'foo(qux, baz)')
      expect(res.oldSegments).to.deep.equal([
        { text: 'foo(', changed: false },
        { text: 'bar', changed: true },
        { text: ', baz)', changed: false },
      ])
      expect(res.newSegments).to.deep.equal([
        { text: 'foo(', changed: false },
        { text: 'qux', changed: true },
        { text: ', baz)', changed: false },
      ])

      expect(computeWordDiff('', 'added text')).to.deep.equal({
        oldSegments: [],
        newSegments: [{ text: 'added text', changed: true }],
      })
      expect(computeWordDiff('removed text', '')).to.deep.equal({
        oldSegments: [{ text: 'removed text', changed: true }],
        newSegments: [],
      })
      expect(computeWordDiff('', '')).to.deep.equal({
        oldSegments: [],
        newSegments: [],
      })
    })

    it('falls back to full-line segments quickly when both lines exceed WORD_DIFF_MAX_CELLS (~5,000 tokens each)', () => {
      // 2,500 space-separated words => 4,999 tokens per side; (4999 + 1) * (4999 + 1) = 25,000,000 > WORD_DIFF_MAX_CELLS
      const oldLine = Array.from({ length: 2500 }, (_, i) => `oldTok${i}`).join(' ')
      const newLine = Array.from({ length: 2500 }, (_, i) => `newTok${i}`).join(' ')
      expect((4999 + 1) * (4999 + 1)).to.be.greaterThan(WORD_DIFF_MAX_CELLS)

      const start = performance.now()
      const res = computeWordDiff(oldLine, newLine)
      const elapsedMs = performance.now() - start

      expect(elapsedMs).to.be.lessThan(1000)
      expect(res).to.deep.equal({
        oldSegments: [{ text: oldLine, changed: true }],
        newSegments: [{ text: newLine, changed: true }],
      })
    })

    it('falls back symmetrically for asymmetric pairs whose product exceeds WORD_DIFF_MAX_CELLS (~100 x ~12,000 tokens)', () => {
      // 50 space-separated words => 99 tokens; 6,001 words => 12,001 tokens; (99 + 1) * (12001 + 1) = 1,200,200 > WORD_DIFF_MAX_CELLS
      const shortLine = Array.from({ length: 50 }, (_, i) => `short${i}`).join(' ')
      const longLine = Array.from({ length: 6001 }, (_, i) => `long${i}`).join(' ')
      expect((99 + 1) * (12001 + 1)).to.be.greaterThan(WORD_DIFF_MAX_CELLS)

      const res = computeWordDiff(shortLine, longLine)
      expect(res).to.deep.equal({
        oldSegments: [{ text: shortLine, changed: true }],
        newSegments: [{ text: longLine, changed: true }],
      })
    })

    it('renders single full-line word-changed spans and keeps line selection and staging intact in <gn-diff-view>', async () => {
      // 600 space-separated words => 1,199 tokens per side; (1199 + 1) * (1199 + 1) = 1,440,000 > WORD_DIFF_MAX_CELLS
      const longOldLine = Array.from({ length: 600 }, (_, i) => `oldWord${i}`).join(' ')
      const longNewLine = Array.from({ length: 600 }, (_, i) => `newWord${i}`).join(' ')

      const diff = makeDiffFile({
        hunks: [
          makeDiffHunk({
            header: '@@ -1,3 +1,3 @@',
            oldStart: 1,
            oldLines: 3,
            newStart: 1,
            newLines: 3,
            lines: [
              makeDiffLine({ content: 'context before', origin: 'context', oldLineNo: 1, newLineNo: 1 }),
              makeDiffLine({ content: longOldLine, origin: 'deletion', oldLineNo: 2, newLineNo: null }),
              makeDiffLine({ content: longNewLine, origin: 'addition', oldLineNo: null, newLineNo: 2 }),
              makeDiffLine({ content: 'context after', origin: 'context', oldLineNo: 3, newLineNo: 3 }),
            ],
          }),
        ],
      })

      setupDefaultMocks({ diff })
      const el = await renderDiffView({ file: makeStatusEntry({ isStaged: false }) })

      const delLineEl = el.shadowRoot!.querySelector<HTMLElement>('.line.code-deletion')
      const addLineEl = el.shadowRoot!.querySelector<HTMLElement>('.line.code-addition')
      expect(delLineEl).to.not.be.null
      expect(addLineEl).to.not.be.null

      const delSpans = delLineEl!.querySelectorAll<HTMLElement>('span.word-changed-del')
      const addSpans = addLineEl!.querySelectorAll<HTMLElement>('span.word-changed-add')
      expect(delSpans.length).to.equal(1)
      expect(delSpans[0].textContent).to.equal(longOldLine)
      expect(addSpans.length).to.equal(1)
      expect(addSpans[0].textContent).to.equal(longNewLine)

      // Enable line selection mode and select the addition line via checkbox
      const selectBtn = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(b => b.getAttribute('title') === 'Toggle line selection mode for staging individual lines') as HTMLElement
      expect(selectBtn).to.not.be.undefined
      selectBtn.click()
      await el.updateComplete

      const addCheckbox = el.shadowRoot!.querySelector<HTMLInputElement>('.line.code-addition input.line-checkbox')
      expect(addCheckbox).to.not.be.null
      addCheckbox!.click()
      await el.updateComplete

      expect(el.shadowRoot!.querySelector('.line.code-addition')!.classList.contains('selected')).to.be.true
      expect(el.shadowRoot!.querySelector<HTMLInputElement>('.line.code-addition input.line-checkbox')!.checked).to.be.true

      // Staging action remains intact
      clearHistory()
      const stageBtn = el.shadowRoot!.querySelector<HTMLElement>('.selection-actions .selection-btn.primary')
      expect(stageBtn).to.not.be.null
      stageBtn!.click()
      await settleAsyncUpdates(el)

      const calls = findCommands('stage_hunk')
      expect(calls.length).to.equal(1)
      expect((calls[0].args as { patch: string }).patch).to.contain('newWord0')
    })

    it('renders every line of a new file in order when backend lines include trailing newlines', async () => {
      const sourceLines = ['package br.openlabs.demo;', 'public class Example {', '  int priority = 1;', '  boolean active = true;', '}']
      const diff = makeDiffFile({
        path: 'Example.java',
        status: 'new',
        additions: sourceLines.length,
        deletions: 0,
        hunks: [
          makeDiffHunk({
            header: `@@ -0,0 +1,${sourceLines.length} @@`,
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: sourceLines.length,
            lines: sourceLines.map((text, idx) =>
              makeDiffLine({
                content: `${text}${idx % 2 === 0 ? '\n' : '\r\n'}`,
                origin: 'addition',
                oldLineNo: null,
                newLineNo: idx + 1,
              }),
            ),
          }),
        ],
      })

      setupDefaultMocks({ diff })
      const el = await renderDiffView({ file: makeStatusEntry({ path: 'Example.java', status: 'new' }) })
      // Wait for async Java grammar preload and re-render so batch Shiki path runs
      await settleAsyncUpdates(el, 10)

      const rendered = Array.from(el.shadowRoot!.querySelectorAll('.line.code-addition .line-content')).map(node => node.textContent)
      expect(rendered).to.deep.equal(sourceLines)

      // Split view uses highlightLinesBatch per pane too
      const splitBtn = Array.from(el.shadowRoot!.querySelectorAll('.view-btn')).find(btn => btn.getAttribute('title') === 'Split view') as HTMLElement | undefined
      expect(splitBtn).to.not.be.undefined
      splitBtn!.click()
      await settleAsyncUpdates(el)

      const splitRendered = Array.from(el.shadowRoot!.querySelectorAll('.split-pane:last-child .split-line.code-addition .split-line-content')).map(node => node.textContent)
      expect(splitRendered).to.deep.equal(sourceLines)
    })
  })
})
