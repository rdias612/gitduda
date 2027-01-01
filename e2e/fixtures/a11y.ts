import { readFileSync, writeFileSync } from 'node:fs'
import AxeBuilder from '@axe-core/playwright'
import { expect, type Page } from '@playwright/test'

/**
 * Automated accessibility audit with a ratchet baseline.
 *
 * The app renders every screen inside Lit shadow roots. axe-core walks open
 * shadow roots natively, so running it against the page (rather than against a
 * hand-picked light-DOM subtree) audits the components the user actually sees.
 *
 * The baseline records, per screen scope, how many nodes currently violate
 * each rule at `critical`/`serious` impact. A test fails when any rule has
 * MORE violating nodes than the baseline, or when a rule not in the baseline
 * starts violating. Counts going down are always allowed - the ratchet only
 * turns one way - and can be locked in by regenerating the baseline with
 * `UPDATE_A11Y_BASELINE=1`.
 */

export type A11ySeverity = 'critical' | 'serious'

export const TRACKED_IMPACTS: readonly A11ySeverity[] = ['critical', 'serious']

export interface A11yBaseline {
  version: 1
  updatedAt: string
  /** Scope name -> rule id -> violating node count (critical/serious only). */
  scopes: Record<string, Record<string, number>>
}

export interface A11yRegression {
  ruleId: string
  current: number
  baseline: number
}

const baselineUrl = new URL('./a11y-baseline.json', import.meta.url)

export function loadA11yBaseline(): A11yBaseline {
  const parsed = JSON.parse(readFileSync(baselineUrl, 'utf8')) as Partial<A11yBaseline>
  if (parsed.version !== 1 || typeof parsed.scopes !== 'object' || parsed.scopes === null) {
    throw new Error('e2e/fixtures/a11y-baseline.json is malformed; regenerate it with UPDATE_A11Y_BASELINE=1')
  }
  return parsed as A11yBaseline
}

function sortViolations(violations: Record<string, number>): Record<string, number> {
  const sorted: Record<string, number> = {}
  for (const ruleId of Object.keys(violations).sort()) {
    if (violations[ruleId] > 0) sorted[ruleId] = violations[ruleId]
  }
  return sorted
}

export function saveA11yScope(scope: string, violations: Record<string, number>): A11yBaseline {
  let baseline: A11yBaseline
  try {
    baseline = loadA11yBaseline()
  } catch {
    baseline = { version: 1, updatedAt: '', scopes: {} }
  }
  const scopes: Record<string, Record<string, number>> = {}
  for (const key of [...Object.keys(baseline.scopes), scope].sort()) {
    const value = key === scope ? violations : (baseline.scopes[key] ?? {})
    scopes[key] = sortViolations(value)
  }
  baseline = {
    version: 1,
    updatedAt: new Date().toISOString().slice(0, 10),
    scopes,
  }
  writeFileSync(baselineUrl, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8')
  return baseline
}

export interface A11yAuditOptions {
  /** Extra CSS selectors to exclude, e.g. a known third-party widget. */
  exclude?: string[]
  /** Impact levels to track; defaults to critical + serious. */
  impacts?: readonly A11ySeverity[]
}

/**
 * Run axe against the whole page and return violating node counts per rule id,
 * restricted to the tracked impact levels.
 */
export async function collectA11yViolations(page: Page, options: A11yAuditOptions = {}): Promise<Record<string, number>> {
  const impacts = options.impacts ?? TRACKED_IMPACTS
  let builder = new AxeBuilder({ page })
  for (const selector of options.exclude ?? []) {
    builder = builder.exclude(selector)
  }
  const results = await builder.analyze()

  const counts: Record<string, number> = {}
  for (const violation of results.violations) {
    if (!violation.impact || !impacts.includes(violation.impact as A11ySeverity)) continue
    counts[violation.id] = (counts[violation.id] ?? 0) + violation.nodes.length
  }
  return sortViolations(counts)
}

/** Compare current counts against the baseline; any growth is a regression. */
export function diffA11yViolations(current: Record<string, number>, baseline: Record<string, number>): A11yRegression[] {
  const regressions: A11yRegression[] = []
  for (const [ruleId, count] of Object.entries(current)) {
    const allowed = baseline[ruleId] ?? 0
    if (count > allowed) regressions.push({ ruleId, current: count, baseline: allowed })
  }
  return regressions.sort((a, b) => a.ruleId.localeCompare(b.ruleId))
}

/**
 * Audit the current page state and fail if any critical/serious rule gained
 * violating nodes relative to the committed baseline for `scope`.
 *
 * Set UPDATE_A11Y_BASELINE=1 to rewrite the scope's baseline from the current
 * state (useful when landing an intentional change or tightening the ratchet).
 */
export async function assertNoNewA11yViolations(scope: string, page: Page, options: A11yAuditOptions = {}): Promise<Record<string, number>> {
  const current = await collectA11yViolations(page, options)

  if (process.env.UPDATE_A11Y_BASELINE === '1') {
    saveA11yScope(scope, current)
    return current
  }

  const baseline = loadA11yBaseline()
  const allowed = baseline.scopes[scope]
  const regressions = diffA11yViolations(current, allowed ?? {})
  const details = regressions.map(r => `  - ${r.ruleId}: ${r.current} violating node(s), baseline allows ${r.baseline}`).join('\n')
  expect(regressions, `New accessibility regressions in "${scope}" (critical/serious):\n${details}`).toEqual([])
  return current
}
