use std::cmp::Ordering;
use std::time::Duration;

use chrono::{DateTime, Utc};
use reqwest::blocking::Client;
use reqwest::header::{ACCEPT, ETAG, IF_NONE_MATCH, USER_AGENT};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::store::now_utc_iso;
use crate::{CoreError, ReaderStore};

pub const GITHUB_OWNER: &str = "phillui-37";
pub const GITHUB_REPO: &str = "ebook-reader";
pub const GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/phillui-37/ebook-reader/releases/latest";
pub const GITHUB_RELEASES_PAGE_URL: &str =
    "https://github.com/phillui-37/ebook-reader/releases";
pub const UPDATE_CHECK_COOLDOWN_SECS: i64 = 24 * 60 * 60;

const SETTING_ETAG: &str = "update_check_etag";
const SETTING_CACHE: &str = "update_check_cache";
const SETTING_CHECKED_AT: &str = "update_check_checked_at";

const MAX_NOTES_CHARS: usize = 4_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateCheckStatus {
    UpdateAvailable,
    UpToDate,
    NoRelease,
    Offline,
    RateLimited,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAssetMatch {
    pub name: String,
    pub download_url: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub status: UpdateCheckStatus,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_name: Option<String>,
    pub release_url: String,
    pub published_at: Option<String>,
    pub notes: Option<String>,
    pub matched_asset: Option<ReleaseAssetMatch>,
    pub checked_at: String,
    pub from_cache: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReleaseAsset {
    pub name: String,
    pub browser_download_url: String,
    #[serde(default)]
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct GitHubReleasePayload {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<ReleaseAsset>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum CachedReleaseState {
    Release { release: GitHubReleasePayload },
    NoRelease,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: Vec<PreId>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreId {
    Numeric(u64),
    Alpha(String),
}

impl Ord for PreId {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::Alpha(_)) => Ordering::Less,
            (Self::Alpha(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::Alpha(a), Self::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreId {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => self.prerelease.cmp(&other.prerelease),
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl SemVer {
    pub fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        let stripped = trimmed
            .strip_prefix('v')
            .or_else(|| trimmed.strip_prefix('V'))
            .unwrap_or(trimmed);
        let without_build = stripped.split('+').next()?;
        let (core, pre) = match without_build.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (without_build, None),
        };
        let mut nums = core.split('.');
        let major = nums.next()?.parse::<u64>().ok()?;
        let minor = nums.next()?.parse::<u64>().ok()?;
        let patch = nums.next()?.parse::<u64>().ok()?;
        if nums.next().is_some() {
            return None;
        }
        let mut prerelease = Vec::new();
        if let Some(pre_str) = pre {
            if pre_str.is_empty() {
                return None;
            }
            for part in pre_str.split('.') {
                if part.is_empty() {
                    return None;
                }
                if part.chars().all(|c| c.is_ascii_digit()) {
                    prerelease.push(PreId::Numeric(part.parse::<u64>().ok()?));
                } else {
                    prerelease.push(PreId::Alpha(part.to_string()));
                }
            }
        }
        Some(Self {
            major,
            minor,
            patch,
            prerelease,
        })
    }

    pub fn normalized_string(&self) -> String {
        if self.prerelease.is_empty() {
            format!("{}.{}.{}", self.major, self.minor, self.patch)
        } else {
            let pre: Vec<String> = self
                .prerelease
                .iter()
                .map(|id| match id {
                    PreId::Numeric(n) => n.to_string(),
                    PreId::Alpha(s) => s.clone(),
                })
                .collect();
            format!("{}.{}.{}-{}", self.major, self.minor, self.patch, pre.join("."))
        }
    }
}

pub fn is_newer_version(current: &str, candidate: &str) -> Option<bool> {
    let cur = SemVer::parse(current)?;
    let next = SemVer::parse(candidate)?;
    Some(next > cur)
}

/// Strictly allow only HTTPS GitHub release / asset URLs for this repository.
pub fn validate_github_release_url(raw: &str) -> Result<String, CoreError> {
    let url = Url::parse(raw.trim()).map_err(|source| CoreError::InvalidUrl {
        url: raw.to_string(),
        source,
    })?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err(CoreError::UpdateCheck(
            "只允許開啟 HTTPS GitHub 發行頁面或下載連結".to_string(),
        ));
    }
    let Some(host) = url.host_str() else {
        return Err(CoreError::UpdateCheck("更新連結缺少主機名稱".to_string()));
    };
    let host_lower = host.to_ascii_lowercase();
    let expected_prefix = format!("/{GITHUB_OWNER}/{GITHUB_REPO}/releases");
    let allowed = if host_lower == "github.com" {
        let path_lower = url.path().to_ascii_lowercase();
        path_lower == expected_prefix || path_lower.starts_with(&format!("{expected_prefix}/"))
    } else {
        matches!(
            host_lower.as_str(),
            "objects.githubusercontent.com"
                | "release-assets.githubusercontent.com"
                | "github-releases.githubusercontent.com"
        )
    };
    if !allowed {
        return Err(CoreError::UpdateCheck(format!(
            "不允許的更新連結來源：{host}"
        )));
    }
    Ok(url.to_string())
}

fn normalize_arch(arch: &str) -> &'static str {
    match arch.trim().to_ascii_lowercase().as_str() {
        "aarch64" | "arm64" => "arm64",
        "x86_64" | "x64" | "amd64" => "x64",
        _ => "other",
    }
}

fn normalize_platform(platform: &str) -> &'static str {
    let lower = platform.trim().to_ascii_lowercase();
    if lower.contains("android") {
        "android"
    } else if lower.contains("win") {
        "windows"
    } else if lower.contains("mac") || lower.contains("darwin") {
        "macos"
    } else if lower.contains("linux") {
        "linux"
    } else {
        "other"
    }
}

fn has_arm64_token(name_lower: &str) -> bool {
    name_lower.contains("arm64") || name_lower.contains("aarch64")
}

fn has_x64_token(name_lower: &str) -> bool {
    name_lower.contains("x64") || name_lower.contains("x86_64") || name_lower.contains("amd64")
}

/// Pick the best release asset matching the running OS, CPU architecture, and portable mode.
pub fn select_platform_asset(
    assets: &[ReleaseAsset],
    platform: &str,
    arch: &str,
    portable: bool,
) -> Option<ReleaseAssetMatch> {
    let valid_assets: Vec<(&ReleaseAsset, String, String)> = assets
        .iter()
        .filter_map(|asset| {
            let safe_url = validate_github_release_url(&asset.browser_download_url).ok()?;
            Some((asset, asset.name.to_ascii_lowercase(), safe_url))
        })
        .collect();

    let os = normalize_platform(platform);
    let cpu = normalize_arch(arch);

    let pick = |predicate: &dyn Fn(&str) -> bool| -> Option<ReleaseAssetMatch> {
        valid_assets
            .iter()
            .find(|(_, lower, _)| predicate(lower))
            .map(|(asset, _, safe_url)| ReleaseAssetMatch {
                name: asset.name.clone(),
                download_url: safe_url.clone(),
                size: asset.size,
            })
    };

    match (os, cpu, portable) {
        ("windows", "x64", true) => pick(&|n| n == "yean-reader-win-x64-portable.zip")
            .or_else(|| pick(&|n| n.ends_with(".zip") && n.contains("portable") && has_x64_token(n))),
        ("windows", "arm64", true) => pick(&|n| n == "yean-reader-win-arm64-portable.zip")
            .or_else(|| pick(&|n| n.ends_with(".zip") && n.contains("portable") && has_arm64_token(n))),
        ("windows", "x64", false) => {
            pick(&|n| n.ends_with(".msi") && has_x64_token(n) && !has_arm64_token(n))
        }
        ("windows", "arm64", false) => pick(&|n| n.ends_with(".msi") && has_arm64_token(n)),
        ("macos", "arm64", _) => pick(&|n| n.ends_with(".dmg") && has_arm64_token(n))
            .or_else(|| pick(&|n| n.ends_with(".dmg") && !has_x64_token(n))),
        ("macos", "x64", _) => pick(&|n| n.ends_with(".dmg") && has_x64_token(n)),
        ("linux", "x64", _) => {
            pick(&|n| n.ends_with(".appimage") && has_x64_token(n) && !has_arm64_token(n))
                .or_else(|| pick(&|n| n.ends_with(".appimage") && !has_arm64_token(n)))
        }
        ("linux", "arm64", _) => pick(&|n| n.ends_with(".appimage") && has_arm64_token(n)),
        ("android", "arm64", _) => pick(&|n| n == "yean-reader-android-arm64-release.apk")
            .or_else(|| pick(&|n| n.ends_with(".apk") && has_arm64_token(n) && n.contains("release")))
            .or_else(|| pick(&|n| n.ends_with(".apk") && has_arm64_token(n))),
        ("android", "x64", _) => pick(&|n| n == "yean-reader-android-x86_64-release.apk")
            .or_else(|| pick(&|n| n.ends_with(".apk") && has_x64_token(n) && n.contains("release")))
            .or_else(|| pick(&|n| n.ends_with(".apk") && has_x64_token(n))),
        _ => None,
    }
}

fn sanitize_notes(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut out: String = trimmed.chars().take(MAX_NOTES_CHARS).collect();
    if trimmed.chars().count() > MAX_NOTES_CHARS {
        out.push_str("\n…");
    }
    Some(out)
}

fn build_result_from_release(
    release: &GitHubReleasePayload,
    current_version: &str,
    platform: &str,
    arch: &str,
    portable: bool,
    checked_at: String,
    from_cache: bool,
) -> UpdateCheckResult {
    if release.draft || release.prerelease {
        return UpdateCheckResult {
            status: UpdateCheckStatus::NoRelease,
            current_version: current_version.to_string(),
            latest_version: None,
            release_name: None,
            release_url: GITHUB_RELEASES_PAGE_URL.to_string(),
            published_at: None,
            notes: None,
            matched_asset: None,
            checked_at,
            from_cache,
        };
    }

    let parsed_latest = SemVer::parse(&release.tag_name);
    let latest_version = parsed_latest
        .as_ref()
        .map(SemVer::normalized_string)
        .unwrap_or_else(|| release.tag_name.trim_start_matches(['v', 'V']).to_string());
    let update_available = is_newer_version(current_version, &release.tag_name).unwrap_or(false);
    let release_url = release
        .html_url
        .as_deref()
        .and_then(|u| validate_github_release_url(u).ok())
        .unwrap_or_else(|| GITHUB_RELEASES_PAGE_URL.to_string());
    let matched_asset = select_platform_asset(&release.assets, platform, arch, portable);

    UpdateCheckResult {
        status: if update_available {
            UpdateCheckStatus::UpdateAvailable
        } else {
            UpdateCheckStatus::UpToDate
        },
        current_version: current_version.to_string(),
        latest_version: Some(latest_version),
        release_name: release
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        release_url,
        published_at: release.published_at.clone(),
        notes: sanitize_notes(release.body.as_deref()),
        matched_asset,
        checked_at,
        from_cache,
    }
}

fn load_cached_state(store: &ReaderStore) -> Option<CachedReleaseState> {
    let raw = store.get_app_setting(SETTING_CACHE).ok().flatten()?;
    serde_json::from_str(&raw).ok()
}

fn save_cached_state(
    store: &ReaderStore,
    state: &CachedReleaseState,
    etag: Option<&str>,
    checked_at: &str,
) -> Result<(), CoreError> {
    let json = serde_json::to_string(state)?;
    store.set_app_setting(SETTING_CACHE, &json)?;
    store.set_app_setting(SETTING_CHECKED_AT, checked_at)?;
    if let Some(tag) = etag {
        store.set_app_setting(SETTING_ETAG, tag)?;
    }
    Ok(())
}

fn is_within_cooldown(checked_at: &str, now: DateTime<Utc>) -> bool {
    let Ok(parsed) = DateTime::parse_from_rfc3339(checked_at) else {
        return false;
    };
    let elapsed = now.signed_duration_since(parsed.with_timezone(&Utc)).num_seconds();
    (0..UPDATE_CHECK_COOLDOWN_SECS).contains(&elapsed)
}

fn evaluate_cached(
    cached: &CachedReleaseState,
    current_version: &str,
    platform: &str,
    arch: &str,
    portable: bool,
    checked_at: String,
) -> UpdateCheckResult {
    match cached {
        CachedReleaseState::Release { release } => build_result_from_release(
            release,
            current_version,
            platform,
            arch,
            portable,
            checked_at,
            true,
        ),
        CachedReleaseState::NoRelease => UpdateCheckResult {
            status: UpdateCheckStatus::NoRelease,
            current_version: current_version.to_string(),
            latest_version: None,
            release_name: None,
            release_url: GITHUB_RELEASES_PAGE_URL.to_string(),
            published_at: None,
            notes: None,
            matched_asset: None,
            checked_at,
            from_cache: true,
        },
    }
}

pub fn check_for_update(
    store: &ReaderStore,
    current_version: &str,
    platform: &str,
    arch: &str,
    portable: bool,
    force: bool,
) -> Result<UpdateCheckResult, CoreError> {
    check_for_update_with_endpoint(
        store,
        GITHUB_LATEST_RELEASE_URL,
        current_version,
        platform,
        arch,
        portable,
        force,
        Utc::now(),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn check_for_update_with_endpoint(
    store: &ReaderStore,
    endpoint_url: &str,
    current_version: &str,
    platform: &str,
    arch: &str,
    portable: bool,
    force: bool,
    now: DateTime<Utc>,
) -> Result<UpdateCheckResult, CoreError> {
    let now_iso = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

    if store.sync_offline()? {
        return Ok(UpdateCheckResult {
            status: UpdateCheckStatus::Offline,
            current_version: current_version.to_string(),
            latest_version: None,
            release_name: None,
            release_url: GITHUB_RELEASES_PAGE_URL.to_string(),
            published_at: None,
            notes: None,
            matched_asset: None,
            checked_at: now_iso,
            from_cache: false,
        });
    }

    let cached_state = load_cached_state(store);
    let last_checked = store.get_app_setting(SETTING_CHECKED_AT).ok().flatten();

    if !force {
        if let (Some(ref checked_at), Some(ref cached)) = (&last_checked, &cached_state) {
            if is_within_cooldown(checked_at, now) {
                return Ok(evaluate_cached(
                    cached,
                    current_version,
                    platform,
                    arch,
                    portable,
                    checked_at.clone(),
                ));
            }
        }
    }

    let client = Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|e| CoreError::UpdateCheck(format!("建立 HTTP 用戶端失敗：{e}")))?;

    let cached_etag = store.get_app_setting(SETTING_ETAG).ok().flatten();
    let use_etag = cached_etag.as_deref().filter(|_| cached_state.is_some());

    let send = |etag: Option<&str>| {
        let mut req = client
            .get(endpoint_url)
            .header(USER_AGENT, format!("yean-reader/{current_version}"))
            .header(ACCEPT, "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28");
        if let Some(tag) = etag {
            req = req.header(IF_NONE_MATCH, tag);
        }
        req.send()
            .map_err(|e| CoreError::UpdateCheck(format!("無法連線至 GitHub Releases：{e}")))
    };

    let mut resp = send(use_etag)?;
    if resp.status() == StatusCode::NOT_MODIFIED {
        if let Some(cached) = cached_state {
            let _ = store.set_app_setting(SETTING_CHECKED_AT, &now_iso);
            return Ok(evaluate_cached(
                &cached,
                current_version,
                platform,
                arch,
                portable,
                now_iso,
            ));
        }
        // Cache unexpectedly missing; retry once unconditionally.
        resp = send(None)?;
    }

    let status = resp.status();
    if status == StatusCode::NOT_FOUND {
        let _ = save_cached_state(store, &CachedReleaseState::NoRelease, None, &now_iso);
        return Ok(UpdateCheckResult {
            status: UpdateCheckStatus::NoRelease,
            current_version: current_version.to_string(),
            latest_version: None,
            release_name: None,
            release_url: GITHUB_RELEASES_PAGE_URL.to_string(),
            published_at: None,
            notes: None,
            matched_asset: None,
            checked_at: now_iso,
            from_cache: false,
        });
    }

    let rate_limited = status == StatusCode::TOO_MANY_REQUESTS
        || (status == StatusCode::FORBIDDEN
            && resp
                .headers()
                .get("x-ratelimit-remaining")
                .and_then(|v| v.to_str().ok())
                == Some("0"));
    if rate_limited {
        let fallback = cached_state.as_ref().map(|c| {
            evaluate_cached(c, current_version, platform, arch, portable, now_iso.clone())
        });
        return Ok(UpdateCheckResult {
            status: UpdateCheckStatus::RateLimited,
            current_version: current_version.to_string(),
            latest_version: fallback.as_ref().and_then(|f| f.latest_version.clone()),
            release_name: fallback.as_ref().and_then(|f| f.release_name.clone()),
            release_url: fallback
                .as_ref()
                .map(|f| f.release_url.clone())
                .unwrap_or_else(|| GITHUB_RELEASES_PAGE_URL.to_string()),
            published_at: fallback.as_ref().and_then(|f| f.published_at.clone()),
            notes: fallback.as_ref().and_then(|f| f.notes.clone()),
            matched_asset: fallback.as_ref().and_then(|f| f.matched_asset.clone()),
            checked_at: now_iso,
            from_cache: fallback.is_some(),
        });
    }

    if !status.is_success() {
        return Err(CoreError::UpdateCheck(format!(
            "GitHub Releases 回應異常（HTTP {}）",
            status.as_u16()
        )));
    }

    let next_etag = resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body_text = resp
        .text()
        .map_err(|e| CoreError::UpdateCheck(format!("讀取 GitHub Releases 回應失敗：{e}")))?;
    let payload: GitHubReleasePayload = serde_json::from_str(&body_text)
        .map_err(|e| CoreError::UpdateCheck(format!("解析 GitHub Release JSON 失敗：{e}")))?;

    let checked_at = if now_iso.is_empty() { now_utc_iso() } else { now_iso };
    let _ = save_cached_state(
        store,
        &CachedReleaseState::Release {
            release: payload.clone(),
        },
        next_etag.as_deref(),
        &checked_at,
    );

    Ok(build_result_from_release(
        &payload,
        current_version,
        platform,
        arch,
        portable,
        checked_at,
        false,
    ))
}
