import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import ErrorBoundary from "./ErrorBoundary";
import "./tokens.css";
import "./styles.css";
import { applyUiFontSize } from "./appearance";
import { applyTheme } from "./theme";
import { bootSettings } from "./settings";
import { installTooltips } from "./tooltip";
import { installKeymap, isMac, isPageReload } from "./keymap";

// macOS: integrated title bar (tauri.conf.json, titleBarStyle
// Overlay) — the toolbar leaves room for the window buttons.
if (isMac && "__TAURI_INTERNALS__" in window) {
  document.documentElement.classList.add("mac-titlebar");
}

// Keyboard shortcuts (§16): one dispatcher, the components register handlers.
installKeymap();

// Inside Tauri the right click shows the WebView's native menu: "Reload"
// (reloads the page and throws away connections and editor) and, in debug,
// "Inspect Element". It is turned off where the app has no menu of its own.
// It stays in text fields (system cut/copy/paste) and with ⌥ held, to open
// the devtools when needed.
if ("__TAURI_INTERNALS__" in window) {
  window.addEventListener("contextmenu", (e) => {
    if (e.altKey) return;
    const el = e.target instanceof Element ? e.target : null;
    if (el?.closest("input, textarea, [contenteditable], .cm-content")) return;
    e.preventDefault();
  });
  // WebView2 (Windows) reloads the page on F5 and Ctrl+R as a browser does:
  // connections and editor would be gone. After the app's own shortcuts,
  // which may use those keys; before them over a dialog, which keeps the
  // keys from getting here and has no shortcut behind it.
  const keepPage = (e: KeyboardEvent) => isPageReload(e) && e.preventDefault();
  window.addEventListener("keydown", keepPage);
  window.addEventListener("keydown", (e) => document.querySelector(".dialog-overlay, .cmdk-overlay") && keepPage(e), true);
}

// Settings first (§16), then the theme and the text size, then the first frame: it is born
// in the right language and theme already. Outside Tauri (plain browser)
// the defaults stand.
async function boot() {
  if ("__TAURI_INTERNALS__" in window) {
    try {
      await bootSettings();
    } catch (e) {
      console.error("settings", e);
    }
  }
  applyTheme();
  applyUiFontSize();
  installTooltips();
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>
  );
}

void boot();
