use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use uuid::Uuid;

struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

/// Atomically write `content` to `path` via a uniquely named sibling temp file in the same
/// directory, removing the temp file automatically if writing or renaming fails.
pub fn write_file_atomic(path: &Path, content: &[u8]) -> io::Result<()> {
    write_file_atomic_with_mode(path, content, None)
}

/// Like [`write_file_atomic`], optionally restricting Unix permissions (for example `0o600` for
/// stage handles and settings files) before writing bytes.
pub fn write_file_atomic_with_mode(
    path: &Path,
    content: &[u8],
    unix_mode: Option<u32>,
) -> io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }

    let base_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file");
    let tmp_path = path.with_file_name(format!(".{base_name}.{}.tmp", Uuid::new_v4()));
    let mut guard = TempFileGuard::new(tmp_path.clone());

    {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;

        #[cfg(unix)]
        if let Some(mode) = unix_mode {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(mode))?;
        }

        #[cfg(not(unix))]
        let _ = unix_mode;

        file.write_all(content)?;
        file.flush()?;
    }

    fs::rename(&tmp_path, path)?;
    guard.disarm();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cut-studio-atomic-{name}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn writes_overwrites_and_creates_parent_directories() {
        let dir = test_dir("write");
        let target = dir.join("nested").join("cut.json");

        write_file_atomic(&target, b"first").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"first");

        write_file_atomic(&target, b"second").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"second");

        let entries: Vec<_> = fs::read_dir(target.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["cut.json".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleans_up_temp_file_when_rename_fails() {
        let dir = test_dir("cleanup");
        let existing_dir = dir.join("dest-is-dir");
        fs::create_dir_all(&existing_dir).unwrap();

        let err = write_file_atomic(&existing_dir, b"payload").unwrap_err();
        assert!(err.kind() != io::ErrorKind::NotFound);

        let leftover_tmps: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftover_tmps.is_empty(),
            "expected failed atomic write to clean up temp files, found {leftover_tmps:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn applies_requested_unix_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = test_dir("mode");
        let target = dir.join("stage-handle.json");
        write_file_atomic_with_mode(&target, b"{}\n", Some(0o600)).unwrap();

        let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let _ = fs::remove_dir_all(&dir);
    }
}
