import { buildNextcloudDavUrl, validateCustomDavUrl } from "./stage3-helpers.ts";
import type {
  BookCacheProgress, CachedBookEntry, CacheWebDavBookInput, CacheWebDavBookResponse,
  ConflictChoice, DavAccountPublic, DavAccountPurpose, DavDirectoryEntry, DavDirectoryListing, LocalInspectionResponse,
  SaveDavAccountInput, SourcePosition, SourceRecord, RecoveryConfirmation, RecoveryPreview, SyncConflictRecord, SyncNowInput, SyncStateSummary, WorkSummary,
} from "./types.ts";

const TICK = "2026-12-02T12:00:00.000Z";
const copy = structuredClone;
const error = (code: string, message: string) => new Error(`[${code}] ${message}`);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

type RemoteBook = { href: string; displayName: string; contentLength: number | null; etag: string | null; isCollection: boolean };
const BOOKS: RemoteBook[] = [
  { href: "novels/", displayName: "小說", contentLength: null, etag: null, isCollection: true },
  { href: "coastal-night-train.epub", displayName: "coastal-night-train.epub", contentLength: 12345, etag: '"epub-1"', isCollection: false },
  { href: "sample.pdf", displayName: "sample.pdf", contentLength: 12345, etag: '"pdf-1"', isCollection: false },
  { href: "novels/sample.txt", displayName: "sample.txt", contentLength: null, etag: '"txt-1"', isCollection: false },
];

export function mockRecoveryPreview(
  source: SourceRecord,
  info: LocalInspectionResponse["inspection"],
  input: RecoveryConfirmation,
  local: boolean,
): RecoveryPreview & { contentChanged: boolean } {
  const hashes = [source.fileHash, source.position?.contentHash].filter((hash) => hash?.trim());
  const contentChanged = hashes.length
    ? hashes.some((hash) => hash?.toLowerCase() !== info.fileHash.toLowerCase())
    : Boolean(source.identityKey && source.identityKey !== info.identityKey
      && source.identityKey !== `${info.providerId}:sha256:${info.fileHash.slice(0, 24)}`);
  const revision = JSON.stringify(source);
  const confirmationRequired = input.confirmChanged
    ? input.expectedCandidateHash !== info.fileHash || input.expectedSourceRevision !== revision
    : contentChanged || (local && Boolean(source.contentMissing));
  return {
    contentChanged, confirmationRequired,
    candidateHash: confirmationRequired ? info.fileHash : null,
    sourceRevision: confirmationRequired ? revision : null,
    mismatchReason: !confirmationRequired ? null : contentChanged ? "hash-or-identity"
      : input.confirmChanged ? "preview-changed" : "missing-content",
  };
}

function safeHref(value: string): string {
  const href = value.replace(/^\/+|\/+$/gu, "");
  try {
    if (href && !href.split("/").every((part) => {
      const segment = decodeURIComponent(part);
      return segment.length > 0 && !/[/:\\?#]/u.test(segment) && !segment.includes(String.fromCharCode(0)) && segment !== "." && segment !== "..";
    })) throw error("invalidDavPath", "WebDAV 路徑無效。");
  } catch {
    throw error("invalidDavPath", "WebDAV 路徑無效。");
  }
  return href;
}

interface Target {
  baseline: Map<string, unknown>;
  remote: Map<string, unknown>;
  conflicts: SyncConflictRecord[];
  revision: string | null;
  syncedAt: string | null;
}

export function createMockStage3(
  getWorks: () => WorkSummary[],
  inspect: (path: string) => Promise<LocalInspectionResponse>,
) {
  const accounts = new Map<string, DavAccountPublic>();
  const cache = new Map<string, { entry: CachedBookEntry; inspected: LocalInspectionResponse }>();
  const targets = new Map<string, Target>();
  const listeners = new Set<(progress: BookCacheProgress) => void>();
  const works = getWorks;
  const sources = () => works().flatMap((work) => work.editions.flatMap((edition) => edition.sources));
  let offline = false;
  let revision = 0;

  function account(id: string, expectedPurpose?: DavAccountPurpose): DavAccountPublic {
    const config = accounts.get(id);
    if (!config) throw error("notFound", "找不到 WebDAV 帳戶。");
    if (expectedPurpose && config.purpose !== expectedPurpose) {
      throw error("preconditionFailed", "WebDAV 帳戶用途不符。");
    }
    return config;
  }

  function requireOnline() {
    if (offline) throw error("offline", "目前為離線模式。");
  }

  function capture() {
    const entries = new Map<string, unknown>();
    for (const work of works()) {
      const { title, author, status, seriesName, volumeNumber } = work;
      entries.set(`work:${work.workId}`, { title, author, status, seriesName, volumeNumber });
      for (const edition of work.editions) {
        entries.set(`edition:${edition.editionId}`, { label: edition.label, workId: edition.workId });
        for (const source of edition.sources) {
          entries.set(`source:${source.sourceId}`, {
            identityKey: source.identityKey, providerId: source.providerId, title: source.title,
            fileHash: source.fileHash, davHref: source.davHref, directionPref: source.directionPref,
          });
          if (source.position) {
            const position = copy(source.position);
            if (source.providerId.startsWith("local-")) delete position.url;
            entries.set(`position:${source.sourceId}`, position);
          }
        }
      }
    }
    return entries;
  }

  function target(id: string): Target {
    const existing = targets.get(id);
    if (existing) return existing;
    const next = { baseline: new Map(), remote: new Map(), conflicts: [], revision: null, syncedAt: null };
    targets.set(id, next);
    return next;
  }

  function summary(id: string): SyncStateSummary {
    const t = target(id);
    const local = capture();
    const keys = new Set([...local.keys(), ...t.baseline.keys()]);
    return copy({
      offline,
      pendingChangesCount: [...keys].filter((key) => !same(local.get(key), t.baseline.get(key))).length,
      lastSyncedAt: t.syncedAt,
      lastRevision: t.revision,
      conflicts: t.conflicts,
    });
  }

  function apply(key: string, value: unknown) {
    const colon = key.indexOf(":");
    const kind = key.slice(0, colon);
    const id = key.slice(colon + 1);
    if (kind === "position") {
      const source = sources().find((entry) => entry.sourceId === id);
      if (source) source.position = copy(value as SourcePosition | null | undefined) ?? null;
    } else if (kind === "work" && value) {
      const work = works().find((entry) => entry.workId === id);
      if (work) Object.assign(work, copy(value));
    }
  }

  function withValue(map: Map<string, unknown>, key: string, value: unknown) {
    if (value === undefined) map.delete(key);
    else map.set(key, copy(value));
  }

  function sync(input: SyncNowInput) {
    requireOnline();
    if (input.backend === "webdav") account(input.accountId ?? "", "sync");
    const t = target(input.targetId);
    const local = capture();
    const merged = new Map(t.remote);
    const keys = new Set([...local.keys(), ...t.baseline.keys(), ...t.remote.keys()]);
    const conflicts: SyncConflictRecord[] = [];

    for (const key of keys) {
      const existing = t.conflicts.find((conflict) => conflict.conflictId === key);
      const base = t.baseline.get(key);
      const left = local.get(key);
      const right = t.remote.get(key);
      if (!same(left, right) && (existing || (!same(left, base) && !same(right, base)))) {
        const [kind, id] = key.split(":", 2);
        const previous = existing && same(existing.local, left) && same(existing.remote, right);
        conflicts.push({
          conflictId: key, targetId: input.targetId, entityKey: id,
          entityKind: kind === "position" ? "source" : kind,
          field: kind === "position" ? "position" : "entity",
          label: sources().find((item) => item.sourceId === id)?.title
            ?? works().find((item) => item.workId === id)?.title ?? id,
          base: base ?? null, local: left ?? null, remote: right ?? null,
          revision: previous ? existing.revision : `conflict-${++revision}`, createdAt: TICK,
        });
      } else {
        const value = same(left, base) ? right : left;
        if (!same(left, value)) apply(key, value);
        withValue(merged, key, value);
      }
    }
    t.conflicts = conflicts;
    if (!conflicts.length) {
      if (!same([...merged], [...t.remote]) || !t.revision) t.revision = `remote-${++revision}`;
      t.remote = merged;
      t.baseline = new Map(merged);
      t.syncedAt = TICK;
    }
    return {
      outcome: { status: conflicts.length ? "conflict" : "synced", conflicts: copy(conflicts), revision: t.revision },
      state: summary(input.targetId), works: copy(works()),
    };
  }

  return {
    listAccounts: (purpose?: DavAccountPurpose) => copy(
      [...accounts.values()]
        .filter((entry) => !purpose || entry.purpose === purpose)
        .sort((a, b) => a.name.localeCompare(b.name) || a.accountId.localeCompare(b.accountId)),
    ),
    getAccount: (id: string) => copy(accounts.get(id) ?? null),
    saveAccount(input: SaveDavAccountInput): DavAccountPublic {
      const { secret, clearSecret, accountId, name, preset, baseUrl, bookRootHref, syncHref, username } = input;
      const purpose: DavAccountPurpose = input.purpose ?? "books";
      const old = accounts.get(accountId);
      if (old && old.purpose !== purpose) {
        throw error("preconditionFailed", "無法變更既有 WebDAV 設定的用途。");
      }
      const url = validateCustomDavUrl(baseUrl || (preset === "nextcloud" ? buildNextcloudDavUrl("", username) : ""), Boolean(username || secret));
      const endpoint = preset === "nextcloud" ? buildNextcloudDavUrl(baseUrl, username) : url.href;
      safeHref(bookRootHref);
      safeHref(syncHref);
      if (purpose === "sync" && (!syncHref.replace(/^\/+|\/+$/gu, "") || syncHref.endsWith("/"))) {
        throw error("invalidDavPath", "進度同步路徑必須指向檔案。");
      }
      const oldEndpoint = old && (old.preset === "nextcloud" ? buildNextcloudDavUrl(old.baseUrl, old.username) : new URL(old.baseUrl).href);
      const hasCredential = !clearSecret && (Boolean(secret) || Boolean(
        old?.hasCredential && old.username === username && oldEndpoint && new URL(oldEndpoint).origin === url.origin,
      ));
      validateCustomDavUrl(url.href, Boolean(username || hasCredential));
      if (purpose === "books" && old && (oldEndpoint !== endpoint || old.bookRootHref !== bookRootHref || old.username !== username || old.preset !== preset)) {
        for (const [key, { entry }] of cache) if (entry.accountId === accountId) cache.delete(key);
      }
      const next: DavAccountPublic = {
        accountId, name, purpose, preset, baseUrl, bookRootHref, syncHref, username, hasCredential, updatedAt: TICK,
      };
      accounts.set(accountId, next);
      return copy(next);
    },
    testConnection(id: string) {
      requireOnline();
      account(id);
      return { status: 207 };
    },
    listDirectory(accountId: string, href: string): DavDirectoryListing {
      requireOnline();
      account(accountId, "books");
      const dir = safeHref(href);
      if (dir && !BOOKS.some((book) => book.isCollection && book.href === dir + "/")) {
        throw error("notFound", "找不到 WebDAV 資料夾。");
      }
      const prefix = dir ? dir + "/" : "";
      const entries: DavDirectoryEntry[] = BOOKS
        .filter((book) => book.href.startsWith(prefix) && book.href !== prefix
          && !book.href.slice(prefix.length).replace(/\/$/u, "").includes("/"))
        .map((book) => {
          const local = cache.get(JSON.stringify([accountId, book.href]))?.entry;
          return {
            ...book, contentType: null, lastModified: TICK, cached: Boolean(local),
            stale: local?.stale ?? false, cachedAt: local?.cachedAt ?? null, localSha256: local?.sha256 ?? null,
          };
        });
      return { accountId, href, entries };
    },
    listen(cb: (progress: BookCacheProgress) => void) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    async cacheBook(input: CacheWebDavBookInput): Promise<CacheWebDavBookResponse> {
      const { accountId, requestId, href } = input;
      const total = input.expectedSize ?? null;
      let received = 0;
      const emit = (state: BookCacheProgress["state"], totalBytes = total) => {
        for (const listener of listeners) listener({ accountId, requestId, href, state, receivedBytes: received, totalBytes });
      };
      emit("queued");
      try {
        const configured = account(accountId, "books");
        const book = BOOKS.find((item) => !item.isCollection && item.href === safeHref(href));
        if (!book) throw error("notFound", "找不到 WebDAV 書籍。");
        const key = JSON.stringify([accountId, book.href]);
        const previous = cache.get(key);
        const path = "mock://dav/" + book.href;
        const confirming = Boolean(input.sourceId && input.confirmChanged);
        const expectedEtag = !confirming && input.expectedEtag?.startsWith('"') ? input.expectedEtag : null;
        const expectedSize = confirming ? null : total;
        const matches = (entry: Pick<CachedBookEntry, "etag" | "size" | "sha256">) =>
          (!expectedEtag || expectedEtag === entry.etag)
          && (expectedSize === null || expectedSize === entry.size)
          && (!input.expectedSha256 || input.expectedSha256 === entry.sha256);
        let cached = previous;
        let refreshError: string | null = null;
        if (!cached || cached.entry.stale || confirming || input.forceRefresh || !matches(cached.entry)) {
          if (offline) {
            refreshError = "offline";
          } else {
            const inspected = await inspect(path);
            const info = inspected.inspection;
            const entry: CachedBookEntry = {
              accountId, href: book.href, etag: book.etag, sha256: info.fileHash, size: info.fileSize,
              path, cachedAt: TICK, lastVerifiedAt: TICK, stale: false,
            };
            if (!matches(entry)) {
              refreshError = input.expectedSha256 && input.expectedSha256 !== entry.sha256
                ? "integrityMismatch" : "preconditionFailed";
            } else {
              received = Math.floor(entry.size / 2);
              emit("downloading", total ?? book.contentLength);
              await delay();
              received = entry.size;
              emit("downloading", total ?? book.contentLength);
              cached = { entry, inspected };
            }
          }
        }
        if (!cached) throw error(refreshError ?? "notFound", "無法取得 WebDAV 書籍。");
        if (account(accountId, "books") !== configured) throw error("preconditionFailed", "WebDAV 帳戶已變更。");
        const { inspected } = cached;
        const info = inspected.inspection;
        const entry = { ...cached.entry, stale: Boolean(refreshError) };
        received = entry.size;
        emit("verifying", entry.size);
        cache.set(key, { entry, inspected });
        let recovery: RecoveryPreview & { contentChanged: boolean } = { confirmationRequired: false, contentChanged: false };
        if (input.sourceId) {
          const source = sources().find((item) => item.sourceId === input.sourceId);
          if (!source) throw error("notFound", "找不到來源。");
          if (source.providerId !== info.providerId) throw error("unsupportedFormat", "檔案格式與來源不符。");
          recovery = mockRecoveryPreview(source, info, input, false);
          if (!recovery.confirmationRequired) Object.assign(source, {
            url: path, fileHash: info.fileHash, fileSize: info.fileSize,
            davAccountId: accountId, davHref: book.href, contentMissing: false,
          });
        }
        emit(entry.stale ? "stale" : "ready", entry.size);
        return { ...inspected, cached: { entry, refreshError }, ...recovery, works: input.sourceId && !recovery.confirmationRequired ? copy(works()) : undefined };
      } catch (err) {
        emit("error");
        throw err;
      }
    },
    summary,
    setOffline(value: boolean, targetId = "webdav") {
      offline = value;
      return summary(targetId);
    },
    sync,
    setRemotePosition(targetId: string, sourceId: string, position: SourcePosition) {
      const t = target(targetId);
      const next = copy(position);
      if (sources().find((source) => source.sourceId === sourceId)?.providerId.startsWith("local-")) delete next.url;
      withValue(t.remote, `position:${sourceId}`, next);
      t.revision = `remote-${++revision}`;
    },
    resolve(targetId: string, conflictId: string, expectedRevision: string, choice: ConflictChoice) {
      const t = target(targetId);
      const conflict = t.conflicts.find((item) => item.conflictId === conflictId);
      const latest = capture().get(conflictId) ?? null;
      const refreshed = !conflict || conflict.revision !== expectedRevision || !same(conflict.local, latest);
      if (conflict && !same(conflict.local, latest)) {
        conflict.local = latest;
        conflict.revision = `conflict-${++revision}`;
      }
      if (conflict && !refreshed) {
        withValue(t.baseline, conflictId, conflict.remote ?? undefined);
        if (choice === "remote") apply(conflictId, conflict.remote);
        t.conflicts = t.conflicts.filter((item) => item !== conflict);
      }
      return { state: summary(targetId), works: copy(works()), refreshed };
    },
  };
}
