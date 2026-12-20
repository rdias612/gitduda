# Gitduda: UI & UX

> Plano apartado do [plano-mestre](gitduda-development-plan.md): componentes
> de interface, grafo de commits, temas, atalhos, notificações, terminal,
> editores e configurações.
>
> **Legenda**: ✅ implementado · 🟡 parcial/em refinamento · 📋 planejado

## 1. Componentes de UI — ✅

Layout principal em regiões (toolbar, sidebar, grafo central, painel inferior
de diff/commit, status bar), sistema de painéis redimensionáveis, biblioteca
de componentes comuns (prefixo `gn-`), dialogs modais, dashboard e welcome
screen. Implementado em `src/components/{panels,sidebar,dialogs,toolbar,
common,dashboard,welcome}`.

## 2. Grafo de Commits — ✅

Motor de visualização do histórico: algoritmo de lanes otimizado para git
(O(n), determinístico, primeira linhagem como lane 0), renderização híbrida
Canvas + DOM, virtual scrolling, hit testing com índice espacial, colunas
customizáveis e navegação por teclado. Refinamentos de espaçamento/coluna de
hash em `spec/espacamento-grafo-e-coluna-hash.md`.

## 3. Configurações & Preferências — ✅

Configurações de aplicação, comportamentos padrão (pull/push/fetch), diff,
commits, IA, ferramentas externas e settings por repositório, via
`gn-settings-dialog.ts`, com persistência e sincronização de versão.

## 4. Temas — ✅

Temas claro/escuro/sistema com design tokens (CSS custom properties), realce
de sintaxe coerente com o tema e persistência de preferências.

## 5. Atalhos & Command Palette — ✅

Atalhos globais e contextuais (`keyboard.service.ts`) + **command palette**
(`palette-commands.ts`) para acesso rápido a comandos — recurso além do
escopo do plano original do Gitnado.

## 6. Notificações — ✅

Toasts in-app (`notification.service.ts`) com categorias e duração +
notificações nativas do SO (plugin `@tauri-apps/plugin-notification`).

## 7. Terminal Integrado — ✅

Terminal embutido (xterm.js) com **PTY real** no backend (`pty.rs`),
múltiplas abas, working directory do repositório, detecção de mudanças de
estado git e refresh da UI, além de terminal externo configurável.

## 8. Integração com Editores — ✅

Abrir arquivo/repositório/diff em editores externos, difftool configurável,
detecção de editores instalados e atalho dedicado
(`spec/atalho-abrir-editor.md`).

## Notas de escopo

- Acessibilidade (ARIA, navegação por teclado, alto contraste) é tratada em
  [platform-and-quality.md](platform-and-quality.md).
- A estrutura do workspace em 5 regiões é detalhada em
  [repositories.md](repositories.md).

---

*Doc v1.0 · 13/12/2026 · Parte do plano em [gitduda-development-plan.md](gitduda-development-plan.md)*
