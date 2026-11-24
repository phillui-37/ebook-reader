use tauri::{plugin::TauriPlugin, Runtime};

#[cfg(desktop)]
mod desktop {
    use tauri::{
        plugin::{Builder, TauriPlugin},
        Runtime,
    };

    #[tauri::command]
    async fn open(url: String, header_height_logical: Option<f64>) -> Result<String, String> {
        let _ = header_height_logical;
        Ok(url)
    }

    #[tauri::command]
    async fn set_visible(visible: bool, header_height_logical: Option<f64>) -> Result<(), String> {
        let _ = (visible, header_height_logical);
        Ok(())
    }

    #[tauri::command]
    async fn close() -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    async fn eval_js(script: String) -> Result<String, String> {
        let _ = script;
        Err("Desktop WebView is managed by the application shell".into())
    }

    pub fn init<R: Runtime>() -> TauriPlugin<R> {
        Builder::new("external-webview")
            .invoke_handler(tauri::generate_handler![open, set_visible, close, eval_js])
            .build()
    }
}

#[cfg(target_os = "android")]
pub struct AndroidPlugin<R: Runtime>(pub tauri::plugin::PluginHandle<R>);

#[cfg(target_os = "android")]
mod android {
    use super::*;
    use serde::Deserialize;
    use tauri::{AppHandle, Manager};

    #[derive(Deserialize)]
    struct ValueResp {
        value: Option<String>,
    }

    #[tauri::command]
    async fn open<R: Runtime>(
        app: AppHandle<R>,
        url: String,
        header_height_logical: Option<f64>,
    ) -> Result<String, String> {
        let resp: ValueResp = app
            .state::<AndroidPlugin<R>>()
            .0
            .run_mobile_plugin_async(
                "open",
                serde_json::json!({
                    "url": url,
                    "headerHeightLogical": header_height_logical.unwrap_or(48.0)
                }),
            )
            .await
            .map_err(|error| error.to_string())?;
        Ok(resp.value.unwrap_or(url))
    }

    #[tauri::command]
    async fn set_visible<R: Runtime>(
        app: AppHandle<R>,
        visible: bool,
        header_height_logical: Option<f64>,
    ) -> Result<(), String> {
        let _: serde_json::Value = app
            .state::<AndroidPlugin<R>>()
            .0
            .run_mobile_plugin_async(
                "setVisible",
                serde_json::json!({
                    "visible": visible,
                    "headerHeightLogical": header_height_logical.unwrap_or(48.0)
                }),
            )
            .await
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    #[tauri::command]
    async fn close<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
        let _: serde_json::Value = app
            .state::<AndroidPlugin<R>>()
            .0
            .run_mobile_plugin_async("close", ())
            .await
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    #[tauri::command]
    async fn eval_js<R: Runtime>(app: AppHandle<R>, script: String) -> Result<String, String> {
        let resp: ValueResp = app
            .state::<AndroidPlugin<R>>()
            .0
            .run_mobile_plugin_async("evalJs", serde_json::json!({ "script": script }))
            .await
            .map_err(|error| error.to_string())?;
        Ok(resp.value.unwrap_or_else(|| "null".into()))
    }

    pub fn init<R: Runtime>() -> TauriPlugin<R> {
        tauri::plugin::Builder::new("external-webview")
            .invoke_handler(tauri::generate_handler![open, set_visible, close, eval_js])
            .setup(|app, api| {
                let handle = api.register_android_plugin(
                    "xyz.kgy.yeanreader.externalwebview",
                    "ExternalWebViewPlugin",
                )?;
                app.manage(AndroidPlugin(handle));
                Ok(())
            })
            .build()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    #[cfg(desktop)]
    {
        desktop::init()
    }
    #[cfg(target_os = "android")]
    {
        android::init()
    }
    #[cfg(not(any(desktop, target_os = "android")))]
    {
        tauri::plugin::Builder::new("external-webview").build()
    }
}
