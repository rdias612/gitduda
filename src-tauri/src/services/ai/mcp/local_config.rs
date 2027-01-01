use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
pub struct LocalMcpConfig {
    pub url: String,
    pub token: String,
}

pub fn default_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".gitduda").join("mcp.json"))
}

/// Atomically write `contents` to `path` via a temporary file in the same
/// directory, enforcing owner-only (`0o600`) permissions on Unix before moving
/// it into place.
pub(crate) fn write_private_file(path: &Path, contents: &[u8]) -> io::Result<()> {
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(dir)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    temp.write_all(contents)?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

/// Restrict an existing file to owner-only (`0o600`) permissions on Unix.
/// Missing files are ignored.
pub(crate) fn ensure_private_permissions(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = match fs::metadata(path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        if metadata.permissions().mode() & 0o777 != 0o600 {
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
        }
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub fn write_local_config(path: &Path, port: u16, token: &str) -> io::Result<()> {
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    let contents = serde_json::to_vec(&LocalMcpConfig {
        url: format!("http://127.0.0.1:{port}/mcp"),
        token: token.to_owned(),
    })?;
    write_private_file(path, &contents)
}

/// Remove the local MCP bridge config file if present.
pub fn remove_local_config(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

pub fn read_local_config(path: &Path) -> io::Result<LocalMcpConfig> {
    Ok(serde_json::from_reader(fs::File::open(path)?)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_private_config_and_rejects_invalid_json() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join(".gitduda");
        let path = dir.join("mcp.json");
        write_local_config(&path, 3001, "first").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        }
        write_local_config(&path, 4000, "next").unwrap();
        let config = read_local_config(&path).unwrap();
        assert_eq!(config.url, "http://127.0.0.1:4000/mcp");
        assert_eq!(config.token, "next");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        fs::write(&path, "{").unwrap();
        assert!(read_local_config(&path).is_err());
    }

    #[test]
    fn remove_local_config_is_idempotent() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(".gitduda").join("mcp.json");
        remove_local_config(&path).unwrap();
        write_local_config(&path, 3001, "secret").unwrap();
        assert!(path.exists());
        remove_local_config(&path).unwrap();
        assert!(!path.exists());
        remove_local_config(&path).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn ensure_private_permissions_hardens_existing_file_and_ignores_missing() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let missing = temp.path().join("missing.json");
        ensure_private_permissions(&missing).unwrap();

        let path = temp.path().join("mcp_config.json");
        fs::write(&path, "{}").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        ensure_private_permissions(&path).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
