/**
 * In-memory local transport history store.
 *
 * Records `remote-transport-used` events per repository strictly in memory
 * (capped at 10 events per repo, zero disk persistence, zero outbound network).
 */

import type { RemoteTransportUsedEvent } from './git/security-credentials.ts'

const MAX_EVENTS_PER_REPO = 10
const MAX_REPOS = 20

const eventsByRepo = new Map<string, RemoteTransportUsedEvent[]>()
const listeners = new Set<() => void>()

function normalizeRepoPath(repoPath: string): string {
  const trimmed = repoPath.trim()
  if (!trimmed) return ''
  const unified = trimmed.replace(/\\/g, '/')
  const stripped = unified.replace(/\/+$/, '')
  if (!stripped && unified.startsWith('/')) return '/'
  return stripped.toLowerCase()
}

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch (err) {
      console.error('Transport history listener failed:', err)
    }
  }
}

/**
 * Record a local `remote-transport-used` event in memory (newest first, max 10 per repo).
 */
export function recordTransportEvent(event: RemoteTransportUsedEvent): void {
  const key = normalizeRepoPath(event.repoPath)
  if (!key) return

  const existing = eventsByRepo.get(key) ?? []
  const next = [event, ...existing].slice(0, MAX_EVENTS_PER_REPO)
  // Refresh LRU position and cap total tracked repositories
  eventsByRepo.delete(key)
  while (eventsByRepo.size >= MAX_REPOS) {
    const oldestKey = eventsByRepo.keys().next().value
    if (oldestKey === undefined) break
    eventsByRepo.delete(oldestKey)
  }
  eventsByRepo.set(key, next)
  notifyListeners()
}

/**
 * Get the most recent recorded transport event for a repository (optionally filtered by remote).
 */
export function getLatestTransportEvent(repoPath: string, remoteName?: string): RemoteTransportUsedEvent | null {
  const key = normalizeRepoPath(repoPath)
  if (!key) return null

  const events = eventsByRepo.get(key)
  if (!events || events.length === 0) return null
  eventsByRepo.delete(key)
  eventsByRepo.set(key, events)

  if (remoteName !== undefined) {
    return events.find(event => event.remoteName === remoteName) ?? null
  }
  return events[0] ?? null
}

/**
 * Get up to 10 recent recorded transport events for a repository (newest first).
 */
export function getRepoTransportEvents(repoPath: string): RemoteTransportUsedEvent[] {
  const key = normalizeRepoPath(repoPath)
  if (!key) return []

  const events = eventsByRepo.get(key)
  if (!events) return []
  eventsByRepo.delete(key)
  eventsByRepo.set(key, events)
  return [...events]
}

/**
 * Subscribe to history store updates. Returns an unsubscribe function.
 */
export function subscribeTransportHistory(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Clear recorded in-memory transport events (all repositories or a specific repository).
 */
export function clearTransportHistory(repoPath?: string): void {
  if (repoPath !== undefined) {
    const key = normalizeRepoPath(repoPath)
    if (!key || !eventsByRepo.has(key)) return
    eventsByRepo.delete(key)
    notifyListeners()
    return
  }

  if (eventsByRepo.size === 0) return
  eventsByRepo.clear()
  notifyListeners()
}

/**
 * Format a backend fallback reason code into a concise human-readable label.
 */
export function formatFallbackReason(reason: string | null): string {
  switch (reason) {
    case 'publickey_denied':
      return 'SSH key rejected (publickey)'
    case 'no_ssh_credentials':
      return 'no SSH credentials found'
    case 'explicit_https_profile_policy':
      return 'Profile HTTPS policy'
    case null:
    case '':
      return 'automatic fallback'
    default:
      return reason.replace(/_/g, ' ')
  }
}
