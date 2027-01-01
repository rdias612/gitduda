//! Bounded async subprocess execution with timeout, cancellation, and capped
//! stdout/stderr capture.

use std::io;
use std::process::{ExitStatus, Stdio};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncReadExt};

use crate::error::{GitdudaError, Result};
use crate::services::cancellation::CancellationToken;

use super::command::{report_bounded_error, report_bounded_run, GitCommand};

/// Default maximum bytes retained per output stream (`stdout` and `stderr` each,
/// 2 MiB), aligned with [`super::MAX_CONTENT_READ_BYTES`].
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

/// Output captured by [`run_bounded_command`] and [`run_bounded_git_command`].
#[derive(Debug, Clone)]
pub struct BoundedCommandOutput {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

impl BoundedCommandOutput {
    /// Returns `true` if either `stdout` or `stderr` exceeded the configured
    /// byte cap and had trailing bytes discarded.
    pub fn truncated(&self) -> bool {
        self.stdout_truncated || self.stderr_truncated
    }
}

/// Reads an async stream up to `max_bytes` while continuing to drain any
/// excess bytes into a reusable scratch buffer until EOF so the child process
/// never deadlocks on a full OS pipe.
async fn read_stream_bounded<R>(mut reader: R, max_bytes: usize) -> io::Result<(Vec<u8>, bool)>
where
    R: AsyncRead + Unpin,
{
    let mut out = Vec::new();
    let mut truncated = false;
    let mut buf = [0u8; 8192];

    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            break;
        }

        if out.len() < max_bytes {
            let remaining = max_bytes - out.len();
            if n <= remaining {
                out.extend_from_slice(&buf[..n]);
            } else {
                out.extend_from_slice(&buf[..remaining]);
                truncated = true;
            }
        } else {
            truncated = true;
        }
    }

    Ok((out, truncated))
}

enum RunOutcome {
    Completed(
        io::Result<(Vec<u8>, bool)>,
        io::Result<(Vec<u8>, bool)>,
        io::Result<ExitStatus>,
    ),
    TimedOut,
    Cancelled,
}

/// Executes a [`tokio::process::Command`] asynchronously with bounded
/// `stdout`/`stderr` capture, a timeout, and optional cooperative cancellation.
///
/// The command is configured with `stdin(Stdio::null())`, piped `stdout`/`stderr`,
/// and `kill_on_drop(true)`. Both pipes are drained concurrently so a child
/// writing large volumes cannot deadlock on a full pipe buffer even after
/// `max_output_bytes` is reached.
///
/// **Process termination caveat**: on timeout, cancellation, or future drop,
/// termination kills only the direct child PID (no cross-platform process-tree
/// kill is performed).
pub async fn run_bounded_command(
    mut cmd: tokio::process::Command,
    timeout: Duration,
    max_output_bytes: usize,
    cancel: Option<&CancellationToken>,
) -> Result<BoundedCommandOutput> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(GitdudaError::OperationCancelled);
    }

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to spawn command: {e}")))?;

    let stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| GitdudaError::OperationFailed("Failed to capture command stdout".into()))?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| GitdudaError::OperationFailed("Failed to capture command stderr".into()))?;

    let outcome = {
        let wait_all = async {
            let (stdout_res, stderr_res, status_res) = tokio::join!(
                read_stream_bounded(stdout_pipe, max_output_bytes),
                read_stream_bounded(stderr_pipe, max_output_bytes),
                child.wait(),
            );
            RunOutcome::Completed(stdout_res, stderr_res, status_res)
        };

        let cancel_fut = async {
            match cancel {
                Some(token) => token.cancelled().await,
                None => std::future::pending::<()>().await,
            }
        };

        tokio::select! {
            res = wait_all => res,
            _ = tokio::time::sleep(timeout) => RunOutcome::TimedOut,
            _ = cancel_fut => RunOutcome::Cancelled,
        }
    };

    match outcome {
        RunOutcome::Completed(stdout_res, stderr_res, status_res) => {
            let (stdout, stdout_truncated) = stdout_res.map_err(|e| {
                GitdudaError::OperationFailed(format!("Failed to read command stdout: {e}"))
            })?;
            let (stderr, stderr_truncated) = stderr_res.map_err(|e| {
                GitdudaError::OperationFailed(format!("Failed to read command stderr: {e}"))
            })?;
            let status = status_res.map_err(|e| {
                GitdudaError::OperationFailed(format!("Failed to wait for command: {e}"))
            })?;

            Ok(BoundedCommandOutput {
                status,
                stdout,
                stderr,
                stdout_truncated,
                stderr_truncated,
            })
        }
        RunOutcome::TimedOut => {
            let _ = child.kill().await;
            Err(GitdudaError::OperationTimeout(format!(
                "Command timed out after {}s",
                timeout.as_secs()
            )))
        }
        RunOutcome::Cancelled => {
            let _ = child.kill().await;
            Err(GitdudaError::OperationCancelled)
        }
    }
}

/// Executes a [`GitCommand`] asynchronously through [`run_bounded_command`],
/// reporting completed runs (both success and non-zero exit) and spawn/IO
/// errors to the Output panel `LOG_SINK`, while never reporting timeouts or
/// cancellations.
pub async fn run_bounded_git_command(
    cmd: GitCommand,
    timeout: Duration,
    max_output_bytes: usize,
    cancel: Option<&CancellationToken>,
) -> Result<BoundedCommandOutput> {
    let (log_meta, tokio_cmd) = cmd.into_tokio_command();
    let started = Instant::now();
    let result = run_bounded_command(tokio_cmd, timeout, max_output_bytes, cancel).await;
    match &result {
        Ok(out) => report_bounded_run(
            log_meta,
            started,
            &out.stdout,
            &out.stderr,
            out.status.success(),
        ),
        Err(GitdudaError::OperationFailed(msg)) => {
            report_bounded_error(log_meta, started, msg);
        }
        Err(_) => {}
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::cancellation::CancellationRegistry;
    use crate::utils::create_command;

    /// Spawns a slow OS binary directly (no shell wrapper) so `child.kill()`
    /// terminates it cleanly without leaving orphaned grandchild processes.
    fn slow_command() -> tokio::process::Command {
        #[cfg(target_os = "windows")]
        {
            let mut cmd = create_command("ping");
            cmd.args(["-n", "30", "127.0.0.1"]);
            cmd.into_tokio_command().1
        }
        #[cfg(not(target_os = "windows"))]
        {
            let mut cmd = create_command("sleep");
            cmd.arg("30");
            cmd.into_tokio_command().1
        }
    }

    /// Spawns a process that emits 2.5 MiB (`> DEFAULT_MAX_OUTPUT_BYTES`) to
    /// stdout so truncation and deadlock-free pipe draining can be verified.
    fn large_output_command() -> tokio::process::Command {
        #[cfg(target_os = "windows")]
        {
            let mut cmd = create_command("powershell");
            cmd.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "[Console]::OpenStandardOutput().Write((New-Object byte[] 2621440), 0, 2621440)",
            ]);
            cmd.into_tokio_command().1
        }
        #[cfg(not(target_os = "windows"))]
        {
            let mut cmd = create_command("head");
            cmd.args(["-c", "2621440", "/dev/zero"]);
            cmd.into_tokio_command().1
        }
    }

    #[tokio::test]
    async fn normal_output_below_limit_is_not_truncated() {
        let mut cmd = create_command("git");
        cmd.arg("--version");

        let out =
            run_bounded_git_command(cmd, Duration::from_secs(10), DEFAULT_MAX_OUTPUT_BYTES, None)
                .await
                .expect("git --version should succeed");

        assert!(out.status.success());
        assert!(!out.truncated());
        assert!(!out.stdout_truncated);
        assert!(!out.stderr_truncated);
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(
            stdout.contains("git version"),
            "unexpected stdout: {stdout:?}"
        );
    }

    #[tokio::test]
    async fn timeout_kills_slow_process_and_returns_operation_timeout() {
        let started = Instant::now();
        let err = run_bounded_command(
            slow_command(),
            Duration::from_millis(150),
            DEFAULT_MAX_OUTPUT_BYTES,
            None,
        )
        .await
        .expect_err("slow process should time out");

        assert!(
            matches!(err, GitdudaError::OperationTimeout(_)),
            "expected OperationTimeout, got: {err:?}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "timeout should abort quickly, took {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn output_exceeding_small_limit_is_truncated_without_deadlock() {
        let mut cmd = create_command("git");
        cmd.arg("--help");

        let limit = 64;
        let out = run_bounded_git_command(cmd, Duration::from_secs(10), limit, None)
            .await
            .expect("git --help should succeed");

        assert!(out.status.success());
        assert_eq!(out.stdout.len(), limit);
        assert!(out.stdout_truncated);
        assert!(out.truncated());
    }

    #[tokio::test]
    async fn output_exceeding_2mib_default_cap_is_truncated_and_drained() {
        let out = run_bounded_command(
            large_output_command(),
            Duration::from_secs(30),
            DEFAULT_MAX_OUTPUT_BYTES,
            None,
        )
        .await
        .expect("large output command should drain and succeed");

        assert!(out.status.success());
        assert_eq!(out.stdout.len(), DEFAULT_MAX_OUTPUT_BYTES);
        assert!(out.stdout_truncated);
        assert!(out.truncated());
    }

    #[tokio::test]
    async fn cancellation_in_flight_kills_process_and_returns_operation_cancelled() {
        let registry = CancellationRegistry::default();
        let op_id = "bounded-cmd-cancel-test".to_string();
        let token = registry.register(op_id.clone());

        let registry_clone = registry.clone();
        let op_id_clone = op_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            registry_clone.cancel(&op_id_clone);
        });

        let started = Instant::now();
        let err = run_bounded_command(
            slow_command(),
            Duration::from_secs(30),
            DEFAULT_MAX_OUTPUT_BYTES,
            Some(&token),
        )
        .await
        .expect_err("cancelled process should return OperationCancelled");

        registry.remove(&op_id);

        assert!(
            matches!(err, GitdudaError::OperationCancelled),
            "expected OperationCancelled, got: {err:?}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "cancellation should abort quickly, took {:?}",
            started.elapsed()
        );
    }
}
