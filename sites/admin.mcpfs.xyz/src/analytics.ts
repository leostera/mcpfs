import type { AnalyticsDashboard, AnalyticsRow, SqlQueryResult, TimeWindow } from "./types.ts";

export const DEFAULT_ACCOUNT_ID = "0f436d2aabf1f872be90b8dd9d5715e6";
export const ANALYTICS_DATASET = "mcpfs_events";
const DEFAULT_CF_API_HOST = "api.cloudflare.com";
const FETCH_TIMEOUT_MS = 15_000;
const MAX_SQL_LENGTH = 4_000;
const DEFAULT_SQL_LIMIT = 200;

export const VALID_WINDOWS: readonly TimeWindow[] = ["1h", "24h", "7d", "30d", "90d"];

export function parseTimeWindow(raw: string | null | undefined): TimeWindow {
  switch (raw) {
    case "1h":
    case "24h":
    case "7d":
    case "30d":
    case "90d":
      return raw;
    default:
      return "24h";
  }
}

export function windowToIntervalSql(window: TimeWindow): {
  readonly interval: string;
  readonly bucket: string;
} {
  switch (window) {
    case "1h":
      return { interval: "INTERVAL '1' HOUR", bucket: "INTERVAL '5' MINUTE" };
    case "24h":
      return { interval: "INTERVAL '24' HOUR", bucket: "INTERVAL '1' HOUR" };
    case "7d":
      return { interval: "INTERVAL '7' DAY", bucket: "INTERVAL '6' HOUR" };
    case "30d":
      return { interval: "INTERVAL '30' DAY", bucket: "INTERVAL '1' DAY" };
    case "90d":
      return { interval: "INTERVAL '90' DAY", bucket: "INTERVAL '1' DAY" };
  }
}

export const BUILTIN_PRESET_QUERIES: ReadonlyArray<{
  readonly id: string;
  readonly name: string;
  readonly sql: string;
}> = [
  {
    id: "preset-events-24h",
    name: "Events (24h)",
    sql: `SELECT blob1 AS event, blob4 AS source, blob5 AS status, SUM(_sample_interval * double1) AS total
FROM mcpfs_events
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
GROUP BY event, source, status
ORDER BY total DESC
LIMIT 50`,
  },
  {
    id: "preset-signups-7d",
    name: "Signup funnel (7d)",
    sql: `SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day,
       blob1 AS event, blob4 AS source, blob5 AS outcome,
       SUM(_sample_interval * double1) AS total
FROM mcpfs_events
WHERE blob1 IN ('username_check', 'signup_attempt', 'account_created')
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY day, event, source, outcome
ORDER BY day DESC, total DESC
LIMIT 100`,
  },
  {
    id: "preset-tools-7d",
    name: "Top MCP tools (7d)",
    sql: `SELECT blob2 AS server, blob3 AS tool, blob4 AS transport, blob5 AS status,
       SUM(_sample_interval * double1) AS calls,
       ROUND(SUM(_sample_interval * double2) / SUM(_sample_interval * double1), 1) AS avg_ms
FROM mcpfs_events
WHERE blob1 = 'tool_call'
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY server, tool, transport, status
ORDER BY calls DESC
LIMIT 50`,
  },
  {
    id: "preset-pages-7d",
    name: "Pages & site views (7d)",
    sql: `SELECT blob1 AS event, blob2 AS route, SUM(_sample_interval * double1) AS views
FROM mcpfs_events
WHERE blob1 IN ('site_view', 'app_page_view')
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY event, route
ORDER BY views DESC
LIMIT 50`,
  },
  {
    id: "preset-features-7d",
    name: "Feature usage (7d)",
    sql: `SELECT blob2 AS feature, blob3 AS kind, blob5 AS status,
       SUM(_sample_interval * double1) AS total
FROM mcpfs_events
WHERE blob1 = 'feature_use'
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY feature, kind, status
ORDER BY total DESC
LIMIT 50`,
  },
  {
    id: "preset-guards-7d",
    name: "Guard & rate-limit events (7d)",
    sql: `SELECT blob2 AS guard_kind, blob3 AS route,
       SUM(_sample_interval * double1) AS total
FROM mcpfs_events
WHERE blob1 = 'guard_event'
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY guard_kind, route
ORDER BY total DESC
LIMIT 50`,
  },
  {
    id: "preset-devices-7d",
    name: "Device events (7d)",
    sql: `SELECT blob2 AS action, blob4 AS client_kind,
       SUM(_sample_interval * double1) AS total
FROM mcpfs_events
WHERE blob1 = 'device_event'
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY action, client_kind
ORDER BY total DESC
LIMIT 50`,
  },
  {
    id: "preset-recent-raw",
    name: "Latest 50 raw events",
    sql: `SELECT timestamp, blob1 AS event, blob2, blob3, blob4 AS source, blob5 AS status, double1, double2
FROM mcpfs_events
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
ORDER BY timestamp DESC
LIMIT 50`,
  },
];

const FORBIDDEN_SQL_KEYWORD_RE =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|ATTACH|DETACH|COPY|INTO|OUTFILE|SYSTEM|KILL|OPTIMIZE|RENAME|SET|USE|SHOW\s+TABLES)\b/i;

const FROM_DATASET_RE = /\bFROM\s+([a-zA-Z0-9_"`]+)\b/gi;

/**
 * Validate and normalize a user-supplied Workers Analytics Engine SQL query.
 * Enforces read-only SELECT strictly against `mcpfs_events`, blocks comments and
 * multi-statement smuggling, ensures a bounded LIMIT, and appends FORMAT JSON.
 */
export function validateReadOnlyAnalyticsSql(rawSql: string):
  | { readonly ok: true; readonly sql: string }
  | { readonly ok: false; readonly error: string } {
  const trimmed = rawSql.trim().replace(/;+\s*$/, "");
  if (!trimmed) {
    return { ok: false, error: "SQL query cannot be empty" };
  }
  if (trimmed.length > MAX_SQL_LENGTH) {
    return { ok: false, error: `SQL query exceeds ${MAX_SQL_LENGTH} characters` };
  }
  if (trimmed.includes(";") || trimmed.includes("--") || trimmed.includes("/*") || trimmed.includes("*/")) {
    return { ok: false, error: "Only a single SELECT statement without SQL comments is allowed" };
  }
  if (!/^SELECT\b/i.test(trimmed)) {
    return { ok: false, error: "Only read-only SELECT queries are allowed" };
  }
  if (FORBIDDEN_SQL_KEYWORD_RE.test(trimmed)) {
    return { ok: false, error: "Query contains a forbidden SQL keyword" };
  }

  let sawDataset = false;
  FROM_DATASET_RE.lastIndex = 0;
  let match = FROM_DATASET_RE.exec(trimmed);
  while (match !== null) {
    const rawTable = (match[1] ?? "").replace(/["`]/g, "").toLowerCase();
    if (rawTable !== ANALYTICS_DATASET) {
      return { ok: false, error: `Only the ${ANALYTICS_DATASET} dataset may be queried` };
    }
    sawDataset = true;
    match = FROM_DATASET_RE.exec(trimmed);
  }
  if (!sawDataset) {
    return { ok: false, error: `Query must select FROM ${ANALYTICS_DATASET}` };
  }

  const withoutFormat = trimmed.replace(/\s+FORMAT\s+[a-zA-Z0-9_]+\s*$/i, "");
  const hasLimit = /\bLIMIT\s+\d+\b/i.test(withoutFormat);
  const bounded = hasLimit ? withoutFormat : `${withoutFormat}\nLIMIT ${DEFAULT_SQL_LIMIT}`;
  return { ok: true, sql: `${bounded}\nFORMAT JSON` };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toAnalyticsRow(raw: unknown): AnalyticsRow {
  if (!isRecord(raw)) return {};
  const row: Record<string, string | number | boolean | null> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean" || val === null) {
      row[key] = val;
    } else {
      row[key] = JSON.stringify(val);
    }
  }
  return row;
}

function buildAnalyticsSqlEndpoint(accountId: string, apiBase?: string): string {
  const cleanAccount = accountId.trim() || DEFAULT_ACCOUNT_ID;
  const base = apiBase?.trim()
    ? apiBase.trim().replace(/\/+$/, "")
    : ["https:/", DEFAULT_CF_API_HOST, "client", "v4"].join("/");
  return `${base}/accounts/${encodeURIComponent(cleanAccount)}/analytics_engine/sql`;
}

export async function runAnalyticsEngineSql(params: {
  readonly accountId: string;
  readonly apiToken: string;
  readonly sql: string;
  readonly apiBase?: string;
  readonly fetchFn?: typeof fetch;
}): Promise<SqlQueryResult> {
  const checked = validateReadOnlyAnalyticsSql(params.sql);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const url = buildAnalyticsSqlEndpoint(params.accountId, params.apiBase);
  const fetchImpl = params.fetchFn ?? fetch;
  const started = Date.now();
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.apiToken}`,
      "Content-Type": "text/plain; charset=utf-8",
      Accept: "application/json",
    },
    body: checked.sql,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const durationMs = Date.now() - started;

  const text = await res.text();
  if (!res.ok) {
    const snippet = text.slice(0, 300).replace(/\s+/g, " ").trim();
    throw new Error(`Analytics SQL HTTP ${res.status}: ${snippet || res.statusText}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Analytics SQL returned non-JSON payload");
  }
  if (!isRecord(parsed)) {
    throw new Error("Analytics SQL returned unexpected response shape");
  }

  const metaCols: string[] = [];
  if (Array.isArray(parsed.meta)) {
    for (const item of parsed.meta) {
      if (isRecord(item) && typeof item.name === "string") {
        metaCols.push(item.name);
      }
    }
  }
  const rawRows = Array.isArray(parsed.data) ? parsed.data : [];
  const rows = rawRows.map(toAnalyticsRow);
  const columns = metaCols.length > 0 ? metaCols : rows[0] ? Object.keys(rows[0]) : [];

  return {
    columns,
    rows,
    rowCount: rows.length,
    durationMs,
    sql: checked.sql,
  };
}

export function buildDashboardQueries(window: TimeWindow): {
  readonly summary: string;
  readonly funnel: string;
  readonly timeseries: string;
  readonly topTools: string;
  readonly pages: string;
  readonly features: string;
  readonly guards: string;
} {
  const { interval, bucket } = windowToIntervalSql(window);
  return {
    summary: `SELECT blob1 AS event, SUM(_sample_interval * double1) AS total
FROM mcpfs_events
WHERE timestamp >= NOW() - ${interval}
GROUP BY event
ORDER BY total DESC
LIMIT 30`,
    funnel: `SELECT blob1 AS event, blob4 AS source, blob5 AS outcome, SUM(_sample_interval * double1) AS total
FROM mcpfs_events
WHERE blob1 IN ('username_check', 'signup_attempt', 'account_created')
  AND timestamp >= NOW() - ${interval}
GROUP BY event, source, outcome
ORDER BY event ASC, total DESC
LIMIT 40`,
    timeseries: `SELECT toStartOfInterval(timestamp, ${bucket}) AS bucket,
       blob1 AS event,
       SUM(_sample_interval * double1) AS total
FROM mcpfs_events
WHERE blob1 IN ('account_created', 'signup_attempt', 'site_view', 'app_page_view', 'tool_call')
  AND timestamp >= NOW() - ${interval}
GROUP BY bucket, event
ORDER BY bucket ASC
LIMIT 400`,
    topTools: `SELECT blob2 AS server, blob3 AS tool, blob5 AS status,
       SUM(_sample_interval * double1) AS calls,
       ROUND(SUM(_sample_interval * double2) / SUM(_sample_interval * double1), 1) AS avg_ms
FROM mcpfs_events
WHERE blob1 = 'tool_call'
  AND timestamp >= NOW() - ${interval}
GROUP BY server, tool, status
ORDER BY calls DESC
LIMIT 30`,
    pages: `SELECT blob1 AS event, blob2 AS route, SUM(_sample_interval * double1) AS total
FROM mcpfs_events
WHERE blob1 IN ('site_view', 'app_page_view')
  AND timestamp >= NOW() - ${interval}
GROUP BY event, route
ORDER BY total DESC
LIMIT 30`,
    features: `SELECT blob2 AS feature, blob3 AS kind, blob5 AS status, SUM(_sample_interval * double1) AS total
FROM mcpfs_events
WHERE blob1 IN ('feature_use', 'server_lifecycle', 'sync_run', 'run_code')
  AND timestamp >= NOW() - ${interval}
GROUP BY feature, kind, status
ORDER BY total DESC
LIMIT 40`,
    guards: `SELECT blob2 AS kind, blob3 AS route, SUM(_sample_interval * double1) AS total
FROM mcpfs_events
WHERE blob1 = 'guard_event'
  AND timestamp >= NOW() - ${interval}
GROUP BY kind, route
ORDER BY total DESC
LIMIT 30`,
  };
}

export async function fetchAnalyticsDashboard(params: {
  readonly window: TimeWindow;
  readonly accountId: string;
  readonly apiToken: string;
  readonly apiBase?: string;
  readonly fetchFn?: typeof fetch;
}): Promise<AnalyticsDashboard> {
  const queries = buildDashboardQueries(params.window);
  const run = (sql: string) =>
    runAnalyticsEngineSql({
      accountId: params.accountId,
      apiToken: params.apiToken,
      sql,
      ...(params.apiBase ? { apiBase: params.apiBase } : {}),
      ...(params.fetchFn ? { fetchFn: params.fetchFn } : {}),
    });

  const [summary, funnel, timeseries, topTools, pages, features, guards] = await Promise.all([
    run(queries.summary),
    run(queries.funnel),
    run(queries.timeseries),
    run(queries.topTools),
    run(queries.pages),
    run(queries.features),
    run(queries.guards),
  ]);

  return {
    window: params.window,
    configured: true,
    cached: false,
    fetchedAt: new Date().toISOString(),
    error: null,
    summary: summary.rows,
    funnel: funnel.rows,
    timeseries: timeseries.rows,
    topTools: topTools.rows,
    pages: pages.rows,
    features: features.rows,
    guards: guards.rows,
  };
}

export function emptyAnalyticsDashboard(
  window: TimeWindow,
  configured: boolean,
  error: string | null,
): AnalyticsDashboard {
  return {
    window,
    configured,
    cached: false,
    fetchedAt: new Date().toISOString(),
    error,
    summary: [],
    funnel: [],
    timeseries: [],
    topTools: [],
    pages: [],
    features: [],
    guards: [],
  };
}
