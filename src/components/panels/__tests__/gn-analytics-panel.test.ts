type ActivityArgs = {
  path: string;
  refName: string;
  dateFrom: string;
  dateTo: string;
};

type MockActivity = (args: ActivityArgs) => Promise<unknown>;

let callbackId = 0;
const activityRequests: ActivityArgs[] = [];
let mockActivity: MockActivity;

(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args: ActivityArgs) => {
    if (command !== 'get_repository_activity') return Promise.resolve(null);
    activityRequests.push(args);
    return mockActivity(args);
  },
  transformCallback: () => callbackId++,
};

import { expect, fixture, html, waitUntil } from '@open-wc/testing';
import type { GnAnalyticsPanel } from '../gn-analytics-panel.ts';
import '../gn-analytics-panel.ts';

const repositoryPath = '/test/repo';
const mainRef = 'refs/heads/main';
const otherRef = 'refs/heads/feature';
const activity = {
  commitCount: 24,
  authorCount: 3,
  fileCount: 6,
  dailyCounts: [{ date: '2026-05-17', commits: 24 }],
  topFiles: [{ path: 'src/main.ts', commits: 12 }],
  inventory: { branchCount: 3, tagCount: 2, trackedFiles: 25, trackedBytes: 1_200_000 },
  truncated: false,
};

function renderPanel(path: string | null = repositoryPath, active = true) {
  return fixture<GnAnalyticsPanel>(html`
    <gn-analytics-panel
      .repositoryPath=${path}
      .branchName=${'main'}
      .branchRef=${mainRef}
      .active=${active}
    ></gn-analytics-panel>
  `);
}

function stats(panel: GnAnalyticsPanel): string[] {
  return [...panel.shadowRoot!.querySelectorAll('.stat-value')].map((node) => node.textContent!.trim());
}

function waitForCommitCount(panel: GnAnalyticsPanel, count: number) {
  return waitUntil(() => stats(panel)[0] === String(count), `Expected ${count} commits`);
}

function notifyRefresh(repoPath?: string): void {
  window.dispatchEvent(new CustomEvent('repository-refresh', { detail: { repoPath } }));
}

// The panel deliberately debounces repository-refresh. Wait through it when
// asserting that no request was issued.
function waitThroughRefreshDebounce(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 450));
}

describe('gn-analytics-panel', () => {
  beforeEach(() => {
    activityRequests.length = 0;
    mockActivity = async () => activity;
  });

  it('does not load until the Activity tab becomes active', async () => {
    const panel = await renderPanel(repositoryPath, false);
    expect(activityRequests).to.have.length(0);

    panel.active = true;
    await waitForCommitCount(panel, 24);

    expect(activityRequests).to.have.length(1);
    expect(activityRequests[0]).to.include({ path: repositoryPath, refName: mainRef });
    expect(stats(panel)).to.deep.equal(['24', '6', '3']);
  });

  it('does not query activity when no repository is open', async () => {
    const panel = await renderPanel(null);
    notifyRefresh();
    await waitThroughRefreshDebounce();
    expect(activityRequests).to.have.length(0);
    expect(stats(panel)).to.have.length(0);
  });

  it('shows a loading state while the initial request is pending', async () => {
    let finishRequest!: (value: typeof activity) => void;
    const pending = new Promise<typeof activity>((resolve) => { finishRequest = resolve; });
    mockActivity = () => pending;

    const panel = await renderPanel();
    await waitUntil(() => Boolean(panel.shadowRoot!.querySelector('[aria-busy="true"]')));
    expect(panel.shadowRoot!.textContent).to.include('Loading activity');
    expect(stats(panel)).to.have.length(0);

    finishRequest(activity);
    await waitForCommitCount(panel, 24);
    expect(panel.shadowRoot!.querySelector('[aria-busy="true"]')).to.be.null;
  });

  it('shows a full error with Retry when the initial request fails', async () => {
    mockActivity = async () => { throw new Error('Repository not found'); };
    const panel = await renderPanel();

    await waitUntil(() => Boolean(panel.shadowRoot!.querySelector('.retry-btn')));
    expect(panel.shadowRoot!.textContent).to.include('Repository not found');
    expect(stats(panel)).to.have.length(0);

    mockActivity = async () => activity;
    panel.shadowRoot!.querySelector<HTMLButtonElement>('.retry-btn')!.click();
    await waitForCommitCount(panel, 24);
    expect(activityRequests).to.have.length(2);
  });

  it('discards an older branch response after switching refs', async () => {
    let finishMain!: (value: typeof activity) => void;
    const mainResult = new Promise<typeof activity>((resolve) => { finishMain = resolve; });
    mockActivity = async ({ refName }) => refName === mainRef
      ? mainResult
      : { ...activity, commitCount: 7 };
    const panel = await renderPanel();
    await waitUntil(() => activityRequests.length === 1);

    panel.branchRef = otherRef;
    panel.branchName = 'feature';
    await waitForCommitCount(panel, 7);
    expect(activityRequests[1].refName).to.equal(otherRef);

    finishMain(activity);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(stats(panel)[0]).to.equal('7');
  });

  it('does not show the previous repository counts while a new repository loads', async () => {
    const panel = await renderPanel();
    await waitForCommitCount(panel, 24);
    let finishNew!: (value: typeof activity) => void;
    mockActivity = () => new Promise<typeof activity>((resolve) => { finishNew = resolve; });

    panel.repositoryPath = '/other/repo';
    await waitUntil(() => activityRequests.at(-1)?.path === '/other/repo');
    await panel.updateComplete;
    expect(stats(panel)).to.have.length(0);

    finishNew({ ...activity, commitCount: 3 });
    await waitForCommitCount(panel, 3);
  });

  it('ignores refreshes for another repository and combines refreshes for this one', async () => {
    const panel = await renderPanel();
    await waitForCommitCount(panel, 24);
    activityRequests.length = 0;
    mockActivity = async () => ({ ...activity, commitCount: 25 });

    notifyRefresh('/other/repo');
    await waitThroughRefreshDebounce();
    expect(activityRequests).to.have.length(0);
    expect(stats(panel)[0]).to.equal('24');

    notifyRefresh(repositoryPath);
    notifyRefresh(repositoryPath);
    notifyRefresh(repositoryPath);
    await waitForCommitCount(panel, 25);
    expect(activityRequests).to.have.length(1);
  });

  it('defers an already queued refresh until the hidden tab becomes active again', async () => {
    const panel = await renderPanel();
    await waitForCommitCount(panel, 24);
    activityRequests.length = 0;
    mockActivity = async () => ({ ...activity, commitCount: 25 });

    notifyRefresh(repositoryPath);
    panel.active = false;
    await waitThroughRefreshDebounce();
    expect(activityRequests).to.have.length(0);

    panel.active = true;
    await waitForCommitCount(panel, 25);
    expect(activityRequests).to.have.length(1);
  });

  it('keeps matching counts and reports a failed refresh', async () => {
    const panel = await renderPanel();
    await waitForCommitCount(panel, 24);
    mockActivity = async () => { throw new Error('Refresh failed'); };
    panel.shadowRoot!.querySelector<HTMLButtonElement>('.refresh-btn')!.click();

    await waitUntil(() => panel.shadowRoot!.textContent!.includes('Refresh failed'));
    expect(stats(panel)[0]).to.equal('24');
  });
});
