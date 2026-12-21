import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseArgs, resolveExecutable, runFixAndCommit } from './fix-and-commit.mjs'

const root = join(import.meta.dirname, '..')
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

function createTempGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'gitduda-fix-commit-'))
  execFileSync('git', ['init', '--quiet'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'e2e'), { recursive: true })
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'src-tauri'), { recursive: true })
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const x = 1\n')
  writeFileSync(join(dir, 'src-tauri', 'Cargo.toml'), '[package]\nname = "test"\nversion = "0.1.0"\n')
  writeFileSync(join(dir, 'README.md'), '# Repo\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '--quiet', '-m', 'Initial commit'], { cwd: dir })
  return dir
}

test('parseArgs parses modes and --commit flag', () => {
  assert.deepEqual(parseArgs(['lint']), { mode: 'lint', autoCommit: false })
  assert.deepEqual(parseArgs(['format', '--commit']), { mode: 'format', autoCommit: true })
  assert.deepEqual(parseArgs(['all', '--commit=true']), { mode: 'all', autoCommit: true })
  assert.deepEqual(parseArgs(['lint', '--commit=false']), { mode: 'lint', autoCommit: false })
  assert.throws(() => parseArgs([]), /Uso:/)
  assert.throws(() => parseArgs(['unknown']), /Uso:/)
  assert.throws(() => parseArgs(['lint', '--bad']), /Uso:/)
})

test('resolveExecutable uses Windows command extensions', () => {
  assert.equal(resolveExecutable('npm', 'win32'), 'npm.cmd')
  assert.equal(resolveExecutable('cargo', 'win32'), 'cargo.exe')
  assert.equal(resolveExecutable('npm', 'linux'), 'npm')
})

test('package.json wires lint:fix, format, and lint:format:commit scripts', () => {
  assert.equal(packageJson.scripts['lint:fix'], 'node scripts/fix-and-commit.mjs lint')
  assert.equal(packageJson.scripts.format, 'node scripts/fix-and-commit.mjs format')
  assert.equal(packageJson.scripts['lint:format:commit'], 'node scripts/fix-and-commit.mjs all --commit')
})

test('runFixAndCommit blocks when target directories already have pending changes', async () => {
  const dir = createTempGitRepo()
  try {
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const x = 2\n')
    let called = false
    await assert.rejects(
      () =>
        runFixAndCommit(['lint'], {
          cwd: dir,
          runStep: () => {
            called = true
          },
          ask: async () => 's',
          log: () => {},
        }),
      /alterações pendentes/,
    )
    assert.equal(called, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runFixAndCommit returns without prompting when no changes are produced', async () => {
  const dir = createTempGitRepo()
  try {
    let asked = false
    const result = await runFixAndCommit(['format'], {
      cwd: dir,
      runStep: () => {},
      ask: async () => {
        asked = true
        return 's'
      },
      log: () => {},
    })
    assert.deepEqual(result, { changed: false, committed: false })
    assert.equal(asked, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runFixAndCommit respects negative prompt answer and keeps changes unstaged', async () => {
  const dir = createTempGitRepo()
  try {
    const result = await runFixAndCommit(['lint'], {
      cwd: dir,
      runStep: () => {
        writeFileSync(join(dir, 'src', 'app.ts'), 'export const x = 42\n')
      },
      ask: async () => 'n',
      log: () => {},
    })
    assert.deepEqual(result, { changed: true, committed: false })
    const logCount = execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    assert.equal(logCount, '1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runFixAndCommit commits only target fixes when prompt is confirmed and leaves unrelated files untouched', async () => {
  const dir = createTempGitRepo()
  try {
    writeFileSync(join(dir, 'README.md'), '# Edited outside target\n')
    const result = await runFixAndCommit(['lint'], {
      cwd: dir,
      runStep: () => {
        writeFileSync(join(dir, 'src', 'app.ts'), 'export const x = 42\n')
      },
      ask: async () => 's',
      log: () => {},
    })
    assert.deepEqual(result, { changed: true, committed: true })
    const filesInCommit = execFileSync('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    assert.equal(filesInCommit, 'src/app.ts')
    const readmeStatus = execFileSync('git', ['status', '--porcelain', '--', 'README.md'], { cwd: dir, encoding: 'utf8' }).trim()
    assert.equal(readmeStatus, 'M README.md')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runFixAndCommit auto-commits without prompting when --commit is passed', async () => {
  const dir = createTempGitRepo()
  try {
    let asked = false
    const steps = []
    const commands = []
    const result = await runFixAndCommit(['all', '--commit'], {
      cwd: dir,
      runStep: (bin, args) => {
        steps.push([bin, args])
        writeFileSync(join(dir, 'scripts', 'helper.mjs'), 'export const ok = true\n')
      },
      runCommand: (command, args) => {
        commands.push([command, args])
      },
      ask: async () => {
        asked = true
        return 'n'
      },
      log: () => {},
    })
    assert.deepEqual(result, { changed: true, committed: true })
    assert.equal(asked, false)
    assert.equal(steps.length, 2)
    assert.deepEqual(commands, [
      ['cargo', ['fmt', '--manifest-path', 'src-tauri/Cargo.toml']],
      ['npm', ['run', 'lint:backend']],
    ])
    const subject = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: dir, encoding: 'utf8' }).trim()
    assert.ok(subject.length <= 72)
    assert.match(subject, /^[A-ZÁÀÂÃÉÊÍÓÔÕÚÇ]/)
    assert.doesNotMatch(subject, /^(feat|fix|chore|docs):/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runFixAndCommit aborts without prompting or committing when a step fails', async () => {
  const dir = createTempGitRepo()
  try {
    let asked = false
    await assert.rejects(
      () =>
        runFixAndCommit(['lint', '--commit'], {
          cwd: dir,
          runStep: () => {
            writeFileSync(join(dir, 'src', 'app.ts'), 'export const x = 99\n')
            throw new Error('eslint failed')
          },
          ask: async () => {
            asked = true
            return 's'
          },
          log: () => {},
        }),
      /eslint failed/,
    )
    assert.equal(asked, false)
    const logCount = execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    assert.equal(logCount, '1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
