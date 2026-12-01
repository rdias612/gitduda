import { expect, test, type Page } from '@playwright/test';
import {
  defaultMockData,
  setupChangesRepository,
  setupOpenRepository,
  withModifiedFiles,
} from '../fixtures/tauri-mock';
import { injectCommandMock } from '../fixtures/test-helpers';
import { AppPage } from '../pages/app.page';
import { SettingsDialogPage } from '../pages/dialogs.page';
import { RightPanelPage } from '../pages/panels.page';

async function expectOverlayPaintedAboveGraph(page: Page, diffSelector: string): Promise<void> {
  const result = await page.evaluate((selector) => {
    const shell = document.querySelector('gn-app-shell');
    const root = shell?.shadowRoot;
    if (!root) return { error: 'gn-app-shell shadowRoot not found' };

    const graphArea = root.querySelector<HTMLElement>('#history-graph');
    const diffPane = root.querySelector<HTMLElement>(selector);
    const graphCanvasHost = graphArea?.querySelector<HTMLElement>('gn-graph-canvas');
    const graphCanvas = graphCanvasHost?.shadowRoot?.querySelector<HTMLElement>('canvas[role="img"]');
    const graphToolbar = graphCanvasHost?.shadowRoot?.querySelector<HTMLElement>('.graph-toolbar');
    if (!graphArea || !diffPane || !graphCanvas) {
      return { error: 'missing graph or diff elements' };
    }

    // Temporarily clear `inert` so elementFromPoint reflects actual CSS paint/stacking order
    // instead of skipping an opaque canvas painted in front of the diff pane.
    const wasInert = graphArea.inert;
    graphArea.inert = false;
    try {
      const diffRect = diffPane.getBoundingClientRect();
      const centerX = diffRect.left + diffRect.width / 2;
      const centerY = diffRect.top + diffRect.height / 2;
      const topAtCenter = root.elementFromPoint(centerX, centerY);

      const toolbarRect = graphToolbar?.getBoundingClientRect();
      const topAtToolbar = toolbarRect && toolbarRect.width > 0 && toolbarRect.height > 0
        ? root.elementFromPoint(
            toolbarRect.left + toolbarRect.width / 2,
            toolbarRect.top + toolbarRect.height / 2,
          )
        : topAtCenter;

      return {
        centerCoveredByDiff: topAtCenter === diffPane || diffPane.contains(topAtCenter),
        toolbarCoveredByDiff: topAtToolbar === diffPane || diffPane.contains(topAtToolbar),
        graphIsolation: getComputedStyle(graphArea).isolation,
        diffZIndex: Number(getComputedStyle(diffPane).zIndex),
        topAtCenterTag: topAtCenter?.tagName ?? null,
        topAtToolbarTag: topAtToolbar?.tagName ?? null,
      };
    } finally {
      graphArea.inert = wasInert;
    }
  }, diffSelector);

  expect(result).toEqual(
    expect.objectContaining({
      centerCoveredByDiff: true,
      toolbarCoveredByDiff: true,
      graphIsolation: 'isolate',
    }),
  );
  expect((result as { diffZIndex: number }).diffZIndex).toBeGreaterThanOrEqual(10);
}

test('shows the current branch and identifies the commits pending push', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('gitduda-settings', JSON.stringify({ version: 8, state: { language: 'en' } }));
  });
  const [published, otherBranch] = defaultMockData.commits;
  const outgoing = {
    ...otherBranch,
    oid: '123abcpending',
    shortId: '123abcp',
    summary: 'Local change',
    message: 'Local change',
  };
  await setupOpenRepository(page, { commits: [outgoing, otherBranch, published] });
  await injectCommandMock(page, {
    get_branch_history: {
      commits: [outgoing, published],
      total: 2,
      upstream: 'refs/remotes/origin/main',
      ahead: 1,
      unpushedOids: [outgoing.oid],
      snapshot: 'main-ahead',
    },
  });

  const history = page.getByRole('group', { name: 'History', exact: true });
  const repository = history.getByRole('button', { name: 'Repository', exact: true });
  const branch = history.getByRole('button', { name: 'Branch', exact: true });
  const graph = page.locator('#history-graph');
  const local = graph.getByRole('option', { name: 'Local change by Test User' });
  const initial = graph.getByRole('option', { name: 'Initial commit by Test User' });
  const feature = graph.getByRole('option', { name: 'Add feature by Test User' });

  await expect(repository).toHaveAttribute('aria-pressed', 'true');
  await expect(feature).toBeAttached();
  await branch.press('Enter');
  await expect(branch).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('↑ 1 to push', { exact: true })).toBeVisible();
  await expect(feature).toHaveCount(0);
  await expect(local).toHaveAccessibleDescription('Unpushed commit');
  await expect(initial).toBeAttached();
  await expect(initial).not.toHaveAttribute('aria-description', 'Unpushed commit');

  await injectCommandMock(page, {
    get_branch_history: {
      commits: [outgoing, published],
      total: 2,
      upstream: 'refs/remotes/origin/main',
      ahead: 0,
      unpushedOids: [],
      snapshot: 'main-synced',
    },
  });
  await page.locator('gn-graph-canvas').evaluate((graph: HTMLElement & { refresh: () => void }) => graph.refresh());
  await expect(page.getByText('↑ 0 to push', { exact: true })).toBeVisible();
  await expect(local).not.toHaveAttribute('aria-description', 'Unpushed commit');

  await repository.click();
  await expect(repository).toHaveAttribute('aria-pressed', 'true');
  await expect(feature).toBeAttached();
  await expect(page.locator('.history-upstream')).toHaveCount(0);
});

test('switches between layouts without losing the selected commit or diff', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    if (localStorage.getItem('gitduda-settings') === null) {
      localStorage.setItem('gitduda-settings', JSON.stringify({ version: 8, state: { language: 'en' } }));
    }
  });
  await setupOpenRepository(page);
  await injectCommandMock(page, {
    get_commit_files: [{ path: 'src/main.ts', status: 'modified', additions: 1, deletions: 0 }],
  });

  const app = new AppPage(page);
  const settings = new SettingsDialogPage(page);
  const layout = settings.dialog.getByLabel('History Layout');
  const graph = page.locator('#history-graph');
  const graphDivider = page.getByRole('separator', { name: 'Resize commit graph' });
  const details = page.locator('gn-commit-details');
  const diff = page.locator('#history-view .diff-pane');

  await expect(graph.getByRole('option', { name: 'Initial commit by Test User' })).toBeAttached();
  await graph.locator('canvas[role="img"]').press('End');
  await expect(details.locator('.commit-oid')).toHaveText('abc123d');
  await expect(graphDivider).toBeVisible();
  expect((await details.boundingBox())!.y).toBeGreaterThan((await graph.boundingBox())!.y);

  await details.locator('.file-item').click();
  await expect(diff.locator('gn-diff-view')).toBeVisible();
  await app.openSettings();
  await expect(layout).toHaveValue('stacked');
  await layout.selectOption('classic');
  await settings.save();

  await expect(graphDivider).toBeHidden();
  await expect(details.locator('.commit-oid')).toHaveText('abc123d');
  await expect(diff.locator('gn-diff-view')).toBeVisible();
  expect(await diff.boundingBox()).toEqual(await graph.boundingBox());
  await expectOverlayPaintedAboveGraph(page, '#history-view .diff-pane');
  expect((await details.boundingBox())!.x).toBeGreaterThan((await graph.boundingBox())!.x);
  await diff.getByRole('button', { name: 'Close diff (Esc)' }).click();
  await expect(diff).toBeHidden();

  const divider = page.locator('.classic-divider');
  const before = (await divider.boundingBox())!;
  const x = before.x + before.width / 2;
  const y = before.y + before.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 40, y);
  await page.mouse.up();
  await expect.poll(async () => (await divider.boundingBox())!.x).toBeCloseTo(before.x - 40, 0);

  await page.reload();
  await expect(graphDivider).toBeHidden();
  await expect(divider).toBeVisible();
  await expect.poll(async () => (await divider.boundingBox())!.x).toBeCloseTo(before.x - 40, 0);
  await app.openSettings();
  await expect(layout).toHaveValue('classic');
  await layout.selectOption('stacked');
  await settings.save();
  await expect(graphDivider).toBeVisible();
});

test('paints changes diff, blame, and file history above the graph in classic layout', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem(
      'gitduda-settings',
      JSON.stringify({ version: 8, state: { language: 'en', historyLayout: 'classic' } }),
    );
  });
  await setupChangesRepository(
    page,
    withModifiedFiles([
      { path: 'src/main.ts', status: 'modified', isStaged: false, isConflicted: false },
    ]),
  );
  await injectCommandMock(page, {
    get_file_blame: [
      {
        lineNumber: 1,
        content: 'console.log("hello");',
        commitOid: defaultMockData.commits[0].oid,
        commitShortId: defaultMockData.commits[0].shortId,
        authorName: 'Test User',
        authorEmail: 'test@example.com',
        timestamp: defaultMockData.commits[0].timestamp,
        summary: defaultMockData.commits[0].summary,
        isBoundary: false,
      },
    ],
    get_file_history: [
      {
        commit: defaultMockData.commits[0],
        path: 'src/main.ts',
      },
    ],
  });

  const rightPanel = new RightPanelPage(page);
  const graph = page.locator('#history-graph');
  const changesDiff = page.locator('#changes-view .diff-pane');

  await rightPanel.openFileDiff('src/main.ts');
  await expect(changesDiff.locator('gn-diff-view')).toBeVisible();
  expect(await changesDiff.boundingBox()).toEqual(await graph.boundingBox());
  await expectOverlayPaintedAboveGraph(page, '#changes-view .diff-pane');

  await changesDiff.getByRole('button', { name: 'Close diff (Esc)' }).click();
  await expect(changesDiff).toBeHidden();

  const fileRow = rightPanel.getUnstagedFile('src/main.ts');
  await fileRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Blame' }).click();
  await expect(changesDiff.locator('gn-blame-view')).toBeVisible();
  await expectOverlayPaintedAboveGraph(page, '#changes-view .diff-pane');

  await fileRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'File history' }).click();
  await expect(changesDiff.locator('gn-file-history')).toBeVisible();
  await expectOverlayPaintedAboveGraph(page, '#changes-view .diff-pane');

  await page.keyboard.press('Escape');
  await expect(changesDiff).toBeHidden();
});
