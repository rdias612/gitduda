import { expect, test, type Page } from '@playwright/test'
import { setupOpenRepository } from '../fixtures/tauri-mock'
import { emitBackendEvent, findCommand } from '../fixtures/test-helpers'
import { DialogsPage } from '../pages/dialogs.page'

interface HitTestInfo {
  tagName: string
  text: string
  ancestorTags: string[]
}

interface DeepFocusInfo {
  tagName: string
  id: string
  className: string
  text: string
  ariaLabel: string | null
  ancestorTags: string[]
}

async function installRepoAuthSshMocks(page: Page): Promise<void> {
  await page.evaluate(() => {
    const originalInvoke = (
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__.invoke

    ;(
      window as unknown as {
        __INVOKED_COMMANDS__: Array<{ command: string; args: unknown }>
      }
    ).__INVOKED_COMMANDS__ = []

    let sshKeys = [
      {
        name: 'id_work',
        path: '/home/user/.ssh/id_work',
        publicPath: '/home/user/.ssh/id_work.pub',
        keyType: 'ed25519',
        fingerprint: 'SHA256:work',
        comment: 'work@example.com',
        publicKey: 'ssh-ed25519 AAA_WORK work@example.com',
      },
    ]

    const profilesConfig = {
      version: 3,
      profiles: [
        {
          id: 'profile-work',
          name: 'Work',
          gitName: 'Work User',
          gitEmail: 'work@example.com',
          signingKey: null,
          urlPatterns: [],
          isDefault: true,
          color: '#3b82f6',
          defaultAccounts: {},
          sshKeyPath: '/home/user/.ssh/id_work',
        },
      ],
      accounts: [],
      repositoryAssignments: {},
      repositoryTransportOverrides: {},
    }

    const repos = [
      {
        path: '/tmp/test-repo',
        name: 'test-repo',
        sources: ['open'],
        existsOnDisk: true,
        isValidRepo: true,
        assignedProfileId: null,
        effectiveProfileId: 'profile-work',
        effectiveProfileName: 'Work',
        overrideConfig: null,
        remotes: [
          {
            remoteName: 'origin',
            remoteUrl: 'git@github.com:acme/test-repo.git',
            pushUrl: null,
            hasSeparatePushUrl: false,
            protocol: 'ssh',
            effectiveTransport: 'ssh',
            policy: 'auto',
            credentialSource: 'profile-ssh-key',
            decisionReason: 'profileSshKey',
            sshHostDetails: null,
            effectiveSshKeyPath: '/home/user/.ssh/id_work',
            canonicalHttpsUrl: 'https://github.com/acme/test-repo.git',
            suggestedSshUrl: null,
            profileSshHostAlias: null,
            fallbackAvailable: false,
            blockingError: null,
            hasProfileToken: true,
          },
        ],
        error: null,
      },
    ]

    ;(
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__.invoke = async (command: string, args?: unknown) => {
      ;(
        window as unknown as {
          __INVOKED_COMMANDS__: Array<{ command: string; args: unknown }>
        }
      ).__INVOKED_COMMANDS__.push({ command, args })

      switch (command) {
        case 'get_unified_profiles_config':
          return profilesConfig
        case 'inspect_registered_repositories_auth':
          return repos
        case 'get_ssh_config':
          return {
            sshAvailable: true,
            sshVersion: 'OpenSSH_9.0p1',
            sshDir: '/home/user/.ssh',
            gitSshCommand: null,
            hostAliases: [],
          }
        case 'get_ssh_keys':
          return [...sshKeys]
        case 'get_ssh_key_usage':
          return { profiles: [], repositories: [] }
        case 'generate_ssh_key': {
          const payload = (args as { keyType?: string; email?: string; filename?: string } | undefined) ?? {}
          const name = payload.filename || `id_${payload.keyType || 'ed25519'}`
          const created = {
            name,
            path: `/home/user/.ssh/${name}`,
            publicPath: `/home/user/.ssh/${name}.pub`,
            keyType: payload.keyType || 'ed25519',
            fingerprint: `SHA256:${name}`,
            comment: payload.email || 'e2e@example.com',
            publicKey: `ssh-ed25519 AAAAC3_${name} ${payload.email || 'e2e@example.com'}`,
          }
          sshKeys = [...sshKeys, created]
          return created
        }
        case 'delete_ssh_key': {
          const keyName = (args as { keyName?: string } | undefined)?.keyName
          sshKeys = sshKeys.filter(k => k.name !== keyName)
          return null
        }
        case 'test_ssh_connection': {
          const host = (args as { host?: string } | undefined)?.host ?? 'github.com'
          return {
            success: true,
            host,
            message: 'Hi octocat! You have successfully authenticated.',
            username: 'octocat',
          }
        }
        case 'plugin:dialog|message':
        case 'plugin:dialog|confirm':
          return 'Ok'
        default:
          return originalInvoke(command, args)
      }
    }
  })
}

async function deepHitTestAtPoint(page: Page, x: number, y: number): Promise<HitTestInfo | null> {
  return page.evaluate(
    ({ px, py }) => {
      let hit: Element | null = document.elementFromPoint(px, py)
      const visited = new Set<Element>()
      while (hit && !visited.has(hit)) {
        visited.add(hit)
        if (hit.shadowRoot) {
          const inner = hit.shadowRoot.elementFromPoint(px, py)
          if (!inner || inner === hit) break
          hit = inner
        } else {
          break
        }
      }
      if (!hit) return null

      const ancestorTags: string[] = []
      let node: Node | null = hit
      while (node) {
        if (node instanceof Element) {
          ancestorTags.push(node.tagName.toLowerCase())
        }
        const root = node.getRootNode()
        node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null)
      }

      return {
        tagName: hit.tagName.toLowerCase(),
        text: (hit.textContent ?? '').trim(),
        ancestorTags,
      }
    },
    { px: x, py: y },
  )
}

async function deepActiveElementInfo(page: Page): Promise<DeepFocusInfo | null> {
  return page.evaluate(() => {
    let el: Element | null = document.activeElement
    while (el?.shadowRoot?.activeElement) {
      el = el.shadowRoot.activeElement
    }
    if (!el || el === document.body) return null

    const ancestorTags: string[] = []
    let node: Node | null = el
    while (node) {
      if (node instanceof Element) {
        ancestorTags.push(node.tagName.toLowerCase())
      }
      const root = node.getRootNode()
      node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null)
    }

    return {
      tagName: el.tagName.toLowerCase(),
      id: el.id,
      className: typeof el.className === 'string' ? el.className : '',
      text: (el.textContent ?? '').trim(),
      ariaLabel: el.getAttribute('aria-label'),
      ancestorTags,
    }
  })
}

test.describe('Repository Authentication & SSH Key Management modal stack', () => {
  test.beforeEach(async ({ page }) => {
    await setupOpenRepository(page)
    await installRepoAuthSshMocks(page)
  })

  test('opens SSH dialog above Repo Auth via real hit-testing, navigates tabs with arrows, generates/tests a key, and restores focus on sequential Escape', async ({ page }) => {
    const dialogs = new DialogsPage(page)

    await emitBackendEvent(page, 'app-menu-action', 'repo-auth')
    await dialogs.repoAuth.waitForOpen()
    await expect(dialogs.repoAuth.sshKeyManagementButton).toBeVisible()

    // Verify real hit-testing via document.elementFromPoint lands on the SSH Key Management button
    const triggerBox = await dialogs.repoAuth.sshKeyManagementButton.boundingBox()
    expect(triggerBox).not.toBeNull()
    const triggerX = triggerBox!.x + triggerBox!.width / 2
    const triggerY = triggerBox!.y + triggerBox!.height / 2

    const buttonHit = await deepHitTestAtPoint(page, triggerX, triggerY)
    expect(buttonHit).not.toBeNull()
    expect(buttonHit!.tagName).toBe('button')
    expect(buttonHit!.text).toContain('SSH Key Management')
    expect(buttonHit!.ancestorTags).toContain('gn-repo-auth-dialog')

    // Real pointer click opens gn-ssh-dialog above gn-repo-auth-dialog
    await page.mouse.click(triggerX, triggerY)
    await dialogs.ssh.waitForOpen()
    await expect(dialogs.ssh.backButton).toBeVisible()
    await expect(dialogs.repoAuth.modal).toHaveAttribute('demoted', '')

    const zIndices = await page.evaluate(() => {
      const appShell = document.querySelector('gn-app-shell')
      const repoModal = appShell?.shadowRoot?.querySelector('gn-repo-auth-dialog')?.shadowRoot?.querySelector('gn-modal')
      const sshModal = appShell?.shadowRoot?.querySelector('gn-ssh-dialog')?.shadowRoot?.querySelector('gn-modal')
      return {
        repoZ: repoModal ? Number(getComputedStyle(repoModal).zIndex) : 0,
        sshZ: sshModal ? Number(getComputedStyle(sshModal).zIndex) : 0,
      }
    })
    expect(zIndices.sshZ).toBeGreaterThan(zIndices.repoZ)

    const sshDialogBox = await page.locator('gn-ssh-dialog gn-modal .dialog').boundingBox()
    expect(sshDialogBox).not.toBeNull()
    const topHit = await deepHitTestAtPoint(page, sshDialogBox!.x + sshDialogBox!.width / 2, sshDialogBox!.y + sshDialogBox!.height / 2)
    expect(topHit).not.toBeNull()
    expect(topHit!.ancestorTags).toContain('gn-ssh-dialog')
    expect(topHit!.ancestorTags).not.toContain('gn-repo-auth-dialog')

    // Arrow-key navigation across SSH tabs
    await dialogs.ssh.keysTab.focus()
    await expect(dialogs.ssh.keysTab).toHaveAttribute('aria-selected', 'true')

    await page.keyboard.press('ArrowRight')
    await expect(dialogs.ssh.generateTab).toHaveAttribute('aria-selected', 'true')
    expect((await deepActiveElementInfo(page))?.id).toBe('ssh-tab-generate')

    await page.keyboard.press('ArrowRight')
    await expect(dialogs.ssh.testTab).toHaveAttribute('aria-selected', 'true')
    expect((await deepActiveElementInfo(page))?.id).toBe('ssh-tab-test')

    await page.keyboard.press('Home')
    await expect(dialogs.ssh.keysTab).toHaveAttribute('aria-selected', 'true')
    expect((await deepActiveElementInfo(page))?.id).toBe('ssh-tab-keys')

    await page.keyboard.press('End')
    await expect(dialogs.ssh.testTab).toHaveAttribute('aria-selected', 'true')
    expect((await deepActiveElementInfo(page))?.id).toBe('ssh-tab-test')

    await page.keyboard.press('ArrowLeft')
    await expect(dialogs.ssh.generateTab).toHaveAttribute('aria-selected', 'true')
    expect((await deepActiveElementInfo(page))?.id).toBe('ssh-tab-generate')

    // Generate key and jump to Test Connection with the generated key preselected
    await dialogs.ssh.generateEmailInput.fill('e2e@example.com')
    await dialogs.ssh.generateFilenameInput.fill('id_e2e_test')
    await dialogs.ssh.generateButton.click()

    await expect(page.locator('gn-ssh-dialog')).toContainText('SSH Key Generated Successfully')
    await page.locator('gn-ssh-dialog .test-result').getByRole('button', { name: 'Test Connection' }).click()

    await expect(dialogs.ssh.testTab).toHaveAttribute('aria-selected', 'true')
    await expect(dialogs.ssh.testIdentityKeySelect).toHaveValue('/home/user/.ssh/id_e2e_test')

    await dialogs.ssh.testHostInput.fill('github.com')
    await dialogs.ssh.testConnectionButton.click()

    await expect(page.locator('gn-ssh-dialog .test-result.success')).toBeVisible()
    await expect(page.locator('gn-ssh-dialog .test-result.success')).toContainText('Connection Successful')
    const sshTestCalls = await findCommand(page, 'test_ssh_connection')
    expect(sshTestCalls.length).toBeGreaterThan(0)
    expect(sshTestCalls[sshTestCalls.length - 1].args).toEqual({
      host: 'github.com',
      identityKeyPath: '/home/user/.ssh/id_e2e_test',
    })

    // 1st Escape dismisses only gn-ssh-dialog, restores focus to trigger button, and syncs generated key
    await page.keyboard.press('Escape')
    await expect(dialogs.ssh.dialog).toBeHidden()
    await expect(dialogs.repoAuth.dialog).toBeVisible()
    await expect(dialogs.repoAuth.modal).not.toHaveAttribute('demoted', '')

    await expect
      .poll(async () => {
        const focused = await deepActiveElementInfo(page)
        return focused ? `${focused.tagName}:${focused.text}:${focused.ancestorTags.includes('gn-repo-auth-dialog')}` : null
      })
      .toBe('button:SSH Key Management:true')

    await expect(dialogs.repoAuth.sshKeySelect.locator('option[value="/home/user/.ssh/id_e2e_test"]')).toHaveCount(1)

    // 2nd Escape dismisses gn-repo-auth-dialog
    await page.keyboard.press('Escape')
    await expect(dialogs.repoAuth.dialog).toBeHidden()
  })

  test('enforces basic ARIA semantics, labelled controls, and Tab focus trap on stacked dialogs', async ({ page }) => {
    const dialogs = new DialogsPage(page)

    await emitBackendEvent(page, 'app-menu-action', 'repo-auth')
    await dialogs.repoAuth.waitForOpen()

    // Dialog role and labelled form controls in gn-repo-auth-dialog
    const repoDialogEl = page.locator('gn-repo-auth-dialog gn-modal .dialog')
    await expect(repoDialogEl).toHaveAttribute('role', 'dialog')
    await expect(repoDialogEl).toHaveAttribute('aria-modal', 'true')
    await expect(repoDialogEl).toHaveAttribute('aria-labelledby', 'modal-title')

    await expect(dialogs.repoAuth.searchInput).toHaveAttribute('aria-label', /Search repositories/)
    await expect(dialogs.repoAuth.profileSelect).toHaveAttribute('aria-label', /Assigned profile/)
    await expect(dialogs.repoAuth.policySelect).toHaveAttribute('aria-label', /Transport policy/)
    await expect(dialogs.repoAuth.sshKeySelect).toHaveAttribute('aria-label', /Repository SSH key/)

    const allChip = page.locator('gn-repo-auth-dialog .filter-chip').first()
    await expect(allChip).toHaveAttribute('aria-pressed', 'true')

    // Open SSH dialog from contextual link and validate ARIA + focus trap
    await dialogs.repoAuth.manageKeysLink.click()
    await dialogs.ssh.waitForOpen()

    const sshDialogEl = page.locator('gn-ssh-dialog gn-modal .dialog')
    await expect(sshDialogEl).toHaveAttribute('role', 'dialog')
    await expect(sshDialogEl).toHaveAttribute('aria-modal', 'true')
    await expect(dialogs.ssh.tablist).toHaveAttribute('role', 'tablist')
    await expect(dialogs.ssh.keysTab).toHaveAttribute('role', 'tab')
    await expect(dialogs.ssh.keysTab).toHaveAttribute('tabindex', '0')
    await expect(dialogs.ssh.generateTab).toHaveAttribute('tabindex', '-1')
    await expect(page.locator('gn-ssh-dialog [role="tabpanel"]')).toHaveAttribute('aria-labelledby', 'ssh-tab-keys')

    // Switch to Test tab and verify associated <label for=...> elements exist
    await dialogs.ssh.testTab.click()
    const testLabelsOk = await page.evaluate(() => {
      const ssh = document.querySelector('gn-app-shell')?.shadowRoot?.querySelector('gn-ssh-dialog')
      const root = ssh?.shadowRoot
      if (!root) return false
      const hostLabel = root.querySelector('label[for="ssh-test-host"]')
      const keyLabel = root.querySelector('label[for="ssh-test-identity-key"]')
      return Boolean(hostLabel?.textContent?.trim() && keyLabel?.textContent?.trim())
    })
    expect(testLabelsOk).toBe(true)

    // Tabbing multiple times stays trapped inside gn-ssh-dialog
    await dialogs.ssh.backButton.focus()
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press('Tab')
      const focused = await deepActiveElementInfo(page)
      expect(focused).not.toBeNull()
      expect(focused!.ancestorTags).toContain('gn-ssh-dialog')
      expect(focused!.ancestorTags).not.toContain('gn-repo-auth-dialog')
    }
  })
})
