declare const __DEV_CHECKS__: boolean | undefined;

export function resolveDevChecksEnabled(
  command: string,
  env: Record<string, string | undefined>,
): boolean {
  const raw = env.SHUYU_DEV_CHECKS?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return command === "serve" || env.TAURI_ENV_DEBUG === "true";
}

// Compile-time feature flag: Vite replaces `__DEV_CHECKS__` with a boolean literal so
// production builds dead-code-eliminate the dev checklist tab, dialogs, and sync controls.
export const DEV_CHECKS_ENABLED: boolean =
  typeof __DEV_CHECKS__ === "boolean" ? __DEV_CHECKS__ : true;
