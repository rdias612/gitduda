import { getCommitFiles } from '../services/git/diff-blame.ts'
import { getRebaseCommits, previewRebase, type RebasePreview } from '../services/git/merge-rebase.ts'
import type { CommitFileEntry, FileStatus, RebaseCommit } from '../types/git.types.ts'

const COMMIT_FILES_BATCH_SIZE = 8

const FILE_STATUS_PRECEDENCE: Record<FileStatus, number> = {
  deleted: 5,
  new: 4,
  renamed: 3,
  copied: 2,
  modified: 1,
  typechange: 0,
  conflicted: 0,
  untracked: 0,
  ignored: 0,
}

export interface RebasePreviewCommit {
  oid: string
  shortId: string
  summary: string
  files: CommitFileEntry[]
  hasConflict: boolean
  conflictFiles: string[]
}

export interface RebasePreviewData {
  commits: RebasePreviewCommit[]
  uniqueFiles: CommitFileEntry[]
  totalAdditions: number
  totalDeletions: number
  mergeCount: number
  preview: RebasePreview | null
  error: string | null
}

function emptyPreviewData(error: string | null = null, preview: RebasePreview | null = null): RebasePreviewData {
  return {
    commits: [],
    uniqueFiles: [],
    totalAdditions: 0,
    totalDeletions: 0,
    mergeCount: 0,
    preview,
    error,
  }
}

function formatError(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function buildConflictMap(commits: RebaseCommit[], preview: RebasePreview | null): Map<string, string[]> {
  const conflictsByOid = new Map<string, string[]>()
  if (!preview || preview.conflicts.length === 0) {
    return conflictsByOid
  }

  const oidsBySummary = new Map<string, string[]>()
  for (const commit of commits) {
    const key = commit.summary.trim()
    if (!key) continue
    const existing = oidsBySummary.get(key)
    if (existing) {
      existing.push(commit.oid)
    } else {
      oidsBySummary.set(key, [commit.oid])
    }
  }

  for (const conflict of preview.conflicts) {
    const key = conflict.commitSummary.trim()
    if (!key) continue
    const matchingOids = oidsBySummary.get(key)
    if (!matchingOids || matchingOids.length !== 1) continue

    const oid = matchingOids[0]
    const files = conflictsByOid.get(oid)
    if (files) {
      if (!files.includes(conflict.filePath)) {
        files.push(conflict.filePath)
      }
    } else {
      conflictsByOid.set(oid, [conflict.filePath])
    }
  }

  return conflictsByOid
}

function aggregateUniqueFiles(commits: RebasePreviewCommit[]): {
  uniqueFiles: CommitFileEntry[]
  totalAdditions: number
  totalDeletions: number
} {
  const byPath = new Map<string, CommitFileEntry>()

  for (const commit of commits) {
    for (const entry of commit.files) {
      const existing = byPath.get(entry.path)
      if (!existing) {
        byPath.set(entry.path, {
          path: entry.path,
          oldPath: entry.status === 'renamed' || entry.status === 'copied' ? entry.oldPath : null,
          status: entry.status,
          additions: entry.additions,
          deletions: entry.deletions,
        })
        continue
      }

      const nextWins = FILE_STATUS_PRECEDENCE[entry.status] > FILE_STATUS_PRECEDENCE[existing.status]
      const status = nextWins ? entry.status : existing.status
      const oldPath =
        status === 'renamed' || status === 'copied'
          ? (nextWins ? (entry.oldPath ?? existing.oldPath) : (existing.oldPath ?? entry.oldPath))
          : null

      byPath.set(entry.path, {
        path: entry.path,
        oldPath,
        status,
        additions: existing.additions + entry.additions,
        deletions: existing.deletions + entry.deletions,
      })
    }
  }

  const uniqueFiles = Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path))
  let totalAdditions = 0
  let totalDeletions = 0
  for (const file of uniqueFiles) {
    totalAdditions += file.additions
    totalDeletions += file.deletions
  }

  return { uniqueFiles, totalAdditions, totalDeletions }
}

async function fetchCommitFilesInBatches(
  repoPath: string,
  commits: RebaseCommit[]
): Promise<Map<string, CommitFileEntry[]>> {
  const filesByOid = new Map<string, CommitFileEntry[]>()

  for (let i = 0; i < commits.length; i += COMMIT_FILES_BATCH_SIZE) {
    const batch = commits.slice(i, i + COMMIT_FILES_BATCH_SIZE)
    const results = await Promise.allSettled(
      batch.map((commit) => getCommitFiles(repoPath, commit.oid))
    )

    for (let j = 0; j < batch.length; j++) {
      const result = results[j]
      if (result.status === 'fulfilled' && result.value.success && result.value.data) {
        filesByOid.set(batch[j].oid, result.value.data)
      } else {
        filesByOid.set(batch[j].oid, [])
      }
    }
  }

  return filesByOid
}

export async function loadRebasePreview(
  repoPath: string,
  onto: string,
  options?: { requiresCheckout?: boolean }
): Promise<RebasePreviewData> {
  if (options?.requiresCheckout) {
    return emptyPreviewData()
  }

  const [planResult, previewResult] = await Promise.allSettled([
    getRebaseCommits(repoPath, onto),
    previewRebase(repoPath, onto),
  ])

  const preview: RebasePreview | null =
    previewResult.status === 'fulfilled' && previewResult.value.success && previewResult.value.data
      ? previewResult.value.data
      : null

  if (planResult.status === 'rejected') {
    return emptyPreviewData(formatError(planResult.reason), preview)
  }

  if (!planResult.value.success || !planResult.value.data) {
    const errorMessage = planResult.value.error?.message ?? 'Failed to load rebase commits'
    return emptyPreviewData(errorMessage, preview)
  }

  const { commits: rawCommits, mergeCount } = planResult.value.data
  const filesByOid = await fetchCommitFilesInBatches(repoPath, rawCommits)
  const conflictsByOid = buildConflictMap(rawCommits, preview)

  const commits: RebasePreviewCommit[] = rawCommits.map((commit) => {
    const conflictFiles = conflictsByOid.get(commit.oid) ?? []
    return {
      oid: commit.oid,
      shortId: commit.shortId,
      summary: commit.summary,
      files: filesByOid.get(commit.oid) ?? [],
      hasConflict: conflictFiles.length > 0,
      conflictFiles,
    }
  })

  const { uniqueFiles, totalAdditions, totalDeletions } = aggregateUniqueFiles(commits)

  return {
    commits,
    uniqueFiles,
    totalAdditions,
    totalDeletions,
    mergeCount,
    preview,
    error: null,
  }
}
