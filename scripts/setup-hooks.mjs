import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

export function setupHooks(repoRoot = root) {
  const hooksDirectory = join(repoRoot, '.githooks')
  if (!existsSync(hooksDirectory)) {
    throw new Error(`Git hooks directory not found: ${hooksDirectory}`)
  }

  const preCommitHook = join(hooksDirectory, 'pre-commit')
  if (existsSync(preCommitHook)) {
    chmodSync(preCommitHook, 0o755)
  }

  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
    cwd: repoRoot,
    stdio: 'inherit',
  })
  console.log('Git hooks configured: core.hooksPath=.githooks')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  setupHooks()
}
