import type { UnlistenFn } from '@tauri-apps/api/event'
import type { CommandResult } from '../types/api.types.ts'
import type { IntegrationType } from '../types/integration-accounts.types.ts'
import { blockedResult, checkNetworkPermission, cloneUrlHost, isLocalRemoteTarget, surfaceBackendRefusal } from './git/shared.ts'
import { invokeCommand, listenToEvent } from './tauri-api.ts'

/** Tauri event name emitted during interactive CLI web/device-flow logins. */
export const SYSTEM_CLI_LOGIN_EVENT = 'system-cli-login-event'

/** Identifier for a supported system Git CLI provider. */
export type SystemCliProviderId = 'github' | (string & {})

export interface SystemCliProviderInfo {
  id: SystemCliProviderId
  displayName: string
  cliName: string
  installUrl: string
  defaultHost: string
  supportsWebLogin: boolean
  supportsTokenLogin: boolean
  supportsSwitchActive: boolean
  integrationType: IntegrationType | null
}

export type SystemCliAccountState = 'authenticated' | 'invalid'

export interface SystemCliAccount {
  host: string
  username: string
  active: boolean
  gitProtocol: string | null
  tokenSource: string | null
  /** Masked token preview provided by the CLI; never a raw secret. */
  tokenPreview: string | null
  scopes: string[]
  state: SystemCliAccountState
  errorMessage: string | null
}

export interface SystemCliProviderStatus {
  info: SystemCliProviderInfo
  installed: boolean
  version: string | null
  accounts: SystemCliAccount[]
  error: string | null
}

export interface SystemCliWebLoginStarted {
  sessionId: string
  providerId: SystemCliProviderId
  host: string
  gitProtocol: string
}

export type SystemCliLoginEventStatus = 'code_ready' | 'completed' | 'failed' | 'cancelled'

export interface SystemCliLoginEvent {
  sessionId: string
  providerId: SystemCliProviderId
  host: string
  status: SystemCliLoginEventStatus
  oneTimeCode: string | null
  verificationUrl: string | null
  message: string | null
}

export interface SystemGitCredentialEntry {
  host: string
  protocol: string
  username: string | null
  hasCredential: boolean
  error: string | null
}

export interface SystemGitCredentialOverview {
  configuredHelpers: string[]
  gcmAvailable: boolean
  gcmVersion: string | null
  entries: SystemGitCredentialEntry[]
}

function normalizeOutboundUrl(host: unknown, protocol = 'https'): string | null {
  if (typeof host !== 'string') return null
  const trimmed = host.trim()
  if (!trimmed) return null
  if (trimmed.includes('://')) return trimmed
  const scheme = typeof protocol === 'string' && protocol.trim().toLowerCase() === 'http' ? 'http' : 'https'
  return `${scheme}://${trimmed}`
}

async function guardOutboundHost(operation: string, host: unknown, protocol = 'https'): Promise<boolean> {
  const displayHost = typeof host === 'string' && host.trim() ? host.trim() : undefined
  const targetUrl = normalizeOutboundUrl(host, protocol)
  return checkNetworkPermission(operation, null, displayHost, targetUrl, undefined, 'host')
}

/** Detect installed system Git CLI providers and list their accounts. */
export async function listSystemCliProviders(): Promise<CommandResult<SystemCliProviderStatus[]>> {
  return invokeCommand<SystemCliProviderStatus[]>('list_system_cli_providers', {})
}

/** Switch the active account for a system Git CLI provider. */
export async function switchSystemCliAccount(providerId: SystemCliProviderId, host: string, username: string): Promise<CommandResult<void>> {
  return invokeCommand<void>('switch_system_cli_account', {
    providerId,
    host,
    username,
  })
}

/** Authenticate a system Git CLI provider using a personal access token via stdin. */
export async function loginSystemCliWithToken(providerId: SystemCliProviderId, host: string, gitProtocol: string, token: string): Promise<CommandResult<void>> {
  if (!(await guardOutboundHost('CLI token login', host))) {
    return blockedResult()
  }
  return surfaceBackendRefusal(
    await invokeCommand<void>('login_system_cli_with_token', {
      providerId,
      host,
      gitProtocol,
      token,
    }),
  )
}

/** Start an interactive browser/device-flow login session for a system Git CLI provider. */
export async function startSystemCliWebLogin(providerId: SystemCliProviderId, host: string, gitProtocol: string): Promise<CommandResult<SystemCliWebLoginStarted>> {
  if (!(await guardOutboundHost('CLI web login', host))) {
    return blockedResult()
  }
  return surfaceBackendRefusal(
    await invokeCommand<SystemCliWebLoginStarted>('start_system_cli_web_login', {
      providerId,
      host,
      gitProtocol,
    }),
  )
}

/** Cancel an active system CLI web/device-flow login session. */
export async function cancelSystemCliLogin(sessionId: string): Promise<CommandResult<boolean>> {
  return invokeCommand<boolean>('cancel_system_cli_login', { sessionId })
}

/** Log out an account from a system Git CLI provider. */
export async function logoutSystemCliAccount(providerId: SystemCliProviderId, host: string, username: string): Promise<CommandResult<void>> {
  if (!(await guardOutboundHost('CLI account logout', host))) {
    return blockedResult()
  }
  return surfaceBackendRefusal(
    await invokeCommand<void>('logout_system_cli_account', {
      providerId,
      host,
      username,
    }),
  )
}

/** Inspect global Git credential helpers and stored HTTPS credentials across known hosts. */
export async function getSystemGitCredentialOverview(knownHosts: string[] = []): Promise<CommandResult<SystemGitCredentialOverview>> {
  return invokeCommand<SystemGitCredentialOverview>('get_system_git_credential_overview', {
    knownHosts: Array.isArray(knownHosts) ? knownHosts : [],
  })
}

/** Inspect stored credentials for a specific custom host and protocol without returning passwords. */
export async function inspectSystemGitCredential(host: string, protocol = 'https'): Promise<CommandResult<SystemGitCredentialEntry>> {
  if (!(await guardOutboundHost('inspect system Git credential', host, protocol))) {
    return blockedResult()
  }
  return surfaceBackendRefusal(
    await invokeCommand<SystemGitCredentialEntry>('inspect_system_git_credential', {
      host,
      protocol,
    }),
  )
}

/** Save or update a global Git HTTPS credential via `git credential approve`. */
export async function saveSystemGitCredential(host: string, username: string, password: string, protocol = 'https'): Promise<CommandResult<void>> {
  return invokeCommand<void>('save_system_git_credential', {
    host,
    username,
    password,
    protocol,
  })
}

/** Erase a global Git HTTPS credential via `git credential reject`. */
export async function eraseSystemGitCredential(host: string, username?: string, protocol = 'https'): Promise<CommandResult<void>> {
  return invokeCommand<void>('erase_system_git_credential', {
    host,
    username: username ?? null,
    protocol,
  })
}

/** Subscribe to progress/completion events for background CLI web/device-flow logins. */
export async function onSystemCliLoginEvent(handler: (event: SystemCliLoginEvent) => void): Promise<UnlistenFn> {
  return listenToEvent<SystemCliLoginEvent>(SYSTEM_CLI_LOGIN_EVENT, handler)
}

/** Extract unique, normalized hostnames from a list of repository remote URLs. */
export function extractHostsFromRemoteUrls(remoteUrls: readonly string[]): string[] {
  if (!Array.isArray(remoteUrls)) return []
  const seen = new Set<string>()
  const hosts: string[] = []

  for (const raw of remoteUrls) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || isLocalRemoteTarget(trimmed)) continue

    let host: string | null = null
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        host = new URL(trimmed).host.toLowerCase()
      } catch {
        host = null
      }
    } else {
      host = cloneUrlHost(trimmed)
    }

    if (host && !seen.has(host)) {
      seen.add(host)
      hosts.push(host)
    }
  }

  return hosts
}
