export function parsePortableArgs(args: string[]): { arch: "x64" | "arm64"; targetDir: string | undefined };
export function stagePortable(stageDir: string, releaseExe: string, profilesDir: string): string[];
export function matchesPeArchitecture(filePath: string, arch: "x64" | "arm64"): boolean;
export function resolvePortableReleaseExe(targetDir: string, arch: "x64" | "arm64"): string;
export function packagePortable(options?: { arch?: "x64" | "arm64"; targetDir?: string }): {
  zipPath: string;
  releaseExe: string;
};
