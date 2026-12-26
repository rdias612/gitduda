import { expect } from '@open-wc/testing'
import type { DiffHunk, DiffLine } from '../../types/git.types.ts'
import { buildFullFileSegments, computeInlineWhitespaceDiff, findWhitespaceOnlyPairs, isWhitespaceOnlyChange } from '../diff-utils.ts'

describe('diff-utils', () => {
  describe('isWhitespaceOnlyChange', () => {
    it('should return true when only indentation differs', () => {
      expect(isWhitespaceOnlyChange('  hello world\n', '    hello world\n')).to.be.true
    })

    it('should return true when tabs vs spaces differ', () => {
      expect(isWhitespaceOnlyChange('\thello\n', '  hello\n')).to.be.true
    })

    it('should return true when trailing whitespace differs', () => {
      expect(isWhitespaceOnlyChange('hello  \n', 'hello\n')).to.be.true
    })

    it('should return false when non-whitespace content differs', () => {
      expect(isWhitespaceOnlyChange('hello\n', 'world\n')).to.be.false
    })

    it('should return false when content is added', () => {
      expect(isWhitespaceOnlyChange('hello\n', 'hello world\n')).to.be.false
    })

    it('should return true for identical strings', () => {
      expect(isWhitespaceOnlyChange('hello\n', 'hello\n')).to.be.true
    })

    it('should return true for empty strings', () => {
      expect(isWhitespaceOnlyChange('', '')).to.be.true
    })

    it('should return true when only internal whitespace differs', () => {
      expect(isWhitespaceOnlyChange('a  b\n', 'a b\n')).to.be.true
    })

    it('should strip trailing newlines before comparison', () => {
      expect(isWhitespaceOnlyChange('hello\n', 'hello')).to.be.true
    })
  })

  describe('computeInlineWhitespaceDiff', () => {
    it('should identify changed leading whitespace', () => {
      const segments = computeInlineWhitespaceDiff('  hello\n', '    hello\n')
      expect(segments.length).to.be.greaterThan(0)

      // Should have removed (old ws), added (new ws), and unchanged (text)
      const types = segments.map(s => s.type)
      expect(types).to.include('removed')
      expect(types).to.include('added')
      expect(types).to.include('unchanged')
    })

    it('should mark identical whitespace as unchanged', () => {
      const segments = computeInlineWhitespaceDiff('  hello\n', '  hello\n')
      // Everything should be unchanged
      expect(segments.every(s => s.type === 'unchanged')).to.be.true
    })

    it('should handle tab-to-space conversion', () => {
      const segments = computeInlineWhitespaceDiff('\thello\n', '  hello\n')
      const removedSeg = segments.find(s => s.type === 'removed')
      const addedSeg = segments.find(s => s.type === 'added')

      expect(removedSeg).to.exist
      expect(removedSeg!.text).to.equal('\t')
      expect(addedSeg).to.exist
      expect(addedSeg!.text).to.equal('  ')
    })

    it('should handle trailing whitespace difference', () => {
      const segments = computeInlineWhitespaceDiff('hello  \n', 'hello\n')
      // Old has trailing spaces (removed), new has none
      const removed = segments.filter(s => s.type === 'removed')
      expect(removed.length).to.be.greaterThan(0)
    })

    it('should return unchanged segments for identical content', () => {
      const segments = computeInlineWhitespaceDiff('hello\n', 'hello\n')
      expect(segments.length).to.equal(1)
      expect(segments[0].type).to.equal('unchanged')
      expect(segments[0].text).to.equal('hello')
    })

    it('should handle empty strings', () => {
      const segments = computeInlineWhitespaceDiff('\n', '\n')
      expect(segments.length).to.equal(0)
    })
  })

  describe('findWhitespaceOnlyPairs', () => {
    it('should find consecutive deletion-addition pairs with whitespace-only changes', () => {
      const lines: DiffLine[] = [
        { content: '  hello\n', origin: 'deletion', oldLineNo: 1, newLineNo: null },
        { content: '    hello\n', origin: 'addition', oldLineNo: null, newLineNo: 1 },
      ]

      const pairs = findWhitespaceOnlyPairs(lines)
      expect(pairs.size).to.equal(1)
      expect(pairs.get(0)).to.equal(1)
    })

    it('should not pair deletion-addition with different content', () => {
      const lines: DiffLine[] = [
        { content: 'hello\n', origin: 'deletion', oldLineNo: 1, newLineNo: null },
        { content: 'world\n', origin: 'addition', oldLineNo: null, newLineNo: 1 },
      ]

      const pairs = findWhitespaceOnlyPairs(lines)
      expect(pairs.size).to.equal(0)
    })

    it('should not pair non-consecutive deletion and addition', () => {
      const lines: DiffLine[] = [
        { content: '  hello\n', origin: 'deletion', oldLineNo: 1, newLineNo: null },
        { content: 'context line\n', origin: 'context', oldLineNo: 2, newLineNo: 2 },
        { content: '    hello\n', origin: 'addition', oldLineNo: null, newLineNo: 3 },
      ]

      const pairs = findWhitespaceOnlyPairs(lines)
      expect(pairs.size).to.equal(0)
    })

    it('should find multiple pairs in a sequence', () => {
      const lines: DiffLine[] = [
        { content: '  a\n', origin: 'deletion', oldLineNo: 1, newLineNo: null },
        { content: '    a\n', origin: 'addition', oldLineNo: null, newLineNo: 1 },
        { content: '  b\n', origin: 'deletion', oldLineNo: 2, newLineNo: null },
        { content: '    b\n', origin: 'addition', oldLineNo: null, newLineNo: 2 },
      ]

      const pairs = findWhitespaceOnlyPairs(lines)
      expect(pairs.size).to.equal(2)
      expect(pairs.get(0)).to.equal(1)
      expect(pairs.get(2)).to.equal(3)
    })

    it('should skip pairs where addition comes before deletion', () => {
      const lines: DiffLine[] = [
        { content: '    hello\n', origin: 'addition', oldLineNo: null, newLineNo: 1 },
        { content: '  hello\n', origin: 'deletion', oldLineNo: 1, newLineNo: null },
      ]

      const pairs = findWhitespaceOnlyPairs(lines)
      expect(pairs.size).to.equal(0)
    })

    it('should handle context lines mixed with pairs', () => {
      const lines: DiffLine[] = [
        { content: 'unchanged\n', origin: 'context', oldLineNo: 1, newLineNo: 1 },
        { content: '  hello\n', origin: 'deletion', oldLineNo: 2, newLineNo: null },
        { content: '    hello\n', origin: 'addition', oldLineNo: null, newLineNo: 2 },
        { content: 'also unchanged\n', origin: 'context', oldLineNo: 3, newLineNo: 3 },
      ]

      const pairs = findWhitespaceOnlyPairs(lines)
      expect(pairs.size).to.equal(1)
      expect(pairs.get(1)).to.equal(2)
    })

    it('should return empty map for no lines', () => {
      const pairs = findWhitespaceOnlyPairs([])
      expect(pairs.size).to.equal(0)
    })
  })

  describe('buildFullFileSegments', () => {
    it('should interleave gaps before and after a single hunk in the middle without mutating the hunk', () => {
      const hunk: DiffHunk = {
        header: '@@ -3,1 +3,1 @@',
        oldStart: 3,
        oldLines: 1,
        newStart: 3,
        newLines: 1,
        lines: [
          { content: 'old 3\n', origin: 'deletion', oldLineNo: 3, newLineNo: null },
          { content: 'new 3\n', origin: 'addition', oldLineNo: null, newLineNo: 3 },
        ],
      }
      const fullLines = ['L1', 'L2', 'new 3', 'L4', 'L5']

      const segments = buildFullFileSegments([hunk], fullLines)
      expect(segments).to.have.lengthOf(3)
      expect(segments[0]).to.deep.equal({
        kind: 'gap',
        lines: [
          { content: 'L1', oldLineNo: 1, newLineNo: 1 },
          { content: 'L2', oldLineNo: 2, newLineNo: 2 },
        ],
      })
      expect(segments[1].kind).to.equal('hunk')
      if (segments[1].kind === 'hunk') {
        expect(segments[1].hunk).to.equal(hunk)
        expect(segments[1].hunkIndex).to.equal(0)
      }
      expect(segments[2]).to.deep.equal({
        kind: 'gap',
        lines: [
          { content: 'L4', oldLineNo: 4, newLineNo: 4 },
          { content: 'L5', oldLineNo: 5, newLineNo: 5 },
        ],
      })
    })

    it('should handle multiple hunks with additions and deletions updating accumulated line offsets', () => {
      const hunk1: DiffHunk = {
        header: '@@ -2,1 +2,3 @@',
        oldStart: 2,
        oldLines: 1,
        newStart: 2,
        newLines: 3,
        lines: [
          { content: 'L2\n', origin: 'context', oldLineNo: 2, newLineNo: 2 },
          { content: 'added A\n', origin: 'addition', oldLineNo: null, newLineNo: 3 },
          { content: 'added B\n', origin: 'addition', oldLineNo: null, newLineNo: 4 },
        ],
      }
      // After hunk1: offset = +2 (new = old + 2)
      // Old lines 3, 4 correspond to new lines 5, 6
      const hunk2: DiffHunk = {
        header: '@@ -5,3 +7,1 @@',
        oldStart: 5,
        oldLines: 3,
        newStart: 7,
        newLines: 1,
        lines: [
          { content: 'old 5\n', origin: 'deletion', oldLineNo: 5, newLineNo: null },
          { content: 'old 6\n', origin: 'deletion', oldLineNo: 6, newLineNo: null },
          { content: 'L7\n', origin: 'context', oldLineNo: 7, newLineNo: 7 },
        ],
      }
      // After hunk2: offset = +2 + (1 - 3) = 0
      const fullLines = ['L1', 'L2', 'added A', 'added B', 'L3', 'L4', 'L7', 'L8']

      const segments = buildFullFileSegments([hunk1, hunk2], fullLines)
      expect(segments).to.have.lengthOf(5)
      expect(segments[0]).to.deep.equal({
        kind: 'gap',
        lines: [{ content: 'L1', oldLineNo: 1, newLineNo: 1 }],
      })
      expect(segments[2]).to.deep.equal({
        kind: 'gap',
        lines: [
          { content: 'L3', oldLineNo: 3, newLineNo: 5 },
          { content: 'L4', oldLineNo: 4, newLineNo: 6 },
        ],
      })
      expect(segments[4]).to.deep.equal({
        kind: 'gap',
        lines: [{ content: 'L8', oldLineNo: 8, newLineNo: 8 }],
      })
    })

    it('should position a pure deletion hunk correctly and update offsets', () => {
      const hunk: DiffHunk = {
        header: '@@ -3,1 +2,0 @@',
        oldStart: 3,
        oldLines: 1,
        newStart: 2,
        newLines: 0,
        lines: [{ content: 'L3\n', origin: 'deletion', oldLineNo: 3, newLineNo: null }],
      }
      const fullLines = ['L1', 'L2', 'L4', 'L5']

      const segments = buildFullFileSegments([hunk], fullLines)
      expect(segments).to.have.lengthOf(3)
      expect(segments[0]).to.deep.equal({
        kind: 'gap',
        lines: [
          { content: 'L1', oldLineNo: 1, newLineNo: 1 },
          { content: 'L2', oldLineNo: 2, newLineNo: 2 },
        ],
      })
      expect(segments[1].kind).to.equal('hunk')
      expect(segments[2]).to.deep.equal({
        kind: 'gap',
        lines: [
          { content: 'L4', oldLineNo: 4, newLineNo: 3 },
          { content: 'L5', oldLineNo: 5, newLineNo: 4 },
        ],
      })
    })

    it('should treat newStart === 0 as effective start 1', () => {
      const hunk: DiffHunk = {
        header: '@@ -1,1 +0,0 @@',
        oldStart: 1,
        oldLines: 1,
        newStart: 0,
        newLines: 0,
        lines: [{ content: 'removed first\n', origin: 'deletion', oldLineNo: 1, newLineNo: null }],
      }
      const fullLines = ['L2', 'L3']

      const segments = buildFullFileSegments([hunk], fullLines)
      expect(segments).to.have.lengthOf(2)
      expect(segments[0].kind).to.equal('hunk')
      expect(segments[1]).to.deep.equal({
        kind: 'gap',
        lines: [
          { content: 'L2', oldLineNo: 2, newLineNo: 1 },
          { content: 'L3', oldLineNo: 3, newLineNo: 2 },
        ],
      })
    })

    it('should ignore eofnl lines when calculating cursor and offset', () => {
      const hunk: DiffHunk = {
        header: '@@ -1,2 +1,2 @@',
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [
          { content: 'L1\n', origin: 'context', oldLineNo: 1, newLineNo: 1 },
          { content: '\\ No newline at end of file\n', origin: 'context-eofnl', oldLineNo: null, newLineNo: null },
          { content: 'old L2', origin: 'deletion', oldLineNo: 2, newLineNo: null },
          { content: '\\ No newline at end of file\n', origin: 'del-eofnl', oldLineNo: null, newLineNo: null },
          { content: 'new L2\n', origin: 'addition', oldLineNo: null, newLineNo: 2 },
          { content: '\\ No newline at end of file\n', origin: 'add-eofnl', oldLineNo: null, newLineNo: null },
        ],
      }
      const fullLines = ['L1', 'new L2', 'L3']

      const segments = buildFullFileSegments([hunk], fullLines)
      expect(segments).to.have.lengthOf(2)
      expect(segments[0].kind).to.equal('hunk')
      expect(segments[1]).to.deep.equal({
        kind: 'gap',
        lines: [{ content: 'L3', oldLineNo: 3, newLineNo: 3 }],
      })
    })

    it('should clamp gap slicing when fullFileLines is truncated and never emit undefined', () => {
      const hunk: DiffHunk = {
        header: '@@ -10,1 +10,1 @@',
        oldStart: 10,
        oldLines: 1,
        newStart: 10,
        newLines: 1,
        lines: [{ content: 'line 10\n', origin: 'context', oldLineNo: 10, newLineNo: 10 }],
      }
      const fullLines = ['L1', 'L2', 'L3']

      const segments = buildFullFileSegments([hunk], fullLines)
      expect(segments).to.have.lengthOf(2)
      expect(segments[0]).to.deep.equal({
        kind: 'gap',
        lines: [
          { content: 'L1', oldLineNo: 1, newLineNo: 1 },
          { content: 'L2', oldLineNo: 2, newLineNo: 2 },
          { content: 'L3', oldLineNo: 3, newLineNo: 3 },
        ],
      })
      expect(segments[1].kind).to.equal('hunk')
    })

    it('should handle empty file and files without hunks', () => {
      expect(buildFullFileSegments([], [])).to.deep.equal([])
      expect(buildFullFileSegments([], ['L1', 'L2'])).to.deep.equal([
        {
          kind: 'gap',
          lines: [
            { content: 'L1', oldLineNo: 1, newLineNo: 1 },
            { content: 'L2', oldLineNo: 2, newLineNo: 2 },
          ],
        },
      ])
    })
  })
})
