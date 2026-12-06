import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { findCfgOnlyMutations } from './check-rust-cfg-mutations.mjs'

const root = join(import.meta.dirname, '..')
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

test('backend lint runs cfg mutation contract check', () => {
  assert.match(packageJson.scripts['lint:backend'], /check-rust-cfg-mutations\.mjs/)
})

test('detects cfg-only mutable rebinding', () => {
  const source = `
fn normalize() {
    let mut joined = "value";
    #[cfg(windows)]
    {
        joined = joined.to_ascii_lowercase();
    }
    joined
}
`
  assert.deepEqual(findCfgOnlyMutations(source), [{ name: 'joined', line: 3 }])
})

test('allows mut variables assigned outside cfg blocks', () => {
  const source = `
fn normalize() {
    let mut joined = "value";
    joined = joined.trim().to_string();
    #[cfg(windows)]
    {
        joined = joined.to_ascii_lowercase();
    }
    joined
}
`
  assert.deepEqual(findCfgOnlyMutations(source), [])
})
