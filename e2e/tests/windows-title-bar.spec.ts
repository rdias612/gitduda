import { expect, test } from '@playwright/test'
import { initializeRepositoryStore, setupTauriMocks } from '../fixtures/tauri-mock'
import { injectCommandMock, startCommandCapture, waitForCommand } from '../fixtures/test-helpers'

test.use({
  locale: 'en-US',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36',
  viewport: { width: 800, height: 600 },
})

test.beforeEach(async ({ page }) => {
  await setupTauriMocks(page)
  await page.addInitScript(() => Object.defineProperty(window, 'isTauri', { value: true }))
  await page.goto('/')
  await expect(page.locator('gn-welcome')).toBeVisible()
})

test('operates the window with the Tauri commands that preserve close handling', async ({ page }) => {
  const titleBar = page.locator('gn-title-bar')
  await startCommandCapture(page)
  await injectCommandMock(page, { 'plugin:window|is_maximized': true })

  await titleBar.getByRole('button', { name: 'Maximize' }).click()
  await waitForCommand(page, 'plugin:window|toggle_maximize')
  await expect(titleBar.getByRole('button', { name: 'Restore Down' })).toBeVisible()
  const restoreIcon = titleBar.getByRole('button', { name: 'Restore Down' }).locator('rect')
  expect(await restoreIcon.evaluate(element => element instanceof SVGRectElement)).toBe(true)

  await titleBar.getByRole('button', { name: 'Minimize' }).click()
  await waitForCommand(page, 'plugin:window|minimize')
  await titleBar.getByRole('button', { name: 'Close Window' }).click()
  await waitForCommand(page, 'plugin:window|close')
})

test('navigates the menus by keyboard and follows repository availability', async ({ page }) => {
  const titleBar = page.locator('gn-title-bar')
  const gitMenu = titleBar.getByRole('menu', { name: 'Git' })
  const menu = titleBar.getByRole('menu', { name: 'Repository' })
  await page.keyboard.press('F10')
  await expect(titleBar.getByRole('menuitem', { name: 'Open Repository' })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(gitMenu.getByRole('menuitem')).toHaveText(['Configuration', 'System Git Accounts', 'SSH Key Management', 'Repository Authentication', 'Profiles & Accounts'])
  await expect(gitMenu.getByRole('menuitem', { name: 'Configuration', exact: true })).toBeEnabled()
  await expect(gitMenu.getByRole('menuitem', { name: 'System Git Accounts', exact: true })).toBeEnabled()
  await expect(gitMenu.getByRole('menuitem', { name: 'SSH Key Management', exact: true })).toBeEnabled()
  await expect(gitMenu.getByRole('menuitem', { name: 'Repository Authentication', exact: true })).toBeEnabled()
  await expect(gitMenu.getByRole('menuitem', { name: 'Profiles & Accounts', exact: true })).toBeEnabled()
  await page.keyboard.press('ArrowRight')
  await expect(menu.getByRole('menuitem', { name: /Fetch/ })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(titleBar.getByRole('menuitem', { name: 'Repository' })).toBeFocused()
  await expect(menu).toHaveCount(0)

  await initializeRepositoryStore(page)
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitem', { name: /Fetch/ })).toBeEnabled()
  await menu.getByRole('menuitem', { name: 'Remotes' }).click()
  await expect(page.locator('gn-remote-dialog')).toBeVisible()
})

test('Open menu exposes Workspaces without a repository and omits Close Window', async ({ page }) => {
  const titleBar = page.locator('gn-title-bar')
  const menubar = titleBar.getByRole('menubar')
  const openMenu = titleBar.getByRole('menu', { name: 'Open' })

  await menubar.getByRole('menuitem', { name: 'Open', exact: true }).click()
  await expect(openMenu).toBeVisible()
  await expect(openMenu.getByRole('menuitem')).toHaveText(['Open Repository', 'Clone Repository', 'New Repository', 'Workspaces', 'Close Repository Tab'])
  await expect(openMenu.getByRole('menuitem', { name: 'Workspaces', exact: true })).toBeEnabled()
  await expect(openMenu.getByRole('menuitem', { name: 'Close Repository Tab', exact: true })).toBeDisabled()
  await expect(openMenu.getByRole('menuitem', { name: 'Close Window' })).toHaveCount(0)

  await openMenu.getByRole('menuitem', { name: 'Workspaces', exact: true }).click()
  await expect(page.locator('gn-workspace-manager-dialog[open]')).toBeVisible()
})

test('Git menu exposes all 5 auth and configuration items enabled without a repository and opens each dialog', async ({ page }) => {
  const titleBar = page.locator('gn-title-bar')
  const menubar = titleBar.getByRole('menubar')
  const gitMenu = titleBar.getByRole('menu', { name: 'Git' })

  await injectCommandMock(page, {
    list_system_cli_providers: [],
    get_system_git_credential_overview: { configuredHelpers: [], gcmAvailable: false, gcmVersion: null, entries: [] },
  })
  await menubar.getByRole('menuitem', { name: 'Git', exact: true }).click()
  await expect(gitMenu).toBeVisible()
  await expect(gitMenu.getByRole('menuitem')).toHaveText(['Configuration', 'System Git Accounts', 'SSH Key Management', 'Repository Authentication', 'Profiles & Accounts'])

  await gitMenu.getByRole('menuitem', { name: 'Configuration', exact: true }).click()
  await expect(page.locator('gn-config-dialog[scope="global"] gn-modal[open]')).toBeVisible()
  await page.keyboard.press('Escape')

  await menubar.getByRole('menuitem', { name: 'Git', exact: true }).click()
  await gitMenu.getByRole('menuitem', { name: 'System Git Accounts', exact: true }).click()
  await expect(page.locator('gn-system-accounts-dialog gn-modal[open]')).toBeVisible()
  await page.keyboard.press('Escape')

  await menubar.getByRole('menuitem', { name: 'Git', exact: true }).click()
  await gitMenu.getByRole('menuitem', { name: 'SSH Key Management', exact: true }).click()
  await expect(page.locator('gn-ssh-dialog gn-modal[open]')).toBeVisible()
  await page.keyboard.press('Escape')

  await menubar.getByRole('menuitem', { name: 'Git', exact: true }).click()
  await gitMenu.getByRole('menuitem', { name: 'Repository Authentication', exact: true }).click()
  await expect(page.locator('gn-repo-auth-dialog gn-modal[open]')).toBeVisible()
  await page.keyboard.press('Escape')

  await menubar.getByRole('menuitem', { name: 'Git', exact: true }).click()
  await gitMenu.getByRole('menuitem', { name: 'Profiles & Accounts', exact: true }).click()
  await expect(page.locator('gn-profile-manager-dialog[open] .dialog')).toBeVisible()
  await expect(page.locator('gn-toast-container .toast.error')).toHaveCount(0)
})

test('keeps branch, Git actions and on-demand search reachable at minimum width', async ({ page }) => {
  await initializeRepositoryStore(page)
  const toolbar = page.locator('gn-toolbar')
  await expect(toolbar.getByRole('combobox', { name: 'Current branch' })).toBeVisible()
  await expect(toolbar.getByRole('button', { name: /Fetch/ })).toBeVisible()
  await expect(toolbar.locator('.tab .tab-main').first()).toBeInViewport()
  await expect(toolbar.locator('gn-search-bar')).toHaveCount(0)
  await toolbar.getByRole('button', { name: 'Search commits' }).click()
  await expect(toolbar.locator('gn-search-bar')).toBeVisible()
})

test('opens settings from the title bar and changes theme inside settings', async ({ page }) => {
  const titleBar = page.locator('gn-title-bar')
  const toolbar = page.locator('gn-toolbar')
  const menubar = titleBar.getByRole('menubar')
  await expect(toolbar.getByRole('button', { name: 'More Tools' })).toHaveCount(0)
  await expect(toolbar.getByRole('button', { name: 'Settings' })).toHaveCount(0)
  await expect(menubar.getByRole('menuitem')).toHaveText(['Open', 'Git', 'Repository', 'Branch', 'Settings', 'Help'])

  const settings = page.getByRole('dialog', { name: 'Settings' })
  const settingsItem = menubar.getByRole('menuitem', { name: 'Settings', exact: true })
  await menubar.getByRole('menuitem', { name: 'Branch', exact: true }).click()
  await page.keyboard.press('ArrowRight')
  await expect(settingsItem).toBeFocused()
  await expect(settings).toHaveCount(0)
  await page.keyboard.press('Enter')
  await expect(settings).toBeVisible()
  await page.locator('gn-settings-dialog').getByRole('combobox', { name: 'Theme', exact: true }).selectOption('light')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')

  await page.keyboard.press('Escape')
  await expect(settings).toHaveCount(0)
  await settingsItem.click()
  await expect(settings).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settings).toHaveCount(0)
  await titleBar.getByRole('menuitem', { name: 'Help', exact: true }).click()
  await titleBar.getByRole('menuitem', { name: /Keyboard Shortcuts/ }).click()
  await expect(page.locator('gn-keyboard-shortcuts-dialog[open]')).toBeVisible()
  await page.keyboard.press('Escape')
  await titleBar.getByRole('menuitem', { name: 'Help', exact: true }).click()
  await titleBar.getByRole('menuitem', { name: /About Gitduda/ }).click()
  await expect(page.locator('gn-modal.about-modal')).toBeVisible()
  await expect(page.locator('gn-about-dialog')).toBeVisible()
})

test('toggles Output and Terminal from the title bar while preserving focus and menu sync', async ({ page }) => {
  const titleBar = page.locator('gn-title-bar')
  const panelToggles = titleBar.getByRole('group', { name: 'Repository panels' })
  const outputToggle = titleBar.getByRole('button', { name: 'Output', exact: true })
  const terminalToggle = titleBar.getByRole('button', { name: 'Terminal', exact: true })

  await expect(panelToggles).toHaveCount(0)
  await expect(outputToggle).toHaveCount(0)
  await expect(terminalToggle).toHaveCount(0)

  await injectCommandMock(page, {
    pty_spawn: { id: 1, cwd: '/tmp/test-repo', program: '/bin/bash', pid: 4242, cols: 80, rows: 24, startedAt: 0 },
    pty_resize: null,
    pty_kill: null,
  })
  await initializeRepositoryStore(page)

  await expect(panelToggles).toBeVisible()
  await expect(outputToggle).toBeVisible()
  await expect(terminalToggle).toBeVisible()
  await expect(outputToggle).toHaveAttribute('aria-pressed', 'false')
  await expect(terminalToggle).toHaveAttribute('aria-pressed', 'false')

  await outputToggle.click()
  await expect(page.locator('gn-output-panel')).toBeVisible()
  await expect(outputToggle).toHaveAttribute('aria-pressed', 'true')
  await expect(outputToggle).toBeFocused()

  await outputToggle.click()
  await expect(page.locator('gn-output-panel')).toHaveCount(0)
  await expect(outputToggle).toHaveAttribute('aria-pressed', 'false')
  await expect(outputToggle).toBeFocused()

  await terminalToggle.click()
  await expect(page.locator('gn-terminal-panel')).toBeVisible()
  await expect(terminalToggle).toHaveAttribute('aria-pressed', 'true')
  await expect(terminalToggle).toBeFocused()
  await expect(page.locator('gn-toast-container .toast.error')).toHaveCount(0)

  await terminalToggle.click()
  await expect(page.locator('gn-terminal-panel')).toHaveCount(0)
  await expect(terminalToggle).toHaveAttribute('aria-pressed', 'false')
  await expect(terminalToggle).toBeFocused()

  const menubar = titleBar.getByRole('menubar')
  const repoMenu = titleBar.getByRole('menu', { name: 'Repository' })

  await menubar.getByRole('menuitem', { name: 'Repository', exact: true }).click()
  await repoMenu.getByRole('menuitem', { name: /Toggle Output Panel/ }).click()
  await expect(page.locator('gn-output-panel')).toBeVisible()
  await expect(outputToggle).toHaveAttribute('aria-pressed', 'true')

  await menubar.getByRole('menuitem', { name: 'Repository', exact: true }).click()
  await repoMenu.getByRole('menuitem', { name: /Toggle Terminal/ }).click()
  await expect(page.locator('gn-terminal-panel')).toBeVisible()
  await expect(terminalToggle).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('gn-toast-container .toast.error')).toHaveCount(0)

  await menubar.getByRole('menuitem', { name: 'Repository', exact: true }).click()
  await repoMenu.getByRole('menuitem', { name: /Toggle Output Panel/ }).click()
  await expect(page.locator('gn-output-panel')).toHaveCount(0)
  await expect(outputToggle).toHaveAttribute('aria-pressed', 'false')
})
