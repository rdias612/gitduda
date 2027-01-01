/**
 * Contract test for the eslint-rules/no-raw-tauri-listen rule.
 *
 * The rule is what keeps raw `listen()` calls from creeping back in and
 * bypassing the teardown-safe wrapper in src/services/tauri-api.ts.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Linter } from 'eslint'
import tseslint from 'typescript-eslint'
import rule from '../eslint-rules/no-raw-tauri-listen.mjs'

const linter = new Linter()
const config = [
  {
    files: ['**/*.ts'],
    languageOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' },
    plugins: { gitduda: { rules: { 'no-raw-tauri-listen': rule } } },
    rules: { 'gitduda/no-raw-tauri-listen': 'error' },
  },
]

function lint(code, filename = 'src/services/example.service.ts') {
  return linter.verify(code, config, { filename })
}

test('flags a direct value import of listen', () => {
  const messages = lint("import { listen } from '@tauri-apps/api/event'\nvoid listen\n")
  assert.equal(messages.length, 1)
  assert.equal(messages[0].ruleId, 'gitduda/no-raw-tauri-listen')
  assert.match(messages[0].message, /listenToEvent/)
})

test('flags once as well, since it has the same bypass problem', () => {
  const messages = lint("import { once } from '@tauri-apps/api/event'\nvoid once\n")
  assert.equal(messages.length, 1)
  assert.equal(messages[0].ruleId, 'gitduda/no-raw-tauri-listen')
})

test('allows type-only imports of UnlistenFn and listen', () => {
  const code = ["import type { UnlistenFn, listen } from '@tauri-apps/api/event'", 'export type L = UnlistenFn', 'export type F = typeof listen'].join('\n')
  assert.deepEqual(lint(code), [])
})

test('allows emit and other modules', () => {
  const code = ["import { emit } from '@tauri-apps/api/event'", "import { listen } from './other.ts'", 'void emit', 'void listen'].join('\n')
  assert.deepEqual(lint(code), [])
})

test('allows the wrapper module itself', () => {
  const messages = lint("import { listen } from '@tauri-apps/api/event'\nvoid listen\n", 'src/services/tauri-api.ts')
  assert.deepEqual(messages, [])
})

test('allows listenToEvent from tauri-api', () => {
  const code = "import { listenToEvent } from './tauri-api.ts'\nvoid listenToEvent\n"
  assert.deepEqual(lint(code), [])
})
