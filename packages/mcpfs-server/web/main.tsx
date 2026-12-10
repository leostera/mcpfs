import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { initTheme } from "./theme";
import "./styles.css";

initTheme();

// Recover gracefully when an open tab tries to load a lazy chunk from a previous deployment.
window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  try {
    const key = "mcpfs_preload_reload";
    const last = Number(window.sessionStorage.getItem(key) ?? "0");
    if (Date.now() - last > 10_000) {
      window.sessionStorage.setItem(key, String(Date.now()));
      window.location.reload();
    }
  } catch {
    window.location.reload();
  }
});

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
