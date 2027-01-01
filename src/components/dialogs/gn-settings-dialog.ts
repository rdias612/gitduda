import { localized, msg, str } from '@lit/localize'
import { css, html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import { resolveLocale, supportedLocales, type Locale } from '../../i18n/index.ts'
import * as aiService from '../../services/ai.service.ts'
import { openCloneDestinationDialog, showConfirm } from '../../services/dialog.service.ts'
import * as mcpService from '../../services/mcp.service.ts'
import {
  clampCommitSubjectLimit,
  clampDiffContextLines,
  clampRecentBranchCount,
  DEFAULT_RECENT_BRANCH_COUNT,
  getDiffWhitespaceModes,
  getGraphColorSchemes,
  MAX_DIFF_CONTEXT_LINES,
  MIN_DIFF_CONTEXT_LINES,
  settingsStore,
  type CheckoutDirtyMode,
  type Density,
  type FontSize,
  type GraphColorScheme,
  type HistoryLayout,
  type PushGuardrailMode,
  type PushGuardrailScope,
  type Theme,
} from '../../stores/settings.store.ts'
import { sharedStyles } from '../../styles/shared-styles.ts'
import type { DiffWhitespaceMode, TerminalShell } from '../../types/api.types.ts'
import '../mcp/gn-mcp-write-settings.ts'
import '../mcp/gn-mcp-clients.ts'
import '../mcp/gn-mcp-external-servers.ts'
import './gn-ai-routing-ledger.ts'
import {
  getEffortPresetsForProvider,
  isLocalAiProvider,
  providerNetworkBlockReason,
  type AcpConfigChoice,
  type AiNetworkPolicy,
  type AiProviderInfo,
  type AiProviderType,
  type AiReasoningEffort,
  type ZaiBillingMode,
} from '../../services/ai.service.ts'
import * as gitService from '../../services/git.service.ts'
import type { AvailableDiffTool, EditorInfo, MergeToolInfo } from '../../services/git.service.ts'
import type { McpStatus } from '../../services/mcp.service.ts'
import { showToast } from '../../services/notification.service.ts'
import { searchIndexService, type SearchIndexStorageInfo } from '../../services/search-index.service.ts'
import { emitSecuritySettings } from '../../services/security-sync.service.ts'
import { repositoryStore } from '../../stores/repository.store.ts'
import { avatarBlockedExplanation, GRAVATAR_HOST } from '../../utils/avatar-policy.ts'
import { formatFileSize } from '../../utils/format.ts'
import { isWindows } from '../../utils/platform.ts'
import '../common/gn-toggle.ts'

const settingsSectionTitles = {
  appearance: () => msg('Appearance'),
  graph: () => msg('Graph'),
  'profiles-accounts': () => msg('Profiles & Accounts'),
  'git-defaults': () => msg('Git Defaults'),
  diff: () => msg('Diff'),
  'external-tools': () => msg('External Tools'),
  'network-sync': () => msg('Network & Sync'),
  'agent-guardrails': () => msg('Agent Guardrails'),
  security: () => msg('Security'),
  behavior: () => msg('Behavior'),
  'ai-features': () => msg('AI Features'),
  'mcp-server': () => msg('MCP Server'),
}

export type SettingsSection = keyof typeof settingsSectionTitles
const settingsSections = Object.keys(settingsSectionTitles) as SettingsSection[]

type AiSubTab = 'providers' | 'routing' | 'prompt'
const aiSubTabs: readonly AiSubTab[] = ['providers', 'routing', 'prompt']

const aiSubTabLabels: Record<AiSubTab, () => string> = {
  providers: () => msg('Providers'),
  routing: () => msg('Routing & Tasks'),
  prompt: () => msg('Prompt & Logs'),
}

/**
 * How a provider's state reads in the picker.
 *
 * "Not probed" is its own answer, distinct from "Unavailable": with offline
 * mode on (or the provider's host outside the allowlist) the backend
 * deliberately does not reach out to find out, so the list still renders —
 * which is what lets the user get to the switch that turns the cloud provider
 * off — without a request leaving the machine. Calling that "Unavailable"
 * would be telling the user their provider is broken.
 *
 * Which of those two policies refused has to be said, not guessed. The backend
 * sets `probed` from `provider_network_allowed` -> `security::endpoint_allowed`
 * (`src-tauri/src/services/ai/mod.rs`), which is false for EITHER offline mode
 * or a remote allowlist that does not name the provider's host — so a label
 * that always blamed offline mode told a user with offline mode switched off
 * to go turn off a setting they had never enabled, while the allowlist that
 * actually refused went unnamed. Every sibling surface splits these two
 * (`gn-pull-request-list`, `gn-account-repo-picker`, `aiBlockedResult` in
 * `ai.service.ts`) and words the second one "remote allowlist", which is what
 * the Security tab calls it; this one now does too.
 *
 * It names the policy by RE-EVALUATING the live one against the provider's own
 * endpoint (`providerNetworkBlockReason`), not by reading a single flag.
 * `probed` can still reflect an earlier policy after the user flips the switch
 * in Security. Pairing the two produced the same complaint
 * inverted — the instant offline mode went off, a provider still marked
 * unprobed started blaming a remote allowlist that did not exist. Both halves
 * now come from one evaluation of one live policy, which is what
 * `avatarFetchBlockReason` and `aiBlockedResult` already do.
 *
 * That leaves a third answer: unprobed, and nothing currently refusing it. That
 * is the state between flipping the setting and the fresh verdict arriving (see
 * `refreshProvidersForSecurityChange`), and it says only "(Not checked)" —
 * naming a policy that is switched off would be the bug again, and calling it
 * "(Unavailable)" would tell the user their provider is broken.
 */
const DEEPSEEK_PRESET_MODELS = ['deepseek-flash', 'deepseek-v4-pro'] as const
const ZAI_PRESET_MODELS = ['glm-5.3-flash'] as const

function getProviderModelOptions(provider: AiProviderInfo): string[] {
  const options: string[] = []
  const sourceModels = provider.models.length > 0 ? provider.models : provider.providerType === 'deepseek' ? [...DEEPSEEK_PRESET_MODELS] : provider.providerType === 'zai' ? [...ZAI_PRESET_MODELS] : []
  for (const model of sourceModels) {
    const trimmed = model.trim()
    if (trimmed && !options.includes(trimmed)) {
      options.push(trimmed)
    }
  }
  const selected = provider.selectedModel?.trim() || ''
  if (selected && !options.includes(selected)) {
    options.push(selected)
  }
  return options
}

function formatAcpChoiceLabel(choice: AcpConfigChoice): string {
  const name = choice.name.trim()
  const value = choice.value.trim()
  if (!name) return value
  if (!value || name.toLowerCase() === value.toLowerCase()) return name
  return `${name} (${value})`
}

function formatEffortLabel(effort: string): string {
  switch (effort) {
    case 'none':
      return msg('None')
    case 'minimal':
      return msg('Minimal')
    case 'low':
      return msg('Low')
    case 'medium':
      return msg('Medium')
    case 'high':
      return msg('High')
    case 'xhigh':
      return msg('Extra High')
    case 'max':
      return msg('Max')
    default:
      return effort
  }
}

export function providerStatusLabel(provider: AiProviderInfo, policy: AiNetworkPolicy = settingsStore.getState()): string {
  if (provider.requiresApiKey && !provider.hasApiKey) return msg('(API key required)')
  // Compared against `false` rather than truthiness so a payload without the
  // field (an older backend) keeps reading "(Unavailable)" instead of claiming
  // nothing was checked.
  if (provider.probed === false) {
    switch (providerNetworkBlockReason(provider.endpoint, policy)) {
      case 'offline':
        return msg('(Not checked - offline)')
      case 'allowlist':
        return msg('(Not checked - not in your remote allowlist)')
      default:
        return msg('(Not checked)')
    }
  }
  if (provider.available) return msg('(Available)')
  if (provider.requiresApiKey && !provider.hasApiKey) return msg('(API key required)')
  if (provider.cliStatus?.state === 'not_installed') return msg('(Not installed)')
  if (provider.cliStatus?.state === 'unchecked') return msg('(Not checked)')
  if (provider.cliStatus?.state === 'needs_auth') return msg('(Login required)')
  if (provider.cliStatus?.state === 'offline_blocked') return msg('(Blocked - offline)')
  return msg('(Unavailable)')
}

@customElement('gn-settings-dialog')
@localized()
export class GnSettingsDialog extends LitElement {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: flex;
        flex: 1;
        flex-direction: column;
        min-height: 0;
      }

      .settings-layout {
        display: grid;
        grid-template-columns: clamp(116px, 25%, 216px) minmax(0, 1fr);
        flex: 1;
        min-height: 0;
      }

      .settings-sidebar {
        display: flex;
        flex-direction: column;
        gap: 4px;
        overflow: auto;
        padding: var(--spacing-md) var(--spacing-sm);
        border-inline-end: 1px solid var(--color-border);
        background: var(--color-bg-tertiary);
      }

      .settings-tab {
        flex: none;
        padding: 8px clamp(6px, 1.2vw, 12px);
        border: 1px solid transparent;
        border-inline-start-width: 3px;
        background: transparent;
        font: inherit;
        text-align: start;
        overflow-wrap: anywhere;
      }

      .settings-tab[aria-selected='true'] {
        border-inline-start-color: var(--color-primary);
        background: var(--color-bg-selected);
        font-weight: var(--font-weight-semibold);
      }

      @media (forced-colors: active) {
        .settings-tab[aria-selected='true'] {
          border-inline-start-color: Highlight;
        }
      }

      .settings-content {
        min-width: 0;
        overflow: auto;
        padding: clamp(12px, 3vw, 32px);
        container-type: inline-size;
      }

      .settings-section {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }

      .settings-section[hidden] {
        display: none;
      }

      .section-title {
        font-size: var(--font-size-xl);
        font-weight: var(--font-weight-semibold);
        color: var(--text-primary);
        border-bottom: 1px solid var(--border-color);
        margin: 0 0 4px;
        padding-bottom: 12px;
      }

      .setting-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
      }

      .setting-label {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        overflow-wrap: anywhere;
      }

      .setting-name {
        font-size: 13px;
        color: var(--text-primary);
      }

      .setting-description {
        font-size: 11px;
        color: var(--text-secondary);
      }

      /* A setting another setting has taken away: dimmed, with the reason
         spelled out under it rather than left for the user to guess. */
      .setting-row.setting-unavailable .setting-label {
        opacity: 0.6;
      }

      .setting-unavailable-reason {
        font-size: 11px;
        color: var(--color-warning);
      }

      select,
      input[type='text'],
      input[type='number'],
      textarea {
        padding: 6px 10px;
        border: 1px solid var(--border-color);
        border-radius: 4px;
        background: var(--input-background);
        color: var(--text-primary);
        font-size: 13px;
        min-width: 150px;
      }

      select:focus,
      input:focus,
      textarea:focus {
        outline: none;
        border-color: var(--accent-color);
      }

      .setting-row-stacked {
        display: flex;
        flex-direction: column;
        align-items: stretch;
        gap: 8px;
      }

      .setting-row-stacked textarea {
        width: 100%;
        box-sizing: border-box;
        font-family: inherit;
        resize: vertical;
        min-height: 64px;
      }

      .setting-stacked-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
      }

      input[type='checkbox'] {
        width: 16px;
        height: 16px;
        accent-color: var(--accent-color);
      }

      .footer {
        display: flex;
        justify-content: flex-end;
        flex-wrap: wrap;
        gap: 8px;
        padding: var(--spacing-md) var(--spacing-lg);
        border-top: 1px solid var(--color-border);
        background: var(--color-bg-tertiary);
      }

      button {
        padding: 8px 16px;
        border-radius: 4px;
        font-size: 13px;
        cursor: pointer;
        border: 1px solid var(--border-color);
        background: var(--button-background);
        color: var(--text-primary);
      }

      button:hover {
        background: var(--button-hover-background);
      }

      .settings-tab[aria-selected='false']:hover {
        background: var(--color-bg-hover);
      }

      button.primary {
        background: var(--accent-color);
        border-color: var(--accent-color);
        color: white;
      }

      button.primary:hover {
        opacity: 0.9;
      }

      button.danger {
        color: var(--error-color);
      }

      .progress-bar {
        height: 4px;
        background: var(--border-color);
        border-radius: 2px;
        overflow: hidden;
        margin-top: 8px;
      }

      .progress-fill {
        height: 100%;
        background: var(--accent-color);
        transition: width 0.2s ease;
      }

      .progress-text {
        font-size: 11px;
        color: var(--text-secondary);
        margin-top: 4px;
      }

      .model-status {
        font-size: 11px;
        color: var(--text-secondary);
      }

      .model-status.available {
        color: var(--success-color, #22c55e);
      }

      button:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      .error-text {
        font-size: 11px;
        color: var(--error-color);
        margin-top: 4px;
      }

      .mcp-token-controls {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        flex-wrap: wrap;
        gap: 8px;
      }

      .mcp-token-value {
        font-family: monospace;
        font-size: 12px;
        color: var(--text-primary);
        background: var(--input-background);
        border: 1px solid var(--border-color);
        border-radius: 4px;
        padding: 4px 8px;
        max-width: 280px;
        overflow-wrap: anywhere;
      }

      .mcp-client-config {
        margin: 0;
        padding: 8px 10px;
        background: var(--input-background);
        border: 1px solid var(--border-color);
        border-radius: 4px;
        font-family: monospace;
        font-size: 11px;
        color: var(--text-secondary);
        overflow-x: auto;
        white-space: pre;
      }

      .status-indicator {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        padding: 2px 6px;
        border-radius: 4px;
      }

      .status-indicator.configured {
        color: var(--success-color, #22c55e);
        background: rgba(34, 197, 94, 0.1);
      }

      .status-indicator.not-configured {
        color: var(--text-secondary);
        background: var(--border-color);
      }

      .status-indicator.testing {
        color: var(--accent-color);
      }

      .status-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: currentColor;
      }

      .provider-status-row {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-top: 4px;
      }

      .color-scheme-preview {
        display: flex;
        gap: 2px;
        margin-left: 8px;
      }

      .color-swatch {
        width: 12px;
        height: 12px;
        border-radius: 2px;
      }

      .auto-scheme-note {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 1px 6px;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm, 4px);
        font-size: 11px;
        color: var(--color-text-secondary);
        white-space: nowrap;
      }

      /* Forced colors would flatten every swatch to the same system color,
         turning the palette preview into a row of identical squares. These
         squares ARE the information, so opt them out and outline them. */
      @media (forced-colors: active) {
        .color-swatch {
          forced-color-adjust: none;
          border: 1px solid CanvasText;
        }

        .auto-scheme-note {
          border-color: CanvasText;
        }
      }

      .scheme-option {
        display: flex;
        align-items: center;
        justify-content: space-between;
        width: 100%;
      }

      .path-input-group {
        display: flex;
        gap: 6px;
        align-items: center;
      }

      .path-input-group input[type='text'] {
        min-width: 220px;
      }

      .browse-button {
        padding: 6px 10px;
        font-size: 12px;
        white-space: nowrap;
      }

      .setting-controls {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        min-width: 0;
      }

      /* AI Features: Header strip, segmented sub-tabs, accordion & smart cards */
      .ai-header-card {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
        padding: var(--spacing-md);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
      }

      .ai-header-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-md);
        flex-wrap: wrap;
      }

      .ai-header-info {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
        min-width: 0;
        flex: 1 1 200px;
      }

      .ai-header-title-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .ai-header-title {
        font-size: var(--font-size-md);
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
      }

      .ai-header-summary {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .ai-header-controls {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .ai-status-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 2px var(--spacing-sm);
        border: 1px solid transparent;
        border-radius: var(--radius-full);
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        white-space: nowrap;
      }

      .ai-status-badge.ready {
        background: var(--color-success-bg);
        color: var(--color-success);
      }

      .ai-status-badge.blocked {
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      .ai-status-badge.setup {
        background: var(--color-warning-bg);
        color: var(--color-warning);
      }

      .ai-status-dot {
        width: 6px;
        height: 6px;
        border-radius: var(--radius-full);
        background: currentColor;
        flex-shrink: 0;
      }

      .ai-subtabs {
        display: inline-flex;
        align-items: stretch;
        gap: var(--spacing-xs);
        padding: var(--spacing-xs);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-tertiary);
        align-self: flex-start;
        max-width: 100%;
        overflow-x: auto;
      }

      .ai-subtab {
        padding: 6px 12px;
        border: 1px solid transparent;
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--color-text-secondary);
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-medium);
        white-space: nowrap;
        transition:
          background var(--transition-fast),
          color var(--transition-fast),
          border-color var(--transition-fast);
      }

      .ai-subtab:hover {
        background: var(--color-bg-hover);
        color: var(--color-text-primary);
      }

      .ai-subtab[aria-selected='true'] {
        background: var(--color-bg-primary);
        color: var(--color-text-primary);
        border-color: var(--color-border);
        font-weight: var(--font-weight-semibold);
        box-shadow: var(--shadow-sm);
      }

      .ai-subpanel {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }

      .ai-subpanel[hidden] {
        display: none;
      }

      .ai-provider-groups {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-md);
      }

      .ai-provider-group {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-xs);
      }

      .ai-group-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        padding: 0 var(--spacing-xs);
      }

      .ai-group-title {
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-semibold);
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--color-text-secondary);
      }

      .ai-group-hint {
        font-size: var(--font-size-xs);
        color: var(--color-text-tertiary);
      }

      .ai-local-refresh-btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px var(--spacing-sm);
        border: 1px solid transparent;
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--color-text-secondary);
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        transition:
          background var(--transition-fast),
          color var(--transition-fast),
          border-color var(--transition-fast);
      }

      .ai-local-refresh-btn:hover:not(:disabled) {
        background: var(--color-bg-hover);
        color: var(--color-text-primary);
        border-color: var(--color-border);
      }

      .ai-provider-accordion {
        display: flex;
        flex-direction: column;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
        overflow: hidden;
      }

      .ai-provider-card + .ai-provider-card {
        border-top: 1px solid var(--color-border);
      }

      .ai-provider-card-header {
        --gn-focus-ring-offset: -2px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        width: 100%;
        padding: 10px 14px;
        border: none;
        border-radius: 0;
        background: transparent;
        color: var(--color-text-primary);
        text-align: start;
        transition: background var(--transition-fast);
      }

      .ai-provider-card-header:hover {
        background: var(--color-bg-hover);
      }

      .ai-provider-card[data-open='true'] .ai-provider-card-header {
        background: var(--color-bg-hover);
      }

      .ai-provider-header-main {
        display: flex;
        align-items: center;
        gap: 10px;
        min-width: 0;
        flex: 1 1 0;
      }

      .ai-provider-glyph {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-primary);
        color: var(--color-text-secondary);
        flex-shrink: 0;
      }

      .ai-provider-header-text {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        flex: 1 1 0;
      }

      .ai-provider-title-row {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }

      .ai-provider-name {
        font-size: 13px;
        font-weight: var(--font-weight-medium);
        color: var(--color-text-primary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .ai-default-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 6px;
        border: 1px solid var(--color-primary);
        border-radius: var(--radius-sm);
        background: var(--color-primary-bg);
        color: var(--color-primary);
        font-size: 10px;
        font-weight: var(--font-weight-semibold);
        flex-shrink: 0;
      }

      .ai-provider-subtitle {
        font-size: var(--font-size-xs);
        font-family: var(--font-family-mono);
        color: var(--color-text-secondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .ai-provider-header-meta {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-shrink: 0;
      }

      .ai-provider-pill {
        display: inline-flex;
        align-items: center;
        padding: 2px var(--spacing-sm);
        border: 1px solid transparent;
        border-radius: var(--radius-full);
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        white-space: nowrap;
      }

      .ai-provider-pill.ready {
        background: var(--color-success-bg);
        color: var(--color-success);
      }

      .ai-provider-pill.warning {
        background: var(--color-warning-bg);
        color: var(--color-warning);
      }

      .ai-provider-pill.blocked {
        background: var(--color-error-bg);
        color: var(--color-error);
      }

      .ai-provider-pill.muted {
        background: var(--color-bg-tertiary);
        color: var(--color-text-secondary);
        border-color: var(--color-border);
      }

      .ai-accordion-chevron {
        width: 16px;
        height: 16px;
        color: var(--color-text-tertiary);
        flex-shrink: 0;
        transition: transform var(--transition-normal);
      }

      .ai-provider-card[data-open='true'] .ai-accordion-chevron {
        transform: rotate(180deg);
      }

      .ai-accordion-content {
        display: grid;
        grid-template-rows: 0fr;
        transition: grid-template-rows 220ms cubic-bezier(0.22, 1, 0.36, 1);
      }

      .ai-provider-card[data-open='true'] .ai-accordion-content {
        grid-template-rows: 1fr;
      }

      .ai-accordion-inner {
        overflow: hidden;
      }

      .ai-provider-card-body {
        display: flex;
        flex-direction: column;
        gap: 12px;
        padding: var(--spacing-md);
        border-top: 1px solid var(--color-border);
        background: var(--color-bg-primary);
      }

      .ai-card-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 12px;
      }

      .ai-field {
        display: flex;
        flex-direction: column;
        gap: 6px;
        min-width: 0;
      }

      .ai-field-full {
        grid-column: 1 / -1;
      }

      .ai-field-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        min-width: 0;
      }

      .ai-field-label {
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        color: var(--color-text-secondary);
      }

      .ai-field-desc {
        font-size: var(--font-size-xs);
        color: var(--color-text-tertiary);
        line-height: 1.35;
      }

      .ai-provider-card-body select,
      .ai-provider-card-body input[type='text'],
      .ai-provider-card-body input[type='password'] {
        width: 100%;
        min-width: 0;
        box-sizing: border-box;
        padding: 6px 10px;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-secondary);
        color: var(--color-text-primary);
        font-size: var(--font-size-sm);
      }

      .ai-provider-card-body input[type='text'],
      .ai-provider-card-body input[type='password'] {
        font-family: var(--font-family-mono);
      }

      .ai-provider-card-body select:focus,
      .ai-provider-card-body input:focus {
        border-color: var(--color-primary);
      }

      .ai-input-row {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        min-width: 0;
      }

      .ai-input-row input {
        flex: 1 1 0;
        min-width: 0;
      }

      .ai-input-row button,
      .ai-card-footer-actions button {
        padding: 6px 12px;
        font-size: var(--font-size-sm);
        border-radius: var(--radius-sm);
        white-space: nowrap;
        flex-shrink: 0;
      }

      .ai-link-btn {
        padding: 2px 4px;
        border: none;
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--color-primary);
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
        white-space: nowrap;
      }

      .ai-link-btn:hover:not(:disabled) {
        background: transparent;
        text-decoration: underline;
      }

      .ai-link-btn.danger {
        color: var(--color-error);
      }

      .ai-password-wrap {
        position: relative;
        display: flex;
        align-items: center;
        min-width: 0;
      }

      .ai-password-wrap input {
        padding-inline-end: 58px;
      }

      .ai-reveal-btn {
        position: absolute;
        inset-inline-end: 4px;
        padding: 3px var(--spacing-sm);
        border: none;
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--color-text-secondary);
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
      }

      .ai-reveal-btn:hover {
        background: var(--color-bg-hover);
        color: var(--color-text-primary);
      }

      .ai-readonly-value {
        padding: 6px 10px;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-secondary);
        color: var(--color-text-secondary);
        font-family: var(--font-family-mono);
        font-size: var(--font-size-sm);
        overflow-wrap: anywhere;
      }

      .ai-card-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
        padding-top: var(--spacing-sm);
        border-top: 1px solid var(--color-border);
      }

      .ai-card-footer-status {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
        min-width: 0;
        flex: 1 1 180px;
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }

      .ai-test-feedback {
        font-weight: var(--font-weight-medium);
        white-space: nowrap;
      }

      .ai-test-feedback.success {
        color: var(--color-success);
      }

      .ai-test-feedback.failed {
        color: var(--color-error);
      }

      .ai-card-footer-actions {
        display: flex;
        align-items: center;
        gap: var(--spacing-sm);
        flex-shrink: 0;
      }

      .ai-prompt-card {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
        padding: var(--spacing-md);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
      }

      .ai-prompt-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      .ai-prompt-counter {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }

      .ai-prompt-card textarea {
        width: 100%;
        box-sizing: border-box;
        font-family: inherit;
        resize: vertical;
        min-height: 96px;
        background: var(--color-bg-primary);
        color: var(--color-text-primary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
      }

      .ai-prompt-actions {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: var(--spacing-sm);
        flex-wrap: wrap;
      }

      @media (forced-colors: active) {
        .ai-status-badge,
        .ai-provider-pill,
        .ai-default-badge {
          border-color: CanvasText;
        }

        .ai-subtab[aria-selected='true'] {
          border-color: Highlight;
          background: Highlight;
          color: HighlightText;
        }

        .ai-provider-card[data-open='true'] {
          outline: 1px solid Highlight;
        }

        .ai-link-btn,
        .ai-reveal-btn {
          border: 1px solid transparent;
        }
      }

      @container (max-width: 460px) {
        .setting-row {
          flex-wrap: wrap;
          gap: 8px;
        }

        .setting-label {
          flex-basis: 100%;
        }

        select,
        input {
          box-sizing: border-box;
          max-width: 100%;
        }

        .path-input-group {
          flex-wrap: wrap;
          min-width: 0;
        }

        .path-input-group input[type='text'] {
          min-width: 0;
        }

        .ai-header-top {
          flex-direction: column;
          align-items: stretch;
        }

        .ai-header-controls {
          width: 100%;
        }

        .ai-header-controls select {
          flex: 1 1 auto;
          min-width: 0;
        }

        .ai-subtabs {
          display: flex;
          width: 100%;
        }

        .ai-subtab {
          flex: 1 1 0;
          text-align: center;
          padding: 6px var(--spacing-sm);
        }

        .ai-group-hint {
          display: none;
        }

        .ai-provider-card-header {
          padding: 10px 12px;
        }

        .ai-card-grid {
          grid-template-columns: minmax(0, 1fr);
        }

        .ai-input-row {
          flex-wrap: wrap;
        }

        .ai-card-footer {
          flex-direction: column;
          align-items: stretch;
        }

        .ai-card-footer-actions {
          justify-content: flex-end;
        }

        .ai-prompt-actions {
          justify-content: stretch;
        }

        .ai-prompt-actions button {
          flex: 1 1 auto;
        }
      }
    `,
  ]

  @state() private activeSection: SettingsSection = 'appearance'
  @state() private language: Locale = 'en'
  @state() private theme: Theme = 'dark'
  @state() private resetting = false
  @state() private fontSize: FontSize = 'medium'
  @state() private density: Density = 'comfortable'
  @state() private historyLayout: HistoryLayout = 'stacked'
  @state() private graphColorScheme: GraphColorScheme = 'default'
  @state() private graphColorSchemeAuto = true
  @state() private systemHighContrast = false
  @state() private defaultBranchName = 'main'
  @state() private defaultClonePath = ''
  @state() private showAvatars = false
  @state() private showCommitSize = true
  @state() private showHashColumn = false
  @state() private showAuthorColumn = false
  @state() private showDateColumn = false
  @state() private showMinimap = true
  @state() private wordWrap = true
  @state() private diffIgnoreWhitespace: DiffWhitespaceMode = 'none'
  @state() private diffContextLines = 3
  @state() private confirmBeforeDiscard = true
  @state() private openLastRepository = true
  @state() private offlineMode = false
  @state() private confirmNetworkOps = false
  @state() private remoteAllowlist: string[] = []
  @state() private checkoutDirtyMode: CheckoutDirtyMode = 'ask'
  @state() private alwaysSignOff = false
  @state() private commitSubjectLimit = 72
  @state() private staleBranchDays = 90
  @state() private recentBranchCount = DEFAULT_RECENT_BRANCH_COUNT
  @state() private pushGuardrail: PushGuardrailMode = 'warn'
  @state() private pushGuardrailScope: PushGuardrailScope = 'agent'
  @state() private agentBranchPattern = 'agent/*'
  @state() private networkOperationTimeout = 300
  @state() private terminalShell: TerminalShell = 'powershell'

  // Network & sync settings
  @state() private autoFetchInterval = 0
  @state() private fetchOnFocus = false

  // System tray settings
  @state() private minimizeToTray = false
  @state() private showNativeNotifications = true

  // AI settings
  @state() private aiProviders: AiProviderInfo[] = []
  @state() private activeProvider: AiProviderType | null = null
  @state() private aiError: string | null = null
  @state() private testingProvider: AiProviderType | null = null
  @state() private providerTestStatus: Record<string, 'untested' | 'success' | 'failed'> = {}
  @state() private apiKeyInputs: Record<string, string> = {}
  @state() private modelInputs: Record<string, string> = {}
  @state() private copilotExecutableInput = ''
  @state() private commitPromptInput = ''
  @state() private defaultCommitPrompt = ''
  @state() private commitPromptIsCustom = false
  @state() private probingAiProviders = false
  @state() private aiSubTab: AiSubTab = 'providers'
  @state() private expandedProviderId: AiProviderType | null = null
  @state() private revealedApiKeys: Record<string, boolean> = {}
  @state() private customModelModes: Record<string, boolean> = {}
  private aiProvidersProbedOnce = false
  private activeProviderLoaded = false
  private commitPromptLoaded = false
  private aiAccordionInitialized = false

  // MCP settings
  @state() private mcpStatus: McpStatus = {
    running: false,
    port: 3001,
    url: null,
    lastError: null,
  }
  @state() private mcpPort = 3001
  @state() private mcpEnabled = false
  @state() private mcpToggling = false
  @state() private mcpError: string | null = null
  /** Bearer token required by every MCP request. Treated as a secret: masked unless revealed. */
  @state() private mcpToken = ''
  @state() private mcpTokenRevealed = false
  @state() private mcpRegenerating = false
  /**
   * Origins the backend enforces on the MCP request path. Carried through every
   * save so persisting the port or the enabled flag cannot wipe the list.
   */
  @state() private mcpAllowedOrigins: string[] = []

  @property({ type: String }) focusSection: SettingsSection | null = null

  // External tools settings
  @state() private availableEditors: EditorInfo[] = []
  @state() private editorSelectValue = ''
  @state() private editorCustomCmd = ''
  @state() private loadingEditor = false
  @state() private mergeToolName: string | null = null
  @state() private mergeToolCmd: string | null = null
  @state() private availableMergeTools: MergeToolInfo[] = []
  @state() private diffToolName: string | null = null
  @state() private diffToolCmd: string | null = null
  @state() private availableDiffTools: AvailableDiffTool[] = []
  @state() private loadingTools = false

  // Monotonic write tokens. Only the newest write for a tool owns its controls,
  // so a slow failure can no longer roll the UI back over a newer save that
  // already landed.
  private editorWriteToken = 0
  private mergeToolWriteToken = 0
  private diffToolWriteToken = 0
  private pendingEditorFocus = false

  /** Same guard for the provider listing, which the security settings can now
   * re-request while an earlier request is still in flight. */
  private aiProvidersLoadToken = 0

  // Search index storage state
  @state() private searchIndexStorage: SearchIndexStorageInfo | null = null
  @state() private loadingSearchIndexStorage = false
  @state() private clearingSearchIndex = false

  private settingsUnsubscribe: (() => void) | null = null

  connectedCallback(): void {
    super.connectedCallback()
    if (this.focusSection) {
      this.activeSection = this.focusSection
      this.pendingEditorFocus = this.focusSection === 'external-tools'
    }
    this.loadSettings()
    // The graph colour scheme can change underneath an open dialog when the OS
    // high-contrast setting flips, so mirror it from the store.
    this.settingsUnsubscribe = settingsStore.subscribe(state => {
      this.graphColorScheme = state.graphColorScheme
      this.graphColorSchemeAuto = state.graphColorSchemeAuto
      this.systemHighContrast = state.systemHighContrast
      this.showHashColumn = state.showHashColumn
      this.showAuthorColumn = state.showAuthorColumn
      this.showDateColumn = state.showDateColumn
      this.showMinimap = state.showMinimap
      this.recentBranchCount = clampRecentBranchCount(state.recentBranchCount)
    })
    void this.loadAiProviders({ probe: false })
    this.loadExternalToolsConfig()
    this.loadMcpStatus()
    void this.loadSearchIndexStorage()
  }

  disconnectedCallback(): void {
    super.disconnectedCallback()
    this.settingsUnsubscribe?.()
    this.settingsUnsubscribe = null
  }

  protected willUpdate(changedProperties: PropertyValues): void {
    if (changedProperties.has('focusSection')) {
      this.pendingEditorFocus = this.focusSection === 'external-tools'
      if (this.focusSection) {
        this.activeSection = this.focusSection
      }
    }
  }

  protected updated(changedProperties: PropertyValues): void {
    if (changedProperties.has('activeSection')) {
      this.renderRoot.querySelector('.settings-content')?.scrollTo(0, 0)
      this.renderRoot.querySelector(`#${this.activeSection}-tab`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    // A <select>'s `.value` binding commits before the <option>s rendered inside
    // it in the same Lit update, so a value whose option only appears in that
    // update is dropped and the select falls back to "None". Re-apply both tool
    // selects once their options exist.
    this.syncSelectValue('#external-editor-select', this.editorSelectValue)
    this.syncSelectValue('#merge-tool-select', this.mergeToolName)
    this.syncSelectValue('#diff-tool-select', this.diffToolName)
    // Same hazard: the graph scheme select and its options render in one
    // update, and the automatic high-contrast scheme is a value that is only
    // ever set before the options exist.
    this.syncSelectValue('#graph-scheme-select', this.graphColorScheme)
    this.syncSelectValue('#diff-whitespace-select', this.diffIgnoreWhitespace)
    this.syncSelectValue('#terminal-shell-select', this.terminalShell)
    // Same hazard again: the language select and its options render in the same
    // update, so a non-default locale would fall back to the first option.
    this.syncSelectValue('#language-select', this.language)
    this.syncSelectValue('#history-layout-select', this.historyLayout)
    this.syncSelectValue('#ai-provider-select', this.activeProvider)
    const copilotProvider = this.aiProviders.find(p => p.providerType === 'github_copilot')
    this.syncSelectValue('#copilot-model-select', copilotProvider?.selectedModel ?? null)
    this.syncSelectValue('#copilot-effort-select', copilotProvider?.selectedReasoningEffort ?? null)
    this.syncSelectValue('#copilot-context-select', copilotProvider?.selectedContextTier ?? null)
    for (const provider of this.aiProviders) {
      if (provider.providerType !== 'github_copilot') {
        this.syncSelectValue(`#ai-model-select-${provider.providerType}`, provider.selectedModel ?? null)
      }
      if (provider.requiresApiKey) {
        this.syncSelectValue(`#ai-effort-select-${provider.providerType}`, provider.selectedReasoningEffort ?? null)
      }
      if (provider.providerType === 'zai') {
        this.syncSelectValue('#zai-billing-mode-select', provider.billingMode ?? 'standard')
      }
    }

    if (this.pendingEditorFocus && !this.loadingEditor) {
      this.renderRoot.querySelector<HTMLSelectElement>('#external-editor-select:enabled')?.focus()
      this.pendingEditorFocus = false
    }
  }

  private syncSelectValue(selector: string, value: string | null): void {
    const select = this.shadowRoot?.querySelector<HTMLSelectElement>(selector)
    if (select && select.value !== (value ?? '')) {
      select.value = value ?? ''
    }
  }

  private async loadAiProviders(options?: { probe?: boolean }): Promise<void> {
    const probe = options?.probe ?? false
    const token = ++this.aiProvidersLoadToken
    this.probingAiProviders = probe

    try {
      const shouldFetchActive = !probe || !this.activeProviderLoaded
      const shouldFetchCommitPrompt = !this.commitPromptLoaded
      const [providersResult, activeResult, commitPromptResult] = await Promise.all([
        aiService.getAiProviders({ probe }),
        shouldFetchActive ? aiService.getActiveAiProvider() : Promise.resolve(null),
        shouldFetchCommitPrompt ? aiService.getAiCommitPrompt() : Promise.resolve(null),
      ])

      // A later load was started while this one was in flight — a second security
      // change, or the Refresh button — so that one's answer is the current one
      // and this reply is stale. Dropping it also covers a dialog that closed
      // mid-flight: a detached element must not keep rewriting its own state.
      if (token !== this.aiProvidersLoadToken || !this.isConnected) return

      if (providersResult.success && providersResult.data) {
        this.aiProviders = providersResult.data
        const nextModelInputs = { ...this.modelInputs }
        for (const p of providersResult.data) {
          if (nextModelInputs[p.providerType] === undefined) {
            nextModelInputs[p.providerType] = p.selectedModel ?? ''
          }
        }
        this.modelInputs = nextModelInputs
        const keyError = providersResult.data.find(p => p.keyError)?.keyError
        if (keyError) this.aiError = keyError
        const copilot = providersResult.data.find(p => p.providerType === 'github_copilot')
        if (copilot && this.copilotExecutableInput === '') {
          this.copilotExecutableInput = copilot.executablePath || ''
        }
      }

      if (activeResult?.success && activeResult.data !== undefined) {
        this.activeProvider = activeResult.data
        this.activeProviderLoaded = true
      }

      if (!this.aiAccordionInitialized && this.expandedProviderId === null && this.aiProviders.length > 0) {
        this.expandedProviderId = this.activeProvider ?? this.aiProviders[0]?.providerType ?? null
        this.aiAccordionInitialized = true
      }

      if (commitPromptResult?.success && commitPromptResult.data) {
        this.commitPromptInput = commitPromptResult.data.prompt
        this.defaultCommitPrompt = commitPromptResult.data.defaultPrompt
        this.commitPromptIsCustom = commitPromptResult.data.isCustom
        this.commitPromptLoaded = true
      }
    } finally {
      if (probe && token === this.aiProvidersLoadToken) {
        this.probingAiProviders = false
      }
    }
  }

  /**
   * Re-ask the backend for the provider verdicts after a security setting
   * changed.
   *
   * `AiProviderInfo.probed` is the BACKEND's answer, and it is fetched once on
   * open. Without this, turning offline mode off left every cloud provider
   * reading "(Not checked)" until the dialog was reopened or the Local
   * Providers Refresh button was found — the flow dead-ended one row below the
   * switch the user had just used.
   *
   * The security push is awaited FIRST. The backend learns about offline mode
   * and the allowlist from the `update-security-settings` event app-shell emits
   * from its store subscription, which is a separate IPC message with no
   * ordering guarantee against this one; without the push, the refresh could be
   * answered under the policy the user just changed away from and come back
   * with the same stale `probed`. The push is idempotent — the Rust side
   * returns early when the settings it holds already match — and it never
   * throws.
   */
  private async refreshProvidersForSecurityChange(): Promise<void> {
    await emitSecuritySettings({
      offlineMode: this.offlineMode,
      remoteAllowlist: this.remoteAllowlist,
    })
    await this.loadAiProviders({ probe: true })
  }

  private async handleProviderSelect(providerType: AiProviderType): Promise<void> {
    this.aiError = null
    const result = await aiService.setAiProvider(providerType)
    if (result.success) {
      this.activeProvider = providerType
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
      if (providerType === 'github_copilot') {
        const copilot = this.aiProviders.find(p => p.providerType === 'github_copilot')
        const blocked =
          copilot &&
          providerNetworkBlockReason(copilot.endpoint, {
            offlineMode: this.offlineMode,
            remoteAllowlist: this.remoteAllowlist,
          }) !== null
        if (copilot && !copilot.probed && !blocked) {
          void this.loadAiProviders({ probe: true })
        }
      }
    } else {
      this.aiError = result.error?.message ?? msg('Failed to set provider')
    }
  }

  private async handleApiKeyChange(providerType: AiProviderType, apiKey: string): Promise<void> {
    this.apiKeyInputs = { ...this.apiKeyInputs, [providerType]: apiKey }
  }

  private async handleSaveApiKey(providerType: AiProviderType): Promise<void> {
    this.aiError = null
    const apiKey = this.apiKeyInputs[providerType] || ''
    const result = await aiService.setAiApiKey(providerType, apiKey || null)
    if (result.success) {
      this.revealedApiKeys = { ...this.revealedApiKeys, [providerType]: false }
      await this.loadAiProviders({ probe: false })
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
    } else {
      this.aiError = result.error?.message ?? msg('Failed to save API key')
    }
  }

  private async handleRemoveApiKey(providerType: AiProviderType): Promise<void> {
    this.aiError = null
    const result = await aiService.setAiApiKey(providerType, null)
    if (result.success) {
      this.apiKeyInputs = { ...this.apiKeyInputs, [providerType]: '' }
      this.revealedApiKeys = { ...this.revealedApiKeys, [providerType]: false }
      this.providerTestStatus = { ...this.providerTestStatus, [providerType]: 'untested' }
      await this.loadAiProviders({ probe: false })
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
    } else {
      this.aiError = result.error?.message ?? msg('Failed to remove API key')
    }
  }

  private async handleBillingModeChange(providerType: AiProviderType, billingMode: ZaiBillingMode): Promise<void> {
    this.aiError = null
    const result = await aiService.setAiBillingMode(providerType, billingMode)
    if (result.success) {
      this.apiKeyInputs = { ...this.apiKeyInputs, [providerType]: '' }
      this.revealedApiKeys = { ...this.revealedApiKeys, [providerType]: false }
      this.providerTestStatus = { ...this.providerTestStatus, [providerType]: 'untested' }
      await this.loadAiProviders({ probe: false })
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
    } else {
      this.aiError = result.error?.message ?? msg('Failed to update billing mode')
    }
  }

  private async handleSaveCopilotExecutablePath(): Promise<void> {
    this.aiError = null
    const result = await aiService.setAiExecutablePath('github_copilot', this.copilotExecutableInput.trim() || null)
    if (result.success) {
      await this.loadAiProviders({ probe: false })
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
    } else {
      this.aiError = result.error?.message ?? msg('Failed to save executable path')
    }
  }

  private async handleSaveCommitPrompt(): Promise<void> {
    this.aiError = null
    const trimmed = this.commitPromptInput.trim()
    const isDefault = !trimmed || trimmed === this.defaultCommitPrompt.trim()
    const result = await aiService.setAiCommitPrompt(isDefault ? null : trimmed)
    if (result.success) {
      if (isDefault) {
        this.commitPromptInput = this.defaultCommitPrompt
        this.commitPromptIsCustom = false
      } else {
        this.commitPromptInput = trimmed
        this.commitPromptIsCustom = true
      }
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
    } else {
      this.aiError = result.error?.message ?? msg('Failed to save commit message prompt')
    }
  }

  private async handleResetCommitPrompt(): Promise<void> {
    this.aiError = null
    const result = await aiService.setAiCommitPrompt(null)
    if (result.success) {
      this.commitPromptInput = this.defaultCommitPrompt
      this.commitPromptIsCustom = false
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
    } else {
      this.aiError = result.error?.message ?? msg('Failed to reset commit message prompt')
    }
  }

  private async handleModelChange(providerType: AiProviderType, model: string): Promise<void> {
    this.aiError = null
    const trimmed = model.trim()
    const result = await aiService.setAiModel(providerType, trimmed || null)
    if (result.success) {
      this.modelInputs = { ...this.modelInputs, [providerType]: trimmed }
      if (providerType === 'github_copilot') {
        const copilot = this.aiProviders.find(p => p.providerType === 'github_copilot')
        if (copilot?.probed) {
          const nextEffectiveModel = trimmed || copilot.defaultModel?.trim() || ''
          const nextCapabilities = nextEffectiveModel ? copilot.modelCapabilities?.[nextEffectiveModel] : undefined
          if (nextCapabilities) {
            const currentEffort = copilot.selectedReasoningEffort?.trim() || ''
            if (currentEffort && !nextCapabilities.effortLevels?.some(choice => choice.value === currentEffort)) {
              const effortResult = await aiService.setAiReasoningEffort('github_copilot', null)
              if (!effortResult.success) {
                this.aiError = effortResult.error?.message ?? msg('Failed to clear incompatible reasoning effort')
              }
            }
            const currentContext = copilot.selectedContextTier?.trim() || ''
            if (currentContext && !nextCapabilities.contextTiers?.some(choice => choice.value === currentContext)) {
              const contextResult = await aiService.setAiContextTier('github_copilot', null)
              if (!contextResult.success) {
                this.aiError = contextResult.error?.message ?? msg('Failed to clear incompatible context window')
              }
            }
          }
        }
      }
      await this.loadAiProviders({ probe: false })
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
    } else {
      this.aiError = result.error?.message ?? msg('Failed to set model')
    }
  }

  private async handleReasoningEffortChange(providerType: AiProviderType, effort: string): Promise<void> {
    this.aiError = null
    const trimmed = effort.trim()
    const value = (trimmed || null) as AiReasoningEffort | null
    const result = await aiService.setAiReasoningEffort(providerType, value)
    if (result.success) {
      await this.loadAiProviders({ probe: false })
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
    } else {
      this.aiError = result.error?.message ?? msg('Failed to set reasoning effort')
    }
  }

  private async handleContextTierChange(providerType: AiProviderType, contextTier: string): Promise<void> {
    this.aiError = null
    const trimmed = contextTier.trim()
    const result = await aiService.setAiContextTier(providerType, trimmed || null)
    if (result.success) {
      await this.loadAiProviders({ probe: false })
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
    } else {
      this.aiError = result.error?.message ?? msg('Failed to set context window')
    }
  }

  private async handleTestProvider(providerType: AiProviderType): Promise<void> {
    this.testingProvider = providerType
    this.aiError = null

    const result = await aiService.testAiProvider(providerType)
    this.testingProvider = null
    await this.loadAiProviders({ probe: false })

    if (result.success && result.data) {
      this.providerTestStatus = { ...this.providerTestStatus, [providerType]: 'success' }
    } else {
      this.providerTestStatus = { ...this.providerTestStatus, [providerType]: 'failed' }
      const displayName = aiService.getProviderDisplayName(providerType)
      // A security-gate refusal names the setting that refused and how to undo
      // it. Overwriting that with "check your API key" sent the user to fix a
      // key that was never the problem.
      if (gitService.isNetworkGateRefusal(result.error)) {
        this.aiError = result.error?.message ?? msg('Blocked by security settings')
      } else if (providerType === 'github_copilot') {
        const cliStatus = this.aiProviders.find(p => p.providerType === providerType)?.cliStatus
        if (cliStatus?.state === 'not_installed') {
          this.aiError = msg(str`${displayName} is not installed. Install the CLI and try again.`)
        } else if (cliStatus?.state === 'needs_auth') {
          this.aiError = msg(str`${displayName} requires authentication. Run copilot login in a terminal.`)
        } else if (cliStatus?.state === 'error' && cliStatus.message) {
          this.aiError = msg(str`${displayName} failed: ${cliStatus.message}`)
        } else if (!result.success && result.error?.message) {
          this.aiError = result.error.message
        } else {
          this.aiError = msg(str`${displayName} is not available. Install the CLI or run copilot login.`)
        }
      } else if (!result.success && result.error?.message) {
        this.aiError = result.error.message
      } else {
        this.aiError = msg(str`${displayName} is not available. Check your API key and try again.`)
      }
    }
  }

  private loadSettings(): void {
    const settings = settingsStore.getState()
    this.language = settings.language
    this.theme = settings.theme
    this.fontSize = settings.fontSize
    this.density = settings.density
    this.historyLayout = settings.historyLayout
    this.graphColorScheme = settings.graphColorScheme
    this.graphColorSchemeAuto = settings.graphColorSchemeAuto
    this.systemHighContrast = settings.systemHighContrast
    this.defaultBranchName = settings.defaultBranchName
    this.defaultClonePath = settings.defaultClonePath
    this.showAvatars = settings.showAvatars
    this.showCommitSize = settings.showCommitSize
    this.showHashColumn = settings.showHashColumn
    this.showAuthorColumn = settings.showAuthorColumn
    this.showDateColumn = settings.showDateColumn
    this.showMinimap = settings.showMinimap
    this.wordWrap = settings.wordWrap
    this.diffIgnoreWhitespace = settings.diffIgnoreWhitespace
    this.diffContextLines = settings.diffContextLines
    this.confirmBeforeDiscard = settings.confirmBeforeDiscard
    this.openLastRepository = settings.openLastRepository
    this.offlineMode = settings.offlineMode
    this.confirmNetworkOps = settings.confirmNetworkOps
    this.remoteAllowlist = settings.remoteAllowlist
    this.checkoutDirtyMode = settings.checkoutDirtyMode
    this.alwaysSignOff = settings.alwaysSignOff
    this.commitSubjectLimit = clampCommitSubjectLimit(settings.commitSubjectLimit)
    this.staleBranchDays = settings.staleBranchDays
    this.recentBranchCount = clampRecentBranchCount(settings.recentBranchCount)
    this.pushGuardrail = settings.pushGuardrail
    this.pushGuardrailScope = settings.pushGuardrailScope
    this.agentBranchPattern = settings.agentBranchPattern
    this.networkOperationTimeout = settings.networkOperationTimeout
    this.terminalShell = settings.terminalShell
    this.autoFetchInterval = settings.autoFetchInterval
    this.fetchOnFocus = settings.fetchOnFocus
    this.minimizeToTray = settings.minimizeToTray
    this.showNativeNotifications = settings.showNativeNotifications
  }

  /**
   * Switching the language reloads the active locale's templates. Every
   * migrated component re-renders itself off lit-localize's status event, so
   * nothing needs a restart — but the load can fail, and a picker that silently
   * keeps showing a language the app never switched to would be a lie.
   */
  private async handleLanguageChange(e: Event): Promise<void> {
    const select = e.target as HTMLSelectElement
    const requested = resolveLocale(select.value)
    const applied = await settingsStore.getState().setLanguage(requested)
    this.language = applied
    if (applied !== requested) {
      select.value = applied
      showToast(msg('Could not load that language. Keeping the current one.'), 'error')
      return
    }
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleThemeChange(e: Event): void {
    const select = e.target as HTMLSelectElement
    this.theme = select.value as Theme
    settingsStore.getState().setTheme(this.theme)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleFontSizeChange(e: Event): void {
    const select = e.target as HTMLSelectElement
    this.fontSize = select.value as FontSize
    settingsStore.getState().setFontSize(this.fontSize)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleDensityChange(e: Event): void {
    const select = e.target as HTMLSelectElement
    this.density = select.value as Density
    settingsStore.getState().setDensity(this.density)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleHistoryLayoutChange(e: Event): void {
    this.historyLayout = (e.target as HTMLSelectElement).value as HistoryLayout
    settingsStore.getState().setHistoryLayout(this.historyLayout)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleGraphColorSchemeChange(e: Event): void {
    const select = e.target as HTMLSelectElement
    this.graphColorScheme = select.value as GraphColorScheme
    // Picking a scheme by hand pins it — the OS high-contrast watcher stops
    // overriding it from here on.
    settingsStore.getState().setGraphColorScheme(this.graphColorScheme)
    this.graphColorSchemeAuto = settingsStore.getState().graphColorSchemeAuto
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleBranchNameChange(e: Event): void {
    const input = e.target as HTMLInputElement
    this.defaultBranchName = input.value
    settingsStore.getState().setDefaultBranchName(this.defaultBranchName)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleDefaultClonePathChange(e: Event): void {
    const input = e.target as HTMLInputElement
    this.defaultClonePath = input.value
    settingsStore.getState().setDefaultClonePath(this.defaultClonePath)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private async handleBrowseDefaultClonePath(): Promise<void> {
    const path = await openCloneDestinationDialog(this.defaultClonePath || undefined)
    if (path) {
      this.defaultClonePath = path
      settingsStore.getState().setDefaultClonePath(path)
      window.dispatchEvent(new CustomEvent('settings-changed'))
    }
  }

  private getDisplayedEditors(): EditorInfo[] {
    const available = this.availableEditors.filter(editor => editor.available)
    return available.length > 0 ? available : this.availableEditors
  }

  private async loadExternalToolsConfig(): Promise<void> {
    const repo = repositoryStore.getState().getActiveRepository()

    this.loadingEditor = true
    if (repo) {
      this.loadingTools = true
    }

    const editorPromise = (async () => {
      try {
        const [editorConfig, editorsResult] = await Promise.all([gitService.getEditorConfig(repo?.repository.path ?? '', true), gitService.getAvailableEditors()])
        if (!this.isConnected) return

        if (editorsResult.success && Array.isArray(editorsResult.data)) {
          this.availableEditors = editorsResult.data
        }
        if (editorConfig.success && editorConfig.data) {
          const configuredEditor = editorConfig.data.editor?.trim() ?? ''
          if (!configuredEditor) {
            this.editorSelectValue = ''
            this.editorCustomCmd = ''
          } else {
            const matchesDisplayed = this.getDisplayedEditors().some(editor => editor.command === configuredEditor)
            if (matchesDisplayed) {
              this.editorSelectValue = configuredEditor
              this.editorCustomCmd = ''
            } else {
              this.editorSelectValue = '__custom__'
              this.editorCustomCmd = configuredEditor
            }
          }
        }
      } catch (err) {
        console.error('Failed to load editor config:', err)
        showToast(`Failed to load editor config: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error')
      } finally {
        this.loadingEditor = false
      }
    })()

    if (!repo) {
      await editorPromise
      return
    }

    try {
      const path = repo.repository.path
      const [, mergeConfig, diffConfig, mergeTools, diffTools] = await Promise.all([editorPromise, gitService.getMergeToolConfig(path), gitService.getDiffToolConfig(path), gitService.getAvailableMergeTools(), gitService.listDiffTools(path)])
      if (!this.isConnected) return

      if (mergeConfig.success && mergeConfig.data) {
        this.mergeToolName = mergeConfig.data.toolName
        this.mergeToolCmd = mergeConfig.data.toolCmd
      }
      if (diffConfig.success && diffConfig.data) {
        this.diffToolName = diffConfig.data.tool
        this.diffToolCmd = diffConfig.data.cmd
      }
      if (mergeTools.success && mergeTools.data) {
        this.availableMergeTools = mergeTools.data
      }
      if (diffTools.success && diffTools.data) {
        this.availableDiffTools = diffTools.data
      }
    } catch (err) {
      console.error('Failed to load external tools config:', err)
      showToast(`Failed to load external tools config: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error')
    } finally {
      this.loadingTools = false
    }
  }

  private async handleEditorSelectChange(e: Event): Promise<void> {
    const select = e.target as HTMLSelectElement
    const value = select.value
    if (!value) return

    const token = ++this.editorWriteToken

    if (value === '__custom__') {
      const hasPreviousCustomCmd = this.editorSelectValue === '__custom__' && this.editorCustomCmd.trim() !== ''
      this.editorSelectValue = '__custom__'
      if (!hasPreviousCustomCmd) {
        this.editorCustomCmd = ''
      }
      await this.updateComplete
      this.shadowRoot?.querySelector<HTMLInputElement>('#external-editor-custom-input')?.focus()
      return
    }

    const previousSelectValue = this.editorSelectValue
    const previousCustomCmd = this.editorCustomCmd
    this.editorSelectValue = value
    this.editorCustomCmd = ''

    const repo = repositoryStore.getState().getActiveRepository()
    const result = await gitService.setEditorConfig(repo?.repository.path ?? '', value, true)

    if (token !== this.editorWriteToken) return

    if (!result.success || !result.data?.success) {
      this.editorSelectValue = previousSelectValue
      this.editorCustomCmd = previousCustomCmd
      select.value = previousSelectValue
      showToast(`Failed to save editor: ${result.data?.message ?? result.error?.message ?? 'Unknown error'}`, 'error')
      return
    }

    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private async handleEditorCustomCmdChange(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement
    const trimmed = input.value.trim()
    if (!trimmed) {
      input.value = this.editorCustomCmd
      return
    }

    const token = ++this.editorWriteToken
    const previousCmd = this.editorCustomCmd
    this.editorCustomCmd = trimmed
    input.value = trimmed

    const repo = repositoryStore.getState().getActiveRepository()
    const result = await gitService.setEditorConfig(repo?.repository.path ?? '', trimmed, true)

    if (token !== this.editorWriteToken) return

    if (!result.success || !result.data?.success) {
      this.editorCustomCmd = previousCmd
      input.value = previousCmd
      showToast(`Failed to save editor command: ${result.data?.message ?? result.error?.message ?? 'Unknown error'}`, 'error')
      return
    }

    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private async handleMergeToolChange(e: Event): Promise<void> {
    const select = e.target as HTMLSelectElement
    const value = select.value
    const token = ++this.mergeToolWriteToken
    const repo = repositoryStore.getState().getActiveRepository()
    if (!repo) return

    if (value === '') {
      // "None" must actually clear merge.tool in the repo config. Clearing only
      // local state leaves git (and launch_merge_tool) on the old tool, and the
      // next loadExternalToolsConfig() reads it back, undoing the user's choice.
      const result = await gitService.unsetGitConfig(repo.repository.path, 'merge.tool')
      if (!result.success) {
        // A newer change already owns the control and reports its own outcome,
        // so this stale failure must not roll it back.
        if (token !== this.mergeToolWriteToken) return
        // Keep the select showing the tool that is still configured.
        select.value = this.mergeToolName ?? ''
        showToast(result.error?.message ?? msg('Failed to clear merge tool'), 'error')
        return
      }
      // A newer change already owns the control and reports its own outcome,
      // so this stale response must not overwrite it.
      if (token !== this.mergeToolWriteToken) return
      // The unset only touches this repository's config, but the dialog shows —
      // and launch_merge_tool uses — the effective value. A merge.tool inherited
      // from the global/system config survives, so re-read before claiming it is
      // gone; otherwise the UI says "None" while git still launches the tool.
      const remaining = await gitService.getMergeToolConfig(repo.repository.path)
      if (token !== this.mergeToolWriteToken) return
      if (remaining.success && remaining.data?.toolName) {
        this.mergeToolName = remaining.data.toolName
        this.mergeToolCmd = remaining.data.toolCmd
        select.value = remaining.data.toolName
        showToast(`merge.tool is still set to "${remaining.data.toolName}" outside this repository ` + `(global or system git config); clear it there to use no merge tool.`, 'error')
        return
      }
      this.mergeToolName = null
      this.mergeToolCmd = null
      window.dispatchEvent(new CustomEvent('settings-changed'))
      return
    }

    if (value === '__custom__') {
      this.mergeToolName = '__custom__'
      this.mergeToolCmd = ''
      return
    }

    const previousName = this.mergeToolName
    const previousCmd = this.mergeToolCmd
    this.mergeToolName = value
    this.mergeToolCmd = null
    const result = await gitService.setMergeToolConfig(repo.repository.path, value)
    if (!result.success) {
      // A newer change already owns the control and reports its own outcome,
      // so this stale failure must not roll it back.
      if (token !== this.mergeToolWriteToken) return
      // The write never landed, so put the control back on what git still holds
      // instead of letting the choice silently snap back on the next open.
      this.mergeToolName = previousName
      this.mergeToolCmd = previousCmd
      select.value = previousName ?? ''
      showToast(`Failed to save merge tool: ${result.error?.message ?? 'Unknown error'}`, 'error')
      return
    }
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private async handleMergeToolCmdChange(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement
    const token = ++this.mergeToolWriteToken
    const previousCmd = this.mergeToolCmd
    this.mergeToolCmd = input.value
    const repo = repositoryStore.getState().getActiveRepository()
    if (!repo || !this.mergeToolCmd) return

    const result = await gitService.setMergeToolConfig(repo.repository.path, 'custom', this.mergeToolCmd)
    if (!result.success) {
      // A newer change already owns the control and reports its own outcome,
      // so this stale failure must not roll it back.
      if (token !== this.mergeToolWriteToken) return
      // Keep mergeToolName on '__custom__' so the command row stays on screen
      // and the user can retry rather than hitting a dead end.
      this.mergeToolCmd = previousCmd
      input.value = previousCmd ?? ''
      showToast(`Failed to save merge tool command: ${result.error?.message ?? 'Unknown error'}`, 'error')
      return
    }
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private async handleDiffToolChange(e: Event): Promise<void> {
    const select = e.target as HTMLSelectElement
    const value = select.value
    const token = ++this.diffToolWriteToken
    const repo = repositoryStore.getState().getActiveRepository()
    if (!repo) return

    if (value === '') {
      // "None" must actually clear diff.tool in the repo config, otherwise git
      // (and launch_diff_tool) keeps using the old tool and reopening Settings
      // reloads it, silently reverting the user's choice.
      const result = await gitService.unsetGitConfig(repo.repository.path, 'diff.tool')
      if (!result.success) {
        // A newer change already owns the control and reports its own outcome,
        // so this stale failure must not roll it back.
        if (token !== this.diffToolWriteToken) return
        // Keep the select showing the tool that is still configured.
        select.value = this.diffToolName ?? ''
        showToast(result.error?.message ?? msg('Failed to clear diff tool'), 'error')
        return
      }
      // A newer change already owns the control and reports its own outcome,
      // so this stale response must not overwrite it.
      if (token !== this.diffToolWriteToken) return
      // As above: the unset is repository-local while the dialog and
      // launch_diff_tool read the effective value, so a diff.tool inherited from
      // a wider scope survives and must be reported rather than shown as "None".
      const remaining = await gitService.getDiffToolConfig(repo.repository.path)
      if (token !== this.diffToolWriteToken) return
      if (remaining.success && remaining.data?.tool) {
        this.diffToolName = remaining.data.tool
        this.diffToolCmd = remaining.data.cmd
        select.value = remaining.data.tool
        showToast(`diff.tool is still set to "${remaining.data.tool}" outside this repository ` + `(global or system git config); clear it there to use no diff tool.`, 'error')
        return
      }
      this.diffToolName = null
      this.diffToolCmd = null
      window.dispatchEvent(new CustomEvent('settings-changed'))
      return
    }

    if (value === '__custom__') {
      this.diffToolName = '__custom__'
      this.diffToolCmd = ''
      return
    }

    const previousName = this.diffToolName
    const previousCmd = this.diffToolCmd
    this.diffToolName = value
    this.diffToolCmd = null
    const result = await gitService.setDiffTool(repo.repository.path, value)
    if (!result.success) {
      // A newer change already owns the control and reports its own outcome,
      // so this stale failure must not roll it back.
      if (token !== this.diffToolWriteToken) return
      // The write never landed, so put the control back on what git still holds
      // instead of letting the choice silently snap back on the next open.
      this.diffToolName = previousName
      this.diffToolCmd = previousCmd
      select.value = previousName ?? ''
      showToast(`Failed to save diff tool: ${result.error?.message ?? 'Unknown error'}`, 'error')
      return
    }
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private async handleDiffToolCmdChange(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement
    const token = ++this.diffToolWriteToken
    const previousCmd = this.diffToolCmd
    this.diffToolCmd = input.value
    const repo = repositoryStore.getState().getActiveRepository()
    if (!repo || !this.diffToolCmd) return

    const result = await gitService.setDiffTool(repo.repository.path, 'custom', this.diffToolCmd)
    if (!result.success) {
      // A newer change already owns the control and reports its own outcome,
      // so this stale failure must not roll it back.
      if (token !== this.diffToolWriteToken) return
      // Keep diffToolName on '__custom__' so the command row stays on screen
      // and the user can retry rather than hitting a dead end.
      this.diffToolCmd = previousCmd
      input.value = previousCmd ?? ''
      showToast(`Failed to save diff tool command: ${result.error?.message ?? 'Unknown error'}`, 'error')
      return
    }
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handlePushGuardrailChange(e: Event): void {
    this.pushGuardrail = (e.target as HTMLSelectElement).value as PushGuardrailMode
    settingsStore.getState().setPushGuardrail(this.pushGuardrail)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handlePushGuardrailScopeChange(e: Event): void {
    this.pushGuardrailScope = (e.target as HTMLSelectElement).value as PushGuardrailScope
    settingsStore.getState().setPushGuardrailScope(this.pushGuardrailScope)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleAgentBranchPatternChange(e: Event): void {
    // An emptied field falls back to the default rather than matching nothing,
    // which would silently turn the agent-only guardrail off.
    const value = (e.target as HTMLInputElement).value.trim() || 'agent/*'
    this.agentBranchPattern = value
    settingsStore.getState().setAgentBranchPattern(value)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleStaleBranchDaysChange(e: Event): void {
    const input = e.target as HTMLInputElement
    const value = Math.max(0, parseInt(input.value, 10) || 0)
    this.staleBranchDays = value
    settingsStore.getState().setStaleBranchDays(value)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleNetworkOperationTimeoutChange(e: Event): void {
    const input = e.target as HTMLInputElement
    const value = Math.max(0, parseInt(input.value, 10) || 0)
    this.networkOperationTimeout = value
    settingsStore.getState().setNetworkOperationTimeout(value)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  /**
   * Diff render options. The diff view's toolbar writes the same two settings
   * and re-reads them from the store, so a change here shows up in an open diff
   * immediately — there is no second copy of either preference.
   */
  private handleDiffIgnoreWhitespaceChange(e: Event): void {
    const select = e.target as HTMLSelectElement
    const mode = select.value as DiffWhitespaceMode
    this.diffIgnoreWhitespace = mode
    settingsStore.getState().setDiffIgnoreWhitespace(mode)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleDiffContextLinesChange(e: Event): void {
    const input = e.target as HTMLInputElement
    const value = clampDiffContextLines(parseInt(input.value, 10))
    // Write the clamped number back so an out-of-range entry does not sit in
    // the field claiming to be in effect.
    input.value = String(value)
    this.diffContextLines = value
    settingsStore.getState().setDiffContextLines(value)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleCommitSubjectLimitChange(e: Event): void {
    const input = e.target as HTMLInputElement
    const value = clampCommitSubjectLimit(parseInt(input.value, 10))
    input.value = String(value)
    this.commitSubjectLimit = value
    settingsStore.getState().setCommitSubjectLimit(value)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleRecentBranchCountChange(e: Event): void {
    const input = e.target as HTMLInputElement
    const value = clampRecentBranchCount(parseInt(input.value, 10))
    input.value = String(value)
    this.recentBranchCount = value
    settingsStore.getState().setRecentBranchCount(value)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleCheckoutDirtyModeChange(e: Event): void {
    const mode = (e.target as HTMLSelectElement).value as CheckoutDirtyMode
    this.checkoutDirtyMode = mode
    settingsStore.getState().setCheckoutDirtyMode(mode)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleTerminalShellChange(e: Event): void {
    const shell = (e.target as HTMLSelectElement).value as TerminalShell
    this.terminalShell = shell
    settingsStore.getState().setTerminalShell(shell)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  private handleAutoFetchIntervalChange(e: Event): void {
    const input = e.target as HTMLInputElement
    const value = Math.max(0, parseInt(input.value, 10) || 0)
    this.autoFetchInterval = value
    settingsStore.getState().setAutoFetchInterval(value)
    window.dispatchEvent(new CustomEvent('settings-changed'))
  }

  /** Comma-separated in the UI, string[] in the store. Empty means "no
   * allowlist" — the gate only filters when the list is non-empty. */
  private handleRemoteAllowlistChange(e: Event): void {
    const input = e.target as HTMLInputElement
    const domains = input.value
      .split(',')
      .map(d => d.trim())
      .filter(d => d.length > 0)
    this.remoteAllowlist = domains
    settingsStore.getState().setRemoteAllowlist(domains)
    window.dispatchEvent(new CustomEvent('settings-changed'))
    // The allowlist decides whether a cloud AI provider may be reached, so the
    // surfaces that cache "is AI available" have to re-ask. They listen for
    // `ai-settings-changed`; nothing listens to `settings-changed` for this.
    window.dispatchEvent(new CustomEvent('ai-settings-changed'))
    // This screen caches the same answer, in `aiProviders[].probed`. Bound to
    // `@change`, not `@input`, so this runs once the field is committed — not
    // once per keystroke.
    void this.refreshProvidersForSecurityChange()
  }

  private handleToggle(setting: string, value: boolean): void {
    const store = settingsStore.getState()

    switch (setting) {
      case 'showAvatars':
        this.showAvatars = value
        store.setShowAvatars(value)
        break
      case 'showCommitSize':
        this.showCommitSize = value
        store.setShowCommitSize(value)
        break
      case 'showHashColumn':
        this.showHashColumn = value
        store.setShowHashColumn(value)
        break
      case 'showAuthorColumn':
        this.showAuthorColumn = value
        store.setShowAuthorColumn(value)
        break
      case 'showDateColumn':
        this.showDateColumn = value
        store.setShowDateColumn(value)
        break
      case 'showMinimap':
        this.showMinimap = value
        store.setShowMinimap(value)
        break
      case 'wordWrap':
        this.wordWrap = value
        store.setWordWrap(value)
        break
      case 'confirmBeforeDiscard':
        this.confirmBeforeDiscard = value
        store.setConfirmBeforeDiscard(value)
        break
      case 'openLastRepository':
        this.openLastRepository = value
        store.setOpenLastRepository(value)
        break
      case 'offlineMode':
        this.offlineMode = value
        store.setOfflineMode(value)
        break
      case 'confirmNetworkOps':
        this.confirmNetworkOps = value
        store.setConfirmNetworkOps(value)
        break
      case 'alwaysSignOff':
        this.alwaysSignOff = value
        store.setAlwaysSignOff(value)
        break
      case 'fetchOnFocus':
        this.fetchOnFocus = value
        store.setFetchOnFocus(value)
        break
      case 'minimizeToTray':
        this.minimizeToTray = value
        store.setMinimizeToTray(value)
        break
      case 'showNativeNotifications':
        this.showNativeNotifications = value
        store.setShowNativeNotifications(value)
        break
    }
    window.dispatchEvent(new CustomEvent('settings-changed'))
    // Offline mode decides whether a cloud AI provider may be reached, so the
    // Generate / Vibe Check / AI-resolve surfaces have to re-ask rather than
    // keep offering a button the gate is now guaranteed to refuse.
    if (setting === 'offlineMode') {
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
      // And this screen's own cached copy of that answer.
      void this.refreshProvidersForSecurityChange()
    }
  }

  // =====================================================
  // MCP Methods
  // =====================================================

  private async loadMcpStatus(): Promise<void> {
    const [statusResult, configResult] = await Promise.all([mcpService.getMcpStatus(), mcpService.getMcpConfig()])

    if (statusResult.success && statusResult.data) {
      this.mcpStatus = statusResult.data
    }
    if (configResult.success && configResult.data) {
      this.mcpPort = configResult.data.port
      this.mcpEnabled = configResult.data.enabled
      this.mcpToken = configResult.data.authToken ?? ''
      this.mcpAllowedOrigins = configResult.data.allowedOrigins ?? []
    }
  }

  private async handleMcpToggle(): Promise<void> {
    this.mcpToggling = true
    this.mcpError = null

    if (this.mcpStatus.running) {
      const result = await mcpService.stopMcpServer()
      if (!result.success) {
        this.mcpError = result.error?.message ?? msg('Failed to stop MCP server')
      }
    } else {
      // Persist the config first so the server comes back on the next launch
      const saved = await mcpService.setMcpConfig({
        enabled: true,
        port: this.mcpPort,
        allowedOrigins: this.mcpAllowedOrigins,
      })
      if (!saved.success) {
        this.mcpError = saved.error?.message ?? msg('Failed to save MCP settings')
        this.mcpToggling = false
        return
      }
      this.mcpEnabled = true
      const result = await mcpService.startMcpServer()
      if (!result.success) {
        this.mcpError = result.error?.message ?? msg('Failed to start MCP server')
      }
    }

    await this.loadMcpStatus()
    this.mcpToggling = false
  }

  /**
   * Turn off the launch-time restart for a server that is enabled but not running.
   * `stopMcpServer` rejects when nothing is running, so persisting `enabled: false`
   * is the only way out of a start that keeps failing on every launch.
   */
  private async handleMcpDisable(): Promise<void> {
    this.mcpToggling = true
    this.mcpError = null

    const result = await mcpService.setMcpConfig({
      enabled: false,
      port: this.mcpPort,
      allowedOrigins: this.mcpAllowedOrigins,
    })
    if (!result.success) {
      this.mcpError = result.error?.message ?? msg('Failed to disable the MCP server')
    }

    await this.loadMcpStatus()
    this.mcpToggling = false
  }

  private async handleMcpPortChange(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement
    this.mcpPort = Math.max(1024, Math.min(65535, parseInt(input.value, 10) || 3001))

    // Persist the port so it survives a restart even while the server is stopped.
    // Keep the saved enabled flag: a server that failed to bind is still enabled,
    // and changing its port must not silently turn off the launch-time restart.
    const result = await mcpService.setMcpConfig({
      enabled: this.mcpEnabled,
      port: this.mcpPort,
      allowedOrigins: this.mcpAllowedOrigins,
    })
    this.mcpError = result.success ? null : (result.error?.message ?? msg('Failed to save MCP port'))
  }

  /**
   * The MCP client configuration block a user pastes into Cursor, VS Code or any
   * other MCP client. The token is masked in the rendered snippet; Copy always
   * puts the real one on the clipboard.
   */
  private mcpClientConfigSnippet(reveal: boolean): string {
    const token = reveal ? this.mcpToken : this.maskedMcpToken()
    return JSON.stringify(
      {
        mcpServers: {
          gitduda: {
            url: `http://127.0.0.1:${this.mcpPort}`,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      },
      null,
      2,
    )
  }

  /** The token as shown while it is hidden — never a partial of the real value */
  private maskedMcpToken(): string {
    return this.mcpToken ? '•'.repeat(this.mcpToken.length) : ''
  }

  private handleMcpTokenReveal(): void {
    this.mcpTokenRevealed = !this.mcpTokenRevealed
  }

  /**
   * Copy a secret to the clipboard, always telling the user what happened.
   * `label` arrives already translated, so it is never case-folded here — a
   * translated noun cannot be lowercased safely in every language.
   */
  private async copyMcpValue(value: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value)
      showToast(msg(str`${label} copied to clipboard`), 'success')
    } catch {
      showToast(msg(str`Failed to copy ${label} to clipboard`), 'error')
    }
  }

  private async handleMcpTokenCopy(): Promise<void> {
    await this.copyMcpValue(this.mcpToken, msg('MCP access token'))
  }

  private async handleMcpSnippetCopy(): Promise<void> {
    await this.copyMcpValue(this.mcpClientConfigSnippet(true), msg('MCP client configuration'))
  }

  /**
   * Replace the access token. Every client still using the old one starts
   * failing immediately, so the confirmation says so before anything changes.
   */
  private async handleMcpRegenerateToken(): Promise<void> {
    if (this.mcpRegenerating) return
    this.mcpRegenerating = true

    try {
      const confirmed = await showConfirm('Regenerate MCP Token', 'Generate a new MCP access token? Every MCP client configured with the current token will stop working until you paste the new token into its configuration.', 'warning')
      if (!confirmed) return

      const result = await mcpService.regenerateMcpToken()
      if (result.success && result.data) {
        this.mcpToken = result.data
        this.mcpError = null
        showToast(msg('MCP access token regenerated — update your MCP clients'), 'success')
      } else {
        this.mcpError = result.error?.message ?? msg('Failed to regenerate the MCP access token')
        showToast(this.mcpError, 'error')
      }
    } finally {
      this.mcpRegenerating = false
    }
  }

  private async loadSearchIndexStorage(): Promise<void> {
    this.loadingSearchIndexStorage = true
    try {
      const repoPath = repositoryStore.getState().getActiveRepository()?.repository.path ?? null
      const result = await searchIndexService.getStorageInfo(repoPath)
      if (result.success && result.data) {
        this.searchIndexStorage = result.data
      }
    } finally {
      this.loadingSearchIndexStorage = false
    }
  }

  private formatSearchIndexSummary(): string {
    const info = this.searchIndexStorage
    if (!info) return ''
    if (info.indexCount === 0 && !info.currentRepoIndexed) {
      return msg('Currently stored: no persisted indexes.')
    }
    const totalSize = formatFileSize(info.totalBytes)
    const countLabel = info.indexCount === 1 ? msg('1 repository') : msg(str`${info.indexCount} repositories`)
    if (info.currentRepoIndexed) {
      const currentSize = formatFileSize(info.currentRepoBytes)
      return msg(str`Currently stored: ${countLabel} (${totalSize} total; current repository: ${currentSize}).`)
    }
    return msg(str`Currently stored: ${countLabel} (${totalSize} total).`)
  }

  private async handleClearCurrentSearchIndex(): Promise<void> {
    const repo = repositoryStore.getState().getActiveRepository()
    if (!repo || this.clearingSearchIndex) return
    // Claimed BEFORE the confirm (same reason as handleReset): showConfirm is
    // an IPC round trip before the native dialog takes focus.
    this.clearingSearchIndex = true
    try {
      const confirmed = await showConfirm(
        msg('Clear Repository Search Index'),
        msg(str`Permanently delete the local FTS5 search index files (.db, -wal, -shm) for "${repo.repository.name}"?\n\nThe index will be rebuilt on demand the next time you search or reopen this repository.`),
        'warning',
      )
      if (!confirmed) return

      const result = await searchIndexService.deleteIndexData(repo.repository.path)
      if (result.success) {
        showToast(result.data ? msg('Repository search index deleted from disk') : msg('No persisted search index found for this repository'), 'success')
      } else {
        showToast(result.error?.message ?? msg('Failed to delete repository search index'), 'error')
      }
      await this.loadSearchIndexStorage()
    } finally {
      this.clearingSearchIndex = false
    }
  }

  private async handleClearAllSearchIndexes(): Promise<void> {
    if (this.clearingSearchIndex) return
    this.clearingSearchIndex = true
    try {
      const confirmed = await showConfirm(
        msg('Clear All Search Indexes'),
        msg('Permanently delete all local FTS5 search index files (.db, -wal, -shm) for every repository?\n\nIndexes will be rebuilt on demand the next time you search or reopen each repository.'),
        'warning',
      )
      if (!confirmed) return

      const result = await searchIndexService.clearAllIndexData()
      if (result.success) {
        const count = result.data ?? 0
        showToast(count > 0 ? (count === 1 ? msg('Deleted 1 persisted search index') : msg(str`Deleted ${count} persisted search indexes`)) : msg('No persisted search indexes found'), 'success')
      } else {
        showToast(result.error?.message ?? msg('Failed to clear persisted search indexes'), 'error')
      }
      await this.loadSearchIndexStorage()
    } finally {
      this.clearingSearchIndex = false
    }
  }

  private async handleReset(): Promise<void> {
    // Claimed BEFORE the confirm, not after. showConfirm is an IPC round trip
    // that runs before the native dialog takes focus, and this button stays on
    // screen for that whole window, so a flag claimed after the await lets a
    // double-click stack a second prompt for the same reset.
    if (this.resetting) return
    this.resetting = true
    try {
      // One click here wipes the remote allowlist, offline mode, the default
      // clone path and every other preference on this screen, with no undo —
      // the same bar as every other destructive action in the app.
      const confirmed = await showConfirm('Reset Settings', 'Reset all settings to their defaults? This clears the remote allowlist, offline mode, the default clone path and every other preference on this screen.', 'warning')
      if (!confirmed) return

      settingsStore.getState().resetToDefaults()
      this.loadSettings()
      // The same notification every other handler in this file performs.
      // app-shell re-renders avatars, commit size, graph colours and
      // stale-branch marking off this event, so without it the rest of the app
      // keeps painting the pre-reset settings until some other setting is
      // touched.
      window.dispatchEvent(new CustomEvent('settings-changed'))
      // The reset clears offline mode and the remote allowlist, which is
      // exactly the state `handleToggle('offlineMode')` and
      // `handleRemoteAllowlistChange` announce with `ai-settings-changed`.
      // The commit panel's Generate / Vibe Check buttons listen ONLY to that
      // event, so without it they keep showing the pre-reset reason ("offline
      // mode is on") for a setting the reset has just turned off.
      window.dispatchEvent(new CustomEvent('ai-settings-changed'))
      // Same reason the two handlers that write those settings do it: the
      // provider labels on this very screen are the backend's answer under the
      // OLD policy until it is asked again.
      void this.refreshProvidersForSecurityChange()
      showToast('Settings reset to defaults', 'success')
    } finally {
      this.resetting = false
    }
  }

  private handleClose(): void {
    this.dispatchEvent(new CustomEvent('close'))
  }

  private handleOpenProfileManager(): void {
    this.dispatchEvent(
      new CustomEvent('open-profile-manager', {
        bubbles: true,
        composed: true,
      }),
    )
    this.handleClose()
  }

  /**
   * "Show Avatars" is the only setting on this screen that sends data to a
   * third party, so the row says so — a user cannot opt out of something the
   * copy never told them about. Offline Mode and the remote allowlist take the
   * control away, and the row explains which one did it rather than leaving a
   * toggle that silently does nothing.
   *
   * It has its own renderer rather than going through `renderToggleRow` because
   * that row has no disabled state and no place to put the reason.
   */
  private renderShowAvatarsRow(): unknown {
    const reason = avatarBlockedExplanation({
      showAvatars: this.showAvatars,
      offlineMode: this.offlineMode,
      remoteAllowlist: this.remoteAllowlist,
    })
    const description = msg(
      str`Display author avatars in commit nodes. Avatars are fetched from Gravatar (${GRAVATAR_HOST}), a third-party service: each request sends an MD5 hash of the commit author's email address and your IP address. Off by default; Offline Mode disables it.`,
    )
    return html`
      <div class="setting-row ${reason ? 'setting-unavailable' : ''}">
        <div class="setting-label">
          <span class="setting-name">${msg('Show Avatars')}</span>
          <span class="setting-description">${description}</span>
          ${reason ? html`<span class="setting-unavailable-reason" role="note">${reason}</span>` : nothing}
        </div>
        <gn-toggle
          .label=${msg('Show Avatars')}
          .description=${reason ? `${description} ${reason}` : description}
          .checked=${this.showAvatars}
          ?disabled=${reason !== null}
          title=${reason ?? nothing}
          @change=${(e: CustomEvent<{ checked: boolean }>) => this.handleToggle('showAvatars', e.detail.checked)}
        ></gn-toggle>
      </div>
    `
  }

  /**
   * A labelled boolean setting row. The visible name/description and the
   * switch's accessible name come from the same strings, so the switch can
   * never go unnamed the way the previous bare checkbox did.
   */
  private renderToggleRow(name: string, description: string, checked: boolean, setting: string): unknown {
    return html`
      <div class="setting-row">
        <div class="setting-label">
          <span class="setting-name">${name}</span>
          <span class="setting-description">${description}</span>
        </div>
        <gn-toggle .label=${name} .description=${description} .checked=${checked} @change=${(e: CustomEvent<{ checked: boolean }>) => this.handleToggle(setting, e.detail.checked)}></gn-toggle>
      </div>
    `
  }

  private selectSection(section: SettingsSection): void {
    this.pendingEditorFocus = false
    this.activeSection = section
    if (section === 'ai-features' && !this.aiProvidersProbedOnce) {
      this.aiProvidersProbedOnce = true
      void this.loadAiProviders({ probe: true })
    }
    if (section === 'security') {
      void this.loadSearchIndexStorage()
    }
  }

  private handleSectionKeyDown(event: KeyboardEvent): void {
    const current = settingsSections.indexOf(this.activeSection)
    const last = settingsSections.length - 1
    let next: number

    switch (event.key) {
      case 'ArrowUp':
        next = current === 0 ? last : current - 1
        break
      case 'ArrowDown':
        next = current === last ? 0 : current + 1
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = last
        break
      default:
        return
    }

    event.preventDefault()
    const section = settingsSections[next]
    this.selectSection(section)
    this.renderRoot.querySelector<HTMLButtonElement>(`#${section}-tab`)?.focus()
  }

  private renderSection(section: SettingsSection, content: TemplateResult): TemplateResult {
    // Keep the controls mounted so switching sections preserves their in-progress state.
    return html`
      <section class="settings-section" id=${`${section}-section`} role="tabpanel" aria-labelledby=${`${section}-tab`} tabindex="0" ?hidden=${this.activeSection !== section}>
        <h3 class="section-title">${settingsSectionTitles[section]()}</h3>
        ${content}
      </section>
    `
  }

  private handleAiSubTabKeyDown(event: KeyboardEvent): void {
    const current = aiSubTabs.indexOf(this.aiSubTab)
    const last = aiSubTabs.length - 1
    let next: number

    switch (event.key) {
      case 'ArrowLeft':
        next = current === 0 ? last : current - 1
        break
      case 'ArrowRight':
        next = current === last ? 0 : current + 1
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = last
        break
      default:
        return
    }

    event.preventDefault()
    const subTab = aiSubTabs[next]
    this.aiSubTab = subTab
    this.renderRoot.querySelector<HTMLButtonElement>(`#ai-subtab-${subTab}`)?.focus()
  }

  private renderAiHeaderCard(): TemplateResult {
    const policy: AiNetworkPolicy = {
      offlineMode: this.offlineMode,
      remoteAllowlist: this.remoteAllowlist,
    }
    const cloudProviders = this.aiProviders.filter(p => !isLocalAiProvider(p.providerType))
    const localProviders = this.aiProviders.filter(p => isLocalAiProvider(p.providerType))

    const cloudReadyCount = cloudProviders.filter(p => p.probed !== false && p.available && (!p.requiresApiKey || p.hasApiKey) && providerNetworkBlockReason(p.endpoint, policy) === null).length
    const cloudBlockedCount = cloudProviders.filter(p => providerNetworkBlockReason(p.endpoint, policy) !== null || p.cliStatus?.state === 'offline_blocked').length
    const cloudUncheckedCount = cloudProviders.filter(p => providerNetworkBlockReason(p.endpoint, policy) === null && p.cliStatus?.state !== 'offline_blocked' && (p.probed === false || p.cliStatus?.state === 'unchecked')).length
    const localActiveCount = localProviders.filter(p => p.probed !== false && p.available && providerNetworkBlockReason(p.endpoint, policy) === null).length

    let summaryText: string
    if (cloudBlockedCount > 0 && cloudUncheckedCount > 0) {
      summaryText = msg(str`${cloudReadyCount} cloud ready (${cloudBlockedCount} blocked, ${cloudUncheckedCount} not checked) · ${localActiveCount} local active`)
    } else if (cloudBlockedCount > 0) {
      summaryText = msg(str`${cloudReadyCount} cloud ready (${cloudBlockedCount} blocked) · ${localActiveCount} local active`)
    } else if (cloudUncheckedCount > 0) {
      summaryText = msg(str`${cloudReadyCount} cloud ready (${cloudUncheckedCount} not checked) · ${localActiveCount} local active`)
    } else {
      summaryText = msg(str`${cloudReadyCount} cloud ready · ${localActiveCount} local active`)
    }

    const activeInfo = this.activeProvider ? (this.aiProviders.find(p => p.providerType === this.activeProvider) ?? null) : null
    const activeBlocked = activeInfo !== null && (providerNetworkBlockReason(activeInfo.endpoint, policy) !== null || activeInfo.cliStatus?.state === 'offline_blocked')
    const activeReady = activeInfo !== null && !activeBlocked && activeInfo.probed !== false && activeInfo.available && (!activeInfo.requiresApiKey || activeInfo.hasApiKey)

    const statusVariant = activeBlocked ? 'blocked' : activeReady ? 'ready' : 'setup'
    const statusText = activeBlocked ? msg('Blocked') : activeReady ? msg('Ready') : msg('Setup needed')

    return html`
      <div class="ai-header-card">
        <div class="ai-header-top">
          <div class="ai-header-info">
            <div class="ai-header-title-row">
              <span class="ai-header-title">${msg('Default AI Provider')}</span>
              <span class="ai-status-badge ${statusVariant}">
                <span class="ai-status-dot" aria-hidden="true"></span>
                ${statusText}
              </span>
            </div>
            <span class="ai-header-summary">${summaryText}</span>
          </div>
          <div class="ai-header-controls">
            <select
              id="ai-provider-select"
              aria-label=${msg('Default AI Provider')}
              .value=${this.activeProvider || ''}
              @change=${(e: Event) => {
                const value = (e.target as HTMLSelectElement).value
                if (value) this.handleProviderSelect(value as AiProviderType)
              }}
            >
              <option value="">${msg('Select provider...')}</option>
              ${this.aiProviders.map(
                p => html`
                  <option value=${p.providerType} ?selected=${this.activeProvider === p.providerType}>
                    ${p.name}
                    ${
                      // This component's own mirrors of the two security
                      // settings, so a change in the Security section above
                      // re-renders the list and both halves of the label come
                      // from the same live policy — the same shape as
                      // `renderShowAvatarsRow` handing
                      // `avatarBlockedExplanation` one settings slice.
                      providerStatusLabel(p, policy)
                    }
                  </option>
                `,
              )}
            </select>
          </div>
        </div>
      </div>
      ${
        this.aiError
          ? html`
              <div class="setting-row">
                <span class="error-text">${this.aiError}</span>
              </div>
            `
          : nothing
      }
    `
  }

  private renderAiSubTabs(): TemplateResult {
    return html`
      <div class="ai-subtabs" role="tablist" aria-label=${msg('AI Features sections')} @keydown=${this.handleAiSubTabKeyDown}>
        ${aiSubTabs.map(
          subTab => html`
            <button
              class="ai-subtab"
              type="button"
              role="tab"
              id=${`ai-subtab-${subTab}`}
              aria-controls=${`ai-subpanel-${subTab}`}
              aria-selected=${this.aiSubTab === subTab ? 'true' : 'false'}
              tabindex=${this.aiSubTab === subTab ? 0 : -1}
              @click=${() => {
                this.aiSubTab = subTab
              }}
            >
              ${aiSubTabLabels[subTab]()}
            </button>
          `,
        )}
      </div>
    `
  }

  private renderCommitPromptCard(): TemplateResult {
    return html`
      <div class="ai-prompt-card" id="ai-commit-prompt-card">
        <div class="ai-prompt-header">
          <div class="setting-label">
            <span class="setting-name">${msg('Commit Message Prompt')}</span>
            <span class="setting-description">${msg('Instructions sent to the AI when generating commit messages. Edit to customize format, detail level, or style.')}</span>
          </div>
          <span class="ai-prompt-counter">${msg(str`${this.commitPromptInput.length} chars`)}</span>
        </div>
        <textarea
          id="ai-commit-prompt-input"
          rows="7"
          aria-label=${msg('Commit Message Prompt')}
          .value=${this.commitPromptInput}
          @input=${(e: Event) => {
            this.commitPromptInput = (e.target as HTMLTextAreaElement).value
          }}
        ></textarea>
        <div class="ai-prompt-actions">
          <button id="ai-commit-prompt-reset" type="button" @click=${this.handleResetCommitPrompt} ?disabled=${!this.commitPromptIsCustom && this.commitPromptInput.trim() === this.defaultCommitPrompt.trim()}>${msg('Reset to Default')}</button>
          <button id="ai-commit-prompt-save" type="button" @click=${this.handleSaveCommitPrompt}>${msg('Save')}</button>
        </div>
      </div>
    `
  }

  private renderProviderGlyph(providerType: AiProviderType): TemplateResult {
    let pathContent: TemplateResult
    switch (providerType) {
      case 'github_copilot':
        pathContent = html`<path d="M6.75 7.5l3 2.25-3 2.25m4.5 0h3m-9 8.25h13.5A2.25 2.25 0 0021 18V6a2.25 2.25 0 00-2.25-2.25H5.25A2.25 2.25 0 003 6v12a2.25 2.25 0 002.25 2.25z" />`
        break
      case 'open_ai':
        pathContent = html`<path d="M12 3v18m7.794-13.5l-15.588 9m15.588 0l-15.588-9" />`
        break
      case 'anthropic':
        pathContent = html`<path d="M12 4.5l7.5 15h-3.2l-1.5-3.2H9.2L7.7 19.5H4.5L12 4.5z" />`
        break
      case 'google_gemini':
        pathContent = html`<path d="M12 3c.5 4.8 4.2 8.5 9 9-4.8.5-8.5 4.2-9 9-.5-4.8-4.2-8.5-9-9 4.8-.5 8.5-4.2 9-9z" />`
        break
      case 'deepseek':
        pathContent = html`<path d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /><path d="M9.5 10.5c1.5-1.5 3.5-1.5 5 0s1.5 3.5 0 5" />`
        break
      case 'zai':
        pathContent = html`<path d="M5 6h14L5 18h14" />`
        break
      case 'ollama':
        pathContent = html`<path
          d="M8.25 3v1.5M4.5 8.25H3m18 0h-1.5M4.5 12H3m18 0h-1.5m-15 3.75H3m18 0h-1.5M8.25 19.5V21M12 3v1.5m0 15V21m3.75-18v1.5m0 15V21m-9-1.5h10.5a2.25 2.25 0 002.25-2.25V6.75a2.25 2.25 0 00-2.25-2.25H6.75A2.25 2.25 0 004.5 6.75v10.5a2.25 2.25 0 002.25 2.25z"
        />`
        break
      case 'lm_studio':
        pathContent = html`<path d="M9 17.25v1.007a3 3 0 01-.879 2.122L7.5 21h9l-.621-.621A3 3 0 0115 18.257V17.25m6-12V15a2.25 2.25 0 01-2.25 2.25H5.25A2.25 2.25 0 013 15V5.25A2.25 2.25 0 015.25 3h13.5A2.25 2.25 0 0121 5.25z" />`
        break
    }
    return html` <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${pathContent}</svg> `
  }

  private getProviderAccordionStatus(provider: AiProviderInfo, policy: AiNetworkPolicy): { label: string; tone: 'ready' | 'warning' | 'blocked' | 'muted' } {
    const blockReason = providerNetworkBlockReason(provider.endpoint, policy)
    if (provider.providerType === 'github_copilot') {
      const cliState = provider.cliStatus?.state
      if (cliState === 'offline_blocked' || blockReason === 'offline') {
        return { label: msg('Blocked (Offline)'), tone: 'blocked' }
      }
      if (blockReason === 'allowlist') {
        return { label: msg('Blocked (Allowlist)'), tone: 'blocked' }
      }
      if (cliState === 'authenticated' || provider.available) {
        return {
          label: provider.cliStatus?.accountLabel ? msg(str`Authenticated (${provider.cliStatus.accountLabel})`) : msg('Authenticated'),
          tone: 'ready',
        }
      }
      if (cliState === 'needs_auth') {
        return { label: msg('Login required'), tone: 'warning' }
      }
      if (cliState === 'not_installed') {
        return { label: msg('Not installed'), tone: 'muted' }
      }
      if (cliState === 'error') {
        return { label: msg('Error'), tone: 'blocked' }
      }
      return { label: msg('Not checked'), tone: 'muted' }
    }

    if (isLocalAiProvider(provider.providerType)) {
      if (provider.probed === false) {
        return { label: msg('Not checked'), tone: 'muted' }
      }
      if (provider.available) {
        return { label: msg(str`Local · ${provider.models.length} models`), tone: 'ready' }
      }
      return { label: msg('Offline'), tone: 'muted' }
    }

    if (blockReason === 'offline') {
      return { label: msg('Blocked (Offline)'), tone: 'blocked' }
    }
    if (blockReason === 'allowlist') {
      return { label: msg('Blocked (Allowlist)'), tone: 'blocked' }
    }
    if (provider.hasApiKey) {
      return { label: msg('Configured'), tone: 'ready' }
    }
    return { label: msg('Not configured'), tone: 'muted' }
  }

  private getProviderAccordionSubtitle(provider: AiProviderInfo, policy: AiNetworkPolicy): string {
    const selectedModel = provider.selectedModel?.trim() || ''
    const blockReason = providerNetworkBlockReason(provider.endpoint, policy)

    if (provider.providerType === 'github_copilot') {
      const cliState = provider.cliStatus?.state
      if (cliState === 'offline_blocked' || blockReason === 'offline') {
        return msg('Blocked by Offline Mode')
      }
      if (blockReason === 'allowlist') {
        return msg('Blocked by Remote Allowlist')
      }
      if (selectedModel) return selectedModel
      if (cliState === 'not_installed') return msg('CLI not installed')
      if (cliState === 'needs_auth') return msg('Run copilot login in a terminal')
      if (provider.defaultModel?.trim()) return provider.defaultModel.trim()
      if (cliState === 'unchecked' || provider.probed === false) return msg('Click Test to check CLI')
      return msg('Default (Copilot CLI)')
    }

    if (isLocalAiProvider(provider.providerType)) {
      return selectedModel || provider.endpoint
    }

    if (!provider.hasApiKey) {
      return msg('Add API key to enable')
    }
    return selectedModel || provider.defaultModel?.trim() || msg('Default model')
  }

  private renderSmartModelField(provider: AiProviderInfo, options: string[], description?: string): TemplateResult {
    const isCopilot = provider.providerType === 'github_copilot'
    const isCustom = Boolean(this.customModelModes[provider.providerType])
    const selectedModel = provider.selectedModel?.trim() || ''
    const modelInputValue = this.modelInputs[provider.providerType] ?? selectedModel

    if (isCustom) {
      const inputId = `ai-model-input-${provider.providerType}`
      return html`
        <div class="ai-field">
          <div class="ai-field-header">
            <label class="ai-field-label" for=${inputId}>${msg('Model (Custom ID)')}</label>
            <button
              type="button"
              class="ai-link-btn"
              @click=${() => {
                this.customModelModes = { ...this.customModelModes, [provider.providerType]: false }
              }}
            >
              ${msg('Use preset')}
            </button>
          </div>
          <div class="ai-input-row">
            <input
              type="text"
              id=${inputId}
              aria-label=${msg(str`${provider.name} Custom Model`)}
              placeholder=${msg('Model ID...')}
              .value=${modelInputValue}
              @input=${(e: Event) => {
                this.modelInputs = { ...this.modelInputs, [provider.providerType]: (e.target as HTMLInputElement).value }
              }}
              @keydown=${(e: KeyboardEvent) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void this.handleModelChange(provider.providerType, this.modelInputs[provider.providerType] ?? '')
                }
              }}
            />
            <button type="button" id=${`ai-model-save-${provider.providerType}`} @click=${() => this.handleModelChange(provider.providerType, this.modelInputs[provider.providerType] ?? '')}>${msg('Save')}</button>
          </div>
          ${description ? html`<span class="ai-field-desc">${description}</span>` : nothing}
        </div>
      `
    }

    const selectId = isCopilot ? 'copilot-model-select' : `ai-model-select-${provider.providerType}`
    return html`
      <div class="ai-field">
        <div class="ai-field-header">
          <label class="ai-field-label" for=${selectId}>${msg('Model')}</label>
          <button
            type="button"
            class="ai-link-btn"
            @click=${() => {
              this.modelInputs = { ...this.modelInputs, [provider.providerType]: selectedModel }
              this.customModelModes = { ...this.customModelModes, [provider.providerType]: true }
            }}
          >
            ${msg('Custom ID')}
          </button>
        </div>
        <select
          id=${selectId}
          aria-label=${isCopilot ? msg('Copilot CLI Model') : msg(str`${provider.name} Model`)}
          .value=${selectedModel}
          @change=${(e: Event) => this.handleModelChange(provider.providerType, (e.target as HTMLSelectElement).value)}
        >
          <option value="">${isCopilot ? msg('Default (Copilot CLI)') : msg('Default')}</option>
          ${options.map(model => html`<option value=${model} ?selected=${selectedModel === model}>${model}</option>`)}
        </select>
        ${description ? html`<span class="ai-field-desc">${description}</span>` : nothing}
      </div>
    `
  }

  private renderTestFeedback(providerType: AiProviderType): TemplateResult | typeof nothing {
    const testStatus = this.providerTestStatus[providerType]
    if (testStatus === 'success') {
      return html`<span class="ai-test-feedback success">${msg('✓ Working')}</span>`
    }
    if (testStatus === 'failed') {
      return html`<span class="ai-test-feedback failed">${msg('✗ Failed')}</span>`
    }
    return nothing
  }

  private renderProviderCardBody(provider: AiProviderInfo, policy: AiNetworkPolicy): TemplateResult {
    const isTesting = this.testingProvider === provider.providerType

    if (provider.providerType === 'github_copilot') {
      const cliState = provider.cliStatus?.state
      const copilotBlocked = cliState === 'offline_blocked' || providerNetworkBlockReason(provider.endpoint, policy) !== null
      const copilotModels: string[] = []
      for (const model of provider.models) {
        const trimmed = model.trim()
        if (trimmed && !copilotModels.includes(trimmed)) {
          copilotModels.push(trimmed)
        }
      }
      const selectedModel = provider.selectedModel?.trim() || ''
      if (selectedModel && !copilotModels.includes(selectedModel)) {
        copilotModels.push(selectedModel)
      }
      const effectiveModel = selectedModel || provider.defaultModel?.trim() || ''
      const capabilities = effectiveModel ? provider.modelCapabilities?.[effectiveModel] : undefined
      const effortChoices = capabilities?.effortLevels ?? []
      const contextChoices = capabilities?.contextTiers ?? []
      const selectedEffort = provider.selectedReasoningEffort?.trim() || ''
      const selectedContext = provider.selectedContextTier?.trim() || ''
      const hasSelectedEffortInChoices = Boolean(selectedEffort && effortChoices.some(choice => choice.value === selectedEffort))
      const hasSelectedContextInChoices = Boolean(selectedContext && contextChoices.some(choice => choice.value === selectedContext))
      const effortDisabled = !provider.probed || effortChoices.length === 0
      const contextDisabled = !provider.probed || contextChoices.length === 0
      const effortDescription = !provider.probed
        ? msg('Click Test to detect supported reasoning effort levels for this model')
        : !effectiveModel
          ? msg('Select a model or click Test to detect supported reasoning effort levels')
          : effortChoices.length === 0
            ? msg(str`Model ${effectiveModel} does not report configurable reasoning effort levels`)
            : msg('Control how much reasoning Copilot CLI uses for this model')
      const contextDescription = !provider.probed
        ? msg('Click Test to detect supported context window tiers for this model')
        : !effectiveModel
          ? msg('Select a model or click Test to detect supported context window tiers')
          : contextChoices.length === 0
            ? msg(str`Model ${effectiveModel} does not report configurable context window tiers`)
            : msg('Choose the context window size used by Copilot CLI for this model')
      const modelDescription = provider.models.length > 0 ? msg('Choose which LLM GitHub Copilot CLI uses for AI requests') : msg('Click Test to load available models from Copilot CLI, or leave on default')
      const cliMessage = provider.cliStatus?.message
        ? provider.cliStatus.message
        : cliState === 'not_installed'
          ? msg('Install with winget install GitHub.Copilot or npm install -g @github/copilot')
          : cliState === 'unchecked'
            ? msg('Click Test to verify Copilot CLI authentication')
            : cliState === 'needs_auth'
              ? msg('Run copilot login in a terminal')
              : cliState === 'authenticated'
                ? msg('Copilot CLI ready')
                : ''

      return html`
        <div class="ai-provider-card-body">
          <div class="ai-card-grid">
            <div class="ai-field ai-field-full">
              <label class="ai-field-label" for="copilot-executable-input">${msg('Executable Path')}</label>
              <div class="ai-input-row">
                <input
                  id="copilot-executable-input"
                  type="text"
                  aria-label=${msg('Executable Path')}
                  placeholder=${msg('copilot (PATH)')}
                  .value=${this.copilotExecutableInput}
                  @input=${(e: Event) => {
                    this.copilotExecutableInput = (e.target as HTMLInputElement).value
                  }}
                  @keydown=${(e: KeyboardEvent) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void this.handleSaveCopilotExecutablePath()
                    }
                  }}
                />
                <button type="button" @click=${this.handleSaveCopilotExecutablePath}>${msg('Save')}</button>
              </div>
            </div>

            ${this.renderSmartModelField(provider, copilotModels, modelDescription)}

            <div class="ai-field">
              <label class="ai-field-label" for="copilot-context-select">${msg('Context Window')}</label>
              <select
                id="copilot-context-select"
                aria-label=${msg('Copilot CLI Context Window')}
                .value=${selectedContext}
                ?disabled=${contextDisabled}
                @change=${(e: Event) => this.handleContextTierChange('github_copilot', (e.target as HTMLSelectElement).value)}
              >
                <option value="">${msg('Default')}</option>
                ${contextChoices.map(choice => html`<option value=${choice.value} ?selected=${selectedContext === choice.value}>${formatAcpChoiceLabel(choice)}</option>`)}
                ${selectedContext && !hasSelectedContextInChoices ? html`<option value=${selectedContext} selected>${selectedContext}</option>` : nothing}
              </select>
              <span class="ai-field-desc">${contextDescription}</span>
            </div>

            <div class="ai-field ai-field-full">
              <label class="ai-field-label" for="copilot-effort-select">${msg('Reasoning Effort')}</label>
              <select
                id="copilot-effort-select"
                aria-label=${msg('Copilot CLI Reasoning Effort')}
                .value=${selectedEffort}
                ?disabled=${effortDisabled}
                @change=${(e: Event) => this.handleReasoningEffortChange('github_copilot', (e.target as HTMLSelectElement).value)}
              >
                <option value="">${msg('Default')}</option>
                ${effortChoices.map(choice => html`<option value=${choice.value} ?selected=${selectedEffort === choice.value}>${formatAcpChoiceLabel(choice)}</option>`)}
                ${selectedEffort && !hasSelectedEffortInChoices ? html`<option value=${selectedEffort} selected>${formatEffortLabel(selectedEffort)}</option>` : nothing}
              </select>
              <span class="ai-field-desc">${effortDescription}</span>
            </div>
          </div>

          <div class="ai-card-footer">
            <div class="ai-card-footer-status">${cliMessage ? html`<span>${cliMessage}</span>` : nothing} ${this.renderTestFeedback(provider.providerType)}</div>
            <div class="ai-card-footer-actions">
              <button type="button" @click=${() => this.handleTestProvider(provider.providerType)} ?disabled=${isTesting || copilotBlocked}>${isTesting ? msg('Testing...') : msg('Test')}</button>
            </div>
          </div>
        </div>
      `
    }

    if (isLocalAiProvider(provider.providerType)) {
      const localOptions = getProviderModelOptions(provider)
      const localStatusText = provider.probed === false ? msg('Not checked') : provider.available ? msg('Detected') : msg('Offline')

      return html`
        <div class="ai-provider-card-body">
          <div class="ai-card-grid">
            <div class="ai-field">
              <span class="ai-field-label">${msg('Local Endpoint')}</span>
              <div class="ai-readonly-value">${provider.endpoint}</div>
            </div>
            ${this.renderSmartModelField(provider, localOptions)}
          </div>

          <div class="ai-card-footer">
            <div class="ai-card-footer-status">
              <span>${localStatusText}</span>
              ${this.renderTestFeedback(provider.providerType)}
            </div>
            <div class="ai-card-footer-actions">
              <button type="button" @click=${() => this.handleTestProvider(provider.providerType)} ?disabled=${isTesting}>${isTesting ? msg('Testing...') : msg('Test')}</button>
            </div>
          </div>
        </div>
      `
    }

    const isRevealed = Boolean(this.revealedApiKeys[provider.providerType])
    const billingMode: ZaiBillingMode = provider.billingMode ?? 'standard'
    const modelOptions = getProviderModelOptions(provider)
    const effortPresets = getEffortPresetsForProvider(provider.providerType)
    const selectedEffort = provider.selectedReasoningEffort?.trim() || ''
    const effortOptions: string[] = [...effortPresets]
    if (selectedEffort && !effortOptions.includes(selectedEffort)) {
      effortOptions.push(selectedEffort)
    }

    return html`
      <div class="ai-provider-card-body">
        <div class="ai-card-grid">
          <div class="ai-field ai-field-full">
            <div class="ai-field-header">
              <label class="ai-field-label" for=${`ai-key-input-${provider.providerType}`}>${msg('API Key')}</label>
              ${provider.hasApiKey ? html` <button type="button" class="ai-link-btn danger" id=${`ai-key-remove-${provider.providerType}`} @click=${() => this.handleRemoveApiKey(provider.providerType)}>${msg('Remove')}</button> ` : nothing}
            </div>
            <div class="ai-password-wrap">
              <input
                id=${`ai-key-input-${provider.providerType}`}
                type=${isRevealed ? 'text' : 'password'}
                aria-label=${msg(str`${provider.name} API Key`)}
                placeholder=${provider.hasApiKey ? '••••••••' : msg('Enter API key...')}
                .value=${this.apiKeyInputs[provider.providerType] || ''}
                @input=${(e: Event) => this.handleApiKeyChange(provider.providerType, (e.target as HTMLInputElement).value)}
              />
              <button
                type="button"
                class="ai-reveal-btn"
                aria-label=${isRevealed ? msg('Hide API key') : msg('Show API key')}
                aria-pressed=${isRevealed ? 'true' : 'false'}
                @click=${() => {
                  this.revealedApiKeys = { ...this.revealedApiKeys, [provider.providerType]: !isRevealed }
                }}
              >
                ${isRevealed ? msg('Hide') : msg('Show')}
              </button>
            </div>
            ${provider.keyError ? html`<span class="error-text">${provider.keyError}</span>` : nothing}
          </div>

          ${
            provider.providerType === 'zai'
              ? html`
                  <div class="ai-field">
                    <label class="ai-field-label" for="zai-billing-mode-select">${msg('Z.AI Billing Mode')}</label>
                    <select id="zai-billing-mode-select" aria-label=${msg('Z.AI Billing Mode')} .value=${billingMode} @change=${(e: Event) => this.handleBillingModeChange('zai', (e.target as HTMLSelectElement).value as ZaiBillingMode)}>
                      <option value="standard" ?selected=${billingMode === 'standard'}>${msg('Pay-per-token')}</option>
                      <option value="coding_plan" ?selected=${billingMode === 'coding_plan'}>${msg('Coding Plan')}</option>
                    </select>
                  </div>
                  <div class="ai-field">
                    <span class="ai-field-label">${msg('Endpoint')}</span>
                    <div class="ai-readonly-value">${msg(str`Endpoint: ${provider.endpoint}`)}</div>
                  </div>
                `
              : nothing
          }
          ${this.renderSmartModelField(provider, modelOptions)}

          <div class="ai-field">
            <label class="ai-field-label" for=${`ai-effort-select-${provider.providerType}`}>${msg('Reasoning Effort')}</label>
            <select
              id=${`ai-effort-select-${provider.providerType}`}
              aria-label=${msg(str`${provider.name} Reasoning Effort`)}
              .value=${selectedEffort}
              @change=${(e: Event) => this.handleReasoningEffortChange(provider.providerType, (e.target as HTMLSelectElement).value)}
            >
              <option value="">${msg('Default')}</option>
              ${effortOptions.map(effort => html`<option value=${effort} ?selected=${selectedEffort === effort}>${formatEffortLabel(effort)}</option>`)}
            </select>
          </div>
        </div>

        <div class="ai-card-footer">
          <div class="ai-card-footer-status">
            <span>${provider.hasApiKey ? msg('Configured') : msg('Not configured')}</span>
            ${this.renderTestFeedback(provider.providerType)}
          </div>
          <div class="ai-card-footer-actions">
            <button type="button" @click=${() => this.handleTestProvider(provider.providerType)} ?disabled=${isTesting || !provider.hasApiKey}>${isTesting ? msg('Testing...') : msg('Test')}</button>
            <button type="button" class="primary" @click=${() => this.handleSaveApiKey(provider.providerType)} ?disabled=${!this.apiKeyInputs[provider.providerType]}>${msg('Save')}</button>
          </div>
        </div>
      </div>
    `
  }

  private renderProviderGroup(title: string, providers: AiProviderInfo[], policy: AiNetworkPolicy, rightSlot: TemplateResult | typeof nothing): TemplateResult {
    return html`
      <div class="ai-provider-group">
        <div class="ai-group-header">
          <span class="ai-group-title">${title}</span>
          ${rightSlot}
        </div>
        <div class="ai-provider-accordion">
          ${providers.map(provider => {
            const isOpen = this.expandedProviderId === provider.providerType
            const isDefault = this.activeProvider === provider.providerType
            const status = this.getProviderAccordionStatus(provider, policy)
            const subtitle = this.getProviderAccordionSubtitle(provider, policy)
            const panelId = `ai-provider-panel-${provider.providerType}`

            return html`
              <div class="ai-provider-card" data-provider=${provider.providerType} data-open=${isOpen ? 'true' : 'false'}>
                <button
                  type="button"
                  class="ai-provider-card-header"
                  aria-expanded=${isOpen ? 'true' : 'false'}
                  aria-controls=${panelId}
                  @click=${() => {
                    this.expandedProviderId = isOpen ? null : provider.providerType
                  }}
                >
                  <div class="ai-provider-header-main">
                    <span class="ai-provider-glyph">${this.renderProviderGlyph(provider.providerType)}</span>
                    <div class="ai-provider-header-text">
                      <div class="ai-provider-title-row">
                        <span class="ai-provider-name">${provider.name}</span>
                        ${isDefault ? html`<span class="ai-default-badge">${msg('Default')}</span>` : nothing}
                      </div>
                      <span class="ai-provider-subtitle">${subtitle}</span>
                    </div>
                  </div>
                  <div class="ai-provider-header-meta">
                    <span class="ai-provider-pill ${status.tone}">${status.label}</span>
                    <svg class="ai-accordion-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
                    </svg>
                  </div>
                </button>
                <div class="ai-accordion-content" id=${panelId} ?inert=${!isOpen} aria-hidden=${isOpen ? 'false' : 'true'}>
                  <div class="ai-accordion-inner">${this.renderProviderCardBody(provider, policy)}</div>
                </div>
              </div>
            `
          })}
        </div>
      </div>
    `
  }

  private renderProvidersSubpanel(): TemplateResult {
    const policy: AiNetworkPolicy = {
      offlineMode: this.offlineMode,
      remoteAllowlist: this.remoteAllowlist,
    }
    const cloudProviders = this.aiProviders.filter(p => !isLocalAiProvider(p.providerType))
    const localProviders = this.aiProviders.filter(p => isLocalAiProvider(p.providerType))

    return html`
      <div class="ai-provider-groups">
        ${this.renderProviderGroup(msg('CLI & Cloud Providers'), cloudProviders, policy, html`<span class="ai-group-hint">${msg('Click any row to configure')}</span>`)}
        ${this.renderProviderGroup(
          msg('Local Runtimes'),
          localProviders,
          policy,
          html`
            <button id="ai-local-refresh-btn" type="button" class="ai-local-refresh-btn" @click=${() => this.loadAiProviders({ probe: true })} ?disabled=${this.probingAiProviders}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
              </svg>
              <span>${this.probingAiProviders ? msg('Checking...') : msg('Refresh')}</span>
            </button>
          `,
        )}
      </div>
    `
  }

  render() {
    return html`
      <div class="settings-layout">
        <div class="settings-sidebar" role="tablist" aria-label=${msg('Settings')} aria-orientation="vertical" @keydown=${this.handleSectionKeyDown}>
          ${settingsSections.map(
            section => html`
              <button
                class="settings-tab"
                type="button"
                role="tab"
                id=${`${section}-tab`}
                aria-controls=${`${section}-section`}
                aria-selected=${this.activeSection === section ? 'true' : 'false'}
                tabindex=${this.activeSection === section ? 0 : -1}
                @click=${() => this.selectSection(section)}
              >
                ${settingsSectionTitles[section]()}
              </button>
            `,
          )}
        </div>

        <div class="settings-content">
          ${this.renderSection(
            'appearance',
            html`
              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Language')}</span>
                  <span class="setting-description">${msg('Language used across the app. Applies immediately — no restart needed.')}</span>
                </div>
                <select id="language-select" aria-label=${msg('Language')} .value=${this.language} @change=${this.handleLanguageChange}>
                  ${supportedLocales.map(locale => html`<option value=${locale.code}>${locale.name}</option>`)}
                </select>
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <label class="setting-name" for="theme-select">${msg('Theme')}</label>
                  <span class="setting-description">${msg('Choose your preferred color scheme')}</span>
                </div>
                <select id="theme-select" .value=${this.theme} @change=${this.handleThemeChange}>
                  <option value="dark">${msg('Dark')}</option>
                  <option value="light">${msg('Light')}</option>
                  <option value="system">${msg('System')}</option>
                </select>
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Font Size')}</span>
                  <span class="setting-description">${msg('Adjust the base font size')}</span>
                </div>
                <select id="font-size-select" .value=${this.fontSize} @change=${this.handleFontSizeChange}>
                  <option value="small">${msg('Small')}</option>
                  <option value="medium">${msg('Medium')}</option>
                  <option value="large">${msg('Large')}</option>
                </select>
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('UI Density')}</span>
                  <span class="setting-description">${msg('Adjust spacing and row heights')}</span>
                </div>
                <select id="density-select" .value=${this.density} @change=${this.handleDensityChange}>
                  <option value="compact">${msg('Compact')}</option>
                  <option value="comfortable">${msg('Comfortable')}</option>
                  <option value="spacious">${msg('Spacious')}</option>
                </select>
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <label class="setting-name" for="history-layout-select">${msg('History Layout')}</label>
                  <span class="setting-description" id="history-layout-description"> ${msg('Place the repository tabs below the commit graph or in the right sidebar.')} </span>
                </div>
                <select id="history-layout-select" aria-describedby="history-layout-description" @change=${this.handleHistoryLayoutChange}>
                  <option value="stacked">${msg('Below the graph (default)')}</option>
                  <option value="classic">${msg('Right sidebar (classic)')}</option>
                </select>
              </div>
            `,
          )}
          ${this.renderSection(
            'graph',
            html`
              ${this.renderShowAvatarsRow()} ${this.renderToggleRow(msg('Show Commit Size'), msg('Scale node size based on changes'), this.showCommitSize, 'showCommitSize')}
              ${this.renderToggleRow(msg('Show Hash Column'), msg('Display the commit hash column in the commit graph by default'), this.showHashColumn, 'showHashColumn')}
              ${this.renderToggleRow(msg('Show Author Column'), msg('Display the author column in the commit graph by default'), this.showAuthorColumn, 'showAuthorColumn')}
              ${this.renderToggleRow(msg('Show Date Column'), msg('Display the date column in the commit graph by default'), this.showDateColumn, 'showDateColumn')}
              ${this.renderToggleRow(msg('Show Minimap'), msg('Display the minimap overview strip in the commit graph'), this.showMinimap, 'showMinimap')}
              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name" id="recent-branch-count-label">${msg('Default Number of Recent Branches')}</span>
                  <span class="setting-description">${msg('Number of branches the "Show Latest" action in the graph keeps visible. Changing it does not change what the graph currently shows.')}</span>
                </div>
                <input id="recent-branch-count-input" type="number" min="1" step="1" aria-labelledby="recent-branch-count-label" .value=${String(this.recentBranchCount)} @change=${this.handleRecentBranchCountChange} style="width: 80px;" />
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Graph Color Scheme')}</span>
                  <span class="setting-description">
                    ${
                      this.graphColorSchemeAuto && this.systemHighContrast
                        ? msg('Following your system high contrast setting — the graph is drawn on a canvas, so it cannot be recolored by the OS. Choose a scheme to override.')
                        : msg('Color palette for branch lanes')
                    }
                  </span>
                </div>
                <div class="setting-controls">
                  ${this.graphColorSchemeAuto && this.systemHighContrast ? html`<span class="auto-scheme-note" data-testid="graph-scheme-auto-note">${msg('Auto (high contrast)')}</span>` : ''}
                  <select id="graph-scheme-select" aria-label=${msg('Graph color scheme')} .value=${this.graphColorScheme} @change=${this.handleGraphColorSchemeChange}>
                    ${getGraphColorSchemes().map(scheme => html` <option value=${scheme.id}>${scheme.name}</option> `)}
                  </select>
                  <div class="color-scheme-preview">
                    ${getGraphColorSchemes()
                      .find(s => s.id === this.graphColorScheme)
                      ?.colors.slice(0, 6)
                      .map(color => html` <div class="color-swatch" style="background: ${color}"></div> `)}
                  </div>
                </div>
              </div>
            `,
          )}
          ${this.renderSection(
            'profiles-accounts',
            html`
              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Manage profiles and accounts')}</span>
                  <span class="setting-description"> ${msg('Profiles set your git identity per repository. Accounts are shared logins (GitHub, GitLab, Bitbucket, Azure DevOps, OIDC) you assign to profiles.')} </span>
                </div>
                <button class="primary" @click=${this.handleOpenProfileManager}>${msg('Open Profiles & Accounts')}</button>
              </div>
            `,
          )}
          ${this.renderSection(
            'git-defaults',
            html`
              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Default Branch Name')}</span>
                  <span class="setting-description">${msg('Used when initializing new repositories')}</span>
                </div>
                <input type="text" .value=${this.defaultBranchName} @change=${this.handleBranchNameChange} />
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Default Clone Folder')}</span>
                  <span class="setting-description">${msg('Prefilled as the destination when cloning a repository')}</span>
                </div>
                <div class="path-input-group">
                  <input type="text" placeholder=${msg('No default set')} .value=${this.defaultClonePath} @change=${this.handleDefaultClonePathChange} />
                  <button class="browse-button" @click=${this.handleBrowseDefaultClonePath}>${msg('Browse...')}</button>
                </div>
              </div>
            `,
          )}
          ${this.renderSection(
            'diff',
            html`
              ${this.renderToggleRow(msg('Word Wrap'), msg('Wrap long lines in diff view'), this.wordWrap, 'wordWrap')}

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name" id="diff-whitespace-label">${msg('Whitespace')}</span>
                  <span class="setting-description"> ${msg('How whitespace-only changes are treated when rendering a diff')} </span>
                </div>
                <select id="diff-whitespace-select" aria-labelledby="diff-whitespace-label" .value=${this.diffIgnoreWhitespace} @change=${this.handleDiffIgnoreWhitespaceChange}>
                  ${getDiffWhitespaceModes().map(mode => html` <option value=${mode.value} ?selected=${mode.value === this.diffIgnoreWhitespace}>${mode.label}</option> `)}
                </select>
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name" id="diff-context-label">${msg('Context Lines')}</span>
                  <span class="setting-description"> ${msg(str`Unchanged lines shown around each change (${MIN_DIFF_CONTEXT_LINES}-${MAX_DIFF_CONTEXT_LINES}, git's default is 3)`)} </span>
                </div>
                <input
                  id="diff-context-lines-input"
                  type="number"
                  min=${MIN_DIFF_CONTEXT_LINES}
                  max=${MAX_DIFF_CONTEXT_LINES}
                  step="1"
                  aria-labelledby="diff-context-label"
                  .value=${String(this.diffContextLines)}
                  @change=${this.handleDiffContextLinesChange}
                  style="width: 80px;"
                />
              </div>
            `,
          )}
          ${this.renderSection(
            'external-tools',
            html`
              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Editor')}</span>
                  <span class="setting-description">${msg('External editor for opening repositories and files')}</span>
                </div>
                <select id="external-editor-select" .value=${this.editorSelectValue} @change=${this.handleEditorSelectChange} ?disabled=${this.loadingEditor}>
                  ${this.editorSelectValue === '' ? html`<option value="" disabled>${msg('Select an editor...')}</option>` : nothing}
                  ${this.getDisplayedEditors().map(editor => html` <option value=${editor.command}>${editor.displayName} (${editor.command})</option> `)}
                  <option value="__custom__">${msg('Custom...')}</option>
                </select>
              </div>

              ${
                this.editorSelectValue === '__custom__'
                  ? html`
                      <div class="setting-row">
                        <div class="setting-label">
                          <span class="setting-name">${msg('Editor Command')}</span>
                          <span class="setting-description">${msg('Custom command to launch editor')}</span>
                        </div>
                        <input id="external-editor-custom-input" type="text" .value=${this.editorCustomCmd} @change=${this.handleEditorCustomCmdChange} placeholder=${msg('e.g., code --wait')} />
                      </div>
                    `
                  : nothing
              }
              ${
                repositoryStore.getState().getActiveRepository()
                  ? html`
                      <div class="setting-row">
                        <div class="setting-label">
                          <span class="setting-name">${msg('Merge Tool')}</span>
                          <span class="setting-description">${msg('External tool for resolving merge conflicts')}</span>
                        </div>
                        <select id="merge-tool-select" .value=${this.mergeToolName ?? ''} @change=${this.handleMergeToolChange} ?disabled=${this.loadingTools}>
                          <option value="">${msg('None')}</option>
                          ${this.availableMergeTools.map(tool => html` <option value=${tool.name}>${tool.displayName}${tool.available ? msg(' (available)') : ''}</option> `)}
                          <option value="__custom__">${msg('Custom...')}</option>
                        </select>
                      </div>

                      ${
                        this.mergeToolName === '__custom__'
                          ? html`
                              <div class="setting-row">
                                <div class="setting-label">
                                  <span class="setting-name">${msg('Merge Tool Command')}</span>
                                  <span class="setting-description">${msg('Custom command to launch merge tool')}</span>
                                </div>
                                <input type="text" .value=${this.mergeToolCmd ?? ''} @change=${this.handleMergeToolCmdChange} placeholder=${msg('e.g., /usr/bin/meld $LOCAL $REMOTE $MERGED')} />
                              </div>
                            `
                          : nothing
                      }

                      <div class="setting-row">
                        <div class="setting-label">
                          <span class="setting-name">${msg('Diff Tool')}</span>
                          <span class="setting-description">${msg('External tool for viewing diffs')}</span>
                        </div>
                        <select id="diff-tool-select" .value=${this.diffToolName ?? ''} @change=${this.handleDiffToolChange} ?disabled=${this.loadingTools}>
                          <option value="">${msg('None')}</option>
                          ${this.availableDiffTools.map(tool => html` <option value=${tool.name}>${tool.name}${tool.available ? msg(' (available)') : ''}</option> `)}
                          <option value="__custom__">${msg('Custom...')}</option>
                        </select>
                      </div>

                      ${
                        this.diffToolName === '__custom__'
                          ? html`
                              <div class="setting-row">
                                <div class="setting-label">
                                  <span class="setting-name">${msg('Diff Tool Command')}</span>
                                  <span class="setting-description">${msg('Custom command to launch diff tool')}</span>
                                </div>
                                <input type="text" .value=${this.diffToolCmd ?? ''} @change=${this.handleDiffToolCmdChange} placeholder=${msg('e.g., /usr/bin/meld $LOCAL $REMOTE')} />
                              </div>
                            `
                          : nothing
                      }
                    `
                  : html`
                      <div class="setting-row">
                        <div class="setting-label">
                          <span class="setting-description">${msg('Open a repository to configure merge and diff tools')}</span>
                        </div>
                      </div>
                    `
              }
            `,
          )}
          ${this.renderSection(
            'network-sync',
            html`
              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Auto-Fetch Interval')}</span>
                  <span class="setting-description">${msg('Minutes between automatic fetches (0 to disable)')}</span>
                </div>
                <input type="number" min="0" .value=${String(this.autoFetchInterval)} @change=${this.handleAutoFetchIntervalChange} style="width: 80px;" />
              </div>

              ${this.renderToggleRow(msg('Fetch on Window Focus'), msg('Automatically fetch when the app window regains focus'), this.fetchOnFocus, 'fetchOnFocus')}
            `,
          )}
          ${this.renderSection(
            'agent-guardrails',
            html`
              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Scan Before Push')}</span>
                  <span class="setting-description">${msg('Scan the commits a push would publish for secrets (local scan, no AI). Warn asks before pushing; Block refuses the push.')}</span>
                </div>
                <select id="push-guardrail-select" .value=${this.pushGuardrail} @change=${this.handlePushGuardrailChange}>
                  <option value="off">${msg('Off')}</option>
                  <option value="warn">${msg('Warn')}</option>
                  <option value="block">${msg('Block')}</option>
                </select>
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Branches to Scan')}</span>
                  <span class="setting-description">${msg('Only agent branches (matching the pattern below), or every push')}</span>
                </div>
                <select id="push-guardrail-scope-select" .value=${this.pushGuardrailScope} ?disabled=${this.pushGuardrail === 'off'} @change=${this.handlePushGuardrailScopeChange}>
                  <option value="agent">${msg('Agent branches')}</option>
                  <option value="all">${msg('All branches')}</option>
                </select>
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Agent Branch Pattern')}</span>
                  <span class="setting-description">${msg('Comma-separated patterns naming branches agents work on; * matches anything')}</span>
                </div>
                <input
                  id="agent-branch-pattern-input"
                  type="text"
                  .value=${this.agentBranchPattern}
                  ?disabled=${this.pushGuardrail === 'off' || this.pushGuardrailScope === 'all'}
                  @change=${this.handleAgentBranchPatternChange}
                  style="width: 160px;"
                />
              </div>
            `,
          )}
          ${this.renderSection(
            'security',
            html`
              ${this.renderToggleRow(
                msg('Offline Mode'),
                msg(
                  'Block every operation that leaves this machine — fetch, pull, push, clone, tag push, remote prune, LFS, submodules, auto-fetch, provider APIs (pull requests, issues, releases, CI), and cloud AI providers (OpenAI, Anthropic, Google Gemini, DeepSeek, Z.AI, GitHub Copilot CLI). Local AI — Ollama and LM Studio — keeps working.',
                ),
                this.offlineMode,
                'offlineMode',
              )}
              ${this.renderToggleRow(
                msg('Confirm Network Operations'),
                msg('Ask before each git operation that contacts a remote. Background provider lookups are blocked or allowed silently — they are never prompted.'),
                this.confirmNetworkOps,
                'confirmNetworkOps',
              )}

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Remote Allowlist')}</span>
                  <span class="setting-description">${msg('Comma-separated domains. When set, remotes, provider APIs and cloud AI providers outside the list are blocked. Leave empty to allow all.')}</span>
                </div>
                <input type="text" .value=${this.remoteAllowlist.join(', ')} @change=${this.handleRemoteAllowlistChange} placeholder="github.com, gitlab.com" style="width: 220px;" />
              </div>

              ${(() => {
                const activeRepo = repositoryStore.getState().getActiveRepository()
                const storage = this.searchIndexStorage
                const summary = this.loadingSearchIndexStorage && !storage ? msg('Inspecting local storage…') : this.formatSearchIndexSummary()
                const currentDisabled = this.clearingSearchIndex || !activeRepo || (storage !== null && !storage.currentRepoIndexed && !searchIndexService.isReady(activeRepo.repository.path))
                const allDisabled = this.clearingSearchIndex || (storage !== null && storage.indexCount === 0 && storage.totalBytes === 0 && !storage.currentRepoIndexed && !searchIndexService.isReady())
                return html`
                  <div class="setting-row">
                    <div class="setting-label">
                      <span class="setting-name">${msg('Search Index Data')}</span>
                      <span class="setting-description">
                        ${msg('Local SQLite FTS5 indexes store commit messages, author names and emails, and changed file paths on disk for fast search. Deleting them permanently removes the .db, -wal, and -shm files; indexes rebuild on demand when you search or reopen a repository.')}
                        ${summary ? html`<br /><span id="search-index-storage-summary">${summary}</span>` : nothing}
                      </span>
                    </div>
                    <div class="setting-controls">
                      <button id="clear-current-search-index-btn" class="danger" @click=${this.handleClearCurrentSearchIndex} ?disabled=${currentDisabled}>${msg('Clear Current Index')}</button>
                      <button id="clear-all-search-indexes-btn" class="danger" @click=${this.handleClearAllSearchIndexes} ?disabled=${allDisabled}>${msg('Clear All Indexes')}</button>
                    </div>
                  </div>
                `
              })()}
            `,
          )}
          ${this.renderSection(
            'behavior',
            html`
              ${this.renderToggleRow(
                msg('Reopen Last Repositories'),
                msg('Reopen the repository tabs from your last session when Gitduda starts. Turn this off to start on the welcome screen — the tabs are remembered, so turning it back on restores them.'),
                this.openLastRepository,
                'openLastRepository',
              )}
              ${this.renderToggleRow(msg('Confirm Before Discard'), msg('Ask for confirmation when discarding changes. Deleting untracked files always asks.'), this.confirmBeforeDiscard, 'confirmBeforeDiscard')}
              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Uncommitted Changes on Checkout')}</span>
                  <span class="setting-description">${msg('Choose what happens when switching branches with uncommitted local changes')}</span>
                </div>
                <select id="checkout-dirty-mode-select" .value=${this.checkoutDirtyMode} @change=${this.handleCheckoutDirtyModeChange}>
                  <option value="ask">${msg('Ask every time')}</option>
                  <option value="bring">${msg('Always bring changes')}</option>
                  <option value="stash">${msg('Always stash')}</option>
                </select>
              </div>
              ${this.renderToggleRow(msg('Always Sign Off Commits'), msg('Start each new commit message with Sign off enabled, adding a Signed-off-by trailer'), this.alwaysSignOff, 'alwaysSignOff')}

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name" id="commit-subject-limit-label">${msg('Commit Subject Length')}</span>
                  <span class="setting-description"
                    >${msg('Recommended maximum characters for the commit subject line, including the conventional type(scope) prefix. Going over only shows a warning. A repository commit-rules file overrides this.')}</span
                  >
                </div>
                <input
                  id="commit-subject-limit-input"
                  type="number"
                  min="50"
                  max="120"
                  step="1"
                  aria-labelledby="commit-subject-limit-label"
                  .value=${String(this.commitSubjectLimit)}
                  @change=${this.handleCommitSubjectLimitChange}
                  style="width: 80px;"
                />
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Stale Branch Threshold')}</span>
                  <span class="setting-description">${msg('Days without commits before a branch is marked stale (0 to disable)')}</span>
                </div>
                <input type="number" min="0" .value=${String(this.staleBranchDays)} @change=${this.handleStaleBranchDaysChange} style="width: 80px;" />
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Network Operation Timeout')}</span>
                  <span class="setting-description">${msg('Seconds before fetch/pull/push operations time out (0 to disable)')}</span>
                </div>
                <input type="number" min="0" .value=${String(this.networkOperationTimeout)} @change=${this.handleNetworkOperationTimeoutChange} style="width: 80px;" />
              </div>

              ${
                isWindows()
                  ? html`
                      <div class="setting-row">
                        <div class="setting-label">
                          <span class="setting-name" id="terminal-shell-label">${msg('Terminal Shell')}</span>
                          <span class="setting-description">${msg('Shell opened by new terminals. Terminals that are already open keep the one they were started with.')}</span>
                        </div>
                        <select id="terminal-shell-select" aria-labelledby="terminal-shell-label" .value=${this.terminalShell} @change=${this.handleTerminalShellChange}>
                          <option value="powershell" ?selected=${this.terminalShell === 'powershell'}>${msg('PowerShell')}</option>
                          <option value="cmd" ?selected=${this.terminalShell === 'cmd'}>${msg('Command Prompt')}</option>
                          <option value="wsl" ?selected=${this.terminalShell === 'wsl'}>${msg('WSL')}</option>
                        </select>
                      </div>
                    `
                  : nothing
              }
              ${this.renderToggleRow(msg('Minimize to Tray'), msg('Minimize to system tray instead of closing'), this.minimizeToTray, 'minimizeToTray')}
              ${this.renderToggleRow(msg('Native Notifications'), msg('Show system notifications for background events'), this.showNativeNotifications, 'showNativeNotifications')}
            `,
          )}
          ${this.renderSection(
            'ai-features',
            html`
              ${this.renderAiHeaderCard()} ${this.renderAiSubTabs()}

              <div class="ai-subpanel" id="ai-subpanel-providers" role="tabpanel" aria-labelledby="ai-subtab-providers" ?hidden=${this.aiSubTab !== 'providers'}>${this.renderProvidersSubpanel()}</div>

              <div class="ai-subpanel" id="ai-subpanel-routing" role="tabpanel" aria-labelledby="ai-subtab-routing" ?hidden=${this.aiSubTab !== 'routing'}>
                <gn-ai-routing-ledger .viewMode=${'routing'} .providers=${this.aiProviders} .activeProvider=${this.activeProvider} .managedByParent=${true}></gn-ai-routing-ledger>
              </div>

              <div class="ai-subpanel" id="ai-subpanel-prompt" role="tabpanel" aria-labelledby="ai-subtab-prompt" ?hidden=${this.aiSubTab !== 'prompt'}>
                ${this.renderCommitPromptCard()}
                <gn-ai-routing-ledger .viewMode=${'ledger'} .providers=${this.aiProviders} .activeProvider=${this.activeProvider} .managedByParent=${true}></gn-ai-routing-ledger>
              </div>
            `,
          )}
          ${this.renderSection(
            'mcp-server',
            html`
              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Context Proxy')}</span>
                  <span class="setting-description"> ${msg('Allow external tools (Cursor, VS Code) to query Git context via MCP. Restarts automatically on launch while enabled.')} </span>
                </div>
                <div class="setting-controls">
                  <span class="status-indicator ${this.mcpStatus.running ? 'configured' : 'not-configured'}">
                    <span class="status-dot"></span>
                    ${this.mcpStatus.running ? msg('Running') : this.mcpEnabled ? msg('Stopped') : msg('Disabled')}
                  </span>
                  ${!this.mcpStatus.running && this.mcpEnabled ? html` <button class="mcp-disable" @click=${this.handleMcpDisable} ?disabled=${this.mcpToggling}>${msg('Disable')}</button> ` : nothing}
                  <button class="mcp-toggle" @click=${this.handleMcpToggle} ?disabled=${this.mcpToggling}>${this.mcpToggling ? '...' : this.mcpStatus.running ? msg('Stop') : this.mcpEnabled ? msg('Retry') : msg('Start')}</button>
                </div>
              </div>

              ${
                (this.mcpError ?? (!this.mcpStatus.running && this.mcpEnabled ? this.mcpStatus.lastError : null))
                  ? html`
                      <div class="setting-row">
                        <span class="error-text"> ${this.mcpError ?? this.mcpStatus.lastError} </span>
                      </div>
                    `
                  : nothing
              }

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Port')}</span>
                  <span class="setting-description"> ${msg('Localhost port for the MCP server')} </span>
                </div>
                <input type="number" min="1024" max="65535" .value=${String(this.mcpPort)} @change=${this.handleMcpPortChange} ?disabled=${this.mcpStatus.running} style="width: 80px;" />
              </div>

              ${
                this.mcpStatus.running && this.mcpStatus.url
                  ? html`
                      <div class="setting-row">
                        <div class="setting-label">
                          <span class="setting-name">${msg('Connection URL')}</span>
                          <span class="setting-description" style="font-family: monospace;"> ${this.mcpStatus.url} </span>
                        </div>
                      </div>
                    `
                  : nothing
              }

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('Access Token')}</span>
                  <span class="setting-description"> ${msg('Every MCP request must send this token. Keep it secret: anyone who has it can read the history and contents of your open repositories.')} </span>
                </div>
                <div class="mcp-token-controls">
                  <code class="mcp-token-value"> ${this.mcpToken ? (this.mcpTokenRevealed ? this.mcpToken : this.maskedMcpToken()) : msg('Not generated yet')} </code>
                  <button class="mcp-token-reveal" @click=${this.handleMcpTokenReveal} ?disabled=${!this.mcpToken}>${this.mcpTokenRevealed ? msg('Hide') : msg('Reveal')}</button>
                  <button class="mcp-token-copy" @click=${this.handleMcpTokenCopy} ?disabled=${!this.mcpToken}>${msg('Copy')}</button>
                  <button class="mcp-token-regenerate" @click=${this.handleMcpRegenerateToken} ?disabled=${this.mcpRegenerating}>${this.mcpRegenerating ? '...' : msg('Regenerate')}</button>
                </div>
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span class="setting-name">${msg('MCP Client Configuration')}</span>
                  <span class="setting-description"> ${msg('Paste this into your MCP client. A client set up before Gitduda required a token must add the Authorization header, or its requests are refused with 401.')} </span>
                </div>
                <button class="mcp-snippet-copy" @click=${this.handleMcpSnippetCopy} ?disabled=${!this.mcpToken}>${msg('Copy')}</button>
              </div>
              <pre class="mcp-client-config"><code>${this.mcpClientConfigSnippet(this.mcpTokenRevealed)}</code></pre>

              <gn-mcp-clients .port=${this.mcpPort}></gn-mcp-clients>

              <gn-mcp-write-settings></gn-mcp-write-settings>

              <gn-mcp-external-servers></gn-mcp-external-servers>
            `,
          )}
        </div>
      </div>

      <div class="footer">
        <button class="danger" @click=${this.handleReset} ?disabled=${this.resetting}>${msg('Reset to Defaults')}</button>
        <button class="primary" @click=${this.handleClose}>${msg('Done')}</button>
      </div>
    `
  }
}
