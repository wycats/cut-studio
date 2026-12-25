use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::error::{CliError, Result};

/// RAII lock guard owning `<storage_root>/<profile>/.busy`.
pub struct BusyLock {
    path: PathBuf,
}

impl BusyLock {
    pub fn acquire(profile_dir: &Path) -> Result<Self> {
        fs::create_dir_all(profile_dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(profile_dir, fs::Permissions::from_mode(0o700));
        }

        let lock_path = profile_dir.join(".busy");
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(mut file) => {
                let _ = write!(file, "{}", std::process::id());
                Ok(Self { path: lock_path })
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                Err(CliError::Stage(format!(
                    "Stage is busy. Check the owning process in {}",
                    lock_path.display()
                )))
            }
            Err(err) => Err(err.into()),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for BusyLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}
