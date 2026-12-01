/**
 * Repository Open Service
 *
 * The single way a repository path becomes an open tab. The welcome screen,
 * the window drop handler and the scan results list all go through here, so
 * tabs, persistence and the recent list stay in step no matter which entry
 * point the user used — and so an already-open repository focuses its tab
 * instead of being opened twice.
 */

import { openRepository } from './git.service.ts';
import { searchIndexService } from './search-index.service.ts';
import { showToast } from './notification.service.ts';
import { repositoryStore } from '../stores/index.ts';
import { samePath } from '../utils/path-compare.ts';

export type OpenRepositoryStatus = 'opened' | 'already-open' | 'error';

export interface OpenRepositoryOutcome {
  path: string;
  status: OpenRepositoryStatus;
  /** Repository name, once it is known (opened or already open). */
  name?: string;
  /** Set only for `error`. */
  message?: string;
}

export interface OpenRepositoriesBatchOutcome {
  opened: OpenRepositoryOutcome[];
  alreadyOpen: OpenRepositoryOutcome[];
  failures: OpenRepositoryOutcome[];
}

function baseName(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).pop() ?? path;
}

/**
 * Open `path` as a repository tab.
 *
 * Never throws: every failure comes back as an `error` outcome carrying the
 * message, so batch callers (a multi-path drop, a scan result selection) can
 * report a summary instead of one toast per path. The store's `error` field is
 * still written for parity with the rest of the app, but it has no render sink
 * — callers MUST surface `message` themselves.
 */
export async function openRepositoryPath(
  path: string,
  options?: { activate?: boolean },
): Promise<OpenRepositoryOutcome> {
  const store = repositoryStore.getState();

  // Focus, never duplicate: addRepository would activate the existing tab
  // anyway, but going through it would also re-run the index build and reorder
  // the recent list for a repository that is already right there.
  const existing = store.openRepositories.find((repo) => samePath(repo.repository.path, path));
  if (existing) {
    if (options?.activate !== false) {
      store.setActiveByPath(existing.repository.path);
    }
    return {
      path: existing.repository.path,
      status: 'already-open',
      name: existing.repository.name,
    };
  }

  store.setLoading(true);
  try {
    const result = await openRepository({ path });
    if (result.success && result.data) {
      store.addRepository(result.data, options);
      // Build the search index in the background (non-blocking).
      searchIndexService.buildIndex(result.data.path);
      return { path: result.data.path, status: 'opened', name: result.data.name };
    }
    const message = result.error?.message ?? 'Failed to open repository';
    store.setError(message);
    return { path, status: 'error', message };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    store.setError(message);
    return { path, status: 'error', message };
  } finally {
    repositoryStore.getState().setLoading(false);
  }
}

/**
 * Open multiple repository paths sequentially, deduplicating equivalent paths
 * with `samePath`, continuing past individual failures, and activating only
 * the final valid repository once at the end of a multi-item batch.
 */
export async function openRepositoryPaths(paths: string[]): Promise<OpenRepositoriesBatchOutcome> {
  const uniquePaths: string[] = [];
  for (const p of paths) {
    if (!p || !p.trim()) continue;
    if (!uniquePaths.some((seen) => samePath(seen, p))) {
      uniquePaths.push(p);
    }
  }

  const opened: OpenRepositoryOutcome[] = [];
  const alreadyOpen: OpenRepositoryOutcome[] = [];
  const failures: OpenRepositoryOutcome[] = [];

  if (uniquePaths.length === 0) {
    return { opened, alreadyOpen, failures };
  }

  const isBatch = uniquePaths.length > 1;
  for (const path of uniquePaths) {
    const outcome = isBatch
      ? await openRepositoryPath(path, { activate: false })
      : await openRepositoryPath(path);

    if (outcome.status === 'opened') {
      opened.push(outcome);
    } else if (outcome.status === 'already-open') {
      alreadyOpen.push(outcome);
    } else {
      failures.push(outcome);
    }
  }

  if (isBatch) {
    const lastPath = opened.at(-1)?.path ?? alreadyOpen.at(-1)?.path;
    if (lastPath) {
      repositoryStore.getState().setActiveByPath(lastPath);
    }
  }

  return { opened, alreadyOpen, failures };
}

/**
 * Report the outcome of `openRepositoryPaths` via in-app toasts.
 * Single-item outcomes preserve single-repo behavior (silent on success/already-open,
 * single error toast on failure). Multi-item batches emit summary and per-failure toasts.
 */
export function reportOpenRepositoriesOutcome(
  outcome: OpenRepositoriesBatchOutcome,
  fallbackErrorMessage = 'Failed to open repository',
): void {
  const totalProcessed =
    outcome.opened.length + outcome.alreadyOpen.length + outcome.failures.length;

  if (totalProcessed <= 0) {
    return;
  }

  if (totalProcessed === 1) {
    if (outcome.failures.length === 1) {
      showToast(outcome.failures[0].message ?? fallbackErrorMessage, 'error');
    }
    return;
  }

  if (outcome.failures.length > 0) {
    if (outcome.opened.length > 0) {
      showToast(
        `Opened ${outcome.opened.length} of ${totalProcessed} repositories`,
        'warning',
      );
    }
    for (const failure of outcome.failures) {
      showToast(
        `${baseName(failure.path)}: ${failure.message ?? fallbackErrorMessage}`,
        'error',
      );
    }
  } else if (outcome.opened.length > 0) {
    showToast(
      outcome.opened.length === 1
        ? 'Opened 1 repository'
        : `Opened ${outcome.opened.length} repositories`,
      'success',
    );
  } else if (outcome.alreadyOpen.length > 0) {
    showToast(
      outcome.alreadyOpen.length === 1
        ? 'That repository is already open'
        : `${outcome.alreadyOpen.length} repositories are already open`,
      'info',
    );
  }
}
