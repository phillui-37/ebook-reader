use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::thread;

use chrono::{Duration, TimeZone, Utc};
use reader_core::update::{
    check_for_update_with_endpoint, is_newer_version, select_platform_asset,
    validate_github_release_url, ReleaseAsset, SemVer, UpdateCheckStatus,
    GITHUB_RELEASES_PAGE_URL,
};
use reader_core::ReaderStore;

fn sample_assets() -> Vec<ReleaseAsset> {
    let base = "https://github.com/phillui-37/ebook-reader/releases/download/v0.2.0";
    vec![
        ReleaseAsset {
            name: "Yean Reader_0.2.0_x64_en-US.msi".into(),
            browser_download_url: format!("{base}/Yean.Reader_0.2.0_x64_en-US.msi"),
            size: 12_000_000,
        },
        ReleaseAsset {
            name: "yean-reader-win-x64-portable.zip".into(),
            browser_download_url: format!("{base}/yean-reader-win-x64-portable.zip"),
            size: 11_000_000,
        },
        ReleaseAsset {
            name: "Yean Reader_0.2.0_arm64_en-US.msi".into(),
            browser_download_url: format!("{base}/Yean.Reader_0.2.0_arm64_en-US.msi"),
            size: 11_500_000,
        },
        ReleaseAsset {
            name: "yean-reader-win-arm64-portable.zip".into(),
            browser_download_url: format!("{base}/yean-reader-win-arm64-portable.zip"),
            size: 10_500_000,
        },
        ReleaseAsset {
            name: "Yean Reader_0.2.0_aarch64.dmg".into(),
            browser_download_url: format!("{base}/Yean.Reader_0.2.0_aarch64.dmg"),
            size: 14_000_000,
        },
        ReleaseAsset {
            name: "yean-reader_0.2.0_amd64.AppImage".into(),
            browser_download_url: format!("{base}/yean-reader_0.2.0_amd64.AppImage"),
            size: 15_000_000,
        },
        ReleaseAsset {
            name: "yean-reader-android-arm64-release.apk".into(),
            browser_download_url: format!("{base}/yean-reader-android-arm64-release.apk"),
            size: 18_000_000,
        },
        ReleaseAsset {
            name: "yean-reader-android-x86_64-release.apk".into(),
            browser_download_url: format!("{base}/yean-reader-android-x86_64-release.apk"),
            size: 19_000_000,
        },
    ]
}

fn spawn_mock_server(
    responses: Vec<(u16, Vec<(&'static str, &'static str)>, String)>,
) -> (String, Arc<AtomicUsize>, Arc<Mutex<Vec<String>>>, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let seen_requests = Arc::new(Mutex::new(Vec::new()));
    let hits_clone = hits.clone();
    let seen_clone = seen_requests.clone();
    let handle = thread::spawn(move || {
        for (status, headers, body) in responses {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            seen_clone.lock().unwrap().push(req);
            hits_clone.fetch_add(1, Ordering::SeqCst);

            let reason = match status {
                200 => "OK",
                304 => "Not Modified",
                403 => "Forbidden",
                404 => "Not Found",
                _ => "Error",
            };
            let mut head = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
                body.len()
            );
            for (k, v) in headers {
                head.push_str(&format!("{k}: {v}\r\n"));
            }
            head.push_str("\r\n");
            let _ = stream.write_all(head.as_bytes());
            if !body.is_empty() {
                let _ = stream.write_all(body.as_bytes());
            }
            let _ = stream.flush();
        }
    });
    (format!("http://{addr}/releases/latest"), hits, seen_requests, handle)
}

#[test]
fn semver_comparison_handles_v_prefix_prerelease_and_build_metadata() {
    assert_eq!(SemVer::parse("v0.2.0").unwrap().normalized_string(), "0.2.0");
    assert_eq!(is_newer_version("0.1.0", "v0.2.0"), Some(true));
    assert_eq!(is_newer_version("0.2.0", "v0.2.0"), Some(false));
    assert_eq!(is_newer_version("0.2.0", "v0.1.9"), Some(false));
    assert_eq!(is_newer_version("0.2.0-rc.1", "v0.2.0"), Some(true));
    assert_eq!(is_newer_version("0.2.0", "v0.2.0-rc.1"), Some(false));
    assert_eq!(is_newer_version("0.2.0-beta.2", "v0.2.0-beta.10"), Some(true));
    assert_eq!(is_newer_version("0.2.0+build1", "v0.2.0+build2"), Some(false));
    assert_eq!(is_newer_version("0.1.0", "not-a-semver"), None);
}

#[test]
fn asset_matching_covers_all_release_targets_and_rejects_untrusted_urls() {
    let mut assets = sample_assets();
    assets.insert(
        0,
        ReleaseAsset {
            name: "yean-reader-win-x64-portable.zip".into(),
            browser_download_url: "https://evil.example.com/yean-reader-win-x64-portable.zip".into(),
            size: 123,
        },
    );

    assert_eq!(
        select_platform_asset(&assets, "windows", "x86_64", true).unwrap().name,
        "yean-reader-win-x64-portable.zip"
    );
    assert!(select_platform_asset(&assets, "windows", "x86_64", true)
        .unwrap()
        .download_url
        .starts_with("https://github.com/phillui-37/ebook-reader/releases/"));
    assert_eq!(
        select_platform_asset(&assets, "windows", "x86_64", false).unwrap().name,
        "Yean Reader_0.2.0_x64_en-US.msi"
    );
    assert_eq!(
        select_platform_asset(&assets, "windows", "aarch64", true).unwrap().name,
        "yean-reader-win-arm64-portable.zip"
    );
    assert_eq!(
        select_platform_asset(&assets, "windows", "aarch64", false).unwrap().name,
        "Yean Reader_0.2.0_arm64_en-US.msi"
    );
    assert_eq!(
        select_platform_asset(&assets, "macos", "aarch64", false).unwrap().name,
        "Yean Reader_0.2.0_aarch64.dmg"
    );
    assert_eq!(
        select_platform_asset(&assets, "linux", "x86_64", false).unwrap().name,
        "yean-reader_0.2.0_amd64.AppImage"
    );
    assert_eq!(
        select_platform_asset(&assets, "android", "aarch64", false).unwrap().name,
        "yean-reader-android-arm64-release.apk"
    );
    assert_eq!(
        select_platform_asset(&assets, "android", "x86_64", false).unwrap().name,
        "yean-reader-android-x86_64-release.apk"
    );
}

#[test]
fn github_release_url_validation_rejects_non_https_and_foreign_hosts() {
    assert!(validate_github_release_url("https://github.com/phillui-37/ebook-reader/releases/tag/v0.2.0").is_ok());
    assert!(validate_github_release_url("https://objects.githubusercontent.com/some/asset.apk").is_ok());
    assert!(validate_github_release_url("http://github.com/phillui-37/ebook-reader/releases").is_err());
    assert!(validate_github_release_url("https://github.com/other/repo/releases").is_err());
    assert!(validate_github_release_url("javascript:alert(1)").is_err());
}

#[test]
fn update_check_caches_etag_respects_cooldown_and_handles_304_404_rate_limit_and_offline() {
    let dir = tempfile::tempdir().unwrap();
    let store = ReaderStore::open(&dir.path().join("reader.db"), None).unwrap();

    let release_json = serde_json::json!({
        "tag_name": "v0.2.0",
        "name": "Yean Reader v0.2.0",
        "html_url": "https://github.com/phillui-37/ebook-reader/releases/tag/v0.2.0",
        "published_at": "2026-12-07T00:00:00Z",
        "body": "## What's New\n- Faster EPUB turns",
        "draft": false,
        "prerelease": false,
        "assets": sample_assets(),
    })
    .to_string();

    let (url, hits, seen, server) = spawn_mock_server(vec![
        (200, vec![("ETag", "\"rel-v020\""), ("Content-Type", "application/json")], release_json),
        (304, vec![("ETag", "\"rel-v020\"")], String::new()),
        (403, vec![("x-ratelimit-remaining", "0")], r#"{"message":"API rate limit exceeded"}"#.into()),
    ]);

    let t0 = Utc.with_ymd_and_hms(2026, 12, 7, 1, 0, 0).unwrap();
    // 1. Initial check -> 200 OK, UpdateAvailable for Android arm64
    let first = check_for_update_with_endpoint(&store, &url, "0.1.0", "android", "aarch64", false, true, t0).unwrap();
    assert_eq!(first.status, UpdateCheckStatus::UpdateAvailable);
    assert_eq!(first.latest_version.as_deref(), Some("0.2.0"));
    assert_eq!(first.matched_asset.as_ref().unwrap().name, "yean-reader-android-arm64-release.apk");
    assert!(!first.from_cache);
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    // 2. Passive check within 24h cooldown -> zero network calls, served from cache
    let t1 = t0 + Duration::hours(2);
    let passive = check_for_update_with_endpoint(&store, &url, "0.1.0", "android", "aarch64", false, false, t1).unwrap();
    assert_eq!(passive.status, UpdateCheckStatus::UpdateAvailable);
    assert!(passive.from_cache);
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    // 3. Manual check sends If-None-Match -> 304 Not Modified, re-evaluates against running version 0.2.0 -> UpToDate
    let t2 = t0 + Duration::hours(3);
    let second = check_for_update_with_endpoint(&store, &url, "0.2.0", "android", "aarch64", false, true, t2).unwrap();
    assert_eq!(second.status, UpdateCheckStatus::UpToDate);
    assert!(second.from_cache);
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    assert!(seen.lock().unwrap()[1].to_ascii_lowercase().contains("if-none-match: \"rel-v020\""));

    // 4. Rate-limited response returns RateLimited gracefully with cached release link
    let t3 = t0 + Duration::hours(4);
    let limited = check_for_update_with_endpoint(&store, &url, "0.1.0", "android", "aarch64", false, true, t3).unwrap();
    assert_eq!(limited.status, UpdateCheckStatus::RateLimited);
    assert_eq!(limited.latest_version.as_deref(), Some("0.2.0"));
    assert!(limited.from_cache);

    server.join().unwrap();

    // 5. 404 Not Found -> NoRelease (graceful before first release exists)
    let (url_404, _, _, server_404) = spawn_mock_server(vec![(404, vec![], r#"{"message":"Not Found"}"#.into())]);
    let no_rel = check_for_update_with_endpoint(&store, &url_404, "0.1.0", "windows", "x86_64", true, true, t3).unwrap();
    assert_eq!(no_rel.status, UpdateCheckStatus::NoRelease);
    assert_eq!(no_rel.release_url, GITHUB_RELEASES_PAGE_URL);
    server_404.join().unwrap();

    // 6. Offline mode skips network completely
    store.set_sync_offline(true).unwrap();
    let offline = check_for_update_with_endpoint(&store, "http://127.0.0.1:1/unreachable", "0.1.0", "windows", "x86_64", false, true, t3).unwrap();
    assert_eq!(offline.status, UpdateCheckStatus::Offline);
}
