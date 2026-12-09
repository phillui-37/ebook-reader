# Shuyu（須臾）

跨平台電子書與網站閱讀器（Tauri 2 + Rust + Solid 2.0 / TypeScript / CSS + SQLite），採用非 Material 侘寂（Wabi-sabi）書刊排印與離線內嵌 Noto Sans / Noto Serif 字型。

目前進度為 **Target MVP（Stage 1 至 Stage 5）**，已實作並通過本機自動檢查。真機與線上服務的手動驗收見 [平台驗收清單](docs/platform-acceptance.md)。另見 [reader-plan.md](reader-plan.md)、[Stage 1 契約](docs/stage1-contract.md) 及 [同步契約](docs/sync-contract.md)。

## WebDAV 書庫與進度同步

- 在「WebDAV 書庫」儲存 Nextcloud 或自訂 WebDAV 帳戶，測試連線後便可瀏覽並快取 EPUB、PDF、TXT。Nextcloud 可使用包含安裝子路徑的伺服器網址。同步檔預設為 `/.shuyu/progress-v1.json`，相對於 DAV 集合根目錄。請先在伺服器建立父目錄 `.shuyu`。
- 在「同步」選擇 WebDAV 帳戶或本機共享資料夾，再按「立即同步」。本機資料夾預設為資料目錄下的 `sync-test-dir`。離線模式會暫停同步及遠端存取，已快取的書檔仍可從書架閱讀。
- 直接閱讀時，若書庫標示快取已過期，會先嘗試更新。若只能使用離線快取，書庫會保留過期標記，開啟時也會顯示提示。
- 各裝置各自儲存帳密、書檔與本機檔案路徑。遇到「尚無本機內容」時，可選擇本機書檔或從 WebDAV 快取來續讀。書檔與原有來源不符時，須確認後才會更新連結。若書檔或來源在確認前有變更，畫面會要求再次確認。進度衝突保留基準、本機、遠端三個值，由讀者選擇要採用的位置。

## Bilinovel、Kindle JP 與網站規則

- 在「開啟／加入書籍與來源」貼上或匯入規則 JSON，按「驗證規則」，再用樣本網址及 HTML 試跑。從外部閱讀器按「網站規則」，可用「現開頁面試跑」測試草稿，並返回同一頁。
- 驗證通過後按「套用更新」。每次更新都保存前一版，匯出保留目前規則的原始 JSON。
- 閱讀工具會顯示目前頁面的提取狀態和觀測版面。登入受限、缺欄位、未匹配及沒有閱讀錨點時，保留已存進度。在 dev-stage build 下，驗收矩陣、快速驗收標記與版面接受記錄會編譯啟用，並可透過 WebDAV／共享資料夾同步至獨立子目錄 `dev-checks/manual-checks-v1.json`（不影響 `progress-v1.json`）；正式 release build 預設會透過 compile-time flag（`SHUYU_DEV_CHECKS=0`）完全移除相關頁面與指令。
- Bilinovel 會核對捲動後實際可見的首行。若文字有變或頁面無法捲到已存位置，會顯示已回到章節。Kindle Location 只由可見的閱讀進度指示器驗證。Kindle Cloud Reader 無法驗證跳轉時，可在站內跳到已存 Location，再開閱讀工具確認。跨裝置進度可帶上章節或 Kindle ASIN 及閱讀位置。登入各自在裝置的 WebView 完成。

## 快速啟動

### 前置需求
- Rust `1.90+`（`cargo` / `rustc`）
- Node.js `26` 與 `npm`
- Windows：Visual Studio Build Tools（C++ / MSVC 工具鏈；交叉編譯 ARM64 另需安裝 ARM64 C++ 元件）、WebView2 Runtime（Windows 11 內建）、PowerShell 7（`pwsh`）與系統內建 `tar.exe`（打包 MSI 時 Tauri 會自動下載 WiX Tools）
- Linux：WebKitGTK 4.1（`webkit2gtk-4.1`）
- macOS：Apple Silicon macOS（`WKWebView` 內建）
- Android：Android SDK + NDK + Emulator（如 `ReaderPixelFold_API35`）

### 開發與單元測試

```bash
# 安裝前端依賴並執行 Solid 2.0 lint、型別檢查、前後端測試與離線建置
npm ci
cargo fetch --locked --manifest-path src-tauri/Cargo.toml
cargo fetch --locked --manifest-path src-tauri/crates/reader-core/Cargo.toml
npm run ci:check

# 單獨執行 Solid 2.0 嚴格 lint（禁止所有 Solid 1.9 語法／API）
npm run lint

# 建置桌面執行檔（須先執行 npm run build 產出 dist/；完整 Windows 安裝檔與可攜版請用 npm run build:win:x64）
npm run build
cargo build --release --manifest-path src-tauri/Cargo.toml
cargo check --manifest-path src-tauri/Cargo.toml --all-targets --offline
# POSIX (bash/zsh)
SHUYU_DEV_CHECKS=0 cargo check --manifest-path src-tauri/Cargo.toml --all-targets --offline
```

```powershell
# Windows (PowerShell 7) 檢查關閉 dev-stage 驗收分頁的 Tauri host 編譯
$env:SHUYU_DEV_CHECKS = "0"; try { cargo check --manifest-path src-tauri/Cargo.toml --all-targets --offline } finally { Remove-Item Env:SHUYU_DEV_CHECKS -ErrorAction SilentlyContinue }
```

### Platform packages

Run each desktop build on its packaging OS. Install the relevant Rust target with `rustup target add <target>` first.

```powershell
# Windows one-step build (builds Release MSI + portable ZIP, verifies dev-checks gate, copies outputs to artifacts/)
npm run build:win:x64
npm run build:win:arm64

# Windows variants (portable only, dev-stage build, custom Cargo target dir, or PowerShell 7 wrapper)
npm run build:win:x64 -- --bundle portable
npm run build:win:x64 -- --dev-checks
npm run build:win -- --arch arm64 --target-dir "path/to/target"
pwsh -NoLogo -NoProfile -File scripts/build-win.ps1 -Arch x64 -Bundle all
```

```bash
# Windows two-step commands (used by CI or custom Tauri/portable workflows)
npm run tauri -- build --target x86_64-pc-windows-msvc --bundles msi
npm run package:win-portable:x64
npm run tauri -- build --target aarch64-pc-windows-msvc --bundles msi
npm run package:win-portable:arm64
# Optional Cargo target root or PowerShell portable entry point
npm run package:win-portable -- --arch arm64 --target-dir "path/to/target"
# pwsh -NoLogo -NoProfile -File scripts/package-win-portable.ps1 -Arch x64

# Linux x64 AppImage
npm run tauri -- build --target x86_64-unknown-linux-gnu --bundles appimage

# macOS Apple Silicon DMG (drag the .app into Applications)
npm run tauri -- build --target aarch64-apple-darwin --bundles dmg

# Android debug APKs (x86_64 emulator and arm64 device)
npm run package:android-apk:x86_64
npm run package:android-apk:arm64
npm run package:android-apk:x86_64 -- --mode release
npm run package:android-apk:arm64 -- --mode release
```

Desktop installers are under `src-tauri/target/<target>/release/bundle/`. Windows `build:win` also copies MSI installers to `artifacts/Shuyu_<version>_<arch>_en-US.msi`, and portable ZIPs (`artifacts/shuyu-win-<arch>-portable.zip`) and APKs are written under `artifacts/`. The default Windows build/portable command targets x64 (`SHUYU_DEV_CHECKS=0` by default in `build:win`) and the default Android command builds an x86_64 debug APK. Both `scripts/build-win.ps1` and `scripts/package-win-portable.ps1` forward PowerShell parameters to their `.mjs` entry points.

Set `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD` together to sign a release APK. Debug builds ignore release signing variables. Local release builds without signing variables yield unsigned APKs. On `v*` tags (and manual `workflow_dispatch`), `.github/workflows/release.yml` builds desktop packages (`windows-x64`, `windows-arm64`, `linux-x64`, `macos-arm64`) with `SHUYU_DEV_CHECKS=0` by default (or `enable_dev_checks=true` on `workflow_dispatch`) and publishes `SHA256SUMS-desktop.txt` alongside the GitHub release; signed Android release APKs are built and uploaded separately by the self-hosted release pipeline.
