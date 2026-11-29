import { expect, test } from '@playwright/test';
import { defaultMockData, setupOpenRepository } from '../fixtures/tauri-mock';
import { injectCommandMock } from '../fixtures/test-helpers';
import { AppPage } from '../pages/app.page';
import { SettingsDialogPage } from '../pages/dialogs.page';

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
