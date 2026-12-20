/**
 * Ranking of branches by the timestamp of their latest commit.
 *
 * Used by the graph's "Show Latest" action to pick the N most recently
 * updated branches without depending on the order returned by `get_branches`.
 */

export interface BranchRecency {
  name: string
  lastCommitTimestamp?: number | null
}

function hasTimestamp(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function compareBranchRecency(a: BranchRecency, b: BranchRecency): number {
  const aTime = hasTimestamp(a.lastCommitTimestamp) ? a.lastCommitTimestamp : null
  const bTime = hasTimestamp(b.lastCommitTimestamp) ? b.lastCommitTimestamp : null
  if (aTime !== null && bTime !== null) {
    if (aTime !== bTime) return aTime > bTime ? -1 : 1
    return compareCodeUnits(a.name, b.name)
  }
  if (aTime !== null) return -1
  if (bTime !== null) return 1
  return compareCodeUnits(a.name, b.name)
}

/**
 * Return the names of the `count` most recently updated branches, newest
 * first. Branches without a timestamp sort after dated ones; ties break by
 * UTF-16 code unit order (matching `Array.prototype.sort()` on strings).
 *
 * Expects a normalised integer `count >= 1` and never mutates `branches`.
 */
export function getRecentBranchNames(branches: readonly BranchRecency[], count: number): string[] {
  return [...branches]
    .sort(compareBranchRecency)
    .slice(0, count)
    .map(branch => branch.name)
}
