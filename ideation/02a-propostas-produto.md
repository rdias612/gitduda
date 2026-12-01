# Propostas de Produto — Eixo 1: Core Domain & Valor de Produto (Expansão da Issue #35)

> Foco: Transformar a convivência implícita SSH ↔ Profile da Issue #35 em gestão explícita, previsível e visível de transporte e chaves SSH por repositório, por Profile e por remote.

---

### [PROD-01] Política Explícita de Transporte e Chave SSH por Repositório

- **Problema & Dor Real**:
  Hoje o usuário não tem como declarar explicitamente se um repositório específico deve usar uma chave SSH dedicada, delegar ao `~/.ssh/config` ou autenticar apenas via token HTTPS do Profile. A decisão acontece de forma totalmente implícita em `fetch_ssh_with_fallback` (`src-tauri/src/commands/remote/fetch_pull.rs:912-990`) e `push_ssh_with_fallback` (`src-tauri/src/commands/remote/push.rs:734-780`), e nenhum comando gerencia `core.sshCommand` local do repositório — mesmo o backend já respeitando `core.sshCommand` (`src-tauri/src/commands/remote.rs:511`). Em redes corporativas que bloqueiam a porta 22 ou em máquinas com múltiplas chaves pessoais/empresa, o usuário fica sem controle determinístico sobre o transporte de cada repo.

- **Funcionamento & Ponto de Integração (`arquivo:linha` / Símbolos)**:
  1. **Modelo de configuração por repositório**: Adicionar `repository_transport_overrides: HashMap<String, RepoTransportPolicy>` em `UnifiedProfilesConfig` (`src-tauri/src/models/unified_profile.rs:422-432`, retrocompatível com `#[serde(default)]`) contendo:
     - `mode`: `Auto` (padrão da #35: SSH-first com fallback HTTPS), `SshOnly` (nunca faz fallback silencioso para HTTPS) ou `HttpsProfile` (força fluxo HTTPS com token do Profile mesmo quando a URL do remote é SSH, usando `resolve_canonical_https_url`).
     - `ssh_key_path: Option<String>`: caminho de uma chave específica de `~/.ssh` para este repositório.
  2. **Escrita segura de `core.sshCommand` local**: Criar comando Tauri `set_repository_transport_policy` em `src-tauri/src/commands/ssh.rs` (ou `unified_profiles.rs`) que, quando `ssh_key_path` for definido pelo usuário, grava via `git config --local core.sshCommand "ssh -i \"<path>\" -o IdentitiesOnly=yes -o BatchMode=yes"` — respeitando a regra de não sobrescrever `core.sshCommand` pré-existente sem confirmação explícita do usuário. Ao limpar a chave, faz `--unset core.sshCommand` apenas se o valor for gerenciado pelo Gitduda.
  3. **Respeito à política nas operações remotas**: Injetar a `RepoTransportPolicy` na seleção de plano em `select_ssh_fetch_transport` / `fetch_ssh_with_fallback` (`src-tauri/src/commands/remote/fetch_pull.rs:912-989`), `push_ssh_with_fallback` (`src-tauri/src/commands/remote/push.rs:734-780`) e `autofetch_service.rs:239`:
     - `SshOnly` força `SshFetchTransportPlan::SshOnly`.
     - `HttpsProfile` força `SshFetchTransportPlan::HttpsFallbackDirect`.
  4. **Controle na UI**: Adicionar seção "Autenticação & Transporte do Repositório" em `GnRemoteDialog` (`src/components/dialogs/gn-remote-dialog.ts:19`) com seletor de modo (`Automático (SSH → Profile)`, `Somente SSH`, `Forçar HTTPS do Profile`) e dropdown de chave SSH populado pelas chaves existentes de `commands/ssh.rs`.

- **Estimativa de Escopo**:
  - **Tamanho**: `M`
  - **Arquivos afetados**: ~7–9 arquivos (`unified_profile.rs`, `unified-profile.types.ts`, `commands/ssh.rs`, `fetch_pull.rs`, `push.rs`, `autofetch_service.rs`, `gn-remote-dialog.ts`, `git.service.ts`).
  - **Dependências extras**: Zero.

---

### [PROD-02] Vinculação de Chave SSH e Alias de Host ao `UnifiedProfile`

- **Problema & Dor Real**:
  `UnifiedProfile` (`src-tauri/src/models/unified_profile.rs:234-260` e `src/types/unified-profile.types.ts:90-115`) já unifica `git_name`, `git_email`, `signing_key` (aplicando `gpg.format=ssh` automaticamente em `apply_profile_git_config`, `src-tauri/src/commands/unified_profiles.rs:623-662`) e `default_accounts`, mas **não carrega identidade SSH de transporte**. Desenvolvedores com perfis "Trabalho" e "Pessoal" ainda precisam configurar manualmente chave SSH ou alias de host em cada repositório novo ou ao trocar de Profile.

- **Funcionamento & Ponto de Integração (`arquivo:linha` / Símbolos)**:
  1. **Extensão do contrato `UnifiedProfile`**: Adicionar campos opcionais (`#[serde(default)]`) em `UnifiedProfile` (`src-tauri/src/models/unified_profile.rs:234-260` e `src/types/unified-profile.types.ts:90-115`):
     - `ssh_key_path: Option<String>` (chave SSH de autenticação padrão do perfil).
     - `ssh_host_alias: Option<String>` (alias opcional de `~/.ssh/config`, ex.: `github-work`).
     - `default_transport_mode: Option<TransportMode>` (`auto` | `ssh-only` | `https-profile`).
  2. **Aplicação automática junto com a identidade Git**: Estender `apply_profile_git_config` (`src-tauri/src/commands/unified_profiles.rs:623-662`) para aplicar `core.sshCommand` local quando o perfil possuir `ssh_key_path` e o repositório **não** tiver override próprio (`[PROD-01]`) nem `core.sshCommand` customizado manualmente. Estender `clear_profile_git_config` (`src-tauri/src/commands/unified_profiles.rs:588`) para remover o `core.sshCommand` gerenciado ao desassociar o perfil.
  3. **Reaproveitamento na edição em massa**: Como `unified_profiles.rs:664-665` já propaga edições de perfil para todos os repositórios em `repository_assignments`, atualizar a chave SSH de um Profile atualiza automaticamente todos os repos vinculados a ele.
  4. **Fluxo no Profile Manager**: Adicionar bloco "Transporte SSH (Opcional)" nos modos `'create'` e `'edit'` de `GnProfileManagerDialog` (`src/components/dialogs/gn-profile-manager-dialog.ts:19`) com seletor de chave de `~/.ssh`, campo de alias `Host` (com autocomplete dos hosts parseados por `ssh_config.rs`) e atalho para abrir `GnSshDialog` (`gn-ssh-dialog.ts`) caso o usuário queira gerar uma chave nova.

- **Estimativa de Escopo**:
  - **Tamanho**: `M`
  - **Arquivos afetados**: ~6–8 arquivos (`models/unified_profile.rs`, `commands/unified_profiles.rs`, `types/unified-profile.types.ts`, `services/unified-profile.service.ts`, `gn-profile-manager-dialog.ts`, `commands/ssh.rs`).
  - **Dependências extras**: Zero.

---

### [PROD-03] Transparência de Autenticação Efetiva & Conversor Seguro SSH ↔ HTTPS por Remote

- **Problema & Dor Real**:
  Hoje o transporte remoto é uma "caixa-preta": `GnRemoteDialog` (`src/components/dialogs/gn-remote-dialog.ts:1-19`) lista apenas `name`, `url` e `push_url` sem indicar se o remote autenticará via chave SSH, `ssh-agent` ou token HTTPS do Profile. Além disso, quando ocorre fallback SSH → Profile HTTPS (`src-tauri/src/commands/remote/fetch_pull.rs:947-950,970-973` e `push.rs:764-767`), há apenas `tracing::info!` no log — o usuário nunca sabe que o SSH falhou e que o token HTTPS assumiu. Tampouco existe forma rápida de converter um remote entre SSH e HTTPS sem digitar URLs manualmente.

- **Funcionamento & Ponto de Integração (`arquivo:linha` / Símbolos)**:
  1. **Comando de inspeção de transporte efetivo**: Criar comando read-only `inspect_remote_transport(path, remote_name)` em `src-tauri/src/commands/ssh.rs` (ao lado de `resolve_canonical_remote_url:538`), compondo `services/ssh_config.rs` (`resolve_canonical_https_url:160`, `has_configured_ssh_key:206`, `has_core_ssh_command:184`) para retornar `RemoteTransportResolution`:
     - `protocol`: `'ssh' | 'https' | 'other'`
     - `effective_auth`: `'repo-ssh-key' | 'profile-ssh-key' | 'ssh-config-host' | 'ssh-agent' | 'default-ssh-key' | 'https-profile-token' | 'none'`
     - `resolved_host` / `matched_ssh_alias` / `identity_file`
     - `canonical_https_url: Option<String>` e `suggested_ssh_url: Option<String>`
     - `fallback_available: bool`
  2. **Badges na UI e aviso de fallback**:
     - Em `GnRemoteDialog` (`gn-remote-dialog.ts`), exibir em cada remote um badge legível (ex.: `SSH · ~/.ssh/id_ed25519_work`, `SSH → Fallback HTTPS pronto`, `HTTPS · Profile Work`).
     - Em `GnRepositoryCard` (`src/components/dashboard/gn-repository-card.ts:13`), exibir um chip compacto de transporte do remote `origin` (`SSH` ou `HTTPS`) com tooltip indicando a chave/Profile resolvido.
     - Emitir evento/flag de retorno nas respostas de `fetch`/`push` quando o fallback HTTPS for acionado (`fetch_pull.rs:947,970`, `push.rs:764`), exibindo um toast informativo não-intrusivo ("SSH indisponível — sincronizado via token HTTPS do Profile").
  3. **Conversor SSH ↔ HTTPS em 1 clique**: Adicionar botão "Converter para HTTPS" / "Converter para SSH" por remote em `GnRemoteDialog`, usando `canonical_https_url` ou `suggested_ssh_url` (respeitando `ssh_host_alias` do Profile se houver), com modal de pré-visualização da URL antes de executar `git remote set-url`.

- **Estimativa de Escopo**:
  - **Tamanho**: `M`
  - **Arquivos afetados**: ~7–9 arquivos (`commands/ssh.rs`, `services/ssh_config.rs`, `fetch_pull.rs`, `push.rs`, `git.service.ts`, `gn-remote-dialog.ts`, `gn-repository-card.ts`).
  - **Dependências extras**: Zero.

---

### [PROD-04] Matriz "Chaves SSH × Repositórios" e Editor Guiado de Aliases `~/.ssh/config`

- **Problema & Dor Real**:
  `GnSshDialog` (`src/components/dialogs/gn-ssh-dialog.ts:10-17`, abas `'keys' | 'generate' | 'test'`) opera de forma puramente global sobre `~/.ssh/*`, sem consciência de quais repositórios ou Profiles dependem de cada chave. Isso cria dois problemas reais: (1) ao clicar em excluir uma chave (`delete_ssh_key`, `src-tauri/src/commands/ssh.rs:513-533`), o usuário não é avisado se ela está vinculada a Profiles, `core.sshCommand` de repos ou blocos `Host` de `~/.ssh/config`; e (2) usuários que querem gerenciar múltiplas contas SSH via `~/.ssh/config` precisam editar o arquivo de texto manualmente fora do Gitduda, sujeito a erros de sintaxe e permissões.

- **Funcionamento & Ponto de Integração (`arquivo:linha` / Símbolos)**:
  1. **Mapeamento reverso de uso de chaves**: Criar comando `get_ssh_key_usage_map` em `src-tauri/src/commands/ssh.rs` que cruza a lista de chaves de `~/.ssh` com:
     - blocos `Host`/`IdentityFile` parseados por `services/ssh_config.rs`;
     - `UnifiedProfilesConfig.profiles` (`signing_key` e `ssh_key_path` de `[PROD-02]`) e `repository_transport_overrides` (`[PROD-01]`);
     - `core.sshCommand` local dos repositórios conhecidos (`recentRepositories` enviados pelo frontend a partir de `repository.store.ts`).
  2. **Visibilidade e guarda de exclusão na aba `'keys'`**: Em `GnSshDialog` (`gn-ssh-dialog.ts`), exibir sob cada chave a lista de Profiles, aliases `Host` e repositórios que a utilizam. Antes de invocar `delete_ssh_key` (`commands/ssh.rs:513`), reforçar o diálogo `showConfirm` listando explicitamente os vínculos afetados.
  3. **Nova aba `'hosts'` (Gerenciador de `~/.ssh/config`)**: Expandir `TabId = 'keys' | 'hosts' | 'generate' | 'test'` em `gn-ssh-dialog.ts:10` com CRUD guiado de blocos `Host` (`Host` alias, `HostName`, `User`, `Port`, `IdentityFile`, `IdentitiesOnly yes`), apoiado por comandos `list_ssh_config_hosts` e `upsert_ssh_config_host` em `commands/ssh.rs` com escrita atômica (arquivo temporário + rename) e backup automático `~/.ssh/config.gitduda.bak`, integrando botão direto "Testar conexão" no `test_ssh_connection` já existente.

- **Estimativa de Escopo**:
  - **Tamanho**: `G`
  - **Arquivos afetados**: ~6–8 arquivos (`services/ssh_config.rs`, `commands/ssh.rs`, `git.service.ts`, `gn-ssh-dialog.ts`, `repository.store.ts`, testes unitários de escrita segura de `~/.ssh/config`).
  - **Dependências extras**: Zero.
