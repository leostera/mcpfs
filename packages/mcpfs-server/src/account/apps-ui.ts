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
<script type="module" src="https://ui-sdk.dev/web@0.js"></script>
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

const APPS_CSS = `@layer ui-sdk;

:root {
  --bg: #ffffff;
  --bg-subtle: #fafafa;
  --surface: #ffffff;
  --surface-hover: #f4f4f5;
  --surface-active: #ebebee;
  --ink: #09090b;
  --ink-2: #52525b;
  --ink-3: #71717a;
  --hair: rgba(9, 9, 11, 0.09);
  --hair-strong: rgba(9, 9, 11, 0.16);
  --primary: #09090b;
  --primary-ink: #ffffff;
  --primary-hover: #27272a;
  --ok: #15803d;
  --ok-dot: #16a34a;
  --ok-soft: rgba(22, 163, 74, 0.1);
  --warn: #b45309;
  --warn-soft: rgba(217, 119, 6, 0.11);
  --err: #b91c1c;
  --err-soft: rgba(220, 38, 38, 0.1);
  --ring: rgba(9, 9, 11, 0.45);
  --selection: rgba(9, 9, 11, 0.12);
  --backdrop: rgba(9, 9, 11, 0.36);
  --shadow-float: 0 18px 50px -12px rgba(9, 9, 11, 0.2), 0 4px 14px -4px rgba(9, 9, 11, 0.08);
  --shadow-toast: 0 12px 32px -8px rgba(9, 9, 11, 0.18), 0 2px 8px rgba(9, 9, 11, 0.06);

  /* transitions.dev motion-token scale */
  --duration-stagger: 40ms;
  --duration-micro: 80ms;
  --duration-quick: 150ms;
  --duration-fast: 250ms;
  --duration-medium: 350ms;
  --duration-slow: 400ms;
  --duration-very-slow: 500ms;
  --ease-smooth-out: cubic-bezier(0.22, 1, 0.36, 1);
  --ease-in-out: ease-in-out;
  --ease-out: ease-out;
  --ease-bounce: cubic-bezier(0.34, 1.36, 0.64, 1);
  --distance-micro: 4px;
  --distance-base: 8px;
  --distance-medium: 12px;
  --scale-large: 0.96;
  --scale-medium: 0.97;
  --scale-small: 0.98;
  --blur-small: 2px;
  --blur-medium: 3px;

  --radius-sm: 6px;
  --radius-md: 9px;
  --radius-lg: 12px;
  --radius-xl: 14px;

  color-scheme: light;
  font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-feature-settings: "cv02", "cv03", "cv04", "cv11";
  color: var(--ink);
  background: var(--bg);
  text-rendering: optimizeLegibility;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #09090b;
    --bg-subtle: #0e0e11;
    --surface: #111114;
    --surface-hover: #18181c;
    --surface-active: #222228;
    --ink: #fafafa;
    --ink-2: #a1a1aa;
    --ink-3: #71717a;
    --hair: rgba(255, 255, 255, 0.085);
    --hair-strong: rgba(255, 255, 255, 0.16);
    --primary: #fafafa;
    --primary-ink: #09090b;
    --primary-hover: #e4e4e7;
    --ok: #4ade80;
    --ok-dot: #22c55e;
    --ok-soft: rgba(34, 197, 94, 0.14);
    --warn: #fbbf24;
    --warn-soft: rgba(245, 158, 11, 0.14);
    --err: #f87171;
    --err-soft: rgba(239, 68, 68, 0.15);
    --ring: rgba(250, 250, 250, 0.5);
    --selection: rgba(250, 250, 250, 0.18);
    --backdrop: rgba(0, 0, 0, 0.62);
    --shadow-float: 0 24px 64px -12px rgba(0, 0, 0, 0.72), 0 4px 16px rgba(0, 0, 0, 0.4);
    --shadow-toast: 0 16px 40px -8px rgba(0, 0, 0, 0.68);
    color-scheme: dark;
  }
}

*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  min-height: 100%;
  background: var(--bg);
  color: var(--ink);
  caret-color: var(--ink);
}
::selection { background: var(--selection); color: var(--ink); }
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb {
  background: var(--hair-strong);
  border-radius: 999px;
  border: 2px solid transparent;
  background-clip: content-box;
}
button, input, select { font: inherit; color: inherit; }
button:focus-visible, input:focus-visible, select:focus-visible, a:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
code, .mono {
  font-family: ui-monospace, "SF Mono", "Geist Mono", Menlo, Consolas, monospace;
  font-size: 0.92em;
}
.num { font-variant-numeric: tabular-nums; }

/* Top chrome */
.topbar {
  position: sticky;
  top: 0;
  z-index: 25;
  background: color-mix(in srgb, var(--bg) 86%, transparent);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--hair);
}
.topbar-inner {
  max-width: 1180px;
  margin: 0 auto;
  padding: 10px 20px;
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 12px;
}
.topbar-left { justify-self: start; display: inline-flex; align-items: center; min-width: 0; }
.topbar-center { justify-self: center; display: inline-flex; align-items: center; }
.topbar-right { justify-self: end; display: inline-flex; align-items: center; }
@media (max-width: 560px) {
  .topbar-inner {
    padding: 10px 14px;
    display: flex;
    justify-content: space-between;
    gap: 8px;
  }
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  font-size: 14px;
  letter-spacing: -0.02em;
  text-decoration: none;
  color: var(--ink);
}
.brand-mark {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--primary);
  color: var(--primary-ink);
  display: grid;
  place-items: center;
  font-size: 12px;
  font-weight: 700;
}
.onboard-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--hair-strong);
  background: var(--surface);
  color: var(--ink);
  font-size: 13px;
  font-weight: 500;
  letter-spacing: -0.01em;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--duration-quick) var(--ease-smooth-out),
              border-color var(--duration-quick) var(--ease-smooth-out),
              transform var(--duration-micro) var(--ease-smooth-out);
}
.onboard-pill:hover { background: var(--surface-hover); border-color: var(--ink-3); }
.onboard-pill:active { transform: scale(var(--scale-small)); }
.onboard-pill svg { width: 14px; height: 14px; color: var(--ink-2); flex-shrink: 0; }

/* Account dropdown menu (ui-menu + transitions-polish spring) */
.account-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--duration-quick) var(--ease-smooth-out),
              border-color var(--duration-quick) var(--ease-smooth-out),
              transform var(--duration-micro) var(--ease-smooth-out);
}
.account-trigger:hover,
.account-trigger[data-open] {
  background: var(--surface-hover);
  border-color: var(--hair);
}
.account-trigger:active { transform: scale(var(--scale-small)); }
.account-trigger svg {
  width: 13px;
  height: 13px;
  color: var(--ink-3);
  transition: transform var(--duration-fast) var(--ease-smooth-out);
}
.account-trigger[data-open] svg { transform: rotate(180deg); }

ui-menu-content {
  min-width: 204px;
  padding: 5px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--hair-strong);
  background: var(--surface);
  color: var(--ink);
  box-shadow: var(--shadow-float);
  transform-origin: var(--transform-origin, top right);
  transition: opacity var(--duration-fast) var(--ease-smooth-out),
              transform var(--duration-fast) var(--ease-smooth-out);
}
ui-menu-content[hidden] { display: none; }
ui-menu-content[data-starting-style] {
  opacity: 0;
  transform: scale(0.95) translateY(-4px);
}
ui-menu-content[data-ending-style] {
  transition-duration: var(--duration-quick);
  opacity: 0;
  transform: scale(0.97) translateY(-2px);
}
ui-menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 450;
  color: var(--ink);
  cursor: pointer;
  user-select: none;
  outline: none;
  transition: background var(--duration-micro) var(--ease-smooth-out);
}
ui-menu-item[data-highlighted] { background: var(--surface-hover); }
ui-menu-item[aria-disabled="true"] { opacity: 0.45; cursor: not-allowed; }
ui-menu-item.menu-item-danger { color: var(--err); }
ui-menu-item.menu-item-danger[data-highlighted] { background: var(--err-soft); }
ui-menu-separator {
  display: block;
  height: 1px;
  margin: 5px 4px;
  background: var(--hair);
}
.menu-meta {
  font-size: 11px;
  color: var(--ink-3);
  font-variant-numeric: tabular-nums;
}

/* Onboard your agent copy box (with transitions.dev copy icon morph) */
.onboard-tabs-list {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 3px;
  margin-bottom: 14px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--hair);
  position: relative;
}
.onboard-tabs-list ui-tabs-tab button {
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--ink-2);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  position: relative;
  z-index: 1;
  transition: color var(--duration-quick) var(--ease-smooth-out),
              background var(--duration-quick) var(--ease-smooth-out);
}
.onboard-tabs-list ui-tabs-tab button[aria-selected="true"] {
  background: var(--surface);
  color: var(--ink);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.onboard-panel-desc {
  margin: 0 0 10px;
  font-size: 12.5px;
  color: var(--ink-2);
  line-height: 1.5;
}
.onboard-copy-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 6px 6px 12px;
  border-radius: var(--radius-md);
  background: var(--bg);
  border: 1px solid var(--hair-strong);
}
.onboard-copy-code {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12.5px;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.onboard-panel-foot {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--ink-3);
  line-height: 1.45;
}
.copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink-2);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--duration-quick) var(--ease-smooth-out),
              color var(--duration-quick) var(--ease-smooth-out),
              transform var(--duration-micro) var(--ease-smooth-out);
}
.copy-btn:hover { background: var(--surface-hover); color: var(--ink); }
.copy-btn:active { transform: scale(var(--scale-small)); }
.copy-btn[data-copied="true"] { color: var(--ok); }
.copy-icon-slot {
  position: relative;
  width: 14px;
  height: 14px;
  display: inline-block;
  flex-shrink: 0;
}
.copy-icon-slot svg {
  position: absolute;
  inset: 0;
  width: 14px;
  height: 14px;
  transition: opacity var(--duration-fast) var(--ease-in-out),
              transform var(--duration-fast) var(--ease-in-out),
              filter var(--duration-fast) var(--ease-in-out);
}
.copy-btn .icon-check {
  opacity: 0;
  transform: scale(0.6);
  filter: blur(var(--blur-small));
}
.copy-btn[data-copied="true"] .icon-copy {
  opacity: 0;
  transform: scale(0.6);
  filter: blur(var(--blur-small));
}
.copy-btn[data-copied="true"] .icon-check {
  opacity: 1;
  transform: scale(1);
  filter: blur(0);
}

.spacer { flex: 1 1 auto; }
.actions { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }

/* Buttons */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 11px;
  font-size: 13px;
  font-weight: 500;
  letter-spacing: -0.006em;
  border-radius: var(--radius-sm);
  border: 1px solid var(--hair-strong);
  background: var(--surface);
  color: var(--ink);
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--duration-quick) var(--ease-smooth-out),
              border-color var(--duration-quick) var(--ease-smooth-out),
              color var(--duration-quick) var(--ease-smooth-out),
              transform var(--duration-micro) var(--ease-smooth-out);
}
.btn:hover:not(:disabled) { background: var(--surface-hover); }
.btn:active:not(:disabled) { transform: scale(var(--scale-small)); }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-primary {
  background: var(--primary);
  border-color: var(--primary);
  color: var(--primary-ink);
}
.btn-primary:hover:not(:disabled) {
  background: var(--primary-hover);
  border-color: var(--primary-hover);
}
.btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--ink-2);
}
.btn-ghost:hover:not(:disabled) { background: var(--surface-hover); color: var(--ink); }
.btn-danger { color: var(--err); border-color: var(--hair); }
.btn-danger:hover:not(:disabled) {
  background: var(--err-soft);
  border-color: color-mix(in srgb, var(--err) 28%, transparent);
}
.btn-sm { height: 28px; padding: 0 9px; font-size: 12.5px; }

/* Main container & ui-tabs top bar */
.shell {
  max-width: 1180px;
  margin: 0 auto;
  padding: 18px 20px 72px;
}

ui-tabs { display: block; }
.nav-tabs-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 20px;
  border-bottom: 1px solid var(--hair);
}
ui-tabs-list[data-slot="tabs-list"] {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding-bottom: 8px;
}
ui-tabs-tab button {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--ink-2);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: color var(--duration-quick) var(--ease-smooth-out);
}
ui-tabs-tab button:hover { color: var(--ink); }
ui-tabs-tab button[data-selected] { color: var(--ink); font-weight: 600; }
.tab-count {
  font-size: 11px;
  color: var(--ink-3);
  font-variant-numeric: tabular-nums;
}
ui-tabs-indicator[data-slot="tabs-indicator"] {
  position: absolute;
  top: var(--active-tab-top);
  left: var(--active-tab-left);
  width: var(--active-tab-width);
  height: var(--active-tab-height);
  border-radius: var(--radius-sm);
  background: var(--surface-hover);
  pointer-events: none;
  z-index: 0;
  transition-property: top, left, width, height;
  transition-duration: var(--duration-fast);
  transition-timing-function: var(--ease-smooth-out);
}
ui-tabs-indicator:not([data-visible]) { opacity: 0; }
ui-tabs-indicator[data-activation-direction="none"] { transition: none; }

ui-tabs-panel[data-slot="tabs-panel"] {
  display: block;
  transition: opacity var(--duration-fast) var(--ease-smooth-out),
              transform var(--duration-fast) var(--ease-smooth-out),
              filter var(--duration-fast) var(--ease-smooth-out);
}
ui-tabs-panel[hidden] { display: none; }
ui-tabs-panel[data-starting-style] {
  opacity: 0;
  transform: translateY(var(--distance-micro));
  filter: blur(var(--blur-small));
}

/* 2-column Axo Apps layout */
.apps-layout {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 28px;
  align-items: start;
}
.apps-sidebar {
  position: sticky;
  top: 64px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.search-wrap { position: relative; }
.apps-search {
  width: 100%;
  height: 34px;
  padding: 0 38px 0 30px;
  font-size: 13px;
  border: 1px solid var(--hair-strong);
  border-radius: 8px;
  background: var(--bg-subtle);
  color: var(--ink);
  transition: border-color var(--duration-quick) var(--ease-smooth-out),
              background var(--duration-quick) var(--ease-smooth-out);
}
.apps-search::placeholder { color: var(--ink-3); }
.apps-search:focus {
  background: var(--surface);
  border-color: var(--ink);
  outline: none;
}
.search-icon {
  position: absolute;
  left: 9px;
  top: 50%;
  transform: translateY(-50%);
  width: 14px;
  height: 14px;
  color: var(--ink-3);
  pointer-events: none;
}
.search-kbd {
  position: absolute;
  right: 7px;
  top: 50%;
  transform: translateY(-50%);
  font-size: 10.5px;
  line-height: 1;
  padding: 3px 5px;
  border: 1px solid var(--hair);
  border-radius: 4px;
  color: var(--ink-3);
  background: var(--surface);
  pointer-events: none;
}
.cat-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.cat-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 32px;
  padding: 0 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--ink-2);
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: background var(--duration-quick) var(--ease-smooth-out),
              color var(--duration-quick) var(--ease-smooth-out);
}
.cat-btn:hover { background: var(--surface-hover); color: var(--ink); }
.cat-btn[aria-pressed="true"] {
  background: var(--surface-active);
  color: var(--ink);
  font-weight: 600;
}
.cat-btn small {
  font-size: 11.5px;
  color: var(--ink-3);
  font-variant-numeric: tabular-nums;
}

/* Main panel + dense modern card grid */
.main-col { min-width: 0; }
.panel-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
  flex-wrap: wrap;
}
.panel-head h1 {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  letter-spacing: -0.025em;
}
.panel-sub {
  font-size: 12.5px;
  color: var(--ink-3);
  font-variant-numeric: tabular-nums;
}

.apps-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(236px, 1fr));
  gap: 10px;
}
.app-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 14px;
  border: 1px solid var(--hair);
  border-radius: var(--radius-lg);
  background: var(--surface);
  color: var(--ink);
  text-align: left;
  cursor: pointer;
  transition: background var(--duration-quick) var(--ease-smooth-out),
              border-color var(--duration-quick) var(--ease-smooth-out),
              transform var(--duration-fast) var(--ease-smooth-out);
}
.app-card:hover {
  background: var(--bg-subtle);
  border-color: var(--hair-strong);
  transform: translateY(-1px);
}
.app-card:active { transform: scale(0.99); }
.app-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.app-tile {
  width: 38px;
  height: 38px;
  border-radius: 10px;
  display: grid;
  place-items: center;
  color: #ffffff;
  flex-shrink: 0;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14);
}
.app-tile svg { width: 19px; height: 19px; }
.app-tile.lg { width: 46px; height: 46px; border-radius: 12px; }
.app-tile.lg svg { width: 23px; height: 23px; }
.app-tile.neutral {
  background: var(--surface-hover);
  color: var(--ink-2);
  box-shadow: inset 0 0 0 1px var(--hair);
}
.app-card-title {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.015em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.app-card-desc {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-2);
  line-height: 1.45;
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
  background: var(--surface-hover);
  padding: 2px 7px;
  border-radius: 999px;
}
.host-text {
  font-size: 11px;
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.app-card.add-card {
  border-style: dashed;
  background: transparent;
}
.app-card.add-card:hover { background: var(--bg-subtle); }

/* Status pills */
.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--surface-hover);
  color: var(--ink-2);
  white-space: nowrap;
}
.pill.ok { background: var(--ok-soft); color: var(--ok); }
.pill.warn { background: var(--warn-soft); color: var(--warn); }
.pill.err { background: var(--err-soft); color: var(--err); }
.dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; }
.pill.ok .dot { background: var(--ok-dot); }

/* Grouped lists & tables */
.grouped {
  background: var(--surface);
  border: 1px solid var(--hair);
  border-radius: var(--radius-lg);
  overflow: hidden;
}
.grouped-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 11px 14px;
  border-top: 1px solid var(--hair);
  transition: background var(--duration-quick) var(--ease-smooth-out);
}
.grouped-row:first-child { border-top: 0; }
.grouped-row:hover { background: var(--bg-subtle); }
.row-main { flex: 1 1 auto; min-width: 0; }
.row-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13.5px;
  font-weight: 500;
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

.table-wrap {
  background: var(--surface);
  border: 1px solid var(--hair);
  border-radius: var(--radius-lg);
  overflow-x: auto;
}
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th {
  text-align: left;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--ink-3);
  padding: 9px 14px;
  border-bottom: 1px solid var(--hair);
  background: var(--bg-subtle);
}
td {
  padding: 9px 14px;
  border-top: 1px solid var(--hair);
  vertical-align: middle;
}
tr:first-child td { border-top: 0; }
.empty {
  padding: 28px 16px;
  text-align: center;
  font-size: 13px;
  color: var(--ink-3);
}

/* ui-drawer: App Detail slide-over sheet (panel open 400ms / close 350ms) */
ui-drawer-backdrop {
  position: fixed;
  inset: 0;
  background: var(--backdrop);
  backdrop-filter: blur(2px);
  -webkit-backdrop-filter: blur(2px);
  transition: opacity var(--duration-fast) var(--ease-smooth-out);
}
ui-drawer-backdrop[data-starting-style],
ui-drawer-backdrop[data-ending-style] { opacity: 0; }

ui-drawer-content {
  width: min(540px, 100vw);
  height: 100%;
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  border-left: 1px solid var(--hair);
  box-shadow: var(--shadow-float);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: transform var(--duration-slow) var(--ease-smooth-out),
              opacity var(--duration-fast) var(--ease-smooth-out);
}
ui-drawer-content[data-starting-style] {
  transform: translateX(28px);
  opacity: 0;
}
ui-drawer-content[data-ending-style] {
  transition-duration: var(--duration-medium);
  transform: translateX(24px);
  opacity: 0;
}
.drawer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--hair);
  background: var(--bg-subtle);
  flex-shrink: 0;
}
.drawer-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 20px 20px 40px;
  display: flex;
  flex-direction: column;
  gap: 22px;
}
.detail-hero { display: flex; align-items: flex-start; gap: 14px; }
ui-drawer-title {
  display: block;
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  letter-spacing: -0.025em;
}
ui-drawer-description {
  display: block;
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--ink-2);
  line-height: 1.5;
}
.detail-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 6px;
}
.detail-url {
  margin-top: 8px;
  font-size: 12px;
  color: var(--ink-3);
  word-break: break-all;
}
.section-label {
  margin: 0 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
}

/* Connected instance card + ui-collapsible tools panel */
.instance-card {
  background: var(--surface);
  border: 1px solid var(--hair);
  border-radius: var(--radius-lg);
  overflow: hidden;
  margin-bottom: 8px;
}
.instance-head {
  padding: 12px 14px;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.tools-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.tools-toggle-btn svg {
  width: 13px;
  height: 13px;
  transition: transform var(--duration-fast) var(--ease-smooth-out);
}
.tools-toggle-btn[aria-expanded="true"] svg { transform: rotate(180deg); }

ui-collapsible-panel {
  display: block;
  border-top: 1px solid var(--hair);
  background: var(--bg-subtle);
  padding: 10px 14px;
  transition: opacity var(--duration-fast) var(--ease-smooth-out);
}
ui-collapsible-panel[hidden] { display: none; }
ui-collapsible-panel[data-starting-style],
ui-collapsible-panel[data-ending-style] { opacity: 0; }

.tool-item {
  padding: 7px 0;
  border-top: 1px solid var(--hair);
}
.tool-item:first-child { border-top: 0; padding-top: 2px; }
.tool-name { font-size: 12.5px; font-weight: 600; color: var(--ink); word-break: break-word; }
.tool-desc { font-size: 12px; color: var(--ink-2); margin-top: 2px; line-height: 1.42; }

.connect-box {
  background: var(--bg-subtle);
  border: 1px solid var(--hair);
  border-radius: var(--radius-lg);
  padding: 14px;
}
.connect-box-title {
  font-size: 13.5px;
  font-weight: 600;
  margin: 0 0 10px;
  letter-spacing: -0.01em;
}

/* ui-dialog: Add custom MCP & OAuth Client modals (open 250ms / close 150ms asymmetric) */
ui-dialog-backdrop {
  position: fixed;
  inset: 0;
  background: var(--backdrop);
  backdrop-filter: blur(2px);
  -webkit-backdrop-filter: blur(2px);
  transition: opacity var(--duration-fast) var(--ease-smooth-out);
}
ui-dialog-backdrop[data-starting-style] { opacity: 0; }
ui-dialog-backdrop[data-ending-style] {
  transition-duration: var(--duration-quick);
  opacity: 0;
}

ui-dialog-content {
  position: fixed;
  inset: 0;
  margin: auto;
  width: min(440px, calc(100vw - 32px));
  height: fit-content;
  max-height: calc(100vh - 32px);
  overflow-y: auto;
  background: var(--surface);
  color: var(--ink);
  border: 1px solid var(--hair-strong);
  border-radius: var(--radius-xl);
  padding: 20px;
  box-shadow: var(--shadow-float);
  transition: opacity var(--duration-fast) var(--ease-smooth-out),
              transform var(--duration-fast) var(--ease-smooth-out),
              filter var(--duration-fast) var(--ease-smooth-out);
}
ui-dialog-content[data-starting-style] {
  opacity: 0;
  transform: scale(var(--scale-large)) translateY(var(--distance-micro));
  filter: blur(var(--blur-small));
}
ui-dialog-content[data-ending-style] {
  transition-duration: var(--duration-quick);
  opacity: 0;
  transform: scale(var(--scale-large));
  filter: blur(0);
}
.dialog-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}
ui-dialog-title {
  display: block;
  margin: 0;
  font-size: 15.5px;
  font-weight: 600;
  letter-spacing: -0.015em;
}
ui-dialog-description {
  display: block;
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--ink-2);
  line-height: 1.45;
}
.dialog-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}

/* Forms */
.field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 12px; }
.field label { font-size: 12px; font-weight: 500; color: var(--ink-2); }
.field input, .field select {
  width: 100%;
  height: 36px;
  padding: 0 10px;
  border: 1px solid var(--hair-strong);
  border-radius: 8px;
  background: var(--bg);
  color: var(--ink);
  font-size: 13px;
  transition: border-color var(--duration-quick) var(--ease-smooth-out);
}
.field input:focus, .field select:focus {
  border-color: var(--ink);
  outline: none;
}
.field-hint { font-size: 11.5px; color: var(--ink-3); }

/* Floating toast (bottom-right, zero layout shift) */
.toast-host {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 60;
  pointer-events: none;
  max-width: min(400px, calc(100vw - 32px));
}
.toast {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px 10px 14px;
  border-radius: 10px;
  background: var(--surface);
  color: var(--ink);
  border: 1px solid var(--hair-strong);
  box-shadow: var(--shadow-toast);
  font-size: 13px;
  line-height: 1.4;
  animation: toastEnter var(--duration-fast) var(--ease-smooth-out);
}
.toast.error {
  border-color: color-mix(in srgb, var(--err) 35%, var(--hair));
  color: var(--err);
}
.toast-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--ok-dot);
  flex-shrink: 0;
}
.toast.error .toast-dot { background: var(--err); }
@keyframes toastEnter {
  from {
    opacity: 0;
    transform: translateY(var(--distance-base)) scale(var(--scale-small));
    filter: blur(var(--blur-small));
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
    filter: blur(0);
  }
}

/* Sign-in view */
.auth-wrap {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px 16px;
  background: var(--bg-subtle);
}
.auth-card {
  width: 100%;
  max-width: 384px;
  background: var(--surface);
  border: 1px solid var(--hair-strong);
  border-radius: var(--radius-xl);
  padding: 26px;
}
.auth-card h1 {
  margin: 14px 0 6px;
  font-size: 19px;
  font-weight: 600;
  letter-spacing: -0.025em;
}
.auth-card p {
  margin: 0 0 18px;
  font-size: 13px;
  color: var(--ink-2);
  line-height: 1.5;
}
.inline-alert {
  margin: 0 0 14px;
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 12.5px;
  background: var(--ok-soft);
  color: var(--ok);
}
.inline-alert.error { background: var(--err-soft); color: var(--err); }

/* Mobile responsive */
@media (max-width: 780px) {
  .apps-layout {
    grid-template-columns: minmax(0, 1fr);
    gap: 14px;
  }
  .apps-sidebar { position: static; gap: 10px; }
  .cat-list {
    flex-direction: row;
    flex-wrap: nowrap;
    overflow-x: auto;
    gap: 6px;
    padding-bottom: 4px;
    -webkit-overflow-scrolling: touch;
  }
  .cat-btn {
    flex: 0 0 auto;
    height: 30px;
    padding: 0 11px;
    border-radius: 999px;
    background: var(--surface);
    border: 1px solid var(--hair);
  }
  .cat-btn[aria-pressed="true"] {
    background: var(--primary);
    border-color: var(--primary);
    color: var(--primary-ink);
  }
  .cat-btn[aria-pressed="true"] small { color: var(--primary-ink); opacity: 0.75; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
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
  const PLUG_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>';
  const SEARCH_SVG = '<svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>';
  const COPY_SVG = '<svg class="icon-copy" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
  const CHECK_SVG = '<svg class="icon-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
  const CHEVRON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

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
    toast: boot.initialConnected
      ? { kind: "ok", text: "Connected " + boot.initialConnected + " — tools synced and ready." }
      : boot.initialError
        ? { kind: "error", text: boot.initialError }
        : null,
    servers: [],
    sessions: [],
    audit: [],
    toolsByServer: {},
    loading: false,
    busy: false,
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
    shellMounted: false,
  };

  let toastTimer = null;
  function showToast(kind, text) {
    state.toast = { kind, text };
    renderToast();
    if (toastTimer) clearTimeout(toastTimer);
    if (kind !== "error") {
      toastTimer = setTimeout(function() {
        state.toast = null;
        renderToast();
      }, 4200);
    }
  }

  if (boot.initialConnected || boot.initialError) {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete("connected");
    cleanUrl.searchParams.delete("error");
    history.replaceState(null, "", cleanUrl.pathname + cleanUrl.search);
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
        iconSvg: entry.iconSvg,
        isCustom: false,
        instances: instances,
      };
    });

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
          color: "#27272a",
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

  function syncUrlQuery() {
    const u = new URL(window.location.href);
    if (state.view === "apps") u.searchParams.delete("tab");
    else u.searchParams.set("tab", state.view);
    if (state.selectedAppKey && state.view === "apps") u.searchParams.set("app", state.selectedAppKey);
    else u.searchParams.delete("app");
    history.replaceState(null, "", u.pathname + u.search);
  }

  function setOverlayOpen(id, isOpen) {
    const el = document.getElementById(id);
    if (!el) return;
    if ("open" in el) {
      el.open = isOpen;
    } else if (window.customElements) {
      const tag = el.tagName.toLowerCase();
      customElements.whenDefined(tag).then(function() {
        const live = document.getElementById(id);
        if (live) live.open = isOpen;
      });
    }
  }

  async function loadAll() {
    if (!state.authenticated) return;
    state.loading = true;
    updateAllSlots();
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
        state.shellMounted = false;
        mountApp();
        return;
      }
      showToast("error", err.message);
    } finally {
      state.loading = false;
      updateAllSlots();
      if (state.selectedAppKey) {
        renderDrawerContent();
        setOverlayOpen("app-drawer", true);
      }
    }
  }

  async function loadToolsForServer(serverName) {
    state.toolsByServer[serverName] = { loading: true, tools: [] };
    renderToolsPanel(serverName);
    try {
      const res = await api("GET", "/api/servers/" + encodeURIComponent(serverName) + "/tools");
      state.toolsByServer[serverName] = {
        loading: false,
        tools: Array.isArray(res.tools) ? res.tools : [],
      };
    } catch (err) {
      state.toolsByServer[serverName] = { loading: false, error: err.message, tools: [] };
    }
    renderToolsPanel(serverName);
  }

  function renderToolsPanel(serverName) {
    const panel = document.querySelector('[data-tools-panel="' + CSS.escape(serverName) + '"]');
    if (!panel) return;
    const entry = state.toolsByServer[serverName];
    if (!entry || entry.loading) {
      panel.innerHTML = '<span style="font-size:12px;color:var(--ink-3)">Loading tools…</span>';
    } else if (entry.error) {
      panel.innerHTML = '<span style="font-size:12px;color:var(--err)">' + esc(entry.error) + '</span>';
    } else if (entry.tools.length === 0) {
      panel.innerHTML = '<span style="font-size:12px;color:var(--ink-3)">No tools synced yet — click Sync to discover tools.</span>';
    } else {
      panel.innerHTML = entry.tools.map(function(t) {
        return '<div class="tool-item"><div class="tool-name mono">' + esc(t.name) + '</div>'
          + (t.description ? '<div class="tool-desc">' + esc(t.description) + '</div>' : '')
          + '</div>';
      }).join("");
    }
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
    renderDrawerContent();
    setOverlayOpen("app-drawer", true);
  }

  function closeAppDetail() {
    state.selectedAppKey = null;
    state.detailAddOpen = false;
    syncUrlQuery();
    setOverlayOpen("app-drawer", false);
  }

  function openCustomDialog(prefill) {
    state.customForm = Object.assign(
      { name: "", url: "", authMode: "oauth", bearer: "", cfId: "", cfSecret: "", cfAccessPrompt: false },
      prefill || {}
    );
    renderCustomDialogBody();
    setOverlayOpen("custom-dialog", true);
  }

  function openOAuthClientDialog(serverName) {
    state.oauthClientForm = { server: serverName, clientId: "", clientSecret: "" };
    renderOAuthDialogBody();
    setOverlayOpen("oauth-dialog", true);
  }

  async function connectServer(name, url, headers) {
    state.busy = true;
    updateAllSlots();
    if (state.selectedAppKey) renderDrawerContent();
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
        setOverlayOpen("custom-dialog", false);
        openOAuthClientDialog(name);
        showToast("ok", name + " needs an OAuth client ID to complete sign-in.");
        return;
      }
      setOverlayOpen("custom-dialog", false);
      state.detailAddOpen = false;
      delete state.toolsByServer[name];
      showToast("ok", "Connected " + name + ".");
      await loadAll();
    } catch (err) {
      if (err.code === "cloudflare_access_required") {
        openCustomDialog({
          name: name,
          url: url,
          authMode: "cf-access",
          cfAccessPrompt: true,
        });
        showToast("error", "Protected by Cloudflare Access — enter a Service Token to connect.");
      } else {
        showToast("error", err.message);
      }
    } finally {
      state.busy = false;
      updateAllSlots();
      if (state.selectedAppKey) renderDrawerContent();
    }
  }

  async function disconnectServer(name) {
    if (!window.confirm('Disconnect "' + name + '" and delete its saved credentials?')) return;
    state.busy = true;
    if (state.selectedAppKey) renderDrawerContent();
    try {
      await api("DELETE", "/api/servers/" + encodeURIComponent(name));
      delete state.toolsByServer[name];
      showToast("ok", "Disconnected " + name + ".");
      await loadAll();
      const cards = buildAppCards();
      if (state.selectedAppKey && !cards.some(function(c) { return c.key === state.selectedAppKey; })) {
        closeAppDetail();
      }
    } catch (err) {
      showToast("error", err.message);
    } finally {
      state.busy = false;
      updateAllSlots();
      if (state.selectedAppKey) renderDrawerContent();
    }
  }

  async function signInExisting(name) {
    state.busy = true;
    if (state.selectedAppKey) renderDrawerContent();
    try {
      const res = await api("POST", "/api/servers/" + encodeURIComponent(name) + "/sign-in", { returnTo: "/apps" });
      if (res.signInUrl) {
        window.location.assign(res.signInUrl);
        return;
      }
      if (res.status === "needs_client") {
        openOAuthClientDialog(name);
      }
    } catch (err) {
      showToast("error", err.message);
    } finally {
      state.busy = false;
      if (state.selectedAppKey) renderDrawerContent();
    }
  }

  async function syncAll() {
    state.busy = true;
    updateAllSlots();
    try {
      const res = await api("POST", "/api/sync");
      const count = res.summary ? res.summary.tools : 0;
      state.toolsByServer = {};
      showToast("ok", "Synced — " + count + " tool" + (count === 1 ? "" : "s") + " available.");
      await loadAll();
    } catch (err) {
      showToast("error", err.message);
    } finally {
      state.busy = false;
      updateAllSlots();
      if (state.selectedAppKey) renderDrawerContent();
    }
  }

  async function revokeDevice(deviceId, deviceName) {
    if (!window.confirm('Revoke session "' + deviceName + '"? That device will lose access immediately.')) return;
    state.busy = true;
    updateDevicesSlot();
    try {
      await api("DELETE", "/api/sessions/" + encodeURIComponent(deviceId));
      if (deviceId === state.deviceId) {
        window.location.reload();
        return;
      }
      showToast("ok", "Revoked " + deviceName + ".");
      await loadAll();
    } catch (err) {
      showToast("error", err.message);
    } finally {
      state.busy = false;
      updateDevicesSlot();
    }
  }

  async function signOut() {
    state.busy = true;
    try {
      await api("POST", "/api/auth/logout");
    } finally {
      window.location.assign("/auth/login");
    }
  }

  const copyTimers = {};
  async function copyTextWithFeedback(textVal, btnId, labelId, fallbackLabel) {
    if (!textVal) return;
    const btn = btnId ? document.getElementById(btnId) : null;
    const label = labelId ? document.getElementById(labelId) : null;
    try {
      await navigator.clipboard.writeText(textVal);
      if (btn) btn.setAttribute("data-copied", "true");
      if (label) label.textContent = "Copied";
      if (btnId && copyTimers[btnId]) clearTimeout(copyTimers[btnId]);
      if (btnId) {
        copyTimers[btnId] = setTimeout(function() {
          if (btn) btn.removeAttribute("data-copied");
          if (label) label.textContent = "Copy";
        }, 1800);
      } else {
        showToast("ok", "Copied " + fallbackLabel + ".");
      }
    } catch {
      showToast("ok", fallbackLabel + ": " + textVal);
    }
  }

  function copyMcpUrl() {
    return copyTextWithFeedback(state.mcpUrl, "copy-onboard-mcp", "copy-onboard-mcp-label", "MCP URL");
  }

  function copyCliSetup() {
    return copyTextWithFeedback("npx mcpfs-cli setup", "copy-onboard-cli", "copy-onboard-cli-label", "CLI setup");
  }

  function selectMainTab(tabValue) {
    state.view = tabValue;
    syncUrlQuery();
    const tabs = document.getElementById("main-tabs");
    if (!tabs) return;
    if (tabs.api && typeof tabs.api.select === "function") {
      tabs.api.select(tabValue);
    } else {
      tabs.setAttribute("value", tabValue);
    }
  }

  /* ---- Auth Screen ---- */
  function renderAuthScreen() {
    const alertHtml = state.toast
      ? '<div class="inline-alert' + (state.toast.kind === "error" ? " error" : "") + '">' + esc(state.toast.text) + '</div>'
      : "";
    let body = "";
    if (state.authStep === "email") {
      body = '<h1>Sign in to mcpfs</h1>'
        + '<p>Connect your MCP apps once and use them across Claude, Grokbot, Managed Agents, or your terminal.</p>'
        + alertHtml
        + '<form id="email-form">'
        + '<div class="field"><label for="auth-email">Email address</label>'
        + '<input id="auth-email" type="email" required autocomplete="email" placeholder="you@example.com" value="' + esc(state.authEmail) + '" /></div>'
        + '<button class="btn btn-primary" style="width:100%" type="submit"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "Sending link…" : "Continue with email") + '</button>'
        + '</form>';
    } else if (state.authStep === "code") {
      body = '<h1>Check your email</h1>'
        + '<p>We sent a sign-in link and 6-digit code to <strong>' + esc(state.authEmail) + '</strong>.</p>'
        + (state.devCodeHint ? '<div class="inline-alert">Local dev code: <code class="mono">' + esc(state.devCodeHint) + '</code></div>' : "")
        + alertHtml
        + '<form id="code-form">'
        + '<div class="field"><label for="auth-code">6-digit code</label>'
        + '<input id="auth-code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required placeholder="123456" value="' + esc(state.authCode) + '" /></div>'
        + '<div class="actions" style="width:100%;justify-content:space-between">'
        + '<button class="btn" type="button" id="auth-back-btn">Back</button>'
        + '<button class="btn btn-primary" type="submit"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "Verifying…" : "Verify &amp; sign in") + '</button>'
        + '</div></form>';
    } else {
      body = '<h1>Pick your username</h1>'
        + '<p>Your personal MCP endpoint will live at <code class="mono">&lt;username&gt;.mcpfs.xyz/mcp</code>.</p>'
        + alertHtml
        + '<form id="claim-form">'
        + '<div class="field"><label for="claim-user">Username</label>'
        + '<input id="claim-user" type="text" required minlength="2" maxlength="32" value="' + esc(state.claimUsername) + '" placeholder="alice" /></div>'
        + '<button class="btn btn-primary" style="width:100%" type="submit"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "Creating…" : "Create account") + '</button>'
        + '</form>';
    }
    root.innerHTML = '<div class="auth-wrap"><div class="auth-card"><div class="brand"><span class="brand-mark">m</span><span>mcpfs</span></div>' + body + '</div></div>';
    bindAuthEvents();
  }

  function bindAuthEvents() {
    const emailForm = document.getElementById("email-form");
    if (emailForm) {
      emailForm.addEventListener("submit", async function(ev) {
        ev.preventDefault();
        state.authEmail = document.getElementById("auth-email").value.trim();
        state.busy = true;
        state.toast = null;
        renderAuthScreen();
        try {
          const res = await api("POST", "/api/auth/start", { email: state.authEmail, web: true });
          state.devCodeHint = res.devCode || null;
          state.authStep = "code";
        } catch (err) {
          state.toast = { kind: "error", text: err.message };
        } finally {
          state.busy = false;
          renderAuthScreen();
          const codeEl = document.getElementById("auth-code");
          if (codeEl) codeEl.focus();
        }
      });
    }
    const backBtn = document.getElementById("auth-back-btn");
    if (backBtn) {
      backBtn.addEventListener("click", function() {
        state.authStep = "email";
        state.toast = null;
        renderAuthScreen();
      });
    }
    const codeForm = document.getElementById("code-form");
    if (codeForm) {
      codeForm.addEventListener("submit", async function(ev) {
        ev.preventDefault();
        state.authCode = document.getElementById("auth-code").value.trim();
        state.busy = true;
        state.toast = null;
        renderAuthScreen();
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
          state.toast = { kind: "error", text: err.message };
        } finally {
          state.busy = false;
          renderAuthScreen();
        }
      });
    }
    const claimForm = document.getElementById("claim-form");
    if (claimForm) {
      claimForm.addEventListener("submit", async function(ev) {
        ev.preventDefault();
        state.claimUsername = document.getElementById("claim-user").value.trim();
        state.busy = true;
        state.toast = null;
        renderAuthScreen();
        try {
          const res = await api("POST", "/api/auth/complete", {
            claimToken: state.claimToken,
            username: state.claimUsername,
            web: true,
          });
          window.location.assign(res.redirectUrl || "/apps");
        } catch (err) {
          state.toast = { kind: "error", text: err.message };
          state.busy = false;
          renderAuthScreen();
        }
      });
    }
  }

  /* ---- Persistent Authenticated Shell (preserves ui-sdk Web Components across updates) ---- */
  function mountAuthenticatedShell() {
    if (state.shellMounted) return;
    state.shellMounted = true;

    const onboardGlyph = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>';
    root.innerHTML =
      '<header class="topbar"><div class="topbar-inner">'
      + '<div class="topbar-left">'
      + '<a class="brand" href="/apps"><span class="brand-mark">m</span><span>mcpfs</span></a>'
      + '</div>'
      + '<div class="topbar-center">'
      + '<button type="button" class="onboard-pill" id="open-onboard-btn">' + onboardGlyph + '<span>Onboard your agent</span></button>'
      + '</div>'
      + '<div class="topbar-right">'
      + '<ui-menu id="account-menu">'
      + '<ui-menu-trigger>'
      + '<button type="button" class="account-trigger" aria-label="Account menu"><span>@' + esc(state.username) + '</span>' + CHEV_SVG + '</button>'
      + '</ui-menu-trigger>'
      + '<ui-menu-content side="bottom" align="end" side-offset="6" hidden>'
      + '<ui-menu-item value="devices"><span>Devices</span><span class="menu-meta" id="menu-count-devices"></span></ui-menu-item>'
      + '<ui-menu-item value="activity"><span>Activity</span></ui-menu-item>'
      + '<ui-menu-item value="custom"><span>Add custom MCP…</span></ui-menu-item>'
      + '<ui-menu-item value="sync" id="menu-sync-item"><span>Sync tools</span></ui-menu-item>'
      + '<ui-menu-separator></ui-menu-separator>'
      + '<ui-menu-item value="signout" class="menu-item-danger"><span>Sign out</span></ui-menu-item>'
      + '</ui-menu-content>'
      + '</ui-menu>'
      + '</div>'
      + '</div></header>'

      + '<div class="shell">'
      + '<ui-tabs id="main-tabs" default-value="' + esc(state.view) + '">'
      + '<div class="nav-tabs-bar">'
      + '<ui-tabs-list aria-label="Workspace">'
      + '<ui-tabs-tab value="apps"><button type="button">Apps <span class="tab-count" id="tab-count-apps"></span></button></ui-tabs-tab>'
      + '<ui-tabs-tab value="devices"><button type="button">Devices <span class="tab-count" id="tab-count-devices"></span></button></ui-tabs-tab>'
      + '<ui-tabs-tab value="activity"><button type="button">Activity <span class="tab-count" id="tab-count-activity"></span></button></ui-tabs-tab>'
      + '<ui-tabs-indicator></ui-tabs-indicator>'
      + '</ui-tabs-list>'
      + '</div>'

      + '<ui-tabs-panel value="apps" keep-mounted>'
      + '<div class="apps-layout">'
      + '<aside class="apps-sidebar" aria-label="Filter apps">'
      + '<div class="search-wrap">'
      + SEARCH_SVG
      + '<input id="apps-search" class="apps-search" type="search" placeholder="Filter apps…" autocomplete="off" aria-label="Filter apps" />'
      + '<span class="search-kbd" aria-hidden="true">/</span>'
      + '</div>'
      + '<div id="cat-list-slot" class="cat-list"></div>'
      + '</aside>'
      + '<main class="main-col" id="apps-grid-slot"></main>'
      + '</div>'
      + '</ui-tabs-panel>'

      + '<ui-tabs-panel value="devices" keep-mounted hidden>'
      + '<div id="devices-slot"></div>'
      + '</ui-tabs-panel>'

      + '<ui-tabs-panel value="activity" keep-mounted hidden>'
      + '<div class="panel-head"><h1>Activity</h1>'
      + '<div class="actions">'
      + '<input id="audit-search" class="apps-search" style="width:210px;padding:0 10px" type="search" placeholder="Filter calls…" aria-label="Filter activity" />'
      + '<button type="button" class="btn btn-sm" id="refresh-activity-btn">Refresh</button>'
      + '</div></div>'
      + '<div id="activity-slot"></div>'
      + '</ui-tabs-panel>'
      + '</ui-tabs>'
      + '</div>'

      /* Persistent ui-drawer for App Detail */
      + '<ui-drawer id="app-drawer" side="right">'
      + '<ui-drawer-backdrop hidden></ui-drawer-backdrop>'
      + '<ui-drawer-content initial-focus="content" hidden>'
      + '<div class="drawer-bar">'
      + '<ui-drawer-close><button type="button" class="btn btn-ghost btn-sm">← Back</button></ui-drawer-close>'
      + '<span class="mono" style="font-size:11.5px;color:var(--ink-3)">Esc</span>'
      + '</div>'
      + '<div class="drawer-body" id="drawer-body-slot"></div>'
      + '</ui-drawer-content>'
      + '</ui-drawer>'

      /* Persistent ui-dialog for Onboard your agent */
      + '<ui-dialog id="onboard-dialog">'
      + '<ui-dialog-backdrop hidden></ui-dialog-backdrop>'
      + '<ui-dialog-content initial-focus="#copy-onboard-mcp" hidden>'
      + '<div class="dialog-head">'
      + '<div><ui-dialog-title>Onboard your agent</ui-dialog-title>'
      + '<ui-dialog-description>Connect remote or local agents to your personal mcpfs space.</ui-dialog-description></div>'
      + '<ui-dialog-close><button type="button" class="btn btn-ghost btn-sm" aria-label="Close">Esc</button></ui-dialog-close>'
      + '</div>'
      + '<ui-tabs default-value="remote">'
      + '<ui-tabs-list class="onboard-tabs-list" aria-label="Agent onboarding options">'
      + '<ui-tabs-tab value="remote"><button type="button">Remote / Hosted</button></ui-tabs-tab>'
      + '<ui-tabs-tab value="local"><button type="button">Local coding agents</button></ui-tabs-tab>'
      + '</ui-tabs-list>'
      + '<ui-tabs-panel value="remote" keep-mounted>'
      + '<p class="onboard-panel-desc">For <strong>ChatGPT</strong>, <strong>Claude</strong>, <strong>Cursor</strong>, <strong>Grokbot</strong>, and <strong>Managed Agents</strong>:</p>'
      + '<div class="onboard-copy-row">'
      + '<code class="onboard-copy-code mono">' + esc(state.mcpUrl || (boot.origin + "/mcp")) + '</code>'
      + '<button type="button" class="copy-btn" id="copy-onboard-mcp" aria-label="Copy MCP endpoint URL">'
      + '<span class="copy-icon-slot">' + COPY_SVG + CHECK_SVG + '</span>'
      + '<span id="copy-onboard-mcp-label">Copy</span>'
      + '</button></div>'
      + '<p class="onboard-panel-foot">Paste this MCP URL into your agent client — you&#39;ll be prompted to sign in automatically via OAuth 2.1.</p>'
      + '</ui-tabs-panel>'
      + '<ui-tabs-panel value="local" keep-mounted hidden>'
      + '<p class="onboard-panel-desc">For <strong>Pi</strong>, <strong>Claude Code</strong>, and <strong>Codex</strong>:</p>'
      + '<div class="onboard-copy-row">'
      + '<code class="onboard-copy-code mono">npx mcpfs-cli setup</code>'
      + '<button type="button" class="copy-btn" id="copy-onboard-cli" aria-label="Copy CLI setup command">'
      + '<span class="copy-icon-slot">' + COPY_SVG + CHECK_SVG + '</span>'
      + '<span id="copy-onboard-cli-label">Copy</span>'
      + '</button></div>'
      + '<p class="onboard-panel-foot">Mounts <code class="mono">/Volumes/mcpfs/</code> and installs the mcpfs agent skill on your machine.</p>'
      + '</ui-tabs-panel>'
      + '</ui-tabs>'
      + '</ui-dialog-content>'
      + '</ui-dialog>'

      /* Persistent ui-dialog for Add Custom MCP */
      + '<ui-dialog id="custom-dialog">'
      + '<ui-dialog-backdrop hidden></ui-dialog-backdrop>'
      + '<ui-dialog-content initial-focus="#cf-name" hidden>'
      + '<div class="dialog-head">'
      + '<div><ui-dialog-title>Add custom MCP</ui-dialog-title>'
      + '<ui-dialog-description>Connect any remote MCP URL with OAuth, Bearer token, or Cloudflare Access.</ui-dialog-description></div>'
      + '<ui-dialog-close><button type="button" class="btn btn-ghost btn-sm" aria-label="Close">Esc</button></ui-dialog-close>'
      + '</div>'
      + '<div id="custom-dialog-slot"></div>'
      + '</ui-dialog-content>'
      + '</ui-dialog>'

      /* Persistent ui-dialog for Manual OAuth Client */
      + '<ui-dialog id="oauth-dialog">'
      + '<ui-dialog-backdrop hidden></ui-dialog-backdrop>'
      + '<ui-dialog-content initial-focus="#oc-id" hidden>'
      + '<div class="dialog-head">'
      + '<div><ui-dialog-title id="oauth-dialog-title">OAuth client</ui-dialog-title>'
      + '<ui-dialog-description>This upstream MCP server requires a registered OAuth client ID.</ui-dialog-description></div>'
      + '<ui-dialog-close><button type="button" class="btn btn-ghost btn-sm" aria-label="Close">Esc</button></ui-dialog-close>'
      + '</div>'
      + '<div id="oauth-dialog-slot"></div>'
      + '</ui-dialog-content>'
      + '</ui-dialog>'

      + '<div class="toast-host" id="toast-host" aria-live="polite"></div>';

    bindShellListeners();
    renderToast();
    updateAllSlots();
  }

  function bindShellListeners() {
    document.getElementById("open-onboard-btn").addEventListener("click", function() {
      setOverlayOpen("onboard-dialog", true);
    });
    const copyMcpBtn = document.getElementById("copy-onboard-mcp");
    if (copyMcpBtn) copyMcpBtn.addEventListener("click", copyMcpUrl);
    const copyCliBtn = document.getElementById("copy-onboard-cli");
    if (copyCliBtn) copyCliBtn.addEventListener("click", copyCliSetup);

    const accountMenu = document.getElementById("account-menu");
    if (accountMenu) {
      accountMenu.addEventListener("action", function(ev) {
        const value = ev.detail && ev.detail.value;
        if (value === "devices") selectMainTab("devices");
        else if (value === "activity") selectMainTab("activity");
        else if (value === "custom") openCustomDialog();
        else if (value === "sync") syncAll();
        else if (value === "signout") signOut();
      });
    }
    document.getElementById("refresh-activity-btn").addEventListener("click", loadAll);

    const tabs = document.getElementById("main-tabs");
    tabs.addEventListener("valuechange", function(ev) {
      if (ev.detail && ev.detail.value) {
        state.view = ev.detail.value;
        syncUrlQuery();
      }
    });

    const drawer = document.getElementById("app-drawer");
    drawer.addEventListener("openchange", function(ev) {
      if (ev.detail && ev.detail.value === false && state.selectedAppKey) {
        state.selectedAppKey = null;
        state.detailAddOpen = false;
        syncUrlQuery();
      }
    });

    const appsSearch = document.getElementById("apps-search");
    appsSearch.addEventListener("input", function() {
      state.search = appsSearch.value;
      updateAppsSlots();
    });

    const auditSearch = document.getElementById("audit-search");
    auditSearch.addEventListener("input", function() {
      state.auditFilter = auditSearch.value;
      updateActivitySlot();
    });
  }

  function renderToast() {
    const host = document.getElementById("toast-host");
    if (!host) return;
    if (!state.toast) {
      host.innerHTML = "";
      return;
    }
    host.innerHTML = '<div class="toast' + (state.toast.kind === "error" ? " error" : "") + '">'
      + '<span class="toast-dot" aria-hidden="true"></span>'
      + '<span style="flex:1">' + esc(state.toast.text) + '</span>'
      + '<button type="button" class="btn btn-ghost btn-sm" id="dismiss-toast-btn" aria-label="Dismiss">×</button>'
      + '</div>';
    document.getElementById("dismiss-toast-btn").addEventListener("click", function() {
      state.toast = null;
      renderToast();
    });
  }

  function updateAllSlots() {
    if (!state.shellMounted) return;
    const syncItem = document.getElementById("menu-sync-item");
    if (syncItem) {
      if (state.busy) syncItem.setAttribute("aria-disabled", "true");
      else syncItem.removeAttribute("aria-disabled");
    }
    const appsCount = document.getElementById("tab-count-apps");
    const devCount = document.getElementById("tab-count-devices");
    const actCount = document.getElementById("tab-count-activity");
    const menuDevCount = document.getElementById("menu-count-devices");
    if (appsCount) appsCount.textContent = String(state.servers.length);
    if (devCount) devCount.textContent = String(state.sessions.length);
    if (actCount) actCount.textContent = String(state.audit.length);
    if (menuDevCount) menuDevCount.textContent = String(state.sessions.length);
    updateAppsSlots();
    updateDevicesSlot();
    updateActivitySlot();
  }

  function updateAppsSlots() {
    const cards = buildAppCards();
    const catSlot = document.getElementById("cat-list-slot");
    const gridSlot = document.getElementById("apps-grid-slot");
    if (!catSlot || !gridSlot) return;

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

    catSlot.innerHTML = catEntries.map(function(cat) {
      const sel = state.category === cat.id;
      return '<button type="button" class="cat-btn" aria-pressed="' + sel + '" data-cat="' + esc(cat.id) + '">'
        + '<span>' + esc(cat.label) + '</span><small>' + countCat(cat.id) + '</small></button>';
    }).join("");

    catSlot.querySelectorAll("[data-cat]").forEach(function(btn) {
      btn.addEventListener("click", function() {
        state.category = btn.getAttribute("data-cat");
        updateAppsSlots();
      });
    });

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
      let statusBadge = "";
      if (n > 0) {
        if (readyCount === n) {
          statusBadge = '<span class="pill ok"><span class="dot"></span>' + (n === 1 ? "Connected" : n + " accounts") + '</span>';
        } else {
          statusBadge = '<span class="pill warn"><span class="dot"></span>' + (n === 1 ? "Sign in" : readyCount + "/" + n + " ready") + '</span>';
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
        + '<span class="host-text mono">' + esc(card.host) + '</span>'
        + '</div></button>';
    }).join("");

    const showAddCard = !q && (state.category === "all" || state.category === "custom");
    const addCardHtml = showAddCard
      ? '<button type="button" class="app-card add-card" id="grid-add-custom">'
        + '<span class="app-tile neutral">' + PLUG_SVG + '</span>'
        + '<div class="app-card-title">+ Add custom MCP</div>'
        + '<p class="app-card-desc">Connect any remote MCP URL with OAuth, Bearer token, or Cloudflare Access.</p>'
        + '</button>'
      : "";

    const body = shown.length === 0 && !showAddCard
      ? '<div class="grouped"><div class="empty">' + (q ? 'No apps matching "' + esc(state.search) + '".' : "No apps connected here yet.") + '</div></div>'
      : '<div class="apps-grid">' + cardHtml + addCardHtml + '</div>';

    gridSlot.innerHTML = '<div class="panel-head"><h1>' + esc(heading) + '</h1>'
      + '<span class="panel-sub">' + state.servers.length + ' connected instance' + (state.servers.length === 1 ? "" : "s") + '</span></div>'
      + body;

    gridSlot.querySelectorAll("[data-open-app]").forEach(function(el) {
      el.addEventListener("click", function() {
        openAppDetail(el.getAttribute("data-open-app"));
      });
    });
    const gridAdd = document.getElementById("grid-add-custom");
    if (gridAdd) gridAdd.addEventListener("click", function() { openCustomDialog(); });
  }

  function updateDevicesSlot() {
    const slot = document.getElementById("devices-slot");
    if (!slot) return;
    const rows = state.sessions.length === 0
      ? '<div class="empty">No active sessions.</div>'
      : state.sessions.map(function(s) {
          const isCur = s.deviceId === state.deviceId;
          const scopeText = Array.isArray(s.allowedServers) ? "Scoped: " + s.allowedServers.join(", ") : "Full account";
          return '<div class="grouped-row">'
            + '<div class="row-main">'
            + '<div class="row-title"><span>' + esc(s.deviceName) + '</span>'
            + '<span class="pill">' + (s.kind === "web" ? "Web" : "Device") + '</span>'
            + (isCur ? '<span class="pill ok"><span class="dot"></span>Current</span>' : '')
            + '</div>'
            + '<div class="row-sub">' + esc(scopeText) + ' · Signed in ' + esc(relTime(s.createdAt)) + ' · Expires ' + esc(relTime(s.expiresAt)) + '</div>'
            + '</div>'
            + '<div class="row-actions"><button type="button" class="btn btn-danger btn-sm" data-revoke-id="' + esc(s.deviceId) + '" data-revoke-name="' + esc(s.deviceName) + '"' + (state.busy ? " disabled" : "") + '>Revoke</button></div>'
            + '</div>';
        }).join("");
    slot.innerHTML = '<div class="panel-head"><h1>Devices &amp; sessions</h1><span class="panel-sub">' + state.sessions.length + ' active</span></div>'
      + '<div class="grouped">' + rows + '</div>';

    slot.querySelectorAll("[data-revoke-id]").forEach(function(btn) {
      btn.addEventListener("click", function() {
        revokeDevice(btn.getAttribute("data-revoke-id"), btn.getAttribute("data-revoke-name"));
      });
    });
  }

  function updateActivitySlot() {
    const slot = document.getElementById("activity-slot");
    if (!slot) return;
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
            + '<td class="mono num" style="white-space:nowrap">' + esc(relTime(c.at)) + '</td>'
            + '<td>' + esc(dev) + '</td>'
            + '<td class="mono">' + esc(c.server) + '</td>'
            + '<td class="mono">' + esc(c.tool) + '</td>'
            + '<td class="mono num">' + esc(c.durationMs) + 'ms</td>'
            + '<td><span class="pill ' + (c.isError ? "err" : "ok") + '"><span class="dot"></span>' + (c.isError ? "Error" : "OK") + '</span></td>'
            + '</tr>';
        }).join("");
    slot.innerHTML = '<div class="table-wrap"><table><thead><tr><th>Time</th><th>Device</th><th>Server</th><th>Tool</th><th>Duration</th><th>Status</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  /* ---- App Detail Drawer Content ---- */
  function renderDrawerContent() {
    const slot = document.getElementById("drawer-body-slot");
    if (!slot || !state.selectedAppKey) return;
    const cards = buildAppCards();
    const card = cards.find(function(c) { return c.key === state.selectedAppKey; });
    if (!card) return;

    const instancesHtml = card.instances.length === 0
      ? '<div class="grouped" style="margin-bottom:10px"><div class="empty">Not connected yet. Pick a profile name below to connect.</div></div>'
      : card.instances.map(function(srv) {
          const st = srv.status || "ready";
          const pillCls = st === "ready" ? "ok" : st === "error" ? "err" : "warn";
          const pillLabel = st === "ready" ? "Connected" : st === "needs_sign_in" ? "Sign in required" : st === "needs_client" ? "Needs client ID" : "Error";
          const toolsCount = typeof srv.toolsCount === "number" ? srv.toolsCount : 0;
          return '<div class="instance-card">'
            + '<ui-collapsible data-tools-collapsible="' + esc(srv.name) + '">'
            + '<div class="instance-head">'
            + '<div class="row-main">'
            + '<div class="row-title"><span class="mono">' + esc(srv.name) + '</span>'
            + '<span class="pill ' + pillCls + '"><span class="dot"></span>' + pillLabel + '</span>'
            + '</div>'
            + '<div class="row-sub mono">/Volumes/mcpfs/servers/' + esc(srv.name) + '/' + (srv.lastError ? ' · ' + esc(srv.lastError) : '') + '</div>'
            + '</div>'
            + '<div class="row-actions">'
            + '<ui-collapsible-trigger><button type="button" class="btn btn-sm tools-toggle-btn">Tools (' + toolsCount + ') ' + CHEVRON_SVG + '</button></ui-collapsible-trigger>'
            + (st === "needs_sign_in" || st === "needs_client"
                ? '<button type="button" class="btn btn-primary btn-sm" data-drawer-signin="' + esc(srv.name) + '">Sign in</button>'
                : '<button type="button" class="btn btn-sm" data-drawer-sync="1"' + (state.busy ? " disabled" : "") + '>Sync</button>')
            + '<button type="button" class="btn btn-danger btn-sm" data-drawer-disconnect="' + esc(srv.name) + '"' + (state.busy ? " disabled" : "") + '>Disconnect</button>'
            + '</div></div>'
            + '<ui-collapsible-panel hidden data-tools-panel="' + esc(srv.name) + '"><span style="font-size:12px;color:var(--ink-3)">Loading tools…</span></ui-collapsible-panel>'
            + '</ui-collapsible>'
            + '</div>';
        }).join("");

    const df = state.detailForm;
    const addButtonLabel = card.instances.length === 0 ? "+ Connect " + card.title : "+ Add another account / profile";
    const connectFormHtml = state.detailAddOpen
      ? '<div class="connect-box">'
        + '<p class="connect-box-title">' + (card.instances.length === 0 ? "Connect " + esc(card.title) : "Add another " + esc(card.title) + " profile") + '</p>'
        + '<form id="detail-connect-form" data-url="' + esc(card.url) + '">'
        + '<div class="field"><label for="dc-alias">Profile / alias</label>'
        + '<input id="dc-alias" required placeholder="' + esc(card.defaultAlias) + '" value="' + esc(df.alias) + '" />'
        + '<span class="field-hint">Mounted at <code class="mono">/Volumes/mcpfs/servers/' + esc(df.alias || card.defaultAlias) + '/</code></span></div>'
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
        + '<div class="actions" style="justify-content:flex-end;width:100%;margin-top:6px">'
        + (card.instances.length > 0 ? '<button type="button" class="btn btn-sm" id="dc-cancel-btn">Cancel</button>' : '')
        + '<button type="submit" class="btn btn-primary btn-sm"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "Connecting…" : "Connect") + '</button>'
        + '</div></form></div>'
      : '<button type="button" class="btn btn-primary btn-sm" id="dc-open-add">' + esc(addButtonLabel) + '</button>';

    const instNames = new Set(card.instances.map(function(i) { return i.name; }));
    const appCalls = state.audit.filter(function(c) { return instNames.has(c.server); }).slice(0, 8);
    const appActivityHtml = appCalls.length === 0
      ? '<div class="grouped"><div class="empty">No recent calls for this app.</div></div>'
      : '<div class="grouped">' + appCalls.map(function(c) {
          return '<div class="grouped-row"><div class="row-main"><div class="row-title mono">' + esc(c.server + "." + c.tool) + '</div>'
            + '<div class="row-sub num">' + esc(relTime(c.at)) + ' · ' + esc(c.durationMs) + 'ms</div></div>'
            + '<span class="pill ' + (c.isError ? "err" : "ok") + '"><span class="dot"></span>' + (c.isError ? "Error" : "OK") + '</span></div>';
        }).join("") + '</div>';

    slot.innerHTML =
      '<div class="detail-hero">'
      + '<span class="app-tile lg" style="background:' + esc(card.color) + '">' + card.iconSvg + '</span>'
      + '<div style="min-width:0;flex:1">'
      + '<ui-drawer-title>' + esc(card.title) + '</ui-drawer-title>'
      + '<div class="detail-meta">'
      + '<span class="cat-tag">' + esc(CATEGORY_LABELS[card.category] || card.category) + '</span>'
      + '<span class="pill">' + (card.auth === "instant" ? "Instant" : card.auth === "oauth" ? "OAuth 2.1" : "Custom MCP") + '</span>'
      + '</div>'
      + '<ui-drawer-description>' + esc(card.description) + '</ui-drawer-description>'
      + '<div class="detail-url mono">' + esc(card.url) + '</div>'
      + '</div></div>'
      + '<div><h3 class="section-label">Connected profiles (' + card.instances.length + ')</h3>' + instancesHtml + connectFormHtml + '</div>'
      + '<div><h3 class="section-label">Recent activity</h3>' + appActivityHtml + '</div>';

    slot.querySelectorAll("[data-tools-collapsible]").forEach(function(col) {
      const name = col.getAttribute("data-tools-collapsible");
      col.addEventListener("openchange", function(ev) {
        if (ev.detail && ev.detail.value) {
          if (!state.toolsByServer[name]) loadToolsForServer(name);
          else renderToolsPanel(name);
        }
      });
    });
    slot.querySelectorAll("[data-drawer-sync]").forEach(function(btn) {
      btn.addEventListener("click", syncAll);
    });
    slot.querySelectorAll("[data-drawer-signin]").forEach(function(btn) {
      btn.addEventListener("click", function() { signInExisting(btn.getAttribute("data-drawer-signin")); });
    });
    slot.querySelectorAll("[data-drawer-disconnect]").forEach(function(btn) {
      btn.addEventListener("click", function() { disconnectServer(btn.getAttribute("data-drawer-disconnect")); });
    });

    const openAdd = document.getElementById("dc-open-add");
    if (openAdd) {
      openAdd.addEventListener("click", function() {
        state.detailAddOpen = true;
        state.detailForm = {
          alias: suggestAlias(card.defaultAlias, state.servers.map(function(s) { return s.name; })),
          authMode: "oauth",
          bearer: "",
          cfId: "",
          cfSecret: "",
        };
        renderDrawerContent();
        const inp = document.getElementById("dc-alias");
        if (inp) inp.focus();
      });
    }
    const cancelAdd = document.getElementById("dc-cancel-btn");
    if (cancelAdd) {
      cancelAdd.addEventListener("click", function() {
        state.detailAddOpen = false;
        renderDrawerContent();
      });
    }
    const dcAuth = document.getElementById("dc-auth");
    if (dcAuth) {
      dcAuth.addEventListener("change", function() {
        state.detailForm.alias = (document.getElementById("dc-alias") || {}).value || "";
        state.detailForm.authMode = dcAuth.value;
        renderDrawerContent();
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
  }

  /* ---- Custom MCP Dialog Body ---- */
  function renderCustomDialogBody() {
    const slot = document.getElementById("custom-dialog-slot");
    if (!slot) return;
    const f = state.customForm;
    slot.innerHTML =
      (f.cfAccessPrompt ? '<div class="inline-alert error">Protected by Cloudflare Access. Add a Service Token below.</div>' : '')
      + '<form id="custom-form">'
      + '<div class="field"><label for="cf-name">Connection name</label><input id="cf-name" required placeholder="my-server" value="' + esc(f.name) + '" /></div>'
      + '<div class="field"><label for="cf-url">Server URL</label><input id="cf-url" type="url" required placeholder="https://mcp.example.com/mcp" value="' + esc(f.url) + '" /></div>'
      + '<div class="field"><label for="cf-auth">Authentication</label><select id="cf-auth">'
      + '<option value="oauth"' + (f.authMode === "oauth" ? " selected" : "") + '>None / OAuth (automatic)</option>'
      + '<option value="bearer"' + (f.authMode === "bearer" ? " selected" : "") + '>Bearer token</option>'
      + '<option value="cf-access"' + (f.authMode === "cf-access" ? " selected" : "") + '>Cloudflare Access Service Token</option>'
      + '</select></div>'
      + (f.authMode === "bearer"
          ? '<div class="field"><label for="cf-bearer">Bearer token</label><input id="cf-bearer" type="password" required value="' + esc(f.bearer) + '" placeholder="Encrypted at rest" /></div>'
          : '')
      + (f.authMode === "cf-access"
          ? '<div class="field"><label for="cf-id">CF-Access-Client-Id</label><input id="cf-id" required value="' + esc(f.cfId) + '" placeholder="xxxxxxxx.access" /></div>'
            + '<div class="field"><label for="cf-sec">CF-Access-Client-Secret</label><input id="cf-sec" type="password" required value="' + esc(f.cfSecret) + '" placeholder="Service token secret" /></div>'
          : '')
      + '<div class="dialog-foot">'
      + '<ui-dialog-close><button class="btn" type="button">Cancel</button></ui-dialog-close>'
      + '<button class="btn btn-primary" type="submit"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "Connecting…" : "Connect") + '</button>'
      + '</div></form>';

    const cfAuth = document.getElementById("cf-auth");
    if (cfAuth) {
      cfAuth.addEventListener("change", function() {
        state.customForm.name = (document.getElementById("cf-name") || {}).value || "";
        state.customForm.url = (document.getElementById("cf-url") || {}).value || "";
        state.customForm.authMode = cfAuth.value;
        renderCustomDialogBody();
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
  }

  /* ---- Manual OAuth Client Dialog Body ---- */
  function renderOAuthDialogBody() {
    const slot = document.getElementById("oauth-dialog-slot");
    const title = document.getElementById("oauth-dialog-title");
    if (!slot) return;
    const f = state.oauthClientForm;
    if (title) title.textContent = "OAuth client for " + f.server;
    slot.innerHTML =
      '<form id="oauth-client-form">'
      + '<div class="field"><label for="oc-id">Client ID</label><input id="oc-id" required value="' + esc(f.clientId) + '" /></div>'
      + '<div class="field"><label for="oc-sec">Client Secret (optional)</label><input id="oc-sec" type="password" value="' + esc(f.clientSecret) + '" /></div>'
      + '<div class="dialog-foot">'
      + '<ui-dialog-close><button class="btn" type="button">Cancel</button></ui-dialog-close>'
      + '<button class="btn btn-primary" type="submit"' + (state.busy ? " disabled" : "") + '>Continue to sign-in</button>'
      + '</div></form>';

    const ocForm = document.getElementById("oauth-client-form");
    if (ocForm) {
      ocForm.addEventListener("submit", async function(ev) {
        ev.preventDefault();
        const clientId = document.getElementById("oc-id").value.trim();
        const clientSecret = document.getElementById("oc-sec").value.trim();
        state.busy = true;
        renderOAuthDialogBody();
        try {
          const res = await api("POST", "/api/servers/" + encodeURIComponent(f.server) + "/oauth-client", {
            clientId,
            ...(clientSecret ? { clientSecret } : {}),
            returnTo: "/apps",
          });
          if (res.signInUrl) window.location.assign(res.signInUrl);
        } catch (err) {
          showToast("error", err.message);
          state.busy = false;
          renderOAuthDialogBody();
        }
      });
    }
  }

  /* ---- Keyboard Shortcuts ---- */
  function focusAppsSearch() {
    const tabs = document.getElementById("main-tabs");
    if (tabs && state.view !== "apps") {
      state.view = "apps";
      if (tabs.api && typeof tabs.api.select === "function") tabs.api.select("apps");
      else tabs.setAttribute("value", "apps");
    }
    const inp = document.getElementById("apps-search");
    if (inp) inp.focus();
  }

  window.addEventListener("keydown", function(ev) {
    if (!state.authenticated) return;
    const tag = ev.target && ev.target.tagName;
    const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      focusAppsSearch();
      return;
    }
    if (typing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key === "/") {
      ev.preventDefault();
      focusAppsSearch();
    } else if (ev.key === "n") {
      ev.preventDefault();
      openCustomDialog();
    } else if (ev.key === "c") {
      copyMcpUrl();
    }
  });

  function mountApp() {
    if (!state.authenticated) {
      renderAuthScreen();
      return;
    }
    mountAuthenticatedShell();
    loadAll();
  }

  mountApp();
})();
`;
