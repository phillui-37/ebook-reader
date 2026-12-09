declare module "node:test" {
  export default function test(name: string, fn: () => void | Promise<void>): void;
}

declare module "node:assert/strict" {
  const assert: {
    equal<T>(actual: T, expected: T, message?: string): void;
    notEqual<T>(actual: T, expected: T, message?: string): void;
    deepEqual<T>(actual: T, expected: T, message?: string): void;
    match(value: string, regExp: RegExp, message?: string): void;
    ok(value: unknown, message?: string): asserts value;
    strictEqual<T>(actual: T, expected: T, message?: string): void;
    doesNotMatch(value: string, regExp: RegExp, message?: string): void;
    throws(fn: () => unknown, expected: RegExp): void;
    rejects(promise: Promise<unknown>, expected: RegExp | ((error: unknown) => boolean)): Promise<void>;
  };
  export default assert;
}

declare module "node:fs" {
  const fs: {
    mkdirSync(path: string, options?: { recursive?: boolean }): void;
    realpathSync(path: string): string;
    readdirSync(path: string): string[];
    mkdtempSync(prefix: string): string;
    readFileSync(file: string, encoding: string): string;
    writeFileSync(file: string, data: string | Uint8Array, options?: string | { mode?: number }): void;
    utimesSync(path: string, atime: Date | number, mtime: Date | number): void;
    rmSync(target: string, options?: { recursive?: boolean; force?: boolean }): void;
  };
  export default fs;
}

declare module "node:os" {
  const os: {
    tmpdir(): string;
  };
  export default os;
}

declare module "node:path" {
  const path: {
    dirname(path: string): string;
    resolve(...paths: string[]): string;
    join(...paths: string[]): string;
  };
  export default path;
}

declare module "node:child_process" {
  export function spawnSync(
    command: string,
    args: string[],
    options?: { cwd?: string; encoding?: string },
  ): { status: number | null; stdout: string | null; stderr: string | null };
}

declare module "node:module" {
  export function stripTypeScriptTypes(code: string): string;
}

declare const process: {
  platform: string;
  cwd(): string;
};
