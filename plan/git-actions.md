# Gitduda: Ações Git

> Plano apartado do [plano-mestre](gitduda-development-plan.md): operações de
> modificação de estado do repositório — branches, tags, stash, remotos,
> submódulos, LFS, hooks e gitflow. Não cobre histórico/commits (ver
> [commit-and-history.md](commit-and-history.md)) nem repositórios/workspaces
> (ver [repositories.md](repositories.md)).
>
> **Legenda**: ✅ implementado · 🟡 parcial/em refinamento · 📋 planejado

## 1. Branch Management — ✅

Criar, checkout (com tratamento de mudanças não commitadas), renomear,
deletar (incl. limpeza em massa de branches), tracking upstream e comparação
entre branches (ahead/behind, commits únicos, diff). Extras do fork: **regras
de branch** (`branch_rules.rs`), **limpeza assistida** (`branch_cleanup.rs`),
**stacks de branch** (`stack.rs`) e **restack** (`restack.rs`).

## 2. Tag Management — ✅

Tags lightweight e annotated, criação em HEAD ou commit específico, mensagens,
push (individual/em massa), checkout com aviso de detached HEAD e gerenciamento
pela sidebar com busca e indicadores de tipo.

## 3. Stash Management — ✅

Criar stash (com untracked/ignored, mensagem customizada), aplicar, pop, drop,
preview de conteúdo em diff, criação de branch a partir de stash e
gerenciamento pela sidebar com indicadores de contagem.

## 4. Remote Operations — ✅

Gerenciamento de remotes (adicionar/editar/remover com validação de URL),
fetch com **autofetch em background** (`autofetch_service.rs`), pull
(merge/rebase/auto-stash), push (com force-with-lease e confirmação),
**monitor de transferências** (`transfer_monitor.rs`) e tratamento de erros
de rede.

## 5. Submodule Support — ✅

Adicionar por URL, init (individual/recursivo), update (para commit/branch
traked, com merge/rebase), sync de URLs, remoção completa e visualização de
status (initialized, modified, ahead/behind) com abertura em nova aba.

## 6. Git LFS Support — ✅

Detecção de LFS e do CLI `git-lfs`, wrapper de comandos (libgit2 não cobre
LFS), track/untrack de padrões, fetch/pull/push com progresso, locks e
indicadores de arquivos LFS na UI. Integração pós-clone e pré-push.

## 7. Git Hooks — ✅

Execução manual de hooks (libgit2 não executa hooks): pre-commit, commit-msg,
pre-push, post-*, com captura de output (cores ANSI), duração, tratamento de
falha (bloqueio de operação e opção de skip) e templates. Ver
`commands/hooks.rs`.

## 8. Gitflow Support — ✅

Inicialização do gitflow com prefixos configuráveis (feature/release/hotfix/
support), operações start/finish/publish por tipo de branch e categorização
visual na UI. Ver `commands/gitflow.rs`.

---

*Doc v1.0 · 13/12/2026 · Parte do plano em [gitduda-development-plan.md](gitduda-development-plan.md)*
