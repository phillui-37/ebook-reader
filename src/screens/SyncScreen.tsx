import { createMemo, createSignal, For, Show, useContext } from "solid-js";
import { SyncConflictDialog } from "../components/SyncConflictDialog";
import type { ConflictChoice, SyncConflictRecord, SyncNowInput } from "../types";
import { formatSyncConflict, parseIpcErrorCode } from "../stage3-helpers";
import { AppStoreContext } from "../state/appStore";

export function SyncScreen() {
  const [state, actions] = useContext(AppStoreContext);
  const [directory, setDirectory] = createSignal(state.syncDirectory);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [selected, setSelected] = createSignal<string | null>(null);
  const [comparisonMessage, setComparisonMessage] = createSignal("");
  const conflict = createMemo(() => state.syncState?.conflicts.find((item) => item.conflictId === selected()));

  function settings(backend: SyncNowInput["backend"], accountId: string, path = state.syncDirectory) {
    setSelected(null);
    setError("");
    setNotice("");
    actions.setSyncSettings(backend, accountId, path);
  }

  async function run(operation: "sync" | "offline", offline?: boolean) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (operation === "offline") {
        await actions.toggleSyncOffline(offline === true);
      } else {
        await actions.syncNow();
        setNotice(state.syncState?.conflicts.length ? "有變更需要比較與解決。" : "同步完成。");
      }
    } catch (err) {
      setError(parseIpcErrorCode(err) === "OFFLINE" ? "目前為離線模式。關閉後即可重試同步。" : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function resolve(current: SyncConflictRecord, choice: ConflictChoice) {
    setBusy(true);
    setComparisonMessage("");
    try {
      if (await actions.resolveConflict(current.conflictId, current.revision, choice)) {
        setComparisonMessage(conflict()
          ? "衝突內容已變更，已重新載入比較。請再次確認要採用的版本。"
          : "這筆衝突已變更或已解決。請回到衝突列表查看最新狀態。");
      } else {
        setSelected(null);
        setNotice("已採用所選版本。");
      }
    } catch (err) {
      setComparisonMessage(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="stack stage3">
      <h1 class="serif">同步</h1>
      <section class="panel" aria-label="進度同步設定">
        <div class="stage3-fields">
          <label>同步方式
            <select value={state.syncBackend} disabled={busy()}
              onChange={(event) => settings(event.currentTarget.value as SyncNowInput["backend"], state.syncAccountId)}>
              <option value="webdav">WebDAV 進度同步</option>
              <option value="directory">本機資料夾（測試／共享目錄）</option>
            </select>
          </label>
          <Show when={state.syncBackend === "webdav"} fallback={
            <form class="stage3-directory" onSubmit={(event) => {
              event.preventDefault();
              settings("directory", state.syncAccountId, directory().trim());
            }}>
              <label>本機資料夾
                <input value={directory()} disabled={busy()} onInput={(event) => setDirectory(event.currentTarget.value)} placeholder="預設：資料目錄下的 sync-test-dir" />
              </label>
              <button type="submit" class="btn" disabled={busy() || directory().trim() === state.syncDirectory}>套用路徑</button>
            </form>
          }>
            <label>WebDAV 帳戶
              <select value={state.syncAccountId} disabled={busy() || !state.accounts.length}
                onChange={(event) => settings("webdav", event.currentTarget.value)}>
                <Show when={!state.accounts.length}><option value="">尚未設定帳戶</option></Show>
                <For each={state.accounts}>{(account) => <option value={account.accountId}>{account.name}</option>}</For>
              </select>
            </label>
          </Show>
        </div>
        <div class="row-actions">
          <label class="stage3-check">
            <input type="checkbox" checked={state.syncState?.offline ?? false} disabled={busy() || !state.syncState}
              onChange={(event) => void run("offline", event.currentTarget.checked)} />
            離線模式
          </label>
          <button type="button" class="btn primary" disabled={busy() || (state.syncBackend === "webdav" && !state.syncAccountId)
            || (state.syncBackend === "directory" && directory().trim() !== state.syncDirectory)}
            onClick={() => void run("sync")}>立即同步</button>
          <Show when={state.syncBackend === "webdav" && !state.accounts.length}>
            <button type="button" class="btn quiet" onClick={() => void actions.switchScreen("webdav")}>設定 WebDAV 帳戶</button>
          </Show>
        </div>
        <Show when={error()}><p class="alert" role="alert">{error()}</p></Show>
        <Show when={busy() || notice()}><p role="status">{busy() ? "正在處理同步…" : notice()}</p></Show>
      </section>

      <Show when={state.syncState}>
        {(summary) => (
          <section aria-label="同步狀態">
            <dl class="sync-summary">
              <div><dt>待同步變更</dt><dd>{summary().pendingChangesCount}</dd></div>
              <div><dt>上次同步時間</dt><dd>{summary().lastSyncedAt ? new Date(summary().lastSyncedAt!).toLocaleString() : "尚未同步"}</dd></div>
              <div><dt>衝突</dt><dd>{summary().conflicts.length}</dd></div>
            </dl>
            <Show when={summary().conflicts.length}>
              <h2 class="serif">待解決衝突</h2>
              <ul class="dav-files">
                <For each={summary().conflicts}>
                  {(item) => (
                    <li class="dav-file">
                      <div><strong>{item.label}</strong><div class="meta">{formatSyncConflict(item).field}</div></div>
                      <button type="button" class="btn" disabled={busy()} onClick={() => {
                        setComparisonMessage("");
                        setSelected(item.conflictId);
                      }}>比較並解決</button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </section>
        )}
      </Show>
      <SyncConflictDialog
        open={selected() !== null}
        conflict={conflict()}
        busy={busy()}
        message={comparisonMessage()}
        onClose={() => setSelected(null)}
        onChoose={(item, choice) => void resolve(item, choice)}
      />
    </div>
  );
}
