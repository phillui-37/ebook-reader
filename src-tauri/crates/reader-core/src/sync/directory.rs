use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use uuid::Uuid;

use super::{digest, ExpectedRevision, ProgressSyncAdapter, SyncRevision, SyncSnapshot, VersionedSnapshot};
use crate::file_lock::try_lock_exclusive;
use crate::CoreError;

pub struct DirectorySyncAdapter {
    target_id: String,
    directory: PathBuf,
}

struct RemoveOnDrop(PathBuf);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

impl DirectorySyncAdapter {
    pub fn new(target_id: impl Into<String>, directory: impl AsRef<Path>) -> Self {
        Self { target_id: target_id.into(), directory: directory.as_ref().to_owned() }
    }

    fn path(&self) -> PathBuf {
        self.directory.join("progress-v1.json")
    }

    fn lock(&self) -> Result<File, CoreError> {
        // All writers lock the same file. The OS releases the lock on process exit.
        let path = self.directory.join(".lock");
        let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path)?;
        for _ in 0..100 {
            match try_lock_exclusive(&file) {
                Ok(()) => return Ok(file),
                Err(fs::TryLockError::WouldBlock) => {
                    thread::sleep(Duration::from_millis(20));
                }
                Err(fs::TryLockError::Error(error)) => return Err(error.into()),
            }
        }
        Err(CoreError::PreconditionFailed)
    }
}

impl ProgressSyncAdapter for DirectorySyncAdapter {
    fn target_id(&self) -> &str {
        &self.target_id
    }

    fn read(&self) -> Result<Option<VersionedSnapshot>, CoreError> {
        let bytes = match fs::read(self.path()) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let snapshot = SyncSnapshot::from_bytes(&bytes)?;
        let revision = format!("\"{}\"", digest(&snapshot.canonical_bytes()?));
        Ok(Some(VersionedSnapshot { revision, snapshot }))
    }

    fn compare_and_swap(&self, expected: &ExpectedRevision, snapshot: &SyncSnapshot) -> Result<SyncRevision, CoreError> {
        let bytes = snapshot.canonical_bytes()?;
        fs::create_dir_all(&self.directory)?;
        let _lock = self.lock()?;
        match (expected, self.read()?) {
            (ExpectedRevision::Missing, None) => {},
            (ExpectedRevision::Exact(expected), Some(current)) if *expected == current.revision => {},
            _ => return Err(CoreError::PreconditionFailed),
        }
        let part = RemoveOnDrop(self.directory.join(format!(".{}.part", Uuid::new_v4())));
        let mut file = File::create(&part.0)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&part.0, self.path())?;
        #[cfg(unix)]
        File::open(&self.directory)?.sync_all()?;
        Ok(format!("\"{}\"", digest(&bytes)))
    }
}

