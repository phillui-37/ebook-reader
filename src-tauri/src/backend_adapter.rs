pub(crate) mod stage3;

use crate::external_webview;
use reader_core::{
    cache::BookCache, local, rules, scripts, BootstrapState, CandidateMatch, CheckStatus, EpubChapterPayload,
    ExportedSiteProfile, ProfileValidationResult, ProviderSpreadAcceptance, SpreadMode,
    LocalBookOpenResult, LocalFormat, LocalInspectionResponse, ProbeResult, ReaderStore,
    ReaderSettings, ReadingDirection, RestoreMethod, RestoreOutcome, SiteProfileSummary, SourcePosition,
    Stage1Capability, Stage1CheckRecord, UpsertSourceInput, WorkStatus, WorkSummary,
};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, State};

pub struct BackendAdapter {
    pub store: Mutex<ReaderStore>,
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub book_cache: Arc<BookCache>,
    pub portable: bool,
}

impl BackendAdapter {
    pub fn new(
        store: ReaderStore, data_dir: PathBuf, db_path: PathBuf, book_cache: BookCache, portable: bool,
    ) -> Self {
        Self {
            store: Mutex::new(store),
            data_dir,
            db_path,
            book_cache: Arc::new(book_cache),
            portable,
        }
    }
}

#[tauri::command]
pub fn get_bootstrap_state(adapter: State<'_, BackendAdapter>) -> Result<BootstrapState, String> {
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    store
        .get_bootstrap_state(
            std::env::consts::OS,
            std::env::consts::ARCH,
            adapter.portable,
            &adapter.data_dir,
        )
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_reader_settings(
    settings: ReaderSettings,
    adapter: State<'_, BackendAdapter>,
) -> Result<BootstrapState, String> {
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    store.save_reader_settings(settings).map_err(|e| e.to_string())?;
    store.get_bootstrap_state(
        std::env::consts::OS,
        std::env::consts::ARCH,
        adapter.portable,
        &adapter.data_dir,
    ).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_work_cover(
    work_id: String,
    cover_data_url: String,
    adapter: State<'_, BackendAdapter>,
) -> Result<Vec<WorkSummary>, String> {
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    store.save_work_cover(&work_id, &cover_data_url).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_site_profile(
    profile_json: String,
    adapter: State<'_, BackendAdapter>,
) -> Result<SiteProfileSummary, String> {
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    store
        .save_site_profile(&profile_json)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn validate_site_profile(profile_json: String) -> ProfileValidationResult {
    rules::validate_site_profile(&profile_json)
}

#[tauri::command]
pub fn export_site_profile(
    profile_id: String,
    adapter: State<'_, BackendAdapter>,
) -> Result<ExportedSiteProfile, String> {
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    store.export_site_profile(&profile_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn test_live_site_profile(
    app: AppHandle,
    profile_json: String,
) -> Result<ProbeResult, String> {
    rules::parse_site_profile(&profile_json).map_err(|e| e.to_string())?;
    let (url, html) = external_webview::snapshot_html(&app).await?;
    rules::evaluate_html(&profile_json, &url, &html).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_provider_spread_acceptance(
    provider_id: String, platform: String, mode: SpreadMode, accepted: bool,
    adapter: State<'_, BackendAdapter>,
) -> Result<Vec<ProviderSpreadAcceptance>, String> {
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    store.set_provider_spread_acceptance(&provider_id, &platform, mode, accepted)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn test_site_profile(
    profile_json: String,
    url: String,
    html: String,
) -> Result<ProbeResult, String> {
    rules::evaluate_html(&profile_json, &url, &html).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn open_external_reader(
    app: AppHandle,
    provider_id: String,
    url: String,
    header_height_logical: Option<f64>,
) -> Result<serde_json::Value, String> {
    let active_url = external_webview::open(
        &app,
        &provider_id,
        &url,
        header_height_logical.unwrap_or(48.0),
    )
    .await?;
    Ok(serde_json::json!({ "activeUrl": active_url }))
}

#[tauri::command]
pub async fn set_external_reader_visible(
    app: AppHandle,
    visible: bool,
    header_height_logical: Option<f64>,
) -> Result<(), String> {
    external_webview::set_visible(&app, visible, header_height_logical.unwrap_or(48.0)).await
}

#[tauri::command]
pub async fn close_external_reader(app: AppHandle) -> Result<(), String> {
    external_webview::close(&app).await
}

#[tauri::command]
pub async fn probe_external_page(
    app: AppHandle,
    provider_id: String,
    adapter: State<'_, BackendAdapter>,
) -> Result<ProbeResult, String> {
    let profile_json = {
        let store = adapter.store.lock().map_err(|e| e.to_string())?;
        store
            .get_profile(&provider_id)
            .map_err(|e| e.to_string())?
            .map(|p| p.raw_json)
    };
    let script = scripts::build_probe_js(profile_json.as_deref(), &provider_id);
    let raw = external_webview::eval_js_with_result(&app, &script, Duration::from_secs(15)).await?;
    scripts::parse_probe_result(&raw).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn upsert_source_and_position(
    input: UpsertSourceInput,
    dav_binding: Option<stage3::DavBinding>,
    adapter: State<'_, BackendAdapter>,
) -> Result<Vec<WorkSummary>, String> {
    let mut store = adapter.store.lock().map_err(|e| e.to_string())?;
    let binding = dav_binding.as_ref().map(|binding| (binding.account_id.as_str(), binding.href.as_str()));
    store
        .upsert_source_with_dav_binding(input, binding)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn restore_external_position(
    app: AppHandle,
    source_id: String,
    adapter: State<'_, BackendAdapter>,
) -> Result<RestoreOutcome, String> {
    let source = {
        let store = adapter.store.lock().map_err(|e| e.to_string())?;
        store
            .get_source(&source_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("Source '{source_id}' not found"))?
    };

    let target_url = source
        .position
        .as_ref()
        .and_then(|pos| pos.url.clone())
        .filter(|u| !u.trim().is_empty())
        .unwrap_or_else(|| source.url.clone());

    let current_url = external_webview::current_url(&app).await;
    let url_changed = current_url.as_deref() != Some(target_url.as_str());
    if url_changed {
        external_webview::open(&app, &source.provider_id, &target_url, 48.0).await?;
    }

    let Some(position) = source.position else {
        return Ok(RestoreOutcome {
            restored: true,
            method: RestoreMethod::UrlOnly,
            target_url,
            detail: "Opened source URL (no saved position yet).".into(),
            verified_snippet: false,
            kindle_location: None,
        });
    };

    if url_changed {
        let target = url::Url::parse(&target_url).map_err(|error| error.to_string())?;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if external_webview::current_url(&app).await
                .and_then(|url| url::Url::parse(&url).ok()).as_ref() == Some(&target)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        // A committed URL can precede the DOM for the new chapter.
        tokio::time::sleep(Duration::from_millis(350)).await;
    }

    let script = scripts::build_restore_js(&source.provider_id, &position);
    let result = external_webview::eval_js_with_result(&app, &script, Duration::from_secs(12))
        .await.and_then(|raw| scripts::parse_restore_outcome(&raw).map_err(|e| e.to_string()));
    match result {
        Ok(outcome) => Ok(outcome),
        Err(err) => Ok(RestoreOutcome {
            restored: false,
            method: if position.kindle_location.is_some() {
                RestoreMethod::ManualPrompt
            } else {
                RestoreMethod::UrlOnly
            },
            target_url,
            detail: format!("Opened URL; restore could not be verified: {err}"),
            verified_snippet: false,
            kindle_location: position.kindle_location,
        }),
    }
}

#[tauri::command]
pub fn set_work_status(
    work_id: String,
    status: WorkStatus,
    adapter: State<'_, BackendAdapter>,
) -> Result<Vec<WorkSummary>, String> {
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    store
        .set_work_status(&work_id, status)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn detach_source(
    source_id: String,
    adapter: State<'_, BackendAdapter>,
) -> Result<Vec<WorkSummary>, String> {
    let mut store = adapter.store.lock().map_err(|e| e.to_string())?;
    store.detach_source(&source_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_stage1_check(
    platform: String,
    provider_id: String,
    capability: Stage1Capability,
    status: CheckStatus,
    notes: String,
    adapter: State<'_, BackendAdapter>,
) -> Result<Vec<Stage1CheckRecord>, String> {
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    store
        .save_stage1_check(&platform, &provider_id, capability, status, &notes)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pick_local_book_file() -> Result<Option<String>, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let picked = rfd::AsyncFileDialog::new()
            .add_filter("電子書 (EPUB, PDF, TXT)", &["epub", "pdf", "txt"])
            .pick_file()
            .await;
        Ok(picked.map(|handle| handle.path().to_string_lossy().into_owned()))
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Ok(None)
    }
}

#[tauri::command]
pub fn import_local_file_bytes(
    file_name: String,
    bytes: Vec<u8>,
    adapter: State<'_, BackendAdapter>,
) -> Result<LocalInspectionResponse, String> {
    let ext = Path::new(&file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(ext.as_str(), "epub" | "pdf" | "txt") {
        return Err(format!("不支援 .{ext} 格式（僅支援 .epub / .pdf / .txt）"));
    }

    let hash = local::sha256_bytes(&bytes);

    let import_dir = adapter.data_dir.join("imported-books");
    std::fs::create_dir_all(&import_dir).map_err(|e| e.to_string())?;
    let dest_path = import_dir.join(format!("{hash}.{ext}"));
    if !dest_path.exists() {
        let tmp_path = import_dir.join(format!("{hash}.{ext}.part"));
        std::fs::write(&tmp_path, &bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp_path, &dest_path).map_err(|e| e.to_string())?;
    }

    inspect_local_file_inner(&dest_path, &adapter)
}

#[tauri::command]
pub fn inspect_local_file(
    path: String,
    adapter: State<'_, BackendAdapter>,
) -> Result<LocalInspectionResponse, String> {
    let target = Path::new(path.trim());
    if !target.exists() {
        return Err(format!("找不到檔案：{}", target.display()));
    }
    inspect_local_file_inner(target, &adapter)
}

fn inspect_local_file_inner(
    path: &Path,
    adapter: &State<'_, BackendAdapter>,
) -> Result<LocalInspectionResponse, String> {
    let inspection = local::inspect_local_file(path).map_err(stage3::ipc_error)?;
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    let candidates = find_candidates(&inspection, &store).map_err(stage3::ipc_error)?;
    Ok(LocalInspectionResponse { inspection, candidates })
}

fn find_candidates(
    inspection: &reader_core::LocalFileInspection,
    store: &ReaderStore,
) -> Result<Vec<CandidateMatch>, reader_core::CoreError> {
    store
        .find_local_candidates(
            &inspection.provider_id,
            Some(&inspection.file_hash),
            inspection.identity_key.as_deref(),
            inspection.title.as_deref(),
            inspection.author.as_deref(),
            inspection.edition_label.as_deref(),
        )
}

#[tauri::command]
pub fn match_local_candidates(
    provider_id: String,
    file_hash: Option<String>,
    identity_key: Option<String>,
    title: Option<String>,
    author: Option<String>,
    edition_label: Option<String>,
    adapter: State<'_, BackendAdapter>,
) -> Result<Vec<CandidateMatch>, String> {
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    store
        .find_local_candidates(
            &provider_id,
            file_hash.as_deref(),
            identity_key.as_deref(),
            title.as_deref(),
            author.as_deref(),
            edition_label.as_deref(),
        )
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_local_book(
    source_id: String,
    adapter: State<'_, BackendAdapter>,
) -> Result<LocalBookOpenResult, String> {
    let mut store = adapter.store.lock().map_err(|e| e.to_string())?;
    open_local_book_inner(&mut store, &source_id, None)
}

#[tauri::command]
pub async fn relink_local_source_file(
    source_id: String,
    new_path: String,
    confirm_changed: Option<bool>,
    expected_candidate_hash: Option<String>,
    expected_source_revision: Option<String>,
    adapter: State<'_, BackendAdapter>,
) -> Result<LocalBookOpenResult, String> {
    stage3::run(&adapter, move |mut store, _| {
        let confirmation = RecoveryConfirmation {
            confirmed: confirm_changed.unwrap_or(false),
            candidate_hash: expected_candidate_hash.as_deref(),
            source_revision: expected_source_revision.as_deref(),
        };
        relink_local_source(&mut store, &source_id, &new_path, confirmation)
    }).await
}

struct RecoveryConfirmation<'a> {
    confirmed: bool,
    candidate_hash: Option<&'a str>,
    source_revision: Option<&'a str>,
}

struct SourceRecovery {
    source: reader_core::SourceRecord,
    mismatch: bool,
    preview: Option<(String, String)>,
}

fn recover_source(
    store: &mut ReaderStore,
    source_id: &str,
    info: &reader_core::LocalFileInspection,
    binding: Option<(&str, &str)>,
    confirmation: RecoveryConfirmation<'_>,
) -> Result<SourceRecovery, String> {
    loop {
        let source = store.get_source(source_id).map_err(stage3::ipc_error)?
            .ok_or_else(|| stage3::ipc_error(reader_core::CoreError::NotFound("source".into())))?;
        if format_for_source(&source).map_err(stage3::ipc_error)? != info.format {
            return Err(stage3::ipc_error(reader_core::CoreError::UnsupportedFormat {
                path: info.file_name.clone(), detail: format!("Source expects {}", source.provider_id),
            }));
        }

        let mut hashes = source.file_hash.as_deref().into_iter()
            .chain(source.position.as_ref().and_then(|position| position.content_hash.as_deref()))
            .filter(|hash| !hash.trim().is_empty())
            .peekable();
        let mismatch = if hashes.peek().is_some() {
            hashes.any(|hash| !hash.eq_ignore_ascii_case(&info.file_hash))
        } else {
            !source.identity_key.is_empty()
                && info.identity_key.as_deref() != Some(source.identity_key.as_str())
                && source.identity_key != format!("{}:sha256:{}", info.provider_id, &info.file_hash[..24])
        };
        let snapshot = serde_json::to_vec(&source).map_err(|err| err.to_string())?;
        let revision = local::sha256_bytes(&snapshot);
        let needs_preview = if confirmation.confirmed {
            confirmation.candidate_hash != Some(info.file_hash.as_str())
                || confirmation.source_revision != Some(revision.as_str())
        } else {
            mismatch || (binding.is_none() && source.content_missing)
        };
        if needs_preview {
            let reason = if mismatch { "hash-or-identity" } else if confirmation.confirmed {
                "preview-changed"
            } else { "missing-content" };
            return Ok(SourceRecovery { source, mismatch, preview: Some((reason.into(), revision)) });
        }

        // Compare the same source snapshot again under the writer lock.
        if store.update_local_source_with_dav_binding(
            source_id, &info.file_path, &info.file_hash, info.file_size, info.detected_direction,
            binding, Some(&source),
        ).map_err(stage3::ipc_error)?.is_some() {
            return Ok(SourceRecovery { source, mismatch, preview: None });
        }
    }
}

fn relink_local_source(
    store: &mut ReaderStore, source_id: &str, new_path: &str, confirmation: RecoveryConfirmation<'_>,
) -> Result<LocalBookOpenResult, String> {
    let target = Path::new(new_path.trim());
    if !target.is_file() {
        return Err(stage3::ipc_error(reader_core::CoreError::NotFound(target.display().to_string())));
    }
    let actual_fmt = local::detect_format_from_path(target).map_err(stage3::ipc_error)?;
    let existing = store.get_source(source_id).map_err(stage3::ipc_error)?
        .ok_or_else(|| stage3::ipc_error(reader_core::CoreError::NotFound("source".into())))?;
    if format_for_source(&existing).map_err(stage3::ipc_error)? != actual_fmt {
        return Err(stage3::ipc_error(reader_core::CoreError::UnsupportedFormat {
            path: target.display().to_string(), detail: format!("Source expects {}", existing.provider_id),
        }));
    }
    let inspection = local::inspect_local_file(target).map_err(stage3::ipc_error)?;
    let SourceRecovery { source, mismatch, preview } =
        recover_source(store, source_id, &inspection, None, confirmation)?;
    let prev_hash = source.position.as_ref().and_then(|p| p.content_hash.clone())
        .or_else(|| source.file_hash.clone());

    if let Some((reason, revision)) = preview {
        let work = store.get_work(&source.work_id).map_err(stage3::ipc_error)?
            .ok_or_else(|| stage3::ipc_error(reader_core::CoreError::NotFound("work".into())))?;
        return Ok(LocalBookOpenResult {
            source,
            work,
            format: actual_fmt,
            file_missing: true,
            content_changed: mismatch,
            confirmation_required: true,
            mismatch_reason: Some(reason),
            candidate_hash: Some(inspection.file_hash.clone()),
            source_revision: Some(revision),
            previous_hash: prev_hash,
            current_hash: Some(inspection.file_hash),
            epub: None,
            txt: None,
            pdf_page_count: None,
            detected_direction: inspection.detected_direction,
        });
    }
    let mut opened = open_local_book_inner(store, source_id, prev_hash)?;
    opened.content_changed |= mismatch;
    Ok(opened)
}

fn format_for_source(source: &reader_core::SourceRecord) -> Result<LocalFormat, reader_core::CoreError> {
    match source.provider_id.as_str() {
        "local-epub" => Ok(LocalFormat::Epub),
        "local-pdf" => Ok(LocalFormat::Pdf),
        "local-txt" => Ok(LocalFormat::Txt),
        _ => local::detect_format_from_path(Path::new(&source.url)),
    }
}

fn open_local_book_inner(
    store: &mut ReaderStore,
    source_id: &str,
    previous_hash_override: Option<String>,
) -> Result<LocalBookOpenResult, String> {
    let mut source = store
        .get_source(source_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Source '{source_id}' not found"))?;
    let format = format_for_source(&source).map_err(stage3::ipc_error)?;
    let path = Path::new(&source.url);

    if source.content_missing || !path.is_file() {
        let work = store
            .get_work(&source.work_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("Work '{}' not found", source.work_id))?;
        let previous_hash = previous_hash_override
            .or_else(|| source.position.as_ref().and_then(|p| p.content_hash.clone()))
            .or_else(|| source.file_hash.clone());
        return Ok(LocalBookOpenResult {
            detected_direction: source.detected_direction,
            source,
            work,
            format,
            file_missing: true,
            confirmation_required: false,
            mismatch_reason: None,
            candidate_hash: None,
            source_revision: None,
            content_changed: false,
            previous_hash,
            current_hash: None,
            epub: None,
            txt: None,
            pdf_page_count: None,
        });
    }

    let (current_hash, current_size) = local::sha256_file(path).map_err(|e| e.to_string())?;
    let previous_hash = previous_hash_override
        .or_else(|| source.position.as_ref().and_then(|p| p.content_hash.clone()))
        .or_else(|| source.file_hash.clone());
    let content_changed = previous_hash
        .as_deref()
        .is_some_and(|prev| prev != current_hash);

    let mut epub = None;
    let mut txt = None;
    let mut pdf_page_count = None;
    let mut detected_direction = source.detected_direction;

    match format {
        LocalFormat::Epub => {
            let manifest = local::load_epub_manifest(path).map_err(|e| e.to_string())?;
            detected_direction = manifest.detected_direction;
            epub = Some(manifest);
        }
        LocalFormat::Txt => {
            let doc = local::load_txt_document(path).map_err(|e| e.to_string())?;
            txt = Some(doc);
        }
        LocalFormat::Pdf => {
            let insp = local::inspect_pdf(path).map_err(|e| e.to_string())?;
            pdf_page_count = insp.page_count;
            detected_direction = insp.detected_direction;
        }
    }

    if content_changed || source.file_hash.is_none() || detected_direction != source.detected_direction {
        source = store
            .update_local_source_file(
                &source.source_id,
                &source.url,
                &current_hash,
                current_size,
                detected_direction,
            )
            .map_err(|e| e.to_string())?;
    }

    store
        .mark_work_opened(&source.work_id, &source.source_id)
        .map_err(|e| e.to_string())?;
    let work = store
        .get_work(&source.work_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Work '{}' not found", source.work_id))?;

    Ok(LocalBookOpenResult {
        source,
        work,
        format,
        file_missing: false,
        confirmation_required: false,
        mismatch_reason: None,
        candidate_hash: None,
        source_revision: None,
        content_changed,
        previous_hash,
        current_hash: Some(current_hash),
        epub,
        txt,
        pdf_page_count,
        detected_direction,
    })
}

#[tauri::command]
pub fn load_epub_chapter(
    source_id: String,
    spine_index: usize,
    adapter: State<'_, BackendAdapter>,
) -> Result<EpubChapterPayload, String> {
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    let source = store
        .get_source(&source_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Source '{source_id}' not found"))?;
    local::load_epub_chapter(Path::new(&source.url), spine_index).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn read_local_book_bytes(
    source_id: String,
    adapter: State<'_, BackendAdapter>,
) -> Result<tauri::ipc::Response, String> {
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    let source = store
        .get_source(&source_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Source '{source_id}' not found"))?;
    if !source.provider_id.starts_with("local-") {
        return Err("只允許讀取已登記的本機電子書來源".to_string());
    }
    let bytes = std::fs::read(&source.url).map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub fn save_local_position(
    source_id: String,
    position: SourcePosition,
    direction_pref: Option<ReadingDirection>,
    adapter: State<'_, BackendAdapter>,
) -> Result<Vec<WorkSummary>, String> {
    let mut store = adapter.store.lock().map_err(|e| e.to_string())?;
    store
        .save_local_position(&source_id, position, direction_pref)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn external_reader_back(app: AppHandle) -> Result<tauri_plugin_external_webview::BackResult, String> {
    external_webview::back(&app).await
}

#[tauri::command]
pub async fn finish_system_back(
    app: AppHandle,
    request_id: u32,
    handled: bool,
    accepted: Option<bool>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return tauri_plugin_external_webview::notify_back_unhandled(&app, request_id, handled, accepted.unwrap_or_default()).await;
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, request_id, handled, accepted);
        Ok(())
    }
}
