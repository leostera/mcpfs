/**
 * Query GDPR-clean product analytics from Cloudflare Workers Analytics Engine (`mcpfs_events`).
 *
 * Usage:
 *   npx tsx scripts/analytics.ts [hours=24]
 */
import { execFileSync } from "node:child_process";

const ACCOUNT_ID = "0f436d2aabf1f872be90b8dd9d5715e6";
const rawHours = Number.parseInt(process.argv[2] ?? "24", 10);
const hours = Number.isInteger(rawHours) && rawHours > 0 && rawHours <= 24 * 90 ? rawHours : 24;

const QUERIES: ReadonlyArray<readonly [string, string]> = [
  [
    `Event summary (last ${hours}h)`,
    `SELECT blob1 AS event, blob4 AS source, blob5 AS status, SUM(_sample_interval * double1) AS total
     FROM mcpfs_events
     WHERE timestamp >= NOW() - INTERVAL '${hours}' HOUR
     GROUP BY event, source, status
     ORDER BY total DESC
     LIMIT 30`,
  ],
  [
    `Top MCP servers & tools called (last ${hours}h, metadata only)`,
    `SELECT blob2 AS server, blob3 AS tool, blob4 AS transport, blob5 AS status,
            SUM(_sample_interval * double1) AS calls,
            ROUND(SUM(_sample_interval * double2) / SUM(_sample_interval * double1), 1) AS avg_ms
     FROM mcpfs_events
     WHERE timestamp >= NOW() - INTERVAL '${hours}' HOUR AND blob1 = 'tool_call'
     GROUP BY server, tool, transport, status
     ORDER BY calls DESC
     LIMIT 25`,
  ],
  [
    `Page & site views (last ${hours}h)`,
    `SELECT blob1 AS kind, blob2 AS route, SUM(_sample_interval * double1) AS views
     FROM mcpfs_events
     WHERE timestamp >= NOW() - INTERVAL '${hours}' HOUR AND blob1 IN ('site_view', 'app_page_view')
     GROUP BY kind, route
     ORDER BY views DESC
     LIMIT 25`,
  ],
];

for (const [title, sql] of QUERIES) {
  process.stdout.write(`\n=== ${title} ===\n`);
  const out = execFileSync(
    "pnpm",
    [
      "--config.verify-deps-before-run=false",
      "--dir",
      "packages/mcpfs-server",
      "exec",
      "cf",
      "sql",
      "query",
      "--scope-account",
      ACCOUNT_ID,
      sql,
    ],
    { encoding: "utf8" },
  );
  process.stdout.write(out);
}
