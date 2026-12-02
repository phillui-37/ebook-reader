import { Show } from "solid-js";
import type { BookCacheProgress as Progress } from "../types";

const LABELS: Record<Progress["state"], string> = {
  queued: "等待下載",
  downloading: "正在下載",
  verifying: "正在驗證書檔",
  ready: "快取完成",
  stale: "過期（離線可讀）",
  error: "快取失敗",
};

export function BookCacheProgress(props: { progress: Progress | null }) {
  return (
    <Show when={props.progress}>
      {(value) => (
        <div class="cache-progress">
          <span class="meta" role="status">{LABELS[value().state]}</span>
          <Show when={["queued", "downloading", "verifying"].includes(value().state)}>
            <progress
              aria-label="書檔下載進度"
              max={value().totalBytes || 1}
              value={value().totalBytes ? value().receivedBytes : undefined}
            />
          </Show>
          <span class="meta mono">
            {value().receivedBytes.toLocaleString()}
            {value().totalBytes != null ? ` / ${value().totalBytes!.toLocaleString()}` : ""} B
          </span>
        </div>
      )}
    </Show>
  );
}
