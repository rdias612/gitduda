import { expect, fixture, html, waitUntil } from '@open-wc/testing';
import { setLocale } from '../../../i18n/index.ts';
import type { UpdateCheckEvent } from '../../../services/update.service.ts';
import { settingsStore } from '../../../stores/settings.store.ts';
import type { GnAboutDialog } from '../gn-about-dialog.ts';
import '../gn-about-dialog.ts';

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>;

let invokeHandler: MockInvoke = async () => null;

const originalTauriInternals = (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;

describe('gn-about-dialog', () => {
  beforeEach(async () => {
    settingsStore.getState().resetToDefaults();
    await setLocale('en');
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: (command: string, args?: unknown) => invokeHandler(command, args),
    };
  });

  afterEach(() => {
    if (originalTauriInternals === undefined) {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    } else {
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = originalTauriInternals;
    }
  });

  it('displays app name, description, and loaded version', async () => {
    invokeHandler = async (command) => {
      if (command === 'get_app_version') return '1.1.0';
      return null;
    };

    const el = await fixture<GnAboutDialog>(html`<gn-about-dialog></gn-about-dialog>`);
    await waitUntil(
      () => el.shadowRoot?.querySelector('.version-number')?.textContent?.trim() === '1.1.0',
      'version to load',
    );

    expect(el.shadowRoot?.querySelector('.app-name')?.textContent?.trim()).to.equal('Gitduda');
    expect(el.shadowRoot?.querySelector('.app-description')?.textContent?.trim()).to.contain(
      'Git GUI client',
    );
  });

  it('shows up-to-date status when no update is available', async () => {
    invokeHandler = async (command) => {
      if (command === 'get_app_version') return '1.1.0';
      if (command === 'check_for_update') {
        return {
          updateAvailable: false,
          currentVersion: '1.1.0',
          changes: [],
        } satisfies UpdateCheckEvent;
      }
      return null;
    };

    const el = await fixture<GnAboutDialog>(html`<gn-about-dialog></gn-about-dialog>`);
    await el.updateComplete;

    const btn = el.shadowRoot?.querySelector<HTMLButtonElement>('.check-update-btn');
    expect(btn).to.exist;
    btn!.click();

    await waitUntil(
      () =>
        el.shadowRoot?.querySelector('.update-status')?.textContent?.includes("You're up to date!") ??
        false,
      'up-to-date status',
    );
  });

  it('shows available status and dispatches update-found when an update exists', async () => {
    const payload: UpdateCheckEvent = {
      updateAvailable: true,
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      releaseNotes: 'Bug fixes',
      changes: ['Bug fixes'],
    };
    invokeHandler = async (command) => {
      if (command === 'get_app_version') return '1.1.0';
      if (command === 'check_for_update') return payload;
      return null;
    };

    const el = await fixture<GnAboutDialog>(html`<gn-about-dialog></gn-about-dialog>`);
    await el.updateComplete;

    let received: UpdateCheckEvent | null = null;
    el.addEventListener('update-found', (e: Event) => {
      received = (e as CustomEvent<UpdateCheckEvent>).detail;
    });

    el.shadowRoot?.querySelector<HTMLButtonElement>('.check-update-btn')!.click();

    await waitUntil(() => received !== null, 'update-found event');
    expect(received).to.deep.equal(payload);
    expect(el.shadowRoot?.querySelector('.update-status.available')?.textContent).to.contain(
      '1.2.0',
    );
  });

  it('shows error message when update check fails', async () => {
    invokeHandler = async (command) => {
      if (command === 'get_app_version') return '1.1.0';
      if (command === 'check_for_update') {
        throw new Error('Network unreachable');
      }
      return null;
    };

    const el = await fixture<GnAboutDialog>(html`<gn-about-dialog></gn-about-dialog>`);
    await el.updateComplete;

    el.shadowRoot?.querySelector<HTMLButtonElement>('.check-update-btn')!.click();

    await waitUntil(
      () => el.shadowRoot?.querySelector('.update-error') !== null,
      'update-error element',
    );
    expect(el.shadowRoot?.querySelector('.update-error')?.textContent).to.contain(
      'Network unreachable',
    );
  });
});
