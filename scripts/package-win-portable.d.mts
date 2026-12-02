export function parsePortableArgs(args: string[]): { arch: "x64" | "arm64"; targetDir: string | undefined };
export function stagePortable(stageDir: string, releaseExe: string, profilesDir: string): string[];
