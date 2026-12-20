/**
 * Error Suggestion Service
 * Maps common Git error messages to user-friendly suggestions with optional action buttons
 */

import type { ToastAction } from '../stores/ui.store.ts'
import { showToast } from './notification.service.ts'

export interface ErrorSuggestion {
  message: string
  action?: ToastAction
}

export interface ErrorContext {
  operation?: string
  branchName?: string
  /** Repo the failing operation ran against. Pinned into any suggested
   *  action, because a toast outlives a repository switch. */
  repoPath?: string
  /** Remote the failing operation was aimed at, when the caller chose one.
   *  Pinned into the suggested action for the same reason `repoPath` is: a
   *  retry that re-resolves the destination can land on a different remote
   *  than the attempt the user is recovering from. */
  remote?: string
  /** Optional structured error code returned by the backend or remote
   *  operation result (e.g., `VS403702`, `MERGE_CONFLICT`). */
  errorCode?: string
}

function extractSshKeyPath(errorMessage: string): string | undefined {
  const match = errorMessage.match(/(?:load key|enter passphrase for key)\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)')/i)
  const keyPath = (match?.[1] ?? match?.[2])?.trim()
  return keyPath || undefined
}

export function getGitHubWorkflowPushSuggestion(errorMessage: string, context?: Pick<ErrorContext, 'repoPath' | 'remote'>): ErrorSuggestion | null {
  const message = errorMessage.toLowerCase()
  if (message.includes('oauth app') && /without\s+[`'"]?workflow[`'"]?\s+scope/.test(message)) {
    return {
      message: 'GitHub requires workflow access for this push. Sign in again to grant it, then retry the push.',
      action: {
        label: 'Sign in again',
        callback: () =>
          window.dispatchEvent(
            new CustomEvent('reauthorize-github-workflows', {
              detail: { repoPath: context?.repoPath, remote: context?.remote },
            }),
          ),
      },
    }
  }
  return null
}

function isServerPushRefusal(msg: string, context?: ErrorContext): boolean {
  if (msg.includes('non-fastforwardable') || msg.includes('not present locally') || /non-fast-?forward/.test(msg) || msg.includes('fetch first')) {
    return false
  }

  return context?.errorCode === 'PUSH_REJECTED_BY_SERVER' || /policy-specified patterns/.test(msg) || /\bvs\d{4,6}\b/.test(msg) || /remote unpack failed/.test(msg) || /pre-receive hook declined/.test(msg) || /\[remote rejected\]/.test(msg)
}

function extractServerRefusalReason(errorMessage: string): string {
  const originalTrimmed = errorMessage.trim()
  if (!originalTrimmed) return ''

  const withoutPrefix = originalTrimmed.replace(/^(?:(?:git error|git push failed):\s*)+/i, '').replace(/^refs\/[^\s:]+:\s*/i, '')

  const normalizedLines = withoutPrefix.replace(/\s+(?=(?:To\s+(?:https?:\/\/|ssh:\/\/|git@|\/|\S+\.git\b)|!\s*\[remote rejected\]|error:\s*failed to push some refs to\b))/g, '\n').split(/\r?\n/)

  const serverLines: string[] = []
  const rejectedReasons: string[] = []

  const addUnique = (target: string[], candidate: string): void => {
    const trimmed = candidate.trim()
    if (!trimmed) return
    const lower = trimmed.toLowerCase()
    if (!target.some(existing => existing.toLowerCase() === lower)) {
      target.push(trimmed)
    }
  }

  for (const rawLine of normalizedLines) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^To\s+\S+$/.test(line)) continue
    if (/^error:\s*failed to push some refs to\b/i.test(line)) continue

    const withoutRemote = line.replace(/^remote:\s*/i, '').trim()
    if (!withoutRemote) continue

    const rejectedMatch = withoutRemote.match(/^!?\s*\[remote rejected\]\s+[^()]*\((.+)\)\s*$/i)
    if (rejectedMatch) {
      addUnique(rejectedReasons, rejectedMatch[1])
      continue
    }

    addUnique(serverLines, withoutRemote)
  }

  const combined = [...serverLines]
  for (const reason of rejectedReasons) {
    const lowerReason = reason.toLowerCase()
    if (!combined.some(existing => existing.toLowerCase().includes(lowerReason))) {
      combined.push(reason)
    }
  }

  return combined.length > 0 ? combined.join(' ') : originalTrimmed
}

function buildServerPushRefusalSuggestion(errorMessage: string): ErrorSuggestion {
  const reason = extractServerRefusalReason(errorMessage)
  const formattedReason = /[.!?]$/.test(reason) ? reason : `${reason}.`
  const lower = `${errorMessage}\n${reason}`.toLowerCase()

  if (lower.includes('author email') || lower.includes('committer email') || lower.includes('policy-specified patterns') || lower.includes('vs403702')) {
    return {
      message: `Push rejected by server policy: ${formattedReason} Update the commit author with an approved email (e.g., git commit --amend --reset-author) and try pushing again.`,
    }
  }

  return {
    message: `Push rejected by the server: ${formattedReason} Pulling will not resolve this; check the server message or branch policies before trying again.`,
  }
}

/**
 * Match a Git error message to a user-friendly suggestion with optional action.
 * Returns null if no suggestion matches.
 */
export function getErrorSuggestion(errorMessage: string, context?: ErrorContext): ErrorSuggestion | null {
  if (!errorMessage) return null

  const workflowSuggestion = getGitHubWorkflowPushSuggestion(errorMessage, context)
  if (workflowSuggestion) return workflowSuggestion

  const msg = errorMessage.toLowerCase()

  // The backend refused because this repository already has a fetch, pull or
  // push in flight (GitdudaError::RemoteOperationInFlight).
  //
  // Kept VERBATIM, and checked FIRST. The backend's wording already names
  // which operation holds the repository and says to retry — and it mentions
  // that an operation which timed out can still be finishing, which is the
  // part the user cannot deduce, because the app's own push/ref locks were
  // released the moment the timeout fired and everything looks idle. Two
  // rules below would otherwise claim it and replace that with something
  // wrong: the timeout rule ("increase the timeout in Settings") and the
  // repository-lock rule ("remove the lock file").
  if (msg.includes('already running for this repository') || msg.includes('remote_operation_in_flight')) {
    return { message: errorMessage }
  }

  // A push the remote refused. libgit2 emits TWO different messages here
  // (push.c:345 and :356) that share no substring, and they mean opposite
  // things:
  //
  //   "…contains commits that are not present locally"  -> someone else pushed
  //   "cannot push non-fastforwardable reference"        -> YOU rewrote history
  //
  // Only the first is a "pull before pushing" situation. Offering Pull Now for
  // the second is worse than saying nothing: pulling merges the pre-amend
  // commits back in, duplicating them and undoing the amend the user just made.
  // Checked FIRST, and on libgit2's exact spelling: "non-fastforwardable" is
  // specifically "the remote tip IS in your object database but is not an
  // ancestor", i.e. you amended or rebased. The git CLI's hyphenated
  // "non-fast-forward" means the opposite (you are behind) and is handled
  // below — the two differ only by those hyphens, so order matters.
  if (msg.includes('fastforwardable')) {
    // A tag that already exists on the remote at another commit fails the same
    // refspec-generic pre-check, and neither pulling nor "newer changes"
    // describes it.
    if (context?.operation === 'push-tag') {
      // "Delete the remote tag first" is a two-step detour (the tag's Delete
      // flow can now do it), and push_tag already implements the force
      // refspec — so offer the one-click recovery instead.
      return {
        message: 'The remote already has this tag at a different commit.',
        action: {
          label: 'Force Push Tag',
          // The remote travels with the tag: the rejected push was aimed at a
          // remote the user picked, and a force retry that re-resolved the
          // destination would move the tag on a DIFFERENT remote and report
          // success.
          callback: () =>
            window.dispatchEvent(
              new CustomEvent('force-push-tag', {
                detail: {
                  tagName: context?.branchName,
                  repoPath: context?.repoPath,
                  remote: context?.remote,
                },
              }),
            ),
        },
      }
    }
    // Deliberately does NOT suggest pulling: that merges the pre-amend commits
    // back in, duplicating them and undoing the amend. Force-with-lease is the
    // safe recovery, and it refuses if the remote moved since the last fetch.
    return {
      message: 'Your local history has diverged from the remote (an amend or rebase). Force-push to replace the remote commits with yours.',
      action: {
        label: 'Force Push',
        callback: () =>
          window.dispatchEvent(
            new CustomEvent('force-push', {
              detail: { repoPath: context?.repoPath },
            }),
          ),
      },
    }
  }

  if (isServerPushRefusal(msg, context)) {
    return buildServerPushRefusalSuggestion(errorMessage)
  }

  if (msg.includes('not present locally') || /non-fast-?forward/.test(msg) || msg.includes('fetch first') || /tip of your current branch is behind/.test(msg) || msg.includes('updates were rejected')) {
    return {
      message: 'Remote has newer changes. Pull before pushing.',
      action: {
        label: 'Pull Now',
        callback: () =>
          window.dispatchEvent(
            new CustomEvent('trigger-pull', {
              // Pinned like force-delete below: the toast outlives a repo switch.
              detail: { repoPath: context?.repoPath },
            }),
          ),
      },
    }
  }

  // Branch not fully merged
  if (msg.includes('not fully merged') || msg.includes('not yet merged')) {
    return {
      message: `Branch is not fully merged. Force delete if you're sure.`,
      action: {
        label: 'Force Delete',
        // repoPath travels with the branch name. The toast outlives a repo
        // switch (8s, and nothing clears toasts on switch), so resolving the
        // repo when the button is clicked force-deleted from whichever tab
        // happened to be active then — discarding unmerged commits in a repo
        // the user never aimed at.
        callback: () =>
          window.dispatchEvent(
            new CustomEvent('force-delete-branch', {
              detail: { branchName: context?.branchName, repoPath: context?.repoPath },
            }),
          ),
      },
    }
  }

  // Rule 1: Host key / MITM protection (fail-closed: no HTTPS fallback, no bypass button)
  if (msg.includes('host key verification failed') || msg.includes('remote host identification has changed') || /offending .* key in/.test(msg)) {
    return {
      message: 'SSH host key verification failed. Confirm the remote server identity and verify ~/.ssh/known_hosts before retrying.',
    }
  }

  // Rule 2: SSH key passphrase required in non-interactive mode (BatchMode)
  if (msg.includes('enter passphrase') || msg.includes('load key') || (msg.includes('passphrase') && (msg.includes('ssh') || msg.includes('key') || msg.includes('batchmode')))) {
    return {
      message: 'This SSH key requires a passphrase and cannot prompt in non-interactive mode. Load it into ssh-agent and retry.',
      action: {
        label: 'Load Key in Agent',
        callback: () =>
          window.dispatchEvent(
            new CustomEvent('add-ssh-key-to-agent', {
              detail: { repoPath: context?.repoPath, keyPath: extractSshKeyPath(errorMessage) },
            }),
          ),
      },
    }
  }

  // Rule 3: Rejected publickey or missing SSH identity file
  if (msg.includes('publickey') || msg.includes('no such identity') || msg.includes('unable to open public key file')) {
    return {
      message: 'SSH key authentication was rejected or the key file could not be found. Check your SSH keys for this remote.',
      action: {
        label: 'Open SSH Keys',
        callback: () =>
          window.dispatchEvent(
            new CustomEvent('open-ssh-dialog', {
              detail: { repoPath: context?.repoPath, remote: context?.remote },
            }),
          ),
      },
    }
  }

  // Rule 4: Unresolved remote host or SSH alias (libgit2 DNS failure, OpenSSH
  // hostname lookup failure, or localized Windows DNS messages like "este host").
  if (msg.includes('failed to resolve address') || msg.includes('could not resolve hostname') || msg.includes('este host') || msg.includes('host not found')) {
    return {
      message: 'Could not resolve the remote host. Check the remote URL or your SSH Host alias in ~/.ssh/config.',
      action: {
        label: 'Open Remotes',
        callback: () =>
          window.dispatchEvent(
            new CustomEvent('open-remote-dialog', {
              detail: { repoPath: context?.repoPath, remote: context?.remote },
            }),
          ),
      },
    }
  }

  // Rule 5: Explicit local security policy blocks (offline_mode / remote_allowlist).
  // Deliberately does NOT match the generic "Operation blocked by security settings"
  // so frontend security-gate errors do not produce a duplicate toast.
  if (msg.includes('offline mode is enabled') || msg.includes('not in your allowlist') || msg.includes('an allowlist is configured')) {
    return {
      message: msg.includes('offline mode is enabled')
        ? 'Offline mode is enabled in Security settings. Disable Offline Mode to allow network operations.'
        : 'Remote operation blocked by your remote allowlist in Security settings. Update the allowlist to allow this remote.',
      action: {
        label: 'Open Security Settings',
        callback: () =>
          window.dispatchEvent(
            new CustomEvent('open-settings', {
              detail: { section: 'security', repoPath: context?.repoPath },
            }),
          ),
      },
    }
  }

  // Rule 6: Generic authentication fallback.
  //
  // "permission denied" alone is NOT enough: it is also what the OS says when a
  // file is read-only or held by another process, so a checkout or merge that
  // failed on a locked file was reported as an auth problem — replacing the
  // real filesystem error with "check your SSH keys" and an Open Settings
  // button. Match it only for operations that actually talk to a remote, or
  // alongside wording only an auth failure produces.
  const isNetworkOp = context?.operation === 'push' || context?.operation === 'pull' || context?.operation === 'fetch' || context?.operation === 'clone' || context?.operation === 'push-tag'
  if (
    // `authenticat` covers BOTH "authentication failed" and libssh2's verb form
    // ("Failed to authenticate SSH session: ..."). Scoping the permission-denied
    // axis accidentally dropped a bare `auth` match that was catching the verb;
    // restoring `auth` wholesale would also match "Author identity unknown",
    // git's message when user.name is unset.
    msg.includes('authenticat') ||
    msg.includes('credentials') ||
    (msg.includes('permission denied') && isNetworkOp)
  ) {
    return {
      message: 'Authentication failed. Check your credentials or SSH keys.',
      action: {
        label: 'Open Settings',
        callback: () =>
          window.dispatchEvent(
            new CustomEvent('open-settings', {
              detail: { section: 'profiles-accounts', repoPath: context?.repoPath },
            }),
          ),
      },
    }
  }

  // Rebase in progress
  if (msg.includes('rebase in progress') || msg.includes('rebase already started')) {
    return {
      message: 'A rebase is already in progress. Resolve or abort it first.',
      action: {
        label: 'Abort Rebase',
        callback: () =>
          window.dispatchEvent(
            new CustomEvent('trigger-abort', {
              // Pinned: aborting discards the in-progress rebase AND any conflict
              // resolution — doing that to whichever tab happens to be active when
              // an 8-second toast is clicked is exactly the bug force-delete had.
              detail: { repoPath: context?.repoPath },
            }),
          ),
      },
    }
  }

  // No upstream branch
  if (msg.includes('no upstream') || msg.includes('no tracking') || msg.includes('does not have a commit checked out') || msg.includes('has no upstream branch')) {
    return {
      message: 'No upstream branch configured. Push with --set-upstream to create one.',
    }
  }

  // Operation timeout
  if (msg.includes('timed out') || msg.includes('operation_timeout')) {
    return {
      message: 'Operation timed out. You can increase the timeout in Settings > Behavior.',
      action: {
        label: 'Open Settings',
        callback: () =>
          window.dispatchEvent(
            new CustomEvent('open-settings', {
              detail: { section: 'behavior', repoPath: context?.repoPath },
            }),
          ),
      },
    }
  }

  // Operation cancelled
  if (msg.includes('operation_cancelled')) {
    return {
      message: 'Operation was cancelled.',
    }
  }

  // git refuses a checkout that would overwrite local changes. libgit2's own
  // wording ("1 conflict prevents checkout") names neither the files nor a way
  // forward, and this path is reachable whenever Auto-Stash on Checkout is off.
  if (/conflicts? prevent(s)? checkout|would be overwritten by checkout/.test(msg)) {
    return {
      message: 'Your local changes would be overwritten by this checkout. Stash or commit them first, or turn on Auto-Stash on Checkout in Settings > Behavior.',
    }
  }

  // Repository lock. Matched on a word boundary: plain `includes('lock')` also
  // matches "blocked", so a security-gate refusal ("Operation blocked by
  // security settings") was diagnosed as a stuck index.lock and sent the user
  // hunting for a file that does not exist.
  if (/\block\b|\blocked\b|index\.lock/.test(msg)) {
    return {
      message: 'Repository is locked by another process. Wait or remove the lock file.',
    }
  }

  return null
}

/**
 * Show an error toast with a suggestion if one matches, otherwise show a fallback message.
 */
export function showErrorWithSuggestion(errorMessage: string, fallbackMessage: string, context?: ErrorContext): void {
  const suggestion = getErrorSuggestion(errorMessage, context)
  if (suggestion) {
    showToast(suggestion.message, 'error', 8000, suggestion.action)
  } else {
    showToast(errorMessage || fallbackMessage, 'error')
  }
}
