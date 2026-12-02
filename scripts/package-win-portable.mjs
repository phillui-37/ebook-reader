import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const triples = new Map([["x64", "x86_64-pc-windows-msvc"], ["arm64", "aarch64-pc-windows-msvc"]]);

export function parsePortableArgs(args) {
  const options = { arch: "x64", targetDir: undefined };
  const seen = new Set();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!value || value.startsWith("--") || seen.has(flag)) throw new Error("Expected a value for " + flag);
    seen.add(flag);
    if (flag === "--arch" && triples.has(value)) options.arch = value;
    else if (flag === "--target-dir") options.targetDir = path.resolve(value);
    else throw new Error("Invalid portable option " + flag + " " + value);
  }
  return options;
}

export function stagePortable(stageDir, releaseExe, profilesDir) {
  const profiles = fs.readdirSync(profilesDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => entry.name);
  if (!profiles.length) throw new Error("No bundled site profiles found");
  fs.mkdirSync(path.join(stageDir, "site-profiles"));
  fs.copyFileSync(releaseExe, path.join(stageDir, "yean-reader.exe"));
  fs.writeFileSync(path.join(stageDir, "portable.marker"), "");
  for (const profile of profiles) {
    fs.copyFileSync(path.join(profilesDir, profile), path.join(stageDir, "site-profiles", profile));
  }
  fs.writeFileSync(path.join(stageDir, "PORTABLE-README.txt"), [
    "Yean Reader portable edition",
    "Extract the ZIP to a writable folder and run yean-reader.exe.",
    "Keep portable.marker beside the executable. The app creates data/ for the database and WebView profile.",
    "Close the app before moving the folder with its data/ directory.",
    "",
  ].join("\r\n"));
  return ["yean-reader.exe", "portable.marker", "PORTABLE-README.txt", "site-profiles/", ...profiles.map((name) => "site-profiles/" + name)];
}

function packagePortable({ arch, targetDir }) {
  const target = targetDir ?? path.resolve(repoRoot, "src-tauri", "target");
  const tripleExe = path.join(target, triples.get(arch), "release", "yean-reader.exe");
  const nativeExe = path.join(target, "release", "yean-reader.exe");
  const releaseExe = fs.existsSync(tripleExe) ? tripleExe : nativeExe;
  if (!fs.existsSync(releaseExe)) throw new Error("Release executable not found: " + releaseExe);
  const header = fs.readFileSync(releaseExe);
  const pe = header.length >= 64 ? header.readUInt32LE(60) : header.length;
  const machine = arch === "arm64" ? 0xaa64 : 0x8664;
  if (header.toString("ascii", 0, 2) !== "MZ" || pe > header.length - 6 ||
      header.readUInt32LE(pe) !== 0x4550 || header.readUInt16LE(pe + 4) !== machine) {
    throw new Error("Executable architecture does not match " + arch + ": " + releaseExe);
  }

  const output = path.resolve(repoRoot, "artifacts");
  fs.mkdirSync(output, { recursive: true });
  const stage = fs.mkdtempSync(path.join(output, ".portable-"));
  // Only clean up this invocation's staging directory.
  if (path.dirname(fs.realpathSync(stage)) !== fs.realpathSync(output)) throw new Error("Unexpected staging path");
  const zipName = "yean-reader-win-" + arch + "-portable.zip";
  const tempZip = path.join(stage, zipName);
  try {
    const expected = stagePortable(stage, releaseExe, path.resolve(repoRoot, "site-profiles"));
    execFileSync("tar.exe", ["-a", "-cf", tempZip, "-C", stage,
      "yean-reader.exe", "portable.marker", "site-profiles", "PORTABLE-README.txt"]);
    const entries = execFileSync("tar.exe", ["-tf", tempZip], { encoding: "utf8" }).trim().split(/\r?\n/);
    if (JSON.stringify(entries.sort()) !== JSON.stringify(expected.sort())) {
      throw new Error("Portable ZIP contents did not match the staging allowlist");
    }
    const zip = path.join(output, zipName);
    fs.renameSync(tempZip, zip);
    console.log("Created portable archive: " + zip);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  packagePortable(parsePortableArgs(process.argv.slice(2)));
}
