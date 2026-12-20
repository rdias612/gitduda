import { expect } from '@open-wc/testing'
import { getRecentBranchNames, type BranchRecency } from '../branch-recency.ts'

describe('getRecentBranchNames', () => {
  it('ranks branches by lastCommitTimestamp descending', () => {
    const branches: BranchRecency[] = [
      { name: 'oldest', lastCommitTimestamp: 1_700_000_100 },
      { name: 'newest', lastCommitTimestamp: 1_700_000_900 },
      { name: 'middle', lastCommitTimestamp: 1_700_000_500 },
    ]

    expect(getRecentBranchNames(branches, 3)).to.deep.equal(['newest', 'middle', 'oldest'])
    expect(getRecentBranchNames(branches, 2)).to.deep.equal(['newest', 'middle'])
  })

  it('breaks timestamp ties alphabetically by UTF-16 code units', () => {
    const branches: BranchRecency[] = [
      { name: 'origin/main', lastCommitTimestamp: 1_700_000_500 },
      { name: 'feature/b', lastCommitTimestamp: 1_700_000_500 },
      { name: 'alpha', lastCommitTimestamp: 1_700_000_500 },
      { name: 'Zebra', lastCommitTimestamp: 1_700_000_500 },
      { name: 'feature/a', lastCommitTimestamp: 1_700_000_500 },
      { name: 'main', lastCommitTimestamp: 1_700_000_500 },
    ]

    // Code-unit order puts uppercase before lowercase (unlike localeCompare).
    expect(getRecentBranchNames(branches, 6)).to.deep.equal(['Zebra', 'alpha', 'feature/a', 'feature/b', 'main', 'origin/main'])
  })

  it('places branches without a timestamp or with null last, breaking ties alphabetically', () => {
    const branches: BranchRecency[] = [
      { name: 'null-b', lastCommitTimestamp: null },
      { name: 'epoch', lastCommitTimestamp: 0 },
      { name: 'missing-b' },
      { name: 'inf', lastCommitTimestamp: Number.POSITIVE_INFINITY },
      { name: 'recent', lastCommitTimestamp: 1_700_000_500 },
      { name: 'missing-a' },
      { name: 'nan', lastCommitTimestamp: Number.NaN },
      { name: 'null-a', lastCommitTimestamp: null },
    ]

    expect(getRecentBranchNames(branches, 8)).to.deep.equal(['recent', 'epoch', 'inf', 'missing-a', 'missing-b', 'nan', 'null-a', 'null-b'])
  })

  it('returns all branches newest-first when count exceeds the total', () => {
    const branches: BranchRecency[] = [
      { name: 'first', lastCommitTimestamp: 100 },
      { name: 'second', lastCommitTimestamp: 300 },
      { name: 'third', lastCommitTimestamp: 200 },
    ]

    expect(getRecentBranchNames(branches, 10)).to.deep.equal(['second', 'third', 'first'])
  })

  it('returns only the single most recent branch when count is 1', () => {
    const branches: BranchRecency[] = [
      { name: 'older', lastCommitTimestamp: 100 },
      { name: 'newer', lastCommitTimestamp: 200 },
    ]

    expect(getRecentBranchNames(branches, 1)).to.deep.equal(['newer'])
  })

  it('returns an empty array for an empty branch list', () => {
    expect(getRecentBranchNames([], 3)).to.deep.equal([])
  })

  it('does not mutate the input array', () => {
    const branches: BranchRecency[] = [
      { name: 'old', lastCommitTimestamp: 100 },
      { name: 'new', lastCommitTimestamp: 300 },
      { name: 'mid', lastCommitTimestamp: 200 },
    ]
    const snapshot = branches.map(branch => ({ ...branch }))

    getRecentBranchNames(branches, 2)

    expect(branches).to.deep.equal(snapshot)
  })
})
