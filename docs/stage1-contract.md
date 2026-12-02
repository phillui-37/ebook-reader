# Stage 1 Shared Contract — 頁岸閱讀器 (Tauri 2 WebView Spike)

This file defines the authoritative module boundaries, file ownership, and IPC contract for Stage 1 (`1 · 最先驗證 WebView` in `reader-plan.md`).

## 1. Slice Ownership (Parallel Workspaces)

1. **`core-rules-db`** owns:
   - `src-tauri/crates/reader-core/**` (standalone Rust library crate, zero Tauri GUI dependency, testable with `cargo test --manifest-path src-tauri/crates/reader-core/Cargo.toml`)
   - `site-profiles/**` (keeps `bilinovel.json` and `kindle-jp.json`, adds test fixtures if needed under `src-tauri/crates/reader-core/tests/`)
2. **`shell-webview`** owns:
   - `src-tauri/Cargo.toml`, `src-tauri/build.rs`, `src-tauri/tauri.conf.json`, `src-tauri/capabilities/**`, `src-tauri/icons/**`
   - `src-tauri/src/**`
   - `src-tauri/plugins/external-webview/**` (Tauri 2 plugin for Android native `android.webkit.WebView` child surface + Desktop `wry` unstable multi-webview bridge)
   - `scripts/package-win-portable.ps1` (packages Windows release `.exe` + `portable.marker` + `site-profiles/` into `artifacts/yean-reader-win-x64-portable.zip`)
3. **`frontend-ui`** owns:
   - `package.json`, `tsconfig.json`, `vite.config.ts`, `index.html`
   - `src/**`
   - `public/**` (including offline bundled `Noto Sans` & `Noto Serif` font files under `public/fonts/`)

Do not modify files outside your assigned slice. Coordinator integrates `reader-core` into `src-tauri` during Phase C.

---

## 2. Shared Data Types (JSON CamelCase over Tauri IPC)

```ts
export type WorkStatus = "unread" | "reading" | "read";
export type ReadingDirection = "auto" | "vertical-rl" | "horizontal-tb";
export type SpreadMode = "paired" | "single" | "unknown";
export type CheckStatus = "untested" | "pass" | "partial" | "fail";

export type Stage1Capability =
  | "login"
  | "session_persist"
  | "open_book"
  | "extract_metadata"
  | "read_position"
  | "restore_position";

export interface SourcePosition {
  chapterId?: string | null;
  chapterTitle?: string | null;
  url?: string | null;
  paragraphIndex?: number | null;
  charOffset?: number | null;
  firstLineSnippet?: string | null;
  kindleLocation?: string | null;
  precision: "first-line" | "kindle-location" | "chapter-only" | "manual-location";
  direction: ReadingDirection;
  spreadMode: SpreadMode;
  updatedAt: string; // ISO-8601 UTC
}

export interface SourceRecord {
  sourceId: string;
  editionId: string;
  workId: string;
  providerId: string; // e.g. "bilinovel" | "kindle-jp" | "custom-web"
  identityKey: string; // e.g. "site:bilinovel:9" | "kindle-jp:B00..."
  title: string;
  author: string;
  url: string;
  language?: string | null;
  directionPref: ReadingDirection; // defaults to "vertical-rl" when unspecified
  position?: SourcePosition | null;
}

export interface EditionSummary {
  editionId: string;
  workId: string;
  label: string; // e.g. "原版" or translator/language
  sources: SourceRecord[];
}

export interface WorkSummary {
  workId: string;
  title: string;
  author: string;
  status: WorkStatus;
  editions: EditionSummary[];
  lastReadSourceId?: string | null;
  lastReadAt?: string | null;
}

export interface SiteProfileSummary {
  id: string;
  name: string;
  hosts: string[];
  rawJson: string;
}

export interface Stage1CheckRecord {
  platform: string; // "windows" | "macos" | "linux" | "android"
  providerId: string; // "bilinovel" | "kindle-jp"
  capability: Stage1Capability;
  status: CheckStatus;
  notes: string;
  observedAt: string;
}

export interface BootstrapState {
  platform: string;
  arch: string;
  portable: boolean;
  dataDir: string;
  works: WorkSummary[];
  profiles: SiteProfileSummary[];
  stage1Checks: Stage1CheckRecord[];
}

export interface ProbeResult {
  url: string;
  pageTitle: string;
  matchedPageId?: string | null; // e.g. "detail" | "catalog" | "chapter"
  restrictedMessage?: string | null;
  identityKey?: string | null;
  workIdFromSite?: string | null;
  title?: string | null;
  author?: string | null;
  position: SourcePosition;
}

export interface UpsertSourceInput {
  sourceId?: string | null;
  targetWorkId?: string | null;
  relation?: "separate" | "same-edition" | "translation";
  providerId: string;
  identityKey: string;
  title: string;
  author: string;
  url: string;
  language?: string | null;
  directionPref?: ReadingDirection;
  position?: SourcePosition | null;
}

export interface RestoreOutcome {
  restored: boolean;
  method: "first-line-dom" | "kindle-goto" | "url-only" | "manual-prompt";
  targetUrl: string;
  detail: string;
}
```

---

## 3. Tauri Commands & Events

### Commands (`invoke(cmd, args)`)
1. `get_bootstrap_state() -> BootstrapState`
2. `save_site_profile({ profileJson: string }) -> SiteProfileSummary`
3. `test_site_profile({ profileJson: string, url: string, html: string }) -> ProbeResult`
4. `open_external_reader({ providerId: string, url: string, headerHeightLogical: number }) -> { activeUrl: string }`
   - Opens or navigates the isolated external child WebView positioned below `headerHeightLogical` (default `48`), filling the rest of the window, using persistent cookie/profile storage under `<dataDir>/webview-profile`.
5. `set_external_reader_visible({ visible: boolean, headerHeightLogical?: number }) -> void`
   - Must hide/detach-bounds of the native child WebView when `visible == false` so HTML overlays (`閱讀工具`) in the main UI are never occluded by native WebView surfaces on Windows/macOS/Linux/Android.
6. `close_external_reader() -> void`
7. `probe_external_page({ providerId: string }) -> ProbeResult`
   - Evaluates the extraction + first-line/Kindle-Location probe script inside the external WebView and returns `ProbeResult`.
8. `upsert_source_and_position({ input: UpsertSourceInput }) -> WorkSummary[]`
   - Persists Work / Edition / Source + `SourcePosition`; when opening/importing an `unread` work, sets status `unread -> reading`.
9. `restore_external_position({ sourceId: string }) -> RestoreOutcome`
   - Navigates external WebView to saved URL if needed and executes position-restore JS (paragraph/char-offset scroll for Bilinovel; Kindle Location jump attempt or `manual-prompt` with saved `kindleLocation` if Kindle DOM blocks automated jump).
10. `set_work_status({ workId: string, status: WorkStatus }) -> WorkSummary[]`
11. `detach_source({ sourceId: string }) -> WorkSummary[]`
12. `save_stage1_check({ platform: string, providerId: string, capability: Stage1Capability, status: CheckStatus, notes: string }) -> Stage1CheckRecord[]`

### Host → Frontend Event
- Event name: `"external-reader-navigated"`
- Payload: `{ url: string; pageTitle?: string | null }`

---

## 4. `reader-core` Crate Public Surface (`src-tauri/crates/reader-core`)

`reader-core` exposes `serde` (`Serialize`, `Deserialize` with `#[serde(rename_all = "camelCase")]`) structs matching Section 2 above, plus:
- `resolve_data_dir(exe_path: &Path, fallback_app_data: &Path) -> (PathBuf, bool)` (returns `(<exe_dir>/data, true)` if `<exe_dir>/portable.marker` exists, else `(fallback_app_data, false)`).
- `ReaderStore::open(db_path: &Path, profiles_dir: Option<&Path>) -> Result<Self, CoreError>` with SQLite migrations and methods backing `get_bootstrap_state`, `save_site_profile`, `upsert_source_and_position`, `set_work_status`, `detach_source`, `save_stage1_check`, `get_source`.
- `rules::evaluate_html(profile_json: &str, page_url: &str, html: &str) -> Result<ProbeResult, CoreError>` implementing `bilinovel.json` and `kindle-jp.json` schema (`url` regex named captures, `css` selectors via `scraper`, transforms `trim`, `split`, `replace`, `resolveUrl`, `template`, and `conditions` status check).
- `scripts::build_probe_js(profile_json: Option<&str>, provider_id: &str) -> String` (in-page JS returning JSON for current URL, HTML/selectors, Kindle Cloud Reader ASIN/Location/spread detection, and first visible body-text line anchor supporting both `horizontal-tb` topmost line and `vertical-rl` rightmost column).
- `scripts::build_restore_js(provider_id: &str, position: &SourcePosition) -> String` (in-page JS restoring paragraph/charOffset scroll or attempting Kindle Location navigation).

## Related contracts

- [Stage 3 WebDAV cache and progress sync](sync-contract.md)
- [Target MVP platform acceptance and lifecycle checklist](platform-acceptance.md)
