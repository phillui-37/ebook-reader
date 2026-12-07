use std::collections::HashMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::file_lock::{lock_exclusive, try_lock_exclusive};
use crate::store::now_utc_iso;
use crate::webdav::{decode_segment, is_strong_etag, safe_relative, WebDavClient};
use crate::{CoreError, ReaderStore};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedBookEntry {
    pub account_id: String,
    pub href: String,
    pub etag: Option<String>,
    pub sha256: String,
    pub size: u64,
    pub path: PathBuf,
    pub cached_at: String,
    pub last_verified_at: Option<String>,
    pub stale: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheResult {
    pub entry: CachedBookEntry,
    pub refresh_error: Option<String>,
}

pub struct BookCache {
    root: PathBuf,
}

struct Part(PathBuf);

impl Drop for Part {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

struct HashWriter {
    file: File,
    hash: Sha256,
}

impl Write for HashWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let count = self.file.write(bytes)?;
        self.hash.update(&bytes[..count]);
        Ok(count)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

fn verified(path: &Path, size: u64, sha256: &str) -> bool {
    let Ok(mut file) = File::open(path) else { return false };
    let mut hash = Sha256::new();
    io::copy(&mut file, &mut hash).is_ok_and(|bytes| bytes == size)
        && format!("{:x}", hash.finalize()) == sha256
}

impl BookCache {
    pub fn new(data_dir: &Path) -> Result<Self, CoreError> {
        let cache = Self { root: data_dir.join("cache").join("books") };
        fs::create_dir_all(cache.root.join(".tmp"))?;
        cache.cleanup_orphan_parts()?;
        Ok(cache)
    }

    // Serialize opening a new part and acquiring its lock with orphan scanning.
    fn lock_parts_directory(&self) -> Result<File, CoreError> {
        let lock = OpenOptions::new().read(true).write(true).create(true).truncate(false)
            .open(self.root.join(".tmp").join("parts.lock"))?;
        lock_exclusive(&lock)?;
        Ok(lock)
    }

    pub fn cleanup_orphan_parts(&self) -> Result<(), CoreError> {
        let _directory = self.lock_parts_directory()?;
        for entry in fs::read_dir(self.root.join(".tmp"))? {
            let path = entry?.path();
            if !path.extension().is_some_and(|ext| ext == "part") { continue; }
            let file = match OpenOptions::new().read(true).write(true).open(&path) {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.into()),
            };
            match try_lock_exclusive(&file) {
                Ok(()) => match fs::remove_file(&path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                },
                Err(TryLockError::WouldBlock) => {}
                Err(TryLockError::Error(error)) => return Err(error.into()),
            }
        }
        Ok(())
    }

    /// List cache metadata without opening book blobs. Integrity is checked on use.
    pub fn list_cached_metadata(
        &self, store: &ReaderStore, account_id: &str,
    ) -> Result<HashMap<String, CachedBookEntry>, CoreError> {
        let mut stmt = store.conn.prepare(
            "SELECT etag,sha256,size,relative_path,cached_at,last_verified_at,stale,href
             FROM book_cache WHERE account_id=?1",
        )?;
        let rows = stmt.query_map([account_id], |row| self.cached_entry(row, account_id, row.get(7)?))?;
        let mut entries = HashMap::new();
        for row in rows {
            let entry = row?;
            if self.valid_blob_path(&entry)
                && fs::metadata(&entry.path).is_ok_and(|metadata| metadata.is_file() && metadata.len() == entry.size)
            {
                entries.insert(entry.href.clone(), entry);
            }
        }
        Ok(entries)
    }

    fn cached_entry(
        &self, row: &rusqlite::Row<'_>, account_id: &str, href: String,
    ) -> rusqlite::Result<CachedBookEntry> {
        let name: String = row.get(3)?;
        Ok(CachedBookEntry {
            account_id: account_id.into(), href, etag: row.get(0)?,
            sha256: row.get(1)?, size: row.get(2)?, path: self.root.join(name),
            cached_at: row.get(4)?, last_verified_at: row.get(5)?, stale: row.get(6)?,
        })
    }

    fn valid_blob_path(&self, entry: &CachedBookEntry) -> bool {
        entry.path.parent() == Some(self.root.as_path())
            && entry.path.extension().and_then(|ext| ext.to_str())
                .is_some_and(|ext| matches!(ext, "epub" | "pdf" | "txt"))
            && entry.path.file_stem().is_some_and(|stem| stem == entry.sha256.as_str())
    }

    pub fn resolve_cached_path(
        &self, store: &ReaderStore, account_id: &str, href: &str,
    ) -> Result<Option<CachedBookEntry>, CoreError> {
        if !safe_relative(href) {
            return Err(CoreError::InvalidDavPath);
        }
        let href = href.trim_start_matches('/');
        let entry = store.conn.query_row(
            "SELECT etag,sha256,size,relative_path,cached_at,last_verified_at,stale
             FROM book_cache WHERE account_id=?1 AND href=?2",
            params![account_id, href],
            |row| self.cached_entry(row, account_id, href.into()),
        ).optional()?;
        Ok(entry.filter(|entry| {
            self.valid_blob_path(entry) && verified(&entry.path, entry.size, &entry.sha256)
        }))
    }

    /// Use a listing's content length as `expected_size` when available.
    /// Without a response Content-Length, publication requires a known size or digest.
    #[allow(clippy::too_many_arguments)]
    pub fn ensure_cached<F: FnMut(u64, Option<u64>)>(
        &self, store: &ReaderStore, client: &WebDavClient, account_id: &str, href: &str,
        expected_etag: Option<&str>, expected_sha256: Option<&str>, expected_size: Option<u64>, force_refresh: bool, on_progress: F,
    ) -> Result<CacheResult, CoreError> {
        self.ensure_cached_with_size_hint(
            store, client, account_id, href, expected_etag, expected_sha256, expected_size,
            expected_size.map(|size| (size, expected_etag)),
            force_refresh, on_progress,
        )
    }

    /// Variant of `ensure_cached` that accepts a completeness size hint `(size, required_strong_etag)`.
    /// When `required_strong_etag` is `Some(etag)`, the hint only proves completeness when the
    /// response carries the same strong ETag. When `None` (live listing from an ETag-less server),
    /// the hint only applies when the response also carries no ETag.
    #[allow(clippy::too_many_arguments)]
    pub fn ensure_cached_with_size_hint<F: FnMut(u64, Option<u64>)>(
        &self, store: &ReaderStore, client: &WebDavClient, account_id: &str, href: &str,
        expected_etag: Option<&str>, expected_sha256: Option<&str>, expected_size: Option<u64>,
        completeness_hint: Option<(u64, Option<&str>)>, force_refresh: bool, on_progress: F,
    ) -> Result<CacheResult, CoreError> {
        let initial = store.conn.unchecked_transaction()?;
        let previous = self.resolve_cached_path(store, account_id, href)?;
        let href = href.trim_start_matches('/');
        let generations = || -> Result<(Option<i64>, Option<i64>), CoreError> {
            Ok(store.conn.query_row(
                "SELECT (SELECT collection_generation FROM dav_accounts WHERE account_id=?1),
                        (SELECT generation FROM book_cache WHERE account_id=?1 AND href=?2)",
                params![account_id, href], |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        };
        let matches_collection = || -> Result<bool, CoreError> {
            match store.dav_config(account_id)? {
                Some(config) => client.matches_book_root(&config),
                None => Ok(true),
            }
        };
        let matches_validators = |entry: &CachedBookEntry| {
            expected_etag.is_none_or(|etag| is_strong_etag(etag) && entry.etag.as_deref() == Some(etag))
                && expected_size.is_none_or(|size| size == entry.size)
                && expected_sha256.is_none_or(|hash| entry.sha256.eq_ignore_ascii_case(hash))
        };
        let winning_entry = || {
            self.resolve_cached_path(store, account_id, href)?
                .filter(&matches_validators)
                .ok_or(CoreError::PreconditionFailed)
        };
        let (collection_generation, generation) = generations()?;
        if !matches_collection()? {
            return Err(CoreError::PreconditionFailed);
        }
        initial.commit()?;
        if let Some(entry) = &previous {
            if !force_refresh && !entry.stale && matches_validators(entry) {
                return Ok(CacheResult { entry: entry.clone(), refresh_error: None });
            }
        }

        let download = || -> Result<CachedBookEntry, CoreError> {
            if store.sync_offline()? { return Err(CoreError::Offline); }
            if expected_etag.is_some_and(|etag| !is_strong_etag(etag)) {
                return Err(CoreError::WeakValidator);
            }
            let filename = href.rsplit('/').next().and_then(decode_segment).unwrap_or_default();
            let extension = filename.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase())
                .filter(|ext| matches!(ext.as_str(), "epub" | "pdf" | "txt"))
                .ok_or_else(|| CoreError::UnsupportedFormat {
                    path: "WebDAV book".into(), detail: "Expected EPUB, PDF or TXT".into(),
                })?;
            let directory = self.lock_parts_directory()?;
            let part = Part(self.root.join(".tmp").join(format!("{}.part", Uuid::new_v4())));
            let mut writer = HashWriter {
                file: OpenOptions::new().write(true).create_new(true).open(&part.0)?,
                hash: Sha256::new(),
            };
            lock_exclusive(&writer.file)?;
            drop(directory);
            let meta = client.download_to_writer(href, &mut writer, on_progress)?;
            let hint_verified = completeness_hint.is_some_and(|(hint_size, required_etag)| {
                hint_size == meta.received_bytes
                    && match required_etag {
                        Some(expected) => {
                            is_strong_etag(expected)
                                && meta.etag.as_deref().is_some_and(|actual| is_strong_etag(actual) && actual == expected)
                        }
                        None => !meta.has_etag_header,
                    }
            });
            let length_verified = (meta.framed_complete && meta.content_length == Some(meta.received_bytes))
                || hint_verified;
            if meta.received_bytes == 0
                || expected_size.is_some_and(|size| size != meta.received_bytes)
                || (!length_verified && expected_sha256.is_none())
            {
                return Err(CoreError::IncompleteTransfer);
            }
            if let Some(expected) = expected_etag {
                let actual = meta.etag.as_deref().filter(|etag| is_strong_etag(etag))
                    .ok_or(CoreError::WeakValidator)?;
                if actual != expected { return Err(CoreError::PreconditionFailed); }
            }
            let sha256 = format!("{:x}", writer.hash.finalize());
            if expected_sha256.is_some_and(|hash| !sha256.eq_ignore_ascii_case(hash)) {
                return Err(CoreError::IntegrityMismatch);
            }
            writer.file.sync_all()?;
            let tx = Transaction::new_unchecked(&store.conn, TransactionBehavior::Immediate)?;
            let (current_collection, current_generation) = generations()?;
            if current_collection != collection_generation || !matches_collection()? {
                return Err(CoreError::PreconditionFailed);
            }
            if current_generation != generation {
                return winning_entry();
            }
            let name = format!("{sha256}.{extension}");
            let path = self.root.join(&name);
            // A same-volume hard link publishes atomically without replacing a concurrent writer.
            // Fall back to rename on platforms where SELinux or filesystem policy denies hard links (e.g. Android).
            match fs::hard_link(&part.0, &path) {
                Ok(()) => {},
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::AlreadyExists
                            | io::ErrorKind::PermissionDenied
                            | io::ErrorKind::Unsupported
                    ) =>
                {
                    if !verified(&path, meta.received_bytes, &sha256) {
                        // Repair a missing/corrupt blob or publish via atomic rename when hard links are disallowed.
                        fs::rename(&part.0, &path)?;
                    }
                },
                Err(error) => return Err(error.into()),
            }
            // Windows file locks also cover the hard-linked name. Release the lock
            // before committing the row so readers can verify the published blob.
            drop(writer.file);
            let now = now_utc_iso();
            tx.execute(
                "INSERT INTO book_cache(account_id,href,etag,sha256,size,relative_path,cached_at,last_verified_at,stale)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?7,0)
                 ON CONFLICT(account_id,href) DO UPDATE SET etag=excluded.etag,sha256=excluded.sha256,
                   size=excluded.size,relative_path=excluded.relative_path,cached_at=excluded.cached_at,
                   last_verified_at=excluded.last_verified_at,stale=0,generation=book_cache.generation+1",
                params![account_id, href, meta.etag, sha256, meta.received_bytes, name, now],
            )?;
            tx.commit()?;
            Ok(CachedBookEntry {
                account_id: account_id.into(), href: href.into(), etag: meta.etag, sha256,
                size: meta.received_bytes, path, cached_at: now.clone(), last_verified_at: Some(now),
                stale: false,
            })
        };

        match (download(), previous) {
            (Ok(entry), _) => Ok(CacheResult { entry, refresh_error: None }),
            (Err(error), Some(_)) => {
                let tx = Transaction::new_unchecked(&store.conn, TransactionBehavior::Immediate)?;
                let (current_collection, current_generation) = generations()?;
                if current_collection != collection_generation || !matches_collection()? {
                    return Err(CoreError::PreconditionFailed);
                }
                if current_generation != generation {
                    let entry = winning_entry()?;
                    tx.commit()?;
                    return Ok(CacheResult { entry, refresh_error: None });
                }
                tx.execute(
                    "UPDATE book_cache SET stale=1 WHERE account_id=?1 AND href=?2 AND generation=?3",
                    params![account_id, href, generation],
                )?;
                let refresh_error = Some(error.error_code().into());
                let entry = self.resolve_cached_path(store, account_id, href)?.ok_or(error)?;
                tx.commit()?;
                Ok(CacheResult { entry, refresh_error })
            }
            (Err(error), _) => Err(error),
        }
    }
}

