#!/usr/bin/env bun
/**
 * Query GDPR-safe zero-PII mcpfs Workers Analytics Engine metrics (`mcpfs_events`).
 *
 * Usage:
 *   bun scripts/analytics.ts            # last 24 hours
 *   bun scripts/analytics.ts --hours 1  # last 1 hour
 *   bun scripts/analytics.ts --days 7   # last 7 days
 */

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../packages/mcpfs-server");

function parseInterval(argv: readonly string[]): { readonly label: string; readonly sql: string } {
  const daysIdx = argv.indexOf("--days");
  if (daysIdx >= 0 && argv[daysIdx + 1]) {
    const days = Math.max(1, Math.min(90, Math.floor(Number(argv[daysIdx + 1]) || 7)));
    return { label: `${days}d`, sql: `INTERVAL '${days}' DAY` };
  }
  const hoursIdx = argv.indexOf("--hours");
  if (hoursIdx >= 0 && argv[hoursIdx + 1]) {
    const hours = Math.max(1, Math.min(24 * 30, Math.floor(Number(argv[hoursIdx + 1]) || 24)));
    return { label: `${hours}h`, sql: `INTERVAL '${hours}' HOUR` };
  }
  return { label: "24h", sql: "INTERVAL '24' HOUR" };
}

const interval = parseInterval(process.argv.slice(2));

const QUERIES: ReadonlyArray<readonly [string, string]> = [
  [
    `Event summary (last ${interval.label})`,
    `SELECT blob1 AS event, blob4 AS source, blob5 AS status, SUM(_sample_interval * double1) AS total
     FROM mcpfs_events
     WHERE timestamp >= NOW() - ${interval.sql}
     GROUP BY event, source, status
     ORDER BY total DESC
     LIMIT 30
     FORMAT JSON`,
  ],
  [
    `Top MCP servers & tools (last ${interval.label})`,
    `SELECT blob2 AS server, blob3 AS tool, blob5 AS status,
            SUM(_sample_interval * double1) AS calls,
            ROUND(SUM(_sample_interval * double2) / SUM(_sample_interval * double1), 1) AS avg_ms
     FROM mcpfs_events
     WHERE blob1 = 'tool_call' AND timestamp >= NOW() - ${interval.sql}
     GROUP BY server, tool, status
     ORDER BY calls DESC
     LIMIT 30
     FORMAT JSON`,
  ],
  [
    `Signup & username funnel (last ${interval.label})`,
    `SELECT blob1 AS event, blob4 AS source, blob5 AS outcome, SUM(_sample_interval * double1) AS total
     FROM mcpfs_events
     WHERE blob1 IN ('username_check', 'signup_attempt', 'account_created')
       AND timestamp >= NOW() - ${interval.sql}
     GROUP BY event, source, outcome
     ORDER BY event, total DESC
     FORMAT JSON`,
  ],
  [
    `Pages & features (last ${interval.label})`,
    `SELECT blob1 AS event, blob2 AS route_or_feature, blob3 AS action, SUM(_sample_interval * double1) AS total
     FROM mcpfs_events
     WHERE blob1 IN ('site_view', 'app_page_view', 'feature_use', 'run_code')
       AND timestamp >= NOW() - ${interval.sql}
     GROUP BY event, route_or_feature, action
     ORDER BY total DESC
     LIMIT 30
     FORMAT JSON`,
  ],
];

for (const [title, sql] of QUERIES) {
  process.stdout.write(`\n=== ${title} ===\n`);
  const raw = execFileSync(
    "pnpm",
    [
      "--config.verify-deps-before-run=false",
      "--dir",
      SERVER_DIR,
      "exec",
      "cf",
      "analytics-engine",
      "sql",
      "query",
      "--body",
      sql,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const parsed: { data?: readonly Record<string, unknown>[] } = JSON.parse(raw);
  const rows = parsed.data ?? [];
  if (rows.length === 0) {
    process.stdout.write("(no rows)\n");
  } else {
    console.table(rows);
  }
}
