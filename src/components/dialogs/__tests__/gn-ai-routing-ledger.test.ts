import { expect, fixture, html, waitUntil } from '@open-wc/testing';
import '../gn-ai-routing-ledger.ts';
import type { GnAiRoutingLedger } from '../gn-ai-routing-ledger.ts';

type MockInvoke = (command: string, args?: unknown) => Promise<unknown>;
let invokedCommands: Array<{ command: string; args?: unknown }> = [];
let mockResponses: Record<string, unknown> = {};

(globalThis as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  invoke: ((command: string, args?: unknown) => {
    invokedCommands.push({ command, args });
    if (command in mockResponses) {
      const value = mockResponses[command];
      return Promise.resolve(
        typeof value === 'function' ? (value as (a?: unknown) => unknown)(args) : value,
      );
    }
    return Promise.resolve(null);
  }) as MockInvoke,
  transformCallback: () => 0,
};

describe('gn-ai-routing-ledger', () => {
  beforeEach(() => {
    invokedCommands = [];
    mockResponses = {
      get_ai_providers: [
        {
          providerType: 'ollama',
          name: 'Ollama',
          available: true,
          probed: true,
          requiresApiKey: false,
          hasApiKey: false,
          endpoint: 'http://localhost:11434',
          models: ['qwen-2.5-coder-7b-q4km'],
          selectedModel: 'qwen-2.5-coder-7b-q4km',
        },
        {
          providerType: 'anthropic',
          name: 'Anthropic Claude',
          available: true,
          probed: true,
          requiresApiKey: true,
          hasApiKey: true,
          endpoint: 'https://api.anthropic.com',
          models: ['claude-haiku-4-5'],
          selectedModel: 'claude-haiku-4-5',
        },
      ],
      get_active_ai_provider: 'ollama',
      get_ai_task_routes: {},
      get_ai_ledger: [
        {
          id: 1,
          timestamp: 1710000000,
          feature: 'commit_message',
          taskTier: 'fast_text',
          providerType: 'ollama',
          model: 'qwen-2.5-coder-7b-q4km',
          isLocal: true,
          promptBytes: 400,
          responseBytes: 80,
          estimatedTokens: 120,
          durationMs: 245,
          success: true,
          errorMessage: null,
          promptPreview: 'diff --git a/src/main.rs b/src/main.rs',
        },
      ],
      get_ai_privacy_summary: {
        totalCalls: 1,
        localCalls: 1,
        cloudCalls: 0,
        totalEstimatedTokens: 120,
        localPercentage: 100,
      },
    };
  });

  it('renders 100% Local privacy badge and ledger entry when all calls are local', async () => {
    const el = await fixture<GnAiRoutingLedger>(
      html`<gn-ai-routing-ledger></gn-ai-routing-ledger>`,
    );
    await el.refreshAll();
    await el.updateComplete;

    const badge = el.shadowRoot!.querySelector('#privacy-guarantee-badge');
    expect(badge).to.exist;
    expect(badge!.textContent!.trim()).to.equal('100% Local');

    const rows = el.shadowRoot!.querySelectorAll('.ledger-row');
    expect(rows.length).to.equal(1);
    expect(rows[0].textContent).to.include('commit_message');
    expect(rows[0].textContent).to.include('~120');
  });

  it('updates task route when user selects a provider for a tier', async () => {
    const el = await fixture<GnAiRoutingLedger>(
      html`<gn-ai-routing-ledger></gn-ai-routing-ledger>`,
    );
    await el.refreshAll();
    await el.updateComplete;

    await el.handleTierProviderChange('reasoning_merge', 'anthropic');
    await el.updateComplete;

    const setRouteCall = invokedCommands.find((c) => c.command === 'set_ai_task_route');
    expect(setRouteCall).to.exist;
    expect(setRouteCall!.args).to.deep.equal({
      tier: 'reasoning_merge',
      route: { provider: 'anthropic', model: null },
    });
  });

  it('clears the ledger when Clear Ledger button is clicked', async () => {
    const el = await fixture<GnAiRoutingLedger>(
      html`<gn-ai-routing-ledger></gn-ai-routing-ledger>`,
    );
    await el.refreshAll();
    await el.updateComplete;

    const clearBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('#clear-ledger-btn');
    expect(clearBtn).to.exist;
    await el.handleClearLedger();
    await el.updateComplete;

    const clearCall = invokedCommands.find((c) => c.command === 'clear_ai_ledger');
    expect(clearCall).to.exist;
    expect(el.ledgerEntries.length).to.equal(0);
  });

  it('stacks tier info above provider pills without overlap or horizontal overflow', async () => {
    mockResponses.get_ai_providers = [
      { providerType: 'ollama', name: 'Ollama', available: true, probed: true, requiresApiKey: false, hasApiKey: false, endpoint: 'http://localhost:11434', models: [], selectedModel: null },
      { providerType: 'lm_studio', name: 'LM Studio', available: false, probed: true, requiresApiKey: false, hasApiKey: false, endpoint: 'http://localhost:1234', models: [], selectedModel: null },
      { providerType: 'openai', name: 'OpenAI', available: false, probed: true, requiresApiKey: true, hasApiKey: false, endpoint: 'https://api.openai.com', models: [], selectedModel: null },
      { providerType: 'anthropic', name: 'Anthropic Claude', available: true, probed: true, requiresApiKey: true, hasApiKey: true, endpoint: 'https://api.anthropic.com', models: [], selectedModel: null },
      { providerType: 'github_copilot', name: 'GitHub Copilot CLI', available: false, probed: true, requiresApiKey: false, hasApiKey: false, endpoint: 'https://api.githubcopilot.com', models: [], selectedModel: null },
      { providerType: 'google', name: 'Google Gemini', available: false, probed: true, requiresApiKey: true, hasApiKey: false, endpoint: 'https://generativelanguage.googleapis.com', models: [], selectedModel: null },
    ];

    const wrapper = await fixture<HTMLDivElement>(
      html`<div style="width: 560px;"><gn-ai-routing-ledger></gn-ai-routing-ledger></div>`,
    );
    const el = wrapper.querySelector('gn-ai-routing-ledger') as GnAiRoutingLedger;
    await el.refreshAll();
    await el.updateComplete;

    const card = el.shadowRoot!.querySelector<HTMLElement>('#per-task-routing-card')!;
    const cardRect = card.getBoundingClientRect();
    const tierRows = Array.from(el.shadowRoot!.querySelectorAll<HTMLElement>('.tier-row'));
    expect(tierRows.length).to.equal(3);

    for (const row of tierRows) {
      const infoRect = row.querySelector<HTMLElement>('.tier-info')!.getBoundingClientRect();
      const controlsRect = row.querySelector<HTMLElement>('.tier-controls')!.getBoundingClientRect();

      expect(controlsRect.top).to.be.at.least(infoRect.bottom);
      expect(infoRect.width).to.be.greaterThan(cardRect.width * 0.7);

      const pills = Array.from(row.querySelectorAll<HTMLElement>('.tier-provider-btn'));
      expect(pills.length).to.equal(7);
      for (const pill of pills) {
        const pillRect = pill.getBoundingClientRect();
        expect(pillRect.right).to.be.at.most(cardRect.right + 1);
      }
    }
  });

  it('does not invoke get_ai_providers or get_active_ai_provider when managedByParent is true', async () => {
    const el = await fixture<GnAiRoutingLedger>(
      html`<gn-ai-routing-ledger .managedByParent=${true}></gn-ai-routing-ledger>`,
    );
    await el.refreshAll();
    await el.updateComplete;

    expect(invokedCommands.some((c) => c.command === 'get_ai_providers')).to.be.false;
    expect(invokedCommands.some((c) => c.command === 'get_active_ai_provider')).to.be.false;
    expect(invokedCommands.some((c) => c.command === 'get_ai_task_routes')).to.be.true;
    expect(invokedCommands.some((c) => c.command === 'get_ai_ledger')).to.be.true;
    expect(invokedCommands.some((c) => c.command === 'get_ai_privacy_summary')).to.be.true;
  });

  it('shows Loading... instead of 100% Local on #privacy-guarantee-badge before routing data loads', async () => {
    let resolveSummary!: (value: unknown) => void;
    const pendingSummary = new Promise((resolve) => {
      resolveSummary = resolve;
    });
    mockResponses.get_ai_privacy_summary = () => pendingSummary;
    mockResponses.get_ai_ledger = [];

    const el = await fixture<GnAiRoutingLedger>(
      html`<gn-ai-routing-ledger .managedByParent=${true}></gn-ai-routing-ledger>`,
    );
    await el.updateComplete;

    const badge = el.shadowRoot!.querySelector('#privacy-guarantee-badge');
    expect(badge).to.exist;
    expect(badge!.textContent!.trim()).to.equal('Loading...');
    expect(badge!.textContent).to.not.include('100% Local');
    expect(badge!.classList.contains('local')).to.be.false;

    resolveSummary({
      totalCalls: 0,
      localCalls: 0,
      cloudCalls: 0,
      totalEstimatedTokens: 0,
      localPercentage: 100,
    });

    await waitUntil(
      () =>
        el.shadowRoot?.querySelector('#privacy-guarantee-badge')?.textContent?.trim() ===
        '100% Local',
      'privacy badge did not transition from Loading... once routing data loaded',
    );
    expect(el.shadowRoot!.querySelector('#privacy-guarantee-badge')!.classList.contains('local')).to
      .be.true;
  });
});
