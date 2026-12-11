/**
 * Pure helpers to cross-reference an SSH public key between disk, the
 * ssh-agent and the GitHub account. No I/O, no i18n — callers own the copy.
 */

import type { GitHubSshKey } from '../services/git/providers.ts'

const SHA256_FINGERPRINT = /SHA256:[A-Za-z0-9+/]+=*/

/**
 * Reduce a public key to `<type> <base64>`, dropping any trailing comment.
 * Returns null when the input does not look like an OpenSSH public key.
 */
export function normalizePublicKeyMaterial(pubKey: string | null | undefined): string | null {
  if (!pubKey) return null
  const [keyType, material] = pubKey.trim().split(/\s+/)
  if (!keyType || !material) return null
  if (!/^(ssh-|ecdsa-sha2-|sk-)[A-Za-z0-9@.-]+$/.test(keyType) || !/^[A-Za-z0-9+/]+=*$/.test(material)) return null
  return `${keyType} ${material}`
}

/** Extract the `SHA256:...` fingerprints from `ssh-add -l` output lines. */
export function extractAgentFingerprints(agentLines: readonly string[]): string[] {
  const fingerprints: string[] = []
  for (const line of agentLines) {
    const match = SHA256_FINGERPRINT.exec(line)
    if (match) fingerprints.push(match[0])
  }
  return fingerprints
}

/**
 * Find the GitHub key whose `<type> <base64>` matches the local public key
 * (comments are ignored on both sides). Returns null when there is no match.
 */
export function matchKeyInGitHub(localPublicKey: string | null | undefined, githubKeys: readonly GitHubSshKey[]): GitHubSshKey | null {
  const local = normalizePublicKeyMaterial(localPublicKey)
  if (!local) return null
  return githubKeys.find(key => normalizePublicKeyMaterial(key.key) === local) ?? null
}
