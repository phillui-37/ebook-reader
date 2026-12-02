import { createMemo, Errored, For, Match, Show, Switch, useContext } from "solid-js";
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
