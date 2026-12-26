// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html, oneEvent } from '@open-wc/testing'
import type { FilterPreset, GnSearchBar, SearchFilter } from '../gn-search-bar.ts'
import '../gn-search-bar.ts'

/**
 * Tests for gn-search-bar unified full-text search and preset restore behavior.
 */

// ── Tauri mock (must be set before any imports) ────────────────────────────
type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
const mockInvoke: MockInvoke = () => Promise.resolve(null)

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => mockInvoke(command, args),
  transformCallback: () => cbId++,
}

// ── Helpers ────────────────────────────────────────────────────────────────
async function createComponent(): Promise<GnSearchBar> {
  const el = await fixture<GnSearchBar>(html`<gn-search-bar></gn-search-bar>`)
  await el.updateComplete
  return el
}

function makePreset(overrides: Partial<SearchFilter> = {}): FilterPreset {
  return {
    id: 'preset-1',
    name: 'p1',
    filter: {
      query: 'refactor',
      author: 'alice',
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      filePath: 'src/',
      branch: 'main',
      ...overrides,
    },
  }
}

// ── Tests ──────────────────────────────────────────────────────────────────
describe('gn-search-bar unified search and preset restore', () => {
  it('renders a unified search input without a semantic toggle button', async () => {
    const el = await createComponent()

    expect(el.shadowRoot!.querySelector('.semantic-btn')).to.be.null
    const input = el.shadowRoot!.querySelector('input[type="text"]') as HTMLInputElement | null
    expect(input).to.not.be.null
    expect(input!.placeholder).to.equal('Search commits...')
  })

  it('emits unified SearchFilter on user input', async () => {
    const el = await createComponent()
    const input = el.shadowRoot!.querySelector('input[type="text"]') as HTMLInputElement

    const listener = oneEvent(el, 'search-change')
    input.value = 'auth fix'
    input.dispatchEvent(new Event('input'))
    const { detail } = await listener

    expect(detail as SearchFilter).to.deep.equal({
      query: 'auth fix',
      author: '',
      dateFrom: '',
      dateTo: '',
      filePath: '',
      branch: '',
    })
  })

  it('restores filter fields from a preset before emitting search-change', async () => {
    const el = await createComponent()

    const listener = oneEvent(el, 'search-change')
    ;(el as unknown as { loadPreset: (p: FilterPreset) => void }).loadPreset(makePreset())
    const { detail } = await listener

    expect(detail as SearchFilter).to.deep.equal({
      query: 'refactor',
      author: 'alice',
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      filePath: 'src/',
      branch: 'main',
    })
  })
})
