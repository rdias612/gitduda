// ── Tauri mock (must be set before any imports) ────────────────────────────
const invokeCallArgs: Array<{ command: string; args: Record<string, unknown> }> = [];
const mockResponses: Record<string, (args: Record<string, unknown>) => unknown> = {};

let cbId = 0;
const tauriInternals = {
  invoke: (command: string, args?: Record<string, unknown>) => {
    invokeCallArgs.push({ command, args: args ?? {} });
    const handler = mockResponses[command];
    try {
      return Promise.resolve(handler ? handler(args ?? {}) : null);
    } catch (err) {
      return Promise.reject(err);
    }
  },
  transformCallback: () => cbId++,
};
(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = tauriInternals;
(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = tauriInternals;

// ── Imports (after Tauri mock) ─────────────────────────────────────────────
import { expect } from '@open-wc/testing';
import {
  openRepositoryPath,
  openRepositoryPaths,
  reportOpenRepositoriesOutcome,
  type OpenRepositoriesBatchOutcome,
} from '../repository-open.service.ts';
import { repositoryStore, uiStore } from '../../stores/index.ts';
import type { Repository } from '../../types/git.types.ts';

function mockRepo(path: string, name?: string): Repository {
  const derivedName = name ?? (path.split(/[/\\]/).filter(Boolean).pop() || 'repo');
  return {
    path,
    name: derivedName,
    isValid: true,
    isBare: false,
    headRef: 'main',
    detachedHeadOid: null,
    state: 'clean',
    isShallow: false,
    isPartialClone: false,
    cloneFilter: null,
  };
}

describe('repository-open.service', () => {
  beforeEach(() => {
    invokeCallArgs.length = 0;
    for (const key of Object.keys(mockResponses)) {
      delete mockResponses[key];
    }
    uiStore.setState({ toasts: [] });
    repositoryStore.getState().reset();
  });

  describe('openRepositoryPaths', () => {
    it('opens multiple valid repositories in batch, deduplicates via samePath, and activates only the final tab', async () => {
      mockResponses['open_repository'] = (args) => {
        const raw = args.path as string;
        // Simulate git normalizing backslashes to forward slashes on Windows
        const canonical = raw.replace(/\\/g, '/').replace(/\/+$/, '');
        return mockRepo(canonical);
      };

      const activeTransitions: number[] = [];
      const unsubscribe = repositoryStore.subscribe((state, prevState) => {
        if (state.activeIndex !== prevState.activeIndex) {
          activeTransitions.push(state.activeIndex);
        }
      });

      let outcome: OpenRepositoriesBatchOutcome;
      try {
        outcome = await openRepositoryPaths([
          'C:\\work\\repo',
          'C:/work/repo',
          'c:\\work\\repo\\',
          '/repos/beta',
          '/repos/gamma',
        ]);
      } finally {
        unsubscribe();
      }

      const openCalls = invokeCallArgs.filter((c) => c.command === 'open_repository');
      expect(openCalls.map((c) => c.args.path)).to.deep.equal([
        'C:\\work\\repo',
        '/repos/beta',
        '/repos/gamma',
      ]);

      expect(outcome.opened.map((o) => o.path)).to.deep.equal([
        'C:/work/repo',
        '/repos/beta',
        '/repos/gamma',
      ]);
      expect(outcome.alreadyOpen).to.deep.equal([]);
      expect(outcome.failures).to.deep.equal([]);

      const state = repositoryStore.getState();
      expect(state.openRepositories.map((r) => r.repository.path)).to.deep.equal([
        'C:/work/repo',
        '/repos/beta',
        '/repos/gamma',
      ]);
      expect(state.activeIndex).to.equal(2);
      expect(state.getActiveRepository()?.repository.path).to.equal('/repos/gamma');
      // Only one activation at the end of the batch — no intermediate tab switches
      expect(activeTransitions).to.deep.equal([2]);
    });

    it('handles partial failures without aborting the batch and reports post-dedupe counts', async () => {
      mockResponses['open_repository'] = (args) => {
        const path = args.path as string;
        if (path.includes('broken')) {
          throw new Error('not a git repository');
        }
        return mockRepo(path);
      };

      const outcome = await openRepositoryPaths([
        '/repos/alpha',
        '/repos/alpha',
        'C:\\work\\broken\\',
        '/repos/omega',
      ]);

      expect(outcome.opened.map((o) => o.path)).to.deep.equal([
        '/repos/alpha',
        '/repos/omega',
      ]);
      expect(outcome.alreadyOpen).to.deep.equal([]);
      expect(outcome.failures).to.deep.equal([
        {
          path: 'C:\\work\\broken\\',
          status: 'error',
          message: 'not a git repository',
        },
      ]);

      // Valid repos remain open and the last valid one is active
      const state = repositoryStore.getState();
      expect(state.openRepositories.map((r) => r.repository.path)).to.deep.equal([
        '/repos/alpha',
        '/repos/omega',
      ]);
      expect(state.getActiveRepository()?.repository.path).to.equal('/repos/omega');

      reportOpenRepositoriesOutcome(outcome);
      const toasts = uiStore.getState().toasts;
      expect(toasts).to.have.lengthOf(2);
      expect(toasts[0].type).to.equal('warning');
      expect(toasts[0].message).to.equal('Opened 2 of 3 repositories');
      expect(toasts[1].type).to.equal('error');
      expect(toasts[1].message).to.equal('broken: not a git repository');
    });

    it('detects already-open repositories via samePath (\\ vs /) without duplicating tabs', async () => {
      repositoryStore.getState().addRepository(mockRepo('C:/work/existing', 'existing'));

      mockResponses['open_repository'] = (args) => mockRepo(args.path as string);

      const outcome = await openRepositoryPaths([
        'C:\\work\\existing\\',
        '/repos/fresh',
      ]);

      const openCalls = invokeCallArgs.filter((c) => c.command === 'open_repository');
      expect(openCalls.map((c) => c.args.path)).to.deep.equal(['/repos/fresh']);

      expect(outcome.alreadyOpen).to.deep.equal([
        { path: 'C:/work/existing', status: 'already-open', name: 'existing' },
      ]);
      expect(outcome.opened).to.deep.equal([
        { path: '/repos/fresh', status: 'opened', name: 'fresh' },
      ]);
      expect(outcome.failures).to.deep.equal([]);

      const state = repositoryStore.getState();
      expect(state.openRepositories).to.have.lengthOf(2);
      expect(state.getActiveRepository()?.repository.path).to.equal('/repos/fresh');
    });

    it('focuses an already-open tab via existing.repository.path when activate is not false', async () => {
      repositoryStore.getState().addRepository(mockRepo('C:/work/first', 'first'));
      repositoryStore.getState().addRepository(mockRepo('C:/work/second', 'second'));
      expect(repositoryStore.getState().activeIndex).to.equal(1);

      const single = await openRepositoryPath('C:\\work\\first');
      expect(single).to.deep.equal({
        path: 'C:/work/first',
        status: 'already-open',
        name: 'first',
      });
      expect(repositoryStore.getState().activeIndex).to.equal(0);

      // With { activate: false } it should not change activeIndex
      const silent = await openRepositoryPath('C:\\work\\second', { activate: false });
      expect(silent).to.deep.equal({
        path: 'C:/work/second',
        status: 'already-open',
        name: 'second',
      });
      expect(repositoryStore.getState().activeIndex).to.equal(0);
    });

    it('returns empty outcome without toasts when given empty or whitespace-only paths', async () => {
      const outcome = await openRepositoryPaths(['', '   ']);
      expect(outcome).to.deep.equal({ opened: [], alreadyOpen: [], failures: [] });

      reportOpenRepositoriesOutcome(outcome);
      expect(uiStore.getState().toasts).to.have.lengthOf(0);
    });
  });

  describe('single-selection compatibility & toast reporting', () => {
    it('stays silent on single success even when input array had duplicates and empty strings', async () => {
      mockResponses['open_repository'] = (args) => mockRepo(args.path as string);

      const outcome = await openRepositoryPaths(['', 'C:\\work\\solo', 'C:/work/solo', '']);
      expect(outcome.opened).to.have.lengthOf(1);
      expect(outcome.alreadyOpen).to.have.lengthOf(0);
      expect(outcome.failures).to.have.lengthOf(0);
      expect(repositoryStore.getState().activeIndex).to.equal(0);

      reportOpenRepositoriesOutcome(outcome);
      expect(uiStore.getState().toasts).to.have.lengthOf(0);
    });

    it('emits a single error toast on single failure', async () => {
      mockResponses['open_repository'] = () => {
        throw new Error('directory does not exist');
      };

      const outcome = await openRepositoryPaths(['/missing/repo', '']);
      expect(outcome.failures).to.have.lengthOf(1);

      reportOpenRepositoriesOutcome(outcome);
      const toasts = uiStore.getState().toasts;
      expect(toasts).to.have.lengthOf(1);
      expect(toasts[0].type).to.equal('error');
      expect(toasts[0].message).to.equal('directory does not exist');
    });

    it('emits success toast for multiple newly opened repositories', async () => {
      mockResponses['open_repository'] = (args) => mockRepo(args.path as string);

      const outcome = await openRepositoryPaths(['/repos/one', '/repos/two']);
      reportOpenRepositoriesOutcome(outcome);

      const toasts = uiStore.getState().toasts;
      expect(toasts).to.have.lengthOf(1);
      expect(toasts[0].type).to.equal('success');
      expect(toasts[0].message).to.equal('Opened 2 repositories');
    });

    it('emits info toast when all repositories in a batch are already open', async () => {
      repositoryStore.getState().addRepository(mockRepo('/repos/one', 'one'));
      repositoryStore.getState().addRepository(mockRepo('/repos/two', 'two'));

      const outcome = await openRepositoryPaths(['/repos/one', '/repos/two']);
      expect(outcome.alreadyOpen).to.have.lengthOf(2);
      // Still focuses the final already-open repository
      expect(repositoryStore.getState().getActiveRepository()?.repository.path).to.equal(
        '/repos/two',
      );

      reportOpenRepositoriesOutcome(outcome);
      const toasts = uiStore.getState().toasts;
      expect(toasts).to.have.lengthOf(1);
      expect(toasts[0].type).to.equal('info');
      expect(toasts[0].message).to.equal('2 repositories are already open');
    });

    it('extracts baseName cleanly for POSIX paths with trailing slash on failure', async () => {
      mockResponses['open_repository'] = () => {
        throw new Error('bad repo');
      };

      const outcome = await openRepositoryPaths(['/tmp/one/', '/tmp/two/']);
      reportOpenRepositoriesOutcome(outcome, 'Fallback');

      const toasts = uiStore.getState().toasts;
      expect(toasts).to.have.lengthOf(2);
      expect(toasts[0]).to.include({ type: 'error', message: 'one: bad repo' });
      expect(toasts[1]).to.include({ type: 'error', message: 'two: bad repo' });
    });
  });
});
