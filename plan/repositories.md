# Gitduda: Repositórios & Workspaces

> Plano apartado do [plano-mestre](gitduda-development-plan.md): motor git
> fundamental e gestão de múltiplos repositórios. Não cobre operações de
> branches/tags (ver [git-actions.md](git-actions.md)) nem commits/histórico
> (ver [commit-and-history.md](commit-and-history.md)).
>
> **Legenda**: ✅ implementado · 🟡 parcial/em refinamento · 📋 planejado

## 1. Motor Git Core — ✅

Operações fundamentais sobre repositórios: descoberta (varredura de `.git`,
bare, worktrees, submódulos), init (com templates de .gitignore/.gitattributes,
README, LICENSE), clone (HTTPS/SSH/local, shallow, progresso por fase,
cancelamento), abertura com validação de integridade (objetos, refs, index),
leitura de status e **watch de filesystem** (`watcher_service.rs`) com debounce
e detecção de encoding/line endings/binary. Implementado em
`services/git_service.rs` e `commands/repository.rs`.

## 2. Gestão de Repositórios — ✅

Lista de repositórios recentes com abertura rápida, abas com reordenação e
persistência, bookmarks/favoritos (`commands/bookmarks.rs`), dashboard de
abertura e welcome screen. Drag-and-drop de pasta para abrir, status preview
na lista.

## 3. Workspaces — ✅

Agrupamento de repositórios relacionados (`commands/workspace.rs`), operações
em massa (fetch/pull/status do workspace), visão consolidada de status e
troca rápida entre repositórios. A evolução do layout do workspace em 5
regiões foi guiada por mockups (`mockups/issue-3-workspace/`).

## Notas de escopo

- Diferenças de filesystem entre plataformas (case-sensitivity, CRLF, caminhos
  longos) são tratadas em [platform-and-quality.md](platform-and-quality.md).
- A segurança de credenciais na abertura de remotes é coberta em
  [platform-and-quality.md](platform-and-quality.md) (segurança) e
  [integrations.md](integrations.md) (contas).

---

*Doc v1.0 · 13/12/2026 · Parte do plano em [gitduda-development-plan.md](gitduda-development-plan.md)*
