/**
 * The merge confirm's prediction, shared by every surface that starts a merge.
 *
 * A merge used to be confirmed with nothing but "Merge X into the current
 * branch?" — the user learned it would conflict only once the working tree was
 * already conflicted and the conflict-resolution flow had taken over. The
 * backend can answer the question first: `preview_merge` merges the two trees
 * in memory (no checkout, no index, no worktree, nothing to clean up) and
 * reports whether the merge fast-forwards, records a merge commit, or
 * conflicts — and in which files.
 *
 * Worded once, here, rather than per surface, for the same reason
 * `maintenance-confirms.ts` and `restore-file.ts` share theirs: the branch
 * context menu, the drag-to-merge drop and the graph's ref menu all confirm the
 * same operation and must not drift apart.
 *
 * The prediction NEVER blocks the merge. A user may deliberately merge into a
 * conflict to resolve it; the point is that they choose to.
 */

import { msg, str } from '@lit/localize'
import * as gitService from '../services/git.service.ts'
import type { MergePreview } from '../services/git.service.ts'
import { loggers } from './logger.ts'

/** How many conflicting paths the confirm lists before it summarises the rest. */
export const MERGE_PREVIEW_LISTED_PATHS = 8

export type MergePreviewSeverity = 'info' | 'warning' | 'error'

export interface MergePreviewDescription {
  outcomeSummary: string | null
  severity: MergePreviewSeverity
  hasConflicts: boolean
  conflictCount: number
  shownFiles: string[]
  remainingCount: number
  remainingText: string | null
  conflictActionHint: string | null
  warnings: string[]
}

/**
 * Structured, localised description of a merge preview, shared by both plain
 * text callers and the themed merge confirmation dialog.
 */
export function describeMergePreview(preview: MergePreview, sourceLabel: string, options?: { squash?: boolean }): MergePreviewDescription {
  const squash = options?.squash ?? false
  let outcomeSummary: string | null = null
  let hasConflicts = false
  let conflictCount = 0
  let shownFiles: string[] = []
  let remainingCount = 0
  let remainingText: string | null = null
  let conflictActionHint: string | null = null
  let severity: MergePreviewSeverity = 'info'
  const warnings: string[] = []

  switch (preview.outcome) {
    case 'upToDate':
      outcomeSummary = squash ? msg('Already up to date — this squash merge would do nothing.') : msg('Already up to date — this merge would do nothing.')
      break
    case 'fastForward':
      outcomeSummary = squash
        ? msg('Changes will be squashed and staged for a single commit — no conflicts predicted.')
        : msg('This will fast-forward — no merge commit, no conflicts.')
      break
    case 'unborn':
      if (squash) {
        outcomeSummary = msg('Cannot squash merge into a branch with no commits yet.')
        severity = 'warning'
      } else {
        outcomeSummary = msg(str`The branch being merged into has no commits yet — it will be set to "${sourceLabel}".`)
      }
      break
    case 'normal':
      if (preview.conflictCount === 0) {
        outcomeSummary = squash
          ? msg('Changes will be squashed and staged for a single commit. No conflicts predicted.')
          : msg('This will create a merge commit. No conflicts predicted.')
      } else {
        hasConflicts = true
        severity = 'error'
        conflictCount = preview.conflictCount
        shownFiles = preview.conflictingFiles.slice(0, MERGE_PREVIEW_LISTED_PATHS)
        outcomeSummary = preview.conflictCount === 1 ? msg('1 file would conflict:') : msg(str`${preview.conflictCount} files would conflict:`)
        // `conflictingFiles` is itself capped by the backend, so the remainder
        // is counted from conflictCount — the only exact number available.
        remainingCount = Math.max(0, preview.conflictCount - shownFiles.length)
        remainingText = remainingCount > 0 ? msg(str`…and ${remainingCount} more`) : null
        conflictActionHint = squash ? msg('You can still squash merge and resolve the conflicts.') : msg('You can still merge and resolve the conflicts.')
      }
      break
    default:
      // An outcome this build does not know about. Saying nothing beats
      // guessing — the confirm still works, just without a prediction.
      break
  }

  if (preview.unrelatedHistories) {
    warnings.push(msg('These branches share no common history.'))
  }
  if (preview.operationInProgress) {
    const operation = preview.operationInProgress.toLowerCase()
    warnings.push(msg(str`A ${operation} is already in progress — finish or abort it first, or this merge will be refused.`))
  }

  if (!hasConflicts && warnings.length > 0) {
    severity = 'warning'
  }

  return {
    outcomeSummary,
    severity,
    hasConflicts,
    conflictCount,
    shownFiles,
    remainingCount,
    remainingText,
    conflictActionHint,
    warnings,
  }
}

/**
 * The prediction as a block appended to a merge confirm, starting with a blank
 * line. Empty string when there is nothing to say.
 */
export function formatMergePreview(preview: MergePreview, sourceLabel: string, options?: { squash?: boolean }): string {
  const description = describeMergePreview(preview, sourceLabel, options)
  const lines: string[] = []

  if (description.outcomeSummary) {
    lines.push(description.outcomeSummary)
  }
  if (description.hasConflicts) {
    for (const file of description.shownFiles) lines.push(`  • ${file}`)
    if (description.remainingText) lines.push(`  ${description.remainingText}`)
    if (description.conflictActionHint) lines.push(description.conflictActionHint)
  }
  for (const warning of description.warnings) {
    lines.push(warning)
  }

  return lines.length > 0 ? `\n\n${lines.join('\n')}` : ''
}

/**
 * Predict the merge and return the block to append to its confirm.
 *
 * Resolves to '' when the preview could not be computed, so the confirm is
 * shown WITHOUT a prediction rather than the merge being blocked on a
 * best-effort extra. Callers must already hold the repository's working-tree
 * claim (see `ref-lock.ts`); the preview itself takes no lock and writes
 * nothing, so it cannot deadlock against the merge it is previewing.
 *
 * @param intoRef Branch the merge will land on; omit for HEAD.
 * @param options Optional merge flags (e.g. `squash`) to tailor the wording.
 */
export async function mergePreviewSummary(repoPath: string, sourceRef: string, intoRef?: string, options?: { squash?: boolean }): Promise<string> {
  try {
    const result = await gitService.previewMerge(repoPath, sourceRef, intoRef)
    if (!result.success || !result.data) {
      // Deliberately not a toast: the confirm that follows is the user-visible
      // feedback, and a warning about a prediction they never asked for would
      // be noise in front of the question they did ask.
      loggers.git.warn('Merge preview unavailable:', result.error)
      return ''
    }
    return formatMergePreview(result.data, sourceRef, options)
  } catch (error) {
    loggers.git.warn('Merge preview failed:', error)
    return ''
  }
}
