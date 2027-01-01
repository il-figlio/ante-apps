//! Private on-disk storage under `<app data>/voice/` for macOS (and other unix): the directory is 0700 and
//! owned by the user, files are 0600, nothing is followed through a symlink, writes are temp file plus
//! rename. Replaces Parrot's Linux `/proc/self/fd` walker, which fails closed off Linux.
//!
//! `base` is the Tauri app data directory, chosen by the app and trusted. Everything below it is checked.
use crate::VoiceError;
use std::{fs, io::Write, path::{Path, PathBuf}};

pub const DIR_NAME: &str = "voice";

pub struct Store {
    dir: PathBuf,
    err: VoiceError,
}

#[cfg(unix)]
mod imp {
    use super::*;
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};

    fn euid() -> u32 {
        // SAFETY: geteuid has no preconditions and cannot fail.
        unsafe { libc::geteuid() }
    }

    impl Store {
        pub fn new(base: &Path, err: VoiceError) -> Self {
            Self { dir: base.join(DIR_NAME), err }
        }

        #[allow(dead_code)]
        pub fn dir(&self) -> &Path {
            &self.dir
        }

        /// Create the private directory (0700) if absent, or verify it: a real directory, ours, no group or
        /// other access.
        pub fn prepare(&self) -> Result<(), VoiceError> {
            match fs::DirBuilder::new().mode(0o700).create(&self.dir) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(self.err.clone()),
            }
            self.check_dir().map(|_| ())
        }

        /// `Ok(false)` when the directory does not exist yet; an error when it is a symlink, not ours, or
        /// open to group or other.
        fn check_dir(&self) -> Result<bool, VoiceError> {
            match fs::symlink_metadata(&self.dir) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(_) => Err(self.err.clone()),
                Ok(m) if m.is_dir() && m.uid() == euid() && m.mode() & 0o077 == 0 => Ok(true),
                Ok(_) => Err(self.err.clone()),
            }
        }

        fn check_file(&self, file: &fs::File) -> Result<fs::Metadata, VoiceError> {
            let m = file.metadata().map_err(|_| self.err.clone())?;
            if !m.is_file() || m.uid() != euid() || m.nlink() != 1 || m.mode() & 0o777 != 0o600 {
                return Err(self.err.clone());
            }
            Ok(m)
        }

        /// Read a private file. `Ok(None)` when it does not exist; an error for a symlink, a file that is
        /// not ours or not 0600, a hard-linked file, or one larger than `max`.
        pub fn read(&self, name: &str, max: u64) -> Result<Option<Vec<u8>>, VoiceError> {
            use std::io::Read;
            let path = self.dir.join(name);
            if !self.check_dir()? {
                return Ok(None);
            }
            match fs::symlink_metadata(&path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(_) => return Err(self.err.clone()),
                Ok(_) => {}
            }
            let file = fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&path)
                .map_err(|_| self.err.clone())?;
            let meta = self.check_file(&file)?;
            if meta.len() > max {
                return Err(self.err.clone());
            }
            let mut data = Vec::new();
            file.take(max + 1).read_to_end(&mut data).map_err(|_| self.err.clone())?;
            if data.len() as u64 > max {
                return Err(self.err.clone());
            }
            Ok(Some(data))
        }

        /// Replace a private file atomically: write a 0600 temp file, sync, rename.
        pub fn write(&self, name: &str, bytes: &[u8]) -> Result<(), VoiceError> {
            self.prepare()?;
            let target = self.dir.join(name);
            // An existing target must itself be a regular file we own; never rename over a symlink.
            if let Ok(m) = fs::symlink_metadata(&target) {
                if !m.is_file() || m.uid() != euid() {
                    return Err(self.err.clone());
                }
            }
            let temp = self.dir.join(format!(".{name}.{}.tmp", std::process::id()));
            let result = (|| -> std::io::Result<()> {
                let mut file = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&temp)?;
                file.write_all(bytes)?;
                file.sync_all()?;
                fs::rename(&temp, &target)
            })();
            if result.is_err() {
                let _ = fs::remove_file(&temp);
            }
            result.map_err(|_| self.err.clone())
        }

        /// Append to a private file (created 0600), refusing to grow it past `max` bytes.
        pub fn append(&self, name: &str, bytes: &[u8], max: u64) -> Result<(), VoiceError> {
            self.prepare()?;
            let path = self.dir.join(name);
            let file = fs::OpenOptions::new()
                .append(true)
                .create(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&path)
                .map_err(|_| self.err.clone())?;
            let meta = self.check_file(&file)?;
            if meta.len() + bytes.len() as u64 > max {
                return Err(self.err.clone());
            }
            let mut file = file;
            file.write_all(bytes).map_err(|_| self.err.clone())
        }

        /// Remove a private file (history clear). Missing is fine; a symlink is removed as a link.
        pub fn remove(&self, name: &str) -> Result<(), VoiceError> {
            match fs::remove_file(self.dir.join(name)) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(_) => Err(self.err.clone()),
            }
        }

        #[allow(dead_code)]
        pub fn mode_of(&self, name: &str) -> Option<u32> {
            fs::metadata(self.dir.join(name)).ok().map(|m| m.permissions().mode() & 0o777)
        }
    }
}

#[cfg(not(unix))]
mod imp {
    use super::*;
    impl Store {
        pub fn new(base: &Path, err: VoiceError) -> Self {
            Self { dir: base.join(DIR_NAME), err }
        }
        #[allow(dead_code)]
        pub fn dir(&self) -> &Path {
            &self.dir
        }
        pub fn prepare(&self) -> Result<(), VoiceError> {
            Err(self.err.clone())
        }
        pub fn read(&self, _: &str, _: u64) -> Result<Option<Vec<u8>>, VoiceError> {
            Err(self.err.clone())
        }
        pub fn write(&self, _: &str, _: &[u8]) -> Result<(), VoiceError> {
            Err(self.err.clone())
        }
        pub fn append(&self, _: &str, _: &[u8], _: u64) -> Result<(), VoiceError> {
            Err(self.err.clone())
        }
        pub fn remove(&self, _: &str) -> Result<(), VoiceError> {
            Err(self.err.clone())
        }
        #[allow(dead_code)]
        pub fn mode_of(&self, _: &str) -> Option<u32> {
            None
        }
    }
}
