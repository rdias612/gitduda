/**
 * Architecture budget contract.
 *
 * Every source file under src/ and src-tauri/src/ that is not grandfathered in
 * scripts/architecture-budgets.baseline.json must stay within
 * MAX_NEW_FILE_LOC (1,200 LOC). Legacy files are never blocked, but those that
 * are already monoliths report growth as a non-blocking diagnostic.
 *
 * Run with UPDATE_ARCH_BASELINE=1 to regenerate the snapshot after an
 * intentional change (splitting a file, deleting one, or restructuring).
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { collectSourceFiles, countLoc, evaluateBudgets, formatViolations, formatWarnings, loadBaseline, MAX_NEW_FILE_LOC, saveBaseline, snapshotSourceLoc } from './architecture-budgets.mjs'

// ---------------------------------------------------------------------------
// Pure evaluation
// ---------------------------------------------------------------------------

test('countLoc counts physical lines without charging the trailing newline', () => {
  assert.equal(countLoc(''), 0)
  assert.equal(countLoc('\n'), 1)
  assert.equal(countLoc('a\nb\n'), 2)
  assert.equal(countLoc('a\r\nb\r\n'), 2)
  assert.equal(countLoc('a\nb'), 2)
})

test('a new file at or below the budget passes', () => {
  const { violations, warnings } = evaluateBudgets({ 'src/new.ts': MAX_NEW_FILE_LOC }, {})
  assert.deepEqual(violations, [])
  assert.deepEqual(warnings, [])
})

test('a new file above the budget is a hard violation', () => {
  const { violations } = evaluateBudgets({ 'src/huge.ts': MAX_NEW_FILE_LOC + 1 }, {})
  assert.deepEqual(violations, [{ path: 'src/huge.ts', loc: 1201, limit: 1200 }])
})

test('legacy files are grandfathered and never fail, even above the budget', () => {
  const baseline = { 'src/legacy.ts': 5000 }
  const { violations, warnings, trend } = evaluateBudgets({ 'src/legacy.ts': 5000 }, baseline)
  assert.deepEqual(violations, [])
  assert.deepEqual(warnings, [])
  assert.deepEqual(trend, [])
})

test('a grandfathered monolith that grows only warns (non-blocking) and is tagged', () => {
  const baseline = { 'src/app-shell.ts': 8426 }
  const { violations, warnings } = evaluateBudgets({ 'src/app-shell.ts': 8500 }, baseline)
  assert.deepEqual(violations, [])
  assert.deepEqual(warnings, [{ path: 'src/app-shell.ts', loc: 8500, baseline: 8426, isMonolith: true }])
})

test('a small legacy file that grows is only reported as a trend, not a warning', () => {
  const baseline = { 'src/small.ts': 100 }
  const { violations, warnings, trend } = evaluateBudgets({ 'src/small.ts': 110 }, baseline)
  assert.deepEqual(violations, [])
  assert.deepEqual(warnings, [])
  assert.deepEqual(trend, [{ path: 'src/small.ts', delta: 10, isMonolith: false }])
})

test('a legacy file that shrinks is fine and triggers no trend', () => {
  const baseline = { 'src/app-shell.ts': 8426 }
  const { violations, warnings, trend } = evaluateBudgets({ 'src/app-shell.ts': 8000 }, baseline)
  assert.deepEqual(violations, [])
  assert.deepEqual(warnings, [])
  assert.deepEqual(trend, [])
})

test('baseline entries whose files disappeared are reported as stale', () => {
  const { stale } = evaluateBudgets({}, { 'src/deleted.ts': 10 })
  assert.deepEqual(stale, ['src/deleted.ts'])
})

test('paths are normalized so Windows separators do not bypass the budget', () => {
  const { violations } = evaluateBudgets({ 'src\\huge.ts': 1300 }, {})
  assert.equal(violations.length, 1)
  assert.equal(violations[0].path, 'src/huge.ts')
  // A Windows-style key still matches its normalized baseline entry and the
  // monolith list is normalized before matching too.
  const { violations: legacyViolations, warnings } = evaluateBudgets({ 'src\\app-shell.ts': 9000 }, { 'src\\app-shell.ts': 8426 })
  assert.deepEqual(legacyViolations, [])
  assert.equal(warnings[0]?.isMonolith, true)
})

// ---------------------------------------------------------------------------
// File collection
// ---------------------------------------------------------------------------

test('collectSourceFiles includes src and src-tauri/src and excludes generated output', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gitduda-budget-'))
  try {
    mkdirSync(path.join(tmp, 'src', 'i18n', 'generated'), { recursive: true })
    mkdirSync(path.join(tmp, 'src-tauri', 'src'), { recursive: true })
    writeFileSync(path.join(tmp, 'src', 'a.ts'), 'export {}\n')
    writeFileSync(path.join(tmp, 'src', 'i18n', 'generated', 'x.ts'), 'export {}\n')
    writeFileSync(path.join(tmp, 'src-tauri', 'src', 'lib.rs'), 'pub fn a() {}\n')
    writeFileSync(path.join(tmp, 'src', 'not-source.txt'), 'x\n')

    assert.deepEqual(collectSourceFiles(tmp), ['src-tauri/src/lib.rs', 'src/a.ts'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('snapshotSourceLoc reports line counts for budgeted files', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gitduda-budget-'))
  try {
    mkdirSync(path.join(tmp, 'src'), { recursive: true })
    writeFileSync(path.join(tmp, 'src', 'a.ts'), 'a\nb\nc\n')
    assert.deepEqual(snapshotSourceLoc(tmp), { 'src/a.ts': 3 })

    const baselinePath = path.join(tmp, 'baseline.json')
    saveBaseline({ 'src/a.ts': 3 }, baselinePath)
    const loaded = loadBaseline(baselinePath)
    assert.deepEqual(loaded.files, { 'src/a.ts': 3 })
    assert.equal(loaded.maxNewFileLoc, MAX_NEW_FILE_LOC)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Repository contract
// ---------------------------------------------------------------------------

test('repository stays within the new-file LOC budget', t => {
  let current = snapshotSourceLoc()

  if (process.env.UPDATE_ARCH_BASELINE === '1') {
    saveBaseline(current)
    t.diagnostic('architecture baseline regenerated with UPDATE_ARCH_BASELINE=1')
  }

  const baseline = loadBaseline()
  current = snapshotSourceLoc()
  const { violations, warnings, stale, trend } = evaluateBudgets(current, baseline.files)

  if (warnings.length > 0) {
    t.diagnostic(`Legacy files grew since the baseline (non-blocking):\n${formatWarnings(warnings)}`)
  }
  if (trend.length > 0) {
    t.diagnostic(`Legacy files with growth (non-blocking): ${trend.map(item => `${item.path} (+${item.delta})`).join(', ')}`)
  }

  assert.deepEqual(violations, [], `New files exceed the ${MAX_NEW_FILE_LOC} LOC budget:\n${formatViolations(violations)}`)
  assert.deepEqual(stale, [], `Baseline lists files that no longer exist; regenerate it with UPDATE_ARCH_BASELINE=1:\n${stale.map(s => `  - ${s}`).join('\n')}`)
})
