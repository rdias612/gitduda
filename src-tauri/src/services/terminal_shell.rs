//! Windows terminal shell resolution and fallback.
//!
//! On Windows, the platform default shell is `%ComSpec%` (`cmd.exe`), which
//! hands `.ps1` files to `ShellExecute` and does not support dot-sourcing.
//! Gitduda therefore starts PowerShell by default (matching VS Code) while
//! letting the user pick Command Prompt or WSL instead.
//!
//! Resolution takes search locations by value ([`ShellSearch`]) so it can be
//! tested against a temporary directory on any platform; only
//! [`ShellSearch::from_env`] inspects the host environment.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Shell a terminal starts when no explicit command is given.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalShell {
    /// PowerShell 7 (`pwsh.exe`) where installed, otherwise Windows PowerShell.
    #[default]
    PowerShell,
    /// Command Prompt (`%ComSpec%`).
    Cmd,
    /// Windows Subsystem for Linux (`wsl.exe`).
    Wsl,
}

/// The shell a preference resolved to.
#[derive(Debug, PartialEq, Eq)]
pub struct ResolvedShell {
    /// Program to start: a full path when one was found, else a bare name for the OS to look up.
    pub program: PathBuf,
    /// Arguments the shell needs to start as an interactive session.
    pub args: Vec<OsString>,
    /// Shell that will actually run. Differs from the preference only when that one is missing.
    pub launched: TerminalShell,
}

/// Where to look for the shells. A plain value so resolution is testable.
#[derive(Debug, Default)]
pub struct ShellSearch {
    /// `PATH` entries, in order.
    pub path: Vec<PathBuf>,
    /// `%ProgramFiles%\PowerShell\7`: PowerShell 7's install directory, which PATH may not carry.
    pub pwsh_dir: Option<PathBuf>,
    /// `%SystemRoot%\System32\WindowsPowerShell\v1.0`.
    pub windows_powershell_dir: Option<PathBuf>,
    /// `%ComSpec%`.
    pub comspec: Option<OsString>,
}

impl ShellSearch {
    /// Populate search locations from the current process environment.
    pub fn from_env() -> Self {
        let path = std::env::var_os("PATH")
            .map(|raw| {
                std::env::split_paths(&raw)
                    .filter(|p| !p.as_os_str().is_empty())
                    .collect()
            })
            .unwrap_or_default();

        let pwsh_dir = non_empty_env("ProgramFiles")
            .map(|root| PathBuf::from(root).join("PowerShell").join("7"));

        let windows_powershell_dir = non_empty_env("SystemRoot").map(|root| {
            PathBuf::from(root)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
        });

        let comspec = non_empty_env("ComSpec");

        Self {
            path,
            pwsh_dir,
            windows_powershell_dir,
            comspec,
        }
    }
}

fn non_empty_env(name: &str) -> Option<OsString> {
    std::env::var_os(name).filter(|value| !value.is_empty())
}

fn find_exe(dirs: &[PathBuf], name: &str) -> Option<PathBuf> {
    dirs.iter()
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
}

fn existing_in_dir(dir: Option<&Path>, name: &str) -> Option<PathBuf> {
    let candidate = dir?.join(name);
    candidate.is_file().then_some(candidate)
}

fn resolve_cmd(search: &ShellSearch) -> ResolvedShell {
    let program = search
        .comspec
        .as_ref()
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| find_exe(&search.path, "cmd.exe"))
        .unwrap_or_else(|| PathBuf::from("cmd.exe"));

    ResolvedShell {
        program,
        args: Vec::new(),
        launched: TerminalShell::Cmd,
    }
}

fn resolve_powershell(search: &ShellSearch) -> ResolvedShell {
    let program = find_exe(&search.path, "pwsh.exe")
        .or_else(|| existing_in_dir(search.pwsh_dir.as_deref(), "pwsh.exe"))
        .or_else(|| find_exe(&search.path, "powershell.exe"))
        .or_else(|| existing_in_dir(search.windows_powershell_dir.as_deref(), "powershell.exe"));

    match program {
        Some(program) => ResolvedShell {
            program,
            args: vec![OsString::from("-NoLogo")],
            launched: TerminalShell::PowerShell,
        },
        None => resolve_cmd(search),
    }
}

/// Resolve a user's shell preference against `search`, falling back when the
/// requested shell is not available.
pub fn resolve_shell(preferred: TerminalShell, search: &ShellSearch) -> ResolvedShell {
    match preferred {
        TerminalShell::PowerShell => resolve_powershell(search),
        TerminalShell::Cmd => resolve_cmd(search),
        TerminalShell::Wsl => match find_exe(&search.path, "wsl.exe") {
            Some(program) => ResolvedShell {
                program,
                args: Vec::new(),
                launched: TerminalShell::Wsl,
            },
            None => resolve_powershell(search),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use tempfile::TempDir;

    fn touch(dir: &Path, name: &str) -> PathBuf {
        let path = dir.join(name);
        File::create(&path).unwrap();
        path
    }

    fn search_with_path(dir: &Path) -> ShellSearch {
        ShellSearch {
            path: vec![dir.to_path_buf()],
            ..Default::default()
        }
    }

    #[test]
    fn prefers_powershell_7_from_path() {
        let dir = TempDir::new().unwrap();
        let pwsh = touch(dir.path(), "pwsh.exe");
        touch(dir.path(), "powershell.exe");

        let resolved = resolve_shell(TerminalShell::PowerShell, &search_with_path(dir.path()));
        assert_eq!(resolved.program, pwsh);
        assert_eq!(resolved.args, vec![OsString::from("-NoLogo")]);
        assert_eq!(resolved.launched, TerminalShell::PowerShell);
    }

    #[test]
    fn falls_back_to_windows_powershell_when_pwsh_is_absent() {
        let dir = TempDir::new().unwrap();
        let powershell = touch(dir.path(), "powershell.exe");

        let resolved = resolve_shell(TerminalShell::PowerShell, &search_with_path(dir.path()));
        assert_eq!(resolved.program, powershell);
        assert_eq!(resolved.args, vec![OsString::from("-NoLogo")]);
        assert_eq!(resolved.launched, TerminalShell::PowerShell);
    }

    #[test]
    fn powershell_7_comes_from_its_install_dir_when_not_on_path() {
        let path_dir = TempDir::new().unwrap();
        let install_dir = TempDir::new().unwrap();
        let pwsh = touch(install_dir.path(), "pwsh.exe");

        let search = ShellSearch {
            path: vec![path_dir.path().to_path_buf()],
            pwsh_dir: Some(install_dir.path().to_path_buf()),
            ..Default::default()
        };

        let resolved = resolve_shell(TerminalShell::PowerShell, &search);
        assert_eq!(resolved.program, pwsh);
        assert_eq!(resolved.args, vec![OsString::from("-NoLogo")]);
        assert_eq!(resolved.launched, TerminalShell::PowerShell);
    }

    #[test]
    fn path_wins_over_the_install_dir() {
        let path_dir = TempDir::new().unwrap();
        let install_dir = TempDir::new().unwrap();
        let path_pwsh = touch(path_dir.path(), "pwsh.exe");
        touch(install_dir.path(), "pwsh.exe");

        let search = ShellSearch {
            path: vec![path_dir.path().to_path_buf()],
            pwsh_dir: Some(install_dir.path().to_path_buf()),
            ..Default::default()
        };

        let resolved = resolve_shell(TerminalShell::PowerShell, &search);
        assert_eq!(resolved.program, path_pwsh);
        assert_eq!(resolved.launched, TerminalShell::PowerShell);
    }

    #[test]
    fn windows_powershell_comes_from_system_root_when_not_on_path() {
        let path_dir = TempDir::new().unwrap();
        let sys_dir = TempDir::new().unwrap();
        let powershell = touch(sys_dir.path(), "powershell.exe");

        let search = ShellSearch {
            path: vec![path_dir.path().to_path_buf()],
            windows_powershell_dir: Some(sys_dir.path().to_path_buf()),
            ..Default::default()
        };

        let resolved = resolve_shell(TerminalShell::PowerShell, &search);
        assert_eq!(resolved.program, powershell);
        assert_eq!(resolved.args, vec![OsString::from("-NoLogo")]);
        assert_eq!(resolved.launched, TerminalShell::PowerShell);
    }

    #[test]
    fn falls_back_to_cmd_when_no_powershell_exists() {
        let empty = TempDir::new().unwrap();
        let search = ShellSearch {
            path: vec![empty.path().to_path_buf()],
            comspec: Some(OsString::from(r"C:\Windows\System32\cmd.exe")),
            ..Default::default()
        };

        let resolved = resolve_shell(TerminalShell::PowerShell, &search);
        assert_eq!(
            resolved.program,
            PathBuf::from(r"C:\Windows\System32\cmd.exe")
        );
        assert!(resolved.args.is_empty());
        assert_eq!(resolved.launched, TerminalShell::Cmd);
    }

    #[test]
    fn cmd_uses_comspec_then_path() {
        let dir = TempDir::new().unwrap();
        let path_cmd = touch(dir.path(), "cmd.exe");

        let with_comspec = ShellSearch {
            path: vec![dir.path().to_path_buf()],
            comspec: Some(OsString::from(r"C:\Custom\cmd.exe")),
            ..Default::default()
        };
        let resolved = resolve_shell(TerminalShell::Cmd, &with_comspec);
        assert_eq!(resolved.program, PathBuf::from(r"C:\Custom\cmd.exe"));
        assert!(resolved.args.is_empty());
        assert_eq!(resolved.launched, TerminalShell::Cmd);

        let from_path = resolve_shell(TerminalShell::Cmd, &search_with_path(dir.path()));
        assert_eq!(from_path.program, path_cmd);
        assert!(from_path.args.is_empty());
        assert_eq!(from_path.launched, TerminalShell::Cmd);

        let bare = resolve_shell(TerminalShell::Cmd, &ShellSearch::default());
        assert_eq!(bare.program, PathBuf::from("cmd.exe"));
        assert!(bare.args.is_empty());
        assert_eq!(bare.launched, TerminalShell::Cmd);
    }

    #[test]
    fn searches_path_in_order() {
        let first = TempDir::new().unwrap();
        let second = TempDir::new().unwrap();
        let first_pwsh = touch(first.path(), "pwsh.exe");
        touch(second.path(), "pwsh.exe");

        let search = ShellSearch {
            path: vec![first.path().to_path_buf(), second.path().to_path_buf()],
            ..Default::default()
        };

        let resolved = resolve_shell(TerminalShell::PowerShell, &search);
        assert_eq!(resolved.program, first_pwsh);
    }

    #[test]
    fn wsl_comes_from_path() {
        let dir = TempDir::new().unwrap();
        let wsl = touch(dir.path(), "wsl.exe");

        let resolved = resolve_shell(TerminalShell::Wsl, &search_with_path(dir.path()));
        assert_eq!(resolved.program, wsl);
        assert!(resolved.args.is_empty());
        assert_eq!(resolved.launched, TerminalShell::Wsl);
    }

    #[test]
    fn missing_wsl_falls_back_to_powershell_then_cmd() {
        let dir = TempDir::new().unwrap();
        let powershell = touch(dir.path(), "powershell.exe");

        let resolved = resolve_shell(TerminalShell::Wsl, &search_with_path(dir.path()));
        assert_eq!(resolved.program, powershell);
        assert_eq!(resolved.args, vec![OsString::from("-NoLogo")]);
        assert_eq!(resolved.launched, TerminalShell::PowerShell);

        let empty = TempDir::new().unwrap();
        let fallback_cmd = resolve_shell(TerminalShell::Wsl, &search_with_path(empty.path()));
        assert_eq!(fallback_cmd.program, PathBuf::from("cmd.exe"));
        assert!(fallback_cmd.args.is_empty());
        assert_eq!(fallback_cmd.launched, TerminalShell::Cmd);
    }

    #[test]
    fn shell_preference_serializes_in_lowercase() {
        let json = serde_json::to_string(&TerminalShell::Wsl).unwrap();
        assert_eq!(json, "\"wsl\"");
        let parsed: TerminalShell = serde_json::from_str("\"wsl\"").unwrap();
        assert_eq!(parsed, TerminalShell::Wsl);

        assert_eq!(
            serde_json::to_string(&TerminalShell::PowerShell).unwrap(),
            "\"powershell\""
        );
        assert_eq!(
            serde_json::to_string(&TerminalShell::Cmd).unwrap(),
            "\"cmd\""
        );
        assert!(serde_json::from_str::<TerminalShell>("\"fish\"").is_err());
    }
}
