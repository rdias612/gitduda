/**
 * Architecture budget for source files.
 *
 * New modules have a hard ceiling of MAX_NEW_FILE_LOC lines so the codebase
 * does not grow new monoliths by accretion. Legacy files that already exceed
 * the ceiling are grandfathered in a committed baseline so hotfixes in them
 * are never blocked; when one of them grows, the contract test emits a
 * non-blocking diagnostic pointing at the trend.
 *
 * "New" is decided by the baseline, not by git: a file absent from the
 * baseline is new, whatever branch or history it came from. This keeps the
 * check deterministic in shallow CI clones and on Windows path separators.
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Hard ceiling, in physical lines, for any file not in the baseline. */
export const MAX_NEW_FILE_LOC = 1200

/** Directories covered by the budget: frontend TypeScript and Rust sources. */
export const SOURCE_ROOTS = ['src', 'src-tauri/src']

/** Extensions that count as source. */
export const SOURCE_EXTENSIONS = ['.ts', '.rs']

/**
 * Generated or vendored paths that are not edited by hand and must not be
 * charged against the budget (or flagged as new files).
 */
export const EXCLUDED_PATHS = ['src/i18n/generated/']

/** Legacy monoliths called out for trend visibility in warnings. */
export const LEGACY_MONOLITHS = ['src/app-shell.ts', 'src-tauri/src/commands/github.rs']

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE_PATH = path.join(REPO_ROOT, 'scripts', 'architecture-budgets.baseline.json')

export function normalizePath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function isExcluded(relPath) {
  const normalized = normalizePath(relPath)
  return EXCLUDED_PATHS.some(prefix => normalized === prefix.replace(/\/$/, '') || normalized.startsWith(prefix))
}

/** Physical line count: a trailing newline does not add an extra line. */
export function countLoc(text) {
  if (text.length === 0) return 0
  const normalized = text.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.length
}

/** Recursively collect budgeted source files under `root` (relative paths, POSIX separators). */
export function collectSourceFiles(root = REPO_ROOT, roots = SOURCE_ROOTS, extensions = SOURCE_EXTENSIONS) {
  const files = []
  const walk = dir => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === 'dist') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && extensions.some(ext => entry.name.endsWith(ext))) {
        const rel = normalizePath(path.relative(root, full))
        if (!isExcluded(rel)) files.push(rel)
      }
    }
  }
  for (const relRoot of roots) {
    walk(path.join(root, relRoot))
  }
  return files.sort()
}

/** Build { path: loc } for every budgeted file in the repository. */
export function snapshotSourceLoc(root = REPO_ROOT) {
  const snapshot = {}
  for (const rel of collectSourceFiles(root)) {
    snapshot[rel] = countLoc(readFileSync(path.join(root, rel), 'utf8'))
  }
  return snapshot
}

export function loadBaseline(baselinePath = BASELINE_PATH) {
  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'))
  if (parsed?.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null) {
    throw new Error(`${baselinePath} is malformed; regenerate it with UPDATE_ARCH_BASELINE=1`)
  }
  return parsed
}

export function saveBaseline(files, baselinePath = BASELINE_PATH) {
  const sorted = {}
  for (const key of Object.keys(files).sort()) sorted[key] = files[key]
  const baseline = {
    version: 1,
    updatedAt: new Date().toISOString().slice(0, 10),
    maxNewFileLoc: MAX_NEW_FILE_LOC,
    files: sorted,
  }
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8')
  return baseline
}

/**
 * Pure evaluation of the budget against a baseline snapshot.
 *
 * @param {Record<string, number>} files current { path: loc }
 * @param {Record<string, number>} baselineFiles grandfathered { path: loc }
 * @returns {{ violations: Array<{path: string, loc: number, limit: number}>, warnings: Array<{path: string, loc: number, baseline: number, isMonolith: boolean}>, stale: string[], trend: Array<{path: string, delta: number, isMonolith: boolean}> }}
 */
export function evaluateBudgets(files, baselineFiles, { limit = MAX_NEW_FILE_LOC, monoliths = LEGACY_MONOLITHS } = {}) {
  const violations = []
  const warnings = []
  const trend = []
  const monolithSet = new Set(monoliths.map(normalizePath))

  const normalizedBaseline = {}
  for (const [relPath, loc] of Object.entries(baselineFiles)) normalizedBaseline[normalizePath(relPath)] = loc

  const normalizedFiles = {}
  for (const [relPath, loc] of Object.entries(files)) normalizedFiles[normalizePath(relPath)] = loc

  for (const [relPath, loc] of Object.entries(normalizedFiles)) {
    const base = normalizedBaseline[relPath]
    if (base === undefined) {
      // New file: hard cap.
      if (loc > limit) violations.push({ path: relPath, loc, limit })
      continue
    }
    // Legacy file: never a hard failure, only a non-blocking trend warning
    // when a grandfathered monolith grows beyond its recorded size.
    const grew = loc - base
    if (grew > 0) {
      trend.push({ path: relPath, delta: grew, isMonolith: monolithSet.has(relPath) })
      if (base > limit || monolithSet.has(relPath)) {
        warnings.push({ path: relPath, loc, baseline: base, isMonolith: monolithSet.has(relPath) })
      }
    }
  }

  const stale = Object.keys(normalizedBaseline)
    .filter(relPath => normalizedFiles[relPath] === undefined)
    .sort()

  return { violations, warnings, stale, trend }
}

export function formatViolations(violations, limit = MAX_NEW_FILE_LOC) {
  return violations.map(v => `  - ${v.path}: ${v.loc} LOC exceeds the ${limit} LOC budget for new files by ${v.loc - limit}`).join('\n')
}

export function formatWarnings(warnings) {
  return warnings.map(w => `  - ${w.path}: ${w.loc} LOC (baseline ${w.baseline}, +${w.loc - w.baseline})${w.isMonolith ? ' [legacy monolith]' : ''}`).join('\n')
}

export { BASELINE_PATH, REPO_ROOT }
