# 頁岸閱讀器 (Yean Reader)

跨平台電子書與網站閱讀器（Tauri 2 + Rust + TypeScript/CSS + SQLite），採用非 Material 侘寂（Wabi-sabi）書刊排印與離線內嵌 Noto Sans / Noto Serif 字型。

目前進度：**Stage 1（外部站點與 Kindle JP WebView 可行性驗證殼）**。完整規格、路線圖與驗收條件見 [reader-plan.md](reader-plan.md)，Stage 1 模組與 IPC 契約見 [docs/stage1-contract.md](docs/stage1-contract.md)。

## 快速啟動（Stage 1）

### 前置需求
- Rust `1.90+`（`cargo` / `rustc`）
- Node.js `22+` 與 `npm`
- Windows：WebView2 Runtime（Windows 11 內建）
- Linux：WebKitGTK 4.1（`webkit2gtk-4.1`）
- macOS：Apple Silicon macOS（`WKWebView` 內建）
- Android：Android SDK + NDK + Emulator（如 `ReaderPixelFold_API35`）

### 開發與單元測試

```bash
# 安裝前端依賴並建置離線字型與介面資源
npm install
npm run build

# 執行核心規則引擎與 SQLite 儲存單元測試
cargo test --manifest-path src-tauri/crates/reader-core/Cargo.toml

# 建置桌面執行檔（Release）
cargo build --release --manifest-path src-tauri/Cargo.toml
```

### 產出目標封裝格式
- **Windows x64 / ARM64**：
  - Portable 免安裝版（`.zip`，含 `portable.marker`，資料與登入狀態保存於程式旁 `./data/`）：
    ```bash
    node scripts/package-win-portable.mjs
    ```
  - 安裝包（`.msi`）：透過 Tauri bundler 產出。
- **macOS Apple Silicon**：`.dmg`（掛載磁碟映像後將 `.app` 拖入 `Applications`）。
- **Linux x64**：`.AppImage`。
- **Android**：`.apk`。
