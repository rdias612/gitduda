import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setupHooks } from './setup-hooks.mjs'

const root = join(import.meta.dirname, '..')
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

test('repository pre-commit hook runs backend lint', () => {
  const hook = readFileSync(join(root, '.githooks', 'pre-commit'), 'utf8')
  assert.match(hook, /npm run lint:backend/)
})

test('npm setup and install configure repository hooks', () => {
  assert.equal(packageJson.scripts['setup:hooks'], 'node scripts/setup-hooks.mjs')
  assert.equal(packageJson.scripts.postinstall, 'node scripts/setup-hooks.mjs')
})

test('backend fix script includes rustfmt and automatic Clippy fixes', () => {
  assert.match(packageJson.scripts['lint:backend:fix'], /cargo fmt/)
  assert.match(packageJson.scripts['lint:backend:fix'], /cargo clippy --fix/)
})

test('setup-hooks configures core.hooksPath in a git repository', () => {
  const temporaryRepo = mkdtempSync(join(tmpdir(), 'gitduda-hooks-'))
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: temporaryRepo })
    mkdirSync(join(temporaryRepo, '.githooks'))
    setupHooks(temporaryRepo)
    const hooksPath = execFileSync(
      'git',
      ['config', '--get', 'core.hooksPath'],
      { cwd: temporaryRepo, encoding: 'utf8' },
    ).trim()
    assert.equal(hooksPath, '.githooks')
  } finally {
    rmSync(temporaryRepo, { recursive: true, force: true })
  }
})
