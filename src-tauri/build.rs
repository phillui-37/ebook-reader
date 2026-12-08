fn main() {
    println!("cargo::rustc-check-cfg=cfg(dev_checks)");
    println!("cargo:rerun-if-env-changed=SHUYU_DEV_CHECKS");
    println!("cargo:rerun-if-env-changed=PROFILE");
    println!("cargo:rerun-if-env-changed=CARGO_FEATURE_DEV_CHECKS");

    let enabled = match std::env::var("SHUYU_DEV_CHECKS")
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("1") | Some("true") => true,
        Some("0") | Some("false") => false,
        _ => {
            std::env::var_os("CARGO_FEATURE_DEV_CHECKS").is_some()
                || std::env::var("PROFILE").as_deref() == Ok("debug")
        }
    };
    if enabled {
        println!("cargo::rustc-cfg=dev_checks");
    }

    tauri_build::build()
}
