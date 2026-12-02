# 頁岸閱讀器 (Yean Reader)

跨平台電子書與網站閱讀器（Tauri 2 + Rust + Solid 2.0 / TypeScript / CSS + SQLite），採用非 Material 侘寂（Wabi-sabi）書刊排印與離線內嵌 Noto Sans / Noto Serif 字型。

目前進度：**Stage 4（Bilinovel、Kindle JP 與可更新網站規則）**。完整規格、路線圖與驗收條件見 [reader-plan.md](reader-plan.md)，Stage 1 模組與 IPC 契約見 [docs/stage1-contract.md](docs/stage1-contract.md)。

## WebDAV 書庫與進度同步

- 在「WebDAV 書庫」儲存 Nextcloud 或自訂 WebDAV 帳戶，測試連線後便可瀏覽並快取 EPUB、PDF、TXT。Nextcloud 可使用包含安裝子路徑的伺服器網址。同步檔預設為 `/.yean-reader/progress-v1.json`，相對於 DAV 集合根目錄。請先在伺服器建立父目錄 `.yean-reader`。
- 在「同步」選擇 WebDAV 帳戶或本機共享資料夾，再按「立即同步」。本機資料夾預設為資料目錄下的 `sync-test-dir`。離線模式會暫停同步及遠端存取，已快取的書檔仍可從書架閱讀。
- 直接閱讀時，若書庫標示快取已過期，會先嘗試更新。若只能使用離線快取，書庫會保留過期標記，開啟時也會顯示提示。
- 各裝置各自儲存帳密、書檔與本機檔案路徑。遇到「尚無本機內容」時，可選擇本機書檔或從 WebDAV 快取來續讀。書檔與原有來源不符時，須確認後才會更新連結。若書檔或來源在確認前有變更，畫面會要求再次確認。進度衝突保留基準、本機、遠端三個值，由讀者選擇要採用的位置。

## Bilinovel、Kindle JP 與網站規則

- 在「開啟／加入書籍與來源」貼上或匯入規則 JSON，按「驗證規則」，再用樣本網址及 HTML 試跑。從外部閱讀器按「網站規則」，可用「現開頁面試跑」測試草稿，並返回同一頁。
- 驗證通過後按「套用更新」。每次更新都保存前一版，匯出保留目前規則的原始 JSON。
- 閱讀工具會顯示目前頁面的提取狀態和觀測版面。登入受限、缺欄位、未匹配及沒有閱讀錨點時，保留已存進度。版面接受記錄依提供方、平台及單頁／雙頁模式保存。
- Bilinovel 會核對捲動後實際可見的首行。若文字有變或頁面無法捲到已存位置，會顯示已回到章節。Kindle Location 只由可見的閱讀進度指示器驗證。Kindle Cloud Reader 無法驗證跳轉時，可在站內跳到已存 Location，再開閱讀工具確認。跨裝置進度可帶上章節或 Kindle ASIN 及閱讀位置。登入各自在裝置的 WebView 完成。

## 快速啟動

### 前置需求
- Rust `1.90+`（`cargo` / `rustc`）
- Node.js `22+` 與 `npm`
- Windows：WebView2 Runtime（Windows 11 內建）
- Linux：WebKitGTK 4.1（`webkit2gtk-4.1`）
- macOS：Apple Silicon macOS（`WKWebView` 內建）
- Android：Android SDK + NDK + Emulator（如 `ReaderPixelFold_API35`）

### 開發與單元測試

```bash
# 安裝前端依賴並執行 Solid 2.0 lint、型別檢查、前後端測試與離線建置
npm install
npm run ci:check

# 單獨執行 Solid 2.0 嚴格 lint（禁止所有 Solid 1.9 語法／API）
npm run lint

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
