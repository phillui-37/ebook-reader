import { createMemo, Show, useContext } from "solid-js";
import { AppStoreContext } from "../state/appStore";
import { ModalDialog } from "./ModalDialog";

const FALLBACK_RELEASES_URL = "https://github.com/phillui-37/ebook-reader/releases";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatPublishedAt(iso?: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

export function UpdateDialog() {
  const [state, actions] = useContext(AppStoreContext);
  const open = createMemo(() => state.dialog.kind === "update");
  const info = createMemo(() => state.updateInfo);
  const currentVersion = createMemo(
    () => info()?.currentVersion || state.boot.appVersion || "0.1.0",
  );
  const releaseUrl = createMemo(() => info()?.releaseUrl || FALLBACK_RELEASES_URL);
  const matchedAsset = createMemo(() => info()?.matchedAsset ?? null);

  return (
    <ModalDialog
      open={open()}
      onClose={actions.closeDialog}
      class="sheet"
      id="dlg-update"
      ariaLabel="檢查更新"
    >
      <header class="overlay-head">
        <div>
          <h2 class="serif">檢查更新</h2>
          <p class="meta">
            目前版本：v{currentVersion()} · {state.boot.platform} ({state.boot.arch})
            {state.boot.portable ? " · Portable" : ""}
          </p>
        </div>
        <button type="button" class="btn quiet" onClick={actions.closeDialog}>
          關閉
        </button>
      </header>

      <div class="overlay-body">
        <Show when={state.updateChecking}>
          <p class="meta" role="status">
            正在向 GitHub Releases 查詢最新版本…
          </p>
        </Show>

        <Show when={state.updateError}>
          {(msg) => (
            <p class="alert" role="alert">
              更新檢查失敗：{msg()}
            </p>
          )}
        </Show>

        <Show when={info()}>
          {(result) => (
            <section class="panel">
              <Show when={result().status === "updateAvailable"}>
                <div class="row-actions">
                  <span class="badge accent">發現新版本 v{result().latestVersion}</span>
                  <Show when={result().publishedAt}>
                    {(ts) => <small class="meta">發佈時間：{formatPublishedAt(ts())}</small>}
                  </Show>
                </div>
                <Show when={result().releaseName}>
                  {(name) => <h3 class="serif">{name()}</h3>}
                </Show>
                <Show when={matchedAsset()}>
                  {(asset) => (
                    <p class="meta">
                      對應此裝置安裝檔：<code>{asset().name}</code>
                      {asset().size > 0 ? ` (${formatBytes(asset().size)})` : ""}
                    </p>
                  )}
                </Show>
                <Show when={result().notes}>
                  {(notes) => <pre class="update-notes">{notes()}</pre>}
                </Show>
              </Show>

              <Show when={result().status === "upToDate"}>
                <p>
                  <strong>目前已是最新版本</strong>（v{result().currentVersion}）
                </p>
                <Show when={result().publishedAt}>
                  {(ts) => <p class="meta">最新發佈時間：{formatPublishedAt(ts())}</p>}
                </Show>
              </Show>

              <Show when={result().status === "noRelease"}>
                <p>
                  <strong>GitHub Releases 尚未有正式發佈版本</strong>
                </p>
                <p class="meta">推上第一個 <code>v*</code> tag 並完成 Release pipeline 後即可自動追蹤。</p>
              </Show>

              <Show when={result().status === "offline"}>
                <p>
                  <strong>目前為離線模式</strong>
                </p>
                <p class="meta">已略過外部更新檢查。於「同步」分頁關閉離線模式後可重新檢查。</p>
              </Show>

              <Show when={result().status === "rateLimited"}>
                <p class="alert" role="alert">
                  GitHub API 未認證查詢已達速率上限，請稍後再試或直接開啟 GitHub Releases 頁面查看。
                </p>
                <Show when={result().latestVersion}>
                  {(ver) => <p class="meta">上次快取版本：v{ver()}</p>}
                </Show>
              </Show>

              <p class="meta">
                上次檢查：{formatPublishedAt(result().checkedAt)}
                {result().fromCache ? "（快取）" : ""}
              </p>
            </section>
          )}
        </Show>
      </div>

      <footer class="overlay-foot">
        <div class="row-actions">
          <Show when={info()?.status === "updateAvailable" && matchedAsset()}>
            {(asset) => (
              <button
                type="button"
                class="btn primary"
                id="btn-update-download"
                onClick={() => void actions.openExternalUrl(asset().downloadUrl)}
              >
                下載適用檔案
              </button>
            )}
          </Show>
          <button
            type="button"
            class={info()?.status === "updateAvailable" && !matchedAsset() ? "btn primary" : "btn"}
            id="btn-update-release-page"
            onClick={() => void actions.openExternalUrl(releaseUrl())}
          >
            前往 GitHub Releases
          </button>
        </div>
        <button
          type="button"
          class="btn quiet"
          id="btn-update-recheck"
          disabled={state.updateChecking}
          onClick={() => void actions.checkForUpdate(true)}
        >
          {state.updateChecking ? "檢查中…" : "重新檢查"}
        </button>
      </footer>
    </ModalDialog>
  );
}
