import { expect, test } from '@playwright/test'
import { setupOpenRepository } from '../fixtures/tauri-mock'
import { emitBackendEvent, findCommand, injectCommandError, isAppDialogOpen, openViaCommandPalette, startCommandCaptureWithMocks, waitForCommand } from '../fixtures/test-helpers'

/**
 * E2E tests for the embedded PTY terminal (roadmap 4.6, issue #628).
 *
 * The backend is mocked: `pty_spawn` returns a session id, output arrives as
 * `pty-output` events and exit as `pty-exit`, exactly as the Rust side emits.
 */

const REPO_PATH = '/tmp/test-repo'

function spawnResult(id: number) {
  return { id, cwd: REPO_PATH, program: '/bin/bash', pid: 4242, cols: 80, rows: 24, startedAt: 0 }
}

const panel = (page: import('@playwright/test').Page) => page.locator('gn-terminal-panel')

test.describe('Embedded terminal', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)
    await startCommandCaptureWithMocks(page, {
      pty_spawn: spawnResult(1),
      pty_write: null,
      pty_resize: null,
      pty_kill: null,
      get_worktrees: [],
    })
  })

  test('Toggle Terminal opens a shell in the repository and shows its output', async ({ page }) => {
    await openViaCommandPalette(page, 'Toggle Terminal')

    await expect(panel(page).locator('.tab')).toHaveCount(1)
    await waitForCommand(page, 'pty_spawn')
    const [spawn] = await findCommand(page, 'pty_spawn')
    expect((spawn.args as { options: { cwd: string } }).options.cwd).toBe(REPO_PATH)

    await emitBackendEvent(page, 'pty-output', { id: 1, data: 'user@host:test-repo$ ' })
    await expect(panel(page).locator('.xterm-rows')).toContainText('user@host:test-repo$')
  })

  test('typing in the terminal is sent to the PTY', async ({ page }) => {
    await openViaCommandPalette(page, 'Toggle Terminal')
    await expect(panel(page).locator('.xterm')).toBeVisible()
    await waitForCommand(page, 'pty_spawn')

    await panel(page).locator('.xterm').click()
    await page.keyboard.type('git status')
    await page.keyboard.press('Enter')

    await expect.poll(async () => (await findCommand(page, 'pty_write')).map(c => (c.args as { data: string }).data).join('')).toBe('git status\r')
  })

  test('Ctrl+R inside the terminal goes to the shell, not the app', async ({ page }) => {
    await openViaCommandPalette(page, 'Toggle Terminal')
    await expect(panel(page).locator('.xterm')).toBeVisible()
    await waitForCommand(page, 'pty_spawn')
    await panel(page).locator('.xterm').click()

    await page.keyboard.press('Control+r')

    await expect.poll(async () => (await findCommand(page, 'pty_write')).map(c => (c.args as { data: string }).data)).toContain('\x12')
    expect(await isAppDialogOpen(page, 'reflog')).toBe(false)
  })

  test('Ctrl+C without a selection sends SIGINT to the shell', async ({ page }) => {
    await openViaCommandPalette(page, 'Toggle Terminal')
    await expect(panel(page).locator('.xterm')).toBeVisible()
    await waitForCommand(page, 'pty_spawn')
    await panel(page).locator('.xterm').click()

    await page.keyboard.press('Control+c')

    await expect.poll(async () => (await findCommand(page, 'pty_write')).map(c => (c.args as { data: string }).data)).toContain('\x03')
  })

  test('copies a selection with Ctrl+C and pastes with Ctrl+V', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await openViaCommandPalette(page, 'Toggle Terminal')
    await expect(panel(page).locator('.xterm')).toBeVisible()
    await waitForCommand(page, 'pty_spawn')
    await panel(page).evaluate(el => {
      const terminalPanel = el as unknown as {
        activeSession: { term: { hasSelection: () => boolean; getSelection: () => string } }
      }
      terminalPanel.activeSession.term.hasSelection = () => true
      terminalPanel.activeSession.term.getSelection = () => 'selected terminal output'
    })
    await panel(page).locator('.xterm').click()

    await page.keyboard.press('Control+c')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('selected terminal output')
    expect(await findCommand(page, 'pty_write')).toHaveLength(0)

    await panel(page).evaluate(async el => {
      const terminalPanel = el as unknown as {
        activeSession: { term: { hasSelection: () => boolean } }
      }
      terminalPanel.activeSession.term.hasSelection = () => false
      await navigator.clipboard.writeText('git status\r\n')
    })
    await page.keyboard.press('Control+v')

    await expect.poll(async () => (await findCommand(page, 'pty_write')).map(c => (c.args as { data: string }).data).join('')).toContain('git status')
  })

  test('right-click menu copies and pastes terminal text', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await openViaCommandPalette(page, 'Toggle Terminal')
    await expect(panel(page).locator('.xterm')).toBeVisible()
    await waitForCommand(page, 'pty_spawn')
    await panel(page).evaluate(el => {
      const terminalPanel = el as unknown as {
        activeSession: { term: { hasSelection: () => boolean; getSelection: () => string } }
      }
      terminalPanel.activeSession.term.hasSelection = () => true
      terminalPanel.activeSession.term.getSelection = () => 'menu selection'
    })

    await panel(page).locator('.terminal-container').click({ button: 'right' })
    await expect(panel(page).getByRole('menu', { name: 'Terminal actions' })).toBeVisible()
    await panel(page).getByRole('menuitem', { name: 'Copy' }).click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('menu selection')

    await page.evaluate(() => navigator.clipboard.writeText('menu paste'))
    await panel(page).locator('.terminal-container').click({ button: 'right' })
    await panel(page).getByRole('menuitem', { name: 'Paste' }).click()
    await expect.poll(async () => (await findCommand(page, 'pty_write')).map(c => (c.args as { data: string }).data).join('')).toContain('menu paste')
  })

  test('the process exiting is shown on the tab and in the terminal', async ({ page }) => {
    await openViaCommandPalette(page, 'Toggle Terminal')
    await waitForCommand(page, 'pty_spawn')
    await expect(panel(page).locator('.tab')).toHaveCount(1)

    await emitBackendEvent(page, 'pty-exit', { id: 1, exitCode: 0 })

    await expect(panel(page).locator('.tab.exited')).toHaveCount(1)
    await expect(panel(page).locator('.xterm-rows')).toContainText('Process exited with code 0')
  })

  test('closing the tab kills the shell and leaves the empty state', async ({ page }) => {
    await openViaCommandPalette(page, 'Toggle Terminal')
    await expect(panel(page).locator('.tab')).toHaveCount(1)
    await waitForCommand(page, 'pty_spawn')

    await panel(page).locator('.tab-close').click()

    await expect(panel(page).locator('.tab')).toHaveCount(0)
    await expect(panel(page).locator('.empty-state')).toContainText('No terminals open')
    await waitForCommand(page, 'pty_kill')
    expect((await findCommand(page, 'pty_kill'))[0].args).toEqual({ id: 1 })
  })

  test('hiding the panel keeps the shell running and showing it again restores it', async ({ page }) => {
    await openViaCommandPalette(page, 'Toggle Terminal')
    await waitForCommand(page, 'pty_spawn')
    await emitBackendEvent(page, 'pty-output', { id: 1, data: 'still here' })
    await expect(panel(page).locator('.xterm-rows')).toContainText('still here')

    await panel(page).locator('.close-panel-btn').click()
    await expect(panel(page)).toHaveCount(0)

    await openViaCommandPalette(page, 'Toggle Terminal')
    await expect(panel(page).locator('.xterm-rows')).toContainText('still here')
    expect(await findCommand(page, 'pty_spawn')).toHaveLength(1)
    expect(await findCommand(page, 'pty_kill')).toHaveLength(0)
  })

  test('a shell that fails to start is reported', async ({ page }) => {
    await injectCommandError(page, 'pty_spawn', 'Failed to start /bin/bash: permission denied')

    await openViaCommandPalette(page, 'Toggle Terminal')

    await expect(page.locator('.toast.error')).toContainText('Could not start terminal')
    await expect(panel(page).locator('.tab.failed')).toHaveCount(1)
    await expect(panel(page).locator('.xterm-rows')).toContainText('permission denied')
  })

  test('the Output panel does not expose terminal buttons and Terminal opens external terminal via icon button', async ({ page }) => {
    await openViaCommandPalette(page, 'Toggle Output Panel')
    await expect(page.locator('gn-output-panel .embedded-terminal-btn')).toHaveCount(0)
    await expect(page.locator('gn-output-panel .open-terminal-btn')).toHaveCount(0)

    await openViaCommandPalette(page, 'Toggle Terminal')
    await waitForCommand(page, 'pty_spawn')

    const externalBtn = panel(page).locator('.open-external-terminal-btn')
    await expect(externalBtn).toBeVisible()
    await expect(externalBtn).toHaveAttribute('title', 'External Terminal')
    await externalBtn.click()
    await waitForCommand(page, 'open_terminal')
  })
})
