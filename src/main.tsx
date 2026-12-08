// Shuyu (須臾) · Solid 2.0 Frontend Entry
// Wabi-sabi editorial theme, typed IPC, offline bundled Noto fonts, Zen reader & local EPUB/PDF/TXT reader.

import "./fonts";
import "./styles.css";

import { render } from "@solidjs/web";
import { App } from "./App";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root mount element in index.html");
}

render(() => <App />, rootEl);
