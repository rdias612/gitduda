//! Remote command handlers

mod fetch_pull;
mod sync_refs;
pub use sync_refs::*;
#[path = "remote/push.rs"]
mod push_ops;
#[cfg(test)]
#[path = "remote/remote_tests.rs"]
mod test_suite;

pub use fetch_pull::*;
#[cfg(test)]
use fetch_pull::{
    count_cli_updated_refs, fast_forward_to, fetch_internal, fetch_single_remote, fetch_via_cli,
    fetch_via_https_fallback, merge_fetched_commit, pull_branch, pull_should_rebase,
};
pub(crate) use fetch_pull::{fetch_ssh_with_fallback, resolve_fetch_remote};

#[cfg(test)]
use push_ops::push_branch;
pub(crate) use push_ops::resolve_push_remote;
pub use push_ops::*;
#[cfg(test)]
use push_ops::{
    build_push_cli_command, build_push_cli_command_with_ssh_key, format_push_cli_failure,
    poll_push_child, push_remote_url, push_single_remote, push_via_cli, push_via_cli_with_ssh_key,
    push_via_https_fallback, reap_abandoned_push, run_push_command, PushOutcome,
};

use serde::Serialize;
use std::path::Path;
use tauri::{command, AppHandle, Emitter};

use crate::error::{GitdudaError, Result};
use crate::models::{Remote, RemoteOperationResult};
use crate::services::cancellation::CancellationRegistry;
use crate::services::credentials_service::TransferAbort;
#[cfg(test)]
use crate::services::remote_ops::{self, RemoteOp, RemoteOpRegistry};
use crate::services::transfer_monitor::{OperationProgress, ProgressSink, TransferMonitor};
#[cfg(test)]
use crate::utils::create_command;

/// Local transport history event emitted after an SSH/fallback remote transport operation succeeds.
/// Never carries tokens, passwords, private keys, or raw stderr.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteTransportUsedEvent {
    pub repo_path: String,
    pub remote_name: String,
    pub operation: String,           // "fetch" | "pull" | "push"
    pub effective_transport: String, // "ssh" | "https"
    pub fallback_occurred: bool,
    pub fallback_reason: Option<String>, // "publickey_denied" | "no_ssh_credentials" | "explicit_https_profile_policy"
    pub decision_reason: crate::services::ssh_config::TransportDecisionReason,
    pub timestamp_ms: u64,
}

impl RemoteTransportUsedEvent {
    pub(crate) fn new(
        repo_path: impl Into<String>,
        remote_name: impl Into<String>,
        operation: impl Into<String>,
        effective_transport: impl Into<String>,
        fallback_occurred: bool,
        fallback_reason: Option<String>,
        decision_reason: crate::services::ssh_config::TransportDecisionReason,
    ) -> Self {
        let timestamp_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        Self {
            repo_path: repo_path.into(),
            remote_name: remote_name.into(),
            operation: operation.into(),
            effective_transport: effective_transport.into(),
            fallback_occurred,
            fallback_reason,
            decision_reason,
            timestamp_ms,
        }
    }
}

pub(crate) fn emit_remote_transport_used(
    app_handle: Option<&AppHandle>,
    event: RemoteTransportUsedEvent,
) {
    if let Some(app) = app_handle {
        let _ = app.emit("remote-transport-used", event);
    }
}

pub(crate) fn emit_https_direct_transport_used(
    app_handle: Option<&AppHandle>,
    repo_path: &str,
    remote_name: &str,
    operation: &str,
    decision_reason: crate::services::ssh_config::TransportDecisionReason,
) {
    let fallback_occurred = decision_reason
        == crate::services::ssh_config::TransportDecisionReason::NoSshCredentialsUsingHttpsFallback;
    let fallback_reason = Some(
        if fallback_occurred {
            "no_ssh_credentials"
        } else {
            "explicit_https_profile_policy"
        }
        .to_string(),
    );
    emit_remote_transport_used(
        app_handle,
        RemoteTransportUsedEvent::new(
            repo_path,
            remote_name,
            operation,
            "https",
            fallback_occurred,
            fallback_reason,
            decision_reason,
        ),
    );
}

/// The sink that turns a transfer snapshot into the `operation-progress` event
/// `src/services/progress.service.ts` listens for.
fn progress_sink(app_handle: &AppHandle) -> ProgressSink {
    let app = app_handle.clone();
    std::sync::Arc::new(move |progress: OperationProgress| {
        let _ = app.emit("operation-progress", progress);
    })
}

/// The monitor a user-initiated remote operation runs under: cancellable via
/// `operation_id`, and reporting progress to the row that id belongs to.
fn operation_monitor(
    app_handle: &AppHandle,
    operation_id: Option<String>,
    message: impl Into<String>,
    token: crate::services::cancellation::CancellationToken,
) -> TransferMonitor {
    TransferMonitor::new(operation_id, message, token, progress_sink(app_handle))
}

/// Name the reason a git2 transfer stopped.
///
/// A cancelled and a timed-out transfer both surface from libgit2 as a
/// generic error, and the two flags are the only way to tell either of them
/// from a real failure that merely happened to land at the same moment — see
/// `credentials_service::TransferAbort`.
fn transfer_failure(
    abort: &TransferAbort,
    error: git2::Error,
    timeout_message: &str,
) -> GitdudaError {
    if abort.cancelled() {
        GitdudaError::OperationCancelled
    } else if abort.timed_out() {
        GitdudaError::OperationTimeout(timeout_message.to_string())
    } else if let Some(reason) = abort.server_rejection() {
        if !push_ops::is_divergence_push_rejection(&reason) {
            GitdudaError::PushRejectedByServer(reason)
        } else {
            error.into()
        }
    } else if push_ops::is_server_push_rejection_text(error.message()) {
        GitdudaError::PushRejectedByServer(error.to_string())
    } else {
        error.into()
    }
}

/// Add a new remote
#[command]
pub async fn add_remote(path: String, name: String, url: String) -> Result<Remote> {
    let repo = git2::Repository::open(Path::new(&path))?;

    // Check if remote already exists
    if repo.find_remote(&name).is_ok() {
        return Err(GitdudaError::OperationFailed(format!(
            "Remote '{}' already exists",
            name
        )));
    }

    let remote = repo.remote(&name, &url)?;

    Ok(Remote {
        name,
        url: remote.url().unwrap_or("").to_string(),
        push_url: remote.pushurl().ok().flatten().map(|s| s.to_string()),
    })
}

/// Remove a remote
#[command]
pub async fn remove_remote(path: String, name: String) -> Result<()> {
    let repo = git2::Repository::open(Path::new(&path))?;

    // Check if remote exists
    repo.find_remote(&name)
        .map_err(|_| GitdudaError::RemoteNotFound(name.clone()))?;

    repo.remote_delete(&name)?;

    Ok(())
}

/// Rename a remote
#[command]
pub async fn rename_remote(path: String, old_name: String, new_name: String) -> Result<Remote> {
    let repo = git2::Repository::open(Path::new(&path))?;

    // Check if old remote exists
    let old_remote = repo
        .find_remote(&old_name)
        .map_err(|_| GitdudaError::RemoteNotFound(old_name.clone()))?;

    let url = old_remote.url().unwrap_or("").to_string();
    let push_url = old_remote.pushurl().ok().flatten().map(|s| s.to_string());

    // Check if new name already exists
    if repo.find_remote(&new_name).is_ok() {
        return Err(GitdudaError::OperationFailed(format!(
            "Remote '{}' already exists",
            new_name
        )));
    }

    // git2 remote_rename returns problems as a string array
    let problems = repo.remote_rename(&old_name, &new_name)?;

    if !problems.is_empty() {
        let problem_list: Vec<&str> = problems.iter().filter_map(|s| s.ok().flatten()).collect();
        if !problem_list.is_empty() {
            tracing::warn!("Remote rename had issues: {:?}", problem_list);
        }
    }

    Ok(Remote {
        name: new_name,
        url,
        push_url,
    })
}

/// Set the URL of a remote
///
/// An empty `url` with `push` set clears the push URL so pushes fall back to
/// the fetch URL — that is the only way to undo a divergent push destination.
/// An empty fetch URL is refused: a remote without one is unusable.
#[command]
pub async fn set_remote_url(
    path: String,
    name: String,
    url: String,
    push: Option<bool>,
) -> Result<Remote> {
    let repo = git2::Repository::open(Path::new(&path))?;

    // Check if remote exists
    repo.find_remote(&name)
        .map_err(|_| GitdudaError::RemoteNotFound(name.clone()))?;

    let url = url.trim();

    if push.unwrap_or(false) {
        match repo.remote_set_pushurl(&name, if url.is_empty() { None } else { Some(url) }) {
            // Deleting an absent pushurl reports NotFound; the remote is
            // already in the state the caller asked for.
            Err(e) if url.is_empty() && e.code() == git2::ErrorCode::NotFound => {}
            other => other?,
        }
    } else {
        if url.is_empty() {
            return Err(GitdudaError::OperationFailed(
                "Remote URL cannot be empty".to_string(),
            ));
        }
        repo.remote_set_url(&name, url)?;
    }

    // Get updated remote info
    let remote = repo.find_remote(&name)?;

    Ok(Remote {
        name,
        url: remote.url().unwrap_or("").to_string(),
        push_url: remote.pushurl().ok().flatten().map(|s| s.to_string()),
    })
}

/// Get all remotes
#[command]
pub async fn get_remotes(path: String) -> Result<Vec<Remote>> {
    let repo = git2::Repository::open(Path::new(&path))?;
    let remotes = repo.remotes()?;

    let mut result = Vec::new();

    for name in remotes.iter().filter_map(|s| s.ok().flatten()) {
        if let Ok(remote) = repo.find_remote(name) {
            result.push(Remote {
                name: name.to_string(),
                url: remote.url().unwrap_or("").to_string(),
                push_url: remote.pushurl().ok().flatten().map(|s| s.to_string()),
            });
        }
    }

    Ok(result)
}

/// Backend half of the offline/allowlist gate for a remote operation.
///
/// The frontend gate (`checkNetworkAllowed`) still runs first and is the half
/// that can explain the refusal before any work starts; this is the backstop
/// for a call site that forgets it. `resolve` names the remote the operation
/// will ACTUALLY contact — assuming "origin" evaluates the allowlist against
/// the wrong host in the ordinary fork layout, which is the same reason
/// `get_pull_remote` and `get_push_remote` exist. `for_push` judges the
/// remote's `pushurl` when it has one, which is where a push really goes.
///
/// For SSH remotes, `guard_remote` / `guard_push_remote` also revalidate the
/// post-expansion `HostName` and `ProxyJump` hops from `~/.ssh/config` against
/// `remote_allowlist` before any `git`/OpenSSH subprocess is spawned.
///
/// Offline mode used to short-circuit here to `guard_remote(path, None)`, on
/// the belief that it "refuses everything" so naming the remote was wasted
/// work. It does not: `check` permits a target that never leaves the machine.
/// That fast path threw away both the remote `resolve` had just named and the
/// push/fetch distinction, and judged the CURRENT BRANCH's tracking remote and
/// its FETCH url instead — so with a branch tracking a local `/mnt/usb` remote
/// it let a `fetch` from `origin` on github.com through (the backstop failing
/// OPEN, with nothing behind it to re-check), and with a branch tracking
/// `origin` it refused a push to `/mnt/usb`. Nothing is paid for on the hot
/// path regardless: `guard_remote`/`guard_push_remote` return immediately when
/// no policy is in force, and the repository is only opened past this point.
fn guard_remote_op(
    path: &str,
    for_push: bool,
    resolve: impl FnOnce(&git2::Repository) -> Option<String>,
) -> Result<()> {
    let settings = crate::services::security::global().snapshot();
    if !settings.offline_mode && settings.remote_allowlist.is_empty() {
        return Ok(());
    }
    let repo = git2::Repository::open(Path::new(path)).ok();
    let remote = repo.as_ref().and_then(resolve);
    if for_push {
        crate::services::security::guard_push_remote(path, remote.as_deref())
    } else {
        crate::services::security::guard_remote(path, remote.as_deref())
    }
}

/// The gate for a push to SEVERAL remotes: every destination is checked
/// before any is contacted, so one disallowed remote refuses the whole
/// gesture rather than half-pushing. Judged on each remote's push URL.
fn guard_push_destinations(path: &str, remotes: &[String]) -> Result<()> {
    for r in remotes {
        crate::services::security::guard_push_remote(path, Some(r))?;
        // ...and the LFS endpoint its pre-push upload would reach.
        crate::commands::lfs::guard_lfs_upload(path, Some(r))?;
    }
    Ok(())
}

/// The message and IPC error code for a failure reported through an EVENT
/// rather than as a command result.
///
/// The code is what the frontend already switches on (MERGE_CONFLICT,
/// REBASE_CONFLICT, ...); a late completion that carried only prose lost it.
fn late_failure(prefix: &str, error: GitdudaError) -> (String, Option<String>) {
    let message = format!("{}: {}", prefix, error);
    (message, Some(crate::error::ErrorResponse::from(error).code))
}

/// The event a fetch that landed after its reported timeout should emit, if
/// any.
///
/// A free function rather than a closure body so both branches are testable:
/// whether a background fetch stays silent, and what a user-initiated one says
/// when it lands late, are user-visible decisions.
fn fetch_late_event(
    quiet: bool,
    late: Result<()>,
    remote: String,
    repo_path: String,
) -> Option<RemoteOperationResult> {
    // A fetch the user did not ask for must not announce itself, late or not.
    if quiet {
        return None;
    }
    let (success, message, error_code) = match late {
        Ok(()) => (
            true,
            "Fetch finished after it was reported as timed out".to_string(),
            None,
        ),
        Err(e) => {
            let (message, code) =
                late_failure("Fetch failed after it was reported as timed out", e);
            (false, message, code)
        }
    };
    Some(RemoteOperationResult {
        operation: "fetch".to_string(),
        remote,
        repo_path,
        success,
        message,
        error_code,
        late: true,
    })
}

/// Refuse a pull while another operation is unresolved, the way merge() does.
fn ensure_pullable(repo_path: &Path) -> Result<()> {
    let repo = git2::Repository::open(repo_path)?;
    match repo.state() {
        git2::RepositoryState::Clean => Ok(()),
        git2::RepositoryState::Merge => Err(GitdudaError::OperationFailed(
            "You have not concluded your merge (MERGE_HEAD exists). Resolve the \
             conflicts and commit, or abort the merge, before pulling."
                .to_string(),
        )),
        state => Err(GitdudaError::OperationFailed(format!(
            "Cannot pull: another operation is in progress ({:?}). \
             Complete or abort it first.",
            state
        ))),
    }
}

/// The timeout a `timeout_secs` argument asks for. `None`/`0` means none.
fn network_timeout(timeout_secs: Option<u64>) -> Option<std::time::Duration> {
    timeout_secs
        .filter(|secs| *secs > 0)
        .map(std::time::Duration::from_secs)
}

/// The wall-clock deadline that timeout implies, for enforcement INSIDE the
/// blocking task — the same thing `clone_repository` computes for its own.
fn network_deadline(timeout_secs: Option<u64>) -> Option<std::time::Instant> {
    network_timeout(timeout_secs).map(|d| std::time::Instant::now() + d)
}

/// How polling a spawned network `git` child process ended.
pub(crate) enum NetworkChildOutcome {
    Finished(std::process::ExitStatus),
    Cancelled,
    TimedOut,
    WaitFailed(String),
}

/// Poll a spawned network `git` child to completion, honouring cancellation and
/// an optional wall-clock deadline only while the child is genuinely still
/// running (reap-first ordering so an already-exited child keeps its real
/// status).
pub(crate) fn poll_network_child(
    child: &mut std::process::Child,
    monitor: &TransferMonitor,
    deadline: Option<std::time::Instant>,
) -> NetworkChildOutcome {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return NetworkChildOutcome::Finished(status),
            Ok(None) => {}
            Err(e) => return NetworkChildOutcome::WaitFailed(e.to_string()),
        }

        if monitor.is_cancelled() {
            return NetworkChildOutcome::Cancelled;
        }

        if crate::utils::deadline_passed(deadline) {
            return NetworkChildOutcome::TimedOut;
        }

        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

/// Kill and reap a child the poll gave up on, preserving a `success()` exit
/// status if the child finished in the narrow window between `try_wait` and
/// `kill`.
pub(crate) fn reap_abandoned_child(
    child: &mut std::process::Child,
    abnormal: NetworkChildOutcome,
) -> NetworkChildOutcome {
    let _ = child.kill();
    match child.wait() {
        Ok(status) if status.success() => NetworkChildOutcome::Finished(status),
        _ => abnormal,
    }
}

/// Run a prepared network `git` CLI command to completion with dedicated
/// `stdout`/`stderr` drain threads, cancellation and deadline enforcement, and
/// Output-panel reporting via [`crate::utils::GitCommand::report_run`].
pub(crate) fn run_git_network_command(
    mut cmd: crate::utils::GitCommand,
    monitor: &TransferMonitor,
    deadline: Option<std::time::Instant>,
    op_label: &str,
) -> Result<std::process::Output> {
    if monitor.is_cancelled() {
        return Err(GitdudaError::OperationCancelled);
    }

    if crate::utils::deadline_passed(deadline) {
        return Err(GitdudaError::OperationTimeout(format!(
            "{} operation timed out",
            op_label
        )));
    }

    let started = std::time::Instant::now();
    let op_lower = op_label.to_ascii_lowercase();

    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to execute git {}: {}", op_lower, e))
    })?;

    // Keep only the last 64 KiB of stdout/stderr while still draining the pipe
    // to EOF so the child never deadlocks on a full pipe and huge server/hook
    // output cannot exhaust RAM.
    const MAX_NETWORK_PIPE_TAIL_BYTES: usize = 64 * 1024;
    let drain = |pipe: Option<Box<dyn std::io::Read + Send>>| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut pipe) = pipe {
                let mut chunk = [0u8; 8192];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            if buf.len() > MAX_NETWORK_PIPE_TAIL_BYTES * 2 {
                                let drop_len = buf.len() - MAX_NETWORK_PIPE_TAIL_BYTES;
                                buf.drain(..drop_len);
                            }
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                if buf.len() > MAX_NETWORK_PIPE_TAIL_BYTES {
                    let drop_len = buf.len() - MAX_NETWORK_PIPE_TAIL_BYTES;
                    buf.drain(..drop_len);
                }
            }
            buf
        })
    };
    let stdout_reader = drain(
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn std::io::Read + Send>),
    );
    let stderr_reader = drain(
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn std::io::Read + Send>),
    );

    let outcome = match poll_network_child(&mut child, monitor, deadline) {
        finished @ NetworkChildOutcome::Finished(_) => finished,
        abnormal => reap_abandoned_child(&mut child, abnormal),
    };
    let status = match outcome {
        NetworkChildOutcome::Finished(status) => status,
        abnormal => {
            let _ = stdout_reader.join();
            let _ = stderr_reader.join();
            return Err(match abnormal {
                NetworkChildOutcome::Cancelled => GitdudaError::OperationCancelled,
                NetworkChildOutcome::TimedOut => {
                    GitdudaError::OperationTimeout(format!("{} operation timed out", op_label))
                }
                NetworkChildOutcome::WaitFailed(e) => GitdudaError::OperationFailed(format!(
                    "Failed to wait for git {}: {}",
                    op_lower, e
                )),
                NetworkChildOutcome::Finished(_) => unreachable!("handled above"),
            });
        }
    };

    let output = std::process::Output {
        status,
        stdout: stdout_reader.join().unwrap_or_default(),
        stderr: stderr_reader.join().unwrap_or_default(),
    };
    cmd.report_run(started, &output);
    Ok(output)
}

/// Configure a `git` CLI subprocess for non-interactive OpenSSH execution,
/// optionally binding an explicit private key via
/// [`crate::services::ssh_config::build_safe_ssh_command`].
///
/// Always redirects `stdin` to null and never overrides user-configured
/// `GIT_SSH_COMMAND` or `core.sshCommand`.
pub(crate) fn configure_ssh_non_interactive_with_key(
    cmd: &mut crate::utils::GitCommand,
    repo_path: Option<&Path>,
    key_path: Option<&Path>,
) -> Result<()> {
    let has_env_git_ssh_command = std::env::var_os("GIT_SSH_COMMAND").is_some();
    configure_ssh_non_interactive_with_env_and_key(
        cmd,
        repo_path,
        key_path,
        has_env_git_ssh_command,
    )
}

#[cfg(test)]
fn configure_ssh_non_interactive_with_env(
    cmd: &mut crate::utils::GitCommand,
    repo_path: Option<&Path>,
    has_env_git_ssh_command: bool,
) {
    configure_ssh_non_interactive_with_env_and_key(cmd, repo_path, None, has_env_git_ssh_command)
        .expect("configuring non-interactive SSH without key path is infallible");
}

fn configure_ssh_non_interactive_with_env_and_key(
    cmd: &mut crate::utils::GitCommand,
    repo_path: Option<&Path>,
    key_path: Option<&Path>,
    has_env_git_ssh_command: bool,
) -> Result<()> {
    cmd.stdin(std::process::Stdio::null());
    if !has_env_git_ssh_command && !crate::services::ssh_config::has_core_ssh_command(repo_path) {
        match key_path {
            Some(path) => {
                let safe_cmd = crate::services::ssh_config::build_safe_ssh_command(path)?;
                cmd.env("GIT_SSH_COMMAND", safe_cmd);
            }
            None => {
                cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
            }
        }
    }
    Ok(())
}

/// Await a spawned remote operation under `timeout`, without abandoning it.
///
/// `tokio::time::timeout` drops the future it wraps; it does NOT cancel a
/// `tokio::task::spawn_blocking` task. The merge, the rebase, the push kept
/// running on its thread and landed minutes after the user was told the
/// operation had timed out: refs and the working tree changed with no event,
/// no refresh and no toast, and the retry hit `ensure_pullable`'s "another
/// operation is in progress" or produced a second merge nobody asked for. The
/// in-task deadline usually stops the transfer first, but work already past
/// the network phase cannot be stopped — so the still-running handle is handed
/// to a detached reporter that announces the real outcome when it lands.
///
/// `on_late` is skipped when the abandoned task ends in `OperationTimeout`:
/// that is the in-task deadline stopping the work cleanly, before anything was
/// written — the very outcome the caller was already told about — so there is
/// nothing new to report. `OperationTimeoutAfterChange` is deliberately NOT
/// suppressed: it means the work had already changed the repository.
async fn await_remote_task<T: Send + 'static>(
    timeout: Option<std::time::Duration>,
    label: &str,
    mut handle: tokio::task::JoinHandle<Result<T>>,
    on_late: impl FnOnce(Result<T>) + Send + 'static,
) -> Result<T> {
    let label_owned = label.to_string();
    let late_label = label.to_string();
    let join_failed = move |e: tokio::task::JoinError| {
        GitdudaError::Custom(format!("{} task failed: {}", label_owned, e))
    };

    let Some(timeout) = timeout else {
        return handle.await.map_err(join_failed)?;
    };

    // `&mut JoinHandle` is itself a Future (JoinHandle is Unpin), so the task
    // survives the timeout and can still be moved into the reporter below.
    match tokio::time::timeout(timeout, &mut handle).await {
        Ok(joined) => joined.map_err(join_failed)?,
        Err(_) => {
            tokio::spawn(async move {
                match handle.await {
                    Ok(Err(GitdudaError::OperationTimeout(_))) => {}
                    Ok(result) => on_late(result),
                    // A panic AFTER the task moved refs or rewrote the working
                    // tree is exactly the silent mutation this reporter exists
                    // to prevent, so a log line is not enough: report it like
                    // any other late failure so the frontend refreshes.
                    Err(e) => {
                        tracing::warn!("abandoned remote task failed to join: {}", e);
                        on_late(Err(GitdudaError::Custom(format!(
                            "{} task failed: {}",
                            late_label, e
                        ))));
                    }
                }
            });
            Err(GitdudaError::OperationTimeout(format!(
                "{} operation timed out",
                label
            )))
        }
    }
}

/// Cancel an ongoing remote operation
#[command]
pub async fn cancel_operation(
    registry: tauri::State<'_, CancellationRegistry>,
    operation_id: String,
) -> Result<bool> {
    Ok(registry.cancel(&operation_id))
}

// Shallow/Partial Clone Operations
// ========================================================================

/// Deepen a shallow repository by fetching more history
#[command]
pub async fn deepen_repository(path: String, depth: u32) -> Result<()> {
    // `git fetch --deepen` is a fetch.
    crate::services::security::guard_remote(&path, None)?;
    // Through `create_command` like every other user operation: no credential
    // prompt can hang it, and the panel shows the fetch it ran.
    let output = crate::utils::create_command("git")
        .arg("-C")
        .arg(&path)
        .arg("fetch")
        .arg(format!("--deepen={}", depth))
        .output()
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to deepen: {}", e)))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(GitdudaError::OperationFailed(format!(
            "Deepen failed: {}",
            stderr.trim()
        )));
    }

    Ok(())
}

/// Convert a shallow repository to a full clone by fetching all history
#[command]
pub async fn unshallow_repository(path: String) -> Result<()> {
    crate::services::security::guard_remote(&path, None)?;
    let output = crate::utils::create_command("git")
        .arg("-C")
        .arg(&path)
        .arg("fetch")
        .arg("--unshallow")
        .output()
        .map_err(|e| GitdudaError::OperationFailed(format!("Failed to unshallow: {}", e)))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(GitdudaError::OperationFailed(format!(
            "Unshallow failed: {}",
            stderr.trim()
        )));
    }

    Ok(())
}
