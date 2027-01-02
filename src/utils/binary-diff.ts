import { formatFileSize } from './format.ts'

export interface HexCell {
  hex: string | null
  changed: boolean
}

export interface HexDiffRow {
  offset: string
  oldCells: HexCell[]
  newCells: HexCell[]
  oldAscii: string
  newAscii: string
  hasDiff: boolean
}

function toAsciiChar(byte: number): string {
  return byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.'
}

function toHexByte(byte: number): string {
  return byte.toString(16).padStart(2, '0')
}

/**
 * Decode a base64 string into raw bytes.
 */
export function decodeBase64Bytes(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

/**
 * Format a byte-size delta using the repository's locale-aware size formatter.
 */
export function formatSizeDelta(delta: number): string {
  if (delta === 0) return `±${formatFileSize(0)}`
  const sign = delta > 0 ? '+' : '-'
  return `${sign}${formatFileSize(Math.abs(delta))}`
}

/**
 * Format a hexadecimal row offset with a consistent minimum width of 4 or 8 digits.
 */
export function formatHexOffset(offset: number, totalBytes: number): string {
  const width = totalBytes > 0x10000 ? 8 : 4
  return offset.toString(16).padStart(width, '0')
}

/**
 * Build side-by-side hex and ASCII diff rows for optional old/new byte slices.
 * When `compareSides` is false (e.g. one side is unavailable), cells are not highlighted.
 */
export function buildHexRows(oldBytes: Uint8Array | null, newBytes: Uint8Array | null, bytesPerRow = 16, compareSides = true): HexDiffRow[] {
  const oldLen = oldBytes?.length ?? 0
  const newLen = newBytes?.length ?? 0
  const maxLen = Math.max(oldLen, newLen)
  if (maxLen === 0) return []

  const rowWidth = bytesPerRow > 0 ? bytesPerRow : 16
  const rows: HexDiffRow[] = []

  for (let rowStart = 0; rowStart < maxLen; rowStart += rowWidth) {
    const oldCells: HexCell[] = []
    const newCells: HexCell[] = []
    let oldAscii = ''
    let newAscii = ''
    let hasDiff = false

    for (let i = 0; i < rowWidth; i++) {
      const idx = rowStart + i
      const oldByte = oldBytes && idx < oldLen ? oldBytes[idx] : null
      const newByte = newBytes && idx < newLen ? newBytes[idx] : null
      const changed = compareSides && oldByte !== newByte

      if (changed) hasDiff = true

      oldCells.push({
        hex: oldByte !== null ? toHexByte(oldByte) : null,
        changed,
      })
      newCells.push({
        hex: newByte !== null ? toHexByte(newByte) : null,
        changed,
      })

      if (oldByte !== null) oldAscii += toAsciiChar(oldByte)
      if (newByte !== null) newAscii += toAsciiChar(newByte)
    }

    rows.push({
      offset: formatHexOffset(rowStart, maxLen),
      oldCells,
      newCells,
      oldAscii,
      newAscii,
      hasDiff,
    })
  }

  return rows
}
