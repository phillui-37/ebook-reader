// Shared data types — mirrors docs/stage1-contract.md §2 exactly (JSON camelCase over Tauri IPC).

export type WorkStatus = "unread" | "reading" | "read";
export type ReadingDirection = "auto" | "vertical-rl" | "horizontal-tb";
export type SpreadMode = "paired" | "single" | "unknown";
export type CheckStatus = "untested" | "pass" | "partial" | "fail";

export type Stage1Capability =
  | "login"
  | "session_persist"
  | "open_book"
  | "extract_metadata"
  | "read_position"
  | "restore_position";

export interface SourcePosition {
  chapterId?: string | null;
  chapterTitle?: string | null;
  url?: string | null;
  paragraphIndex?: number | null;
  charOffset?: number | null;
  firstLineSnippet?: string | null;
  kindleLocation?: string | null;
  precision: "first-line" | "kindle-location" | "chapter-only" | "manual-location";
  direction: ReadingDirection;
  spreadMode: SpreadMode;
  updatedAt: string; // ISO-8601 UTC
}

export interface SourceRecord {
  sourceId: string;
  editionId: string;
  workId: string;
  providerId: string; // e.g. "bilinovel" | "kindle-jp" | "custom-web"
  identityKey: string; // e.g. "site:bilinovel:9" | "kindle-jp:B00..."
  title: string;
  author: string;
  url: string;
  language?: string | null;
  directionPref: ReadingDirection; // defaults to "vertical-rl" when unspecified
  position?: SourcePosition | null;
}

export interface EditionSummary {
  editionId: string;
  workId: string;
  label: string; // e.g. "原版" or translator/language
  sources: SourceRecord[];
}

export interface WorkSummary {
  workId: string;
  title: string;
  author: string;
  status: WorkStatus;
  editions: EditionSummary[];
  lastReadSourceId?: string | null;
  lastReadAt?: string | null;
}

export interface SiteProfileSummary {
  id: string;
  name: string;
  hosts: string[];
  rawJson: string;
}

export interface Stage1CheckRecord {
  platform: string; // "windows" | "macos" | "linux" | "android"
  providerId: string; // "bilinovel" | "kindle-jp"
  capability: Stage1Capability;
  status: CheckStatus;
  notes: string;
  observedAt: string;
}

export interface BootstrapState {
  platform: string;
  arch: string;
  portable: boolean;
  dataDir: string;
  works: WorkSummary[];
  profiles: SiteProfileSummary[];
  stage1Checks: Stage1CheckRecord[];
}

export interface ProbeResult {
  url: string;
  pageTitle: string;
  matchedPageId?: string | null; // e.g. "detail" | "catalog" | "chapter"
  restrictedMessage?: string | null;
  identityKey?: string | null;
  workIdFromSite?: string | null;
  title?: string | null;
  author?: string | null;
  position: SourcePosition;
}

export type SourceRelation = "separate" | "same-edition" | "translation";

export interface UpsertSourceInput {
  sourceId?: string | null;
  targetWorkId?: string | null;
  relation?: SourceRelation;
  providerId: string;
  identityKey: string;
  title: string;
  author: string;
  url: string;
  language?: string | null;
  directionPref?: ReadingDirection;
  position?: SourcePosition | null;
}

export interface RestoreOutcome {
  restored: boolean;
  method: "first-line-dom" | "kindle-goto" | "url-only" | "manual-prompt";
  targetUrl: string;
  detail: string;
}

export interface OpenExternalReaderResult {
  activeUrl: string;
}

export interface ExternalReaderNavigatedPayload {
  url: string;
  pageTitle?: string | null;
}

export const STAGE1_PLATFORMS = ["windows", "macos", "linux", "android"] as const;
export const STAGE1_PROVIDERS = ["bilinovel", "kindle-jp"] as const;
export const STAGE1_CAPABILITIES: readonly Stage1Capability[] = [
  "login",
  "session_persist",
  "open_book",
  "extract_metadata",
  "read_position",
  "restore_position",
];
export const CHECK_STATUSES: readonly CheckStatus[] = ["untested", "pass", "partial", "fail"];
export const WORK_STATUSES: readonly WorkStatus[] = ["unread", "reading", "read"];
