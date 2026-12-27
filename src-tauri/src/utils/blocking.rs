//! Running synchronous git work off the async runtime's worker threads.

use std::sync::{Arc, LazyLock};
use tokio::sync::Semaphore;

use crate::error::{GitdudaError, Result};

/// Maximum number of concurrent `blocking_git` operations (D2 Balanced profile).
/// Caps simultaneous `git2::Repository` instances and thread-local allocator
/// arenas during refresh bursts without starving the blocking thread pool.
const MAX_CONCURRENT_GIT_OPS: usize = 6;

static GIT_SEMAPHORE: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(MAX_CONCURRENT_GIT_OPS)));

/// Run a synchronous, potentially slow git operation on tokio's blocking pool.
///
/// Almost every Tauri command here is `async fn`, but the body is pure
/// `git2` — a revwalk, a diff, an index write, a status scan. Run directly,
/// that work occupies a tokio WORKER thread for its whole duration, and the
/// runtime has a small, fixed number of those. While one command walks a
/// 200k-commit history, the tasks sharing those workers make no progress:
/// auto-fetch, the file watcher's event pump, the MCP server, and every other
/// in-flight command sit behind it. The UI's next request is not merely queued
/// behind one slow request — it cannot even start being polled.
///
/// The blocking pool exists for exactly this: it grows on demand, so parking a
/// thread there for a second costs latency on that one request and nothing
/// else. Concurrency is bounded by [`GIT_SEMAPHORE`] so bursts of IPC calls
/// wait asynchronously rather than spawning dozens of parallel `git2` handles.
///
/// `git2` handles (`Repository`, `Commit`, `Diff`, …) are NOT `Send`, so the
/// repository must be opened INSIDE `f` and only owned values returned.
///
/// A panic inside `f` is turned into an error rather than being left to
/// unwind out of a detached task: the caller gets a failed command it can
/// report, and the runtime keeps running.
pub async fn blocking_git<T, F>(f: F) -> Result<T>
where
    F: FnOnce() -> Result<T> + Send + 'static,
    T: Send + 'static,
{
    let permit = Arc::clone(&GIT_SEMAPHORE)
        .acquire_owned()
        .await
        .map_err(|_| GitdudaError::Custom("Git concurrency semaphore closed".to_string()))?;

    match tokio::task::spawn_blocking(move || {
        // Hold the permit for the full lifetime of `f`, even if the awaiting
        // task is cancelled or `f` panics.
        let _permit = permit;
        f()
    })
    .await
    {
        Ok(result) => result,
        Err(join_error) => {
            if join_error.is_panic() {
                let payload = join_error.into_panic();
                Err(GitdudaError::Custom(format!(
                    "Git operation panicked: {}",
                    panic_message(payload.as_ref())
                )))
            } else {
                // Only reachable if the task was aborted; nothing here aborts
                // one, but report it rather than silently succeeding.
                Err(GitdudaError::Custom(format!(
                    "Git operation did not complete: {}",
                    join_error
                )))
            }
        }
    }
}

/// Best-effort text of a caught panic payload.
fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&'static str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::blocking_git;
    use crate::error::GitdudaError;

    #[tokio::test]
    async fn returns_the_closure_value() {
        let value = blocking_git(|| Ok(21 * 2)).await.unwrap();
        assert_eq!(value, 42);
    }

    #[tokio::test]
    async fn propagates_the_closure_error_unchanged() {
        let err = blocking_git::<(), _>(|| Err(GitdudaError::CommitNotFound("abc".into())))
            .await
            .unwrap_err();
        assert!(matches!(err, GitdudaError::CommitNotFound(oid) if oid == "abc"));
    }

    /// A panicking git operation must surface as an ordinary command error.
    /// Left unhandled it would resolve as a `JoinError` the caller cannot
    /// report and the command would look like an unexplained IPC failure.
    #[tokio::test]
    async fn turns_a_panic_into_an_error_carrying_its_message() {
        let err = blocking_git::<(), _>(|| panic!("index is corrupt"))
            .await
            .unwrap_err();
        let message = err.to_string();
        assert!(
            message.contains("panicked") && message.contains("index is corrupt"),
            "unexpected message: {}",
            message
        );
    }

    /// A `String` payload (`panic!("{}", x)`) must be reported too, not
    /// flattened to "unknown panic".
    #[tokio::test]
    async fn reports_a_formatted_panic_payload() {
        let detail = "HEAD is unborn".to_string();
        let err = blocking_git::<(), _>(move || panic!("{}", detail))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("HEAD is unborn"));
    }

    /// The runtime keeps working after a panicking task: the next call runs
    /// normally rather than inheriting a poisoned pool.
    #[tokio::test]
    async fn the_runtime_survives_a_panicking_operation() {
        let _ = blocking_git::<(), _>(|| panic!("boom")).await;
        assert_eq!(blocking_git(|| Ok(7)).await.unwrap(), 7);
    }

    /// The work really does leave the worker threads: a single-worker runtime
    /// stays responsive while a long blocking call is in flight. Run inline in
    /// the `async fn`, the second task could not be polled at all.
    #[test]
    fn other_tasks_progress_while_a_blocking_operation_runs() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();

        runtime.block_on(async {
            // The blocking operation cannot finish until the test lets it, so
            // the quick task can only complete if the worker is genuinely
            // free while the blocking call is in flight — not because the
            // clock ran out on a sleep first. The budget only bounds a hang.
            let (release, gate) = std::sync::mpsc::channel::<()>();
            let slow = tokio::spawn(blocking_git(move || {
                let _ = gate.recv();
                Ok(1)
            }));
            let quick = tokio::spawn(async { 2 });

            let quick_value = tokio::time::timeout(std::time::Duration::from_secs(30), quick)
                .await
                .expect("a worker thread was starved by the blocking operation")
                .unwrap();
            assert_eq!(quick_value, 2);

            release.send(()).unwrap();
            assert_eq!(slow.await.unwrap().unwrap(), 1);
        });
    }

    #[tokio::test]
    async fn limits_concurrent_git_operations_to_semaphore_cap() {
        use super::MAX_CONCURRENT_GIT_OPS;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let in_flight = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();

        for i in 0..(MAX_CONCURRENT_GIT_OPS * 2) {
            let in_flight = Arc::clone(&in_flight);
            let max_seen = Arc::clone(&max_seen);
            handles.push(tokio::spawn(blocking_git(move || {
                let current = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                max_seen.fetch_max(current, Ordering::SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(25));
                in_flight.fetch_sub(1, Ordering::SeqCst);
                Ok(i)
            })));
        }

        for (idx, handle) in handles.into_iter().enumerate() {
            assert_eq!(handle.await.unwrap().unwrap(), idx);
        }

        assert_eq!(in_flight.load(Ordering::SeqCst), 0);
        assert!(
            max_seen.load(Ordering::SeqCst) <= MAX_CONCURRENT_GIT_OPS,
            "observed {} concurrent operations, cap is {}",
            max_seen.load(Ordering::SeqCst),
            MAX_CONCURRENT_GIT_OPS
        );
    }

    #[tokio::test]
    async fn releases_semaphore_permit_after_panic() {
        use super::MAX_CONCURRENT_GIT_OPS;

        for _ in 0..(MAX_CONCURRENT_GIT_OPS + 2) {
            let err = blocking_git::<(), _>(|| panic!("simulated crash"))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("simulated crash"));
        }

        let value =
            tokio::time::timeout(std::time::Duration::from_secs(5), blocking_git(|| Ok(99)))
                .await
                .expect("semaphore permits leaked after panicking operations")
                .unwrap();
        assert_eq!(value, 99);
    }
}
