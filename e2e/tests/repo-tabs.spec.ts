import { test, expect, type Page } from '@playwright/test';
import { defaultMockData, setupOpenRepository } from '../fixtures/tauri-mock';
import {
  startCommandCaptureWithMocks,
  findCommand,
  waitForCommand,
  injectCommandError,
  injectCommandMock,
} from '../fixtures/test-helpers';

/**
 * E2E tests for the multi-repository tab bar:
 * tooltips, duplicate-name disambiguation, active-tab indication, the
 * all-repositories dropdown, middle-click close, the tab context menu, and
 * keyboard tab switching.
 *
 * setupOpenRepository() opens the default repo (/tmp/test-repo); extra repos
 * are added through the repository store like the welcome/restore flows do.
 */

async function addRepo(page: Page, path: string, name: string, activate = true): Promise<void> {
  await page.evaluate(
    ({ path, name, activate }) => {
      const stores = (window as unknown as Record<string, unknown>).__GITDUDA_STORES__ as {
        repositoryStore: {
          getState: () => {
            addRepository: (repo: unknown, options: { activate: boolean }) => void;
          };
        };
      };
      stores.repositoryStore.getState().addRepository({
        path,
        name,
        isValid: true,
        isBare: false,
        headRef: 'main',
        state: 'clean',
        isShallow: false,
        isPartialClone: false,
        cloneFilter: null,
      }, { activate });
    },
    { path, name, activate }
  );
}

async function activeTabName(page: Page): Promise<string | null> {
  return page.locator('gn-toolbar .tab.active .tab-name').textContent();
}

test.describe('Repository Tabs - multiple repos', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page);
    await addRepo(page, '/work/client-a/api', 'api');
    await addRepo(page, '/work/client-b/api', 'api');
  });

  test('renders one tab per open repo with full-path tooltips', async ({ page }) => {
    const tabs = page.locator('gn-toolbar .tab');
    await expect(tabs).toHaveCount(3);
    await expect(tabs.nth(1)).toHaveAttribute('title', '/work/client-a/api');
    await expect(tabs.nth(2)).toHaveAttribute('title', '/work/client-b/api');
  });

  test('disambiguates duplicate repo names with the parent directory', async ({ page }) => {
    const hints = page.locator('gn-toolbar .tab .tab-hint');
    await expect(hints).toHaveCount(2);
    await expect(hints.nth(0)).toHaveText('client-a');
    await expect(hints.nth(1)).toHaveText('client-b');
  });

  test('clicking a tab activates it and updates the visual indicator', async ({ page }) => {
    // Last added repo is active
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute(
      'title',
      '/work/client-b/api'
    );

    await page.locator('gn-toolbar .tab').first().click();

    await expect(page.locator('gn-toolbar .tab.active')).toHaveCount(1);
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/tmp/test-repo');
    await expect(page.locator('gn-toolbar .tab').first()).toHaveAttribute('aria-selected', 'true');
  });

  test('the all-repositories dropdown lists every repo and switches tabs', async ({ page }) => {
    await page.locator('gn-toolbar .tab-list-btn').click();

    await expect(page.getByRole('group', { name: 'Workspaces', exact: true }))
      .toContainText('No workspaces yet');
    const items = page.getByRole('group', { name: 'Open repositories' }).getByRole('button');
    await expect(items).toHaveCount(3);
    await expect(items.nth(0).locator('.item-path')).toContainText('/tmp/test-repo');

    await items.nth(0).click();

    // Menu closes and the first repo becomes active
    await expect(page.locator('gn-toolbar .tab-list-menu')).toHaveCount(0);
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/tmp/test-repo');
  });

  test('middle-click closes a tab', async ({ page }) => {
    await page.locator('gn-toolbar .tab').nth(1).click({ button: 'middle' });

    await expect(page.locator('gn-toolbar .tab')).toHaveCount(2);
    await expect(page.locator('gn-toolbar .tab[title="/work/client-a/api"]')).toHaveCount(0);
  });

  test('context menu Close Others keeps only the clicked tab', async ({ page }) => {
    await page.locator('gn-toolbar .tab').nth(1).click({ button: 'right' });

    const closeOthers = page.locator('gn-toolbar .context-menu-item', { hasText: 'Close Others' });
    await expect(closeOthers).toBeVisible();
    await closeOthers.click();

    await expect(page.locator('gn-toolbar .tab')).toHaveCount(1);
    await expect(page.locator('gn-toolbar .tab')).toHaveAttribute('title', '/work/client-a/api');
  });

  test('context menu Close Tabs to the Right', async ({ page }) => {
    await page.locator('gn-toolbar .tab').first().click({ button: 'right' });

    await page
      .locator('gn-toolbar .context-menu-item', { hasText: 'Close Tabs to the Right' })
      .click();

    await expect(page.locator('gn-toolbar .tab')).toHaveCount(1);
    await expect(page.locator('gn-toolbar .tab')).toHaveAttribute('title', '/tmp/test-repo');
  });

  test('context menu Close All empties the tab strip', async ({ page }) => {
    await page.locator('gn-toolbar .tab').first().click({ button: 'right' });

    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Close All' }).click();

    await expect(page.locator('gn-toolbar .tab')).toHaveCount(0);
    await expect(page.locator('gn-toolbar .no-repos')).toBeVisible();
  });

  test('Ctrl+Tab cycles to the next tab and wraps', async ({ page }) => {
    // Active: client-b (index 2). Ctrl+Tab wraps to index 0.
    await page.keyboard.press('Control+Tab');
    expect(await activeTabName(page)).toBe('test-repo');

    await page.keyboard.press('Control+Tab');
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute(
      'title',
      '/work/client-a/api'
    );

    await page.keyboard.press('Control+Shift+Tab');
    expect(await activeTabName(page)).toBe('test-repo');
  });

  test('Ctrl+digit jumps directly to that tab', async ({ page }) => {
    await page.keyboard.press('Control+1');
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/tmp/test-repo');

    await page.keyboard.press('Control+3');
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute(
      'title',
      '/work/client-b/api'
    );
  });
});

test('the toolbar opens a workspace and still switches individual repositories', async ({ page }) => {
  const workspaceRepo = {
    path: '/tmp/client-api',
    name: 'client-api',
    isValid: true,
    isBare: false,
    headRef: 'main',
    state: 'clean',
  };
  await setupOpenRepository(page, {
    workspaces: [{
      id: 'client',
      name: 'Client',
      description: '',
      color: '#4fc3f7',
      repositories: [{ path: workspaceRepo.path, name: workspaceRepo.name }],
      createdAt: '2026-01-01T00:00:00Z',
      lastOpened: null,
    }],
  });
  await startCommandCaptureWithMocks(page, {
    open_repository: workspaceRepo,
    update_workspace_last_opened: null,
  });

  const trigger = page.getByRole('button', { name: 'Switch workspace or repository' });
  const workspaceColumn = page.getByRole('group', { name: 'Workspaces', exact: true });
  const repoColumn = page.getByRole('group', { name: 'Open repositories' });
  const workspaceButton = workspaceColumn.getByRole('button', { name: 'Client', exact: true });
  const initialRepo = repoColumn.getByRole('button', { name: /test-repo/ });

  await trigger.press('Enter');
  await expect(workspaceButton).toBeFocused();
  const triggerBox = (await trigger.boundingBox())!;
  const menuBox = (await page.getByRole('region', { name: 'Switch workspace or repository' }).boundingBox())!;
  expect(menuBox.x).toBeCloseTo(triggerBox.x);
  expect(menuBox.y).toBeGreaterThan(triggerBox.y + triggerBox.height);
  expect((await workspaceColumn.boundingBox())!.x).toBeLessThan((await repoColumn.boundingBox())!.x);
  await expect(initialRepo).toHaveAttribute('aria-current', 'true');
  await workspaceButton.press('Enter');

  await expect(workspaceColumn).toHaveCount(0);
  await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', workspaceRepo.path);
  expect(await findCommand(page, 'open_repository')).toEqual([
    expect.objectContaining({ args: { path: workspaceRepo.path } }),
  ]);
  await waitForCommand(page, 'update_workspace_last_opened');

  await trigger.click();
  await expect(workspaceButton).toHaveAttribute('aria-current', 'true');
  await expect(repoColumn.getByRole('button', { name: /client-api/ }))
    .toHaveAttribute('aria-current', 'true');
  await initialRepo.click();
  await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/tmp/test-repo');

  await trigger.press('Enter');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

test('switching workspaces removes unrelated tabs and keeps the shared tab active', async ({ page }) => {
  const mobile = ['bus-jam', 'sudoku', 'gate_runner'];
  const personal = ['gitduda', 'sudoku', 'racha'];
  const workspaces = [
    { id: 'personal', name: 'Projetos pessoas', repos: personal },
    { id: 'mobile', name: 'Jogos Mobile', repos: mobile },
  ].map(({ id, name, repos }) => ({
    id,
    name,
    color: '#4fc3f7',
    description: '',
    repositories: repos.map((name) => ({ name, path: `/work/${name}` })),
    createdAt: '2026-01-01T00:00:00Z',
    lastOpened: null,
  }));
  const repository = { ...defaultMockData.repository, path: '/work/gitduda', name: 'gitduda' };
  await setupOpenRepository(page, { repository, workspaces });
  await page.evaluate((template) => {
    const tauri = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, args?: { path: string }) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    tauri.invoke = async (command, args) => {
      if (command === 'open_repository' && args?.path) {
        return { ...template, path: args.path, name: args.path.split('/').at(-1) };
      }
      return invoke(command, args);
    };
  }, repository);

  const trigger = page.getByRole('button', { name: 'Switch workspace or repository' });
  const toolbar = page.locator('gn-toolbar');
  const workspacesColumn = page.getByRole('group', { name: 'Workspaces', exact: true });
  const repositoryColumn = page.getByRole('group', { name: 'Open repositories' });
  const sharedTab = toolbar.getByRole('tab', { name: 'sudoku', exact: true });

  await expect(trigger.locator('.tab-list-label')).toHaveCount(0);
  await trigger.click();
  await workspacesColumn.getByRole('button', { name: 'Projetos pessoas' }).click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(trigger).toHaveText('Projetos pessoas');
  const selectorBox = (await trigger.boundingBox())!;
  const firstTabBox = (await toolbar.getByRole('tab').first().boundingBox())!;
  expect(selectorBox.x + selectorBox.width).toBeLessThanOrEqual(firstTabBox.x);
  expect(selectorBox.y + selectorBox.height / 2).toBeCloseTo(firstTabBox.y + firstTabBox.height / 2);
  await sharedTab.click();
  await expect(trigger).toHaveText('Projetos pessoas');

  await trigger.click();
  await workspacesColumn.getByRole('button', { name: 'Jogos Mobile' }).click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(trigger).toHaveText('Jogos Mobile');
  await expect(trigger).toHaveAccessibleName('Jogos Mobile — Switch workspace or repository');
  await expect(toolbar.locator('.tab-name')).toHaveText(mobile);
  await expect(sharedTab).toHaveAttribute('aria-selected', 'true');

  await trigger.click();
  await expect(workspacesColumn.getByRole('button', { name: 'Jogos Mobile' }))
    .toHaveAttribute('aria-current', 'true');
  await expect(repositoryColumn.locator('.item-name')).toHaveText(mobile);
  await workspacesColumn.getByRole('button', { name: 'Projetos pessoas' }).click();
  await expect(toolbar.locator('.tab-name')).toHaveText(personal);
  await expect(sharedTab).toHaveAttribute('aria-selected', 'true');
  await expect(trigger).toHaveText('Projetos pessoas');
});

test('long workspaces and repositories lists scroll independently', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 600 });
  const entries = Array.from({ length: 24 }, (_, index) => index + 1);
  await setupOpenRepository(page, {
    workspaces: entries.map((number) => ({
      id: `workspace-${number}`,
      name: `Workspace ${number}`,
      description: '',
      color: '#4fc3f7',
      repositories: [],
      createdAt: '2026-01-01T00:00:00Z',
      lastOpened: null,
    })),
  });
  for (const number of entries) {
    await addRepo(page, `/tmp/repo-${number}`, `repo-${number}`, false);
  }

  const label = 'Switch workspace or repository';
  await page.getByRole('button', { name: label }).click();
  const menu = page.getByRole('region', { name: label });
  const workspaces = menu.getByRole('group', { name: 'Workspaces', exact: true });
  const repos = menu.getByRole('group', { name: 'Open repositories' });
  const workspaceList = workspaces.locator('.tab-list-entries');
  const repoList = repos.locator('.tab-list-entries');
  const workspaceHeading = workspaces.getByRole('heading');
  const repoHeading = repos.getByRole('heading');
  const workspaceHeadingTop = (await workspaceHeading.boundingBox())!.y;
  const repoHeadingTop = (await repoHeading.boundingBox())!.y;
  expect((await menu.boundingBox())!.height).toBeLessThanOrEqual(300);

  await workspaceList.hover();
  await page.mouse.wheel(0, 1000);
  await expect.poll(() => workspaceList.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await repoList.evaluate((el) => el.scrollTop)).toBe(0);
  expect((await workspaceHeading.boundingBox())!.y).toBe(workspaceHeadingTop);

  const workspaceScroll = await workspaceList.evaluate((el) => el.scrollTop);
  await repoList.hover();
  await page.mouse.wheel(0, 1000);
  await expect.poll(() => repoList.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await workspaceList.evaluate((el) => el.scrollTop)).toBe(workspaceScroll);
  expect((await repoHeading.boundingBox())!.y).toBe(repoHeadingTop);

  await repos.getByRole('button', { name: /repo-24/ }).click();
  await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/tmp/repo-24');
});

test.describe('Repository Tabs - single repo', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page);
  });

  test('shows no disambiguation hint for a unique name', async ({ page }) => {
    await expect(page.locator('gn-toolbar .tab')).toHaveCount(1);
    await expect(page.locator('gn-toolbar .tab .tab-hint')).toHaveCount(0);
  });

  test('Ctrl+Tab with a single repo keeps it active', async ({ page }) => {
    await page.keyboard.press('Control+Tab');
    await expect(page.locator('gn-toolbar .tab.active')).toHaveCount(1);
  });

  test('context menu disables Close Others and Close Tabs to the Right', async ({ page }) => {
    await page.locator('gn-toolbar .tab').first().click({ button: 'right' });

    await expect(
      page.locator('gn-toolbar .context-menu-item', { hasText: 'Close Others' })
    ).toBeDisabled();
    await expect(
      page.locator('gn-toolbar .context-menu-item', { hasText: 'Close Tabs to the Right' })
    ).toBeDisabled();
  });
});

test.describe('Repository Tabs - open this repository elsewhere', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page);
    await addRepo(page, '/work/client-a/api', 'api');
    await addRepo(page, '/work/client-b/api', 'api');
    // The editor command resolves with an OpenResult payload; the unmocked
    // default (null) would legitimately be treated as a failure.
    await startCommandCaptureWithMocks(page, {
      open_terminal: null,
      open_file_manager: null,
      open_in_configured_editor: { success: true, message: 'Opened in code' },
    });
  });

  test('Open in Terminal acts on the clicked tab, not the active one', async ({ page }) => {
    // client-b (the last added) is active; the menu is opened on client-a.
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute(
      'title',
      '/work/client-b/api'
    );

    await page.locator('gn-toolbar .tab').nth(1).click({ button: 'right' });
    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Open in Terminal' }).click();

    await waitForCommand(page, 'open_terminal');
    const calls = await findCommand(page, 'open_terminal');
    expect(calls[0].args).toMatchObject({ path: '/work/client-a/api' });

    // The menu closes and nothing is reported on success.
    await expect(page.locator('gn-toolbar .tab-context-menu')).toHaveCount(0);
    await expect(page.locator('gn-toast-container .toast.error')).toHaveCount(0);
  });

  test('Reveal in File Manager opens the clicked tab directory', async ({ page }) => {
    await page.locator('gn-toolbar .tab').first().click({ button: 'right' });
    await page
      .locator('gn-toolbar .context-menu-item', { hasText: 'Reveal in File Manager' })
      .click();

    await waitForCommand(page, 'open_file_manager');
    const calls = await findCommand(page, 'open_file_manager');
    expect(calls[0].args).toMatchObject({ path: '/tmp/test-repo' });
    await expect(page.locator('gn-toast-container .toast.error')).toHaveCount(0);
  });

  test('Open in Editor targets the repository root of the clicked tab', async ({ page }) => {
    await page.locator('gn-toolbar .tab').nth(2).click({ button: 'right' });
    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Open in Editor' }).click();

    await waitForCommand(page, 'open_in_configured_editor');
    const calls = await findCommand(page, 'open_in_configured_editor');
    expect(calls[0].args).toMatchObject({
      path: '/work/client-b/api',
      filePath: '/work/client-b/api',
    });
    await expect(page.locator('gn-toast-container .toast.error')).toHaveCount(0);
  });

  test('a terminal that cannot be launched is reported to the user', async ({ page }) => {
    await injectCommandError(
      page,
      'open_terminal',
      'Operation failed: No terminal emulator found',
      'OPERATION_FAILED'
    );

    await page.locator('gn-toolbar .tab').first().click({ button: 'right' });
    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Open in Terminal' }).click();

    await expect(page.locator('gn-toast-container .toast.error')).toContainText(
      'No terminal emulator found'
    );
  });

  test('an editor that reports failure is not silently swallowed', async ({ page }) => {
    await injectCommandMock(page, {
      open_in_configured_editor: { success: false, message: 'No editor configured' },
    });

    await page.locator('gn-toolbar .tab').first().click({ button: 'right' });
    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Open in Editor' }).click();

    await expect(page.locator('gn-toast-container .toast.error')).toContainText(
      'No editor configured'
    );
  });
});
