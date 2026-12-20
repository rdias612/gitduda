# Gitduda: Plano de Desenvolvimento

## Cliente Git GUI completo, open-source e multiplataforma

> **Origem**: equivalente adaptado do `plan/gitnado-development-plan.md` do projeto
> upstream [hegsie/gitnado](https://github.com/hegsie/gitnado), recalibrado para a
> realidade do Gitduda (fork em estado avançado, v1.3.0).
>
> **Como usar**: este é o plano-mestre — fundamentos, índice dos documentos
> apartados e gestão do projeto. Cada domínio funcional tem **documento próprio**
> em `plan/` (veja o Mapa de Documentos, seção 5). Planos de feature pontuais
> ficam em `plans/` e especificações em `spec/` (algumas features têm plan
> em ambos os diretórios).
>
> **Legenda**: ✅ implementado · 🟡 parcial/em refinamento · 📋 planejado · ❌ não previsto (decisão de produto)

---

## Sumário

1. [Visão do Projeto](#1-visão-do-projeto)
2. [Stack Tecnológica](#2-stack-tecnológica)
3. [Arquitetura](#3-arquitetura)
4. [Análise de Riscos Técnicos e Decisões](#4-análise-de-riscos-técnicos-e-decisões)
5. [Mapa de Documentos](#5-mapa-de-documentos)
6. [Fases de Desenvolvimento (Roadmap)](#6-fases-de-desenvolvimento-roadmap)
7. [Estratégia de Testes](#7-estratégia-de-testes)
8. [Documentação](#8-documentação)
- [Apêndice A — Mapeamento com o plano do Gitnado](#apêndice-a--mapeamento-com-o-plano-do-gitnado)

---

## 1. Visão do Projeto — ✅

Cliente Git GUI open-source, gratuito e multiplataforma (Windows, macOS,
Linux), herdado do Gitnado e evoluído com diferenciais próprios. Contém:
plataformas-alvo e formatos de empacotamento (winget, scoop, MSIX/Store),
licença, princípios (privacy-first, local-first, offline-capable, acessível)
e os diferenciais do README (SSH keys embutidas, guardrails de agente, AI
plugável e servidor MCP). Este item ancora todas as decisões do plano.

## 2. Stack Tecnológica — ✅

Stack herdada e confirmada do Gitnado: **Tauri 2 + Rust** (backend) e
**Lit 3 + TypeScript 5 + Zustand** (frontend), com xterm (terminal), Shiki
(realce de sintaxe), lit-localize (i18n), Vite e Playwright. Versões vigentes
em `package.json` e `src-tauri/Cargo.toml`; Node >= 24 exigido.

## 3. Arquitetura — ✅

Arquitetura em camadas: UI (Web Components `gn-*` em `src/components`), estado
(stores Zustand em `src/stores`), camada IPC, backend Rust (`src-tauri/src` com
`commands/`, `services/`, `models/`), motor git (libgit2 via `git2-rs` + fallback
CLI), integrações e persistência. Estrutura de diretórios real inclui
`mcp-server/`, `e2e/`, `site/` e `packaging/`. Manter documentação sincronizada
com o código.

## 4. Análise de Riscos Técnicos e Decisões — ✅

Registro das decisões de maior risco, herdadas do Gitnado e validadas em
produção: renderização híbrida Canvas + DOM do grafo, limitações do libgit2
(rebase interativo, LFS e hooks via CLI/wrapper), compatibilidade de
filesystem entre plataformas (CRLF, case-sensitivity, caminhos longos) e
decisões locais do fork (device flow OAuth, guardrails de agente, isolamento
de credenciais). Seção de registro histórico; manter matriz
risco/severidade/mitigação atualizada.

## 5. Mapa de Documentos

Cada domínio funcional tem documento próprio em `plan/`, com escopo em alto
nível, status por área e referências de código:

| Documento | Escopo | Status agregado |
|-----------|--------|-----------------|
| [repositories.md](repositories.md) | Motor git core, gestão de repositórios (recentes/abas/dashboard), workspaces | ✅ |
| [git-actions.md](git-actions.md) | Ações sobre branches, tags, stash, remotos, submódulos, LFS, hooks, gitflow | ✅ |
| [commit-and-history.md](commit-and-history.md) | Commits, staging, diff/blame, merge e conflitos, rebase, histórico de arquivos, undo/redo, busca | 🟡 |
| [integrations.md](integrations.md) | Forjas (GitHub/GitLab/Bitbucket/Azure/Jira), PRs, issue trackers, perfis e contas | ✅ |
| [ai-and-mcp.md](ai-and-mcp.md) | Servidor MCP, provedores de IA, agentes, guardrails — diferenciais do fork | ✅ |
| [ui-and-ux.md](ui-and-ux.md) | Componentes de UI, grafo de commits, temas, atalhos, notificações, terminal, editores, configurações | ✅ |
| [platform-and-quality.md](platform-and-quality.md) | Multiplataforma, performance, segurança, acessibilidade, i18n, auto-update, telemetria | 🟡 |

## 6. Fases de Desenvolvimento (Roadmap)

O plano do Gitnado definia fases greenfield (POC → Fundação → Lançamento); o
Gitduda **já as consumiu**: está em fase de **consolidação e diferenciação**.
O roadmap vigente é guiado pelas issues abertas:

| Item | Estado (20/12/2026) |
|------|---------------------|
| #55 discard hunk | ✅ Implementado (`0ba5b6b`, `11b04b9`); issue aberta, follow-up no #59 |
| #57 contas Git do sistema | ✅ Implementado (`b4a0407`→`4fb1b1a`), em `origin/main`; issue aberta |
| #30 atualizar documentação | ✅ Concluído (`fc03787`, `765d684`); issue aberta |
| Acessibilidade | 🟡 Auditoria concluída (17 achados); correções P0/P1 aplicadas, P2/P3 pendentes |
| Matriz CI multiplataforma | ✅ `.github/workflows/cross-platform.yml` (Windows/macOS/Linux), `2622055` |
| #33 refactor landing page | ✅ Implementado (`02d1e2e`→`6a61975`); issue aberta |
| #56 rebase UX polish | ✅ Critérios de aceitação verificados; issue aberta |
| #63 seletor de workspace em duas etapas | 🟡 Em desenvolvimento (etapas 1–5 commitadas) |
| #62 push recusado pelo servidor | 🟡 Em desenvolvimento (etapa 3 commitada) |
| #61 redimensionar painel do terminal | 🟡 Em desenvolvimento (etapas 2–3 commitadas) |
| #28 UDs do Jira no commit | 🚧 Bloqueado: exige serviço de troca de código OAuth 3LO (client_secret no servidor) |
| #58, #60, #64, #65 | 📋 Abertas: annotations MCP, seleção de shell, branches recentes no grafo, build do backend |
| Empacotamento MCP via npx | 📋 Implementado; falta publicar no npm |

## 7. Estratégia de Testes — ✅

Cobertura em três camadas: **unit/contract** (`node --test` para scripts e
infra MCP, web-test-runner + @open-wc para componentes Lit), **typecheck/lint**
(tsc strict, ESLint, clippy/fmt no Rust) e **E2E** (Playwright em `e2e/`).
Deve incluir suítes de repos sintéticos para edge cases (case conflicts, line
endings, paths longos, LFS) herdadas do plano upstream e targets de
performance do grafo. Infraestrutura ativa; ampliar matriz de plataformas e
benchmarks é o gap.

## 8. Documentação — ✅

Documentação de usuário e desenvolvedor: `docs/` (ai-providers, mcp-server,
oauth-setup, packaging, ssh-and-transport, localisation, website), README,
CONTRIBUTING e site (`site/`). Sincronizada em 13/12/2026 com as entregas
recentes (#30: escopos do sign-in GitHub, status de chave pública no GitHub,
input `build_macos`, System Git Accounts) e a landing page verificada
visualmente (#33, implementada nos commits `02d1e2e`→`6a61975`).

---

## Apêndice A — Mapeamento com o plano do Gitnado

A divisão em documentos apartados preserva a rastreabilidade com as 44 seções
do plano upstream. Faixas de mapeamento:

| Seções do Gitnado | Documento no Gitduda |
|-------------------|----------------------|
| 1–4 (fundamentos), 43–45 (fases, testes, docs) | Este documento |
| 5 (motor git), 9 (repositórios), 27 (workspaces) | [repositories.md](repositories.md) |
| 10 (branches), 16–22 (stash→gitflow) | [git-actions.md](git-actions.md) |
| 11–15 (commits→rebase), 23 (busca), 34–36 (histórico, undo) | [commit-and-history.md](commit-and-history.md) |
| 24–26 (integrações, PRs, issues), 28 (perfis) | [integrations.md](integrations.md) |
| 7–8 (UI, grafo), 29–33 (settings→terminal), 34 (editores) | [ui-and-ux.md](ui-and-ux.md) |
| 6 (multiplataforma), 37–42 (perf→telemetria) | [platform-and-quality.md](platform-and-quality.md) |

Diferenças de conteúdo: fases greenfield → fase única de consolidação; backlog
exaustivo → status real por área; IA/MCP/SSH/guardrails não existem no plano
upstream (ver [ai-and-mcp.md](ai-and-mcp.md)); telemetria opt-in → não previsto
(privacy-first).

---

*Documento v2.0 · 13/12/2026 · Derivado do plano upstream CC BY-SA 4.0 (hegsie/gitnado)*
