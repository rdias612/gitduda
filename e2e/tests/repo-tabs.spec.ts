import { expect, test, type Page } from '@playwright/test'
import { defaultMockData, setupOpenRepository } from '../fixtures/tauri-mock'
import { findCommand, injectCommandError, injectCommandMock, startCommandCaptureWithMocks, waitForCommand } from '../fixtures/test-helpers'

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
            addRepository: (repo: unknown, options: { activate: boolean }) => void
          }
        }
      }
      stores.repositoryStore.getState().addRepository(
        {
          path,
          name,
          isValid: true,
          isBare: false,
          headRef: 'main',
          state: 'clean',
          isShallow: false,
          isPartialClone: false,
          cloneFilter: null,
        },
        { activate },
      )
    },
    { path, name, activate },
  )
}

async function activeTabName(page: Page): Promise<string | null> {
  return page.locator('gn-toolbar .tab.active .tab-name').textContent()
}

test.describe('Repository Tabs - multiple repos', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)
    await addRepo(page, '/work/client-a/api', 'api')
    await addRepo(page, '/work/client-b/api', 'api')
  })

  test('renders one tab per open repo with full-path tooltips', async ({ page }) => {
    const tabs = page.locator('gn-toolbar .tab')
    await expect(tabs).toHaveCount(3)
    await expect(tabs.nth(1)).toHaveAttribute('title', '/work/client-a/api')
    await expect(tabs.nth(2)).toHaveAttribute('title', '/work/client-b/api')
  })

  test('disambiguates duplicate repo names with the parent directory', async ({ page }) => {
    const hints = page.locator('gn-toolbar .tab .tab-hint')
    await expect(hints).toHaveCount(2)
    await expect(hints.nth(0)).toHaveText('client-a')
    await expect(hints.nth(1)).toHaveText('client-b')
  })

  test('clicking a tab activates it and updates the visual indicator', async ({ page }) => {
    // Last added repo is active
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/work/client-b/api')

    await page.locator('gn-toolbar .tab').first().click()

    await expect(page.locator('gn-toolbar .tab.active')).toHaveCount(1)
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/tmp/test-repo')
    await expect(page.locator('gn-toolbar .tab .tab-main').first()).toHaveAttribute('aria-current', 'page')
  })

  test('the all-repositories dropdown lists every repo and switches tabs', async ({ page }) => {
    await page.locator('gn-toolbar .tab-list-btn').click()

    await expect(page.getByRole('group', { name: 'Workspaces', exact: true })).toContainText('No workspaces yet')
    const items = page.getByRole('group', { name: 'Open repositories' }).getByRole('button')
    await expect(items).toHaveCount(3)
    await expect(items.nth(0).locator('.item-path')).toContainText('/tmp/test-repo')

    await items.nth(0).click()

    // Menu closes and the first repo becomes active
    await expect(page.locator('gn-toolbar .tab-list-menu')).toHaveCount(0)
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/tmp/test-repo')
  })

  test('middle-click closes a tab', async ({ page }) => {
    await page.locator('gn-toolbar .tab').nth(1).click({ button: 'middle' })

    await expect(page.locator('gn-toolbar .tab')).toHaveCount(2)
    await expect(page.locator('gn-toolbar .tab[title="/work/client-a/api"]')).toHaveCount(0)
  })

  test('context menu Close Others keeps only the clicked tab', async ({ page }) => {
    await page.locator('gn-toolbar .tab').nth(1).click({ button: 'right' })

    const closeOthers = page.locator('gn-toolbar .context-menu-item', { hasText: 'Close Others' })
    await expect(closeOthers).toBeVisible()
    await closeOthers.click()

    await expect(page.locator('gn-toolbar .tab')).toHaveCount(1)
    await expect(page.locator('gn-toolbar .tab')).toHaveAttribute('title', '/work/client-a/api')
  })

  test('context menu Close Tabs to the Right', async ({ page }) => {
    await page.locator('gn-toolbar .tab').first().click({ button: 'right' })

    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Close Tabs to the Right' }).click()

    await expect(page.locator('gn-toolbar .tab')).toHaveCount(1)
    await expect(page.locator('gn-toolbar .tab')).toHaveAttribute('title', '/tmp/test-repo')
  })

  test('context menu Close All empties the tab strip', async ({ page }) => {
    await page.locator('gn-toolbar .tab').first().click({ button: 'right' })

    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Close All' }).click()

    await expect(page.locator('gn-toolbar .tab')).toHaveCount(0)
    await expect(page.locator('gn-toolbar .no-repos')).toBeVisible()
  })

  test('Ctrl+Tab cycles to the next tab and wraps', async ({ page }) => {
    // Active: client-b (index 2). Ctrl+Tab wraps to index 0.
    await page.keyboard.press('Control+Tab')
    expect(await activeTabName(page)).toBe('test-repo')

    await page.keyboard.press('Control+Tab')
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/work/client-a/api')

    await page.keyboard.press('Control+Shift+Tab')
    expect(await activeTabName(page)).toBe('test-repo')
  })

  test('Ctrl+digit jumps directly to that tab', async ({ page }) => {
    await page.keyboard.press('Control+1')
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/tmp/test-repo')

    await page.keyboard.press('Control+3')
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/work/client-b/api')
  })
})

test('the toolbar loads a workspace in the background and opens the chosen repository', async ({ page }) => {
  const workspaceRepo = {
    path: '/tmp/client-api',
    name: 'client-api',
    isValid: true,
    isBare: false,
    headRef: 'main',
    state: 'clean',
  }
  await setupOpenRepository(page, {
    workspaces: [
      {
        id: 'client',
        name: 'Client',
        description: '',
        color: '#4fc3f7',
        repositories: [{ path: workspaceRepo.path, name: workspaceRepo.name }],
        createdAt: '2026-01-01T00:00:00Z',
        lastOpened: null,
      },
      {
        id: 'empty',
        name: 'Empty',
        description: '',
        color: '#4fc3f7',
        repositories: [],
        createdAt: '2026-01-01T00:00:00Z',
        lastOpened: null,
      },
    ],
  })
  await startCommandCaptureWithMocks(page, {
    open_repository: workspaceRepo,
    update_workspace_last_opened: null,
  })

  const trigger = page.getByRole('button', { name: 'Switch workspace or repository' })
  const workspaceColumn = page.getByRole('group', { name: 'Workspaces', exact: true })
  const repoColumn = page.getByRole('group', { name: 'Open repositories' })
  const workspaceButton = workspaceColumn.getByRole('button', { name: 'Client', exact: true })
  const initialRepo = repoColumn.getByRole('button', { name: /test-repo/ })

  await trigger.press('Enter')
  await expect(workspaceButton).toBeFocused()
  const triggerBox = (await trigger.boundingBox())!
  const menuBox = (await page.getByRole('region', { name: 'Switch workspace or repository' }).boundingBox())!
  expect(menuBox.x).toBeCloseTo(triggerBox.x)
  expect(menuBox.y).toBeGreaterThan(triggerBox.y + triggerBox.height)
  expect((await workspaceColumn.boundingBox())!.x).toBeLessThan((await repoColumn.boundingBox())!.x)
  await expect(initialRepo).toHaveAttribute('aria-current', 'true')

  // A workspace without repositories only shows the empty state and the menu stays open
  await workspaceColumn.getByRole('button', { name: 'Empty', exact: true }).click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('group', { name: 'Empty', exact: true })).toContainText('No repositories in this workspace')
  await expect(trigger).toHaveText('Empty')

  // Clicking a workspace loads it in the background while the popup stays open
  await workspaceButton.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  const previewColumn = page.getByRole('group', { name: 'Client', exact: true })
  const previewedRepo = previewColumn.getByRole('button', { name: /client-api/ })
  await expect(previewedRepo).toBeVisible()
  await expect(trigger).toHaveText('Client')
  await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', workspaceRepo.path)

  // Clicking a repository of the loaded workspace activates it and closes the popup
  await previewedRepo.click()

  await expect(page.locator('gn-toolbar .tab-list-menu')).toHaveCount(0)
  await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', workspaceRepo.path)
  await expect(page.locator('gn-toolbar .tab-name')).toHaveText(['client-api'])
  expect(await findCommand(page, 'open_repository')).toEqual([expect.objectContaining({ args: { path: workspaceRepo.path } })])
  await waitForCommand(page, 'update_workspace_last_opened')

  // The workspace becomes active and the trigger label shows it
  await expect(trigger).toHaveText('Client')

  await trigger.click()
  await expect(workspaceButton).toHaveAttribute('aria-current', 'true')
  await expect(repoColumn.getByRole('button', { name: /client-api/ })).toHaveAttribute('aria-current', 'true')
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()

  await trigger.press('Enter')
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
})

test('loading workspaces replaces unrelated tabs and selecting a repository activates it', async ({ page }) => {
  const mobile = ['bus-jam', 'sudoku', 'gate_runner']
  const personal = ['gitduda', 'sudoku', 'racha']
  const workspaces = [
    { id: 'personal', name: 'Projetos pessoas', repos: personal },
    { id: 'mobile', name: 'Jogos Mobile', repos: mobile },
  ].map(({ id, name, repos }) => ({
    id,
    name,
    color: '#4fc3f7',
    description: '',
    repositories: repos.map(name => ({ name, path: `/work/${name}` })),
    createdAt: '2026-01-01T00:00:00Z',
    lastOpened: null,
  }))
  const repository = { ...defaultMockData.repository, path: '/work/gitduda', name: 'gitduda' }
  await setupOpenRepository(page, { repository, workspaces })
  await page.evaluate(template => {
    const tauri = (
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (command: string, args?: { path: string }) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__
    const invoke = tauri.invoke
    tauri.invoke = async (command, args) => {
      if (command === 'open_repository' && args?.path) {
        return { ...template, path: args.path, name: args.path.split('/').at(-1) }
      }
      return invoke(command, args)
    }
  }, repository)

  const trigger = page.getByRole('button', { name: 'Switch workspace or repository' })
  const workspacesColumn = page.getByRole('group', { name: 'Workspaces', exact: true })
  const toolbar = page.locator('gn-toolbar')

  async function loadWorkspaceAndSelect(workspaceName: string, repoName: string, expectedTabs: string[]): Promise<void> {
    await trigger.click()
    await workspacesColumn.getByRole('button', { name: workspaceName, exact: true }).click()
    // The click loads the workspace behind without closing the popup
    await expect(page.getByRole('region', { name: 'Switch workspace or repository' })).toBeVisible()
    await expect(toolbar.locator('.tab-name')).toHaveText(expectedTabs)
    await expect(trigger).toHaveText(workspaceName)
    const previewColumn = page.getByRole('group', { name: workspaceName, exact: true })
    await previewColumn.getByRole('button', { name: new RegExp(repoName) }).click()
    await expect(page.locator('gn-toolbar .tab-list-menu')).toHaveCount(0)
  }

  await loadWorkspaceAndSelect('Projetos pessoas', 'sudoku', personal)
  await expect(toolbar.locator('.tab.active')).toHaveAttribute('title', '/work/sudoku')

  await loadWorkspaceAndSelect('Jogos Mobile', 'gate_runner', mobile)
  await expect(toolbar.locator('.tab.active')).toHaveAttribute('title', '/work/gate_runner')
  await expect(toolbar.locator('.tab-name')).toHaveText(mobile)
  await expect(trigger).toHaveText('Jogos Mobile')
})

test('long workspaces and repositories lists scroll independently', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 600 })
  const entries = Array.from({ length: 24 }, (_, index) => index + 1)
  await setupOpenRepository(page, {
    workspaces: entries.map(number => ({
      id: `workspace-${number}`,
      name: `Workspace ${number}`,
      description: '',
      color: '#4fc3f7',
      repositories: [],
      createdAt: '2026-01-01T00:00:00Z',
      lastOpened: null,
    })),
  })
  for (const number of entries) {
    await addRepo(page, `/tmp/repo-${number}`, `repo-${number}`, false)
  }

  const label = 'Switch workspace or repository'
  const trigger = page.getByRole('button', { name: label })
  await trigger.click()
  const menu = page.getByRole('region', { name: label })
  const columns = menu.locator('.tab-list-column')
  const workspaces = columns.nth(0)
  const repos = columns.nth(1)
  const workspaceList = workspaces.locator('.tab-list-entries')
  const repoList = repos.locator('.tab-list-entries')
  const workspaceHeading = workspaces.locator('#tab-list-workspaces')
  const repoHeading = repos.locator('#tab-list-repositories')
  const workspaceHeadingTop = (await workspaceHeading.boundingBox())!.y
  const repoHeadingTop = (await repoHeading.boundingBox())!.y
  expect((await menu.boundingBox())!.height).toBeLessThanOrEqual(300)

  await workspaceList.hover()
  await page.mouse.wheel(0, 1000)
  await expect.poll(() => workspaceList.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
  expect(await repoList.evaluate(el => el.scrollTop)).toBe(0)
  expect((await workspaceHeading.boundingBox())!.y).toBe(workspaceHeadingTop)

  // Hovering a workspace previews it; reopen the popup to restore the open repositories list
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await trigger.click()
  const reopenedMenu = page.getByRole('region', { name: label })
  const reopenedColumns = reopenedMenu.locator('.tab-list-column')
  const reopenedWorkspaceList = reopenedColumns.nth(0).locator('.tab-list-entries')
  const reopenedRepoList = reopenedColumns.nth(1).locator('.tab-list-entries')
  const reopenedWorkspaceHeading = reopenedColumns.nth(0).locator('#tab-list-workspaces')
  const reopenedRepoHeading = reopenedColumns.nth(1).locator('#tab-list-repositories')
  const workspaceScroll = await reopenedWorkspaceList.evaluate(el => el.scrollTop)
  await reopenedRepoList.hover()
  await page.mouse.wheel(0, 1000)
  await expect.poll(() => reopenedRepoList.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
  expect(await reopenedWorkspaceList.evaluate(el => el.scrollTop)).toBe(workspaceScroll)
  expect((await reopenedWorkspaceHeading.boundingBox())!.y).toBe(workspaceHeadingTop)
  expect((await reopenedRepoHeading.boundingBox())!.y).toBe(repoHeadingTop)

  await reopenedColumns
    .nth(1)
    .getByRole('button', { name: /repo-24/ })
    .click()
  await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/tmp/repo-24')
})

test.describe('Repository Tabs - single repo', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)
  })

  test('shows no disambiguation hint for a unique name', async ({ page }) => {
    await expect(page.locator('gn-toolbar .tab')).toHaveCount(1)
    await expect(page.locator('gn-toolbar .tab .tab-hint')).toHaveCount(0)
  })

  test('Ctrl+Tab with a single repo keeps it active', async ({ page }) => {
    await page.keyboard.press('Control+Tab')
    await expect(page.locator('gn-toolbar .tab.active')).toHaveCount(1)
  })

  test('context menu disables Close Others and Close Tabs to the Right', async ({ page }) => {
    await page.locator('gn-toolbar .tab').first().click({ button: 'right' })

    await expect(page.locator('gn-toolbar .context-menu-item', { hasText: 'Close Others' })).toBeDisabled()
    await expect(page.locator('gn-toolbar .context-menu-item', { hasText: 'Close Tabs to the Right' })).toBeDisabled()
  })
})

test.describe('Repository Tabs - open this repository elsewhere', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)
    await addRepo(page, '/work/client-a/api', 'api')
    await addRepo(page, '/work/client-b/api', 'api')
    // The editor command resolves with an OpenResult payload; the unmocked
    // default (null) would legitimately be treated as a failure.
    await startCommandCaptureWithMocks(page, {
      open_terminal: null,
      open_file_manager: null,
      open_in_configured_editor: { success: true, message: 'Opened in code' },
    })
  })

  test('Open in Terminal acts on the clicked tab, not the active one', async ({ page }) => {
    // client-b (the last added) is active; the menu is opened on client-a.
    await expect(page.locator('gn-toolbar .tab.active')).toHaveAttribute('title', '/work/client-b/api')

    await page.locator('gn-toolbar .tab').nth(1).click({ button: 'right' })
    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Open in Terminal' }).click()

    await waitForCommand(page, 'open_terminal')
    const calls = await findCommand(page, 'open_terminal')
    expect(calls[0].args).toMatchObject({ path: '/work/client-a/api' })

    // The menu closes and nothing is reported on success.
    await expect(page.locator('gn-toolbar .tab-context-menu')).toHaveCount(0)
    await expect(page.locator('gn-toast-container .toast.error')).toHaveCount(0)
  })

  test('Reveal in File Manager opens the clicked tab directory', async ({ page }) => {
    await page.locator('gn-toolbar .tab').first().click({ button: 'right' })
    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Reveal in File Manager' }).click()

    await waitForCommand(page, 'open_file_manager')
    const calls = await findCommand(page, 'open_file_manager')
    expect(calls[0].args).toMatchObject({ path: '/tmp/test-repo' })
    await expect(page.locator('gn-toast-container .toast.error')).toHaveCount(0)
  })

  test('Open in Editor targets the repository root of the clicked tab', async ({ page }) => {
    await page.locator('gn-toolbar .tab').nth(2).click({ button: 'right' })
    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Open in Editor' }).click()

    await waitForCommand(page, 'open_in_configured_editor')
    const calls = await findCommand(page, 'open_in_configured_editor')
    expect(calls[0].args).toMatchObject({
      path: '/work/client-b/api',
      filePath: '/work/client-b/api',
    })
    await expect(page.locator('gn-toast-container .toast.error')).toHaveCount(0)
  })

  test('a terminal that cannot be launched is reported to the user', async ({ page }) => {
    await injectCommandError(page, 'open_terminal', 'Operation failed: No terminal emulator found', 'OPERATION_FAILED')

    await page.locator('gn-toolbar .tab').first().click({ button: 'right' })
    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Open in Terminal' }).click()

    await expect(page.locator('gn-toast-container .toast.error')).toContainText('No terminal emulator found')
  })

  test('an editor that reports failure is not silently swallowed', async ({ page }) => {
    await injectCommandMock(page, {
      open_in_configured_editor: { success: false, message: 'No editor configured' },
    })

    await page.locator('gn-toolbar .tab').first().click({ button: 'right' })
    await page.locator('gn-toolbar .context-menu-item', { hasText: 'Open in Editor' }).click()

    await expect(page.locator('gn-toast-container .toast.error')).toContainText('No editor configured')
  })
})
