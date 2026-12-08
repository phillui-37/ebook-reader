import { createEffect, createMemo, createSignal, For, Show, useContext } from "solid-js";
import type { CheckStatus, ReadingDirection, Stage1Capability } from "../ipc";
import {
  CAPABILITY_LABELS,
  CHECK_STATUS_META,
  findCheck,
  normalizeStage1Platform,
  STAGE1_CAPABILITIES,
} from "../presets";
import { AppStoreContext } from "../state/appStore";
import { findSpreadAcceptance, observationMessage, spreadLabel } from "../stage4-helpers";
import { DEV_CHECKS_ENABLED } from "../devChecks";
import { ModalDialog } from "./ModalDialog";

const CHECK_STATUSES: CheckStatus[] = ["untested", "pass", "partial", "fail"];

export function ExternalToolsDialog() {
  const [state, actions] = useContext(AppStoreContext);
  const [manualLocation, setManualLocation] = createSignal("");

  const isOpen = createMemo(() => state.dialog.kind === "external-tools");
  const currentPlatform = createMemo(() => normalizeStage1Platform(state.boot.platform));

  createEffect(
    () => ({
      open: isOpen(),
      loc: state.activeSession?.manualLocationTarget ?? state.activeSession?.lastProbe?.position.kindleLocation ?? "",
    }),
    ({ open, loc }) => {
      if (open) setManualLocation(loc);
    },
  );

  async function handleSaveManualLocation() {
    const loc = manualLocation().trim();
    if (!loc) {
      alert("請輸入 Location 數值");
      return;
    }
    await actions.saveManualKindleLocation(loc);
  }

  return (
    <ModalDialog
      open={isOpen()}
      onClose={() => actions.closeDialog()}
      id="tools"
      class="drawer"
      ariaLabel="閱讀工具"
    >
      <Show when={isOpen() && state.activeSession}>
        {(session) => {
          const pos = createMemo(() => session().lastProbe?.position);
          const mode = createMemo(() => pos()?.spreadMode ?? "unknown");
          const isKindle = createMemo(() => session().providerId === "kindle-jp");

          return (
            <>
              <div class="overlay-head">
                <div>
                  <h2 class="serif">閱讀工具</h2>
                  <small class="meta">
                    {session().title} · {session().providerId}
                  </small>
                </div>
                <button
                  type="button"
                  class="btn quiet"
                  id="btn-close-tools"
                  onClick={() => actions.closeDialog()}
                >
                  ✕
                </button>
              </div>

              <div class="overlay-body">
                <section class="overlay-section">
                  <h3>目前定位與版面錨點</h3>
                  <div class="provider-status" role="status">
                    <strong>{observationMessage(session().lastProbe)}</strong>
                    <Show when={session().lastProbe?.diagnosticMessage}>{(message) => <p>{message()}</p>}</Show>
                  </div>
                  <dl class="kv">
                    <dt>網址</dt>
                    <dd>
                      <code>{session().currentUrl}</code>
                    </dd>
                    <dt>精度模式</dt>
                    <dd>
                      <code>{pos()?.precision || "chapter-only"}</code>
                    </dd>
                    <dt>跨頁排版</dt>
                    <dd>{spreadLabel(mode())}</dd>
                  </dl>
                  {DEV_CHECKS_ENABLED ? (
                    <div class="provider-status">
                      <strong>目前站點版面：{spreadLabel(mode())}</strong>
                      <label class="provider-acceptance">
                        <input
                          type="checkbox"
                          checked={
                            findSpreadAcceptance(
                              state.boot.spreadAcceptances,
                              session().providerId,
                              currentPlatform(),
                              mode(),
                            )?.accepted ?? false
                          }
                          onChange={(event) => void actions.setSpreadAcceptance(mode(), event.currentTarget.checked)}
                        />
                        接受此平台目前版面或輔助定位
                      </label>
                    </div>
                  ) : null}
                  <Show when={isKindle() && session().lastProbe?.locationTotal}>
                    {(total) => <p class="meta">Location 總數 {total()}</p>}
                  </Show>
                  <Show when={isKindle() && session().lastProbe?.progressPercent != null}>
                    <p class="meta">站點閱讀進度 {session().lastProbe?.progressPercent}%</p>
                  </Show>
                  <div class="anchor">
                    {pos()?.firstLineSnippet
                      ? `首行錨點：「${pos()?.firstLineSnippet}」`
                      : pos()?.kindleLocation
                        ? `Kindle Location: ${pos()?.kindleLocation}`
                        : "尚未偵測到首行文字"}
                  </div>
                </section>

                <section class="overlay-section">
                  <h3>閱讀方向 (Direction Preference)</h3>
                  <div class="seg" id="seg-direction">
                    {(
                      [
                        ["vertical-rl", "直排 (vertical-rl)"],
                        ["horizontal-tb", "橫排 (horizontal-tb)"],
                        ["auto", "自動 (auto)"],
                      ] as const
                    ).map(([dir, label]) => (
                      <button
                        type="button"
                        class={[
                          "btn",
                          {
                            primary: (session().directionPref ?? pos()?.direction ?? "vertical-rl") === dir,
                          },
                        ]}
                        onClick={() => actions.updateActiveSessionDirection(dir as ReadingDirection)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </section>

                <Show when={isKindle()}>
                  <section class="overlay-section">
                    <h3>Kindle Location 手動備援</h3>
                    <p>
                      <small class="meta">
                        當 Kindle Cloud Reader DOM 阻擋自動跳轉或偵測時，可手動記錄位置數值。
                      </small>
                    </p>
                    <Show when={session().manualLocationTarget}>
                      {(location) => <p role="status">請關閉工具，使用 Kindle 的跳轉選單前往已存 Location {location()}，然後回來確認。</p>}
                    </Show>
                    <div class="inline">
                      <label>
                        Location 數值
                        <input
                          type="text"
                          id="input-manual-location"
                          placeholder="例如：1234"
                          value={manualLocation()}
                          onInput={(e) => setManualLocation(e.currentTarget.value)}
                        />
                      </label>
                      <button
                        type="button"
                        class="btn"
                        id="btn-save-manual-location"
                        onClick={() => void handleSaveManualLocation()}
                      >
                        記錄手動 Location
                      </button>
                    </div>
                  </section>
                </Show>

                <section class="overlay-section">
                  <h3>書架關聯與資訊</h3>
                  <div class="row-actions">
                    <button
                      type="button"
                      class="btn"
                      id="btn-open-relation-from-tools"
                      onClick={() => actions.openRelationDialog(session().lastProbe)}
                    >
                      加入／連結書架
                    </button>
                    <button
                      type="button"
                      class="btn primary"
                      id="btn-record-position-tools"
                      onClick={() => void actions.handleSaveCurrentPosition()}
                    >
                      立即記錄目前位置
                    </button>
                  </div>
                </section>

                {DEV_CHECKS_ENABLED ? (
                  <section class="overlay-section">
                    <h3>Stage 1 快速驗收標記 ({session().providerId})</h3>
                    <p>
                      <small class="meta">在當前平台快速登錄測試結果：</small>
                    </p>
                    <div class="quick-checks">
                      <For each={STAGE1_CAPABILITIES}>
                        {(cap: Stage1Capability) => {
                          const existing = createMemo(
                            () =>
                              findCheck(
                                state.boot.stage1Checks,
                                currentPlatform(),
                                session().providerId,
                                cap,
                              )?.status ?? "untested",
                          );
                          return (
                            <div class="qc">
                              <span>{CAPABILITY_LABELS[cap].zh}</span>
                              <div class="seg" data-cap={cap}>
                                <For each={CHECK_STATUSES}>
                                  {(st) => (
                                    <button
                                      type="button"
                                      class={[
                                        "btn",
                                        { primary: existing() === st, quiet: existing() !== st },
                                      ]}
                                      onClick={() => {
                                        void actions
                                          .saveStage1Check(
                                            currentPlatform(),
                                            session().providerId,
                                            cap,
                                            st,
                                            `在外部閱讀工具快捷更新 (${new Date().toLocaleTimeString()})`,
                                            true,
                                          )
                                          .catch((err) => {
                                            alert(
                                              `儲存驗收失敗：${err instanceof Error ? err.message : String(err)}`,
                                            );
                                          });
                                      }}
                                    >
                                      {CHECK_STATUS_META[st].glyph}
                                    </button>
                                  )}
                                </For>
                              </div>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </section>
                ) : null}
              </div>
            </>
          );
        }}
      </Show>
    </ModalDialog>
  );
}
