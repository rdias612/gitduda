// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect } from '@open-wc/testing'
import type { AppShell } from '../app-shell.ts'
import '../app-shell.ts'
import { dialogs } from '../stores/dialog.store.ts'
import { collectUnhandledRejections } from '../test-utils/unhandled-rejections.ts'
import type { Repository } from '../types/git.types.ts'

/**
 * Terminal panel resize handle in app-shell (Etapa 3 of #61).
 *
 * The drag height lives in `gn-terminal-panel-height` in localStorage and is
 * clamped to [120, round(innerHeight * 0.8)]. Headless layout is not trusted
 * here: getBoundingClientRect() may report 0 for the container, in which case
 * the drag starts from the stored/default height (280). So drag assertions are
 * anchored on the captured start height plus relative deltas and the clamp
 * bounds — never on rendered pixel geometry — and every applied size is read
 * back from the container's inline `height: Npx` style, which is deterministic
 * because it is written straight from state.
 *
 * Pointer moves go through requestAnimationFrame coalescing, so after each
 * synthetic mousemove the tests wait two frames (the handler's frame plus one
 * safety frame) and an updateComplete before reading anything.
 */

// ── Tauri mock (must be set before any imports) ────────────────────────────
let cbId = 0
;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: () => Promise.resolve(null),
  transformCallback: () => cbId++,
}

/* eslint-disable @typescript-eslint/no-explicit-any */

const STORAGE_KEY = 'gn-terminal-panel-height'
const DEFAULT_HEIGHT = 280
const MIN_HEIGHT = 120
const MAX_RATIO = 0.8

function mockRepo(): Repository {
  return {
    path: '/repo/one',
    name: 'one',
    isValid: true,
    isBare: false,
    headRef: 'main',
    detachedHeadOid: null,
    state: 'clean',
    isShallow: false,
    isPartialClone: false,
    cloneFilter: null,
  }
}

/** A shell on the welcome screen with the terminal panel flagged open. */
async function mountShellWithTerminalPanel(): Promise<AppShell> {
  const el = document.createElement('gn-app-shell') as AppShell
  ;(el as any).activeRepository = { repository: mockRepo() }
  document.body.appendChild(el)
  await el.updateComplete
  dialogs.open('terminalPanel')
  await el.updateComplete
  return el
}

function resizeHandle(el: AppShell): HTMLElement {
  return el.shadowRoot!.querySelector<HTMLElement>('.terminal-resize-handle')!
}

function terminalContainer(el: AppShell): HTMLElement {
  return el.shadowRoot!.querySelector<HTMLElement>('#terminal-panel-container')!
}

/** Inline `height: Npx` written from state, or null when on the CSS default. */
function inlineHeight(el: AppShell): number | null {
  const style = terminalContainer(el).getAttribute('style')
  if (style === null) return null
  return Number(style.match(/height:\s*(\d+)px/)?.[1])
}

function maxHeight(): number {
  return Math.round(window.innerHeight * MAX_RATIO)
}

function dragTo(el: AppShell, handle: HTMLElement, fromY: number, toY: number): Promise<void> {
  handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientY: fromY }))
  document.dispatchEvent(new MouseEvent('mousemove', { clientY: toY }))
  return settle(el)
}

/** Two frames (the resize handler coalesces into the first one) + a render. */
async function settle(el: AppShell): Promise<void> {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  await el.updateComplete
}

// Which dialogs are open is module state; the stored height is browser state.
// Clear both per test so every mount starts from the default layout.
beforeEach(() => {
  dialogs.reset()
  localStorage.removeItem(STORAGE_KEY)
})

afterEach(() => {
  localStorage.removeItem(STORAGE_KEY)
})

describe('app-shell terminal panel resize', () => {
  it('renders a separator handle above the terminal panel while it is open, and none when closed', async () => {
    const el = await mountShellWithTerminalPanel()
    try {
      const handle = resizeHandle(el)
      expect(handle).to.exist
      expect(handle.getAttribute('role')).to.equal('separator')
      expect(handle.getAttribute('aria-orientation')).to.equal('horizontal')
      expect(handle.getAttribute('aria-controls')).to.equal('terminal-panel-container')
      expect(handle.getAttribute('aria-label')).to.equal('Resize terminal panel')
      expect(handle.getAttribute('title')).to.equal('Drag to resize the terminal panel (double-click to reset)')
      expect(handle.getAttribute('tabindex')).to.equal('0')
      expect(handle.hasAttribute('data-keyboard-nav')).to.be.true
      expect(handle.querySelector('.resizer-grip'), 'the visual grip is present').to.exist

      dialogs.close('terminalPanel')
      await el.updateComplete
      expect(el.shadowRoot!.querySelector('.terminal-resize-handle'), 'the handle is gone with the panel').to.equal(null)
    } finally {
      el.remove()
    }
  })

  it('grows the panel on an upward drag and persists the height on mouseup', async () => {
    const el = await mountShellWithTerminalPanel()
    try {
      const handle = resizeHandle(el)
      const startY = 400

      handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientY: startY }))
      // Headless may render the container at 0, in which case the drag starts
      // from the stored/default height (280) — so anchor on the captured start.
      const startHeight = (el as any).resizeStartHeight as number
      expect(startHeight, 'the drag captured a positive start height').to.be.greaterThan(0)

      document.dispatchEvent(new MouseEvent('mousemove', { clientY: startY - 80 }))
      await settle(el)
      const draggedHeight = (el as any).terminalPanelHeight as number
      expect(draggedHeight).to.equal(Math.max(MIN_HEIGHT, Math.min(Math.round(startHeight + 80), maxHeight())))
      expect(inlineHeight(el)).to.equal(draggedHeight)

      document.dispatchEvent(new MouseEvent('mouseup', { clientY: startY - 80 }))
      await el.updateComplete
      expect(localStorage.getItem(STORAGE_KEY)).to.equal(String(draggedHeight))
    } finally {
      el.remove()
    }
  })

  it('clamps an absurd upward drag to 80% of the viewport height', async () => {
    const el = await mountShellWithTerminalPanel()
    try {
      await dragTo(el, resizeHandle(el), 400, -2000)
      expect(inlineHeight(el)).to.equal(maxHeight())

      document.dispatchEvent(new MouseEvent('mouseup', { clientY: -2000 }))
      await el.updateComplete
      expect(Number(localStorage.getItem(STORAGE_KEY))).to.equal(maxHeight())
    } finally {
      el.remove()
    }
  })

  it('clamps a downward drag to the 120px minimum', async () => {
    const el = await mountShellWithTerminalPanel()
    try {
      await dragTo(el, resizeHandle(el), 0, 2000)
      expect(inlineHeight(el)).to.equal(MIN_HEIGHT)

      document.dispatchEvent(new MouseEvent('mouseup', { clientY: 2000 }))
      await el.updateComplete
      expect(localStorage.getItem(STORAGE_KEY)).to.equal(String(MIN_HEIGHT))
    } finally {
      el.remove()
    }
  })

  it('restores the default height and removes the storage key on dblclick', async () => {
    localStorage.setItem(STORAGE_KEY, '340')
    const el = await mountShellWithTerminalPanel()
    try {
      expect(inlineHeight(el)).to.equal(340)

      resizeHandle(el).dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      await el.updateComplete

      expect(localStorage.getItem(STORAGE_KEY), 'the stored height is cleared').to.equal(null)
      expect(inlineHeight(el), 'the container falls back to the CSS default').to.equal(null)
    } finally {
      el.remove()
    }
  })

  it('steps ±16px with the arrow keys, clamps, and persists every step', async () => {
    const el = await mountShellWithTerminalPanel()
    try {
      const handle = resizeHandle(el)
      const press = (key: string) => handle.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))

      press('ArrowUp')
      await el.updateComplete
      expect(inlineHeight(el)).to.equal(DEFAULT_HEIGHT + 16)
      expect(localStorage.getItem(STORAGE_KEY)).to.equal(String(DEFAULT_HEIGHT + 16))

      press('ArrowDown')
      await el.updateComplete
      expect(inlineHeight(el)).to.equal(DEFAULT_HEIGHT)
      expect(localStorage.getItem(STORAGE_KEY)).to.equal(String(DEFAULT_HEIGHT))

      for (let i = 0; i < 30; i++) press('ArrowDown')
      await el.updateComplete
      expect(inlineHeight(el), 'ArrowDown never goes below the minimum').to.equal(MIN_HEIGHT)

      press('End')
      await el.updateComplete
      expect(inlineHeight(el)).to.equal(maxHeight())

      press('Home')
      await el.updateComplete
      expect(inlineHeight(el)).to.equal(MIN_HEIGHT)
    } finally {
      el.remove()
    }
  })

  it('ignores invalid localStorage values on mount and applies a valid one inline', async () => {
    for (const invalid of ['abc', '-40', '0', 'Infinity']) {
      localStorage.setItem(STORAGE_KEY, invalid)
      const el = await mountShellWithTerminalPanel()
      try {
        expect(inlineHeight(el), `"${invalid}" must keep the CSS default`).to.equal(null)
      } finally {
        el.remove()
      }
    }

    localStorage.setItem(STORAGE_KEY, '340')
    const el = await mountShellWithTerminalPanel()
    try {
      expect(inlineHeight(el)).to.equal(340)
    } finally {
      el.remove()
    }
  })

  it('marks the handle as dragging between mousedown and mouseup', async () => {
    const el = await mountShellWithTerminalPanel()
    try {
      const handle = resizeHandle(el)
      // `resizing` is not reactive: the .dragging class lands on the next
      // render, which the height change from the applied move triggers.
      handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientY: 400 }))
      document.dispatchEvent(new MouseEvent('mousemove', { clientY: 360 }))
      await settle(el)
      expect(resizeHandle(el).classList.contains('dragging'), 'the handle is marked during the drag').to.be.true

      document.dispatchEvent(new MouseEvent('mouseup', { clientY: 360 }))
      await el.updateComplete
      expect(Number(localStorage.getItem(STORAGE_KEY)), 'releasing the drag persists the height').to.not.be.NaN
    } finally {
      el.remove()
    }
  })
})

describe('app-shell terminal panel teardown mid-gesture', () => {
  it('disconnects without an unhandled rejection while a drag is armed', async () => {
    const el = await mountShellWithTerminalPanel()
    resizeHandle(el).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientY: 400 }))
    document.dispatchEvent(new MouseEvent('mousemove', { clientY: 360 }))
    const rejections = await collectUnhandledRejections(() => {
      el.remove()
    })
    expect(rejections, 'teardown mid-drag must not reject').to.deep.equal([])
  })
})
