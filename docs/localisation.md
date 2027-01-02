# Localisation

Gitduda uses [`@lit/localize`](https://lit.dev/docs/localization/overview/) in
**runtime mode**. The active locale is a normal setting (Settings → Appearance →
Language): changing it swaps the templates in place and every migrated component
re-renders, with no restart and no page reload. Transform mode — the other option
— compiles one bundle per locale and needs a reload to switch, which is the wrong
trade for a desktop app with a language picker.

## What is localised today

Localisation is being adopted incrementally, so this list is partial — but it is
not hand-kept: `scripts/i18n-coverage.test.mjs` fails if a file gains or loses a
`msg()` call and this list does not follow. Every file with at least one `msg()`
call site is here, and nothing else in `src/` has one.

- `src/app-shell.ts` — repository view tabs and headings, the Settings and About modal titles, the update confirmation dialog, and the terminal panel resize handle's accessible labels.
- `src/components/dialogs/gn-about-dialog.ts` — application description, version label, and update check status and action.
- `src/components/dialogs/gn-ai-prompts-panel.ts` — the configurable AI prompts panel: category headings, all 18 prompt labels and descriptions, search and filter states, protected output contract notice, draft/custom badges, feedback messages, and individual/global reset controls.
- `src/components/dialogs/gn-checkout-dirty-dialog.ts` — uncommitted changes decision prompt, remember-choice checkbox, and action buttons when switching branches.
- `src/components/dialogs/gn-checkpoints-dialog.ts` — the checkpoints dialog: title and intro, the Claude Code automatic-checkpoint switch, the name field, the checkpoint list with ages and file counts, file-status tooltips, restore and delete confirmations, empty and loading states, and toast messages.
- `src/components/dialogs/gn-create-branch-dialog.ts` — the create-branch form: title, field labels, the AI name-suggestion button and its hint, validation and failure messages, and the action buttons.
- `src/components/dialogs/gn-compare-branches-dialog.ts` — the dialog's own chrome: title, ref pickers and swap control, summary labels, commit and file list headings with their file-status tooltips, empty states, error messages, and the comparison action buttons. The AI explanation drawer embedded in it is a separate component.
- `src/components/dialogs/gn-confirm-dialog.ts` — generic themed confirmation, ask, and message dialog default titles and button labels.
- `src/components/dialogs/gn-conflict-resolution-dialog.ts` — the conflict-resolution dialog: title and progress, the conflicted-file list and its navigation, the abort, skip and continue/complete controls (wording that names the operation exists once per operation, because Spanish and French adjectives agree with its gender), the AI batch controls, the abort confirmations, empty and loading states, and toast messages.
- `src/components/dialogs/gn-clone-dialog.ts` — the recursive submodule clone option.
- `src/components/dialogs/gn-account-selector.ts` — the account menu's accessible name.
- `src/components/panels/gn-blame-view.ts` — the blame context menu's accessible name.
- `src/components/panels/gn-diff-view.ts` — accessible labels of the diff toolbar buttons.
- `src/components/panels/gn-file-history.ts` — the close button's accessible label.
- `src/components/panels/gn-merge-editor.ts` — the three-way merge editor: the ours/base/theirs pane labels (per operation, since a rebase swaps the sides), per-block and whole-file actions, the binary, symbolic-link and submodule choosers, the overwrite and conflict-marker confirmations, load-failure states, and the failure reasons it reports back to the conflict-resolution dialog.
- `src/components/dialogs/gn-modal.ts` — modal back and close accessible labels.
- `src/components/dialogs/gn-merge-confirm-dialog.ts` — merge and squash merge confirmation dialog title, branch flow labels, checkout and squash notices, loading state, and action buttons.
- `src/components/dialogs/gn-rebase-confirm-dialog.ts` — rebase confirmation preview, conflict warnings, file change summaries, and confirmation controls.
- `src/components/dialogs/gn-repo-auth-dialog.ts` — repository authentication and SSH inspector, controls, conversion previews, status messages, and accessible labels.
- `src/components/dialogs/gn-settings-dialog.ts` — everything the dialog
  renders (section titles, setting names and descriptions, options, buttons,
  status text) plus the language picker's own error toast.
- `src/components/dialogs/gn-ssh-dialog.ts` — SSH key management tabs, key generation, connection testing, confirmations, and status banners.
- `src/components/dialogs/gn-system-accounts-dialog.ts` — system Git CLI accounts, device-flow and PAT sign-in, Git HTTPS credentials management, and error/confirmation messages.
- `src/components/dialogs/gn-sync-refs-dialog.ts` — branch and tag sync
  previews, risk warnings, and confirmation controls.
- `src/components/dialogs/gn-tag-delete-dialog.ts` — local and remote tag deletion confirmations.
- `src/components/graph/gn-graph-canvas.ts` — the accessible description for unpushed commits, and the recent-branches control of the Branch Visibility panel (the "Show Latest" action label and the count field's accessible name).
- `src/components/sidebar/gn-branch-list.ts` — squash merge context menu item, confirmation dialog, and completion/error toasts.
- `src/components/sidebar/gn-changes-panel.ts` — commit panel height controls.
- `src/components/sidebar/gn-commit-panel.ts` — draft indicator, issue search, commit references, and the summary, description, scope and body field labels.
- `src/components/sidebar/gn-file-status.ts` — staging section headings and the per-file stage, unstage and discard button labels.
- `src/components/sidebar/gn-stash-list.ts` — the stash panel: loading, empty and error states, the inline contents preview with its file counts, the context menu (show, apply, pop, drop) and its accessible name, the stash prompt and button, destructive confirmations, and toast messages.
- `src/components/panels/gn-analytics-panel.ts` — activity periods, timeline, changed files, and repository inventory.
- `src/components/toolbar/gn-search-bar.ts` — accessible labels of the search field, mode, filter and date inputs.
- `src/components/toolbar/gn-title-bar.ts` — the Windows title bar and application menus.
- `src/components/toolbar/gn-toolbar.ts` — the workspace and repository
  switcher, tab actions, toolbar shortcuts and their accessible labels.
- `src/components/welcome/gn-welcome.ts` — the whole component, including its
  toast messages and accessible labels.
- `src/services/terminal.service.ts` — the notice printed when the chosen terminal shell is unavailable.
- `src/services/workspace.service.ts` — feedback when opening a workspace.
- `src/stores/settings.store.ts` — the whitespace-mode menu and the graph
  palette names (`getGraphColorSchemes()`), both built where the setting lives
  rather than frozen into a module-level constant at the startup locale.
- `src/utils/rebase-messages.ts` — the shared rebase toasts: the paused-rebase instructions (which name the operation banner's "Resolve Conflicts" control and the conflict dialog's Continue Rebase button), and the "rebased onto" success message with its skipped-commits suffix.
- `src/utils/remote-availability.ts` — the tooltip for operations without a configured remote.
- `src/utils/repo-auth-utils.ts` — repository authentication badges and inherited credential origin descriptions.
- `src/utils/format.ts` — relative timestamps.
- `src/utils/merge-preview.ts` — shared merge and squash merge preview outcome summaries, conflict file overflow text, and warnings.
- `src/utils/avatar-policy.ts` — why the avatar setting is unavailable when a
  security setting has turned it off.

Everything else in the app is still hard-coded English, including most of the
imperative toast/error strings inside the handlers of the files above (many of
them wrap a message that comes back from the Rust backend in English anyway).
Migrating a component is a mechanical change; see below.

## Locales we ship

| Code | Name     | Status                              |
| ---- | -------- | ----------------------------------- |
| `en` | English  | Source locale — the strings in code |
| `es` | Español | Neutral Spanish shared by regional variants |
| `pt-BR` | Português (Brasil) | Brazilian Portuguese |
| `fr` | Français | Translated for the surfaces above   |

On a fresh install the language defaults to the system language when it is one we
ship. Regional Spanish tags such as `es-ES` and `es-MX` share `es` because the
catalogue uses neutral Spanish. Brazilian Portuguese uses `pt-BR` specifically.
Other Portuguese variants do not select it. The first supported preference wins,
and English is the default when none match. A persisted
locale we no longer ship falls back to English rather than failing to render.

## Adding a localised string

1. Import the helpers and mark the class:

   ```ts
   import { localized, msg, str } from '@lit/localize';

   @customElement('gn-thing')
   @localized() // re-renders the component when the locale changes
   export class GnThing extends LitElement { … }
   ```

2. Wrap user-visible text in `msg()`:

   ```ts
   html`<button>${msg('Open')}</button>`;
   showToast(msg('Failed to open repository'), 'error');
   ```

   For text with interpolation use the `str` tag, so the placeholder survives
   translation:

   ```ts
   msg(str`Opened workspace: ${workspace.name}`);
   ```

   `msg()` is not limited to components — it works anywhere, as long as whatever
   renders the result re-renders on a locale change.

3. Extract the new strings into the XLIFF files:

   ```bash
   npm run localize:extract
   ```

   This rewrites `src/i18n/xliff/<locale>.xlf`, adding a `<trans-unit>` for every
   `msg()` call and keeping the translations that already exist.

4. Translate. For each new `<trans-unit>` in each `src/i18n/xliff/<locale>.xlf`, add a
   `<target>` next to the `<source>`:

   ```xml
   <trans-unit id="s1f7698c061c208c9">
     <source>Open</source>
     <target>Ouvrir</target>
   </trans-unit>
   ```

   Copy any `<x id="0" …/>` placeholder tags from the source into the target,
   in whatever order the sentence needs. A unit with no `<target>` falls back to
   the English source, so an untranslated string is a missing translation, not a
   broken build.

5. Regenerate the runtime template modules:

   ```bash
   npm run localize:build
   ```

6. Commit the component, the XLIFF files **and** the regenerated
   `src/i18n/generated/` modules.

## Adding a locale

1. Add its code to `targetLocales` in `lit-localize.json`.
2. Add its display name (endonym, e.g. `Deutsch`) to `localeNames` in
   `src/i18n/index.ts`, and add a loader entry to `localeLoaders` in the same
   file. TypeScript fails the build if the name is missing.
3. Run `npm run localize:extract`, translate the new
   `src/i18n/xliff/<locale>.xlf`, then `npm run localize:build`.

## Generated files: committed on purpose

`src/i18n/generated/locale-codes.ts` and `src/i18n/generated/locales/*.ts` are
generated by `npm run localize:build`, and they **are committed**. The app
imports them directly, so `npm run build`, `npm test` and the Tauri build would
all fail on a fresh clone if they were ignored, and CI does not run the
localisation toolchain. They are excluded from ESLint (see `eslint.config.mjs`)
because they are machine output — never edit them by hand; re-run the build
instead.

`src/i18n/xliff/*.xlf` is the translator-facing source of truth and is committed
too.
