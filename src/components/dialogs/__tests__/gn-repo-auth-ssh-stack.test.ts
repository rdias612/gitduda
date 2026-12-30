/**
 * Integrated Stack Tests for gn-repo-auth-dialog <-> gn-ssh-dialog
 *
 * Mounts <gn-ssh-dialog> before <gn-repo-auth-dialog> (mirroring src/app-shell.ts)
 * wired to dialogStore and verifies z-index stacking, focus trapping via
 * deepActiveElement(), sequential Escape dismissal with focus restoration,
 * and cross-modal .ssh-key-select synchronization on key generate/delete.
 */

import { expect, fixture, html } from '@open-wc/testing'
import { LitElement } from 'lit'
import { installAutoConfirmDialogs, type AutoConfirmDialogsController } from '../../../test-utils/confirm-dialog.ts'
import '../gn-repo-auth-dialog.ts'
import '../gn-ssh-dialog.ts'
import type { SshConfig, SshKey, SshKeyUsage } from '../../../services/git.service.ts'
import type { RegisteredRepositoryAuthSummary } from '../../../services/unified-profile.service.ts'
import { dialogs, dialogStore } from '../../../stores/dialog.store.ts'
import { repositoryStore } from '../../../stores/repository.store.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import { unifiedProfileStore } from '../../../stores/unified-profile.store.ts'
import { UNIFIED_PROFILES_CONFIG_VERSION, type UnifiedProfilesConfig } from '../../../types/unified-profile.types.ts'
import { containsDeepActiveElement, deepActiveElement } from '../../../utils/focus.ts'
import { resetOverlayStack } from '../../../utils/overlay-stack.ts'
import type { GnModal } from '../gn-modal.ts'
import type { GnRepoAuthDialog } from '../gn-repo-auth-dialog.ts'
import type { GnSshDialog } from '../gn-ssh-dialog.ts'

class RepoAuthSshStackHost extends LitElement {
  private unsubscribeDialogStore: (() => void) | null = null

  connectedCallback(): void {
    super.connectedCallback()
    this.unsubscribeDialogStore = dialogStore.subscribe(() => {
      this.requestUpdate()
    })
  }

  disconnectedCallback(): void {
    super.disconnectedCallback()
    this.unsubscribeDialogStore?.()
    this.unsubscribeDialogStore = null
  }

  render() {
    const sshCtx = dialogs.context('ssh')
    return html`
      <gn-ssh-dialog
        ?open=${dialogs.isOpen('ssh')}
        ?backButton=${sshCtx?.returnTo === 'repoAuth'}
        .initialTab=${sshCtx?.initialTab ?? 'keys'}
        .targetRepoPath=${sshCtx?.targetRepoPath ?? null}
        @ssh-keys-changed=${(e: CustomEvent<{ generatedKeyPath?: string | null; deletedKeyName?: string | null; targetRepoPath?: string | null }>) => {
          this.shadowRoot?.querySelector('gn-repo-auth-dialog')?.handleSshKeysChanged(e.detail)
        }}
        @close=${() => {
          dialogs.close('ssh')
        }}
      ></gn-ssh-dialog>

      <gn-repo-auth-dialog
        ?open=${dialogs.isOpen('repoAuth')}
        @close=${() => {
          dialogs.close('repoAuth')
        }}
      ></gn-repo-auth-dialog>
    `
  }
}

if (!customElements.get('repo-auth-ssh-stack-host')) {
  customElements.define('repo-auth-ssh-stack-host', RepoAuthSshStackHost)
}

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
let mockSshKeys: SshKey[] = []
let mockRepos: RegisteredRepositoryAuthSummary[] = []
let mockProfilesConfig: UnifiedProfilesConfig = {
  version: UNIFIED_PROFILES_CONFIG_VERSION,
  profiles: [],
  accounts: [],
  repositoryAssignments: {},
  repositoryTransportOverrides: {},
}

const mockSshConfig: SshConfig = {
  sshAvailable: true,
  sshVersion: 'OpenSSH_9.0',
  sshDir: '/home/user/.ssh',
  gitSshCommand: null,
}

const mockInvoke: MockInvoke = async (command: string, args?: unknown) => {
  if (command === 'plugin:notification|is_permission_granted') return false

  switch (command) {
    case 'get_unified_profiles_config':
      return mockProfilesConfig
    case 'inspect_registered_repositories_auth':
      return mockRepos
    case 'get_ssh_config':
      return mockSshConfig
    case 'get_ssh_keys':
      return [...mockSshKeys]
    case 'get_ssh_key_usage':
      return { profiles: [], repositories: [] } satisfies SshKeyUsage
    case 'get_keyring_token':
      return null
    case 'generate_ssh_key': {
      const payload = (args as { keyType?: string; email?: string; filename?: string } | undefined) ?? {}
      const name = payload.filename || `id_${payload.keyType || 'ed25519'}`
      const created: SshKey = {
        name,
        path: `/home/user/.ssh/${name}`,
        publicPath: `/home/user/.ssh/${name}.pub`,
        keyType: payload.keyType || 'ed25519',
        fingerprint: `SHA256:${name}`,
        comment: payload.email || 'dev@example.com',
        publicKey: `ssh-ed25519 AAAAC3_${name} ${payload.email || 'dev@example.com'}`,
      }
      mockSshKeys = [...mockSshKeys, created]
      return created
    }
    case 'delete_ssh_key': {
      const keyName = (args as { keyName?: string } | undefined)?.keyName
      mockSshKeys = mockSshKeys.filter(k => k.name !== keyName)
      return null
    }
    default:
      return null
  }
}

;(globalThis as unknown as { __TAURI_INTERNALS__: { invoke: MockInvoke; transformCallback: () => number } }).__TAURI_INTERNALS__ = {
  invoke: mockInvoke,
  transformCallback: () => cbId++,
}

function flush(ms = 35): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function afterFocusPass(): Promise<void> {
  return new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)))
}

async function settleStack(host: RepoAuthSshStackHost): Promise<{
  sshDialog: GnSshDialog
  repoAuthDialog: GnRepoAuthDialog
  sshModal: GnModal
  repoAuthModal: GnModal
}> {
  await flush()
  await host.updateComplete
  const sshDialog = host.shadowRoot!.querySelector('gn-ssh-dialog') as GnSshDialog
  const repoAuthDialog = host.shadowRoot!.querySelector('gn-repo-auth-dialog') as GnRepoAuthDialog
  await sshDialog.updateComplete
  await repoAuthDialog.updateComplete
  const sshModal = sshDialog.shadowRoot!.querySelector('gn-modal') as GnModal
  const repoAuthModal = repoAuthDialog.shadowRoot!.querySelector('gn-modal') as GnModal
  await sshModal.updateComplete
  await repoAuthModal.updateComplete
  await afterFocusPass()
  return { sshDialog, repoAuthDialog, sshModal, repoAuthModal }
}

function dispatchTab(shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey,
    bubbles: true,
    cancelable: true,
  })
  document.dispatchEvent(event)
  return event
}

function dispatchEscape(): void {
  document.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    }),
  )
}

describe('gn-repo-auth-dialog <-> gn-ssh-dialog stack', () => {
  let confirmDialogs: AutoConfirmDialogsController
  const initialWorkKey: SshKey = {
    name: 'id_work',
    path: '/home/user/.ssh/id_work',
    publicPath: '/home/user/.ssh/id_work.pub',
    keyType: 'ed25519',
    fingerprint: 'SHA256:work',
    comment: 'work@example.com',
    publicKey: 'ssh-ed25519 AAA_WORK work@example.com',
  }

  beforeEach(() => {
    confirmDialogs = installAutoConfirmDialogs()
    dialogs.reset()
    resetOverlayStack()
    repositoryStore.getState().reset()
    unifiedProfileStore.getState().reset()
    uiStore.setState({ toasts: [] })

    mockSshKeys = [{ ...initialWorkKey }]
    mockProfilesConfig = {
      version: UNIFIED_PROFILES_CONFIG_VERSION,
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
    unifiedProfileStore.getState().setConfig(mockProfilesConfig)

    mockRepos = [
      {
        path: '/repos/app',
        name: 'app',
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
            remoteUrl: 'git@github.com:acme/app.git',
            pushUrl: null,
            hasSeparatePushUrl: false,
            protocol: 'ssh',
            effectiveTransport: 'ssh',
            policy: 'auto',
            credentialSource: 'profile-ssh-key',
            decisionReason: 'profileSshKey',
            sshHostDetails: null,
            effectiveSshKeyPath: '/home/user/.ssh/id_work',
            canonicalHttpsUrl: 'https://github.com/acme/app.git',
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
  })

  afterEach(() => {
    confirmDialogs.dispose()
    dialogs.reset()
    resetOverlayStack()
  })

  it('stacks gn-ssh-dialog above gn-repo-auth-dialog, traps focus, and dismisses sequentially with Escape while restoring focus', async () => {
    const host = await fixture<RepoAuthSshStackHost>(html`<repo-auth-ssh-stack-host></repo-auth-ssh-stack-host>`)
    dialogs.open('repoAuth')
    const { sshDialog, repoAuthDialog, sshModal, repoAuthModal } = await settleStack(host)

    // DOM order mirrors app-shell: <gn-ssh-dialog> precedes <gn-repo-auth-dialog>
    expect(sshDialog.compareDocumentPosition(repoAuthDialog) & Node.DOCUMENT_POSITION_FOLLOWING).to.not.equal(0)

    const sshTriggerBtn = Array.from(repoAuthDialog.shadowRoot!.querySelectorAll('button')).find(btn => btn.textContent?.trim() === 'SSH Key Management') as HTMLButtonElement
    expect(sshTriggerBtn).to.not.be.undefined

    sshTriggerBtn.focus()
    expect(deepActiveElement()).to.equal(sshTriggerBtn)
    sshTriggerBtn.click()
    await settleStack(host)

    expect(dialogs.isOpen('repoAuth')).to.be.true
    expect(dialogs.isOpen('ssh')).to.be.true
    expect(sshModal.open).to.be.true
    expect(sshModal.backButton).to.be.true
    expect(sshModal.demoted).to.be.false
    expect(repoAuthModal.open).to.be.true
    expect(repoAuthModal.demoted).to.be.true

    const sshZ = Number(getComputedStyle(sshModal).zIndex)
    const repoAuthZ = Number(getComputedStyle(repoAuthModal).zIndex)
    expect(sshZ).to.be.greaterThan(repoAuthZ)

    // Focus trap inside gn-ssh-dialog using deepActiveElement()
    const backBtn = sshModal.shadowRoot!.querySelector('button[aria-label="Back"]') as HTMLButtonElement
    expect(backBtn).to.not.be.null
    backBtn.focus()
    expect(deepActiveElement()).to.equal(backBtn)

    const shiftTabEvent = dispatchTab(true)
    expect(shiftTabEvent.defaultPrevented).to.be.true
    expect(containsDeepActiveElement(sshDialog)).to.be.true
    expect(containsDeepActiveElement(repoAuthDialog)).to.be.false
    const lastFocusable = deepActiveElement()
    expect(lastFocusable).to.not.be.null
    expect(lastFocusable).to.not.equal(backBtn)

    const tabEvent = dispatchTab(false)
    expect(tabEvent.defaultPrevented).to.be.true
    expect(deepActiveElement()).to.equal(backBtn)

    // 1st Escape closes only gn-ssh-dialog and restores focus to trigger button in gn-repo-auth-dialog
    dispatchEscape()
    await settleStack(host)

    expect(dialogs.isOpen('ssh')).to.be.false
    expect(dialogs.isOpen('repoAuth')).to.be.true
    expect(sshModal.open).to.be.false
    expect(repoAuthModal.open).to.be.true
    expect(repoAuthModal.demoted).to.be.false
    expect(deepActiveElement()).to.equal(sshTriggerBtn)

    // 2nd Escape closes gn-repo-auth-dialog
    dispatchEscape()
    await settleStack(host)

    expect(dialogs.isOpen('repoAuth')).to.be.false
    expect(repoAuthModal.open).to.be.false
  })

  it('updates .ssh-key-select in gn-repo-auth-dialog when keys are generated or deleted in gn-ssh-dialog', async () => {
    const host = await fixture<RepoAuthSshStackHost>(html`<repo-auth-ssh-stack-host></repo-auth-ssh-stack-host>`)
    dialogs.open('repoAuth')
    const { sshDialog, repoAuthDialog } = await settleStack(host)

    const initialOptions = Array.from(repoAuthDialog.shadowRoot!.querySelectorAll('.ssh-key-select option')).map(o => (o as HTMLOptionElement).value)
    expect(initialOptions).to.include('/home/user/.ssh/id_work')
    expect(initialOptions).to.not.include('/home/user/.ssh/id_generated')

    // Open gn-ssh-dialog via contextual link with targetRepoPath
    const manageLink = repoAuthDialog.shadowRoot!.querySelector('.manage-ssh-keys-link') as HTMLButtonElement
    manageLink.focus()
    manageLink.click()
    await settleStack(host)

    // Generate a new key on Generate Key tab
    const generateTabBtn = sshDialog.shadowRoot!.querySelector('#ssh-tab-generate') as HTMLButtonElement
    generateTabBtn.click()
    await settleStack(host)

    const emailInput = sshDialog.shadowRoot!.querySelector('#ssh-generate-email') as HTMLInputElement
    emailInput.value = 'gen@example.com'
    emailInput.dispatchEvent(new Event('input'))

    const filenameInput = sshDialog.shadowRoot!.querySelector('#ssh-generate-filename') as HTMLInputElement
    filenameInput.value = 'id_generated'
    filenameInput.dispatchEvent(new Event('input'))
    await sshDialog.updateComplete

    const generateSubmitBtn = sshDialog.shadowRoot!.querySelector('.form-actions button.btn-primary') as HTMLButtonElement
    generateSubmitBtn.click()
    await settleStack(host)

    // Close gn-ssh-dialog via Escape and verify focus + updated .ssh-key-select
    dispatchEscape()
    await settleStack(host)

    expect(dialogs.isOpen('ssh')).to.be.false
    expect(deepActiveElement()).to.equal(manageLink)

    const optionsAfterGenerate = Array.from(repoAuthDialog.shadowRoot!.querySelectorAll('.ssh-key-select option')).map(o => (o as HTMLOptionElement).value)
    expect(optionsAfterGenerate).to.include('/home/user/.ssh/id_generated')
    // The generated key is pre-selected in the DRAFT of the target repository…
    const selectAfterGenerate = repoAuthDialog.shadowRoot!.querySelector('.ssh-key-select') as HTMLSelectElement
    expect(selectAfterGenerate.value).to.equal('/home/user/.ssh/id_generated')
    // …and the suggestion button is gone (the key is already selected)…
    expect(repoAuthDialog.shadowRoot!.querySelector('.use-generated-key-btn')).to.be.null
    // …without any auto-save: the inspected override stays untouched until applied.
    expect(mockRepos[0].overrideConfig).to.be.null

    // Re-open gn-ssh-dialog and delete id_generated
    manageLink.click()
    await settleStack(host)

    const deleteGeneratedBtn = sshDialog.shadowRoot!.querySelector('button[aria-label="Delete key id_generated"]') as HTMLButtonElement
    expect(deleteGeneratedBtn).to.not.be.null
    deleteGeneratedBtn.click()
    await settleStack(host)

    dispatchEscape()
    await settleStack(host)

    const optionsAfterDelete = Array.from(repoAuthDialog.shadowRoot!.querySelectorAll('.ssh-key-select option')).map(o => (o as HTMLOptionElement).value)
    expect(optionsAfterDelete).to.not.include('/home/user/.ssh/id_generated')
    expect(optionsAfterDelete).to.include('/home/user/.ssh/id_work')
    // The unsaved pre-selection does not cling to a deleted key: the draft
    // reverts to its baseline while the surviving key stays selectable.
    const selectAfterDelete = repoAuthDialog.shadowRoot!.querySelector('.ssh-key-select') as HTMLSelectElement
    expect(selectAfterDelete.value).to.equal('')
  })

  it('keeps a conflicting manual sshKeyPath edit and offers .use-generated-key-btn fallback without auto-saving', async () => {
    const host = await fixture<RepoAuthSshStackHost>(html`<repo-auth-ssh-stack-host></repo-auth-ssh-stack-host>`)
    dialogs.open('repoAuth')
    const { sshDialog, repoAuthDialog } = await settleStack(host)

    // Conflicting manual edit in the draft before opening SSH Key Management
    const initialSelect = repoAuthDialog.shadowRoot!.querySelector('.ssh-key-select') as HTMLSelectElement
    initialSelect.value = '/home/user/.ssh/id_work'
    initialSelect.dispatchEvent(new Event('change'))
    await repoAuthDialog.updateComplete
    expect(initialSelect.value).to.equal('/home/user/.ssh/id_work')

    const manageLink = repoAuthDialog.shadowRoot!.querySelector('.manage-ssh-keys-link') as HTMLButtonElement
    manageLink.click()
    await settleStack(host)

    const generateTabBtn = sshDialog.shadowRoot!.querySelector('#ssh-tab-generate') as HTMLButtonElement
    generateTabBtn.click()
    await settleStack(host)

    const filenameInput = sshDialog.shadowRoot!.querySelector('#ssh-generate-filename') as HTMLInputElement
    filenameInput.value = 'id_generated'
    filenameInput.dispatchEvent(new Event('input'))
    await sshDialog.updateComplete

    const generateSubmitBtn = sshDialog.shadowRoot!.querySelector('.form-actions button.btn-primary') as HTMLButtonElement
    generateSubmitBtn.click()
    await settleStack(host)

    dispatchEscape()
    await settleStack(host)

    // Manual edit wins; fallback suggestion button lets the user opt into the new key
    const selectAfterReturn = repoAuthDialog.shadowRoot!.querySelector('.ssh-key-select') as HTMLSelectElement
    expect(selectAfterReturn.value).to.equal('/home/user/.ssh/id_work')
    const suggestionBtn = repoAuthDialog.shadowRoot!.querySelector('.use-generated-key-btn') as HTMLButtonElement
    expect(suggestionBtn).to.not.be.null
    expect(suggestionBtn.textContent).to.include('id_generated')

    suggestionBtn.click()
    await repoAuthDialog.updateComplete

    expect(selectAfterReturn.value).to.equal('/home/user/.ssh/id_generated')
    expect(repoAuthDialog.shadowRoot!.querySelector('.use-generated-key-btn')).to.be.null
    expect(mockRepos[0].overrideConfig).to.be.null
  })
})
