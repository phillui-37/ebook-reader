fn main() {
    tauri_plugin::Builder::new(&["open", "set_visible", "close", "eval_js"])
        .android_path("android")
        .build();
}
