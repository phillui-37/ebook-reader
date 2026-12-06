import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function extractCargoVersion(tomlText, filePath) {
  const pkgSection = tomlText.match(/\[package\][\s\S]*?(?=\n\[|$)/);
  const verMatch = pkgSection?.[0].match(/^\s*version\s*=\s*"([^"]+)"/m);
  if (!verMatch) {
    throw new Error(`Could not find [package] version in ${filePath}`);
  }
  return verMatch[1].trim();
}

export function checkReleaseVersionConsistency(versions, tag) {
  const errors = [];
  const entries = Object.entries(versions);
  for (const [label, ver] of entries) {
    if (!ver || !SEMVER_RE.test(ver)) {
      errors.push(`${label}: invalid SemVer "${ver ?? ""}"`);
    }
  }
  const unique = new Set(entries.map(([, ver]) => ver));
  if (unique.size > 1) {
    const summary = entries.map(([k, v]) => `${k}=${v}`).join(", ");
    errors.push(`Version mismatch across manifests: ${summary}`);
  }
  if (tag) {
    const normalizedTag = tag.replace(/^refs\/tags\//, "").replace(/^v/, "");
    if (!SEMVER_RE.test(normalizedTag)) {
      errors.push(`Release tag "${tag}" is not a valid vX.Y.Z SemVer tag`);
    } else if (unique.size === 1) {
      const [manifestVer] = unique;
      if (manifestVer !== normalizedTag) {
        errors.push(`Release tag "${tag}" (${normalizedTag}) does not match manifest version ${manifestVer}`);
      }
    }
  }
  return errors;
}

export function loadRepoVersions(repoRoot) {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const pkg = JSON.parse(read("package.json"));
  const tauriConf = JSON.parse(read("src-tauri/tauri.conf.json"));
  return {
    "package.json": String(pkg.version ?? "").trim(),
    "src-tauri/tauri.conf.json": String(tauriConf.version ?? "").trim(),
    "src-tauri/Cargo.toml": extractCargoVersion(read("src-tauri/Cargo.toml"), "src-tauri/Cargo.toml"),
    "src-tauri/crates/reader-core/Cargo.toml": extractCargoVersion(
      read("src-tauri/crates/reader-core/Cargo.toml"),
      "src-tauri/crates/reader-core/Cargo.toml",
    ),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(__dirname, "..");
  const tagIdx = process.argv.indexOf("--tag");
  const tag = tagIdx >= 0 ? process.argv[tagIdx + 1] : undefined;
  if (tagIdx >= 0 && !tag) {
    console.error("Usage: check-release-version.mjs [--tag vX.Y.Z]");
    process.exit(1);
  }
  const versions = loadRepoVersions(repoRoot);
  const errors = checkReleaseVersionConsistency(versions, tag);
  if (errors.length > 0) {
    for (const err of errors) console.error(`release-version: ${err}`);
    process.exit(1);
  }
  const ver = Object.values(versions)[0];
  console.log(`release-version: OK (v${ver}${tag ? ` matches tag ${tag}` : ""})`);
}
