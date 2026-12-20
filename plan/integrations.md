# Gitduda: Integrações, PRs & Contas

> Plano apartado do [plano-mestre](gitduda-development-plan.md): forjas de
> código (GitHub, GitLab, Bitbucket, Azure DevOps), Jira, pull requests,
> issue trackers e gestão de perfis/contas. O lado IA/MCP das integrações é
> coberto em [ai-and-mcp.md](ai-and-mcp.md).
>
> **Legenda**: ✅ implementado · 🟡 parcial/em refinamento · 📋 planejado

## 1. Hub de Integrações — ✅

Integrações com **GitHub** (incl. GitHub App e OAuth device flow), **GitLab**,
**Bitbucket**, **Azure DevOps** e **Jira**, com autenticação por provedor
(`oauth.rs`, `github_app.rs`, `provider_http.rs`), suporte a múltiplas contas
e testes de conexão.

## 2. Pull Request Management — ✅

Listar, criar e comentar em PRs via GitHub (`commands/github.rs`), visualização
de conversa/commits/arquivos, templates de PR (`pr_templates.rs`) e ações
rápidas na sidebar. Escopo mais profundo nos demais provedores conforme
demanda.

## 3. Issue Tracking Integration — ✅

Integração multi-provedor de issue trackers (`issue-tracker.service.ts`,
`issue-trackers/`), auto-linking de issues em commits e branches, visualização
de issues atribuídas e ações rápidas. Refinamento em aberto: sugestão de UDs
do Jira no painel de commit (#28).

## 4. Profile & Account System — ✅

Perfis unificados de identidade git (`unified_profiles.rs`), gestão de
múltiplas contas por provedor de integração e troca de conta.
**Contas Git do sistema implementadas em 13/12/2026** (issue #57 — commits
`b4a0407`→`4fb1b1a`): provedores CLI extensíveis no backend
(`system_cli_accounts.rs`), comandos Tauri com timeout e senha nunca
serializada (`system_accounts.rs`), dialog `gn-system-accounts-dialog` com
login Web/Device-Flow/PAT e importação para Perfis.

## Notas de escopo

- Chaves SSH e GPG (geração/importação/assinatura) são cobertas em
  [platform-and-quality.md](platform-and-quality.md) (segurança).
- Credenciais de agente de IA e provedores LLM são cobertas em
  [ai-and-mcp.md](ai-and-mcp.md).

---

*Doc v1.0 · 13/12/2026 · Parte do plano em [gitduda-development-plan.md](gitduda-development-plan.md)*
