import { hasAccountToken } from '../services/credential.service.ts'
import {
  getDefaultUnifiedProfile,
  getRepositoryProfile,
  selectDefaultGlobalAccount,
  selectProfilePreferredAccount,
  unifiedProfileStore,
} from '../stores/unified-profile.store.ts'
import type { IntegrationType } from '../types/unified-profile.types.ts'

export function detectRemoteProvider(url: string): IntegrationType | null {
  const lower = url.toLowerCase()
  if (lower.includes('github.com')) return 'github'
  if (lower.includes('gitlab')) return 'gitlab'
  if (lower.includes('dev.azure.com') || lower.includes('visualstudio.com')) return 'azure-devops'
  if (lower.includes('bitbucket.org')) return 'bitbucket'
  return null
}

export async function resolveRepositoryHasProfileToken(repoPath: string, remoteUrl: string): Promise<boolean | undefined> {
  const state = unifiedProfileStore.getState()
  if (state.accounts.length === 0) {
    return undefined
  }
  const profile = getRepositoryProfile(repoPath) ?? state.activeProfile ?? getDefaultUnifiedProfile()
  const provider = detectRemoteProvider(remoteUrl)
  if (!provider) return false

  const account = profile ? selectProfilePreferredAccount(profile.id, provider) : selectDefaultGlobalAccount(provider)
  if (!account) return false

  if (state.accountConnectionStatus[account.id]?.status === 'connected') {
    return true
  }
  try {
    return await hasAccountToken(account.integrationType, account.id)
  } catch {
    return false
  }
}
