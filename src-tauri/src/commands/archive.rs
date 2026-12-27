//! Archive command handlers
//! Export repository snapshots as zip/tar archives

use std::io::{BufReader, Read};
use std::path::Path;
use std::process::{Child, Stdio};
use tauri::command;

use crate::error::{GitdudaError, Result};
use crate::utils::{create_command, reject_flag_like};

/// Read buffer size for streaming `git archive --format=tar` stdout (~64 KiB).
const ARCHIVE_STDOUT_BUF_BYTES: usize = 64 * 1024;

/// Maximum number of stderr bytes retained from `git archive` while draining
/// the pipe to EOF to prevent pipe-buffer deadlocks.
const ARCHIVE_STDERR_MAX_BYTES: usize = 64 * 1024;

/// Drain `reader` completely to EOF, retaining at most `max_bytes` in memory.
fn drain_bounded<R: Read>(mut reader: R, max_bytes: usize) -> Vec<u8> {
    let mut retained = Vec::new();
    let mut chunk = [0u8; 8 * 1024];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if retained.len() < max_bytes {
                    let remaining = max_bytes - retained.len();
                    retained.extend_from_slice(&chunk[..n.min(remaining)]);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    retained
}

/// Stream tar entries from a spawned `git archive --format=tar` child process,
/// draining stderr concurrently on a helper thread with a 64 KiB memory cap.
fn stream_archive_files(mut child: Child) -> Result<Vec<String>> {
    let stdout = child.stdout.take().ok_or_else(|| {
        GitdudaError::OperationFailed("Failed to capture git archive stdout".to_string())
    })?;
    let stderr = child.stderr.take();

    // Drain stderr on a dedicated thread so a verbose/failing git process can
    // never deadlock on a full stderr pipe while we stream stdout.
    let stderr_handle = std::thread::spawn(move || {
        stderr
            .map(|pipe| drain_bounded(pipe, ARCHIVE_STDERR_MAX_BYTES))
            .unwrap_or_default()
    });

    let read_result: Result<Vec<String>> = (|| {
        let mut files = Vec::new();
        let mut archive =
            tar::Archive::new(BufReader::with_capacity(ARCHIVE_STDOUT_BUF_BYTES, stdout));
        for entry in archive
            .entries()
            .map_err(|e| GitdudaError::OperationFailed(format!("Failed to read archive: {}", e)))?
        {
            let entry = entry.map_err(|e| {
                GitdudaError::OperationFailed(format!("Failed to read archive entry: {}", e))
            })?;
            // Skip directory entries; report only files and symlinks.
            if entry.header().entry_type().is_dir() {
                continue;
            }
            let entry_path = entry.path().map_err(|e| {
                GitdudaError::OperationFailed(format!("Invalid archive path: {}", e))
            })?;
            files.push(entry_path.to_string_lossy().to_string());
        }
        Ok(files)
    })();

    let status = child.wait().map_err(|e| {
        GitdudaError::OperationFailed(format!("Failed to wait for git archive: {}", e))
    })?;
    let stderr_bytes = stderr_handle.join().unwrap_or_default();

    if !status.success() {
        let stderr_text = String::from_utf8_lossy(&stderr_bytes);
        return Err(GitdudaError::OperationFailed(format!(
            "git archive failed: {}",
            stderr_text.trim()
        )));
    }

    read_result
}

/// Map a user-supplied format string to the value understood by
/// `git archive --format=<fmt>`. Returns an error for unsupported formats.
fn resolve_format(format: Option<&str>) -> Result<&'static str> {
    match format.unwrap_or("zip") {
        "zip" => Ok("zip"),
        "tar" => Ok("tar"),
        "tar.gz" | "tgz" => Ok("tar.gz"),
        other => Err(GitdudaError::OperationFailed(format!(
            "Unsupported archive format: {}",
            other
        ))),
    }
}

/// Create an archive of the repository at a given commit/ref.
///
/// This delegates to `git archive`, which correctly preserves executable
/// file modes, emits committed symlinks as symlink entries, and honours the
/// `export-ignore` / `export-subst` gitattributes — behaviour a hand-rolled
/// tree walk does not reproduce.
#[command]
pub async fn create_archive(
    path: String,
    output_path: String,
    tree_ref: Option<String>,
    format: Option<String>,
    prefix: Option<String>,
) -> Result<String> {
    crate::utils::blocking_git(move || {
        let repo_path = Path::new(&path);
        let repo = git2::Repository::open(repo_path)?;

        // Resolve the reference to a tree so we can surface a clear error for an
        // invalid ref before shelling out to git.
        let ref_str = tree_ref.as_deref().unwrap_or("HEAD");
        let obj = repo.revparse_single(ref_str)?;
        obj.peel_to_tree().map_err(|_| {
            GitdudaError::OperationFailed(format!("Cannot resolve '{}' to a tree", ref_str))
        })?;

        let format_arg = resolve_format(format.as_deref())?;

        // Defend every user-controlled value that reaches the CLI.
        reject_flag_like(&output_path, "Output path")?;
        reject_flag_like(ref_str, "Reference")?;
        let prefix_str = prefix.unwrap_or_default();
        if !prefix_str.is_empty() {
            reject_flag_like(&prefix_str, "Prefix")?;
        }

        // A user operation, so it goes through `create_command` and the export the
        // user ran shows in the Output panel.
        let mut cmd = create_command("git");
        cmd.current_dir(repo_path)
            .arg("archive")
            .arg(format!("--format={}", format_arg))
            .arg(format!("--output={}", output_path));
        if !prefix_str.is_empty() {
            // git archive requires a trailing slash to nest entries under a
            // directory, matching the previous "<prefix>/<file>" layout.
            cmd.arg(format!("--prefix={}/", prefix_str));
        }
        // `--` terminates options so a ref cannot be reinterpreted as a flag.
        cmd.arg("--").arg(ref_str);

        let output = cmd.output().map_err(|e| {
            GitdudaError::OperationFailed(format!("Failed to execute git archive: {}", e))
        })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(GitdudaError::OperationFailed(format!(
                "git archive failed: {}",
                stderr.trim()
            )));
        }

        Ok(output_path)
    })
    .await
}

/// Get the list of files that would be included in the archive.
///
/// The list is produced by asking `git archive` for a tar stream and reading
/// the entry names in streaming fashion (~64 KiB buffer), so it reflects the
/// exact set of files the archive will contain — including the effect of
/// `export-ignore` gitattributes — without buffering the entire tarball in RAM.
#[command]
pub async fn get_archive_files(path: String, tree_ref: Option<String>) -> Result<Vec<String>> {
    crate::utils::blocking_git(move || {
        let repo_path = Path::new(&path);
        let repo = git2::Repository::open(repo_path)?;

        let ref_str = tree_ref.as_deref().unwrap_or("HEAD");
        let obj = repo.revparse_single(ref_str)?;
        obj.peel_to_tree().map_err(|_| {
            GitdudaError::OperationFailed(format!("Cannot resolve '{}' to a tree", ref_str))
        })?;

        reject_flag_like(ref_str, "Reference")?;

        // A read: no `--output`, so `create_command` files it as the listing it
        // is and keeps it out of the Output panel.
        let child = create_command("git")
            .current_dir(repo_path)
            .arg("archive")
            .arg("--format=tar")
            .arg("--")
            .arg(ref_str)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                GitdudaError::OperationFailed(format!("Failed to execute git archive: {}", e))
            })?;

        stream_archive_files(child)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_utils::TestRepo;
    use std::io::Read;

    /// Read all entries from a tar archive file into (path, header) pairs.
    fn read_tar_entries(path: &Path) -> Vec<(String, tar::Header, Option<String>)> {
        let file = std::fs::File::open(path).expect("open tar");
        let mut archive = tar::Archive::new(file);
        let mut out = Vec::new();
        for entry in archive.entries().expect("entries") {
            let mut entry = entry.expect("entry");
            let p = entry.path().expect("path").to_string_lossy().to_string();
            let header = entry.header().clone();
            let link = entry
                .link_name()
                .ok()
                .flatten()
                .map(|l| l.to_string_lossy().to_string());
            // Drain the entry body so the reader advances.
            let mut buf = Vec::new();
            let _ = entry.read_to_end(&mut buf);
            out.push((p, header, link));
        }
        out
    }

    #[tokio::test]
    async fn test_create_zip_archive() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit(
            "Add files",
            &[
                ("src/main.rs", "fn main() {}"),
                ("Cargo.toml", "[package]\nname = \"test\""),
            ],
        );

        let output = repo.path.join("archive.zip");
        let result = create_archive(
            repo.path_str(),
            output.to_string_lossy().to_string(),
            None,
            Some("zip".to_string()),
            None,
        )
        .await;

        assert!(result.is_ok());
        assert!(output.exists());
        assert!(std::fs::metadata(&output).unwrap().len() > 0);
    }

    #[tokio::test]
    async fn test_create_tar_archive() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Add files", &[("file.txt", "content")]);

        let output = repo.path.join("archive.tar");
        let result = create_archive(
            repo.path_str(),
            output.to_string_lossy().to_string(),
            None,
            Some("tar".to_string()),
            None,
        )
        .await;

        assert!(result.is_ok());
        assert!(output.exists());
    }

    #[tokio::test]
    async fn test_create_tar_gz_archive() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Add files", &[("file.txt", "content")]);

        let output = repo.path.join("archive.tar.gz");
        let result = create_archive(
            repo.path_str(),
            output.to_string_lossy().to_string(),
            None,
            Some("tar.gz".to_string()),
            None,
        )
        .await;

        assert!(result.is_ok());
        assert!(output.exists());
    }

    #[tokio::test]
    async fn test_create_archive_with_prefix() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Add file", &[("file.txt", "content")]);

        let output = repo.path.join("prefixed.tar");
        let result = create_archive(
            repo.path_str(),
            output.to_string_lossy().to_string(),
            None,
            Some("tar".to_string()),
            Some("myproject-v1.0".to_string()),
        )
        .await;

        assert!(result.is_ok());
        assert!(output.exists());
        let entries = read_tar_entries(&output);
        assert!(
            entries
                .iter()
                .any(|(p, _, _)| p == "myproject-v1.0/file.txt"),
            "entries: {:?}",
            entries.iter().map(|(p, _, _)| p).collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn test_create_archive_at_specific_ref() {
        let repo = TestRepo::with_initial_commit();
        let first_oid = repo.head_oid();
        repo.create_commit("Second commit", &[("new.txt", "new content")]);

        let output = repo.path.join("at-ref.zip");
        let result = create_archive(
            repo.path_str(),
            output.to_string_lossy().to_string(),
            Some(first_oid.to_string()),
            Some("zip".to_string()),
            None,
        )
        .await;

        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn test_get_archive_files() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit(
            "Add files",
            &[("src/main.rs", "fn main() {}"), ("README.md", "# Hello")],
        );

        let result = get_archive_files(repo.path_str(), None).await;
        assert!(result.is_ok());
        let files = result.unwrap();
        // After with_initial_commit (README.md) + second commit (src/main.rs, README.md),
        // the tree contains README.md and src/main.rs = 2 files
        assert!(files.iter().any(|f| f == "README.md"));
        assert!(files.iter().any(|f| f == "src/main.rs"));
    }

    #[tokio::test]
    async fn test_create_archive_invalid_format() {
        let repo = TestRepo::with_initial_commit();
        let output = repo.path.join("bad.format");

        let result = create_archive(
            repo.path_str(),
            output.to_string_lossy().to_string(),
            None,
            Some("invalid".to_string()),
            None,
        )
        .await;

        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_create_archive_invalid_ref() {
        let repo = TestRepo::with_initial_commit();
        let output = repo.path.join("bad-ref.zip");

        let result = create_archive(
            repo.path_str(),
            output.to_string_lossy().to_string(),
            Some("nonexistent-ref".to_string()),
            Some("zip".to_string()),
            None,
        )
        .await;

        assert!(result.is_err());
    }

    // Finding 74: git archive preserves executable file mode (100755).
    #[cfg(unix)]
    #[tokio::test]
    async fn test_archive_preserves_executable_mode() {
        use std::os::unix::fs::PermissionsExt;

        let repo = TestRepo::with_initial_commit();
        // Write an executable script and stage it so the index records 100755.
        repo.create_file("run.sh", "#!/bin/sh\necho hi\n");
        let script = repo.path.join("run.sh");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
            .expect("chmod run.sh");
        repo.stage_file("run.sh");
        // Commit the staged executable.
        {
            let git_repo = repo.repo();
            let mut index = git_repo.index().unwrap();
            let tree_oid = index.write_tree().unwrap();
            let tree = git_repo.find_tree(tree_oid).unwrap();
            let sig = git_repo.signature().unwrap();
            let parent = git_repo.head().unwrap().peel_to_commit().unwrap();
            git_repo
                .commit(Some("HEAD"), &sig, &sig, "add script", &tree, &[&parent])
                .unwrap();
        }

        let output = repo.path.join("exec.tar");
        create_archive(
            repo.path_str(),
            output.to_string_lossy().to_string(),
            None,
            Some("tar".to_string()),
            None,
        )
        .await
        .expect("archive");

        let entries = read_tar_entries(&output);
        let (_, header, _) = entries
            .iter()
            .find(|(p, _, _)| p == "run.sh")
            .expect("run.sh in archive");
        let mode = header.mode().expect("mode");
        assert!(
            mode & 0o111 != 0,
            "run.sh should be executable, got mode {:o}",
            mode
        );
    }

    // Finding 75: committed symlinks are emitted as symlink entries.
    #[cfg(unix)]
    #[tokio::test]
    async fn test_archive_preserves_symlink() {
        let repo = TestRepo::with_initial_commit();
        repo.create_file("plain.txt", "hello");
        repo.stage_file("plain.txt");
        std::os::unix::fs::symlink("plain.txt", repo.path.join("link.txt")).expect("symlink");
        repo.stage_file("link.txt");
        {
            let git_repo = repo.repo();
            let mut index = git_repo.index().unwrap();
            let tree_oid = index.write_tree().unwrap();
            let tree = git_repo.find_tree(tree_oid).unwrap();
            let sig = git_repo.signature().unwrap();
            let parent = git_repo.head().unwrap().peel_to_commit().unwrap();
            git_repo
                .commit(Some("HEAD"), &sig, &sig, "add symlink", &tree, &[&parent])
                .unwrap();
        }

        let output = repo.path.join("symlink.tar");
        create_archive(
            repo.path_str(),
            output.to_string_lossy().to_string(),
            None,
            Some("tar".to_string()),
            None,
        )
        .await
        .expect("archive");

        let entries = read_tar_entries(&output);
        let (_, header, link) = entries
            .iter()
            .find(|(p, _, _)| p == "link.txt")
            .expect("link.txt in archive");
        assert_eq!(
            header.entry_type(),
            tar::EntryType::Symlink,
            "link.txt should be a symlink entry"
        );
        assert_eq!(link.as_deref(), Some("plain.txt"));
    }

    // Finding 76: export-ignore files are excluded from the archive and the
    // preview file list.
    #[tokio::test]
    async fn test_archive_honors_export_ignore() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit(
            "Add files with export-ignore",
            &[
                (".gitattributes", "private.txt export-ignore\n"),
                ("private.txt", "secret"),
                ("public.txt", "public"),
            ],
        );

        // Creation excludes the export-ignored file.
        let output = repo.path.join("ignore.tar");
        create_archive(
            repo.path_str(),
            output.to_string_lossy().to_string(),
            None,
            Some("tar".to_string()),
            None,
        )
        .await
        .expect("archive");
        let entries = read_tar_entries(&output);
        let names: Vec<&String> = entries.iter().map(|(p, _, _)| p).collect();
        assert!(
            !names.iter().any(|p| p.as_str() == "private.txt"),
            "private.txt must be excluded, got {:?}",
            names
        );
        assert!(names.iter().any(|p| p.as_str() == "public.txt"));

        // The preview list reflects the same exclusion.
        let files = get_archive_files(repo.path_str(), None).await.unwrap();
        assert!(
            !files.iter().any(|f| f == "private.txt"),
            "preview must exclude private.txt, got {:?}",
            files
        );
        assert!(files.iter().any(|f| f == "public.txt"));
    }

    #[test]
    fn test_drain_bounded_caps_memory_and_drains_reader() {
        let payload = vec![b'x'; ARCHIVE_STDERR_MAX_BYTES * 3 + 123];
        let mut cursor = std::io::Cursor::new(payload.as_slice());
        let retained = drain_bounded(&mut cursor, ARCHIVE_STDERR_MAX_BYTES);

        assert_eq!(retained.len(), ARCHIVE_STDERR_MAX_BYTES);
        // Reader must be drained all the way to EOF so pipes cannot block.
        assert_eq!(cursor.position() as usize, payload.len());
    }

    #[cfg(unix)]
    #[test]
    fn test_stream_archive_files_drains_large_stderr_and_surfaces_error() {
        // Emit > 128 KiB on stderr (larger than OS pipe buffer and our 64 KiB cap)
        // and exit non-zero; streaming must not deadlock and must cap retained stderr.
        let child = std::process::Command::new("sh")
            .arg("-c")
            .arg("yes 'stderr-line-for-archive-test' | head -c 131072 >&2; exit 1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn sh");

        let err = stream_archive_files(child).expect_err("non-zero exit must fail");
        let msg = err.to_string();
        assert!(
            msg.contains("git archive failed:"),
            "unexpected error message: {}",
            msg
        );
        assert!(
            msg.contains("stderr-line-for-archive-test"),
            "error should retain head of stderr"
        );
        assert!(
            msg.len() <= ARCHIVE_STDERR_MAX_BYTES + 128,
            "retained stderr should be bounded to ~64 KiB, got {} bytes",
            msg.len()
        );
    }

    #[tokio::test]
    async fn test_get_archive_files_streams_large_file_entries() {
        let repo = TestRepo::with_initial_commit();
        // Include a > 128 KiB file so the tar stream exceeds our 64 KiB BufReader
        // buffer and verifies multi-chunk streaming across entries.
        let big_content = "a".repeat(160 * 1024);
        repo.create_commit(
            "Add large and nested files",
            &[
                ("assets/big.txt", &big_content),
                ("src/nested/mod.rs", "pub fn ok() {}"),
            ],
        );

        let files = get_archive_files(repo.path_str(), None)
            .await
            .expect("stream archive files");
        assert!(files.iter().any(|f| f == "README.md"));
        assert!(files.iter().any(|f| f == "assets/big.txt"));
        assert!(files.iter().any(|f| f == "src/nested/mod.rs"));
    }
}
