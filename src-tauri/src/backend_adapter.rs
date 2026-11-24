use crate::{external_webview, models::*};
use chrono::Utc;
use std::time::Duration;
use std::sync::Mutex;
use tauri::{AppHandle, State};
use uuid::Uuid;

pub struct BackendAdapter {
    pub state: Mutex<BootstrapState>,
}

impl BackendAdapter {
    pub fn new(data_dir: String) -> Self {
        Self {
            state: Mutex::new(BootstrapState {
                platform: std::env::consts::OS.into(),
                arch: std::env::consts::ARCH.into(),
                portable: false,
                data_dir,
                works: Vec::new(),
                profiles: Vec::new(),
                stage1_checks: Vec::new(),
            }),
        }
    }
}

// Coordinator will wire reader_core into this adapter at merge time.
#[tauri::command]
pub fn get_bootstrap_state(adapter: State<'_, BackendAdapter>) -> Result<BootstrapState, String> {
    adapter.state.lock().map(|state| state.clone()).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn save_site_profile(profile_json: String, adapter: State<'_, BackendAdapter>) -> Result<SiteProfileSummary, String> {
    let value: serde_json::Value = serde_json::from_str(&profile_json).map_err(|error| error.to_string())?;
    let profile = SiteProfileSummary {
        id: value.get("id").and_then(|v| v.as_str()).unwrap_or("custom-web").to_owned(),
        name: value.get("name").and_then(|v| v.as_str()).unwrap_or("Custom site").to_owned(),
        hosts: value.get("hosts").and_then(|v| v.as_array()).map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()).unwrap_or_default(),
        raw_json: profile_json,
    };
    let mut state = adapter.state.lock().map_err(|error| error.to_string())?;
    state.profiles.retain(|item| item.id != profile.id);
    state.profiles.push(profile.clone());
    Ok(profile)
}

#[tauri::command]
pub fn test_site_profile(profile_json: String, url: String, html: String) -> Result<ProbeResult, String> {
    let profile: serde_json::Value = serde_json::from_str(&profile_json).map_err(|error| error.to_string())?;
    let page_title = html.split("<title>").nth(1).and_then(|s| s.split("</title>").next()).unwrap_or("").trim().to_owned();
    let now = Utc::now().to_rfc3339();
    Ok(ProbeResult {
        url: url.clone(), page_title, matched_page_id: None, restricted_message: None,
        identity_key: None, work_id_from_site: None, title: None, author: None,
        position: SourcePosition {
            chapter_id: None, chapter_title: None, url: Some(url), paragraph_index: None,
            char_offset: None, first_line_snippet: None, kindle_location: None,
            precision: PositionPrecision::ChapterOnly,
            direction: if profile.get("direction").and_then(|v| v.as_str()) == Some("horizontal-tb") { ReadingDirection::HorizontalTb } else { ReadingDirection::VerticalRl },
            spread_mode: SpreadMode::Unknown, updated_at: now,
        },
    })
}

#[tauri::command]
pub async fn open_external_reader(app: AppHandle, provider_id: String, url: String, header_height_logical: Option<f64>) -> Result<serde_json::Value, String> {
    let active_url = external_webview::open(&app, &provider_id, &url, header_height_logical.unwrap_or(48.0))?;
    Ok(serde_json::json!({ "activeUrl": active_url }))
}

#[tauri::command]
pub async fn set_external_reader_visible(app: AppHandle, visible: bool, header_height_logical: Option<f64>) -> Result<(), String> {
    external_webview::set_visible(&app, visible, header_height_logical.unwrap_or(48.0))
}

#[tauri::command]
pub async fn close_external_reader(app: AppHandle) -> Result<(), String> { external_webview::close(&app) }

#[tauri::command]
pub async fn probe_external_page(app: AppHandle, provider_id: String) -> Result<ProbeResult, String> {
    let _ = provider_id;
    let script = "return ({url:location.href,pageTitle:document.title,position:{chapterId:null,chapterTitle:null,url:location.href,paragraphIndex:null,charOffset:null,firstLineSnippet:(document.body.innerText||'').split('\\n').map(x=>x.trim()).find(Boolean)||null,kindleLocation:null,precision:'chapter-only',direction:getComputedStyle(document.documentElement).writingMode==='horizontal-tb'?'horizontal-tb':'vertical-rl',spreadMode:'unknown',updatedAt:new Date().toISOString()},identityKey:null,workIdFromSite:null,title:document.title,author:null,matchedPageId:null,restrictedMessage:null});";
    let value: serde_json::Value = serde_json::from_str(&external_webview::eval_js_with_result(&app, &script, Duration::from_secs(15)).await?).map_err(|error| error.to_string())?;
    serde_json::from_value(value).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn upsert_source_and_position(input: UpsertSourceInput, adapter: State<'_, BackendAdapter>) -> Result<Vec<WorkSummary>, String> {
    let now = Utc::now().to_rfc3339();
    let mut state = adapter.state.lock().map_err(|error| error.to_string())?;
    let work_id = input.target_work_id.clone().unwrap_or_else(|| Uuid::new_v4().to_string());
    let source_id = input.source_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let edition_id = Uuid::new_v4().to_string();
    let source = SourceRecord {
        source_id: source_id.clone(), edition_id: edition_id.clone(), work_id: work_id.clone(),
        provider_id: input.provider_id, identity_key: input.identity_key, title: input.title.clone(),
        author: input.author.clone(), url: input.url, language: input.language,
        direction_pref: input.direction_pref.unwrap_or(ReadingDirection::VerticalRl),
        position: input.position,
    };
    if let Some(existing) = state.works.iter_mut().find(|work| work.work_id == work_id) {
        existing.status = WorkStatus::Reading;
        existing.last_read_source_id = Some(source_id);
        existing.last_read_at = Some(now);
        if let Some(edition) = existing.editions.first_mut() { edition.sources.push(source); }
        else { existing.editions.push(EditionSummary { edition_id, work_id, label: "Default".into(), sources: vec![source] }); }
    } else {
        state.works.push(WorkSummary {
            work_id: work_id.clone(), title: input.title, author: input.author, status: WorkStatus::Reading,
            editions: vec![EditionSummary { edition_id, work_id, label: "Default".into(), sources: vec![source] }],
            last_read_source_id: Some(source_id), last_read_at: Some(now),
        });
    }
    Ok(state.works.clone())
}

#[tauri::command]
pub async fn restore_external_position(app: AppHandle, source_id: String, adapter: State<'_, BackendAdapter>) -> Result<RestoreOutcome, String> {
    let source = {
        let state = adapter.state.lock().map_err(|error| error.to_string())?;
        state.works.iter().flat_map(|work| &work.editions).flat_map(|edition| &edition.sources).find(|source| source.source_id == source_id).cloned().ok_or("Source not found")?
    };
    let target_url = source.position.as_ref().and_then(|position| position.url.clone()).unwrap_or_else(|| source.url.clone());
    let method = if source.position.as_ref().and_then(|position| position.first_line_snippet.as_ref()).is_some() {
        RestoreMethod::FirstLineDom
    } else if source.position.as_ref().and_then(|position| position.kindle_location.as_ref()).is_some() {
        RestoreMethod::ManualPrompt
    } else { RestoreMethod::UrlOnly };
    external_webview::open(&app, &source.provider_id, &target_url, 48.0)?;
    if let Some(position) = &source.position {
        let serialized = serde_json::to_string(position).map_err(|error| error.to_string())?;
        let script = format!(
            "const p={serialized};if(p.firstLineSnippet){{const els=[...document.querySelectorAll('p,div,span')];const el=els.find(e=>e.innerText&&e.innerText.includes(p.firstLineSnippet));if(el){{el.scrollIntoView();return {{restored:true,method:'first-line-dom'}}}}}}return {{restored:false,method:p.kindleLocation?'manual-prompt':'url-only'}};"
        );
        let _ = external_webview::eval_js_with_result(&app, &script, Duration::from_secs(15)).await?;
    }
    Ok(RestoreOutcome { restored: source.position.is_some(), method, target_url, detail: "Fallback adapter opened the saved source URL".into() })
}

#[tauri::command]
pub fn set_work_status(work_id: String, status: WorkStatus, adapter: State<'_, BackendAdapter>) -> Result<Vec<WorkSummary>, String> {
    let mut state = adapter.state.lock().map_err(|error| error.to_string())?;
    let work = state.works.iter_mut().find(|work| work.work_id == work_id).ok_or("Work not found")?;
    work.status = status;
    Ok(state.works.clone())
}

#[tauri::command]
pub fn detach_source(source_id: String, adapter: State<'_, BackendAdapter>) -> Result<Vec<WorkSummary>, String> {
    let mut state = adapter.state.lock().map_err(|error| error.to_string())?;
    for work in &mut state.works {
        for edition in &mut work.editions { edition.sources.retain(|source| source.source_id != source_id); }
        work.editions.retain(|edition| !edition.sources.is_empty());
    }
    state.works.retain(|work| !work.editions.is_empty());
    Ok(state.works.clone())
}

#[tauri::command]
pub fn save_stage1_check(platform: String, provider_id: String, capability: Stage1Capability, status: CheckStatus, notes: String, adapter: State<'_, BackendAdapter>) -> Result<Vec<Stage1CheckRecord>, String> {
    let mut state = adapter.state.lock().map_err(|error| error.to_string())?;
    state.stage1_checks.push(Stage1CheckRecord {
        platform, provider_id, capability, status, notes, observed_at: Utc::now().to_rfc3339(),
    });
    Ok(state.stage1_checks.clone())
}
