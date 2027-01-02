import { expect } from '@open-wc/testing'
import { buildHexRows, decodeBase64Bytes, formatHexOffset, formatSizeDelta } from '../binary-diff.ts'

describe('binary-diff', () => {
  describe('formatSizeDelta', () => {
    it('formats positive byte deltas with a leading plus sign', () => {
      expect(formatSizeDelta(10)).to.equal('+10 B')
      expect(formatSizeDelta(1536)).to.equal('+1.5 KB')
    })

    it('formats negative byte deltas with a leading minus sign', () => {
      expect(formatSizeDelta(-512)).to.equal('-512 B')
      expect(formatSizeDelta(-2048)).to.equal('-2.0 KB')
    })

    it('formats zero delta with plus-minus sign', () => {
      expect(formatSizeDelta(0)).to.equal('±0 B')
    })
  })

  describe('formatHexOffset', () => {
    it('uses a minimum width of 4 hex digits up to 64 KiB', () => {
      expect(formatHexOffset(0, 16)).to.equal('0000')
      expect(formatHexOffset(0x20, 0x10000)).to.equal('0020')
      expect(formatHexOffset(0xabcd, 0x10000)).to.equal('abcd')
    })

    it('expands to 8 hex digits when total size exceeds 64 KiB', () => {
      expect(formatHexOffset(0x10, 0x10001)).to.equal('00000010')
      expect(formatHexOffset(0x1a2b3c, 0x200000)).to.equal('001a2b3c')
    })
  })

  describe('decodeBase64Bytes', () => {
    it('decodes known ASCII base64 input', () => {
      expect(Array.from(decodeBase64Bytes('SGVsbG8='))).to.deep.equal([0x48, 0x65, 0x6c, 0x6c, 0x6f])
    })

    it('decodes raw binary bytes including 0x00 and 0xff', () => {
      expect(Array.from(decodeBase64Bytes('AAH/'))).to.deep.equal([0x00, 0x01, 0xff])
    })

    it('returns an empty Uint8Array for empty input', () => {
      expect(decodeBase64Bytes('').length).to.equal(0)
    })
  })

  describe('buildHexRows', () => {
    it('returns an empty array when both inputs are null or empty', () => {
      expect(buildHexRows(null, null)).to.deep.equal([])
      expect(buildHexRows(new Uint8Array(0), new Uint8Array(0))).to.deep.equal([])
    })

    it('builds unhighlighted rows for identical bytes', () => {
      const bytes = new Uint8Array([0x48, 0x69, 0x21])
      const rows = buildHexRows(bytes, new Uint8Array(bytes))

      expect(rows.length).to.equal(1)
      expect(rows[0].offset).to.equal('0000')
      expect(rows[0].hasDiff).to.equal(false)
      expect(rows[0].oldAscii).to.equal('Hi!')
      expect(rows[0].newAscii).to.equal('Hi!')
      expect(rows[0].oldCells.slice(0, 3).map(c => c.hex)).to.deep.equal(['48', '69', '21'])
      expect(rows[0].oldCells.every(c => !c.changed)).to.equal(true)
      expect(rows[0].newCells.every(c => !c.changed)).to.equal(true)
    })

    it('highlights only diverging byte positions', () => {
      const oldBytes = new Uint8Array([0x01, 0x41, 0x03, 0x42])
      const newBytes = new Uint8Array([0x01, 0x43, 0x03, 0x42])
      const rows = buildHexRows(oldBytes, newBytes)

      expect(rows[0].hasDiff).to.equal(true)
      expect(rows[0].oldCells.map(c => c.changed)).to.deep.equal([false, true, false, false, ...Array(12).fill(false)])
      expect(rows[0].newCells.map(c => c.changed)).to.deep.equal([false, true, false, false, ...Array(12).fill(false)])
      expect(rows[0].oldCells[1].hex).to.equal('41')
      expect(rows[0].newCells[1].hex).to.equal('43')
    })

    it('handles inputs with different lengths and marks extra bytes as changed', () => {
      const oldBytes = new Uint8Array([0xaa, 0xbb])
      const newBytes = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd])
      const rows = buildHexRows(oldBytes, newBytes)

      expect(rows.length).to.equal(1)
      expect(rows[0].hasDiff).to.equal(true)
      expect(rows[0].oldCells.slice(0, 4).map(c => c.hex)).to.deep.equal(['aa', 'bb', null, null])
      expect(rows[0].newCells.slice(0, 4).map(c => c.hex)).to.deep.equal(['aa', 'bb', 'cc', 'dd'])
      expect(rows[0].oldCells.slice(0, 5).map(c => c.changed)).to.deep.equal([false, false, true, true, false])
      expect(rows[0].newCells.slice(0, 5).map(c => c.changed)).to.deep.equal([false, false, true, true, false])
    })

    it('splits exact multiples of 16 bytes cleanly and pads partial trailing rows', () => {
      const exact = new Uint8Array(32).fill(0x41)
      const exactRows = buildHexRows(exact, exact)
      expect(exactRows.length).to.equal(2)
      expect(exactRows.map(r => r.offset)).to.deep.equal(['0000', '0010'])
      expect(exactRows[1].oldCells.every(c => c.hex === '41')).to.equal(true)

      const partial = new Uint8Array(18).fill(0x42)
      const partialRows = buildHexRows(partial, partial)
      expect(partialRows.length).to.equal(2)
      expect(partialRows[1].offset).to.equal('0010')
      expect(partialRows[1].oldCells.filter(c => c.hex !== null).length).to.equal(2)
      expect(partialRows[1].oldCells.filter(c => c.hex === null).length).to.equal(14)
      expect(partialRows[1].oldAscii).to.equal('BB')
    })

    it('renders printable ASCII directly and replaces non-printable bytes with dots', () => {
      const bytes = new Uint8Array([0x00, 0x1f, 0x20, 0x41, 0x7e, 0x7f, 0x80, 0xff])
      const rows = buildHexRows(bytes, bytes)

      expect(rows[0].oldAscii).to.equal('.. A~...')
      expect(rows[0].newAscii).to.equal('.. A~...')
    })

    it('handles null oldBytes (addition) and null newBytes (deletion)', () => {
      const payload = new Uint8Array([0x41, 0x42, 0x43])

      const added = buildHexRows(null, payload)
      expect(added.length).to.equal(1)
      expect(added[0].hasDiff).to.equal(true)
      expect(added[0].oldAscii).to.equal('')
      expect(added[0].newAscii).to.equal('ABC')
      expect(added[0].oldCells.every(c => c.hex === null)).to.equal(true)
      expect(added[0].newCells.slice(0, 4).map(c => c.changed)).to.deep.equal([true, true, true, false])

      const deleted = buildHexRows(payload, null)
      expect(deleted.length).to.equal(1)
      expect(deleted[0].hasDiff).to.equal(true)
      expect(deleted[0].oldAscii).to.equal('ABC')
      expect(deleted[0].newAscii).to.equal('')
      expect(deleted[0].newCells.every(c => c.hex === null)).to.equal(true)
      expect(deleted[0].oldCells.slice(0, 4).map(c => c.changed)).to.deep.equal([true, true, true, false])
    })

    it('disables cell highlighting when compareSides is false', () => {
      const oldBytes = new Uint8Array([0x01, 0x02, 0x03])
      const newBytes = new Uint8Array([0xaa, 0xbb])
      const rows = buildHexRows(oldBytes, newBytes, 16, false)

      expect(rows.length).to.equal(1)
      expect(rows[0].hasDiff).to.equal(false)
      expect(rows[0].oldCells.every(c => !c.changed)).to.equal(true)
      expect(rows[0].newCells.every(c => !c.changed)).to.equal(true)

      const singleSide = buildHexRows(null, newBytes, 16, false)
      expect(singleSide[0].hasDiff).to.equal(false)
      expect(singleSide[0].oldCells.every(c => !c.changed)).to.equal(true)
      expect(singleSide[0].newCells.every(c => !c.changed)).to.equal(true)
    })
  })
})
