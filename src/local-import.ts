import { ipc, isTauri } from "./ipc";
import {
  DIRECTION_LABELS,
  esc,
  IDENTIFIER_QUALITY_LABELS,
  LANGUAGE_LABELS,
  PROVIDER_LABELS,
  RELATION_LABELS,
} from "./presets";
import type {
  CandidateMatch,
  LocalInspectionResponse,
  ReadingDirection,
  SourceRecord,
  SourceRelation,
  WorkSummary,
} from "./types";

export interface LocalImportContext {
  works: WorkSummary[];
  platform: string;
  onImported: (works: WorkSummary[], source: SourceRecord, work: WorkSummary) => void;
  onNotice: (msg: string) => void;
}

let hiddenFileInput: HTMLInputElement | null = null;

function ensureHiddenFileInput(): HTMLInputElement {
  if (hiddenFileInput) return hiddenFileInput;
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".epub,.pdf,.txt,application/epub+zip,application/pdf,text/plain";
  input.style.display = "none";
  document.body.appendChild(input);
  hiddenFileInput = input;
  return input;
}

export async function startLocalImportFlow(
  dlg: HTMLDialogElement,
  ctx: LocalImportContext,
  presetPath?: string,
): Promise<void> {
  try {
    if (presetPath && presetPath.trim()) {
      ctx.onNotice("正在解析本機書檔與 metadata...");
      const resp = await ipc.inspectLocalFile(presetPath.trim());
      ctx.onNotice("");
      openLocalImportDialog(dlg, resp, ctx);
      return;
    }

    const isAndroid = ctx.platform.toLowerCase().includes("android");
    if (isTauri && !isAndroid) {
      const picked = await ipc.pickLocalBookFile();
      if (!picked) {
        return;
      }
      ctx.onNotice("正在解析本機書檔與 metadata...");
      const resp = await ipc.inspectLocalFile(picked);
      ctx.onNotice("");
      openLocalImportDialog(dlg, resp, ctx);
      return;
    }

    const fileInput = ensureHiddenFileInput();
    fileInput.value = "";
    fileInput.onchange = async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        ctx.onNotice(`正在讀取「${file.name}」...`);
        const buf = await file.arrayBuffer();
        const resp = await ipc.importLocalFileBytes(file.name, buf);
        ctx.onNotice("");
        openLocalImportDialog(dlg, resp, ctx);
      } catch (err) {
        ctx.onNotice(`匯入失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    };
    fileInput.click();
  } catch (err) {
    ctx.onNotice(`讀取檔案失敗：${err instanceof Error ? err.message : String(err)}`);
  }
}

export function openLocalImportDialog(
  dlg: HTMLDialogElement,
  response: LocalInspectionResponse,
  ctx: LocalImportContext,
): void {
  const { inspection } = response;
  let candidates: CandidateMatch[] = response.candidates;
  const isTxt = inspection.format === "txt";
  const isPdf = inspection.format === "pdf";

  const initialDir: ReadingDirection = inspection.detectedDirection ? "auto" : "vertical-rl";
  const dirDesc = inspection.detectedDirection
    ? `檔案標示：${DIRECTION_LABELS[inspection.detectedDirection]}`
    : "未標示方向（預設直排 vertical-rl）";

  const extraFacts: string[] = [];
  if (inspection.encoding) extraFacts.push(`編碼：${inspection.encoding}`);
  if (typeof inspection.chapterCount === "number") extraFacts.push(`${inspection.chapterCount} 節`);
  if (typeof inspection.pageCount === "number") extraFacts.push(`${inspection.pageCount} 頁`);
  if (typeof inspection.totalChars === "number") extraFacts.push(`${inspection.totalChars.toLocaleString()} 字`);
  extraFacts.push(`${Math.max(1, Math.round(inspection.fileSize / 1024))} KB`);

  const workOptions = ctx.works
    .map((w) => `<option value="${esc(w.workId)}">《${esc(w.title)}》(${esc(w.author || "佚名")})</option>`)
    .join("");

  const exactHashMatch = candidates.find((c) => c.kind === "exact-source-hash");
  const initialIdentityKey = inspection.identityKey || "";
  const detectedLang = inspection.language?.trim() || "";
  const detectedLangBadge = detectedLang
    ? `語言：${LANGUAGE_LABELS[detectedLang] ? `${LANGUAGE_LABELS[detectedLang]} (${detectedLang})` : detectedLang}`
    : "";

  dlg.innerHTML = `
    <div class="overlay-head">
      <div>
        <h2 class="serif">加入本機書籍</h2>
        <small class="meta">${esc(PROVIDER_LABELS[inspection.providerId] || inspection.providerId)} · ${esc(inspection.fileName)}</small>
      </div>
      <button type="button" class="btn quiet" id="btn-close-local-import">✕</button>
    </div>
    <form id="form-local-import" class="overlay-body">
      <div class="overlay-section">
        <div class="import-summary-row">
          ${
            inspection.coverDataUrl
              ? `<img class="import-cover-preview" src="${esc(inspection.coverDataUrl)}" alt="書籍封面預覽" />`
              : ""
          }
          <div class="import-summary-meta">
            <div class="row-actions">
              <span class="badge accent">${esc(inspection.format.toUpperCase())}</span>
              <span class="badge">${esc(IDENTIFIER_QUALITY_LABELS[inspection.identifierQuality] || inspection.identifierQuality)}</span>
              <span class="badge">${esc(dirDesc)}</span>
              ${detectedLangBadge ? `<span class="badge accent">${esc(detectedLangBadge)}</span>` : ""}
            </div>
            <small class="meta">${esc(extraFacts.join(" · "))} · SHA-256 <code>${esc(inspection.fileHash.slice(0, 12))}…</code></small>
            ${
              inspection.metadataIncomplete
                ? `<p class="alert">${
                    isTxt
                      ? "TXT 免自動抽取書目資料，請手動填寫書名與可選版本／譯本名稱。"
                      : "此檔案缺少完整書目或有效 ISBN，請核對或補充書名與版本資訊。"
                  }</p>`
                : ""
            }
          </div>
        </div>
      </div>

      <div class="overlay-section">
        <label>書名 ${isTxt ? "<small>必填，不會自動推測</small>" : ""}
          <input type="text" id="loc-title" value="${esc(isTxt ? "" : (inspection.title || ""))}" placeholder="${isTxt ? "輸入書名..." : "未命名書籍"}" required />
        </label>
        <label>作者
          <input type="text" id="loc-author" value="${esc(isTxt ? "" : (inspection.author || ""))}" placeholder="${isTxt ? "選填" : "佚名"}" />
        </label>
        <div class="inline">
          <label style="flex: 2;">系列名稱 <small>選填，同系列將自動分組</small>
            <input type="text" id="loc-series" value="${esc(isTxt ? "" : (inspection.seriesName || ""))}" placeholder="例如：はにとらっ！" />
          </label>
          <label style="flex: 1; min-width: 96px;">卷數／集數
            <input type="text" id="loc-volume" value="${esc(isTxt ? "" : (inspection.volumeNumber || ""))}" placeholder="例如：3" />
          </label>
        </div>
        <div class="inline">
          <label>語言 <small>自動偵測，可手動覆寫</small>
            <input type="text" id="loc-language" list="loc-lang-list" value="${esc(detectedLang)}" placeholder="ja / zh-Hant / zh-Hans / en" />
            <datalist id="loc-lang-list">
              ${Object.entries(LANGUAGE_LABELS)
                .map(([code, label]) => `<option value="${esc(code)}">${esc(label)}</option>`)
                .join("")}
            </datalist>
          </label>
          <label>版本／譯本標記
            <input type="text" id="loc-edition" value="${esc(inspection.editionLabel || "")}" placeholder="例如：原版、台版、文庫版" />
          </label>
        </div>
        <label>閱讀方向
          <select id="loc-direction">
            ${
              inspection.detectedDirection
                ? `<option value="auto" ${initialDir === "auto" ? "selected" : ""}>跟隨檔案 (${esc(inspection.detectedDirection)})</option>`
                : ""
            }
            <option value="vertical-rl" ${initialDir === "vertical-rl" ? "selected" : ""}>${DIRECTION_LABELS["vertical-rl"]}</option>
            <option value="horizontal-tb">${DIRECTION_LABELS["horizontal-tb"]}</option>
          </select>
        </label>
        ${
          !isTxt
            ? `<label>識別鍵 (ISBN / 出版 ID，選填或自動帶入)
                <input type="text" id="loc-identity" value="${esc(initialIdentityKey)}" placeholder="例如：isbn:978..." />
              </label>`
            : ""
        }
      </div>

      <div class="overlay-section" id="loc-candidates-box"></div>

      <div class="overlay-section">
        <label>
          <span class="label-with-tip">
            <span>入庫方式</span>
            <button type="button" class="info-tip-btn" id="btn-loc-rel-tip" aria-expanded="false" aria-controls="loc-rel-tip-panel" title="查看入庫方式說明">?</button>
          </span>
          <select id="loc-relation">
            ${exactHashMatch ? `<option value="reuse-source">沿用既有來源並更新路徑（保留原進度）</option>` : ""}
            <option value="separate">${RELATION_LABELS["separate"]}</option>
            ${
              ctx.works.length > 0
                ? `
                  <option value="same-edition">${RELATION_LABELS["same-edition"]}</option>
                  <option value="translation">${RELATION_LABELS["translation"]}</option>
                `
                : ""
            }
          </select>
        </label>
        <div class="info-tip-panel" id="loc-rel-tip-panel" hidden>
          <ul>
            <li><strong>沿用既有來源（保留進度）</strong>：檔案內容相同（例如改名或移動位置），僅更新檔案路徑並完整保留原進度。</li>
            <li><strong>獨立成書 · separate</strong>：在書架建立一部獨立作品；同一系列的不同冊數請選此項，再靠「系列名稱／卷數」自動歸組。</li>
            <li><strong>同一版本，另加來源 · same-edition</strong>：與書架既有作品為同一版本（例如同時有 Kindle 與本機 EPUB），合併在同一版本下並各自保存進度。</li>
            <li><strong>同一作品，另一譯本／版本 · translation</strong>：同一部作品的不同語言或譯本（例如日文原版與繁中譯本），在同一作品卡片下分列版本。</li>
          </ul>
        </div>
        ${
          ctx.works.length > 0
            ? `<label id="loc-target-wrap" style="display:none;">對應既有作品
                <select id="loc-target-work">${workOptions}</select>
              </label>`
            : ""
        }
        ${
          isPdf && !inspection.identityKey
            ? `<small class="meta">提示：缺少 ISBN 的 PDF 可於上方補充識別或手動指定所屬作品與版本。</small>`
            : ""
        }
      </div>

      <div class="row-actions" style="justify-content: space-between; margin-top: 4px;">
        ${
          isTxt
            ? `<button type="button" class="btn quiet" id="btn-check-txt-dup">檢查既有重複</button>`
            : `<span></span>`
        }
        <div class="row-actions">
          <button type="button" class="btn" id="btn-cancel-local-import">取消</button>
          <button type="submit" class="btn primary">加入書架並閱讀</button>
        </div>
      </div>
    </form>
  `;

  const inpTitle = dlg.querySelector("#loc-title") as HTMLInputElement;
  const inpAuthor = dlg.querySelector("#loc-author") as HTMLInputElement;
  const inpSeries = dlg.querySelector("#loc-series") as HTMLInputElement;
  const inpVolume = dlg.querySelector("#loc-volume") as HTMLInputElement;
  const inpLanguage = dlg.querySelector("#loc-language") as HTMLInputElement;
  const inpEdition = dlg.querySelector("#loc-edition") as HTMLInputElement;
  const inpIdentity = dlg.querySelector("#loc-identity") as HTMLInputElement | null;
  const selDir = dlg.querySelector("#loc-direction") as HTMLSelectElement;
  const selRel = dlg.querySelector("#loc-relation") as HTMLSelectElement;
  const targetWrap = dlg.querySelector("#loc-target-wrap") as HTMLElement | null;
  const selTarget = dlg.querySelector("#loc-target-work") as HTMLSelectElement | null;
  const candBox = dlg.querySelector("#loc-candidates-box") as HTMLElement;
  const btnRelTip = dlg.querySelector("#btn-loc-rel-tip") as HTMLButtonElement | null;
  const relTipPanel = dlg.querySelector("#loc-rel-tip-panel") as HTMLElement | null;

  btnRelTip?.addEventListener("click", (e) => {
    e.preventDefault();
    if (!relTipPanel) return;
    const nextHidden = !relTipPanel.hidden;
    relTipPanel.hidden = nextHidden;
    btnRelTip.setAttribute("aria-expanded", String(!nextHidden));
  });

  let chosenReuseSourceId: string | null = exactHashMatch?.sourceId ?? null;

  function syncTargetVisibility() {
    if (!targetWrap) return;
    const val = selRel.value;
    targetWrap.style.display = val === "same-edition" || val === "translation" ? "grid" : "none";
  }

  function renderCandidates() {
    if (candidates.length === 0) {
      candBox.innerHTML = "";
      return;
    }
    candBox.innerHTML = `
      <h3>偵測到可能相關的書庫記錄</h3>
      <div class="stack">
        ${candidates
          .map(
            (c, i) => `
          <div class="panel" style="padding: 10px 14px;">
            <div class="work-head" style="border-bottom: 0; padding-bottom: 4px;">
              <strong>《${esc(c.workTitle)}》${c.editionLabel ? ` · ${esc(c.editionLabel)}` : ""}</strong>
              <span class="badge ${c.kind === "exact-source-hash" ? "accent" : ""}">${esc(c.kind)}</span>
            </div>
            <p><small class="meta">${esc(c.reason)}</small></p>
            <div class="row-actions" style="margin-top: 6px;">
              ${
                c.sourceId && (c.kind === "exact-source-hash" || c.kind === "exact-identity-key" || isTxt)
                  ? `<button type="button" class="btn quiet btn-cand-reuse" data-idx="${i}">沿用此來源（保留進度）</button>`
                  : ""
              }
              <button type="button" class="btn quiet btn-cand-same" data-idx="${i}">歸入同一版本</button>
              <button type="button" class="btn quiet btn-cand-trans" data-idx="${i}">歸為另一譯本／版本</button>
            </div>
          </div>
        `,
          )
          .join("")}
      </div>
    `;

    candBox.querySelectorAll(".btn-cand-reuse").forEach((btn) => {
      btn.addEventListener("click", () => {
        const c = candidates[Number((btn as HTMLElement).dataset.idx)];
        if (!c?.sourceId) return;
        chosenReuseSourceId = c.sourceId;
        if (!selRel.querySelector('option[value="reuse-source"]')) {
          const opt = document.createElement("option");
          opt.value = "reuse-source";
          opt.textContent = `沿用《${c.workTitle}》原來源（保留原進度）`;
          selRel.prepend(opt);
        }
        selRel.value = "reuse-source";
        syncTargetVisibility();
      });
    });

    candBox.querySelectorAll(".btn-cand-same").forEach((btn) => {
      btn.addEventListener("click", () => {
        const c = candidates[Number((btn as HTMLElement).dataset.idx)];
        if (!c || !selTarget) return;
        chosenReuseSourceId = null;
        selRel.value = "same-edition";
        selTarget.value = c.workId;
        syncTargetVisibility();
      });
    });

    candBox.querySelectorAll(".btn-cand-trans").forEach((btn) => {
      btn.addEventListener("click", () => {
        const c = candidates[Number((btn as HTMLElement).dataset.idx)];
        if (!c || !selTarget) return;
        chosenReuseSourceId = null;
        selRel.value = "translation";
        selTarget.value = c.workId;
        syncTargetVisibility();
      });
    });
  }

  async function refreshCandidates() {
    const titleVal = inpTitle.value.trim();
    if (!titleVal) return;
    try {
      candidates = await ipc.matchLocalCandidates({
        providerId: inspection.providerId,
        fileHash: inspection.fileHash,
        identityKey: inpIdentity?.value.trim() || inspection.identityKey || null,
        title: titleVal,
        author: inpAuthor.value.trim() || null,
        editionLabel: inpEdition.value.trim() || null,
      });
      renderCandidates();
    } catch {
      // ignore transient match errors while typing
    }
  }

  let dupTimer: number | undefined;
  inpTitle.addEventListener("input", () => {
    window.clearTimeout(dupTimer);
    dupTimer = window.setTimeout(() => void refreshCandidates(), 260);
  });
  inpEdition.addEventListener("input", () => {
    window.clearTimeout(dupTimer);
    dupTimer = window.setTimeout(() => void refreshCandidates(), 260);
  });
  dlg.querySelector("#btn-check-txt-dup")?.addEventListener("click", () => {
    void refreshCandidates();
  });

  if (exactHashMatch) {
    selRel.value = "reuse-source";
  } else if (candidates.some((c) => c.kind === "exact-identity-key") && selTarget) {
    const idCand = candidates.find((c) => c.kind === "exact-identity-key")!;
    selRel.value = "same-edition";
    selTarget.value = idCand.workId;
  }
  syncTargetVisibility();
  renderCandidates();

  selRel.addEventListener("change", () => {
    if (selRel.value !== "reuse-source") {
      chosenReuseSourceId = null;
    }
    syncTargetVisibility();
  });

  dlg.querySelector("#btn-close-local-import")?.addEventListener("click", () => dlg.close());
  dlg.querySelector("#btn-cancel-local-import")?.addEventListener("click", () => dlg.close());

  dlg.querySelector("#form-local-import")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = inpTitle.value.trim();
    if (!title) return;
    const author = inpAuthor.value.trim();
    const seriesName = inpSeries.value.trim() || null;
    const volumeNumber = inpVolume.value.trim() || null;
    const language = inpLanguage.value.trim() || null;
    const editionLabel = inpEdition.value.trim() || null;
    const directionPref = selDir.value as ReadingDirection;
    const relVal = selRel.value;
    const isReuse = relVal === "reuse-source" && !!chosenReuseSourceId;
    const relation: SourceRelation = isReuse ? "separate" : (relVal as SourceRelation);
    const targetWorkId =
      !isReuse && (relation === "same-edition" || relation === "translation")
        ? selTarget?.value ?? null
        : null;

    const rawIdKey = inpIdentity?.value.trim() || inspection.identityKey || "";
    const identityKey = rawIdKey || `${inspection.providerId}:sha256:${inspection.fileHash.slice(0, 24)}`;

    try {
      const works = await ipc.upsertSourceAndPosition({
        sourceId: isReuse ? chosenReuseSourceId : undefined,
        targetWorkId,
        relation,
        providerId: inspection.providerId,
        identityKey,
        title,
        author,
        url: inspection.filePath,
        language,
        seriesName,
        volumeNumber,
        coverDataUrl: inspection.coverDataUrl ?? null,
        fileHash: inspection.fileHash,
        fileSize: inspection.fileSize,
        editionLabel,
        detectedDirection: inspection.detectedDirection ?? null,
        directionPref,
        position: null,
      });

      const allPairs = works.flatMap((w) =>
        w.editions.flatMap((ed) => ed.sources.map((s) => ({ w, s }))),
      );
      const matched =
        (chosenReuseSourceId && allPairs.find((p) => p.s.sourceId === chosenReuseSourceId)) ||
        allPairs.find((p) => p.s.fileHash === inspection.fileHash && p.s.url === inspection.filePath) ||
        allPairs.find((p) => p.s.identityKey === identityKey);

      dlg.close();
      if (matched) {
        ctx.onImported(works, matched.s, matched.w);
      } else {
        ctx.onNotice(`✓ 已加入《${title}》`);
      }
    } catch (err) {
      alert(`加入書架失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  dlg.showModal();
}
