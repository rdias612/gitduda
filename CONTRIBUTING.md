# Contributing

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
npm run typecheck
npm run lint
npm test
npm run lint:backend
```
