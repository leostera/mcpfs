import { BUILTIN_PRESET_QUERIES, validateReadOnlyAnalyticsSql } from "./analytics.ts";
import {
  constantTimeEqual,
  normalizeEmail,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_MS,
  OTP_TTL_MS,
  randomDigits,
  randomTokenHex,
  SESSION_TTL_MS,
  sha256Hex,
} from "./auth.ts";
import type {
  AdminApiTokenRecord,
  AdminOtpIssueResult,
  AdminSessionInfo,
  AnalyticsDashboard,
  DoResult,
  SavedQuery,
  TimeWindow,
} from "./types.ts";

export interface SqlCursorLike {
  toArray(): readonly Record<string, unknown>[];
}

export interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlCursorLike;
}

const DASHBOARD_CACHE_TTL_MS = 60_000;

export function ensureAdminSchema(sql: SqlStorageLike): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS admin_otp (
      email TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      last_seen_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS analytics_cache (
      cache_key TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      fetched_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS saved_queries (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sql TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_api_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_prefix TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );
  `);
}

function readStr(row: Record<string, unknown>, key: string): string {
  const val = row[key];
  return typeof val === "string" ? val : "";
}

function readNum(row: Record<string, unknown>, key: string): number {
  const val = row[key];
  return typeof val === "number" ? val : 0;
}

export async function issueAdminOtpInSql(
  sql: SqlStorageLike,
  rawEmail: string,
  nowMs = Date.now(),
): Promise<DoResult<AdminOtpIssueResult>> {
  const email = normalizeEmail(rawEmail);
  if (!email.includes("@")) {
    return { ok: false, status: 400, error: "Valid email is required" };
  }
  const existing = sql
    .exec("SELECT created_at_ms FROM admin_otp WHERE email = ?", email)
    .toArray()[0];
  if (existing && nowMs - readNum(existing, "created_at_ms") < OTP_RESEND_COOLDOWN_MS) {
    return { ok: false, status: 429, error: "Please wait before requesting another code" };
  }

  const code = randomDigits(6);
  const codeHash = await sha256Hex(`${email}:${code}`);
  sql.exec(
    `INSERT INTO admin_otp (email, code_hash, attempts, created_at_ms, expires_at_ms)
     VALUES (?, ?, 0, ?, ?)
     ON CONFLICT(email) DO UPDATE SET
       code_hash = excluded.code_hash,
       attempts = 0,
       created_at_ms = excluded.created_at_ms,
       expires_at_ms = excluded.expires_at_ms`,
    email,
    codeHash,
    nowMs,
    nowMs + OTP_TTL_MS,
  );
  return {
    ok: true,
    value: { ok: true, code, expiresMinutes: Math.floor(OTP_TTL_MS / 60_000) },
  };
}

export async function verifyAdminOtpInSql(
  sql: SqlStorageLike,
  rawEmail: string,
  rawCode: string,
  nowMs = Date.now(),
): Promise<
  DoResult<{ readonly token: string; readonly email: string; readonly expiresAt: string }>
> {
  const email = normalizeEmail(rawEmail);
  const code = rawCode.replace(/[\s-]+/g, "");
  if (!email.includes("@") || !/^\d{6}$/.test(code)) {
    return { ok: false, status: 400, error: "Invalid email or 6-digit code" };
  }

  const row = sql
    .exec("SELECT code_hash, attempts, expires_at_ms FROM admin_otp WHERE email = ?", email)
    .toArray()[0];
  if (!row) {
    return { ok: false, status: 401, error: "Invalid or expired code" };
  }

  const expiresAtMs = readNum(row, "expires_at_ms");
  const attempts = readNum(row, "attempts");
  if (nowMs > expiresAtMs || attempts >= OTP_MAX_ATTEMPTS) {
    sql.exec("DELETE FROM admin_otp WHERE email = ?", email);
    return { ok: false, status: 401, error: "Invalid or expired code" };
  }

  const candidateHash = await sha256Hex(`${email}:${code}`);
  const storedHash = readStr(row, "code_hash");
  if (!constantTimeEqual(candidateHash, storedHash)) {
    const nextAttempts = attempts + 1;
    if (nextAttempts >= OTP_MAX_ATTEMPTS) {
      sql.exec("DELETE FROM admin_otp WHERE email = ?", email);
    } else {
      sql.exec("UPDATE admin_otp SET attempts = ? WHERE email = ?", nextAttempts, email);
    }
    return { ok: false, status: 401, error: "Invalid or expired code" };
  }

  sql.exec("DELETE FROM admin_otp WHERE email = ?", email);
  sql.exec("DELETE FROM admin_sessions WHERE expires_at_ms <= ?", nowMs);

  const token = randomTokenHex(32);
  const tokenHash = await sha256Hex(token);
  const sessionExpiresAtMs = nowMs + SESSION_TTL_MS;
  sql.exec(
    `INSERT INTO admin_sessions (token_hash, email, created_at_ms, expires_at_ms, last_seen_at_ms)
     VALUES (?, ?, ?, ?, ?)`,
    tokenHash,
    email,
    nowMs,
    sessionExpiresAtMs,
    nowMs,
  );
  return {
    ok: true,
    value: {
      token,
      email,
      expiresAt: new Date(sessionExpiresAtMs).toISOString(),
    },
  };
}

export async function validateAdminSessionInSql(
  sql: SqlStorageLike,
  token: string,
  nowMs = Date.now(),
): Promise<AdminSessionInfo | null> {
  if (!token || token.length < 32) return null;
  const tokenHash = await sha256Hex(token);
  const row = sql
    .exec("SELECT email, expires_at_ms FROM admin_sessions WHERE token_hash = ?", tokenHash)
    .toArray()[0];
  if (!row) return null;
  const expiresAtMs = readNum(row, "expires_at_ms");
  if (nowMs >= expiresAtMs) {
    sql.exec("DELETE FROM admin_sessions WHERE token_hash = ?", tokenHash);
    return null;
  }
  sql.exec("UPDATE admin_sessions SET last_seen_at_ms = ? WHERE token_hash = ?", nowMs, tokenHash);
  return {
    email: readStr(row, "email"),
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export async function revokeAdminSessionInSql(sql: SqlStorageLike, token: string): Promise<void> {
  if (!token) return;
  const tokenHash = await sha256Hex(token);
  sql.exec("DELETE FROM admin_sessions WHERE token_hash = ?", tokenHash);
}

export function readCachedDashboardInSql(
  sql: SqlStorageLike,
  window: TimeWindow,
  nowMs = Date.now(),
): AnalyticsDashboard | null {
  const row = sql
    .exec("SELECT payload_json, fetched_at_ms FROM analytics_cache WHERE cache_key = ?", window)
    .toArray()[0];
  if (!row) return null;
  if (nowMs - readNum(row, "fetched_at_ms") > DASHBOARD_CACHE_TTL_MS) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(readStr(row, "payload_json"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const obj: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));
    if (obj.window !== window || !Array.isArray(obj.summary)) return null;
    return {
      window,
      configured: obj.configured === true,
      cached: true,
      fetchedAt:
        typeof obj.fetchedAt === "string"
          ? obj.fetchedAt
          : new Date(readNum(row, "fetched_at_ms")).toISOString(),
      error: typeof obj.error === "string" ? obj.error : null,
      summary: Array.isArray(obj.summary) ? obj.summary : [],
      funnel: Array.isArray(obj.funnel) ? obj.funnel : [],
      timeseries: Array.isArray(obj.timeseries) ? obj.timeseries : [],
      topTools: Array.isArray(obj.topTools) ? obj.topTools : [],
      pages: Array.isArray(obj.pages) ? obj.pages : [],
      features: Array.isArray(obj.features) ? obj.features : [],
      guards: Array.isArray(obj.guards) ? obj.guards : [],
    };
  } catch {
    return null;
  }
}

export function writeCachedDashboardInSql(
  sql: SqlStorageLike,
  dashboard: AnalyticsDashboard,
  nowMs = Date.now(),
): void {
  sql.exec(
    `INSERT INTO analytics_cache (cache_key, payload_json, fetched_at_ms)
     VALUES (?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET
       payload_json = excluded.payload_json,
       fetched_at_ms = excluded.fetched_at_ms`,
    dashboard.window,
    JSON.stringify(dashboard),
    nowMs,
  );
}

export function listSavedQueriesInSql(sql: SqlStorageLike): readonly SavedQuery[] {
  const customRows = sql
    .exec("SELECT id, name, sql, created_at FROM saved_queries ORDER BY created_at DESC LIMIT 50")
    .toArray();
  const custom: SavedQuery[] = customRows.map((row) => ({
    id: readStr(row, "id"),
    name: readStr(row, "name"),
    sql: readStr(row, "sql"),
    builtin: false,
    createdAt: readStr(row, "created_at"),
  }));
  const builtins: SavedQuery[] = BUILTIN_PRESET_QUERIES.map((preset) => ({
    id: preset.id,
    name: preset.name,
    sql: preset.sql,
    builtin: true,
    createdAt: "",
  }));
  return [...builtins, ...custom];
}

export function saveQueryInSql(
  sql: SqlStorageLike,
  rawName: string,
  rawQuery: string,
  nowMs = Date.now(),
): DoResult<SavedQuery> {
  const name = rawName.trim().slice(0, 80);
  if (!name) {
    return { ok: false, status: 400, error: "Query name is required" };
  }
  const checked = validateReadOnlyAnalyticsSql(rawQuery);
  if (!checked.ok) {
    return { ok: false, status: 400, error: checked.error };
  }
  const id = `q_${randomTokenHex(8)}`;
  const createdAt = new Date(nowMs).toISOString();
  const storedSql = rawQuery.trim();
  sql.exec(
    "INSERT INTO saved_queries (id, name, sql, created_at) VALUES (?, ?, ?, ?)",
    id,
    name,
    storedSql,
    createdAt,
  );
  return {
    ok: true,
    value: { id, name, sql: storedSql, builtin: false, createdAt },
  };
}

export function deleteSavedQueryInSql(
  sql: SqlStorageLike,
  id: string,
): DoResult<{ readonly deleted: boolean }> {
  const trimmed = id.trim();
  if (!trimmed || trimmed.startsWith("preset-")) {
    return { ok: false, status: 400, error: "Cannot delete built-in preset" };
  }
  const existing = sql.exec("SELECT id FROM saved_queries WHERE id = ?", trimmed).toArray();
  if (existing.length === 0) {
    return { ok: true, value: { deleted: false } };
  }
  sql.exec("DELETE FROM saved_queries WHERE id = ?", trimmed);
  return { ok: true, value: { deleted: true } };
}

function readOptionalStr(row: Record<string, unknown>, key: string): string | null {
  const val = row[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}

export async function createApiTokenInSql(
  sql: SqlStorageLike,
  rawName: string,
  createdBy: string,
  nowMs = Date.now(),
): Promise<DoResult<{ readonly record: AdminApiTokenRecord; readonly token: string }>> {
  const name = rawName.trim().slice(0, 80);
  if (!name) {
    return { ok: false, status: 400, error: "Token name is required" };
  }
  const id = `tok_${randomTokenHex(8)}`;
  const rawSecret = randomTokenHex(24);
  const token = `mcpfs_adm_${rawSecret}`;
  const tokenPrefix = `${token.slice(0, 16)}…`;
  const tokenHash = await sha256Hex(token);
  const createdAt = new Date(nowMs).toISOString();
  sql.exec(
    `INSERT INTO admin_api_tokens
       (id, name, token_prefix, token_hash, created_by, created_at, last_used_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
    id,
    name,
    tokenPrefix,
    tokenHash,
    createdBy,
    createdAt,
  );
  return {
    ok: true,
    value: {
      token,
      record: {
        id,
        name,
        tokenPrefix,
        createdBy,
        createdAt,
        lastUsedAt: null,
        revokedAt: null,
      },
    },
  };
}

export function listApiTokensInSql(sql: SqlStorageLike): readonly AdminApiTokenRecord[] {
  const rows = sql
    .exec(
      `SELECT id, name, token_prefix, created_by, created_at, last_used_at, revoked_at
       FROM admin_api_tokens
       ORDER BY created_at DESC
       LIMIT 100`,
    )
    .toArray();
  return rows.map((row) => ({
    id: readStr(row, "id"),
    name: readStr(row, "name"),
    tokenPrefix: readStr(row, "token_prefix"),
    createdBy: readStr(row, "created_by"),
    createdAt: readStr(row, "created_at"),
    lastUsedAt: readOptionalStr(row, "last_used_at"),
    revokedAt: readOptionalStr(row, "revoked_at"),
  }));
}

export function revokeApiTokenInSql(
  sql: SqlStorageLike,
  id: string,
  nowMs = Date.now(),
): DoResult<{ readonly revoked: boolean }> {
  const trimmed = id.trim();
  if (!trimmed) {
    return { ok: false, status: 400, error: "Token id is required" };
  }
  const row = sql
    .exec("SELECT id, revoked_at FROM admin_api_tokens WHERE id = ?", trimmed)
    .toArray()[0];
  if (!row) {
    return { ok: true, value: { revoked: false } };
  }
  if (readOptionalStr(row, "revoked_at")) {
    return { ok: true, value: { revoked: false } };
  }
  sql.exec(
    "UPDATE admin_api_tokens SET revoked_at = ? WHERE id = ?",
    new Date(nowMs).toISOString(),
    trimmed,
  );
  return { ok: true, value: { revoked: true } };
}

export async function validateApiTokenInSql(
  sql: SqlStorageLike,
  token: string,
  nowMs = Date.now(),
): Promise<AdminSessionInfo | null> {
  if (!token || !token.startsWith("mcpfs_adm_") || token.length < 32) {
    return null;
  }
  const tokenHash = await sha256Hex(token);
  const row = sql
    .exec(
      "SELECT id, name, created_by, revoked_at FROM admin_api_tokens WHERE token_hash = ?",
      tokenHash,
    )
    .toArray()[0];
  if (!row) return null;
  if (readOptionalStr(row, "revoked_at")) return null;
  sql.exec(
    "UPDATE admin_api_tokens SET last_used_at = ? WHERE id = ?",
    new Date(nowMs).toISOString(),
    readStr(row, "id"),
  );
  return {
    email: `token:${readStr(row, "name")}`,
    expiresAt: "",
  };
}
