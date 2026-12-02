import { createMemo, Errored, For, Match, onSettled, Show, Switch, useContext } from "solid-js";
import { ipc, onAppEvent } from "./ipc";
import { dispatchSystemBackRequest } from "./stage5-lifecycle";
import { ExternalToolsDialog } from "./components/ExternalToolsDialog";
import { LocalImportDialog } from "./components/LocalImportDialog";
import { MissingContentDialog } from "./components/MissingContentDialog";
import { SyncScreen } from "./screens/SyncScreen";
import { WebDavScreen } from "./screens/WebDavScreen";
import { RelationDialog } from "./components/RelationDialog";
import { ExternalReaderScreen } from "./screens/ExternalReaderScreen";
import { LibraryScreen } from "./screens/LibraryScreen";
import { LocalReaderScreen } from "./screens/LocalReaderScreen";
import { SourcesScreen } from "./screens/SourcesScreen";
import { Stage1ChecksScreen } from "./screens/Stage1ChecksScreen";
import { AppStoreContext, createAppStore, type Screen } from "./state/appStore";

const NAV_TABS: ReadonlyArray<{ key: Screen; label: string }> = [
  { key: "library", label: "書架" },
  { key: "sources", label: "開啟／加入網站與 Kindle" },
  { key: "webdav", label: "WebDAV 書庫" },
  { key: "sync", label: "同步" },
  { key: "stage1-checks", label: "Stage 1 驗收矩陣" },
];

function Shell() {
  const [state, actions] = useContext(AppStoreContext);
  const isReaderMode = createMemo(
    () => state.screen === "external-reader" || state.screen === "local-reader",
  );

  onSettled(() => {
    const checkpoint = (observe = false) => void actions.checkpoint(observe).catch((error) => actions.setNotice(String(error)));
    const pause = () => checkpoint();
    const visibility = () => { if (document.hidden) pause(); };
    const resize = () => actions.resizeReader();
    const visualViewport = window.visualViewport;
    let disposed = false;
    const listeners: Array<() => void> = [];
    const keep = (unlisten: () => void) => {
      if (disposed) unlisten();
      else listeners.push(unlisten);
    };
    const lifecycle = onAppEvent("app-lifecycle-state", ({ state }) => {
      if (disposed) return;
      if (state === "paused") pause();
      if (state === "resized" || state === "resumed") resize();
    });
    void lifecycle.then(keep).then(async () => {
      if (disposed) return;
      keep(await onAppEvent("app-back-requested", ({ requestId }) => {
        if (disposed) return;
        const reportError = (error: unknown) => actions.setNotice(String(error));
        void dispatchSystemBackRequest(requestId, ipc.ackBackRequest, actions.requestBack, reportError)
          .catch(reportError);
      }));
    }).catch((error) => actions.setNotice(String(error)));
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", pause);
    window.addEventListener("blur", pause);
    window.addEventListener("resize", resize);
    window.addEventListener("orientationchange", resize);
    visualViewport?.addEventListener("resize", resize);
    const timer = window.setInterval(() => {
      if (!document.hidden) checkpoint(true);
    }, 5000);
    return () => {
      disposed = true;
      listeners.forEach((unlisten) => unlisten());
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("blur", pause);
      window.removeEventListener("resize", resize);
      window.removeEventListener("orientationchange", resize);
      visualViewport?.removeEventListener("resize", resize);
    };
  });

  const syncBadge = createMemo(() => {
    const summary = state.syncState;
    if (!summary) return "";
    const count = summary.pendingChangesCount + summary.conflicts.length;
    return [summary.offline ? "離線" : "", count ? String(count) : ""].filter(Boolean).join(" · ");
  });

  return (
    <>
      <main id="app">
        <header class="masthead">
          <span class="brand">
            <span class="mark" aria-hidden="true">
              ◧
            </span>{" "}
            頁岸
          </span>
          <nav id="nav" aria-label="主選單">
            <Show when={!isReaderMode()}>
              <For each={NAV_TABS}>
                {(tab) => (
                  <button
                    type="button"
                    class="btn quiet"
                    data-nav={tab.key}
                    aria-current={state.screen === tab.key ? "page" : undefined}
                    onClick={() => void actions.switchScreen(tab.key)}
                  >
                    {tab.label}
                    <Show when={tab.key === "sync" && syncBadge()}>
                      <span class="badge accent sync-badge">{syncBadge()}</span>
                    </Show>
                  </button>
                )}
              </For>
            </Show>
          </nav>
        </header>

        <div id="screen">
          <Switch>
            <Match when={state.screen === "library"}>
              <LibraryScreen />
            </Match>
            <Match when={state.screen === "sources"}>
              <SourcesScreen />
            </Match>
            <Match when={state.screen === "webdav"}>
              <WebDavScreen />
            </Match>
            <Match when={state.screen === "sync"}>
              <SyncScreen />
            </Match>
            <Match when={state.screen === "external-reader"}>
              <ExternalReaderScreen />
            </Match>
            <Match when={state.screen === "local-reader"}>
              <LocalReaderScreen />
            </Match>
            <Match when={state.screen === "stage1-checks"}>
              <Stage1ChecksScreen />
            </Match>
          </Switch>
        </div>

        <p id="notice" class="notice" role="status" aria-live="polite">
          {state.notice}
        </p>

        <footer id="footer" class="runtime">
          <Show when={!isReaderMode()}>
            <div>
              <span>
                環境：<strong>{state.boot.platform}</strong> ({state.boot.arch})
              </span>{" "}
              ·{" "}
              <span>
                模式：<strong>{state.boot.portable ? "Portable 免安裝" : "標準安裝"}</strong>
              </span>{" "}
              ·{" "}
              <span>
                資料目錄：<code>{state.boot.dataDir || "預設路徑"}</code>
              </span>
            </div>
            <div>
              <small>頁岸閱讀器 · Wabi-sabi 侘寂排印</small>
            </div>
          </Show>
        </footer>
      </main>

      <ExternalToolsDialog />
      <RelationDialog />
      <LocalImportDialog />
      <MissingContentDialog />
    </>
  );
}

export function App() {
  const store = createAppStore();

  return (
    <Errored
      fallback={(err, reset) => (
        <main id="app">
          <div class="panel" style={{ "margin-top": "32px" }}>
            <h2 class="serif">介面發生未預期錯誤</h2>
            <p class="alert">{String(err())}</p>
            <div class="row-actions">
              <button type="button" class="btn primary" onClick={reset}>
                重試
              </button>
            </div>
          </div>
        </main>
      )}
    >
      <AppStoreContext value={store}>
        <Shell />
      </AppStoreContext>
    </Errored>
  );
}
