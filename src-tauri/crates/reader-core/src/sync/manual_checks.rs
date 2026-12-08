use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{digest, ExpectedRevision, SyncRevision};
use crate::file_lock::try_lock_exclusive;
use crate::types::{CheckStatus, ProviderSpreadAcceptance, Stage1CheckRecord};
use crate::webdav::{is_strong_etag, safe_relative, WebDavClient};
use crate::{CoreError, ReaderStore};

pub const MANUAL_CHECKS_SUBDIR: &str = "dev-checks";
pub const MANUAL_CHECKS_FILENAME: &str = "manual-checks-v1.json";
const MAX_CAS_ATTEMPTS: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManualChecksSnapshot {
    pub schema_version: u32,
    #[serde(default, rename = "stage1Checks")]
    pub stage1_checks: Vec<Stage1CheckRecord>,
    #[serde(default)]
    pub spread_acceptances: Vec<ProviderSpreadAcceptance>,
}

impl Default for ManualChecksSnapshot {
    fn default() -> Self {
        Self {
            schema_version: 1,
            stage1_checks: Vec::new(),
            spread_acceptances: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualChecksSyncOutcome {
    pub remote_path: String,
    pub revision: Option<SyncRevision>,
    pub synced_at: String,
    pub uploaded: bool,
    #[serde(rename = "stage1Checks")]
    pub stage1_checks: Vec<Stage1CheckRecord>,
    pub spread_acceptances: Vec<ProviderSpreadAcceptance>,
}

pub fn manual_checks_webdav_href(sync_href: &str) -> Result<String, CoreError> {
    if !safe_relative(sync_href) {
        return Err(CoreError::InvalidDavPath);
    }
    let trimmed = sync_href.trim_start_matches('/');
    if trimmed.is_empty() || trimmed.ends_with('/') {
        return Err(CoreError::InvalidDavPath);
    }
    let href = match trimmed.rsplit_once('/') {
        Some((parent, _)) if !parent.trim_end_matches('/').is_empty() => {
            format!(
                "{}/{MANUAL_CHECKS_SUBDIR}/{MANUAL_CHECKS_FILENAME}",
                parent.trim_end_matches('/')
            )
        }
        _ => format!("{MANUAL_CHECKS_SUBDIR}/{MANUAL_CHECKS_FILENAME}"),
    };
    if !safe_relative(&href) {
        return Err(CoreError::InvalidDavPath);
    }
    Ok(href)
}

fn compare_iso_timestamps(a: &str, b: &str) -> Ordering {
    match (
        chrono::DateTime::parse_from_rfc3339(a),
        chrono::DateTime::parse_from_rfc3339(b),
    ) {
        (Ok(ta), Ok(tb)) => ta.cmp(&tb),
        (Ok(_), Err(_)) => Ordering::Greater,
        (Err(_), Ok(_)) => Ordering::Less,
        (Err(_), Err(_)) => a.cmp(b),
    }
}

fn check_status_rank(status: CheckStatus) -> u8 {
    match status {
        CheckStatus::Untested => 0,
        CheckStatus::Fail => 1,
        CheckStatus::Partial => 2,
        CheckStatus::Pass => 3,
    }
}

pub(crate) fn is_newer_check(candidate: &Stage1CheckRecord, existing: &Stage1CheckRecord) -> bool {
    match compare_iso_timestamps(&candidate.observed_at, &existing.observed_at) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => {
            (
                check_status_rank(candidate.status),
                candidate.notes.as_str(),
                candidate.observed_at.as_str(),
            ) > (
                check_status_rank(existing.status),
                existing.notes.as_str(),
                existing.observed_at.as_str(),
            )
        }
    }
}

pub(crate) fn is_newer_acceptance(
    candidate: &ProviderSpreadAcceptance,
    existing: &ProviderSpreadAcceptance,
) -> bool {
    match compare_iso_timestamps(&candidate.updated_at, &existing.updated_at) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => {
            (candidate.accepted, candidate.updated_at.as_str())
                > (existing.accepted, existing.updated_at.as_str())
        }
    }
}

impl ManualChecksSnapshot {
    pub fn from_records(
        stage1_checks: Vec<Stage1CheckRecord>,
        spread_acceptances: Vec<ProviderSpreadAcceptance>,
    ) -> Self {
        let mut snapshot = Self {
            schema_version: 1,
            stage1_checks,
            spread_acceptances,
        };
        snapshot.normalize();
        snapshot
    }

    pub fn is_empty(&self) -> bool {
        self.stage1_checks.is_empty() && self.spread_acceptances.is_empty()
    }

    fn normalize(&mut self) {
        let mut checks_map: BTreeMap<(String, String, String), Stage1CheckRecord> = BTreeMap::new();
        for record in self.stage1_checks.drain(..) {
            let key = (
                record.platform.clone(),
                record.provider_id.clone(),
                record.capability.as_str().to_owned(),
            );
            match checks_map.get(&key) {
                Some(existing) if !is_newer_check(&record, existing) => {}
                _ => {
                    checks_map.insert(key, record);
                }
            }
        }
        self.stage1_checks = checks_map.into_values().collect();

        let mut accept_map: BTreeMap<(String, String, String), ProviderSpreadAcceptance> =
            BTreeMap::new();
        for entry in self.spread_acceptances.drain(..) {
            let key = (
                entry.provider_id.clone(),
                entry.platform.clone(),
                entry.mode.as_str().to_owned(),
            );
            match accept_map.get(&key) {
                Some(existing) if !is_newer_acceptance(&entry, existing) => {}
                _ => {
                    accept_map.insert(key, entry);
                }
            }
        }
        self.spread_acceptances = accept_map.into_values().collect();
    }

    pub fn canonical_bytes(&self) -> Result<Vec<u8>, CoreError> {
        if self.schema_version != 1 {
            return Err(CoreError::InvalidSnapshot);
        }
        let mut normalized = self.clone();
        normalized.normalize();
        Ok(serde_json::to_vec(&normalized)?)
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, CoreError> {
        let mut snapshot: Self =
            serde_json::from_slice(bytes).map_err(|_| CoreError::InvalidSnapshot)?;
        if snapshot.schema_version != 1 {
            return Err(CoreError::InvalidSnapshot);
        }
        snapshot.normalize();
        Ok(snapshot)
    }
}

pub fn merge_manual_checks(
    local: &ManualChecksSnapshot,
    remote: Option<&ManualChecksSnapshot>,
) -> ManualChecksSnapshot {
    let mut stage1_checks = local.stage1_checks.clone();
    let mut spread_acceptances = local.spread_acceptances.clone();
    if let Some(remote) = remote {
        stage1_checks.extend(remote.stage1_checks.iter().cloned());
        spread_acceptances.extend(remote.spread_acceptances.iter().cloned());
    }
    ManualChecksSnapshot::from_records(stage1_checks, spread_acceptances)
}

pub trait ManualChecksSyncAdapter {
    fn remote_path(&self) -> String;
    fn read(&self) -> Result<Option<(SyncRevision, ManualChecksSnapshot)>, CoreError>;
    fn compare_and_swap(
        &self,
        expected: &ExpectedRevision,
        snapshot: &ManualChecksSnapshot,
    ) -> Result<SyncRevision, CoreError>;
}

pub struct WebDavManualChecksAdapter {
    client: WebDavClient,
    href: String,
}

impl WebDavManualChecksAdapter {
    pub fn new(client: WebDavClient) -> Result<Self, CoreError> {
        let href = manual_checks_webdav_href(client.sync_href())?;
        Ok(Self { client, href })
    }
}

impl ManualChecksSyncAdapter for WebDavManualChecksAdapter {
    fn remote_path(&self) -> String {
        self.href.clone()
    }

    fn read(&self) -> Result<Option<(SyncRevision, ManualChecksSnapshot)>, CoreError> {
        let Some((bytes, etag)) = self.client.get_bytes(&self.href)? else {
            return Ok(None);
        };
        let revision = etag
            .filter(|etag| is_strong_etag(etag))
            .ok_or(CoreError::WeakValidator)?;
        Ok(Some((revision, ManualChecksSnapshot::from_bytes(&bytes)?)))
    }

    fn compare_and_swap(
        &self,
        expected: &ExpectedRevision,
        snapshot: &ManualChecksSnapshot,
    ) -> Result<SyncRevision, CoreError> {
        let bytes = snapshot.canonical_bytes()?;
        let failure = match self.client.put_bytes_conditional(&self.href, &bytes, expected) {
            Ok(Some(etag)) if is_strong_etag(&etag) => return Ok(etag),
            Ok(Some(_)) => return Err(CoreError::WeakValidator),
            Ok(None) => CoreError::Network,
            Err(error @ CoreError::Network) => error,
            Err(error) => return Err(error),
        };
        if let Some((revision, remote)) = self.read()? {
            if digest(&remote.canonical_bytes()?) == digest(&bytes) {
                return Ok(revision);
            }
        }
        Err(failure)
    }
}

struct RemoveOnDrop(PathBuf);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub struct DirectoryManualChecksAdapter {
    directory: PathBuf,
}

impl DirectoryManualChecksAdapter {
    pub fn new(sync_directory: impl AsRef<Path>) -> Self {
        Self {
            directory: sync_directory.as_ref().join(MANUAL_CHECKS_SUBDIR),
        }
    }

    fn file_path(&self) -> PathBuf {
        self.directory.join(MANUAL_CHECKS_FILENAME)
    }

    fn lock(&self) -> Result<File, CoreError> {
        let path = self.directory.join(".lock");
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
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

impl ManualChecksSyncAdapter for DirectoryManualChecksAdapter {
    fn remote_path(&self) -> String {
        self.file_path().to_string_lossy().into_owned()
    }

    fn read(&self) -> Result<Option<(SyncRevision, ManualChecksSnapshot)>, CoreError> {
        let bytes = match fs::read(self.file_path()) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let snapshot = ManualChecksSnapshot::from_bytes(&bytes)?;
        let revision = format!("\"{}\"", digest(&snapshot.canonical_bytes()?));
        Ok(Some((revision, snapshot)))
    }

    fn compare_and_swap(
        &self,
        expected: &ExpectedRevision,
        snapshot: &ManualChecksSnapshot,
    ) -> Result<SyncRevision, CoreError> {
        let bytes = snapshot.canonical_bytes()?;
        fs::create_dir_all(&self.directory)?;
        let _lock = self.lock()?;
        match (expected, self.read()?) {
            (ExpectedRevision::Missing, None) => {}
            (ExpectedRevision::Exact(expected), Some((current_rev, _)))
                if *expected == current_rev => {}
            _ => return Err(CoreError::PreconditionFailed),
        }
        let part = RemoveOnDrop(self.directory.join(format!(".{}.part", Uuid::new_v4())));
        let mut file = File::create(&part.0)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&part.0, self.file_path())?;
        #[cfg(unix)]
        File::open(&self.directory)?.sync_all()?;
        Ok(format!("\"{}\"", digest(&bytes)))
    }
}

pub fn sync_manual_checks_with_adapter(
    store: &ReaderStore,
    adapter: &dyn ManualChecksSyncAdapter,
) -> Result<ManualChecksSyncOutcome, CoreError> {
    let remote_path = adapter.remote_path();
    for attempt in 0..MAX_CAS_ATTEMPTS {
        let remote = adapter.read()?;
        let local = ManualChecksSnapshot::from_records(
            store.list_stage1_checks()?,
            store.list_provider_spread_acceptances()?,
        );
        let merged = merge_manual_checks(&local, remote.as_ref().map(|(_, snap)| snap));
        let merged_bytes = merged.canonical_bytes()?;

        if remote.is_none() && merged.is_empty() {
            return Ok(ManualChecksSyncOutcome {
                remote_path,
                revision: None,
                synced_at: Utc::now().to_rfc3339(),
                uploaded: false,
                stage1_checks: local.stage1_checks,
                spread_acceptances: local.spread_acceptances,
            });
        }

        if let Some((remote_rev, remote_snap)) = &remote {
            if remote_snap.canonical_bytes()? == merged_bytes {
                let (stage1_checks, spread_acceptances) =
                    store.apply_manual_checks(&merged.stage1_checks, &merged.spread_acceptances)?;
                return Ok(ManualChecksSyncOutcome {
                    remote_path,
                    revision: Some(remote_rev.clone()),
                    synced_at: Utc::now().to_rfc3339(),
                    uploaded: false,
                    stage1_checks,
                    spread_acceptances,
                });
            }
        }

        let expected = match &remote {
            None => ExpectedRevision::Missing,
            Some((rev, _)) => ExpectedRevision::Exact(rev.clone()),
        };

        match adapter.compare_and_swap(&expected, &merged) {
            Ok(revision) => {
                let (stage1_checks, spread_acceptances) =
                    store.apply_manual_checks(&merged.stage1_checks, &merged.spread_acceptances)?;
                return Ok(ManualChecksSyncOutcome {
                    remote_path,
                    revision: Some(revision),
                    synced_at: Utc::now().to_rfc3339(),
                    uploaded: true,
                    stage1_checks,
                    spread_acceptances,
                });
            }
            Err(CoreError::PreconditionFailed) if attempt + 1 < MAX_CAS_ATTEMPTS => continue,
            Err(error) => return Err(error),
        }
    }
    Err(CoreError::PreconditionFailed)
}
