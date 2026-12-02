// 頁岸閱讀器 · Stage 1 Frontend UI
// Wabi-sabi editorial theme, typed IPC, offline bundled Noto fonts, Zen reader bar & occlusion handling.

import "./fonts";
import "./styles.css";

import {
  HEADER_HEIGHT_LOGICAL,
  ipc,
  onExternalReaderNavigated,
  type BootstrapState,
  type CheckStatus,
  type ProbeResult,
  type ReadingDirection,
  type SourcePosition,
  type SourceRecord,
  type SourceRelation,
  type Stage1Capability,
  type WorkStatus,
  type WorkSummary,
} from "./ipc";
import {
  buildStage1JsonReport,
  buildStage1MarkdownReport,
  CAPABILITY_LABELS,
  CHECK_STATUS_META,
  DIRECTION_LABELS,
  effectiveDirection,
  esc,
  findCheck,
  formatPositionSummary,
  inferProviderFromUrl,
  LANGUAGE_LABELS,
  normalizeStage1Platform,
  normalizeUrlInput,
  pickHeroEntry,
  PLATFORM_LABELS,
  PROFILE_FIXTURES,
  PROVIDER_LABELS,
  RELATION_LABELS,
  SOURCE_PRESETS,
  SPREAD_LABELS,
  STAGE1_CAPABILITIES,
  STAGE1_PLATFORMS,
  STAGE1_PROVIDERS,
  WORK_STATUS_LABELS,
} from "./presets";
import { startLocalImportFlow } from "./local-import";
import { LocalReaderController } from "./local-reader";
import { groupWorksBySeries } from "./pagination";

type Screen = "library" | "sources" | "stage1-checks" | "external-reader" | "local-reader";

interface ActiveSession {
  providerId: string;
  sourceId?: string | null;
  workId?: string | null;
  targetUrl: string;
  currentUrl: string;
  title: string;
  author: string;
  statusMessage?: string;
  lastProbe?: ProbeResult | null;
}

let state: BootstrapState = {
  platform: "unknown",
  arch: "unknown",
  portable: false,
  dataDir: "",
  works: [],
  profiles: [],
  stage1Checks: [],
  settings: { fontSize: 19, fontFamily: "serif" },
};

let currentScreen: Screen = "library";
let activeSession: ActiveSession | null = null;
let localReader: LocalReaderController | null = null;

const elScreen = document.getElementById("screen")!;
const elNav = document.getElementById("nav")!;
const elNotice = document.getElementById("notice")!;
const elFooter = document.getElementById("footer")!;
const dlgTools = document.getElementById("tools") as HTMLDialogElement;
const dlgRelation = document.getElementById("relation") as HTMLDialogElement;

function setNotice(msg: string) {
  elNotice.textContent = msg;
}

// -------------------------------------------------------------------------------------------------
// Native WebView Occlusion Management
// -------------------------------------------------------------------------------------------------
async function updateReaderOcclusion() {
  if (currentScreen !== "external-reader") return;
  const overlayOpen = dlgTools.open || dlgRelation.open;
  try {
    if (overlayOpen) {
      await ipc.setExternalReaderVisible(false);
    } else {
      await ipc.setExternalReaderVisible(true, HEADER_HEIGHT_LOGICAL);
    }
  } catch (err) {
    console.error("setExternalReaderVisible error:", err);
  }
}

dlgTools.addEventListener("close", () => {
  updateReaderOcclusion();
});
dlgRelation.addEventListener("close", () => {
  updateReaderOcclusion();
});

function openModal(dlg: HTMLDialogElement) {
  dlg.showModal();
  updateReaderOcclusion();
}

function closeModal(dlg: HTMLDialogElement) {
  dlg.close();
}

// -------------------------------------------------------------------------------------------------
// Navigation & Lifecycle
// -------------------------------------------------------------------------------------------------
async function switchScreen(target: Screen) {
  if (currentScreen === "external-reader" && target !== "external-reader") {
    try {
      await ipc.closeExternalReader();
    } catch (e) {
      console.warn("closeExternalReader err:", e);
    }
  }
  if (currentScreen === "local-reader" && target !== "local-reader") {
    localReader?.destroy();
    localReader = null;
  }
  currentScreen = target;
  document.body.dataset.mode =
    target === "external-reader" || target === "local-reader" ? "reader" : "standard";
  render();
  if (target === "external-reader") {
    updateReaderOcclusion();
  }
}

async function reloadState() {
  try {
    state = await ipc.getBootstrapState();
  } catch (err) {
    console.error("getBootstrapState failed:", err);
    setNotice(`初始化失敗：${err instanceof Error ? err.message : String(err)}`);
  }
}

// -------------------------------------------------------------------------------------------------
// External Reader Actions
// -------------------------------------------------------------------------------------------------
async function openLocalReaderForSource(source: SourceRecord) {
  await switchScreen("local-reader");
  localReader = new LocalReaderController(elScreen, dlgTools, {
    onWorksUpdated: (works) => {
      state.works = works;
    },
    onExit: () => {
      void switchScreen("library");
    },
    onNotice: (msg) => setNotice(msg),
    settings: state.settings,
    onSettingsUpdated: (settings) => { state.settings = settings; },
  });
  await localReader.mount(source);
}

async function openReaderForSource(source: SourceRecord, work: WorkSummary) {
  if (source.providerId.startsWith("local-")) {
    await openLocalReaderForSource(source);
    return;
  }
  const targetUrl = source.position?.url || source.url;
  activeSession = {
    providerId: source.providerId,
    sourceId: source.sourceId,
    workId: work.workId,
    targetUrl,
    currentUrl: targetUrl,
    title: source.title,
    author: source.author,
    statusMessage: "正在開啟外部 WebView...",
    lastProbe: null,
  };
  await switchScreen("external-reader");

  try {
    const res = await ipc.openExternalReader(source.providerId, targetUrl, HEADER_HEIGHT_LOGICAL);
    activeSession.currentUrl = res.activeUrl || targetUrl;
    activeSession.statusMessage = "外部 WebView 已就緒";
    render();

    // Auto restore if position exists
    if (source.position) {
      try {
        const outcome = await ipc.restoreExternalPosition(source.sourceId);
        activeSession.statusMessage = outcome.restored
          ? `✓ 已自動恢復位置 (${outcome.method})`
          : `提示：${outcome.detail}`;
      } catch (e) {
        activeSession.statusMessage = `恢復位置失敗：${e instanceof Error ? e.message : String(e)}`;
      }
      render();
    }
  } catch (err) {
    activeSession.statusMessage = `開啟 WebView 失敗：${err instanceof Error ? err.message : String(err)}`;
    render();
  }
}

async function openReaderRaw(providerId: string, url: string, titleHint?: string) {
  activeSession = {
    providerId,
    targetUrl: url,
    currentUrl: url,
    title: titleHint || (providerId === "kindle-jp" ? "Kindle JP" : "外部站點"),
    author: "",
    statusMessage: "正在載入網頁...",
    lastProbe: null,
  };
  await switchScreen("external-reader");
  try {
    const res = await ipc.openExternalReader(providerId, url, HEADER_HEIGHT_LOGICAL);
    activeSession.currentUrl = res.activeUrl || url;
    activeSession.statusMessage = "頁面已載入";
    render();
  } catch (err) {
    activeSession.statusMessage = `開啟失敗：${err instanceof Error ? err.message : String(err)}`;
    render();
  }
}

async function handleProbe() {
  if (!activeSession) return;
  activeSession.statusMessage = "正在擷取頁面資料與首行錨點...";
  render();
  try {
    const probe = await ipc.probeExternalPage(activeSession.providerId);
    activeSession.lastProbe = probe;
    if (probe.title) activeSession.title = probe.title;
    if (probe.author) activeSession.author = probe.author;
    activeSession.currentUrl = probe.url;
    activeSession.statusMessage = probe.restrictedMessage
      ? `受限提示：${probe.restrictedMessage}`
      : "✓ 已擷取頁面最新資料";
    render();
  } catch (err) {
    activeSession.statusMessage = `擷取失敗：${err instanceof Error ? err.message : String(err)}`;
    render();
  }
}

async function handleSaveCurrentPosition() {
  if (!activeSession) return;
  activeSession.statusMessage = "正在偵測當前位置...";
  render();
  try {
    let probe = activeSession.lastProbe;
    if (!probe) {
      probe = await ipc.probeExternalPage(activeSession.providerId);
      activeSession.lastProbe = probe;
    }
    const identityKey = probe.identityKey || (activeSession.sourceId ? undefined : `${activeSession.providerId}:${activeSession.currentUrl}`);
    if (!identityKey && !activeSession.sourceId) {
      // Prompt user to add to library
      openRelationDialog(probe);
      return;
    }
    const works = await ipc.upsertSourceAndPosition({
      sourceId: activeSession.sourceId ?? undefined,
      targetWorkId: activeSession.workId ?? undefined,
      providerId: activeSession.providerId,
      identityKey: identityKey || "custom-web",
      title: activeSession.title || probe.title || probe.pageTitle || "未命名作品",
      author: activeSession.author || probe.author || "佚名",
      url: activeSession.currentUrl,
      position: probe.position,
    });
    state.works = works;
    activeSession.statusMessage = `✓ 已記錄目前位置 (${formatPositionSummary(probe.position)})`;
    render();
  } catch (err) {
    activeSession.statusMessage = `儲存位置失敗：${err instanceof Error ? err.message : String(err)}`;
    render();
  }
}

async function handleRestoreSavedPosition() {
  if (!activeSession?.sourceId) {
    setNotice("此來源尚未存入書架，無法從書架記錄恢復。");
    return;
  }
  activeSession.statusMessage = "正在恢復已存位置...";
  render();
  try {
    const outcome = await ipc.restoreExternalPosition(activeSession.sourceId);
    activeSession.statusMessage = outcome.restored
      ? `✓ 已恢復位置 (${outcome.method}): ${outcome.detail}`
      : `提示 (${outcome.method}): ${outcome.detail}`;
    render();
  } catch (err) {
    activeSession.statusMessage = `恢復失敗：${err instanceof Error ? err.message : String(err)}`;
    render();
  }
}

// -------------------------------------------------------------------------------------------------
// Relation / Add-to-Library Dialog
// -------------------------------------------------------------------------------------------------
function openRelationDialog(probe?: ProbeResult | null) {
  if (!activeSession) return;
  const targetProbe = probe || activeSession.lastProbe;
  const initialTitle = targetProbe?.title || activeSession.title || "未命名書籍";
  const initialAuthor = targetProbe?.author || activeSession.author || "";
  const initialIdentityKey = targetProbe?.identityKey || `${activeSession.providerId}:${activeSession.currentUrl}`;

  const workOptions = state.works
    .map((w) => `<option value="${esc(w.workId)}">《${esc(w.title)}》(${esc(w.author || "佚名")})</option>`)
    .join("");

  dlgRelation.innerHTML = `
    <div class="overlay-head">
      <div>
        <h2 class="serif">加入／連結書架</h2>
        <small class="meta">${esc(activeSession.providerId)} · ${esc(activeSession.currentUrl)}</small>
      </div>
      <button type="button" class="btn quiet" id="btn-close-relation">✕</button>
    </div>
    <form id="form-relation" class="overlay-body">
      <div class="overlay-section">
        <label>書名
          <input type="text" id="rel-title" value="${esc(initialTitle)}" required />
        </label>
        <label>作者
          <input type="text" id="rel-author" value="${esc(initialAuthor)}" />
        </label>
        <label>識別鍵 (Identity Key)
          <input type="text" id="rel-identity" value="${esc(initialIdentityKey)}" required />
        </label>
      </div>
      <div class="overlay-section">
        <label>
          <span class="label-with-tip">
            <span>與既有作品關係</span>
            <button type="button" class="info-tip-btn" id="btn-rel-tip" aria-expanded="false" aria-controls="rel-tip-panel" title="查看入庫關係說明">?</button>
          </span>
          <select id="rel-type">
            <option value="separate">${RELATION_LABELS["separate"]}</option>
            ${state.works.length > 0 ? `
              <option value="same-edition">${RELATION_LABELS["same-edition"]}</option>
              <option value="translation">${RELATION_LABELS["translation"]}</option>
            ` : ""}
          </select>
        </label>
        <div class="info-tip-panel" id="rel-tip-panel" hidden>
          <ul>
            <li><strong>獨立成書 · separate</strong>：在書架建立一部獨立作品。</li>
            <li><strong>同一版本，另加來源 · same-edition</strong>：與既有作品是同一版本（例如同時有網頁與本機 EPUB），合併在同一版本下各自保存進度。</li>
            <li><strong>同一作品，另一譯本／版本 · translation</strong>：同一部作品的不同語言或譯本，在同一作品卡片下分列版本。</li>
          </ul>
        </div>
        ${state.works.length > 0 ? `
          <label id="lbl-target-work" style="display:none;">選擇對應作品
            <select id="rel-target-work">${workOptions}</select>
          </label>
        ` : ""}
        <label>閱讀方向偏好
          <select id="rel-direction">
            <option value="vertical-rl" selected>${DIRECTION_LABELS["vertical-rl"]}</option>
            <option value="horizontal-tb">${DIRECTION_LABELS["horizontal-tb"]}</option>
            <option value="auto">${DIRECTION_LABELS["auto"]}</option>
          </select>
        </label>
      </div>
      <div class="row-actions" style="justify-content: flex-end; margin-top: 8px;">
        <button type="button" class="btn" id="btn-cancel-relation">取消</button>
        <button type="submit" class="btn primary">確認加入書架</button>
      </div>
    </form>
  `;

  const selRel = dlgRelation.querySelector("#rel-type") as HTMLSelectElement;
  const lblTarget = dlgRelation.querySelector("#lbl-target-work") as HTMLElement | null;
  const btnRelTip = dlgRelation.querySelector("#btn-rel-tip") as HTMLButtonElement | null;
  const relTipPanel = dlgRelation.querySelector("#rel-tip-panel") as HTMLElement | null;
  btnRelTip?.addEventListener("click", (e) => {
    e.preventDefault();
    if (!relTipPanel) return;
    const nextHidden = !relTipPanel.hidden;
    relTipPanel.hidden = nextHidden;
    btnRelTip.setAttribute("aria-expanded", String(!nextHidden));
  });
  selRel.addEventListener("change", () => {
    if (lblTarget) {
      lblTarget.style.display = selRel.value === "separate" ? "none" : "grid";
    }
  });

  dlgRelation.querySelector("#btn-close-relation")?.addEventListener("click", () => closeModal(dlgRelation));
  dlgRelation.querySelector("#btn-cancel-relation")?.addEventListener("click", () => closeModal(dlgRelation));

  dlgRelation.querySelector("#form-relation")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = (dlgRelation.querySelector("#rel-title") as HTMLInputElement).value.trim();
    const author = (dlgRelation.querySelector("#rel-author") as HTMLInputElement).value.trim();
    const identityKey = (dlgRelation.querySelector("#rel-identity") as HTMLInputElement).value.trim();
    const relation = selRel.value as SourceRelation;
    const targetWorkId = (dlgRelation.querySelector("#rel-target-work") as HTMLSelectElement | null)?.value;
    const directionPref = (dlgRelation.querySelector("#rel-direction") as HTMLSelectElement).value as ReadingDirection;

    try {
      const works = await ipc.upsertSourceAndPosition({
        sourceId: activeSession?.sourceId ?? undefined,
        targetWorkId: relation === "separate" ? undefined : targetWorkId,
        relation,
        providerId: activeSession!.providerId,
        identityKey,
        title,
        author,
        url: activeSession!.currentUrl,
        directionPref,
        position: targetProbe?.position,
      });
      state.works = works;
      // Find sourceId
      const allSrcs = works.flatMap((w) => w.editions.flatMap((e) => e.sources));
      const match = allSrcs.find((s) => s.identityKey === identityKey);
      if (match && activeSession) {
        activeSession.sourceId = match.sourceId;
        activeSession.workId = match.workId;
        activeSession.title = match.title;
        activeSession.author = match.author;
      }
      closeModal(dlgRelation);
      setNotice(`✓ 已成功將《${title}》存入書架`);
      render();
    } catch (err) {
      alert(`儲存失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  openModal(dlgRelation);
}

// -------------------------------------------------------------------------------------------------
// Tools Drawer (閱讀工具)
// -------------------------------------------------------------------------------------------------
function openToolsDrawer() {
  if (!activeSession) return;
  const probe = activeSession.lastProbe;
  const pos = probe?.position;
  const isKindle = activeSession.providerId === "kindle-jp";

  dlgTools.innerHTML = `
    <div class="overlay-head">
      <div>
        <h2 class="serif">閱讀工具</h2>
        <small class="meta">${esc(activeSession.title)} · ${esc(activeSession.providerId)}</small>
      </div>
      <button type="button" class="btn quiet" id="btn-close-tools">✕</button>
    </div>
    <div class="overlay-body">
      <section class="overlay-section">
        <h3>目前定位與版面錨點</h3>
        <dl class="kv">
          <dt>網址</dt><dd><code>${esc(activeSession.currentUrl)}</code></dd>
          <dt>精度模式</dt><dd><code>${esc(pos?.precision || "chapter-only")}</code></dd>
          <dt>跨頁排版</dt><dd>${esc(SPREAD_LABELS[pos?.spreadMode || "unknown"])}</dd>
        </dl>
        <div class="anchor">
          ${pos?.firstLineSnippet ? `首行錨點：「${esc(pos.firstLineSnippet)}」` : (pos?.kindleLocation ? `Kindle Location: ${esc(pos.kindleLocation)}` : "尚未偵測到首行文字")}
        </div>
      </section>

      <section class="overlay-section">
        <h3>閱讀方向 (Direction Preference)</h3>
        <div class="seg" id="seg-direction">
          <button type="button" class="btn ${pos?.direction === "vertical-rl" || (!pos?.direction) ? "primary" : ""}" data-dir="vertical-rl">直排 (vertical-rl)</button>
          <button type="button" class="btn ${pos?.direction === "horizontal-tb" ? "primary" : ""}" data-dir="horizontal-tb">橫排 (horizontal-tb)</button>
          <button type="button" class="btn ${pos?.direction === "auto" ? "primary" : ""}" data-dir="auto">自動 (auto)</button>
        </div>
      </section>

      ${isKindle ? `
        <section class="overlay-section">
          <h3>Kindle Location 手動備援</h3>
          <p><small class="meta">當 Kindle Cloud Reader DOM 阻擋自動跳轉或偵測時，可手動記錄位置數值。</small></p>
          <div class="inline">
            <label>Location 數值
              <input type="text" id="input-manual-location" placeholder="例如：1234" value="${esc(pos?.kindleLocation || "")}" />
            </label>
            <button type="button" class="btn" id="btn-save-manual-location">記錄手動 Location</button>
          </div>
        </section>
      ` : ""}

      <section class="overlay-section">
        <h3>書架關聯與資訊</h3>
        <div class="row-actions">
          <button type="button" class="btn" id="btn-open-relation-from-tools">加入／連結書架</button>
          <button type="button" class="btn primary" id="btn-record-position-tools">立即記錄目前位置</button>
        </div>
      </section>

      <section class="overlay-section">
        <h3>Stage 1 快速驗收標記 (${esc(activeSession.providerId)})</h3>
        <p><small class="meta">在當前平台快速登錄測試結果：</small></p>
        <div class="quick-checks">
          ${STAGE1_CAPABILITIES.map((cap: Stage1Capability) => {
            const currentPlatform = normalizeStage1Platform(state.platform);
            const existing = findCheck(state.stage1Checks, currentPlatform, activeSession!.providerId, cap)?.status ?? "untested";
            return `
              <div class="qc">
                <span>${CAPABILITY_LABELS[cap].zh}</span>
                <div class="seg" data-cap="${cap}">
                  ${(["untested", "pass", "partial", "fail"] as CheckStatus[]).map((st) => `
                    <button type="button" class="btn ${existing === st ? "primary" : "quiet"}" data-st="${st}">
                      ${CHECK_STATUS_META[st].glyph}
                    </button>
                  `).join("")}
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </section>
    </div>
  `;

  dlgTools.querySelector("#btn-close-tools")?.addEventListener("click", () => closeModal(dlgTools));

  // Direction toggle
  dlgTools.querySelectorAll("#seg-direction button").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const dir = (btn as HTMLElement).dataset.dir as ReadingDirection;
      if (activeSession?.lastProbe?.position) {
        activeSession.lastProbe.position.direction = dir;
      }
      openToolsDrawer();
    });
  });

  // Manual Kindle Location
  dlgTools.querySelector("#btn-save-manual-location")?.addEventListener("click", async () => {
    const loc = (dlgTools.querySelector("#input-manual-location") as HTMLInputElement).value.trim();
    if (!loc) {
      alert("請輸入 Location 數值");
      return;
    }
    const curPos: SourcePosition = activeSession?.lastProbe?.position || {
      precision: "manual-location",
      direction: "vertical-rl",
      spreadMode: "paired",
      updatedAt: new Date().toISOString(),
    };
    curPos.kindleLocation = loc;
    curPos.precision = "manual-location";

    if (activeSession) {
      if (!activeSession.lastProbe) {
        activeSession.lastProbe = {
          url: activeSession.currentUrl,
          pageTitle: activeSession.title,
          position: curPos,
        };
      } else {
        activeSession.lastProbe.position = curPos;
      }
      await handleSaveCurrentPosition();
      openToolsDrawer();
    }
  });

  dlgTools.querySelector("#btn-open-relation-from-tools")?.addEventListener("click", () => {
    closeModal(dlgTools);
    openRelationDialog(activeSession?.lastProbe);
  });

  dlgTools.querySelector("#btn-record-position-tools")?.addEventListener("click", async () => {
    await handleSaveCurrentPosition();
    openToolsDrawer();
  });

  // Quick check toggles
  dlgTools.querySelectorAll(".quick-checks .seg button").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const seg = btn.closest(".seg") as HTMLElement;
      const cap = seg.dataset.cap as Stage1Capability;
      const st = (btn as HTMLElement).dataset.st as CheckStatus;
      const currentPlatform = normalizeStage1Platform(state.platform);
      try {
        const checks = await ipc.saveStage1Check(
          currentPlatform,
          activeSession!.providerId,
          cap,
          st,
          `在外部閱讀工具快捷更新 (${new Date().toLocaleTimeString()})`,
        );
        state.stage1Checks = checks;
        openToolsDrawer();
      } catch (err) {
        alert(`儲存驗收失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  });

  openModal(dlgTools);
}

// -------------------------------------------------------------------------------------------------
// Screen Renderers
// -------------------------------------------------------------------------------------------------
function renderNav() {
  if (currentScreen === "external-reader" || currentScreen === "local-reader") {
    elNav.innerHTML = "";
    return;
  }
  const tabs: { key: Screen; label: string }[] = [
    { key: "library", label: "書架" },
    { key: "sources", label: "開啟／加入網站與 Kindle" },
    { key: "stage1-checks", label: "Stage 1 驗收矩陣" },
  ];
  elNav.innerHTML = tabs
    .map(
      (t) =>
        `<button type="button" class="btn quiet" data-nav="${t.key}" ${currentScreen === t.key ? 'aria-current="page"' : ""}>${t.label}</button>`,
    )
    .join("");

  elNav.querySelectorAll("[data-nav]").forEach((b) => {
    b.addEventListener("click", () => {
      const target = (b as HTMLElement).dataset.nav as Screen;
      switchScreen(target);
    });
  });
}

function renderFooter() {
  if (currentScreen === "external-reader" || currentScreen === "local-reader") {
    elFooter.innerHTML = "";
    return;
  }
  elFooter.innerHTML = `
    <div>
      <span>環境：<strong>${esc(state.platform)}</strong> (${esc(state.arch)})</span> ·
      <span>模式：<strong>${state.portable ? "Portable 免安裝" : "標準安裝"}</strong></span> ·
      <span>資料目錄：<code>${esc(state.dataDir || "預設路徑")}</code></span>
    </div>
    <div>
      <small>頁岸閱讀器 · Wabi-sabi 侘寂排印</small>
    </div>
  `;
}

function renderLibrary(): string {
  const hero = pickHeroEntry(state.works);
  const worksHtml = state.works.length === 0
    ? `<div class="empty"><p>書架上尚無任何作品。前往「開啟／加入網站與 Kindle」探索並閱讀。</p></div>`
    : groupWorksBySeries(state.works).map((group) => group.seriesName
      ? `<section class="series-group"><header class="series-group-head"><h3 class="serif">${esc(group.seriesName)}</h3><span class="badge accent">系列 · ${group.works.length} 冊</span></header>${group.works.map((work) => renderWorkCard(work, true)).join("")}</section>`
      : renderWorkCard(group.works[0]!, false)).join("");

  function renderWorkCard(work: WorkSummary, inSeriesGroup: boolean): string {
    const totalSources = work.editions.reduce((acc, e) => acc + e.sources.length, 0);
    const thumbHtml = work.coverDataUrl
      ? `<img class="work-thumb" src="${esc(work.coverDataUrl)}" alt="${esc(work.title)}" />`
      : `<div class="work-thumb placeholder" aria-hidden="true">${esc(Array.from(work.title).slice(0, 6).join(""))}</div>`;
    const metaBadges: string[] = [];
    if (work.seriesName && !inSeriesGroup) {
      metaBadges.push(`<span class="badge">系列：${esc(work.seriesName)}</span>`);
    }
    if (work.volumeNumber) {
      metaBadges.push(`<span class="badge accent">第 ${esc(work.volumeNumber)} 冊</span>`);
    }

    return `
      <article class="work" data-work-id="${esc(work.workId)}">
        <div class="work-head">
          <div class="work-title-row">
            ${thumbHtml}
            <div>
              <h3 class="serif">${esc(work.title)} <small class="meta">· ${esc(work.author || "佚名")} (${work.editions.length} 版本 / ${totalSources} 來源)</small></h3>
              ${metaBadges.length > 0 ? `<div class="row-actions" style="margin-top: 4px;">${metaBadges.join("")}</div>` : ""}
            </div>
          </div>
          <label class="work-status">狀態
            <select class="sel-work-status" data-work-id="${esc(work.workId)}">
              ${(["unread", "reading", "read"] as WorkStatus[]).map((st) => `
                <option value="${st}" ${work.status === st ? "selected" : ""}>${WORK_STATUS_LABELS[st]}</option>
              `).join("")}
            </select>
          </label>
        </div>
        ${work.editions.map((edition) => `
          <div class="edition">${esc(edition.label || "原版")}</div>
          ${edition.sources.map((source) => {
            const dir = effectiveDirection(source);
            const posSummary = formatPositionSummary(source.position);
            const langLabel = source.language
              ? (LANGUAGE_LABELS[source.language] || source.language)
              : "";
            return `
              <div class="source">
                <span class="tag">${esc(PROVIDER_LABELS[source.providerId] || source.providerId)}</span>
                <div class="item">
                  <strong>${esc(source.title)}</strong>
                  <div class="pos">
                    <span class="badge accent">${esc(DIRECTION_LABELS[dir].split(" · ")[0])}</span>
                    ${langLabel ? `<span class="badge">${esc(langLabel)}</span>` : ""}
                    <span>${esc(posSummary)}</span>
                    ${source.position?.updatedAt ? `<span class="meta">${new Date(source.position.updatedAt).toLocaleTimeString()}</span>` : ""}
                  </div>
                </div>
                <div class="row-actions">
                  <button type="button" class="btn primary btn-open-source" data-source-id="${esc(source.sourceId)}">打開</button>
                  ${totalSources > 1 ? `
                    <button type="button" class="btn quiet btn-detach-source" data-source-id="${esc(source.sourceId)}" title="將此來源從作品獨立拆分">獨立成書</button>
                  ` : ""}
                </div>
              </div>
            `;
          }).join("")}
        `).join("")}
      </article>
    `;
  }

  return `
    <div class="heading">
      <h1 class="serif">我的書架</h1>
      <div class="row-actions">
        <button type="button" class="btn primary" id="btn-add-local-book">＋ 加入本機書籍</button>
        <button type="button" class="btn" id="btn-go-sources">＋ 開啟網站／Kindle</button>
      </div>
    </div>

    ${hero ? `
      <section class="hero">
        ${
          hero.work.coverDataUrl
            ? `<div class="cover has-img"><img class="cover-img" src="${esc(hero.work.coverDataUrl)}" alt="${esc(hero.work.title)}" /></div>`
            : `<div class="cover" aria-hidden="true">${esc(hero.work.title)}</div>`
        }
        <div>
          <small class="meta">上次閱讀 · ${esc(PROVIDER_LABELS[hero.source.providerId] || hero.source.providerId)}${hero.work.volumeNumber ? ` · 第 ${esc(hero.work.volumeNumber)} 冊` : ""}</small>
          <h2 class="serif">${esc(hero.work.title)}</h2>
          <p class="meta">${esc(hero.source.author || "佚名")} · ${esc(formatPositionSummary(hero.source.position))}</p>
          <div class="row-actions">
            <button type="button" class="btn primary" id="btn-hero-resume" data-source-id="${esc(hero.source.sourceId)}">繼續閱讀　→</button>
          </div>
        </div>
      </section>
    ` : ""}

    <div class="heading">
      <h2>所有作品</h2>
      <small class="meta">${state.works.length} 部作品</small>
    </div>
    <div class="stack">${worksHtml}</div>
  `;
}

function renderSources(): string {
  const profilesHtml = state.profiles.map((p) => `
    <option value="${esc(p.id)}">${esc(p.name)} (${esc(p.id)})</option>
  `).join("");

  return `
    <div class="heading">
      <h1 class="serif">開啟／加入書籍與來源</h1>
    </div>

    <section class="stack">
      <div class="panel">
        <div class="work-head" style="border-bottom: 0; padding-bottom: 0;">
          <div>
            <h3 class="serif">加入本機書籍（EPUB / PDF / TXT）</h3>
            <small class="meta">自動檢驗 ISBN／出版識別碼、排版方向（無指示預設直排 vertical-rl）與雜湊重複比對。</small>
          </div>
          <button type="button" class="btn primary" id="btn-sources-add-local">選擇檔案…</button>
        </div>
        <form id="form-local-path" class="urlbar" style="grid-template-columns: 1fr auto;">
          <label>或輸入本機檔案路徑
            <input type="text" id="local-path-input" placeholder="D:\\Nextcloud\\..." />
          </label>
          <button type="submit" class="btn">檢視並加入</button>
        </form>
      </div>

      <div class="presets">
        ${SOURCE_PRESETS.map((preset) => `
          <article class="preset">
            <span class="badge accent">${esc(preset.providerId)}</span>
            <h3 class="serif">${esc(preset.label)}</h3>
            <code>${esc(preset.url)}</code>
            <p><small class="meta">${esc(preset.note)}</small></p>
            <button type="button" class="btn primary btn-launch-preset" data-provider="${esc(preset.providerId)}" data-url="${esc(preset.url)}" data-title="${esc(preset.label)}">開啟閱讀器</button>
          </article>
        `).join("")}
      </div>

      <div class="panel">
        <h3 class="serif">輸入任意網址開啟</h3>
        <form id="form-custom-url" class="urlbar">
          <label>網址
            <input type="url" id="custom-url-input" placeholder="https://..." required />
          </label>
          <label>提供方
            <select id="custom-url-provider">
              <option value="bilinovel">Bilinovel</option>
              <option value="kindle-jp">Kindle JP</option>
              <option value="custom-web">一般自訂網站</option>
            </select>
          </label>
          <button type="submit" class="btn primary">開啟</button>
        </form>
      </div>

      <details id="details-profiles">
        <summary>網站規則設定 (Site Profile JSON)</summary>
        <div class="stack" style="margin-top: 12px;">
          <div class="row-actions">
            <label style="flex: 1;">選擇規則
              <select id="sel-profile">${profilesHtml}</select>
            </label>
            <label style="flex: 1;">帶入測試樣本 (Fixture)
              <select id="sel-fixture">
                <option value="">-- 選擇測試 HTML --</option>
                ${PROFILE_FIXTURES.map((f, i) => `<option value="${i}">${esc(f.label)}</option>`).join("")}
              </select>
            </label>
          </div>

          <div class="profile-grid">
            <label>規則 JSON
              <textarea id="txt-profile-json"></textarea>
            </label>
            <div class="stack">
              <label>測試網址
                <input type="text" id="txt-test-url" value="https://www.bilinovel.net/novel/9.html" />
              </label>
              <label>測試 HTML 片段
                <textarea class="html" id="txt-test-html" placeholder="<html>...</html>"></textarea>
              </label>
            </div>
          </div>

          <div class="row-actions">
            <button type="button" class="btn" id="btn-save-profile">儲存規則</button>
            <button type="button" class="btn primary" id="btn-test-profile">用測試 HTML 驗證規則</button>
          </div>

          <div id="test-profile-result" style="display:none;" class="panel"></div>
        </div>
      </details>
    </section>
  `;
}

function renderExternalReader(): string {
  if (!activeSession) return `<div class="panel">未選取閱讀工作階段</div>`;
  const isKindle = activeSession.providerId === "kindle-jp";

  return `
    <header class="zen-bar">
      <button type="button" id="btn-zen-back" title="返回書架">← 書架</button>
      <div class="zen-title">
        <strong>${esc(activeSession.title || "外部閱讀器")}</strong>
        ${activeSession.statusMessage ? `<span class="status">${esc(activeSession.statusMessage)}</span>` : `<span>${esc(activeSession.currentUrl)}</span>`}
      </div>
      <div class="zen-actions">
        <button type="button" id="btn-zen-probe">擷取書籍資料</button>
        <button type="button" id="btn-zen-save">記錄目前位置</button>
        <button type="button" id="btn-zen-restore">恢復已存位置</button>
        <button type="button" class="tools" id="btn-zen-tools">閱讀工具</button>
      </div>
    </header>
    <div class="zen-stage">
      <h2 class="serif">${esc(activeSession.title || "原生 WebView 檢視區")}</h2>
      <p class="meta">
        ${isKindle ? "Kindle JP 雲端閱讀器正在下方原生層運行。" : "外部站點正由原生 WebView 承載。"}
        上方 Zen 工具列預留 48px，其餘全屏留給原生 WebView。所有彈出視窗已配置透明避讓。
      </p>
      <code>${esc(activeSession.currentUrl)}</code>
    </div>
  `;
}

function renderStage1Checks(): string {
  const currentPlatform = normalizeStage1Platform(state.platform);

  return `
    <div class="heading">
      <h1 class="serif">Stage 1 WebView 驗收矩陣</h1>
      <div class="row-actions">
        <button type="button" class="btn" id="btn-copy-report-md">複製 Markdown 報告</button>
        <button type="button" class="btn" id="btn-download-report-json">下載 JSON 報告</button>
      </div>
    </div>

    <div class="stack">
      <div class="legend">
        <span>圖例：</span>
        <span class="st-pass">✓ 通過 (pass)</span>
        <span class="st-partial">△ 部分／手動備援 (partial)</span>
        <span class="st-fail">✕ 失敗 (fail)</span>
        <span class="st-untested">— 未測試 (untested)</span>
      </div>

      <div class="matrix-wrap">
        <table class="matrix">
          <thead>
            <tr>
              <th>平台</th>
              <th>提供方</th>
              ${STAGE1_CAPABILITIES.map((c: Stage1Capability) => `<th>${CAPABILITY_LABELS[c].short}</th>`).join("")}
            </tr>
          </thead>
          <tbody>
            ${STAGE1_PLATFORMS.flatMap((p: string) =>
              STAGE1_PROVIDERS.map((provider: string) => {
                const isCurr = p === currentPlatform;
                return `
                  <tr class="${isCurr ? "current" : ""}">
                    <td><strong>${PLATFORM_LABELS[p]}</strong> ${isCurr ? '<span class="badge accent">當前</span>' : ""}</td>
                    <td><code>${provider}</code></td>
                    ${STAGE1_CAPABILITIES.map((cap: Stage1Capability) => {
                      const rec = findCheck(state.stage1Checks, p, provider, cap);
                      const st = rec?.status ?? "untested";
                      return `
                        <td class="cell">
                          <span class="glyph st-${st}" title="${rec?.notes || st}">${CHECK_STATUS_META[st].glyph}</span>
                        </td>
                      `;
                    }).join("")}
                  </tr>
                `;
              }),
            ).join("")}
          </tbody>
        </table>
      </div>

      <div class="heading">
        <h2>當前平台實測登錄 (${PLATFORM_LABELS[currentPlatform]})</h2>
      </div>

      <div class="matrix-wrap">
        <table class="detail">
          <thead>
            <tr>
              <th>提供方</th>
              <th>能力項目</th>
              <th>驗收狀態</th>
              <th>備註 / 觀測細節</th>
              <th>記錄時間</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            ${STAGE1_PROVIDERS.flatMap((prov: string) =>
              STAGE1_CAPABILITIES.map((cap: Stage1Capability) => {
                const rec = findCheck(state.stage1Checks, currentPlatform, prov, cap);
                const st = rec?.status ?? "untested";
                const rowKey = `${prov}-${cap}`;
                return `
                  <tr data-row="${rowKey}">
                    <td><code>${prov}</code></td>
                    <td><strong>${CAPABILITY_LABELS[cap].zh}</strong></td>
                    <td>
                      <select class="sel-cap-status" data-prov="${prov}" data-cap="${cap}">
                        ${(["untested", "pass", "partial", "fail"] as CheckStatus[]).map((opt) => `
                          <option value="${opt}" ${st === opt ? "selected" : ""}>${CHECK_STATUS_META[opt].label}</option>
                        `).join("")}
                      </select>
                    </td>
                    <td>
                      <input type="text" class="input-cap-notes" data-prov="${prov}" data-cap="${cap}" value="${esc(rec?.notes || "")}" placeholder="輸入測試觀察..." />
                    </td>
                    <td class="obs">${rec?.observedAt ? new Date(rec.observedAt).toLocaleTimeString() : "—"}</td>
                    <td>
                      <button type="button" class="btn quiet btn-save-cap" data-prov="${prov}" data-cap="${cap}">儲存</button>
                    </td>
                  </tr>
                `;
              }),
            ).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// -------------------------------------------------------------------------------------------------
// Main Render & Event Binding
// -------------------------------------------------------------------------------------------------
function render() {
  renderNav();
  renderFooter();

  if (currentScreen === "library") {
    elScreen.innerHTML = renderLibrary();
    bindLibraryEvents();
  } else if (currentScreen === "sources") {
    elScreen.innerHTML = renderSources();
    bindSourcesEvents();
  } else if (currentScreen === "external-reader") {
    elScreen.innerHTML = renderExternalReader();
    bindExternalReaderEvents();
  } else if (currentScreen === "stage1-checks") {
    elScreen.innerHTML = renderStage1Checks();
    bindStage1ChecksEvents();
  }
}

function triggerLocalImport(presetPath?: string) {
  void startLocalImportFlow(
    dlgRelation,
    {
      works: state.works,
      platform: state.platform,
      onImported: (works, source) => {
        state.works = works;
        void openLocalReaderForSource(source);
      },
      onNotice: (msg) => setNotice(msg),
    },
    presetPath,
  );
}

function bindLibraryEvents() {
  elScreen.querySelector("#btn-add-local-book")?.addEventListener("click", () => triggerLocalImport());
  elScreen.querySelector("#btn-go-sources")?.addEventListener("click", () => switchScreen("sources"));

  elScreen.querySelector("#btn-hero-resume")?.addEventListener("click", (e) => {
    const srcId = (e.currentTarget as HTMLElement).dataset.sourceId;
    const all = state.works.flatMap((w) => w.editions.flatMap((ed) => ed.sources.map((s) => ({ s, w }))));
    const hit = all.find((x) => x.s.sourceId === srcId);
    if (hit) openReaderForSource(hit.s, hit.w);
  });

  elScreen.querySelectorAll(".btn-open-source").forEach((btn) => {
    btn.addEventListener("click", () => {
      const srcId = (btn as HTMLElement).dataset.sourceId;
      const all = state.works.flatMap((w) => w.editions.flatMap((ed) => ed.sources.map((s) => ({ s, w }))));
      const hit = all.find((x) => x.s.sourceId === srcId);
      if (hit) openReaderForSource(hit.s, hit.w);
    });
  });

  elScreen.querySelectorAll(".sel-work-status").forEach((sel) => {
    sel.addEventListener("change", async (e) => {
      const select = e.target as HTMLSelectElement;
      const workId = select.dataset.workId!;
      const status = select.value as WorkStatus;
      try {
        const works = await ipc.setWorkStatus(workId, status);
        state.works = works;
        render();
      } catch (err) {
        alert(`變更狀態失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  });

  elScreen.querySelectorAll(".btn-detach-source").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const srcId = (btn as HTMLElement).dataset.sourceId!;
      if (!confirm("確定要將此來源獨立拆分為單獨作品？")) return;
      try {
        const works = await ipc.detachSource(srcId);
        state.works = works;
        setNotice("✓ 來源已獨立成書，保留其專屬進度與定位");
        render();
      } catch (err) {
        alert(`獨立成書失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  });
}

function bindSourcesEvents() {
  elScreen.querySelector("#btn-sources-add-local")?.addEventListener("click", () => triggerLocalImport());
  elScreen.querySelector("#form-local-path")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const p = (elScreen.querySelector("#local-path-input") as HTMLInputElement).value.trim();
    if (p) triggerLocalImport(p);
  });

  elScreen.querySelectorAll(".btn-launch-preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn as HTMLElement;
      openReaderRaw(target.dataset.provider!, target.dataset.url!, target.dataset.title);
    });
  });

  const formCustom = elScreen.querySelector("#form-custom-url") as HTMLFormElement | null;
  formCustom?.addEventListener("submit", (e) => {
    e.preventDefault();
    const urlInput = (elScreen.querySelector("#custom-url-input") as HTMLInputElement).value;
    const providerInput = (elScreen.querySelector("#custom-url-provider") as HTMLSelectElement).value;
    const norm = normalizeUrlInput(urlInput);
    if (!norm) return;
    const inferred = providerInput === "custom-web" ? inferProviderFromUrl(norm) : providerInput;
    openReaderRaw(inferred, norm);
  });

  // Profile JSON Editor
  const selProfile = elScreen.querySelector("#sel-profile") as HTMLSelectElement | null;
  const txtProfile = elScreen.querySelector("#txt-profile-json") as HTMLTextAreaElement | null;
  const selFixture = elScreen.querySelector("#sel-fixture") as HTMLSelectElement | null;
  const txtTestUrl = elScreen.querySelector("#txt-test-url") as HTMLInputElement | null;
  const txtTestHtml = elScreen.querySelector("#txt-test-html") as HTMLTextAreaElement | null;
  const divResult = elScreen.querySelector("#test-profile-result") as HTMLElement | null;

  function syncProfileText() {
    if (!selProfile || !txtProfile) return;
    const p = state.profiles.find((x) => x.id === selProfile.value);
    if (p) {
      txtProfile.value = p.rawJson;
    }
  }
  syncProfileText();
  selProfile?.addEventListener("change", syncProfileText);

  selFixture?.addEventListener("change", () => {
    const idx = parseInt(selFixture.value, 10);
    if (isNaN(idx)) return;
    const fix = PROFILE_FIXTURES[idx];
    if (fix && selProfile && txtTestUrl && txtTestHtml) {
      selProfile.value = fix.profileId;
      syncProfileText();
      txtTestUrl.value = fix.url;
      txtTestHtml.value = fix.html;
    }
  });

  elScreen.querySelector("#btn-save-profile")?.addEventListener("click", async () => {
    if (!txtProfile) return;
    try {
      const summary = await ipc.saveSiteProfile(txtProfile.value);
      const existingIdx = state.profiles.findIndex((p) => p.id === summary.id);
      if (existingIdx >= 0) state.profiles[existingIdx] = summary;
      else state.profiles.push(summary);
      setNotice(`✓ 已儲存規則「${summary.name}」(${summary.id})`);
    } catch (err) {
      alert(`儲存規則失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  elScreen.querySelector("#btn-test-profile")?.addEventListener("click", async () => {
    if (!txtProfile || !txtTestUrl || !txtTestHtml || !divResult) return;
    try {
      divResult.style.display = "block";
      divResult.innerHTML = `<span>正在執行規則測試...</span>`;
      const probe = await ipc.testSiteProfile(txtProfile.value, txtTestUrl.value, txtTestHtml.value);
      divResult.innerHTML = `
        <h3 class="serif">測試結果</h3>
        <dl class="probe">
          <dt>網址</dt><dd><code>${esc(probe.url)}</code></dd>
          <dt>比對頁面</dt><dd><code>${esc(probe.matchedPageId || "無匹配")}</code></dd>
          <dt>書名</dt><dd><strong>${esc(probe.title || "—")}</strong></dd>
          <dt>作者</dt><dd>${esc(probe.author || "—")}</dd>
          <dt>識別鍵</dt><dd><code>${esc(probe.identityKey || "—")}</code></dd>
          <dt>受限狀態</dt><dd>${esc(probe.restrictedMessage || "正常無限制")}</dd>
          <dt>定位資料</dt><dd>${esc(formatPositionSummary(probe.position))}</dd>
        </dl>
      `;
    } catch (err) {
      divResult.innerHTML = `<p class="alert">測試失敗：${esc(err instanceof Error ? err.message : String(err))}</p>`;
    }
  });
}

function bindExternalReaderEvents() {
  elScreen.querySelector("#btn-zen-back")?.addEventListener("click", () => switchScreen("library"));
  elScreen.querySelector("#btn-zen-probe")?.addEventListener("click", handleProbe);
  elScreen.querySelector("#btn-zen-save")?.addEventListener("click", handleSaveCurrentPosition);
  elScreen.querySelector("#btn-zen-restore")?.addEventListener("click", handleRestoreSavedPosition);
  elScreen.querySelector("#btn-zen-tools")?.addEventListener("click", openToolsDrawer);
}

function bindStage1ChecksEvents() {
  const currentPlatform = normalizeStage1Platform(state.platform);

  elScreen.querySelectorAll(".btn-save-cap").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const prov = (btn as HTMLElement).dataset.prov!;
      const cap = (btn as HTMLElement).dataset.cap as Stage1Capability;
      const row = btn.closest("tr")!;
      const sel = row.querySelector(".sel-cap-status") as HTMLSelectElement;
      const inp = row.querySelector(".input-cap-notes") as HTMLInputElement;

      try {
        const checks = await ipc.saveStage1Check(
          currentPlatform,
          prov,
          cap,
          sel.value as CheckStatus,
          inp.value.trim(),
        );
        state.stage1Checks = checks;
        setNotice(`✓ 已儲存 ${prov} · ${CAPABILITY_LABELS[cap].short} 驗收記錄`);
        render();
      } catch (err) {
        alert(`儲存失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  });

  elScreen.querySelector("#btn-copy-report-md")?.addEventListener("click", async () => {
    const md = buildStage1MarkdownReport(state);
    try {
      await navigator.clipboard.writeText(md);
      setNotice("✓ Markdown 驗收報告已複製到剪貼簿！");
    } catch {
      const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `stage1-report-${Date.now()}.md`;
      a.click();
      setNotice("✓ 已下載 Markdown 驗收報告！");
    }
  });

  elScreen.querySelector("#btn-download-report-json")?.addEventListener("click", () => {
    const json = buildStage1JsonReport(state);
    const blob = new Blob([json], { type: "application/json;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `stage1-report-${Date.now()}.json`;
    a.click();
    setNotice("✓ 已下載 JSON 驗收報告！");
  });
}

// -------------------------------------------------------------------------------------------------
// Initialization
// -------------------------------------------------------------------------------------------------
async function init() {
  await reloadState();

  onExternalReaderNavigated((payload) => {
    if (activeSession) {
      activeSession.currentUrl = payload.url;
      if (payload.pageTitle) activeSession.title = payload.pageTitle;
      activeSession.statusMessage = "外部 WebView 已導航";
      if (currentScreen === "external-reader") render();
    }
  });

  render();
}

init();
