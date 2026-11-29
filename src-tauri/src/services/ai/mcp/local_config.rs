use std::{
    fs, io,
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

pub fn write_local_config(path: &Path, port: u16, token: &str) -> io::Result<()> {
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    let temp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(
        temp.as_file(),
        &LocalMcpConfig {
            url: format!("http://127.0.0.1:{port}/mcp"),
            token: token.to_owned(),
        },
    )?;
    temp.persist(path)?;
    Ok(())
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
}
