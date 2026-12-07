import type { DavDirectoryEntry, SourceRecord, WorkSummary } from "./types";

export type DavFormatFilter = "all" | "folders" | "epub" | "pdf" | "txt";
export type DavLocalFilter = "all" | "cached" | "uncached" | "imported" | "not-imported";
export type DavSort = "name-asc" | "name-desc" | "modified-newest" | "modified-oldest" | "size-largest" | "size-smallest";

export function normalizeDavHref(href: string): string {
  return href.trim().replace(/^\/+/u, "");
}

export function normalizeDavDirHref(href: string): string {
  return href.trim().replace(/^\/+|\/+$/gu, "");
}

export function shouldCancelLongPress(start: { x: number; y: number }, current: { x: number; y: number }, threshold = 10): boolean {
  return Math.hypot(current.x - start.x, current.y - start.y) > threshold;
}

export function toggleHrefSelection(selected: string[], href: string): string[] {
  return selected.includes(href) ? selected.filter((item) => item !== href) : [...selected, href];
}

export function selectableHrefs(entries: DavDirectoryEntry[]): string[] {
  return entries.filter((entry) => !entry.isCollection).map((entry) => entry.href);
}

export function buildImportedSourceMap(accountId: string, works: WorkSummary[]): Map<string, SourceRecord> {
  const map = new Map<string, SourceRecord>();
  if (!accountId) return map;
  for (const work of works) {
    for (const edition of work.editions) {
      for (const source of edition.sources) {
        if (source.davAccountId === accountId && source.davHref) {
          const key = normalizeDavHref(source.davHref);
          if (key && !map.has(key)) map.set(key, source);
        }
        for (const alias of source.davAliases ?? []) {
          if (alias.accountId === accountId && alias.href) {
            const key = normalizeDavHref(alias.href);
            if (key && !map.has(key)) map.set(key, source);
          }
        }
      }
    }
  }
  return map;
}

export function importedSource(
  entry: DavDirectoryEntry,
  accountId: string,
  works: WorkSummary[],
  importedMap?: ReadonlyMap<string, SourceRecord>,
) {
  const href = normalizeDavHref(entry.href);
  if (importedMap) return importedMap.get(href);
  return buildImportedSourceMap(accountId, works).get(href);
}

export function isSupportedBookEntry(entry: DavDirectoryEntry): boolean {
  return entry.isCollection || entryBookFormat(entry) !== null;
}

function entryBookFormat(entry: DavDirectoryEntry): "epub" | "pdf" | "txt" | null {
  const leaf = decodeHref(entry.href).split("/").pop() ?? "";
  const match = /\.(epub|pdf|txt)$/iu.exec(leaf.trim());
  return match ? (match[1].toLowerCase() as "epub" | "pdf" | "txt") : null;
}

export function filterSortDavEntries(
  entries: DavDirectoryEntry[],
  search: string,
  format: DavFormatFilter,
  local: DavLocalFilter,
  sort: DavSort,
  accountId: string,
  works: WorkSummary[],
  importedMap?: ReadonlyMap<string, SourceRecord>,
): DavDirectoryEntry[] {
  const query = search.trim().toLocaleLowerCase();
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const needsImported = local === "imported" || local === "not-imported";
  const resolvedImported = needsImported ? (importedMap ?? buildImportedSourceMap(accountId, works)) : undefined;
  const result = entries.filter((entry) => {
    const folder = entry.isCollection;
    const ext = folder ? null : entryBookFormat(entry);
    if (query && ![entry.displayName, decodeHref(entry.href)].some((value) => value.toLocaleLowerCase().includes(query))) return false;
    if (format === "folders" ? !folder : format !== "all" && (folder || ext !== format)) return false;
    if (local === "cached" && !entry.cached) return false;
    if (local === "uncached" && entry.cached) return false;
    if (needsImported) {
      const imported = resolvedImported!.has(normalizeDavHref(entry.href));
      if (local === "imported" && !imported) return false;
      if (local === "not-imported" && imported) return false;
    }
    return true;
  });
  return result.sort((a, b) => {
    if (a.isCollection !== b.isCollection) return a.isCollection ? -1 : 1;
    if (sort.startsWith("modified") || sort.startsWith("size")) {
      const left = sort.startsWith("modified") ? Date.parse(a.lastModified ?? "") : a.contentLength;
      const right = sort.startsWith("modified") ? Date.parse(b.lastModified ?? "") : b.contentLength;
      const leftValid = left != null && Number.isFinite(left);
      const rightValid = right != null && Number.isFinite(right);
      if (leftValid !== rightValid) return leftValid ? -1 : 1;
      if (!leftValid || !rightValid) return collator.compare(a.displayName, b.displayName);
      const newestOrLargest = sort === "modified-newest" || sort === "size-largest";
      return newestOrLargest ? Number(right) - Number(left) : Number(left) - Number(right);
    }
    const compared = collator.compare(a.displayName, b.displayName);
    return sort === "name-desc" ? -compared : compared;
  });
}

function decodeHref(href: string) {
  try { return decodeURIComponent(href); } catch { return href; }
}
