# Propostas de Arquitetura — Eixo 2: Performance, Resiliência & Segurança (Issue #35 & Gestão SSH/Profiles)

### [ARCH-01] Motor Unificado de Política de Transporte & Isolamento Fail-Closed (`auto` | `ssh-only` | `https-profile`)

- **Problema & Dor Real**:
  Atualmente, a lógica de seleção entre transporte SSH e fallback HTTPS está duplicada e fixa em modo "tenta fallback sempre que houver token" em quatro pontos distintos (`src-tauri/src/commands/remote/fetch_pull.rs:912-990` via `SshFetchTransportPlan`, `src-tauri/src/commands/remote/push.rs:722-795`, `src-tauri/src/commands/repository.rs:756-850` e `src-tauri/src/services/autofetch_service.rs:239`). Isso gera dois riscos concretos de segurança e previsibilidade:
  1. **Vazamento silencioso de credencial por fallback indevido**: em repositórios corporativos ou restritos que exigem autenticação estritamente via chave SSH, uma indisponibilidade momentânea do `ssh-agent` ou uma chave não carregada dispara fallback silencioso para o token HTTPS do Profile (`fetch_pull.rs:947-950,970-973`), autenticando com uma identidade/token não autorizado pelo usuário.
  2. **Divergência entre operações**: manter árvores de decisão separadas em `fetch`, `push`, `clone` e `autofetch` facilita regressões quando novas regras (como política por repositório ou chave dedicada) forem introduzidas.

- **Funcionamento & Ponto de Integração (`arquivo:linha` / Símbolos)**:
  - Adicionar o enum `RemoteTransportPolicy` (`Auto`, `SshOnly`, `HttpsProfile`) e um campo opcional `ssh_key_path: Option<PathBuf>` em `UnifiedProfile` (`src-tauri/src/models/unified_profile.rs:234-260`) e em um mapa por repositório `repository_transport_overrides: HashMap<String, RepoTransportOverride>` ao lado de `repository_assignments` (`unified_profile.rs:431`), com precedência determinística: *override local do repositório > política do Profile > `Auto`*.
  - Centralizar o planejador em `src-tauri/src/services/ssh_config.rs` através de uma função única `resolve_transport_plan(repo_path, remote_url, policy, has_token)` retornando `(TransportPlan, TransportDecisionReason)` — substituindo `select_ssh_fetch_transport` (`fetch_pull.rs:934`) e a ramificação manual `if has_ssh_key` (`push.rs:746`), além de reutilizá-lo em `repository.rs:756-850` e `autofetch_service.rs:239`.
  - **Invariante Fail-Closed**:
    - Em `RemoteTransportPolicy::SshOnly`, o planejador retorna `TransportPlan::SshOnly` **independentemente** da presença de token; `apply_token_credential_helper` (`fetch_pull.rs:891`) nunca é invocado e qualquer falha SSH retorna erro tipado em vez de cair para HTTPS.
    - Em `RemoteTransportPolicy::HttpsProfile`, o planejador exige URL canônica válida e `security::guard_remote_url(canonical)` (`src-tauri/src/services/security.rs`), recusando qualquer fallback para transporte plaintext ou subprocesso SSH.
  - Em `configure_ssh_non_interactive` (`src-tauri/src/commands/remote.rs:497-514`), permitir injeção controlada de `GIT_SSH_COMMAND` apontando para a chave do repositório/Profile (`-i <key> -o IdentitiesOnly=yes -o BatchMode=yes`) apenas quando não houver `GIT_SSH_COMMAND` no ambiente nem `core.sshCommand` configurado manualmente pelo usuário, preservando a restrição de não sobrescrever configurações explícitas.

- **Estimativa de Escopo**:
  - **Tamanho**: `M`
  - **Arquivos afetados**: ~7 arquivos (`models/unified_profile.rs`, `services/ssh_config.rs`, `commands/remote.rs`, `commands/remote/fetch_pull.rs`, `commands/remote/push.rs`, `commands/repository.rs`, `services/autofetch_service.rs`).
  - **Dependências externas**: Nenhuma (zero crates extras).

---

### [ARCH-02] Detecção Nativa do Windows OpenSSH Agent, Suporte a `Include`/`ProxyJump`/`CertificateFile` e Cache de `~/.ssh/config`

- **Problema & Dor Real**:
  Três lacunas no parser e detector em `src-tauri/src/services/ssh_config.rs` degradam confiabilidade e performance em ambientes reais (especialmente Windows, alvo primário do projeto):
  1. **Falso-negativo no Windows OpenSSH Agent**: `has_configured_ssh_key` (`ssh_config.rs:209`) verifica apenas `std::env::var_os("SSH_AUTH_SOCK")`. O serviço nativo `ssh-agent` do Windows usa o named pipe `\\.\pipe\openssh-ssh-agent` sem definir `SSH_AUTH_SOCK`, fazendo o Gitduda assumir ausência de chave SSH e acionar `HttpsFallbackDirect` prematuramente (`fetch_pull.rs:966`).
  2. **Diretivas OpenSSH ignoradas**: `parse_ssh_config` (`ssh_config.rs:64-118`) e `apply_directive` (`ssh_config.rs:295-333`) ignoram `Include` (padrão em setups corporativos com `~/.ssh/config.d/*.conf`), `CertificateFile` (certificados SSH efêmeros emitidos por Vault/Teleport/SSO) e `ProxyJump` (bastions internos onde fallback HTTPS direto costuma falhar com timeout de rede).
  3. **Releitura e re-parsing repetitivos**: `load_ssh_config` (`ssh_config.rs:284-293`) lê e parseia `~/.ssh/config` do disco a cada operação remota e ciclo de `autofetch_service.rs:239`, sem cache invalidado por `mtime`.

- **Funcionamento & Ponto de Integração (`arquivo:linha` / Símbolos)**:
  - **Detecção multiplataforma do agente**: extrair `is_ssh_agent_available()` em `ssh_config.rs:206-216`. Em `#[cfg(windows)]`, retornar `true` quando `SSH_AUTH_SOCK` estiver definido **ou** o named pipe `\\.\pipe\openssh-ssh-agent` existir/responder a uma checagem não-bloqueante (`std::fs::metadata` / abertura `OpenOptions` sem I/O bloqueante); em Unix, validar que o path em `SSH_AUTH_SOCK` existe no filesystem.
  - **Resolução segura de `Include`**: em `load_ssh_config` (`ssh_config.rs:284`), suportar `Include` com caminhos relativos a `~/.ssh/`, expansão de `~` e globs simples reaproveitando o matcher wildcard já existente em `ssh_config.rs:410` sobre `std::fs::read_dir`. Aplicar limite rígido de profundidade (`MAX_INCLUDE_DEPTH = 8`) e conjunto de arquivos visitados (`HashSet<PathBuf>`) para prevenir loops infinitos/DoS.
  - **Extensão de `SshHostBlock` e `SshHostConfig` (`ssh_config.rs:12-36`)**: adicionar `certificate_files: Vec<PathBuf>` e `proxy_jump: Option<String>`. Em `has_configured_ssh_key_with_env` (`ssh_config.rs:239-282`), tratar `certificate_files` existentes em disco como credencial válida; quando `proxy_jump.is_some()`, sinalizar ao planejador que o host exige salto SSH (evitando fallback HTTPS prematuro).
  - **Cache em memória com invalidação por `(mtime, len)`**: envolver `load_ssh_config` em `OnceLock<RwLock<SshConfigCache>>` armazenando o vetor de `SshHostBlock` e a lista de `(PathBuf, SystemTime, u64)` dos arquivos lidos (raiz + `Include`s), recarregando apenas quando algum arquivo mudar.

- **Estimativa de Escopo**:
  - **Tamanho**: `M`
  - **Arquivos afetados**: 2 arquivos (`src-tauri/src/services/ssh_config.rs` e testes unitários no mesmo módulo; ajuste pontual em `commands/ssh.rs` se expuser diagnósticos).
  - **Dependências externas**: Nenhuma (usa apenas `std::fs`, `std::sync`, `std::time` e o matcher wildcard já presente no módulo).

---

### [ARCH-03] Paridade de Transporte na Issue #35: Migração de `sync_refs` para CLI SSH-First e Expansão de Aliases SSH no Bitbucket

- **Problema & Dor Real**:
  Duas superfícies críticas ficaram fora da migração inicial da Issue #35 e causam falhas inconsistentes para quem usa `~/.ssh/config` e chaves customizadas:
  1. **`sync_refs` preso ao `libgit2`**: `published_refs` em `src-tauri/src/commands/remote/sync_refs.rs:127-169` ainda usa `remote.connect_auth` (`:140`) e `connection.remote().download` (`:159`) com `credentials_service::get_callbacks_with_deadline`. Como o `libgit2` não lê `~/.ssh/config`, ignora `IdentityFile`, `core.sshCommand`, `ProxyJump` e o Windows OpenSSH Agent, o usuário consegue executar `fetch`/`pull`/`push`, mas a sincronização de refs quebra com erro de autenticação e sem fallback HTTPS.
  2. **Bitbucket sem expansão de alias SSH**: `detect_bitbucket_repo` em `src-tauri/src/commands/bitbucket.rs:353-382` passa a URL crua do remote diretamente para `parse_bitbucket_url(url)` (`:366`), sem invocar `ssh_config::resolve_canonical_https_url` como já fazem `github.rs:428`, `gitlab.rs:389` e `azure_devops.rs:389`. Remotes com alias (ex.: `git@bb-work:workspace/repo.git`) falham silenciosamente na detecção do provedor e do Profile.

- **Funcionamento & Ponto de Integração (`arquivo:linha` / Símbolos)**:
  - **Rota CLI SSH-first em `sync_refs.rs:127-169`**:
    - Quando `ssh_config::is_ssh_remote(&url)` for `true`, substituir `remote.connect_auth` + `connection.list()` por `git ls-remote --heads -- <remote>` (ou `--tags` conforme `SyncRefKind`), executando via `run_git_network_command` (`src-tauri/src/commands/remote.rs:409`) com `configure_ssh_non_interactive` (`remote.rs:497`) e a mesma política de transporte/fallback HTTPS de `[ARCH-01]` (usando `-c url.<canonical>.insteadOf=<original>` e `apply_token_credential_helper` quando fallback for permitido).
    - Parsear a saída `<oid>\t<refname>` filtrando referências peeled (`^{}`) exatamente como a lógica atual em `sync_refs.rs:144-148`.
    - Para o download de objetos ausentes (`sync_refs.rs:151-167`), substituir `connection.remote().download` por `git fetch --no-tags --no-write-fetch-head -- <remote> <refspecs>` sob o mesmo transporte resolvido, preservando as invariantes de não atualizar `FETCH_HEAD`/tracking refs, manter exclusão mútua via `RemoteOpRegistry` (`services/remote_ops.rs:33-110`) e respeitar cancelamento/deadline.
  - **Resolução de alias em `bitbucket.rs:365-366`**:
    - Resolver `let candidate = ssh_config::resolve_canonical_https_url(url, dirs::home_dir().as_deref());` e tentar `parse_bitbucket_url(candidate.as_deref().unwrap_or(url))` (com fallback para `url` original), alinhando o Bitbucket ao padrão exato de GitHub, GitLab e Azure DevOps.

- **Estimativa de Escopo**:
  - **Tamanho**: `M`
  - **Arquivos afetados**: 2 arquivos (`src-tauri/src/commands/remote/sync_refs.rs`, `src-tauri/src/commands/bitbucket.rs`) + testes unitários.
  - **Dependências externas**: Nenhuma.

---

### [ARCH-04] Blindagem de Segurança para Chaves SSH, `core.sshCommand` Anti-Injection e Revalidação de `remote_allowlist` Pós-Expansão

- **Problema & Dor Real**:
  Habilitar gestão de chaves SSH por repositório/Profile expõe três vetores concretos de segurança e falhas silenciosas no estado atual do código:
  1. **Command Injection via caminho de chave / `core.sshCommand`**: ao compor `core.sshCommand` ou `GIT_SSH_COMMAND` com um caminho escolhido pelo usuário (especialmente no Windows com espaços ou caracteres especiais, ou strings contendo `;`, `$(...)`, `-oProxyCommand=...`), a ausência de sanitização/quoting estrito abre brecha para injeção de flags ou comandos no shell invocado pelo `git`.
  2. **Bypass de `remote_allowlist` via alias em `~/.ssh/config`**: `guard_remote_op` (`src-tauri/src/commands/remote.rs:246-274`) valida o host da URL do remote antes de disparar o subprocesso SSH, mas se o remote usar um alias (ex.: `git@corp-alias:org/repo.git`) cujo `HostName` em `~/.ssh/config` aponte para um domínio fora da `remote_allowlist`, a validação inicial avalia apenas o alias (`corp-alias`) — enquanto o fallback HTTPS (`fetch_pull.rs:871`) já valida a URL canônica.
  3. **Classificação de erro SSH frágil contra MITM e passphrase**: `is_ssh_auth_failure` (`ssh_config.rs:221-237`) retorna apenas `bool`. Erros de `Host key verification failed` / `REMOTE HOST IDENTIFICATION HAS CHANGED` (possível ataque MITM) precisam de bloqueio explícito para **nunca** sofrerem fallback para HTTPS; já chaves com permissões inseguras (`UNPROTECTED PRIVATE KEY FILE`) ou passphrase bloqueada em `BatchMode=yes` precisam ser distinguidas de chave rejeitada pelo servidor para evitar mascarar problemas locais com fallback silencioso.

- **Funcionamento & Ponto de Integração (`arquivo:linha` / Símbolos)**:
  - **Construtor seguro e auditoria de chave** (em `src-tauri/src/services/ssh_config.rs` ou novo submódulo `src-tauri/src/services/ssh_security.rs`):
    - `build_safe_ssh_command(key_path: &Path, identities_only: bool) -> Result<String>`: valida que `key_path` é arquivo regular existente, rejeita `\0`/`\r`/`\n` e metacaracteres de controle, normaliza separadores para OpenSSH/Git for Windows, aplica quoting POSIX seguro ao redor do caminho e força `-o IdentitiesOnly=yes -o BatchMode=yes`.
    - `audit_ssh_key_health(key_path: &Path) -> SshKeyHealth`: inspeciona cabeçalho da chave (detecta formato OpenSSH/PEM e se está criptografada com passphrase sem reter segredos em memória) e valida permissões no SO (`mode & 0o077 == 0` em Unix; detecção de arquivo world-readable/aviso de ACL no Windows).
  - **Classificação tipada de falhas SSH**: evoluir `is_ssh_auth_failure` (`ssh_config.rs:221-237`) para `classify_ssh_failure(stderr: &str) -> SshFailureClass` (`PublicKeyDenied`, `PassphraseRequired`, `BadKeyPermissions`, `HostKeyVerificationFailed`, `NetworkOrDns`, `Other`). Apenas `PublicKeyDenied` autoriza fallback HTTPS em modo `Auto`; `HostKeyVerificationFailed` aborta imediatamente como erro de segurança.
  - **Dupla validação na Network Gate**: em `guard_remote_op` (`src-tauri/src/commands/remote.rs:246-274`), quando `ssh_config::is_ssh_remote(url)` for `true`, resolver o `HostName` efetivo via `ssh_config::resolve_canonical_https_url` e validá-lo também em `security::guard_remote_url` (`src-tauri/src/services/security.rs`), garantindo que `remote_allowlist` cubra tanto o alias quanto o destino real antes da abertura de qualquer socket.

- **Estimativa de Escopo**:
  - **Tamanho**: `M`
  - **Arquivos afetados**: 4 arquivos (`src-tauri/src/services/ssh_config.rs`, `src-tauri/src/commands/remote.rs`, `src-tauri/src/services/security.rs`, `src-tauri/src/commands/ssh.rs`).
  - **Dependências externas**: Nenhuma.
