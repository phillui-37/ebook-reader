mod backend_adapter;
mod external_webview;
mod models;

use backend_adapter::BackendAdapter;
use std::path::PathBuf;
use tauri::{Manager, WebviewWindowBuilder};

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_external_webview::init())
        .setup(|app| {
            let config = app.config().app.windows.get(0).unwrap();
            WebviewWindowBuilder::from_config(app, config)?.build()?;

            let executable = std::env::current_exe()?;
            let executable_dir = executable.parent().ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::NotFound, "Executable has no parent directory")
            })?;
            let portable = executable_dir.join("portable.marker").exists();
            let data_dir: PathBuf = if portable {
                executable_dir.join("data")
            } else {
                app.path().app_data_dir()?
            };
            std::fs::create_dir_all(&data_dir)?;
            let adapter = BackendAdapter::new(data_dir.to_string_lossy().into_owned());
            {
                let mut state = adapter.state.lock().map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;
                state.portable = portable;
            }
            app.manage(adapter);
            #[cfg(desktop)]
            app.manage(external_webview::ExternalWebviewState::new());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            backend_adapter::get_bootstrap_state,
            backend_adapter::save_site_profile,
            backend_adapter::test_site_profile,
            backend_adapter::open_external_reader,
            backend_adapter::set_external_reader_visible,
            backend_adapter::close_external_reader,
            backend_adapter::probe_external_page,
            backend_adapter::upsert_source_and_position,
            backend_adapter::restore_external_position,
            backend_adapter::set_work_status,
            backend_adapter::detach_source,
            backend_adapter::save_stage1_check
        ])
        .run(tauri::generate_context!())
        .expect("error while running Yean Reader");
}
