import { evictGraphCache } from '../components/graph/gn-graph-canvas.ts'
import { invalidateRepositoryCache } from './cache.service.ts'
import * as gitService from './git.service.ts'
import { invalidateIssueTrackerCache } from './issue-tracker.service.ts'
import { invalidateProviderDetection } from './pull-request.service.ts'
import { clearTransportHistory } from './transport-history.service.ts'

/**
 * Release every client-side cache and backend walk cache scoped to a repository
 * path. Called from `app-shell.ts:teardownRepoServices` whenever a tab closes
 * or the shell disconnects so multi-repo sessions do not leak memory across
 * closed repositories.
 */
export function disposeRepositoryClientState(repoPath: string): void {
  if (!repoPath) return
  invalidateRepositoryCache(repoPath)
  gitService.invalidateRemotesAndGitHubRepoCache(repoPath)
  gitService.invalidateWorktreesCache(repoPath)
  invalidateProviderDetection(repoPath)
  invalidateIssueTrackerCache(repoPath)
  clearTransportHistory(repoPath)
  evictGraphCache(repoPath)
  gitService.dropWalkCache(repoPath).catch(() => {
    /* backend walk cache already dropped */
  })
}
