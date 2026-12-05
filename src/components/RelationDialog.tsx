import { createEffect, createMemo, createSignal, For, Show, useContext } from "solid-js";
import type { ReadingDirection, SourceRelation } from "../ipc";
import { DIRECTION_LABELS, RELATION_LABELS } from "../presets";
import { persistablePosition } from "../stage4-helpers";
import { AppStoreContext } from "../state/appStore";
import { ModalDialog } from "./ModalDialog";

export function RelationDialog() {
  const [state, actions] = useContext(AppStoreContext);

  const isOpen = createMemo(() => state.dialog.kind === "relation");
  const probe = createMemo(() =>
    state.dialog.kind === "relation" ? state.dialog.probe : null,
  );

  const [title, setTitle] = createSignal("");
  const [author, setAuthor] = createSignal("");
  const [identityKey, setIdentityKey] = createSignal("");
  const [relation, setRelation] = createSignal<SourceRelation>("separate");
  const [targetWorkId, setTargetWorkId] = createSignal("");
  const [directionPref, setDirectionPref] = createSignal<ReadingDirection>("vertical-rl");
  const [tipOpen, setTipOpen] = createSignal(false);

  createEffect(
    () => isOpen(),
    (open) => {
      if (!open) return;
      const sess = state.activeSession;
      const p = probe();
      setTitle(p?.title || sess?.title || "未命名書籍");
      setAuthor(p?.author || sess?.author || "");
      setIdentityKey(p?.identityKey || (sess ? `${sess.providerId}:${sess.currentUrl}` : ""));
      setRelation("separate");
      setTargetWorkId(state.boot.works[0]?.workId ?? "");
      setDirectionPref(sess?.directionPref ?? "vertical-rl");
      setTipOpen(false);
    },
  );

  async function handleSubmit(e: SubmitEvent) {
    e.preventDefault();
    try {
      await actions.upsertExternalRelation({
        title: title().trim(),
        author: author().trim(),
        identityKey: identityKey().trim(),
        relation: relation(),
        targetWorkId: targetWorkId() || undefined,
        directionPref: directionPref(),
        position: persistablePosition(probe()?.identityKey === identityKey().trim() ? probe() : null),
      });
    } catch (err) {
      alert(`儲存失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return (
    <ModalDialog
      open={isOpen()}
      onClose={() => actions.closeDialog()}
      id="relation"
      class="sheet"
      ariaLabel="加入／連結書架"
    >
      <Show when={isOpen() && state.activeSession}>
        {(session) => (
          <>
            <div class="overlay-head">
              <div>
                <h2 class="serif">加入／連結書架</h2>
                <small class="meta">
                  {session().providerId} · {session().currentUrl}
                </small>
              </div>
              <button
                type="button"
                class="btn quiet"
                id="btn-close-relation"
                onClick={() => actions.closeDialog()}
              >
                ✕
              </button>
            </div>

            <form id="form-relation" class="overlay-body" onSubmit={(e) => void handleSubmit(e)}>
              <div class="overlay-section">
                <label>
                  書名
                  <input
                    type="text"
                    id="rel-title"
                    required
                    value={title()}
                    onInput={(e) => setTitle(e.currentTarget.value)}
                  />
                </label>
                <label>
                  作者
                  <input
                    type="text"
                    id="rel-author"
                    value={author()}
                    onInput={(e) => setAuthor(e.currentTarget.value)}
                  />
                </label>
                <label>
                  識別鍵 (Identity Key)
                  <input
                    type="text"
                    id="rel-identity"
                    required
                    value={identityKey()}
                    onInput={(e) => setIdentityKey(e.currentTarget.value)}
                  />
                </label>
              </div>

              <div class="overlay-section">
                <label>
                  <span class="label-with-tip">
                    <span>與既有作品關係</span>
                    <button
                      type="button"
                      class="info-tip-btn"
                      id="btn-rel-tip"
                      aria-expanded={tipOpen() ? "true" : "false"}
                      aria-controls="rel-tip-panel"
                      title="查看入庫關係說明"
                      onClick={(e) => {
                        e.preventDefault();
                        setTipOpen((prev) => !prev);
                      }}
                    >
                      ?
                    </button>
                  </span>
                  <select
                    id="rel-type"
                    value={relation()}
                    onChange={(e) => setRelation(e.currentTarget.value as SourceRelation)}
                  >
                    <option value="separate">{RELATION_LABELS["separate"]}</option>
                    <Show when={state.boot.works.length > 0}>
                      <option value="same-edition">{RELATION_LABELS["same-edition"]}</option>
                      <option value="translation">{RELATION_LABELS["translation"]}</option>
                    </Show>
                  </select>
                </label>

                <Show when={tipOpen()}>
                  <div class="info-tip-panel" id="rel-tip-panel">
                    <ul>
                      <li>
                        <strong>獨立成書 · separate</strong>：在書架建立一部獨立作品。
                      </li>
                      <li>
                        <strong>同一版本，另加來源 · same-edition</strong>
                        ：與既有作品是同一版本（例如同時有網頁與本機 EPUB），合併在同一版本下各自保存進度。
                      </li>
                      <li>
                        <strong>同一作品，另一譯本／版本 · translation</strong>
                        ：同一部作品的不同語言或譯本，在同一作品卡片下分列版本。
                      </li>
                    </ul>
                  </div>
                </Show>

                <Show when={state.boot.works.length > 0 && relation() !== "separate"}>
                  <label id="lbl-target-work">
                    選擇對應作品
                    <select
                      id="rel-target-work"
                      value={targetWorkId()}
                      onChange={(e) => setTargetWorkId(e.currentTarget.value)}
                    >
                      <For each={state.boot.works}>
                        {(w) => (
                          <option value={w.workId}>
                            《{w.title}》({w.author || "佚名"})
                          </option>
                        )}
                      </For>
                    </select>
                  </label>
                </Show>

                <label>
                  閱讀方向偏好
                  <select
                    id="rel-direction"
                    value={directionPref()}
                    onChange={(e) => setDirectionPref(e.currentTarget.value as ReadingDirection)}
                  >
                    <option value="vertical-rl">{DIRECTION_LABELS["vertical-rl"]}</option>
                    <option value="horizontal-tb">{DIRECTION_LABELS["horizontal-tb"]}</option>
                    <option value="auto">{DIRECTION_LABELS["auto"]}</option>
                  </select>
                </label>
              </div>
            </form>

            <div class="overlay-foot" style={{ "justify-content": "flex-end" }}>
              <div class="row-actions">
                <button
                  type="button"
                  class="btn"
                  id="btn-cancel-relation"
                  onClick={() => actions.closeDialog()}
                >
                  取消
                </button>
                <button type="submit" form="form-relation" class="btn primary">
                  確認加入書架
                </button>
              </div>
            </div>
          </>
        )}
      </Show>
    </ModalDialog>
  );
}
