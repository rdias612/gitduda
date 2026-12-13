// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html } from '@open-wc/testing'
import { clampCommitSubjectLimit, settingsStore } from '../../../stores/settings.store.ts'
import { composeCommitMessage, splitCommitMessage, type GnInteractiveRebaseDialog } from '../gn-interactive-rebase-dialog.ts'
// Import the actual component — registers <gn-interactive-rebase-dialog>
import '../gn-interactive-rebase-dialog.ts'

/**
 * Fixture-based tests for gn-interactive-rebase-dialog.
 *
 * These render the REAL component, mock only the Tauri invoke layer,
 * and verify actual DOM output and behavior.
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

const mockCommits = [
  { oid: 'aaa1111111111', shortId: 'aaa1111', summary: 'Add feature A' },
  { oid: 'bbb2222222222', shortId: 'bbb2222', summary: 'Fix bug in feature A' },
  { oid: 'ccc3333333333', shortId: 'ccc3333', summary: 'Add feature B' },
]

const mockCommitsWithAutosquash = [
  { oid: 'aaa1111111111', shortId: 'aaa1111', summary: 'Add feature A' },
  { oid: 'bbb2222222222', shortId: 'bbb2222', summary: 'Add feature B' },
  { oid: 'ccc3333333333', shortId: 'ccc3333', summary: 'fixup! Add feature A' },
  { oid: 'ddd4444444444', shortId: 'ddd4444', summary: 'squash! Add feature B' },
]

const mockCommitsWithUnmatchedAutosquash = [
  { oid: 'aaa1111111111', shortId: 'aaa1111', summary: 'Add feature A' },
  { oid: 'bbb2222222222', shortId: 'bbb2222', summary: 'fixup! Nonexistent commit' },
]

// ── Helpers ────────────────────────────────────────────────────────────────
function clearHistory(): void {
  invokeHistory.length = 0
}

function findCommands(name: string): Array<{ command: string; args?: unknown }> {
  return invokeHistory.filter(h => h.command === name)
}

function setupDefaultMocks(commits = mockCommits, mergeCount = 0): void {
  mockInvoke = async (command: string) => {
    switch (command) {
      case 'get_rebase_commits':
        return { commits, mergeCount }
      case 'execute_interactive_rebase':
        return undefined
      default:
        return null
    }
  }
}

async function createDialog(): Promise<GnInteractiveRebaseDialog> {
  const el = await fixture<GnInteractiveRebaseDialog>(html`<gn-interactive-rebase-dialog .repositoryPath=${REPO_PATH}></gn-interactive-rebase-dialog>`)
  return el
}

async function openAndWait(el: GnInteractiveRebaseDialog, onto = 'main'): Promise<void> {
  await el.open(onto)
  await el.updateComplete
  await new Promise(r => setTimeout(r, 50))
  await el.updateComplete
}

// ── Tests ──────────────────────────────────────────────────────────────────
describe('gn-interactive-rebase-dialog (fixture)', () => {
  beforeEach(() => {
    clearHistory()
    setupDefaultMocks()
  })

  // ── Rendering ──────────────────────────────────────────────────────────
  describe('Rendering', () => {
    it('open(onto) renders commit rows in .commits-list', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const rows = el.shadowRoot!.querySelectorAll('.commits-list .commit-row')
      expect(rows.length).to.equal(3)
    })

    it('each .commit-row has .commit-hash and .commit-message', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const rows = el.shadowRoot!.querySelectorAll('.commit-row')
      for (const row of Array.from(rows)) {
        const hash = row.querySelector('.commit-hash')
        const message = row.querySelector('.commit-message')
        expect(hash, 'commit-hash should exist').to.not.be.null
        expect(message, 'commit-message should exist').to.not.be.null
      }

      // Verify specific content
      const firstHash = rows[0].querySelector('.commit-hash')!
      expect(firstHash.textContent).to.include('aaa1111')

      const firstMsg = rows[0].querySelector('.commit-message')!
      expect(firstMsg.textContent).to.include('Add feature A')
    })

    it('header shows the "onto" ref name and commit count', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const headerInfo = el.shadowRoot!.querySelector('.header-info')
      expect(headerInfo).to.not.be.null
      expect(headerInfo!.textContent).to.include('main')

      const commitCount = el.shadowRoot!.querySelector('.commit-count')
      expect(commitCount).to.not.be.null
      expect(commitCount!.textContent).to.include('3')
    })

    it('preview toggle button visible in .header-actions', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const headerActions = el.shadowRoot!.querySelector('.header-actions')
      expect(headerActions).to.not.be.null

      const previewBtn = headerActions!.querySelector('button')
      expect(previewBtn).to.not.be.null
      expect(previewBtn!.textContent).to.include('Preview')
    })

    it('formatOntoLabel abbreviates 40-char SHA (with or without ^) while preserving full title and branch names', async () => {
      const el = await createDialog()
      const fullSha = 'abcdef1234567890abcdef1234567890abcdef12'
      await openAndWait(el, `${fullSha}^`)

      let ontoStrong = el.shadowRoot!.querySelector('.header-info strong')!
      expect(ontoStrong.textContent).to.equal('abcdef1^')
      expect(ontoStrong.getAttribute('title')).to.equal(`${fullSha}^`)

      el.close()
      await el.updateComplete
      await openAndWait(el, fullSha)
      ontoStrong = el.shadowRoot!.querySelector('.header-info strong')!
      expect(ontoStrong.textContent).to.equal('abcdef1')
      expect(ontoStrong.getAttribute('title')).to.equal(fullSha)

      el.close()
      await el.updateComplete
      await openAndWait(el, 'origin/main')
      ontoStrong = el.shadowRoot!.querySelector('.header-info strong')!
      expect(ontoStrong.textContent).to.equal('origin/main')
      expect(ontoStrong.getAttribute('title')).to.equal('origin/main')
    })

    it('help toggle (?) switches .help-panel on demand without altering .header-actions', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const headerActionBtns = el.shadowRoot!.querySelectorAll('.header-actions button')
      expect(headerActionBtns.length).to.equal(1)
      expect(headerActionBtns[0].textContent).to.include('Preview')

      const helpToggle = el.shadowRoot!.querySelector('.help-toggle') as HTMLButtonElement
      expect(helpToggle).to.not.be.null
      expect(helpToggle.getAttribute('aria-expanded')).to.equal('false')
      expect(helpToggle.classList.contains('active')).to.be.false
      expect(el.shadowRoot!.querySelector('.help-panel')).to.be.null

      helpToggle.click()
      await el.updateComplete

      expect(helpToggle.getAttribute('aria-expanded')).to.equal('true')
      expect(helpToggle.classList.contains('active')).to.be.true
      const helpPanel = el.shadowRoot!.querySelector('.help-panel')
      expect(helpPanel).to.not.be.null
      expect(helpPanel!.textContent).to.include('pick')
      expect(helpPanel!.textContent).to.include('reword')

      helpToggle.click()
      await el.updateComplete

      expect(helpToggle.getAttribute('aria-expanded')).to.equal('false')
      expect(el.shadowRoot!.querySelector('.help-panel')).to.be.null
    })
  })

  // ── Loading state ──────────────────────────────────────────────────────
  describe('Loading state', () => {
    it('shows .loading with "Loading commits..." during fetch', async () => {
      // Use a deferred promise to hold the loading state
      let resolveLoad!: (value: unknown) => void
      mockInvoke = async (command: string) => {
        if (command === 'get_rebase_commits') {
          return new Promise(resolve => {
            resolveLoad = resolve
          })
        }
        return null
      }

      const el = await createDialog()

      // Start open but don't await its completion
      const openPromise = el.open('main')
      await el.updateComplete
      await new Promise(r => setTimeout(r, 10))
      await el.updateComplete

      const loading = el.shadowRoot!.querySelector('.loading')
      expect(loading).to.not.be.null
      expect(loading!.textContent).to.include('Loading commits...')

      // Resolve to clean up
      resolveLoad(mockCommits)
      await openPromise
      await el.updateComplete
    })

    it('loading disappears after commits load', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const loading = el.shadowRoot!.querySelector('.loading')
      expect(loading).to.be.null

      const rows = el.shadowRoot!.querySelectorAll('.commit-row')
      expect(rows.length).to.be.greaterThan(0)
    })
  })

  // ── Empty state ────────────────────────────────────────────────────────
  describe('Empty state', () => {
    it('empty commits array shows .empty element', async () => {
      setupDefaultMocks([])

      const el = await createDialog()
      await openAndWait(el)

      const empty = el.shadowRoot!.querySelector('.empty')
      expect(empty).to.not.be.null
      expect(empty!.textContent).to.include('No commits to rebase')
    })
  })

  // ── Action changes ─────────────────────────────────────────────────────
  describe('Action changes', () => {
    it('default action is pick — select shows "pick" selected', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const selects = el.shadowRoot!.querySelectorAll('.action-select') as NodeListOf<HTMLSelectElement>
      expect(selects.length).to.equal(3)
      for (const select of Array.from(selects)) {
        expect(select.value).to.equal('pick')
      }
    })

    it('changing action select to reword shows .reword-input and .reword-body-input textareas', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const select = el.shadowRoot!.querySelector('.action-select') as HTMLSelectElement
      select.value = 'reword'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const subjectTextarea = el.shadowRoot!.querySelector('.reword-input')
      const bodyTextarea = el.shadowRoot!.querySelector('.reword-body-input')
      expect(subjectTextarea).to.not.be.null
      expect(bodyTextarea).to.not.be.null
    })

    it('changing action to drop adds .action-drop class to row', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const select = el.shadowRoot!.querySelector('.action-select') as HTMLSelectElement
      select.value = 'drop'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const firstRow = el.shadowRoot!.querySelector('.commit-row')
      expect(firstRow!.classList.contains('action-drop')).to.be.true
    })

    it('changing action from reword back to pick hides textareas', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const select = el.shadowRoot!.querySelector('.action-select') as HTMLSelectElement

      // Set to reword first
      select.value = 'reword'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      let subjectTextarea = el.shadowRoot!.querySelector('.reword-input')
      let bodyTextarea = el.shadowRoot!.querySelector('.reword-body-input')
      expect(subjectTextarea, 'subject textarea should appear for reword').to.not.be.null
      expect(bodyTextarea, 'body textarea should appear for reword').to.not.be.null

      // Set back to pick
      select.value = 'pick'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      subjectTextarea = el.shadowRoot!.querySelector('.reword-input')
      bodyTextarea = el.shadowRoot!.querySelector('.reword-body-input')
      expect(subjectTextarea, 'subject textarea should disappear for pick').to.be.null
      expect(bodyTextarea, 'body textarea should disappear for pick').to.be.null
    })
  })

  // ── Preview panel ──────────────────────────────────────────────────────
  describe('Preview panel', () => {
    it('preview panel (.preview-section) shown by default', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const preview = el.shadowRoot!.querySelector('.preview-section')
      expect(preview).to.not.be.null
    })

    it('toggle preview button hides .preview-section', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const toggleBtn = el.shadowRoot!.querySelector('.header-actions button') as HTMLButtonElement
      toggleBtn.click()
      await el.updateComplete

      const preview = el.shadowRoot!.querySelector('.preview-section')
      expect(preview).to.be.null
    })

    it('preview shows correct number of .preview-commit items', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const previewCommits = el.shadowRoot!.querySelectorAll('.preview-commit')
      expect(previewCommits.length).to.equal(3)
    })

    it('dropped commits are excluded from preview', async () => {
      const el = await createDialog()
      await openAndWait(el)

      // Drop the first commit
      const select = el.shadowRoot!.querySelector('.action-select') as HTMLSelectElement
      select.value = 'drop'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const previewCommits = el.shadowRoot!.querySelectorAll('.preview-commit')
      expect(previewCommits.length).to.equal(2)
    })

    it('a squash after a drop still lands in the previous pick', async () => {
      // git squashes into the last PICKED commit, and a dropped line is not a
      // pick — so pick/drop/squash yields ONE commit. The grouping loop treated
      // `drop` as a boundary and emitted the squash as its own surviving
      // commit, contradicting both git and the "Resulting: N" stat rendered
      // directly underneath it.
      const el = await createDialog()
      await openAndWait(el)

      const selects = el.shadowRoot!.querySelectorAll('.action-select') as NodeListOf<HTMLSelectElement>
      selects[1].value = 'drop'
      selects[1].dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete
      selects[2].value = 'squash'
      selects[2].dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const previewCommits = el.shadowRoot!.querySelectorAll('.preview-commit')
      expect(previewCommits.length, 'one surviving commit, as git would produce').to.equal(1)
      expect(previewCommits[0].querySelector('.squash-badge'), 'and it is marked as having absorbed the squash').to.not.be.null
    })

    it('the preview agrees with the stat rendered under it', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const selects = el.shadowRoot!.querySelectorAll('.action-select') as NodeListOf<HTMLSelectElement>
      selects[1].value = 'drop'
      selects[1].dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete
      selects[2].value = 'squash'
      selects[2].dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const previewCount = el.shadowRoot!.querySelectorAll('.preview-commit').length
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const kept = (el as any).getStats().kept
      expect(previewCount, 'the two numbers on screen must not disagree').to.equal(kept)
    })

    it('squash commits show .squash-badge on the parent preview commit', async () => {
      const el = await createDialog()
      await openAndWait(el)

      // Set second commit to squash
      const selects = el.shadowRoot!.querySelectorAll('.action-select') as NodeListOf<HTMLSelectElement>
      selects[1].value = 'squash'
      selects[1].dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      // Preview should have 2 commits (first + squash merged, third alone)
      const previewCommits = el.shadowRoot!.querySelectorAll('.preview-commit')
      expect(previewCommits.length).to.equal(2)

      const badge = previewCommits[0].querySelector('.squash-badge')
      expect(badge).to.not.be.null
      expect(badge!.textContent).to.include('+1 squashed')
    })
  })

  // ── Autosquash ─────────────────────────────────────────────────────────
  describe('Autosquash', () => {
    it('.autosquash-banner shown when commits have fixup!/squash! prefixes', async () => {
      setupDefaultMocks(mockCommitsWithAutosquash)

      const el = await createDialog()
      await openAndWait(el)

      const banner = el.shadowRoot!.querySelector('.autosquash-banner')
      expect(banner).to.not.be.null
    })

    it('banner hidden when no autosquash commits', async () => {
      setupDefaultMocks(mockCommits)

      const el = await createDialog()
      await openAndWait(el)

      const banner = el.shadowRoot!.querySelector('.autosquash-banner')
      expect(banner).to.be.null
    })

    it('clicking apply autosquash button reorders commits', async () => {
      setupDefaultMocks(mockCommitsWithAutosquash)

      const el = await createDialog()
      await openAndWait(el)

      // Before autosquash, order is: A, B, fixup!A, squash!B
      let rows = el.shadowRoot!.querySelectorAll('.commit-row')
      let hashes = Array.from(rows).map(r => r.querySelector('.commit-hash')!.textContent!.trim())
      expect(hashes).to.deep.equal(['aaa1111', 'bbb2222', 'ccc3333', 'ddd4444'])

      // Click apply autosquash
      const banner = el.shadowRoot!.querySelector('.autosquash-banner')
      const applyBtn = banner!.querySelector('button') as HTMLButtonElement
      applyBtn.click()
      await el.updateComplete

      // After autosquash, fixup!A should follow A, squash!B should follow B
      rows = el.shadowRoot!.querySelectorAll('.commit-row')
      hashes = Array.from(rows).map(r => r.querySelector('.commit-hash')!.textContent!.trim())
      expect(hashes).to.deep.equal(['aaa1111', 'ccc3333', 'bbb2222', 'ddd4444'])
    })

    it('warning message shown after autosquash with unmatched targets', async () => {
      setupDefaultMocks(mockCommitsWithUnmatchedAutosquash)

      const el = await createDialog()
      await openAndWait(el)

      const banner = el.shadowRoot!.querySelector('.autosquash-banner')
      const applyBtn = banner!.querySelector('button') as HTMLButtonElement
      applyBtn.click()
      await el.updateComplete

      const warning = el.shadowRoot!.querySelector('.warning-message')
      expect(warning).to.not.be.null
      expect(warning!.textContent).to.include("couldn't find")
    })
  })

  // ── Stats row ──────────────────────────────────────────────────────────
  describe('Stats row', () => {
    it('stats show "kept" count for pick/edit commits', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const statsRow = el.shadowRoot!.querySelector('.stats-row')
      expect(statsRow).to.not.be.null

      const stats = Array.from(statsRow!.querySelectorAll('.stat'))
      const resultingStat = stats.find(s => s.textContent!.includes('Resulting'))
      expect(resultingStat).to.not.be.null

      const value = resultingStat!.querySelector('.stat-value')
      expect(value!.textContent!.trim()).to.equal('3')
    })

    it('stats show "dropped" count when commits are dropped', async () => {
      const el = await createDialog()
      await openAndWait(el)

      // Drop one commit
      const selects = el.shadowRoot!.querySelectorAll('.action-select') as NodeListOf<HTMLSelectElement>
      selects[0].value = 'drop'
      selects[0].dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const statsRow = el.shadowRoot!.querySelector('.stats-row')
      const stats = Array.from(statsRow!.querySelectorAll('.stat'))
      const droppedStat = stats.find(s => s.textContent!.includes('Dropped'))
      expect(droppedStat).to.not.be.null

      const value = droppedStat!.querySelector('.stat-value')
      expect(value!.textContent!.trim()).to.equal('1')
    })

    it('stats show "squashed" count when commits use squash/fixup', async () => {
      const el = await createDialog()
      await openAndWait(el)

      // Squash the second commit
      const selects = el.shadowRoot!.querySelectorAll('.action-select') as NodeListOf<HTMLSelectElement>
      selects[1].value = 'squash'
      selects[1].dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const statsRow = el.shadowRoot!.querySelector('.stats-row')
      const stats = Array.from(statsRow!.querySelectorAll('.stat'))
      const squashedStat = stats.find(s => s.textContent!.includes('Squashed'))
      expect(squashedStat).to.not.be.null

      const value = squashedStat!.querySelector('.stat-value')
      expect(value!.textContent!.trim()).to.equal('1')
    })
  })

  // ── Execute ────────────────────────────────────────────────────────────
  describe('Execute', () => {
    it('execute button enabled when commits exist and no validation errors', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      expect(executeBtn).to.not.be.null
      expect(executeBtn.disabled).to.be.false
      expect(executeBtn.textContent).to.include('Start Rebase')
    })

    it('execute button disabled during execution (shows "Rebasing...")', async () => {
      let resolveExec!: (value: unknown) => void
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_rebase_commits':
            return { commits: mockCommits, mergeCount: 0 }
          case 'execute_interactive_rebase':
            return new Promise(resolve => {
              resolveExec = resolve
            })
          default:
            return null
        }
      }

      const el = await createDialog()
      await openAndWait(el)

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      executeBtn.click()
      await el.updateComplete
      await new Promise(r => setTimeout(r, 10))
      await el.updateComplete

      const btnDuring = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      expect(btnDuring.disabled).to.be.true
      expect(btnDuring.textContent).to.include('Rebasing...')

      // Clean up
      resolveExec(undefined)
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete
    })

    // Cancel is disabled during execution, but Escape and the overlay reached
    // gn-modal.close() directly — which sets open=false BEFORE dispatching, so
    // the rebase carried on with no visible surface and wrote any failure into
    // `error` on a hidden dialog. Reopening then called reset(), clearing
    // `executing` and re-enabling Start Rebase for a second concurrent rebase.
    it('cannot be dismissed while the rebase is executing', async () => {
      let resolveExec!: (value: unknown) => void
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_rebase_commits':
            return { commits: mockCommits, mergeCount: 0 }
          case 'execute_interactive_rebase':
            return new Promise(resolve => {
              resolveExec = resolve
            })
          default:
            return null
        }
      }

      const el = await createDialog()
      await openAndWait(el)

      ;(el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement).click()
      await el.updateComplete
      await new Promise(r => setTimeout(r, 10))
      await el.updateComplete

      const modal = el.shadowRoot!.querySelector('gn-modal') as HTMLElement & { open: boolean }
      expect(modal.open, 'modal open while rebasing').to.be.true

      // Escape reaches gn-modal's own document listener.
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      await el.updateComplete
      await new Promise(r => setTimeout(r, 0))
      await el.updateComplete

      expect(modal.open, 'modal stays open mid-rebase').to.be.true

      // And a second open() must not restart the session under the running one.
      await el.open('main')
      await el.updateComplete
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((el as any).executing, 'still executing after a re-open attempt').to.be.true

      resolveExec(undefined)
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete
    })

    it('execute calls execute_interactive_rebase with correct path, onto, and todo string', async () => {
      const el = await createDialog()
      await openAndWait(el)
      clearHistory()

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      executeBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const execCalls = findCommands('execute_interactive_rebase')
      expect(execCalls.length).to.equal(1)

      const args = execCalls[0].args as { path: string; onto: string; todo: string }
      expect(args.path).to.equal(REPO_PATH)
      expect(args.onto).to.equal('main')
      expect(args.todo).to.include('pick aaa1111')
      expect(args.todo).to.include('pick bbb2222')
      expect(args.todo).to.include('pick ccc3333')
    })

    it('rebase-complete event dispatched on success', async () => {
      const el = await createDialog()
      await openAndWait(el)

      let eventFired = false
      el.addEventListener('rebase-complete', () => {
        eventFired = true
      })

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      executeBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      expect(eventFired).to.be.true
    })

    it('pins to the repo present at open(), surviving a repositoryPath rebind (tab switch)', async () => {
      // Long-lived dialog: open → reorder → later Execute. A Ctrl+Tab
      // while it sits open rebinds the reactive prop; the HISTORY-REWRITING
      // rebase must still run on the repo shown at open, and its todo was
      // loaded from that repo.
      const el = await createDialog()
      await openAndWait(el)
      clearHistory()

      // Simulate the active-repo tab switching while the dialog stays open.
      el.repositoryPath = '/repo/OTHER'
      await el.updateComplete

      let detail: { repositoryPath?: string } | undefined
      el.addEventListener('rebase-complete', e => {
        detail = (e as CustomEvent).detail
      })

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      executeBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const execCalls = findCommands('execute_interactive_rebase')
      expect(execCalls.length).to.equal(1)
      expect((execCalls[0].args as { path: string }).path, 'rewrites the pinned repo, not the rebound one').to.equal(REPO_PATH)
      expect(detail?.repositoryPath).to.equal(REPO_PATH)
    })

    it('rebase-complete carries the repo the rebase ran on (pinned pre-await)', async () => {
      // The success refresh must target the ORIGINATING repo — after a
      // mid-operation tab switch, refreshing the active tab would leave
      // the rebased repo's graph and state stale.
      const el = await createDialog()
      await openAndWait(el)

      let detail: { repositoryPath?: string } | undefined
      el.addEventListener('rebase-complete', e => {
        detail = (e as CustomEvent).detail
      })

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      executeBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      expect(detail?.repositoryPath).to.equal(REPO_PATH)
    })

    it('error message shown when execute fails', async () => {
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_rebase_commits':
            return { commits: mockCommits, mergeCount: 0 }
          case 'execute_interactive_rebase':
            throw new Error('Rebase failed: conflicts detected')
          default:
            return null
        }
      }

      const el = await createDialog()
      await openAndWait(el)

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      executeBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const errorMsg = el.shadowRoot!.querySelector('.error-message')
      expect(errorMsg).to.not.be.null
      expect(errorMsg!.textContent).to.include('Rebase failed')
    })
  })

  // ── Conflict handling ──────────────────────────────────────────────────
  describe('Conflict handling', () => {
    it('REBASE_CONFLICT error dispatches open-conflict-dialog with { operationType: rebase }', async () => {
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_rebase_commits':
            return { commits: mockCommits, mergeCount: 0 }
          case 'execute_interactive_rebase':
            // Tauri serializes Rust errors as objects, caught by invokeCommand
            throw { code: 'REBASE_CONFLICT', message: 'Conflict during rebase' }
          default:
            return null
        }
      }

      const el = await createDialog()
      await openAndWait(el)

      let conflictDetail: { operationType?: string } | null = null
      el.addEventListener('open-conflict-dialog', ((e: CustomEvent) => {
        conflictDetail = e.detail
      }) as EventListener)

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      executeBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      expect(conflictDetail).to.not.be.null
      expect(conflictDetail!.operationType).to.equal('rebase')
    })

    it('dialog closes on conflict (modal.open becomes false)', async () => {
      mockInvoke = async (command: string) => {
        switch (command) {
          case 'get_rebase_commits':
            return { commits: mockCommits, mergeCount: 0 }
          case 'execute_interactive_rebase':
            throw { code: 'REBASE_CONFLICT', message: 'Conflict during rebase' }
          default:
            return null
        }
      }

      const el = await createDialog()
      await openAndWait(el)

      const modal = el.shadowRoot!.querySelector('gn-modal') as HTMLElement & { open: boolean }
      expect(modal.open).to.be.true

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      executeBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      expect(modal.open).to.be.false
    })
  })

  // ── Validation errors ──────────────────────────────────────────────────
  describe('Validation errors', () => {
    it('squash at index 0 shows .error-badge in preview', async () => {
      const el = await createDialog()
      await openAndWait(el)

      // Set first commit to squash (orphaned)
      const selects = el.shadowRoot!.querySelectorAll('.action-select') as NodeListOf<HTMLSelectElement>
      selects[0].value = 'squash'
      selects[0].dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const errorBadge = el.shadowRoot!.querySelector('.error-badge')
      expect(errorBadge).to.not.be.null
      expect(errorBadge!.textContent).to.include('Error')
    })

    it('execute button disabled when validation errors exist', async () => {
      const el = await createDialog()
      await openAndWait(el)

      // Set first commit to squash (orphaned squash = validation error)
      const selects = el.shadowRoot!.querySelectorAll('.action-select') as NodeListOf<HTMLSelectElement>
      selects[0].value = 'squash'
      selects[0].dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      expect(executeBtn.disabled).to.be.true
    })

    it('empty reword subject blocks Start Rebase and shows .error-badge even if preview is toggled', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const select = el.shadowRoot!.querySelector('.action-select') as HTMLSelectElement
      select.value = 'reword'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const subjectInput = el.shadowRoot!.querySelector('.reword-input') as HTMLTextAreaElement
      subjectInput.value = '   '
      subjectInput.dispatchEvent(new Event('input', { bubbles: true }))
      await el.updateComplete

      expect(subjectInput.classList.contains('error')).to.be.true
      const fieldError = el.shadowRoot!.querySelector('.reword-field-error')
      expect(fieldError).to.not.be.null
      expect(fieldError!.textContent).to.include('Commit message subject cannot be empty')

      const errorBadge = el.shadowRoot!.querySelector('.preview-commit.error .error-badge')
      expect(errorBadge).to.not.be.null
      expect(errorBadge!.textContent).to.include('Error')

      const internals = el as unknown as { hasValidationErrors(): boolean }
      expect(internals.hasValidationErrors()).to.be.true

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      expect(executeBtn.disabled).to.be.true

      // Remains disabled when preview is hidden
      const previewBtn = el.shadowRoot!.querySelector('.header-actions button') as HTMLButtonElement
      previewBtn.click()
      await el.updateComplete
      expect(executeBtn.disabled).to.be.true
    })
  })

  // ── Drag and drop ──────────────────────────────────────────────────────
  describe('Drag and drop', () => {
    it('commit row has .drag-handle element', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const row = el.shadowRoot!.querySelector('.commit-row')
      const handle = row!.querySelector('.drag-handle')
      expect(handle).to.not.be.null
    })

    it('commit rows have draggable="true" attribute', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const rows = el.shadowRoot!.querySelectorAll('.commit-row')
      for (const row of Array.from(rows)) {
        expect(row.getAttribute('draggable')).to.equal('true')
      }
    })

    it('reorder buttons (↑/↓) move commits and respect boundary disabled states', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const getHashes = () => Array.from(el.shadowRoot!.querySelectorAll('.commit-row .commit-hash')).map(h => h.textContent!.trim())
      expect(getHashes()).to.deep.equal(['aaa1111', 'bbb2222', 'ccc3333'])

      let rows = el.shadowRoot!.querySelectorAll('.commit-row')
      const firstUp = rows[0].querySelector('button[aria-label="Move commit up"]') as HTMLButtonElement
      const firstDown = rows[0].querySelector('button[aria-label="Move commit down"]') as HTMLButtonElement
      const lastUp = rows[2].querySelector('button[aria-label="Move commit up"]') as HTMLButtonElement
      const lastDown = rows[2].querySelector('button[aria-label="Move commit down"]') as HTMLButtonElement

      expect(firstUp.disabled).to.be.true
      expect(firstDown.disabled).to.be.false
      expect(lastUp.disabled).to.be.false
      expect(lastDown.disabled).to.be.true

      firstDown.click()
      await el.updateComplete
      expect(getHashes()).to.deep.equal(['bbb2222', 'aaa1111', 'ccc3333'])

      rows = el.shadowRoot!.querySelectorAll('.commit-row')
      const middleUp = rows[1].querySelector('button[aria-label="Move commit up"]') as HTMLButtonElement
      middleUp.click()
      await el.updateComplete
      expect(getHashes()).to.deep.equal(['aaa1111', 'bbb2222', 'ccc3333'])
    })

    it('blocks dragstart from internal controls and clears dragBlockedByControl on pointerup/dragend', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const row = el.shadowRoot!.querySelector('.commit-row') as HTMLElement
      const select = row.querySelector('.action-select') as HTMLSelectElement
      const form = el.shadowRoot!.querySelector('.form') as HTMLElement

      // Pointerdown inside an interactive control blocks dragstart
      select.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }))
      const blockedDrag = new DragEvent('dragstart', { bubbles: true, cancelable: true })
      row.dispatchEvent(blockedDrag)
      await el.updateComplete

      expect(blockedDrag.defaultPrevented).to.be.true
      expect(row.classList.contains('dragging')).to.be.false

      // Pointerup on .form resets dragBlockedByControl
      form.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true }))
      const handle = row.querySelector('.drag-handle') as HTMLElement
      handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }))
      const allowedDrag = new DragEvent('dragstart', { bubbles: true, cancelable: true })
      row.dispatchEvent(allowedDrag)
      await el.updateComplete

      expect(allowedDrag.defaultPrevented).to.be.false
      expect(row.classList.contains('dragging')).to.be.true

      // dragend clears dragging state and dragBlockedByControl
      row.dispatchEvent(new DragEvent('dragend', { bubbles: true }))
      await el.updateComplete
      expect(row.classList.contains('dragging')).to.be.false
      const internals = el as unknown as { dragBlockedByControl: boolean }
      expect(internals.dragBlockedByControl).to.be.false

      // Verify observable behavior: dragend after a control pointerdown allows a subsequent dragstart
      select.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }))
      expect(internals.dragBlockedByControl).to.be.true
      row.dispatchEvent(new DragEvent('dragend', { bubbles: true }))
      const dragAfterEnd = new DragEvent('dragstart', { bubbles: true, cancelable: true })
      row.dispatchEvent(dragAfterEnd)
      await el.updateComplete
      expect(dragAfterEnd.defaultPrevented).to.be.false
      expect(row.classList.contains('dragging')).to.be.true
    })
  })

  // ── Close/Cancel ───────────────────────────────────────────────────────
  describe('Close/Cancel', () => {
    it('cancel button dispatches close', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const cancelBtn = el.shadowRoot!.querySelector('.btn-secondary') as HTMLButtonElement
      expect(cancelBtn).to.not.be.null
      expect(cancelBtn.textContent).to.include('Cancel')

      const modal = el.shadowRoot!.querySelector('gn-modal') as HTMLElement & { open: boolean }
      expect(modal.open).to.be.true

      cancelBtn.click()
      await el.updateComplete

      expect(modal.open).to.be.false
    })

    it('handleModalClose resets state (commits array cleared)', async () => {
      const el = await createDialog()
      await openAndWait(el)

      // Verify commits are loaded
      let rows = el.shadowRoot!.querySelectorAll('.commit-row')
      expect(rows.length).to.equal(3)

      // Simulate modal close event
      const modal = el.shadowRoot!.querySelector('gn-modal')!
      modal.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }))
      await el.updateComplete
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      // Commits should be cleared after close handler runs
      rows = el.shadowRoot!.querySelectorAll('.commit-row')
      expect(rows.length).to.equal(0)
    })
  })

  describe('rewording preserves the message body', () => {
    it('seeds the editor with subject AND body', async () => {
      // The reword route amends with `-m`, which REPLACES the whole message —
      // so seeding from the subject alone silently deleted trailers, issue
      // references and rationale. The commit panel's amend has always carried
      // the body, so the same operation preserved it from one surface and
      // destroyed it from the other.
      const el = await createDialog()
      await openAndWait(el)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(el as any).commits = [
        {
          oid: 'aaa111',
          shortId: 'aaa111',
          summary: 'Add retry to the uploader',
          body: 'Backoff is exponential.\n\nFixes #4412',
          action: 'reword',
        },
      ]
      await el.updateComplete

      const subjectInput = el.shadowRoot!.querySelector('.reword-input') as HTMLTextAreaElement
      const bodyInput = el.shadowRoot!.querySelector('.reword-body-input') as HTMLTextAreaElement
      expect(subjectInput, 'the reword subject editor is shown').to.not.be.null
      expect(bodyInput, 'the reword body editor is shown').to.not.be.null
      expect(subjectInput.value).to.equal('Add retry to the uploader')
      expect(bodyInput.value, 'and the body the amend would otherwise drop').to.contain('Fixes #4412')
    })

    it('an untouched full message is treated as no change', async () => {
      // Otherwise every reword row would emit an amend that rewrites the commit
      // with exactly what it already said.
      const el = await createDialog()
      await openAndWait(el)
      const commit = {
        oid: 'aaa111',
        shortId: 'aaa111',
        summary: 'Subject',
        body: 'Body line',
        action: 'reword',
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(el as any).commits = [{ ...commit, newMessage: 'Subject\n\nBody line' }]
      await el.updateComplete

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const isNoop = (el as any).fullMessage(commit) === 'Subject\n\nBody line'
      expect(isNoop, 'summary + body is the message to compare against').to.equal(true)
    })

    it('the reword-from-graph route shows the body, and leaving it alone is a no-op', async () => {
      // The two seed sites define `newMessage` BEFORE the textarea renders, so
      // the render-time `?? fullMessage(c)` fallback never fires for them. Seeded
      // from the subject, the box hid the body from the user AND made the
      // execute-time "did anything change?" comparison read true for an
      // untouched reword — emitting an amend that replaced the whole message
      // with its first line. This drives the real path rather than the
      // fallback in isolation.
      const withBody = [
        {
          oid: 'aaa111bbb222',
          shortId: 'aaa111b',
          summary: 'Add retry to the uploader',
          body: 'Backoff is exponential.\n\nFixes #4412',
          action: 'pick',
        },
      ]
      setupDefaultMocks(withBody)
      const el = await createDialog()
      await el.open('main', { rewordCommitOid: 'aaa111bbb222' })
      await el.updateComplete
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      const subjectInput = el.shadowRoot!.querySelector('.reword-input') as HTMLTextAreaElement
      const bodyInput = el.shadowRoot!.querySelector('.reword-body-input') as HTMLTextAreaElement
      expect(subjectInput, 'the reword subject editor is shown').to.not.be.null
      expect(bodyInput, 'the reword body editor is shown').to.not.be.null
      expect(subjectInput.value).to.equal('Add retry to the uploader')
      expect(bodyInput.value, 'the body is visible to the user').to.contain('Fixes #4412')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const commits = (el as any).commits
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(commits[0].newMessage).to.equal((el as any).fullMessage(commits[0]))
    })

    it('refuses to arm a rebase when the reword target is not in the plan', async () => {
      // get_rebase_commits skips merge commits, so a reword of one loads a plan
      // that contains every OTHER commit in range. The seeding .map() matched
      // nothing and silently no-opped, leaving Start Rebase enabled on a plan
      // that would linearize the range and destroy the merge.
      setupDefaultMocks(mockCommits)
      const el = await createDialog()
      await el.open('main', { rewordCommitOid: 'not-in-the-plan' })
      await el.updateComplete
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      const start = Array.from(el.shadowRoot!.querySelectorAll('button')).find(b => /start rebase/i.test(b.textContent ?? '')) as HTMLButtonElement
      expect(start, 'the Start Rebase button is rendered').to.not.be.undefined
      expect(start.disabled, 'one click here would rewrite history the user never chose').to.equal(true)

      const warning = el.shadowRoot!.querySelector('.warning-message')
      expect(warning, 'the user is told why').to.not.be.null
      expect(warning!.textContent).to.contain('cannot be reworded by rebase')
    })

    it('refuses a reword when the range contains merge commits', async () => {
      // The unguarded case: merges ABOVE the target. They are omitted from the
      // plan, so it reads as a clean linear list — but replaying it flattens the
      // merge topology and rewrites the merged-in side commits, from a gesture
      // that promised only to change one commit message.
      setupDefaultMocks(mockCommits, 2)
      const el = await createDialog()
      await el.open('main', { rewordCommitOid: 'aaa1111111111' })
      await el.updateComplete
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      const start = Array.from(el.shadowRoot!.querySelectorAll('button')).find(b => /start rebase/i.test(b.textContent ?? '')) as HTMLButtonElement
      expect(start.disabled, 'a reword must not arm a topology-flattening rebase').to.equal(true)

      const warning = el.shadowRoot!.querySelector('.warning-message')
      expect(warning, 'the user is told why').to.not.be.null
      expect(warning!.textContent).to.contain('2 merge')
      expect(warning!.textContent).to.contain('flatten')
    })

    it('warns but still allows a deliberately started rebase over merges', async () => {
      // Opened WITHOUT a reword target: the user chose an interactive rebase, so
      // it proceeds — but the excluded merges must be visible, not silent.
      setupDefaultMocks(mockCommits, 1)
      const el = await createDialog()
      await el.open('main')
      await el.updateComplete
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      const warning = el.shadowRoot!.querySelector('.warning-message')
      expect(warning, 'excluded merges must be surfaced').to.not.be.null
      expect(warning!.textContent).to.contain('1 merge')

      const start = Array.from(el.shadowRoot!.querySelectorAll('button')).find(b => /start rebase/i.test(b.textContent ?? '')) as HTMLButtonElement
      expect(start.disabled, 'a deliberate rebase is still allowed').to.equal(false)
    })

    it('shows no merge warning when the range has none', async () => {
      setupDefaultMocks(mockCommits, 0)
      const el = await createDialog()
      await el.open('main')
      await el.updateComplete
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      expect(el.shadowRoot!.querySelector('.warning-message')).to.be.null
    })

    it('arms the rebase normally when the reword target IS in the plan', async () => {
      setupDefaultMocks(mockCommits)
      const el = await createDialog()
      await el.open('main', { rewordCommitOid: 'aaa1111111111' })
      await el.updateComplete
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      const start = Array.from(el.shadowRoot!.querySelectorAll('button')).find(b => /start rebase/i.test(b.textContent ?? '')) as HTMLButtonElement
      expect(start.disabled).to.equal(false)
      expect(el.shadowRoot!.querySelector('.warning-message')).to.be.null
    })

    it('switching the dropdown to reword also seeds the full message', async () => {
      const withBody = [
        {
          oid: 'aaa111bbb222',
          shortId: 'aaa111b',
          summary: 'Subject',
          body: 'Body line',
          action: 'pick',
        },
      ]
      setupDefaultMocks(withBody)
      const el = await createDialog()
      await openAndWait(el)

      const select = el.shadowRoot!.querySelector('.action-select') as HTMLSelectElement
      select.value = 'reword'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const subjectInput = el.shadowRoot!.querySelector('.reword-input') as HTMLTextAreaElement
      const bodyInput = el.shadowRoot!.querySelector('.reword-body-input') as HTMLTextAreaElement
      expect(subjectInput.value).to.equal('Subject')
      expect(bodyInput.value, 'the second seed site too').to.contain('Body line')
    })

    it('a commit with no body seeds just the subject', async () => {
      const el = await createDialog()
      await openAndWait(el)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((el as any).fullMessage({ summary: 'Only a subject', body: '' })).to.equal('Only a subject')
    })

    it('emits --no-verify when rewording a commit message so pre-commit hooks do not block message-only edits', async () => {
      const withBody = [
        {
          oid: 'aaa111bbb222',
          shortId: 'aaa111b',
          summary: 'Original subject',
          body: 'Original body',
          action: 'pick',
        },
      ]
      setupDefaultMocks(withBody)
      const el = await createDialog()
      await el.open('main', { rewordCommitOid: 'aaa111bbb222' })
      await el.updateComplete
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      const bodyInput = el.shadowRoot!.querySelector('.reword-body-input') as HTMLTextAreaElement
      bodyInput.value = 'Original body\n\nrefs #55'
      bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
      await el.updateComplete
      clearHistory()

      const executeBtn = el.shadowRoot!.querySelector('.btn-primary') as HTMLButtonElement
      executeBtn.click()
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      const execCalls = findCommands('execute_interactive_rebase')
      expect(execCalls.length).to.equal(1)
      const args = execCalls[0].args as { todo: string }
      expect(args.todo).to.include('pick aaa111b Original subject')
      expect(args.todo).to.include('exec git commit --amend --no-verify -m ')
      expect(args.todo).to.include('refs #55')
    })

    it('shows Modified badge on row and preview and restores original message with Reset', async () => {
      const withBody = [
        {
          oid: 'aaa111bbb222',
          shortId: 'aaa111b',
          summary: 'Original subject',
          body: 'Original body',
          action: 'pick',
        },
      ]
      setupDefaultMocks(withBody)
      const el = await createDialog()
      await el.open('main', { rewordCommitOid: 'aaa111bbb222' })
      await el.updateComplete
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete

      expect(el.shadowRoot!.querySelector('.modified-badge')).to.be.null
      expect(el.shadowRoot!.querySelector('.reword-reset-btn')).to.be.null

      const subjectInput = el.shadowRoot!.querySelector('.reword-input') as HTMLTextAreaElement
      const bodyInput = el.shadowRoot!.querySelector('.reword-body-input') as HTMLTextAreaElement
      subjectInput.value = 'Edited subject'
      subjectInput.dispatchEvent(new Event('input', { bubbles: true }))
      await el.updateComplete

      const rowBadge = el.shadowRoot!.querySelector('.commit-row .modified-badge')
      const previewBadge = el.shadowRoot!.querySelector('.preview-commit .modified-badge')
      const resetBtn = el.shadowRoot!.querySelector('.reword-reset-btn') as HTMLButtonElement
      expect(rowBadge).to.not.be.null
      expect(rowBadge!.textContent).to.include('Modified')
      expect(previewBadge).to.not.be.null
      expect(previewBadge!.textContent).to.include('Modified')
      expect(resetBtn).to.not.be.null

      resetBtn.click()
      await el.updateComplete

      expect(subjectInput.value).to.equal('Original subject')
      expect(bodyInput.value).to.equal('Original body')
      expect(el.shadowRoot!.querySelector('.modified-badge')).to.be.null
      expect(el.shadowRoot!.querySelector('.reword-reset-btn')).to.be.null
    })

    it('shows subject character counter and applies .over-limit when exceeding limit', async () => {
      const el = await createDialog()
      await openAndWait(el)

      const select = el.shadowRoot!.querySelector('.action-select') as HTMLSelectElement
      select.value = 'reword'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const limit = clampCommitSubjectLimit(settingsStore.getState().commitSubjectLimit)
      const subjectInput = el.shadowRoot!.querySelector('.reword-input') as HTMLTextAreaElement
      const counter = el.shadowRoot!.querySelector('.reword-subject-counter')!

      expect(counter.textContent).to.equal(`${subjectInput.value.length}/${limit}`)
      expect(counter.classList.contains('over-limit')).to.be.false

      const longSubject = 'x'.repeat(limit + 5)
      subjectInput.value = longSubject
      subjectInput.dispatchEvent(new Event('input', { bubbles: true }))
      await el.updateComplete

      expect(counter.textContent).to.equal(`${limit + 5}/${limit}`)
      expect(counter.classList.contains('over-limit')).to.be.true
    })

    it('splitCommitMessage and composeCommitMessage round-trip preserving leading body newlines and Shift+Enter is blocked in subject', async () => {
      const single = 'Only subject'
      const splitSingle = splitCommitMessage(single)
      expect(splitSingle).to.deep.equal({ subject: 'Only subject', body: '' })
      expect(composeCommitMessage(splitSingle.subject, splitSingle.body)).to.equal(single)

      const withLeadingBodyNewline = 'Subject line\n\n\nBody after extra blank line\n\nFixes #56'
      const splitMulti = splitCommitMessage(withLeadingBodyNewline)
      expect(splitMulti).to.deep.equal({
        subject: 'Subject line',
        body: '\nBody after extra blank line\n\nFixes #56',
      })
      expect(composeCommitMessage(splitMulti.subject, splitMulti.body)).to.equal(withLeadingBodyNewline)

      const el = await createDialog()
      await openAndWait(el)
      const select = el.shadowRoot!.querySelector('.action-select') as HTMLSelectElement
      select.value = 'reword'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const subjectInput = el.shadowRoot!.querySelector('.reword-input') as HTMLTextAreaElement
      const bodyInput = el.shadowRoot!.querySelector('.reword-body-input') as HTMLTextAreaElement
      subjectInput.focus()

      const shiftEnter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
      subjectInput.dispatchEvent(shiftEnter)
      await el.updateComplete

      expect(shiftEnter.defaultPrevented).to.be.true
      expect(el.shadowRoot!.activeElement).to.equal(bodyInput)
      expect(subjectInput.value).to.not.include('\n')
    })

    it('Ctrl+Enter executes rebase from any focused control inside .form when valid, and is ignored when invalid', async () => {
      const el = await createDialog()
      await openAndWait(el)

      // Invalid state (orphaned squash) should NOT execute on Ctrl+Enter
      const select = el.shadowRoot!.querySelector('.action-select') as HTMLSelectElement
      select.value = 'squash'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, composed: true, cancelable: true }))
      await new Promise(r => setTimeout(r, 50))
      await el.updateComplete
      expect(findCommands('execute_interactive_rebase').length).to.equal(0)

      // Restore valid state and focus reword body input, then press Ctrl+Enter
      select.value = 'reword'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await el.updateComplete

      const bodyInput = el.shadowRoot!.querySelector('.reword-body-input') as HTMLTextAreaElement
      bodyInput.focus()
      const ctrlEnter = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, composed: true, cancelable: true })
      bodyInput.dispatchEvent(ctrlEnter)
      await new Promise(r => setTimeout(r, 100))
      await el.updateComplete

      expect(ctrlEnter.defaultPrevented).to.be.true
      expect(findCommands('execute_interactive_rebase').length).to.equal(1)
    })
  })
})
