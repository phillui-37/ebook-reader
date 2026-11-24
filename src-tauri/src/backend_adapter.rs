use crate::external_webview;
use reader_core::{
    rules, scripts, BootstrapState, CheckStatus, ProbeResult, ReaderStore, RestoreMethod,
    RestoreOutcome, SiteProfileSummary, Stage1Capability, Stage1CheckRecord, UpsertSourceInput,
    WorkStatus, WorkSummary,
};
use std::path::PathBuf;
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
