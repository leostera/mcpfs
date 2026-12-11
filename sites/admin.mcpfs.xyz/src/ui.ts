function encodeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SHARED_CSS = `
:root {
  --bg: #fafafa;
  --surface: #ffffff;
  --surface-2: #f4f4f5;
  --fg: #09090b;
  --muted: #52525b;
  --subtle: #71717a;
  --border: #e4e4e7;
  --accent: #0f766e;
  --accent-bg: rgba(15, 118, 110, 0.1);
  --danger: #dc2626;
  --danger-bg: rgba(220, 38, 38, 0.08);
  --warn: #b45309;
  --warn-bg: rgba(180, 83, 9, 0.1);
  --font: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #09090b;
    --surface: #111114;
    --surface-2: #18181b;
    --fg: #fafafa;
    --muted: #a1a1aa;
    --subtle: #71717a;
    --border: #27272a;
    --accent: #2dd4bf;
    --accent-bg: rgba(45, 212, 191, 0.12);
    --danger: #f87171;
    --danger-bg: rgba(248, 113, 113, 0.12);
    --warn: #fbbf24;
    --warn-bg: rgba(251, 191, 36, 0.12);
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); font-family: var(--font); font-size: 13px; line-height: 1.45; }
button, input, textarea, select { font: inherit; color: inherit; }
button { cursor: pointer; }
.mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.btn { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); color: var(--fg); font-size: 12px; font-weight: 500; transition: background 120ms ease, border-color 120ms ease; }
.btn:hover:not(:disabled) { background: var(--surface-2); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-primary { background: var(--fg); color: var(--bg); border-color: var(--fg); }
.btn-primary:hover:not(:disabled) { opacity: 0.9; background: var(--fg); }
.btn-accent { background: var(--accent-bg); color: var(--accent); border-color: transparent; }
.btn-danger { background: var(--danger-bg); color: var(--danger); border-color: transparent; }
.btn-sm { padding: 3px 8px; font-size: 11.5px; }
.badge { display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; font-family: var(--mono); }
.badge-ok { background: var(--accent-bg); color: var(--accent); }
.badge-warn { background: var(--warn-bg); color: var(--warn); }
.badge-err { background: var(--danger-bg); color: var(--danger); }
.badge-muted { background: var(--surface-2); color: var(--muted); }
`;

export function renderLoginPage(opts: { readonly configured: boolean }): string {
  const banner = opts.configured
    ? ""
    : `<div class="err">ADMIN_EMAILS is not configured on this worker.</div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>mcpfs admin · Sign in</title>
<style>
${SHARED_CSS}
body { min-height: 100vh; display: grid; place-items: center; padding: 20px; }
.card { width: 100%; max-width: 360px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 24px; }
.brand { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px; margin-bottom: 16px; }
.dot { width: 10px; height: 10px; border-radius: 3px; background: var(--accent); }
h1 { margin: 0 0 16px; font-size: 17px; font-weight: 600; letter-spacing: -0.02em; }
label { display: block; font-size: 12px; font-weight: 500; color: var(--muted); margin-bottom: 6px; }
input { width: 100%; padding: 8px 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg); margin-bottom: 12px; }
input:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
.row { display: flex; gap: 8px; }
.row .btn { flex: 1; justify-content: center; padding: 8px 12px; }
.err { margin-bottom: 12px; padding: 8px 10px; border-radius: 7px; background: var(--danger-bg); color: var(--danger); font-size: 12px; }
.ok { margin-bottom: 12px; padding: 8px 10px; border-radius: 7px; background: var(--accent-bg); color: var(--accent); font-size: 12px; }
.hidden { display: none; }
</style>
</head>
<body>
  <main class="card">
    <div class="brand"><span class="dot"></span>mcpfs admin</div>
    <h1>Sign in</h1>
    ${banner}
    <div id="msg" class="hidden"></div>
    <form id="email-form">
      <label for="email">Admin email</label>
      <input id="email" type="email" autocomplete="email" placeholder="you@domain.com" required />
      <div class="row"><button class="btn btn-primary" type="submit" id="send-btn">Send code</button></div>
    </form>
    <form id="code-form" class="hidden">
      <label for="code">6-digit code</label>
      <input id="code" class="mono" inputmode="numeric" autocomplete="one-time-code" placeholder="000000" maxlength="8" required />
      <div class="row">
        <button class="btn" type="button" id="back-btn">Back</button>
        <button class="btn btn-primary" type="submit" id="verify-btn">Verify</button>
      </div>
    </form>
  </main>
<script>
const emailForm = document.getElementById("email-form");
const codeForm = document.getElementById("code-form");
const emailInput = document.getElementById("email");
const codeInput = document.getElementById("code");
const msgEl = document.getElementById("msg");
const sendBtn = document.getElementById("send-btn");
const verifyBtn = document.getElementById("verify-btn");
const backBtn = document.getElementById("back-btn");

function showMsg(kind, text) {
  msgEl.className = kind;
  msgEl.textContent = text;
}

emailForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  sendBtn.disabled = true;
  msgEl.className = "hidden";
  try {
    const res = await fetch("/api/auth/request", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
      body: JSON.stringify({ email: emailInput.value.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showMsg("err", data.error || "Failed to send code");
      return;
    }
    showMsg("ok", "If this email is allowlisted, a 6-digit code was sent.");
    emailForm.classList.add("hidden");
    codeForm.classList.remove("hidden");
    codeInput.focus();
  } catch (err) {
    showMsg("err", String(err));
  } finally {
    sendBtn.disabled = false;
  }
});

backBtn.addEventListener("click", () => {
  codeForm.classList.add("hidden");
  emailForm.classList.remove("hidden");
  msgEl.className = "hidden";
  emailInput.focus();
});

codeForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  verifyBtn.disabled = true;
  msgEl.className = "hidden";
  try {
    const res = await fetch("/api/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
      body: JSON.stringify({ email: emailInput.value.trim(), code: codeInput.value.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showMsg("err", data.error || "Invalid code");
      return;
    }
    location.reload();
  } catch (err) {
    showMsg("err", String(err));
  } finally {
    verifyBtn.disabled = false;
  }
});
</script>
</body>
</html>`;
}

export function renderDashboardPage(opts: { readonly email: string }): string {
  const safeEmail = encodeHtmlText(opts.email);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>mcpfs admin</title>
<style>
${SHARED_CSS}
.topbar { position: sticky; top: 0; z-index: 10; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 18px; background: var(--surface); border-bottom: 1px solid var(--border); }
.brand { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 13.5px; }
.dot { width: 9px; height: 9px; border-radius: 3px; background: var(--accent); }
.controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.seg { display: inline-flex; border: 1px solid var(--border); border-radius: 7px; overflow: hidden; background: var(--bg); }
.seg button { border: 0; background: transparent; padding: 4px 9px; font-size: 12px; font-family: var(--mono); color: var(--muted); }
.seg button.active { background: var(--fg); color: var(--bg); font-weight: 600; }
.wrap { max-width: 1360px; margin: 0 auto; padding: 16px 18px 40px; display: grid; gap: 14px; }
.notice { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--warn-bg); color: var(--warn); font-size: 12px; display: none; }
.notice.show { display: block; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 10px; }
.kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 9px; padding: 12px 14px; }
.kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--subtle); font-weight: 600; }
.kpi-val { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; margin-top: 2px; font-family: var(--mono); font-variant-numeric: tabular-nums; }
.kpi-val.is-empty { font-size: 16px; font-weight: 500; color: var(--subtle); padding-top: 6px; }
.kpi-sub { font-size: 11.5px; color: var(--muted); margin-top: 2px; font-family: var(--mono); }
.grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 14px; }
.panel { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; }
.panel-hd { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--border); }
.panel-title { font-size: 12.5px; font-weight: 600; }
.panel-meta { font-size: 11.5px; color: var(--subtle); font-family: var(--mono); }
.panel-body { padding: 12px 14px; overflow-x: auto; }
.panel-body.tight { padding: 0; }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th { text-align: left; font-size: 11px; font-weight: 600; color: var(--subtle); text-transform: uppercase; letter-spacing: 0.03em; padding: 7px 12px; border-bottom: 1px solid var(--border); background: var(--surface-2); white-space: nowrap; }
td { padding: 7px 12px; border-bottom: 1px solid var(--border); vertical-align: middle; }
tr:last-child td { border-bottom: 0; }
td.num, th.num { text-align: right; font-family: var(--mono); font-variant-numeric: tabular-nums; }
.empty { padding: 24px 14px; color: var(--subtle); font-size: 12px; font-family: var(--mono); text-align: center; }
.chart-wrap { width: 100%; height: 170px; display: flex; align-items: center; justify-content: center; }
.legend { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px; font-size: 11.5px; color: var(--muted); font-family: var(--mono); }
.legend-item { display: inline-flex; align-items: center; gap: 5px; }
.swatch { width: 9px; height: 9px; border-radius: 2px; }
.sql-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
.chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border); background: var(--bg); font-size: 11.5px; }
.chip:hover { border-color: var(--accent); }
.chip-del { border: 0; background: transparent; color: var(--subtle); padding: 0 2px; font-size: 12px; line-height: 1; }
.chip-del:hover { color: var(--danger); }
textarea#sql-input { width: 100%; min-height: 112px; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); font-family: var(--mono); font-size: 12px; resize: vertical; }
textarea#sql-input:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
.sql-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
.save-row { display: flex; align-items: center; gap: 6px; }
.save-row input { padding: 4px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); font-size: 12px; width: 180px; }
.lead-tabs { display: inline-flex; gap: 4px; }
.lead-tabs button { border: 1px solid var(--border); background: var(--bg); padding: 2px 8px; border-radius: 5px; font-size: 11.5px; color: var(--muted); }
.lead-tabs button.active { background: var(--fg); color: var(--bg); border-color: var(--fg); }
.kbd { padding: 1px 5px; border: 1px solid var(--border); border-radius: 4px; font-family: var(--mono); font-size: 10.5px; color: var(--subtle); }
.err-text { color: var(--danger); font-size: 12px; font-family: var(--mono); margin-top: 8px; }
@media (max-width: 600px) {
  .grid-2 { grid-template-columns: 1fr; }
}
</style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span class="dot"></span>
      <span>mcpfs admin</span>
      <span class="badge badge-muted">${safeEmail}</span>
    </div>
    <div class="controls">
      <div class="seg" id="window-seg" role="group" aria-label="Time window">
        <button data-win="1h">1h</button>
        <button data-win="24h" class="active">24h</button>
        <button data-win="7d">7d</button>
        <button data-win="30d">30d</button>
        <button data-win="90d">90d</button>
      </div>
      <button class="btn" id="refresh-btn" title="Refresh (r)">Refresh <span class="kbd">r</span></button>
      <span class="panel-meta" id="cache-meta"></span>
      <button class="btn" id="logout-btn">Sign out</button>
    </div>
  </header>

  <main class="wrap">
    <div id="analytics-notice" class="notice"></div>

    <section class="kpis" id="kpis">
      <div class="kpi"><div class="kpi-label">Admitted accounts</div><div class="kpi-val is-empty" id="kpi-admitted">No data</div><div class="kpi-sub" id="kpi-admitted-sub">—</div></div>
      <div class="kpi"><div class="kpi-label">Today's cap</div><div class="kpi-val is-empty" id="kpi-today">No data</div><div class="kpi-sub" id="kpi-today-sub">—</div></div>
      <div class="kpi"><div class="kpi-label">Waitlisted</div><div class="kpi-val is-empty" id="kpi-waitlist">No data</div><div class="kpi-sub" id="kpi-waitlist-sub">—</div></div>
      <div class="kpi"><div class="kpi-label">Accounts created</div><div class="kpi-val is-empty" id="kpi-created">No data</div><div class="kpi-sub" id="kpi-created-sub">—</div></div>
      <div class="kpi"><div class="kpi-label">Site + app views</div><div class="kpi-val is-empty" id="kpi-views">No data</div><div class="kpi-sub" id="kpi-views-sub">—</div></div>
      <div class="kpi"><div class="kpi-label">Tool &amp; code runs</div><div class="kpi-val is-empty" id="kpi-tools">No data</div><div class="kpi-sub" id="kpi-tools-sub">—</div></div>
    </section>

    <section class="panel">
      <div class="panel-hd">
        <span class="panel-title">Activity over time</span>
        <span class="panel-meta" id="chart-meta">mcpfs_events</span>
      </div>
      <div class="panel-body">
        <div id="chart" class="chart-wrap"></div>
        <div class="legend" id="chart-legend"></div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-hd">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <span class="panel-title">Signup gate &amp; waitlist</span>
          <div class="lead-tabs" id="lead-tabs">
            <button data-status="all" class="active">All</button>
            <button data-status="waitlisted">Waitlisted</button>
            <button data-status="admitted">Admitted</button>
            <button data-status="blocked">Blocked</button>
          </div>
        </div>
        <span class="panel-meta" id="leads-meta"></span>
      </div>
      <div class="panel-body tight" id="leads-table"></div>
    </section>

    <section class="grid-2">
      <div class="panel">
        <div class="panel-hd"><span class="panel-title">Signup funnel</span><span class="panel-meta">username_check · signup_attempt · account_created</span></div>
        <div class="panel-body tight" id="funnel-table"></div>
      </div>
      <div class="panel">
        <div class="panel-hd"><span class="panel-title">Event summary</span><span class="panel-meta">mcpfs_events</span></div>
        <div class="panel-body tight" id="summary-table"></div>
      </div>
      <div class="panel">
        <div class="panel-hd"><span class="panel-title">Top MCP tools</span><span class="panel-meta">tool_call</span></div>
        <div class="panel-body tight" id="tools-table"></div>
      </div>
      <div class="panel">
        <div class="panel-hd"><span class="panel-title">Pages &amp; routes</span><span class="panel-meta">site_view · app_page_view</span></div>
        <div class="panel-body tight" id="pages-table"></div>
      </div>
      <div class="panel">
        <div class="panel-hd"><span class="panel-title">Feature &amp; sync activity</span><span class="panel-meta">feature_use · server_lifecycle · sync_run</span></div>
        <div class="panel-body tight" id="features-table"></div>
      </div>
      <div class="panel">
        <div class="panel-hd"><span class="panel-title">Guards &amp; rate limits</span><span class="panel-meta">guard_event</span></div>
        <div class="panel-body tight" id="guards-table"></div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-hd">
        <span class="panel-title">SQL explorer (read-only · mcpfs_events)</span>
        <span class="panel-meta" id="sql-meta"><span class="kbd">/</span> focus · <span class="kbd">⌘↵</span> run</span>
      </div>
      <div class="panel-body">
        <div class="sql-chips" id="sql-chips"></div>
        <textarea id="sql-input" spellcheck="false"></textarea>
        <div class="sql-bar">
          <div style="display:flex;gap:8px;align-items:center;">
            <button class="btn btn-primary" id="run-sql-btn">Run SQL</button>
            <button class="btn" id="copy-json-btn" disabled>Copy JSON</button>
            <span class="panel-meta" id="sql-status"></span>
          </div>
          <div class="save-row">
            <input id="save-name" type="text" placeholder="Save query as..." maxlength="80" />
            <button class="btn" id="save-sql-btn">Save</button>
          </div>
        </div>
        <div id="sql-error" class="err-text"></div>
      </div>
      <div class="panel-body tight" id="sql-result"></div>
    </section>
  </main>

<script>
const state = {
  window: "24h",
  leadStatus: "all",
  lastSqlResult: null,
  queries: [],
};

const SERIES_COLORS = {
  account_created: "#10b981",
  signup_attempt: "#f59e0b",
  site_view: "#3b82f6",
  app_page_view: "#8b5cf6",
  tool_call: "#ec4899",
};

function fmtNum(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v ?? "");
  return Math.round(n) === n ? n.toLocaleString() : n.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

function esc(v) {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function api(path, opts = {}) {
  const headers = Object.assign({ "X-Requested-With": "fetch" }, opts.headers || {});
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  if (res.status === 401) {
    location.reload();
    throw new Error("Unauthorized");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

function setKpi(valId, subId, value, sub, hasData) {
  const valEl = document.getElementById(valId);
  const subEl = document.getElementById(subId);
  if (!hasData) {
    valEl.textContent = "No data";
    valEl.classList.add("is-empty");
    subEl.textContent = sub || "—";
    return;
  }
  valEl.textContent = value;
  valEl.classList.remove("is-empty");
  subEl.textContent = sub || "";
}

function renderSimpleTable(el, rows, cols) {
  if (!rows || rows.length === 0) {
    el.innerHTML = '<div class="empty">No data</div>';
    return;
  }
  const keys = cols || Object.keys(rows[0]);
  const head = keys.map((k) => {
    const isNum = typeof rows[0][k] === "number";
    return '<th class="' + (isNum ? "num" : "") + '">' + esc(k) + "</th>";
  }).join("");
  const body = rows.map((row) => {
    const cells = keys.map((k) => {
      const val = row[k];
      const isNum = typeof val === "number";
      return '<td class="' + (isNum ? "num" : "mono") + '">' + esc(isNum ? fmtNum(val) : (val ?? "")) + "</td>";
    }).join("");
    return "<tr>" + cells + "</tr>";
  }).join("");
  el.innerHTML = "<table><thead><tr>" + head + "</tr></thead><tbody>" + body + "</tbody></table>";
}

function renderChart(rows) {
  const wrap = document.getElementById("chart");
  const legend = document.getElementById("chart-legend");
  if (!rows || rows.length === 0) {
    wrap.innerHTML = '<div class="empty">No data</div>';
    legend.innerHTML = "";
    return;
  }
  const buckets = Array.from(new Set(rows.map((r) => String(r.bucket)))).sort();
  const events = Array.from(new Set(rows.map((r) => String(r.event))));
  const byBucket = new Map();
  for (const b of buckets) byBucket.set(b, {});
  for (const r of rows) {
    const entry = byBucket.get(String(r.bucket));
    if (entry) entry[String(r.event)] = Number(r.total) || 0;
  }
  let maxStack = 1;
  for (const b of buckets) {
    const entry = byBucket.get(b);
    let sum = 0;
    for (const ev of events) sum += entry[ev] || 0;
    if (sum > maxStack) maxStack = sum;
  }

  const W = 900;
  const H = 160;
  const padL = 36;
  const padR = 10;
  const padT = 10;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const barStep = plotW / Math.max(1, buckets.length);
  const barW = Math.max(3, Math.min(28, barStep * 0.72));

  let rects = "";
  buckets.forEach((b, idx) => {
    const entry = byBucket.get(b);
    const x = padL + idx * barStep + (barStep - barW) / 2;
    let yCursor = padT + plotH;
    for (const ev of events) {
      const val = entry[ev] || 0;
      if (val <= 0) continue;
      const h = (val / maxStack) * plotH;
      yCursor -= h;
      const color = SERIES_COLORS[ev] || "#64748b";
      rects += '<rect x="' + x.toFixed(1) + '" y="' + yCursor.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(1, h).toFixed(1) + '" rx="1.5" fill="' + color + '"><title>' + esc(b + " · " + ev + ": " + fmtNum(val)) + "</title></rect>";
    }
  });

  const firstLabel = buckets[0] ? buckets[0].slice(5, 16).replace("T", " ") : "";
  const lastLabel = buckets[buckets.length - 1] ? buckets[buckets.length - 1].slice(5, 16).replace("T", " ") : "";
  wrap.innerHTML =
    '<svg viewBox="0 0 ' + W + " " + H + '" width="100%" height="100%" preserveAspectRatio="none">' +
    '<line x1="' + padL + '" y1="' + (padT + plotH) + '" x2="' + (W - padR) + '" y2="' + (padT + plotH) + '" stroke="var(--border)" stroke-width="1" />' +
    '<text x="' + (padL - 4) + '" y="' + (padT + 9) + '" text-anchor="end" fill="var(--subtle)" font-size="10" font-family="var(--mono)">' + esc(fmtNum(maxStack)) + "</text>" +
    '<text x="' + (padL - 4) + '" y="' + (padT + plotH) + '" text-anchor="end" fill="var(--subtle)" font-size="10" font-family="var(--mono)">0</text>' +
    rects +
    '<text x="' + padL + '" y="' + (H - 5) + '" fill="var(--subtle)" font-size="10" font-family="var(--mono)">' + esc(firstLabel) + "</text>" +
    '<text x="' + (W - padR) + '" y="' + (H - 5) + '" text-anchor="end" fill="var(--subtle)" font-size="10" font-family="var(--mono)">' + esc(lastLabel) + "</text>" +
    "</svg>";

  legend.innerHTML = events.map((ev) => {
    const color = SERIES_COLORS[ev] || "#64748b";
    return '<span class="legend-item"><span class="swatch" style="background:' + color + '"></span>' + esc(ev) + "</span>";
  }).join("");
}

function sumEvent(rows, name) {
  let total = 0;
  for (const r of rows || []) {
    if (r.event === name) total += Number(r.total) || 0;
  }
  return total;
}

async function loadOverview(forceRefresh = false) {
  const btn = document.getElementById("refresh-btn");
  btn.disabled = true;
  try {
    const data = await api("/api/overview?window=" + encodeURIComponent(state.window) + (forceRefresh ? "&refresh=1" : ""));
    const sg = data.signupGate;
    const an = data.analytics;

    if (sg) {
      setKpi("kpi-admitted", "kpi-admitted-sub", fmtNum(sg.admittedCount), fmtNum(sg.totalLeads) + " total leads", true);
      setKpi("kpi-today", "kpi-today-sub", fmtNum(sg.admittedToday) + " / " + fmtNum(sg.dailyLimit), fmtNum(sg.remainingToday) + " left (" + sg.dayUtc + ")", true);
      setKpi("kpi-waitlist", "kpi-waitlist-sub", fmtNum(sg.waitlistedCount), fmtNum(sg.blockedCount) + " blocked", true);
    } else {
      setKpi("kpi-admitted", "kpi-admitted-sub", "", "SignupGate unavailable", false);
      setKpi("kpi-today", "kpi-today-sub", "", "SignupGate unavailable", false);
      setKpi("kpi-waitlist", "kpi-waitlist-sub", "", "SignupGate unavailable", false);
    }

    const notice = document.getElementById("analytics-notice");
    if (an && an.error) {
      notice.textContent = an.error;
      notice.classList.add("show");
    } else {
      notice.classList.remove("show");
    }

    const summary = an ? an.summary : [];
    const hasSummary = Boolean(an && an.configured && summary.length > 0);
    setKpi(
      "kpi-created",
      "kpi-created-sub",
      fmtNum(sumEvent(summary, "account_created")),
      fmtNum(sumEvent(summary, "signup_attempt")) + " attempts (" + state.window + ")",
      hasSummary,
    );
    const siteViews = sumEvent(summary, "site_view");
    const appViews = sumEvent(summary, "app_page_view");
    setKpi(
      "kpi-views",
      "kpi-views-sub",
      fmtNum(siteViews + appViews),
      fmtNum(siteViews) + " site · " + fmtNum(appViews) + " app",
      hasSummary,
    );
    const toolCalls = sumEvent(summary, "tool_call");
    const codeRuns = sumEvent(summary, "run_code");
    setKpi(
      "kpi-tools",
      "kpi-tools-sub",
      fmtNum(toolCalls + codeRuns),
      fmtNum(toolCalls) + " tools · " + fmtNum(codeRuns) + " run_code",
      hasSummary,
    );

    const cacheLabel = an && an.fetchedAt
      ? (an.cached ? "cached " : "fresh ") + an.fetchedAt.slice(11, 19) + " UTC"
      : "";
    document.getElementById("cache-meta").textContent = cacheLabel;

    renderChart(an ? an.timeseries : []);
    renderSimpleTable(document.getElementById("funnel-table"), an ? an.funnel : []);
    renderSimpleTable(document.getElementById("summary-table"), summary);
    renderSimpleTable(document.getElementById("tools-table"), an ? an.topTools : []);
    renderSimpleTable(document.getElementById("pages-table"), an ? an.pages : []);
    renderSimpleTable(document.getElementById("features-table"), an ? an.features : []);
    renderSimpleTable(document.getElementById("guards-table"), an ? an.guards : []);
  } catch (err) {
    const notice = document.getElementById("analytics-notice");
    notice.textContent = String(err);
    notice.classList.add("show");
  } finally {
    btn.disabled = false;
  }
}

async function loadLeads() {
  const qs = state.leadStatus === "all" ? "" : "?status=" + encodeURIComponent(state.leadStatus);
  const el = document.getElementById("leads-table");
  try {
    const data = await api("/api/leads" + qs);
    const leads = data.leads || [];
    document.getElementById("leads-meta").textContent = leads.length + " shown";
    if (leads.length === 0) {
      el.innerHTML = '<div class="empty">No data</div>';
      return;
    }
    const rows = leads.map((lead) => {
      const badgeClass = lead.status === "admitted" ? "badge-ok" : lead.status === "waitlisted" ? "badge-warn" : "badge-err";
      const admitBtn = lead.status !== "admitted"
        ? '<button class="btn btn-accent btn-sm" data-admit="' + esc(lead.email) + '">Admit</button> '
        : "";
      return "<tr>" +
        '<td class="mono">' + esc(lead.email) + "</td>" +
        '<td><span class="badge ' + badgeClass + '">' + esc(lead.status) + "</span></td>" +
        '<td class="mono">' + esc(lead.desiredUsername || "—") + "</td>" +
        '<td class="mono">' + esc(lead.source) + "</td>" +
        '<td class="num">' + esc(lead.attempts) + "</td>" +
        '<td class="mono">' + esc((lead.createdAt || "").slice(0, 16).replace("T", " ")) + "</td>" +
        '<td style="text-align:right;white-space:nowrap;">' + admitBtn +
          '<button class="btn btn-danger btn-sm" data-del-lead="' + esc(lead.email) + '">Delete</button>' +
        "</td></tr>";
    }).join("");
    el.innerHTML = '<table><thead><tr><th>Email</th><th>Status</th><th>Username</th><th>Source</th><th class="num">Attempts</th><th>Created (UTC)</th><th></th></tr></thead><tbody>' + rows + "</tbody></table>";
  } catch (err) {
    el.innerHTML = '<div class="empty err-text">' + esc(err) + "</div>";
  }
}

async function loadQueries() {
  const data = await api("/api/queries");
  state.queries = data.queries || [];
  const chips = document.getElementById("sql-chips");
  chips.innerHTML = state.queries.map((q) => {
    const del = q.builtin ? "" : '<button class="chip-del" data-del-q="' + esc(q.id) + '" title="Delete">&times;</button>';
    return '<span class="chip"><button style="border:0;background:transparent;padding:0;" data-load-q="' + esc(q.id) + '">' + esc(q.name) + "</button>" + del + "</span>";
  }).join("");
  const input = document.getElementById("sql-input");
  if (!input.value.trim() && state.queries[0]) {
    input.value = state.queries[0].sql;
  }
}

async function runSql() {
  const input = document.getElementById("sql-input");
  const errEl = document.getElementById("sql-error");
  const statusEl = document.getElementById("sql-status");
  const resEl = document.getElementById("sql-result");
  const runBtn = document.getElementById("run-sql-btn");
  const copyBtn = document.getElementById("copy-json-btn");
  errEl.textContent = "";
  statusEl.textContent = "Running...";
  runBtn.disabled = true;
  try {
    const data = await api("/api/sql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sql: input.value }),
    });
    state.lastSqlResult = data;
    copyBtn.disabled = false;
    statusEl.textContent = data.rowCount + " rows · " + data.durationMs + " ms";
    renderSimpleTable(resEl, data.rows, data.columns);
  } catch (err) {
    errEl.textContent = String(err);
    statusEl.textContent = "";
  } finally {
    runBtn.disabled = false;
  }
}

document.getElementById("window-seg").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-win]");
  if (!btn) return;
  state.window = btn.dataset.win;
  for (const b of document.querySelectorAll("#window-seg button")) {
    b.classList.toggle("active", b.dataset.win === state.window);
  }
  loadOverview(false);
});

document.getElementById("lead-tabs").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-status]");
  if (!btn) return;
  state.leadStatus = btn.dataset.status;
  for (const b of document.querySelectorAll("#lead-tabs button")) {
    b.classList.toggle("active", b.dataset.status === state.leadStatus);
  }
  loadLeads();
});

document.getElementById("leads-table").addEventListener("click", async (e) => {
  const admitBtn = e.target.closest("button[data-admit]");
  if (admitBtn) {
    admitBtn.disabled = true;
    await api("/api/leads/admit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ emails: [admitBtn.dataset.admit] }),
    });
    await Promise.all([loadLeads(), loadOverview(false)]);
    return;
  }
  const delBtn = e.target.closest("button[data-del-lead]");
  if (delBtn) {
    const email = delBtn.dataset.delLead;
    if (!confirm("Delete waitlist lead " + email + "?")) return;
    delBtn.disabled = true;
    await api("/api/leads/" + encodeURIComponent(email), { method: "DELETE" });
    await Promise.all([loadLeads(), loadOverview(false)]);
  }
});

document.getElementById("sql-chips").addEventListener("click", async (e) => {
  const del = e.target.closest("button[data-del-q]");
  if (del) {
    await api("/api/queries/" + encodeURIComponent(del.dataset.delQ), { method: "DELETE" });
    await loadQueries();
    return;
  }
  const load = e.target.closest("button[data-load-q]");
  if (load) {
    const q = state.queries.find((item) => item.id === load.dataset.loadQ);
    if (q) {
      document.getElementById("sql-input").value = q.sql;
      runSql();
    }
  }
});

document.getElementById("run-sql-btn").addEventListener("click", runSql);
document.getElementById("copy-json-btn").addEventListener("click", async () => {
  if (!state.lastSqlResult) return;
  await navigator.clipboard.writeText(JSON.stringify(state.lastSqlResult.rows, null, 2));
  document.getElementById("sql-status").textContent = "Copied JSON";
});

document.getElementById("save-sql-btn").addEventListener("click", async () => {
  const nameInput = document.getElementById("save-name");
  const sqlInput = document.getElementById("sql-input");
  const errEl = document.getElementById("sql-error");
  errEl.textContent = "";
  try {
    await api("/api/queries", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: nameInput.value, sql: sqlInput.value }),
    });
    nameInput.value = "";
    await loadQueries();
  } catch (err) {
    errEl.textContent = String(err);
  }
});

document.getElementById("refresh-btn").addEventListener("click", () => {
  loadOverview(true);
  loadLeads();
});

document.getElementById("logout-btn").addEventListener("click", async () => {
  await api("/api/auth/logout", { method: "POST" });
  location.reload();
});

document.addEventListener("keydown", (e) => {
  const tag = document.activeElement ? document.activeElement.tagName : "";
  const inInput = tag === "INPUT" || tag === "TEXTAREA";
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && document.activeElement === document.getElementById("sql-input")) {
    e.preventDefault();
    runSql();
    return;
  }
  if (inInput) return;
  if (e.key === "r") {
    e.preventDefault();
    loadOverview(true);
    loadLeads();
  } else if (e.key === "/") {
    e.preventDefault();
    document.getElementById("sql-input").focus();
  } else if (["1", "2", "3", "4", "5"].includes(e.key)) {
    const wins = ["1h", "24h", "7d", "30d", "90d"];
    const next = wins[Number(e.key) - 1];
    if (next) {
      state.window = next;
      for (const b of document.querySelectorAll("#window-seg button")) {
        b.classList.toggle("active", b.dataset.win === state.window);
      }
      loadOverview(false);
    }
  }
});

Promise.all([loadOverview(false), loadLeads(), loadQueries()]);
</script>
</body>
</html>`;
}
