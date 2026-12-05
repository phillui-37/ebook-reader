import type { EpubChapterPayload } from "../types";

const PROTOCOL_IMG_RE =
  /<(?:img|image)\b[^>]*?\b(?:src|href|xlink:href)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;

export function extractEpubProtocolImageUrls(html: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  PROTOCOL_IMG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PROTOCOL_IMG_RE.exec(html)) !== null) {
    const raw = (match[1] ?? match[2] ?? "").trim();
    if (!raw || seen.has(raw)) continue;
    if (
      raw.startsWith("http://epub.localhost/") ||
      raw.startsWith("https://epub.localhost/") ||
      raw.startsWith("epub://localhost/")
    ) {
      seen.add(raw);
      urls.push(raw);
    }
  }
  return urls;
}

export function computeAdjacentPrefetchIndices(
  currentIndices: readonly number[],
  totalSpine: number,
  isImageSpine: (index: number) => boolean,
): number[] {
  if (totalSpine <= 1 || currentIndices.length === 0) return [];
  const firstIdx = currentIndices[0]!;
  const lastIdx = currentIndices[currentIndices.length - 1]!;
  const currentSet = new Set(currentIndices);
  const candidates: number[] = [];
  const push = (idx: number): void => {
    if (idx < 0 || idx >= totalSpine || currentSet.has(idx) || candidates.includes(idx)) return;
    candidates.push(idx);
  };

  push(lastIdx + 1);
  // Look 2 pages ahead when turning through illustration sequences (e.g. cover -> fmatter 1..3).
  if (lastIdx + 1 < totalSpine && (isImageSpine(lastIdx) || isImageSpine(lastIdx + 1))) {
    push(lastIdx + 2);
  }
  push(firstIdx - 1);
  return candidates;
}

export class EpubChapterCache {
  private readonly maxChapters: number;
  private readonly maxPredecodedImages: number;
  private cacheKey = "";
  private generation = 0;
  private chapters = new Map<number, EpubChapterPayload>();
  private inFlight = new Map<number, Promise<EpubChapterPayload>>();
  private predecodedImages = new Map<string, HTMLImageElement>();

  constructor(maxChapters = 8, maxPredecodedImages = 6) {
    this.maxChapters = Math.max(2, maxChapters);
    this.maxPredecodedImages = Math.max(1, maxPredecodedImages);
  }

  reset(nextCacheKey: string): void {
    if (this.cacheKey === nextCacheKey) return;
    this.clear();
    this.cacheKey = nextCacheKey;
  }

  clear(): void {
    this.generation++;
    this.cacheKey = "";
    this.chapters.clear();
    this.inFlight.clear();
    this.predecodedImages.clear();
  }

  get(spineIndex: number): EpubChapterPayload | undefined {
    const hit = this.chapters.get(spineIndex);
    if (!hit) return undefined;
    // Refresh LRU order.
    this.chapters.delete(spineIndex);
    this.chapters.set(spineIndex, hit);
    return hit;
  }

  hasOrInFlight(spineIndex: number): boolean {
    return this.chapters.has(spineIndex) || this.inFlight.has(spineIndex);
  }

  load(
    spineIndex: number,
    fetcher: (index: number) => Promise<EpubChapterPayload>,
  ): Promise<EpubChapterPayload> {
    const hit = this.get(spineIndex);
    if (hit) return Promise.resolve(hit);

    const existing = this.inFlight.get(spineIndex);
    if (existing) return existing;

    const gen = this.generation;
    const promise = fetcher(spineIndex)
      .then((chapter) => {
        if (this.generation === gen) {
          this.inFlight.delete(spineIndex);
          this.put(spineIndex, chapter);
        }
        return chapter;
      })
      .catch((err) => {
        if (this.generation === gen) {
          this.inFlight.delete(spineIndex);
        }
        throw err;
      });
    this.inFlight.set(spineIndex, promise);
    return promise;
  }

  predecodeChapterImages(html: string, maxImagesPerChapter = 2): void {
    if (typeof Image === "undefined") return;
    const urls = extractEpubProtocolImageUrls(html).slice(0, Math.max(1, maxImagesPerChapter));
    for (const url of urls) {
      if (this.predecodedImages.has(url)) {
        const existing = this.predecodedImages.get(url)!;
        this.predecodedImages.delete(url);
        this.predecodedImages.set(url, existing);
        continue;
      }
      while (this.predecodedImages.size >= this.maxPredecodedImages) {
        const oldestKey = this.predecodedImages.keys().next().value;
        if (oldestKey === undefined) break;
        this.predecodedImages.delete(oldestKey);
      }
      const img = new Image();
      img.decoding = "async";
      img.src = url;
      if (typeof img.decode === "function") {
        void img.decode().catch(() => {});
      }
      this.predecodedImages.set(url, img);
    }
  }

  prefetch(
    indices: readonly number[],
    fetcher: (index: number) => Promise<EpubChapterPayload>,
  ): void {
    const gen = this.generation;
    for (const idx of indices) {
      const cached = this.chapters.get(idx);
      if (cached) {
        this.predecodeChapterImages(cached.html);
        continue;
      }
      if (this.inFlight.has(idx)) continue;
      void this.load(idx, fetcher)
        .then((chapter) => {
          if (this.generation !== gen) return;
          this.predecodeChapterImages(chapter.html);
        })
        .catch(() => {
          // Prefetch is best-effort; ignore transient failures.
        });
    }
  }

  private put(spineIndex: number, chapter: EpubChapterPayload): void {
    this.chapters.delete(spineIndex);
    this.chapters.set(spineIndex, chapter);
    while (this.chapters.size > this.maxChapters) {
      const oldestKey = this.chapters.keys().next().value;
      if (oldestKey === undefined) break;
      this.chapters.delete(oldestKey);
    }
  }
}
