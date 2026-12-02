import { createEffect, createMemo, createSignal, For, Show, useContext } from "solid-js";
import { ipc, type ProbeResult, type ProfileValidationResult, type ExportedSiteProfile } from "../ipc";
import {
  formatPositionSummary,
  inferProviderFromUrl,
  normalizeUrlInput,
  PROFILE_FIXTURES,
  SOURCE_PRESETS,
} from "../presets";
import { AppStoreContext } from "../state/appStore";

import { importProfileDraft, observationMessage } from "../stage4-helpers";

export function SourcesScreen() {
  const [state, actions] = useContext(AppStoreContext);

  const [localPath, setLocalPath] = createSignal("");
  const [customUrl, setCustomUrl] = createSignal("");
  const [customProvider, setCustomProvider] = createSignal("bilinovel");

  const [selectedProfileId, setSelectedProfileId] = createSignal("");
  const [profileJson, setProfileJson] = createSignal("");
  const [validation, setValidation] = createSignal<{ draft: string; result: ProfileValidationResult }>();
  const [exported, setExported] = createSignal<ExportedSiteProfile>();
  const [validationError, setValidationError] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  let validationRequest = 0;
  let testRequest = 0;
  const currentValidation = createMemo(() => validation()?.draft === profileJson() ? validation()?.result : undefined);
  const [selectedFixture, setSelectedFixture] = createSignal("");
  const [testUrl, setTestUrl] = createSignal("https://www.bilinovel.net/novel/9.html");
  const [testHtml, setTestHtml] = createSignal("");
  const [testStatus, setTestStatus] = createSignal<
    | { kind: "idle" }
    | { kind: "running" }
    | { kind: "ok"; probe: ProbeResult }
    | { kind: "error"; message: string }
  >({ kind: "idle" });

  const testError = createMemo(() => {
    const s = testStatus();
    return s.kind === "error" ? s.message : null;
  });

  const testProbe = createMemo(() => {
    const s = testStatus();
    return s.kind === "ok" ? s.probe : null;
  });

  // Sync default selected profile when profiles load
  createEffect(
    () => state.boot.profiles[0]?.id ?? "",
    (firstId) => {
      if (firstId && !selectedProfileId()) {
        setSelectedProfileId(firstId);
        const found = state.boot.profiles.find((p) => p.id === firstId);
        if (found) updateDraft(found.rawJson);
      }
    },
  );

  createEffect(selectedProfileId, (id) => {
    setExported(undefined);
    if (id) void refreshExport(id);
  });

  async function refreshExport(id: string) {
    try {
      const result = await ipc.exportSiteProfile(id);
      if (selectedProfileId() === id) setExported(result);
    } catch (error) {
      if (selectedProfileId() === id) setValidationError(String(error));
    }
  }

  function updateDraft(raw: string) {
    validationRequest++;
    testRequest++;
    setProfileJson(importProfileDraft(raw));
    setValidation(undefined);
    setValidationError("");
    setTestStatus({ kind: "idle" });
  }

  async function importDraft(file?: File) {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".json")) {
      setValidationError("請選擇 .json 檔案。");
      return;
    }
    const request = ++validationRequest;
    try {
      const raw = await file.text();
      if (request === validationRequest) updateDraft(raw);
    } catch (error) {
      if (request === validationRequest) setValidationError(String(error));
    }
  }

  async function validateDraft() {
    const draft = profileJson();
    const request = ++validationRequest;
    setValidationError("");
    try {
      const result = await ipc.validateSiteProfile(draft);
      if (request === validationRequest) setValidation({ draft, result });
    } catch (error) {
      if (request === validationRequest) setValidationError(String(error));
    }
  }

  function downloadProfile(profile: ExportedSiteProfile) {
    const url = URL.createObjectURL(new Blob([profile.rawJson], { type: "application/json;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = profile.profileId + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function selectProfile(id: string) {
    setSelectedProfileId(id);
    const found = state.boot.profiles.find((p) => p.id === id);
    if (found) updateDraft(found.rawJson);
  }

  function applyFixture(rawIdx: string) {
    setSelectedFixture(rawIdx);
    const idx = Number.parseInt(rawIdx, 10);
    if (Number.isNaN(idx)) return;
    const fix = PROFILE_FIXTURES[idx];
    if (!fix) return;
    selectProfile(fix.profileId);
    setTestUrl(fix.url);
    setTestHtml(fix.html);
  }

  async function handleSaveProfile() {
    const result = currentValidation();
    if (!result?.valid || !result.profileId || saving()) return;
    setSaving(true);
    try {
      await actions.saveSiteProfile(profileJson());
      if (selectedProfileId() !== result.profileId) setSelectedProfileId(result.profileId);
      else await refreshExport(result.profileId);
    } catch (error) {
      setValidationError(String(error));
    } finally {
      setSaving(false);
    }
  }

  async function handleTestProfile(live = false) {
    const request = ++testRequest;
    setTestStatus({ kind: "running" });
    try {
      const draft = profileJson();
      const probe = live ? await ipc.testLiveSiteProfile(draft) : await ipc.testSiteProfile(draft, testUrl(), testHtml());
      if (request === testRequest) setTestStatus({ kind: "ok", probe });
    } catch (error) {
      if (request === testRequest) setTestStatus({ kind: "error", message: String(error) });
    }
  }

  return (
    <>
      <div class="heading">
        <h1 class="serif">開啟／加入書籍與來源</h1>
        <Show when={state.activeSession}>
          <button type="button" class="btn" onClick={() => void actions.switchScreen("external-reader")}>返回現開頁面</button>
        </Show>
      </div>

      <section class="stack">
        <div class="panel">
          <div class="work-head" style={{ "border-bottom": "0", "padding-bottom": "0" }}>
            <div>
              <h3 class="serif">加入本機書籍（EPUB / PDF / TXT）</h3>
              <small class="meta">
                自動檢驗 ISBN／出版識別碼、排版方向（無指示預設直排 vertical-rl）與雜湊重複比對。
              </small>
            </div>
            <button
              type="button"
              class="btn primary"
              id="btn-sources-add-local"
              onClick={() => void actions.triggerLocalImport()}
            >
              選擇檔案…
            </button>
          </div>
          <form
            id="form-local-path"
            class="urlbar"
            style={{ "grid-template-columns": "1fr auto" }}
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = localPath().trim();
              if (trimmed) void actions.triggerLocalImport(trimmed);
            }}
          >
            <label>
              或輸入本機檔案路徑
              <input
                type="text"
                id="local-path-input"
                placeholder="/path/to/book.epub"
                value={localPath()}
                onInput={(e) => setLocalPath(e.currentTarget.value)}
              />
            </label>
            <button type="submit" class="btn">
              檢視並加入
            </button>
          </form>
        </div>

        <div class="presets">
          <For each={SOURCE_PRESETS}>
            {(preset) => (
              <article class="preset">
                <span class="badge accent">{preset.providerId}</span>
                <h3 class="serif">{preset.label}</h3>
                <code>{preset.url}</code>
                <p>
                  <small class="meta">{preset.note}</small>
                </p>
                <button
                  type="button"
                  class="btn primary btn-launch-preset"
                  onClick={() => void actions.openReaderRaw(preset.providerId, preset.url, preset.label)}
                >
                  開啟閱讀器
                </button>
              </article>
            )}
          </For>
        </div>

        <div class="panel">
          <h3 class="serif">輸入任意網址開啟</h3>
          <form
            id="form-custom-url"
            class="urlbar"
            onSubmit={(e) => {
              e.preventDefault();
              const norm = normalizeUrlInput(customUrl());
              if (!norm) return;
              const prov = customProvider();
              const inferred = prov === "custom-web" ? inferProviderFromUrl(norm) : prov;
              void actions.openReaderRaw(inferred, norm);
            }}
          >
            <label>
              網址
              <input
                type="url"
                id="custom-url-input"
                placeholder="https://..."
                required
                value={customUrl()}
                onInput={(e) => setCustomUrl(e.currentTarget.value)}
              />
            </label>
            <label>
              提供方
              <select
                id="custom-url-provider"
                value={customProvider()}
                onChange={(e) => setCustomProvider(e.currentTarget.value)}
              >
                <option value="bilinovel">Bilinovel</option>
                <option value="kindle-jp">Kindle JP</option>
                <option value="custom-web">一般自訂網站</option>
              </select>
            </label>
            <button type="submit" class="btn primary">
              開啟
            </button>
          </form>
        </div>

        <details id="details-profiles">
          <summary>網站規則設定 (Site Profile JSON)</summary>
          <div class="stack" style={{ "margin-top": "12px" }}>
            <div class="row-actions">
              <label style={{ flex: "1" }}>
                選擇規則
                <select
                  id="sel-profile"
                  value={selectedProfileId()}
                  onChange={(e) => selectProfile(e.currentTarget.value)}
                >
                  <For each={state.boot.profiles}>
                    {(p) => (
                      <option value={p.id}>
                        {p.name} ({p.id})
                      </option>
                    )}
                  </For>
                </select>
              </label>
              <label style={{ flex: "1" }}>
                帶入測試樣本 (Fixture)
                <select
                  id="sel-fixture"
                  value={selectedFixture()}
                  onChange={(e) => applyFixture(e.currentTarget.value)}
                >
                  <option value="">-- 選擇測試 HTML --</option>
                  <For each={PROFILE_FIXTURES}>
                    {(f, i) => <option value={String(i())}>{f.label}</option>}
                  </For>
                </select>
              </label>
            </div>

            <label>
              匯入規則 JSON
              <input type="file" accept=".json,application/json" onChange={(e) => {
                void importDraft(e.currentTarget.files?.[0]);
                e.currentTarget.value = "";
              }} />
            </label>
            <div class="profile-grid">
              <label>
                規則 JSON
                <textarea
                  id="txt-profile-json"
                  value={profileJson()}
                  onInput={(e) => updateDraft(e.currentTarget.value)}
                />
              </label>
              <div class="stack">
                <label>
                  測試網址
                  <input
                    type="text"
                    id="txt-test-url"
                    value={testUrl()}
                    onInput={(e) => {
                      testRequest++;
                      setTestStatus({ kind: "idle" });
                      setTestUrl(e.currentTarget.value);
                    }}
                  />
                </label>
                <label>
                  測試 HTML 片段
                  <textarea
                    class="html"
                    id="txt-test-html"
                    placeholder="<html>...</html>"
                    value={testHtml()}
                    onInput={(e) => {
                      testRequest++;
                      setTestStatus({ kind: "idle" });
                      setTestHtml(e.currentTarget.value);
                    }}
                  />
                </label>
              </div>
            </div>

            <div class="row-actions">
              <button type="button" class="btn" onClick={() => void validateDraft()}>驗證規則</button>
              <button type="button" class="btn" id="btn-test-profile" onClick={() => void handleTestProfile()}>樣本測試</button>
              <button type="button" class="btn" disabled={!state.activeSession} onClick={() => void handleTestProfile(true)}>現開頁面試跑</button>
              <button type="button" class="btn primary" id="btn-save-profile"
                disabled={!currentValidation()?.valid || saving()} onClick={() => void handleSaveProfile()}>套用更新</button>
              <Show when={exported()}>
                {(profile) => <>
                  <button type="button" class="btn" onClick={() => downloadProfile(profile())}>匯出 JSON</button>
                  <small class="meta">版本 {profile().version} · {profile().history.length} 筆歷史版本</small>
                </>}
              </Show>
            </div>
            <Show when={validationError()}>{(error) => <p class="alert">{error()}</p>}</Show>
            <Show when={currentValidation()}>
              {(result) => (
                <div class="panel" role="status">
                  <strong>{result().valid ? "規則驗證通過" : "規則驗證失敗"}</strong>
                  <For each={result().errors}>{(error) => <p class="alert">{error}</p>}</For>
                  <For each={result().warnings}>{(warning) => <p class="meta">{warning}</p>}</For>
                </div>
              )}
            </Show>

            <Show when={testStatus().kind !== "idle"}>
              <div id="test-profile-result" class="panel">
                <Show when={testStatus().kind === "running"}>
                  <span>正在執行規則測試...</span>
                </Show>
                <Show when={testError()}>
                  {(msg) => <p class="alert">測試失敗：{msg()}</p>}
                </Show>
                <Show when={testProbe()}>
                  {(probe) => (
                    <>
                      <h3 class="serif">測試結果</h3>
                      <dl class="probe">
                        <dt>網址</dt>
                        <dd>
                          <code>{probe().url}</code>
                        </dd>
                        <dt>比對頁面</dt>
                        <dd>
                          <code>{probe().matchedPageId || "無匹配"}</code>
                        </dd>
                        <dt>書名</dt>
                        <dd>
                          <strong>{probe().title || "—"}</strong>
                        </dd>
                        <dt>作者</dt>
                        <dd>{probe().author || "—"}</dd>
                        <dt>識別鍵</dt>
                        <dd>
                          <code>{probe().identityKey || "—"}</code>
                        </dd>
                        <dt>受限狀態</dt>
                        <dd>{observationMessage(probe())}<Show when={probe().diagnosticMessage}>{(message) => <p>{message()}</p>}</Show></dd>
                        <dt>定位資料</dt>
                        <dd>{formatPositionSummary(probe().position)}</dd>
                      </dl>
                    </>
                  )}
                </Show>
              </div>
            </Show>
          </div>
        </details>
      </section>
    </>
  );
}
