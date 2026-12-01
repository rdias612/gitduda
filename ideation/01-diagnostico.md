# Diagnóstico Arquitetural — Gitduda (Modo Brownfield · Foco Issue #35 & Gestão SSH/Profiles)

## Camada 1 — Ficha Técnica Arquitetural

- **Propósito & Stack**: Cliente Git desktop *local-first* com zero telemetria, construído em **Tauri 2.0 + Rust** (`src-tauri/src/`) e **Lit 3 + TypeScript** (`src/`), alvo primário Windows (x64) e Linux (`README.md:19,113-114`). Sem `AGENTS.md`/`GEMINI.md` no repositório; invariantes de segurança e UX são regidos pelos próprios módulos de guarda.
- **Arquitetura de Operações Remotas & Transporte**:
  - `src-tauri/src/services/ssh_config.rs:1-293` — Parser de `~/.ssh/config` (`Host`, `HostName`, `User`, `Port`, `IdentityFile`, `IdentitiesOnly`), resolução de URL canônica HTTPS (`resolve_canonical_https_url:160`), detecção de chave configurada (`has_configured_ssh_key:206`) e classificação de falha de auth SSH (`is_ssh_auth_failure:221`).
  - `src-tauri/src/commands/remote.rs:246-274,409-514` — `guard_remote_op`, `run_git_network_command` e `configure_ssh_non_interactive` (injeta `GIT_SSH_COMMAND="ssh -o BatchMode=yes"` apenas se `GIT_SSH_COMMAND` e `core.sshCommand` não estiverem definidos).
  - `src-tauri/src/commands/remote/fetch_pull.rs:912-990`, `push.rs:735-770`, `repository.rs:756-850`, `services/autofetch_service.rs:239` — Já executam fluxo **SSH-first via `git` CLI** com fallback para **Profile HTTPS** (`SshFetchTransportPlan`).
  - `src-tauri/src/services/remote_ops.rs:33-110` — Exclusão mútua por repositório (`RemoteOpRegistry`) para `Fetch`, `Pull`, `Push` e `SyncRefs`.
- **Credenciais, SSH & Profiles**:
  - `src-tauri/src/commands/ssh.rs:117-540` — Lista/gera/deleta chaves em `~/.ssh`, lê `core.sshCommand` global, testa conexão SSH (`test_ssh_connection`), `ssh-add -l`, e expõe `resolve_canonical_remote_url:538`.
  - `src-tauri/src/models/unified_profile.rs:44-61,234-260,431` — **Profiles v3** (`UnifiedProfile`: `git_name`, `git_email`, `signing_key`, `url_patterns`, `default_accounts`), **IntegrationAccounts globais** e `repository_assignments: HashMap<String, String>`. Já aplica `gpg.format=ssh` automaticamente quando a `signing_key` é SSH (`commands/unified_profiles.rs:593-656`).
  - `src-tauri/src/services/security.rs:46-53` — Network gate backend (`offline_mode`, `remote_allowlist`) espelhando o frontend (`src/services/git/shared.ts:641-647`, nunca envia tokens em transporte plaintext `http://`/`git://`).
- **UI relevante**: `gn-ssh-dialog.ts` (chaves globais: listar/gerar/testar), `gn-remote-dialog.ts` (CRUD de remotes), `gn-credentials-dialog.ts` (credenciais armazenadas), `gn-profile-manager-dialog.ts` (identidade + contas + `url_patterns`), `gn-repository-health-dialog.ts` (saúde/manutenção do repo), `src/services/error-suggestion.service.ts:168-218` (sugestões de erro com ações).
- **Restrições Inegociáveis**:
  1. Zero telemetria; todo acesso de rede deve respeitar `offline_mode` e `remote_allowlist` no frontend e no backend (`security.rs:1-25`).
  2. Tokens de Profile nunca trafegam em `http://`/`git://` (`shared.ts:641`) nem sobrescrevem `core.sshCommand`/`GIT_SSH_COMMAND` do usuário (`remote.rs:511`).
  3. Interações com `git`/OpenSSH devem ser não-interativas (`stdin=null`, `BatchMode=yes`) para evitar travamento de processos (`remote.rs:493-513`).

## Camada 2 — Estado Atual, Dores, Lacunas e Oportunidades Latentes

### 1. O que já existe (Núcleo da #35 já implementado)
- `fetch`, `pull`, `push`, `clone` e `autofetch` já usam `git` CLI para remotes SSH com prioridade SSH → fallback Profile HTTPS (`fetch_pull.rs:912-990`, `push.rs:735-770`, `repository.rs:756-850`, `autofetch_service.rs:239`).
- Expansão de aliases `~/.ssh/config` já funciona para auto-detecção de Profile e provedores GitHub (`github.rs:428`), GitLab (`gitlab.rs:389`) e Azure DevOps (`azure_devops.rs:389`).

### 2. Lacunas Técnicas Reais (Bugs / Inconsistências Remanescentes da #35)
- **`sync_refs` ficou fora da #35**: `src-tauri/src/commands/remote/sync_refs.rs:139-162` ainda usa `libgit2` (`remote.connect_auth` + `credentials_service::get_callbacks_with_deadline`), falhando com aliases de `~/.ssh/config`, `IdentityFile` customizado e sem fallback HTTPS.
- **Bitbucket ficou fora da expansão SSH**: Diferente de GitHub/GitLab/ADO, `src-tauri/src/commands/bitbucket.rs` não chama `ssh_config::resolve_canonical_https_url`.
- **Detecção de `ssh-agent` incompleta no Windows**: `ssh_config.rs:209` verifica apenas `SSH_AUTH_SOCK`, mas o OpenSSH Agent nativo do Windows usa named pipe (`\\.\pipe\openssh-ssh-agent`) sem `SSH_AUTH_SOCK`, podendo causar falso-negativo em `has_configured_ssh_key` e fallback HTTPS prematuro.
- **Parser `~/.ssh/config` parcial**: `ssh_config.rs:64-118` ignora `Include`, `ProxyJump`, `CertificateFile` e blocos `Match`; `has_core_ssh_command:184-198` só checa se a string não é vazia, sem inspecionar qual chave (`-i`) está configurada.
- **Sugestões de erro genéricas para SSH**: `error-suggestion.service.ts:182-218` agrupa erros de `publickey`, `Host key verification failed`, passphrase bloqueada e alias ausente em duas mensagens genéricas que abrem apenas `open-settings` (não abrem `gn-ssh-dialog` nem diagnosticam a chave/host efetivo).

### 3. Oportunidades Latentes — Gestão de Chaves SSH & Transporte por Repositório (Semente do Usuário)
- **Zero gestão de SSH por repositório ou por Profile**:
  - `UnifiedProfile` (`unified_profile.rs:234-260`) tem `signing_key` (assinatura de commits), mas **não tem `ssh_key` / `ssh_host_alias` / política de transporte** (`auto` | `ssh-only` | `https-profile`).
  - `gn-ssh-dialog.ts` é puramente global (`~/.ssh/*`) e não sabe qual repositório ou remote usa qual chave; `gn-remote-dialog.ts` só edita `name`/`url`/`push_url`, sem mostrar se o remote usa SSH ou HTTPS, qual `Host`/chave será aplicada, ou permitir alternar SSH ↔ HTTPS.
  - Nenhum comando escreve/gerencia `core.sshCommand` local do repositório (`git config --local core.sshCommand "ssh -i ... -o IdentitiesOnly=yes"`), embora o backend já o respeite (`remote.rs:511`, `ssh_config.rs:184`).
- **Invisibilidade operacional ("caixa-preta" de autenticação)**:
  - Quando ocorre fallback silencioso de SSH → Profile HTTPS (`fetch_pull.rs:947-950,970-973`), há apenas `tracing::info!`; a UI não indica se o repositório autenticou via chave SSH, agente ou token HTTPS, nem mostra qual chave/alias foi resolvido para o repo ativo.
- **Pontos de extensão prontos no código**:
  - `repository_assignments` (`unified_profile.rs:431`), `gn-remote-dialog.ts`, `gn-ssh-dialog.ts`, `gn-profile-manager-dialog.ts`, `gn-repository-health-dialog.ts` (diagnóstico de repo) e `gn-repository-card.ts` (dashboard) oferecem ganchos naturais para gestão, diagnóstico e política de SSH por repositório.
