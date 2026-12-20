import { expect, fixture, html } from '@open-wc/testing'

type MockInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>

let cbId = 0
let mockInvoke: MockInvoke = () => Promise.resolve(null)
const invokeCalls: Array<{ command: string; args?: Record<string, unknown> }> = []

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: Record<string, unknown>) => {
    invokeCalls.push({ command, args })
    return mockInvoke(command, args)
  },
  transformCallback: () => cbId++,
}

import type { GnRebaseConfirmDialog } from '../gn-rebase-confirm-dialog.ts'
import '../gn-rebase-confirm-dialog.ts'
import type { GnModal } from '../gn-modal.ts'

const REPO_PATH = '/test/repo'

async function flushUi(el: GnRebaseConfirmDialog): Promise<void> {
  await Promise.resolve()
  await el.updateComplete
  await new Promise((r) => setTimeout(r, 0))
  await el.updateComplete
}

describe('gn-rebase-confirm-dialog', () => {
  beforeEach(() => {
    invokeCalls.length = 0
    mockInvoke = () => Promise.resolve(null)
  })

  it('shows loading state while preview is pending and resolves true on confirm', async () => {
    let resolveCommits!: (value: unknown) => void
    mockInvoke = (command) => {
      if (command === 'get_rebase_commits') {
        return new Promise((resolve) => {
          resolveCommits = resolve
        })
      }
      if (command === 'preview_rebase') {
        return Promise.resolve({
          totalCommits: 0,
          cleanCommits: 0,
          conflictingCommits: 0,
          conflicts: [],
        })
      }
      return Promise.resolve(null)
    }

    const el = await fixture<GnRebaseConfirmDialog>(html`<gn-rebase-confirm-dialog></gn-rebase-confirm-dialog>`)
    const promise = el.open({ repoPath: REPO_PATH, baseRef: 'feature/a', onto: 'main' })
    await el.updateComplete

    expect(el.shadowRoot!.textContent).to.contain('Loading rebase preview...')

    resolveCommits({ commits: [], mergeCount: 0 })
    await flushUi(el)

    expect(el.shadowRoot!.textContent).to.contain('No commits to replay onto the target branch.')

    const confirmBtn = el.shadowRoot!.querySelector('button.btn-primary') as HTMLButtonElement
    confirmBtn.click()

    expect(await promise).to.be.true
  })

  it('shows error notice when preview fails while keeping cancel/confirm available', async () => {
    mockInvoke = (command) => {
      if (command === 'get_rebase_commits') {
        return Promise.reject(new Error('git failed'))
      }
      if (command === 'preview_rebase') {
        return Promise.reject(new Error('preview failed'))
      }
      return Promise.resolve(null)
    }

    const el = await fixture<GnRebaseConfirmDialog>(html`<gn-rebase-confirm-dialog></gn-rebase-confirm-dialog>`)
    const promise = el.open({ repoPath: REPO_PATH, baseRef: 'feature/a', onto: 'main' })
    await flushUi(el)

    const text = el.shadowRoot!.textContent ?? ''
    expect(text).to.contain('Could not load rebase preview.')
    expect(text).to.contain('git failed')

    const cancelBtn = el.shadowRoot!.querySelector('button.btn-secondary') as HTMLButtonElement
    cancelBtn.click()

    expect(await promise).to.be.false
  })

  it('resolves false on Escape (modal close event)', async () => {
    mockInvoke = (command) => {
      if (command === 'get_rebase_commits') {
        return Promise.resolve({ commits: [], mergeCount: 0 })
      }
      if (command === 'preview_rebase') {
        return Promise.resolve({ totalCommits: 0, cleanCommits: 0, conflictingCommits: 0, conflicts: [] })
      }
      return Promise.resolve(null)
    }

    const el = await fixture<GnRebaseConfirmDialog>(html`<gn-rebase-confirm-dialog></gn-rebase-confirm-dialog>`)
    const promise = el.open({ repoPath: REPO_PATH, baseRef: 'feature/a', onto: 'main' })
    await flushUi(el)

    const modal = el.shadowRoot!.querySelector('gn-modal') as GnModal
    modal.dispatchEvent(new CustomEvent('close', { bubbles: false, composed: false }))

    expect(await promise).to.be.false
  })

  it('shows checkout notice and skips preview calls when requiresCheckout is true', async () => {
    const el = await fixture<GnRebaseConfirmDialog>(html`<gn-rebase-confirm-dialog></gn-rebase-confirm-dialog>`)
    const promise = el.open({
      repoPath: REPO_PATH,
      baseRef: 'feature/target',
      onto: 'feature/source',
      requiresCheckout: true,
    })
    await flushUi(el)

    const text = el.shadowRoot!.textContent ?? ''
    expect(text).to.contain('"feature/target" will be checked out before rebasing')
    expect(invokeCalls).to.have.length(0)

    el.close()
    expect(await promise).to.be.false
  })

  it('starts commits collapsed, expands files on click, shows conflict banner, and switches to unique files tab', async () => {
    mockInvoke = (command, args) => {
      if (command === 'get_rebase_commits') {
        return Promise.resolve({
          commits: [
            { oid: 'aaa1111', shortId: 'aaa1111', summary: 'First commit', body: '', action: 'pick' },
            { oid: 'bbb2222', shortId: 'bbb2222', summary: 'Second commit', body: '', action: 'pick' },
          ],
          mergeCount: 1,
        })
      }
      if (command === 'preview_rebase') {
        return Promise.resolve({
          totalCommits: 2,
          cleanCommits: 1,
          conflictingCommits: 1,
          conflicts: [{ commitSummary: 'First commit', filePath: 'src/shared.ts' }],
        })
      }
      if (command === 'get_commit_files') {
        if (args?.commitOid === 'aaa1111') {
          return Promise.resolve([
            { path: 'src/shared.ts', oldPath: null, status: 'modified', additions: 10, deletions: 2 },
          ])
        }
        return Promise.resolve([
          { path: 'src/shared.ts', oldPath: null, status: 'modified', additions: 3, deletions: 1 },
          { path: 'src/new.ts', oldPath: null, status: 'new', additions: 5, deletions: 0 },
        ])
      }
      return Promise.resolve(null)
    }

    const el = await fixture<GnRebaseConfirmDialog>(html`<gn-rebase-confirm-dialog></gn-rebase-confirm-dialog>`)
    const promise = el.open({ repoPath: REPO_PATH, baseRef: 'feature/a', onto: 'main' })
    await flushUi(el)

    const root = el.shadowRoot!
    expect(root.textContent).to.contain('Predicted conflicts in 1 commit')
    expect(root.textContent).to.contain('src/shared.ts')
    expect(root.textContent).to.contain('1 merge commit')

    // All commits start collapsed.
    const commitHeaders = root.querySelectorAll('button.commit-header')
    expect(commitHeaders).to.have.length(2)
    expect(commitHeaders[0].getAttribute('aria-expanded')).to.equal('false')
    expect(root.querySelectorAll('.commit-files')).to.have.length(0)

    // Expand first commit.
    ;(commitHeaders[0] as HTMLButtonElement).click()
    await el.updateComplete

    expect(commitHeaders[0].getAttribute('aria-expanded')).to.equal('true')
    const expandedFiles = root.querySelector('.commit-files')!
    expect(expandedFiles.textContent).to.contain('src/shared.ts')
    expect(expandedFiles.textContent).to.contain('+10')
    expect(expandedFiles.textContent).to.contain('-2')

    // Switch to "Files changed" tab.
    const tabs = root.querySelectorAll('button[role="tab"]')
    expect(tabs).to.have.length(2)
    ;(tabs[1] as HTMLButtonElement).click()
    await el.updateComplete

    const summaryBar = root.querySelector('.files-summary-bar')!
    expect(summaryBar.textContent).to.contain('2 unique files changed')
    expect(summaryBar.textContent).to.contain('+18')
    expect(summaryBar.textContent).to.contain('-3')

    const uniqueRows = root.querySelectorAll('.panel-list > .file-row')
    expect(uniqueRows).to.have.length(2)

    el.close()
    expect(await promise).to.be.false
  })

  it('discards stale preview responses when reopened rapidly', async () => {
    const resolvers = new Map<string, (value: unknown) => void>()

    mockInvoke = (command, args) => {
      if (command === 'get_rebase_commits') {
        const onto = String(args?.onto ?? '')
        return new Promise((resolve) => {
          resolvers.set(onto, resolve)
        })
      }
      if (command === 'preview_rebase') {
        return Promise.resolve({ totalCommits: 1, cleanCommits: 1, conflictingCommits: 0, conflicts: [] })
      }
      if (command === 'get_commit_files') {
        return Promise.resolve([])
      }
      return Promise.resolve(null)
    }

    const el = await fixture<GnRebaseConfirmDialog>(html`<gn-rebase-confirm-dialog></gn-rebase-confirm-dialog>`)
    const firstPromise = el.open({ repoPath: REPO_PATH, baseRef: 'feature/a', onto: 'old-onto' })
    const secondPromise = el.open({ repoPath: REPO_PATH, baseRef: 'feature/a', onto: 'new-onto' })

    // Reopening resolves the previous pending promise as false.
    expect(await firstPromise).to.be.false

    // Resolve the second (current) request first.
    resolvers.get('new-onto')!({
      commits: [{ oid: '2222222', shortId: '2222222', summary: 'Fresh commit', body: '', action: 'pick' }],
      mergeCount: 0,
    })
    await flushUi(el)
    expect(el.shadowRoot!.textContent).to.contain('Fresh commit')

    // Now let the stale first request resolve — UI must keep the fresh commit.
    resolvers.get('old-onto')!({
      commits: [{ oid: '1111111', shortId: '1111111', summary: 'Stale commit', body: '', action: 'pick' }],
      mergeCount: 0,
    })
    await flushUi(el)

    expect(el.shadowRoot!.textContent).to.contain('Fresh commit')
    expect(el.shadowRoot!.textContent).to.not.contain('Stale commit')

    el.close()
    expect(await secondPromise).to.be.false
  })
})
