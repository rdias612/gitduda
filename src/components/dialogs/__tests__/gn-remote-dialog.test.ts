import { expect, fixture, html } from '@open-wc/testing'
import '../gn-remote-dialog.ts'
import type { GnRemoteDialog } from '../gn-remote-dialog.ts'

/**
 * Remote Dialog Unit Tests
 */

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>

let cbId = 0
let mockInvoke: MockInvoke = () => Promise.resolve(null)

;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (command: string, args?: unknown) => mockInvoke(command, args),
  transformCallback: () => cbId++,
}

describe('gn-remote-dialog', () => {
  it('resets form state on reopen and clears stale remotes when get_remotes fails', async () => {
    mockInvoke = async (command: string) => {
      if (command === 'get_remotes') {
        return [{ name: 'origin', url: 'https://github.com/acme/a.git', pushUrl: null }]
      }
      return null
    }

    const el = await fixture<GnRemoteDialog>(html`<gn-remote-dialog ?open=${true} .repositoryPath=${'/repo/a'}></gn-remote-dialog>`)
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).remotes).to.have.lengthOf(1)

    // Enter add mode and populate form fields, then close via host property
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).startAdd()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).formName = 'upstream'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).formUrl = 'https://github.com/acme/upstream.git'

    el.open = false
    await el.updateComplete

    mockInvoke = async (command: string) => {
      if (command === 'get_remotes') {
        throw { code: 'GIT_ERROR', message: 'Failed to read remotes' }
      }
      return null
    }

    el.repositoryPath = '/repo/b'
    el.open = true
    await el.updateComplete
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).mode).to.equal('list')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).formName).to.equal('')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).formUrl).to.equal('')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).remotes).to.deep.equal([])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).error).to.include('Failed to read remotes')
  })

  it('re-pins to the new repository when closed and reopened while an operation is in flight', async () => {
    let resolveAdd!: () => void
    const remoteReads: string[] = []
    const addedToRepo: string[] = []

    mockInvoke = async (command: string, args?: unknown) => {
      const path = ((args as { path?: string }) ?? {}).path ?? ''
      if (command === 'get_remotes') {
        remoteReads.push(path)
        return [{ name: 'origin', url: `https://github.com/acme/${path}.git`, pushUrl: null }]
      }
      if (command === 'add_remote') {
        addedToRepo.push(path)
        await new Promise<void>(r => {
          resolveAdd = r
        })
        return null
      }
      return null
    }

    const el = await fixture<GnRemoteDialog>(html`<gn-remote-dialog ?open=${true} .repositoryPath=${'/repo/a'}></gn-remote-dialog>`)
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    // Start adding a remote on /repo/a
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).startAdd()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).formName = 'upstream'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).formUrl = 'https://github.com/acme/upstream.git'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const addPromise = (el as any).handleAdd()
    await new Promise(r => setTimeout(r, 10))

    // Close dialog, switch to /repo/b, and reopen while add_remote is still in flight
    el.open = false
    await el.updateComplete
    remoteReads.length = 0

    el.repositoryPath = '/repo/b'
    el.open = true
    await el.updateComplete
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    // Reopen must pin and load /repo/b, and when /repo/a's add finishes it must not overwrite /repo/b
    expect(remoteReads).to.deep.equal(['/repo/b'])
    resolveAdd()
    await addPromise

    expect(addedToRepo).to.deep.equal(['/repo/a'])
    expect(remoteReads).to.deep.equal(['/repo/b'])
  })

  it('includes repositoryPath in remotes-changed event detail and discards stale load results on repositoryPath switch', async () => {
    let resolveLoadA!: (remotes: Array<{ name: string; url: string; pushUrl: string | null }>) => void

    mockInvoke = async (command: string, args?: unknown) => {
      const path = ((args as { path?: string }) ?? {}).path ?? ''
      if (command === 'get_remotes') {
        if (path === '/repo/a') {
          return new Promise(r => {
            resolveLoadA = r
          })
        }
        return [{ name: 'origin-b', url: 'https://github.com/acme/b.git', pushUrl: null }]
      }
      if (command === 'add_remote') {
        return null
      }
      return null
    }

    const el = await fixture<GnRemoteDialog>(html`<gn-remote-dialog ?open=${true} .repositoryPath=${'/repo/a'}></gn-remote-dialog>`)
    await new Promise(r => setTimeout(r, 10))

    // Switch repositoryPath while /repo/a's initial get_remotes is still in flight
    el.repositoryPath = '/repo/b'
    await el.updateComplete

    // Resolve /repo/a's in-flight load — stale result must be discarded
    resolveLoadA([{ name: 'origin-a', url: 'https://github.com/acme/a.git', pushUrl: null }])
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((el as any).remotes).to.deep.equal([])

    // Reopen on /repo/b and verify remotes-changed carries repositoryPath in detail
    el.open = false
    await el.updateComplete
    el.open = true
    await el.updateComplete
    await new Promise(r => setTimeout(r, 20))

    const events: Array<{ repositoryPath?: string }> = []
    el.addEventListener('remotes-changed', e => {
      events.push((e as CustomEvent<{ repositoryPath?: string }>).detail)
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).startAdd()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).formName = 'upstream'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(el as any).formUrl = 'https://github.com/acme/upstream.git'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (el as any).handleAdd()

    expect(events).to.deep.equal([{ repositoryPath: '/repo/b' }])
  })

  it('loads transport override and SSH keys, disables SSH key select under httpsProfile, and saves to pinnedRepoPath', async () => {
    const savedOverrides: Array<{ repoPath: string; overrideConfig: unknown }> = []

    mockInvoke = async (command: string, args?: unknown) => {
      if (command === 'get_remotes') {
        return [{ name: 'origin', url: 'git@github.com:acme/a.git', pushUrl: null }]
      }
      if (command === 'get_repo_transport_override') {
        return { policy: 'sshOnly', sshKeyPath: '/home/user/.ssh/id_work' }
      }
      if (command === 'get_ssh_keys') {
        return [
          {
            name: 'id_work',
            path: '/home/user/.ssh/id_work',
            publicPath: '/home/user/.ssh/id_work.pub',
            keyType: 'ed25519',
            fingerprint: null,
            comment: null,
            publicKey: null,
          },
        ]
      }
      if (command === 'set_repo_transport_override') {
        savedOverrides.push(args as { repoPath: string; overrideConfig: unknown })
        return null
      }
      return null
    }

    const el = await fixture<GnRemoteDialog>(html`<gn-remote-dialog ?open=${true} .repositoryPath=${'/repo/a'}></gn-remote-dialog>`)
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    const policySelect = el.shadowRoot!.querySelector('#repo-transport-policy') as HTMLSelectElement
    const sshKeySelect = el.shadowRoot!.querySelector('#repo-transport-ssh-key') as HTMLSelectElement
    expect(policySelect.value).to.equal('sshOnly')
    expect(sshKeySelect.value).to.equal('/home/user/.ssh/id_work')
    expect(sshKeySelect.disabled).to.be.false

    // Switching policy to httpsProfile disables SSH key select
    policySelect.value = 'httpsProfile'
    policySelect.dispatchEvent(new Event('change', { bubbles: true }))
    await el.updateComplete
    expect((el.shadowRoot!.querySelector('#repo-transport-ssh-key') as HTMLSelectElement).disabled).to.be.true

    // Simulate live repositoryPath switch (Ctrl+Tab) while dialog remains open: save must still target pinned /repo/a
    el.repositoryPath = '/repo/b'
    await el.updateComplete

    const saveBtn = el.shadowRoot!.querySelector('.transport-actions button') as HTMLButtonElement
    saveBtn.click()
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    expect(savedOverrides).to.deep.equal([
      {
        repoPath: '/repo/a',
        overrideConfig: {
          policy: 'httpsProfile',
          sshKeyPath: '/home/user/.ssh/id_work',
        },
      },
    ])
  })

  it('renders auth badge from inspect_remote_transport and converts SSH to HTTPS preserving separate pushUrl on pinnedRepoPath', async () => {
    const setRemoteUrlCalls: Array<{ path: string; name: string; url: string; push?: boolean }> = []
    let currentFetchUrl = 'git@github-work:acme/repo.git'

    mockInvoke = async (command: string, args?: unknown) => {
      if (command === 'get_remotes') {
        return [{ name: 'origin', url: currentFetchUrl, pushUrl: 'git@push-mirror.example.com:acme/repo.git' }]
      }
      if (command === 'inspect_remote_transport') {
        const req = args as { remoteName?: string }
        if (req.remoteName === 'origin') {
          return {
            remoteName: 'origin',
            remoteUrl: currentFetchUrl,
            pushUrl: 'git@push-mirror.example.com:acme/repo.git',
            hasSeparatePushUrl: true,
            protocol: currentFetchUrl.startsWith('https://') ? 'https' : 'ssh',
            effectiveTransport: currentFetchUrl.startsWith('https://') ? 'https' : 'ssh',
            policy: 'auto',
            credentialSource: currentFetchUrl.startsWith('https://') ? 'https-profile-token' : 'repo-override-key',
            decisionReason: currentFetchUrl.startsWith('https://') ? 'explicitHttpsProfilePolicy' : 'repoOverrideSshKey',
            sshHostDetails: currentFetchUrl.startsWith('https://')
              ? null
              : { alias: 'github-work', hostname: 'github.com', port: 22, user: 'git', proxyJump: null },
            effectiveSshKeyPath: currentFetchUrl.startsWith('https://') ? null : '/home/user/.ssh/id_work',
            canonicalHttpsUrl: 'https://github.com/acme/repo.git',
            suggestedSshUrl: currentFetchUrl.startsWith('https://') ? 'git@github-work:acme/repo.git' : null,
            profileSshHostAlias: 'github-work',
            fallbackAvailable: true,
            blockingError: null,
          }
        }
      }
      if (command === 'set_remote_url') {
        const call = args as { path: string; name: string; url: string; push?: boolean }
        setRemoteUrlCalls.push(call)
        currentFetchUrl = call.url
        return { name: call.name, url: call.url, pushUrl: 'git@push-mirror.example.com:acme/repo.git' }
      }
      return null
    }

    const el = await fixture<GnRemoteDialog>(html`<gn-remote-dialog ?open=${true} .repositoryPath=${'/repo/a'}></gn-remote-dialog>`)
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    const badge = el.shadowRoot!.querySelector('.auth-badge')
    expect(badge).to.not.be.null
    expect(badge!.textContent?.trim()).to.equal('SSH · Repo Key')
    expect(badge!.getAttribute('title')).to.include('github-work → github.com:22')

    // Click convert button to open preview
    const convertBtn = el.shadowRoot!.querySelector('.convert-btn') as HTMLButtonElement
    expect(convertBtn).to.not.be.null
    expect(convertBtn.textContent?.trim()).to.equal('→ HTTPS')
    convertBtn.click()
    await el.updateComplete

    const preview = el.shadowRoot!.querySelector('.convert-preview')
    expect(preview).to.not.be.null
    expect(preview!.textContent).to.include('https://github.com/acme/repo.git')
    expect(preview!.textContent).to.include('Separate push URL will be preserved')

    // Simulate live repositoryPath switch before confirming: must still write to pinned /repo/a
    el.repositoryPath = '/repo/b'
    await el.updateComplete

    const confirmBtn = preview!.querySelector('.btn-primary') as HTMLButtonElement
    confirmBtn.click()
    await new Promise(r => setTimeout(r, 20))
    await el.updateComplete

    expect(setRemoteUrlCalls).to.deep.equal([
      {
        path: '/repo/a',
        name: 'origin',
        url: 'https://github.com/acme/repo.git',
        push: false,
      },
    ])
    expect(el.shadowRoot!.querySelector('.convert-preview')).to.be.null
    expect(el.shadowRoot!.querySelector('.auth-badge')?.textContent?.trim()).to.equal('HTTPS · Profile')
  })
})
