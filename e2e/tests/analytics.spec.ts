import { expect, test } from '@playwright/test';
import { defaultMockData, setupOpenRepository } from '../fixtures/tauri-mock';
import {
  findCommand,
  injectCommandError,
  injectCommandMock,
  startCommandCapture,
  waitForCommand,
} from '../fixtures/test-helpers';

const repositoryPath = defaultMockData.repository.path;
const endDate = '2026-05-17';
const startOfMonth = '2026-04-18';
const startOfWeek = '2026-05-11';
const filePath = 'src/components/repository.ts';

const activity = {
  commitCount: 24,
  authorCount: 3,
  fileCount: 6,
  dailyCounts: [
    { date: '2026-05-11', commits: 8 },
    { date: '2026-05-16', commits: 16 },
    { date: endDate, commits: 0 },
  ],
  topFiles: [{ path: filePath, commits: 12 }, { path: 'README.md', commits: 4 }],
  inventory: { branchCount: 3, tagCount: 2, trackedFiles: 25, trackedBytes: 1_200_000 },
  truncated: false,
};

test.use({ locale: 'en-US', timezoneId: 'UTC' });

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-05-17T12:00:00Z'));
  await setupOpenRepository(page, { repositoryActivity: activity });
  await startCommandCapture(page);
});

test('loads Activity on demand with the annotated chart, top files, and inventory', async ({ page }) => {
  const tab = page.getByRole('tab', { name: 'Activity', exact: true });
  const panel = page.locator('gn-analytics-panel');
  await expect(tab).toBeVisible();
  await expect(tab).toHaveAttribute('aria-selected', 'false');
  expect(await findCommand(page, 'get_repository_activity')).toHaveLength(0);

  await tab.click();

  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('.stat-value')).toHaveText(['24', '6', '3']);
  const [request] = await findCommand(page, 'get_repository_activity');
  expect(request.args).toMatchObject({
    path: repositoryPath,
    refName: 'refs/heads/main',
    dateFrom: startOfMonth,
    dateTo: endDate,
  });
  await expect(panel.getByText('Commits over time', { exact: true })).toBeVisible();
  await expect(panel.getByText('Most changed files', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: `History of ${filePath}` })).toBeVisible();
  await expect(panel.getByText('Repository inventory', { exact: true })).toBeVisible();
  await panel.getByText('Show daily counts', { exact: true }).click();
  await expect(panel.getByRole('table')).toContainText('16');
});

test('uses the selected preset and applies a valid custom date range', async ({ page }) => {
  const panel = page.locator('gn-analytics-panel');
  const from = panel.getByLabel('From', { exact: true });
  const to = panel.getByLabel('To', { exact: true });
  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  await expect(panel.locator('.stat-value').first()).toHaveText('24');
  await expect(from).toBeHidden();

  await panel.getByRole('button', { name: 'D-7', exact: true }).click();
  await expect.poll(async () => (await findCommand(page, 'get_repository_activity')).at(-1)?.args)
    .toMatchObject({ dateFrom: startOfWeek, dateTo: endDate });

  await panel.getByRole('button', { name: 'Custom', exact: true }).click();
  await expect(from).toBeVisible();
  const apply = panel.getByRole('button', { name: 'Apply', exact: true });
  const requestsBeforeInvalidRange = (await findCommand(page, 'get_repository_activity')).length;
  await from.fill('2026-05-09');
  await to.fill('2026-05-04');
  await apply.click();
  await expect(panel.getByRole('alert')).toHaveText('The end date must be on or after the start date.');
  expect(await findCommand(page, 'get_repository_activity')).toHaveLength(requestsBeforeInvalidRange);

  await from.fill('2026-05-04');
  await to.fill('2026-05-09');
  await apply.click();
  await expect.poll(async () => (await findCommand(page, 'get_repository_activity')).at(-1)?.args)
    .toMatchObject({ dateFrom: '2026-05-04', dateTo: '2026-05-09' });

  await panel.getByRole('button', { name: 'D-30', exact: true }).click();
  await expect(from).toBeHidden();
});

test('filters the visible graph by the applied period without closing Activity', async ({ page }) => {
  const tab = page.getByRole('tab', { name: 'Activity', exact: true });
  const panel = page.locator('gn-analytics-panel');
  await injectCommandMock(page, { search_commits: [defaultMockData.commits[0]] });
  await tab.click();
  await panel.getByRole('button', { name: 'D-7', exact: true }).click();
  await expect(panel.locator('.stat-value').first()).toHaveText('24');

  await panel.getByRole('button', { name: 'View period in graph', exact: true }).click();

  await waitForCommand(page, 'search_commits');
  const [request] = await findCommand(page, 'search_commits');
  expect(request.args).toMatchObject({
    path: repositoryPath,
    branch: 'refs/heads/main',
    dateFrom: Date.parse(startOfWeek + 'T00:00:00Z') / 1000,
    dateTo: Date.parse(endDate + 'T23:59:59Z') / 1000,
  });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('gn-graph-canvas')).toBeVisible();
  const clear = page.getByRole('button', { name: 'Clear graph filter', exact: true });
  await clear.click();
  await expect(clear).toHaveCount(0);
});

test('opens the selected file in file history', async ({ page }) => {
  await injectCommandMock(page, {
    get_file_history: [{ commit: defaultMockData.commits[0], pathAtCommit: filePath }],
  });
  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  await page.locator('gn-analytics-panel').getByRole('button', { name: `History of ${filePath}`, exact: true }).click();

  await expect(page.locator('#history-tab')).toHaveAttribute('aria-selected', 'true');
  const history = page.locator('gn-file-history');
  await expect(history).toBeVisible();
  await expect(history.locator('.file-path')).toHaveText(filePath);
  await waitForCommand(page, 'get_file_history');
  const [request] = await findCommand(page, 'get_file_history');
  expect(request.args).toMatchObject({ path: repositoryPath, filePath });
});

test('retries a failed request and allows a manual refresh', async ({ page }) => {
  const panel = page.locator('gn-analytics-panel');
  await injectCommandError(page, 'get_repository_activity', 'Statistics unavailable');
  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  await expect(panel).toContainText('Statistics unavailable');

  await injectCommandMock(page, { get_repository_activity: activity });
  await panel.locator('.retry-btn').click();
  await expect(panel.locator('.stat-value').first()).toHaveText('24');

  await injectCommandMock(page, { get_repository_activity: { ...activity, commitCount: 25 } });
  await panel.locator('.refresh-btn').click();
  await expect(panel.locator('.stat-value').first()).toHaveText('25');
});

test('scrolls inside Activity at the minimum window size without moving the graph', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  const graph = page.locator('gn-graph-canvas');
  const panel = page.locator('gn-analytics-panel');
  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  await expect(panel.locator('.stat-value').first()).toHaveText('24');

  const content = panel.locator('.content');
  const graphBefore = await graph.boundingBox();
  await expect.poll(() => content.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
  await content.hover();
  await page.mouse.wheel(0, 320);
  await expect.poll(() => content.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await graph.boundingBox()).toEqual(graphBefore);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});
