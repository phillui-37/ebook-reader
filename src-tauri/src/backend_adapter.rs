use crate::external_webview;
use reader_core::{
    local, rules, scripts, BootstrapState, CandidateMatch, CheckStatus, EpubChapterPayload,
    LocalBookOpenResult, LocalFormat, LocalInspectionResponse, ProbeResult, ReaderStore,
    ReaderSettings, ReadingDirection, RestoreMethod, RestoreOutcome, SiteProfileSummary, SourcePosition,
    Stage1Capability, Stage1CheckRecord, UpsertSourceInput, WorkStatus, WorkSummary,
};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, State};

pub struct BackendAdapter {
    pub store: Mutex<ReaderStore>,
    pub data_dir: PathBuf,
    pub portable: bool,
}

impl BackendAdapter {
    pub fn new(store: ReaderStore, data_dir: PathBuf, portable: bool) -> Self {
        Self {
            store: Mutex::new(store),
            data_dir,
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
    scripts::parse_probe_result(&raw).map_err(|e| format!("{e} (raw: {raw})"))
}

#[tauri::command]
pub fn upsert_source_and_position(
    input: UpsertSourceInput,
    adapter: State<'_, BackendAdapter>,
) -> Result<Vec<WorkSummary>, String> {
    let mut store = adapter.store.lock().map_err(|e| e.to_string())?;
    store
        .upsert_source_and_position(input)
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
    external_webview::open(&app, &source.provider_id, &target_url, 48.0).await?;

    let Some(position) = source.position else {
        return Ok(RestoreOutcome {
            restored: true,
            method: RestoreMethod::UrlOnly,
            target_url,
            detail: "Opened source URL (no saved position yet).".into(),
        });
    };

    if url_changed {
        tokio::time::sleep(Duration::from_millis(900)).await;
    }

    let script = scripts::build_restore_js(&source.provider_id, &position);
    match external_webview::eval_js_with_result(&app, &script, Duration::from_secs(12)).await {
        Ok(raw) => scripts::parse_restore_outcome(&raw).map_err(|e| format!("{e} (raw: {raw})")),
        Err(err) => Ok(RestoreOutcome {
            restored: false,
            method: if position.kindle_location.is_some() {
                RestoreMethod::ManualPrompt
            } else {
                RestoreMethod::UrlOnly
            },
            target_url,
            detail: format!("Opened URL; script restore timed out or was blocked: {err}"),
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
    let inspection = local::inspect_local_file(path).map_err(|e| e.to_string())?;
    let store = adapter.store.lock().map_err(|e| e.to_string())?;
    let candidates = store
        .find_local_candidates(
            &inspection.provider_id,
            Some(&inspection.file_hash),
            inspection.identity_key.as_deref(),
            inspection.title.as_deref(),
            inspection.author.as_deref(),
            inspection.edition_label.as_deref(),
        )
        .map_err(|e| e.to_string())?;
    Ok(LocalInspectionResponse {
        inspection,
        candidates,
    })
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
pub fn relink_local_source_file(
    source_id: String,
    new_path: String,
    adapter: State<'_, BackendAdapter>,
) -> Result<LocalBookOpenResult, String> {
    let target = Path::new(new_path.trim());
    if !target.exists() {
        return Err(format!("找不到檔案：{}", target.display()));
    }
    let mut store = adapter.store.lock().map_err(|e| e.to_string())?;
    let existing = store
        .get_source(&source_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Source '{source_id}' not found"))?;
    let expected_fmt = format_for_source(&existing)?;
    let actual_fmt = local::detect_format_from_path(target).map_err(|e| e.to_string())?;
    if expected_fmt != actual_fmt {
        return Err(format!(
            "檔案格式不相符：原來源為 {}，所選檔案為 {}",
            existing.provider_id,
            actual_fmt.provider_id()
        ));
    }

    let prev_hash = existing
        .position
        .as_ref()
        .and_then(|p| p.content_hash.clone())
        .or_else(|| existing.file_hash.clone());

    let inspection = local::inspect_local_file(target).map_err(|e| e.to_string())?;
    store
        .update_local_source_file(
            &source_id,
            &inspection.file_path,
            &inspection.file_hash,
            inspection.file_size,
            inspection.detected_direction,
        )
        .map_err(|e| e.to_string())?;

    open_local_book_inner(&mut store, &source_id, prev_hash)
}

fn format_for_source(source: &reader_core::SourceRecord) -> Result<LocalFormat, String> {
    match source.provider_id.as_str() {
        "local-epub" => Ok(LocalFormat::Epub),
        "local-pdf" => Ok(LocalFormat::Pdf),
        "local-txt" => Ok(LocalFormat::Txt),
        _ => local::detect_format_from_path(Path::new(&source.url)).map_err(|e| e.to_string()),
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
    let format = format_for_source(&source)?;
    let path = Path::new(&source.url);

    if !path.exists() {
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
