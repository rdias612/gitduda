import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'

const rootDir = join(import.meta.dirname, '..')

const MODES = {
  lint: {
    targets: ['src', 'e2e'],
    steps: [['eslint/bin/eslint.js', ['src', 'e2e', '--fix']]],
    commitTitle: 'Aplicar correções automáticas de lint no frontend',
    commitBody: 'Executa o ESLint com correção automática em src e e2e para resolver apontamentos corrigíveis sem alterar a lógica intencional.',
  },
  format: {
    targets: ['src', 'e2e', 'scripts'],
    steps: [['prettier/bin/prettier.cjs', ['--write', 'src', 'e2e', 'scripts']]],
    commitTitle: 'Formatar arquivos do frontend e scripts com Prettier',
    commitBody: 'Padroniza a formatação de código em src, e2e e scripts usando as regras do Prettier configuradas no repositório.',
  },
  all: {
    targets: ['src', 'e2e', 'scripts', 'src-tauri'],
    steps: [
      ['eslint/bin/eslint.js', ['src', 'e2e', '--fix']],
      ['prettier/bin/prettier.cjs', ['--write', 'src', 'e2e', 'scripts']],
    ],
    rustFix: ['cargo', ['fmt', '--manifest-path', 'src-tauri/Cargo.toml']],
    rustValidation: ['npm', ['run', 'lint:backend']],
    commitTitle: 'Corrigir lint e formatar código com Prettier',
    commitBody: 'Aplica correções do ESLint, padroniza front-end com Prettier e Rust com rustfmt, além de validar o backend.',
  },
}

/**
 * Parses CLI arguments into mode (`lint`, `format`, `all`) and `autoCommit` flag.
 */
export function parseArgs(argv) {
  let mode = null
  let autoCommit = false

  for (const arg of argv) {
    if (arg === '--commit' || arg === '--commit=true') {
      autoCommit = true
    } else if (arg === '--commit=false') {
      autoCommit = false
    } else if (!arg.startsWith('-') && mode === null && Object.hasOwn(MODES, arg)) {
      mode = arg
    } else {
      throw new Error('Uso: node scripts/fix-and-commit.mjs <lint|format|all> [--commit]')
    }
  }

  if (!mode) {
    throw new Error('Uso: node scripts/fix-and-commit.mjs <lint|format|all> [--commit]')
  }

  return { mode, autoCommit }
}

async function promptConfirm(question) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await prompt.question(question)).trim().toLowerCase()
  } finally {
    prompt.close()
  }
}

function getPendingStatus(cwd, targets) {
  return execFileSync('git', ['status', '--porcelain', '--', ...targets], { cwd, encoding: 'utf8' })
}

function getChangedFiles(cwd, targets) {
  const output = execFileSync('git', ['status', '--porcelain', '-z', '-uall', '--', ...targets], { cwd, encoding: 'utf8' })
  return output
    .split('\0')
    .filter(Boolean)
    .map(entry => entry.slice(3))
}

function runBin(cwd, binRelativePath, args) {
  const binPath = join(rootDir, 'node_modules', binRelativePath)
  execFileSync(process.execPath, [binPath, ...args], { cwd, stdio: 'inherit' })
}

export function resolveExecutable(command, platform = process.platform) {
  if (platform !== 'win32') {
    return command
  }
  if (command === 'npm') {
    return 'npm.cmd'
  }
  if (command === 'cargo') {
    return 'cargo.exe'
  }
  return command
}

function runCommand(cwd, command, args) {
  const executable = resolveExecutable(command)
  const options = { cwd, stdio: 'inherit' }
  if (process.platform === 'win32' && executable.endsWith('.cmd')) {
    options.shell = true
  }
  execFileSync(executable, args, options)
}

/**
 * Runs fix/format steps on a clean target scope and optionally commits applied changes.
 */
export async function runFixAndCommit(
  argv,
  { cwd = rootDir, runStep = (binRelativePath, args) => runBin(cwd, binRelativePath, args), runCommand: runExternalCommand = (command, args) => runCommand(cwd, command, args), ask = promptConfirm, log = console.log } = {},
) {
  const { mode, autoCommit } = parseArgs(argv)
  const config = MODES[mode]

  const pendingBefore = getPendingStatus(cwd, config.targets)
  if (pendingBefore.trim()) {
    throw new Error(`Revise ou faça commit das alterações pendentes antes de continuar:\n${pendingBefore}`)
  }

  for (const [binRelativePath, args] of config.steps) {
    runStep(binRelativePath, args)
  }

  if (config.rustFix && existsSync(join(cwd, 'src-tauri', 'Cargo.toml'))) {
    runExternalCommand(...config.rustFix)
    runExternalCommand(...config.rustValidation)
  }

  const changedFiles = getChangedFiles(cwd, config.targets)
  if (changedFiles.length === 0) {
    log('Nenhuma alteração gerada para commit.')
    return { committed: false, changed: false }
  }

  execFileSync('git', ['--no-pager', 'diff', '--stat', '--', ...changedFiles], { cwd, stdio: 'inherit' })

  let shouldCommit = autoCommit
  if (!shouldCommit) {
    const answer = await ask('Criar o commit com as correções aplicadas? [s/N] ')
    shouldCommit = ['s', 'sim', 'y', 'yes'].includes(answer)
  }

  if (!shouldCommit) {
    log('Correções aplicadas mantidas sem commit.')
    return { committed: false, changed: true }
  }

  execFileSync('git', ['add', '--', ...changedFiles], { cwd, stdio: 'inherit' })
  execFileSync('git', ['commit', '--only', '-m', config.commitTitle, '-m', config.commitBody, '--', ...changedFiles], { cwd, stdio: 'inherit' })
  return { committed: true, changed: true }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runFixAndCommit(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
