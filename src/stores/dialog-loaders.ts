import { loggers } from '../utils/logger.ts'
import type { DialogId } from './dialog.store.ts'

const log = loggers.dialog

type DialogLoader = () => Promise<unknown>

/**
 * Dynamic import loaders for dialogs registered in DIALOG_REGISTRY (plus the
 * lazy terminal panel). Keeping these behind `import()` lets Vite code-split
 * heavy dialogs and `@xterm/xterm` out of the initial bundle and defers
 * custom-element registration until first open.
 */
export const DIALOG_LOADERS: Partial<Record<DialogId, DialogLoader>> = {
  // Repo-independent dialogs
  settings: () => import('../components/dialogs/gn-settings-dialog.ts'),
  shortcuts: () => import('../components/dialogs/gn-keyboard-shortcuts-dialog.ts'),
  about: () => import('../components/dialogs/gn-about-dialog.ts'),
  commandPalette: () => import('../components/dialogs/gn-command-palette.ts'),
  workspaceManager: () => import('../components/dialogs/gn-workspace-manager-dialog.ts'),
  systemAccounts: () => import('../components/dialogs/gn-system-accounts-dialog.ts'),
  ssh: () => import('../components/dialogs/gn-ssh-dialog.ts'),
  repoAuth: () => import('../components/dialogs/gn-repo-auth-dialog.ts'),
  profileManager: () => import('../components/dialogs/gn-profile-manager-dialog.ts'),
  migration: () => import('../components/dialogs/gn-migration-dialog.ts'),
  repositoryScan: () => import('../components/dialogs/gn-scan-repositories-dialog.ts'),
  gitHub: () => import('../components/dialogs/gn-github-dialog.ts'),
  gitLab: () => import('../components/dialogs/gn-gitlab-dialog.ts'),
  bitbucket: () => import('../components/dialogs/gn-bitbucket-dialog.ts'),
  azureDevOps: () => import('../components/dialogs/gn-azure-devops-dialog.ts'),
  oidc: () => import('../components/dialogs/gn-oidc-dialog.ts'),
  gitConfig: () => import('../components/dialogs/gn-config-dialog.ts'),

  // Repo-scoped dialogs and lazy panels
  terminalPanel: () => import('../components/panels/gn-terminal-panel.ts'),
  conflict: () => import('../components/dialogs/gn-conflict-resolution-dialog.ts'),
  reflog: () => import('../components/dialogs/gn-reflog-dialog.ts'),
  startAgent: () => import('../components/dialogs/gn-start-agent-dialog.ts'),
  changeFeed: () => import('../components/dialogs/gn-change-feed-dialog.ts'),
  agentSessions: () => import('../components/dialogs/gn-agent-sessions-dialog.ts'),
  checkpoints: () => import('../components/dialogs/gn-checkpoints-dialog.ts'),
  localReview: () => import('../components/dialogs/gn-local-review-dialog.ts'),
  commitComposer: () => import('../components/dialogs/gn-commit-composer-dialog.ts'),
  search: () => import('../components/dialogs/gn-search-dialog.ts'),
  remotes: () => import('../components/dialogs/gn-remote-dialog.ts'),
  clean: () => import('../components/dialogs/gn-clean-dialog.ts'),
  repositoryHealth: () => import('../components/dialogs/gn-repository-health-dialog.ts'),
  bisect: () => import('../components/dialogs/gn-bisect-dialog.ts'),
  submodules: () => import('../components/dialogs/gn-submodule-dialog.ts'),
  worktrees: () => import('../components/dialogs/gn-worktree-dialog.ts'),
  lfs: () => import('../components/dialogs/gn-lfs-dialog.ts'),
  gpg: () => import('../components/dialogs/gn-gpg-dialog.ts'),
  config: () => import('../components/dialogs/gn-config-dialog.ts'),
  credentials: () => import('../components/dialogs/gn-credentials-dialog.ts'),
  hooks: () => import('../components/dialogs/gn-hooks-dialog.ts'),
  jira: () => import('../components/dialogs/gn-jira-dialog.ts'),
  gitignore: () => import('../components/dialogs/gn-gitignore-dialog.ts'),
}

const loadedIds = new Set<DialogId>()
const inFlight = new Map<DialogId, Promise<void>>()

export function isDialogLoaded(id: DialogId): boolean {
  if (!(id in DIALOG_LOADERS)) return true
  return loadedIds.has(id)
}

export function ensureDialogLoaded(id: DialogId): Promise<void> {
  if (isDialogLoaded(id)) return Promise.resolve()
  const existing = inFlight.get(id)
  if (existing) return existing

  const loader = DIALOG_LOADERS[id]
  if (!loader) {
    loadedIds.add(id)
    return Promise.resolve()
  }

  const promise = loader()
    .then(() => {
      loadedIds.add(id)
    })
    .catch(err => {
      log.error(`Failed to load dialog "${id}":`, err)
      throw err
    })
    .finally(() => {
      inFlight.delete(id)
    })

  inFlight.set(id, promise)
  return promise
}
