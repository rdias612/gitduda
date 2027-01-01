import { localized } from '@lit/localize'
import { css, html, LitElement, nothing, type PropertyValues } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import { getAppLocale } from '../../i18n/index.ts'
import * as aiService from '../../services/ai.service.ts'
import { getEffortPresetsForProvider, type AcpConfigChoice, type AiLedgerEntry, type AiPrivacySummary, type AiProviderInfo, type AiProviderType, type AiReasoningEffort, type AiTaskRoute, type AiTaskTier } from '../../services/ai.service.ts'
import { sharedStyles } from '../../styles/shared-styles.ts'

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
      return 'None'
    case 'minimal':
      return 'Minimal'
    case 'low':
      return 'Low'
    case 'medium':
      return 'Medium'
    case 'high':
      return 'High'
    case 'xhigh':
      return 'Extra High'
    case 'max':
      return 'Max'
    default:
      return effort
  }
}

interface TierMetadata {
  tier: AiTaskTier
  label: string
  description: string
}

const TASK_TIERS: readonly TierMetadata[] = [
  {
    tier: 'fast_text',
    label: 'Commit & Naming (Fast Text)',
    description: 'Commit messages, PR descriptions, changelogs, and reflog matching',
  },
  {
    tier: 'code_review',
    label: 'Review & Explain (Code Review)',
    description: 'Pre-commit Vibe Check, staged change analysis, and conflict explanations',
  },
  {
    tier: 'reasoning_merge',
    label: 'Conflict & History Recompose (Reasoning)',
    description: 'Three-way merge conflict resolution and multi-commit history recomposition',
  },
]

@customElement('gn-ai-routing-ledger')
@localized()
export class GnAiRoutingLedger extends LitElement {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: block;
        margin-top: var(--spacing-md);
      }

      .panel-card {
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        padding: var(--spacing-md);
        margin-bottom: var(--spacing-md);
        background: var(--color-bg-secondary);
      }

      .card-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        margin-bottom: var(--spacing-sm);
      }

      .card-title {
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
      }

      .card-subtitle {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        margin-bottom: var(--spacing-sm);
      }

      .privacy-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px 10px;
        border-radius: var(--radius-full);
        font-size: var(--font-size-xs);
        font-weight: var(--font-weight-medium);
      }

      .privacy-badge.local {
        background: rgba(34, 197, 94, 0.14);
        color: var(--color-success);
      }

      .privacy-badge.cloud {
        background: rgba(59, 130, 246, 0.14);
        color: var(--color-primary);
      }

      .summary-stats {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: var(--spacing-sm);
        margin-top: var(--spacing-sm);
      }

      .privacy-ratio-section {
        display: flex;
        flex-direction: column;
        gap: 6px;
        margin-top: var(--spacing-xs);
      }

      .privacy-ratio-bar {
        display: flex;
        width: 100%;
        height: 6px;
        border-radius: var(--radius-full);
        background: var(--color-bg-tertiary);
        overflow: hidden;
      }

      .privacy-ratio-local {
        height: 100%;
        background: var(--color-success);
        transition: width 0.25s ease;
      }

      .privacy-ratio-cloud {
        height: 100%;
        background: var(--color-primary);
        transition: width 0.25s ease;
      }

      .privacy-ratio-legend {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
        font-size: 11px;
        color: var(--color-text-secondary);
      }

      .privacy-ratio-legend-items {
        display: flex;
        align-items: center;
        gap: var(--spacing-md);
      }

      .privacy-ratio-legend-item {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }

      .privacy-ratio-dot {
        width: 8px;
        height: 8px;
        border-radius: var(--radius-full);
        flex-shrink: 0;
      }

      .privacy-ratio-dot.local {
        background: var(--color-success);
      }

      .privacy-ratio-dot.cloud {
        background: var(--color-primary);
      }

      @media (forced-colors: active) {
        .privacy-ratio-bar {
          border: 1px solid CanvasText;
        }

        .privacy-ratio-local {
          background: CanvasText;
        }

        .privacy-ratio-cloud {
          background: Highlight;
        }

        .privacy-ratio-dot.local {
          background: CanvasText;
          border: 1px solid CanvasText;
        }

        .privacy-ratio-dot.cloud {
          background: Highlight;
          border: 1px solid CanvasText;
        }
      }

      .stat-box {
        background: var(--color-bg-tertiary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        padding: var(--spacing-xs) var(--spacing-sm);
      }

      .stat-label {
        font-size: 11px;
        color: var(--color-text-muted);
      }

      .stat-value {
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
      }

      .card-header-left {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
        min-width: 0;
      }

      .routing-custom-count {
        display: inline-flex;
        align-items: center;
        padding: 2px 8px;
        border-radius: var(--radius-full);
        font-size: 11px;
        font-weight: var(--font-weight-medium);
        background: rgba(59, 130, 246, 0.14);
        color: var(--color-primary);
        white-space: nowrap;
      }

      .tier-row {
        display: flex;
        flex-direction: column;
        gap: 0;
        padding: 12px 0;
        border-bottom: 1px solid var(--color-border);
      }

      .tier-row:last-child {
        border-bottom: none;
        padding-bottom: 0;
      }

      .tier-main {
        display: flex;
        flex-wrap: wrap;
        justify-content: space-between;
        align-items: center;
        gap: var(--spacing-sm) var(--spacing-md);
      }

      .tier-info {
        display: flex;
        flex-direction: column;
        gap: 3px;
        flex: 1 1 220px;
        min-width: 0;
      }

      .tier-title-row {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
      }

      .tier-name {
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-semibold);
        color: var(--color-text-primary);
        line-height: var(--line-height-tight);
      }

      .tier-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 6px;
        border-radius: var(--radius-sm);
        background: var(--color-bg-tertiary);
        border: 1px solid var(--color-border);
        font-family: var(--font-mono, monospace);
        font-size: 10px;
        color: var(--color-text-secondary);
        white-space: nowrap;
      }

      .tier-desc {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
        line-height: var(--line-height-normal);
      }

      .tier-active-summary {
        display: inline-flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 2px;
        font-family: var(--font-mono, monospace);
        font-size: 11px;
        color: var(--color-text-secondary);
      }

      .tier-active-dot {
        width: 6px;
        height: 6px;
        border-radius: var(--radius-full);
        background: var(--color-primary);
        flex-shrink: 0;
      }

      .tier-controls {
        display: flex;
        flex-wrap: nowrap;
        align-items: center;
        gap: 6px;
        min-width: 0;
        max-width: 100%;
      }

      .tier-provider-select {
        min-width: 155px;
        max-width: 210px;
      }

      .tier-provider-select,
      .tier-model-select,
      .tier-effort-select,
      .tier-context-select {
        padding: 5px 8px;
        background: var(--color-bg-tertiary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        color: var(--color-text-primary);
        font-size: var(--font-size-xs);
        line-height: var(--line-height-tight);
        max-width: 100%;
        cursor: pointer;
      }

      .tier-tune-btn,
      .tier-reset-btn {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 5px 8px;
        border-radius: var(--radius-sm);
        font-size: var(--font-size-xs);
        cursor: pointer;
        white-space: nowrap;
      }

      .tier-tune-btn {
        background: transparent;
        border: 1px solid var(--color-border);
        color: var(--color-text-secondary);
      }

      .tier-tune-btn:hover {
        background: var(--color-bg-hover);
        color: var(--color-text-primary);
      }

      .tier-tune-btn[aria-expanded='true'] {
        background: var(--color-primary-bg, rgba(59, 130, 246, 0.12));
        border-color: var(--color-primary);
        color: var(--color-primary);
      }

      .tier-tune-dot {
        width: 5px;
        height: 5px;
        border-radius: var(--radius-full);
        background: var(--color-primary);
      }

      .tier-tune-chevron {
        width: 12px;
        height: 12px;
        transition: transform 0.18s ease;
      }

      .tier-tune-btn[aria-expanded='true'] .tier-tune-chevron {
        transform: rotate(180deg);
      }

      .tier-reset-btn {
        background: transparent;
        border: 1px solid transparent;
        color: var(--color-text-muted);
      }

      .tier-reset-btn:hover {
        background: var(--color-bg-hover);
        border-color: var(--color-border);
        color: var(--color-text-primary);
      }

      .tier-tuning-panel {
        display: grid;
        grid-template-rows: 0fr;
        transition: grid-template-rows 0.2s cubic-bezier(0.22, 1, 0.36, 1);
      }

      .tier-tuning-panel[data-open='true'] {
        grid-template-rows: 1fr;
      }

      .tier-tuning-inner {
        overflow: hidden;
        min-width: 0;
      }

      .tier-tuning-card {
        margin-top: 10px;
        padding: 12px;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-tertiary);
      }

      .tier-tuning-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
        gap: 10px 12px;
      }

      .tier-field {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
      }

      .tier-field-label {
        font-size: 11px;
        font-weight: var(--font-weight-medium);
        color: var(--color-text-secondary);
      }

      .tier-tuning-grid .tier-model-select,
      .tier-tuning-grid .tier-effort-select,
      .tier-tuning-grid .tier-context-select,
      .tier-tuning-grid .tier-model-input {
        width: 100%;
        min-width: 0;
        max-width: 100%;
        background: var(--color-bg-primary);
      }

      .tier-provider-select:focus,
      .tier-model-select:focus,
      .tier-effort-select:focus,
      .tier-context-select:focus,
      input[type='text']:focus {
        outline: none;
        border-color: var(--color-primary);
      }

      .tier-model-input {
        width: 180px;
        max-width: 100%;
      }

      input[type='text'] {
        padding: 5px 8px;
        background: var(--color-bg-tertiary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        color: var(--color-text-primary);
        font-size: var(--font-size-xs);
      }

      .ledger-actions {
        display: flex;
        align-items: center;
        gap: var(--spacing-xs);
      }

      button.small-btn {
        padding: 4px 10px;
        background: var(--color-bg-tertiary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        color: var(--color-text-primary);
        font-size: var(--font-size-xs);
        cursor: pointer;
      }

      button.small-btn:hover:not(:disabled) {
        background: var(--color-bg-hover);
      }

      button.small-btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      .ledger-table {
        width: 100%;
        border-collapse: collapse;
        font-size: var(--font-size-xs);
      }

      .ledger-table th,
      .ledger-table td {
        text-align: left;
        padding: 6px 8px;
        border-bottom: 1px solid var(--color-border);
      }

      .ledger-table th {
        color: var(--color-text-muted);
        font-weight: var(--font-weight-medium);
      }

      .route-pill {
        display: inline-block;
        padding: 2px 6px;
        border-radius: var(--radius-full);
        font-size: 10px;
        font-weight: var(--font-weight-medium);
      }

      .route-pill.local {
        background: rgba(34, 197, 94, 0.14);
        color: var(--color-success);
      }

      .route-pill.cloud {
        background: rgba(59, 130, 246, 0.14);
        color: var(--color-primary);
      }

      .prompt-preview {
        margin-top: 4px;
        padding: 6px 8px;
        border-radius: var(--radius-sm);
        background: var(--color-bg-tertiary);
        font-family: var(--font-mono, monospace);
        font-size: 11px;
        white-space: pre-wrap;
        word-break: break-word;
        color: var(--color-text-secondary);
      }

      .empty-ledger {
        padding: var(--spacing-sm) 0;
        font-size: var(--font-size-xs);
        color: var(--color-text-muted);
      }

      .ledger-detail-row td {
        background: var(--color-bg-tertiary);
        padding: 10px 12px;
      }

      .ledger-detail-panel {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .ledger-detail-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--spacing-sm);
      }

      .ledger-detail-tabs {
        display: flex;
        align-items: center;
        gap: 6px;
      }

      .ledger-tab-btn {
        padding: 4px 10px;
        background: var(--color-bg-secondary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        color: var(--color-text-secondary);
        font-size: var(--font-size-xs);
        cursor: pointer;
      }

      .ledger-tab-btn.active {
        background: var(--color-primary);
        border-color: var(--color-primary);
        color: white;
      }

      .ledger-error-banner {
        padding: 6px 8px;
        border-radius: var(--radius-sm);
        background: rgba(239, 68, 68, 0.12);
        color: var(--color-error, #ef4444);
        font-size: var(--font-size-xs);
      }

      .ledger-payload {
        white-space: pre-wrap;
        word-break: break-word;
        max-height: 260px;
        overflow-y: auto;
        font-family: var(--font-mono, monospace);
        font-size: 11px;
        line-height: 1.45;
        background: var(--color-bg-primary);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        padding: 8px;
        margin: 0;
        color: var(--color-text-primary);
      }
    `,
  ]

  @property({ attribute: false }) public providers: AiProviderInfo[] = []
  @property({ attribute: false }) public activeProvider: AiProviderType | null = null
  @property({ type: Boolean }) public managedByParent = false
  @property({ type: String }) public viewMode: 'all' | 'routing' | 'ledger' = 'all'
  @state() public taskRoutes: Partial<Record<AiTaskTier, AiTaskRoute>> = {}
  @state() public ledgerEntries: AiLedgerEntry[] = []
  @state() public privacySummary: AiPrivacySummary = {
    totalCalls: 0,
    localCalls: 0,
    cloudCalls: 0,
    totalEstimatedTokens: 0,
    localPercentage: 100,
    redactedSecretsCount: 0,
  }
  @state() private expandedEntryIds: Set<number> = new Set()
  @state() private entryTabs: Record<number, 'prompt' | 'response'> = {}
  @state() private copiedEntryId: number | null = null
  @state() private routingLoaded = false
  @state() private expandedTier: AiTaskTier | null = null

  private readonly handleExternalUpdate = (event: Event): void => {
    const detail = (event as CustomEvent<{ source?: GnAiRoutingLedger; kind?: 'routing' | 'ledger' }>).detail
    if (detail?.source === this) return
    if (detail?.kind === 'routing' && this.viewMode === 'ledger') return
    void this.refreshAll()
  }

  private notifyUpdated(kind: 'routing' | 'ledger'): void {
    window.dispatchEvent(new CustomEvent('ai-routing-ledger-updated', { detail: { source: this, kind } }))
  }

  override connectedCallback(): void {
    super.connectedCallback()
    window.addEventListener('ai-routing-ledger-updated', this.handleExternalUpdate)
    void this.refreshAll()
  }

  override disconnectedCallback(): void {
    window.removeEventListener('ai-routing-ledger-updated', this.handleExternalUpdate)
    super.disconnectedCallback()
  }

  public async refreshAll(): Promise<void> {
    if (this.viewMode === 'ledger') {
      const ledgerRes = await aiService.getAiLedger()
      if (ledgerRes.success && ledgerRes.data) {
        this.ledgerEntries = ledgerRes.data
      }
      return
    }

    const providersPromise = this.managedByParent
      ? null
      : aiService.getAiProviders({ probe: false }).then(providersRes => {
          if (providersRes.success && providersRes.data) {
            this.providers = providersRes.data
          }
        })

    const ledgerPromise = this.viewMode === 'routing' ? Promise.resolve(null) : aiService.getAiLedger()
    const activePromise = this.managedByParent ? Promise.resolve(null) : aiService.getActiveAiProvider()

    const [routesRes, ledgerRes, summaryRes, activeRes] = await Promise.all([aiService.getAiTaskRoutes(), ledgerPromise, aiService.getAiPrivacySummary(), activePromise])

    if (routesRes.success && routesRes.data) {
      this.taskRoutes = routesRes.data
    }
    if (ledgerRes && ledgerRes.success && ledgerRes.data) {
      this.ledgerEntries = ledgerRes.data
    }
    if (summaryRes.success && summaryRes.data) {
      this.privacySummary = summaryRes.data
    }
    if (activeRes && activeRes.success) {
      this.activeProvider = activeRes.data ?? null
    }
    this.routingLoaded = true

    if (providersPromise) {
      await providersPromise
    }
  }

  private isCompletelyLocal(): boolean {
    if (this.privacySummary.totalCalls > 0) {
      return this.privacySummary.cloudCalls === 0
    }
    const configuredProviders: AiProviderType[] = []
    if (this.activeProvider) {
      configuredProviders.push(this.activeProvider)
    }
    for (const route of Object.values(this.taskRoutes)) {
      if (route) configuredProviders.push(route.provider)
    }
    return configuredProviders.every(p => aiService.isLocalProvider(p))
  }

  private getPrivacyRatio(): { localPct: number; cloudPct: number; summaryText: string } {
    let localTiers = 0
    let cloudTiers = 0

    for (const meta of TASK_TIERS) {
      const effectiveProvider = this.taskRoutes[meta.tier]?.provider ?? this.activeProvider
      if (!effectiveProvider) continue
      if (aiService.isLocalProvider(effectiveProvider)) {
        localTiers++
      } else {
        cloudTiers++
      }
    }

    const resolvedTiers = localTiers + cloudTiers
    if (resolvedTiers > 0) {
      const localPct = Math.round((localTiers / resolvedTiers) * 100)
      return {
        localPct,
        cloudPct: 100 - localPct,
        summaryText: `${localTiers} Local · ${cloudTiers} Cloud`,
      }
    }

    if (this.privacySummary.totalCalls > 0) {
      const total = this.privacySummary.localCalls + this.privacySummary.cloudCalls
      const rawPct = total > 0 ? (this.privacySummary.localCalls / total) * 100 : this.privacySummary.localPercentage
      const localPct = Math.max(0, Math.min(100, Math.round(rawPct)))
      const cloudPct = 100 - localPct
      return {
        localPct,
        cloudPct,
        summaryText: `${localPct}% Local · ${cloudPct}% Cloud`,
      }
    }

    return {
      localPct: 100,
      cloudPct: 0,
      summaryText: '0 Local · 0 Cloud',
    }
  }

  protected override updated(changedProperties: PropertyValues): void {
    if (changedProperties.has('viewMode') && changedProperties.get('viewMode') !== undefined) {
      void this.refreshAll()
    }
    if (this.viewMode === 'ledger') return
    for (const meta of TASK_TIERS) {
      const route = this.taskRoutes[meta.tier]
      const row = this.shadowRoot?.querySelector<HTMLElement>(`.tier-row[data-tier="${meta.tier}"]`)
      if (!row) continue
      this.syncSelectValue(row, 'select.tier-provider-select', route?.provider ?? '')
      this.syncSelectValue(row, 'select.tier-model-select', route?.model ?? '')
      this.syncSelectValue(row, 'select.tier-effort-select', route?.reasoningEffort ?? '')
      this.syncSelectValue(row, 'select.tier-context-select', route?.contextTier ?? '')
    }
  }

  private syncSelectValue(container: Element, selector: string, value: string): void {
    const select = container.querySelector<HTMLSelectElement>(selector)
    if (select && select.value !== value) {
      select.value = value
    }
  }

  private getEffectiveModel(providerInfo: AiProviderInfo | undefined, selectedModel: string | null | undefined): string {
    return selectedModel?.trim() || providerInfo?.selectedModel?.trim() || providerInfo?.defaultModel?.trim() || ''
  }

  private buildTaskRoute(provider: AiProviderType, model: string | null, reasoningEffort?: AiReasoningEffort | null, contextTier?: string | null): AiTaskRoute {
    const route: AiTaskRoute = { provider, model }
    if (reasoningEffort) {
      route.reasoningEffort = reasoningEffort
    }
    if (contextTier) {
      route.contextTier = contextTier
    }
    return route
  }

  public async handleTierProviderChange(tier: AiTaskTier, providerValue: string): Promise<void> {
    const normalized = providerValue.startsWith('route:') ? providerValue.slice('route:'.length) : providerValue
    if (!normalized) {
      if (this.expandedTier === tier) {
        this.expandedTier = null
      }
      const res = await aiService.setAiTaskRoute(tier, null)
      if (res.success) {
        const updated = { ...this.taskRoutes }
        delete updated[tier]
        this.taskRoutes = updated
        this.notifyUpdated('routing')
      }
      return
    }

    const provider = normalized as AiProviderType
    const existing = this.taskRoutes[tier]
    const existingModel = existing?.model ?? null
    let nextEffort: AiReasoningEffort | null = provider === 'ollama' ? null : (existing?.reasoningEffort ?? null)
    let nextContext: string | null = provider === 'github_copilot' ? (existing?.contextTier ?? null) : null

    if (provider === 'github_copilot') {
      const providerInfo = this.providers.find(p => p.providerType === 'github_copilot')
      if (providerInfo?.probed === true) {
        const effectiveModel = this.getEffectiveModel(providerInfo, existingModel)
        const capabilities = effectiveModel ? providerInfo.modelCapabilities?.[effectiveModel] : undefined
        if (capabilities) {
          if (nextEffort && !capabilities.effortLevels?.some(choice => choice.value === nextEffort)) {
            nextEffort = null
          }
          if (nextContext && !capabilities.contextTiers?.some(choice => choice.value === nextContext)) {
            nextContext = null
          }
        }
      }
    }

    const route = this.buildTaskRoute(provider, existingModel, nextEffort, nextContext)
    const res = await aiService.setAiTaskRoute(tier, route)
    if (res.success) {
      this.taskRoutes = { ...this.taskRoutes, [tier]: route }
      this.notifyUpdated('routing')
    }
  }

  public async handleTierModelChange(tier: AiTaskTier, modelValue: string): Promise<void> {
    const current = this.taskRoutes[tier]
    if (!current) return
    const trimmed = modelValue.trim()
    const nextModel = trimmed.length > 0 ? trimmed : null
    let nextEffort = current.reasoningEffort ?? null
    let nextContext = current.contextTier ?? null

    if (current.provider === 'github_copilot') {
      const providerInfo = this.providers.find(p => p.providerType === 'github_copilot')
      if (providerInfo?.probed === true) {
        const nextEffectiveModel = this.getEffectiveModel(providerInfo, nextModel)
        const nextCapabilities = nextEffectiveModel ? providerInfo.modelCapabilities?.[nextEffectiveModel] : undefined
        if (nextCapabilities) {
          if (nextEffort && !nextCapabilities.effortLevels?.some(choice => choice.value === nextEffort)) {
            nextEffort = null
          }
          if (nextContext && !nextCapabilities.contextTiers?.some(choice => choice.value === nextContext)) {
            nextContext = null
          }
        }
      }
    }

    const route = this.buildTaskRoute(current.provider, nextModel, nextEffort, nextContext)
    const res = await aiService.setAiTaskRoute(tier, route)
    if (res.success) {
      this.taskRoutes = { ...this.taskRoutes, [tier]: route }
      this.notifyUpdated('routing')
    }
  }

  public async handleTierEffortChange(tier: AiTaskTier, effortValue: string): Promise<void> {
    const current = this.taskRoutes[tier]
    if (!current) return
    const trimmed = effortValue.trim()
    const nextEffort = (trimmed.length > 0 ? trimmed : null) as AiReasoningEffort | null
    const route = this.buildTaskRoute(current.provider, current.model, nextEffort, current.contextTier)
    const res = await aiService.setAiTaskRoute(tier, route)
    if (res.success) {
      this.taskRoutes = { ...this.taskRoutes, [tier]: route }
      this.notifyUpdated('routing')
    }
  }

  public async handleTierContextChange(tier: AiTaskTier, contextValue: string): Promise<void> {
    const current = this.taskRoutes[tier]
    if (!current) return
    const trimmed = contextValue.trim()
    const nextContext = trimmed.length > 0 ? trimmed : null
    const route = this.buildTaskRoute(current.provider, current.model, current.reasoningEffort, nextContext)
    const res = await aiService.setAiTaskRoute(tier, route)
    if (res.success) {
      this.taskRoutes = { ...this.taskRoutes, [tier]: route }
      this.notifyUpdated('routing')
    }
  }

  public async handleResetAllRoutes(): Promise<void> {
    const customizedTiers = TASK_TIERS.map(meta => meta.tier).filter(tier => Boolean(this.taskRoutes[tier]?.provider))

    for (const tier of customizedTiers) {
      await this.handleTierProviderChange(tier, '')
    }
  }

  public async handleClearLedger(): Promise<void> {
    const res = await aiService.clearAiLedger()
    if (res.success) {
      this.ledgerEntries = []
      this.expandedEntryIds = new Set()
      this.privacySummary = {
        totalCalls: 0,
        localCalls: 0,
        cloudCalls: 0,
        totalEstimatedTokens: 0,
        localPercentage: 100,
        redactedSecretsCount: 0,
      }
      this.notifyUpdated('ledger')
    }
  }

  private togglePreview(id: number): void {
    const next = new Set(this.expandedEntryIds)
    if (next.has(id)) {
      next.delete(id)
    } else {
      next.add(id)
    }
    this.expandedEntryIds = next
  }

  private setEntryTab(id: number, tab: 'prompt' | 'response'): void {
    this.entryTabs = { ...this.entryTabs, [id]: tab }
  }

  private getEntryTabPayload(entry: AiLedgerEntry, tab: 'prompt' | 'response'): string {
    if (tab === 'prompt') {
      return entry.promptText ?? entry.promptPreview
    }
    if (entry.responseText && entry.responseText.length > 0) {
      return entry.responseText
    }
    if (!entry.success && entry.errorMessage) {
      return entry.errorMessage
    }
    return 'No response recorded.'
  }

  private async copyEntryPayload(entry: AiLedgerEntry, tab: 'prompt' | 'response'): Promise<void> {
    const text = this.getEntryTabPayload(entry, tab)
    try {
      await navigator.clipboard?.writeText(text)
      this.copiedEntryId = entry.id
      setTimeout(() => {
        if (this.copiedEntryId === entry.id) {
          this.copiedEntryId = null
        }
      }, 1500)
    } catch {
      // Clipboard API unavailable in headless or restricted context
    }
  }

  private formatTimestamp(unixSeconds: number): string {
    try {
      return new Date(unixSeconds * 1000).toLocaleTimeString(getAppLocale())
    } catch {
      return String(unixSeconds)
    }
  }

  private renderPrivacyCard() {
    const isPending = !this.routingLoaded && this.privacySummary.totalCalls === 0
    const isLocal = this.isCompletelyLocal()
    const badgeClass = isPending ? 'privacy-badge' : `privacy-badge ${isLocal ? 'local' : 'cloud'}`
    const badgeLabel = isPending ? 'Loading...' : isLocal ? '100% Local' : 'Cloud Routing'
    const { localPct, cloudPct, summaryText } = this.getPrivacyRatio()

    return html`
      <div class="panel-card" id="privacy-guarantee-card">
        <div class="card-header">
          <span class="card-title">Privacy Guarantee & Routing Summary</span>
          <span class=${badgeClass} id="privacy-guarantee-badge"> ${badgeLabel} </span>
        </div>
        <div class="card-subtitle">Live breakdown of local vs. cloud AI execution in this session</div>
        <div class="privacy-ratio-section">
          <div class="privacy-ratio-bar" role="img" aria-label=${`Local ${localPct}%, Cloud ${cloudPct}%`}>
            <div class="privacy-ratio-local" style=${`width: ${localPct}%`}></div>
            <div class="privacy-ratio-cloud" style=${`width: ${cloudPct}%`}></div>
          </div>
          <div class="privacy-ratio-legend">
            <div class="privacy-ratio-legend-items">
              <span class="privacy-ratio-legend-item">
                <span class="privacy-ratio-dot local"></span>
                Local (On-device)
              </span>
              <span class="privacy-ratio-legend-item">
                <span class="privacy-ratio-dot cloud"></span>
                Cloud
              </span>
            </div>
            <span>${summaryText}</span>
          </div>
        </div>
        <div class="summary-stats">
          <div class="stat-box">
            <div class="stat-label">Total Calls</div>
            <div class="stat-value" id="stat-total-calls">${this.privacySummary.totalCalls}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Local Calls</div>
            <div class="stat-value" id="stat-local-calls">${this.privacySummary.localCalls}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Cloud Calls</div>
            <div class="stat-value" id="stat-cloud-calls">${this.privacySummary.cloudCalls}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Est. Tokens</div>
            <div class="stat-value" id="stat-est-tokens">${this.privacySummary.totalEstimatedTokens}</div>
          </div>
        </div>
      </div>
    `
  }

  private renderRoutingCard() {
    return html`
      <div class="panel-card" id="per-task-routing-card">
        ${(() => {
          const customCount = TASK_TIERS.filter(meta => Boolean(this.taskRoutes[meta.tier]?.provider)).length
          const activeProviderInfo = this.activeProvider ? this.providers.find(p => p.providerType === this.activeProvider) : undefined
          const defaultOptionLabel = activeProviderInfo
            ? `Default (${activeProviderInfo.name || aiService.getProviderDisplayName(activeProviderInfo.providerType)})`
            : this.activeProvider
              ? `Default (${aiService.getProviderDisplayName(this.activeProvider)})`
              : 'Default'

          return html`
            <div class="card-header">
              <div class="card-header-left">
                <span class="card-title">Per-Task Model Routing</span>
                ${customCount > 0 ? html`<span class="routing-custom-count">${customCount} customized</span>` : nothing}
              </div>
              ${customCount > 0 ? html` <button type="button" class="small-btn" id="reset-all-routes-btn" @click=${() => this.handleResetAllRoutes()}>Reset all</button> ` : nothing}
            </div>
            <div class="card-subtitle">Route specific AI task tiers to local or cloud models, or leave on Default to use the active provider</div>
            ${TASK_TIERS.map(meta => {
              const route = this.taskRoutes[meta.tier]
              const selectedProvider = route?.provider ?? ''
              const selectedModel = route?.model ?? ''
              const selectedProviderInfo = selectedProvider ? this.providers.find(p => p.providerType === selectedProvider) : undefined
              const trimmedSelectedModel = selectedModel.trim()
              const effectiveModel = this.getEffectiveModel(selectedProviderInfo, trimmedSelectedModel)
              const availableModels: string[] = []
              for (const model of selectedProviderInfo?.models ?? []) {
                const trimmed = model.trim()
                if (trimmed && !availableModels.includes(trimmed)) {
                  availableModels.push(trimmed)
                }
              }
              if (trimmedSelectedModel && !availableModels.includes(trimmedSelectedModel)) {
                availableModels.push(trimmedSelectedModel)
              }

              const selectedEffort = route?.reasoningEffort?.trim() || ''
              const selectedContext = route?.contextTier?.trim() || ''
              const isCopilot = selectedProvider === 'github_copilot'
              const isProbed = selectedProviderInfo?.probed === true
              const copilotCapabilities = isCopilot && effectiveModel ? selectedProviderInfo?.modelCapabilities?.[effectiveModel] : undefined
              const copilotEffortChoices: AcpConfigChoice[] = copilotCapabilities?.effortLevels ?? []
              const copilotContextChoices: AcpConfigChoice[] = copilotCapabilities?.contextTiers ?? []
              const staticEffortPresets = selectedProvider && selectedProvider !== 'ollama' && !isCopilot ? getEffortPresetsForProvider(selectedProvider) : []
              const staticEffortOptions: string[] = [...staticEffortPresets]
              if (selectedEffort && staticEffortOptions.length > 0 && !staticEffortOptions.includes(selectedEffort)) {
                staticEffortOptions.push(selectedEffort)
              }

              const showCopilotEffort = isCopilot && (copilotEffortChoices.length > 0 || (!isProbed && Boolean(selectedEffort)))
              const showStaticEffort = Boolean(selectedProvider) && selectedProvider !== 'ollama' && !isCopilot && staticEffortOptions.length > 0
              const showEffortSelect = showCopilotEffort || showStaticEffort
              const showContextSelect = isCopilot && (copilotContextChoices.length > 0 || (!isProbed && Boolean(selectedContext)))
              const hasSelectedCopilotEffort = Boolean(selectedEffort && copilotEffortChoices.some(c => c.value === selectedEffort))
              const hasSelectedCopilotContext = Boolean(selectedContext && copilotContextChoices.some(c => c.value === selectedContext))
              const defaultEffortLabel = selectedProviderInfo?.selectedReasoningEffort ? `Default (${formatEffortLabel(selectedProviderInfo.selectedReasoningEffort)})` : 'Default effort'
              const defaultContextLabel = selectedProviderInfo?.selectedContextTier ? `Default (${selectedProviderInfo.selectedContextTier})` : 'Default context'
              const isExpanded = Boolean(selectedProvider) && this.expandedTier === meta.tier
              const hasFineTuningOverrides = Boolean(trimmedSelectedModel || selectedEffort || selectedContext)
              const summaryParts: string[] = []
              if (effectiveModel) summaryParts.push(effectiveModel)
              if (showEffortSelect) {
                const eff = selectedEffort || selectedProviderInfo?.selectedReasoningEffort || ''
                if (eff) summaryParts.push(formatEffortLabel(eff))
              }
              if (showContextSelect) {
                const ctx = selectedContext || selectedProviderInfo?.selectedContextTier || ''
                if (ctx) summaryParts.push(ctx)
              }

              return html`
                <div class="tier-row" data-tier=${meta.tier} data-expanded=${isExpanded ? 'true' : 'false'}>
                  <div class="tier-main">
                    <div class="tier-info">
                      <div class="tier-title-row">
                        <span class="tier-name">${meta.label}</span>
                        <span class="tier-badge">${meta.tier}</span>
                      </div>
                      <span class="tier-desc">${meta.description}</span>
                      ${
                        selectedProvider
                          ? html`
                              <span class="tier-active-summary">
                                <span class="tier-active-dot"></span>
                                ${summaryParts.length > 0 ? summaryParts.join(' · ') : 'Using provider defaults'}
                              </span>
                            `
                          : nothing
                      }
                    </div>
                    <div class="tier-controls">
                      <select class="tier-provider-select" data-tier=${meta.tier} aria-label="${meta.label} provider" .value=${selectedProvider} @change=${(e: Event) => this.handleTierProviderChange(meta.tier, (e.target as HTMLSelectElement).value)}>
                        <option value="" ?selected=${!selectedProvider}>${defaultOptionLabel}</option>
                        ${this.providers.map(p => html` <option value=${p.providerType} ?selected=${selectedProvider === p.providerType}>${p.name || aiService.getProviderDisplayName(p.providerType)}</option> `)}
                      </select>
                      ${
                        selectedProvider
                          ? html`
                              <button
                                type="button"
                                class="tier-tune-btn"
                                data-tier=${meta.tier}
                                aria-expanded=${isExpanded ? 'true' : 'false'}
                                aria-controls=${`tier-tuning-${meta.tier}`}
                                title="Configure model, reasoning effort, and context window"
                                @click=${() => {
                                  this.expandedTier = isExpanded ? null : meta.tier
                                }}
                              >
                                ${hasFineTuningOverrides ? html`<span class="tier-tune-dot" aria-hidden="true"></span>` : nothing}
                                <span>Options</span>
                                <svg class="tier-tune-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                                  <path stroke-linecap="round" stroke-linejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
                                </svg>
                              </button>
                              <button type="button" class="tier-reset-btn" data-tier=${meta.tier} title="Reset to Default" aria-label="Reset ${meta.label} to Default" @click=${() => this.handleTierProviderChange(meta.tier, '')}>Reset</button>
                            `
                          : nothing
                      }
                    </div>
                  </div>
                  ${
                    selectedProvider
                      ? html`
                          <div class="tier-tuning-panel" id=${`tier-tuning-${meta.tier}`} data-open=${isExpanded ? 'true' : 'false'} aria-hidden=${isExpanded ? 'false' : 'true'} ?inert=${!isExpanded}>
                            <div class="tier-tuning-inner">
                              <div class="tier-tuning-card">
                                <div class="tier-tuning-grid">
                                  <div class="tier-field">
                                    <label class="tier-field-label" for=${`tier-model-${meta.tier}`}>Model</label>
                                    ${
                                      availableModels.length > 0
                                        ? html`
                                            <select
                                              id=${`tier-model-${meta.tier}`}
                                              class="tier-model-select"
                                              data-tier=${meta.tier}
                                              aria-label="${meta.label} model"
                                              .value=${selectedModel}
                                              @change=${(e: Event) => this.handleTierModelChange(meta.tier, (e.target as HTMLSelectElement).value)}
                                            >
                                              <option value="" ?selected=${!selectedModel}>${selectedProviderInfo?.selectedModel ? `Default (${selectedProviderInfo.selectedModel})` : 'Default model'}</option>
                                              ${availableModels.map(model => html` <option value=${model} ?selected=${selectedModel === model}>${model}</option> `)}
                                            </select>
                                          `
                                        : html`
                                            <input
                                              id=${`tier-model-${meta.tier}`}
                                              type="text"
                                              class="tier-model-input"
                                              data-tier=${meta.tier}
                                              placeholder=${selectedProviderInfo?.selectedModel ? `Default (${selectedProviderInfo.selectedModel})` : 'Model override (optional)'}
                                              .value=${selectedModel}
                                              @change=${(e: Event) => this.handleTierModelChange(meta.tier, (e.target as HTMLInputElement).value)}
                                            />
                                          `
                                    }
                                  </div>
                                  ${
                                    showEffortSelect
                                      ? html`
                                          <div class="tier-field">
                                            <label class="tier-field-label" for=${`tier-effort-${meta.tier}`}>Reasoning Effort</label>
                                            <select
                                              id=${`tier-effort-${meta.tier}`}
                                              class="tier-effort-select"
                                              data-tier=${meta.tier}
                                              aria-label="${meta.label} reasoning effort"
                                              .value=${selectedEffort}
                                              @change=${(e: Event) => this.handleTierEffortChange(meta.tier, (e.target as HTMLSelectElement).value)}
                                            >
                                              <option value="" ?selected=${!selectedEffort}>${defaultEffortLabel}</option>
                                              ${
                                                isCopilot
                                                  ? html`
                                                      ${copilotEffortChoices.map(choice => html` <option value=${choice.value} ?selected=${selectedEffort === choice.value}>${formatAcpChoiceLabel(choice)}</option> `)}
                                                      ${selectedEffort && !hasSelectedCopilotEffort ? html` <option value=${selectedEffort} selected>${formatEffortLabel(selectedEffort)}</option> ` : nothing}
                                                    `
                                                  : staticEffortOptions.map(effort => html` <option value=${effort} ?selected=${selectedEffort === effort}>${formatEffortLabel(effort)}</option> `)
                                              }
                                            </select>
                                          </div>
                                        `
                                      : nothing
                                  }
                                  ${
                                    showContextSelect
                                      ? html`
                                          <div class="tier-field">
                                            <label class="tier-field-label" for=${`tier-context-${meta.tier}`}>Context Window</label>
                                            <select
                                              id=${`tier-context-${meta.tier}`}
                                              class="tier-context-select"
                                              data-tier=${meta.tier}
                                              aria-label="${meta.label} context window"
                                              .value=${selectedContext}
                                              @change=${(e: Event) => this.handleTierContextChange(meta.tier, (e.target as HTMLSelectElement).value)}
                                            >
                                              <option value="" ?selected=${!selectedContext}>${defaultContextLabel}</option>
                                              ${copilotContextChoices.map(choice => html` <option value=${choice.value} ?selected=${selectedContext === choice.value}>${formatAcpChoiceLabel(choice)}</option> `)}
                                              ${selectedContext && !hasSelectedCopilotContext ? html` <option value=${selectedContext} selected>${selectedContext}</option> ` : nothing}
                                            </select>
                                          </div>
                                        `
                                      : nothing
                                  }
                                </div>
                              </div>
                            </div>
                          </div>
                        `
                      : nothing
                  }
                </div>
              `
            })}
          `
        })()}
      </div>
    `
  }

  private renderLedgerCard() {
    return html`
      <div class="panel-card" id="ai-activity-ledger-card">
        <div class="card-header">
          <span class="card-title">AI Privacy & Activity Ledger</span>
          <div class="ledger-actions">
            <button class="small-btn" id="refresh-ledger-btn" @click=${() => this.refreshAll()}>Refresh</button>
            <button class="small-btn" id="clear-ledger-btn" ?disabled=${this.ledgerEntries.length === 0} @click=${() => this.handleClearLedger()}>Clear Ledger</button>
          </div>
        </div>
        <div class="card-subtitle">Every AI request is logged with its provider, route locality, token estimate, latency, and redacted prompt preview</div>
        ${
          this.ledgerEntries.length === 0
            ? html`<div class="empty-ledger">No AI activity recorded in this session.</div>`
            : html`
                <table class="ledger-table">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Feature</th>
                      <th>Tier</th>
                      <th>Provider</th>
                      <th>Locality</th>
                      <th>Tokens</th>
                      <th>Latency</th>
                      <th>Details</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${this.ledgerEntries.map(entry => {
                      const expanded = this.expandedEntryIds.has(entry.id)
                      const activeTab = this.entryTabs[entry.id] ?? 'prompt'
                      const payload = this.getEntryTabPayload(entry, activeTab)
                      return html`
                        <tr class="ledger-row" data-entry-id=${entry.id}>
                          <td>${this.formatTimestamp(entry.timestamp)}</td>
                          <td>${entry.feature}</td>
                          <td>${entry.taskTier}</td>
                          <td>${entry.model ? `${aiService.getProviderDisplayName(entry.providerType)} (${entry.model})` : aiService.getProviderDisplayName(entry.providerType)}</td>
                          <td>
                            <span class="route-pill ${entry.isLocal ? 'local' : 'cloud'}"> ${entry.isLocal ? 'Local' : 'Cloud'} </span>
                          </td>
                          <td>~${entry.estimatedTokens}</td>
                          <td>${entry.durationMs} ms</td>
                          <td>
                            <button class="small-btn toggle-preview-btn" @click=${() => this.togglePreview(entry.id)}>${expanded ? 'Hide' : 'Inspect'}</button>
                          </td>
                        </tr>
                        ${
                          expanded
                            ? html`
                                <tr class="ledger-detail-row" data-detail-entry-id=${entry.id}>
                                  <td colspan="8">
                                    <div class="ledger-detail-panel">
                                      <div class="ledger-detail-header">
                                        <div class="ledger-detail-tabs" role="tablist">
                                          <button
                                            type="button"
                                            role="tab"
                                            aria-selected=${activeTab === 'prompt' ? 'true' : 'false'}
                                            class="ledger-tab-btn ${activeTab === 'prompt' ? 'active' : ''}"
                                            data-tab="prompt"
                                            @click=${() => this.setEntryTab(entry.id, 'prompt')}
                                          >
                                            Prompt
                                          </button>
                                          <button
                                            type="button"
                                            role="tab"
                                            aria-selected=${activeTab === 'response' ? 'true' : 'false'}
                                            class="ledger-tab-btn ${activeTab === 'response' ? 'active' : ''}"
                                            data-tab="response"
                                            @click=${() => this.setEntryTab(entry.id, 'response')}
                                          >
                                            Response
                                          </button>
                                        </div>
                                        <button type="button" class="small-btn copy-payload-btn" @click=${() => void this.copyEntryPayload(entry, activeTab)}>${this.copiedEntryId === entry.id ? 'Copied' : 'Copy'}</button>
                                      </div>
                                      ${activeTab === 'response' && !entry.success && entry.errorMessage ? html`<div class="ledger-error-banner">${entry.errorMessage}</div>` : nothing}
                                      <pre class="ledger-payload">${payload}</pre>
                                    </div>
                                  </td>
                                </tr>
                              `
                            : nothing
                        }
                      `
                    })}
                  </tbody>
                </table>
              `
        }
      </div>
    `
  }

  override render() {
    if (this.viewMode === 'routing') {
      return html` ${this.renderRoutingCard()} ${this.renderPrivacyCard()} `
    }

    if (this.viewMode === 'ledger') {
      return html`${this.renderLedgerCard()}`
    }

    return html` ${this.renderPrivacyCard()} ${this.renderRoutingCard()} ${this.renderLedgerCard()} `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-ai-routing-ledger': GnAiRoutingLedger
  }
}
