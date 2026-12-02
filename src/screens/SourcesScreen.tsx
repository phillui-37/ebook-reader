import { createEffect, createMemo, createSignal, For, Show, useContext } from "solid-js";
import { ipc, type ProbeResult } from "../ipc";
import {
  formatPositionSummary,
  inferProviderFromUrl,
  normalizeUrlInput,
  PROFILE_FIXTURES,
  SOURCE_PRESETS,
} from "../presets";
import { AppStoreContext } from "../state/appStore";

export function SourcesScreen() {
  const [state, actions] = useContext(AppStoreContext);

  const [localPath, setLocalPath] = createSignal("");
  const [customUrl, setCustomUrl] = createSignal("");
  const [customProvider, setCustomProvider] = createSignal("bilinovel");

  const [selectedProfileId, setSelectedProfileId] = createSignal("");
  const [profileJson, setProfileJson] = createSignal("");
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
        if (found) setProfileJson(found.rawJson);
      }
    },
  );

  function selectProfile(id: string) {
    setSelectedProfileId(id);
    const found = state.boot.profiles.find((p) => p.id === id);
    if (found) setProfileJson(found.rawJson);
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
    try {
      await actions.saveSiteProfile(profileJson());
    } catch (err) {
      alert(`儲存規則失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleTestProfile() {
    setTestStatus({ kind: "running" });
    try {
      const probe = await ipc.testSiteProfile(profileJson(), testUrl(), testHtml());
      setTestStatus({ kind: "ok", probe });
    } catch (err) {
      setTestStatus({
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return (
    <>
      <div class="heading">
        <h1 class="serif">開啟／加入書籍與來源</h1>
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

            <div class="profile-grid">
              <label>
                規則 JSON
                <textarea
                  id="txt-profile-json"
                  value={profileJson()}
                  onInput={(e) => setProfileJson(e.currentTarget.value)}
                />
              </label>
              <div class="stack">
                <label>
                  測試網址
                  <input
                    type="text"
                    id="txt-test-url"
                    value={testUrl()}
                    onInput={(e) => setTestUrl(e.currentTarget.value)}
                  />
                </label>
                <label>
                  測試 HTML 片段
                  <textarea
                    class="html"
                    id="txt-test-html"
                    placeholder="<html>...</html>"
                    value={testHtml()}
                    onInput={(e) => setTestHtml(e.currentTarget.value)}
                  />
                </label>
              </div>
            </div>

            <div class="row-actions">
              <button
                type="button"
                class="btn"
                id="btn-save-profile"
                onClick={() => void handleSaveProfile()}
              >
                儲存規則
              </button>
              <button
                type="button"
                class="btn primary"
                id="btn-test-profile"
                onClick={() => void handleTestProfile()}
              >
                用測試 HTML 驗證規則
              </button>
            </div>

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
                        <dd>{probe().restrictedMessage || "正常無限制"}</dd>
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
