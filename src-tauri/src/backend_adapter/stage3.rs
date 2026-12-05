use super::{find_candidates, recover_source, BackendAdapter, RecoveryConfirmation};
use reader_core::cache::CacheResult;
use reader_core::sync::{self, ConflictChoice, DirectorySyncAdapter, SyncOutcome, SyncStateSummary, WebDavSyncAdapter};
use reader_core::webdav::WebDavClient;
use reader_core::{
    local, CoreError, DavAccountInput, DavAccountPublic, DavAccountPurpose, DavConnectionStatus,
    DavEntry, LocalInspectionResponse, ReaderStore, WorkSummary,
};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, State};

pub(super) fn ipc_error(error: CoreError) -> String {
    format!("[{}] {error}", error.error_code())
}

pub(super) async fn run<T: Send + 'static>(
    adapter: &BackendAdapter,
    job: impl FnOnce(ReaderStore, PathBuf) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let db_path = adapter.db_path.clone();
    let data_dir = adapter.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        let store = ReaderStore::open_existing(&db_path).map_err(ipc_error)?;
        job(store, data_dir)
    })
    .await
    .map_err(|err| ipc_error(CoreError::Io(std::io::Error::other(err))))?
}

fn client_for_purpose(
    store: &ReaderStore,
    id: &str,
    expected: DavAccountPurpose,
) -> Result<WebDavClient, CoreError> {
    let (config, purpose) = store
        .dav_config_with_purpose(id)?
        .ok_or_else(|| CoreError::NotFound("WebDAV account".into()))?;
    if purpose != expected {
        return Err(CoreError::PreconditionFailed);
    }
    WebDavClient::new(config)
}

fn check_online(store: &ReaderStore) -> Result<(), CoreError> {
    if store.sync_offline()? {
        return Err(CoreError::Offline);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DavBinding {
    pub account_id: String,
    pub href: String,
}

#[tauri::command]
pub async fn list_webdav_configs(
    purpose: Option<DavAccountPurpose>,
    adapter: State<'_, BackendAdapter>,
) -> Result<Vec<DavAccountPublic>, String> {
    run(&adapter, move |store, _| store.list_dav_accounts_by_purpose(purpose).map_err(ipc_error)).await
}

#[tauri::command]
pub async fn get_webdav_config(account_id: String, adapter: State<'_, BackendAdapter>) -> Result<Option<DavAccountPublic>, String> {
    run(&adapter, move |store, _| {
        Ok(store.list_dav_accounts().map_err(ipc_error)?.into_iter().find(|entry| entry.account_id == account_id))
    }).await
}

#[tauri::command]
pub async fn save_webdav_config(input: DavAccountInput, adapter: State<'_, BackendAdapter>) -> Result<DavAccountPublic, String> {
    run(&adapter, move |store, _| store.save_dav_account(input).map_err(ipc_error)).await
}

#[tauri::command]
pub async fn test_webdav_connection(account_id: String, adapter: State<'_, BackendAdapter>) -> Result<DavConnectionStatus, String> {
    run(&adapter, move |store, _| {
        check_online(&store).map_err(ipc_error)?;
        let (config, purpose) = store
            .dav_config_with_purpose(&account_id)
            .map_err(ipc_error)?
            .ok_or_else(|| ipc_error(CoreError::NotFound("WebDAV account".into())))?;
        let dav = WebDavClient::new(config).map_err(ipc_error)?;
        match purpose {
            DavAccountPurpose::Books => dav.test_connection(),
            DavAccountPurpose::Sync => dav.test_sync_connection(),
        }
        .map_err(ipc_error)
    }).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DirectoryEntry {
    #[serde(flatten)]
    remote: DavEntry,
    cached: bool,
    stale: bool,
    cached_at: Option<String>,
    local_sha256: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DavDirectoryListing {
    account_id: String,
    href: String,
    entries: Vec<DirectoryEntry>,
}

#[tauri::command]
pub async fn list_webdav_directory(
    account_id: String, href: String, adapter: State<'_, BackendAdapter>,
) -> Result<DavDirectoryListing, String> {
    let cache = adapter.book_cache.clone();
    run(&adapter, move |store, _| {
        check_online(&store).map_err(ipc_error)?;
        let dav = client_for_purpose(&store, &account_id, DavAccountPurpose::Books).map_err(ipc_error)?;
        let metadata = cache.list_cached_metadata(&store, &account_id).map_err(ipc_error)?;
        let entries = dav.list_depth_one(&href).map_err(ipc_error)?.into_iter().map(|remote| {
            let local = metadata.get(remote.href.trim_start_matches('/')).filter(|_| !remote.is_collection);
            DirectoryEntry {
                cached: local.is_some(),
                stale: local.is_some_and(|entry| entry.stale
                    || remote.etag.as_ref().is_some_and(|etag| entry.etag.as_ref() != Some(etag))
                    || remote.content_length.is_some_and(|size| size != entry.size)),
                cached_at: local.map(|entry| entry.cached_at.clone()),
                local_sha256: local.map(|entry| entry.sha256.clone()),
                remote,
            }
        }).collect();
        Ok(DavDirectoryListing { account_id, href, entries })
    }).await
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CacheProgress<'a> {
    request_id: &'a str,
    account_id: &'a str,
    href: &'a str,
    received_bytes: u64,
    total_bytes: Option<u64>,
    state: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheWebDavBookResponse {
    cached: CacheResult,
    #[serde(flatten)]
    inspected: LocalInspectionResponse,
    #[serde(skip_serializing_if = "Option::is_none")]
    works: Option<Vec<WorkSummary>>,
    content_changed: bool,
    confirmation_required: bool,
    mismatch_reason: Option<String>,
    candidate_hash: Option<String>,
    source_revision: Option<String>,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn cache_webdav_book(
    account_id: String, href: String, request_id: String, source_id: Option<String>,
    expected_etag: Option<String>, expected_size: Option<u64>, expected_sha256: Option<String>,
    force_refresh: Option<bool>, confirm_changed: Option<bool>, expected_candidate_hash: Option<String>,
    expected_source_revision: Option<String>, app: AppHandle, adapter: State<'_, BackendAdapter>,
) -> Result<CacheWebDavBookResponse, String> {
    let progress = |state, received_bytes, total_bytes| {
        let _ = app.emit("book-cache-progress", CacheProgress {
            request_id: &request_id, account_id: &account_id, href: &href,
            received_bytes, total_bytes, state,
        });
    };
    progress("queued", 0, expected_size);
    let (worker_app, worker_request, worker_account, worker_href) =
        (app.clone(), request_id.clone(), account_id.clone(), href.clone());
    let cache = adapter.book_cache.clone();
    let result = run(&adapter, move |mut store, _| {
        let dav = client_for_purpose(&store, &worker_account, DavAccountPurpose::Books).map_err(ipc_error)?;
        let emit = |state, received_bytes, total_bytes| {
            let _ = worker_app.emit("book-cache-progress", CacheProgress {
                request_id: &worker_request, account_id: &worker_account, href: &worker_href,
                received_bytes, total_bytes, state,
            });
        };
        let confirming = source_id.is_some() && confirm_changed.unwrap_or(false);
        let listing_etag = expected_etag.as_deref().filter(|etag| reader_core::webdav::is_strong_etag(etag));
        // Reinspect the latest candidate on confirmation, even if the listing is now outdated.
        let cached = cache.ensure_cached(
            &store, &dav, &worker_account, &worker_href,
            if confirming { None } else { listing_etag },
            expected_sha256.as_deref(), if confirming { None } else { expected_size },
            confirming || force_refresh.unwrap_or(false),
            |received, total| emit("downloading", received, total.or(expected_size)),
        ).map_err(ipc_error)?;
        emit("verifying", cached.entry.size, Some(cached.entry.size));
        let mut inspection = local::inspect_local_file(&cached.entry.path).map_err(ipc_error)?;
        if inspection.file_hash != cached.entry.sha256 {
            return Err(ipc_error(CoreError::IntegrityMismatch));
        }
        if let Some(name) = worker_href.rsplit('/').next().and_then(reader_core::webdav::decode_segment) {
            let blob_name = inspection.file_name.clone();
            let blob_stem = cached.entry.path.file_stem().and_then(|stem| stem.to_str());
            if inspection.title.as_deref() == blob_stem || inspection.title.as_deref() == Some(&blob_name) {
                inspection.title = PathBuf::from(&name).file_stem().map(|stem| stem.to_string_lossy().into_owned());
            }
            inspection.file_name = name;
        }
        let candidates = find_candidates(&inspection, &store).map_err(ipc_error)?;
        let (content_changed, preview, works) = if let Some(id) = source_id {
            let recovery = recover_source(
                &mut store, &id, &inspection, Some((&worker_account, &cached.entry.href)),
                RecoveryConfirmation {
                    confirmed: confirm_changed.unwrap_or(false),
                    candidate_hash: expected_candidate_hash.as_deref(),
                    source_revision: expected_source_revision.as_deref(),
                },
            )?;
            let works = if recovery.preview.is_none() {
                Some(store.list_works().map_err(ipc_error)?)
            } else { None };
            (recovery.mismatch, recovery.preview, works)
        } else {
            (false, None, None)
        };
        let confirmation_required = preview.is_some();
        let (mismatch_reason, source_revision) = preview.unzip();
        Ok(CacheWebDavBookResponse {
            candidate_hash: confirmation_required.then(|| inspection.file_hash.clone()),
            cached, inspected: LocalInspectionResponse { inspection, candidates }, works, content_changed,
            confirmation_required, mismatch_reason, source_revision,
        })
    }).await;
    match &result {
        Ok(result) => {
            let entry = &result.cached.entry;
            progress(if entry.stale { "stale" } else { "ready" }, entry.size, Some(entry.size));
        }
        Err(_) => progress("error", 0, expected_size),
    }
    result
}

#[tauri::command]
pub async fn get_sync_state(target_id: String, adapter: State<'_, BackendAdapter>) -> Result<SyncStateSummary, String> {
    run(&adapter, move |store, _| sync::get_sync_state(&store, &target_id).map_err(ipc_error)).await
}

#[tauri::command]
pub async fn set_sync_offline(offline: bool, target_id: Option<String>, adapter: State<'_, BackendAdapter>) -> Result<SyncStateSummary, String> {
    run(&adapter, move |store, _| {
        store.set_sync_offline(offline).map_err(ipc_error)?;
        sync::get_sync_state(&store, target_id.as_deref().unwrap_or("webdav")).map_err(ipc_error)
    }).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncBackend {
    Webdav,
    Directory,
}

#[derive(Serialize)]
pub struct SyncNowResponse {
    outcome: SyncOutcome,
    state: SyncStateSummary,
    works: Vec<WorkSummary>,
}

#[tauri::command]
pub async fn sync_now(
    target_id: String, backend: SyncBackend, account_id: Option<String>,
    directory_path: Option<String>, adapter: State<'_, BackendAdapter>,
) -> Result<SyncNowResponse, String> {
    run(&adapter, move |store, data_dir| {
        check_online(&store).map_err(ipc_error)?;
        let device_id = store.sync_device_id().map_err(ipc_error)?;
        let outcome = match backend {
            SyncBackend::Webdav => {
                let id = account_id.as_deref().ok_or_else(|| ipc_error(CoreError::NotFound("WebDAV account".into())))?;
                let (config, purpose) = store
                    .dav_config_with_purpose(id)
                    .map_err(ipc_error)?
                    .ok_or_else(|| ipc_error(CoreError::NotFound("WebDAV account".into())))?;
                if purpose != DavAccountPurpose::Sync {
                    return Err(ipc_error(CoreError::PreconditionFailed));
                }
                if let Ok(parsed) = serde_json::from_str::<Vec<serde_json::Value>>(&target_id) {
                    if parsed.first().and_then(|v| v.as_str()) == Some("webdav") {
                        let preset_str = match config.preset {
                            reader_core::DavPreset::Nextcloud => "nextcloud",
                            reader_core::DavPreset::Custom => "custom",
                        };
                        let expected_base = if config.base_url.is_empty() {
                            reader_core::webdav::DEFAULT_NEXTCLOUD_ORIGIN
                        } else {
                            config.base_url.as_str()
                        };
                        let matches = parsed.len() == 6
                            && parsed[1].as_str() == Some(id)
                            && parsed[2].as_str() == Some(preset_str)
                            && parsed[3].as_str().and_then(|u| url::Url::parse(u).ok())
                                == url::Url::parse(expected_base).ok()
                            && parsed[4].as_str() == Some(config.username.as_str())
                            && parsed[5].as_str() == Some(config.sync_href.as_str());
                        if !matches {
                            return Err(ipc_error(CoreError::PreconditionFailed));
                        }
                    }
                }
                let dav = WebDavClient::new(config).map_err(ipc_error)?;
                sync::sync_with_adapter(&store, &WebDavSyncAdapter::new(&target_id, dav), &device_id)
            }
            SyncBackend::Directory => {
                let directory = directory_path.filter(|path| !path.trim().is_empty())
                    .map_or_else(|| data_dir.join("sync-test-dir"), PathBuf::from);
                sync::sync_with_adapter(&store, &DirectorySyncAdapter::new(&target_id, directory), &device_id)
            }
        }.map_err(ipc_error)?;
        Ok(SyncNowResponse {
            outcome,
            state: sync::get_sync_state(&store, &target_id).map_err(ipc_error)?,
            works: store.list_works().map_err(ipc_error)?,
        })
    }).await
}

#[derive(Serialize)]
pub struct ResolveConflictResponse {
    state: SyncStateSummary,
    works: Vec<WorkSummary>,
    refreshed: bool,
}

#[tauri::command]
pub async fn resolve_sync_conflict(
    target_id: String, conflict_id: String, revision: String, choice: ConflictChoice,
    adapter: State<'_, BackendAdapter>,
) -> Result<ResolveConflictResponse, String> {
    run(&adapter, move |store, _| {
        let refreshed = match sync::resolve_sync_conflict(&store, &target_id, &conflict_id, &revision, choice) {
            Ok(_) => false,
            Err(CoreError::ConflictRevisionMismatch) => true,
            Err(error) => return Err(ipc_error(error)),
        };
        Ok(ResolveConflictResponse {
            state: sync::get_sync_state(&store, &target_id).map_err(ipc_error)?,
            works: store.list_works().map_err(ipc_error)?,
            refreshed,
        })
    }).await
}
