/**
 * Config Dialog Tests
 *
 * Tests success toasts on identity save, alias add/delete operations.
 */

import { expect, fixture, html, waitUntil } from '@open-wc/testing'
// Import AFTER setting up the mock
import '../gn-config-dialog.ts'
import { uiStore } from '../../../stores/ui.store.ts'
import type { GnConfigDialog } from '../gn-config-dialog.ts'

let failingCommands: Set<string> = new Set()
let failingSettingKeys: Set<string> = new Set()
let confirmationResult = 'Ok'

/** Every command the component invoked, so tests can assert on the arguments. */
let invokedCommands: Array<{ command: string; args?: unknown }> = []

/**
 * Common settings the mocked backend reports. null means "this test does not
 * drive the Settings tab", so the component keeps whatever it was seeded with.
 */
let commonSettings: Array<{ key: string; value: string; scope: string }> | null = null

let userIdentity: {
  name: string | null
  email: string | null
  nameIsGlobal: boolean
  emailIsGlobal: boolean
  nameScope?: string | null
  emailScope?: string | null
} = {
  name: 'Test User',
  email: 'test@example.com',
  nameIsGlobal: false,
  emailIsGlobal: false,
}

let aliases: Array<{ name: string; command: string; isGlobal: boolean; scope?: string }> = []

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

const mockInvoke: MockInvoke = async (command: string, args?: unknown) => {
  if (command === 'plugin:notification|is_permission_granted') return false

  invokedCommands.push({ command, args })

  if (failingCommands.has(command)) {
    throw { code: 'COMMAND_ERROR', message: 'Operation failed' }
  }
  if ((command === 'set_config_value' || command === 'unset_config_value') && failingSettingKeys.has((args as { key: string }).key)) {
    throw { code: 'COMMAND_ERROR', message: 'Operation failed' }
  }

  switch (command) {
    case 'get_user_identity':
      return userIdentity
    case 'set_user_identity':
      return null
    case 'get_config_entries':
      return []
    case 'get_common_settings':
      return commonSettings
    case 'unset_config_value':
      return null
    case 'get_aliases':
      return aliases
    case 'set_alias':
      return null
    case 'delete_alias':
      return null
    case 'set_config_value': {
      const { key, value, global } = args as { key: string; value: string; global: boolean }
      commonSettings = [...(commonSettings ?? []).filter(entry => entry.key !== key), { key, value, scope: global ? 'global' : 'local' }]
      return null
    }
    // plugin-dialog 2.7 routes confirm() through `message` and returns the
    // clicked button label; 'Ok' means the user confirmed.
    case 'plugin:dialog|message':
      return confirmationResult
    default:
      return null
  }
}

;(globalThis as unknown as { __TAURI_INTERNALS__: { invoke: MockInvoke } }).__TAURI_INTERNALS__ = {
  invoke: mockInvoke,
}

describe('gn-config-dialog', () => {
  beforeEach(() => {
    failingCommands = new Set()
    failingSettingKeys = new Set()
    confirmationResult = 'Ok'
    invokedCommands = []
    commonSettings = null
    userIdentity = {
      name: 'Test User',
      email: 'test@example.com',
      nameIsGlobal: false,
      emailIsGlobal: false,
    }
    aliases = []
    const state = uiStore.getState()
    state.toasts.forEach(t => state.removeToast(t.id))
  })

  /** Open the dialog on the Settings tab with the backend data already loaded. */
  async function openSettingsTab(): Promise<GnConfigDialog> {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await waitUntil(() => (el as any).loading === false, 'config data loaded')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).activeTab = 'settings'
    await el.updateComplete
    return el
  }

  /**
   * The dialog kicks off loadData() from updated() without awaiting it. Let
   * that open-time load settle before a test seeds its own state, so the two
   * cannot race.
   */
  const settleOpenLoad = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

  it('renders when open', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)

    const dialog = el.shadowRoot!.querySelector('.dialog, gn-modal')
    expect(dialog).to.not.be.null
  })

  it('shows success toast on identity save', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).editName = 'New Name'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).editEmail = 'new@example.com'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleSaveIdentity()

    const toasts = uiStore.getState().toasts
    const successToast = toasts.find(t => t.type === 'success')
    expect(successToast).to.not.be.undefined
    expect(successToast!.message).to.equal('Identity saved')
  })

  it('announces a saved identity so the rest of the app stops using the old one', async () => {
    // The commit panel's "No git identity configured" hint opens THIS dialog,
    // so a save that stays silent leaves the user back at the same disabled
    // Sign off control they came here to fix.
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)

    const seen: CustomEvent[] = []
    const listener = (e: Event): void => {
      seen.push(e as CustomEvent)
    }
    window.addEventListener('git-identity-changed', listener)

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).editName = 'New Name'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).editEmail = 'new@example.com'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleSaveIdentity()
    window.removeEventListener('git-identity-changed', listener)

    expect(seen.length).to.equal(1)
    expect(seen[0].detail).to.deep.equal({
      name: 'New Name',
      email: 'new@example.com',
      scope: 'local',
    })
  })

  it('does not announce an identity the save rejected', async () => {
    failingCommands.add('set_user_identity')

    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)

    let announced = false
    const listener = (): void => {
      announced = true
    }
    window.addEventListener('git-identity-changed', listener)

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).editName = 'New Name'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).editEmail = 'new@example.com'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleSaveIdentity()
    window.removeEventListener('git-identity-changed', listener)

    expect(announced).to.be.false
  })

  it('shows error on identity save failure', async () => {
    failingCommands.add('set_user_identity')

    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).editName = 'New Name'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).editEmail = 'new@example.com'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleSaveIdentity()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).error).to.not.be.null
  })

  it('discards identity edits without writing and restores inherited values', async () => {
    userIdentity = { name: 'Global User', email: 'global@example.com', nameIsGlobal: true, emailIsGlobal: true }
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await waitUntil(() => el.shadowRoot!.querySelector('input[placeholder="Your Name"]') !== null, 'identity loaded')
    const name = el.shadowRoot!.querySelector<HTMLInputElement>('input[placeholder="Your Name"]')!
    const email = el.shadowRoot!.querySelector<HTMLInputElement>('input[placeholder="you@example.com"]')!
    const discard = el.shadowRoot!.querySelector<HTMLButtonElement>('.form-actions .btn-secondary')!
    expect(discard.disabled).to.be.true
    name.value = 'Changed'
    name.dispatchEvent(new Event('input'))
    email.value = ''
    email.dispatchEvent(new Event('input'))
    await el.updateComplete
    expect(discard.disabled).to.be.false
    discard.click()
    await el.updateComplete
    expect(name.value).to.equal('Global User')
    expect(email.value).to.equal('global@example.com')
    expect(discard.disabled).to.be.true
    expect(invokedCommands.filter(c => c.command === 'set_user_identity')).to.have.length(0)
  })

  it('discards a partially entered alias without changing saved aliases', async () => {
    aliases = [{ name: 'co', command: 'checkout', isGlobal: false, scope: 'local' }]
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await waitUntil(() => el.shadowRoot!.querySelector('.tabs .tab') !== null && !el.shadowRoot!.querySelector('.loading-indicator'), 'aliases loaded')
    el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.tabs .tab')[2].click()
    await el.updateComplete
    const inputs = el.shadowRoot!.querySelectorAll<HTMLInputElement>('.add-alias-form input')
    const discard = el.shadowRoot!.querySelector<HTMLButtonElement>('.add-alias-form .btn-secondary')!
    expect(discard.disabled).to.be.true
    inputs[0].value = 'st'
    inputs[0].dispatchEvent(new Event('input'))
    await el.updateComplete
    expect(discard.disabled).to.be.false
    discard.click()
    await el.updateComplete
    expect(inputs[0].value).to.equal('')
    expect(inputs[1].value).to.equal('')
    expect(discard.disabled).to.be.true
    expect(el.shadowRoot!.querySelector('.alias-command')!.textContent!.trim()).to.equal('checkout')
    expect(invokedCommands.filter(c => c.command === 'set_alias' || c.command === 'delete_alias')).to.have.length(0)
  })

  it('shows success toast on alias add', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).newAliasName = 'co'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).newAliasCommand = 'checkout'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleAddAlias()

    const toasts = uiStore.getState().toasts
    const successToast = toasts.find(t => t.type === 'success')
    expect(successToast).to.not.be.undefined
    expect(successToast!.message).to.equal('Alias added')
  })

  it('shows success toast and updates in-memory value on setting save', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)

    // Seed a setting so we can verify the in-memory value updates.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).settings = [{ key: 'core.editor', value: 'vim', scope: 'local' }]

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDraftSetting('core.editor', 'nano')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    const toasts = uiStore.getState().toasts
    const successToast = toasts.find(t => t.type === 'success')
    expect(successToast).to.not.be.undefined
    expect(successToast!.message).to.equal('Settings applied')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updated = (el as any).settings.find((s: { key: string }) => s.key === 'core.editor')
    expect(updated.value).to.equal('nano')
  })

  it('shows error and leaves value unchanged on setting save failure', async () => {
    failingCommands.add('set_config_value')

    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).settings = [{ key: 'core.editor', value: 'vim', scope: 'local' }]

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDraftSetting('core.editor', 'nano')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).error).to.not.be.null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const setting = (el as any).settings.find((s: { key: string }) => s.key === 'core.editor')
    expect(setting.value).to.equal('vim')
  })

  it('renders a dropdown for a setting that is not configured yet', async () => {
    commonSettings = [{ key: 'pull.rebase', value: '', scope: 'unset' }]

    const el = await openSettingsTab()

    const item = el.shadowRoot!.querySelector('.setting-item')!
    const select = item.querySelector<HTMLSelectElement>('.setting-value select')
    expect(select, 'an unset enumerated setting must still be editable').to.not.be.null
    expect(select!.value).to.equal('')

    const options = [...select!.options].map(o => o.textContent!.trim())
    expect(options).to.include.members(['Not set', 'true', 'false', 'merges', 'interactive'])
    expect(item.querySelector('.scope-badge')!.textContent!.trim()).to.equal('not set')
  })

  it('renders a text input for an unconfigured free-form setting', async () => {
    commonSettings = [{ key: 'core.editor', value: '', scope: 'unset' }]

    const el = await openSettingsTab()

    const input = el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')
    expect(input).to.not.be.null
    expect(input!.value).to.equal('')
    expect(input!.placeholder).to.equal('Not set')
    expect(el.shadowRoot!.querySelector('.setting-value select')).to.be.null
  })

  it('preselects the configured value in a dropdown', async () => {
    commonSettings = [{ key: 'pull.rebase', value: 'merges', scope: 'global' }]

    const el = await openSettingsTab()

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('.setting-value select')
    expect(select!.value).to.equal('merges')
    expect(el.shadowRoot!.querySelector('.scope-badge')!.textContent!.trim()).to.equal('global')
  })

  it('keeps a configured value outside the known set visible', async () => {
    commonSettings = [{ key: 'merge.ff', value: 'weird', scope: 'local' }]

    const el = await openSettingsTab()

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('.setting-value select')
    expect(select!.value).to.equal('weird')
    expect([...select!.options].map(o => o.value)).to.include('weird')
  })

  it('writes the chosen dropdown value after confirmation', async () => {
    commonSettings = [{ key: 'pull.rebase', value: '', scope: 'unset' }]

    const el = await openSettingsTab()

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('.setting-value select')!
    select.value = 'true'
    select.dispatchEvent(new Event('change'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    await waitUntil(() => uiStore.getState().toasts.some(t => t.type === 'success'), 'the save completed')
    const call = invokedCommands.find(i => i.command === 'set_config_value')!
    expect(call.args).to.deep.equal({
      path: '/test/repo',
      key: 'pull.rebase',
      value: 'true',
      global: false,
    })

    const toasts = uiStore.getState().toasts
    expect(toasts.find(t => t.type === 'success')!.message).to.equal('Settings applied')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updated = (el as any).settings.find((s: { key: string }) => s.key === 'pull.rebase')
    expect(updated.value).to.equal('true')
    expect(updated.scope).to.equal('local')
  })

  it('clears a setting through unset instead of writing an empty value', async () => {
    commonSettings = [{ key: 'push.default', value: 'simple', scope: 'local' }]

    const el = await openSettingsTab()

    // After the unset the backend reports the key as no longer configured.
    commonSettings = [{ key: 'push.default', value: '', scope: 'unset' }]

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('.setting-value select')!
    select.value = ''
    select.dispatchEvent(new Event('change'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    await waitUntil(() => uiStore.getState().toasts.some(t => t.type === 'success'), 'the clear completed')

    // The guard this test owns: an empty selection must never reach
    // set_config_value. `git config push.default ""` is accepted on write and
    // then makes every later git command in the repo die with
    // `fatal: bad config variable 'push.default'`.
    expect(
      invokedCommands.filter(i => i.command === 'set_config_value'),
      'an emptied setting must not be written as an empty string',
    ).to.have.lengthOf(0)

    const unsetCall = invokedCommands.find(i => i.command === 'unset_config_value')
    expect(unsetCall, 'clearing must go through unset_config_value').to.not.be.undefined
    expect(unsetCall!.args).to.deep.equal({
      path: '/test/repo',
      key: 'push.default',
      global: false,
    })

    expect(uiStore.getState().toasts.find(t => t.type === 'success')!.message).to.equal('Settings applied')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updated = (el as any).settings.find((s: { key: string }) => s.key === 'push.default')
    expect(updated.value).to.equal('')
    expect(updated.scope).to.equal('unset')

    await el.updateComplete
    expect(el.shadowRoot!.querySelector('.scope-badge')!.textContent!.trim()).to.equal('not set')
  })

  it('shows the value uncovered from a broader scope after clearing', async () => {
    commonSettings = [{ key: 'pull.rebase', value: 'merges', scope: 'local' }]

    const el = await openSettingsTab()

    // Dropping the repository-scoped key uncovers the global one; the row must
    // show what git actually resolves now, not "not set".
    commonSettings = [{ key: 'pull.rebase', value: 'true', scope: 'global' }]

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('.setting-value select')!
    select.value = ''
    select.dispatchEvent(new Event('change'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    await waitUntil(() => uiStore.getState().toasts.some(t => t.message === 'Settings applied'), 'the clear completed')
    await el.updateComplete

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updated = (el as any).settings.find((s: { key: string }) => s.key === 'pull.rebase')
    expect(updated.value, 'the global value is now the effective one').to.equal('true')
    expect(updated.scope).to.equal('global')
    expect(el.shadowRoot!.querySelector('.scope-badge')!.textContent!.trim()).to.equal('global')
    expect(el.shadowRoot!.querySelector<HTMLSelectElement>('.setting-value select')!.value).to.equal('true')
  })

  it('clears a free-form setting when its input is emptied', async () => {
    commonSettings = [{ key: 'core.editor', value: 'vim', scope: 'local' }]

    const el = await openSettingsTab()

    commonSettings = [{ key: 'core.editor', value: '', scope: 'unset' }]

    const input = el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')!
    input.value = ''
    input.dispatchEvent(new Event('change'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    await waitUntil(() => uiStore.getState().toasts.some(t => t.type === 'success'), 'the clear completed')

    expect(invokedCommands.filter(i => i.command === 'set_config_value')).to.have.lengthOf(0)
    expect(invokedCommands.find(i => i.command === 'unset_config_value')).to.not.be.undefined
  })

  it('shows an error and keeps the value when clearing a setting fails', async () => {
    failingCommands.add('unset_config_value')
    commonSettings = [{ key: 'push.default', value: 'simple', scope: 'local' }]

    const el = await openSettingsTab()

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('.setting-value select')!
    select.value = ''
    select.dispatchEvent(new Event('change'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await waitUntil(() => (el as any).error !== null, 'the failure surfaced')

    expect(uiStore.getState().toasts.filter(t => t.type === 'success')).to.have.lengthOf(0)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const setting = (el as any).settings.find((s: { key: string }) => s.key === 'push.default')
    expect(setting.value, 'a failed clear must leave the row alone').to.equal('simple')
    expect(setting.scope).to.equal('local')
  })

  it('marks a saved setting as repository-scoped', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).settings = [{ key: 'push.default', value: 'current', scope: 'global' }]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDraftSetting('push.default', 'simple')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updated = (el as any).settings.find((s: { key: string }) => s.key === 'push.default')
    expect(updated.value).to.equal('simple')
    expect(updated.scope, 'the value now lives in this repository').to.equal('local')
  })

  it('unsets a setting instead of writing an empty value when the input is blanked', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await settleOpenLoad()

    // The reload after the clear finds nothing: the key is gone for good.
    commonSettings = []
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).settings = [{ key: 'pull.rebase', value: 'true', scope: 'local' }]
    invokedCommands.length = 0

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDraftSetting('pull.rebase', '')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    // `git config pull.rebase ""` stores an invalid boolean — never write it.
    expect(invokedCommands.filter(c => c.command === 'set_config_value')).to.have.length(0)

    const unset = invokedCommands.find(c => c.command === 'unset_config_value')
    expect(unset, 'unset_config_value was not invoked').to.not.be.undefined
    expect(unset!.args).to.deep.equal({ path: '/test/repo', key: 'pull.rebase', global: false })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).settings.find((s: { key: string }) => s.key === 'pull.rebase')).to.be.undefined

    const successToast = uiStore.getState().toasts.find(t => t.type === 'success')
    expect(successToast).to.not.be.undefined
    expect(successToast!.message).to.equal('Settings applied')
  })

  it('treats a whitespace-only value as a clear, not a write', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await settleOpenLoad()

    commonSettings = []
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).settings = [{ key: 'pull.rebase', value: 'true', scope: 'local' }]
    invokedCommands.length = 0

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDraftSetting('pull.rebase', '   ')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    expect(invokedCommands.some(c => c.command === 'unset_config_value')).to.be.true
    expect(invokedCommands.some(c => c.command === 'set_config_value')).to.be.false
  })

  it('keeps the row and says so when a wider scope still sets the key', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await settleOpenLoad()

    // Unsetting the local scope leaves the global value in place.
    commonSettings = [{ key: 'push.default', value: 'simple', scope: 'global' }]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).settings = [{ key: 'push.default', value: 'current', scope: 'local' }]
    invokedCommands.length = 0

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDraftSetting('push.default', '')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    const successToast = uiStore.getState().toasts.find(t => t.message === 'Settings applied')
    expect(successToast).to.not.be.undefined

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const row = (el as any).settings.find((s: { key: string }) => s.key === 'push.default')
    expect(row).to.deep.equal({ key: 'push.default', value: 'simple', scope: 'global' })
  })

  it('re-renders the inherited value into an input the user blanked', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await settleOpenLoad()

    // The unset is a no-op: push.default is set globally, so the reload returns
    // the very same value lit last rendered.
    commonSettings = [{ key: 'push.default', value: 'current', scope: 'global' }]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).activeTab = 'settings'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).settings = [{ key: 'push.default', value: 'current', scope: 'global' }]
    await el.updateComplete

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('.setting-value select')
    expect(select).to.not.be.null
    expect(select!.value).to.equal('current')

    // The user blanks the field. The clear leaves the inherited value in place,
    // so the input must show it again even though the bound value is unchanged
    // from lit's point of view.
    select!.value = ''
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDraftSetting('push.default', '')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()
    await el.updateComplete

    expect(el.shadowRoot!.querySelector<HTMLSelectElement>('.setting-value select')!.value).to.equal('current')
  })

  it('leaves the attempted value in the input when clearing fails', async () => {
    failingCommands.add('unset_config_value')

    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await settleOpenLoad()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).activeTab = 'settings'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).settings = [{ key: 'core.editor', value: 'vim', scope: 'local' }]
    await el.updateComplete

    const input = el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')
    input!.value = ''
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDraftSetting('core.editor', '')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()
    await el.updateComplete

    // The clear failed, so the field must keep what the user typed for a retry
    // rather than snapping back to the value still stored in git.
    expect(el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')!.value).to.equal('')
  })

  it('leaves the attempted value in the input when saving fails', async () => {
    failingCommands.add('set_config_value')

    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await settleOpenLoad()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).activeTab = 'settings'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).settings = [{ key: 'core.editor', value: 'vim', scope: 'local' }]
    await el.updateComplete

    const input = el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')
    input!.value = 'nvim'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDraftSetting('core.editor', 'nvim')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()
    await el.updateComplete

    expect(el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')!.value).to.equal('nvim')
  })

  it('shows an error and leaves the value in place when clearing fails', async () => {
    failingCommands.add('unset_config_value')

    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await settleOpenLoad()

    commonSettings = [{ key: 'core.editor', value: 'vim', scope: 'local' }]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).settings = [{ key: 'core.editor', value: 'vim', scope: 'local' }]
    invokedCommands.length = 0

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDraftSetting('core.editor', '')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).error).to.not.be.null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const setting = (el as any).settings.find((s: { key: string }) => s.key === 'core.editor')
    expect(setting.value).to.equal('vim')
  })

  it('keeps edits pending until confirmed or discarded', async () => {
    commonSettings = [
      { key: 'pull.rebase', value: 'true', scope: 'global' },
      { key: 'core.editor', value: '', scope: 'unset' },
    ]
    const el = await openSettingsTab()
    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('select')!
    const input = el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')!
    const confirm = () => el.shadowRoot!.querySelector<HTMLButtonElement>('.form-actions .btn-primary')!
    const discard = () => el.shadowRoot!.querySelector<HTMLButtonElement>('.form-actions .btn-secondary')!
    expect(confirm().disabled).to.be.true
    expect(discard().disabled).to.be.true

    select.value = 'false'
    select.dispatchEvent(new Event('change'))
    input.value = '  code --wait  '
    input.dispatchEvent(new Event('change'))
    await el.updateComplete
    expect(invokedCommands.filter(c => c.command === 'set_config_value' || c.command === 'unset_config_value')).to.have.length(0)
    expect(el.shadowRoot!.querySelectorAll('.pending-badge')).to.have.length(2)
    expect(el.shadowRoot!.querySelector('.scope-badge')!.textContent!.trim()).to.equal('global')
    expect(confirm().disabled).to.be.false

    select.value = 'true'
    select.dispatchEvent(new Event('change'))
    await el.updateComplete
    expect(el.shadowRoot!.querySelectorAll('.pending-badge')).to.have.length(1)
    discard().click()
    await el.updateComplete
    expect(input.value).to.equal('')
    expect(confirm().disabled).to.be.true
    expect(invokedCommands.filter(c => c.command === 'set_config_value' || c.command === 'unset_config_value')).to.have.length(0)
  })

  it('stops a batch on failure and retries only remaining settings', async () => {
    commonSettings = [
      { key: 'pull.rebase', value: '', scope: 'unset' },
      { key: 'push.default', value: '', scope: 'unset' },
      { key: 'core.editor', value: '', scope: 'unset' },
    ]
    const el = await openSettingsTab()
    const selects = el.shadowRoot!.querySelectorAll<HTMLSelectElement>('select')
    selects[0].value = 'true'
    selects[0].dispatchEvent(new Event('change'))
    selects[1].value = 'simple'
    selects[1].dispatchEvent(new Event('change'))
    const input = el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')!
    input.value = 'vim'
    input.dispatchEvent(new Event('change'))
    failingSettingKeys.add('push.default')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()
    await el.updateComplete
    expect(invokedCommands.filter(c => c.command === 'set_config_value').map(c => (c.args as { key: string }).key)).to.deep.equal(['pull.rebase', 'push.default'])
    expect(el.shadowRoot!.querySelectorAll('.pending-badge')).to.have.length(2)
    expect(el.shadowRoot!.querySelector('.error-banner')!.textContent).to.contain('Operation failed')
    const savedRow = [...el.shadowRoot!.querySelectorAll('.setting-item')].find(row => row.textContent!.includes('pull.rebase'))!
    expect(savedRow.querySelector('.scope-badge')!.textContent!.trim()).to.equal('local')

    failingSettingKeys.clear()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()
    await el.updateComplete
    expect(invokedCommands.filter(c => c.command === 'set_config_value').map(c => (c.args as { key: string }).key)).to.deep.equal([
      'pull.rebase',
      'push.default',
      'push.default',
      'core.editor',
    ])
    expect(el.shadowRoot!.querySelectorAll('.pending-badge')).to.have.length(0)
  })

  it('preserves drafts when reloading after a write fails', async () => {
    commonSettings = [{ key: 'core.editor', value: 'vim', scope: 'local' }]
    const el = await openSettingsTab()
    const input = el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')!
    input.value = 'nano'
    input.dispatchEvent(new Event('change'))
    failingCommands.add('get_common_settings')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()
    await el.updateComplete
    expect(el.shadowRoot!.querySelector('.pending-badge')).not.to.be.null
    expect(el.shadowRoot!.querySelector('.error-banner')!.textContent).to.contain('Operation failed')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDiscardSettings()
    expect(el.shadowRoot!.querySelector('.pending-badge')).not.to.be.null
    failingCommands.delete('get_common_settings')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDiscardSettings()
    await el.updateComplete
    expect(input.value).to.equal('nano')
    expect(el.shadowRoot!.querySelector('.pending-badge')).to.be.null
  })

  it('asks before closing pending settings and keeps the modal open on cancellation', async () => {
    commonSettings = [{ key: 'pull.rebase', value: '', scope: 'unset' }]
    const el = await openSettingsTab()
    const select = el.shadowRoot!.querySelector<HTMLSelectElement>('select')!
    select.value = 'true'
    select.dispatchEvent(new Event('change'))
    await el.updateComplete
    el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.tabs .tab')[0].click()
    await el.updateComplete
    const modal = el.shadowRoot!.querySelector('gn-modal')!
    let closed = 0
    el.addEventListener('close', () => closed++)
    confirmationResult = 'Cancel'
    modal.close()
    await waitUntil(() => invokedCommands.some(c => c.command === 'plugin:dialog|message'), 'confirmation requested')
    await settleOpenLoad()
    await el.updateComplete
    expect(modal.open).to.be.true
    expect(closed).to.equal(0)
    expect(invokedCommands.filter(c => c.command === 'set_config_value' || c.command === 'unset_config_value')).to.have.length(0)
    confirmationResult = 'Ok'
    modal.close()
    await waitUntil(() => closed === 1, 'dialog closed')
  })

  it('shows success toast on alias delete', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleDeleteAlias({ name: 'co', command: 'checkout', isGlobal: false })

    const toasts = uiStore.getState().toasts
    const successToast = toasts.find(t => t.type === 'success')
    expect(successToast).to.not.be.undefined
    expect(successToast!.message).to.equal('Alias deleted')
  })

  it('clears stale identity and shows error when get_user_identity fails on reopen', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo-a'}></gn-config-dialog>`)
    await settleOpenLoad()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).editName).to.equal('Test User')

    el.open = false
    await el.updateComplete

    failingCommands.add('get_user_identity')
    el.repositoryPath = '/test/repo-b'
    el.open = true
    await el.updateComplete
    await settleOpenLoad()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).editName).to.equal('')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).editEmail).to.equal('')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).error).to.include('Operation failed')
  })

  interface GnConfigDialogTestAccess {
    error: string | null
    handleDeleteAlias(alias: { name: string; command: string; isGlobal: boolean; scope?: string }): Promise<void>
  }

  it('renders Git Configuration title without scope toggle in global scope', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="global"></gn-config-dialog>`)
    await settleOpenLoad()
    await el.updateComplete

    const modal = el.shadowRoot!.querySelector('gn-modal')!
    expect(modal.getAttribute('modalTitle')).to.equal('Git Configuration')
    expect(el.shadowRoot!.querySelector('.scope-toggle')).to.be.null
    expect(el.pinnedRepositoryPathIfOpen).to.be.null
  })

  it('returns null for pinnedRepositoryPathIfOpen in global scope even if repositoryPath is set', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="global" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await settleOpenLoad()

    expect(el.pinnedRepositoryPathIfOpen).to.be.null
  })

  it('uses path: null and global: true for identity, settings, and aliases in global scope', async () => {
    commonSettings = [{ key: 'core.editor', value: '', scope: 'unset' }]
    aliases = []

    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="global"></gn-config-dialog>`)
    await waitUntil(() => el.shadowRoot!.querySelector('input[placeholder="Your Name"]') !== null, 'global config loaded')

    expect(invokedCommands.find(c => c.command === 'get_user_identity')!.args).to.deep.equal({ path: null, global: true })
    expect(invokedCommands.find(c => c.command === 'get_common_settings')!.args).to.deep.equal({ path: null, global: true })
    expect(invokedCommands.find(c => c.command === 'get_aliases')!.args).to.deep.equal({ path: null, global: true })

    invokedCommands = []
    const seen: CustomEvent[] = []
    const listener = (e: Event): void => {
      seen.push(e as CustomEvent)
    }
    window.addEventListener('git-identity-changed', listener)

    const nameInput = el.shadowRoot!.querySelector<HTMLInputElement>('input[placeholder="Your Name"]')!
    const emailInput = el.shadowRoot!.querySelector<HTMLInputElement>('input[placeholder="you@example.com"]')!
    nameInput.value = 'Global Name'
    nameInput.dispatchEvent(new Event('input'))
    emailInput.value = 'global@example.com'
    emailInput.dispatchEvent(new Event('input'))
    await el.updateComplete

    el.shadowRoot!.querySelector<HTMLButtonElement>('.form-actions button.btn-primary')!.click()
    await waitUntil(() => uiStore.getState().toasts.some(t => t.message === 'Identity saved'), 'global identity saved')
    window.removeEventListener('git-identity-changed', listener)

    expect(invokedCommands.find(c => c.command === 'set_user_identity')!.args).to.deep.equal({
      path: null,
      name: 'Global Name',
      email: 'global@example.com',
      global: true,
    })
    expect(seen).to.have.lengthOf(1)
    expect(seen[0].detail).to.deep.equal({
      name: 'Global Name',
      email: 'global@example.com',
      scope: 'global',
    })

    // Switch to Settings tab via DOM click
    el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.tabs .tab')[1].click()
    await waitUntil(() => el.shadowRoot!.querySelector('.setting-value input') !== null, 'settings tab rendered')

    invokedCommands = []
    const editorInput = el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')!
    editorInput.value = 'nvim'
    editorInput.dispatchEvent(new Event('change'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()
    await waitUntil(() => uiStore.getState().toasts.some(t => t.message === 'Settings applied'), 'global setting saved')
    expect(invokedCommands.find(c => c.command === 'set_config_value')!.args).to.deep.equal({
      path: null,
      key: 'core.editor',
      value: 'nvim',
      global: true,
    })

    invokedCommands = []
    commonSettings = [{ key: 'core.editor', value: '', scope: 'unset' }]
    editorInput.value = ''
    editorInput.dispatchEvent(new Event('change'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()
    await waitUntil(() => uiStore.getState().toasts.some(t => t.message === 'Settings applied'), 'global setting cleared')
    expect(invokedCommands.find(c => c.command === 'unset_config_value')!.args).to.deep.equal({
      path: null,
      key: 'core.editor',
      global: true,
    })

    // Switch to Aliases tab via DOM click
    el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.tabs .tab')[2].click()
    await waitUntil(() => el.shadowRoot!.querySelector('.add-alias-form') !== null, 'aliases tab rendered')

    invokedCommands = []
    const aliasNameInput = el.shadowRoot!.querySelector<HTMLInputElement>('.add-alias-form input[placeholder*="Alias name"]')!
    const aliasCommandInput = el.shadowRoot!.querySelector<HTMLInputElement>('.add-alias-form input[placeholder*="Command"]')!
    aliasNameInput.value = 'st'
    aliasNameInput.dispatchEvent(new Event('input'))
    aliasCommandInput.value = 'status'
    aliasCommandInput.dispatchEvent(new Event('input'))
    await el.updateComplete

    aliases = [{ name: 'st', command: 'status', isGlobal: true, scope: 'global' }]
    el.shadowRoot!.querySelector<HTMLButtonElement>('.add-alias-form button.btn-primary')!.click()
    await waitUntil(() => uiStore.getState().toasts.some(t => t.message === 'Alias added'), 'global alias added')
    expect(invokedCommands.find(c => c.command === 'set_alias')!.args).to.deep.equal({
      path: null,
      name: 'st',
      command: 'status',
      global: true,
    })

    await waitUntil(() => el.shadowRoot!.querySelector('.alias-item button.btn-icon.danger') !== null, 'aliases reloaded')
    invokedCommands = []
    el.shadowRoot!.querySelector<HTMLButtonElement>('.alias-item button.btn-icon.danger')!.click()
    await waitUntil(() => uiStore.getState().toasts.some(t => t.message === 'Alias deleted'), 'global alias deleted')
    expect(invokedCommands.find(c => c.command === 'delete_alias')!.args).to.deep.equal({
      path: null,
      name: 'st',
      global: true,
    })
  })

  it('renders Repository Configuration title without scope toggle and preserves pinnedRepoPath in local scope', async () => {
    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo-a'}></gn-config-dialog>`)
    await waitUntil(() => el.shadowRoot!.querySelector('input[placeholder="Your Name"]') !== null, 'local config loaded')
    await el.updateComplete

    const modal = el.shadowRoot!.querySelector('gn-modal')!
    expect(modal.getAttribute('modalTitle')).to.equal('Repository Configuration')
    expect(el.shadowRoot!.querySelector('.scope-toggle')).to.be.null
    expect(el.pinnedRepositoryPathIfOpen).to.equal('/test/repo-a')

    // Changing repositoryPath while open (e.g. Ctrl+Tab) must not retarget the open dialog.
    el.repositoryPath = '/test/repo-b'
    await el.updateComplete
    expect(el.pinnedRepositoryPathIfOpen).to.equal('/test/repo-a')

    invokedCommands = []
    const nameInput = el.shadowRoot!.querySelector<HTMLInputElement>('input[placeholder="Your Name"]')!
    const emailInput = el.shadowRoot!.querySelector<HTMLInputElement>('input[placeholder="you@example.com"]')!
    nameInput.value = 'Pinned Name'
    nameInput.dispatchEvent(new Event('input'))
    emailInput.value = 'pinned@example.com'
    emailInput.dispatchEvent(new Event('input'))
    await el.updateComplete

    el.shadowRoot!.querySelector<HTMLButtonElement>('.form-actions button.btn-primary')!.click()
    await waitUntil(() => invokedCommands.some(c => c.command === 'set_user_identity'), 'pinned identity saved')

    expect(invokedCommands.find(c => c.command === 'set_user_identity')!.args).to.deep.equal({
      path: '/test/repo-a',
      name: 'Pinned Name',
      email: 'pinned@example.com',
      global: false,
    })
  })

  it('shows global inheritance badges on local identity fields', async () => {
    userIdentity = {
      name: 'Global User',
      email: 'local@example.com',
      nameIsGlobal: true,
      emailIsGlobal: false,
      nameScope: 'global',
      emailScope: 'local',
    }

    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await waitUntil(() => el.shadowRoot!.querySelector('.form-group label .scope-badge') !== null, 'local identity loaded')
    await el.updateComplete

    const badges = [...el.shadowRoot!.querySelectorAll('.form-group label .scope-badge')].map(b => b.textContent!.trim())
    expect(badges).to.deep.equal(['from global', 'local'])
  })

  it('clears a local free-form setting while preserving the inherited global value', async () => {
    commonSettings = [{ key: 'core.editor', value: 'nano', scope: 'local' }]

    const el = await openSettingsTab()

    commonSettings = [{ key: 'core.editor', value: 'vim', scope: 'global' }]

    const input = el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')!
    input.value = ''
    input.dispatchEvent(new Event('change'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleConfirmSettings()

    await waitUntil(() => uiStore.getState().toasts.some(t => t.message === 'Settings applied'), 'the clear completed')
    await el.updateComplete

    const unsetCall = invokedCommands.find(c => c.command === 'unset_config_value')!
    expect(unsetCall.args).to.deep.equal({
      path: '/test/repo',
      key: 'core.editor',
      global: false,
    })
    expect(el.shadowRoot!.querySelector<HTMLInputElement>('.setting-value input')!.value).to.equal('vim')
    expect(el.shadowRoot!.querySelector('.scope-badge')!.textContent!.trim()).to.equal('global')
  })

  it('shows global aliases without enabled delete button and blocks deleting them in local scope', async () => {
    aliases = [
      { name: 'co', command: 'checkout', isGlobal: true, scope: 'global' },
      { name: 'st', command: 'status', isGlobal: false, scope: 'local' },
    ]

    const el = await fixture<GnConfigDialog>(html`<gn-config-dialog ?open=${true} scope="local" .repositoryPath=${'/test/repo'}></gn-config-dialog>`)
    await waitUntil(() => el.shadowRoot!.querySelector('.tabs .tab') !== null && !el.shadowRoot!.querySelector('.loading-indicator'), 'aliases loaded')
    el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.tabs .tab')[2].click()
    await el.updateComplete

    const items = [...el.shadowRoot!.querySelectorAll('.alias-item')]
    expect(items).to.have.lengthOf(2)

    const globalDeleteBtn = items[0].querySelector<HTMLButtonElement>('button.btn-icon.danger')!
    expect(items[0].querySelector('.scope-badge')!.textContent!.trim()).to.equal('global')
    expect(globalDeleteBtn.disabled).to.be.true
    expect(globalDeleteBtn.title).to.equal('Cannot delete global alias from repository configuration')

    const localDeleteBtn = items[1].querySelector<HTMLButtonElement>('button.btn-icon.danger')!
    expect(items[1].querySelector('.scope-badge')!.textContent!.trim()).to.equal('local')
    expect(localDeleteBtn.disabled).to.be.false

    invokedCommands = []
    const dialogAccess = el as unknown as GnConfigDialogTestAccess
    await dialogAccess.handleDeleteAlias(aliases[0])
    await el.updateComplete

    expect(dialogAccess.error).to.equal('Cannot delete global alias from repository configuration')
    expect(el.shadowRoot!.querySelector('.error-banner')!.textContent).to.include('Cannot delete global alias from repository configuration')
    expect(invokedCommands.filter(c => c.command === 'delete_alias')).to.have.lengthOf(0)
    expect(invokedCommands.filter(c => c.command === 'plugin:dialog|message')).to.have.lengthOf(0)
  })
})
