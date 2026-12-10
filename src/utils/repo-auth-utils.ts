/**
 * Pure helper utilities for Repository Authentication & SSH management.
 */

import { msg, str } from '@lit/localize'
import type { RegisteredRemoteAuthSummary, RegisteredRepositoryAuthSummary } from '../services/unified-profile.service.ts'
import type { RemoteTransportPolicy, RepoTransportOverride, UnifiedProfile } from '../types/unified-profile.types.ts'
import { samePath } from './path-compare.ts'

export type FilterMode = 'all' | 'ssh' | 'https' | 'issues'

export interface RepoDraft {
  assignedProfileId: string
  policy: RemoteTransportPolicy | ''
  sshKeyPath: string
}

export interface AuthBadge {
  label: string
  cssClass: string
}

export function createRepoDraft(repo: RegisteredRepositoryAuthSummary): RepoDraft {
  return {
    assignedProfileId: repo.assignedProfileId ?? '',
    policy: repo.overrideConfig?.policy ?? '',
    sshKeyPath: repo.overrideConfig?.sshKeyPath ?? '',
  }
}

export function buildOverridePayload(draft: Pick<RepoDraft, 'policy' | 'sshKeyPath'>): RepoTransportOverride | null {
  const policy = draft.policy || null
  const sshKeyPath = draft.sshKeyPath.trim() || null
  if (policy === null && sshKeyPath === null) {
    return null
  }
  return { policy, sshKeyPath }
}

export function repoHasIssue(repo: RegisteredRepositoryAuthSummary): boolean {
  return (
    !repo.existsOnDisk ||
    !repo.isValidRepo ||
    Boolean(repo.error) ||
    repo.remotes.some(remote => Boolean(remote.blockingError) || remote.credentialSource === 'none')
  )
}

export function filterRepositories(
  repositories: RegisteredRepositoryAuthSummary[],
  filterMode: FilterMode,
  searchQuery: string,
): RegisteredRepositoryAuthSummary[] {
  const query = searchQuery.trim().toLowerCase()

  return repositories.filter(repo => {
    if (filterMode === 'ssh') {
      const hasSsh = repo.remotes.some(r => r.protocol === 'ssh' || r.effectiveTransport === 'ssh')
      if (!hasSsh) return false
    } else if (filterMode === 'https') {
      const hasHttps = repo.remotes.some(r => r.protocol === 'https' || r.effectiveTransport === 'https')
      if (!hasHttps) return false
    } else if (filterMode === 'issues') {
      if (!repoHasIssue(repo)) return false
    }

    if (!query) return true

    if (repo.name.toLowerCase().includes(query) || repo.path.toLowerCase().includes(query)) {
      return true
    }

    return repo.remotes.some(
      r =>
        r.remoteName.toLowerCase().includes(query) ||
        r.remoteUrl.toLowerCase().includes(query) ||
        (r.pushUrl?.toLowerCase().includes(query) ?? false),
    )
  })
}

export function sortRepositories(
  repositories: RegisteredRepositoryAuthSummary[],
  activeRepoPath: string | null = null,
): RegisteredRepositoryAuthSummary[] {
  return [...repositories].sort((a, b) => {
    const aIssue = repoHasIssue(a) ? 1 : 0
    const bIssue = repoHasIssue(b) ? 1 : 0
    if (aIssue !== bIssue) return bIssue - aIssue

    const aActive = activeRepoPath && samePath(a.path, activeRepoPath) ? 1 : 0
    const bActive = activeRepoPath && samePath(b.path, activeRepoPath) ? 1 : 0
    if (aActive !== bActive) return bActive - aActive

    const nameCmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    if (nameCmp !== 0) return nameCmp
    return a.path.localeCompare(b.path)
  })
}

export function isDraftDirty(repo: RegisteredRepositoryAuthSummary, draft: RepoDraft | undefined): boolean {
  if (!draft) return false
  const baseline = createRepoDraft(repo)
  return (
    draft.assignedProfileId !== baseline.assignedProfileId ||
    draft.policy !== baseline.policy ||
    draft.sshKeyPath !== baseline.sshKeyPath
  )
}

export function resolveSelectedProfile(
  repo: RegisteredRepositoryAuthSummary,
  draft: Pick<RepoDraft, 'assignedProfileId'>,
  profiles: UnifiedProfile[],
): UnifiedProfile | undefined {
  if (draft.assignedProfileId) {
    return profiles.find(p => p.id === draft.assignedProfileId)
  }
  if (!repo.assignedProfileId && repo.effectiveProfileId) {
    return profiles.find(p => p.id === repo.effectiveProfileId)
  }
  return undefined
}

export function isHttpsForced(
  draft: Pick<RepoDraft, 'policy'>,
  selectedProfile?: UnifiedProfile | null,
): boolean {
  return draft.policy === 'httpsProfile' || (draft.policy === '' && selectedProfile?.defaultTransportMode === 'httpsProfile')
}

export function getAuthBadge(remote: RegisteredRemoteAuthSummary): AuthBadge {
  if (remote.blockingError) {
    return {
      label: remote.effectiveTransport === 'https' ? msg('HTTPS · Blocked') : msg('SSH · Blocked'),
      cssClass: 'error',
    }
  }

  switch (remote.credentialSource) {
    case 'repo-override-key':
      return { label: msg('SSH · Repo Key'), cssClass: 'ssh' }
    case 'profile-ssh-key':
      return { label: msg('SSH · Profile Key'), cssClass: 'ssh' }
    case 'ssh-config':
      return { label: msg('SSH · ~/.ssh/config'), cssClass: 'ssh' }
    case 'ssh-agent':
      return { label: msg('SSH · Agent'), cssClass: 'ssh' }
    case 'default-key':
      return { label: msg('SSH · Default Key'), cssClass: 'ssh' }
    case 'manual-core-ssh-command':
      return { label: msg('SSH · Manual'), cssClass: 'ssh' }
    case 'https-profile-token':
      return { label: msg('HTTPS · Profile'), cssClass: 'https' }
    default:
      return {
        label: remote.protocol === 'ssh' ? msg('SSH · Unconfigured') : remote.protocol === 'https' ? msg('HTTPS · No Token') : msg('Other'),
        cssClass: 'warn',
      }
  }
}

export function getRepoSummaryBadge(repo: RegisteredRepositoryAuthSummary): AuthBadge {
  if (!repo.existsOnDisk) {
    return { label: msg('Missing'), cssClass: 'error' }
  }
  if (!repo.isValidRepo) {
    return { label: msg('Invalid Repo'), cssClass: 'warn' }
  }
  if (repo.error) {
    return { label: msg('Error'), cssClass: 'error' }
  }
  if (repo.remotes.length === 0) {
    return { label: msg('No Remotes'), cssClass: 'warn' }
  }
  const targetRemote = repo.remotes.find(r => Boolean(r.blockingError)) ?? repo.remotes[0]
  return getAuthBadge(targetRemote)
}

export function describeInheritedOrigin(repo: RegisteredRepositoryAuthSummary | undefined): string {
  if (!repo) return msg('profile or system defaults')
  const primary = repo.remotes[0]
  if (!primary) {
    return repo.effectiveProfileName ? msg(str`profile "${repo.effectiveProfileName}"`) : msg('system SSH defaults')
  }
  switch (primary.credentialSource) {
    case 'profile-ssh-key':
      return repo.effectiveProfileName ? msg(str`profile "${repo.effectiveProfileName}" SSH key`) : msg('profile SSH key')
    case 'https-profile-token':
      return repo.effectiveProfileName ? msg(str`profile "${repo.effectiveProfileName}" HTTPS token`) : msg('profile HTTPS token')
    case 'ssh-config':
      return '~/.ssh/config'
    case 'ssh-agent':
      return 'ssh-agent'
    case 'default-key':
      return msg('default ~/.ssh key')
    case 'manual-core-ssh-command':
      return 'core.sshCommand / GIT_SSH_COMMAND'
    default:
      return repo.effectiveProfileName ? msg(str`profile "${repo.effectiveProfileName}" or system defaults`) : msg('system defaults')
  }
}
