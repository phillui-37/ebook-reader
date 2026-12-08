import { defineConfig } from "vite";
import solidPlugin from "@solidjs/vite-plugin";
import { resolveDevChecksEnabled } from "./src/devChecks.ts";

const host = process.env.TAURI_DEV_HOST;

// Tauri 2 conventions: fixed dev port 1420, relative asset paths, no screen clearing.
export default defineConfig(({ command }) => ({
  plugins: [solidPlugin()],
  define: {
    __DEV_CHECKS__: JSON.stringify(resolveDevChecksEnabled(command, process.env)),
  },
  clearScreen: false,
  base: "./",
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target: "es2022",
    outDir: "dist",
    assetsDir: "assets",
    // Keep every font file as a real .woff2 asset (never inlined as base64) for offline bundling.
    assetsInlineLimit: 0,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
}));
