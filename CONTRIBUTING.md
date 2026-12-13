# Contributing

## Prerequisites

- **Node.js** 24+
- **Rust** 1.95+
- **Git** 2.20+

For platform-specific native dependencies (Windows Build Tools / NASM / LLVM, Linux GTK/WebKit packages, macOS Xcode Command Line Tools), see [Build & Development](README.md#build--development).

## Setup

Install dependencies:

```bash
npm install
```

The `postinstall` script configures Git to use the repository hook directory `.githooks`.
To configure hooks manually:

```bash
npm run setup:hooks
```

## Pre-commit hook

Every commit runs:

```bash
npm run lint:backend
```

This checks Rust formatting and Clippy warnings. Fix formatting with:

```bash
npm run lint:backend:fix
```

This applies `rustfmt` and automatic Clippy suggestions.

Then stage the Rust changes and commit again.

Use `git commit --no-verify` only for exceptional cases. GitHub Actions remains the
authoritative check and must pass before merging.

## Verification

```bash
npm run typecheck          # TypeScript checks (src + e2e)
npm run lint               # ESLint (src + e2e)
npm run format:check       # Prettier check (src, e2e, scripts)
npm test                   # Contract tests, infra tests, and Web Test Runner unit suite
npm run test:e2e           # Playwright E2E suite
npm run lint:backend       # Rust cfg-mutation guard, rustfmt --check, and Clippy
cargo test --manifest-path src-tauri/Cargo.toml
```

### Auto-fix shortcuts

```bash
npm run lint:fix           # ESLint --fix (prompts to commit)
npm run format             # Prettier --write (prompts to commit)
npm run lint:format:commit # Run lint + format fixes and commit
```

### Contract tests

`npm test` (or `npm run test:contract`) enforces repository-wide invariants:

- **`ipc-contract.test.mjs`**: Every `invokeCommand(...)` literal on the frontend must be registered in `tauri::generate_handler![...]` inside `src-tauri/src/lib.rs` (using Rust `snake_case` / TS `camelCase`).
- **`ai-endpoint-contract.test.mjs`**: `PROVIDER_DEFAULT_ENDPOINTS` in `src/services/ai.service.ts` must mirror `AiProviderType::default_endpoint` in `src-tauri/src/services/ai/mod.rs`.
- **`i18n-coverage.test.mjs`**: Every `msg()` string must be extracted and translated in `src/i18n/xliff/*.xlf` (`npm run localize:extract && npm run localize:build`), and the backticked list under *"What is localised today"* in [docs/localisation.md](docs/localisation.md) must match the exact set of files containing `msg()` calls.
- **`version-sync.test.mjs`**: Package versions across `package.json`, `mcp-server/package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, and `src-tauri/tauri.conf.json` must stay synchronized (`npm run sync-version`).
