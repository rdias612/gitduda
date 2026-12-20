# Gitduda: IA, MCP & Agentes

> Plano apartado do [plano-mestre](gitduda-development-plan.md): os
> **diferenciais do fork** — servidor MCP, integração com provedores de IA,
> agentes e guardrails. Não existem como seções no plano upstream do Gitnado.
>
> **Legenda**: ✅ implementado · 🟡 parcial/em refinamento · 📋 planejado

## 1. Servidor MCP — ✅

O Gitduda expõe operações git como servidor MCP (36+ ferramentas) para
agentes de IA externos: `mcp-server/`, documentação em `docs/mcp-server.md`
e catálogo de ferramentas. Distribuição via winget/scoop; evolução planejada
para **pacote npm consumível via npx** (ponte stdio→HTTP).

## 2. Provedores de IA & Recursos Assistidos — ✅

Integração plugável com provedores de IA (`ai.service.ts`,
`commands/ai.rs`, `services/ai/`), documentada em `docs/ai-providers.md`:
**explain** de commits/diffs (`ai_explain.rs`), **review** assistido
(`ai_review.rs`), **staging sugestivo** (`ai_staging.rs`), índice de
**embeddings** para busca semântica (`embedding_index.rs`) e drawer de IA na
UI (`gn-ai-explain-drawer.ts`).

## 3. Agentes & Sessões — ✅

Sessões de agente com acompanhamento (`agent_sessions.rs`,
`agent-task.service.ts`, `agent-sessions.service.ts`), hooks de agente
(`agent_hooks.rs`) e **cliente MCP embutido** (`mcp_client.rs`) para conectar
o Gitduda a servidores MCP externos.

## 4. Guardrails de Agente & Privacidade — ✅

Camada de proteção contra operações arriscadas iniciadas por agentes
(`guardrail.rs`): bloqueio/confirmação de ações destrutivas, controle do que
agentes podem tocar e política local-first (nada sai da máquina sem
consentimento). Diferencial central da visão do produto.

## Notas de escopo

- Segurança de credenciais/tokens (keychain, storage) é coberta em
  [platform-and-quality.md](platform-and-quality.md).
- Contas de provedores de integração (GitHub etc.) são cobertas em
  [integrations.md](integrations.md).

---

*Doc v1.0 · 13/12/2026 · Parte do plano em [gitduda-development-plan.md](gitduda-development-plan.md)*
