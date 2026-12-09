export type WinArch = "x64" | "arm64";
export type WinBundleMode = "all" | "msi" | "portable" | "none";

export interface WinBuildOptions {
  arch: WinArch;
  bundle: WinBundleMode;
  devChecks: boolean | undefined;
  targetDir: string | undefined;
  ci: boolean;
}

export interface WinTargetSpec {
  arch: WinArch;
  rustTriple: "x86_64-pc-windows-msvc" | "aarch64-pc-windows-msvc";
}

export function parseWinBuildArgs(args: string[]): WinBuildOptions;
export function resolveWinTargetSpec(arch: WinArch): WinTargetSpec;
export function resolveWinDevChecksEnv(
  devChecks: boolean | undefined,
  env?: Record<string, string | undefined>,
): "0" | "1";
export function buildTauriWinArgs(
  spec: WinTargetSpec,
  options?: { bundle?: WinBundleMode; ci?: boolean },
): string[];
export function findBuiltMsi(msiDir: string, expectedVersion?: string): string;
export function buildWin(options?: WinBuildOptions): {
  msiPath: string | undefined;
  zipPath: string | undefined;
};
