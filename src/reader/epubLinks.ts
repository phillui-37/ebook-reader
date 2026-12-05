import type { EpubSpineItem } from "../types.ts";

export interface ResolvedEpubLink {
  kind: "internal" | "external" | "ignored";
  spineIndex?: number;
  fragment?: string | null;
  href?: string;
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function normalizeEpubPath(rawPath: string): string {
  const withoutQuery = rawPath.split("?")[0] ?? rawPath;
  const decoded = safeDecode(withoutQuery).replace(/\\/g, "/");
  const parts: string[] = [];
  for (const seg of decoded.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

function parentDir(path: string): string {
  const norm = normalizeEpubPath(path);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(0, idx) : "";
}

export function splitHrefFragment(rawHref: string): { path: string; fragment: string | null } {
  const hashIdx = rawHref.indexOf("#");
  if (hashIdx < 0) {
    return { path: rawHref.trim(), fragment: null };
  }
  const path = rawHref.slice(0, hashIdx).trim();
  const fragRaw = rawHref.slice(hashIdx + 1).trim();
  return {
    path,
    fragment: fragRaw ? safeDecode(fragRaw) : null,
  };
}

/**
 * Resolves an anchor href from inside an EPUB chapter (e.g. an in-book TOC page)
 * or nav/NCX TOC entry against the book's spine.
 */
export function resolveEpubHref(
  currentChapterHref: string,
  rawHref: string,
  spine: ReadonlyArray<Pick<EpubSpineItem, "index" | "href">>,
): ResolvedEpubLink {
  const trimmed = rawHref.trim();
  if (!trimmed) return { kind: "ignored" };

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    return { kind: "external", href: trimmed };
  }
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("mailto:") ||
    lower.startsWith("tel:") ||
    lower.startsWith("data:")
  ) {
    return { kind: "ignored" };
  }

  const { path, fragment } = splitHrefFragment(trimmed);
  const currentNorm = normalizeEpubPath(currentChapterHref);

  const findSpineIndex = (targetNorm: string): number | undefined => {
    const exact = spine.find((item) => normalizeEpubPath(item.href) === targetNorm);
    if (exact) return exact.index;
    const lowerTarget = targetNorm.toLowerCase();
    const ci = spine.find((item) => normalizeEpubPath(item.href).toLowerCase() === lowerTarget);
    return ci?.index;
  };

  if (!path) {
    const curIndex = findSpineIndex(currentNorm);
    return curIndex !== undefined
      ? { kind: "internal", spineIndex: curIndex, fragment }
      : { kind: "ignored" };
  }

  const base = path.startsWith("/") ? "" : parentDir(currentNorm);
  const resolvedPath = normalizeEpubPath(base ? `${base}/${path}` : path);
  const spineIndex = findSpineIndex(resolvedPath);
  if (spineIndex === undefined) {
    return { kind: "ignored" };
  }
  return { kind: "internal", spineIndex, fragment };
}
