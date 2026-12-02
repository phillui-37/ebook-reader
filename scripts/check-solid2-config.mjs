import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const errors = [];

const tsconfigPath = path.join(repoRoot, "tsconfig.json");
const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, "utf8"));
const co = tsconfig.compilerOptions ?? {};

if (co.jsx !== "preserve") {
  errors.push(`tsconfig.json: compilerOptions.jsx must be "preserve" (got ${JSON.stringify(co.jsx)}).`);
}
if (co.jsxImportSource !== "@solidjs/web") {
  errors.push(
    `tsconfig.json: compilerOptions.jsxImportSource must be "@solidjs/web", not Solid 1.x "solid-js" (got ${JSON.stringify(co.jsxImportSource)}).`,
  );
}

const pkgPath = path.join(repoRoot, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const allDeps = {
  ...(pkg.dependencies ?? {}),
  ...(pkg.devDependencies ?? {}),
};

if ("vite-plugin-solid" in allDeps) {
  errors.push('package.json: legacy Solid 1.x "vite-plugin-solid" is banned; use "@solidjs/vite-plugin".');
}

for (const required of ["solid-js", "@solidjs/web"]) {
  const spec = pkg.dependencies?.[required];
  if (!spec || !/^[~^]?2\./.test(spec)) {
    errors.push(`package.json: dependencies["${required}"] must target Solid 2.x (got ${JSON.stringify(spec)}).`);
  }
}

const vitePluginSpec = pkg.devDependencies?.["@solidjs/vite-plugin"];
if (!vitePluginSpec || !/^[~^]?3\./.test(vitePluginSpec)) {
  errors.push(
    `package.json: devDependencies["@solidjs/vite-plugin"] must target 3.x for Solid 2.0 + Vite 8 (got ${JSON.stringify(vitePluginSpec)}).`,
  );
}

if (errors.length > 0) {
  for (const err of errors) {
    console.error(`solid2-config: ${err}`);
  }
  process.exit(1);
}

console.log("solid2-config: OK (Solid 2.0.x + @solidjs/web + @solidjs/vite-plugin)");
