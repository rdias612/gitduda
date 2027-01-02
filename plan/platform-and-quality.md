# Gitduda: Plataforma & Qualidade

> Plano apartado do [plano-mestre](gitduda-development-plan.md): requisitos
> transversais — multiplataforma, performance, segurança, acessibilidade,
> i18n, auto-update e telemetria.
>
> **Legenda**: ✅ implementado · 🟡 parcial/em refinamento · 📋 planejado · ❌ não previsto (decisão de produto)

## 1. Compatibilidade Multiplataforma — ✅

Diferenças entre Windows/macOS/Linux: case-sensitivity, line endings (CRLF/LF
com detecção e normalização em lote), caminhos longos, symlinks, file locking
com retry exponencial e normalização Unicode (NFC/NFD). Build e empacotamento
cobertos (`packaging/`, `docs/packaging.md`, instaladores winget/scoop/
MSIX Store). A **matriz de testes multiplataforma em CI** entrou em produção
em 13/12/2026 (`.github/workflows/cross-platform.yml`: typecheck, test:infra,
test:contract, unidade no browser e check de line endings em Windows, macOS e
Linux, com paths filter para conter custo de runners).

## 2. Performance & Otimização — ✅

Índices de commit e embeddings (`commit_index.rs`, `embedding_index.rs`),
cache de serviço (`cache.service.ts`), watch com debounce, virtual scrolling
no grafo e diffs grandes, carregamento incremental e autofetch em background.
Manter targets de performance (tempo de abertura, renderização do grafo,
memória) como referência de regressão.

## 3. Segurança — ✅

Armazenamento de credenciais no keychain do SO (`credentials_service.rs`,
`keyring_util.rs`), **gestão de chaves SSH e GPG** (geração/importação/
assinatura — diferencial do fork, ver `commands/ssh.rs`, `commands/gpg.rs` e
`docs/ssh-and-transport.md`), revisão de segurança de tokens/paths
(`security.rs`) e sandbox de caminhos (validação em `path_utils.rs`).

## 4. Acessibilidade — ✅

ARIA, navegação por teclado completa, temas de alto contraste e testes com
screen readers. **Auditoria estruturada concluída em 13/12/2026** (97
componentes varridos, 17 achados: 2 P0, 8 P1, 5 P2, 2 P3; base sólida com
focus-trap em modais, espelho sr-only do grafo e `forced-colors`). **Backlog
quitado em 02/01/2027**: P0 e primeiro lote P1 corrigidos no commit `194320c5`,
guard automatizado `axe-core` E2E adicionado (#77) e fechamento do backlog (#91)
zerando `aria-required-attr`, `nested-interactive` e `select-name`, adicionando
navegação por teclado no menu de contexto de abas e reduzindo o baseline
`axe-core` de 39 para 19 nós residuais (`color-contrast` e
`label-content-name-mismatch`).

## 5. Internacionalização — ✅

i18n via lit-localize com extração e build (`localize:extract`/`localize:build`),
arquivos de tradução versionados e documentação em `docs/localisation.md`;
formatação de datas/números por locale.

## 6. Auto-Update — ✅

Verificação e instalação de atualizações via `@tauri-apps/plugin-updater` e
`update_service.rs`, com canais de release e assinatura de pacotes.

## 7. Analytics & Telemetria — ❌

Decisão de produto: o Gitduda é local-first e privacy-first; **não coleta
telemetria**. Relatórios de erro permanecem locais (output log). Revisitar só
se a visão de produto mudar.

---

*Doc v1.0 · 13/12/2026 · Parte do plano em [gitduda-development-plan.md](gitduda-development-plan.md)*
