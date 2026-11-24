use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

#[cfg(desktop)]
mod desktop {
    use super::*;
    use std::{collections::HashMap, path::PathBuf, sync::{Arc, Mutex}};
    use tauri::{
        webview::{Webview, WebviewBuilder},
        LogicalPosition, LogicalSize, Wry, WebviewUrl,
    };
    use tokio::sync::oneshot;
    use uuid::Uuid;

    pub struct ExternalWebviewState {
        webview: Mutex<Option<Webview<Wry>>>,
        pending: Arc<Mutex<HashMap<String, oneshot::Sender<String>>>>,
    }

    impl ExternalWebviewState {
        pub fn new() -> Self {
            Self { webview: Mutex::new(None), pending: Arc::new(Mutex::new(HashMap::new())) }
        }
    }

    pub fn data_directory(app: &AppHandle) -> Result<PathBuf, String> {
        let exe = std::env::current_exe().map_err(|error| error.to_string())?;
        let exe_dir = exe.parent().ok_or("Executable has no parent directory")?;
        let (data_dir, _) = if exe_dir.join("portable.marker").exists() {
            (exe_dir.join("data"), true)
        } else {
            (app.path().app_data_dir().map_err(|error| error.to_string())?, false)
        };
        let profile_dir = data_dir.join("webview-profile");
        std::fs::create_dir_all(&profile_dir).map_err(|error| error.to_string())?;
        Ok(profile_dir)
    }

    fn update_bounds(app: &AppHandle, webview: &Webview<Wry>, header_height_logical: f64) -> Result<(), String> {
        let window = app.get_webview_window("main").ok_or("Main window not found")?;
        let factor = window.scale_factor().map_err(|error| error.to_string())?;
        let physical = window.inner_size().map_err(|error| error.to_string())?;
        let width = physical.width as f64 / factor;
        let height = physical.height as f64 / factor;
        webview.set_position(LogicalPosition::new(0.0, header_height_logical)).map_err(|error| error.to_string())?;
        webview.set_size(LogicalSize::new(width, (height - header_height_logical).max(120.0))).map_err(|error| error.to_string())
    }

    pub fn open(app: &AppHandle, url: &str, header_height_logical: f64) -> Result<String, String> {
        let state = app.state::<ExternalWebviewState>();
        let mut current = state.webview.lock().map_err(|error| error.to_string())?;
        if let Some(webview) = current.as_ref() {
            webview.navigate(url.parse().map_err(|error: url::ParseError| error.to_string())?).map_err(|error| error.to_string())?;
            update_bounds(app, webview, header_height_logical)?;
            webview.show().map_err(|error| error.to_string())?;
        } else {
            let pending = state.pending.clone();
            let app_handle = app.clone();
            let webview_builder = WebviewBuilder::new(
                "external-reader",
                WebviewUrl::External(url.parse().map_err(|error: url::ParseError| error.to_string())?),
            )
            .data_directory(data_directory(app)?)
            .on_page_load({
                let app_handle = app.clone();
                move |webview, payload| {
                    let _ = app_handle.emit("external-reader-navigated", serde_json::json!({
                        "url": payload.url().as_str(),
                        "pageTitle": webview.url().ok().and_then(|_| None::<String>)
                    }));
                }
            })
            .on_document_title_changed(move |webview, title| {
                if let Some(rest) = title.strip_prefix("__YEAN_IPC__") {
                    if let Some((request_id, payload)) = rest.split_once(':') {
                        if let Ok(mut waiting) = pending.lock() {
                            if let Some(sender) = waiting.remove(request_id) {
                                let _ = sender.send(payload.to_owned());
                                return;
                            }
                        }
                    }
                }
                let url = webview.url().map(|url| url.to_string()).unwrap_or_default();
                let _ = app_handle.emit("external-reader-navigated", serde_json::json!({
                    "url": url,
                    "pageTitle": title
                }));
            });
            let window = app.get_window("main").ok_or("Main window not found")?;
            let factor = window.scale_factor().map_err(|error| error.to_string())?;
            let physical = window.inner_size().map_err(|error| error.to_string())?;
            let width = physical.width as f64 / factor;
            let height = physical.height as f64 / factor;
            let child = window.add_child(
                webview_builder,
                LogicalPosition::new(0.0, header_height_logical),
                LogicalSize::new(width, (height - header_height_logical).max(120.0)),
            ).map_err(|error| error.to_string())?;
            *current = Some(child);
        }
        Ok(url.to_owned())
    }

    pub fn set_visible(app: &AppHandle, visible: bool, header_height_logical: f64) -> Result<(), String> {
        let state = app.state::<ExternalWebviewState>();
        let guard = state.webview.lock().map_err(|error| error.to_string())?;
        if let Some(webview) = guard.as_ref() {
            if visible {
                update_bounds(app, webview, header_height_logical)?;
                webview.show().map_err(|error| error.to_string())?;
            } else {
                webview.hide().map_err(|error| error.to_string())?;
            }
        }
        Ok(())
    }

    pub fn close(app: &AppHandle) -> Result<(), String> {
        let state = app.state::<ExternalWebviewState>();
        if let Some(webview) = state.webview.lock().map_err(|error| error.to_string())?.take() {
            webview.close().map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub async fn eval_js_with_result(app: &AppHandle, script: &str, timeout: Duration) -> Result<String, String> {
        let state = app.state::<ExternalWebviewState>();
        let webview = state.webview.lock().map_err(|error| error.to_string())?.clone().ok_or("External WebView is not open")?;
        let request_id = Uuid::new_v4().to_string();
        let (sender, receiver) = oneshot::channel();
        state.pending.lock().map_err(|error| error.to_string())?.insert(request_id.clone(), sender);
        let wrapped = format!(
            "(async()=>{{const __id={};const __old=document.title;try{{const __v=await (async()=>{{ {} }})();document.title='__YEAN_IPC__'+__id+':'+JSON.stringify(__v)}}catch(__e){{document.title='__YEAN_IPC__'+__id+':'+JSON.stringify({{error:String(__e)}})}}setTimeout(()=>{{if(document.title.startsWith('__YEAN_IPC__'+__id+':'))document.title=__old}},30)}})()",
            serde_json::to_string(&request_id).map_err(|error| error.to_string())?, script
        );
        webview.eval(&wrapped).map_err(|error| error.to_string())?;
        match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(_)) => Err("External WebView result channel closed".into()),
            Err(_) => {
                state.pending.lock().map_err(|error| error.to_string())?.remove(&request_id);
                Err("Timed out waiting for external WebView result".into())
            }
        }
    }
}

#[cfg(desktop)]
pub use desktop::ExternalWebviewState;

#[cfg(desktop)]
pub fn open(app: &AppHandle, provider_id: &str, url: &str, header_height_logical: f64) -> Result<String, String> {
    let _ = provider_id;
    desktop::open(app, url, header_height_logical)
}

#[cfg(desktop)]
pub fn set_visible(app: &AppHandle, visible: bool, header_height_logical: f64) -> Result<(), String> {
    desktop::set_visible(app, visible, header_height_logical)
}

#[cfg(desktop)]
pub fn close(app: &AppHandle) -> Result<(), String> { desktop::close(app) }

#[cfg(desktop)]
pub async fn eval_js_with_result(app: &AppHandle, script: &str, timeout: Duration) -> Result<String, String> {
    desktop::eval_js_with_result(app, script, timeout).await
}

#[cfg(target_os = "android")]
pub fn open(app: &AppHandle, provider_id: &str, url: &str, header_height_logical: f64) -> Result<String, String> {
    let _ = provider_id;
    app.state::<tauri_plugin_external_webview::AndroidPlugin<tauri::Wry>>()
        .0.run_mobile_plugin("open", serde_json::json!({"url": url, "headerHeightLogical": header_height_logical}))
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "android")]
pub fn set_visible(app: &AppHandle, visible: bool, header_height_logical: f64) -> Result<(), String> {
    app.state::<tauri_plugin_external_webview::AndroidPlugin<tauri::Wry>>()
        .0.run_mobile_plugin("setVisible", serde_json::json!({"visible": visible, "headerHeightLogical": header_height_logical}))
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "android")]
pub fn close(app: &AppHandle) -> Result<(), String> {
    app.state::<tauri_plugin_external_webview::AndroidPlugin<tauri::Wry>>()
        .0.run_mobile_plugin("close", ())
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "android")]
pub async fn eval_js_with_result(app: &AppHandle, script: &str, _timeout: Duration) -> Result<String, String> {
    app.state::<tauri_plugin_external_webview::AndroidPlugin<tauri::Wry>>()
        .0.run_mobile_plugin_async("evalJs", serde_json::json!({"script": script}))
        .await.map_err(|error| error.to_string())
}
