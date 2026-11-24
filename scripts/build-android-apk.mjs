import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const sdkDir = process.env.ANDROID_HOME || "C:\\Users\\user\\AppData\\Local\\Android\\Sdk";
const javaHome = process.env.JAVA_HOME || "C:\\Program Files\\Android\\Android Studio\\jbr";
const ndkRoot = path.join(sdkDir, "ndk");
const ndkVersions = fs.existsSync(ndkRoot) ? fs.readdirSync(ndkRoot).sort() : [];
const ndkHome = process.env.NDK_HOME || (ndkVersions.length ? path.join(ndkRoot, ndkVersions.at(-1)) : "");

const env = {
  ...process.env,
  JAVA_HOME: javaHome,
  ANDROID_HOME: sdkDir,
  NDK_HOME: ndkHome,
};

console.log("[1/3] Building Rust Android library (x86_64) via Tauri CLI...");
const tauriRes = spawnSync(
  "cmd.exe",
  ["/d", "/c", "npm.cmd run tauri -- android build --apk --debug --target x86_64"],
  { cwd: repoRoot, env, encoding: "utf8" },
);

const combinedOut = `${tauriRes.stdout || ""}\n${tauriRes.stderr || ""}`;
const builtSo = path.join(repoRoot, "src-tauri", "target", "x86_64-linux-android", "debug", "libyean_reader_lib.so");

if (tauriRes.status !== 0 && !combinedOut.toLowerCase().includes("symbolic link")) {
  console.error(combinedOut);
  process.exit(tauriRes.status || 1);
}
if (!fs.existsSync(builtSo)) {
  console.error("Expected built Android library missing:", builtSo);
  console.error(combinedOut);
  process.exit(1);
}

console.log("[2/3] Staging JNI libraries into jniLibs/x86_64 (Windows non-symlink mode)...");
const jniDir = path.join(repoRoot, "src-tauri", "gen", "android", "app", "src", "main", "jniLibs", "x86_64");
fs.mkdirSync(jniDir, { recursive: true });
fs.copyFileSync(builtSo, path.join(jniDir, "libyean_reader_lib.so"));

const cxxShared = path.join(
  ndkHome,
  "toolchains",
  "llvm",
  "prebuilt",
  "windows-x86_64",
  "sysroot",
  "usr",
  "lib",
  "x86_64-linux-android",
  "libc++_shared.so",
);
if (fs.existsSync(cxxShared)) {
  fs.copyFileSync(cxxShared, path.join(jniDir, "libc++_shared.so"));
}

console.log("[3/3] Assembling debug-signed APK via Gradle...");
const gradlew = path.join(repoRoot, "src-tauri", "gen", "android", "gradlew.bat");
const gradleDir = path.join(repoRoot, "src-tauri", "gen", "android");
const gradleRes = spawnSync(
  "cmd.exe",
  ["/d", "/c", "gradlew.bat assembleX86_64Debug -x rustBuildX86_64Debug --no-daemon"],
  { cwd: gradleDir, env, stdio: "inherit" },
);
if (gradleRes.status !== 0) {
  process.exit(gradleRes.status || 1);
}

const apkSrc = path.join(
  gradleDir,
  "app",
  "build",
  "outputs",
  "apk",
  "x86_64",
  "debug",
  "app-x86_64-debug.apk",
);
const artifactDir = path.join(repoRoot, "artifacts");
fs.mkdirSync(artifactDir, { recursive: true });
const apkDest = path.join(artifactDir, "yean-reader-android-x86_64-debug.apk");
fs.copyFileSync(apkSrc, apkDest);
console.log(`Created Android emulator APK: ${apkDest}`);
