// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect, fixture, html } from '@open-wc/testing'
import type { BinaryDiffInfo, BinaryHexPreview } from '../../../types/git.types.ts'
import type { GnBinaryDiff } from '../gn-binary-diff.ts'
// Import the actual component — registers <gn-binary-diff> custom element
import '../gn-binary-diff.ts'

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
const FILE_PATH = 'assets/data.bin'
const OLD_OID = '1111111222222233333334444444555555566666'
const NEW_OID = 'aaaaaaaabbbbbbbbccccccccddddddddeeeeeeee'

function encodeBase64(bytes: number[]): string {
  return btoa(String.fromCharCode(...bytes))
}

function makeBinaryInfo(overrides: Partial<BinaryDiffInfo> = {}): BinaryDiffInfo {
  return {
    path: FILE_PATH,
    oldMeta: {
      size: 1024,
      oid: OLD_OID,
      detectedType: 'application/octet-stream',
      lfsPointer: null,
    },
    newMeta: {
      size: 1536,
      oid: NEW_OID,
      detectedType: 'application/zip',
      lfsPointer: null,
    },
    sizeDelta: 512,
    ...overrides,
  }
}

function makeHexPreview(overrides: Partial<BinaryHexPreview> = {}): BinaryHexPreview {
  return {
    path: FILE_PATH,
    maxBytes: 4096,
    oldSlice: {
      dataBase64: encodeBase64([0x48, 0x65, 0x6c, 0x6c, 0x6f]),
      totalSize: 5,
      shownBytes: 5,
      truncated: false,
      unavailableReason: null,
    },
    newSlice: {
      dataBase64: encodeBase64([0x48, 0x65, 0x78, 0x6c, 0x6f]),
      totalSize: 5,
      shownBytes: 5,
      truncated: false,
      unavailableReason: null,
    },
    ...overrides,
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────
function clearHistory(): void {
  invokeHistory.length = 0
}

function findCommands(name: string): Array<{ command: string; args?: unknown }> {
  return invokeHistory.filter(h => h.command === name)
}

function setupDefaultMocks(info: BinaryDiffInfo = makeBinaryInfo(), hexPreview: BinaryHexPreview = makeHexPreview()): void {
  mockInvoke = async (command: string) => {
    switch (command) {
      case 'get_binary_diff_info':
        return info
      case 'get_binary_hex_preview':
        return hexPreview
      default:
        return null
    }
  }
}

async function flush(el: GnBinaryDiff): Promise<void> {
  await el.updateComplete
  await new Promise(r => setTimeout(r, 30))
  await el.updateComplete
}

async function renderBinaryDiff(
  props: Partial<{
    repositoryPath: string
    filePath: string
    oldFilePath: string | null
    status: string
    staged: boolean
    commitOid: string
    hasDiffTool: boolean
    launchingDiffTool: boolean
  }> = {},
): Promise<GnBinaryDiff> {
  const el = await fixture<GnBinaryDiff>(
    html`<gn-binary-diff
      .repositoryPath=${props.repositoryPath ?? REPO_PATH}
      .filePath=${props.filePath ?? FILE_PATH}
      .oldFilePath=${props.oldFilePath ?? null}
      .status=${props.status ?? 'modified'}
      .staged=${props.staged ?? false}
      .commitOid=${props.commitOid}
      .hasDiffTool=${props.hasDiffTool ?? false}
      .launchingDiffTool=${props.launchingDiffTool ?? false}
    ></gn-binary-diff>`,
  )
  await flush(el)
  return el
}

async function clickInspectHex(el: GnBinaryDiff): Promise<void> {
  const btn = Array.from(el.shadowRoot!.querySelectorAll('button.action-btn')).find(b => b.textContent?.trim() === 'Inspect in Hex')
  expect(btn, 'Inspect in Hex button should exist').to.not.be.undefined
  ;(btn as HTMLButtonElement).click()
  await flush(el)
}

// ── Tests ──────────────────────────────────────────────────────────────────
describe('gn-binary-diff', () => {
  beforeEach(() => {
    clearHistory()
    setupDefaultMocks()
  })

  describe('metadata card', () => {
    it('renders detected type, before/after sizes with delta, and OIDs', async () => {
      const el = await renderBinaryDiff()

      const metaValues = Array.from(el.shadowRoot!.querySelectorAll('.meta-item .meta-value'))
      expect(metaValues.length).to.equal(3)

      expect(metaValues[0].textContent).to.include('application/octet-stream')
      expect(metaValues[0].textContent).to.include('application/zip')

      expect(metaValues[1].textContent).to.include('1.0 KB')
      expect(metaValues[1].textContent).to.include('1.5 KB')
      const deltaBadge = metaValues[1].querySelector('.delta-badge')
      expect(deltaBadge).to.not.be.null
      expect(deltaBadge!.classList.contains('positive')).to.equal(true)
      expect(deltaBadge!.textContent?.trim()).to.equal('+512 B')

      expect(metaValues[2].textContent).to.include(OLD_OID.slice(0, 7))
      expect(metaValues[2].textContent).to.include(NEW_OID.slice(0, 7))
    })

    it('renders an em dash when an OID is null', async () => {
      setupDefaultMocks(
        makeBinaryInfo({
          oldMeta: {
            size: 100,
            oid: null,
            detectedType: 'application/octet-stream',
            lfsPointer: null,
          },
          newMeta: {
            size: 80,
            oid: null,
            detectedType: 'application/octet-stream',
            lfsPointer: null,
          },
          sizeDelta: -20,
        }),
      )

      const el = await renderBinaryDiff()
      const metaValues = Array.from(el.shadowRoot!.querySelectorAll('.meta-item .meta-value'))
      expect(metaValues[2].textContent?.replace(/\s+/g, ' ').trim()).to.equal('— → —')

      const deltaBadge = metaValues[1].querySelector('.delta-badge')
      expect(deltaBadge!.classList.contains('negative')).to.equal(true)
      expect(deltaBadge!.textContent?.trim()).to.equal('-20 B')
    })

    it('does not invoke get_binary_hex_preview on initial mount', async () => {
      await renderBinaryDiff()

      expect(findCommands('get_binary_diff_info').length).to.equal(1)
      expect(findCommands('get_binary_hex_preview').length).to.equal(0)
    })

    it('displays the Git LFS banner when lfsPointer is present', async () => {
      const lfsOid = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
      setupDefaultMocks(
        makeBinaryInfo({
          newMeta: {
            size: 132,
            oid: NEW_OID,
            detectedType: 'application/octet-stream',
            lfsPointer: { oid: lfsOid, size: 10485760 },
          },
        }),
      )

      const el = await renderBinaryDiff()
      const banner = el.shadowRoot!.querySelector('.lfs-banner')
      expect(banner).to.not.be.null
      expect(banner!.textContent).to.include('Git LFS pointer detected')
      expect(banner!.textContent).to.include('10.0 MB')
      expect(banner!.textContent).to.include('0123456789ab')
    })
  })

  describe('external diff tool action', () => {
    it('dispatches open-diff-tool event when hasDiffTool is true', async () => {
      const el = await renderBinaryDiff({ hasDiffTool: true })

      let dispatched = false
      el.addEventListener('open-diff-tool', () => {
        dispatched = true
      })

      const btn = Array.from(el.shadowRoot!.querySelectorAll('button.action-btn')).find(b => b.textContent?.trim() === 'Open in external diff tool')
      expect(btn).to.not.be.undefined
      ;(btn as HTMLButtonElement).click()

      expect(dispatched).to.equal(true)
      expect(el.shadowRoot!.querySelector('.difftool-hint')).to.be.null
    })

    it('shows a subtle hint instead of the button when hasDiffTool is false', async () => {
      const el = await renderBinaryDiff({ hasDiffTool: false })

      const btn = Array.from(el.shadowRoot!.querySelectorAll('button.action-btn')).find(b => b.textContent?.trim() === 'Open in external diff tool')
      expect(btn).to.be.undefined

      const hint = el.shadowRoot!.querySelector('.difftool-hint')
      expect(hint).to.not.be.null
      expect(hint!.textContent).to.include('git config diff.tool')
    })
  })

  describe('hex inspection', () => {
    it('invokes get_binary_hex_preview on click and highlights differing bytes', async () => {
      const el = await renderBinaryDiff()
      await clickInspectHex(el)

      expect(findCommands('get_binary_hex_preview').length).to.equal(1)

      const changedOld = el.shadowRoot!.querySelectorAll('.hex-byte.old.changed')
      const changedNew = el.shadowRoot!.querySelectorAll('.hex-byte.new.changed')
      expect(changedOld.length).to.equal(1)
      expect(changedNew.length).to.equal(1)
      expect(changedOld[0].textContent?.trim()).to.equal('6c')
      expect(changedNew[0].textContent?.trim()).to.equal('78')
      expect(el.shadowRoot!.querySelectorAll('.hex-row.row-diff').length).to.equal(1)
    })

    it('displays a truncation notice when a slice is truncated', async () => {
      setupDefaultMocks(
        makeBinaryInfo(),
        makeHexPreview({
          oldSlice: {
            dataBase64: encodeBase64([0x41, 0x42]),
            totalSize: 8192,
            shownBytes: 4096,
            truncated: true,
            unavailableReason: null,
          },
          newSlice: {
            dataBase64: encodeBase64([0x41, 0x42]),
            totalSize: 4096,
            shownBytes: 4096,
            truncated: false,
            unavailableReason: null,
          },
        }),
      )

      const el = await renderBinaryDiff()
      await clickInspectHex(el)

      const infoNotice = el.shadowRoot!.querySelector('.hex-notice.info')
      expect(infoNotice).to.not.be.null
      expect(infoNotice!.textContent).to.include('truncated')
      expect(infoNotice!.textContent).to.include('4.0 KB')
      expect(infoNotice!.textContent).to.include('8.0 KB')
    })

    it('handles too_large unavailable side without highlighting bytes on the other side', async () => {
      setupDefaultMocks(
        makeBinaryInfo(),
        makeHexPreview({
          oldSlice: {
            dataBase64: null,
            totalSize: 20 * 1024 * 1024,
            shownBytes: 0,
            truncated: false,
            unavailableReason: 'too_large',
          },
          newSlice: {
            dataBase64: encodeBase64([0xde, 0xad, 0xbe, 0xef]),
            totalSize: 4,
            shownBytes: 4,
            truncated: false,
            unavailableReason: null,
          },
        }),
      )

      const el = await renderBinaryDiff()
      await clickInspectHex(el)

      const warnings = Array.from(el.shadowRoot!.querySelectorAll('.hex-notice.warning')).map(n => n.textContent ?? '')
      expect(warnings.some(text => text.includes('exceeds the size limit'))).to.equal(true)
      expect(warnings.some(text => text.includes('highlighting is disabled'))).to.equal(true)
      expect(el.shadowRoot!.querySelectorAll('.hex-byte.changed').length).to.equal(0)
      expect(el.shadowRoot!.querySelectorAll('.hex-row').length).to.equal(1)
    })

    it('handles lfs_pointer unavailableReason in hex preview notices', async () => {
      setupDefaultMocks(
        makeBinaryInfo(),
        makeHexPreview({
          oldSlice: {
            dataBase64: null,
            totalSize: 132,
            shownBytes: 0,
            truncated: false,
            unavailableReason: 'lfs_pointer',
          },
          newSlice: {
            dataBase64: null,
            totalSize: 132,
            shownBytes: 0,
            truncated: false,
            unavailableReason: 'lfs_pointer',
          },
        }),
      )

      const el = await renderBinaryDiff()
      await clickInspectHex(el)

      const warnings = Array.from(el.shadowRoot!.querySelectorAll('.hex-notice.warning')).map(n => n.textContent ?? '')
      expect(warnings.some(text => text.includes('Git LFS pointer'))).to.equal(true)
      expect(el.shadowRoot!.querySelector('.hex-empty')?.textContent).to.include('No byte preview available')
    })
  })

  describe('error handling', () => {
    it('renders an error message without throwing when metadata command fails', async () => {
      mockInvoke = async (command: string) => {
        if (command === 'get_binary_diff_info') {
          throw new Error('Failed to inspect binary')
        }
        return null
      }

      const el = await renderBinaryDiff()
      const errorEl = el.shadowRoot!.querySelector('.status-message.error')
      expect(errorEl).to.not.be.null
      expect(errorEl!.textContent).to.include('Failed to inspect binary')
    })

    it('handles null responses gracefully for metadata and hex preview', async () => {
      mockInvoke = async () => null

      const el = await renderBinaryDiff()
      const metaError = el.shadowRoot!.querySelector('.status-message.error')
      expect(metaError).to.not.be.null
      expect(metaError!.textContent).to.include('Binary metadata unavailable')

      await clickInspectHex(el)
      const hexError = el.shadowRoot!.querySelector('.hex-panel .status-message.error')
      expect(hexError).to.not.be.null
      expect(hexError!.textContent).to.include('Failed to load hex preview')
    })

    it('renders an error message without throwing when hex preview command fails', async () => {
      mockInvoke = async (command: string) => {
        if (command === 'get_binary_diff_info') return makeBinaryInfo()
        if (command === 'get_binary_hex_preview') {
          throw new Error('Hex preview failed')
        }
        return null
      }

      const el = await renderBinaryDiff()
      await clickInspectHex(el)

      const hexError = el.shadowRoot!.querySelector('.hex-panel .status-message.error')
      expect(hexError).to.not.be.null
      expect(hexError!.textContent).to.include('Hex preview failed')
    })
  })
})
