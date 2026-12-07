import { createEffect, createMemo, createSignal, For, onCleanup, Show, useContext } from "solid-js";
import type { CacheWebDavBookInput, RecoveryPreview } from "../types";
import { confirmRecovery, createOperationScope, OFFLINE_BOOK_NOTICE } from "../stage3-helpers";
import { ipc, isTauri } from "../ipc";
import { formatPositionSummary } from "../presets";
import { AppStoreContext } from "../state/appStore";
import { BookCacheProgress } from "./BookCacheProgress";
import { ModalDialog } from "./ModalDialog";

export function MissingContentDialog() {
  const [state, actions] = useContext(AppStoreContext);
  const sourceId = createMemo(() => state.dialog.kind === "missing-content" ? state.dialog.sourceId : null);
  const source = createMemo(() => state.boot.works
    .flatMap((work) => work.editions.flatMap((edition) => edition.sources))
    .find((item) => item.sourceId === sourceId()));
  type DavRequest = Omit<CacheWebDavBookInput, "requestId">;
  type Preview = RecoveryPreview & ({ path: string } | { input: DavRequest });
  const [preview, setPreview] = createSignal<Preview | null>(null);
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [davAttempt, setDavAttempt] = createSignal(false);
  const [accountId, setAccountId] = createSignal("");
  const account = createMemo(() => state.bookAccounts.find((item) => item.accountId === accountId())
    ?? state.bookAccounts.find((item) => item.accountId === source()?.davAccountId)
    ?? state.bookAccounts[0]);
  const selectedAccountId = () => account()?.accountId;
  const davRecovery = createOperationScope();
  onCleanup(() => davRecovery.dispose());
  let picker: HTMLInputElement | undefined;

  const dialogState = createMemo(() => state.dialog.kind === "missing-content" ? state.dialog : null);

  createEffect(dialogState, (dialog) => {
    davRecovery.begin();
    const initial = dialog?.initialPreview ?? null;
    setAccountId(initial?.input.accountId ?? "");
    setPreview(initial);
    setError("");
    setDavAttempt(false);
  });

  createEffect(selectedAccountId, (activeAccountId) => {
    davRecovery.begin();
    setPreview((current) => current && "input" in current && current.input.accountId !== activeAccountId ? null : current);
    setError("");
    setDavAttempt(false);
  });

  async function relink(id: string, filePath: string, preview?: RecoveryPreview) {
    const confirmation = preview ? confirmRecovery(preview) : {};
    const result = await ipc.relinkLocalSourceFile(id, filePath, confirmation.confirmChanged,
      confirmation.expectedCandidateHash, confirmation.expectedSourceRevision);
    if (sourceId() !== id) return;
    if (result.confirmationRequired) {
      setPreview({ ...result, path: filePath });
      return;
    }
    const boot = await ipc.getBootstrapState();
    if (sourceId() !== id) return;
    actions.updateWorks(boot.works);
    await actions.openLocalReaderForSource(result.source, result);
  }

  async function run(job: () => Promise<void>, isCurrent?: () => boolean) {
    if (busy()) return;
    const id = sourceId();
    setBusy(true);
    setError("");
    try {
      await job();
    } catch (err) {
      if (sourceId() === id && (!isCurrent || isCurrent())) setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  function browseLocal() {
    const id = sourceId();
    if (!id) return;
    setPreview(null);
    setError("");
    if (isTauri && !state.boot.platform.toLowerCase().includes("android") && !state.boot.platform.toLowerCase().includes("ios")) {
      void run(async () => {
        const picked = await ipc.pickLocalBookFile();
        if (picked && sourceId() === id) await relink(id, picked);
      });
    } else {
      if (picker) picker.value = "";
      picker?.click();
    }
  }

  async function recoverDav(input: DavRequest, previous?: RecoveryPreview) {
    const id = input.sourceId;
    if (!id || sourceId() !== id || input.accountId !== selectedAccountId() || busy()) return;
    const stillHere = davRecovery.begin(() => sourceId() === id && input.accountId === selectedAccountId());
    await run(async () => {
      const response = await actions.cacheBook({ ...input, ...(previous ? confirmRecovery(previous) : {}) });
      if (!stillHere()) return;
      if (response.confirmationRequired) {
        setPreview({ ...response, input });
        return;
      }
      if (response.cached.entry.stale) actions.setNotice(OFFLINE_BOOK_NOTICE);
      await actions.openBoundBook(id, response);
    }, stillHere);
  }

  async function fromWebDav() {
    const current = source();
    if (!current) return;
    const selected = account();
    const href = current.davHref;
    if (!selected || !href) {
      actions.browseForSource(current.sourceId);
      return;
    }
    setPreview(null);
    setDavAttempt(true);
    await recoverDav({ accountId: selected.accountId, href, sourceId: current.sourceId });
  }

  return (
    <ModalDialog open={Boolean(source())} onClose={actions.closeDialog} class="sheet" ariaLabel="取得內容並續讀">
      <Show when={source()}>
        {(item) => (
          <>
            <header class="overlay-head">
              <div>
                <h2 class="serif">取得內容並續讀</h2>
                <p class="meta">《{item().title}》 · {formatPositionSummary(item().position)}</p>
              </div>
              <button type="button" class="btn quiet" onClick={actions.closeDialog}>關閉</button>
            </header>
            <div class="overlay-body">
              <p>此來源已同步閱讀位置，請連結同一版本的書檔。</p>
              <input ref={(element) => { picker = element; }} type="file" accept=".epub,.pdf,.txt" hidden
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  const id = sourceId();
                  if (!file || !id) return;
                  void run(async () => {
                    const inspection = await ipc.importLocalFileBytes(file.name, await file.arrayBuffer());
                    if (sourceId() === id) await relink(id, inspection.inspection.filePath);
                  });
                }} />
              <Show when={item().davHref && state.bookAccounts.length > 1}>
                <label class="stage3-field">下載帳戶
                  <select value={account()?.accountId ?? ""} disabled={busy()} onChange={(event) => setAccountId(event.currentTarget.value)}>
                    <For each={state.bookAccounts}>{(option) => <option value={option.accountId}>{option.name}</option>}</For>
                  </select>
                </label>
              </Show>
              <div class="row-actions">
                <button type="button" class="btn" disabled={busy()} onClick={browseLocal}>選擇本機檔案連結</button>
                <button type="button" class="btn" disabled={busy()} onClick={() => void fromWebDav()}>從 WebDAV 下載快取</button>
                <Show when={davAttempt() && error()}>
                  <button type="button" class="btn quiet" disabled={busy()} onClick={() => actions.browseForSource(item().sourceId)}>改從書庫選檔</button>
                </Show>
              </div>
              <Show when={davAttempt() && state.cacheProgress?.href === item().davHref
                && state.cacheProgress?.accountId === account()?.accountId}>
                <BookCacheProgress progress={state.cacheProgress} />
              </Show>
              <Show when={preview()}>
                {(pending) => (
                  <>
                    <p class="alert" role="alert">
                      {pending().mismatchReason === "hash-or-identity" ? "書檔內容雜湊或識別資訊與原版本不同。" : "請確認這是此來源的書檔。"}
                      連結會保留原有閱讀錨點，內容有差異時，還原位置的精準度可能降低。
                    </p>
                    <button type="button" class="btn primary" disabled={busy()}
                      onClick={() => {
                        const current = pending();
                        if ("path" in current) void run(() => relink(item().sourceId, current.path, current));
                        else void recoverDav(current.input, current);
                      }}>確認連結並續讀</button>
                  </>
                )}
              </Show>
              <Show when={error()}><p class="alert" role="alert">{error()}</p></Show>
            </div>
          </>
        )}
      </Show>
    </ModalDialog>
  );
}
