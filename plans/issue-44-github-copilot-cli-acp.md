# Plano de Desenvolvimento: Integrar GitHub Copilot CLI via ACP aos Recursos de IA (Issue #44)

- **Data**: 2026-12-01
- **Status**: [ ] Planejado
- **Debate Técnico**: Validado e revisado
- **Arquivo de Controle**: `plans/issue-44-github-copilot-cli-acp.md`
- **Issue de Referência**: `#44` (`rdias612/gitduda`)

## 1. Visão Geral e Regras Locais Aplicáveis
- **Objetivo**: Substituir o provider obsoleto `GitHub Models` (`https://models.inference.ai.azure.com`, aposentado em 30/07/2026) pela integração oficial do **GitHub Copilot CLI** via **Agent Client Protocol (ACP)** sobre `stdio` (`copilot --acp --stdio`), reutilizando a autenticação gerenciada pelo próprio CLI sem armazenar chaves no keyring, com restrição estrita de ferramentas, respeito total ao Modo Offline/Allowlist, detecção cross-platform (incluindo Windows WinGet/npm), UI de status no menu **Recursos de IA**, testes unitários/integrados e documentação.
- **Restrições e Contratos do Projeto**:
  - **Contrato de Endpoints (`scripts/ai-endpoint-contract.test.mjs`)**: `AiProviderType::default_endpoint()` em Rust (`src-tauri/src/services/ai/mod.rs`) e `PROVIDER_DEFAULT_ENDPOINTS` no frontend (`src/services/ai.service.ts`, `src/services/ai-explain.service.ts`, `src/services/ai-review.service.ts`) precisam ser idênticos e literais. O endpoint do `GithubCopilot` NÃO pode ser vazio nem loopback — deve ser `"https://api.githubcopilot.com"` para que o Modo Offline e a Allowlist remota bloqueiem corretamente o provider tanto no frontend quanto no backend (`security::guard_endpoint`).
  - **Cobertura de Security Gate (`src/services/__tests__/network-gate-coverage.test.ts` e `scripts/security-lock.test.mjs`)**: Todo novo comando Tauri registrado em `src-tauri/src/lib.rs` precisa ser classificado nos testes de partição (`LOCAL_COMMANDS` vs `NETWORK_COMMANDS`). Comandos de configuração local (ex.: `set_ai_executable_path`) vão em `LOCAL_COMMANDS`.
  - **Segurança & Privacidade**: Nunca ler, copiar, persistir no keyring ou imprimir tokens do `gh`, Copilot CLI ou variáveis de ambiente. Nunca conceder ferramentas de escrita, shell ou MCP ao servidor ACP nas chamadas de texto (`--available-tools=""` / `mcpServers: []` + recusa automática de `session/request_permission`).
  - **Internacionalização (`scripts/i18n-coverage.test.mjs`)**: Toda string visível em `gn-settings-dialog.ts` usa `msg(...)` (`@lit/localize`); atualizar `src/i18n/xliff/{pt-BR,es,fr}.xlf` e regerar `src/i18n/generated/locales/*.ts` com `npm run localize:build`.
  - **Compatibilidade de Wire/Config**: Manter a variante `AiProviderType::GithubCopilot` (`"github_copilot"` no serde) para não quebrar `ai_config.json` existentes; como `requires_api_key()` passa a `false`, `AiConfig::load_with` limpa automaticamente chaves legadas sem tocar no keyring.
- **Comandos de Build / Verificação Global**:
  - Rust: `cargo check --manifest-path src-tauri/Cargo.toml` e `cargo test --manifest-path src-tauri/Cargo.toml`
  - Frontend & Contratos: `npm run typecheck`, `npm run lint`, `npm run test:contract`, `npm test`

## 2. Checklist de Execução de Etapas
- [x] Etapa 1: Contrato de Configuração, Detecção de Executável e Remoção do Endpoint GitHub Models
- [x] Etapa 2: Cliente de Transporte ACP (`stdio`) com Restrição de Ferramentas, Streaming e Cancelamento
- [x] Etapa 3: Reescrita do `GithubCopilotProvider` via ACP, Contexto de Repositório e Testes de Integração
- [x] Etapa 4: Interface de Configurações de IA, Remoção Visual do GitHub Models, Traduções (i18n) e Testes Frontend
- [x] Etapa 5: Documentação do Usuário e Verificação Final de Contratos

---

## 3. Especificação das Etapas

### Etapa 1: Contrato de Configuração, Detecção de Executável e Remoção do Endpoint GitHub Models
- **Objetivo**: Atualizar metadados do `AiProviderType::GithubCopilot`, adicionar suporte a caminho customizado do executável e metadados de status do CLI na API/IPC, manter os contratos de endpoint, network gate e testes unitários existentes 100% sincronizados e implementar a detecção cross-platform do binário `copilot` (priorizando `.exe` no Windows WinGet antes de `.cmd`/`.bat` do npm).
- **Arquivos, Linhas e Símbolos Afetados**:
  - `src-tauri/src/services/ai/config.rs#L72-L92` (`ProviderSettings`), `#L267-L275` (`test_config_save_and_load`)
  - `src-tauri/src/services/ai/providers/github_copilot.rs#L50-L70` (`GithubCopilotProvider::with_executable_path` preservando `new(...)`)
  - `src-tauri/src/services/ai/mod.rs#L40-L94` (`AiProviderType::display_name`, `default_endpoint`, `requires_api_key`, `default_model`)
  - `src-tauri/src/services/ai/mod.rs#L112-L138` (`AiProviderInfo`, novo enum/struct `CliProviderStatus` / `CliAvailabilityState`)
  - `src-tauri/src/services/ai/mod.rs#L611-L626` (`AiService::init_providers`), `#L742-L788` (`get_providers_info`), `#L843-L857` (`set_executable_path`), `#L875-L901` (`resolve_provider`)
  - `src-tauri/src/commands/ai.rs#L72-L98` (novo comando `set_ai_executable_path`)
  - `src-tauri/src/lib.rs#L742-L754` (registro de `commands::ai::set_ai_executable_path`)
  - `src/services/ai.service.ts#L25-L47` (`AiProviderInfo`), `#L130-L137` (`PROVIDER_DEFAULT_ENDPOINTS`), `#L432-L441` (`setAiExecutablePath`), `#L727-L749` (`getProviderDisplayName`, `providerRequiresApiKey`)
  - `src/services/ai-explain.service.ts#L44-L51` (`PROVIDER_DEFAULT_ENDPOINTS`)
  - `src/services/ai-review.service.ts#L60-L67` (`PROVIDER_DEFAULT_ENDPOINTS`)
  - `src/services/__tests__/ai.service.test.ts#L78-L120`, `#L345-L357` (atualização de display name `'GitHub Copilot CLI'` e `providerRequiresApiKey === false`)
  - `src/services/__tests__/network-gate-coverage.test.ts#L265-L273` (`LOCAL_COMMANDS` — inclusão de `'set_ai_executable_path'`)
  - `src/services/__tests__/ai-network-gate.test.ts#L73-L80` (`LOCAL_COMMANDS` — inclusão de `'set_ai_executable_path'`)
- **Instruções Técnicas**:
  - Em `AiProviderType`: mudar `display_name()` de `"GitHub Models"` para `"GitHub Copilot CLI"`, `default_endpoint()` de `"https://models.inference.ai.azure.com"` para `"https://api.githubcopilot.com"`, e `requires_api_key()` para `false` em `GithubCopilot`.
  - Em `ProviderSettings`: adicionar `#[serde(default, skip_serializing_if = "Option::is_none")] pub executable_path: Option<String>` e atualizar o literal de `ProviderSettings` em `config.rs#L267-L275` (`test_config_save_and_load`) usando `..Default::default()` (ou `executable_path: None`).
  - Em `github_copilot.rs#L50-L70`, preservar a assinatura `GithubCopilotProvider::new(endpoint, api_key)` e adicionar apenas um builder `pub fn with_executable_path(mut self, path: Option<String>) -> Self` chamado por `AiService::init_providers`, garantindo compilação e testes Rust verdes até a reescrita completa na Etapa 3.
  - Em `AiProviderInfo`: adicionar campos opcionais `#[serde(default, skip_serializing_if = "Option::is_none")] pub executable_path: Option<String>` e `#[serde(default, skip_serializing_if = "Option::is_none")] pub cli_status: Option<CliProviderStatus>` (contendo `state`: `"not_installed" | "needs_auth" | "authenticated" | "offline_blocked" | "error"`, `resolved_path: Option<String>`, `account_label: Option<String>`, `message: Option<String>`).
  - Em `AiService`: adicionar `set_executable_path(&mut self, provider_type: AiProviderType, executable_path: Option<String>) -> Result<(), String>` (trim/vazio vira `None`, reinicializa providers e salva config); expor via comando Tauri `set_ai_executable_path` em `src-tauri/src/commands/ai.rs` e registrar em `src-tauri/src/lib.rs`.
  - Sincronizar `PROVIDER_DEFAULT_ENDPOINTS.github_copilot = 'https://api.githubcopilot.com'` em `ai.service.ts`, `ai-explain.service.ts` e `ai-review.service.ts`; atualizar `getProviderDisplayName('github_copilot')` para `'GitHub Copilot CLI'` e `providerRequiresApiKey('github_copilot')` para `false` em `ai.service.ts`, e atualizar simultaneamente as asserções correspondentes em `src/services/__tests__/ai.service.test.ts#L85,L94,L345-L356` + `LOCAL_COMMANDS` em `ai-network-gate.test.ts#L73-L80` e `network-gate-coverage.test.ts#L269-L272`.
  - Atualizar `AiService::resolve_provider` para mensagem orientativa específica quando `GithubCopilot` estiver indisponível (sem pedir API key).
  - Adicionar função de detecção de executável `resolve_copilot_executable(custom_path: Option<&str>) -> Option<PathBuf>` cobrindo: caminho customizado validado, busca no `PATH` (no Windows, priorizando `.exe` antes de `.cmd`/`.bat` no mesmo padrão de `src-tauri/src/commands/file.rs#L1234`, e `copilot` em POSIX) e locais usuais do WinGet/npm no Windows (`%LOCALAPPDATA%\Microsoft\WinGet\Links\copilot.exe` antes de `%APPDATA%\npm\copilot.cmd`).
- **Verificação Sugerida (Avaliada no Diff)**: `Nível 3 (cargo test --manifest-path src-tauri/Cargo.toml services::ai::config && npm run test:contract && npm run typecheck && npm test)`
- **Critérios de Aceitação (Code Review)**:
  - Nenhuma referência a `models.inference.ai.azure.com` permanece no código de produção.
  - `scripts/ai-endpoint-contract.test.mjs`, `scripts/security-lock.test.mjs`, `ai-network-gate.test.ts`, `network-gate-coverage.test.ts` e `ai.service.test.ts` passam sem erro ao término desta etapa.
  - `AiConfig::load_with` limpa qualquer `apiKey` legado de `github_copilot` sem tocar no keyring.
  - `GithubCopilot` continua classificado como provider de nuvem (`is_local_provider == false`) e bloqueado em Modo Offline.

---

### Etapa 2: Cliente de Transporte ACP (`stdio`) com Restrição de Ferramentas, Streaming e Cancelamento
- **Objetivo**: Implementar um cliente ACP JSON-RPC 2.0 sobre `stdio` robusto, cancelável e seguro para se comunicar com `copilot --acp --stdio`, com testes unitários determinísticos contra um servidor ACP simulado.
- **Arquivos, Linhas e Símbolos Afetados**:
  - `src-tauri/src/services/ai/providers/acp_client.rs` (novo módulo: `AcpClient`, `AcpConfig`, `AcpSessionResult`, `AcpError`, `AcpAuthStatus`, `AcpProbeResult`)
  - `src-tauri/src/services/ai/providers/mod.rs#L1-L13` (declaração `pub(crate) mod acp_client;`)
- **Instruções Técnicas**:
  - Implementar spawning do processo filho usando `tokio::process::Command`:
    - No Windows, suportar executáveis `.exe` diretamente e wrappers `.cmd`/`.bat` (ex.: instalação via `npm`) via `cmd.exe /C` com `CREATE_NO_WINDOW` (`0x08000000`) para não abrir janela de console.
    - Argumentos padrão: `--acp`, `--stdio`, `--available-tools=` (whitelist vazia para não conceder ferramentas de escrita/shell/rede desnecessárias; incluir suporte a flags de modelo quando configurado).
    - `kill_on_drop(true)` e limpeza explícita do processo filho ao encerrar ou cancelar; no Windows, quando um processo iniciado via `cmd.exe /C` precisar ser abortado por timeout, cancelamento ou `Drop` (após envio de `session/cancel` e fechamento de `stdin`), finalizar a árvore de processos com `taskkill /PID <pid> /T /F` (`CREATE_NO_WINDOW`), sem adicionar `windows-sys` nem parser de shims `.cmd`.
  - Implementar protocolo JSON-RPC 2.0 delimitado por linha (`\n`) em stdin/stdout:
    1. `initialize` (`protocolVersion: 1`, `clientCapabilities: {}`): validar handshake e extrair `authMethods` / metadados de conta/sessão se fornecidos pelo agente.
    2. `session/new` (`cwd: <repo_dir>`, `mcpServers: []`): capturar `sessionId` e extrair modelos/conta quando presentes; mapear erro JSON-RPC `-32000` (ou erro de autenticação) para `AcpError::AuthRequired` com instrução clara (`copilot login`) e sem expor tokens ou stderr sensível.
    3. `session/prompt` (`sessionId`, `prompt: [{ "type": "text", "text": ... }]`): ler mensagens concorrentemente até a resposta final do request ID, acumulando notificações `session/update` com `update.sessionUpdate == "agent_message_chunk"` (suportando callback opcional de streaming de chunks).
    4. `session/request_permission` (ou qualquer request agent -> client de ferramenta): responder negando/cancelando imediatamente para garantir modo estritamente não-destrutivo.
    5. `session/cancel`: enviar notificação `session/cancel` quando houver timeout ou cancelamento via `tokio::sync::watch`/`CancellationToken` antes de encerrar o processo.
  - Garantir sanitização de mensagens de erro (nunca logar/retornar tokens `gho_`, `ghp_`, `github_pat_`, `Bearer ...`).
  - Escrever testes unitários em `acp_client.rs` usando um processo mock ACP (script Node/comando auxiliar executado em `#[tokio::test]`, aproveitando que Node >= 24 faz parte do ambiente do projeto) cobrindo:
    - detecção de executável inexistente (`NotInstalled`);
    - handshake `initialize` + `session/new` + streaming de múltiplos `agent_message_chunk`;
    - recusa automática de `session/request_permission`;
    - detecção de erro `-32000` (`AuthRequired`) sem vazamento de token;
    - cancelamento em voo (`session/cancel`) e timeout;
    - crash inesperado / JSON malformado no stdout.
- **Verificação Sugerida (Avaliada no Diff)**: `Nível 2 (cargo test --manifest-path src-tauri/Cargo.toml acp_client)`
- **Critérios de Aceitação (Code Review)**:
  - Processo filho nunca fica órfão em caso de erro, timeout ou cancelamento (`kill_on_drop(true)` + cleanup explícito).
  - Nenhuma ferramenta de escrita, shell ou MCP é concedida ao servidor ACP.
  - Todos os testes unitários de transporte ACP passam em Windows e POSIX.

---

### Etapa 3: Reescrita do `GithubCopilotProvider` via ACP, Contexto de Repositório e Testes de Integração
- **Objetivo**: Substituir o cliente HTTP legado em `github_copilot.rs` pelo provider baseado em `AcpClient`, repassar o diretório do repositório ativo via *Expand–Contract* (`*_in_dir`) sem quebrar os demais providers e chamadores, consolidar o probe com cache TTL curto + invalidação no `Test` e cobrir geração de commit e explicação de diff com testes de integração herméticos.
- **Arquivos, Linhas e Símbolos Afetados**:
  - `src-tauri/src/services/ai/providers/github_copilot.rs#L1-L288` (reescrita completa de `GithubCopilotProvider`)
  - `src-tauri/src/services/ai/mod.rs#L164-L194` (`AiProvider` trait — métodos default `async fn cli_status(&self) -> Option<CliProviderStatus>`, `async fn invalidate_cache(&self) {}`, e métodos *Expand–Contract* `generate_commit_message_in_dir` / `generate_text_in_dir`), `#L611-L626` (`init_providers`), `#L742-L788` (`get_providers_info`), `#L1005-L1012` (`test_provider`), `#L1014-L1163` (`generate_commit_message_in_dir`, `generate_text_for_feature_in_dir`), `#L1330-L1338` (`test_service` isolando `GithubCopilot`)
  - `src-tauri/src/commands/ai.rs#L150-L185` (`generate_commit_message`), `src-tauri/src/commands/ai_explain.rs#L132-L260` (propagação de `Some(Path::new(&repo_path))` via `*_in_dir`)
- **Instruções Técnicas**:
  - Em `AiProvider` (`#[async_trait]` em `src-tauri/src/services/ai/mod.rs#L164-L194`):
    - Adicionar `async fn cli_status(&self) -> Option<CliProviderStatus> { None }` e `async fn invalidate_cache(&self) {}` (default no-op).
    - Aplicar *Expand–Contract*: manter intactas as assinaturas `generate_commit_message` e `generate_text` (preservando os 4 providers existentes e `StubProvider` sem alterações), adicionando métodos default `generate_commit_message_in_dir(&self, diff: &str, model: Option<&str>, _cwd: Option<&std::path::Path>)` e `generate_text_in_dir(&self, system_prompt: &str, user_prompt: &str, model: Option<&str>, max_tokens: Option<u32>, _cwd: Option<&std::path::Path>)` que delegam às assinaturas originais. Apenas `GithubCopilotProvider` sobrescreve `*_in_dir` (com fallback seguro para `current_dir()`/`temp_dir()` quando `_cwd` for `None`).
  - Em `AiService`:
    - Adicionar `generate_commit_message_in_dir` e `generate_text_for_feature_in_dir` aceitando `cwd: Option<&std::path::Path>`, mantendo `generate_commit_message` e `generate_text_for_feature` como delegações com `None`; atualizar `commands/ai.rs#L152-L184` e `commands/ai_explain.rs#L132-L260` para repassar `Some(Path::new(&repo_path))`.
    - Em `test_provider` (`mod.rs#L1005-L1012`), chamar `provider.invalidate_cache().await` antes de `provider.is_available().await`.
    - Em `test_service()` (`mod.rs#L1330-L1338`), isolar também `AiProviderType::GithubCopilot` definindo `executable_path = Some("__gitduda_nonexistent_copilot__".to_string())` antes de `service.init_providers()`.
  - Reescrever `GithubCopilotProvider`:
    - Armazena `custom_executable_path: Option<String>` e cache de probe protegido por `tokio::sync::Mutex<Option<(std::time::Instant, ProbeResult)>>` com TTL curto (ex.: 15s), zerado na recriação e em `invalidate_cache()`.
    - `name()` retorna `"GitHub Copilot CLI"`.
    - `probe()` consolidado (retornando `(available, models, cli_status)` a partir de no máximo 1 spawn por TTL):
      1. Verifica existência do executável (`resolve_copilot_executable`). Se ausente -> `CliAvailabilityState::NotInstalled` com instrução acionável (WinGet `winget install GitHub.Copilot` / npm).
      2. Executa probe ACP (`initialize` + `session/new` leve sem ler/copiar tokens do keyring/`gh`) para distinguir `Authenticated` (com `account_label` quando disponível) vs `NeedsAuth` (com instrução `copilot login`).
      3. Em `AiService::get_providers_info()`: se `!self.provider_network_allowed(AiProviderType::GithubCopilot)`, NÃO dispara probe remoto ACP — apenas reporta se o binário está instalado ou `OfflineBlocked` com `probed: false`, garantindo zero tráfego de rede no Modo Offline.
    - `list_models()` retorna modelos suportados pelo Copilot CLI (extraídos do probe/sessão ACP quando disponíveis, ou lista padrão segura do Copilot).
    - `generate_commit_message_in_dir()` e `generate_text_in_dir()` combinam system/user prompt em uma sessão ACP restrita no diretório do repositório ativo (`cwd`), acumulam `agent_message_chunk` e reutilizam `parse_commit_message`.
  - Adicionar testes de integração dentro de `src-tauri/src/services/ai/mod.rs` (`mod tests`), adquirindo explicitamente `let _policy = no_policy();` nos testes com mock ACP e `let _offline = crate::services::security::test_support::offline();` no teste de Modo Offline (para satisfazer `scripts/security-lock.test.mjs`):
    - Geração de mensagem de commit ponta a ponta via `AiService::generate_commit_message_in_dir` usando `GithubCopilotProvider` apontado para o mock ACP, validando também o registro no `AiLedger` (`is_local: false`, `provider_type: GithubCopilot`).
    - Explicação de diff ponta a ponta via `AiService::generate_text_for_feature_in_dir` com prompt de explicação de diff e resposta JSON estruturada vinda do mock ACP.
    - Bloqueio total no Modo Offline (verificando que `resolve_provider` / `generate_commit_message` recusam antes de invocar o processo ACP).
- **Verificação Sugerida (Avaliada no Diff)**: `Nível 3 (cargo test --manifest-path src-tauri/Cargo.toml services::ai)`
- **Critérios de Aceitação (Code Review)**:
  - `github_copilot.rs` não usa `reqwest`, nem `api_key`, nem `models.inference.ai.azure.com`.
  - Testes de integração cobrem geração de commit, explicação de diff e bloqueio em Modo Offline.
  - Chamadas via roteamento por tarefa (`AiTaskTier`) e ledger de uso (`AiLedger`) funcionam transparentemente para `GithubCopilot`.

---

### Etapa 4: Interface de Configurações de IA, Remoção Visual do GitHub Models, Traduções (i18n) e Testes Frontend
- **Objetivo**: Atualizar o menu **Recursos de IA** e a seção **Segurança** em `gn-settings-dialog.ts` para exibir o estado real do **GitHub Copilot CLI** (instalado, não instalado, autenticado + conta, requer autenticação), permitir configurar caminho opcional do executável, remover toda menção visual a `GitHub Models`, atualizar traduções XLIFF/locales e adaptar testes de UI/gate frontend.
- **Arquivos, Linhas e Símbolos Afetados**:
  - `src/components/dialogs/gn-settings-dialog.ts#L101-L121` (`providerStatusLabel`), `#L597-L610` (estado para `copilotPathInput`), `#L780-L838` (`handleTestProvider`, novo `handleSaveExecutablePath`), `#L2307-L2314` (descrição do Modo Offline), `#L2430-L2548` (seção `ai-features`)
  - `src/services/__tests__/ai-network-gate.test.ts#L1-L20`, `#L80-L95`
  - `src/components/dialogs/__tests__/gn-settings-dialog-ai.test.ts` (novos casos para estados do Copilot CLI e remoção de GitHub Models)
  - `src/i18n/xliff/pt-BR.xlf`, `src/i18n/xliff/es.xlf`, `src/i18n/xliff/fr.xlf` e `src/i18n/generated/locales/{pt-BR,es,fr}.ts`
- **Instruções Técnicas**:
  - Em `gn-settings-dialog.ts`:
    - Na descrição de `Offline Mode` (`#L2310`), substituir `GitHub Models` por `GitHub Copilot CLI`.
    - Em `providerStatusLabel`: tratar `provider.cliStatus?.state` para exibir `(Available)`, `(Not installed)`, `(Login required)` antes do fallback `(Unavailable)`, mantendo prioridade para `offline`/`allowlist` quando `probed === false`.
    - No `<select>` de `AI Provider`: exibir `GitHub Copilot CLI` quando disponível (ou com status claro quando instalado/selecionado), sem exigir API key.
    - Adicionar bloco dedicado para **GitHub Copilot CLI** na seção `ai-features` (sem campo de API key):
      - Badge de status: `Authenticated` (exibindo `accountLabel` se disponível), `Login required`, `Not installed` ou `Blocked (Offline)`.
      - Instrução acionável quando `not_installed` (instalar via `winget install GitHub.Copilot` ou `npm install -g @github/copilot`) ou `needs_auth` (executar `copilot login` no terminal).
      - Input opcional para caminho do executável (`placeholder="copilot (PATH)"`), botão `Save` (chama `aiService.setAiExecutablePath('github_copilot', value || null)`) e botão `Test` (chama `handleTestProvider('github_copilot')`).
    - Atualizar `handleTestProvider` (`gn-settings-dialog.ts#L818-L838`) para chamar `await this.loadAiProviders()` após concluir o teste (quando não bloqueado pelo gate), garantindo atualização imediata de `cliStatus`, `accountLabel` e lista de modelos, e para exibir mensagem adequada ao status do CLI/provider (sem dizer `"Check your API key"`) quando o provider não exige chave.
  - Atualizar traduções nos arquivos `.xlf` (`pt-BR`, `es`, `fr`) — substituindo `GitHub Models` e traduzindo as novas strings `msg(...)` — e rodar `npm run localize:build`.
  - Atualizar `ai-network-gate.test.ts` (comentários/fixtures) e `gn-settings-dialog-ai.test.ts` cobrindo bloqueio offline e renderização dos estados do Copilot CLI (e recarga de status após `Test`).
- **Verificação Sugerida (Avaliada no Diff)**: `Nível 3 (npm run localize:build && npm run typecheck && npm run lint && npm test)`
- **Critérios de Aceitação (Code Review)**:
  - `git grep "GitHub Models" src/` retorna zero ocorrências.
  - Nenhuma UI de API key aparece para `GitHub Copilot CLI`.
  - `scripts/i18n-coverage.test.mjs`, `npm run typecheck`, `npm run lint` e `web-test-runner` passam integralmente.

---

### Etapa 5: Documentação do Usuário e Verificação Final de Contratos
- **Objetivo**: Documentar instalação, login, uso via ACP restrito, créditos/cotas do Copilot Pro e políticas organizacionais, atualizar referências públicas residuais (`site/index.html`) e executar a bateria completa de verificação.
- **Arquivos, Linhas e Símbolos Afetados**:
  - `docs/github-copilot-cli.md` (novo guia dedicado)
  - `README.md` (referência breve na seção de Recursos de IA, se aplicável)
  - `site/index.html#L1362` (substituir `GitHub Models` por `GitHub Copilot CLI` em `data-i18n` e no texto em inglês)
- **Instruções Técnicas**:
  - Criar `docs/github-copilot-cli.md` cobrindo:
    - Pré-requisitos e instalação (Windows via WinGet e npm; macOS/Linux).
    - Autenticação (`copilot login`) e esclarecimento de que o Gitduda não lê nem armazena tokens no keyring.
    - Configuração opcional do caminho do executável em **Configurações > Recursos de IA**.
    - Modelo de segurança: ACP em modo restrito (sem ferramentas de escrita/shell/MCP) e respeito ao **Modo Offline** / **Allowlist Remota** (`api.githubcopilot.com`).
    - Créditos/cotas da assinatura Copilot Pro, limites de modelo e respeito a políticas organizacionais e exclusões de conteúdo do GitHub.
  - Atualizar `site/index.html#L1362` substituindo `GitHub Models` por `GitHub Copilot CLI`.
  - Executar verificação final completa: `npm run test:contract`, `npm run typecheck`, `npm run lint`, `npm test` e `cargo test --manifest-path src-tauri/Cargo.toml`.
- **Verificação Sugerida (Avaliada no Diff)**: `Nível 2 (npm run test:contract && npm run typecheck && cargo test --manifest-path src-tauri/Cargo.toml)`
- **Critérios de Aceitação (Code Review)**:
  - Documentação cobre instalação, login, créditos/cotas e políticas organizacionais.
  - Todos os testes (contrato, frontend e Rust) passam sem regressões.
