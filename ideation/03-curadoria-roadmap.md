# Curadoria Técnica & Roadmap — Gitduda (Issue #35 & Gestão Explícita de SSH/Profiles)

> **Papel**: Tech Lead & Principal Architect (KISS / YAGNI / Fail-Closed)  
> **Escopo**: Avaliação cruzada das 12 propostas (`[PROD-01..04]`, `[ARCH-01..04]`, `[DX-01..04]`) contra a arquitetura real do Gitduda (Tauri 2.0 + Rust + Lit 3, *local-first*, Windows/Linux) e resposta técnica à semente do usuário sobre a Issue #35 e gestão explícita de chaves SSH por repositório.

---

## Seção 1: Síntese do Diagnóstico

1. **O núcleo da Issue #35 já está entregue**: `fetch`, `pull`, `push`, `clone` e `autofetch` já executam fluxo **SSH-first via `git` CLI** com fallback para **Profile HTTPS** (`src-tauri/src/commands/remote/fetch_pull.rs:912-990`, `push.rs:735-770`, `repository.rs:756-850`, `services/autofetch_service.rs:239`), e GitHub/GitLab/Azure DevOps já expandem aliases de `~/.ssh/config`.
2. **Restam 4 lacunas reais da #35**:
   - `sync_refs.rs:127-169` ainda usa `libgit2` (quebra com `~/.ssh/config`, `IdentityFile` customizado e Windows agent).
   - `bitbucket.rs:353-380` não expande aliases SSH via `ssh_config::resolve_canonical_https_url`.
   - `ssh_config.rs:209` checa apenas `SSH_AUTH_SOCK`, causando falso-negativo com o Windows OpenSSH Agent nativo (`\\.\pipe\openssh-ssh-agent`), além de ignorar `Include`, `ProxyJump` e `CertificateFile`.
   - `error-suggestion.service.ts:182-218` colapsa erros distintos de SSH/auth em mensagens genéricas apontando para `open-settings`.
3. **Veredito sobre a ideia do usuário (gestão explícita de se o repositório usa SSH ou não)**:
   - **Altamente recomendada e arquiteturalmente viável sem novas dependências.** Hoje a decisão SSH vs. Profile HTTPS é implícita e duplicada em 4 pontos, sem política *fail-closed* (`SshOnly` / `HttpsProfile`) e sem associação de chave SSH por repositório ou por `UnifiedProfile`.
   - **Ressalva de arquitetura**: antes de expor seleção de chave SSH na UI, é obrigatório blindar a composição do comando SSH (anti-injection), impedir fallback HTTPS em erros de MITM (`Host key verification failed`) e revalidar `remote_allowlist` após expansão de alias.
4. **Nota sobre governança (`AGENTS.md`)**: não há `AGENTS.md`/`GEMINI.md` no repositório; a aderência foi avaliada contra as **invariantes arquiteturais codificadas** do Gitduda: (i) zero telemetria externa + `offline_mode`/`remote_allowlist` em `services/security.rs:46-53`, (ii) zero tokens em transporte plaintext (`http://`/`git://`) e preservação de `core.sshCommand`/`GIT_SSH_COMMAND` do usuário (`commands/remote.rs:511`), e (iii) subprocessos `git`/OpenSSH sempre não-interativos (`stdin=null`, `BatchMode=yes`, `commands/remote.rs:497-514`).

---

## Seção 2: Scorecard Global das Propostas

| ID & Título | Eixo | Impacto (1-5) | Esforço | Risco Arquitetural | Aderência às Invariantes | Veredito |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `[PROD-01]` Política Explícita de Transporte e Chave SSH por Repositório | Produto | 5 | M | Médio | Alta | **FUNDIDA** → `[SYNT-01]` |
| `[PROD-02]` Vinculação de Chave SSH e Alias de Host ao `UnifiedProfile` | Produto | 4 | M | Baixo | Alta | **FUNDIDA** → `[SYNT-01]` |
| `[PROD-03]` Transparência de Autenticação Efetiva & Conversor SSH ↔ HTTPS | Produto | 4 | M | Baixo | Alta | **FUNDIDA** → `[SYNT-02]` |
| `[PROD-04]` Matriz Chaves SSH × Repos e Editor de `~/.ssh/config` | Produto | 2 | G | Alto | Média (risco de corromper config externo) | **DESCARTADA** |
| `[ARCH-01]` Motor Unificado de Política de Transporte & Fail-Closed | Arquitetura | 5 | M | Baixo | Total | **FUNDIDA** → `[SYNT-01]` |
| `[ARCH-02]` Windows OpenSSH Agent, `Include`/`ProxyJump`/`CertificateFile` e Cache | Arquitetura | 5 | M | Baixo | Total | **APROVADA** |
| `[ARCH-03]` Paridade #35: `sync_refs` CLI SSH-First e Bitbucket Alias Expansion | Arquitetura | 5 | M | Baixo | Total | **APROVADA** |
| `[ARCH-04]` Blindagem Anti-Injection, `classify_ssh_failure` e `remote_allowlist` Pós-Expansão | Arquitetura | 5 | M | Baixo | Total | **APROVADA** |
| `[DX-01]` Inspetor de Resolução de Transporte + Telemetria Local de Fallback | DX | 4 | M | Baixo | Total | **FUNDIDA** → `[SYNT-02]` |
| `[DX-02]` Health Check Contextual (`ssh -G` / `ssh -T` / `ssh-agent` / `ls-remote`) | DX | 3 | M | Médio | Média (subprocessos/rede no dialog) | **DESCARTADA** |
| `[DX-03]` Automação de Setup SSH (`core.sshCommand`, SSH↔HTTPS, Signing) | DX | 3 | M | Baixo | Alta | **DESCARTADA** |
| `[DX-04]` Troubleshooting Acionável de Erros SSH/Auth com Deep-Links | DX | 4 | P | Baixo | Total | **APROVADA** |

**Balanço**: `4 aprovadas diretas | 5 fundidas em 2 sintéticas | 3 descartadas` → **6 entregas enxutas no roadmap final**.

---

## Seção 3: Ideias Aprovadas, Refinadas e Sintéticas (Especificação Técnica)

### 1. `[ARCH-03]` Paridade da Issue #35: `sync_refs` via CLI SSH-First e Expansão de Aliases no Bitbucket
- **Veredito**: **APROVADA** (Quick Win — fecha bugs reais remanescentes da #35).
- **Arquitetura de Implementação**:
  - **`sync_refs` CLI SSH-first**: Em `published_refs` (`src-tauri/src/commands/remote/sync_refs.rs:127-169`), quando `ssh_config::is_ssh_remote(&url)` for `true`, substituir `remote.connect_auth` (`:140`) por `git ls-remote --heads` (ou `--tags`) via `run_git_network_command` (`src-tauri/src/commands/remote.rs:409`) com `configure_ssh_non_interactive` (`remote.rs:497`), filtrando entradas `^{}` exatamente como `:144-148`. Para download de objetos ausentes (`:151-167`), substituir `connection.remote().download` por `git fetch --no-tags --no-write-fetch-head -- <remote> <refspecs>`, preservando exclusão mútua via `RemoteOpRegistry` (`services/remote_ops.rs:33-110`) e fallback HTTPS sob a política unificada.
  - **Bitbucket alias expansion**: Em `detect_bitbucket_repo` (`src-tauri/src/commands/bitbucket.rs:365-366`), resolver `ssh_config::resolve_canonical_https_url(url, dirs::home_dir().as_deref())` antes de `parse_bitbucket_url`, alinhando ao padrão de `github.rs:428`, `gitlab.rs:389` e `azure_devops.rs:389`.
- **Escopo**: `M` (2 arquivos + testes unitários; zero dependências).

### 2. `[ARCH-02]` Detecção Nativa do Windows OpenSSH Agent, `Include`/`ProxyJump`/`CertificateFile` e Cache de `~/.ssh/config`
- **Veredito**: **APROVADA** (Quick Win de confiabilidade no alvo primário Windows).
- **Arquitetura de Implementação**:
  - **Windows Agent**: Extrair `is_ssh_agent_available()` em `src-tauri/src/services/ssh_config.rs:206-216`. Em `#[cfg(windows)]`, aceitar `SSH_AUTH_SOCK` **ou** existência do named pipe `\\.\pipe\openssh-ssh-agent` via checagem não-bloqueante; em Unix, confirmar existência do socket apontado por `SSH_AUTH_SOCK`.
  - **Parser seguro e diretivas corporativas**: Em `load_ssh_config` (`ssh_config.rs:284-293`), suportar `Include` (globs simples reaproveitando o matcher wildcard de `ssh_config.rs:410`, limite `MAX_INCLUDE_DEPTH = 8` e `HashSet<PathBuf>` anti-ciclo). Estender `SshHostBlock`/`SshHostConfig` (`ssh_config.rs:12-36`) e `apply_directive` (`ssh_config.rs:295`) com `certificate_files: Vec<PathBuf>` (tratado como credencial válida em `has_configured_ssh_key_with_env:239-282`) e `proxy_jump: Option<String>` (sinalizando que o host requer salto SSH).
  - **Cache leve**: `OnceLock<RwLock<SshConfigCache>>` invalidado por `(PathBuf, mtime, len)` de todos os arquivos lidos (raiz + `Include`s), eliminando releitura a cada ciclo de `autofetch_service.rs:239`.
- **Escopo**: `M` (1–2 arquivos; zero dependências).

### 3. `[DX-04]` Troubleshooting Acionável de Erros SSH/Auth com Classificação Granular e Deep-Links
- **Veredito**: **APROVADA** (Quick Win de UX/DX de menor esforço).
- **Arquitetura de Implementação**:
  - Refinar `src/services/error-suggestion.service.ts:168-218` preservando a guarda `isNetworkOp` (`:176-181`) e propagando `detail: { repoPath: context?.repoPath }` em todos os `CustomEvent`s (padrão anti-stale-tab de `:226-231`):
    1. `host key verification failed` / `remote host identification has changed` → alerta de segurança orientando checar `known_hosts` (nunca sugerir fallback).
    2. `permission denied (publickey)` / `no such identity` → evento `open-ssh-dialog` (abrindo `GnSshDialog` no contexto do repo/host).
    3. Passphrase bloqueada (`enter passphrase` / `load key` / `batchmode`) → ação direta para carregar chave no agente via `add_key_to_agent` (`src-tauri/src/commands/ssh.rs:447-462`).
    4. `could not resolve hostname` / `este host` / `host not found` → evento `open-remote-dialog` para revisar URL/alias.
    5. Bloqueio por `offline_mode` ou `remote_allowlist` (`services/security.rs:46-53`) → distinção clara de política local com atalho para Network/Security em Settings.
  - Adicionar matriz de testes em `src/services/error-suggestion.service.test.ts`.
- **Escopo**: `P` (3–4 arquivos; zero dependências).

### 4. `[ARCH-04]` Blindagem de Segurança SSH (Anti-Injection, Classificação Anti-MITM e `remote_allowlist` Pós-Expansão)
- **Veredito**: **APROVADA** (Pré-requisito de segurança para `[SYNT-01]`).
- **Arquitetura de Implementação**:
  - **Construtor seguro**: `build_safe_ssh_command(key_path: &Path) -> Result<String>` em `src-tauri/src/services/ssh_config.rs` (ou submódulo `ssh_security.rs`) validando arquivo regular existente, rejeitando `\0`/`\r`/`\n` e metacaracteres de shell, normalizando separadores para Git for Windows/OpenSSH e forçando `-o IdentitiesOnly=yes -o BatchMode=yes`. Incluir check leve de permissões (`mode & 0o077 == 0` em Unix) e cabeçalho criptografado (passphrase) sem reter segredos em memória.
  - **Classificação tipada anti-MITM**: Evoluir `is_ssh_auth_failure` (`ssh_config.rs:221-237`) para `classify_ssh_failure(stderr: &str) -> SshFailureClass` (`PublicKeyDenied`, `PassphraseRequired`, `BadKeyPermissions`, `HostKeyVerificationFailed`, `NetworkOrDns`, `Other`). **Regra fail-closed**: apenas `PublicKeyDenied` permite fallback HTTPS em modo `Auto`; `HostKeyVerificationFailed` aborta imediatamente.
  - **Network Gate pós-expansão**: Em `guard_remote_op` (`src-tauri/src/commands/remote.rs:246-262`), quando o remote for SSH, resolver o `HostName` real via `ssh_config::resolve_canonical_https_url` e validá-lo também em `services/security.rs` antes de abrir qualquer subprocesso, impedindo bypass de `remote_allowlist` via alias em `~/.ssh/config`.
- **Escopo**: `M` (4 arquivos; zero dependências).

### 5. `[SYNT-01]` Motor Unificado e Gestão Explícita de Transporte & Chave SSH por Repositório e Profile
- **Origem**: Fusão crítica de `[PROD-01]` + `[PROD-02]` + `[ARCH-01]` (mais guarda leve de exclusão de chave herdada de `[PROD-04]`).
- **Por que é superior às partes isoladas**:
  - Elimina a duplicação da árvore de decisão SSH ↔ HTTPS em 4 arquivos (`fetch_pull.rs`, `push.rs`, `repository.rs`, `autofetch_service.rs`).
  - Resolve o conflito entre mutação silenciosa de `.git/config` (`core.sshCommand`) e gestão reversível no Gitduda: a fonte de verdade da política e da chave fica em `UnifiedProfilesConfig` (com precedência determinística: **override do repositório > Profile > `Auto`**) e é injetada em runtime via `GIT_SSH_COMMAND` seguro (`[ARCH-04]`), **nunca sobrescrevendo** `core.sshCommand` ou `GIT_SSH_COMMAND` configurados manualmente pelo usuário (`commands/remote.rs:511`). Gravação opcional em `core.sshCommand` local só ocorre se o usuário acionar explicitamente essa opção.
- **Arquitetura de Implementação**:
  1. **Modelo retrocompatível (`#[serde(default)]`)**:
     - Em `src-tauri/src/models/unified_profile.rs:234-260` (`UnifiedProfile`) e `src/types/unified-profile.types.ts:90-115`: adicionar `ssh_key_path: Option<String>`, `ssh_host_alias: Option<String>` e `default_transport_mode: Option<RemoteTransportPolicy>` (`Auto` | `SshOnly` | `HttpsProfile`).
     - Em `UnifiedProfilesConfig` (`unified_profile.rs:422-432`): adicionar `repository_transport_overrides: HashMap<String, RepoTransportOverride>` ao lado de `repository_assignments:431`.
  2. **Planejador único fail-closed**:
     - Centralizar `resolve_transport_plan(repo_path, remote_url, policy, has_token) -> (TransportPlan, TransportDecisionReason)` em `src-tauri/src/services/ssh_config.rs`, substituindo `select_ssh_fetch_transport` (`fetch_pull.rs:934`) e a lógica duplicada em `push.rs:746`, `repository.rs:756-850`, `autofetch_service.rs:239` e `sync_refs.rs` (`[ARCH-03]`).
     - `SshOnly` bloqueia `apply_token_credential_helper` (`fetch_pull.rs:891`) em 100% dos casos; `HttpsProfile` exige URL canônica válida e aprovação em `services/security.rs`.
     - Estender `configure_ssh_non_interactive` (`commands/remote.rs:497-514`) para aceitar `effective_ssh_key: Option<&Path>` e aplicar `build_safe_ssh_command` (`[ARCH-04]`) apenas quando não houver `GIT_SSH_COMMAND` no ambiente nem `core.sshCommand` manual.
  3. **UI limpa e guarda de exclusão**:
     - Em `GnRemoteDialog` (`src/components/dialogs/gn-remote-dialog.ts:19`): seletor de política do repositório (`Automático (SSH → Profile)`, `Somente SSH`, `Forçar HTTPS do Profile`) + seletor de chave SSH de `~/.ssh`.
     - Em `GnProfileManagerDialog` (`src/components/dialogs/gn-profile-manager-dialog.ts:19`): bloco opcional "Transporte SSH" (chave padrão, alias `Host` e política padrão).
     - Em `delete_ssh_key` (`src-tauri/src/commands/ssh.rs:513-533`) / `GnSshDialog`: aviso de confirmação simples verificando se a chave está referenciada em `UnifiedProfilesConfig` (`profiles` ou `repository_transport_overrides`).
- **Escopo**: `M/G` (~9 arquivos; zero dependências).

### 6. `[SYNT-02]` Inspetor de Transporte Efetivo, Visibilidade Local de Fallback & Conversor Seguro SSH ↔ HTTPS
- **Origem**: Fusão de `[PROD-03]` + `[DX-01]`.
- **Por que é superior às partes isoladas**:
  - Unifica os comandos redundantes `inspect_remote_transport` (`[PROD-03]`) e `explain_remote_transport` (`[DX-01]`) em uma única chamada read-only que consulta diretamente o planejador de `[SYNT-01]`, garantindo que a explicação exibida na UI seja 100% fiel ao comportamento em runtime.
- **Arquitetura de Implementação**:
  1. **Inspeção read-only**: Comando `inspect_remote_transport(repo_path, remote_name)` em `src-tauri/src/commands/ssh.rs` (ao lado de `resolve_canonical_remote_url:538`), retornando `RemoteTransportResolution`: protocolo, alias expandido (`Host` → `HostName`/`Port`/`User`), origem efetiva da credencial (`manual-core-ssh-command` | `repo-override-key` | `profile-ssh-key` | `ssh-config` | `ssh-agent` | `default-key` | `https-profile-token` | `none`), política ativa, `canonical_https_url` e `suggested_ssh_url`.
  2. **Telemetria 100% local (sem rede, sem segredos)**: Emitir evento Tauri `remote-transport-used` em `fetch_pull.rs:940-989` e `push.rs:735-770` com `{ repoPath, remoteName, effectiveTransport, fallbackReason }`. O frontend exibe um toast informativo discreto quando ocorrer fallback SSH → HTTPS e atualiza um bloco read-only em `GnRepositoryHealthDialog` (`src/components/dialogs/gn-repository-health-dialog.ts:79-81`).
  3. **Badges & Conversor 1-clique**: Em `GnRemoteDialog` (`gn-remote-dialog.ts`), exibir badge de auth efetiva por remote + ação "Converter para HTTPS / SSH" com pré-visualização da URL (respeitando `ssh_host_alias` do Profile e preservando `push_url` separada se configurada). Em `GnRepositoryCard` (`src/components/dashboard/gn-repository-card.ts:13`), exibir chip compacto `SSH`/`HTTPS` com tooltip.
- **Escopo**: `M` (~7 arquivos; zero dependências).

---

## Seção 4: Descartes Fundamentados

1. **`[PROD-04]` Matriz "Chaves SSH × Repositórios" e Editor Guiado de Aliases `~/.ssh/config` — DESCARTADA**
   - **Risco desproporcional**: Editar `~/.ssh/config` do usuário a partir de um parser parcial (que não cobre toda a gramática OpenSSH como `Match`, `CanonicalizeHostname`, comentários inline e blocos de servidores não-Git) cria risco real de corromper conexões SSH externas ao Gitduda, mesmo com backup `.bak`.
   - **YAGNI**: Com `[SYNT-01]` (chave SSH e política por repositório/Profile), o usuário resolve setups multi-conta sem precisar manter `~/.ssh/config` manualmente. O único valor residual (evitar exclusão acidental de chave em uso) foi absorvido como um check trivial em `[SYNT-01]`.
2. **`[DX-02]` Health Check Contextual de Transporte SSH & Fallback (`ssh -G` / `ssh -T` / `ssh-agent` / `ls-remote`) — DESCARTADA**
   - **Sobreposição**: A detecção do Windows OpenSSH Agent e diretivas `Include`/`ProxyJump` é resolvida nativamente em Rust com cache por `[ARCH-02]`, e a explicação do transporte efetivo é coberta por `[SYNT-02]` sem spawnar subprocessos externos.
   - **Risco operacional e UX**: Disparar uma cascata de 3–4 subprocessos externos (`ssh -G`, `ssh -T`, `ssh-add -l`, `git ls-remote`) dentro de `GnRepositoryHealthDialog` gera latência perceptível no Windows (especialmente sob antivírus) e cria risco de tráfego de rede inesperado ao inspecionar saúde local. O `test_ssh_connection` existente em `GnSshDialog` + `[SYNT-02]` atendem o caso com muito menos complexidade.
3. **`[DX-03]` Automação de Setup SSH por Repositório (`core.sshCommand`, Migração SSH↔HTTPS e Vínculo com Assinatura de Commits) — DESCARTADA**
   - **Redundância total no core**: `set_repo_ssh_key` sobrepõe `[SYNT-01]` e `convert_remote_transport` sobrepõe `[SYNT-02]`.
   - **YAGNI na parte residual**: `link_ssh_key_for_signing` duplica uma responsabilidade que `UnifiedProfile.signing_key` já automatiza com `gpg.format=ssh` em `apply_profile_git_config` (`src-tauri/src/commands/unified_profiles.rs:600-659`).

---

## Seção 5: Matriz de Priorização e Roadmap em Mermaid

### Classificação

1. **Quick Wins (Alto Impacto / Baixo–Médio Esforço — Fechamento imediato da #35)**
   - `[DX-04]` Troubleshooting Acionável de Erros SSH/Auth com Deep-Links (`P`)
   - `[ARCH-03]` Paridade #35: `sync_refs` CLI SSH-First + Bitbucket Alias Expansion (`M`, 2 arquivos)
   - `[ARCH-02]` Windows OpenSSH Agent, `Include`/`ProxyJump`/`CertificateFile` e Cache (`M`, 1–2 arquivos)
2. **Médio Prazo (Evolução Estrutural & Segurança — Core da Ideia do Usuário)**
   - `[ARCH-04]` Blindagem Anti-Injection, `classify_ssh_failure` Anti-MITM e `remote_allowlist` Pós-Expansão (`M`)
   - `[SYNT-01]` Motor Unificado e Gestão Explícita de Transporte & Chave SSH por Repo e Profile (`M/G`)
3. **Estratégicas (Diferencial de UX & Observabilidade Local)**
   - `[SYNT-02]` Inspetor de Transporte Efetivo, Visibilidade Local de Fallback & Conversor SSH ↔ HTTPS (`M`)

### Roadmap de Adoção

```mermaid
flowchart LR
    subgraph W1["Fase 1: Quick Wins (Fechamento #35)"]
        DX04["DX-04: Erros SSH/Auth com Deep-Links (P)"]
        ARCH03["ARCH-03: sync_refs CLI + Bitbucket Alias (M)"]
        ARCH02["ARCH-02: Windows Agent + Include/Cache (M)"]
    end

    subgraph W2["Fase 2: Segurança & Gestão Explícita"]
        ARCH04["ARCH-04: Anti-Injection + Anti-MITM + Allowlist (M)"]
        SYNT01["SYNT-01: Política Auto/SshOnly/Https + Chave por Repo e Profile (M/G)"]
    end

    subgraph W3["Fase 3: Transparência & Conversão"]
        SYNT02["SYNT-02: Inspetor de Auth + Aviso Fallback + Conversor SSH/HTTPS (M)"]
    end

    ARCH02 --> ARCH04
    ARCH03 --> SYNT01
    ARCH04 --> SYNT01
    SYNT01 --> SYNT02
    DX04 -.-> SYNT02
```
