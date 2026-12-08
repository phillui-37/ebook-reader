import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveDevChecksEnabled } from "../src/devChecks.ts";

export const DEV_CHECKS_BUNDLE_MARKERS = [
  "Stage 1 驗收矩陣",
  "Stage 1 快速驗收標記",
  "接受此平台目前版面或輔助定位",
  "驗收記錄同步",
];

export function checkDevChecksBundle(bundleText, expectedEnabled) {
  const present = DEV_CHECKS_BUNDLE_MARKERS.filter((marker) => bundleText.includes(marker));
  const missing = DEV_CHECKS_BUNDLE_MARKERS.filter((marker) => !bundleText.includes(marker));
  if (expectedEnabled && missing.length > 0) {
    return [`Expected dev-checks UI markers in bundle when enabled, but missing: ${missing.join(", ")}`];
  }
  if (!expectedEnabled && present.length > 0) {
    return [`Dev-only checklist UI leaked into release bundle: ${present.join(", ")}`];
  }
  return [];
}

function findMainBundle(distAssetsDir) {
  if (!fs.existsSync(distAssetsDir)) {
    throw new Error(`Missing build output directory: ${distAssetsDir} (run npm run build first)`);
  }
  const candidates = fs
    .readdirSync(distAssetsDir)
    .filter((name) => /^index-.*\.js$/u.test(name))
    .sort();
  if (candidates.length === 0) {
    throw new Error(`No index-*.js bundle found in ${distAssetsDir}`);
  }
  return candidates.map((name) => path.join(distAssetsDir, name));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const expectedEnabled = resolveDevChecksEnabled("build", process.env);
  const bundles = findMainBundle(path.join(repoRoot, "dist", "assets"));
  const combined = bundles.map((file) => fs.readFileSync(file, "utf8")).join("\n");
  const errors = checkDevChecksBundle(combined, expectedEnabled);
  if (errors.length > 0) {
    for (const err of errors) console.error(`dev-checks-gate: ${err}`);
    process.exit(1);
  }
  console.log(
    `dev-checks-gate: OK (${expectedEnabled ? "dev-stage enabled" : "release stripped"}, checked ${bundles.length} bundle(s))`,
  );
}
