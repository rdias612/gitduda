import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { compareWithBaseline, findBlockingOutputs } from './check-rust-blocking-commands.mjs'

const root = join(import.meta.dirname, '..')
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const baseline = JSON.parse(readFileSync(join(import.meta.dirname, 'check-rust-blocking-commands.baseline.json'), 'utf8'))

test('backend lint runs blocking command contract check', () => {
  assert.match(packageJson.scripts['lint:backend'], /check-rust-blocking-commands\.mjs/)
})

test('migrated command modules are excluded from the baseline', () => {
  assert.equal(baseline['src-tauri/src/commands/custom_actions.rs'], undefined)
  assert.equal(baseline['src-tauri/src/commands/maintenance.rs'], undefined)
  assert.equal(baseline['src-tauri/src/commands/workspace.rs'], undefined)
})

test('detects synchronous .output() in pub async fn', () => {
  const source = `
#[tauri::command]
pub async fn run_git(path: String) -> Result<String, String> {
    let out = std::process::Command::new("git")
        .arg("status")
        .output()
        .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}
`
  assert.deepEqual(findBlockingOutputs(source), [{ fnName: 'run_git', line: 6 }])
})

test('allows .output() in synchronous fn', () => {
  const source = `
pub fn run_git_sync() {
    let _ = std::process::Command::new("git").output();
}

fn helper_sync() {
    let _ = std::process::Command::new("git").output();
}
`
  assert.deepEqual(findBlockingOutputs(source), [])
})

test('allows .output() inside #[cfg(test)] blocks and comments', () => {
  const source = `
pub async fn clean_cmd() {
    // Command::new("git").output()
    /* Command::new("git").output() */
    let _msg = "Command::new().output()";
}

#[cfg(test)]
mod tests {
    pub async fn test_helper() {
        let _ = std::process::Command::new("git").output();
    }
}
`
  assert.deepEqual(findBlockingOutputs(source), [])
})

test('allows async .output().await calls', () => {
  const source = `
pub async fn run_async_git() {
    let _ = tokio::process::Command::new("git").output().await;
    let _ = tokio::process::Command::new("git")
        .output()
        .await;
}
`
  assert.deepEqual(findBlockingOutputs(source), [])
})

test('ignores .output(...) calls with arguments', () => {
  const source = `
pub async fn emit_output(sink: &Sink) {
    sink.output(id, text);
}
`
  assert.deepEqual(findBlockingOutputs(source), [])
})

test('allows .output() inside blocking_git(...) and spawn_blocking(...)', () => {
  const source = `
pub async fn offloaded_commands() -> Result<(), String> {
    blocking_git(move || {
        let _ = std::process::Command::new("git").output();
        Ok(())
    }).await?;

    tokio::task::spawn_blocking(move || {
        let _ = std::process::Command::new("git").arg("status").output();
    }).await.map_err(|e| e.to_string())?;

    Ok(())
}
`
  assert.deepEqual(findBlockingOutputs(source), [])
})

test('reports violations when count exceeds baseline or introduces a new file', () => {
  const result = compareWithBaseline(
    {
      'src-tauri/src/commands/remote.rs': 3,
      'src-tauri/src/commands/workspace.rs': 1,
      'src-tauri/src/commands/ssh.rs': 2,
    },
    {
      'src-tauri/src/commands/remote.rs': 2,
      'src-tauri/src/commands/ssh.rs': 4,
    },
  )

  assert.deepEqual(result.violations, [
    { file: 'src-tauri/src/commands/remote.rs', actual: 3, expected: 2 },
    { file: 'src-tauri/src/commands/workspace.rs', actual: 1, expected: 0 },
  ])
  assert.deepEqual(result.improvements, [{ file: 'src-tauri/src/commands/ssh.rs', actual: 2, expected: 4 }])
})
