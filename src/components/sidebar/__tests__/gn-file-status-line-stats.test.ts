// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html } from '@open-wc/testing'
import '../gn-file-status.ts'
import type { StatusEntry } from '../../../types/git.types.ts'
import type { GnFileStatus } from '../gn-file-status.ts'

// ── Tauri mock (must be set before any imports) ────────────────────────────
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
let mockInvoke: MockInvoke = () => Promise.resolve(null)

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => mockInvoke(command, args),
  transformCallback: () => cbId++,
}

const REPO_PATH = '/test/repo'

function entry(path: string, overrides: Partial<StatusEntry> = {}): StatusEntry {
  return {
    path,
    status: 'modified',
    isStaged: false,
    isConflicted: false,
    ...overrides,
  }
}

async function renderWith(entries: StatusEntry[]): Promise<GnFileStatus> {
  mockInvoke = async (command: string) => {
    if (command === 'get_status') return entries
    return null
  }

  const el = await fixture<GnFileStatus>(html` <gn-file-status .repositoryPath=${REPO_PATH}></gn-file-status> `)
  await new Promise(r => setTimeout(r, 50))
  await el.updateComplete
  return el
}

async function clickViewToggle(el: GnFileStatus): Promise<void> {
  const toggle = el.shadowRoot!.querySelector('.view-toggle')!
  toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await el.updateComplete
}

function fileRows(el: GnFileStatus): HTMLElement[] {
  return Array.from(el.shadowRoot!.querySelectorAll<HTMLElement>('.file-item'))
}

function rowByPath(el: GnFileStatus, path: string): HTMLElement {
  const row = fileRows(el).find(item => item.getAttribute('title')?.startsWith(path))
  expect(row, `file row for "${path}" should be rendered`).to.not.be.undefined
  return row!
}

describe('gn-file-status line stats', () => {
  it('displays +N and -M in both flat and tree view modes', async () => {
    const el = await renderWith([entry('src/components/app.ts', { additions: 12, deletions: 4 })])

    const flatRow = rowByPath(el, 'src/components/app.ts')
    expect(flatRow.querySelector('.file-stats .additions')?.textContent?.trim()).to.equal('+12')
    expect(flatRow.querySelector('.file-stats .deletions')?.textContent?.trim()).to.equal('-4')

    await clickViewToggle(el)

    const treeRow = rowByPath(el, 'src/components/app.ts')
    expect(treeRow.classList.contains('tree-file-item')).to.equal(true)
    expect(treeRow.querySelector('.file-stats .additions')?.textContent?.trim()).to.equal('+12')
    expect(treeRow.querySelector('.file-stats .deletions')?.textContent?.trim()).to.equal('-4')
  })

  it('omits zero counters and hides .file-stats when both are 0 or undefined', async () => {
    const el = await renderWith([
      entry('src/added.ts', { status: 'untracked', additions: 40, deletions: 0 }),
      entry('src/removed.ts', { status: 'deleted', additions: 0, deletions: 12 }),
      entry('assets/logo.png', { status: 'modified', additions: 0, deletions: 0 }),
      entry('src/conflict.ts', { status: 'conflicted', isConflicted: true }),
    ])

    const addedRow = rowByPath(el, 'src/added.ts')
    expect(addedRow.querySelector('.file-stats .additions')?.textContent?.trim()).to.equal('+40')
    expect(addedRow.querySelector('.file-stats .deletions')).to.equal(null)

    const removedRow = rowByPath(el, 'src/removed.ts')
    expect(removedRow.querySelector('.file-stats .additions')).to.equal(null)
    expect(removedRow.querySelector('.file-stats .deletions')?.textContent?.trim()).to.equal('-12')

    const binaryRow = rowByPath(el, 'assets/logo.png')
    expect(binaryRow.querySelector('.file-stats')).to.equal(null)

    const conflictRow = rowByPath(el, 'src/conflict.ts')
    expect(conflictRow.querySelector('.file-stats')).to.equal(null)
  })

  it('shows independent stats for staged and unstaged entries of a partially staged file', async () => {
    const el = await renderWith([
      entry('src/partial.ts', { isStaged: true, additions: 10, deletions: 2 }),
      entry('src/partial.ts', { isStaged: false, additions: 3, deletions: 7 }),
    ])

    const rows = fileRows(el).filter(item => item.getAttribute('title')?.startsWith('src/partial.ts'))
    expect(rows).to.have.lengthOf(2)

    const stagedRow = rows.find(item => item.querySelector('button[title="Unstage"]') !== null)
    const unstagedRow = rows.find(item => item.querySelector('button[title="Stage"]') !== null)
    expect(stagedRow, 'staged row should exist').to.not.be.undefined
    expect(unstagedRow, 'unstaged row should exist').to.not.be.undefined

    expect(stagedRow!.querySelector('.file-stats .additions')?.textContent?.trim()).to.equal('+10')
    expect(stagedRow!.querySelector('.file-stats .deletions')?.textContent?.trim()).to.equal('-2')
    expect(unstagedRow!.querySelector('.file-stats .additions')?.textContent?.trim()).to.equal('+3')
    expect(unstagedRow!.querySelector('.file-stats .deletions')?.textContent?.trim()).to.equal('-7')
  })

  it('updates rendered stats when refresh() returns new additions/deletions for the same entry', async () => {
    let currentEntries: StatusEntry[] = [entry('src/delta.ts', { additions: 5, deletions: 1 })]

    mockInvoke = async (command: string) => {
      if (command === 'get_status') return currentEntries
      return null
    }

    const el = await fixture<GnFileStatus>(html` <gn-file-status .repositoryPath=${REPO_PATH}></gn-file-status> `)
    await new Promise(r => setTimeout(r, 50))
    await el.updateComplete

    let row = rowByPath(el, 'src/delta.ts')
    expect(row.querySelector('.file-stats .additions')?.textContent?.trim()).to.equal('+5')
    expect(row.querySelector('.file-stats .deletions')?.textContent?.trim()).to.equal('-1')

    currentEntries = [entry('src/delta.ts', { additions: 18, deletions: 6 })]
    el.refresh()
    await new Promise(r => setTimeout(r, 50))
    await el.updateComplete

    row = rowByPath(el, 'src/delta.ts')
    expect(row.querySelector('.file-stats .additions')?.textContent?.trim()).to.equal('+18')
    expect(row.querySelector('.file-stats .deletions')?.textContent?.trim()).to.equal('-6')
  })

  it('positions .file-stats immediately before .file-actions in flat and tree modes', async () => {
    const el = await renderWith([
      entry('src/staged.ts', { isStaged: true, additions: 8, deletions: 3 }),
      entry('src/nested/unstaged.ts', { isStaged: false, additions: 2, deletions: 1 }),
    ])

    for (const row of fileRows(el)) {
      const stats = row.querySelector('.file-stats')
      const actions = row.querySelector('.file-actions')
      expect(stats, 'flat row should render .file-stats').to.not.equal(null)
      expect(actions, 'flat row should render .file-actions').to.not.equal(null)
      expect(stats!.nextElementSibling).to.equal(actions)
    }

    await clickViewToggle(el)

    const treeRows = fileRows(el)
    expect(treeRows).to.have.lengthOf(2)
    for (const row of treeRows) {
      expect(row.classList.contains('tree-file-item')).to.equal(true)
      const stats = row.querySelector('.file-stats')
      const actions = row.querySelector('.file-actions')
      expect(stats, 'tree row should render .file-stats').to.not.equal(null)
      expect(actions, 'tree row should render .file-actions').to.not.equal(null)
      expect(stats!.nextElementSibling).to.equal(actions)
    }
  })

  it('does not render .file-stats inside .section-header or .folder-item', async () => {
    const el = await renderWith([
      entry('src/components/a.ts', { isStaged: true, additions: 15, deletions: 4 }),
      entry('src/utils/b.ts', { isStaged: false, additions: 9, deletions: 2 }),
    ])

    const flatHeaders = Array.from(el.shadowRoot!.querySelectorAll('.section-header'))
    expect(flatHeaders.length).to.be.greaterThan(0)
    for (const header of flatHeaders) {
      expect(header.querySelector('.file-stats')).to.equal(null)
    }

    await clickViewToggle(el)

    const treeHeaders = Array.from(el.shadowRoot!.querySelectorAll('.section-header'))
    expect(treeHeaders.length).to.be.greaterThan(0)
    for (const header of treeHeaders) {
      expect(header.querySelector('.file-stats')).to.equal(null)
    }

    const folders = Array.from(el.shadowRoot!.querySelectorAll('.folder-item'))
    expect(folders.length).to.be.greaterThan(0)
    for (const folder of folders) {
      expect(folder.querySelector('.file-stats')).to.equal(null)
    }
  })
})
