# Shuyu（須臾）· 決策與驗收計劃

本輪交付 `reader-demo.html`。直接以瀏覽器開啟，無需安裝。所有書名、內文、下載、登入與遠端記錄均為樣本。使用者表示 v2 demo 可以。v3 按最新要求更新續讀定位及作品狀態。可用「重設樣本」重新開始。

## v3 續讀與狀態

正式版各平台安裝包須內嵌 Noto Sans 及 Noto Serif 字型檔。介面及閱讀工具預設用 Noto Sans，應用程式排印的章名及正文預設用 Noto Serif。驗收時在未安裝兩款字型的裝置離線首次開書，核對繁體中文及日文樣本的實際渲染字型。

使用者已認可目前主題，方向定為侘寂（wabi-sabi）。v4 閱讀畫面預設專注正文：保留章名、明體正文及簡單翻頁操作。書名、來源、進度、版面選擇及返回書架收進「閱讀工具」。驗收時在同一行展開及收起工具，再確認首行 anchor。工具採覆層，手機單頁及闊屏對頁均可操作。

- **文字與翻頁方向。** EPUB 與 PDF 優先讀取檔案內方向指示（如 EPUB `page-progression-direction`／CSS `writing-mode`、PDF `/ViewerPreferences` `/Direction`）；若檔案未標示或格式無此欄位（如 TXT），預設採用 `vertical-rl`（直排、由右至左翻頁），並容許使用者手動切換及記住選擇。
- 每個來源各保存自己的定位。續讀以閱讀順序最先可見正文行（橫排為最上行，同高取最左；`vertical-rl` 直排為最右可見直行）的起點為準；頁眉、章名及頁腳不計入。重排前保留原行首的內容位置，寬度或高度改變後由該字起重新斷行。
- 試用《沿岸夜車》：在正文內向下捲到半章，記低第一行開頭。切換手機、摺機及平板，回書架再續讀，應見到相同開頭。真實可重排文件須以章節及文字 anchor 驗收；PDF、網站、Kindle 分別驗證是否能取得並恢復對應位置。
- 每部作品共用 `unread / reading / read`，包括同版不同來源及不同翻譯。試將《島的另一面》的網站、EPUB 及 Kindle 譯本連在一起，各自停在不同位置；在書架更改作品狀態，檢查三個位置仍各自獨立。同步的讀寫單位分別是作品狀態及來源位置。
- 原型預設首次成功開啟內容後 `unread → reading`；讀畢由使用者標記 `read`，重開仍是 `read`。書架可手動改回任何狀態。合組時取已有的最高狀態，拆分繼承當時的狀態，兩者均可手動修正。這些轉換是本輪試用預設。

## v2 設計方向與驗收

使用者要求跨平台閱讀器採用非 Material 主題，在闊屏像實體書般顯示左右對頁。書架以細線區分作品；正文採明體／襯線字、紙色與墨色，赤褐色標出操作。工具文字使用內嵌的 Noto Sans。日夜模式跟隨系統。此方案只調整應用程式可控制的介面。

| 研究依據 | 採用的部分與判斷 |
|---|---|
| [Microsoft Fluent 2 · Typography](https://fluent2.microsoft.design/typography) | 以清楚的字級層次區分導覽、書名及狀態。適合資料操作，正文另定適合中文的行距 |
| [IBM Carbon · Type sets](https://carbondesignsystem.com/elements/typography/type-sets/) | 書架借用 productive 與 expressive 排印分工的思路，讓密集的來源資料與章名各有層次 |
| [Readium CSS · Injection and pagination](https://readium.org/css/docs/CSS03-injection_and_pagination.html) | 參考雙欄分頁的頁寬及對稱頁邊。原型用固定樣本頁試翻頁與定位，正式 EPUB 須用實際重排後的出版位置驗收 |

- **對頁。** 開《沿岸夜車》並切換手機／摺機／平板。在閱讀區寬度達 600 CSS px 時顯示相鄰兩頁，一次翻一組；這個門檻屬試用值。手機每次翻一頁。首行續讀規則見 v3。正式版用內容 anchor 處理字級／方向改變，以真機側摺、末尾單頁及各出版物翻頁方向作驗收。
- **作品、版本、來源。** 書架上的《島的另一面》已有網站來源。加入「本機 EPUB · 島的另一面」，選「同一版本，另加來源」；再加入「Kindle JP · 島的另一面（日譯）」，選「同一作品，另一譯本／版本」。應顯示一部作品、兩個版本、三個來源，各可打開。點「獨立成書」再重新分類，進度須完整保留。不同譯者即使譯成同一語言，亦可分成不同版本。
- **識別。** 來源 metadata 命中原記錄時重用該來源；跨來源時優先看有命名空間的作品／版本 ID，再用原題、作者、語言、譯者、出版社等資料提出候選。弱匹配讓使用者選擇獨立、同版或另一譯本。首次分組及拆分均可逆。v2 的候選為預設樣本；正式版需驗收同名異作、缺譯者、同語異譯、錯配還原，以及另一裝置同步後見到相同分組。
- **閱讀位置。** 作品可聚合各版本最近閱讀時間供「繼續閱讀」。打開來源時回到它自己的首行記錄；版本之間共用作品狀態。
- **外部頁面。** Kindle／網站對頁是 UX 樣本。正式版在每個目標 WebView 驗證提供方的雙頁模式、閱讀方向及定位。若來源只提供單頁，明示實際支援程度，交由使用者決定是否接受；對頁要求仍在驗收清單內。

本機的 `.reader-history/` 保存需求對話原文、決策索引、版本快照和還原指引。新增或更改決定時保留舊版本，標記取代關係。

## 建議先試

1. 在「書架」繼續讀《沿岸夜車》，翻到第三章。到「加入書籍」選「WebDAV · 改名 EPUB」，再按「快取並閱讀」。應回到剛才那一章，書架仍只有一筆《沿岸夜車》。
2. 加入「WebDAV · PDF」。到「同步」切換離線，返回書架打開圖集，翻一節再離開。應看到「待同步」。恢復連線並同步，兩邊應顯示相同頁數。先離線再首次加入未快取的 PDF，應可見失敗原因。
3. 在「同步」展開「試另一部裝置續讀」。先同步，再按「手機讀到另一節 → 立即同步」，回書架續讀。再試「產生位置衝突」，比較兩個位置並揀一個。倒翻亦可以成為續讀位置。
4. 加入「網站」，展開 JSON，將 `title` 改成 `".missing"` 並測試，應看到錯誤。改回 `"h1"` 再套用，應取回書名及章節。Kindle 路徑可試登入後加入、翻頁及查看 Location。這兩個畫面示範平台接合後預期的操作。
5. 加入「本機 TXT」，輸入書名及可選版本。重複同一組資料會要求確認沿用。切換手機、摺機內屏及平板版面，觀察書架和閱讀位置。真機摺疊及鉸位避讓另作驗收。

## 應該認哪一本，應該回到哪一頁

以**來源**保存定位，以**作品**保存狀態。版本連結同一出版或翻譯的各個來源。將識別書籍的 metadata、取得內容的來源，以及閱讀位置分開儲存。路徑、WebDAV 檔名、網址裡的章節、下載時間只描述來源或位置。快取可另用 ETag 或檔案摘要檢查內容有否改變。

| 來源 | 建議識別資料 | 原始續讀位置 |
|---|---|---|
| EPUB | 書內出版識別碼或該版本的 ISBN；檢查識別碼的種類與有效性 | spine 文件及 EPUB CFI。更改字體後仍回到同一段文字 |
| PDF | 文件 metadata 中可確認的版本 ID 或 ISBN；不足時請使用者核對 | 頁碼與頁內相對位置；同一頁以頁內標記驗收 |
| TXT | 手填書名與版本，可選既有記錄。免自動抽取 metadata | 解碼後的文字位置與短段落標記；改字體或螢幕寬度仍可續讀 |
| 網站 | 規則定義的來源命名空間與作品 ID | 同來源章節 ID、章節網址及頁內標記 |
| Kindle | 商店區域與作品 ASIN；書名、作者分別保留來源及缺值 | 實測可取得及可還原的 Location，另記觀測時間、可用精度 |

兩份來源有可信的同版本識別時，可共用一筆書籍記錄。各格式保留自己的定位方式。缺少 ID、同名同作者、翻譯或改版時，顯示候選資料，讓使用者連結或分開。使用者修正顯示書名時保留原有識別映射。不同版本的百分比不作精確轉頁。若希望跨格式對齊同一段落，需另外提供一對樣本與預期段落。

## 正式版路線與完成條件

| 次序 | 可試的交付 | 驗收方式 |
|---|---|---|
| 0 · 已完成 | HTML 原型與決策 | 不再修改 HTML 原型，直接進入 Stage 1；原型預設互動於正式應用程式內實測調整。**每個 Stage 交付後均須經使用者手動試用確認，通過後方進入下一 Stage** |
| 1 · 最先驗證 WebView | 用候選外殼開指定網站及 Kindle 商店，以一般互動方式登入、完成站方提供的驗證、開書、翻頁、重啟 | 逐個目標 OS 記錄能否登入、保留登入狀態、開指定書、取得 metadata、**讀出位置**、**從指定位置恢復**。登入或開頁成功只滿足對應一項。有障礙時提供可試 MVP，例如手動記錄 Location，並由使用者決定是否接受 |
| 2 · 本機讀完一圈 | 開 EPUB/PDF/TXT → 建立身份 → 閱讀 → 關閉 → 離線重開續讀 | 用使用者樣本及已知位置驗證上表。改檔名或移動檔案仍回到原位。缺 metadata 的 PDF 可補資料；同名不同版可分開。內容已換版且定位失效時顯示可恢復的層級 |
| 3 · WebDAV 快取及進度 | 瀏覽遠端目錄、下載、顯示快取；透過可替換的進度儲存介面同步 | 裝置 A 快取後斷網重開；未快取時可重試。中斷下載不產生可讀的半份檔案。A 離線閱讀、重新連線，B 使用自己的內容來源按同一識別鍵續讀。重複同步不新增書目；兩邊各有更新時可比較並選擇。以上流程在真 WebDAV 與測試用儲存各跑一次 |
| 4 · 首個網站及 Kindle | 接好已驗證的 WebView 閱讀、規則檔及平台讀取流程 | 可匯入／更新設定，測試樣本後生效。規則涵蓋 host、書籍／章節頁、作品 ID、書名、作者與章節定位。無匹配、缺欄位或需人工登入時提供相應狀態，保留上次有效進度。用業主選定網站及商店完成雙裝置續讀 |
| 5 · 平台交付 | Android 手機、摺機和平板；Windows x64/ARM64、Linux x64、macOS ARM64 桌面發行物 | 桌面每個 OS／架構在乾淨環境啟動可執行程式、開檔、開 WebView、同步及重開續讀，記錄所需 runtime 和安裝方式。Android 真機驗證直橫轉換、摺合／展開、系統返回及背景恢復。同一本書的定位應保持 |

**技術選型。** 已拍板採用 **`Tauri 2`**（Rust + TypeScript/CSS + 本地 SQLite + 可替換的 WebDAV 進度儲存 adapter；新專案無自建同步後端，無需沿用舊專案 `F# + FuncUI + Avalonia`；候選方案比較見本機決策索引）。桌面以 child WebView 承載外部站點，Android 配輕量原生 WebView 插件承載外部站點並與「閱讀工具」覆層配合。平台 WebView 使用可見的登入流程，網站畫面與本機書檔權限隔離。若某 OS 的 Kindle 路徑失敗，先保存實測結果，再決定是否更換該平台的外殼或接受較低的定位精度。

**同步建議。** 一筆版本記錄可持有多個來源定位。每次先寫本機，另保存上次成功同步的基準。僅一方有修改時收取或送出；兩方都改了同一來源的位置才顯示選擇。WebDAV adapter 以條件寫入處理競爭，回應遺失時先讀回核對。同步只包括閱讀記錄及辨識資料；WebDAV 書檔下載是獨立操作，帳戶登入狀態留在裝置。同步完成後，另一台裝置若未有內容，可選擇本機檔案或下載相符的 WebDAV 書檔。

## MVP 驗收範圍

- **平台及網站。** 第一輪用 Kindle JP 與 Bilinovel（先沿用舊專案 `bilinovel.json` 規則試跑）驗證登入、開書、取得 metadata、讀取位置及重啟續讀。首行定位仍列入驗收；只有遇到實際能力落差，才需決定是否接受較粗定位。
- **本機檔案與 WebDAV。** 從使用者指定的三個 Nextcloud 本機同步書庫唯讀抽樣 EPUB 及 PDF（路徑見本機決策索引）測本機開檔；WebDAV 書檔下載快取與進度同步使用 Nextcloud 端點 `https://nextcloud.kgy-production.xyz/` 驗收（憑證僅存本機，不入庫）。TXT 先沿用原型的手填資料，預設 `vertical-rl`。
- **測試機與發行格式。** 參照 `D:/projects/personal_ai_infra`，Windows x64 工作站、macOS Apple Silicon（MacBook Pro M4 Pro）及 Linux x64（XPS 15 EndeavourOS）三個桌面 OS 均有實體機可測：Windows x64／ARM64 各交付 **`.zip`（portable 免安裝版，資料庫與 WebView 設定跟隨程式目錄）及 `.msi` 安裝包**；Linux x64 交付 **`.AppImage`**；macOS Apple Silicon 交付 **`.dmg`**（掛載磁碟映像後拖拉 `.app` 入 Applications，取代原訂 `.pkg`）。Android 首輪先用本機 Android Studio Emulator（`ReaderPixelFold_API35`）測試 **`.apk`**，後續再補真機驗收。
- **歷史資料。** 舊 assistant 從未部署，MVP 由空書架開始。

## 參考專案的依據

- `D:/projects/fs-personal-assistant/core/Web/DocumentReader.fs` 區分格式、內容版本及恢復位置。新 app 的 metadata 識別另行定義。
- `D:/projects/fs-personal-assistant/site-profiles/providers/bilinovel.json` 分開 detail、catalog、chapter，並列出作品及章節 ID。其驗證記錄有指定平台及樣本。
- `D:/projects/fs-personal-assistant/site-profiles/providers/kindle-jp.json` 將商品規則列為未驗證，並標明已購書庫匯入尚未驗證。這是首輪 spike 的測試起點。

## Target MVP implementation status

Stages 1 through 5 are implemented and passed the local automated gates. Stage 5 adds unified Back, durable position checkpoints, fold/resize anchor restoration and release packaging for all Target MVP architectures. The [platform acceptance checklist](docs/platform-acceptance.md) tracks clean installs, Android/foldable testing and live service checks. The manual acceptance gates above still apply.
