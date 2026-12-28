//! Embedded pseudo-terminal sessions.
//!
//! Backs the in-app terminal panel (roadmap 4.6) and, later, agent sessions
//! launched from Gitduda (roadmap 4.1). Each session is a shell (or an explicit
//! program) running on a native PTY in a repository or worktree directory.
//!
//! Output is streamed through a [`PtySink`] rather than straight to Tauri so
//! the session lifecycle can be tested without an `AppHandle`.
//!
//! Lifecycle: one reader thread per session reads the PTY master until EOF
//! (which happens once the child and every copy of the slave side are gone)
//! and hands the bytes to an emitter thread that coalesces them into few,
//! larger events, then reaps the child, reports its exit status, and removes
//! the session from the registry. Killing a session only signals the child
//! (and its descendants); the emitter thread still performs the cleanup, so
//! exit is reported exactly once on every path.
//!
//! Input goes through a per-session writer thread, so a terminal that stops
//! draining its input can never block an async runtime worker or the registry.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};

use crate::error::{GitdudaError, Result};
use crate::services::terminal_shell::TerminalShell;

/// Event name for streamed terminal output.
pub const PTY_OUTPUT_EVENT: &str = "pty-output";
/// Event name for a session whose process has exited.
pub const PTY_EXIT_EVENT: &str = "pty-exit";

const MIN_DIMENSION: u16 = 2;
const MAX_DIMENSION: u16 = 1000;

/// Bytes read from the PTY per `read` call.
const READ_CHUNK_BYTES: usize = 8192;
/// How long output is held back to merge bursts into one `pty-output` event.
const COALESCE_WINDOW: Duration = Duration::from_millis(8);
/// Upper bound for the payload of a single `pty-output` event.
const MAX_EVENT_BYTES: usize = 64 * 1024;
/// Chunks the reader may queue ahead of the emitter before it blocks, which
/// in turn applies back-pressure to the child process.
const READ_QUEUE_CHUNKS: usize = 32;
/// Stack for the threads that only shuffle bytes; the default (MiBs per
/// thread, per session) is far more than they need.
const IO_THREAD_STACK_BYTES: usize = 256 * 1024;
/// The emitter also runs the sink (Tauri event serialization).
const EMITTER_THREAD_STACK_BYTES: usize = 512 * 1024;

/// Receives output and exit notifications for PTY sessions.
pub trait PtySink: Send + Sync + 'static {
    fn output(&self, id: u32, data: String);
    fn exit(&self, id: u32, exit_code: Option<i32>);
}

/// Payload of [`PTY_OUTPUT_EVENT`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyOutputPayload {
    pub id: u32,
    pub data: String,
}

/// Payload of [`PTY_EXIT_EVENT`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyExitPayload {
    pub id: u32,
    /// Exit code, or `None` when the process was terminated by a signal or
    /// its status could not be read.
    pub exit_code: Option<i32>,
}

/// Options for starting a session.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnOptions {
    /// Working directory; must be an existing directory.
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    /// Program and arguments to run instead of the user's login shell.
    #[serde(default)]
    pub command: Option<Vec<String>>,
    /// Preferred shell when `command` is `None`. Only honoured on Windows;
    /// other platforms always start the user's login shell.
    #[serde(default)]
    pub shell: Option<TerminalShell>,
    /// Extra environment variables for the session. Used to hand text (an
    /// agent's task prompt) to the shell without quoting it into a command
    /// line. Names must be plain identifiers.
    #[serde(default)]
    pub env: Option<std::collections::BTreeMap<String, String>>,
}

/// Public description of a running session.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySessionInfo {
    pub id: u32,
    pub cwd: String,
    /// The program that was started (shell path or the first command word).
    pub program: String,
    /// Shell preference this session was started from. `None` for an explicit
    /// `command` and on systems that always start the login shell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_shell: Option<TerminalShell>,
    /// Shell that is actually running. `None` whenever `requested_shell` is;
    /// differs from it when the preferred shell is not available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<TerminalShell>,
    pub pid: Option<u32>,
    pub cols: u16,
    pub rows: u16,
    /// Unix timestamp (seconds) when the session started.
    pub started_at: i64,
}

/// One live terminal. Shared by `Arc` so the registry lock is only held for
/// the lookup; each operation then takes just this session's own locks.
struct Session {
    info: Mutex<PtySessionInfo>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    /// Feeds the session's writer thread. Sending never blocks.
    input: Sender<Vec<u8>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    pid: Option<u32>,
}

impl Session {
    /// Kill the shell and everything it started.
    fn terminate(&self) {
        kill_process_tree(self.pid);
        if let Ok(mut killer) = self.killer.lock() {
            // The process may already be gone; the emitter reports the outcome.
            let _ = killer.kill();
        }
    }
}

/// Kill `pid` together with its descendants. A plain `kill` only reaches the
/// shell, leaving whatever it launched (dev servers, agents) running.
fn kill_process_tree(pid: Option<u32>) {
    let Some(pid) = pid else {
        return;
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

        // CREATE_NO_WINDOW = 0x08000000 keeps a console from flashing.
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .status();
    }
    #[cfg(unix)]
    {
        // portable-pty makes the child a session leader, so its pid is also
        // the id of the process group holding every descendant.
        if let Ok(pgid) = i32::try_from(pid) {
            // SAFETY: killpg takes no pointers; a stale id only yields ESRCH.
            unsafe {
                libc::killpg(pgid, libc::SIGKILL);
            }
        }
    }
}

#[derive(Default)]
struct Inner {
    sessions: Mutex<HashMap<u32, Arc<Session>>>,
    next_id: AtomicU32,
}

/// Registry of live PTY sessions, held in Tauri managed state.
#[derive(Clone, Default)]
pub struct PtyRegistry {
    inner: Arc<Inner>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        // Never leave orphaned shells behind when the app shuts down.
        if let Ok(mut sessions) = self.sessions.lock() {
            for (_, session) in sessions.drain() {
                session.terminate();
            }
        }
    }
}

fn clamp_dimension(value: u16) -> u16 {
    value.clamp(MIN_DIMENSION, MAX_DIMENSION)
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn op_failed(context: &str, err: impl std::fmt::Display) -> GitdudaError {
    GitdudaError::OperationFailed(format!("{context}: {err}"))
}

/// What a session with no explicit `command` runs.
struct DefaultShell {
    cmd: CommandBuilder,
    /// Value for `PtySessionInfo::program`.
    program: String,
    requested_shell: Option<TerminalShell>,
    shell: Option<TerminalShell>,
}

impl DefaultShell {
    #[cfg(windows)]
    fn resolve(preferred: Option<TerminalShell>) -> Self {
        use crate::services::terminal_shell::{resolve_shell, ShellSearch};

        let requested = preferred.unwrap_or_default();
        let resolved = resolve_shell(requested, &ShellSearch::from_env());
        let mut cmd = CommandBuilder::new(&resolved.program);
        cmd.args(&resolved.args);
        Self {
            cmd,
            program: resolved.program.to_string_lossy().into_owned(),
            requested_shell: Some(requested),
            shell: Some(resolved.launched),
        }
    }

    #[cfg(not(windows))]
    fn resolve(preferred: Option<TerminalShell>) -> Self {
        // A shell preference only means something on Windows; everywhere
        // else the login shell stays the default.
        let _ = preferred;
        let cmd = CommandBuilder::new_default_prog();
        Self {
            program: cmd.get_shell(),
            cmd,
            requested_shell: None,
            shell: None,
        }
    }
}

/// Block for the next piece of output, then keep collecting for up to `window`
/// (or until `max_bytes` is reached) so a burst becomes one batch. Returns
/// `None` once the reader is gone and everything has been delivered.
fn next_batch(rx: &Receiver<Vec<u8>>, window: Duration, max_bytes: usize) -> Option<Vec<u8>> {
    let mut batch = rx.recv().ok()?;
    let deadline = Instant::now() + window;
    while batch.len() + READ_CHUNK_BYTES <= max_bytes {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match rx.recv_timeout(remaining) {
            Ok(chunk) => batch.extend_from_slice(&chunk),
            Err(_) => break,
        }
    }
    Some(batch)
}

/// Decode a chunk of PTY output as UTF-8, carrying an incomplete trailing
/// multi-byte sequence over to the next chunk instead of mangling it.
/// Genuinely invalid bytes are replaced with U+FFFD.
pub fn decode_utf8_chunk(carry: &mut Vec<u8>, chunk: &[u8]) -> String {
    carry.extend_from_slice(chunk);
    let mut out = String::new();
    let mut rest: &[u8] = carry;
    loop {
        match std::str::from_utf8(rest) {
            Ok(s) => {
                out.push_str(s);
                rest = &[];
                break;
            }
            Err(e) => {
                let valid = e.valid_up_to();
                // from_utf8 just validated this prefix, so this cannot fail.
                out.push_str(std::str::from_utf8(&rest[..valid]).unwrap_or_default());
                match e.error_len() {
                    Some(bad) => {
                        out.push('\u{FFFD}');
                        rest = &rest[valid + bad..];
                    }
                    None => {
                        // Incomplete sequence at the end: keep it for later.
                        rest = &rest[valid..];
                        break;
                    }
                }
            }
        }
    }
    let leftover = rest.to_vec();
    *carry = leftover;
    out
}

impl PtyRegistry {
    /// Start a new session and begin streaming its output to `sink`.
    pub fn spawn(&self, opts: PtySpawnOptions, sink: Arc<dyn PtySink>) -> Result<PtySessionInfo> {
        let cwd = Path::new(&opts.cwd);
        if !cwd.is_dir() {
            return Err(GitdudaError::InvalidPath(opts.cwd));
        }

        let size = PtySize {
            rows: clamp_dimension(opts.rows),
            cols: clamp_dimension(opts.cols),
            pixel_width: 0,
            pixel_height: 0,
        };

        let (mut cmd, program, requested_shell, shell) = match opts.command.as_deref() {
            Some([program, args @ ..]) if !program.trim().is_empty() => {
                let mut cmd = CommandBuilder::new(program);
                cmd.args(args);
                (cmd, program.clone(), None, None)
            }
            Some(_) => {
                return Err(GitdudaError::OperationFailed(
                    "Terminal command must not be empty".to_string(),
                ))
            }
            None => {
                let resolved = DefaultShell::resolve(opts.shell);
                (
                    resolved.cmd,
                    resolved.program,
                    resolved.requested_shell,
                    resolved.shell,
                )
            }
        };
        cmd.cwd(cwd);
        if let Some(env) = &opts.env {
            for (key, value) in env {
                let valid = !key.is_empty()
                    && !key.starts_with(|c: char| c.is_ascii_digit())
                    && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
                if !valid {
                    return Err(GitdudaError::OperationFailed(format!(
                        "Invalid environment variable name: {key}"
                    )));
                }
                cmd.env(key, value);
            }
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "gitduda");

        let pair = native_pty_system()
            .openpty(size)
            .map_err(|e| op_failed("Failed to open terminal", e))?;
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| op_failed(&format!("Failed to start {program}"), e))?;
        // The child holds its own copy of the slave. Dropping ours is what lets
        // the master read EOF once the child exits.
        drop(pair.slave);

        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| op_failed("Failed to read terminal", e))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| op_failed("Failed to write terminal", e))?;

        let id = self.inner.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let info = PtySessionInfo {
            id,
            cwd: opts.cwd.clone(),
            program,
            requested_shell,
            shell,
            pid: child.process_id(),
            cols: size.cols,
            rows: size.rows,
            started_at: now_secs(),
        };

        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>();
        let session = Arc::new(Session {
            info: Mutex::new(info.clone()),
            master: Mutex::new(pair.master),
            input: input_tx,
            killer: Mutex::new(child.clone_killer()),
            pid: info.pid,
        });
        self.inner
            .sessions
            .lock()
            .map_err(|_| op_failed("Terminal registry", "lock poisoned"))?
            .insert(id, session.clone());

        let spawned =
            Self::spawn_session_threads(&self.inner, id, child, reader, writer, input_rx, sink);
        if let Err(err) = spawned {
            // Without its threads the session is unusable: tear it down.
            if let Ok(mut sessions) = self.inner.sessions.lock() {
                sessions.remove(&id);
            }
            session.terminate();
            return Err(err);
        }

        Ok(info)
    }

    fn spawn_session_threads(
        inner: &Arc<Inner>,
        id: u32,
        mut child: Box<dyn portable_pty::Child + Send + Sync>,
        reader: Box<dyn Read + Send>,
        writer: Box<dyn Write + Send>,
        input_rx: Receiver<Vec<u8>>,
        sink: Arc<dyn PtySink>,
    ) -> Result<()> {
        std::thread::Builder::new()
            .name(format!("pty-writer-{id}"))
            .stack_size(IO_THREAD_STACK_BYTES)
            .spawn(move || {
                let mut writer = writer;
                // Ends when the session is dropped (sender gone) or the PTY
                // refuses input; later writes then fail clearly.
                for data in input_rx {
                    if writer
                        .write_all(&data)
                        .and_then(|()| writer.flush())
                        .is_err()
                    {
                        break;
                    }
                }
            })
            .map_err(|e| op_failed("Failed to start terminal writer", e))?;

        let (exit_tx, exit_rx) = mpsc::channel();
        let waiter_inner = Arc::downgrade(inner);
        std::thread::Builder::new()
            .name(format!("pty-waiter-{id}"))
            .stack_size(IO_THREAD_STACK_BYTES)
            .spawn(move || {
                let exit_code = child.wait().ok().map(|status| status.exit_code() as i32);
                // Dropping the session closes the PTY master (HPCON on Windows),
                // which unblocks the reader thread with EOF once buffered output
                // has been drained.
                if let Some(inner) = waiter_inner.upgrade() {
                    if let Ok(mut sessions) = inner.sessions.lock() {
                        sessions.remove(&id);
                    }
                }
                let _ = exit_tx.send(exit_code);
            })
            .map_err(|e| op_failed("Failed to start terminal waiter", e))?;

        let (chunk_tx, chunk_rx) = mpsc::sync_channel::<Vec<u8>>(READ_QUEUE_CHUNKS);
        std::thread::Builder::new()
            .name(format!("pty-reader-{id}"))
            .stack_size(IO_THREAD_STACK_BYTES)
            .spawn(move || {
                let mut reader = reader;
                let mut buf = [0u8; READ_CHUNK_BYTES];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if chunk_tx.send(buf[..n].to_vec()).is_err() {
                                break;
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        // EIO is how Linux reports "slave closed".
                        Err(_) => break,
                    }
                }
            })
            .map_err(|e| op_failed("Failed to start terminal reader", e))?;

        std::thread::Builder::new()
            .name(format!("pty-emitter-{id}"))
            .stack_size(EMITTER_THREAD_STACK_BYTES)
            .spawn(move || {
                let mut carry = Vec::new();
                while let Some(bytes) = next_batch(&chunk_rx, COALESCE_WINDOW, MAX_EVENT_BYTES) {
                    let text = decode_utf8_chunk(&mut carry, &bytes);
                    if !text.is_empty() {
                        sink.output(id, text);
                    }
                }
                if !carry.is_empty() {
                    sink.output(id, String::from_utf8_lossy(&carry).into_owned());
                }
                let exit_code = exit_rx.recv().ok().flatten();
                sink.exit(id, exit_code);
            })
            .map_err(|e| op_failed("Failed to start terminal emitter", e))?;

        Ok(())
    }

    /// The registry lock is held only for the lookup.
    fn session(&self, id: u32) -> Result<Arc<Session>> {
        self.inner
            .sessions
            .lock()
            .map_err(|_| op_failed("Terminal registry", "lock poisoned"))?
            .get(&id)
            .cloned()
            .ok_or_else(|| not_found(id))
    }

    /// Queue input (keystrokes or pasted text) for a session. Never blocks;
    /// the session's writer thread delivers it in order.
    pub fn write(&self, id: u32, data: &str) -> Result<()> {
        self.session(id)?
            .input
            .send(data.as_bytes().to_vec())
            .map_err(|_| op_failed("Failed to write to terminal", "input closed"))
    }

    /// Resize a session's PTY (cols x rows, clamped to a sane range).
    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<()> {
        let session = self.session(id)?;
        let size = PtySize {
            rows: clamp_dimension(rows),
            cols: clamp_dimension(cols),
            pixel_width: 0,
            pixel_height: 0,
        };
        session
            .master
            .lock()
            .map_err(|_| op_failed("Terminal", "lock poisoned"))?
            .resize(size)
            .map_err(|e| op_failed("Failed to resize terminal", e))?;
        if let Ok(mut info) = session.info.lock() {
            info.cols = size.cols;
            info.rows = size.rows;
        }
        Ok(())
    }

    /// Terminate a session's process and its descendants. Exit is reported
    /// through the sink once the process is gone. Killing an already-finished
    /// session is a no-op.
    pub fn kill(&self, id: u32) -> Result<()> {
        if let Ok(session) = self.session(id) {
            session.terminate();
        }
        Ok(())
    }

    /// All live sessions, oldest first.
    pub fn list(&self) -> Vec<PtySessionInfo> {
        let sessions: Vec<Arc<Session>> = self
            .inner
            .sessions
            .lock()
            .map(|s| s.values().cloned().collect())
            .unwrap_or_default();
        let mut infos: Vec<PtySessionInfo> = sessions
            .iter()
            .filter_map(|s| s.info.lock().ok().map(|i| i.clone()))
            .collect();
        infos.sort_by_key(|i| i.id);
        infos
    }
}

fn not_found(id: u32) -> GitdudaError {
    GitdudaError::OperationFailed(format!("Terminal session {id} is not running"))
}

#[cfg(test)]
mod test_util {
    use super::*;
    use std::sync::mpsc;

    #[derive(Debug)]
    pub(super) enum Event {
        Output(u32, String),
        Exit(u32, Option<i32>),
    }

    struct ChannelSink(Mutex<mpsc::Sender<Event>>);

    impl PtySink for ChannelSink {
        fn output(&self, id: u32, data: String) {
            let _ = self.0.lock().unwrap().send(Event::Output(id, data));
        }
        fn exit(&self, id: u32, exit_code: Option<i32>) {
            let _ = self.0.lock().unwrap().send(Event::Exit(id, exit_code));
        }
    }

    pub(super) fn sink() -> (Arc<dyn PtySink>, mpsc::Receiver<Event>) {
        let (tx, rx) = mpsc::channel();
        (Arc::new(ChannelSink(Mutex::new(tx))), rx)
    }

    /// Collect output until exit; returns (all output, exit code).
    #[cfg(unix)]
    pub(super) fn drain(rx: &mpsc::Receiver<Event>, id: u32) -> (String, Option<i32>) {
        let mut out = String::new();
        loop {
            match rx.recv_timeout(std::time::Duration::from_secs(20)) {
                Ok(Event::Output(i, data)) if i == id => out.push_str(&data),
                Ok(Event::Exit(i, code)) if i == id => return (out, code),
                Ok(_) => {}
                Err(e) => panic!("timed out waiting for session {id}: {e}; output so far: {out:?}"),
            }
        }
    }
}

#[cfg(test)]
mod batching_tests {
    use super::*;

    #[test]
    fn next_batch_merges_a_burst_into_one_event() {
        let (tx, rx) = mpsc::sync_channel(READ_QUEUE_CHUNKS);
        for part in ["a", "b", "c"] {
            tx.send(part.as_bytes().to_vec()).unwrap();
        }
        let batch = next_batch(&rx, Duration::from_millis(200), MAX_EVENT_BYTES).unwrap();
        assert_eq!(batch, b"abc");
    }

    #[test]
    fn next_batch_stops_at_the_size_cap() {
        let (tx, rx) = mpsc::sync_channel(READ_QUEUE_CHUNKS);
        for _ in 0..4 {
            tx.send(vec![b'x'; READ_CHUNK_BYTES]).unwrap();
        }
        let cap = READ_CHUNK_BYTES * 2;
        let first = next_batch(&rx, Duration::from_millis(200), cap).unwrap();
        assert!(
            first.len() <= cap,
            "batch of {} exceeds cap {cap}",
            first.len()
        );
        let second = next_batch(&rx, Duration::from_millis(200), cap).unwrap();
        assert!(second.len() <= cap);
    }

    #[test]
    fn next_batch_returns_pending_output_after_the_reader_disconnects() {
        let (tx, rx) = mpsc::sync_channel(READ_QUEUE_CHUNKS);
        tx.send(b"tail".to_vec()).unwrap();
        drop(tx);
        assert_eq!(
            next_batch(&rx, Duration::from_millis(200), MAX_EVENT_BYTES).unwrap(),
            b"tail"
        );
        assert!(next_batch(&rx, Duration::from_millis(200), MAX_EVENT_BYTES).is_none());
    }

    #[test]
    fn next_batch_does_not_wait_past_the_window() {
        let (tx, rx) = mpsc::sync_channel(READ_QUEUE_CHUNKS);
        tx.send(b"x".to_vec()).unwrap();
        let started = Instant::now();
        let _ = next_batch(&rx, COALESCE_WINDOW, MAX_EVENT_BYTES).unwrap();
        assert!(started.elapsed() < Duration::from_millis(500));
        drop(tx);
    }
}
#[cfg(all(test, unix))]
mod tests {
    use super::test_util::{drain, sink};
    use super::*;
    use std::time::Duration;

    fn opts(cwd: &Path, command: &[&str]) -> PtySpawnOptions {
        PtySpawnOptions {
            cwd: cwd.to_string_lossy().into_owned(),
            cols: 80,
            rows: 24,
            command: Some(command.iter().map(|s| s.to_string()).collect()),
            shell: None,
            env: None,
        }
    }

    #[test]
    fn runs_command_in_cwd_and_reports_exit() {
        let dir = tempfile::TempDir::new().unwrap();
        let registry = PtyRegistry::default();
        let (sink, rx) = sink();
        let info = registry
            .spawn(opts(dir.path(), &["/bin/sh", "-c", "pwd; exit 3"]), sink)
            .unwrap();
        assert!(info.pid.is_some());
        assert_eq!(info.program, "/bin/sh");

        let (out, code) = drain(&rx, info.id);
        let canonical = dir.path().canonicalize().unwrap();
        let name = canonical
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(out.contains(&name), "pwd output {out:?} should name {name}");
        assert_eq!(code, Some(3));
        assert!(registry.list().is_empty(), "exited session is removed");
    }

    #[test]
    fn write_reaches_the_process() {
        let dir = tempfile::TempDir::new().unwrap();
        let registry = PtyRegistry::default();
        let (sink, rx) = sink();
        let info = registry
            .spawn(
                opts(dir.path(), &["/bin/sh", "-c", "read line; echo got:$line"]),
                sink,
            )
            .unwrap();
        registry.write(info.id, "hello\n").unwrap();
        let (out, code) = drain(&rx, info.id);
        assert!(out.contains("got:hello"), "output: {out:?}");
        assert_eq!(code, Some(0));
    }

    #[test]
    fn resize_is_visible_to_the_process() {
        let dir = tempfile::TempDir::new().unwrap();
        let registry = PtyRegistry::default();
        let (sink, rx) = sink();
        let info = registry
            .spawn(
                opts(dir.path(), &["/bin/sh", "-c", "read x; stty size"]),
                sink,
            )
            .unwrap();
        registry.resize(info.id, 120, 40).unwrap();
        assert_eq!(registry.list()[0].cols, 120);
        registry.write(info.id, "\n").unwrap();
        let (out, _) = drain(&rx, info.id);
        assert!(out.contains("40 120"), "stty size output: {out:?}");
    }

    #[test]
    fn kill_terminates_and_reports_exit_once() {
        let dir = tempfile::TempDir::new().unwrap();
        let registry = PtyRegistry::default();
        let (sink, rx) = sink();
        let info = registry
            .spawn(opts(dir.path(), &["/bin/sh", "-c", "sleep 60"]), sink)
            .unwrap();
        assert_eq!(registry.list().len(), 1);
        registry.kill(info.id).unwrap();
        let (_, code) = drain(&rx, info.id);
        assert_ne!(code, Some(0));
        assert!(registry.list().is_empty());
        // No second exit event, and killing again is harmless.
        registry.kill(info.id).unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn operations_on_unknown_session_fail_clearly() {
        let registry = PtyRegistry::default();
        let err = registry.write(42, "x").unwrap_err().to_string();
        assert!(err.contains("not running"), "{err}");
        assert!(registry.resize(42, 80, 24).is_err());
        assert!(registry.kill(42).is_ok());
    }

    #[test]
    fn rejects_missing_cwd_and_empty_command() {
        let registry = PtyRegistry::default();
        let (s, _rx) = sink();
        let missing = PtySpawnOptions {
            cwd: "/definitely/not/here".into(),
            cols: 80,
            rows: 24,
            command: None,
            shell: None,
            env: None,
        };
        assert!(matches!(
            registry.spawn(missing, s.clone()),
            Err(GitdudaError::InvalidPath(_))
        ));

        let dir = tempfile::TempDir::new().unwrap();
        let mut empty = opts(dir.path(), &[]);
        empty.command = Some(vec![]);
        assert!(registry.spawn(empty, s).is_err());
    }

    #[test]
    fn missing_program_reports_an_error_not_a_hang() {
        let dir = tempfile::TempDir::new().unwrap();
        let registry = PtyRegistry::default();
        let (s, rx) = sink();
        match registry.spawn(opts(dir.path(), &["/no/such/program-xyz"]), s) {
            Err(e) => assert!(e.to_string().contains("program-xyz"), "{e}"),
            // Some platforms report exec failure via the child instead.
            Ok(info) => {
                let (_, code) = drain(&rx, info.id);
                assert_ne!(code, Some(0));
            }
        }
    }

    #[test]
    fn env_reaches_the_process_without_shell_quoting() {
        let dir = tempfile::TempDir::new().unwrap();
        let registry = PtyRegistry::default();
        let (sink, rx) = sink();
        let mut o = opts(
            dir.path(),
            &["/bin/sh", "-c", "printf '[%s]' \"$GITDUDA_TASK_PROMPT\""],
        );
        let tricky = "fix it; rm -rf / $(whoami) \"quoted\" 'single'";
        o.env = Some([("GITDUDA_TASK_PROMPT".to_string(), tricky.to_string())].into());
        let info = registry.spawn(o, sink).unwrap();
        let (out, _) = drain(&rx, info.id);
        assert!(out.contains(&format!("[{tricky}]")), "output: {out:?}");
    }

    #[test]
    fn rejects_invalid_env_names() {
        let dir = tempfile::TempDir::new().unwrap();
        let registry = PtyRegistry::default();
        let (s, _rx) = sink();
        for bad in ["", "A=B", "1X", "X Y"] {
            let mut o = opts(dir.path(), &["/bin/true"]);
            o.env = Some([(bad.to_string(), "v".to_string())].into());
            assert!(registry.spawn(o, s.clone()).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn decode_carries_split_multibyte_sequences() {
        let mut carry = Vec::new();
        let bytes = "hÃ©llo âœ“".as_bytes();
        // Split inside the 3-byte check mark.
        let split = bytes.len() - 1;
        let a = decode_utf8_chunk(&mut carry, &bytes[..split]);
        assert_eq!(a, "hÃ©llo ");
        assert_eq!(carry.len(), 2);
        let b = decode_utf8_chunk(&mut carry, &bytes[split..]);
        assert_eq!(b, "âœ“");
        assert!(carry.is_empty());
    }

    #[test]
    fn decode_replaces_invalid_bytes() {
        let mut carry = Vec::new();
        let out = decode_utf8_chunk(&mut carry, &[b'a', 0xff, b'b']);
        assert_eq!(out, "a\u{FFFD}b");
        assert!(carry.is_empty());
    }

    #[test]
    fn payloads_serialize_camel_case() {
        let json = serde_json::to_string(&PtyExitPayload {
            id: 1,
            exit_code: Some(0),
        })
        .unwrap();
        assert!(json.contains("\"exitCode\":0"));
        let info = PtySessionInfo {
            id: 1,
            cwd: "/x".into(),
            program: "sh".into(),
            requested_shell: None,
            shell: None,
            pid: None,
            cols: 80,
            rows: 24,
            started_at: 5,
        };
        let json = serde_json::to_string(&info).unwrap();
        assert!(json.contains("\"startedAt\":5"));
        assert!(!json.contains("requestedShell"));
        assert!(!json.contains("\"shell\""));

        let with_shell = PtySessionInfo {
            requested_shell: Some(TerminalShell::Wsl),
            shell: Some(TerminalShell::PowerShell),
            ..info
        };
        let json = serde_json::to_string(&with_shell).unwrap();
        assert!(json.contains("\"requestedShell\":\"wsl\""));
        assert!(json.contains("\"shell\":\"powershell\""));

        let opts: PtySpawnOptions =
            serde_json::from_str(r#"{"cwd":"/x","cols":80,"rows":24}"#).unwrap();
        assert!(opts.command.is_none());
        assert!(opts.shell.is_none());
        assert!(opts.env.is_none());

        let with_pref: PtySpawnOptions =
            serde_json::from_str(r#"{"cwd":"/x","cols":80,"rows":24,"shell":"wsl"}"#).unwrap();
        assert_eq!(with_pref.shell, Some(TerminalShell::Wsl));
        assert!(serde_json::from_str::<PtySpawnOptions>(
            r#"{"cwd":"/x","cols":80,"rows":24,"shell":"fish"}"#
        )
        .is_err());
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::test_util::{sink, Event};
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    /// Collect output until exit, replying to ConPTY/PSReadLine cursor-position
    /// queries (DSR `ESC[6n`) with CPR (`ESC[1;1R`) so PowerShell does not block
    /// waiting for a terminal emulator.
    fn drain_windows(
        registry: &PtyRegistry,
        rx: &mpsc::Receiver<Event>,
        id: u32,
    ) -> (String, Option<i32>) {
        let mut out = String::new();
        loop {
            match rx.recv_timeout(Duration::from_secs(20)) {
                Ok(Event::Output(i, data)) if i == id => {
                    if data.contains("\x1b[6n") {
                        let _ = registry.write(id, "\x1b[1;1R");
                    }
                    out.push_str(&data);
                }
                Ok(Event::Exit(i, code)) if i == id => return (out, code),
                Ok(_) => {}
                Err(e) => panic!("timed out waiting for session {id}: {e}; output so far: {out:?}"),
            }
        }
    }

    #[test]
    fn powershell_preference_starts_a_powershell_in_the_cwd() {
        let dir = tempfile::TempDir::new().unwrap();
        let registry = PtyRegistry::default();
        let (sink, rx) = sink();
        let info = registry
            .spawn(
                PtySpawnOptions {
                    cwd: dir.path().to_string_lossy().into_owned(),
                    cols: 120,
                    rows: 30,
                    command: None,
                    shell: Some(TerminalShell::PowerShell),
                    env: None,
                },
                sink,
            )
            .unwrap();

        assert_eq!(info.requested_shell, Some(TerminalShell::PowerShell));
        assert_eq!(info.shell, Some(TerminalShell::PowerShell));
        let exe = Path::new(&info.program)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_ascii_lowercase();
        assert!(
            exe == "pwsh.exe" || exe == "powershell.exe",
            "unexpected program: {}",
            info.program
        );

        registry
            .write(info.id, "Get-Location | Out-Host; exit\r")
            .unwrap();
        let (out, code) = drain_windows(&registry, &rx, info.id);
        assert_eq!(code, Some(0), "output: {out:?}");
        let name = dir
            .path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(
            out.contains(&name),
            "Get-Location output {out:?} should name {name}"
        );
        assert!(
            !out.contains("Copyright (C) Microsoft Corporation"),
            "expected -NoLogo to suppress the banner, got: {out:?}"
        );
    }
}
