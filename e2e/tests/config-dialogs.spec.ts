import { expect, test, type Page } from '@playwright/test'
import { initializeRepositoryStore, setupOpenRepository, setupTauriMocks } from '../fixtures/tauri-mock'
import {
  autoCancelDialogs,
  autoConfirmDialogs,
  findCommand,
  getCapturedDialogs,
  injectCommandError,
  injectCommandHang,
  injectCommandMock,
  isAppDialogOpen,
  openViaCommandPalette,
  startCommandCapture,
  startCommandCaptureWithMocks,
} from '../fixtures/test-helpers'

/**
 * E2E tests for the separated Git Configuration dialogs:
 * - Global Configuration (`gn-config-dialog[scope="global"]`), opened via
 *   Git → Configuration or command palette "Git Configuration" (works with no repo open).
 * - Repository Configuration (`gn-config-dialog[scope="local"]`), opened via
 *   Repository → Repository Configuration or command palette "Repository Configuration"
 *   (requires an open repository).
 */

const GLOBAL_DIALOG = 'gn-config-dialog[scope="global"]'
const LOCAL_DIALOG = 'gn-config-dialog[scope="local"]'

interface StatefulConfigSeed {
  globalIdentity?: { name: string | null; email: string | null }
  localIdentities?: Record<string, { name: string | null; email: string | null }>
  globalSettings?: Record<string, string>
  localSettings?: Record<string, Record<string, string>>
  globalAliases?: Array<{ name: string; command: string }>
  localAliases?: Record<string, Array<{ name: string; command: string }>>
}

/** Open the global Git Configuration dialog via the command palette. */
async function openGlobalConfigDialog(page: Page): Promise<void> {
  await openViaCommandPalette(page, 'Git Configuration')
  await page.locator(`${GLOBAL_DIALOG} gn-modal[open]`).waitFor({ state: 'visible', timeout: 5000 })
}

/** Open the local Repository Configuration dialog via the command palette. */
async function openLocalConfigDialog(page: Page): Promise<void> {
  await openViaCommandPalette(page, 'Repository Configuration')
  await page.locator(`${LOCAL_DIALOG} gn-modal[open]`).waitFor({ state: 'visible', timeout: 5000 })
}

/**
 * Install an in-memory stateful backend mock for global and per-repo git config,
 * settings, and aliases, then start command capture on top of it.
 */
async function installStatefulConfigMock(page: Page, seed: StatefulConfigSeed = {}): Promise<void> {
  await page.evaluate(initial => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__
    const originalInvoke = internals.invoke

    const globalIdentity = {
      name: initial.globalIdentity?.name ?? null,
      email: initial.globalIdentity?.email ?? null,
    }
    const localIdentities: Record<string, { name: string | null; email: string | null }> = {
      ...(initial.localIdentities ?? {}),
    }
    const globalSettings: Record<string, string> = { ...(initial.globalSettings ?? {}) }
    const localSettings: Record<string, Record<string, string>> = { ...(initial.localSettings ?? {}) }
    const globalAliases: Array<{ name: string; command: string }> = [...(initial.globalAliases ?? [])]
    const localAliases: Record<string, Array<{ name: string; command: string }>> = Object.fromEntries(Object.entries(initial.localAliases ?? {}).map(([repo, list]) => [repo, [...list]]))
    const knownKeys = ['core.autocrlf', 'push.default', 'pull.rebase', 'core.editor']

    internals.invoke = async (command: string, rawArgs?: unknown) => {
      const args = (rawArgs ?? {}) as Record<string, unknown>
      const isGlobal = args.global === true
      const repoPath = typeof args.path === 'string' ? args.path : ''

      switch (command) {
        case 'get_user_identity': {
          if (isGlobal) {
            return {
              name: globalIdentity.name,
              email: globalIdentity.email,
              nameIsGlobal: !!globalIdentity.name,
              emailIsGlobal: !!globalIdentity.email,
              nameScope: globalIdentity.name ? 'global' : 'unset',
              emailScope: globalIdentity.email ? 'global' : 'unset',
            }
          }
          const local = localIdentities[repoPath] ?? { name: null, email: null }
          const name = local.name ?? globalIdentity.name
          const email = local.email ?? globalIdentity.email
          const nameIsGlobal = !local.name && !!globalIdentity.name
          const emailIsGlobal = !local.email && !!globalIdentity.email
          return {
            name,
            email,
            nameIsGlobal,
            emailIsGlobal,
            nameScope: local.name ? 'local' : globalIdentity.name ? 'global' : 'unset',
            emailScope: local.email ? 'local' : globalIdentity.email ? 'global' : 'unset',
          }
        }

        case 'set_user_identity': {
          const name = typeof args.name === 'string' && args.name.length > 0 ? args.name : null
          const email = typeof args.email === 'string' && args.email.length > 0 ? args.email : null
          if (isGlobal) {
            globalIdentity.name = name
            globalIdentity.email = email
          } else {
            localIdentities[repoPath] = { name, email }
          }
          return null
        }

        case 'get_common_settings': {
          const repoMap = localSettings[repoPath] ?? {}
          return knownKeys.map(key => {
            if (isGlobal) {
              const val = globalSettings[key] ?? ''
              return { key, value: val, scope: val ? 'global' : 'unset' }
            }
            if (repoMap[key]) {
              return { key, value: repoMap[key], scope: 'local' }
            }
            if (globalSettings[key]) {
              return { key, value: globalSettings[key], scope: 'global' }
            }
            return { key, value: '', scope: 'unset' }
          })
        }

        case 'set_config_value': {
          const key = String(args.key)
          const value = String(args.value)
          if (isGlobal) {
            globalSettings[key] = value
          } else {
            localSettings[repoPath] = localSettings[repoPath] ?? {}
            localSettings[repoPath][key] = value
          }
          return null
        }

        case 'unset_config_value': {
          const key = String(args.key)
          if (isGlobal) {
            delete globalSettings[key]
          } else if (localSettings[repoPath]) {
            delete localSettings[repoPath][key]
          }
          return null
        }

        case 'get_aliases': {
          if (isGlobal) {
            return globalAliases.map(a => ({ name: a.name, command: a.command, isGlobal: true, scope: 'global' }))
          }
          const repoList = localAliases[repoPath] ?? []
          const byName = new Map<string, { name: string; command: string; isGlobal: boolean; scope: string }>()
          for (const a of globalAliases) {
            byName.set(a.name, { name: a.name, command: a.command, isGlobal: true, scope: 'global' })
          }
          for (const a of repoList) {
            byName.set(a.name, { name: a.name, command: a.command, isGlobal: false, scope: 'local' })
          }
          return Array.from(byName.values())
        }

        case 'set_alias': {
          const name = String(args.name)
          const cmd = String(args.command)
          if (isGlobal) {
            const idx = globalAliases.findIndex(a => a.name === name)
            if (idx >= 0) globalAliases[idx].command = cmd
            else globalAliases.push({ name, command: cmd })
          } else {
            localAliases[repoPath] = localAliases[repoPath] ?? []
            const idx = localAliases[repoPath].findIndex(a => a.name === name)
            if (idx >= 0) localAliases[repoPath][idx].command = cmd
            else localAliases[repoPath].push({ name, command: cmd })
          }
          return null
        }

        case 'delete_alias': {
          const name = String(args.name)
          if (isGlobal) {
            const idx = globalAliases.findIndex(a => a.name === name)
            if (idx >= 0) globalAliases.splice(idx, 1)
          } else if (localAliases[repoPath]) {
            localAliases[repoPath] = localAliases[repoPath].filter(a => a.name !== name)
          }
          return null
        }

        default:
          return originalInvoke(command, rawArgs)
      }
    }
  }, seed)

  await startCommandCapture(page)
}

// --------------------------------------------------------------------------
// Application Menu Integration (Git -> Configuration & Repository -> Repository Configuration)
// --------------------------------------------------------------------------
test.describe('Config Dialogs - Application Menu Integration', () => {
  test.use({
    locale: 'en-US',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36',
    viewport: { width: 1024, height: 700 },
  })

  test.beforeEach(async ({ page }) => {
    await setupTauriMocks(page)
    await page.addInitScript(() => Object.defineProperty(window, 'isTauri', { value: true }))
    await page.goto('/')
    await expect(page.locator('gn-welcome')).toBeVisible()
  })

  test('exposes Git -> Configuration without repo and gates Repository -> Repository Configuration on open repo', async ({ page }) => {
    await startCommandCaptureWithMocks(page, {
      get_user_identity: { name: 'Global User', email: 'global@example.com', nameIsGlobal: true, emailIsGlobal: true, nameScope: 'global', emailScope: 'global' },
      get_common_settings: [],
      get_aliases: [],
    })

    const titleBar = page.locator('gn-title-bar')
    const menubar = titleBar.getByRole('menubar')

    // Without an open repository, Git -> Configuration is enabled
    await menubar.getByRole('menuitem', { name: 'Git', exact: true }).click()
    const gitMenu = titleBar.getByRole('menu', { name: 'Git' })
    const gitConfigItem = gitMenu.getByRole('menuitem', { name: 'Configuration', exact: true })
    await expect(gitConfigItem).toBeVisible()
    await expect(gitConfigItem).toBeEnabled()
    await page.keyboard.press('Escape')
    await expect(gitMenu).toHaveCount(0)

    // Repository -> Repository Configuration is present but disabled without a repository
    await menubar.getByRole('menuitem', { name: 'Repository', exact: true }).click()
    const repoMenu = titleBar.getByRole('menu', { name: 'Repository' })
    const repoConfigItem = repoMenu.getByRole('menuitem', { name: 'Repository Configuration', exact: true })
    await expect(repoConfigItem).toBeVisible()
    await expect(repoConfigItem).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(repoMenu).toHaveCount(0)

    // Clicking Git -> Configuration opens the global modal
    await menubar.getByRole('menuitem', { name: 'Git', exact: true }).click()
    await gitMenu.getByRole('menuitem', { name: 'Configuration', exact: true }).click()
    await expect(page.locator(`${GLOBAL_DIALOG} gn-modal[open]`)).toBeVisible()
    await expect(page.locator(`${GLOBAL_DIALOG} gn-modal .title`)).toHaveText('Git Configuration')
    await expect(page.locator(LOCAL_DIALOG)).toHaveCount(0)

    await page.locator(`${GLOBAL_DIALOG} gn-modal .close-btn`).click()
    await expect(page.locator(`${GLOBAL_DIALOG} gn-modal[open]`)).toHaveCount(0)

    // Opening a repository enables Repository -> Repository Configuration and opens the local modal
    await initializeRepositoryStore(page)
    await menubar.getByRole('menuitem', { name: 'Repository', exact: true }).click()
    await expect(repoConfigItem).toBeEnabled()
    await repoConfigItem.click()
    await expect(page.locator(`${LOCAL_DIALOG} gn-modal[open]`)).toBeVisible()
    await expect(page.locator(`${LOCAL_DIALOG} gn-modal .title`)).toHaveText('Repository Configuration')
  })
})

// --------------------------------------------------------------------------
// Global Config Dialog (without repository)
// --------------------------------------------------------------------------
test.describe('Global Config Dialog - Without Repository', () => {
  test.beforeEach(async ({ page }) => {
    await setupTauriMocks(page)
    await page.goto('/')
    await page.waitForLoadState('domcontentloaded')
    await expect(page.locator('gn-welcome')).toBeVisible()

    await startCommandCaptureWithMocks(page, {
      get_user_identity: {
        name: 'Global User',
        email: 'global@example.com',
        nameIsGlobal: true,
        emailIsGlobal: true,
        nameScope: 'global',
        emailScope: 'global',
      },
      get_common_settings: [
        { key: 'core.autocrlf', value: 'input', scope: 'global' },
        { key: 'pull.rebase', value: '', scope: 'unset' },
        { key: 'core.editor', value: '', scope: 'unset' },
      ],
      get_aliases: [{ name: 'co', command: 'checkout', isGlobal: true, scope: 'global' }],
      set_user_identity: null,
      set_config_value: null,
      unset_config_value: null,
      set_alias: null,
      delete_alias: null,
    })

    await openGlobalConfigDialog(page)
  })

  test('opens without repository, renders no scope toggle, and loads with global: true and path: null', async ({ page }) => {
    const dialog = page.locator(GLOBAL_DIALOG)
    await expect(dialog.locator('gn-modal[open]')).toBeVisible()
    await expect(dialog.locator('gn-modal .title')).toHaveText('Git Configuration')
    await expect(dialog.locator('.scope-toggle, .scope-btn')).toHaveCount(0)
    await expect(page.locator(LOCAL_DIALOG)).toHaveCount(0)

    const identityCmds = await findCommand(page, 'get_user_identity')
    const settingsCmds = await findCommand(page, 'get_common_settings')
    const aliasesCmds = await findCommand(page, 'get_aliases')

    expect(identityCmds.at(-1)?.args).toMatchObject({ path: null, global: true })
    expect(settingsCmds.at(-1)?.args).toMatchObject({ path: null, global: true })
    expect(aliasesCmds.at(-1)?.args).toMatchObject({ path: null, global: true })
  })

  test('saves global identity with global: true and path: null', async ({ page }) => {
    const dialog = page.locator(GLOBAL_DIALOG)
    await expect(dialog.locator('.btn-primary')).toHaveText('Save to global')

    const inputs = dialog.locator('.form-group input')
    await inputs.nth(0).fill('Ada Global')
    await inputs.nth(1).fill('ada-global@example.com')
    await dialog.locator('.btn-primary').click()

    const cmds = await findCommand(page, 'set_user_identity')
    expect(cmds.length).toBeGreaterThan(0)
    expect(cmds.at(-1)?.args).toMatchObject({
      path: null,
      name: 'Ada Global',
      email: 'ada-global@example.com',
      global: true,
    })
    await expect(dialog.locator('.error-banner')).not.toBeVisible()
  })

  test('saves and clears global settings with global: true and path: null', async ({ page }) => {
    const dialog = page.locator(GLOBAL_DIALOG)
    await dialog.locator('.tab', { hasText: 'Settings' }).click()
    await dialog.locator('.setting-item').first().waitFor({ state: 'visible' })

    const rebase = dialog.locator('.setting-item').nth(1)
    await rebase.locator('.setting-value select').selectOption('true')
    expect(await findCommand(page, 'set_config_value')).toHaveLength(0)
    await injectCommandMock(page, {
      get_common_settings: [
        { key: 'core.autocrlf', value: 'input', scope: 'global' },
        { key: 'pull.rebase', value: 'true', scope: 'global' },
        { key: 'core.editor', value: '', scope: 'unset' },
      ],
    })
    await dialog.getByRole('button', { name: 'Confirm Changes' }).click()

    await expect(rebase.locator('.scope-badge')).toHaveText('global')
    const setCmds = await findCommand(page, 'set_config_value')
    expect(setCmds.at(-1)?.args).toMatchObject({
      path: null,
      key: 'pull.rebase',
      value: 'true',
      global: true,
    })

    await injectCommandMock(page, {
      get_common_settings: [
        { key: 'core.autocrlf', value: '', scope: 'unset' },
        { key: 'pull.rebase', value: 'true', scope: 'global' },
        { key: 'core.editor', value: '', scope: 'unset' },
      ],
    })
    const autocrlf = dialog.locator('.setting-item').nth(0)
    await autocrlf.locator('.setting-value select').selectOption({ value: '' })
    expect(await findCommand(page, 'unset_config_value')).toHaveLength(0)
    await dialog.getByRole('button', { name: 'Confirm Changes' }).click()

    const unsetCmds = await findCommand(page, 'unset_config_value')
    expect(unsetCmds.at(-1)?.args).toMatchObject({
      path: null,
      key: 'core.autocrlf',
      global: true,
    })
  })

  test('creates and deletes global aliases with global: true and path: null', async ({ page }) => {
    await autoConfirmDialogs(page)
    const dialog = page.locator(GLOBAL_DIALOG)
    await dialog.locator('.tab', { hasText: 'Aliases' }).click()
    await dialog.locator('.alias-item').first().waitFor({ state: 'visible' })

    await expect(dialog.locator('.add-alias-form h4')).toHaveText('Add Global Alias')
    await expect(dialog.locator('.add-alias-form .btn-primary')).toHaveText('Add global alias')

    const inputs = dialog.locator('.inline-form input')
    await inputs.nth(0).fill('br')
    await inputs.nth(1).fill('branch')
    await dialog.locator('.add-alias-form .btn-primary').click()

    const addCmds = await findCommand(page, 'set_alias')
    expect(addCmds.at(-1)?.args).toMatchObject({
      path: null,
      name: 'br',
      command: 'branch',
      global: true,
    })

    const deleteBtn = dialog.locator('.alias-item').first().locator('.btn-icon.danger')
    await expect(deleteBtn).toBeEnabled()
    await deleteBtn.click()

    // The delete is confirm-gated; the auto-confirm resolves asynchronously, so poll for the command.
    await expect.poll(async () => (await findCommand(page, 'delete_alias')).at(-1)?.args).toMatchObject({ path: null, name: 'co', global: true })
  })

  test('closes gitConfig dialog state when closed', async ({ page }) => {
    await page.locator(`${GLOBAL_DIALOG} gn-modal .close-btn`).click()
    await expect(page.locator(`${GLOBAL_DIALOG} gn-modal[open]`)).toHaveCount(0)
    expect(await isAppDialogOpen(page, 'gitConfig')).toBe(false)
  })
})

test.describe('Global Config Dialog - Aliases Tab Empty State', () => {
  test('shows global empty state when no global aliases are configured', async ({ page }) => {
    await setupTauriMocks(page)
    await page.goto('/')
    await page.waitForLoadState('domcontentloaded')

    await startCommandCaptureWithMocks(page, {
      get_user_identity: { name: '', email: '', nameIsGlobal: false, emailIsGlobal: false },
      get_common_settings: [],
      get_aliases: [],
    })

    await openGlobalConfigDialog(page)
    const dialog = page.locator(GLOBAL_DIALOG)
    await dialog.locator('.tab', { hasText: 'Aliases' }).click()
    await expect(dialog.locator('.empty-state', { hasText: 'No global aliases configured' })).toBeVisible()
  })
})

// --------------------------------------------------------------------------
// Local Config Dialog - Identity Tab
// --------------------------------------------------------------------------
test.describe('Config Dialog - Identity Tab', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)

    await startCommandCaptureWithMocks(page, {
      get_user_identity: {
        name: 'Test User',
        email: 'test@example.com',
        nameIsGlobal: false,
        emailIsGlobal: true,
      },
      get_common_settings: [
        { key: 'core.autocrlf', value: 'input', scope: 'local' },
        { key: 'push.default', value: 'current', scope: 'global' },
      ],
      get_aliases: [
        { name: 'co', command: 'checkout', isGlobal: true },
        { name: 'st', command: 'status', isGlobal: false },
      ],
      set_user_identity: null,
    })

    await openLocalConfigDialog(page)
  })

  test('should display the local dialog with Identity tab active by default', async ({ page }) => {
    const dialog = page.locator(LOCAL_DIALOG)
    await expect(dialog.locator('gn-modal[open]')).toBeVisible()
    await expect(dialog.locator('gn-modal .title')).toHaveText('Repository Configuration')
    await expect(dialog.locator('.tab.active')).toHaveText('Identity')
  })

  test('should show Name and Email form fields populated from backend', async ({ page }) => {
    const inputs = page.locator(`${LOCAL_DIALOG} .form-group input`)
    await expect(inputs.nth(0)).toHaveValue('Test User')
    await expect(inputs.nth(1)).toHaveValue('test@example.com')
  })

  test('should not render a Repository/Global scope toggle', async ({ page }) => {
    const dialog = page.locator(LOCAL_DIALOG)
    await expect(dialog.locator('.scope-toggle, .scope-btn')).toHaveCount(0)
    await expect(dialog.locator('.btn-primary')).toHaveText('Save to repository')
  })

  test('should show scope badge "from global" on email field', async ({ page }) => {
    await expect(page.locator(`${LOCAL_DIALOG} .scope-badge`, { hasText: 'from global' })).toBeVisible()
  })

  test('should call set_user_identity with local scope when clicking Save', async ({ page }) => {
    const dialog = page.locator(LOCAL_DIALOG)
    await dialog.locator('.form-group input').first().fill('New Name')
    await dialog.locator('.btn-primary').click()

    const commands = await findCommand(page, 'set_user_identity')
    expect(commands.length).toBeGreaterThan(0)
    expect(commands.at(-1)?.args).toMatchObject({
      path: '/tmp/test-repo',
      name: 'New Name',
      global: false,
    })

    await expect(dialog.locator('.error-banner')).not.toBeVisible()
    await expect(dialog.locator('gn-modal[open]')).toBeVisible()
  })

  test('should show error banner when save fails', async ({ page }) => {
    await injectCommandError(page, 'set_user_identity', 'Permission denied')
    const dialog = page.locator(LOCAL_DIALOG)
    await dialog.locator('.btn-primary').click()
    await expect(dialog.locator('.error-banner')).toBeVisible()
  })
})

// --------------------------------------------------------------------------
// Local Config Dialog - Settings Tab
// --------------------------------------------------------------------------
test.describe('Config Dialog - Settings Tab', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)

    await installStatefulConfigMock(page, {
      globalSettings: { 'push.default': 'current' },
      localSettings: { '/tmp/test-repo': { 'core.autocrlf': 'input' } },
    })

    await openLocalConfigDialog(page)

    await page.locator(`${LOCAL_DIALOG} .tab`, { hasText: 'Settings' }).click()
    await page.locator(`${LOCAL_DIALOG} .settings-list, ${LOCAL_DIALOG} .setting-item`).first().waitFor({ state: 'visible' })
  })

  test('should display setting items loaded from backend', async ({ page }) => {
    await expect(page.locator(`${LOCAL_DIALOG} .setting-item`)).toHaveCount(4)
  })

  test('should render an editor for settings that are not configured yet', async ({ page }) => {
    const items = page.locator(`${LOCAL_DIALOG} .setting-item`)

    const rebase = items.nth(2)
    await expect(rebase.locator('.setting-key')).toHaveText('pull.rebase')
    await expect(rebase.locator('.scope-badge')).toHaveText('not set')
    await expect(rebase.locator('.setting-value select')).toHaveValue('')
    await expect(rebase.locator('.setting-value select option')).toContainText(['Not set', 'true', 'false', 'merges', 'interactive'])

    const editor = items.nth(3)
    await expect(editor.locator('.scope-badge')).toHaveText('not set')
    await expect(editor.locator('.setting-value input')).toHaveValue('')
  })

  test('should set a previously unset setting from its dropdown', async ({ page }) => {
    const rebase = page.locator(`${LOCAL_DIALOG} .setting-item`).nth(2)
    await rebase.locator('.setting-value select').selectOption('true')
    expect(await findCommand(page, 'set_config_value')).toHaveLength(0)
    await page.locator(LOCAL_DIALOG).getByRole('button', { name: 'Confirm Changes' }).click()
    await expect(rebase.locator('.scope-badge')).toHaveText('local')

    const commands = await findCommand(page, 'set_config_value')
    expect(commands.length).toBeGreaterThan(0)
    expect(commands.at(-1)?.args).toMatchObject({
      path: '/tmp/test-repo',
      key: 'pull.rebase',
      value: 'true',
      global: false,
    })

    await expect(page.locator(`${LOCAL_DIALOG} .error-banner`)).not.toBeVisible()
    await expect(rebase.locator('.setting-value select')).toHaveValue('true')
    await expect(rebase.locator('.scope-badge')).toHaveText('local')
  })

  test('should set a previously unset free-form setting by typing', async ({ page }) => {
    const editor = page.locator(`${LOCAL_DIALOG} .setting-item`).nth(3)
    const input = editor.locator('.setting-value input')
    await input.fill('code --wait')
    await input.dispatchEvent('change')
    expect(await findCommand(page, 'set_config_value')).toHaveLength(0)
    await page.locator(LOCAL_DIALOG).getByRole('button', { name: 'Confirm Changes' }).click()
    await expect(editor.locator('.scope-badge')).toHaveText('local')

    const commands = await findCommand(page, 'set_config_value')
    expect(commands.length).toBeGreaterThan(0)
    expect(commands.at(-1)?.args).toMatchObject({
      path: '/tmp/test-repo',
      key: 'core.editor',
      value: 'code --wait',
      global: false,
    })

    await expect(editor.locator('.scope-badge')).toHaveText('local')
  })

  test('each setting should show its key and scope badge', async ({ page }) => {
    const items = page.locator(`${LOCAL_DIALOG} .setting-item`)

    await expect(items.nth(0).locator('.setting-key')).toHaveText('core.autocrlf')
    await expect(items.nth(0).locator('.scope-badge')).toHaveText('local')
    await expect(items.nth(1).locator('.setting-key')).toHaveText('push.default')
    await expect(items.nth(1).locator('.scope-badge')).toHaveText('global')
  })

  test('confirming a changed setting calls set_config_value', async ({ page }) => {
    const select = page.locator(`${LOCAL_DIALOG} .setting-value select`).first()
    await select.selectOption('true')
    expect(await findCommand(page, 'set_config_value')).toHaveLength(0)
    await page.locator(LOCAL_DIALOG).getByRole('button', { name: 'Confirm Changes' }).click()
    await expect(select).toHaveValue('true')

    const commands = await findCommand(page, 'set_config_value')
    expect(commands.length).toBeGreaterThan(0)

    await expect(page.locator(`${LOCAL_DIALOG} .error-banner`)).not.toBeVisible()
    await expect(select).toHaveValue('true')
  })

  test('should clear a configured setting instead of writing an empty value', async ({ page }) => {
    await injectCommandMock(page, {
      get_common_settings: [
        { key: 'core.autocrlf', value: '', scope: 'unset' },
        { key: 'push.default', value: 'current', scope: 'global' },
        { key: 'pull.rebase', value: '', scope: 'unset' },
        { key: 'core.editor', value: '', scope: 'unset' },
      ],
    })

    const autocrlf = page.locator(`${LOCAL_DIALOG} .setting-item`).nth(0)
    await autocrlf.locator('.setting-value select').selectOption({ value: '' })
    expect(await findCommand(page, 'unset_config_value')).toHaveLength(0)
    await page.locator(LOCAL_DIALOG).getByRole('button', { name: 'Confirm Changes' }).click()

    const unsets = await findCommand(page, 'unset_config_value')
    expect(unsets.length).toBeGreaterThan(0)
    expect(unsets.at(-1)?.args).toMatchObject({
      path: '/tmp/test-repo',
      key: 'core.autocrlf',
      global: false,
    })

    const writes = await findCommand(page, 'set_config_value')
    expect(writes.length).toBe(0)

    await expect(page.locator(`${LOCAL_DIALOG} .error-banner`)).not.toBeVisible()
    await expect(autocrlf.locator('.scope-badge')).toHaveText('not set')
    await expect(autocrlf.locator('.setting-value select')).toHaveValue('')
  })

  test('should show the value uncovered from a broader scope after clearing', async ({ page }) => {
    await injectCommandMock(page, {
      get_common_settings: [
        { key: 'core.autocrlf', value: 'true', scope: 'global' },
        { key: 'push.default', value: 'current', scope: 'global' },
        { key: 'pull.rebase', value: '', scope: 'unset' },
        { key: 'core.editor', value: '', scope: 'unset' },
      ],
    })

    const autocrlf = page.locator(`${LOCAL_DIALOG} .setting-item`).nth(0)
    await autocrlf.locator('.setting-value select').selectOption({ value: '' })
    await page.locator(LOCAL_DIALOG).getByRole('button', { name: 'Confirm Changes' }).click()

    await expect(autocrlf.locator('.scope-badge')).toHaveText('global')
    await expect(autocrlf.locator('.setting-value select')).toHaveValue('true')
  })

  test('should show error banner when clearing a setting fails', async ({ page }) => {
    await injectCommandError(page, 'unset_config_value', 'Cannot unset a multi-valued key')

    const autocrlf = page.locator(`${LOCAL_DIALOG} .setting-item`).nth(0)
    await autocrlf.locator('.setting-value select').selectOption({ value: '' })
    await page.locator(LOCAL_DIALOG).getByRole('button', { name: 'Confirm Changes' }).click()

    await expect(page.locator(`${LOCAL_DIALOG} .error-banner`)).toBeVisible()
    await expect(autocrlf.locator('.scope-badge')).toHaveText('local')
  })

  test('clearing a local setting unsets it and removes the row', async ({ page }) => {
    await injectCommandMock(page, {
      get_common_settings: [{ key: 'push.default', value: 'current', scope: 'global' }],
    })

    const autocrlf = page.locator(`${LOCAL_DIALOG} .setting-item`).nth(0)
    await autocrlf.locator('.setting-value select').selectOption({ value: '' })
    await page.locator(LOCAL_DIALOG).getByRole('button', { name: 'Confirm Changes' }).click()

    const cleared = await findCommand(page, 'unset_config_value')
    expect(cleared.length).toBeGreaterThan(0)
    expect((cleared[0].args as { key: string }).key).toBe('core.autocrlf')

    expect((await findCommand(page, 'set_config_value')).length).toBe(0)

    await expect(page.locator(`${LOCAL_DIALOG} .setting-item`)).toHaveCount(1)
    await expect(page.locator('gn-toast-container .toast.success .toast-message').first()).toHaveText('Settings applied')
  })

  test('clearing an inherited setting keeps the row on its inherited scope', async ({ page }) => {
    const pushDefault = page.locator(`${LOCAL_DIALOG} .setting-item`).nth(1)
    await pushDefault.locator('.setting-value select').selectOption({ value: '' })
    await page.locator(LOCAL_DIALOG).getByRole('button', { name: 'Confirm Changes' }).click()

    await expect(page.locator('gn-toast-container .toast.success .toast-message').first()).toHaveText('Settings applied')
    await expect(pushDefault.locator('.scope-badge')).toHaveText('global')
    await expect(page.locator(`${LOCAL_DIALOG} .setting-item`)).toHaveCount(4)
  })

  test('shows an error banner when clearing a setting fails', async ({ page }) => {
    const input = page.locator(`${LOCAL_DIALOG} .setting-value input`).first()
    await input.fill('vim')
    await input.dispatchEvent('change')
    await page.locator(LOCAL_DIALOG).getByRole('button', { name: 'Confirm Changes' }).click()
    await expect(page.locator(`${LOCAL_DIALOG} .setting-item`).nth(3).locator('.scope-badge')).toHaveText('local')
    await injectCommandError(page, 'unset_config_value', 'Failed to unset config')
    await input.fill('')
    await input.dispatchEvent('change')
    await page.locator(LOCAL_DIALOG).getByRole('button', { name: 'Confirm Changes' }).click()

    await expect(page.locator(`${LOCAL_DIALOG} .error-banner`)).toBeVisible()
    await expect(input).toHaveValue('')
  })

  test('should show error banner when setting save fails', async ({ page }) => {
    await injectCommandError(page, 'set_config_value', 'Failed to write config')

    const select = page.locator(`${LOCAL_DIALOG} .setting-value select`).first()
    await select.selectOption('true')
    await page.locator(LOCAL_DIALOG).getByRole('button', { name: 'Confirm Changes' }).click()

    await expect(page.locator(`${LOCAL_DIALOG} .error-banner`)).toBeVisible()
  })
})

// --------------------------------------------------------------------------
// Local Config Dialog - Settings Tab Empty State
// --------------------------------------------------------------------------
test.describe('Config Dialog - Settings Tab Empty State', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)

    await startCommandCaptureWithMocks(page, {
      get_user_identity: { name: '', email: '', nameIsGlobal: false, emailIsGlobal: false },
      get_common_settings: [],
      get_aliases: [],
    })

    await openLocalConfigDialog(page)

    await page.locator(`${LOCAL_DIALOG} .tab`, { hasText: 'Settings' }).click()
    await page.locator(`${LOCAL_DIALOG} .empty-state, ${LOCAL_DIALOG} .settings-list`).first().waitFor({ state: 'visible' })
  })

  test('should show empty state when no settings configured', async ({ page }) => {
    await expect(page.locator(`${LOCAL_DIALOG} .empty-state`, { hasText: 'No common settings' })).toBeVisible()
  })
})

for (const scope of ['global', 'local'] as const) {
  test(`discards unsaved identity and alias edits in ${scope} configuration`, async ({ page }) => {
    if (scope === 'global') {
      await setupTauriMocks(page)
      await page.goto('/')
      await expect(page.locator('gn-welcome')).toBeVisible()
    } else {
      await setupOpenRepository(page)
    }
    await installStatefulConfigMock(page, {
      globalIdentity: { name: 'Global User', email: 'global@example.com' },
      globalAliases: [{ name: 'co', command: 'checkout' }],
    })
    if (scope === 'global') await openGlobalConfigDialog(page)
    else await openLocalConfigDialog(page)
    const dialog = page.locator(scope === 'global' ? GLOBAL_DIALOG : LOCAL_DIALOG)
    const discard = dialog.getByRole('button', { name: 'Discard Changes' })
    const identityInputs = dialog.locator('.form-group input')
    await expect(discard).toBeDisabled()
    await identityInputs.nth(0).fill('Unsaved Name')
    await identityInputs.nth(1).fill('')
    await expect(discard).toBeEnabled()
    await discard.click()
    await expect(identityInputs.nth(0)).toHaveValue('Global User')
    await expect(identityInputs.nth(1)).toHaveValue('global@example.com')
    await expect(discard).toBeDisabled()
    expect(await findCommand(page, 'set_user_identity')).toHaveLength(0)

    await dialog.locator('.tab', { hasText: 'Aliases' }).click()
    const aliasInputs = dialog.locator('.add-alias-form input')
    await expect(discard).toBeDisabled()
    await aliasInputs.nth(0).fill('st')
    await aliasInputs.nth(1).fill('status')
    await expect(discard).toBeEnabled()
    await discard.click()
    await expect(aliasInputs.nth(0)).toHaveValue('')
    await expect(aliasInputs.nth(1)).toHaveValue('')
    await expect(discard).toBeDisabled()
    await expect(dialog.locator('.alias-command')).toHaveText('checkout')
    expect(await findCommand(page, 'set_alias')).toHaveLength(0)
    expect(await findCommand(page, 'delete_alias')).toHaveLength(0)
  })
}

test('disables alias discard while the alias is being saved', async ({ page }) => {
  await setupOpenRepository(page)
  await installStatefulConfigMock(page)
  await openLocalConfigDialog(page)
  const dialog = page.locator(LOCAL_DIALOG)
  await dialog.locator('.tab', { hasText: 'Aliases' }).click()
  await dialog.locator('.add-alias-form input').nth(0).fill('st')
  await dialog.locator('.add-alias-form input').nth(1).fill('status')
  await injectCommandHang(page, 'set_alias')
  await dialog.getByRole('button', { name: 'Add repository alias' }).click()
  await expect(dialog.getByRole('button', { name: 'Discard Changes' })).toBeDisabled()
  await expect(dialog.locator('.add-alias-form input').first()).toBeDisabled()
  expect(await dialog.evaluate(el => (el as HTMLElement & { operationInFlight: boolean }).operationInFlight)).toBe(true)
})

for (const scope of ['global', 'local'] as const) {
  test.describe(`Settings drafts - ${scope}`, () => {
    test.beforeEach(async ({ page }) => {
      if (scope === 'global') {
        await setupTauriMocks(page)
        await page.goto('/')
        await expect(page.locator('gn-welcome')).toBeVisible()
      } else {
        await setupOpenRepository(page)
      }
      await installStatefulConfigMock(page, {
        globalSettings: { 'push.default': 'current' },
        localSettings: { '/tmp/test-repo': { 'core.autocrlf': 'input' } },
      })
      if (scope === 'global') await openGlobalConfigDialog(page)
      else await openLocalConfigDialog(page)
      const dialog = page.locator(scope === 'global' ? GLOBAL_DIALOG : LOCAL_DIALOG)
      await dialog.locator('.tab', { hasText: 'Settings' }).click()
      await expect(dialog.locator('.setting-item')).toHaveCount(4)
    })

    test('discards drafts without writing and restores effective values', async ({ page }) => {
      const dialog = page.locator(scope === 'global' ? GLOBAL_DIALOG : LOCAL_DIALOG)
      const confirm = dialog.getByRole('button', { name: 'Confirm Changes' })
      const discard = dialog.getByRole('button', { name: 'Discard Changes' })
      const push = dialog.locator('.setting-item', { hasText: 'push.default' })
      const editor = dialog.locator('.setting-item', { hasText: 'core.editor' }).locator('input')
      await expect(confirm).toBeDisabled()
      await expect(discard).toBeDisabled()
      await push.locator('select').selectOption('')
      await editor.fill('code --wait')
      await editor.dispatchEvent('change')
      await expect(dialog.locator('.pending-badge')).toHaveCount(2)
      await expect(push.locator('.scope-badge')).toHaveText('global')
      await expect(confirm).toBeEnabled()
      expect(await findCommand(page, 'set_config_value')).toHaveLength(0)
      expect(await findCommand(page, 'unset_config_value')).toHaveLength(0)
      await discard.click()
      await expect(push.locator('select')).toHaveValue('current')
      await expect(editor).toHaveValue('')
      await expect(confirm).toBeDisabled()
      await expect(discard).toBeDisabled()
      expect(await findCommand(page, 'set_config_value')).toHaveLength(0)
      expect(await findCommand(page, 'unset_config_value')).toHaveLength(0)
    })

    test('confirms several drafts in order for the selected scope', async ({ page }) => {
      const dialog = page.locator(scope === 'global' ? GLOBAL_DIALOG : LOCAL_DIALOG)
      const rebase = dialog.locator('.setting-item', { hasText: 'pull.rebase' })
      const editor = dialog.locator('.setting-item', { hasText: 'core.editor' })
      await rebase.locator('select').selectOption('true')
      await editor.locator('input').fill('code --wait')
      await editor.locator('input').dispatchEvent('change')
      await expect(dialog.locator('.pending-badge')).toHaveCount(2)
      expect(await findCommand(page, 'set_config_value')).toHaveLength(0)
      await dialog.getByRole('button', { name: 'Confirm Changes' }).click()
      await expect(dialog.locator('.pending-badge')).toHaveCount(0)
      const writes = await findCommand(page, 'set_config_value')
      expect(writes.map(command => command.args)).toEqual([
        { path: scope === 'global' ? null : '/tmp/test-repo', key: 'pull.rebase', value: 'true', global: scope === 'global' },
        { path: scope === 'global' ? null : '/tmp/test-repo', key: 'core.editor', value: 'code --wait', global: scope === 'global' },
      ])
      await expect(rebase.locator('.scope-badge')).toHaveText(scope)
      await expect(editor.locator('.scope-badge')).toHaveText(scope)
    })

    test('guards button, Escape, and overlay close even on another tab', async ({ page }) => {
      const dialog = page.locator(scope === 'global' ? GLOBAL_DIALOG : LOCAL_DIALOG)
      await dialog.locator('.setting-item', { hasText: 'pull.rebase' }).locator('select').selectOption('true')
      await dialog.locator('.tab', { hasText: 'Identity' }).click()
      await autoCancelDialogs(page)

      await dialog.locator('gn-modal .close-btn').click()
      await expect.poll(async () => (await getCapturedDialogs(page)).length).toBe(1)
      expect((await getCapturedDialogs(page))[0]).toMatchObject({ message: 'Discard pending settings changes?' })
      await expect(dialog.locator('gn-modal[open]')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect.poll(async () => (await getCapturedDialogs(page)).length).toBe(2)
      await expect(dialog.locator('gn-modal[open]')).toBeVisible()
      await dialog.locator('gn-modal .overlay').click({ position: { x: 5, y: 5 }, force: true })
      await expect.poll(async () => (await getCapturedDialogs(page)).length).toBe(3)
      await expect(dialog.locator('gn-modal[open]')).toBeVisible()
      await dialog.locator('.tab', { hasText: 'Settings' }).click()
      await expect(dialog.locator('.setting-item', { hasText: 'pull.rebase' }).locator('select')).toHaveValue('true')
      await expect(dialog.locator('.pending-badge')).toHaveCount(1)
      await autoConfirmDialogs(page)
      await dialog.locator('gn-modal .close-btn').click()
      await expect(dialog.locator('gn-modal[open]')).toHaveCount(0)
      expect(await findCommand(page, 'set_config_value')).toHaveLength(0)
      expect(await findCommand(page, 'unset_config_value')).toHaveLength(0)
    })
  })
}

test('Settings batch stops at a failed write and retries only pending changes', async ({ page }) => {
  await setupOpenRepository(page)
  await installStatefulConfigMock(page)
  await openLocalConfigDialog(page)
  const dialog = page.locator(LOCAL_DIALOG)
  await dialog.locator('.tab', { hasText: 'Settings' }).click()
  await expect(dialog.locator('.setting-item')).toHaveCount(4)
  await page.evaluate(() => {
    const state = window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, args?: unknown) => Promise<unknown> }
      __INVOKED_COMMANDS__: { command: string; args?: unknown }[]
      __FAIL_SETTING__: boolean
    }
    const original = state.__TAURI_INTERNALS__.invoke
    state.__FAIL_SETTING__ = true
    state.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'set_config_value' && (args as { key: string }).key === 'push.default' && state.__FAIL_SETTING__) {
        state.__INVOKED_COMMANDS__.push({ command, args })
        throw new Error('Cannot write setting')
      }
      return original(command, args)
    }
  })
  await dialog.locator('.setting-item', { hasText: 'pull.rebase' }).locator('select').selectOption('true')
  await dialog.locator('.setting-item', { hasText: 'push.default' }).locator('select').selectOption('simple')
  const editor = dialog.locator('.setting-item', { hasText: 'core.editor' }).locator('input')
  await editor.fill('vim')
  await editor.dispatchEvent('change')
  await dialog.getByRole('button', { name: 'Confirm Changes' }).click()
  await expect(dialog.locator('.error-banner')).toContainText('Cannot write setting')
  await expect(dialog.locator('.pending-badge')).toHaveCount(2)
  await expect(dialog.locator('.setting-item', { hasText: 'pull.rebase' }).locator('.scope-badge')).toHaveText('local')
  await expect(dialog.locator('.setting-item', { hasText: 'push.default' }).locator('.scope-badge')).toHaveText('not set')
  expect((await findCommand(page, 'set_config_value')).map(command => (command.args as { key: string }).key)).toEqual(['pull.rebase', 'push.default'])
  await page.evaluate(() => {
    ;(window as unknown as { __FAIL_SETTING__: boolean }).__FAIL_SETTING__ = false
  })
  await dialog.getByRole('button', { name: 'Confirm Changes' }).click()
  await expect(dialog.locator('.pending-badge')).toHaveCount(0)
  expect((await findCommand(page, 'set_config_value')).map(command => (command.args as { key: string }).key)).toEqual(['pull.rebase', 'push.default', 'push.default', 'core.editor'])
})

test('Settings batch prevents closing and editing while a write is in flight', async ({ page }) => {
  await setupOpenRepository(page)
  await installStatefulConfigMock(page)
  await openLocalConfigDialog(page)
  const dialog = page.locator(LOCAL_DIALOG)
  await dialog.locator('.tab', { hasText: 'Settings' }).click()
  await dialog.locator('.setting-item', { hasText: 'pull.rebase' }).locator('select').selectOption('true')
  await injectCommandHang(page, 'set_config_value')
  await dialog.getByRole('button', { name: 'Confirm Changes' }).click()
  await expect(dialog.getByRole('button', { name: 'Confirm Changes' })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Discard Changes' })).toBeDisabled()
  expect(await dialog.evaluate(el => (el as HTMLElement & { operationInFlight: boolean }).operationInFlight)).toBe(true)
  await dialog.locator('gn-modal .close-btn').click()
  await expect(dialog.locator('gn-modal[open]')).toBeVisible()
  expect(await getCapturedDialogs(page)).toHaveLength(0)
})

// --------------------------------------------------------------------------
// Local Config Dialog - Aliases Tab
// --------------------------------------------------------------------------
test.describe('Config Dialog - Aliases Tab', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)

    await startCommandCaptureWithMocks(page, {
      get_user_identity: { name: 'Test User', email: 'test@example.com', nameIsGlobal: false, emailIsGlobal: false },
      get_common_settings: [],
      get_aliases: [
        { name: 'co', command: 'checkout', isGlobal: true, scope: 'global' },
        { name: 'st', command: 'status', isGlobal: false, scope: 'local' },
      ],
      set_alias: null,
      delete_alias: null,
    })

    await openLocalConfigDialog(page)

    await page.locator(`${LOCAL_DIALOG} .tab`, { hasText: 'Aliases' }).click()
    await page.locator(`${LOCAL_DIALOG} .alias-list, ${LOCAL_DIALOG} .alias-item`).first().waitFor({ state: 'visible' })
  })

  test('should display existing aliases', async ({ page }) => {
    await expect(page.locator(`${LOCAL_DIALOG} .alias-item`)).toHaveCount(2)
  })

  test('each alias should show name, command, and scope badge', async ({ page }) => {
    const items = page.locator(`${LOCAL_DIALOG} .alias-item`)

    await expect(items.nth(0).locator('.alias-name')).toContainText('co')
    await expect(items.nth(0).locator('.alias-name')).toContainText('global')
    await expect(items.nth(0).locator('.alias-command')).toHaveText('checkout')
    await expect(items.nth(1).locator('.alias-name')).toContainText('st')
    await expect(items.nth(1).locator('.alias-name')).toContainText('local')
    await expect(items.nth(1).locator('.alias-command')).toHaveText('status')
  })

  test('should have Add Repository Alias form with name and command inputs', async ({ page }) => {
    const dialog = page.locator(LOCAL_DIALOG)
    await expect(dialog.locator('.add-alias-form h4')).toHaveText('Add Repository Alias')
    await expect(dialog.locator('.add-alias-form input')).toHaveCount(2)
  })

  test('Add button should be disabled when inputs are empty', async ({ page }) => {
    await expect(page.locator(`${LOCAL_DIALOG} .add-alias-form .btn-primary`)).toBeDisabled()
  })

  test('filling alias name and command then clicking Add should call set_alias with local scope', async ({ page }) => {
    const dialog = page.locator(LOCAL_DIALOG)
    const inputs = dialog.locator('.inline-form input')
    await inputs.nth(0).fill('br')
    await inputs.nth(1).fill('branch')

    await dialog.locator('.add-alias-form .btn-primary').click()

    const commands = await findCommand(page, 'set_alias')
    expect(commands.length).toBeGreaterThan(0)
    expect(commands.at(-1)?.args).toMatchObject({
      path: '/tmp/test-repo',
      name: 'br',
      command: 'branch',
      global: false,
    })

    await expect(dialog.locator('.error-banner')).not.toBeVisible()
  })

  test('disables delete for global aliases in repository config and allows deleting local aliases', async ({ page }) => {
    await autoConfirmDialogs(page)
    const items = page.locator(`${LOCAL_DIALOG} .alias-item`)
    await expect(items).toHaveCount(2)

    const globalDeleteBtn = items.nth(0).locator('.btn-icon.danger')
    await expect(globalDeleteBtn).toBeDisabled()
    await expect(globalDeleteBtn).toHaveAttribute('title', 'Cannot delete global alias from repository configuration')

    const localDeleteBtn = items.nth(1).locator('.btn-icon.danger')
    await expect(localDeleteBtn).toBeEnabled()
    await localDeleteBtn.click()

    // The delete is confirm-gated; the auto-confirm resolves asynchronously, so poll for the command.
    await expect.poll(async () => (await findCommand(page, 'delete_alias')).at(-1)?.args).toMatchObject({ path: '/tmp/test-repo', name: 'st', global: false })

    await expect(page.locator(`${LOCAL_DIALOG} .error-banner`)).not.toBeVisible()
  })

  test('should show error banner when adding alias fails', async ({ page }) => {
    await injectCommandError(page, 'set_alias', 'Alias already exists')

    const dialog = page.locator(LOCAL_DIALOG)
    const inputs = dialog.locator('.inline-form input')
    await inputs.nth(0).fill('co')
    await inputs.nth(1).fill('checkout')

    await dialog.locator('.add-alias-form .btn-primary').click()

    await expect(dialog.locator('.error-banner')).toBeVisible()
  })
})

// --------------------------------------------------------------------------
// Local Config Dialog - Aliases Tab Empty State
// --------------------------------------------------------------------------
test.describe('Config Dialog - Aliases Tab Empty State', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)

    await startCommandCaptureWithMocks(page, {
      get_user_identity: { name: '', email: '', nameIsGlobal: false, emailIsGlobal: false },
      get_common_settings: [],
      get_aliases: [],
    })

    await openLocalConfigDialog(page)

    await page.locator(`${LOCAL_DIALOG} .tab`, { hasText: 'Aliases' }).click()
    await page.locator(`${LOCAL_DIALOG} .empty-state, ${LOCAL_DIALOG} .add-alias-form`).first().waitFor({ state: 'visible' })
  })

  test('should show empty state when no repository aliases configured', async ({ page }) => {
    await expect(page.locator(`${LOCAL_DIALOG} .empty-state`, { hasText: 'No repository aliases configured' })).toBeVisible()
  })
})

// --------------------------------------------------------------------------
// Local Config Dialog - Tab Navigation & Loading State
// --------------------------------------------------------------------------
test.describe('Config Dialog - Tab Navigation', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)

    await startCommandCaptureWithMocks(page, {
      get_user_identity: { name: 'Test User', email: 'test@example.com', nameIsGlobal: false, emailIsGlobal: false },
      get_common_settings: [{ key: 'core.autocrlf', value: 'input', scope: 'local' }],
      get_aliases: [{ name: 'co', command: 'checkout', isGlobal: true }],
    })

    await openLocalConfigDialog(page)
  })

  test('should have Identity, Settings, and Aliases tabs', async ({ page }) => {
    const tabs = page.locator(`${LOCAL_DIALOG} .tab`)
    await expect(tabs).toHaveCount(3)
    await expect(tabs.nth(0)).toHaveText('Identity')
    await expect(tabs.nth(1)).toHaveText('Settings')
    await expect(tabs.nth(2)).toHaveText('Aliases')
  })

  test('clicking Settings tab should show settings list', async ({ page }) => {
    await page.locator(`${LOCAL_DIALOG} .tab`, { hasText: 'Settings' }).click()
    await expect(page.locator(`${LOCAL_DIALOG} .settings-list`)).toBeVisible()
  })

  test('clicking Aliases tab should show alias list', async ({ page }) => {
    await page.locator(`${LOCAL_DIALOG} .tab`, { hasText: 'Aliases' }).click()
    await expect(page.locator(`${LOCAL_DIALOG} .alias-list, ${LOCAL_DIALOG} .add-alias-form`).first()).toBeVisible()
  })

  test('dialog should close when the modal close button is pressed', async ({ page }) => {
    await page.locator(`${LOCAL_DIALOG} gn-modal .close-btn`).click()

    await expect(page.locator(`${LOCAL_DIALOG} .tab`).first()).toBeHidden()
    expect(await isAppDialogOpen(page, 'config')).toBe(false)
  })
})

test.describe('Config Dialog - Loading State', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)

    await startCommandCaptureWithMocks(page, {
      get_user_identity: { name: 'Test', email: 'test@test.com', nameIsGlobal: false, emailIsGlobal: false },
      get_common_settings: [],
      get_aliases: [],
    })
  })

  test('should call get_user_identity, get_common_settings, and get_aliases with local scope on open', async ({ page }) => {
    await openLocalConfigDialog(page)

    const identityCmds = await findCommand(page, 'get_user_identity')
    const settingsCmds = await findCommand(page, 'get_common_settings')
    const aliasesCmds = await findCommand(page, 'get_aliases')

    expect(identityCmds.at(-1)?.args).toMatchObject({ path: '/tmp/test-repo', global: false })
    expect(settingsCmds.at(-1)?.args).toMatchObject({ path: '/tmp/test-repo', global: false })
    expect(aliasesCmds.at(-1)?.args).toMatchObject({ path: '/tmp/test-repo', global: false })

    const dialog = page.locator(LOCAL_DIALOG)
    await expect(dialog.locator('gn-modal[open]')).toBeVisible()
    await expect(dialog.locator('.form-group input').first()).toHaveValue('Test')
    await expect(dialog.locator('.form-group input').nth(1)).toHaveValue('test@test.com')
  })
})

// --------------------------------------------------------------------------
// Scope Isolation, Alias Prevalence, and Pinned Repository
// --------------------------------------------------------------------------
test.describe('Config Dialogs - Scope Isolation, Prevalence, and Pinned Repository', () => {
  test('saving local identity does not alter global identity', async ({ page }) => {
    await setupOpenRepository(page)
    await installStatefulConfigMock(page, {
      globalIdentity: { name: 'Global User', email: 'global@example.com' },
    })

    await openLocalConfigDialog(page)
    const localDialog = page.locator(LOCAL_DIALOG)
    const localInputs = localDialog.locator('.form-group input')
    await localInputs.nth(0).fill('Repo Only User')
    await localInputs.nth(1).fill('repo-only@example.com')
    await localDialog.locator('.btn-primary').click()

    const saveCmds = await findCommand(page, 'set_user_identity')
    expect(saveCmds.at(-1)?.args).toMatchObject({
      path: '/tmp/test-repo',
      name: 'Repo Only User',
      email: 'repo-only@example.com',
      global: false,
    })

    await localDialog.locator('gn-modal .close-btn').click()
    await expect(localDialog.locator('gn-modal[open]')).toHaveCount(0)

    await openGlobalConfigDialog(page)
    const globalDialog = page.locator(GLOBAL_DIALOG)
    const globalInputs = globalDialog.locator('.form-group input')
    await expect(globalInputs.nth(0)).toHaveValue('Global User')
    await expect(globalInputs.nth(1)).toHaveValue('global@example.com')
  })

  test('saving and removing a local setting preserves the inherited global setting', async ({ page }) => {
    await setupOpenRepository(page)
    await installStatefulConfigMock(page, {
      globalSettings: { 'push.default': 'current' },
    })

    await openLocalConfigDialog(page)
    const localDialog = page.locator(LOCAL_DIALOG)
    await localDialog.locator('.tab', { hasText: 'Settings' }).click()

    const pushDefault = localDialog.locator('.setting-item', { hasText: 'push.default' })
    await expect(pushDefault.locator('.scope-badge')).toHaveText('global')
    await expect(pushDefault.locator('.setting-value select')).toHaveValue('current')

    // Override locally
    await pushDefault.locator('.setting-value select').selectOption('simple')
    await expect(pushDefault.locator('.scope-badge')).toHaveText('global')
    await localDialog.getByRole('button', { name: 'Confirm Changes' }).click()
    await expect(pushDefault.locator('.scope-badge')).toHaveText('local')
    await expect(pushDefault.locator('.setting-value select')).toHaveValue('simple')

    // Remove local override -> falls back to inherited global setting
    await pushDefault.locator('.setting-value select').selectOption({ value: '' })
    await localDialog.getByRole('button', { name: 'Confirm Changes' }).click()
    await expect(pushDefault.locator('.scope-badge')).toHaveText('global')
    await expect(pushDefault.locator('.setting-value select')).toHaveValue('current')
  })

  test('local alias overrides global alias and deletion respects each modal scope', async ({ page }) => {
    await setupOpenRepository(page)
    await installStatefulConfigMock(page)
    await autoConfirmDialogs(page)

    // 1. Create a global alias `co = checkout`
    await openGlobalConfigDialog(page)
    const globalDialog = page.locator(GLOBAL_DIALOG)
    await globalDialog.locator('.tab', { hasText: 'Aliases' }).click()
    const globalInputs = globalDialog.locator('.inline-form input')
    await globalInputs.nth(0).fill('co')
    await globalInputs.nth(1).fill('checkout')
    await globalDialog.locator('.add-alias-form .btn-primary').click()

    await expect(globalDialog.locator('.alias-item')).toHaveCount(1)
    await expect(globalDialog.locator('.alias-item .alias-command')).toHaveText('checkout')
    await expect(globalDialog.locator('.alias-item .scope-badge')).toHaveText('global')

    await globalDialog.locator('gn-modal .close-btn').click()
    await expect(globalDialog.locator('gn-modal[open]')).toHaveCount(0)

    // 2. Open Repository Configuration: inherited global alias cannot be deleted here
    await openLocalConfigDialog(page)
    const localDialog = page.locator(LOCAL_DIALOG)
    await localDialog.locator('.tab', { hasText: 'Aliases' }).click()

    const localAliasRow = localDialog.locator('.alias-item', { hasText: 'git co' })
    await expect(localAliasRow.locator('.scope-badge')).toHaveText('global')
    await expect(localAliasRow.locator('.alias-command')).toHaveText('checkout')
    await expect(localAliasRow.locator('.btn-icon.danger')).toBeDisabled()

    // 3. Create a local alias with the same name: local prevails over global
    const localInputs = localDialog.locator('.inline-form input')
    await localInputs.nth(0).fill('co')
    await localInputs.nth(1).fill('checkout --track')
    await localDialog.locator('.add-alias-form .btn-primary').click()

    await expect(localDialog.locator('.alias-item')).toHaveCount(1)
    await expect(localAliasRow.locator('.scope-badge')).toHaveText('local')
    await expect(localAliasRow.locator('.alias-command')).toHaveText('checkout --track')
    await expect(localAliasRow.locator('.btn-icon.danger')).toBeEnabled()

    // 4. Deleting in local modal removes only the local override; global remains
    await localAliasRow.locator('.btn-icon.danger').click()

    // The delete is confirm-gated; the auto-confirm resolves asynchronously, so poll for the command.
    await expect.poll(async () => (await findCommand(page, 'delete_alias')).at(-1)?.args).toMatchObject({ path: '/tmp/test-repo', name: 'co', global: false })
    await expect(localAliasRow.locator('.scope-badge')).toHaveText('global')
    await expect(localAliasRow.locator('.alias-command')).toHaveText('checkout')
    await expect(localAliasRow.locator('.btn-icon.danger')).toBeDisabled()

    await localDialog.locator('gn-modal .close-btn').click()
    await expect(localDialog.locator('gn-modal[open]')).toHaveCount(0)

    // 5. Global alias can be deleted from the global modal
    await openGlobalConfigDialog(page)
    await globalDialog.locator('.tab', { hasText: 'Aliases' }).click()
    await expect(globalDialog.locator('.alias-item')).toHaveCount(1)
    await expect(globalDialog.locator('.alias-item .btn-icon.danger')).toBeEnabled()
    await globalDialog.locator('.alias-item .btn-icon.danger').click()

    // The delete is confirm-gated; the auto-confirm resolves asynchronously, so poll for the command.
    await expect.poll(async () => (await findCommand(page, 'delete_alias')).at(-1)?.args).toMatchObject({ path: null, name: 'co', global: true })
    await expect(globalDialog.locator('.empty-state', { hasText: 'No global aliases configured' })).toBeVisible()
  })

  test('local config dialog preserves pinned repository across active tab/selection changes', async ({ page }) => {
    await setupOpenRepository(page)
    await installStatefulConfigMock(page, {
      localIdentities: {
        '/tmp/test-repo': { name: 'Repo One', email: 'one@example.com' },
        '/tmp/second-repo': { name: 'Repo Two', email: 'two@example.com' },
      },
      localSettings: {
        '/tmp/test-repo': { 'core.autocrlf': 'input' },
        '/tmp/second-repo': { 'core.autocrlf': 'false' },
      },
    })

    await openLocalConfigDialog(page)
    const localDialog = page.locator(LOCAL_DIALOG)
    await expect(localDialog.locator('.form-group input').nth(0)).toHaveValue('Repo One')

    // Switch active repository tab while local configuration modal is open
    await page.evaluate(() => {
      const stores = (window as unknown as Record<string, unknown>).__GITDUDA_STORES__ as {
        repositoryStore: {
          getState: () => {
            addRepository: (repo: unknown) => void
          }
        }
      }
      stores.repositoryStore.getState().addRepository({
        path: '/tmp/second-repo',
        name: 'second-repo',
        isValid: true,
        isBare: false,
        headRef: 'main',
        state: 'clean',
      })
    })

    await expect(page.locator('gn-toolbar .tab')).toHaveCount(2)
    await expect(localDialog.locator('gn-modal[open]')).toBeVisible()
    // Host-bound property updates, while pinned repository stays '/tmp/test-repo'
    expect(await localDialog.evaluate(el => (el as HTMLElement & { pinnedRepositoryPathIfOpen: string | null }).pinnedRepositoryPathIfOpen)).toBe('/tmp/test-repo')

    // Saving identity, setting, and alias must all target the pinned '/tmp/test-repo'
    await localDialog.locator('.form-group input').nth(0).fill('Repo One Updated')
    await localDialog.locator('.btn-primary').click()
    const idSaveCmds = await findCommand(page, 'set_user_identity')
    expect(idSaveCmds.at(-1)?.args).toMatchObject({ path: '/tmp/test-repo', name: 'Repo One Updated', global: false })

    await localDialog.locator('.tab', { hasText: 'Settings' }).click()
    await localDialog.locator('.setting-item', { hasText: 'pull.rebase' }).locator('.setting-value select').selectOption('true')
    await localDialog.getByRole('button', { name: 'Confirm Changes' }).click()
    await expect(localDialog.locator('.setting-item', { hasText: 'pull.rebase' }).locator('.scope-badge')).toHaveText('local')
    const setCfgCmds = await findCommand(page, 'set_config_value')
    expect(setCfgCmds.at(-1)?.args).toMatchObject({ path: '/tmp/test-repo', key: 'pull.rebase', value: 'true', global: false })

    await localDialog.locator('.tab', { hasText: 'Aliases' }).click()
    const aliasInputs = localDialog.locator('.inline-form input')
    await aliasInputs.nth(0).fill('lg')
    await aliasInputs.nth(1).fill('log --oneline')
    await localDialog.locator('.add-alias-form .btn-primary').click()
    const setAliasCmds = await findCommand(page, 'set_alias')
    expect(setAliasCmds.at(-1)?.args).toMatchObject({ path: '/tmp/test-repo', name: 'lg', command: 'log --oneline', global: false })
  })
})
