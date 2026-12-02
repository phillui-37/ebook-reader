import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const options = new Map();
for (let i = 0; i < args.length; i += 2) {
  const [flag, value] = args.slice(i, i + 2);
  const allowed = flag === "--abi" ? ["x86_64", "arm64"] : flag === "--mode" ? ["debug", "release"] : [];
  if (!allowed.includes(value) || options.has(flag)) {
    throw new Error("Usage: build-android-apk.mjs [--abi x86_64|arm64] [--mode debug|release]");
  }
  options.set(flag, value);
}

const abi = options.get("--abi") ?? "x86_64";
const mode = options.get("--mode") ?? "debug";
const target = abi === "arm64" ? "aarch64" : abi;
const env = { ...process.env };
env.ANDROID_HOME ||= env.ANDROID_SDK_ROOT;
if (!env.ANDROID_HOME) throw new Error("Set ANDROID_HOME to the Android SDK directory");
const ndkRoot = path.join(env.ANDROID_HOME, "ndk");
if (!env.NDK_HOME && fs.existsSync(ndkRoot)) {
  const versions = fs.readdirSync(ndkRoot).filter((entry) => /^\d+\.\d+\.\d+$/.test(entry))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (versions.length) env.NDK_HOME = path.join(ndkRoot, versions.at(-1));
}
if (!env.NDK_HOME) throw new Error("Install the Android NDK or set NDK_HOME");

const signingVars = ["ANDROID_KEYSTORE_PATH", "ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_ALIAS", "ANDROID_KEY_PASSWORD"];
if (mode === "debug") {
  for (const key of signingVars) delete env[key];
}
const signing = signingVars.some((key) => env[key]);
if (signing) {
  if (!signingVars.every((key) => env[key]?.trim())) throw new Error("Set all four ANDROID_* signing variables");
  env.ANDROID_KEYSTORE_PATH = path.resolve(env.ANDROID_KEYSTORE_PATH);
  if (!fs.statSync(env.ANDROID_KEYSTORE_PATH).isFile()) throw new Error("Android keystore must be a file");
}

const output = path.join(repoRoot, "src-tauri/gen/android/app/build/outputs/apk", abi, mode);
const cli = path.join(repoRoot, "node_modules/@tauri-apps/cli/tauri.js");
execFileSync(process.execPath, [cli, "android", "build", "--apk", "--split-per-abi", "--target", target,
  ...(mode === "debug" ? ["--debug"] : []),
], { cwd: repoRoot, env, stdio: "inherit" });

const metadata = JSON.parse(fs.readFileSync(path.join(output, "output-metadata.json"), "utf8"));
const apkName = metadata.elements?.length === 1 ? metadata.elements[0].outputFile : undefined;
if (!apkName || path.basename(apkName) !== apkName || !apkName.endsWith(".apk")) {
  throw new Error("Gradle did not report a valid APK");
}
const apkSource = path.join(output, apkName);
const artifactDir = path.join(repoRoot, "artifacts");
fs.mkdirSync(artifactDir, { recursive: true });
const dest = path.join(artifactDir, "yean-reader-android-" + abi + "-" + mode + ".apk");
fs.copyFileSync(apkSource, dest);
console.log("Created APK: " + dest + (mode === "release" && !signing ? " (unsigned)" : ""));
