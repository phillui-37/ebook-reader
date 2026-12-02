import { createContext, createEffect, createStore, onSettled } from "solid-js";
import {
  HEADER_HEIGHT_LOGICAL,
  ipc,
  isTauri,
  onExternalReaderNavigated,
  onBookCacheProgress,
  type BookCacheProgress,
  type CacheWebDavBookInput,
  type CacheWebDavBookResponse,
  type ConflictChoice,
  type DavAccountPublic,
  type DavBinding,
  type LocalBookOpenResult,
  type SyncNowInput,
  type SyncStateSummary,
  type BootstrapState,
  type CheckStatus,
  type LocalInspectionResponse,
  type ProbeResult,
  type ReaderSettings,
  type ReadingDirection,
  type SourcePosition,
  type SourceRecord,
  type SourceRelation,
  type Stage1Capability,
  type WorkStatus,
  type WorkSummary,
} from "../ipc";
import { formatPositionSummary } from "../presets";
import { applyBookCacheProgress, DEFAULT_NEXTCLOUD_URL, parseIpcErrorCode } from "../stage3-helpers";

export type Screen =
  | "library"
  | "sources"
  | "webdav"
  | "sync"
  | "stage1-checks"
  | "external-reader"
  | "local-reader";

export interface ActiveSession {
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

export type ActiveDialog =
  | { kind: "none" }
  | { kind: "external-tools" }
  | { kind: "relation"; probe: ProbeResult | null }
  | { kind: "local-import"; response: LocalInspectionResponse; davBinding?: DavBinding }
  | { kind: "missing-content"; sourceId: string };

export interface AppStoreState {
  boot: BootstrapState;
  screen: Screen;
  activeSession: ActiveSession | null;
  activeLocalSource: SourceRecord | null;
  localOpenResult: LocalBookOpenResult | null;
  localContentChanged: boolean;
  bindSourceId: string | null;
  accounts: DavAccountPublic[];
  cacheProgress: BookCacheProgress | null;
  syncBackend: SyncNowInput["backend"];
  syncAccountId: string;
  syncDirectory: string;
  syncState: SyncStateSummary | null;
  notice: string;
  dialog: ActiveDialog;
}

export interface AppStoreActions {
  reloadState: () => Promise<void>;
  setNotice: (msg: string) => void;
  switchScreen: (target: Screen) => Promise<void>;
  openLocalReaderForSource: (source: SourceRecord, result?: LocalBookOpenResult, contentChanged?: boolean) => Promise<void>;
  browseForSource: (sourceId: string | null) => void;
  reloadDavAccounts: () => Promise<void>;
  cacheBook: (input: Omit<CacheWebDavBookInput, "requestId">) => Promise<CacheWebDavBookResponse>;
  inspectCachedBook: (response: CacheWebDavBookResponse) => void;
  openBoundBook: (sourceId: string, response: CacheWebDavBookResponse) => Promise<void>;
  syncTargetId: () => string;
  setSyncSettings: (backend: SyncNowInput["backend"], accountId: string, directory: string) => void;
  refreshSyncState: () => Promise<void>;
  toggleSyncOffline: (offline: boolean) => Promise<void>;
  syncNow: () => Promise<void>;
  resolveConflict: (conflictId: string, revision: string, choice: ConflictChoice) => Promise<boolean>;
  openReaderForSource: (source: SourceRecord, work: WorkSummary) => Promise<void>;
  openReaderRaw: (providerId: string, url: string, titleHint?: string) => Promise<void>;
  handleProbe: () => Promise<void>;
  handleSaveCurrentPosition: () => Promise<void>;
  handleRestoreSavedPosition: () => Promise<void>;
  updateActiveSessionDirection: (dir: ReadingDirection) => void;
  saveManualKindleLocation: (loc: string) => Promise<void>;
  upsertExternalRelation: (params: {
    title: string;
    author: string;
    identityKey: string;
    relation: SourceRelation;
    targetWorkId?: string;
    directionPref: ReadingDirection;
    position?: SourcePosition | null;
  }) => Promise<void>;
  setWorkStatus: (workId: string, status: WorkStatus) => Promise<void>;
  detachSource: (sourceId: string) => Promise<void>;
  saveSiteProfile: (rawJson: string) => Promise<void>;
  saveStage1Check: (
    platform: string,
    providerId: string,
    capability: Stage1Capability,
    status: CheckStatus,
    notes: string,
    silentNotice?: boolean,
  ) => Promise<void>;
  triggerLocalImport: (presetPath?: string) => Promise<void>;
  completeLocalImport: (works: WorkSummary[], source: SourceRecord | null, fallbackTitle: string) => Promise<void>;
  updateWorks: (works: WorkSummary[]) => void;
  updateSettings: (settings: ReaderSettings) => void;
  openExternalTools: () => void;
  openRelationDialog: (probe?: ProbeResult | null) => void;
  closeDialog: () => void;
}

export type AppStoreValue = readonly [AppStoreState, AppStoreActions];

export const AppStoreContext = createContext<AppStoreValue>();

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

export function createAppStore(): AppStoreValue {
  const [state, setState] = createStore<AppStoreState>({
    boot: {
      platform: "unknown",
      arch: "unknown",
      portable: false,
      dataDir: "",
      works: [],
      profiles: [],
      stage1Checks: [],
      settings: { fontSize: 19, fontFamily: "serif" },
    },
    screen: "library",
    activeSession: null,
    activeLocalSource: null,
    localOpenResult: null,
    localContentChanged: false,
    bindSourceId: null,
    accounts: [],
    cacheProgress: null,
    syncBackend: globalThis.localStorage?.getItem("yean-sync-backend") === "directory" ? "directory" : "webdav",
    syncAccountId: globalThis.localStorage?.getItem("yean-sync-account") ?? "",
    syncDirectory: globalThis.localStorage?.getItem("yean-sync-directory") ?? "",
    syncState: null,
    notice: "",
    dialog: { kind: "none" },
  });

  // Sync body[data-mode] with active screen
  createEffect(
    () => state.screen === "external-reader" || state.screen === "local-reader",
    (isReader) => {
      document.body.dataset.mode = isReader ? "reader" : "standard";
    },
  );

  // Sync native child WebView occlusion when overlay dialogs open/close on external-reader
  createEffect(
    () => ({
      isExternal: state.screen === "external-reader",
      overlayOpen: state.dialog.kind !== "none",
    }),
    ({ isExternal, overlayOpen }) => {
      if (!isExternal) return;
      void (overlayOpen
        ? ipc.setExternalReaderVisible(false)
        : ipc.setExternalReaderVisible(true, HEADER_HEIGHT_LOGICAL)
      ).catch((err) => {
        console.error("setExternalReaderVisible error:", err);
      });
    },
  );

  let syncRequest = 0;
  let downloadActive = false;

  function applySyncState(targetId: string, summary: SyncStateSummary, works?: WorkSummary[]) {
    setState((draft) => {
      if (targetId === actions.syncTargetId()) draft.syncState = summary;
      if (works) draft.boot.works = works;
    });
  }

  const actions: AppStoreActions = {
    async reloadDavAccounts() {
      const accounts = await ipc.listWebdavConfigs();
      setState((draft) => {
        draft.accounts = accounts;
        if (!accounts.some((account) => account.accountId === draft.syncAccountId)) {
          draft.syncAccountId = accounts[0]?.accountId ?? "";
        }
      });
    },

    browseForSource(sourceId) {
      setState((draft) => {
        draft.bindSourceId = sourceId;
        draft.dialog = { kind: "none" };
        draft.screen = sourceId ? "webdav" : "library";
      });
    },

    async cacheBook(input) {
      if (downloadActive) throw new Error("請等待目前的快取作業完成。");
      downloadActive = true;
      const requestId = crypto.randomUUID();
      setState((draft) => {
        draft.cacheProgress = {
          requestId, accountId: input.accountId, href: input.href,
          receivedBytes: 0, totalBytes: input.expectedSize ?? null, state: "queued",
        };
      });
      try {
        const result = await ipc.cacheWebdavBook({ ...input, requestId });
        const entry = result.cached.entry;
        setState((draft) => {
          if (draft.cacheProgress?.requestId !== requestId) return;
          draft.cacheProgress.receivedBytes = entry.size;
          draft.cacheProgress.totalBytes = entry.size;
          draft.cacheProgress.state = entry.stale ? "stale" : "ready";
        });
        return result;
      } catch (error) {
        setState((draft) => {
          if (draft.cacheProgress?.requestId === requestId) draft.cacheProgress.state = "error";
        });
        throw error;
      } finally {
        downloadActive = false;
      }
    },

    inspectCachedBook(response) {
      const { accountId, href } = response.cached.entry;
      setState((draft) => {
        draft.dialog = { kind: "local-import", response, davBinding: { accountId, href } };
      });
    },

    async openBoundBook(sourceId, response) {
      if (!response.works) throw new Error("找不到更新後的書架。");
      const source = response.works.flatMap((work) => work.editions.flatMap((edition) => edition.sources))
        .find((entry) => entry.sourceId === sourceId);
      if (!source) throw new Error("找不到已連結的來源。");
      actions.updateWorks(response.works);
      await actions.openLocalReaderForSource(source, undefined, response.contentChanged);
    },

    syncTargetId() {
      if (state.syncBackend === "directory") return `directory:${state.syncDirectory.trim()}`;
      const account = state.accounts.find((item) => item.accountId === state.syncAccountId);
      if (!account) return "webdav";
      const url = new URL(account.baseUrl || DEFAULT_NEXTCLOUD_URL);
      return JSON.stringify(["webdav", account.accountId, account.preset, url.href, account.username, account.syncHref]);
    },

    setSyncSettings(backend, accountId, directory) {
      setState((draft) => {
        draft.syncBackend = backend;
        draft.syncAccountId = accountId;
        draft.syncDirectory = directory;
      });
      globalThis.localStorage?.setItem("yean-sync-backend", backend);
      globalThis.localStorage?.setItem("yean-sync-account", accountId);
      globalThis.localStorage?.setItem("yean-sync-directory", directory);
    },

    async refreshSyncState() {
      const target = actions.syncTargetId();
      const request = ++syncRequest;
      const summary = await ipc.getSyncState(target);
      if (request === syncRequest) applySyncState(target, summary);
    },

    async toggleSyncOffline(offline) {
      const target = actions.syncTargetId();
      const summary = await ipc.setSyncOffline(offline, target);
      syncRequest += 1;
      if (target === actions.syncTargetId()) applySyncState(target, summary);
      else await actions.refreshSyncState();
    },

    async syncNow() {
      const targetId = actions.syncTargetId();
      try {
        const response = await ipc.syncNow({
          targetId, backend: state.syncBackend, accountId: state.syncAccountId || null,
          directoryPath: state.syncDirectory.trim() || null,
        });
        syncRequest += 1;
        applySyncState(targetId, response.state, response.works);
      } catch (error) {
        await actions.refreshSyncState();
        throw error;
      }
    },

    async resolveConflict(conflictId, revision, choice) {
      const target = actions.syncTargetId();
      try {
        const response = await ipc.resolveSyncConflict(target, conflictId, revision, choice);
        syncRequest += 1;
        applySyncState(target, response.state, response.works);
        return response.refreshed;
      } catch (error) {
        if (parseIpcErrorCode(error) !== "CONFLICT_REVISION_MISMATCH") throw error;
        await actions.refreshSyncState();
        return true;
      }
    },

    async reloadState() {
      try {
        const boot = await ipc.getBootstrapState();
        setState((draft) => {
          draft.boot = boot;
        });
      } catch (err) {
        console.error("getBootstrapState failed:", err);
        setState((draft) => {
          draft.notice = `初始化失敗：${err instanceof Error ? err.message : String(err)}`;
        });
      }
    },

    setNotice(msg: string) {
      setState((draft) => {
        draft.notice = msg;
      });
    },

    async switchScreen(target: Screen) {
      if (state.screen === "external-reader" && target !== "external-reader") {
        try {
          await ipc.closeExternalReader();
        } catch (e) {
          console.warn("closeExternalReader err:", e);
        }
      }
      setState((draft) => {
        if (target !== "local-reader") {
          draft.activeLocalSource = null;
          draft.localOpenResult = null;
          draft.localContentChanged = false;
        }
        draft.dialog = { kind: "none" };
        if (target !== "webdav") draft.bindSourceId = null;
        draft.screen = target;
      });
    },

    async openLocalReaderForSource(source, result, contentChanged = false) {
      if (source.contentMissing) {
        setState((draft) => {
          draft.dialog = { kind: "missing-content", sourceId: source.sourceId };
        });
        return;
      }
      if (state.screen === "external-reader") {
        try {
          await ipc.closeExternalReader();
        } catch (e) {
          console.warn("closeExternalReader err:", e);
        }
      }
      setState((draft) => {
        draft.activeLocalSource = source;
        draft.localOpenResult = result ?? null;
        draft.localContentChanged = contentChanged;
        draft.bindSourceId = null;
        draft.dialog = { kind: "none" };
        draft.screen = "local-reader";
      });
    },

    async openReaderForSource(source: SourceRecord, work: WorkSummary) {
      if (source.providerId.startsWith("local-")) {
        await actions.openLocalReaderForSource(source);
        return;
      }
      const targetUrl = source.position?.url || source.url;
      setState((draft) => {
        draft.activeLocalSource = null;
        draft.dialog = { kind: "none" };
        draft.activeSession = {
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
        draft.screen = "external-reader";
      });

      try {
        const res = await ipc.openExternalReader(source.providerId, targetUrl, HEADER_HEIGHT_LOGICAL);
        setState((draft) => {
          if (!draft.activeSession) return;
          draft.activeSession.currentUrl = res.activeUrl || targetUrl;
          draft.activeSession.statusMessage = "外部 WebView 已就緒";
        });

        if (source.position) {
          try {
            const outcome = await ipc.restoreExternalPosition(source.sourceId);
            setState((draft) => {
              if (!draft.activeSession) return;
              draft.activeSession.statusMessage = outcome.restored
                ? `✓ 已自動恢復位置 (${outcome.method})`
                : `提示：${outcome.detail}`;
            });
          } catch (e) {
            setState((draft) => {
              if (!draft.activeSession) return;
              draft.activeSession.statusMessage = `恢復位置失敗：${e instanceof Error ? e.message : String(e)}`;
            });
          }
        }
      } catch (err) {
        setState((draft) => {
          if (!draft.activeSession) return;
          draft.activeSession.statusMessage = `開啟 WebView 失敗：${err instanceof Error ? err.message : String(err)}`;
        });
      }
    },

    async openReaderRaw(providerId: string, url: string, titleHint?: string) {
      setState((draft) => {
        draft.activeLocalSource = null;
        draft.dialog = { kind: "none" };
        draft.activeSession = {
          providerId,
          targetUrl: url,
          currentUrl: url,
          title: titleHint || (providerId === "kindle-jp" ? "Kindle JP" : "外部站點"),
          author: "",
          statusMessage: "正在載入網頁...",
          lastProbe: null,
        };
        draft.screen = "external-reader";
      });

      try {
        const res = await ipc.openExternalReader(providerId, url, HEADER_HEIGHT_LOGICAL);
        setState((draft) => {
          if (!draft.activeSession) return;
          draft.activeSession.currentUrl = res.activeUrl || url;
          draft.activeSession.statusMessage = "頁面已載入";
        });
      } catch (err) {
        setState((draft) => {
          if (!draft.activeSession) return;
          draft.activeSession.statusMessage = `開啟失敗：${err instanceof Error ? err.message : String(err)}`;
        });
      }
    },

    async handleProbe() {
      const sess = state.activeSession;
      if (!sess) return;
      setState((draft) => {
        if (draft.activeSession) {
          draft.activeSession.statusMessage = "正在擷取頁面資料與首行錨點...";
        }
      });
      try {
        const probe = await ipc.probeExternalPage(sess.providerId);
        setState((draft) => {
          if (!draft.activeSession) return;
          draft.activeSession.lastProbe = probe;
          if (probe.title) draft.activeSession.title = probe.title;
          if (probe.author) draft.activeSession.author = probe.author;
          draft.activeSession.currentUrl = probe.url;
          draft.activeSession.statusMessage = probe.restrictedMessage
            ? `受限提示：${probe.restrictedMessage}`
            : "✓ 已擷取頁面最新資料";
        });
      } catch (err) {
        setState((draft) => {
          if (!draft.activeSession) return;
          draft.activeSession.statusMessage = `擷取失敗：${err instanceof Error ? err.message : String(err)}`;
        });
      }
    },

    async handleSaveCurrentPosition() {
      const sess = state.activeSession;
      if (!sess) return;
      setState((draft) => {
        if (draft.activeSession) {
          draft.activeSession.statusMessage = "正在偵測當前位置...";
        }
      });
      try {
        let probe = sess.lastProbe ?? null;
        if (!probe) {
          probe = await ipc.probeExternalPage(sess.providerId);
          setState((draft) => {
            if (draft.activeSession) {
              draft.activeSession.lastProbe = probe;
            }
          });
        }
        const identityKey =
          probe.identityKey ||
          (sess.sourceId ? undefined : `${sess.providerId}:${sess.currentUrl}`);
        if (!identityKey && !sess.sourceId) {
          actions.openRelationDialog(probe);
          return;
        }
        const works = await ipc.upsertSourceAndPosition({
          sourceId: sess.sourceId ?? undefined,
          targetWorkId: sess.workId ?? undefined,
          providerId: sess.providerId,
          identityKey: identityKey || "custom-web",
          title: sess.title || probe.title || probe.pageTitle || "未命名作品",
          author: sess.author || probe.author || "佚名",
          url: sess.currentUrl,
          position: probe.position,
        });
        setState((draft) => {
          draft.boot.works = works;
          if (draft.activeSession) {
            draft.activeSession.statusMessage = `✓ 已記錄目前位置 (${formatPositionSummary(probe.position)})`;
          }
        });
      } catch (err) {
        setState((draft) => {
          if (draft.activeSession) {
            draft.activeSession.statusMessage = `儲存位置失敗：${err instanceof Error ? err.message : String(err)}`;
          }
        });
      }
    },

    async handleRestoreSavedPosition() {
      const sess = state.activeSession;
      if (!sess?.sourceId) {
        actions.setNotice("此來源尚未存入書架，無法從書架記錄恢復。");
        return;
      }
      setState((draft) => {
        if (draft.activeSession) {
          draft.activeSession.statusMessage = "正在恢復已存位置...";
        }
      });
      try {
        const outcome = await ipc.restoreExternalPosition(sess.sourceId);
        setState((draft) => {
          if (!draft.activeSession) return;
          draft.activeSession.statusMessage = outcome.restored
            ? `✓ 已恢復位置 (${outcome.method}): ${outcome.detail}`
            : `提示 (${outcome.method}): ${outcome.detail}`;
        });
      } catch (err) {
        setState((draft) => {
          if (!draft.activeSession) return;
          draft.activeSession.statusMessage = `恢復失敗：${err instanceof Error ? err.message : String(err)}`;
        });
      }
    },

    updateActiveSessionDirection(dir: ReadingDirection) {
      setState((draft) => {
        if (draft.activeSession?.lastProbe?.position) {
          draft.activeSession.lastProbe.position.direction = dir;
        }
      });
    },

    async saveManualKindleLocation(loc: string) {
      const sess = state.activeSession;
      if (!sess) return;
      const basePos: SourcePosition = sess.lastProbe?.position
        ? { ...sess.lastProbe.position }
        : {
            precision: "manual-location",
            direction: "vertical-rl",
            spreadMode: "paired",
            updatedAt: new Date().toISOString(),
          };
      basePos.kindleLocation = loc;
      basePos.precision = "manual-location";
      basePos.updatedAt = new Date().toISOString();

      setState((draft) => {
        if (!draft.activeSession) return;
        if (!draft.activeSession.lastProbe) {
          draft.activeSession.lastProbe = {
            url: draft.activeSession.currentUrl,
            pageTitle: draft.activeSession.title,
            position: basePos,
          };
        } else {
          draft.activeSession.lastProbe.position = basePos;
        }
      });
      await actions.handleSaveCurrentPosition();
    },

    async upsertExternalRelation(params) {
      const sess = state.activeSession;
      if (!sess) return;
      const works = await ipc.upsertSourceAndPosition({
        sourceId: sess.sourceId ?? undefined,
        targetWorkId: params.relation === "separate" ? undefined : params.targetWorkId,
        relation: params.relation,
        providerId: sess.providerId,
        identityKey: params.identityKey,
        title: params.title,
        author: params.author,
        url: sess.currentUrl,
        directionPref: params.directionPref,
        position: params.position,
      });
      const allSrcs = works.flatMap((w) => w.editions.flatMap((e) => e.sources));
      const match = allSrcs.find((s) => s.identityKey === params.identityKey);
      setState((draft) => {
        draft.boot.works = works;
        if (match && draft.activeSession) {
          draft.activeSession.sourceId = match.sourceId;
          draft.activeSession.workId = match.workId;
          draft.activeSession.title = match.title;
          draft.activeSession.author = match.author;
        }
        draft.dialog = { kind: "none" };
        draft.notice = `✓ 已成功將《${params.title}》存入書架`;
      });
    },

    async setWorkStatus(workId: string, status: WorkStatus) {
      const works = await ipc.setWorkStatus(workId, status);
      setState((draft) => {
        draft.boot.works = works;
      });
    },

    async detachSource(sourceId: string) {
      const works = await ipc.detachSource(sourceId);
      setState((draft) => {
        draft.boot.works = works;
        draft.notice = "✓ 來源已獨立成書，保留其專屬進度與定位";
      });
    },

    async saveSiteProfile(rawJson: string) {
      const summary = await ipc.saveSiteProfile(rawJson);
      setState((draft) => {
        const idx = draft.boot.profiles.findIndex((p) => p.id === summary.id);
        if (idx >= 0) draft.boot.profiles[idx] = summary;
        else draft.boot.profiles.push(summary);
        draft.notice = `✓ 已儲存規則「${summary.name}」(${summary.id})`;
      });
    },

    async saveStage1Check(platform, providerId, capability, status, notes, silentNotice) {
      const checks = await ipc.saveStage1Check(platform, providerId, capability, status, notes);
      setState((draft) => {
        draft.boot.stage1Checks = checks;
        if (!silentNotice) {
          draft.notice = `✓ 已儲存 ${providerId} · ${capability} 驗收記錄`;
        }
      });
    },

    async triggerLocalImport(presetPath?: string) {
      try {
        if (presetPath && presetPath.trim()) {
          actions.setNotice("正在解析本機書檔與 metadata...");
          const resp = await ipc.inspectLocalFile(presetPath.trim());
          setState((draft) => {
            draft.notice = "";
            draft.dialog = { kind: "local-import", response: resp };
          });
          return;
        }

        const isAndroid = state.boot.platform.toLowerCase().includes("android");
        if (isTauri && !isAndroid) {
          const picked = await ipc.pickLocalBookFile();
          if (!picked) return;
          actions.setNotice("正在解析本機書檔與 metadata...");
          const resp = await ipc.inspectLocalFile(picked);
          setState((draft) => {
            draft.notice = "";
            draft.dialog = { kind: "local-import", response: resp };
          });
          return;
        }

        const fileInput = ensureHiddenFileInput();
        fileInput.value = "";
        fileInput.onchange = async () => {
          const file = fileInput.files?.[0];
          if (!file) return;
          try {
            actions.setNotice(`正在讀取「${file.name}」...`);
            const buf = await file.arrayBuffer();
            const resp = await ipc.importLocalFileBytes(file.name, buf);
            setState((draft) => {
              draft.notice = "";
              draft.dialog = { kind: "local-import", response: resp };
            });
          } catch (err) {
            actions.setNotice(`匯入失敗：${err instanceof Error ? err.message : String(err)}`);
          }
        };
        fileInput.click();
      } catch (err) {
        actions.setNotice(`讀取檔案失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    },

    async completeLocalImport(works, source, fallbackTitle) {
      setState((draft) => {
        draft.boot.works = works;
        draft.dialog = { kind: "none" };
      });
      if (source) {
        await actions.openLocalReaderForSource(source);
      } else {
        actions.setNotice(`✓ 已加入《${fallbackTitle}》`);
      }
    },

    updateWorks(works: WorkSummary[]) {
      setState((draft) => {
        draft.boot.works = works;
      });
    },

    updateSettings(settings: ReaderSettings) {
      setState((draft) => {
        draft.boot.settings = settings;
      });
    },

    openExternalTools() {
      setState((draft) => {
        draft.dialog = { kind: "external-tools" };
      });
    },

    openRelationDialog(probe?: ProbeResult | null) {
      setState((draft) => {
        draft.dialog = {
          kind: "relation",
          probe: probe ?? draft.activeSession?.lastProbe ?? null,
        };
      });
    },

    closeDialog() {
      setState((draft) => {
        draft.dialog = { kind: "none" };
      });
    },
  };

  createEffect(
    () => [actions.syncTargetId(), state.boot.works],
    () => {
      void actions.refreshSyncState().catch((error) => actions.setNotice(String(error)));
    },
  );

  // Bootstrap initial state and subscribe to host events
  onSettled(() => {
    void actions.reloadState();
    void actions.reloadDavAccounts().catch((error) => actions.setNotice(String(error)));

    let disposed = false;
    let unlistenProgress: (() => void) | null = null;
    void onBookCacheProgress((progress) => {
      if (disposed) return;
      setState((draft) => {
        const next = applyBookCacheProgress(draft.cacheProgress, progress);
        if (next !== draft.cacheProgress) draft.cacheProgress = next;
      });
    }).then((unlisten) => {
      if (disposed) unlisten();
      else unlistenProgress = unlisten;
    }).catch((error) => actions.setNotice(String(error)));
    let unlisten: (() => void) | null = null;
    void onExternalReaderNavigated((payload) => {
      if (disposed) return;
      setState((draft) => {
        if (!draft.activeSession) return;
        draft.activeSession.currentUrl = payload.url;
        if (payload.pageTitle) draft.activeSession.title = payload.pageTitle;
        draft.activeSession.statusMessage = "外部 WebView 已導航";
      });
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
      unlistenProgress?.();
    };
  });

  return [state, actions] as const;
}
