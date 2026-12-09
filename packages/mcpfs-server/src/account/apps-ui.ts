import { escapeHtml } from "../email-auth";
import { serializeCatalogForClient } from "./apps-catalog";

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
  --card: #fffefb;
  --chrome: #f1eee8;
  --ink: #1e2421;
  --ink-2: #525c57;
  --ink-3: #6a756f;
  --hair: #e4dfd6;
  --accent: #156e61;
  --accent-soft: #156e6114;
  --accent-ink: #ffffff;
  --ok: #15803d;
  --ok-soft: #15803d14;
  --warn: #b45309;
  --warn-soft: #b4530916;
  --err: #b91c1c;
  --err-soft: #b91c1c14;
  --selection: #cbeae4;
  --radius: 10px;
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
    --card: #1b201e;
    --chrome: #242927;
    --ink: #f1f0eb;
    --ink-2: #b5bcb8;
    --ink-3: #8c9691;
    --hair: #2d3431;
    --accent: #4ecbb9;
    --accent-soft: #4ecbb91a;
    --accent-ink: #131615;
    --ok: #4ade80;
    --ok-soft: #4ade801a;
    --warn: #fbbf24;
    --warn-soft: #fbbf241a;
    --err: #f87171;
    --err-soft: #f871711a;
    --selection: #1f544c;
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
  z-index: 20;
  background: color-mix(in srgb, var(--paper) 92%, transparent);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--hair);
}
.topbar-inner {
  max-width: 1040px;
  margin: 0 auto;
  padding: 10px 18px;
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  font-size: 15px;
  letter-spacing: -0.01em;
  text-decoration: none;
  color: var(--ink);
}
.brand-mark {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  background: var(--accent);
  color: var(--accent-ink);
  display: grid;
  place-items: center;
  font-size: 12px;
  font-weight: 800;
}
.user-pill {
  font-size: 13px;
  color: var(--ink-2);
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--chrome);
}
.mcp-copy-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: var(--card);
  border: 1px solid var(--hair);
  border-radius: 8px;
  padding: 4px 6px 4px 10px;
  min-width: 0;
  max-width: 100%;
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
@media (min-width: 860px) {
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
  border-radius: 7px;
  border: 1px solid var(--hair);
  background: var(--card);
  color: var(--ink);
  cursor: pointer;
  white-space: nowrap;
}
.btn:hover:not(:disabled) { background: var(--chrome); }
.btn:disabled { opacity: 0.55; cursor: default; }
.btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
}
.btn-primary:hover:not(:disabled) { filter: brightness(1.06); background: var(--accent); }
.btn-danger { color: var(--err); }
.btn-danger:hover:not(:disabled) { background: var(--err-soft); border-color: color-mix(in srgb, var(--err) 30%, var(--hair)); }
.btn-sm { padding: 4px 8px; font-size: 12px; border-radius: 6px; }

.tabs-bar {
  max-width: 1040px;
  margin: 0 auto;
  padding: 0 18px;
  display: flex;
  align-items: center;
  gap: 4px;
  border-bottom: 1px solid var(--hair);
}
.tab {
  position: relative;
  padding: 9px 12px;
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-2);
  background: transparent;
  border: 0;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tab:hover { color: var(--ink); }
.tab[aria-selected="true"] { color: var(--ink); font-weight: 600; }
.tab[aria-selected="true"]::after {
  content: "";
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: -1px;
  height: 2px;
  background: var(--accent);
  border-radius: 2px;
}
.tab-count {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--chrome);
  color: var(--ink-2);
}

.main {
  max-width: 1040px;
  margin: 0 auto;
  padding: 16px 18px 48px;
}
.notice {
  margin: 0 0 14px;
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  background: var(--ok-soft);
  color: var(--ok);
  border: 1px solid color-mix(in srgb, var(--ok) 25%, transparent);
}
.notice.error {
  background: var(--err-soft);
  color: var(--err);
  border-color: color-mix(in srgb, var(--err) 25%, transparent);
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 18px 0 8px;
  flex-wrap: wrap;
}
.section-head:first-child { margin-top: 2px; }
.section-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--ink-3);
}
.search-input {
  width: 220px;
  max-width: 100%;
  padding: 5px 9px;
  font-size: 13px;
  border: 1px solid var(--hair);
  border-radius: 7px;
  background: var(--card);
}

.list {
  background: var(--card);
  border: 1px solid var(--hair);
  border-radius: var(--radius);
  overflow: hidden;
}
.row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  border-top: 1px solid var(--hair);
}
.row:first-child { border-top: 0; }
.row-main { flex: 1 1 auto; min-width: 0; }
.row-title {
  display: flex;
  align-items: center;
  gap: 8px;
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
.row-actions { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; }

.badge-tile {
  width: 32px;
  height: 32px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  font-size: 11px;
  font-weight: 700;
  color: #fff;
  flex-shrink: 0;
  letter-spacing: 0.02em;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--chrome);
  color: var(--ink-2);
}
.pill.ok { background: var(--ok-soft); color: var(--ok); }
.pill.warn { background: var(--warn-soft); color: var(--warn); }
.pill.err { background: var(--err-soft); color: var(--err); }
.dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; }

.catalog-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 10px;
}
.catalog-card {
  background: var(--card);
  border: 1px solid var(--hair);
  border-radius: var(--radius);
  padding: 12px 13px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.catalog-top {
  display: flex;
  align-items: center;
  gap: 10px;
}
.catalog-meta { flex: 1 1 auto; min-width: 0; }
.catalog-name { font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 6px; }
.catalog-host { font-size: 11px; color: var(--ink-3); }
.catalog-desc { font-size: 12.5px; color: var(--ink-2); line-height: 1.4; margin: 0; flex: 1 1 auto; }
.catalog-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }

.table-wrap {
  background: var(--card);
  border: 1px solid var(--hair);
  border-radius: var(--radius);
  overflow-x: auto;
}
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th {
  text-align: left;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ink-3);
  padding: 8px 12px;
  border-bottom: 1px solid var(--hair);
}
td {
  padding: 8px 12px;
  border-top: 1px solid var(--hair);
  vertical-align: middle;
}
tr:first-child td { border-top: 0; }

.empty {
  padding: 20px 14px;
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
  max-width: 390px;
  background: var(--card);
  border: 1px solid var(--hair);
  border-radius: 14px;
  padding: 24px;
}
.auth-card h1 { margin: 10px 0 4px; font-size: 20px; letter-spacing: -0.02em; }
.auth-card p { margin: 0 0 16px; font-size: 13.5px; color: var(--ink-2); line-height: 1.45; }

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
  z-index: 40;
  background: rgba(0, 0, 0, 0.45);
  display: grid;
  place-items: center;
  padding: 16px;
}
.modal {
  width: 100%;
  max-width: 440px;
  background: var(--card);
  border: 1px solid var(--hair);
  border-radius: 12px;
  padding: 18px 20px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.25);
}
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}
.modal-head h2 { margin: 0; font-size: 16px; }
.modal-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.kbd {
  font-size: 10.5px;
  padding: 1px 5px;
  border: 1px solid var(--hair);
  border-radius: 4px;
  color: var(--ink-3);
  background: var(--chrome);
}
`;

const APPS_CLIENT_JS = `
(function() {
  const boot = JSON.parse(document.getElementById("mcpfs-boot").textContent || "{}");
  const root = document.getElementById("root");
  const state = {
    authenticated: Boolean(boot.authenticated),
    username: boot.username || null,
    deviceId: boot.deviceId || null,
    mcpUrl: boot.mcpUrl || null,
    tab: boot.initialTab || "apps",
    notice: boot.initialConnected
      ? { kind: "ok", text: "Connected " + boot.initialConnected + " — tools synced and ready." }
      : boot.initialError
        ? { kind: "error", text: boot.initialError }
        : null,
    servers: [],
    sessions: [],
    audit: [],
    loading: false,
    busy: false,
    copied: false,
    search: "",
    auditFilter: "",
    modal: null,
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

  function hostOf(rawUrl) {
    try { return new URL(rawUrl).host; } catch { return rawUrl; }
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

  async function loadAll() {
    if (!state.authenticated) return;
    state.loading = true;
    render();
    try {
      const [srvRes, sessRes, auditRes] = await Promise.all([
        api("GET", "/api/servers"),
        api("GET", "/api/sessions"),
        api("GET", "/api/audit?limit=50"),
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

  function setTab(next) {
    state.tab = next;
    const u = new URL(window.location.href);
    if (next === "apps") u.searchParams.delete("tab");
    else u.searchParams.set("tab", next);
    history.replaceState(null, "", u.pathname + u.search);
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
      state.notice = { kind: "ok", text: "Connected " + name + "." };
      await loadAll();
    } catch (err) {
      if (err.code === "cloudflare_access_required") {
        state.modal = "custom";
        state.customForm.name = name;
        state.customForm.url = url;
        state.customForm.authMode = "cf-access";
        state.customForm.cfAccessPrompt = true;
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
      state.notice = { kind: "ok", text: "Disconnected " + name + "." };
      await loadAll();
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
        + '<p>Connect your MCP servers once and use them from Claude, Grokbot, Managed Agents, or your terminal.</p>'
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
        + '<button class="btn btn-primary" type="submit"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "Verifying…" : "Verify & sign in") + '</button>'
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

  function renderAppsTab() {
    const q = state.search.trim().toLowerCase();
    const connectedNames = new Set(state.servers.map(function(s) { return s.name; }));
    const catalogByName = new Map(boot.catalog.map(function(c) { return [c.name, c]; }));

    const connectedRows = state.servers.length === 0
      ? '<div class="empty">No MCP apps connected yet — pick one from the catalog below or add a custom MCP.</div>'
      : state.servers.map(function(srv) {
          const cat = catalogByName.get(srv.name);
          const badge = cat ? cat.badge : srv.name.slice(0, 2).toUpperCase();
          const color = cat ? cat.color : "#156e61";
          const st = srv.status || "ready";
          const pillCls = st === "ready" ? "ok" : st === "error" ? "err" : "warn";
          const pillLabel = st === "ready" ? "Connected" : st === "needs_sign_in" ? "Sign in required" : st === "needs_client" ? "Needs client ID" : "Error";
          const toolLabel = typeof srv.toolsCount === "number" ? srv.toolsCount + " tool" + (srv.toolsCount === 1 ? "" : "s") : "";
          return '<div class="row">'
            + '<div class="badge-tile" style="background:' + esc(color) + '">' + esc(badge) + '</div>'
            + '<div class="row-main">'
            + '<div class="row-title"><span>' + esc(cat ? cat.title : srv.name) + '</span>'
            + '<span class="pill ' + pillCls + '"><span class="dot"></span>' + pillLabel + '</span>'
            + (toolLabel ? '<span class="pill">' + esc(toolLabel) + '</span>' : '')
            + '</div>'
            + '<div class="row-sub mono">' + esc(srv.name) + ' · ' + esc(hostOf(srv.url)) + (srv.lastError ? ' · ' + esc(srv.lastError) : '') + '</div>'
            + '</div>'
            + '<div class="row-actions">'
            + (st === "needs_sign_in" || st === "needs_client"
                ? '<button class="btn btn-primary btn-sm" data-action="signin-srv" data-name="' + esc(srv.name) + '">Sign in</button>'
                : '<button class="btn btn-sm" data-action="sync-all"' + (state.busy ? " disabled" : "") + '>Sync</button>')
            + '<button class="btn btn-danger btn-sm" data-action="disconnect-srv" data-name="' + esc(srv.name) + '"' + (state.busy ? " disabled" : "") + '>Disconnect</button>'
            + '</div></div>';
        }).join("");

    const filteredCatalog = boot.catalog.filter(function(item) {
      if (!q) return true;
      return (item.title + " " + item.name + " " + item.description + " " + item.host).toLowerCase().includes(q);
    });

    const catalogCards = filteredCatalog.map(function(item) {
      const isConnected = connectedNames.has(item.name);
      return '<div class="catalog-card">'
        + '<div class="catalog-top">'
        + '<div class="badge-tile" style="background:' + esc(item.color) + '">' + esc(item.badge) + '</div>'
        + '<div class="catalog-meta"><div class="catalog-name">' + esc(item.title) + '</div><div class="catalog-host mono">' + esc(item.host) + '</div></div>'
        + '</div>'
        + '<p class="catalog-desc">' + esc(item.description) + '</p>'
        + '<div class="catalog-foot">'
        + '<span class="pill">' + (item.auth === "instant" ? "Instant" : "OAuth") + '</span>'
        + (isConnected
            ? '<span class="pill ok"><span class="dot"></span>Connected</span>'
            : '<button class="btn btn-primary btn-sm" data-action="connect-catalog" data-name="' + esc(item.name) + '" data-url="' + esc(item.url) + '"' + (state.busy ? " disabled" : "") + '>Connect</button>')
        + '</div></div>';
    }).join("");

    return '<div class="section-head"><h2 class="section-title">Connected apps (' + state.servers.length + ')</h2></div>'
      + '<div class="list">' + connectedRows + '</div>'
      + '<div class="section-head"><h2 class="section-title">MCP Catalog</h2>'
      + '<input id="catalog-search" class="search-input" type="search" placeholder="Filter apps… (/)" value="' + esc(state.search) + '" /></div>'
      + '<div class="catalog-grid">' + (catalogCards || '<div class="empty">No matching apps.</div>') + '</div>';
  }

  function renderDevicesTab() {
    const rows = state.sessions.length === 0
      ? '<div class="empty">No active sessions.</div>'
      : state.sessions.map(function(s) {
          const isCur = s.deviceId === state.deviceId;
          const scopeText = Array.isArray(s.allowedServers) ? "Scoped: " + s.allowedServers.join(", ") : "Full account";
          return '<div class="row">'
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
    return '<div class="section-head"><h2 class="section-title">Active devices &amp; sessions (' + state.sessions.length + ')</h2></div><div class="list">' + rows + '</div>';
  }

  function renderActivityTab() {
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
    return '<div class="section-head"><h2 class="section-title">Recent tool calls (metadata only)</h2>'
      + '<div class="actions"><input id="audit-search" class="search-input" type="search" placeholder="Filter activity…" value="' + esc(state.auditFilter) + '" />'
      + '<button class="btn btn-sm" data-action="refresh-all"' + (state.loading ? " disabled" : "") + '>Refresh</button></div></div>'
      + '<div class="table-wrap"><table><thead><tr><th>Time</th><th>Device</th><th>Server</th><th>Tool</th><th>Duration</th><th>Status</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function renderModal() {
    if (state.modal === "custom") {
      const f = state.customForm;
      return '<div class="modal-backdrop" data-action="close-modal"><div class="modal" onclick="event.stopPropagation()">'
        + '<div class="modal-head"><h2>Add custom MCP</h2><button class="btn btn-sm" data-action="close-modal">Esc</button></div>'
        + (f.cfAccessPrompt ? '<div class="notice error">This MCP server is protected by Cloudflare Access. Add a Service Token below.</div>' : '')
        + '<form id="custom-form">'
        + '<div class="field"><label for="cf-name">Name</label><input id="cf-name" required placeholder="linear" value="' + esc(f.name) + '" /></div>'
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
      return '<div class="modal-backdrop" data-action="close-modal"><div class="modal" onclick="event.stopPropagation()">'
        + '<div class="modal-head"><h2>OAuth client for ' + esc(f.server) + '</h2><button class="btn btn-sm" data-action="close-modal">Esc</button></div>'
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
    const noticeHtml = state.notice
      ? '<div class="notice' + (state.notice.kind === "error" ? " error" : "") + '"><span>' + esc(state.notice.text) + '</span><button class="btn btn-sm" data-action="clear-notice">Dismiss</button></div>'
      : "";
    const content = state.tab === "devices" ? renderDevicesTab() : state.tab === "activity" ? renderActivityTab() : renderAppsTab();
    root.innerHTML = '<header class="topbar"><div class="topbar-inner">'
      + '<a class="brand" href="/apps"><span class="brand-mark">m</span><span>mcpfs</span></a>'
      + '<span class="user-pill">@' + esc(state.username) + '</span>'
      + (state.mcpUrl
          ? '<div class="mcp-copy-wrap" title="Paste into Claude, Grokbot, or Managed Agents">'
            + '<span class="mcp-copy-url mono">' + esc(state.mcpUrl) + '</span>'
            + '<span class="mcp-copy-hint">Paste into Claude, Grokbot, or Managed Agents</span>'
            + '<button class="btn btn-sm" data-action="copy-mcp">' + (state.copied ? "Copied" : "Copy") + '</button></div>'
          : '')
      + '<div class="spacer"></div>'
      + '<div class="actions">'
      + '<button class="btn btn-sm" data-action="sync-all"' + (state.busy ? " disabled" : "") + '>Sync all</button>'
      + '<button class="btn btn-primary btn-sm" data-action="open-custom">+ Add custom MCP</button>'
      + '<button class="btn btn-sm" data-action="sign-out">Sign out</button>'
      + '</div></div></header>'
      + '<nav class="tabs-bar" role="tablist">'
      + '<button class="tab" role="tab" aria-selected="' + (state.tab === "apps") + '" data-tab="apps">Apps <span class="tab-count">' + state.servers.length + '</span></button>'
      + '<button class="tab" role="tab" aria-selected="' + (state.tab === "devices") + '" data-tab="devices">Devices <span class="tab-count">' + state.sessions.length + '</span></button>'
      + '<button class="tab" role="tab" aria-selected="' + (state.tab === "activity") + '" data-tab="activity">Activity <span class="tab-count">' + state.audit.length + '</span></button>'
      + '</nav>'
      + '<main class="main">' + noticeHtml + content + '</main>'
      + renderModal();
    bindEvents();
  }

  function bindEvents() {
    root.querySelectorAll("[data-tab]").forEach(function(el) {
      el.addEventListener("click", function() { setTab(el.getAttribute("data-tab")); });
    });
    root.querySelectorAll("[data-action]").forEach(function(el) {
      el.addEventListener("click", function(ev) {
        const act = el.getAttribute("data-action");
        if (act === "copy-mcp") copyMcpUrl();
        else if (act === "sync-all") syncAll();
        else if (act === "refresh-all") loadAll();
        else if (act === "sign-out") signOut();
        else if (act === "clear-notice") { state.notice = null; render(); }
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
        else if (act === "connect-catalog") connectServer(el.getAttribute("data-name"), el.getAttribute("data-url"));
        else if (act === "disconnect-srv") disconnectServer(el.getAttribute("data-name"));
        else if (act === "signin-srv") signInExisting(el.getAttribute("data-name"));
        else if (act === "revoke-device") revokeDevice(el.getAttribute("data-id"), el.getAttribute("data-name"));
        else if (act === "back-email") { state.authStep = "email"; state.notice = null; render(); }
      });
    });

    const catSearch = document.getElementById("catalog-search");
    if (catSearch) {
      catSearch.addEventListener("input", function() {
        state.search = catSearch.value;
        const pos = catSearch.selectionStart;
        render();
        const next = document.getElementById("catalog-search");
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
          } else if (res.redirectUrl) {
            window.location.assign(res.redirectUrl);
            return;
          } else {
            window.location.assign("/apps");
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
    if (ev.key === "Escape" && state.modal) { state.modal = null; render(); return; }
    if (typing || !state.authenticated || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key === "/" && state.tab === "apps") {
      ev.preventDefault();
      const inp = document.getElementById("catalog-search");
      if (inp) inp.focus();
    } else if (ev.key === "1") setTab("apps");
    else if (ev.key === "2") setTab("devices");
    else if (ev.key === "3") setTab("activity");
    else if (ev.key === "n") {
      ev.preventDefault();
      state.modal = "custom";
      render();
      const inp = document.getElementById("cf-name");
      if (inp) inp.focus();
    } else if (ev.key === "c") copyMcpUrl();
  });

  render();
  if (state.authenticated) loadAll();
})();
`;
