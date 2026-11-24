// In-memory mock of the Stage 1 host. Loaded ONLY outside the Tauri runtime
// (`!("__TAURI_INTERNALS__" in window)`), so `vite dev` / `vite preview` can be inspected.
// Never used inside Tauri: src/ipc.ts always invokes the real commands there.

import bilinovelRaw from "../site-profiles/bilinovel.json?raw";
import kindleRaw from "../site-profiles/kindle-jp.json?raw";
import type {
  BootstrapState,
  EditionSummary,
  ExternalReaderNavigatedPayload,
  ProbeResult,
  RestoreOutcome,
  SiteProfileSummary,
  SourcePosition,
  SourceRecord,
  Stage1CheckRecord,
  UpsertSourceInput,
  WorkStatus,
  WorkSummary,
} from "./types";

const now = () => new Date().toISOString();
let seq = 100;
const id = (prefix: string) => `${prefix}-${(++seq).toString(36)}`;

function summarize(rawJson: string): SiteProfileSummary {
  const p = JSON.parse(rawJson) as { id?: unknown; name?: unknown; hosts?: unknown };
  if (typeof p.id !== "string" || !p.id) throw new Error("規則缺少 id");
  if (typeof p.name !== "string") throw new Error("規則缺少 name");
  if (!Array.isArray(p.hosts) || !p.hosts.every((h) => typeof h === "string")) throw new Error("hosts 必須是字串陣列");
  return { id: p.id, name: p.name, hosts: p.hosts as string[], rawJson };
}

const samplePosition = (over: Partial<SourcePosition>): SourcePosition => ({
  precision: "chapter-only",
  direction: "vertical-rl",
  spreadMode: "unknown",
  updatedAt: now(),
  ...over,
});

const state: BootstrapState = {
  platform: "browser-preview",
  arch: navigator.userAgent.includes("arm") ? "arm64" : "unknown",
  portable: false,
  dataDir: "（瀏覽器預覽 · 記憶體模擬，重新整理即重設）",
  profiles: [summarize(bilinovelRaw), summarize(kindleRaw)],
  stage1Checks: [],
  works: [
    {
      workId: "w-sample-bili",
      title: "樣本 · Bilinovel 作品 9",
      author: "樣本作者",
      status: "reading",
      lastReadSourceId: "s-sample-bili",
      lastReadAt: now(),
      editions: [
        {
          editionId: "e-sample-bili",
          workId: "w-sample-bili",
          label: "原版",
          sources: [
            {
              sourceId: "s-sample-bili",
              editionId: "e-sample-bili",
              workId: "w-sample-bili",
              providerId: "bilinovel",
              identityKey: "site:bilinovel:9",
              title: "樣本 · Bilinovel 作品 9",
              author: "樣本作者",
              url: "https://www.bilinovel.net/novel/9.html",
              language: "zh-Hant",
              directionPref: "vertical-rl",
              position: samplePosition({
                chapterId: "2041",
                chapterTitle: "第一章",
                url: "https://www.bilinovel.net/novel/9/2041.html",
                paragraphIndex: 12,
                charOffset: 0,
                firstLineSnippet: "船靠岸時，來接她的只有一隻灰鳥。",
                precision: "first-line",
              }),
            },
          ],
        },
      ],
    },
    {
      workId: "w-sample-kindle",
      title: "サンプル · Kindle 作品",
      author: "サンプル著者",
      status: "unread",
      lastReadSourceId: null,
      lastReadAt: null,
      editions: [
        {
          editionId: "e-sample-kindle",
          workId: "w-sample-kindle",
          label: "日文版",
          sources: [
            {
              sourceId: "s-sample-kindle",
              editionId: "e-sample-kindle",
              workId: "w-sample-kindle",
              providerId: "kindle-jp",
              identityKey: "kindle-jp:B0SAMPLE01",
              title: "サンプル · Kindle 作品",
              author: "サンプル著者",
              url: "https://read.amazon.co.jp/?asin=B0SAMPLE01",
              language: "ja",
              directionPref: "vertical-rl",
              position: samplePosition({
                kindleLocation: "1234",
                precision: "kindle-location",
                spreadMode: "paired",
                url: "https://read.amazon.co.jp/?asin=B0SAMPLE01",
              }),
            },
          ],
        },
      ],
    },
  ],
};

let currentUrl = "";
const listeners = new Set<(p: ExternalReaderNavigatedPayload) => void>();

function emitNavigated(url: string, pageTitle: string | null) {
  for (const cb of listeners) cb({ url, pageTitle });
}

export function mockListen(cb: (p: ExternalReaderNavigatedPayload) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

const clone = <T>(v: T): T => structuredClone(v);
const allSources = () => state.works.flatMap((w) => w.editions.flatMap((e) => e.sources));
const findSource = (sourceId: string) => allSources().find((s) => s.sourceId === sourceId);
const findWork = (workId: string) => state.works.find((w) => w.workId === workId);

function removeSource(src: SourceRecord) {
  for (const w of state.works) {
    for (const e of w.editions) e.sources = e.sources.filter((s) => s.sourceId !== src.sourceId);
    w.editions = w.editions.filter((e) => e.sources.length > 0);
  }
  state.works = state.works.filter((w) => w.editions.length > 0);
}

function newWorkFor(src: SourceRecord, status: WorkStatus): WorkSummary {
  const workId = id("w");
  const editionId = id("e");
  src.workId = workId;
  src.editionId = editionId;
  const work: WorkSummary = {
    workId,
    title: src.title,
    author: src.author,
    status,
    editions: [{ editionId, workId, label: src.language ? `原版 · ${src.language}` : "原版", sources: [src] }],
    lastReadSourceId: src.position ? src.sourceId : null,
    lastReadAt: src.position?.updatedAt ?? null,
  };
  state.works.push(work);
  return work;
}

const RANK: Record<WorkStatus, number> = { unread: 0, reading: 1, read: 2 };

function upsert(input: UpsertSourceInput): WorkSummary[] {
  let src = (input.sourceId && findSource(input.sourceId)) || allSources().find((s) => s.identityKey === input.identityKey);
  const prevStatus: WorkStatus = (src && findWork(src.workId)?.status) || "unread";
  if (!src) {
    src = {
      sourceId: id("s"),
      editionId: "",
      workId: "",
      providerId: input.providerId,
      identityKey: input.identityKey,
      title: input.title,
      author: input.author,
      url: input.url,
      language: input.language ?? null,
      directionPref: input.directionPref ?? "vertical-rl",
      position: input.position ?? null,
    };
  } else {
    Object.assign(src, {
      providerId: input.providerId,
      identityKey: input.identityKey,
      title: input.title || src.title,
      author: input.author || src.author,
      url: input.url || src.url,
      language: input.language ?? src.language,
      directionPref: input.directionPref ?? src.directionPref,
      position: input.position ?? src.position,
    });
  }

  const target = input.targetWorkId ? findWork(input.targetWorkId) : undefined;
  const relocate = !!target && !!input.relation && input.relation !== "separate" && target.workId !== src.workId;
  if (!src.workId || relocate) {
    if (src.workId) removeSource(src);
    if (target && input.relation && input.relation !== "separate") {
      const status = RANK[target.status] >= RANK[prevStatus] ? target.status : prevStatus;
      target.status = status;
      src.workId = target.workId;
      if (input.relation === "same-edition") {
        const edition = target.editions[0]!;
        src.editionId = edition.editionId;
        edition.sources.push(src);
      } else {
        const edition: EditionSummary = {
          editionId: id("e"),
          workId: target.workId,
          label: src.language ? `譯本 · ${src.language}` : `另一版本 · ${src.providerId}`,
          sources: [src],
        };
        src.editionId = edition.editionId;
        target.editions.push(edition);
      }
    } else {
      newWorkFor(src, prevStatus);
    }
  }
  const work = findWork(src.workId)!;
  if (work.status === "unread") work.status = "reading";
  if (src.position) {
    work.lastReadSourceId = src.sourceId;
    work.lastReadAt = src.position.updatedAt;
  }
  return clone(state.works);
}

// --- Minimal rule evaluator (mock of reader-core rules::evaluate_html) -------------------------

interface FieldRule {
  method?: string;
  selector?: string;
  attribute?: string;
  many?: boolean;
  required?: boolean;
  value?: string;
  pattern?: string;
  capture?: string;
  transforms?: { transform: string; separator?: string; pattern?: string; value?: string }[];
}
interface PageRule {
  id: string;
  pattern?: string;
  fields?: Record<string, FieldRule>;
  conditions?: { selector: string; pattern: string; message?: string }[];
}

function evaluate(profileJson: string, url: string, html: string): ProbeResult {
  const profile = JSON.parse(profileJson) as { id: string; hosts: string[]; pages?: PageRule[] };
  const u = new URL(url);
  if (!profile.hosts?.includes(u.host)) throw new Error(`網域 ${u.host} 不在 hosts 內`);
  const doc = new DOMParser().parseFromString(html, "text/html");
  let captures: Record<string, string> = {};
  const page = (profile.pages ?? []).find((p) => {
    if (!p.pattern) return false;
    const m = new RegExp(p.pattern).exec(url);
    if (m) captures = { ...(m.groups ?? {}) };
    return !!m;
  });
  const base: ProbeResult = {
    url,
    pageTitle: doc.title || "",
    matchedPageId: page?.id ?? null,
    position: samplePosition({ url, precision: "chapter-only" }),
  };
  if (!page) return base;
  const vars: Record<string, string> = { scheme: u.protocol.replace(":", ""), host: u.host, path: u.pathname, ...captures };
  const out: Record<string, string> = {};
  for (const [name, rule] of Object.entries(page.fields ?? {})) {
    let values: string[] = [];
    if (rule.method === "css" && rule.selector) {
      const nodes = rule.many ? Array.from(doc.querySelectorAll(rule.selector)) : [doc.querySelector(rule.selector)].filter(Boolean);
      values = nodes.map((n) => (rule.attribute ? n!.getAttribute(rule.attribute) ?? "" : n!.textContent ?? ""));
    } else if (rule.method === "template" && rule.value) {
      values = [rule.value.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? "")];
    } else if (rule.method === "url" && rule.pattern) {
      const m = new RegExp(rule.pattern).exec(url);
      const v = m?.groups?.[rule.capture ?? ""] ?? m?.[1];
      values = v ? [v] : [];
    }
    for (const t of rule.transforms ?? []) {
      if (t.transform === "trim") values = values.map((v) => v.trim());
      else if (t.transform === "split") values = values.flatMap((v) => v.split(t.separator ?? ","));
      else if (t.transform === "replace" && t.pattern) values = values.map((v) => v.replace(new RegExp(t.pattern!), t.value ?? ""));
      else if (t.transform === "resolveUrl") values = values.map((v) => new URL(v, url).href);
    }
    values = values.filter((v) => v !== "");
    if (rule.required && values.length === 0) throw new Error(`找不到必要欄位「${name}」（${rule.selector ?? rule.method}）`);
    if (values.length) out[name] = values.join("、");
  }
  let restrictedMessage: string | null = null;
  for (const c of page.conditions ?? []) {
    const text = doc.querySelector(c.selector)?.textContent ?? "";
    if (new RegExp(c.pattern).test(text)) restrictedMessage = c.message ?? "受限頁面";
  }
  const workId = out.workId ?? out.productId ?? captures.workId ?? captures.productId ?? null;
  return {
    ...base,
    restrictedMessage,
    workIdFromSite: workId,
    identityKey: workId ? (profile.id === "kindle-jp" ? `kindle-jp:${workId}` : `site:${profile.id}:${workId}`) : null,
    title: out.title ?? null,
    author: out.author ?? null,
    position: samplePosition({
      url,
      chapterId: out.chapterId ?? captures.chapterId ?? null,
      chapterTitle: page.id === "chapter" ? out.title ?? null : null,
      precision: "chapter-only",
    }),
  };
}

function probeCurrent(providerId: string): ProbeResult {
  const url = currentUrl || "about:blank";
  if (providerId === "kindle-jp" && url.includes("read.amazon.co.jp")) {
    const asin = /asin=([A-Z0-9]{10})/.exec(url)?.[1] ?? "B0SAMPLE01";
    return {
      url,
      pageTitle: "Kindle Cloud Reader（模擬）",
      matchedPageId: "reader",
      identityKey: `kindle-jp:${asin}`,
      workIdFromSite: asin,
      title: "サンプル · Kindle 作品",
      author: "サンプル著者",
      position: samplePosition({ url, kindleLocation: String(1200 + Math.floor(Math.random() * 400)), precision: "kindle-location", spreadMode: "paired" }),
    };
  }
  const chapter = /\/novel\/(\d+)\/(\d+)\.html/.exec(url);
  const detail = /\/novel\/(\d+)/.exec(url);
  if (providerId === "bilinovel" && detail) {
    return {
      url,
      pageTitle: "Bilinovel（模擬）",
      matchedPageId: chapter ? "chapter" : "detail",
      identityKey: `site:bilinovel:${detail[1]}`,
      workIdFromSite: detail[1],
      title: `樣本 · Bilinovel 作品 ${detail[1]}`,
      author: "樣本作者",
      position: samplePosition({
        url,
        chapterId: chapter?.[2] ?? null,
        chapterTitle: chapter ? "第一章" : null,
        paragraphIndex: chapter ? 12 : null,
        charOffset: chapter ? 0 : null,
        firstLineSnippet: chapter ? "船靠岸時，來接她的只有一隻灰鳥。" : null,
        precision: chapter ? "first-line" : "chapter-only",
      }),
    };
  }
  return {
    url,
    pageTitle: "外部頁面（模擬）",
    matchedPageId: null,
    position: samplePosition({ url, precision: "chapter-only" }),
  };
}

function restore(sourceId: string): RestoreOutcome {
  const src = findSource(sourceId);
  if (!src) throw new Error(`找不到來源 ${sourceId}`);
  const pos = src.position;
  const targetUrl = pos?.url || src.url;
  currentUrl = targetUrl;
  emitNavigated(targetUrl, src.title);
  if (!pos) return { restored: false, method: "url-only", targetUrl, detail: "未有已存位置，只開啟來源網址。" };
  if (pos.kindleLocation) {
    return { restored: false, method: "manual-prompt", targetUrl, detail: `Kindle 頁面未接受自動跳轉，請在 Kindle 選單手動前往 Location ${pos.kindleLocation}。` };
  }
  if (pos.firstLineSnippet) return { restored: true, method: "first-line-dom", targetUrl, detail: `已捲到首行「${pos.firstLineSnippet.slice(0, 16)}」。` };
  return { restored: true, method: "url-only", targetUrl, detail: "已開啟章節網址。" };
}

export async function mockInvoke(cmd: string, args: any): Promise<unknown> {
  await new Promise((r) => setTimeout(r, 60));
  switch (cmd) {
    case "get_bootstrap_state":
      return clone(state);
    case "save_site_profile": {
      const summary = summarize(args.profileJson);
      state.profiles = [...state.profiles.filter((p) => p.id !== summary.id), summary];
      return clone(summary);
    }
    case "test_site_profile":
      return evaluate(args.profileJson, args.url, args.html);
    case "open_external_reader":
      currentUrl = args.url;
      setTimeout(() => emitNavigated(args.url, null), 200);
      return { activeUrl: args.url };
    case "set_external_reader_visible":
      console.debug("[mock] set_external_reader_visible", args);
      return undefined;
    case "close_external_reader":
      currentUrl = "";
      return undefined;
    case "probe_external_page":
      return probeCurrent(args.providerId);
    case "upsert_source_and_position":
      return upsert(args.input);
    case "restore_external_position":
      return restore(args.sourceId);
    case "set_work_status": {
      const w = findWork(args.workId);
      if (!w) throw new Error("找不到作品");
      w.status = args.status;
      return clone(state.works);
    }
    case "detach_source": {
      const src = findSource(args.sourceId);
      if (!src) throw new Error("找不到來源");
      const status = findWork(src.workId)?.status ?? "unread";
      removeSource(src);
      newWorkFor(src, status);
      return clone(state.works);
    }
    case "save_stage1_check": {
      const rec: Stage1CheckRecord = { ...args, observedAt: now() };
      state.stage1Checks = [
        ...state.stage1Checks.filter(
          (c) => !(c.platform === rec.platform && c.providerId === rec.providerId && c.capability === rec.capability),
        ),
        rec,
      ];
      return clone(state.stage1Checks);
    }
    default:
      throw new Error(`[mock] 未知指令 ${cmd}`);
  }
}
