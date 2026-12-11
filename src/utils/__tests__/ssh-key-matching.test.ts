/**
 * Unit tests for SSH public key normalization and cross-referencing helpers.
 */

import { expect } from '@open-wc/testing'
import type { GitHubSshKey } from '../../services/git/providers.ts'
import { extractAgentFingerprints, matchKeyInGitHub, normalizePublicKeyMaterial } from '../ssh-key-matching.ts'

describe('ssh-key-matching', () => {
  describe('normalizePublicKeyMaterial', () => {
    it('extracts <type> <base64> and drops trailing comments', () => {
      expect(normalizePublicKeyMaterial('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 user@laptop')).to.equal('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5')
      expect(normalizePublicKeyMaterial('  ssh-rsa   AAAAB3NzaC1yc2EAAA==   work key with spaces  ')).to.equal('ssh-rsa AAAAB3NzaC1yc2EAAA==')
      expect(normalizePublicKeyMaterial('ecdsa-sha2-nistp256 AAAAE2VjZHNh')).to.equal('ecdsa-sha2-nistp256 AAAAE2VjZHNh')
      expect(normalizePublicKeyMaterial('sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5')).to.equal('sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5')
    })

    it('returns null for empty, missing material, or malformed inputs', () => {
      expect(normalizePublicKeyMaterial(null)).to.be.null
      expect(normalizePublicKeyMaterial(undefined)).to.be.null
      expect(normalizePublicKeyMaterial('')).to.be.null
      expect(normalizePublicKeyMaterial('   ')).to.be.null
      expect(normalizePublicKeyMaterial('ssh-ed25519')).to.be.null
      expect(normalizePublicKeyMaterial('notakey AAAAC3NzaC1lZDI1NTE5')).to.be.null
      expect(normalizePublicKeyMaterial('ssh ed25519 AAAAC3')).to.be.null
      expect(normalizePublicKeyMaterial('ssh-ed25519 !!!not-base64!!!')).to.be.null
    })
  })

  describe('extractAgentFingerprints', () => {
    it('extracts SHA256 fingerprints from ssh-add -l lines and skips non-key lines', () => {
      const lines = [
        '256 SHA256:abcDEF123+/= user@laptop (ED25519)',
        '4096 SHA256:xyz987+0/1== (RSA)',
        'The agent has no identities.',
        '2048 MD5:01:23:45:67 user@legacy (RSA)',
        '',
      ]
      expect(extractAgentFingerprints(lines)).to.deep.equal(['SHA256:abcDEF123+/=', 'SHA256:xyz987+0/1=='])
      expect(extractAgentFingerprints([])).to.deep.equal([])
    })
  })

  describe('matchKeyInGitHub', () => {
    const githubKeys: GitHubSshKey[] = [
      {
        id: 101,
        key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWorkKey',
        title: 'Work Laptop',
        createdAt: '2026-01-01T00:00:00Z',
        readOnly: true,
      },
      {
        id: 102,
        key: 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQAB github-comment@host',
        title: 'Desktop RSA',
        createdAt: null,
        readOnly: null,
      },
    ]

    it('matches keys by <type> <base64> regardless of comment differences', () => {
      const match = matchKeyInGitHub('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWorkKey local-user@my-pc', githubKeys)
      expect(match).to.equal(githubKeys[0])

      const matchWithDifferentComment = matchKeyInGitHub('ssh-rsa AAAAB3NzaC1yc2EAAAADAQAB another@comment', githubKeys)
      expect(matchWithDifferentComment).to.equal(githubKeys[1])
    })

    it('returns null when there is no match or local key is invalid', () => {
      expect(matchKeyInGitHub('ssh-ed25519 AAAAC3UnknownKey user@pc', githubKeys)).to.be.null
      expect(matchKeyInGitHub('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWorkKey', [])).to.be.null
      expect(matchKeyInGitHub(null, [
        ...githubKeys,
        { id: 103, key: 'not-a-valid-key', title: 'Broken', createdAt: null, readOnly: null },
      ])).to.be.null
    })
  })
})
