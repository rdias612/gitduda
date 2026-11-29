import { test, expect, type Locator } from '@playwright/test';
import { setupOpenRepository } from '../fixtures/tauri-mock';

function graphDividerLine(divider: Locator) {
  return divider.evaluate((element) => {
    const line = getComputedStyle(element, '::before');
    return {
      fullWidth: line.width === getComputedStyle(element).width,
      color: line.backgroundColor,
    };
  });
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupOpenRepository(page);
});

test('dragging the graph divider highlights its full width and resizes only the graph', async ({ page }) => {
  const sidebar = page.locator('aside.left-panel');
  const divider = page.getByRole('separator', { name: 'Resize commit graph' });
  const sidebarBefore = (await sidebar.boundingBox())!;
  const dividerBefore = (await divider.boundingBox())!;
  const idleLine = await graphDividerLine(divider);

  const x = dividerBefore.x + dividerBefore.width / 2;
  const y = dividerBefore.y + dividerBefore.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  // Drag past the graph height limit so the pointer is no longer over the divider.
  await page.mouse.move(x - 100, 850);

  await expect.poll(async () => (await divider.boundingBox())!.y).toBeGreaterThan(dividerBefore.y + 60);
  expect(await sidebar.boundingBox()).toEqual(sidebarBefore);
  const activeLine = await graphDividerLine(divider);
  expect(activeLine.fullWidth).toBe(true);
  expect(activeLine.color).not.toBe(idleLine.color);

  await page.mouse.up();
  await page.mouse.move(x, y - 100);
  await expect.poll(() => graphDividerLine(divider)).toEqual(idleLine);
});

test('the graph can shrink to one eighth of the available split height', async ({ page }) => {
  const divider = page.getByRole('separator', { name: 'Resize commit graph' });
  const handle = (await divider.boundingBox())!;
  const x = handle.x + handle.width / 2;
  await page.mouse.move(x, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, 0);
  await page.mouse.up();

  await expect(divider).toHaveAttribute('aria-valuenow', '12.5');
  const split = (await page.locator('.history-split').boundingBox())!;
  const graph = (await page.locator('#history-graph').boundingBox())!;
  expect(graph.height).toBeCloseTo((split.height - handle.height) / 8, 0);

  await page.reload();
  await expect(divider).toHaveAttribute('aria-valuenow', '12.5');
});

test('dragging the divider intersection resizes and highlights both dividers', async ({ page }) => {
  const sidebarDivider = page.locator('.sidebar-divider');
  const graphDivider = page.getByRole('separator', { name: 'Resize commit graph' });
  const sidebarBefore = (await sidebarDivider.boundingBox())!;
  const graphBefore = (await graphDivider.boundingBox())!;
  const idleLine = await graphDividerLine(graphDivider);
  const idleSidebarColor = await sidebarDivider.evaluate((element) => getComputedStyle(element).backgroundColor);

  const x = sidebarBefore.x + sidebarBefore.width / 2;
  const y = graphBefore.y + graphBefore.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y + 80);

  await expect.poll(async () => (await sidebarDivider.boundingBox())!.x).toBeCloseTo(sidebarBefore.x + 60, 0);
  await expect.poll(async () => (await graphDivider.boundingBox())!.y).toBeCloseTo(graphBefore.y + 80, 0);
  const activeLine = await graphDividerLine(graphDivider);
  expect(activeLine.fullWidth).toBe(true);
  expect(activeLine.color).not.toBe(idleLine.color);
  await expect(sidebarDivider).toHaveCSS('background-color', activeLine.color);
  await expect(graphDivider).toHaveCSS('cursor', 'move');

  await page.mouse.up();
  await page.mouse.move(x + 140, y - 100);
  await expect(sidebarDivider).toHaveCSS('background-color', idleSidebarColor);
  await expect.poll(() => graphDividerLine(graphDivider)).toEqual(idleLine);

  await page.reload();
  await expect.poll(async () => (await sidebarDivider.boundingBox())?.x).toBeCloseTo(sidebarBefore.x + 60, 0);
  await expect.poll(async () => (await graphDivider.boundingBox())?.y).toBeCloseTo(graphBefore.y + 80, 0);
});
