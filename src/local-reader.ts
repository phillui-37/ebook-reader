import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {
  captureFirstVisibleAnchor,
  findAnchorNode,
  parseEpubCfiSpineIndex,
  type AnchorCapture,
  type ResolvedAnchor,
} from "./epub-cfi";
import { ipc, isTauri } from "./ipc";
import { DIRECTION_LABELS, esc, WORK_STATUS_LABELS } from "./presets";
import type {
  EpubChapterPayload,
  LocalBookOpenResult,
  ReaderFontFamily,
  ReadingDirection,
  SourcePosition,
  SourceRecord,
  SpreadMode,
  WorkStatus,
  WorkSummary,
  ReaderSettings,
} from "./types";
import { BookPaginationModel, resolvePairedImageSpread } from "./pagination";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface LocalReaderCallbacks {
  onWorksUpdated: (works: WorkSummary[]) => void;
  onExit: () => void;
  onNotice: (msg: string) => void;
  settings: ReaderSettings;
  onSettingsUpdated: (settings: ReaderSettings) => void;
}

type SpreadPref = "auto" | "single" | "paired";

export class LocalReaderController {
  private root: HTMLElement;
  private dlgTools: HTMLDialogElement;
  private callbacks: LocalReaderCallbacks;

  private openResult: LocalBookOpenResult | null = null;
  private directionPref: ReadingDirection = "vertical-rl";
  private spreadPref: SpreadPref = "auto";
  private settings: ReaderSettings;
  private pagination: BookPaginationModel | null = null;
  private fontSize = 19;

  private spineIndex = 0;
  private pairedSpineIndices: number[] = [0];
  private sectionIndex = 0;
  private currentChapter: EpubChapterPayload | null = null;
  private activeAnchor: AnchorCapture | null = null;
  private recoveryBanner: string | null = null;

  private pdfDoc: pdfjsLib.PDFDocumentProxy | null = null;
  private pdfPage = 1;
  private pdfNumPages = 1;
  private pdfRatio = 0;
  private pdfSnippet = "";
  private pdfRenderToken = 0;

  private pageStride = 400;
  private spreadStride = 400;
  private colGap = 36;
  private isPairedNow = false;
  private totalPages = 1;
  private currentPage = 1;

  private resizeObserver: ResizeObserver | null = null;
  private lastStageSize = { w: 0, h: 0 };
  private saveTimer: number | undefined;
  private destroyed = false;

  private viewportEl: HTMLElement | null = null;
  private contentEl: HTMLElement | null = null;
  private stageEl: HTMLElement | null = null;

  constructor(
    root: HTMLElement,
    dlgTools: HTMLDialogElement,
    callbacks: LocalReaderCallbacks,
  ) {
    this.root = root;
    this.dlgTools = dlgTools;
    this.callbacks = callbacks;
    this.settings = { ...callbacks.settings };
    this.fontSize = this.settings.fontSize;
  }

  async mount(source: SourceRecord): Promise<void> {
    this.destroyed = false;
    this.root.innerHTML = `<div class="local-stage"><p class="meta">正在開啟《${esc(source.title)}》…</p></div>`;
    try {
      const opened = await ipc.openLocalBook(source.sourceId);
      if (this.destroyed) return;
      this.openResult = opened;
      this.callbacks.onWorksUpdated(await this.refreshWorkInState(opened.work));

      this.directionPref = opened.source.directionPref || (opened.detectedDirection ? "auto" : "vertical-rl");
      const savedPos = opened.source.position;
      if (savedPos?.spreadMode === "single" || savedPos?.spreadMode === "paired") {
        // Keep auto by default so rotating/resizing between phone and tablet still adapts unless changed in session.
      }

      if (opened.fileMissing) {
        this.renderMissingFile();
        return;
      }

      if (opened.contentChanged) {
        this.recoveryBanner = "偵測到此檔案內容已變更，正在比對文字錨點與原位置…";
      }

      await this.initializeFormatState();
    } catch (err) {
      this.root.innerHTML = `
        <div class="local-stage">
          <div class="panel" style="max-width: 34rem;">
            <h2 class="serif">無法開啟本機書籍</h2>
            <p class="alert">${esc(err instanceof Error ? err.message : String(err))}</p>
            <div class="row-actions" style="margin-top: 12px;">
              <button type="button" class="btn primary" id="btn-local-err-back">← 返回書架</button>
            </div>
          </div>
        </div>
      `;
      this.root.querySelector("#btn-local-err-back")?.addEventListener("click", () => this.callbacks.onExit());
    }
  }

  destroy(): void {
    this.destroyed = true;
    window.clearTimeout(this.saveTimer);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    window.removeEventListener("keydown", this.onKeyDown);
    void this.pdfDoc?.loadingTask?.destroy();
    this.pdfDoc = null;
  }

  private async refreshWorkInState(work: WorkSummary): Promise<WorkSummary[]> {
    const boot = await ipc.getBootstrapState();
    const list = boot.works.map((w) => (w.workId === work.workId ? work : w));
    return list;
  }

  private async persistSettings(): Promise<void> {
    const boot = await ipc.saveReaderSettings(this.settings);
    this.callbacks.onSettingsUpdated(boot.settings);
    this.settings = { ...boot.settings };
  }

  private effectiveDirection(): "vertical-rl" | "horizontal-tb" {
    if (this.directionPref === "vertical-rl" || this.directionPref === "horizontal-tb") {
      return this.directionPref;
    }
    const chDir = this.currentChapter?.detectedDirection;
    if (chDir === "vertical-rl" || chDir === "horizontal-tb") return chDir;
    const det = this.openResult?.detectedDirection ?? this.openResult?.source.detectedDirection;
    if (det === "vertical-rl" || det === "horizontal-tb") return det;
    return "vertical-rl";
  }

  private async initializeFormatState(): Promise<void> {
    if (!this.openResult) return;
    const { format, source } = this.openResult;
    const pos = source.position;

    if (format === "epub") {
      this.pagination = new BookPaginationModel((this.openResult.epub?.spine ?? []).map((item) => ({
        index: item.index, charCount: item.charCount, isImageOnly: item.isImageOnly,
      })));
      const cfiSpine = parseEpubCfiSpineIndex(pos?.epubCfi);
      const posChapterIdx = pos?.chapterId ? Number.parseInt(pos.chapterId, 10) : NaN;
      const totalSpine = this.openResult.epub?.spine.length ?? 1;
      const rawIdx = cfiSpine ?? (Number.isFinite(posChapterIdx) ? posChapterIdx : 0);
      this.spineIndex = Math.max(0, Math.min(Math.max(0, totalSpine - 1), rawIdx));
      await this.renderShellAndLoadReflowable(pos ?? null, false);
    } else if (format === "txt") {
      const sections = this.openResult.txt?.sections ?? [];
      this.pagination = new BookPaginationModel(sections.map((item) => ({
        index: item.index, charCount: item.charEnd - item.charStart, isImageOnly: false,
      })));
      let targetSec = 0;
      if (pos?.chapterId) {
        const parsedSec = Number.parseInt(pos.chapterId, 10);
        if (Number.isFinite(parsedSec) && parsedSec >= 0 && parsedSec < sections.length) {
          targetSec = parsedSec;
        }
      }
      if (typeof pos?.charOffset === "number" && pos.precision === "txt-offset") {
        const byOffset = sections.findIndex(
          (s) => pos.charOffset! >= s.charStart && pos.charOffset! <= s.charEnd,
        );
        if (byOffset >= 0) targetSec = byOffset;
      }
      this.sectionIndex = Math.max(0, targetSec);
      await this.renderShellAndLoadReflowable(pos ?? null, false);
    } else {
      await this.initPdfReader(pos ?? null);
    }

    window.addEventListener("keydown", this.onKeyDown);
  }

  private renderMissingFile(): void {
    if (!this.openResult) return;
    const { source } = this.openResult;
    this.root.innerHTML = `
      <div class="local-stage">
        <div class="panel" style="max-width: 36rem;">
          <h2 class="serif">找不到本機書檔</h2>
          <p class="meta">原路徑：<code>${esc(source.url)}</code></p>
          <p>檔案可能已被移動、重新命名或位於尚未掛載的同步資料夾。重新指定檔案位置後，原本的續讀進度會完整保留。</p>
          <div class="inline" style="margin-top: 12px;">
            <label>新檔案路徑
              <input type="text" id="relink-path-input" value="${esc(source.url)}" />
            </label>
            <button type="button" class="btn" id="btn-relink-browse">選擇檔案…</button>
          </div>
          <div class="row-actions" style="margin-top: 14px; justify-content: space-between;">
            <button type="button" class="btn quiet" id="btn-missing-back">← 返回書架</button>
            <button type="button" class="btn primary" id="btn-relink-apply">套用新路徑並繼續閱讀</button>
          </div>
        </div>
      </div>
    `;
    const inp = this.root.querySelector("#relink-path-input") as HTMLInputElement;
    this.root.querySelector("#btn-missing-back")?.addEventListener("click", () => this.callbacks.onExit());
    this.root.querySelector("#btn-relink-browse")?.addEventListener("click", async () => {
      if (isTauri) {
        const picked = await ipc.pickLocalBookFile();
        if (picked) inp.value = picked;
      }
    });
    this.root.querySelector("#btn-relink-apply")?.addEventListener("click", async () => {
      const nextPath = inp.value.trim();
      if (!nextPath) return;
      try {
        const relinked = await ipc.relinkLocalSourceFile(source.sourceId, nextPath);
        this.openResult = relinked;
        if (relinked.fileMissing) {
          this.renderMissingFile();
          return;
        }
        this.recoveryBanner = relinked.contentChanged
          ? "已重新連結檔案（內容雜湊與前版不同），正在嘗試定位至原讀處…"
          : "✓ 已重新連結檔案並保留原進度";
        await this.initializeFormatState();
      } catch (err) {
        alert(`重新連結失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  private renderReaderChrome(chapterLabel: string): void {
    const bannerHtml = this.recoveryBanner
      ? `<div class="local-banner" id="local-recovery-banner">
           <span>${esc(this.recoveryBanner)}</span>
           <button type="button" class="btn quiet" id="btn-dismiss-banner" style="min-height:32px;padding:2px 8px;">關閉</button>
         </div>`
      : "";

    this.root.innerHTML = `
      <div class="local-reader-wrap">
        ${bannerHtml}
        <header class="local-zen-top" data-reader-chrome>
          <span class="local-chapter-label serif" id="local-chapter-label">${esc(chapterLabel)}</span>
          <button type="button" class="btn quiet local-tools-btn" id="btn-local-tools">閱讀工具</button>
        </header>
        <div class="local-stage" id="local-stage">
          <div class="local-viewport" id="local-viewport">
            <div class="local-content" id="local-content"></div>
            <div class="local-spine-line" id="local-spine-line" aria-hidden="true"></div>
          </div>
        </div>
        <footer class="local-zen-bottom" data-reader-chrome>
          <button type="button" class="btn quiet" id="btn-page-left" aria-label="向左翻頁">‹</button>
          <span class="meta mono" id="local-page-indicator">1 / 1</span>
          <button type="button" class="btn quiet" id="btn-page-right" aria-label="向右翻頁">›</button>
        </footer>
      </div>
    `;

    this.stageEl = this.root.querySelector("#local-stage");
    this.viewportEl = this.root.querySelector("#local-viewport");
    this.contentEl = this.root.querySelector("#local-content");

    this.root.querySelector("#btn-dismiss-banner")?.addEventListener("click", () => {
      this.recoveryBanner = null;
      this.root.querySelector("#local-recovery-banner")?.remove();
    });
    this.root.querySelector("#btn-local-tools")?.addEventListener("click", () => this.openToolsDialog());

    this.root.querySelector("#btn-page-left")?.addEventListener("click", () => {
      const dir = this.effectiveDirection();
      if (dir === "vertical-rl") void this.turnPage(1);
      else void this.turnPage(-1);
    });
    this.root.querySelector("#btn-page-right")?.addEventListener("click", () => {
      const dir = this.effectiveDirection();
      if (dir === "vertical-rl") void this.turnPage(-1);
      else void this.turnPage(1);
    });

    this.resizeObserver?.disconnect();
    if (this.stageEl) {
      this.lastStageSize = { w: this.stageEl.clientWidth, h: this.stageEl.clientHeight };
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.stageEl || this.destroyed) return;
        const w = this.stageEl.clientWidth;
        const h = this.stageEl.clientHeight;
        if (Math.abs(w - this.lastStageSize.w) < 2 && Math.abs(h - this.lastStageSize.h) < 2) {
          return;
        }
        this.lastStageSize = { w, h };
        void this.handleReflowResize();
      });
      this.resizeObserver.observe(this.stageEl);
    }
  }

  private computePairedState(): boolean {
    const W = Math.max(300, this.stageEl?.clientWidth ?? window.innerWidth);
    return this.spreadPref === "paired" || (this.spreadPref === "auto" && W >= 600);
  }

  private async renderShellAndLoadReflowable(
    initialPos: SourcePosition | null,
    jumpToLastPage: boolean,
  ): Promise<void> {
    if (!this.openResult) return;
    if (!this.stageEl || !this.contentEl) {
      this.renderReaderChrome(this.openResult.source.title);
    }

    if (this.openResult.format === "epub") {
      const spine = this.openResult.epub?.spine ?? [];
      const pairedNow = this.computePairedState();
      const indices = resolvePairedImageSpread(spine, this.spineIndex, pairedNow);
      this.pairedSpineIndices = indices;
      this.spineIndex = indices[0] ?? this.spineIndex;

      if (indices.length === 2) {
        const [rightCh, leftCh] = await Promise.all([
          ipc.loadEpubChapter(this.openResult.source.sourceId, indices[0]),
          ipc.loadEpubChapter(this.openResult.source.sourceId, indices[1]),
        ]);
        if (this.destroyed || !this.contentEl) return;
        this.currentChapter = rightCh;
        const lbl = this.root.querySelector("#local-chapter-label");
        if (lbl) lbl.textContent = rightCh.title || `第 ${indices[0] + 1}–${indices[1] + 1} 節`;
        const dir = this.effectiveDirection();
        this.contentEl.classList.add("epub-image-stage");
        this.contentEl.innerHTML = `
          <div class="epub-image-spread ${dir === "vertical-rl" ? "rtl" : "ltr"}">
            <div class="epub-image-pane">${rightCh.html}</div>
            <div class="epub-image-pane">${leftCh.html}</div>
          </div>
        `;
      } else {
        const chapter = await ipc.loadEpubChapter(this.openResult.source.sourceId, this.spineIndex);
        if (this.destroyed || !this.contentEl) return;
        this.currentChapter = chapter;
        const lbl = this.root.querySelector("#local-chapter-label");
        if (lbl) lbl.textContent = chapter.title || `第 ${this.spineIndex + 1} 節`;
        this.contentEl.classList.toggle("epub-image-stage", chapter.isImageOnly);
        this.contentEl.innerHTML = chapter.isImageOnly
          ? `<div class="epub-image-single">${chapter.html}</div>`
          : `<div class="chapter-body">${chapter.html}</div>`;
      }
    } else if (this.openResult.format === "txt") {
      this.pairedSpineIndices = [this.sectionIndex];
      const sections = this.openResult.txt?.sections ?? [];
      const sec = sections[this.sectionIndex] ?? sections[0];
      const lbl = this.root.querySelector("#local-chapter-label");
      if (lbl) lbl.textContent = sec?.title || this.openResult.source.title;
      if (this.contentEl && sec) {
        this.contentEl.classList.remove("epub-image-stage");
        this.contentEl.innerHTML = `
          <h1 class="chapter-heading serif">${esc(sec.title)}</h1>
          <div class="chapter-body">
            ${sec.paragraphs
              .map((p) => `<p data-para-idx="${p.index}" data-char-start="${p.charStart}">${esc(p.text)}</p>`)
              .join("")}
          </div>
        `;
      }
    }

    this.applyReflowLayout();

    if (jumpToLastPage) {
      this.scrollToPageIndex(this.totalPages - 1);
    } else if (initialPos) {
      const resolved = findAnchorNode(
        this.contentEl!,
        initialPos,
        Boolean(this.openResult.contentChanged),
      );
      if (resolved) {
        this.scrollToResolvedAnchor(resolved);
        if (this.openResult.contentChanged) {
          this.recoveryBanner =
            resolved.level === "exact-cfi"
              ? "檔案內容已變更，但原 CFI 與首行文字仍符合，已回到原閱讀位置。"
              : resolved.level === "snippet-match"
                ? "檔案內容已變更，已依首行文字片段重新定位至相符段落。"
                : resolved.level === "offset-match"
                  ? "檔案內容已變更，未能比對原句，已依段落／字位偏移恢復鄰近位置。"
                  : "檔案內容變動較大，已回到該章節開頭。";
          this.updateBannerText();
        }
      } else {
        this.scrollToPageIndex(0);
      }
    } else {
      this.scrollToPageIndex(0);
    }

    this.captureAndScheduleSave(true);
  }

  private updateBannerText(): void {
    const existing = this.root.querySelector("#local-recovery-banner span");
    if (existing && this.recoveryBanner) {
      existing.textContent = this.recoveryBanner;
    }
  }

  private applyReflowLayout(): void {
    if (!this.stageEl || !this.viewportEl || !this.contentEl) return;
    const dir = this.effectiveDirection();
    this.contentEl.style.fontFamily = this.settings.fontFamily === "sans" ? "var(--sans)" : "var(--serif)";
    const W = Math.max(300, this.stageEl.clientWidth);
    const H = Math.max(260, this.stageEl.clientHeight);

    this.isPairedNow = this.computePairedState();

    const spineLine = this.root.querySelector("#local-spine-line") as HTMLElement | null;

    if (this.openResult?.format === "epub" && this.currentChapter?.isImageOnly) {
      this.viewportEl.dataset.dir = dir;
      this.viewportEl.dataset.paired = this.pairedSpineIndices.length === 2 ? "true" : "false";
      this.contentEl.dataset.dir = dir;
      if (spineLine) spineLine.style.display = "none";

      this.viewportEl.style.width = `${W}px`;
      this.viewportEl.style.height = `${H}px`;
      this.viewportEl.style.writingMode = "horizontal-tb";
      this.viewportEl.scrollLeft = 0;

      this.contentEl.style.writingMode = "horizontal-tb";
      this.contentEl.style.width = `${W}px`;
      this.contentEl.style.height = `${H}px`;
      this.contentEl.style.columnWidth = "auto";
      this.contentEl.style.columnGap = "0";
      this.contentEl.style.padding = "0";

      const spreadEl = this.contentEl.querySelector(".epub-image-spread");
      if (spreadEl) {
        spreadEl.classList.toggle("rtl", dir === "vertical-rl");
        spreadEl.classList.toggle("ltr", dir !== "vertical-rl");
      }

      this.pageStride = W;
      this.spreadStride = W;
      this.totalPages = 1;
      this.currentPage = 1;
      for (const idx of this.pairedSpineIndices) {
        this.pagination?.recordMeasuredPages(idx, 1);
      }
      this.updatePageIndicator();
      return;
    }

    const gutter = this.isPairedNow ? 36 : 0;
    const marginX = Math.max(16, Math.min(44, Math.round(W * 0.04)));
    const marginY = Math.max(14, Math.min(34, Math.round(H * 0.04)));
    const rawPageW = this.isPairedNow
      ? Math.floor((W - marginX * 2 - gutter) / 2)
      : Math.floor(W - marginX * 2);
    const pageH = Math.max(200, H - marginY * 2);

    this.viewportEl.dataset.dir = dir;
    this.viewportEl.dataset.paired = this.isPairedNow ? "true" : "false";
    this.contentEl.dataset.dir = dir;

    if (spineLine) {
      spineLine.style.display = this.isPairedNow ? "block" : "none";
    }

    if (dir === "vertical-rl") {
      const linePitch = Math.round(this.fontSize * 1.85);
      const linesPerPage = Math.max(4, Math.floor(rawPageW / linePitch));
      this.pageStride = linesPerPage * linePitch;
      this.spreadStride = this.isPairedNow ? this.pageStride * 2 : this.pageStride;

      this.viewportEl.style.width = `${this.spreadStride}px`;
      this.viewportEl.style.height = `${pageH}px`;
      this.viewportEl.style.writingMode = "vertical-rl";

      this.contentEl.style.writingMode = "vertical-rl";
      this.contentEl.style.fontSize = `${this.fontSize}px`;
      this.contentEl.style.lineHeight = `${linePitch}px`;
      this.contentEl.style.setProperty("--line-pitch", `${linePitch}px`);
      this.contentEl.style.height = `${pageH}px`;
      this.contentEl.style.width = "auto";
      this.contentEl.style.columnWidth = "auto";
      this.contentEl.style.columnGap = "0";
      this.contentEl.style.padding = "0";

      const sw = Math.max(this.pageStride, this.contentEl.scrollWidth);
      this.totalPages = Math.max(1, Math.ceil(sw / this.pageStride));
    } else {
      const pageW = Math.max(220, rawPageW);
      this.colGap = this.isPairedNow ? gutter : 36;
      this.pageStride = pageW + this.colGap;
      this.spreadStride = this.isPairedNow ? this.pageStride * 2 : this.pageStride;

      const vpWidth = this.isPairedNow ? pageW * 2 + this.colGap : pageW;
      this.viewportEl.style.width = `${vpWidth}px`;
      this.viewportEl.style.height = `${pageH}px`;
      this.viewportEl.style.writingMode = "horizontal-tb";

      this.contentEl.style.writingMode = "horizontal-tb";
      this.contentEl.style.fontSize = `${this.fontSize}px`;
      this.contentEl.style.lineHeight = "1.85";
      this.contentEl.style.height = `${pageH}px`;
      this.contentEl.style.width = `${vpWidth}px`;
      this.contentEl.style.columnWidth = `${pageW}px`;
      this.contentEl.style.columnGap = `${this.colGap}px`;
      this.contentEl.style.columnFill = "auto";
      this.contentEl.style.padding = "0";

      const sw = Math.max(vpWidth, this.contentEl.scrollWidth);
      this.totalPages = Math.max(1, Math.round((sw + this.colGap) / this.pageStride));
    }

    if (this.pagination) this.pagination.recordMeasuredPages(
      this.openResult?.format === "txt" ? this.sectionIndex : this.spineIndex,
      this.totalPages,
    );
    this.updatePageIndicator();
  }

  private scrollToResolvedAnchor(resolved: ResolvedAnchor): void {
    if (!this.viewportEl || !this.contentEl) return;
    const range = document.createRange();
    const off = Math.max(0, Math.min(resolved.node.data.length - 1, resolved.offset));
    range.setStart(resolved.node, off);
    range.setEnd(resolved.node, Math.min(resolved.node.data.length, off + 1));
    const charRect = range.getClientRects()[0] || range.getBoundingClientRect();
    const vpRect = this.viewportEl.getBoundingClientRect();
    const contentRect = this.contentEl.getBoundingClientRect();
    const dir = this.effectiveDirection();

    if (dir === "vertical-rl") {
      const distFromRight = Math.max(0, contentRect.right - charRect.right);
      const rawPage = Math.max(0, Math.floor(distFromRight / this.pageStride));
      this.scrollToPageIndex(rawPage);
    } else {
      const distFromLeft = Math.max(0, charRect.left - contentRect.left);
      const rawPage = Math.max(0, Math.floor(distFromLeft / this.pageStride));
      this.scrollToPageIndex(rawPage);
    }
    void vpRect;
  }

  private scrollToPageIndex(pageIdxZeroBased: number): void {
    if (!this.viewportEl || !this.contentEl) return;
    const clampedPage = Math.max(0, Math.min(this.totalPages - 1, pageIdxZeroBased));
    const alignedPage = this.isPairedNow ? clampedPage - (clampedPage % 2) : clampedPage;
    const dir = this.effectiveDirection();
    const vpRect = this.viewportEl.getBoundingClientRect();
    const contentRect = this.contentEl.getBoundingClientRect();

    if (dir === "vertical-rl") {
      const targetOffsetFromRight = alignedPage * this.pageStride;
      const desiredContentRight = vpRect.right + targetOffsetFromRight;
      const delta = contentRect.right - desiredContentRight;
      this.viewportEl.scrollLeft += delta;
    } else {
      const targetOffsetFromLeft = alignedPage * this.pageStride;
      const desiredContentLeft = vpRect.left - targetOffsetFromLeft;
      const delta = desiredContentLeft - contentRect.left;
      this.viewportEl.scrollLeft -= delta;
    }

    this.currentPage = alignedPage + 1;
    this.updatePageIndicator();
  }

  private getCurrentZeroBasedPage(): number {
    if (!this.viewportEl || !this.contentEl) return 0;
    const dir = this.effectiveDirection();
    const vpRect = this.viewportEl.getBoundingClientRect();
    const contentRect = this.contentEl.getBoundingClientRect();
    const offset =
      dir === "vertical-rl"
        ? Math.max(0, contentRect.right - vpRect.right)
        : Math.max(0, vpRect.left - contentRect.left);
    return Math.max(0, Math.min(this.totalPages - 1, Math.round(offset / this.pageStride)));
  }

  private updatePageIndicator(): void {
    const ind = this.root.querySelector("#local-page-indicator");
    if (!ind || !this.openResult) return;
    if (this.openResult.format === "pdf") {
      const rightPage = this.isPairedNow && this.pdfPage + 1 <= this.pdfNumPages
        ? `${this.pdfPage}–${this.pdfPage + 1}`
        : `${this.pdfPage}`;
      ind.textContent = `第 ${rightPage} / ${this.pdfNumPages} 頁`;
      return;
    }
    const pageLabel =
      this.isPairedNow && this.currentPage + 1 <= this.totalPages
        ? `${this.currentPage}–${this.currentPage + 1}`
        : `${this.currentPage}`;
    const itemIndex = this.openResult.format === "txt" ? this.sectionIndex : this.spineIndex;
    const spanPages =
      this.openResult.format === "epub" && this.currentChapter?.isImageOnly
        ? this.pairedSpineIndices.length
        : this.isPairedNow && this.currentPage < this.totalPages
          ? 2
          : 1;
    const range = this.pagination?.getBookPageRange(itemIndex, this.currentPage, spanPages);
    ind.textContent = range
      ? `第 ${range.bookStartPage}${range.bookEndPage !== range.bookStartPage ? `–${range.bookEndPage}` : ""} / ${range.bookTotalPages} 頁 · ${range.percent}%`
      : `${pageLabel} / ${this.totalPages}`;
  }

  private async turnPage(deltaSpreads: 1 | -1): Promise<void> {
    if (!this.openResult) return;
    if (this.openResult.format === "pdf") {
      const step = this.isPairedNow ? 2 : 1;
      const next = Math.max(1, Math.min(this.pdfNumPages, this.pdfPage + deltaSpreads * step));
      if (next !== this.pdfPage) {
        this.pdfPage = this.isPairedNow ? next - ((next - 1) % 2) : next;
        this.pdfRatio = 0;
        await this.renderPdfSpread();
        this.scheduleSave();
      }
      return;
    }

    const curZero = this.getCurrentZeroBasedPage();
    const stepPages = this.isPairedNow ? 2 : 1;
    const nextZero = curZero + deltaSpreads * stepPages;

    if (nextZero >= this.totalPages) {
      if (this.openResult.format === "epub") {
        const totalSpine = this.openResult.epub?.spine.length ?? 1;
        const lastIdx = this.pairedSpineIndices[this.pairedSpineIndices.length - 1] ?? this.spineIndex;
        if (lastIdx + 1 < totalSpine) {
          this.spineIndex = lastIdx + 1;
          await this.renderShellAndLoadReflowable(null, false);
        }
      } else if (this.openResult.format === "txt") {
        const totalSecs = this.openResult.txt?.sections.length ?? 1;
        if (this.sectionIndex + 1 < totalSecs) {
          this.sectionIndex += 1;
          await this.renderShellAndLoadReflowable(null, false);
        }
      }
      return;
    }

    if (nextZero < 0) {
      if (this.openResult.format === "epub") {
        const firstIdx = this.pairedSpineIndices[0] ?? this.spineIndex;
        if (firstIdx > 0) {
          this.spineIndex = firstIdx - 1;
          await this.renderShellAndLoadReflowable(null, true);
          return;
        }
      }
      if (this.openResult.format === "txt" && this.sectionIndex > 0) {
        this.sectionIndex -= 1;
        await this.renderShellAndLoadReflowable(null, true);
      } else {
        this.scrollToPageIndex(0);
        this.captureAndScheduleSave(false);
      }
      return;
    }

    this.scrollToPageIndex(nextZero);
    this.captureAndScheduleSave(false);
  }

  private async handleReflowResize(): Promise<void> {
    if (!this.openResult) return;
    if (this.openResult.format === "pdf") {
      await this.renderPdfSpread();
      return;
    }
    if (!this.viewportEl || !this.contentEl) return;
    if (this.openResult.format === "epub" && this.currentChapter?.isImageOnly) {
      const nextPaired = this.computePairedState();
      const nextIndices = resolvePairedImageSpread(
        this.openResult.epub?.spine ?? [],
        this.spineIndex,
        nextPaired,
      );
      if (nextIndices.join(",") !== this.pairedSpineIndices.join(",")) {
        await this.renderShellAndLoadReflowable(null, false);
        return;
      }
      this.applyReflowLayout();
      return;
    }

    const preAnchor =
      captureFirstVisibleAnchor(
        this.viewportEl,
        this.contentEl,
        this.effectiveDirection(),
        this.spineIndex,
        this.isPairedNow,
      ) ?? this.activeAnchor;

    this.pagination?.resetMeasurements();
    this.applyReflowLayout();

    if (preAnchor) {
      const pos = this.anchorToTempPosition(preAnchor);
      const resolved = findAnchorNode(this.contentEl, pos, false);
      if (resolved) {
        this.scrollToResolvedAnchor(resolved);
      }
    }
    this.captureAndScheduleSave(false);
  }

  private anchorToTempPosition(anchor: AnchorCapture): SourcePosition {
    const isTxt = this.openResult?.format === "txt";
    return {
      chapterId: String(isTxt ? this.sectionIndex : this.spineIndex),
      chapterTitle: null,
      url: this.openResult?.source.url ?? null,
      paragraphIndex: anchor.paragraphIndex,
      charOffset: isTxt ? anchor.globalCharOffset : anchor.charOffset,
      firstLineSnippet: anchor.firstLineSnippet,
      epubCfi: isTxt ? null : anchor.epubCfi,
      precision: isTxt ? "txt-offset" : "epub-cfi",
      direction: this.effectiveDirection(),
      spreadMode: this.isPairedNow ? "paired" : "single",
      updatedAt: new Date().toISOString(),
    };
  }

  private captureAndScheduleSave(immediate: boolean): void {
    if (!this.viewportEl || !this.contentEl || !this.openResult) return;
    if (this.openResult.format === "pdf") {
      if (immediate) void this.persistCurrentPosition();
      else this.scheduleSave();
      return;
    }
    const captured = captureFirstVisibleAnchor(
      this.viewportEl,
      this.contentEl,
      this.effectiveDirection(),
      this.spineIndex,
      this.isPairedNow,
    );
    if (captured) {
      this.activeAnchor = captured;
    }
    if (immediate) {
      void this.persistCurrentPosition();
    } else {
      this.scheduleSave();
    }
  }

  private scheduleSave(): void {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      void this.persistCurrentPosition();
    }, 320);
  }

  private buildCurrentSourcePosition(): SourcePosition | null {
    if (!this.openResult) return null;
    const nowIso = new Date().toISOString();
    const dir = this.effectiveDirection();
    const spreadMode: SpreadMode = this.isPairedNow ? "paired" : "single";
    const contentHash = this.openResult.currentHash ?? this.openResult.source.fileHash ?? null;

    if (this.openResult.format === "pdf") {
      return {
        chapterId: String(this.pdfPage),
        chapterTitle: `第 ${this.pdfPage} 頁`,
        url: this.openResult.source.url,
        firstLineSnippet: this.pdfSnippet || null,
        pageNumber: this.pdfPage,
        pageRatio: this.pdfRatio,
        contentHash,
        precision: "pdf-page",
        direction: dir,
        spreadMode,
        updatedAt: nowIso,
      };
    }

    const isTxt = this.openResult.format === "txt";
    const anchor = this.activeAnchor;
    return {
      chapterId: String(isTxt ? this.sectionIndex : this.spineIndex),
      chapterTitle: isTxt
        ? this.openResult.txt?.sections[this.sectionIndex]?.title ?? null
        : this.currentChapter?.title ?? null,
      url: this.openResult.source.url,
      paragraphIndex: anchor?.paragraphIndex ?? 0,
      charOffset: isTxt ? (anchor?.globalCharOffset ?? 0) : (anchor?.charOffset ?? 0),
      firstLineSnippet: anchor?.firstLineSnippet ?? null,
      epubCfi: isTxt ? null : (anchor?.epubCfi ?? null),
      contentHash,
      precision: isTxt ? "txt-offset" : "epub-cfi",
      direction: dir,
      spreadMode,
      updatedAt: nowIso,
    };
  }

  private async persistCurrentPosition(): Promise<void> {
    if (!this.openResult || this.destroyed) return;
    const pos = this.buildCurrentSourcePosition();
    if (!pos) return;
    try {
      const works = await ipc.saveLocalPosition(
        this.openResult.source.sourceId,
        pos,
        this.directionPref,
      );
      this.callbacks.onWorksUpdated(works);
      const updatedSrc = works
        .flatMap((w) => w.editions.flatMap((e) => e.sources))
        .find((s) => s.sourceId === this.openResult?.source.sourceId);
      if (updatedSrc && this.openResult) {
        this.openResult.source = updatedSrc;
      }
    } catch (err) {
      console.warn("saveLocalPosition failed:", err);
    }
  }

  // -----------------------------------------------------------------------------------------------
  // PDF Renderer (pdfjs-dist)
  // -----------------------------------------------------------------------------------------------

  private async initPdfReader(savedPos: SourcePosition | null): Promise<void> {
    if (!this.openResult) return;
    this.renderReaderChrome(this.openResult.source.title);

    const bytes = await ipc.readLocalBookBytes(this.openResult.source.sourceId);
    if (this.destroyed) return;

    if (bytes.byteLength === 0) {
      // Browser preview mock path
      this.pdfNumPages = this.openResult.pdfPageCount ?? 1;
      this.pdfPage = Math.max(1, Math.min(this.pdfNumPages, savedPos?.pageNumber ?? 1));
      this.pdfRatio = savedPos?.pageRatio ?? 0;
      await this.renderPdfSpread();
      return;
    }

    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(bytes) });
    this.pdfDoc = await loadingTask.promise;
    if (this.destroyed) return;

    this.pdfNumPages = Math.max(1, this.pdfDoc.numPages);
    const requestedPage = savedPos?.pageNumber ?? 1;
    if (this.openResult.contentChanged && requestedPage > this.pdfNumPages) {
      this.recoveryBanner = `檔案頁數變更（原第 ${requestedPage} 頁，現共 ${this.pdfNumPages} 頁），已移至最後一頁。`;
      this.updateBannerText();
    }
    this.pdfPage = Math.max(1, Math.min(this.pdfNumPages, requestedPage));
    this.pdfRatio = savedPos?.pageRatio ?? 0;

    await this.renderPdfSpread();
    void this.ensurePdfCoverThumbnail();
    this.scheduleSave();
  }

  private async ensurePdfCoverThumbnail(): Promise<void> {
    if (!this.pdfDoc || !this.openResult || this.openResult.work.coverDataUrl || this.destroyed) {
      return;
    }
    try {
      const page1 = await this.pdfDoc.getPage(1);
      if (this.destroyed) return;
      const baseVp = page1.getViewport({ scale: 1 });
      const scale = Math.min(1.5, 240 / Math.max(1, baseVp.width));
      const vp = page1.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) return;
      await page1.render({ canvasContext: ctx2d, canvas, viewport: vp }).promise;
      if (this.destroyed || !this.openResult) return;
      const dataUrl = canvas.toDataURL("image/jpeg", 0.78);
      const works = await ipc.saveWorkCover(this.openResult.work.workId, dataUrl);
      this.openResult.work.coverDataUrl = dataUrl;
      this.callbacks.onWorksUpdated(works);
    } catch {
      // Best-effort thumbnail generation; never interrupt PDF reading.
    }
  }

  private async renderPdfSpread(): Promise<void> {
    if (!this.stageEl || !this.viewportEl || !this.contentEl) return;
    const token = ++this.pdfRenderToken;
    const W = Math.max(300, this.stageEl.clientWidth);
    const H = Math.max(260, this.stageEl.clientHeight);
    this.isPairedNow =
      this.spreadPref === "paired" || (this.spreadPref === "auto" && W >= 600);

    const dir = this.effectiveDirection();
    const pagesToShow =
      this.isPairedNow && this.pdfPage + 1 <= this.pdfNumPages
        ? [this.pdfPage, this.pdfPage + 1]
        : [this.pdfPage];

    this.viewportEl.style.width = `${W}px`;
    this.viewportEl.style.height = `${H}px`;
    this.viewportEl.style.writingMode = "horizontal-tb";
    this.viewportEl.dataset.dir = dir;
    this.viewportEl.dataset.paired = this.isPairedNow ? "true" : "false";

    this.contentEl.style.writingMode = "horizontal-tb";
    this.contentEl.style.width = "100%";
    this.contentEl.style.height = "100%";
    this.contentEl.style.columnWidth = "auto";
    this.contentEl.innerHTML = "";

    const spineLine = this.root.querySelector("#local-spine-line") as HTMLElement | null;
    if (spineLine) spineLine.style.display = "none";

    const spreadRow = document.createElement("div");
    spreadRow.className = `pdf-spread ${dir === "vertical-rl" ? "rtl" : "ltr"}`;
    this.contentEl.appendChild(spreadRow);

    if (!this.pdfDoc) {
      for (const pNum of pagesToShow) {
        const box = document.createElement("div");
        box.className = "panel pdf-mock-page";
        box.innerHTML = `<h3 class="serif">PDF 預覽第 ${pNum} 頁</h3><p class="meta">（正式版 Tauri 視窗內由離線 PDF.js 渲染實際頁面）</p>`;
        spreadRow.appendChild(box);
      }
      this.updatePageIndicator();
      return;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const slotW = Math.max(180, (W - 48 - (pagesToShow.length > 1 ? 20 : 0)) / pagesToShow.length);
    const slotH = Math.max(200, H - 24);

    for (let i = 0; i < pagesToShow.length; i++) {
      const pNum = pagesToShow[i];
      const page = await this.pdfDoc.getPage(pNum);
      if (token !== this.pdfRenderToken || this.destroyed) return;

      const baseVp = page.getViewport({ scale: 1 });
      const scale = Math.min(slotW / baseVp.width, slotH / baseVp.height);
      const vp = page.getViewport({ scale });

      const canvas = document.createElement("canvas");
      canvas.className = "pdf-page-canvas";
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      canvas.style.width = `${Math.floor(vp.width)}px`;
      canvas.style.height = `${Math.floor(vp.height)}px`;

      const ctx2d = canvas.getContext("2d");
      if (ctx2d) {
        await page.render({
          canvasContext: ctx2d,
          canvas,
          viewport: vp,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        }).promise;
      }

      if (i === 0) {
        try {
          const textContent = await page.getTextContent();
          const joined = textContent.items
            .map((it) => ("str" in it ? it.str : ""))
            .join("")
            .replace(/\s+/g, " ")
            .trim();
          this.pdfSnippet = Array.from(joined).slice(0, 24).join("");
        } catch {
          this.pdfSnippet = "";
        }
      }
      spreadRow.appendChild(canvas);
    }

    this.updatePageIndicator();
  }

  // -----------------------------------------------------------------------------------------------
  // Keyboard & 閱讀工具 Drawer
  // -----------------------------------------------------------------------------------------------

  private onKeyDown = (e: KeyboardEvent): void => {
    if (this.dlgTools.open) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) {
      return;
    }
    const dir = this.effectiveDirection();
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      void this.turnPage(dir === "vertical-rl" ? 1 : -1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      void this.turnPage(dir === "vertical-rl" ? -1 : 1);
    } else if (e.key === "PageDown" || e.key === " ") {
      e.preventDefault();
      void this.turnPage(1);
    } else if (e.key === "PageUp") {
      e.preventDefault();
      void this.turnPage(-1);
    }
  };

  private openToolsDialog(): void {
    if (!this.openResult) return;
    const { source, work, format, epub, txt } = this.openResult;
    const effDir = this.effectiveDirection();
    const pos = this.buildCurrentSourcePosition();

    const validEpubToc =
      format === "epub" && epub
        ? epub.toc.filter((entry): entry is typeof entry & { spineIndex: number } => typeof entry.spineIndex === "number")
        : [];
    const useEpubToc = validEpubToc.length > 0;
    let activeTocSpine = this.spineIndex;
    if (useEpubToc) {
      let best = validEpubToc[0]!.spineIndex;
      for (const entry of validEpubToc) {
        if (entry.spineIndex <= this.spineIndex) {
          best = entry.spineIndex;
        }
      }
      activeTocSpine = best;
    }

    const tocCountLabel =
      format === "epub" && epub
        ? useEpubToc
          ? `${validEpubToc.length} 章`
          : `${epub.spine.length} 節`
        : `${txt?.sections.length ?? 0} 節`;

    const tocHtml =
      format === "epub" && epub
        ? useEpubToc
          ? validEpubToc
              .map(
                (entry) =>
                  `<option value="${entry.spineIndex}" ${entry.spineIndex === activeTocSpine ? "selected" : ""}>${esc(entry.title)}</option>`,
              )
              .join("")
          : epub.spine
              .map(
                (sp) =>
                  `<option value="${sp.index}" ${sp.index === this.spineIndex ? "selected" : ""}>${esc(sp.title)}</option>`,
              )
              .join("")
        : format === "txt" && txt
          ? txt.sections
              .map(
                (sec) =>
                  `<option value="${sec.index}" ${sec.index === this.sectionIndex ? "selected" : ""}>${esc(sec.title)}</option>`,
              )
              .join("")
          : "";

    const localPageDesc =
      format !== "pdf"
        ? `${this.currentPage}${this.isPairedNow && !this.currentChapter?.isImageOnly && this.currentPage < this.totalPages ? `–${this.currentPage + 1}` : ""} / ${this.totalPages}`
        : "";

    this.dlgTools.innerHTML = `
      <div class="overlay-head">
        <div>
          <h2 class="serif">閱讀工具</h2>
          <small class="meta">${esc(work.title)}${work.author ? ` · ${esc(work.author)}` : ""}</small>
        </div>
        <button type="button" class="btn quiet" id="btn-close-local-tools">✕</button>
      </div>
      <div class="overlay-body">
        <section class="overlay-section">
          <h3>書籍與續讀定位</h3>
          <dl class="kv">
            <dt>來源格式</dt><dd><code>${esc(format.toUpperCase())}</code></dd>
            <dt>識別鍵</dt><dd><code>${esc(source.identityKey)}</code></dd>
            <dt>檔案路徑</dt><dd><code>${esc(source.url)}</code></dd>
            <dt>全書頁數</dt><dd>${esc(this.root.querySelector("#local-page-indicator")?.textContent || "")}</dd>
            ${localPageDesc ? `<dt>本章頁數</dt><dd>${esc(localPageDesc)}</dd>` : ""}
          </dl>
          <div class="anchor">
            ${
              pos?.firstLineSnippet
                ? `首行錨點：「${esc(pos.firstLineSnippet)}」`
                : "目前位置尚未抽取文字錨點"
            }
          </div>
          ${pos?.epubCfi ? `<small class="meta mono">${esc(pos.epubCfi)}</small>` : ""}
        </section>

        ${
          format === "pdf"
            ? `<section class="overlay-section">
                 <h3>前往指定頁數</h3>
                 <div class="inline">
                   <label>頁碼 (1 – ${this.pdfNumPages})
                     <input type="number" id="inp-pdf-jump" min="1" max="${this.pdfNumPages}" value="${this.pdfPage}" />
                   </label>
                   <button type="button" class="btn primary" id="btn-pdf-jump">前往</button>
                 </div>
               </section>`
            : `<section class="overlay-section">
                 <h3>章節目錄 (${esc(tocCountLabel)})</h3>
                 <select id="sel-local-toc">${tocHtml}</select>
               </section>`
        }

        <section class="overlay-section">
          <h3>文字與翻頁方向</h3>
          <div class="seg" id="seg-local-dir">
            ${
              this.openResult.detectedDirection
                ? `<button type="button" class="btn ${this.directionPref === "auto" ? "primary" : ""}" data-dir="auto">跟隨檔案 (${esc(this.openResult.detectedDirection)})</button>`
                : ""
            }
            <button type="button" class="btn ${this.directionPref === "vertical-rl" || (this.directionPref === "auto" && !this.openResult.detectedDirection) ? "primary" : ""}" data-dir="vertical-rl">${DIRECTION_LABELS["vertical-rl"]}</button>
            <button type="button" class="btn ${this.directionPref === "horizontal-tb" ? "primary" : ""}" data-dir="horizontal-tb">${DIRECTION_LABELS["horizontal-tb"]}</button>
          </div>
          <small class="meta">目前生效：<code>${esc(effDir)}</code></small>
        </section>

        <section class="overlay-section">
          <h3>版面與全域字體</h3>
          <div class="seg" id="seg-local-spread">
            <button type="button" class="btn ${this.spreadPref === "auto" ? "primary" : ""}" data-spread="auto">自動 (≥600px 對頁)</button>
            <button type="button" class="btn ${this.spreadPref === "single" ? "primary" : ""}" data-spread="single">單頁</button>
            <button type="button" class="btn ${this.spreadPref === "paired" ? "primary" : ""}" data-spread="paired">雙頁對開</button>
          </div>
          ${
            format !== "pdf"
              ? `<div class="row-actions">
                   <span>全域字級：<strong>${this.fontSize}px</strong></span>
                   <button type="button" class="btn" id="btn-font-dec">A-</button>
                   <button type="button" class="btn" id="btn-font-inc">A+</button>
                 </div>
                 <div class="seg" id="seg-local-font-family">
                   <button type="button" class="btn ${this.settings.fontFamily === "serif" ? "primary" : ""}" data-font="serif">明體 · Noto Serif</button>
                   <button type="button" class="btn ${this.settings.fontFamily === "sans" ? "primary" : ""}" data-font="sans">黑體 · Noto Sans</button>
                 </div>
                 <small class="meta">字級與字型為全域設定，會套用至所有書籍並於重啟後保留。</small>`
              : ""
          }
        </section>

        <section class="overlay-section">
          <h3>作品狀態與檔案管理</h3>
          <label>整部作品狀態
            <select id="sel-local-work-status">
              ${(["unread", "reading", "read"] as WorkStatus[])
                .map(
                  (st) =>
                    `<option value="${st}" ${work.status === st ? "selected" : ""}>${WORK_STATUS_LABELS[st]}</option>`,
                )
                .join("")}
            </select>
          </label>
          <div class="row-actions" style="justify-content: space-between; margin-top: 6px;">
            <button type="button" class="btn" id="btn-local-relink">重新指定檔案路徑</button>
            <button type="button" class="btn primary" id="btn-local-back-shelf">← 返回書架</button>
          </div>
        </section>
      </div>
    `;

    this.dlgTools.querySelector("#btn-close-local-tools")?.addEventListener("click", () => {
      this.dlgTools.close();
    });

    this.dlgTools.querySelector("#sel-local-toc")?.addEventListener("change", async (e) => {
      const idx = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      if (!Number.isFinite(idx)) return;
      if (format === "epub") this.spineIndex = idx;
      else this.sectionIndex = idx;
      this.dlgTools.close();
      await this.renderShellAndLoadReflowable(null, false);
    });

    this.dlgTools.querySelector("#btn-pdf-jump")?.addEventListener("click", async () => {
      const raw = (this.dlgTools.querySelector("#inp-pdf-jump") as HTMLInputElement).value;
      const target = Math.max(1, Math.min(this.pdfNumPages, Number.parseInt(raw, 10) || 1));
      this.pdfPage = this.isPairedNow ? target - ((target - 1) % 2) : target;
      this.pdfRatio = 0;
      this.dlgTools.close();
      await this.renderPdfSpread();
      this.scheduleSave();
    });

    this.dlgTools.querySelectorAll("#seg-local-dir button").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const nextDir = (btn as HTMLElement).dataset.dir as ReadingDirection;
        await this.recomputeWithReflow(() => {
          this.directionPref = nextDir;
        });
        this.openToolsDialog();
      });
    });

    this.dlgTools.querySelectorAll("#seg-local-spread button").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const nextSpread = (btn as HTMLElement).dataset.spread as SpreadPref;
        await this.recomputeWithReflow(() => {
          this.spreadPref = nextSpread;
        });
        this.openToolsDialog();
      });
    });

    this.dlgTools.querySelector("#btn-font-dec")?.addEventListener("click", async () => {
      await this.recomputeWithReflow(() => {
        this.fontSize = Math.max(14, this.fontSize - 1);
        this.settings.fontSize = this.fontSize;
      });
      await this.persistSettings();
      this.openToolsDialog();
    });

    this.dlgTools.querySelector("#btn-font-inc")?.addEventListener("click", async () => {
      await this.recomputeWithReflow(() => {
        this.fontSize = Math.min(28, this.fontSize + 1);
        this.settings.fontSize = this.fontSize;
      });
      await this.persistSettings();
      this.openToolsDialog();
    });

    this.dlgTools.querySelectorAll("#seg-local-font-family button").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const nextFont = (btn as HTMLElement).dataset.font as ReaderFontFamily;
        await this.recomputeWithReflow(() => {
          this.settings.fontFamily = nextFont;
        });
        await this.persistSettings();
        this.openToolsDialog();
      });
    });

    this.dlgTools.querySelector("#sel-local-work-status")?.addEventListener("change", async (e) => {
      const status = (e.target as HTMLSelectElement).value as WorkStatus;
      try {
        const works = await ipc.setWorkStatus(work.workId, status);
        this.callbacks.onWorksUpdated(works);
        const updatedWork = works.find((w) => w.workId === work.workId);
        if (updatedWork && this.openResult) this.openResult.work = updatedWork;
      } catch (err) {
        alert(`更新狀態失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    });

    this.dlgTools.querySelector("#btn-local-relink")?.addEventListener("click", () => {
      this.dlgTools.close();
      this.renderMissingFile();
    });

    this.dlgTools.querySelector("#btn-local-back-shelf")?.addEventListener("click", async () => {
      await this.persistCurrentPosition();
      this.dlgTools.close();
      this.callbacks.onExit();
    });

    if (!this.dlgTools.open) {
      this.dlgTools.showModal();
    }
  }

  private async recomputeWithReflow(mutate: () => void): Promise<void> {
    if (!this.openResult) return;
    if (this.openResult.format === "pdf") {
      mutate();
      await this.renderPdfSpread();
      await this.persistCurrentPosition();
      return;
    }

    const preAnchor =
      this.viewportEl && this.contentEl && !this.currentChapter?.isImageOnly
        ? captureFirstVisibleAnchor(
            this.viewportEl,
            this.contentEl,
            this.effectiveDirection(),
            this.spineIndex,
            this.isPairedNow,
          ) ?? this.activeAnchor
        : this.activeAnchor;

    mutate();

    if (this.openResult.format === "epub" && this.currentChapter?.isImageOnly) {
      const nextPaired = this.computePairedState();
      const nextIndices = resolvePairedImageSpread(
        this.openResult.epub?.spine ?? [],
        this.spineIndex,
        nextPaired,
      );
      if (nextIndices.join(",") !== this.pairedSpineIndices.join(",")) {
        await this.renderShellAndLoadReflowable(null, false);
        return;
      }
      this.applyReflowLayout();
      this.captureAndScheduleSave(true);
      return;
    }

    this.pagination?.resetMeasurements();
    this.applyReflowLayout();

    if (preAnchor && this.contentEl) {
      const resolved = findAnchorNode(this.contentEl, this.anchorToTempPosition(preAnchor), false);
      if (resolved) {
        this.scrollToResolvedAnchor(resolved);
      }
    }
    this.captureAndScheduleSave(true);
  }
}
