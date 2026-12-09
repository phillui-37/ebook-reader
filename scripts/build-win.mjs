import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packagePortable } from "./package-win-portable.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const USAGE =
  "Usage: build-win.mjs [--arch x64|arm64] [--bundle all|msi|portable|none] [--dev-checks|--no-dev-checks] [--target-dir <dir>] [--ci]";
const WIN_TARGETS = new Map([
  ["x64", { arch: "x64", rustTriple: "x86_64-pc-windows-msvc" }],
  ["arm64", { arch: "arm64", rustTriple: "aarch64-pc-windows-msvc" }],
]);
const BUNDLE_MODES = new Set(["all", "msi", "portable", "none"]);

export function parseWinBuildArgs(args) {
  let arch = "x64";
  let bundle = "all";
  let devChecks;
  let targetDir;
  let ci = false;
  const seen = new Set();

  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--dev-checks") {
      if (seen.has("--dev-checks") || devChecks === false) throw new Error(USAGE);
      seen.add("--dev-checks");
      devChecks = true;
      continue;
    }
    if (flag === "--no-dev-checks") {
      if (seen.has("--no-dev-checks") || devChecks === true) throw new Error(USAGE);
      seen.add("--no-dev-checks");
      devChecks = false;
      continue;
    }
    if (flag === "--ci") {
      if (seen.has("--ci")) throw new Error(USAGE);
      seen.add("--ci");
      ci = true;
      continue;
    }
    if (flag === "--arch" || flag === "--bundle" || flag === "--target-dir") {
      if (seen.has(flag)) throw new Error(USAGE);
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error(USAGE);
      seen.add(flag);
      if (flag === "--arch") {
        if (!WIN_TARGETS.has(value)) throw new Error(USAGE);
        arch = value;
      } else if (flag === "--bundle") {
        if (!BUNDLE_MODES.has(value)) throw new Error(USAGE);
        bundle = value;
      } else {
        targetDir = path.resolve(value);
      }
      continue;
    }
    throw new Error(USAGE);
  }

  return { arch, bundle, devChecks, targetDir, ci };
}

export function resolveWinTargetSpec(arch) {
  const spec = WIN_TARGETS.get(arch);
  if (!spec) throw new Error("Unsupported Windows architecture: " + arch);
  return { ...spec };
}

export function resolveWinDevChecksEnv(devChecks, env = {}) {
  if (devChecks === true) return "1";
  if (devChecks === false) return "0";
  const raw = env.SHUYU_DEV_CHECKS?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return "1";
  if (raw === "0" || raw === "false") return "0";
  return "0";
}

export function buildTauriWinArgs(spec, { bundle = "all", ci = false } = {}) {
  return [
    "build",
    ...(ci ? ["--ci"] : []),
    "--target",
    spec.rustTriple,
    ...(bundle === "all" || bundle === "msi" ? ["--bundles", "msi"] : ["--no-bundle"]),
  ];
}

export function findBuiltMsi(msiDir, expectedVersion) {
  if (!fs.existsSync(msiDir)) {
    throw new Error("MSI output directory not found: " + msiDir);
  }
  const candidates = fs
    .readdirSync(msiDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".msi"))
    .map((entry) => {
      const fullPath = path.join(msiDir, entry.name);
      return { name: entry.name, fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
    });
  if (candidates.length === 0) {
    throw new Error("No .msi installer found in " + msiDir);
  }
  const versioned = expectedVersion
    ? candidates.filter((entry) => entry.name.includes(`_${expectedVersion}_`))
    : [];
  const pool = versioned.length > 0 ? versioned : candidates;
  pool.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return pool[0].fullPath;
}

function runNodeScript(scriptArgs, env) {
  const res = spawnSync(process.execPath, scriptArgs, { cwd: repoRoot, env, stdio: "inherit" });
  if (res.error) throw res.error;
  if (res.signal) throw new Error(`Command terminated by signal ${res.signal}`);
  if (res.status !== 0) throw new Error(`Command failed with exit code ${res.status ?? "null"}`);
}

export function buildWin(options = parseWinBuildArgs([])) {
  if (process.platform !== "win32") {
    throw new Error("Windows desktop builds must run on Windows (current platform: " + process.platform + ")");
  }
  const spec = resolveWinTargetSpec(options.arch);
  const rustupRes = spawnSync("rustup", ["target", "list", "--installed"], { encoding: "utf8" });
  if (rustupRes.error) {
    throw new Error("Failed to check installed Rust targets via rustup: " + rustupRes.error.message);
  }
  if (rustupRes.status !== 0) {
    throw new Error(`rustup target list --installed failed with exit code ${rustupRes.status ?? "null"}`);
  }
  const installedTargets = new Set(
    (rustupRes.stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  if (!installedTargets.has(spec.rustTriple)) {
    const arm64Hint =
      options.arch === "arm64" ? " (also ensure Visual Studio C++ ARM64 build tools are installed)" : "";
    throw new Error(
      `Missing Rust target ${spec.rustTriple}. Run "rustup target add ${spec.rustTriple}" first${arm64Hint}.`,
    );
  }

  const env = {
    ...process.env,
    SHUYU_DEV_CHECKS: resolveWinDevChecksEnv(options.devChecks, process.env),
  };
  if (options.targetDir) {
    env.CARGO_TARGET_DIR = options.targetDir;
  }

  const tauriCli = path.join(repoRoot, "node_modules", "@tauri-apps", "cli", "tauri.js");
  runNodeScript([tauriCli, ...buildTauriWinArgs(spec, options)], env);
  runNodeScript([path.join(repoRoot, "scripts", "check-dev-checks-gate.mjs")], env);

  const effectiveTargetDir =
    options.targetDir ??
    (env.CARGO_TARGET_DIR ? path.resolve(env.CARGO_TARGET_DIR) : path.resolve(repoRoot, "src-tauri", "target"));

  const result = { msiPath: undefined, zipPath: undefined };
  if (options.bundle === "all" || options.bundle === "msi") {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    const msiDir = path.join(effectiveTargetDir, spec.rustTriple, "release", "bundle", "msi");
    const msiSource = findBuiltMsi(msiDir, String(pkg.version ?? "").trim());
    const artifactDir = path.join(repoRoot, "artifacts");
    fs.mkdirSync(artifactDir, { recursive: true });
    const msiDest = path.join(artifactDir, path.basename(msiSource));
    fs.copyFileSync(msiSource, msiDest);
    console.log("Created MSI installer: " + msiDest);
    result.msiPath = msiDest;
  }
  if (options.bundle === "all" || options.bundle === "portable") {
    const portable = packagePortable({ arch: options.arch, targetDir: effectiveTargetDir });
    result.zipPath = portable.zipPath;
  }
  return result;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  buildWin(parseWinBuildArgs(process.argv.slice(2)));
}
