import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const TAIL_LIMIT = 65_536;

export function parseAndroidBuildArgs(args) {
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = args.slice(i, i + 2);
    const allowed = flag === "--abi" ? ["x86_64", "arm64"] : flag === "--mode" ? ["debug", "release"] : [];
    if (!allowed.includes(value) || options.has(flag)) {
      throw new Error("Usage: build-android-apk.mjs [--abi x86_64|arm64] [--mode debug|release]");
    }
    options.set(flag, value);
  }
  return {
    abi: options.get("--abi") ?? "x86_64",
    mode: options.get("--mode") ?? "debug",
  };
}

export function resolveAndroidTargetSpec(abi, mode) {
  const modeCap = mode === "release" ? "Release" : "Debug";
  if (abi === "arm64") {
    return {
      abi: "arm64",
      mode,
      tauriTarget: "aarch64",
      rustTriple: "aarch64-linux-android",
      jniAbiDir: "arm64-v8a",
      gradleVariant: "Arm64" + modeCap,
    };
  }
  if (abi === "x86_64") {
    return {
      abi: "x86_64",
      mode,
      tauriTarget: "x86_64",
      rustTriple: "x86_64-linux-android",
      jniAbiDir: "x86_64",
      gradleVariant: "X86_64" + modeCap,
    };
  }
  throw new Error("Unsupported Android ABI: " + abi);
}

export function extractWindowsSymlinkFallbackSource(platform, output, expectedFilename = "libyean_reader_lib.so") {
  if (platform !== "win32") return undefined;
  const match = output.match(/Failed to create a symbolic link from "([^"]+)" to file "([^"]+)"/i);
  if (!match) return undefined;
  const sourcePath = match[1].replace(/\\\\/g, "\\");
  if (path.win32.basename(sourcePath) !== expectedFilename) return undefined;
  return sourcePath;
}

function pipeWithTail(stream, dest, onChunk) {
  stream.setEncoding("utf8");
  stream.on("data", (text) => {
    onChunk(text);
    if (!dest.write(text)) {
      stream.pause();
      dest.once("drain", () => stream.resume());
    }
  });
}

function runStreaming(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["inherit", "pipe", "pipe"] });
    let stdoutTail = "";
    let stderrTail = "";
    pipeWithTail(child.stdout, process.stdout, (text) => { stdoutTail = (stdoutTail + text).slice(-TAIL_LIMIT); });
    pipeWithTail(child.stderr, process.stderr, (text) => { stderrTail = (stderrTail + text).slice(-TAIL_LIMIT); });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ status: code, signal, stdoutTail, stderrTail }));
  });
}

async function buildAndroidApk({ abi, mode }) {
  const spec = resolveAndroidTargetSpec(abi, mode);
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

  const cli = path.join(repoRoot, "node_modules/@tauri-apps/cli/tauri.js");
  const tauriRes = await runStreaming(
    process.execPath,
    [
      cli, "android", "build", "--apk", "--split-per-abi", "--target", spec.tauriTarget,
      ...(mode === "debug" ? ["--debug"] : []),
    ],
    { cwd: repoRoot, env },
  );

  if (tauriRes.signal || tauriRes.status !== 0) {
    if (tauriRes.signal) {
      throw new Error(`tauri android build terminated by signal ${tauriRes.signal}`);
    }
    const builtSo = extractWindowsSymlinkFallbackSource(process.platform, tauriRes.stderrTail)
      ?? extractWindowsSymlinkFallbackSource(process.platform, tauriRes.stdoutTail);
    if (!builtSo || !fs.existsSync(builtSo)) {
      throw new Error(`tauri android build failed with exit code ${tauriRes.status ?? "null"}`);
    }

    const cxxShared = path.join(
      env.NDK_HOME, "toolchains", "llvm", "prebuilt", "windows-x86_64",
      "sysroot", "usr", "lib", spec.rustTriple, "libc++_shared.so",
    );
    if (!fs.existsSync(cxxShared)) {
      throw new Error("Required NDK C++ runtime missing: " + cxxShared);
    }

    console.log(`Windows symlink privilege unavailable; staging JNI libs (${spec.jniAbiDir}) by copy and assembling via Gradle...`);
    const gradleDir = path.join(repoRoot, "src-tauri", "gen", "android");
    const jniDir = path.join(gradleDir, "app", "src", "main", "jniLibs", spec.jniAbiDir);
    fs.mkdirSync(jniDir, { recursive: true });

    const destSo = path.join(jniDir, "libyean_reader_lib.so");
    fs.rmSync(destSo, { force: true });
    fs.copyFileSync(builtSo, destSo);

    const destCxx = path.join(jniDir, "libc++_shared.so");
    fs.rmSync(destCxx, { force: true });
    fs.copyFileSync(cxxShared, destCxx);

    execFileSync(
      "cmd.exe",
      ["/d", "/c", "gradlew.bat", `assemble${spec.gradleVariant}`, "-x", `rustBuild${spec.gradleVariant}`, "--no-daemon"],
      { cwd: gradleDir, env, stdio: "inherit" },
    );
  }

  const output = path.join(repoRoot, "src-tauri/gen/android/app/build/outputs/apk", spec.abi, mode);
  const metadata = JSON.parse(fs.readFileSync(path.join(output, "output-metadata.json"), "utf8"));
  const apkName = metadata.elements?.length === 1 ? metadata.elements[0].outputFile : undefined;
  if (!apkName || path.basename(apkName) !== apkName || !apkName.endsWith(".apk")) {
    throw new Error("Gradle did not report a valid APK");
  }
  const apkSource = path.join(output, apkName);
  const artifactDir = path.join(repoRoot, "artifacts");
  fs.mkdirSync(artifactDir, { recursive: true });
  const dest = path.join(artifactDir, "yean-reader-android-" + spec.abi + "-" + mode + ".apk");
  fs.copyFileSync(apkSource, dest);
  console.log("Created APK: " + dest + (mode === "release" && !signing ? " (unsigned)" : ""));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await buildAndroidApk(parseAndroidBuildArgs(process.argv.slice(2)));
}
