# Copilot Instructions for Gitduda

## Project Overview

Gitduda is a modern, cross-platform Git GUI client built with **Tauri 2.0**, **Lit** (web components), and **Rust**. It's designed to be a fast, privacy-first alternative to existing Git clients with no telemetry, no account requirements, and offline-first operation.

### Key Technologies & Versions

- **Frontend**: TypeScript 6.0+, Lit 3.3+, Vite 8.3+, Shiki 4.6+, `@xterm/xterm` 6.0, `@lit/localize` 0.12 (`en`, `es`, `fr`, `pt-BR`)
- **Backend**: Rust 1.95+ (`edition = "2021"`), Tauri 2.0
- **Git Operations**: libgit2 (`git2` 0.21) for core operations, system Git for complex tasks
- **State & Local Index**: Zustand 5.1+, SQLite (`rusqlite` 0.41 with bundled FTS5 + BM25 for persistent full-text commit search), `keyring` 3 (Windows/Linux; macOS uses `security` CLI)
- **Testing**: Node native test runner (`node --test` for contract/infra suites), Web Test Runner 1.0, Playwright 1.65 (E2E)
- **Build System**: Vite (frontend), Cargo (backend)

## Repository Structure

```
gitduda/
├── src/                      # Frontend (TypeScript/Lit)
│   ├── components/           # UI web components
│   │   ├── common/           # Shared components (buttons, inputs, etc.)
│   │   ├── dashboard/        # Workspace/home dashboard views
│   │   ├── dialogs/          # Modal dialogs (settings, auth, AI routing/ledger, etc.)
│   │   ├── graph/            # Commit graph UI components
│   │   ├── mcp/              # MCP consent/status components
│   │   ├── panels/           # Content panels (diff, blame, terminal, etc.)
│   │   ├── sidebar/          # Navigation sidebars
│   │   ├── toolbar/          # Top toolbar
│   │   └── welcome/          # Welcome / empty state screen
│   ├── graph/                # Virtualized commit graph engine & layout
│   ├── i18n/                 # @lit/localize runtime, XLIFF files, generated locales
│   ├── mixins/               # Reusable Lit mixins
│   ├── services/             # IPC, Git, AI, forge, and MCP service wrappers
│   ├── stores/               # Zustand state management
│   ├── test-utils/           # Frontend unit test helpers
│   ├── types/                # TypeScript type definitions
│   ├── styles/               # CSS and design tokens
│   └── utils/                # Helper functions
│
├── src-tauri/                # Backend (Rust)
│   ├── src/
│   │   ├── commands/         # Tauri #[tauri::command] IPC handlers
│   │   ├── models/           # Data structures
│   │   ├── services/         # Business logic (git, ai, mcp, security, commit_index)
│   │   ├── utils/            # Rust helper utilities
│   │   ├── lib.rs            # Tauri app setup & generate_handler! registration
│   │   └── main.rs           # Binary entry point (--mcp-stdio dispatch + gitduda_lib::run())
│   ├── capabilities/         # Tauri capability permissions
│   ├── icons/                # App icons (generated via npm run icons:build)
│   ├── tests/                # Rust integration tests (e.g. CSP, Windows manifest)
│   ├── Cargo.toml            # Rust dependencies
│   └── tauri.conf.json       # Tauri configuration (plus tauri.windows.conf.json)
│
├── mcp-server/               # @gitduda/mcp-server npm stdio bridge
├── e2e/                      # End-to-end tests (Playwright: fixtures, pages, tests)
├── scripts/                  # Contract tests (ipc, ai-endpoint, i18n, version) & release/build tools
├── packaging/                # Distribution manifests (homebrew, msix, scoop, winget)
├── site/                     # Static website (gitduda.dev.br)
├── docs/                     # Technical documentation & guides
├── .githooks/                # Git hooks (pre-commit runs npm run lint:backend)
├── .github/                  # GitHub configuration
│   ├── workflows/            # CI/CD & release pipelines
│   └── copilot-instructions.md
├── run-dev.ps1               # Windows dev bootstrap & compact-profile launcher
├── run-dev.bat               # Windows CMD wrapper for run-dev.ps1
└── README.md                 # Project documentation
```

## Installation & Setup

### Prerequisites

1. **Node.js** 24+ (for frontend development and contract/infra test suites; `mcp-server/` supports Node.js 20+)
2. **Rust** 1.95+ (install via [rustup](https://rustup.rs/))
3. **System Git** 2.20+ (required for advanced Git operations)

### Platform-Specific Dependencies

#### macOS
```bash
xcode-select --install
```

#### Linux (Debian/Ubuntu)
```bash
sudo apt-get update
sudo apt-get install -y \
  libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev \
  librsvg2-dev \
  libssl-dev \
  libgtk-3-dev \
  libglib2.0-dev \
  libdbus-1-dev
```

#### Windows
Install [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with "Desktop development with C++" workload, plus **NASM** and **LLVM** (`.\run-dev.ps1` detects them automatically).

### Initial Setup

```bash
# Clone the repository
git clone https://github.com/rdias612/gitduda.git
cd gitduda

# Install frontend dependencies
npm install

# Start development mode (runs both frontend and backend)
npm run tauri:dev
```

## Development Workflow

### Build Commands

| Command | Description |
|---------|-------------|
| `npm run dev` | Start Vite dev server only (frontend) |
| `npm run tauri:dev` | Run app in development mode (frontend + backend) |
| `npm run tauri:build` | Build production application |
| `npm run build` | Build frontend only |
| `.\run-dev.ps1` / `run-dev.bat` | Windows dev launcher (`-Release`, `-Install`, `-Check`, `-FullDebug`) |
| `npm run localize:extract` | Extract `@lit/localize` source messages into `src/i18n/xliff/*.xlf` |
| `npm run localize:build` | Build generated `@lit/localize` locale modules |
| `npm run icons:build` | Regenerate app icons from source assets |
| `npm run setup:hooks` | Configure Git `core.hooksPath` to `.githooks` (runs on `postinstall`) |
| `npm run sync-version` | Sync version across `package.json`, `mcp-server/package.json`, `Cargo.toml`, `Cargo.lock`, `tauri.conf.json` |
| `npm run release:prepare` | Interactive release preparation script |

### Testing Commands

**IMPORTANT**: Always run tests before committing changes.

```bash
# Run contract tests, infra tests, and Web Test Runner unit suite
npm test

# Run contract tests only (IPC, AI endpoints, i18n coverage, version sync, hooks, menus, security)
npm run test:contract

# Run infra tests only (mcp-server and .github/scripts)
npm run test:infra

# Run unit tests in watch mode (for TDD)
npx web-test-runner --watch

# Run backend Rust unit & integration tests
cargo test --manifest-path src-tauri/Cargo.toml

# Run end-to-end tests
npm run test:e2e

# Run E2E tests interactively
npm run test:e2e -- --ui

# Type check without emitting files
npm run typecheck
```

### Linting & Formatting

**CRITICAL**: These checks MUST pass before any commit.

```bash
# Lint TypeScript code
npm run lint

# Lint and auto-fix issues (prompts to commit)
npm run lint:fix

# Format code with Prettier (prompts to commit)
npm run format

# Lint, format, and commit fixes automatically
npm run lint:format:commit

# Check formatting without modifying files
npm run format:check

# Run backend Rust checks (cfg mutations guard + rustfmt --check + Clippy -D warnings)
npm run lint:backend

# Auto-fix Rust Clippy warnings and format with rustfmt
npm run lint:backend:fix
```

### Pre-commit Checklist

Run ALL of these before committing:

```bash
# Quick check (all-in-one)
npm run lint && npm run typecheck && npm run format:check && npm run test:contract && npm run lint:backend

# Also verify no snake_case in Tauri API calls (should return no matches)
grep -rn "_[a-z]*:" src/types/api.types.ts | grep -v "//"
```

## Coding Standards

### TypeScript/Frontend

1. **Web Components**: Use Lit web components with decorators
   - `@customElement('element-name')` for component registration
   - `@property()` for reactive properties
   - `@state()` for internal state

2. **Type Safety**:
   - Use explicit types, avoid `any` (warnings allowed with justification)
   - Enable strict mode TypeScript checks
   - Use TypeScript 6.0+ features

3. **Import Paths**: Use path aliases defined in `tsconfig.json`
   - `@/*` for `src/*`
   - `@components/*`, `@stores/*`, `@services/*`, etc.

4. **State Management**:
   - Use Zustand for global state
   - Keep component state local when possible
   - Follow reactive patterns

5. **ESLint Rules**: Follow `eslint.config.mjs` configuration
   - Unused vars: Warn (prefix with `_` to ignore)
   - No explicit any: Warn
   - No console: Off (logging is allowed)

6. **Testing**:
   - Unit tests in `src/**/__tests__/*.test.ts`
   - Use `@open-wc/testing` for Lit components
   - Mock Tauri IPC calls with `@tauri-apps/api`
   - Mock external dependencies
   - E2E tests in `e2e/tests/*.spec.ts` using Playwright

### Rust/Backend

1. **Rust Edition**: 2021, minimum version 1.95

2. **Code Style**:
   - Run `npm run lint:backend` (runs `check-rust-cfg-mutations.mjs`, `cargo fmt --check`, and `cargo clippy --all-targets -- -D warnings`)
   - Use `npm run lint:backend:fix` to auto-fix Clippy suggestions and apply `rustfmt`
   - Follow Rust naming conventions (snake_case for functions/variables)

3. **Error Handling**:
   - Use `thiserror` for custom errors
   - Use `anyhow` for application-level error handling
   - Return `Result<T, E>` for fallible operations

4. **Tauri Commands**:
   - Place in `src-tauri/src/commands/`
   - Register in `tauri::generate_handler![...]` in `src-tauri/src/lib.rs` (validated by `scripts/ipc-contract.test.mjs`)
   - Use `#[tauri::command]` macro
   - Return `Result<T, String>` or custom error types
   - **CRITICAL**: Use snake_case in Rust; Tauri auto-converts to camelCase for TypeScript

5. **Git Operations**:
   - Prefer libgit2 (via `git2` crate) for core operations (fast, portable)
   - Use system Git (via shell) for complex operations (rebase, submodules)
   - Document why system Git is needed when used

6. **Testing**:
   - Unit tests live in inline `#[cfg(test)]` modules inside `src-tauri/src/` (integration harness tests live in `src-tauri/tests/`)
   - Use Rust's built-in test framework
   - Test Git operations with `tempfile` repositories

## Tauri Naming Convention (CRITICAL)

**Automatic Conversion**: Tauri converts between Rust's snake_case and TypeScript's camelCase.

- Rust command parameter: `target_ref: String` → TypeScript: `targetRef: string`
- Rust: `no_ff: Option<bool>` → TypeScript: `noFf?: boolean`
- Rust: `include_untracked: bool` → TypeScript: `includeUntracked: boolean`

**Rules**:
- ✅ Always use snake_case in Rust code
- ✅ Always use camelCase in TypeScript code
- ❌ Never use snake_case in TypeScript when calling Tauri commands
- ❌ Never use camelCase in Rust command parameters

**Pre-commit check**:
```bash
# Should return no matches
grep -rn "_[a-z]*:" src/types/api.types.ts src/services/git.service.ts src/app-shell.ts src/components/ --include="*.ts" | grep -v "node_modules" | grep -v "__tests__"
```

## Architecture & Design Patterns

### Multi-Process Architecture

- **Frontend Process**: Web UI in WebView (Lit components, Zustand state)
- **Backend Process**: Rust application (Tauri commands, Git operations)
- **IPC**: Type-safe communication via Tauri's command system

### Key Design Decisions

1. **libgit2** for core Git operations (staging, commits, branches) - speed and portability
2. **System Git** for complex operations (rebase, submodules) - avoid libgit2 limitations
3. **Zustand** for reactive state management on frontend
4. **SQLite FTS5 & BM25 Search**: `rusqlite` (bundled SQLite FTS5 with BM25 ranking) for persistent per-repository full-text commit indexing and search
5. **Pluggable AI & MCP**: 8 AI providers (local Ollama/LM Studio, OpenAI, Anthropic, GitHub Copilot CLI via ACP, Google Gemini, DeepSeek, Z.AI) with per-task routing and an in-memory AI Privacy Ledger, plus an embedded 36-tool MCP server (`src-tauri/src/services/ai/mcp/`) with HTTP and stdio transports (`@gitduda/mcp-server`, `gitduda --mcp-stdio`)

### File Organization

- Frontend: Feature-based organization (components by type, not by feature)
- Backend: Layer-based organization (commands, services, models)
- Shared types: `src/types/` and `src-tauri/src/models/`

## Testing Requirements

### When Adding New Features

1. **Unit & Contract Tests**: REQUIRED for all new components, services, and IPC/AI/i18n surfaces
   - Frontend: `src/**/__tests__/*.test.ts`
   - Backend: inline `#[cfg(test)]` modules in `src-tauri/src/` (and integration tests in `src-tauri/tests/`)
   - Contract & Infra suites: `scripts/*.test.mjs`, `mcp-server/test/*.test.mjs`, `.github/scripts/*.test.mjs`
   - Note: `scripts/i18n-coverage.test.mjs` requires every `msg()` call site to be translated in `src/i18n/xliff/*.xlf` and `docs/localisation.md` *"What is localised today"* to list the exact localised files
   - Test edge cases, error handling, boundary conditions

2. **Integration Tests**: REQUIRED for user-facing features
   - E2E tests in `e2e/tests/*.spec.ts`
   - Test complete user workflows
   - Include tests for user interactions

3. **Test Patterns**:
   - Follow existing test patterns in the codebase
   - Use `@open-wc/testing` for Lit component tests
   - Use Playwright for E2E tests
   - Mock external dependencies (Tauri invoke, network calls)

### Running Tests

```bash
# Unit tests (fast, run frequently)
npm test

# E2E tests (slow, run before PR)
npm run test:e2e
```

## Boundaries & Exclusions

### DO NOT Modify

1. **Build Artifacts**: `node_modules/`, `target/`, `dist/`
2. **IDE/OS Files**: `.idea/`, `.vscode/`, `.DS_Store`
3. **Test Results**: `e2e/test-results/`, `playwright-report/`
4. **Environment Files**: `.env`, `.env.local` (never commit secrets)
5. **Git Internals**: `.git/` directory
6. **CI/CD Workflows**: `.github/workflows/` (unless explicitly requested)
7. **Tauri Config**: `src-tauri/tauri.conf.json` (requires careful review)

### DO NOT

- Add new dependencies without justification (keep bundle size small)
- Introduce telemetry, analytics, or external tracking
- Add cloud dependencies or account requirements
- Remove or modify existing tests (could cause regressions)
- Use deprecated APIs or libraries
- Introduce security vulnerabilities
- Break offline-first functionality

### Style Guidelines

- **Comments**: Only add if they match existing style or explain complex logic
- **Libraries**: Use existing libraries when possible; avoid adding new ones
- **Formatting**: Let Prettier/rustfmt handle formatting
- **Naming**: Follow TypeScript/Rust conventions consistently

## Common Tasks

### Adding a New Tauri Command

1. Create Rust function in `src-tauri/src/commands/`
2. Use `#[tauri::command]` macro
3. Register in `tauri::generate_handler![...]` in `src-tauri/src/lib.rs` (note: `main.rs` only handles `--mcp-stdio` and calls `gitduda_lib::run()`)
4. Define TypeScript types in `src/types/api.types.ts` (use camelCase)
5. Create service wrapper in `src/services/` if needed
6. Run `npm run test:contract` to verify IPC contract parity and add unit tests
7. Update documentation if public API

### Adding a New UI Component

1. Create component in `src/components/<category>/`
2. Use `@customElement` decorator
3. Define props with `@property()` or `@state()`
4. Add styles (scoped to component)
5. Create unit tests in `__tests__/` subdirectory
6. Document props and events
7. Add to E2E tests if user-facing

### Adding a Git Operation

1. Implement in `src-tauri/src/services/git/` (prefer libgit2)
2. Add Tauri command in `src-tauri/src/commands/git/`
3. Create TypeScript service wrapper in `src/services/git.service.ts`
4. Add unit tests (Rust and TypeScript)
5. Add E2E test for user workflow
6. Update documentation

## Performance Considerations

- **Large Repositories**: Use pagination, virtual scrolling, lazy loading
- **Git Operations**: Prefer libgit2 for speed; use background threads for long operations
- **State Updates**: Batch state updates in Zustand to avoid excessive renders
- **Bundle Size**: Keep dependencies minimal; use dynamic imports for large features
- **Memory**: Clean up event listeners and subscriptions in component lifecycle

## Security Best Practices

- **Input Validation**: Validate all user input before Git operations
- **Path Traversal**: Use safe path operations, avoid user-controlled paths
- **Credentials**: Use platform keyring (keyring crate), never store in plaintext
- **OAuth Tokens**: Store in OS keyring via the `keyring` crate
- **Shell Commands**: Sanitize inputs when invoking system Git
- **GPG**: Validate GPG keys before signing

## CI/CD

GitHub Actions workflows in `.github/workflows/`:
- `ci.yml`: Lint, type check, contract/unit/E2E/backend checks on every push/PR
- `build.yml`: Build releases for Windows, Linux, and macOS Apple Silicon (`build_macos` opts into macOS on manual non-release test builds) and MSIX Store packages when MSIX variables are configured
- `publish-packages.yml`, `pages.yml`, `security-audit.yml`, `dependabot-auto-merge.yml`: Package registry sync, website deployment, security audits, and dependency updates

All required workflows must pass before merging.

## Resources & Documentation

- **Main Docs**: [README.md](../README.md)
- **Contributing & Hooks**: [CONTRIBUTING.md](../CONTRIBUTING.md)
- **AI Providers**: [docs/ai-providers.md](../docs/ai-providers.md)
- **MCP Server**: [docs/mcp-server.md](../docs/mcp-server.md)
- **SSH & Transport**: [docs/ssh-and-transport.md](../docs/ssh-and-transport.md)
- **OAuth Setup**: [docs/oauth-setup.md](../docs/oauth-setup.md)
- **Localisation**: [docs/localisation.md](../docs/localisation.md)
- **Packaging & Releases**: [docs/packaging.md](../docs/packaging.md)
- **Microsoft Store (MSIX)**: [docs/microsoft-store-web-installer.md](../docs/microsoft-store-web-installer.md)
- **Website Maintenance**: [docs/website.md](../docs/website.md)
- **Tauri Docs**: https://v2.tauri.app/
- **Lit Docs**: https://lit.dev/
- **libgit2 Docs**: https://libgit2.org/

## Quick Reference

### Most Common Commands

```bash
# Development
npm run tauri:dev              # Start dev mode
npm run lint && npm test       # Quick validation

# Pre-commit
npm run lint && npm run typecheck && npm run format:check && npm run test:contract && npm run lint:backend

# Build
npm run tauri:build            # Production build

# Testing
npm test                       # Contract + infra + Web Test Runner unit tests
npm run test:e2e               # E2E tests
```

### File Paths Reference

- Frontend components: `src/components/<category>/<name>.ts`
- Rust commands: `src-tauri/src/commands/<category>.rs` (registered in `src-tauri/src/lib.rs`)
- Services: `src/services/<name>.service.ts`
- Types: `src/types/<name>.types.ts`
- Tests (TS): `src/**/__tests__/*.test.ts`
- Tests (Rust): inline `#[cfg(test)]` modules in `src-tauri/src/` (integration tests in `src-tauri/tests/`)
- E2E: `e2e/tests/<feature>.spec.ts`

---

**For more details**, see:
- [README.md](../README.md) - Project overview and features
