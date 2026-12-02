fn main() {
    tauri_plugin::Builder::new(&["open", "set_visible", "close", "eval_js", "go_back", "notify_back_unhandled", "register_listener", "remove_listener"])
        .android_path("android")
        .build();
}
