// Typed IPC client for the 12 Stage 1 Tauri commands + "external-reader-navigated" event
// (docs/stage1-contract.md §3). Inside the Tauri runtime every call goes to the real host;
// the in-memory mock is used ONLY when `__TAURI_INTERNALS__` is absent (vite dev / preview).

import { invoke, addPluginListener } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  BootstrapState,
  CheckStatus,
  ExternalReaderNavigatedPayload,
  OpenExternalReaderResult,
  ProbeResult,
  RestoreOutcome,
  SiteProfileSummary,
  Stage1Capability,
  Stage1CheckRecord,
  UpsertSourceInput,
  WorkStatus,
  WorkSummary,
} from "./types";

export * from "./types";

export const EXTERNAL_READER_NAVIGATED = "external-reader-navigated";
export const HEADER_HEIGHT_LOGICAL = 48;

export const isTauri: boolean = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

interface CommandMap {
  get_bootstrap_state: { args: undefined; result: BootstrapState };
  save_site_profile: { args: { profileJson: string }; result: SiteProfileSummary };
  test_site_profile: { args: { profileJson: string; url: string; html: string }; result: ProbeResult };
  open_external_reader: {
    args: { providerId: string; url: string; headerHeightLogical: number };
    result: OpenExternalReaderResult;
  };
  set_external_reader_visible: { args: { visible: boolean; headerHeightLogical?: number }; result: void };
  close_external_reader: { args: undefined; result: void };
  probe_external_page: { args: { providerId: string }; result: ProbeResult };
  upsert_source_and_position: { args: { input: UpsertSourceInput }; result: WorkSummary[] };
  restore_external_position: { args: { sourceId: string }; result: RestoreOutcome };
  set_work_status: { args: { workId: string; status: WorkStatus }; result: WorkSummary[] };
  detach_source: { args: { sourceId: string }; result: WorkSummary[] };
  save_stage1_check: {
    args: { platform: string; providerId: string; capability: Stage1Capability; status: CheckStatus; notes: string };
    result: Stage1CheckRecord[];
  };
}

export type CommandName = keyof CommandMap;
type Handler = <K extends CommandName>(cmd: K, args: CommandMap[K]["args"]) => Promise<CommandMap[K]["result"]>;

let mockHandler: Handler | null = null;
let mockListen: ((cb: (p: ExternalReaderNavigatedPayload) => void) => () => void) | null = null;

async function loadMock(): Promise<void> {
  if (mockHandler) return;
  const mod = await import("./mock");
  mockHandler = mod.mockInvoke as Handler;
  mockListen = mod.mockListen;
}

async function call<K extends CommandName>(cmd: K, args: CommandMap[K]["args"]): Promise<CommandMap[K]["result"]> {
  if (isTauri) {
    return invoke<CommandMap[K]["result"]>(cmd, args as Record<string, unknown> | undefined);
  }
  await loadMock();
  return mockHandler!(cmd, args);
}

export const ipc = {
  getBootstrapState: () => call("get_bootstrap_state", undefined),
  saveSiteProfile: (profileJson: string) => call("save_site_profile", { profileJson }),
  testSiteProfile: (profileJson: string, url: string, html: string) =>
    call("test_site_profile", { profileJson, url, html }),
  openExternalReader: (providerId: string, url: string, headerHeightLogical = HEADER_HEIGHT_LOGICAL) =>
    call("open_external_reader", { providerId, url, headerHeightLogical }),
  setExternalReaderVisible: (visible: boolean, headerHeightLogical?: number) =>
    call(
      "set_external_reader_visible",
      headerHeightLogical === undefined ? { visible } : { visible, headerHeightLogical },
    ),
  closeExternalReader: () => call("close_external_reader", undefined),
  probeExternalPage: (providerId: string) => call("probe_external_page", { providerId }),
  upsertSourceAndPosition: (input: UpsertSourceInput) => call("upsert_source_and_position", { input }),
  restoreExternalPosition: (sourceId: string) => call("restore_external_position", { sourceId }),
  setWorkStatus: (workId: string, status: WorkStatus) => call("set_work_status", { workId, status }),
  detachSource: (sourceId: string) => call("detach_source", { sourceId }),
  saveStage1Check: (
    platform: string,
    providerId: string,
    capability: Stage1Capability,
    status: CheckStatus,
    notes: string,
  ) => call("save_stage1_check", { platform, providerId, capability, status, notes }),
};

/** Subscribe to host navigation events of the external child WebView. Returns an unlisten function. */
export async function onExternalReaderNavigated(
  cb: (payload: ExternalReaderNavigatedPayload) => void,
): Promise<() => void> {
  if (isTauri) {
    const unlistenDesktop = await listen<ExternalReaderNavigatedPayload>(EXTERNAL_READER_NAVIGATED, (event) =>
      cb(event.payload),
    );
    let pluginListener: { unregister: () => Promise<void> } | null = null;
    try {
      pluginListener = await addPluginListener<ExternalReaderNavigatedPayload>(
        "external-webview",
        EXTERNAL_READER_NAVIGATED,
        (payload) => cb(payload),
      );
    } catch {
      // Desktop uses host event emission directly; mobile plugin listener is Android-only.
    }
    return () => {
      unlistenDesktop();
      void pluginListener?.unregister();
    };
  }
  await loadMock();
  return mockListen!(cb);
}
