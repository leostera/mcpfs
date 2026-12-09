import { escapeHtml } from "../email-auth";
import { APP_CATEGORIES, serializeCatalogForClient } from "./apps-catalog";

export interface AppsPageBootstrap {
  readonly authenticated: boolean;
  readonly username: string | null;
  readonly deviceId: string | null;
  readonly mcpUrl: string | null;
  readonly origin: string;
  readonly initialTab: "apps" | "devices" | "activity";
  readonly initialConnected: string | null;
  readonly initialError: string | null;
  readonly initialClaimToken: string | null;
  readonly initialSuggestedUsername: string | null;
}

export function renderAppsHtml(boot: AppsPageBootstrap): string {
  const payload = safeJsonForScript({
    ...boot,
    categories: APP_CATEGORIES,
    catalog: serializeCatalogForClient(),
  });
  const title = boot.username ? `${boot.username} · mcpfs` : "Sign in · mcpfs";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>${APPS_CSS}</style>
</head>
<body>
<div id="root"></div>
<script id="mcpfs-boot" type="application/json">${payload}</script>
<script>${APPS_CLIENT_JS}</script>
</body>
</html>`;
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const APPS_CSS = `
:root {
  --paper: #faf8f4;
  --surface: #fffefb;
  --fill: #f1eee8;
  --fill-strong: #e8e4dc;
  --ink: #1e2421;
  --ink-2: #525c57;
  --ink-3: #6c7771;
  --hair: #e4dfd6;
  --accent: #156e61;
  --accent-soft: #156e6114;
  --accent-ink: #ffffff;
  --ok: #15803d;
  --ok-soft: #15803d16;
  --warn: #b45309;
  --warn-soft: #b4530916;
  --err: #b91c1c;
  --err-soft: #b91c1c16;
  --selection: #cbeae4;
  --shadow-sm: 0 1px 2px rgba(20, 28, 24, 0.04);
  --shadow-md: 0 12px 32px rgba(20, 28, 24, 0.12);
  --shadow-lg: 0 24px 64px rgba(15, 22, 18, 0.22);
  --spring: cubic-bezier(0.22, 1, 0.36, 1);
  --radius: 14px;
  color-scheme: light;
  font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: var(--ink);
  background: var(--paper);
  text-rendering: optimizeLegibility;
  -webkit-font-smoothing: antialiased;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #131615;
    --surface: #1b201e;
    --fill: #232927;
    --fill-strong: #2c3431;
    --ink: #f1f0eb;
    --ink-2: #b5bcb8;
    --ink-3: #8c9691;
    --hair: #2d3431;
    --accent: #4ecbb9;
    --accent-soft: #4ecbb91c;
    --accent-ink: #131615;
    --ok: #4ade80;
    --ok-soft: #4ade801c;
    --warn: #fbbf24;
    --warn-soft: #fbbf241c;
    --err: #f87171;
    --err-soft: #f871711c;
    --selection: #1f544c;
    --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.22);
    --shadow-md: 0 12px 32px rgba(0, 0, 0, 0.38);
    --shadow-lg: 0 24px 64px rgba(0, 0, 0, 0.56);
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; min-height: 100%; background: var(--paper); color: var(--ink); }
::selection { background: var(--selection); color: var(--ink); }
button, input, select { font: inherit; color: inherit; }
button:focus-visible, input:focus-visible, select:focus-visible, a:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
code, .mono { font-family: "SFMono-Regular", ui-monospace, Menlo, Consolas, monospace; }

.topbar {
  position: sticky;
  top: 0;
  z-index: 25;
  background: color-mix(in srgb, var(--paper) 90%, transparent);
  backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--hair);
}
.topbar-inner {
  max-width: 1180px;
  margin: 0 auto;
  padding: 10px 20px;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  font-size: 15px;
  letter-spacing: -0.015em;
  text-decoration: none;
  color: var(--ink);
}
.brand-mark {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  background: var(--accent);
  color: var(--accent-ink);
  display: grid;
  place-items: center;
  font-size: 12px;
  font-weight: 800;
}
.user-pill {
  font-size: 12.5px;
  color: var(--ink-2);
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--fill);
  font-weight: 500;
}
.mcp-copy-wrap {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  background: var(--surface);
  border: 1px solid var(--hair);
  border-radius: 9px;
  padding: 3px 5px 3px 10px;
  min-width: 0;
  max-width: 100%;
  box-shadow: var(--shadow-sm);
}
.mcp-copy-url {
  font-size: 12px;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mcp-copy-hint {
  font-size: 11px;
  color: var(--ink-3);
  display: none;
}
@media (min-width: 980px) {
  .mcp-copy-hint { display: inline; }
}
.spacer { flex: 1 1 auto; }
.actions { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 11px;
  font-size: 13px;
  font-weight: 500;
  border-radius: 8px;
  border: 1px solid var(--hair);
  background: var(--surface);
  color: var(--ink);
  cursor: pointer;
  white-space: nowrap;
  transition: background 140ms ease, border-color 140ms ease, transform 140ms var(--spring);
}
.btn:hover:not(:disabled) { background: var(--fill); }
.btn:active:not(:disabled) { transform: scale(0.98); }
.btn:disabled { opacity: 0.55; cursor: default; }
.btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
}
.btn-primary:hover:not(:disabled) { filter: brightness(1.06); background: var(--accent); }
.btn-danger { color: var(--err); }
.btn-danger:hover:not(:disabled) { background: var(--err-soft); border-color: color-mix(in srgb, var(--err) 30%, var(--hair)); }
.btn-ghost { border-color: transparent; background: transparent; }
.btn-ghost:hover:not(:disabled) { background: var(--fill); }
.btn-sm { padding: 4px 9px; font-size: 12px; border-radius: 7px; }

.shell {
  max-width: 1180px;
  margin: 0 auto;
  padding: 20px 20px 64px;
}

.notice {
  margin: 0 0 16px;
  padding: 10px 13px;
  border-radius: 10px;
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  background: var(--ok-soft);
  color: var(--ok);
  border: 1px solid color-mix(in srgb, var(--ok) 25%, transparent);
  animation: fadeSlideDown 180ms var(--spring);
}
.notice.error {
  background: var(--err-soft);
  color: var(--err);
  border-color: color-mix(in srgb, var(--err) 25%, transparent);
}

/* Exact 2-column Axo Apps layout */
.apps-layout {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 28px;
  align-items: start;
}
.apps-sidebar {
  position: sticky;
  top: 66px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.search-wrap {
  position: relative;
}
.apps-search {
  width: 100%;
  padding: 7px 34px 7px 11px;
  font-size: 13px;
  border: 1px solid var(--hair);
  border-radius: 9px;
  background: var(--surface);
  color: var(--ink);
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
.apps-search:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
  outline: none;
}
.search-kbd {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
  font-size: 10.5px;
  padding: 1px 5px;
  border: 1px solid var(--hair);
  border-radius: 4px;
  color: var(--ink-3);
  background: var(--fill);
  pointer-events: none;
}
.sidebar-section {
  margin: 0 0 4px;
  padding: 0 10px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.055em;
  color: var(--ink-3);
}
.filter-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.filter-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border: 0;
  border-radius: 8px;
  color: var(--ink-2);
  background: transparent;
  font-size: 13.5px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: background 130ms ease, color 130ms ease;
}
.filter-chip small {
  color: var(--ink-3);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.filter-chip:hover {
  background: var(--fill);
  color: var(--ink);
}
.filter-chip.selected {
  background: var(--fill-strong);
  color: var(--ink);
  font-weight: 600;
}
.sidebar-divider {
  height: 1px;
  background: var(--hair);
  margin: 2px 6px;
}

/* Right main area + Axo card grid */
.main-col { min-width: 0; }
.main-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
  flex-wrap: wrap;
}
.main-head h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.02em;
}
.main-head-sub {
  font-size: 13px;
  color: var(--ink-3);
}

.apps-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(225px, 1fr));
  gap: 12px;
}
.app-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 15px 15px 14px;
  border: 1px solid var(--hair);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--ink);
  text-align: left;
  cursor: pointer;
  box-shadow: var(--shadow-sm);
  transition: transform 180ms var(--spring), background 150ms ease, border-color 150ms ease, box-shadow 180ms var(--spring);
}
.app-card:hover {
  background: color-mix(in srgb, var(--surface) 70%, var(--fill));
  border-color: color-mix(in srgb, var(--accent) 35%, var(--hair));
  transform: translateY(-2px);
  box-shadow: var(--shadow-md);
}
.app-card:active { transform: translateY(0) scale(0.99); }
.app-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.app-tile {
  width: 42px;
  height: 42px;
  border-radius: 11px;
  display: grid;
  place-items: center;
  color: #ffffff;
  flex-shrink: 0;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.02em;
}
.app-tile svg { width: 21px; height: 21px; }
.app-tile.lg { width: 52px; height: 52px; border-radius: 14px; }
.app-tile.lg svg { width: 26px; height: 26px; }
.app-tile.neutral {
  background: var(--fill);
  color: var(--ink-2);
  border: 1px dashed var(--hair);
}
.app-card-title {
  font-size: 14.5px;
  font-weight: 650;
  letter-spacing: -0.01em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.app-card-desc {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-2);
  line-height: 1.42;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  flex: 1 1 auto;
}
.app-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 2px;
}
.cat-tag {
  font-size: 11px;
  color: var(--ink-3);
  background: var(--fill);
  padding: 2px 7px;
  border-radius: 999px;
}
.app-card.add-card {
  border-style: dashed;
  background: transparent;
  box-shadow: none;
  justify-content: center;
  align-items: flex-start;
}
.app-card.add-card:hover {
  background: var(--surface);
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--fill);
  color: var(--ink-2);
  white-space: nowrap;
}
.pill.ok { background: var(--ok-soft); color: var(--ok); }
.pill.warn { background: var(--warn-soft); color: var(--warn); }
.pill.err { background: var(--err-soft); color: var(--err); }
.dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; }

/* Grouped lists (Axo style) */
.grouped {
  background: var(--surface);
  border: 1px solid var(--hair);
  border-radius: 12px;
  overflow: hidden;
  box-shadow: var(--shadow-sm);
}
.grouped-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 11px 14px;
  border-top: 1px solid var(--hair);
}
.grouped-row:first-child { border-top: 0; }
.row-main { flex: 1 1 auto; min-width: 0; }
.row-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 14px;
  font-weight: 600;
  flex-wrap: wrap;
}
.row-sub {
  font-size: 12px;
  color: var(--ink-3);
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.row-actions { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; flex-wrap: wrap; }

/* Slide-over App Detail Drawer */
.drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: rgba(12, 16, 14, 0.42);
  backdrop-filter: blur(3px);
  display: flex;
  justify-content: flex-end;
  animation: fadeIn 180ms ease;
}
.drawer {
  width: min(560px, 100vw);
  height: 100%;
  background: var(--paper);
  border-left: 1px solid var(--hair);
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  animation: slideInRight 240ms var(--spring);
}
.drawer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--hair);
  background: var(--surface);
}
.drawer-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 20px 20px 36px;
  display: flex;
  flex-direction: column;
  gap: 20px;
}
.detail-hero {
  display: flex;
  align-items: flex-start;
  gap: 14px;
}
.detail-hero h2 {
  margin: 0;
  font-size: 20px;
  letter-spacing: -0.02em;
}
.detail-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 5px;
}
.detail-desc {
  margin: 8px 0 0;
  font-size: 13.5px;
  color: var(--ink-2);
  line-height: 1.5;
}
.detail-url {
  margin-top: 8px;
  font-size: 12px;
  color: var(--ink-3);
  word-break: break-all;
}
.detail-section-title {
  margin: 0 0 8px;
  font-size: 11.5px;
  font-weight: 650;
  text-transform: uppercase;
  letter-spacing: 0.055em;
  color: var(--ink-3);
}
.instance-card {
  background: var(--surface);
  border: 1px solid var(--hair);
  border-radius: 12px;
  overflow: hidden;
  margin-bottom: 10px;
}
.instance-head {
  padding: 12px 14px;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.instance-tools-panel {
  border-top: 1px solid var(--hair);
  background: var(--paper);
  padding: 10px 14px;
}
.tool-item {
  padding: 7px 0;
  border-top: 1px solid var(--hair);
}
.tool-item:first-child { border-top: 0; padding-top: 2px; }
.tool-sig {
  font-size: 12px;
  color: var(--ink);
  font-weight: 600;
  word-break: break-word;
}
.tool-desc {
  font-size: 12px;
  color: var(--ink-2);
  margin-top: 2px;
  line-height: 1.4;
}

.connect-box {
  background: var(--surface);
  border: 1px solid var(--hair);
  border-radius: 12px;
  padding: 14px;
}
.connect-box-title {
  font-size: 13.5px;
  font-weight: 600;
  margin: 0 0 10px;
}

.table-wrap {
  background: var(--surface);
  border: 1px solid var(--hair);
  border-radius: 12px;
  overflow-x: auto;
  box-shadow: var(--shadow-sm);
}
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th {
  text-align: left;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ink-3);
  padding: 9px 12px;
  border-bottom: 1px solid var(--hair);
}
td {
  padding: 9px 12px;
  border-top: 1px solid var(--hair);
  vertical-align: middle;
}
tr:first-child td { border-top: 0; }

.empty {
  padding: 24px 16px;
  text-align: center;
  font-size: 13px;
  color: var(--ink-3);
}

.auth-wrap {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px 16px;
}
.auth-card {
  width: 100%;
  max-width: 396px;
  background: var(--surface);
  border: 1px solid var(--hair);
  border-radius: 16px;
  padding: 26px;
  box-shadow: var(--shadow-md);
}
.auth-card h1 { margin: 12px 0 4px; font-size: 21px; letter-spacing: -0.02em; }
.auth-card p { margin: 0 0 16px; font-size: 13.5px; color: var(--ink-2); line-height: 1.48; }

.field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 12px; }
.field label { font-size: 12px; font-weight: 600; color: var(--ink-2); }
.field input, .field select {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--hair);
  border-radius: 8px;
  background: var(--paper);
  font-size: 13.5px;
}
.field-hint { font-size: 11.5px; color: var(--ink-3); }

.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 50;
  background: rgba(12, 16, 14, 0.48);
  backdrop-filter: blur(3px);
  display: grid;
  place-items: center;
  padding: 16px;
  animation: fadeIn 150ms ease;
}
.modal {
  width: 100%;
  max-width: 450px;
  background: var(--surface);
  border: 1px solid var(--hair);
  border-radius: 14px;
  padding: 18px 20px;
  box-shadow: var(--shadow-lg);
  animation: scaleIn 180ms var(--spring);
}
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}
.modal-head h2 { margin: 0; font-size: 16px; }
.modal-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }

@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
@keyframes fadeSlideDown { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: translateY(0); } }
@keyframes slideInRight { from { opacity: 0.7; transform: translateX(28px); } to { opacity: 1; transform: translateX(0); } }
@keyframes scaleIn { from { opacity: 0; transform: scale(0.96); } to { opacity: 1; transform: scale(1); } }

@media (max-width: 780px) {
  .apps-layout {
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
  }
  .apps-sidebar {
    position: static;
    gap: 10px;
  }
  .filter-list {
    flex-direction: row;
    flex-wrap: nowrap;
    overflow-x: auto;
    gap: 6px;
    padding-bottom: 4px;
    -webkit-overflow-scrolling: touch;
  }
  .filter-chip {
    flex: 0 0 auto;
    padding: 6px 11px;
    border-radius: 999px;
    background: var(--surface);
    border: 1px solid var(--hair);
  }
  .filter-chip.selected {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-ink);
  }
  .filter-chip.selected small { color: var(--accent-ink); opacity: 0.85; }
  .sidebar-section, .sidebar-divider { display: none; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
  }
}
`;

const APPS_CLIENT_JS = `
(function() {
  const boot = JSON.parse(document.getElementById("mcpfs-boot").textContent || "{}");
  const root = document.getElementById("root");
  const CATEGORY_LABELS = Object.fromEntries(
    (boot.categories || []).map(function(c) { return [c.id, c.label]; }).concat([["custom", "Custom"]])
  );
  const PLUG_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>';

  function normalizeUrl(raw) {
    try {
      const u = new URL(String(raw || "").trim());
      const proto = u.protocol.toLowerCase();
      const host = u.hostname.toLowerCase();
      const isDef = (proto === "https:" && (!u.port || u.port === "443")) || (proto === "http:" && (!u.port || u.port === "80"));
      const hp = isDef ? host : host + ":" + u.port;
      const p = u.pathname.replace(/\\/+$/, "") || "/";
      return proto + "//" + hp + p + u.search;
    } catch {
      return String(raw || "").trim().replace(/\\/+$/, "").toLowerCase();
    }
  }

  function hostOf(rawUrl) {
    try { return new URL(rawUrl).host; } catch { return rawUrl; }
  }

  function suggestAlias(baseName, existingNames) {
    const taken = new Set(existingNames.map(function(n) { return String(n).toLowerCase(); }));
    const clean = String(baseName || "app").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "app";
    if (!taken.has(clean)) return clean;
    if (!taken.has(clean + "-work")) return clean + "-work";
    for (let i = 2; i < 100; i++) {
      if (!taken.has(clean + "-" + i)) return clean + "-" + i;
    }
    return clean + "-" + Date.now().toString(36).slice(-4);
  }

  const initialQuery = new URLSearchParams(window.location.search);
  const state = {
    authenticated: Boolean(boot.authenticated),
    username: boot.username || null,
    deviceId: boot.deviceId || null,
    mcpUrl: boot.mcpUrl || null,
    view: boot.initialTab === "devices" || boot.initialTab === "activity" ? boot.initialTab : "apps",
    category: "all",
    search: "",
    auditFilter: "",
    selectedAppKey: initialQuery.get("app") || null,
    notice: boot.initialConnected
      ? { kind: "ok", text: "Connected " + boot.initialConnected + " — tools synced and ready." }
      : boot.initialError
        ? { kind: "error", text: boot.initialError }
        : null,
    servers: [],
    sessions: [],
    audit: [],
    toolsByServer: {},
    expandedTools: {},
    loading: false,
    busy: false,
    copied: false,
    modal: null,
    detailAddOpen: false,
    detailForm: { alias: "", authMode: "oauth", bearer: "", cfId: "", cfSecret: "" },
    authStep: boot.initialClaimToken ? "claim" : "email",
    authEmail: "",
    authCode: "",
    claimToken: boot.initialClaimToken || "",
    claimUsername: boot.initialSuggestedUsername || "",
    devCodeHint: null,
    customForm: { name: "", url: "", authMode: "oauth", bearer: "", cfId: "", cfSecret: "", cfAccessPrompt: false },
    oauthClientForm: { server: "", clientId: "", clientSecret: "" },
  };

  if (boot.initialConnected || boot.initialError) {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete("connected");
    cleanUrl.searchParams.delete("error");
    history.replaceState(null, "", cleanUrl.pathname + cleanUrl.search);
  }

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function relTime(iso) {
    if (!iso) return "";
    const diff = Date.now() - Date.parse(iso);
    if (!Number.isFinite(diff)) return iso;
    const abs = Math.abs(diff);
    const future = diff < 0;
    const unit = abs < 60000 ? Math.round(abs / 1000) + "s"
      : abs < 3600000 ? Math.round(abs / 60000) + "m"
      : abs < 86400000 ? Math.round(abs / 3600000) + "h"
      : Math.round(abs / 86400000) + "d";
    return future ? "in " + unit : unit + " ago";
  }

  async function api(method, path, body) {
    const headers = { "X-Requested-With": "mcpfs-web" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text }; }
    if (!res.ok) {
      const err = new Error(data.error || ("HTTP " + res.status));
      err.status = res.status;
      err.code = data.code;
      err.data = data;
      throw err;
    }
    return data;
  }

  // Group curated catalog apps + custom connected servers by normalized upstream URL!
  function buildAppCards() {
    const catalog = boot.catalog || [];
    const catalogByNormUrl = new Map();
    const cards = catalog.map(function(entry) {
      const norm = entry.normalizedUrl || normalizeUrl(entry.url);
      catalogByNormUrl.set(norm, entry);
      const instances = state.servers.filter(function(srv) {
        return normalizeUrl(srv.url) === norm;
      });
      return {
        key: "app:" + entry.id,
        id: entry.id,
        defaultAlias: entry.name,
        title: entry.title,
        description: entry.description,
        category: entry.category,
        url: entry.url,
        host: entry.host,
        auth: entry.auth,
        color: entry.color,
        badge: entry.badge,
        iconSvg: entry.iconSvg,
        isCustom: false,
        instances: instances,
      };
    });

    // Group custom servers (whose URL isn't in the curated catalog) by normalized URL
    const customGroups = new Map();
    for (const srv of state.servers) {
      const norm = normalizeUrl(srv.url);
      if (catalogByNormUrl.has(norm)) continue;
      let group = customGroups.get(norm);
      if (!group) {
        group = {
          key: "custom:" + encodeURIComponent(norm),
          id: srv.name,
          defaultAlias: srv.name,
          title: srv.name,
          description: "Custom MCP server at " + hostOf(srv.url),
          category: "custom",
          url: srv.url,
          host: hostOf(srv.url),
          auth: "custom",
          color: "#156e61",
          badge: srv.name.slice(0, 2).toUpperCase(),
          iconSvg: PLUG_SVG,
          isCustom: true,
          instances: [],
        };
        customGroups.set(norm, group);
        cards.push(group);
      }
      group.instances.push(srv);
    }
    return cards;
  }

  async function loadAll() {
    if (!state.authenticated) return;
    state.loading = true;
    render();
    try {
      const [srvRes, sessRes, auditRes] = await Promise.all([
        api("GET", "/api/servers"),
        api("GET", "/api/sessions"),
        api("GET", "/api/audit?limit=80"),
      ]);
      state.servers = Array.isArray(srvRes.servers) ? srvRes.servers : [];
      state.sessions = Array.isArray(sessRes.sessions) ? sessRes.sessions : [];
      state.audit = Array.isArray(auditRes.calls) ? auditRes.calls : [];
    } catch (err) {
      if (err.status === 401) {
        state.authenticated = false;
      } else {
        state.notice = { kind: "error", text: err.message };
      }
    } finally {
      state.loading = false;
      render();
    }
  }

  async function loadToolsForServer(serverName) {
    state.toolsByServer[serverName] = { loading: true, tools: [] };
    render();
    try {
      const res = await api("GET", "/api/servers/" + encodeURIComponent(serverName) + "/tools");
      state.toolsByServer[serverName] = {
        loading: false,
        tools: Array.isArray(res.tools) ? res.tools : [],
      };
    } catch (err) {
      state.toolsByServer[serverName] = { loading: false, error: err.message, tools: [] };
    }
    render();
  }

  function syncUrlQuery() {
    const u = new URL(window.location.href);
    if (state.view === "apps") u.searchParams.delete("tab");
    else u.searchParams.set("tab", state.view);
    if (state.selectedAppKey && state.view === "apps") u.searchParams.set("app", state.selectedAppKey);
    else u.searchParams.delete("app");
    history.replaceState(null, "", u.pathname + u.search);
  }

  function openAppDetail(cardKey) {
    const cards = buildAppCards();
    const card = cards.find(function(c) { return c.key === cardKey; });
    if (!card) return;
    state.selectedAppKey = cardKey;
    state.detailAddOpen = card.instances.length === 0;
    state.detailForm = {
      alias: suggestAlias(card.defaultAlias, state.servers.map(function(s) { return s.name; })),
      authMode: "oauth",
      bearer: "",
      cfId: "",
      cfSecret: "",
    };
    syncUrlQuery();
    render();
  }

  function closeAppDetail() {
    state.selectedAppKey = null;
    state.detailAddOpen = false;
    syncUrlQuery();
    render();
  }

  async function connectServer(name, url, headers) {
    state.busy = true;
    state.notice = null;
    render();
    try {
      const res = await api("POST", "/api/servers/" + encodeURIComponent(name), {
        url,
        ...(headers && Object.keys(headers).length ? { headers } : {}),
        sync: true,
        returnTo: "/apps",
      });
      if (res.status === "pending_auth" && res.signInUrl) {
        window.location.assign(res.signInUrl);
        return;
      }
      if (res.status === "needs_client") {
        state.modal = "oauth-client";
        state.oauthClientForm = { server: name, clientId: "", clientSecret: "" };
        state.notice = { kind: "ok", text: name + " needs an OAuth client ID to complete sign-in." };
        return;
      }
      state.modal = null;
      state.detailAddOpen = false;
      state.notice = { kind: "ok", text: "Connected " + name + "." };
      delete state.toolsByServer[name];
      await loadAll();
    } catch (err) {
      if (err.code === "cloudflare_access_required") {
        state.modal = "custom";
        state.customForm = {
          name: name,
          url: url,
          authMode: "cf-access",
          bearer: "",
          cfId: "",
          cfSecret: "",
          cfAccessPrompt: true,
        };
        state.notice = { kind: "error", text: "Protected by Cloudflare Access — enter a Service Token to connect." };
      } else {
        state.notice = { kind: "error", text: err.message };
      }
    } finally {
      state.busy = false;
      render();
    }
  }

  async function disconnectServer(name) {
    if (!window.confirm('Disconnect "' + name + '" and delete its saved credentials?')) return;
    state.busy = true;
    render();
    try {
      await api("DELETE", "/api/servers/" + encodeURIComponent(name));
      delete state.toolsByServer[name];
      delete state.expandedTools[name];
      state.notice = { kind: "ok", text: "Disconnected " + name + "." };
      await loadAll();
      // If custom card has 0 remaining instances, close drawer cleanly
      const cards = buildAppCards();
      if (state.selectedAppKey && !cards.some(function(c) { return c.key === state.selectedAppKey; })) {
        closeAppDetail();
      }
    } catch (err) {
      state.notice = { kind: "error", text: err.message };
    } finally {
      state.busy = false;
      render();
    }
  }

  async function signInExisting(name) {
    state.busy = true;
    render();
    try {
      const res = await api("POST", "/api/servers/" + encodeURIComponent(name) + "/sign-in", { returnTo: "/apps" });
      if (res.signInUrl) {
        window.location.assign(res.signInUrl);
        return;
      }
      if (res.status === "needs_client") {
        state.modal = "oauth-client";
        state.oauthClientForm = { server: name, clientId: "", clientSecret: "" };
      }
    } catch (err) {
      state.notice = { kind: "error", text: err.message };
    } finally {
      state.busy = false;
      render();
    }
  }

  async function syncAll() {
    state.busy = true;
    state.notice = null;
    render();
    try {
      const res = await api("POST", "/api/sync");
      const count = res.summary ? res.summary.tools : 0;
      state.toolsByServer = {};
      state.notice = { kind: "ok", text: "Synced — " + count + " tool" + (count === 1 ? "" : "s") + " available." };
      await loadAll();
    } catch (err) {
      state.notice = { kind: "error", text: err.message };
    } finally {
      state.busy = false;
      render();
    }
  }

  async function revokeDevice(deviceId, deviceName) {
    if (!window.confirm('Revoke session "' + deviceName + '"? That device will lose access immediately.')) return;
    state.busy = true;
    render();
    try {
      await api("DELETE", "/api/sessions/" + encodeURIComponent(deviceId));
      if (deviceId === state.deviceId) {
        window.location.reload();
        return;
      }
      state.notice = { kind: "ok", text: "Revoked " + deviceName + "." };
      await loadAll();
    } catch (err) {
      state.notice = { kind: "error", text: err.message };
    } finally {
      state.busy = false;
      render();
    }
  }

  async function signOut() {
    state.busy = true;
    render();
    try {
      await api("POST", "/api/auth/logout");
    } finally {
      state.authenticated = false;
      state.busy = false;
      window.location.assign("/apps");
    }
  }

  async function copyMcpUrl() {
    if (!state.mcpUrl) return;
    try {
      await navigator.clipboard.writeText(state.mcpUrl);
      state.copied = true;
      render();
      setTimeout(function() { state.copied = false; render(); }, 1800);
    } catch {
      state.notice = { kind: "ok", text: "MCP URL: " + state.mcpUrl };
      render();
    }
  }

  function renderAuthView() {
    const noticeHtml = state.notice
      ? '<div class="notice' + (state.notice.kind === "error" ? " error" : "") + '">' + esc(state.notice.text) + "</div>"
      : "";
    let body = "";
    if (state.authStep === "email") {
      body = '<h1>Sign in to mcpfs</h1>'
        + '<p>Connect your MCP apps once and use them from Claude, Grokbot, Managed Agents, or your terminal.</p>'
        + noticeHtml
        + '<form id="email-form">'
        + '<div class="field"><label for="auth-email">Email address</label>'
        + '<input id="auth-email" type="email" required autocomplete="email" placeholder="you@example.com" value="' + esc(state.authEmail) + '" /></div>'
        + '<button class="btn btn-primary" style="width:100%" type="submit"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "Sending link…" : "Continue with email") + '</button>'
        + '</form>';
    } else if (state.authStep === "code") {
      body = '<h1>Check your email</h1>'
        + '<p>We sent a sign-in link and 6-digit code to <strong>' + esc(state.authEmail) + '</strong>.</p>'
        + (state.devCodeHint ? '<div class="notice">Local dev code: <code>' + esc(state.devCodeHint) + '</code></div>' : "")
        + noticeHtml
        + '<form id="code-form">'
        + '<div class="field"><label for="auth-code">6-digit code</label>'
        + '<input id="auth-code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required placeholder="123456" value="' + esc(state.authCode) + '" /></div>'
        + '<div class="actions" style="width:100%;justify-content:space-between">'
        + '<button class="btn" type="button" data-action="back-email">Back</button>'
        + '<button class="btn btn-primary" type="submit"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "Verifying…" : "Verify &amp; sign in") + '</button>'
        + '</div></form>';
    } else {
      body = '<h1>Pick your username</h1>'
        + '<p>Your personal MCP endpoint will live at <code>&lt;username&gt;.mcpfs.xyz/mcp</code>.</p>'
        + noticeHtml
        + '<form id="claim-form">'
        + '<div class="field"><label for="claim-user">Username</label>'
        + '<input id="claim-user" type="text" required minlength="2" maxlength="32" value="' + esc(state.claimUsername) + '" placeholder="alice" /></div>'
        + '<button class="btn btn-primary" style="width:100%" type="submit"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "Creating…" : "Create account") + '</button>'
        + '</form>';
    }
    return '<div class="auth-wrap"><div class="auth-card"><div class="brand"><span class="brand-mark">m</span><span>mcpfs</span></div>' + body + '</div></div>';
  }

  function renderSidebar(cards) {
    const connectedCards = cards.filter(function(c) { return c.instances.length > 0; });
    const countCat = function(id) {
      if (id === "all") return cards.length;
      if (id === "connected") return connectedCards.length;
      return cards.filter(function(c) { return c.category === id; }).length;
    };
    const catEntries = [
      { id: "all", label: "All" },
      { id: "connected", label: "Connected" },
    ].concat(boot.categories || []).concat([{ id: "custom", label: "Custom" }]);

    const chips = catEntries.map(function(cat) {
      const sel = state.view === "apps" && state.category === cat.id;
      return '<button class="filter-chip' + (sel ? " selected" : "") + '" role="radio" aria-checked="' + sel + '" data-cat="' + esc(cat.id) + '">'
        + '<span>' + esc(cat.label) + '</span><small>' + countCat(cat.id) + '</small></button>';
    }).join("");

    return '<aside class="apps-sidebar" aria-label="Filters &amp; Navigation">'
      + '<div class="search-wrap"><input id="apps-search" class="apps-search" type="search" placeholder="Search apps…" value="' + esc(state.search) + '" aria-label="Search apps" />'
      + '<span class="search-kbd" aria-hidden="true">/</span></div>'
      + '<div><h2 class="sidebar-section">Apps</h2><div class="filter-list" role="radiogroup" aria-label="Categories">' + chips + '</div></div>'
      + '<div class="sidebar-divider"></div>'
      + '<div><h2 class="sidebar-section">Account</h2><div class="filter-list">'
      + '<button class="filter-chip' + (state.view === "devices" ? " selected" : "") + '" data-view="devices"><span>Devices</span><small>' + state.sessions.length + '</small></button>'
      + '<button class="filter-chip' + (state.view === "activity" ? " selected" : "") + '" data-view="activity"><span>Activity</span><small>' + state.audit.length + '</small></button>'
      + '</div></div>'
      + '</aside>';
  }

  function renderAppsGrid(cards) {
    const q = state.search.trim().toLowerCase();
    const shown = cards.filter(function(c) {
      if (state.category === "connected" && c.instances.length === 0) return false;
      if (state.category !== "all" && state.category !== "connected" && c.category !== state.category) return false;
      if (!q) return true;
      const aliases = c.instances.map(function(i) { return i.name; }).join(" ");
      return (c.title + " " + c.description + " " + c.host + " " + aliases).toLowerCase().includes(q);
    });

    const heading = state.category === "all" ? "All apps"
      : state.category === "connected" ? "Connected apps"
      : (CATEGORY_LABELS[state.category] || "Apps");

    const cardHtml = shown.map(function(card) {
      const n = card.instances.length;
      const readyCount = card.instances.filter(function(i) { return (i.status || "ready") === "ready"; }).length;
      let statusBadge = '<span class="pill">Connect</span>';
      if (n > 0) {
        if (readyCount === n) {
          statusBadge = '<span class="pill ok"><span class="dot"></span>' + (n === 1 ? "Connected" : n + " accounts") + '</span>';
        } else {
          statusBadge = '<span class="pill warn"><span class="dot"></span>' + (n === 1 ? "Needs sign-in" : readyCount + "/" + n + " ready") + '</span>';
        }
      }
      return '<button type="button" class="app-card" data-open-app="' + esc(card.key) + '">'
        + '<div class="app-card-top">'
        + '<span class="app-tile" style="background:' + esc(card.color) + '">' + card.iconSvg + '</span>'
        + statusBadge
        + '</div>'
        + '<div class="app-card-title">' + esc(card.title) + '</div>'
        + '<p class="app-card-desc">' + esc(card.description) + '</p>'
        + '<div class="app-card-foot">'
        + '<span class="cat-tag">' + esc(CATEGORY_LABELS[card.category] || card.category) + '</span>'
        + '<span class="mono" style="font-size:11px;color:var(--ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(card.host) + '</span>'
        + '</div></button>';
    }).join("");

    const showAddCard = !q && (state.category === "all" || state.category === "custom");
    const addCardHtml = showAddCard
      ? '<button type="button" class="app-card add-card" data-action="open-custom">'
        + '<span class="app-tile neutral">' + PLUG_SVG + '</span>'
        + '<div class="app-card-title">+ Add custom MCP</div>'
        + '<p class="app-card-desc">Connect any remote MCP URL with OAuth, Bearer token, or Cloudflare Access.</p>'
        + '</button>'
      : "";

    const body = shown.length === 0 && !showAddCard
      ? '<div class="grouped"><div class="empty">' + (q ? 'No apps matching "' + esc(state.search) + '".' : "No apps connected in this view yet.") + '</div></div>'
      : '<div class="apps-grid">' + cardHtml + addCardHtml + '</div>';

    return '<div class="main-head"><h1>' + esc(heading) + '</h1><span class="main-head-sub">'
      + state.servers.length + ' connected instance' + (state.servers.length === 1 ? "" : "s") + '</span></div>' + body;
  }

  function renderDevicesView() {
    const rows = state.sessions.length === 0
      ? '<div class="empty">No active sessions.</div>'
      : state.sessions.map(function(s) {
          const isCur = s.deviceId === state.deviceId;
          const scopeText = Array.isArray(s.allowedServers) ? "Scoped: " + s.allowedServers.join(", ") : "Full account";
          return '<div class="grouped-row">'
            + '<div class="row-main">'
            + '<div class="row-title"><span>' + esc(s.deviceName) + '</span>'
            + '<span class="pill">' + (s.kind === "web" ? "Web" : "Device") + '</span>'
            + (isCur ? '<span class="pill ok">Current</span>' : '')
            + '</div>'
            + '<div class="row-sub">' + esc(scopeText) + ' · Signed in ' + esc(relTime(s.createdAt)) + ' · Expires ' + esc(relTime(s.expiresAt)) + '</div>'
            + '</div>'
            + '<div class="row-actions"><button class="btn btn-danger btn-sm" data-action="revoke-device" data-id="' + esc(s.deviceId) + '" data-name="' + esc(s.deviceName) + '"' + (state.busy ? " disabled" : "") + '>Revoke</button></div>'
            + '</div>';
        }).join("");
    return '<div class="main-head"><h1>Devices &amp; sessions</h1><span class="main-head-sub">' + state.sessions.length + ' active</span></div>'
      + '<div class="grouped">' + rows + '</div>';
  }

  function renderActivityView() {
    const f = state.auditFilter.trim().toLowerCase();
    const filtered = state.audit.filter(function(c) {
      if (!f) return true;
      return (c.server + " " + c.tool + " " + c.deviceId).toLowerCase().includes(f);
    });
    const deviceNames = new Map(state.sessions.map(function(s) { return [s.deviceId, s.deviceName]; }));
    const rows = filtered.length === 0
      ? '<tr><td colspan="6" class="empty">No recent tool activity recorded.</td></tr>'
      : filtered.map(function(c) {
          const dev = deviceNames.get(c.deviceId) || c.deviceId.slice(0, 8);
          return '<tr>'
            + '<td class="mono" style="white-space:nowrap">' + esc(relTime(c.at)) + '</td>'
            + '<td>' + esc(dev) + '</td>'
            + '<td class="mono">' + esc(c.server) + '</td>'
            + '<td class="mono">' + esc(c.tool) + '</td>'
            + '<td class="mono">' + esc(c.durationMs) + 'ms</td>'
            + '<td><span class="pill ' + (c.isError ? "err" : "ok") + '">' + (c.isError ? "Error" : "OK") + '</span></td>'
            + '</tr>';
        }).join("");
    return '<div class="main-head"><h1>Activity</h1>'
      + '<div class="actions"><input id="audit-search" class="apps-search" style="width:200px;padding-right:10px" type="search" placeholder="Filter activity…" value="' + esc(state.auditFilter) + '" />'
      + '<button class="btn btn-sm" data-action="refresh-all"' + (state.loading ? " disabled" : "") + '>Refresh</button></div></div>'
      + '<div class="table-wrap"><table><thead><tr><th>Time</th><th>Device</th><th>Server</th><th>Tool</th><th>Duration</th><th>Status</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function renderAppDetailDrawer(cards) {
    if (!state.selectedAppKey) return "";
    const card = cards.find(function(c) { return c.key === state.selectedAppKey; });
    if (!card) return "";

    const instancesHtml = card.instances.length === 0
      ? '<div class="grouped"><div class="empty">Not connected yet. Pick a connection name below to connect.</div></div>'
      : card.instances.map(function(srv) {
          const st = srv.status || "ready";
          const pillCls = st === "ready" ? "ok" : st === "error" ? "err" : "warn";
          const pillLabel = st === "ready" ? "Connected" : st === "needs_sign_in" ? "Sign in required" : st === "needs_client" ? "Needs client ID" : "Error";
          const toolsCount = typeof srv.toolsCount === "number" ? srv.toolsCount : 0;
          const isExpanded = Boolean(state.expandedTools[srv.name]);
          const toolEntry = state.toolsByServer[srv.name];
          let toolsBody = "";
          if (isExpanded) {
            if (!toolEntry || toolEntry.loading) {
              toolsBody = '<div class="instance-tools-panel"><span style="font-size:12px;color:var(--ink-3)">Loading tools…</span></div>';
            } else if (toolEntry.error) {
              toolsBody = '<div class="instance-tools-panel"><span style="font-size:12px;color:var(--err)">' + esc(toolEntry.error) + '</span></div>';
            } else if (toolEntry.tools.length === 0) {
              toolsBody = '<div class="instance-tools-panel"><span style="font-size:12px;color:var(--ink-3)">No tools synced yet — click Sync to discover tools.</span></div>';
            } else {
              toolsBody = '<div class="instance-tools-panel">' + toolEntry.tools.map(function(t) {
                return '<div class="tool-item"><div class="tool-sig mono">' + esc(t.signature || t.name) + '</div>'
                  + (t.description ? '<div class="tool-desc">' + esc(t.description) + '</div>' : '')
                  + '</div>';
              }).join("") + '</div>';
            }
          }
          return '<div class="instance-card">'
            + '<div class="instance-head">'
            + '<div class="row-main">'
            + '<div class="row-title"><span class="mono">' + esc(srv.name) + '</span>'
            + '<span class="pill ' + pillCls + '"><span class="dot"></span>' + pillLabel + '</span>'
            + '</div>'
            + '<div class="row-sub mono">/Volumes/mcpfs/servers/' + esc(srv.name) + '/' + (srv.lastError ? ' · ' + esc(srv.lastError) : '') + '</div>'
            + '</div>'
            + '<div class="row-actions">'
            + '<button type="button" class="btn btn-sm" data-action="toggle-tools" data-name="' + esc(srv.name) + '">' + (isExpanded ? "Hide tools" : "Tools (" + toolsCount + ")") + '</button>'
            + (st === "needs_sign_in" || st === "needs_client"
                ? '<button type="button" class="btn btn-primary btn-sm" data-action="signin-srv" data-name="' + esc(srv.name) + '">Sign in</button>'
                : '<button type="button" class="btn btn-sm" data-action="sync-all"' + (state.busy ? " disabled" : "") + '>Sync</button>')
            + '<button type="button" class="btn btn-danger btn-sm" data-action="disconnect-srv" data-name="' + esc(srv.name) + '"' + (state.busy ? " disabled" : "") + '>Disconnect</button>'
            + '</div></div>'
            + toolsBody
            + '</div>';
        }).join("");

    const df = state.detailForm;
    const addButtonLabel = card.instances.length === 0 ? "+ Connect " + card.title : "+ Add another account / profile";
    const connectFormHtml = state.detailAddOpen
      ? '<div class="connect-box">'
        + '<p class="connect-box-title">' + (card.instances.length === 0 ? "Connect " + esc(card.title) : "Add another " + esc(card.title) + " profile") + '</p>'
        + '<form id="detail-connect-form" data-url="' + esc(card.url) + '">'
        + '<div class="field"><label for="dc-alias">Connection name / alias</label>'
        + '<input id="dc-alias" required placeholder="' + esc(card.defaultAlias) + '" value="' + esc(df.alias) + '" />'
        + '<span class="field-hint">Agents import this profile from <code class="mono">/Volumes/mcpfs/servers/' + esc(df.alias || card.defaultAlias) + '/</code>.</span></div>'
        + '<div class="field"><label for="dc-auth">Authentication</label><select id="dc-auth">'
        + '<option value="oauth"' + (df.authMode === "oauth" ? " selected" : "") + '>' + (card.auth === "instant" ? "Instant (no sign-in required)" : "Automatic / OAuth") + '</option>'
        + '<option value="bearer"' + (df.authMode === "bearer" ? " selected" : "") + '>Bearer token</option>'
        + '<option value="cf-access"' + (df.authMode === "cf-access" ? " selected" : "") + '>Cloudflare Access Service Token</option>'
        + '</select></div>'
        + (df.authMode === "bearer"
            ? '<div class="field"><label for="dc-bearer">Bearer token</label><input id="dc-bearer" type="password" required value="' + esc(df.bearer) + '" placeholder="Encrypted at rest" /></div>'
            : '')
        + (df.authMode === "cf-access"
            ? '<div class="field"><label for="dc-cf-id">CF-Access-Client-Id</label><input id="dc-cf-id" required value="' + esc(df.cfId) + '" /></div>'
              + '<div class="field"><label for="dc-cf-sec">CF-Access-Client-Secret</label><input id="dc-cf-sec" type="password" required value="' + esc(df.cfSecret) + '" /></div>'
            : '')
        + '<div class="actions" style="justify-content:flex-end;width:100%">'
        + (card.instances.length > 0 ? '<button type="button" class="btn btn-sm" data-action="cancel-detail-add">Cancel</button>' : '')
        + '<button type="submit" class="btn btn-primary btn-sm"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "Connecting…" : "Connect") + '</button>'
        + '</div></form></div>'
      : '<button type="button" class="btn btn-primary" data-action="open-detail-add">' + esc(addButtonLabel) + '</button>';

    const instNames = new Set(card.instances.map(function(i) { return i.name; }));
    const appCalls = state.audit.filter(function(c) { return instNames.has(c.server); }).slice(0, 8);
    const appActivityHtml = appCalls.length === 0
      ? '<div class="grouped"><div class="empty">No recent calls for this app.</div></div>'
      : '<div class="grouped">' + appCalls.map(function(c) {
          return '<div class="grouped-row"><div class="row-main"><div class="row-title mono">' + esc(c.server + "." + c.tool) + '</div>'
            + '<div class="row-sub">' + esc(relTime(c.at)) + ' · ' + esc(c.durationMs) + 'ms</div></div>'
            + '<span class="pill ' + (c.isError ? "err" : "ok") + '">' + (c.isError ? "Error" : "OK") + '</span></div>';
        }).join("") + '</div>';

    return '<div class="drawer-backdrop" data-action="close-detail">'
      + '<div class="drawer" role="dialog" aria-modal="true" aria-label="' + esc(card.title) + '" onclick="event.stopPropagation()">'
      + '<div class="drawer-bar">'
      + '<button type="button" class="btn btn-ghost btn-sm" data-action="close-detail">← Back</button>'
      + '<span class="mono" style="font-size:12px;color:var(--ink-3)">Esc</span>'
      + '</div>'
      + '<div class="drawer-body">'
      + '<div class="detail-hero">'
      + '<span class="app-tile lg" style="background:' + esc(card.color) + '">' + card.iconSvg + '</span>'
      + '<div style="min-width:0;flex:1">'
      + '<h2>' + esc(card.title) + '</h2>'
      + '<div class="detail-meta">'
      + '<span class="cat-tag">' + esc(CATEGORY_LABELS[card.category] || card.category) + '</span>'
      + '<span class="pill">' + (card.auth === "instant" ? "Instant" : card.auth === "oauth" ? "OAuth 2.1" : "Custom MCP") + '</span>'
      + '</div>'
      + '<p class="detail-desc">' + esc(card.description) + '</p>'
      + '<div class="detail-url mono">' + esc(card.url) + '</div>'
      + '</div></div>'
      + '<div><h3 class="detail-section-title">Connected profiles (' + card.instances.length + ')</h3>' + instancesHtml + connectFormHtml + '</div>'
      + '<div><h3 class="detail-section-title">Recent activity</h3>' + appActivityHtml + '</div>'
      + '</div></div></div>';
  }

  function renderModal() {
    if (state.modal === "custom") {
      const f = state.customForm;
      return '<div class="modal-backdrop" data-action="close-modal"><div class="modal" role="dialog" aria-modal="true" onclick="event.stopPropagation()">'
        + '<div class="modal-head"><h2>Add custom MCP</h2><button type="button" class="btn btn-sm" data-action="close-modal">Esc</button></div>'
        + (f.cfAccessPrompt ? '<div class="notice error">This MCP server is protected by Cloudflare Access. Add a Service Token below.</div>' : '')
        + '<form id="custom-form">'
        + '<div class="field"><label for="cf-name">Connection name</label><input id="cf-name" required placeholder="my-server" value="' + esc(f.name) + '" /></div>'
        + '<div class="field"><label for="cf-url">Server URL</label><input id="cf-url" type="url" required placeholder="https://mcp.example.com/mcp" value="' + esc(f.url) + '" /></div>'
        + '<div class="field"><label for="cf-auth">Authentication</label><select id="cf-auth">'
        + '<option value="oauth"' + (f.authMode === "oauth" ? " selected" : "") + '>None / OAuth (automatic)</option>'
        + '<option value="bearer"' + (f.authMode === "bearer" ? " selected" : "") + '>Bearer token</option>'
        + '<option value="cf-access"' + (f.authMode === "cf-access" ? " selected" : "") + '>Cloudflare Access Service Token</option>'
        + '</select></div>'
        + (f.authMode === "bearer"
            ? '<div class="field"><label for="cf-bearer">Bearer token</label><input id="cf-bearer" type="password" required value="' + esc(f.bearer) + '" placeholder="Paste token (encrypted at rest)" /></div>'
            : '')
        + (f.authMode === "cf-access"
            ? '<div class="field"><label for="cf-id">CF-Access-Client-Id</label><input id="cf-id" required value="' + esc(f.cfId) + '" placeholder="xxxxxxxx.access" /></div>'
              + '<div class="field"><label for="cf-sec">CF-Access-Client-Secret</label><input id="cf-sec" type="password" required value="' + esc(f.cfSecret) + '" placeholder="Service token secret" /></div>'
            : '')
        + '<div class="modal-foot"><button class="btn" type="button" data-action="close-modal">Cancel</button>'
        + '<button class="btn btn-primary" type="submit"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "Connecting…" : "Connect") + '</button></div>'
        + '</form></div></div>';
    }
    if (state.modal === "oauth-client") {
      const f = state.oauthClientForm;
      return '<div class="modal-backdrop" data-action="close-modal"><div class="modal" role="dialog" aria-modal="true" onclick="event.stopPropagation()">'
        + '<div class="modal-head"><h2>OAuth client for ' + esc(f.server) + '</h2><button type="button" class="btn btn-sm" data-action="close-modal">Esc</button></div>'
        + '<form id="oauth-client-form">'
        + '<div class="field"><label for="oc-id">Client ID</label><input id="oc-id" required value="' + esc(f.clientId) + '" /></div>'
        + '<div class="field"><label for="oc-sec">Client Secret (optional)</label><input id="oc-sec" type="password" value="' + esc(f.clientSecret) + '" /></div>'
        + '<div class="modal-foot"><button class="btn" type="button" data-action="close-modal">Cancel</button>'
        + '<button class="btn btn-primary" type="submit"' + (state.busy ? " disabled" : "") + '>Continue to sign-in</button></div>'
        + '</form></div></div>';
    }
    return "";
  }

  function render() {
    if (!state.authenticated) {
      root.innerHTML = renderAuthView();
      bindEvents();
      return;
    }
    const cards = buildAppCards();
    const noticeHtml = state.notice
      ? '<div class="notice' + (state.notice.kind === "error" ? " error" : "") + '"><span>' + esc(state.notice.text) + '</span><button type="button" class="btn btn-sm" data-action="clear-notice">Dismiss</button></div>'
      : "";
    const rightContent = state.view === "devices"
      ? renderDevicesView()
      : state.view === "activity"
        ? renderActivityView()
        : renderAppsGrid(cards);

    root.innerHTML = '<header class="topbar"><div class="topbar-inner">'
      + '<a class="brand" href="/apps"><span class="brand-mark">m</span><span>mcpfs</span></a>'
      + '<span class="user-pill">@' + esc(state.username) + '</span>'
      + (state.mcpUrl
          ? '<div class="mcp-copy-wrap" title="Paste into Claude, Grokbot, or Managed Agents">'
            + '<span class="mcp-copy-url mono">' + esc(state.mcpUrl) + '</span>'
            + '<span class="mcp-copy-hint">Paste into Claude, Grokbot, or Managed Agents</span>'
            + '<button type="button" class="btn btn-sm" data-action="copy-mcp">' + (state.copied ? "Copied" : "Copy") + '</button></div>'
          : '')
      + '<div class="spacer"></div>'
      + '<div class="actions">'
      + '<button type="button" class="btn btn-sm" data-action="sync-all"' + (state.busy ? " disabled" : "") + '>Sync all</button>'
      + '<button type="button" class="btn btn-primary btn-sm" data-action="open-custom">+ Add custom MCP</button>'
      + '<button type="button" class="btn btn-sm" data-action="sign-out">Sign out</button>'
      + '</div></div></header>'
      + '<div class="shell">' + noticeHtml
      + '<div class="apps-layout">' + renderSidebar(cards) + '<main class="main-col">' + rightContent + '</main></div>'
      + '</div>'
      + renderAppDetailDrawer(cards)
      + renderModal();
    bindEvents();
  }

  function bindEvents() {
    root.querySelectorAll("[data-cat]").forEach(function(el) {
      el.addEventListener("click", function() {
        state.view = "apps";
        state.category = el.getAttribute("data-cat");
        syncUrlQuery();
        render();
      });
    });
    root.querySelectorAll("[data-view]").forEach(function(el) {
      el.addEventListener("click", function() {
        state.view = el.getAttribute("data-view");
        state.selectedAppKey = null;
        syncUrlQuery();
        render();
      });
    });
    root.querySelectorAll("[data-open-app]").forEach(function(el) {
      el.addEventListener("click", function() {
        openAppDetail(el.getAttribute("data-open-app"));
      });
    });
    root.querySelectorAll("[data-action]").forEach(function(el) {
      el.addEventListener("click", function(ev) {
        const act = el.getAttribute("data-action");
        if (act === "copy-mcp") copyMcpUrl();
        else if (act === "sync-all") syncAll();
        else if (act === "refresh-all") loadAll();
        else if (act === "sign-out") signOut();
        else if (act === "clear-notice") { state.notice = null; render(); }
        else if (act === "close-detail") {
          if (ev.target === el || el.tagName === "BUTTON") closeAppDetail();
        }
        else if (act === "open-detail-add") {
          const cards = buildAppCards();
          const card = cards.find(function(c) { return c.key === state.selectedAppKey; });
          state.detailAddOpen = true;
          state.detailForm = {
            alias: suggestAlias(card ? card.defaultAlias : "app", state.servers.map(function(s) { return s.name; })),
            authMode: "oauth",
            bearer: "",
            cfId: "",
            cfSecret: "",
          };
          render();
          const inp = document.getElementById("dc-alias");
          if (inp) inp.focus();
        }
        else if (act === "cancel-detail-add") { state.detailAddOpen = false; render(); }
        else if (act === "toggle-tools") {
          const name = el.getAttribute("data-name");
          state.expandedTools[name] = !state.expandedTools[name];
          if (state.expandedTools[name] && !state.toolsByServer[name]) {
            loadToolsForServer(name);
          } else {
            render();
          }
        }
        else if (act === "open-custom") {
          state.customForm = { name: "", url: "", authMode: "oauth", bearer: "", cfId: "", cfSecret: "", cfAccessPrompt: false };
          state.modal = "custom";
          render();
          const inp = document.getElementById("cf-name");
          if (inp) inp.focus();
        }
        else if (act === "close-modal") {
          if (ev.target === el || el.tagName === "BUTTON") { state.modal = null; render(); }
        }
        else if (act === "disconnect-srv") disconnectServer(el.getAttribute("data-name"));
        else if (act === "signin-srv") signInExisting(el.getAttribute("data-name"));
        else if (act === "revoke-device") revokeDevice(el.getAttribute("data-id"), el.getAttribute("data-name"));
        else if (act === "back-email") { state.authStep = "email"; state.notice = null; render(); }
      });
    });

    const appsSearch = document.getElementById("apps-search");
    if (appsSearch) {
      appsSearch.addEventListener("input", function() {
        state.view = "apps";
        state.search = appsSearch.value;
        const pos = appsSearch.selectionStart;
        render();
        const next = document.getElementById("apps-search");
        if (next) { next.focus(); if (pos != null) next.setSelectionRange(pos, pos); }
      });
    }
    const audSearch = document.getElementById("audit-search");
    if (audSearch) {
      audSearch.addEventListener("input", function() {
        state.auditFilter = audSearch.value;
        const pos = audSearch.selectionStart;
        render();
        const next = document.getElementById("audit-search");
        if (next) { next.focus(); if (pos != null) next.setSelectionRange(pos, pos); }
      });
    }

    const dcAuth = document.getElementById("dc-auth");
    if (dcAuth) {
      dcAuth.addEventListener("change", function() {
        state.detailForm.alias = (document.getElementById("dc-alias") || {}).value || "";
        state.detailForm.authMode = dcAuth.value;
        render();
      });
    }
    const detailForm = document.getElementById("detail-connect-form");
    if (detailForm) {
      detailForm.addEventListener("submit", function(ev) {
        ev.preventDefault();
        const alias = document.getElementById("dc-alias").value.trim();
        const url = detailForm.getAttribute("data-url");
        const mode = document.getElementById("dc-auth").value;
        let headers;
        if (mode === "bearer") {
          headers = { Authorization: "Bearer " + document.getElementById("dc-bearer").value.trim() };
        } else if (mode === "cf-access") {
          headers = {
            "CF-Access-Client-Id": document.getElementById("dc-cf-id").value.trim(),
            "CF-Access-Client-Secret": document.getElementById("dc-cf-sec").value.trim(),
          };
        }
        connectServer(alias, url, headers);
      });
    }

    const cfAuth = document.getElementById("cf-auth");
    if (cfAuth) {
      cfAuth.addEventListener("change", function() {
        state.customForm.name = (document.getElementById("cf-name") || {}).value || "";
        state.customForm.url = (document.getElementById("cf-url") || {}).value || "";
        state.customForm.authMode = cfAuth.value;
        render();
      });
    }
    const customForm = document.getElementById("custom-form");
    if (customForm) {
      customForm.addEventListener("submit", function(ev) {
        ev.preventDefault();
        const name = document.getElementById("cf-name").value.trim();
        const url = document.getElementById("cf-url").value.trim();
        const mode = document.getElementById("cf-auth").value;
        let headers;
        if (mode === "bearer") {
          headers = { Authorization: "Bearer " + document.getElementById("cf-bearer").value.trim() };
        } else if (mode === "cf-access") {
          headers = {
            "CF-Access-Client-Id": document.getElementById("cf-id").value.trim(),
            "CF-Access-Client-Secret": document.getElementById("cf-sec").value.trim(),
          };
        }
        connectServer(name, url, headers);
      });
    }

    const ocForm = document.getElementById("oauth-client-form");
    if (ocForm) {
      ocForm.addEventListener("submit", async function(ev) {
        ev.preventDefault();
        const server = state.oauthClientForm.server;
        const clientId = document.getElementById("oc-id").value.trim();
        const clientSecret = document.getElementById("oc-sec").value.trim();
        state.busy = true;
        render();
        try {
          const res = await api("POST", "/api/servers/" + encodeURIComponent(server) + "/oauth-client", {
            clientId,
            ...(clientSecret ? { clientSecret } : {}),
            returnTo: "/apps",
          });
          if (res.signInUrl) window.location.assign(res.signInUrl);
        } catch (err) {
          state.notice = { kind: "error", text: err.message };
          state.busy = false;
          render();
        }
      });
    }

    const emailForm = document.getElementById("email-form");
    if (emailForm) {
      emailForm.addEventListener("submit", async function(ev) {
        ev.preventDefault();
        state.authEmail = document.getElementById("auth-email").value.trim();
        state.busy = true;
        state.notice = null;
        render();
        try {
          const res = await api("POST", "/api/auth/start", { email: state.authEmail, web: true });
          state.devCodeHint = res.devCode || null;
          state.authStep = "code";
        } catch (err) {
          state.notice = { kind: "error", text: err.message };
        } finally {
          state.busy = false;
          render();
          const codeEl = document.getElementById("auth-code");
          if (codeEl) codeEl.focus();
        }
      });
    }

    const codeForm = document.getElementById("code-form");
    if (codeForm) {
      codeForm.addEventListener("submit", async function(ev) {
        ev.preventDefault();
        state.authCode = document.getElementById("auth-code").value.trim();
        state.busy = true;
        state.notice = null;
        render();
        try {
          const res = await api("POST", "/api/auth/complete", { email: state.authEmail, code: state.authCode, web: true });
          if (res.status === "needs_username") {
            state.claimToken = res.claimToken;
            state.claimUsername = res.suggestedUsername || "";
            state.authStep = "claim";
          } else {
            window.location.assign(res.redirectUrl || "/apps");
            return;
          }
        } catch (err) {
          state.notice = { kind: "error", text: err.message };
        } finally {
          state.busy = false;
          render();
        }
      });
    }

    const claimForm = document.getElementById("claim-form");
    if (claimForm) {
      claimForm.addEventListener("submit", async function(ev) {
        ev.preventDefault();
        state.claimUsername = document.getElementById("claim-user").value.trim();
        state.busy = true;
        state.notice = null;
        render();
        try {
          const res = await api("POST", "/api/auth/complete", {
            claimToken: state.claimToken,
            username: state.claimUsername,
            web: true,
          });
          window.location.assign(res.redirectUrl || "/apps");
        } catch (err) {
          state.notice = { kind: "error", text: err.message };
          state.busy = false;
          render();
        }
      });
    }
  }

  window.addEventListener("keydown", function(ev) {
    const tag = ev.target && ev.target.tagName;
    const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k" && state.authenticated) {
      ev.preventDefault();
      state.view = "apps";
      render();
      const inp = document.getElementById("apps-search");
      if (inp) inp.focus();
      return;
    }
    if (ev.key === "Escape") {
      if (state.modal) { state.modal = null; render(); return; }
      if (state.selectedAppKey) { closeAppDetail(); return; }
    }
    if (typing || !state.authenticated || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key === "/") {
      ev.preventDefault();
      state.view = "apps";
      render();
      const inp = document.getElementById("apps-search");
      if (inp) inp.focus();
    } else if (ev.key === "n") {
      ev.preventDefault();
      state.modal = "custom";
      render();
    } else if (ev.key === "c") {
      copyMcpUrl();
    }
  });

  render();
  if (state.authenticated) loadAll();
})();
`;
