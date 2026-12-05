import { createMemo, For, Show } from "solid-js";
import type { ConflictChoice, SyncConflictRecord } from "../types";
import { formatSyncConflict } from "../stage3-helpers";
import { ModalDialog } from "./ModalDialog";

export function SyncConflictDialog(props: {
  open: boolean;
  conflict?: SyncConflictRecord;
  busy: boolean;
  message: string;
  onClose: () => void;
  onChoose: (conflict: SyncConflictRecord, choice: ConflictChoice) => void;
}) {
  const comparison = createMemo(() => props.conflict && formatSyncConflict(props.conflict));
  const columns = createMemo(() => {
    const row = comparison();
    return row ? [
      { title: "基準 (Base)", value: row.base },
      { title: "本機 (Local)", value: row.local },
      { title: "遠端 (Remote)", value: row.remote },
    ] : [];
  });

  function choose(choice: ConflictChoice) {
    if (props.conflict) props.onChoose(props.conflict, choice);
  }

  return (
    <ModalDialog open={props.open} onClose={props.onClose} class="sheet stage3-conflict" ariaLabel="比較同步衝突">
      <header class="overlay-head">
        <div>
          <h2 class="serif">比較同步衝突</h2>
          <Show when={comparison()}>{(row) => <p class="meta">{row().source} · {row().field}</p>}</Show>
        </div>
        <button type="button" class="btn quiet" onClick={props.onClose}>關閉</button>
      </header>
      <div class="overlay-body">
        <Show when={props.message}><p class="alert" role="alert">{props.message}</p></Show>
        <Show when={comparison()}>
          <div class="conflict-columns">
            <For each={columns()}>
              {(column) => (
                <section class="conflict-column">
                  <h3 class="serif">{column.title}</h3>
                  <p>{column.value}</p>
                </section>
              )}
            </For>
          </div>
          <p class="meta">採用所選的值。選擇較早的閱讀位置時，會保留該次回跳。</p>
          <div class="row-actions">
            <button type="button" class="btn" disabled={props.busy} onClick={() => choose("local")}>採用本機</button>
            <button type="button" class="btn" disabled={props.busy} onClick={() => choose("remote")}>採用遠端</button>
          </div>
        </Show>
      </div>
    </ModalDialog>
  );
}
