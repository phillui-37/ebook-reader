use super::{digest, ExpectedRevision, ProgressSyncAdapter, SyncRevision, SyncSnapshot, VersionedSnapshot};
use crate::webdav::{is_strong_etag, WebDavClient};
use crate::CoreError;

pub struct WebDavSyncAdapter {
    target_id: String,
    client: WebDavClient,
}

impl WebDavSyncAdapter {
    pub fn new(target_id: impl Into<String>, client: WebDavClient) -> Self {
        Self { target_id: target_id.into(), client }
    }
}

impl ProgressSyncAdapter for WebDavSyncAdapter {
    fn target_id(&self) -> &str {
        &self.target_id
    }

    fn read(&self) -> Result<Option<VersionedSnapshot>, CoreError> {
        let Some((bytes, etag)) = self.client.get_bytes(self.client.sync_href())? else {
            return Ok(None);
        };
        let revision = etag.filter(|etag| is_strong_etag(etag)).ok_or(CoreError::WeakValidator)?;
        Ok(Some(VersionedSnapshot { revision, snapshot: SyncSnapshot::from_bytes(&bytes)? }))
    }

    fn compare_and_swap(&self, expected: &ExpectedRevision, snapshot: &SyncSnapshot) -> Result<SyncRevision, CoreError> {
        let bytes = snapshot.canonical_bytes()?;
        let failure = match self.client.put_bytes_conditional(self.client.sync_href(), &bytes, expected) {
            Ok(Some(etag)) if is_strong_etag(&etag) => return Ok(etag),
            Ok(Some(_)) => return Err(CoreError::WeakValidator),
            // A successful PUT without an ETag may already have been superseded.
            // Preserve the journal unless the server explicitly rejected the write.
            Ok(None) => CoreError::Network,
            Err(error @ CoreError::Network) => error,
            Err(error) => return Err(error),
        };
        if let Some(remote) = self.read()? {
            if digest(&remote.snapshot.canonical_bytes()?) == digest(&bytes) {
                return Ok(remote.revision);
            }
        }
        Err(failure)
    }
}

