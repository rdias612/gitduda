# Gitduda: Commits, Diff & Histórico

> Plano apartado do [plano-mestre](gitduda-development-plan.md): criação de
> commits, staging, visualização de mudanças (diff/blame), merge/rebase,
> histórico e operações reversíveis. Não cobre branches/tags (ver
> [git-actions.md](git-actions.md)).
>
> **Legenda**: ✅ implementado · 🟡 parcial/em refinamento · 📋 planejado

## 1. Commit Operations — ✅

Criação/amend de commits, co-autors, override de autor/data, assinatura GPG,
templates (repositório/global/custom), histórico de mensagens e suporte a
conventional commits. Integração de issue trackers na mensagem (auto-linking
multi-provedor). Refinamento em aberto: sugestão de UDs do Jira no painel de
commit (#28).

## 2. Staging & Working Directory — ✅

Stage/unstage por arquivo, hunk e linha; preview de mudanças staged; discard
com confirmação e backup opcional; operações de arquivo (criar, renomear,
ignorar, assume-unchanged). **Discard por hunk no menu de contexto**
implementado e verificado em 13/12/2026 (issue #55 — commits `0ba5b6b`,
`11b04b9`; `git apply --reverse` no worktree preservando staging parcial).

## 3. Diff & Blame — ✅

Diff split/unified com realce via Shiki, word-level diff, navegação por hunks,
opções de whitespace, diff de imagens (`gn-image-diff.ts`), blame navegável
(`gn-blame-view.ts`) com detecção de linhas movidas/copiadas, abertura em
difftool externo e diff virtualizado para arquivos grandes
(`diff-virtual-scroll.ts`).

## 4. Merge & Resolução de Conflitos — ✅

Merge (ff/no-ff/squash), preview do resultado, detecção de conflitos
(`merge_detection.rs`), **merge editor 3-way embutido** (`gn-merge-editor.ts`),
integração com merge tools externos, resolução por arquivo/hunk e
continuação/abort.

## 5. Rebase Operations — 🟡

Rebase padrão e interativo (rewrite via CLI com bypass de editor), squash,
restack, reordenação drag-and-drop, reword com subject/body separados e
progresso por passo. O polimento de UX do diálogo (#56) está implementado; a issue segue
aberta.

## 6. Busca & Filtros — ✅

Busca avançada de commits (mensagem, autor, SHA, data, conteúdo de diff),
índice de busca (`search_index.rs`), filtros do grafo (autor, data, caminho,
mensagem) e busca de arquivos com dialog dedicado (`gn-search-dialog.ts`).

## 7. File History & Timeline — ✅

Histórico cronológico de arquivo (`gn-file-history.ts`), comparação entre
versões, checkout de arquivo em commit específico, blame em qualquer versão e
painel de analytics de atividade (`gn-analytics-panel.ts`).

## 8. Undo/Redo System — ✅

Undo de operações destrutivas via reflog, **checkpoints** automáticos
(`checkpoint.rs`), pilha de redo, painel de ações recentes e confirmação para
operações destrutivas. Ver `commands/undo.rs` e `commands/reflog.rs`.

---

*Doc v1.0 · 13/12/2026 · Parte do plano em [gitduda-development-plan.md](gitduda-development-plan.md)*
