import type {
  AnalyticsDashboard,
  AnalyticsRow,
  AnalyticsSqlBindingLike,
  SqlQueryResult,
  TimeWindow,
} from "./types.ts";

export const ANALYTICS_DATASET_SHORT = "mcpfs_events";
export const ANALYTICS_DATASET_FQN = "events.analyticsEngine.mcpfs_events";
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
    sql: `SELECT blob1 AS event, blob4 AS source, blob5 AS status, SUM(double1) AS total
FROM ${ANALYTICS_DATASET_FQN}
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
GROUP BY blob1, blob4, blob5
ORDER BY total DESC
LIMIT 50`,
  },
  {
    id: "preset-signups-7d",
    name: "Signup funnel (7d)",
    sql: `SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day,
       blob1 AS event, blob4 AS source, blob5 AS outcome,
       SUM(double1) AS total
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 IN ('username_check', 'signup_attempt', 'account_created')
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY day, blob1, blob4, blob5
ORDER BY total DESC
LIMIT 100`,
  },
  {
    id: "preset-tools-7d",
    name: "Top MCP tools (7d)",
    sql: `SELECT blob2 AS server, blob3 AS tool, blob4 AS transport, blob5 AS status,
       SUM(double1) AS calls,
       ROUND(AVG(double2), 1) AS avg_ms
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 = 'tool_call'
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY blob2, blob3, blob4, blob5
ORDER BY calls DESC
LIMIT 50`,
  },
  {
    id: "preset-pages-7d",
    name: "Pages & site views (7d)",
    sql: `SELECT blob1 AS event, blob2 AS route, SUM(double1) AS views
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 IN ('site_view', 'app_page_view')
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY blob1, blob2
ORDER BY views DESC
LIMIT 50`,
  },
  {
    id: "preset-features-7d",
    name: "Feature usage (7d)",
    sql: `SELECT blob2 AS feature, blob3 AS kind, blob5 AS status,
       SUM(double1) AS total
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 = 'feature_use'
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY blob2, blob3, blob5
ORDER BY total DESC
LIMIT 50`,
  },
  {
    id: "preset-guards-7d",
    name: "Guard & rate-limit events (7d)",
    sql: `SELECT blob2 AS guard_kind, blob3 AS route,
       SUM(double1) AS total
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 = 'guard_event'
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY blob2, blob3
ORDER BY total DESC
LIMIT 50`,
  },
  {
    id: "preset-devices-7d",
    name: "Device events (7d)",
    sql: `SELECT blob2 AS action, blob4 AS client_kind,
       SUM(double1) AS total
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 = 'device_event'
  AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY blob2, blob4
ORDER BY total DESC
LIMIT 50`,
  },
  {
    id: "preset-recent-raw",
    name: "Latest 50 raw events",
    sql: `SELECT timestamp, blob1 AS event, blob2, blob3, blob4 AS source, blob5 AS status, double1, double2
FROM ${ANALYTICS_DATASET_FQN}
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
ORDER BY timestamp DESC
LIMIT 50`,
  },
];

const FORBIDDEN_SQL_KEYWORD_RE =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|ATTACH|DETACH|COPY|INTO|OUTFILE|SYSTEM|KILL|OPTIMIZE|RENAME|SET|USE|SHOW\s+TABLES)\b/i;

const FROM_CLAUSE_RE = /\bFROM\s+([a-zA-Z0-9_."`]+)/gi;
const ACCOUNT_OR_ZONE_SCOPE_RE = /\b(accountTag|zoneTag)\b/i;

function normalizeDatasetRef(rawRef: string): string | null {
  const cleaned = rawRef.replace(/["`]/g, "");
  const lower = cleaned.toLowerCase();
  if (lower === ANALYTICS_DATASET_SHORT || lower === ANALYTICS_DATASET_FQN.toLowerCase()) {
    return ANALYTICS_DATASET_FQN;
  }
  return null;
}

/**
 * Validate and normalize a read-only Analytics SQL query for the Workers Analytics SQL binding.
 * Accepts either `mcpfs_events` (auto-rewritten to `events.analyticsEngine.mcpfs_events`) or
 * `events.analyticsEngine.mcpfs_events`, strips trailing `FORMAT ...`, rejects tenancy predicates
 * (`accountTag`/`zoneTag` are injected automatically by the binding), and ensures a bounded LIMIT.
 */
export function validateReadOnlyAnalyticsSql(
  rawSql: string,
): { readonly ok: true; readonly sql: string } | { readonly ok: false; readonly error: string } {
  const trimmed = rawSql.trim().replace(/;+\s*$/, "");
  if (!trimmed) {
    return { ok: false, error: "SQL query cannot be empty" };
  }
  if (trimmed.length > MAX_SQL_LENGTH) {
    return { ok: false, error: `SQL query exceeds ${MAX_SQL_LENGTH} characters` };
  }
  if (
    trimmed.includes(";") ||
    trimmed.includes("--") ||
    trimmed.includes("/*") ||
    trimmed.includes("*/")
  ) {
    return { ok: false, error: "Only a single SELECT statement without SQL comments is allowed" };
  }
  if (!/^SELECT\b/i.test(trimmed)) {
    return { ok: false, error: "Only read-only SELECT queries are allowed" };
  }
  if (FORBIDDEN_SQL_KEYWORD_RE.test(trimmed)) {
    return { ok: false, error: "Query contains a forbidden SQL keyword" };
  }
  if (ACCOUNT_OR_ZONE_SCOPE_RE.test(trimmed)) {
    return {
      ok: false,
      error: "Do not specify accountTag or zoneTag (scoped automatically by binding)",
    };
  }

  let sawDataset = false;
  let invalidDataset: string | null = null;
  const rewritten = trimmed.replace(FROM_CLAUSE_RE, (_full, rawTable: string) => {
    const normalized = normalizeDatasetRef(rawTable);
    if (!normalized) {
      invalidDataset = rawTable;
      return `FROM ${rawTable}`;
    }
    sawDataset = true;
    return `FROM ${normalized}`;
  });

  if (invalidDataset) {
    return { ok: false, error: `Only ${ANALYTICS_DATASET_FQN} may be queried` };
  }
  if (!sawDataset) {
    return { ok: false, error: `Query must select FROM ${ANALYTICS_DATASET_FQN}` };
  }

  const withoutFormat = rewritten.replace(/\s+FORMAT\s+[a-zA-Z0-9_]+\s*$/i, "");
  const hasLimit = /\bLIMIT\s+\d+\b/i.test(withoutFormat);
  const bounded = hasLimit ? withoutFormat : `${withoutFormat}\nLIMIT ${DEFAULT_SQL_LIMIT}`;
  return { ok: true, sql: bounded };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toAnalyticsRow(raw: unknown): AnalyticsRow {
  if (!isRecord(raw)) return {};
  const row: Record<string, string | number | boolean | null> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (
      typeof val === "string" ||
      typeof val === "number" ||
      typeof val === "boolean" ||
      val === null
    ) {
      row[key] = val;
    } else {
      row[key] = JSON.stringify(val);
    }
  }
  return row;
}

export async function runAnalyticsSqlBinding(params: {
  readonly binding: AnalyticsSqlBindingLike;
  readonly sql: string;
}): Promise<SqlQueryResult> {
  const checked = validateReadOnlyAnalyticsSql(params.sql);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const started = Date.now();
  const res = await params.binding.query({ query: checked.sql });
  const durationMs =
    typeof res.statistics?.elapsed_ms === "number"
      ? Math.round(res.statistics.elapsed_ms)
      : Date.now() - started;

  const rows = Array.isArray(res.data) ? res.data.map(toAnalyticsRow) : [];
  const columns = rows[0] ? Object.keys(rows[0]) : [];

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
    summary: `SELECT blob1 AS event, SUM(double1) AS total
FROM ${ANALYTICS_DATASET_FQN}
WHERE timestamp >= NOW() - ${interval}
GROUP BY blob1
ORDER BY total DESC
LIMIT 30`,
    funnel: `SELECT blob1 AS event, blob4 AS source, blob5 AS outcome, SUM(double1) AS total
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 IN ('username_check', 'signup_attempt', 'account_created')
  AND timestamp >= NOW() - ${interval}
GROUP BY blob1, blob4, blob5
ORDER BY total DESC
LIMIT 40`,
    timeseries: `SELECT toStartOfInterval(timestamp, ${bucket}) AS bucket,
       blob1 AS event,
       SUM(double1) AS total
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 IN ('account_created', 'signup_attempt', 'site_view', 'app_page_view', 'tool_call')
  AND timestamp >= NOW() - ${interval}
GROUP BY bucket, blob1
ORDER BY bucket ASC
LIMIT 400`,
    topTools: `SELECT blob2 AS server, blob3 AS tool, blob5 AS status,
       SUM(double1) AS calls,
       ROUND(AVG(double2), 1) AS avg_ms
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 = 'tool_call'
  AND timestamp >= NOW() - ${interval}
GROUP BY blob2, blob3, blob5
ORDER BY calls DESC
LIMIT 30`,
    pages: `SELECT blob1 AS event, blob2 AS route, SUM(double1) AS total
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 IN ('site_view', 'app_page_view')
  AND timestamp >= NOW() - ${interval}
GROUP BY blob1, blob2
ORDER BY total DESC
LIMIT 30`,
    features: `SELECT blob2 AS feature, blob3 AS kind, blob5 AS status, SUM(double1) AS total
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 IN ('feature_use', 'server_lifecycle', 'sync_run', 'run_code')
  AND timestamp >= NOW() - ${interval}
GROUP BY blob2, blob3, blob5
ORDER BY total DESC
LIMIT 40`,
    guards: `SELECT blob2 AS kind, blob3 AS route, SUM(double1) AS total
FROM ${ANALYTICS_DATASET_FQN}
WHERE blob1 = 'guard_event'
  AND timestamp >= NOW() - ${interval}
GROUP BY blob2, blob3
ORDER BY total DESC
LIMIT 30`,
  };
}

function unwrapSettledRows(
  name: string,
  settled: PromiseSettledResult<SqlQueryResult>,
  errors: string[],
): readonly AnalyticsRow[] {
  if (settled.status === "fulfilled") {
    return settled.value.rows;
  }
  const msg = settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
  errors.push(`${name}: ${msg}`);
  return [];
}

export async function fetchAnalyticsDashboard(params: {
  readonly window: TimeWindow;
  readonly binding: AnalyticsSqlBindingLike;
}): Promise<AnalyticsDashboard> {
  const queries = buildDashboardQueries(params.window);
  const run = (sql: string) =>
    runAnalyticsSqlBinding({
      binding: params.binding,
      sql,
    });

  const [summaryRes, funnelRes, timeseriesRes, topToolsRes, pagesRes, featuresRes, guardsRes] =
    await Promise.allSettled([
      run(queries.summary),
      run(queries.funnel),
      run(queries.timeseries),
      run(queries.topTools),
      run(queries.pages),
      run(queries.features),
      run(queries.guards),
    ]);

  const errors: string[] = [];
  const summary = unwrapSettledRows("summary", summaryRes, errors);
  const funnel = unwrapSettledRows("funnel", funnelRes, errors);
  const timeseries = unwrapSettledRows("timeseries", timeseriesRes, errors);
  const topTools = unwrapSettledRows("topTools", topToolsRes, errors);
  const pages = unwrapSettledRows("pages", pagesRes, errors);
  const features = unwrapSettledRows("features", featuresRes, errors);
  const guards = unwrapSettledRows("guards", guardsRes, errors);

  return {
    window: params.window,
    configured: true,
    cached: false,
    fetchedAt: new Date().toISOString(),
    error: errors.length > 0 ? errors.join(" · ") : null,
    summary,
    funnel,
    timeseries,
    topTools,
    pages,
    features,
    guards,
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
