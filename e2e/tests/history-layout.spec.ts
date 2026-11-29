import { expect, test } from '@playwright/test';
import { setupOpenRepository } from '../fixtures/tauri-mock';
import { injectCommandMock } from '../fixtures/test-helpers';
import { AppPage } from '../pages/app.page';
import { SettingsDialogPage } from '../pages/dialogs.page';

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
