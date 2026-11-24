import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const releaseExe = path.join(repoRoot, "src-tauri", "target", "release", "yean-reader.exe");
const artifactDir = path.join(repoRoot, "artifacts");
const stageDir = path.join(artifactDir, "yean-reader-win-x64-portable");
const zipPath = path.join(artifactDir, "yean-reader-win-x64-portable.zip");

if (!fs.existsSync(releaseExe)) {
  throw new Error(`Release executable not found: ${releaseExe}`);
}

fs.mkdirSync(artifactDir, { recursive: true });
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(path.join(stageDir, "site-profiles"), { recursive: true });

fs.copyFileSync(releaseExe, path.join(stageDir, "yean-reader.exe"));
fs.writeFileSync(path.join(stageDir, "portable.marker"), "", "utf8");

for (const file of fs.readdirSync(path.join(repoRoot, "site-profiles"))) {
  if (file.endsWith(".json")) {
    fs.copyFileSync(
      path.join(repoRoot, "site-profiles", file),
      path.join(stageDir, "site-profiles", file),
    );
  }
}

fs.writeFileSync(
  path.join(stageDir, "README-portable.txt"),
  [
    "頁岸閱讀器 (Yean Reader) — Windows Portable Edition",
    "",
    "1. Double-click yean-reader.exe to launch.",
    "2. Because portable.marker is present next to yean-reader.exe, all SQLite records",
    "   and external WebView login profiles/cookies are stored locally in ./data/.",
    "3. Default site rules are located in ./site-profiles/.",
    "",
  ].join("\r\n"),
  "utf8",
);

fs.rmSync(zipPath, { force: true });
execFileSync("tar.exe", ["-a", "-c", "-f", zipPath, "-C", stageDir, "yean-reader.exe", "portable.marker", "site-profiles", "README-portable.txt"], {
  stdio: "inherit",
});
fs.rmSync(stageDir, { recursive: true, force: true });
console.log(`Created portable archive: ${zipPath}`);
