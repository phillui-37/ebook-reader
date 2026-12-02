import type { CacheWebDavBookInput, RecoveryPreview } from "../types";
import { createEffect, createMemo, createSignal, createStore, flush, For, onCleanup, Show, useContext } from "solid-js";
import { BookCacheProgress } from "../components/BookCacheProgress";
import { ipc, type DavAccountPublic, type DavDirectoryEntry, type DavPreset, type SaveDavAccountInput } from "../ipc";
import { applyDavCacheResult, buildNextcloudDavUrl, confirmRecovery, createOperationScope, davReadOptions, DEFAULT_NEXTCLOUD_URL, DEFAULT_SYNC_HREF, OFFLINE_BOOK_NOTICE, validateCustomDavUrl } from "../stage3-helpers";
import { AppStoreContext } from "../state/appStore";

function accountFields(account?: DavAccountPublic): SaveDavAccountInput {
  return {
    accountId: account?.accountId ?? "",
    name: account?.name ?? "WebDAV",
    preset: account?.preset ?? "nextcloud",
    baseUrl: account?.baseUrl ?? DEFAULT_NEXTCLOUD_URL,
    bookRootHref: account?.bookRootHref ?? "/",
    syncHref: account?.syncHref ?? DEFAULT_SYNC_HREF,
    username: account?.username ?? "",
    secret: "",
    clearSecret: false,
  };
}

const OLD_CACHE_NOTICE = "已保留可閱讀的舊快取。";
const BOOK_EXTENSION = /\.(epub|pdf|txt)$/iu;
function pathLabel(segment: string) {
  try { return decodeURIComponent(segment); } catch { return segment; }
}

export function WebDavScreen() {
  const [state, actions] = useContext(AppStoreContext);
  const binding = createMemo(() => state.boot.works
    .flatMap((work) => work.editions.flatMap((edition) => edition.sources))
    .find((source) => source.sourceId === state.bindSourceId));
  const [selected, setSelected] = createSignal<string | null>(null);
  const selectedAccount = createMemo(() => selected() === "" ? undefined
    : state.accounts.find((item) => item.accountId === (selected() ?? binding()?.davAccountId))
      ?? state.accounts[0]);
  const [form, setForm] = createStore(accountFields());
  const [href, setHref] = createSignal("");
  const [entries, setEntries] = createSignal<DavDirectoryEntry[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [accountBusy, setAccountBusy] = createSignal(false);
  const [testingConnection, setTestingConnection] = createSignal(false);
  const [accountMessage, setAccountMessage] = createSignal("");
  const [accountError, setAccountError] = createSignal("");
  const [listingError, setListingError] = createSignal("");
  const [downloadError, setDownloadError] = createSignal("");
  const [downloadNotice, setDownloadNotice] = createSignal("");
  const [downloadBusy, setDownloadBusy] = createSignal(false);
  type Attempt = { entry: DavDirectoryEntry; action: "import" | "refresh" | "read" };
  type DavRequest = Omit<CacheWebDavBookInput, "requestId">;
  type PendingRecovery = { input: DavRequest; preview: RecoveryPreview };
  const [attempt, setAttempt] = createSignal<Attempt | null>(null);
  const [pending, setPending] = createSignal<PendingRecovery | null>(null);
  const preview = createMemo(() => {
    try {
      if (form.preset === "nextcloud") return buildNextcloudDavUrl(form.baseUrl.trim(), form.username);
      const url = validateCustomDavUrl(form.baseUrl.trim(), Boolean(form.username || form.secret));
      if (!url.pathname.endsWith("/")) url.pathname += "/";
      return url.href;
    } catch {
      return "";
    }
  });
  const crumbs = createMemo(() => {
    const segments = href().split("/").filter(Boolean);
    return segments.map((segment, index) => ({
      label: pathLabel(segment),
      href: segments.slice(0, index + 1).join("/") + "/",
    }));
  });
  const browsing = createOperationScope();
  const accountOperation = createOperationScope();
  const connectionTest = createOperationScope();
  const downloads = createOperationScope();
  onCleanup(() => {
    browsing.dispose();
    accountOperation.dispose();
    connectionTest.dispose();
    downloads.dispose();
  });

  async function browse(accountId: string, directory: string) {
    const isCurrent = browsing.begin(() => selectedAccount()?.accountId === accountId);
    setPending(null);
    setLoading(true);
    setEntries([]);
    setListingError("");
    try {
      const listing = await ipc.listWebdavDirectory(accountId, directory);
      if (!isCurrent()) return;
      setHref(listing.href);
      setEntries(listing.entries.filter((entry) => entry.isCollection || BOOK_EXTENSION.test(entry.displayName) || BOOK_EXTENSION.test(entry.href)));
    } catch (error) {
      if (isCurrent()) setListingError(String(error));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }

  createEffect(
    () => ({ account: selectedAccount(), selected: selected() }),
    (selection) => {
      connectionTest.begin();
      setTestingConnection(false);
      setAccountMessage("");
      setAccountError("");
      setForm((draft) => { Object.assign(draft, accountFields(selection.account)); });
      setHref("");
      setEntries([]);
      setLoading(false);
      setListingError("");
      setDownloadError("");
      setDownloadNotice("");
      setAttempt(null);
      browsing.begin();
      downloads.begin();
      setDownloadBusy(false);
      setPending(null);
      if (selection.account) void browse(selection.account.accountId, "");
    },
  );

  function changePreset(preset: DavPreset) {
    setForm((draft) => {
      if (draft.preset === preset) return;
      draft.preset = preset;
      if (preset === "custom" && draft.baseUrl === DEFAULT_NEXTCLOUD_URL) draft.baseUrl = "";
      if (preset === "nextcloud" && !draft.baseUrl) draft.baseUrl = DEFAULT_NEXTCLOUD_URL;
    });
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    const isCurrent = accountOperation.begin();
    setAccountBusy(true);
    setAccountError("");
    setAccountMessage("");
    try {
      const baseUrl = form.baseUrl.trim();
      if (form.preset === "nextcloud") buildNextcloudDavUrl(baseUrl, form.username);
      else validateCustomDavUrl(baseUrl, Boolean(form.username || form.secret));
      const saved = await ipc.saveWebdavConfig({
        ...form, baseUrl, name: form.name.trim() || "WebDAV",
        accountId: form.accountId || crypto.randomUUID(),
        bookRootHref: form.bookRootHref.trim(), syncHref: form.syncHref.trim() || DEFAULT_SYNC_HREF,
      });
      if (!isCurrent()) return;
      await actions.reloadDavAccounts();
      if (!isCurrent()) return;
      setSelected(saved.accountId);
      setForm((draft) => { Object.assign(draft, accountFields(saved)); });
      flush();
      setAccountMessage("已儲存 WebDAV 設定。");
    } catch (error) {
      if (isCurrent()) setAccountError(String(error));
    } finally {
      if (isCurrent()) setAccountBusy(false);
    }
  }

  async function testConnection() {
    const accountId = selectedAccount()?.accountId;
    if (!accountId) return;
    const stillHere = connectionTest.begin(() => selectedAccount()?.accountId === accountId);
    setTestingConnection(true);
    setAccountError("");
    setAccountMessage("");
    try {
      const result = await ipc.testWebdavConnection(accountId);
      if (!stillHere()) return;
      setAccountMessage(`連線成功（HTTP ${result.status}）。`);
    } catch (error) {
      if (stillHere()) setAccountError(String(error));
    } finally {
      if (stillHere()) setTestingConnection(false);
    }
  }

  async function download(entry: DavDirectoryEntry, action: Attempt["action"], recovery?: PendingRecovery) {
    const account = selectedAccount();
    if (!account || loading() || downloadBusy()) return;
    const sourceId = state.bindSourceId;
    const isCurrent = downloads.begin();
    const stillHere = () => isCurrent() && state.screen === "webdav" && state.bindSourceId === sourceId;
    if (!recovery) setPending(null);
    setAttempt({ entry, action });
    setDownloadBusy(true);
    setDownloadError("");
    setDownloadNotice("");
    try {
      const base: DavRequest = {
        accountId: account.accountId, href: entry.href, sourceId,
        ...davReadOptions(entry, action === "refresh"),
      };
      const input = recovery?.input ?? base;
      const response = await actions.cacheBook({ ...input, ...(recovery ? confirmRecovery(recovery.preview) : {}) });
      if (!stillHere()) return;

      const recordCache = (result: typeof response) => {
        const local = result.cached.entry;
        setEntries((values) => values.map((item) => item.href === entry.href
          ? applyDavCacheResult(item, local) : item));
        if (local.stale) setDownloadNotice(action === "read" ? OFFLINE_BOOK_NOTICE : OLD_CACHE_NOTICE);
        return local;
      };
      const local = recordCache(response);
      if (input.sourceId) {
        if (response.confirmationRequired) {
          setPending({ input, preview: response });
          return;
        }
        setPending(null);
        if (local.stale) actions.setNotice(OFFLINE_BOOK_NOTICE);
        await actions.openBoundBook(input.sourceId, response);
        return;
      }
      if (action === "refresh") {
        setDownloadNotice(local.stale ? "更新失敗，已保留可閱讀的舊快取。" : "書檔快取已更新。");
        return;
      }
      if (action === "read") {
        const exact = response.candidates.filter((candidate) => candidate.kind === "exact-source-hash" && candidate.sourceId);
        if (exact.length === 1 && exact[0].sourceId) {
          const match = state.boot.works.flatMap((work) => work.editions.flatMap((edition) => edition.sources))
            .find((source) => source.sourceId === exact[0].sourceId);
          if (match && !match.contentMissing && match.url === local.path) {
            if (local.stale) actions.setNotice(OFFLINE_BOOK_NOTICE);
            await actions.openLocalReaderForSource(match);
            return;
          }
          if (match) {
            const linkInput = { ...base, sourceId: match.sourceId };
            const linked = await actions.cacheBook(linkInput);
            if (!stillHere()) return;
            const linkedCache = recordCache(linked);
            if (linked.confirmationRequired) {
              setPending({ input: linkInput, preview: linked });
              return;
            }
            if (linkedCache.stale) actions.setNotice(OFFLINE_BOOK_NOTICE);
            await actions.openBoundBook(match.sourceId, linked);
            return;
          }
        }
        if (!response.candidates.length) {
          const book = response.inspection;
          const title = book.title || entry.displayName.replace(BOOK_EXTENSION, "");
          const works = await ipc.upsertSourceAndPosition({
            providerId: book.providerId, title, author: book.author ?? "", url: local.path,
            identityKey: book.identityKey || `${book.providerId}:sha256:${book.fileHash.slice(0, 24)}`,
            language: book.language, fileHash: book.fileHash, fileSize: book.fileSize,
            editionLabel: book.editionLabel, detectedDirection: book.detectedDirection,
            directionPref: book.detectedDirection ? "auto" : "vertical-rl",
            seriesName: book.seriesName, volumeNumber: book.volumeNumber, coverDataUrl: book.coverDataUrl,
            relation: "separate",
          }, { accountId: local.accountId, href: local.href });
          if (!stillHere()) return;
          const source = works.flatMap((work) => work.editions.flatMap((edition) => edition.sources))
            .find((item) => item.url === local.path && item.davHref === local.href);
          if (local.stale) actions.setNotice(OFFLINE_BOOK_NOTICE);
          await actions.completeLocalImport(works, source ?? null, title);
          return;
        }
      }
      if (action === "read" && local.stale) actions.setNotice(OFFLINE_BOOK_NOTICE);
      actions.inspectCachedBook(response);
    } catch (error) {
      if (stillHere()) setDownloadError(String(error));
    } finally {
      if (isCurrent()) setDownloadBusy(false);
    }
  }

  const visibleEntries = createMemo(() => entries().filter((entry) =>
    entry.isCollection || !binding() || [entry.displayName, pathLabel(entry.href)].some((name) =>
      name.toLowerCase().endsWith("." + binding()?.providerId.slice("local-".length))),
  ));

  return (
    <div class="stack stage3">
      <h1 class="serif">WebDAV 書庫</h1>
      <Show when={binding()}>
        {(source) => (
          <div class="panel row-actions">
            <span>選擇書檔以連結《{source().title}》，原有閱讀位置會保留。</span>
            <button type="button" class="btn quiet" onClick={() => actions.browseForSource(null)}>取消連結</button>
          </div>
        )}
      </Show>
      <Show when={pending()}>
        {(recovery) => (
          <div class="panel">
            <p class="alert" role="alert"><strong>{attempt()?.entry.displayName}</strong>{" "}此書檔與原有來源或上次預覽不同。連結會保留原有閱讀錨點，還原精準度可能降低。</p>
            <div class="row-actions">
              <button type="button" class="btn primary" disabled={downloadBusy()} onClick={() => {
                const current = attempt();
                if (current) void download(current.entry, current.action, recovery());
              }}>確認連結並繼續</button>
              <button type="button" class="btn quiet" disabled={downloadBusy()} onClick={() => setPending(null)}>取消</button>
            </div>
          </div>
        )}
      </Show>
      <section class="panel" aria-label="WebDAV 帳戶">
        <div class="heading">
          <h2 class="serif">帳戶設定</h2>
          <Show when={state.accounts.length}>
            <button type="button" class="btn quiet" disabled={accountBusy() || downloadBusy()} onClick={() => setSelected("")}>新增帳戶</button>
          </Show>
        </div>
        <Show when={state.accounts.length}>
          <label class="stage3-field">
            帳戶
            <select value={selectedAccount()?.accountId ?? ""} disabled={accountBusy() || downloadBusy()} onChange={(event) => setSelected(event.currentTarget.value)}>
              <option value="">新帳戶</option>
              <For each={state.accounts}>{(item) => <option value={item.accountId}>{item.name}</option>}</For>
            </select>
          </label>
        </Show>
        <form onSubmit={(event) => void save(event)}>
          <fieldset disabled={accountBusy() || testingConnection() || downloadBusy()}>
            <div class="stage3-fields">
              <label>預設
                <select value={form.preset} onChange={(event) => changePreset(event.currentTarget.value as DavPreset)}>
                  <option value="nextcloud">Nextcloud</option>
                  <option value="custom">自訂 WebDAV</option>
                </select>
              </label>
              <label>帳戶名稱
                <input value={form.name} onInput={(event) => setForm((draft) => { draft.name = event.currentTarget.value; })} />
              </label>
              <label>伺服器網址
                <input type="url" value={form.baseUrl} placeholder={form.preset === "nextcloud" ? DEFAULT_NEXTCLOUD_URL : "https://host/dav/"} required={form.preset === "custom"}
                  onInput={(event) => setForm((draft) => { draft.baseUrl = event.currentTarget.value; })} />
              </label>
              <label>使用者名稱
                <input autocomplete="username" value={form.username} required={form.preset === "nextcloud"}
                  onInput={(event) => setForm((draft) => { draft.username = event.currentTarget.value; })} />
              </label>
              <label>書庫根路徑
                <input value={form.bookRootHref} onInput={(event) => setForm((draft) => { draft.bookRootHref = event.currentTarget.value; })} />
              </label>
              <label>進度同步路徑
                <input value={form.syncHref} placeholder={DEFAULT_SYNC_HREF} onInput={(event) => setForm((draft) => { draft.syncHref = event.currentTarget.value; })} />
              </label>
              <label>密碼
                <input type="password" autocomplete="off" value={form.secret ?? ""} disabled={form.clearSecret}
                  placeholder={selectedAccount()?.hasCredential ? "已儲存密碼，留空保留" : ""}
                  onInput={(event) => setForm((draft) => { draft.secret = event.currentTarget.value; })} />
              </label>
              <Show when={selectedAccount()?.hasCredential}>
                <label class="stage3-check">
                  <input type="checkbox" checked={form.clearSecret ?? false} onChange={(event) => setForm((draft) => { draft.clearSecret = event.currentTarget.checked; })} />
                  清除已存密碼
                </label>
              </Show>
            </div>
            <Show when={preview()}><p class="meta">DAV 網址　<code>{preview()}</code></p></Show>
            <div class="row-actions">
              <button type="submit" class="btn primary">儲存設定</button>
              <button type="button" class="btn" disabled={!selectedAccount()} onClick={() => void testConnection()}>測試已儲存的連線</button>
            </div>
          </fieldset>
        </form>
        <Show when={accountMessage()}><p role="status">{accountMessage()}</p></Show>
        <Show when={accountError()}><p class="alert" role="alert">{accountError()}</p></Show>
      </section>

      <Show when={selectedAccount()}>
        {(account) => (
          <section aria-label="遠端書檔">
            <div class="heading">
              <h2 class="serif">遠端書檔</h2>
              <button type="button" class="btn" disabled={loading() || downloadBusy()} onClick={() => void browse(account().accountId, href())}>重新整理</button>
            </div>
            <nav class="dav-crumbs" aria-label="書庫路徑">
              <button type="button" class="btn quiet" disabled={downloadBusy()} aria-current={href() ? undefined : "location"}
                onClick={() => void browse(account().accountId, "")}>書庫根目錄</button>
              <For each={crumbs()}>
                {(crumb) => (
                  <>
                    <span aria-hidden="true">/</span>
                    <button type="button" class="btn quiet" disabled={downloadBusy()} aria-current={crumb.href === href() ? "location" : undefined}
                      onClick={() => void browse(account().accountId, crumb.href)}>{crumb.label}</button>
                  </>
                )}
              </For>
            </nav>
            <Show when={loading()}><p class="meta" role="status">正在讀取遠端書庫…</p></Show>
            <Show when={listingError()}><p class="alert" role="alert">{listingError()}</p></Show>
            <Show when={!loading() && !listingError() && !visibleEntries().length}><p class="meta">這個資料夾沒有可用書檔。</p></Show>
            <ul class="dav-files">
              <For each={visibleEntries()}>
                {(entry) => (
                  <li class="dav-file">
                    <Show when={!entry.isCollection} fallback={
                      <button type="button" class="btn quiet" disabled={loading() || downloadBusy()} onClick={() => { if (!loading()) void browse(account().accountId, entry.href); }}>
                        {entry.displayName}　／
                      </button>
                    }>
                      <div>
                        <strong>{entry.displayName}</strong>
                        <div class="dav-file-meta meta">
                          <span class={["badge", entry.stale && "accent"]}>{entry.stale ? "過期（離線可讀）" : entry.cached ? "已快取" : "未快取"}</span>
                          <span>{entry.contentLength == null ? "大小未知" : `${entry.contentLength.toLocaleString()} B`}</span>
                          <Show when={entry.etag}><code>ETag {entry.etag}</code></Show>
                        </div>
                      </div>
                      <div class="row-actions">
                        <Show when={!binding()} fallback={
                          <button type="button" class="btn primary" disabled={loading() || downloadBusy()} onClick={() => void download(entry, "read")}>連結並續讀</button>
                        }>
                          <button type="button" class="btn" disabled={loading() || downloadBusy()} onClick={() => void download(entry, "import")}>快取並匯入</button>
                          <Show when={entry.cached}>
                            <button type="button" class="btn quiet" disabled={loading() || downloadBusy()} onClick={() => void download(entry, "refresh")}>更新快取</button>
                          </Show>
                          <button type="button" class="btn quiet" disabled={loading() || downloadBusy()} onClick={() => void download(entry, "read")}>直接閱讀</button>
                        </Show>
                      </div>
                      <Show when={attempt()?.entry.href === entry.href && state.cacheProgress?.accountId === account().accountId}>
                        <div class="dav-transfer">
                          <BookCacheProgress progress={state.cacheProgress} />
                          <Show when={downloadNotice()}><p role="status">{downloadNotice()}</p></Show>
                          <Show when={downloadError()}><p class="alert" role="alert">{downloadError()}</p></Show>
                          <Show when={downloadError() || state.cacheProgress?.state === "stale"}>
                            <button type="button" class="btn" disabled={loading() || downloadBusy()} onClick={() => void download(entry, attempt()?.action ?? "import")}>重試</button>
                          </Show>
                        </div>
                      </Show>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </section>
        )}
      </Show>
    </div>
  );
}
