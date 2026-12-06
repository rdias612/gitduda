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
  await expect(gitMenu.getByRole('menuitem', { name: 'Configuration', exact: true })).toBeEnabled()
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

test('keeps branch, Git actions and on-demand search reachable at minimum width', async ({ page }) => {
  await initializeRepositoryStore(page)
  const toolbar = page.locator('gn-toolbar')
  await expect(toolbar.getByRole('combobox', { name: 'Current branch' })).toBeVisible()
  await expect(toolbar.getByRole('button', { name: /Fetch/ })).toBeVisible()
  await expect(toolbar.getByRole('tab').first()).toBeInViewport()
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
  await expect(menubar.getByRole('menuitem')).toHaveText(['File', 'Git', 'Repository', 'Branch', 'View', 'Settings', 'Help'])

  const settings = page.getByRole('dialog', { name: 'Settings' })
  const settingsItem = menubar.getByRole('menuitem', { name: 'Settings', exact: true })
  await menubar.getByRole('menuitem', { name: 'View', exact: true }).click()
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
