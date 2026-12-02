import { Show, useContext } from "solid-js";
import { AppStoreContext } from "../state/appStore";

export function ExternalReaderScreen() {
  const [state, actions] = useContext(AppStoreContext);

  return (
    <Show
      when={state.activeSession}
      fallback={<div class="panel">未選取閱讀工作階段</div>}
    >
      {(session) => (
        <>
          <header class="zen-bar">
            <button
              type="button"
              id="btn-zen-back"
              title="返回書架"
              onClick={() => void actions.switchScreen("library")}
            >
              ← 書架
            </button>
            <div class="zen-title">
              <strong>{session().title || "外部閱讀器"}</strong>
              <Show
                when={session().statusMessage}
                fallback={<span>{session().currentUrl}</span>}
              >
                {(msg) => <span class="status">{msg()}</span>}
              </Show>
            </div>
            <div class="zen-actions">
              <button type="button" onClick={() => void actions.switchScreen("sources")}>網站規則</button>
              <button
                type="button"
                id="btn-zen-probe"
                onClick={() => void actions.handleProbe()}
              >
                擷取書籍資料
              </button>
              <button
                type="button"
                id="btn-zen-save"
                onClick={() => void actions.handleSaveCurrentPosition()}
              >
                記錄目前位置
              </button>
              <button
                type="button"
                id="btn-zen-restore"
                onClick={() => void actions.handleRestoreSavedPosition()}
              >
                恢復已存位置
              </button>
              <button
                type="button"
                class="tools"
                id="btn-zen-tools"
                onClick={() => actions.openExternalTools()}
              >
                閱讀工具
              </button>
            </div>
          </header>

          <div class="zen-stage">
            <h2 class="serif">{session().title || "原生 WebView 檢視區"}</h2>
            <p class="meta">
              {session().providerId === "kindle-jp"
                ? "Kindle JP 雲端閱讀器正在下方原生層運行。"
                : "外部站點正由原生 WebView 承載。"}
              上方 Zen 工具列預留 48px，其餘全屏留給原生 WebView。所有彈出視窗已配置透明避讓。
            </p>
            <code>{session().currentUrl}</code>
          </div>
        </>
      )}
    </Show>
  );
}
