import { requiredGoogleScope, missingGoogleScopeMessage } from "../connectors/google-consent.js";
import { parseLocalMcpConfigJson } from "../connectors/local-mcp.js";
import { parseConnectorConfigJson } from "../connectors/config.js";
import {
  parseServerKind,
} from "../connectors/types.js";
import {
  parseDecryptedOAuthClient,
  parseDecryptedOAuthGrant,
  parseStoredDiscovery,
  type OAuthClient,
  type OAuthGrant,
} from "../mcp-oauth.js";
import { requiresSearchApiKey } from "./catalog/types.js";
import { findCuratedAppByUrl } from "./catalog/apps-catalog.js";
import { computeUserSlug, decryptJsonEnvelope } from "../secrets.js";
import { formatPublicSessionRow } from "../auth.js";
import { constantTimeEqualStrings } from "./mcp-oauth-as.js";
import { WEB_SESSION_RENEW_THRESHOLD_MS, WEB_SESSION_TTL_SECONDS } from "./web-auth.js";
import {
  HttpError,
  isRecord,
  parseValidName,
  type AuditCallEntry,
  type AuditQueryOptions,
  type DiscoveredServer,
  type McpTool,
  type PendingOAuthFlowStatus,
  type PublicServerInfo,
  type PublicSessionInfo,
  type ServerConnectionStatus,
  type SessionKind,
  type SessionRequestMeta,
  type SyncRecord,
  type ToolSearchHit,
} from "../types.js";

export interface AccountMetaRow {
  [key: string]: SqlStorageValue;
  user_id: string;
  user_slug: string;
  config_version: number;
  next_oauth_generation: number;
  servers_repo: string | null;
  servers_remote: string | null;
  skills_repo: string | null;
  skills_remote: string | null;
  home_repo: string | null;
  home_remote: string | null;
  self_origin: string | null;
  created_at: string;
}

export interface ServerRow {
  [key: string]: SqlStorageValue;
  name: string;
  url: string;
  kind: string;
  connector_config_json: string | null;
  headers_enc: string | null;
  has_headers: number;
  updated_at: string;
  status: string;
  last_error: string | null;
  oauth_discovery_json: string | null;
  oauth_client_enc: string | null;
  oauth_grant_enc: string | null;
  oauth_verified_scope: string | null;
  oauth_generation: number;
  oauth_expires_at_ms: number | null;
  oauth_app_id: string | null;
}

export interface SessionLookupRow {
  [key: string]: SqlStorageValue;
  device_id: string;
  device_name: string;
  allowed_servers_json: string | null;
  allowed_skills_json: string | null;
  allowed_workspaces_json: string | null;
}

export interface CompletedOAuthFlowResult {
  readonly serverName: string;
  readonly serverUrl?: string;
  readonly templateId?: string;
  readonly generation: number;
  readonly toolsCount?: number;
  readonly serverStatus?: ServerConnectionStatus;
  readonly syncError?: string;
  readonly returnTo?: string;
}

export interface CompletedOAuthFlowError {
  readonly status: number;
  readonly error: string;
  readonly errorCode?: string;
  readonly extra?: Record<string, unknown>;
}

export interface OAuthFlowRow {
  [key: string]: SqlStorageValue;
  flow_hash: string;
  flow_id: string | null;
  server_name: string;
  code_verifier: string;
  cookie_nonce_hash: string | null;
  requested_google_scope: string | null;
  opened: number;
  redeemed: number;
  created_at_ms: number;
  expires_at_ms: number;
  return_to: string | null;
  completed_result_json: string | null;
  completed_error_json: string | null;
  completed_at_ms: number | null;
}

export interface PendingOAuthServerRow {
  [key: string]: SqlStorageValue;
  flow_id: string;
  flow_hash: string | null;
  server_name: string;
  url: string;
  kind: string;
  connector_config_json: string | null;
  headers_enc: string | null;
  has_headers: number;
  oauth_discovery_json: string | null;
  oauth_client_enc: string | null;
  oauth_app_id: string | null;
  status: string;
  tools_count: number | null;
  error: string | null;
  created_at_ms: number;
  expires_at_ms: number;
  return_to: string | null;
}

interface SessionListRow {
  [key: string]: SqlStorageValue;
  device_id: string;
  device_name: string;
  kind: string | null;
  created_at: string;
  last_active_at: string | null;
  expires_at_ms: number;
  allowed_servers_json: string | null;
  allowed_skills_json: string | null;
  allowed_workspaces_json: string | null;
  client_ip: string | null;
  location: string | null;
  user_agent: string | null;
}

interface ServerToolCountRow {
  [key: string]: SqlStorageValue;
  server_name: string;
  tool_count: number;
}

export interface CallLogRow {
  [key: string]: SqlStorageValue;
  id: string;
  device_id: string;
  device_name: string | null;
  session_kind: string | null;
  agent_id: string | null;
  agent_name: string | null;
  location: string | null;
  ip: string | null;
  user_agent: string | null;
  server: string;
  tool: string;
  at: string;
  at_ms: number;
  duration_ms: number;
  is_error: number;
  error_summary: string | null;
}

export interface CallLogCallerMetadata {
  readonly deviceName: string | null;
  readonly sessionKind: SessionKind | null;
  readonly agentId: string | null;
  readonly agentName: string | null;
  readonly location: string | null;
  readonly ip: string | null;
  readonly userAgent: string | null;
}

export interface WorkspaceRow {
  [key: string]: SqlStorageValue;
  name: string;
  repo: string;
  remote: string;
  created_at: string;
}

export interface ToolCatalogRow {
  [key: string]: SqlStorageValue;
  server_name: string;
  tool_name: string;
  description: string;
  input_schema_json: string;
  output_schema_json: string | null;
  updated_at: string;
}

interface SyncStateRow {
  [key: string]: SqlStorageValue;
  repo: string;
  remote: string;
  commit_sha: string;
  config_version: number;
  changed: number;
  synced_at: string;
  summary_json: string;
}

interface MinNumberRow {
  [key: string]: SqlStorageValue;
  min_val: number | null;
}

export function ensureAccountSchema(sql: SqlExecLike): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS account_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      user_id TEXT NOT NULL,
      user_slug TEXT NOT NULL,
      config_version INTEGER NOT NULL DEFAULT 0,
      next_oauth_generation INTEGER NOT NULL DEFAULT 0,
      servers_repo TEXT,
      servers_remote TEXT,
      skills_repo TEXT,
      skills_remote TEXT,
      home_repo TEXT,
      home_remote TEXT,
      self_origin TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS servers (
      name TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'mcp',
      connector_config_json TEXT,
      headers_enc TEXT,
      has_headers INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ready',
      last_error TEXT,
      oauth_discovery_json TEXT,
      oauth_client_enc TEXT,
      oauth_grant_enc TEXT,
      oauth_verified_scope TEXT,
      oauth_generation INTEGER NOT NULL DEFAULT 0,
      oauth_expires_at_ms INTEGER,
      oauth_app_id TEXT
    );
    CREATE TABLE IF NOT EXISTS device_sessions (
      device_id TEXT PRIMARY KEY,
      device_name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'device',
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_active_at TEXT,
      expires_at_ms INTEGER NOT NULL,
      allowed_servers_json TEXT,
      allowed_skills_json TEXT,
      allowed_workspaces_json TEXT,
      client_ip TEXT,
      location TEXT,
      user_agent TEXT
    );
    CREATE TABLE IF NOT EXISTS web_handoffs (
      token_hash TEXT PRIMARY KEY,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_web_handoffs_expires
      ON web_handoffs (expires_at_ms);
    CREATE TABLE IF NOT EXISTS oauth_auth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      client_name TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      allowed_servers_json TEXT,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_expires
      ON oauth_auth_codes (expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_device_sessions_expires
      ON device_sessions (expires_at_ms);
    CREATE TABLE IF NOT EXISTS oauth_flows (
      flow_hash TEXT PRIMARY KEY,
      flow_id TEXT,
      server_name TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      cookie_nonce_hash TEXT,
      requested_google_scope TEXT,
      opened INTEGER NOT NULL DEFAULT 0,
      redeemed INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      return_to TEXT,
      completed_result_json TEXT,
      completed_error_json TEXT,
      completed_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_flows_expires
      ON oauth_flows (expires_at_ms);
    CREATE TABLE IF NOT EXISTS pending_oauth_servers (
      flow_id TEXT PRIMARY KEY,
      flow_hash TEXT,
      server_name TEXT NOT NULL,
      url TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'mcp',
      connector_config_json TEXT,
      headers_enc TEXT,
      has_headers INTEGER NOT NULL DEFAULT 0,
      oauth_discovery_json TEXT,
      oauth_client_enc TEXT,
      oauth_app_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      tools_count INTEGER,
      error TEXT,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      return_to TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_pending_oauth_servers_expires
      ON pending_oauth_servers (expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_pending_oauth_servers_name
      ON pending_oauth_servers (server_name);
    CREATE TABLE IF NOT EXISTS call_log (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      device_name TEXT,
      session_kind TEXT,
      agent_id TEXT,
      agent_name TEXT,
      location TEXT,
      ip TEXT,
      user_agent TEXT,
      server TEXT NOT NULL,
      tool TEXT NOT NULL,
      at TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      is_error INTEGER NOT NULL DEFAULT 0,
      error_summary TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_call_log_at_ms
      ON call_log (at_ms DESC);
    CREATE TABLE IF NOT EXISTS workspaces (
      name TEXT PRIMARY KEY,
      repo TEXT NOT NULL UNIQUE,
      remote TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deleted_workspaces (
      name TEXT PRIMARY KEY,
      deleted_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      system_prompt TEXT NOT NULL DEFAULT '',
      endpoint_url TEXT,
      remote_agent_id TEXT,
      allowed_servers_json TEXT NOT NULL DEFAULT '[]',
      skills_json TEXT NOT NULL DEFAULT '[]',
      workspace TEXT,
      session_device_id TEXT,
      mcp_token_enc TEXT,
      provider_secret_enc TEXT,
      has_credentials INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      config_json TEXT NOT NULL,
      secret_enc TEXT NOT NULL,
      connected_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS provider_oauth_flows (
      flow_id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      state_enc TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_provider_oauth_flows_expires
      ON provider_oauth_flows (expires_at_ms);
    CREATE TABLE IF NOT EXISTS oauth_apps (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      name TEXT NOT NULL,
      client_id TEXT NOT NULL,
      client_secret_enc TEXT,
      authorization_endpoint TEXT,
      token_endpoint TEXT,
      discovery_url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_apps_provider
      ON oauth_apps (provider);
    CREATE INDEX IF NOT EXISTS idx_agents_created ON agents(created_at);
    CREATE TABLE IF NOT EXISTS sync_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      repo TEXT NOT NULL,
      remote TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      config_version INTEGER NOT NULL,
      changed INTEGER NOT NULL,
      synced_at TEXT NOT NULL,
      summary_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tool_catalog (
      server_name TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      input_schema_json TEXT NOT NULL,
      output_schema_json TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (server_name, tool_name)
    );
    CREATE INDEX IF NOT EXISTS idx_tool_catalog_server
      ON tool_catalog (server_name);
    CREATE VIRTUAL TABLE IF NOT EXISTS tool_catalog_fts USING fts5(
      server_name,
      tool_name,
      search_terms,
      description,
      tokenize='porter unicode61'
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS tool_catalog_trigram USING fts5(
      server_name,
      tool_name,
      description,
      tokenize='trigram'
    );
    CREATE TABLE IF NOT EXISTS repo_summaries (
      repo_name TEXT PRIMARY KEY,
      head_oid TEXT NOT NULL,
      last_commit_json TEXT,
      file_count INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `);

  const migrations = [
    "ALTER TABLE account_meta ADD COLUMN self_origin TEXT",
    "ALTER TABLE account_meta ADD COLUMN home_repo TEXT",
    "ALTER TABLE account_meta ADD COLUMN home_remote TEXT",
    "ALTER TABLE account_meta ADD COLUMN next_oauth_generation INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE servers ADD COLUMN status TEXT NOT NULL DEFAULT 'ready'",
    "ALTER TABLE servers ADD COLUMN last_error TEXT",
    "ALTER TABLE servers ADD COLUMN oauth_discovery_json TEXT",
    "ALTER TABLE servers ADD COLUMN oauth_client_enc TEXT",
    "ALTER TABLE servers ADD COLUMN oauth_grant_enc TEXT",
    "ALTER TABLE servers ADD COLUMN oauth_verified_scope TEXT",
    "ALTER TABLE oauth_flows ADD COLUMN requested_google_scope TEXT",
    "ALTER TABLE servers ADD COLUMN oauth_generation INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE servers ADD COLUMN oauth_expires_at_ms INTEGER",
    "ALTER TABLE device_sessions ADD COLUMN allowed_servers_json TEXT",
    "ALTER TABLE device_sessions ADD COLUMN allowed_skills_json TEXT",
    "ALTER TABLE device_sessions ADD COLUMN allowed_workspaces_json TEXT",
    "ALTER TABLE device_sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'device'",
    "ALTER TABLE device_sessions ADD COLUMN last_active_at TEXT",
    "ALTER TABLE device_sessions ADD COLUMN client_ip TEXT",
    "ALTER TABLE device_sessions ADD COLUMN location TEXT",
    "ALTER TABLE device_sessions ADD COLUMN user_agent TEXT",
    "ALTER TABLE oauth_flows ADD COLUMN flow_id TEXT",
    "ALTER TABLE oauth_flows ADD COLUMN return_to TEXT",
    "ALTER TABLE oauth_flows ADD COLUMN completed_result_json TEXT",
    "ALTER TABLE oauth_flows ADD COLUMN completed_error_json TEXT",
    "ALTER TABLE oauth_flows ADD COLUMN completed_at_ms INTEGER",
    "ALTER TABLE pending_oauth_servers ADD COLUMN return_to TEXT",
    "ALTER TABLE call_log ADD COLUMN device_name TEXT",
    "ALTER TABLE call_log ADD COLUMN session_kind TEXT",
    "ALTER TABLE call_log ADD COLUMN agent_id TEXT",
    "ALTER TABLE call_log ADD COLUMN agent_name TEXT",
    "ALTER TABLE call_log ADD COLUMN location TEXT",
    "ALTER TABLE call_log ADD COLUMN ip TEXT",
    "ALTER TABLE call_log ADD COLUMN user_agent TEXT",
    "ALTER TABLE call_log ADD COLUMN error_summary TEXT",
    "ALTER TABLE servers ADD COLUMN kind TEXT NOT NULL DEFAULT 'mcp'",
    "ALTER TABLE servers ADD COLUMN connector_config_json TEXT",
    "ALTER TABLE pending_oauth_servers ADD COLUMN kind TEXT NOT NULL DEFAULT 'mcp'",
    "ALTER TABLE pending_oauth_servers ADD COLUMN connector_config_json TEXT",
    "ALTER TABLE servers ADD COLUMN oauth_app_id TEXT",
    "ALTER TABLE pending_oauth_servers ADD COLUMN oauth_app_id TEXT",
  ];
  for (const stmt of migrations) {
    try {
      sql.exec(stmt);
    } catch {
      // Column already exists.
    }
  }
}

export interface SqlExecLike {
  exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): T[] };
}

export function readAccountMetaRow(sql: SqlExecLike): AccountMetaRow | null {
  const rows = sql
    .exec<AccountMetaRow>(
      `SELECT user_id, user_slug, config_version, next_oauth_generation, servers_repo, servers_remote,
              skills_repo, skills_remote, home_repo, home_remote, self_origin, created_at
       FROM account_meta WHERE id = 1`,
    )
    .toArray();
  return rows[0] ?? null;
}

export function bumpAccountConfigVersion(sql: SqlStorage): number {
  sql.exec("UPDATE account_meta SET config_version = config_version + 1 WHERE id = 1");
  return readAccountMetaRow(sql)?.config_version ?? 0;
}

/**
 * Allocate a strictly monotonic per-account OAuth generation counter so
 * delete + recreate of a server never reuses a prior generation number (kills ABA races).
 */
export function allocateNextOAuthGeneration(sql: SqlStorage): number {
  const rows = sql
    .exec<{ [key: string]: SqlStorageValue; next_oauth_generation: number }>(
      `UPDATE account_meta
       SET next_oauth_generation = next_oauth_generation + 1
       WHERE id = 1
       RETURNING next_oauth_generation`,
    )
    .toArray();
  return rows[0]?.next_oauth_generation ?? 1;
}

export function readServerRows(sql: SqlExecLike): ServerRow[] {
  try {
    return sql
      .exec<ServerRow>(
        `SELECT name, url, kind, connector_config_json, headers_enc, has_headers, updated_at, status, last_error,
                oauth_discovery_json, oauth_client_enc, oauth_grant_enc,
                oauth_generation, oauth_expires_at_ms, oauth_app_id, oauth_verified_scope
         FROM servers ORDER BY name ASC`,
      )
      .toArray();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no such column.*oauth_app_id/i.test(msg)) throw err;
    return sql
      .exec<ServerRow>(
        `SELECT name, url, kind, connector_config_json, headers_enc, has_headers, updated_at, status, last_error,
                oauth_discovery_json, oauth_client_enc, oauth_grant_enc,
                oauth_generation, oauth_expires_at_ms
         FROM servers ORDER BY name ASC`,
      )
      .toArray()
      .map((row) => ({ ...row, oauth_app_id: null }));
  }
}

export function upsertServerRowAtomic(
  storage: DurableObjectStorage,
  params: {
    readonly name: string;
    readonly url: string;
    readonly kind?: string;
    readonly connectorConfigJson?: string | null;
    readonly headersEnc: string | null;
    readonly hasHeaders: boolean;
    readonly updatedAt: string;
    readonly nextStatus: ServerConnectionStatus;
    readonly urlChanged: boolean;
    readonly clearOAuthConfig?: boolean;
  },
): void {
  const sql = storage.sql;
  const kind = params.kind ?? "mcp";
  const connectorConfigJson = params.connectorConfigJson ?? null;
  storage.transactionSync(() => {
    if (params.urlChanged || params.clearOAuthConfig) {
      const nextGen = allocateNextOAuthGeneration(sql);
      sql.exec(
        `INSERT INTO servers (
           name, url, kind, connector_config_json, headers_enc, has_headers, updated_at, status, last_error,
           oauth_discovery_json, oauth_client_enc, oauth_grant_enc,
           oauth_generation, oauth_expires_at_ms, oauth_app_id
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, NULL, NULL)
         ON CONFLICT(name) DO UPDATE SET
           url = excluded.url,
           kind = excluded.kind,
           connector_config_json = excluded.connector_config_json,
           headers_enc = excluded.headers_enc,
           has_headers = excluded.has_headers,
           updated_at = excluded.updated_at,
           status = excluded.status,
           last_error = NULL,
           oauth_discovery_json = NULL,
           oauth_client_enc = NULL,
           oauth_grant_enc = NULL,
           oauth_verified_scope = NULL,
           oauth_generation = excluded.oauth_generation,
           oauth_expires_at_ms = NULL,
           oauth_app_id = NULL`,
        params.name,
        params.url,
        kind,
        connectorConfigJson,
        params.headersEnc,
        params.hasHeaders ? 1 : 0,
        params.updatedAt,
        params.nextStatus,
        nextGen,
      );
      sql.exec("DELETE FROM oauth_flows WHERE server_name = ?", params.name);
      sql.exec("DELETE FROM pending_oauth_servers WHERE server_name = ? AND status = 'pending'", params.name);
    } else {
      const previous = readServerRow(sql, params.name);
      const headersChanged = previous !== null && (previous.headers_enc !== params.headersEnc || previous.has_headers !== (params.hasHeaders ? 1 : 0));
      sql.exec(
        `INSERT INTO servers (name, url, kind, connector_config_json, headers_enc, has_headers, updated_at, status, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(name) DO UPDATE SET
           url = excluded.url,
           kind = excluded.kind,
           connector_config_json = excluded.connector_config_json,
           headers_enc = excluded.headers_enc,
           has_headers = excluded.has_headers,
           updated_at = excluded.updated_at,
           status = excluded.status,
           last_error = NULL`,
        params.name,
        params.url,
        kind,
        connectorConfigJson,
        params.headersEnc,
        params.hasHeaders ? 1 : 0,
        params.updatedAt,
        params.nextStatus,
      );
      if (headersChanged) {
        // An explicit credential update supersedes staged sign-ins, even when the
        // URL is unchanged. An older callback must not erase the newer key.
        const nextGen = allocateNextOAuthGeneration(sql);
        sql.exec("UPDATE servers SET oauth_generation = ? WHERE name = ?", nextGen, params.name);
        sql.exec("DELETE FROM oauth_flows WHERE server_name = ?", params.name);
        sql.exec("DELETE FROM pending_oauth_servers WHERE server_name = ? AND status = 'pending'", params.name);
      }
    }
    bumpAccountConfigVersion(sql);
  });
}

export function deleteServerRowAtomic(storage: DurableObjectStorage, name: string): boolean {
  const sql = storage.sql;
  return storage.transactionSync(() => {
    const rows = sql
      .exec<{ [key: string]: SqlStorageValue; name: string }>(
        "DELETE FROM servers WHERE name = ? RETURNING name",
        name,
      )
      .toArray();
    if (rows.length === 0) {
      return false;
    }
    sql.exec("DELETE FROM oauth_flows WHERE server_name = ?", name);
    sql.exec("DELETE FROM pending_oauth_servers WHERE server_name = ?", name);
    sql.exec("DELETE FROM tool_catalog WHERE server_name = ?", name);
    sql.exec("DELETE FROM tool_catalog_fts WHERE server_name = ?", name);
    sql.exec("DELETE FROM tool_catalog_trigram WHERE server_name = ?", name);
    bumpAccountConfigVersion(sql);
    return true;
  });
}

export function readServerRow(sql: SqlExecLike, name: string): ServerRow | null {
  try {
    const rows = sql
      .exec<ServerRow>(
        `SELECT name, url, kind, connector_config_json, headers_enc, has_headers, updated_at, status, last_error,
                oauth_discovery_json, oauth_client_enc, oauth_grant_enc,
                oauth_generation, oauth_expires_at_ms, oauth_app_id, oauth_verified_scope
         FROM servers WHERE name = ?`,
        name,
      )
      .toArray();
    return rows[0] ?? null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no such column.*oauth_app_id/i.test(msg)) throw err;
    const rows = sql
      .exec<ServerRow>(
        `SELECT name, url, kind, connector_config_json, headers_enc, has_headers, updated_at, status, last_error,
                oauth_discovery_json, oauth_client_enc, oauth_grant_enc,
                oauth_generation, oauth_expires_at_ms
         FROM servers WHERE name = ?`,
        name,
      )
      .toArray();
    const row = rows[0];
    return row ? { ...row, oauth_app_id: null } : null;
  }
}

/** Do not dispatch with credentials prepared for an earlier incarnation of this alias.
 * A normal refresh changes the encrypted grant/expiry, not the target identity. */
export function readBoundServerRow(sql: SqlExecLike, expected: ServerRow): ServerRow {
  const live = readServerRow(sql, expected.name);
  if (!live) throw new HttpError(404, `Unknown server "${expected.name}"`);
  if (live.oauth_generation !== expected.oauth_generation || live.kind !== expected.kind ||
      live.url !== expected.url || live.connector_config_json !== expected.connector_config_json ||
      live.oauth_client_enc !== expected.oauth_client_enc || live.headers_enc !== expected.headers_enc ||
      live.has_headers !== expected.has_headers ||
      live.oauth_app_id !== expected.oauth_app_id) {
    throw new HttpError(401, `Server "${expected.name}" credentials rotated during request; retry`,
      undefined, "credentials_rotated", { server: expected.name });
  }
  return live;
}

export function readOAuthFlowRow(sql: SqlStorage, flowHash: string): OAuthFlowRow | null {
  const rows = sql
    .exec<OAuthFlowRow>(
      `SELECT flow_hash, flow_id, server_name, code_verifier, cookie_nonce_hash, requested_google_scope,
              opened, redeemed, created_at_ms, expires_at_ms, return_to,
              completed_result_json, completed_error_json, completed_at_ms
       FROM oauth_flows WHERE flow_hash = ?`,
      flowHash,
    )
    .toArray();
  return rows[0] ?? null;
}

export function parseCompletedOAuthFlowResult(
  raw: string | null | undefined,
): CompletedOAuthFlowResult | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      typeof parsed.serverName !== "string" ||
      typeof parsed.generation !== "number"
    ) {
      return null;
    }
    const serverStatus =
      typeof parsed.serverStatus === "string"
        ? parseServerStatus(parsed.serverStatus)
        : undefined;
    return {
      serverName: parsed.serverName,
      ...(typeof parsed.serverUrl === "string" ? { serverUrl: parsed.serverUrl } : {}),
      ...(typeof parsed.templateId === "string" ? { templateId: parsed.templateId } : {}),
      generation: parsed.generation,
      ...(typeof parsed.toolsCount === "number" ? { toolsCount: parsed.toolsCount } : {}),
      ...(serverStatus !== undefined ? { serverStatus } : {}),
      ...(typeof parsed.syncError === "string" ? { syncError: parsed.syncError } : {}),
      ...(typeof parsed.returnTo === "string" ? { returnTo: parsed.returnTo } : {}),
    };
  } catch {
    return null;
  }
}

export function parseCompletedOAuthFlowError(
  raw: string | null | undefined,
): CompletedOAuthFlowError | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      typeof parsed.status !== "number" ||
      typeof parsed.error !== "string"
    ) {
      return null;
    }
    return {
      status: parsed.status,
      error: parsed.error,
      ...(typeof parsed.errorCode === "string" ? { errorCode: parsed.errorCode } : {}),
      ...(isRecord(parsed.extra) ? { extra: parsed.extra } : {}),
    };
  } catch {
    return null;
  }
}

export function recordOAuthFlowTerminalResult(
  sql: SqlStorage,
  flowHash: string,
  result: CompletedOAuthFlowResult,
  completedAtMs: number,
): void {
  sql.exec(
    `UPDATE oauth_flows
     SET completed_result_json = ?,
         completed_error_json = NULL,
         completed_at_ms = COALESCE(completed_at_ms, ?)
     WHERE flow_hash = ?`,
    JSON.stringify(result),
    completedAtMs,
    flowHash,
  );
}

export function recordOAuthFlowTerminalError(
  sql: SqlStorage,
  flowHash: string,
  failure: CompletedOAuthFlowError,
  completedAtMs: number,
): void {
  // Never overwrite an already-committed success with a post-commit error.
  sql.exec(
    `UPDATE oauth_flows
     SET completed_error_json = ?,
         completed_at_ms = COALESCE(completed_at_ms, ?)
     WHERE flow_hash = ?
       AND completed_result_json IS NULL
       AND completed_error_json IS NULL`,
    JSON.stringify(failure),
    completedAtMs,
    flowHash,
  );
}

export function readPublicSessions(sql: SqlStorage, nowMs: number): PublicSessionInfo[] {
  const rows = sql
    .exec<SessionListRow>(
      `SELECT device_id, device_name, kind, created_at, last_active_at, expires_at_ms,
              allowed_servers_json, allowed_skills_json, allowed_workspaces_json,
              client_ip, location, user_agent
       FROM device_sessions
       WHERE expires_at_ms > ?
       ORDER BY created_at DESC`,
      nowMs,
    )
    .toArray();
  return rows.map((row) => formatPublicSessionRow(row));
}

const LAST_SEEN_THROTTLE_MS = 5 * 60_000;

export function shouldRefreshSessionActivity(
  prev: {
    readonly lastSeenAt: string | null;
    readonly ip: string | null;
    readonly location: string | null;
  },
  nowMs: number,
  meta?: SessionRequestMeta,
): boolean {
  if (meta?.ip && meta.ip !== prev.ip) return true;
  if (meta?.location && meta.location !== prev.location) return true;
  if (!prev.lastSeenAt) return true;
  const prevMs = Date.parse(prev.lastSeenAt);
  if (!Number.isFinite(prevMs)) return true;
  return nowMs - prevMs >= LAST_SEEN_THROTTLE_MS;
}

export function touchDeviceSessionLastSeen(
  sql: SqlStorage,
  deviceId: string,
  prev: {
    readonly lastSeenAt: string | null;
    readonly ip: string | null;
    readonly location: string | null;
  },
  nowMs: number,
  meta?: SessionRequestMeta,
): boolean {
  if (!shouldRefreshSessionActivity(prev, nowMs, meta)) {
    return false;
  }
  sql.exec(
    `UPDATE device_sessions
     SET last_active_at = ?,
         client_ip = COALESCE(?, client_ip),
         location = COALESCE(?, location),
         user_agent = COALESCE(?, user_agent)
     WHERE device_id = ?`,
    new Date(nowMs).toISOString(),
    meta?.ip ?? null,
    meta?.location ?? null,
    meta?.userAgent ?? null,
    deviceId,
  );
  return true;
}

export function renewWebSessionIfExpiringSoon(
  sql: SqlExecLike,
  deviceId: string,
  kind: string | null | undefined,
  expiresAtMs: number,
  nowMs: number,
): number | null {
  if (kind !== "web") return null;
  if (expiresAtMs - nowMs >= WEB_SESSION_RENEW_THRESHOLD_MS) return null;
  const nextExpiresAtMs = nowMs + WEB_SESSION_TTL_SECONDS * 1000;
  sql.exec(
    `UPDATE device_sessions
     SET expires_at_ms = ?
     WHERE device_id = ? AND kind = 'web'`,
    nextExpiresAtMs,
    deviceId,
  );
  return nextExpiresAtMs;
}

export function backfillCallLogForDeviceId(sql: SqlExecLike, deviceId: string): void {
  sql.exec(
    `UPDATE call_log
     SET device_name = COALESCE(
           device_name,
           (SELECT device_name FROM device_sessions WHERE device_sessions.device_id = call_log.device_id)
         ),
         session_kind = COALESCE(
           session_kind,
           (SELECT kind FROM device_sessions WHERE device_sessions.device_id = call_log.device_id)
         )
     WHERE device_id = ?
       AND (device_name IS NULL OR session_kind IS NULL)`,
    deviceId,
  );
}

export function backfillCallLogForDedupedSessions(
  sql: SqlExecLike,
  kind: SessionKind,
  deviceName: string,
): void {
  sql.exec(
    `UPDATE call_log
     SET device_name = COALESCE(
           device_name,
           (SELECT device_name FROM device_sessions WHERE device_sessions.device_id = call_log.device_id)
         ),
         session_kind = COALESCE(
           session_kind,
           (SELECT kind FROM device_sessions WHERE device_sessions.device_id = call_log.device_id)
         )
     WHERE (device_name IS NULL OR session_kind IS NULL)
       AND device_id IN (
         SELECT device_id FROM device_sessions
         WHERE kind = ? AND LOWER(TRIM(device_name)) = LOWER(TRIM(?))
       )`,
    kind,
    deviceName,
  );
}

export function backfillCallLogForAllSessions(
  sql: SqlExecLike,
  exceptDeviceId?: string,
): void {
  if (exceptDeviceId) {
    sql.exec(
      `UPDATE call_log
       SET device_name = COALESCE(
             device_name,
             (SELECT device_name FROM device_sessions WHERE device_sessions.device_id = call_log.device_id)
           ),
           session_kind = COALESCE(
             session_kind,
             (SELECT kind FROM device_sessions WHERE device_sessions.device_id = call_log.device_id)
           )
       WHERE (device_name IS NULL OR session_kind IS NULL)
         AND device_id != ?
         AND device_id IN (SELECT device_id FROM device_sessions)`,
      exceptDeviceId,
    );
    return;
  }
  sql.exec(
    `UPDATE call_log
     SET device_name = COALESCE(
           device_name,
           (SELECT device_name FROM device_sessions WHERE device_sessions.device_id = call_log.device_id)
         ),
         session_kind = COALESCE(
           session_kind,
           (SELECT kind FROM device_sessions WHERE device_sessions.device_id = call_log.device_id)
         )
     WHERE (device_name IS NULL OR session_kind IS NULL)
       AND device_id IN (SELECT device_id FROM device_sessions)`,
  );
}

export function backfillCallLogForExpiredSessions(sql: SqlExecLike, nowMs: number): void {
  sql.exec(
    `UPDATE call_log
     SET device_name = COALESCE(
           device_name,
           (SELECT device_name FROM device_sessions WHERE device_sessions.device_id = call_log.device_id)
         ),
         session_kind = COALESCE(
           session_kind,
           (SELECT kind FROM device_sessions WHERE device_sessions.device_id = call_log.device_id)
         )
     WHERE (device_name IS NULL OR session_kind IS NULL)
       AND device_id IN (
         SELECT device_id FROM device_sessions WHERE expires_at_ms <= ?
       )`,
    nowMs,
  );
}

export function insertDeviceSessionAtomic(
  storage: { readonly sql: SqlExecLike; transactionSync<T>(fn: () => T): T },
  row: {
    readonly deviceId: string;
    readonly deviceName: string;
    readonly kind: SessionKind;
    readonly tokenHash: string;
    readonly createdAt: string;
    readonly expiresAtMs: number;
    readonly allowedServersJson: string | null;
    readonly meta?: SessionRequestMeta;
  },
): void {
  storage.transactionSync(() => {
    if (row.kind !== "web") {
      backfillCallLogForDedupedSessions(storage.sql, row.kind, row.deviceName);
      // Enforce at most one active grant per (kind, device_name) per account so
      // re-running CLI setup or re-authorizing an OAuth client replaces its own
      // previous grant atomically without evicting sessions of another kind
      // (e.g. an OAuth client named "Claude Code" must never revoke a CLI session
      // or browser session).
      storage.sql.exec(
        `DELETE FROM device_sessions
         WHERE kind = ? AND LOWER(TRIM(device_name)) = LOWER(TRIM(?))`,
        row.kind,
        row.deviceName,
      );
    }
    storage.sql.exec(
      `INSERT INTO device_sessions (
         device_id, device_name, kind, token_hash, created_at, last_active_at,
         expires_at_ms, allowed_servers_json, client_ip, location, user_agent
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.deviceId,
      row.deviceName,
      row.kind,
      row.tokenHash,
      row.createdAt,
      row.createdAt,
      row.expiresAtMs,
      row.allowedServersJson,
      row.meta?.ip ?? null,
      row.meta?.location ?? null,
      row.meta?.userAgent ?? null,
    );
  });
}

export function revokeSessionAndPauseAgentAtomic(
  storage: { readonly sql: SqlExecLike; transactionSync<T>(fn: () => T): T },
  deviceId: string,
  nowIso: string,
): boolean {
  return storage.transactionSync(() => {
    backfillCallLogForDeviceId(storage.sql, deviceId);
    const rows = storage.sql
      .exec<{ [key: string]: SqlStorageValue; device_id: string }>(
        "DELETE FROM device_sessions WHERE device_id = ? RETURNING device_id",
        deviceId,
      )
      .toArray();
    if (rows.length === 0) return false;
    storage.sql.exec(
      `UPDATE agents
       SET status = 'paused', session_device_id = NULL, mcp_token_enc = NULL, updated_at = ?
       WHERE session_device_id = ?`,
      nowIso,
      deviceId,
    );
    return true;
  });
}

export function revokeAllSessionsAndPauseAgentsAtomic(
  storage: { readonly sql: SqlExecLike; transactionSync<T>(fn: () => T): T },
  nowIso: string,
  exceptDeviceId?: string,
): number {
  return storage.transactionSync(() => {
    backfillCallLogForAllSessions(storage.sql, exceptDeviceId);
    if (exceptDeviceId) {
      const countRows = storage.sql
        .exec<{ [key: string]: SqlStorageValue; count: number }>(
          "SELECT COUNT(*) AS count FROM device_sessions WHERE device_id != ?",
          exceptDeviceId,
        )
        .toArray();
      const revoked = countRows[0]?.count ?? 0;
      storage.sql.exec("DELETE FROM device_sessions WHERE device_id != ?", exceptDeviceId);
      storage.sql.exec(
        `UPDATE agents
         SET status = 'paused', session_device_id = NULL, mcp_token_enc = NULL, updated_at = ?
         WHERE session_device_id IS NOT NULL AND session_device_id != ?`,
        nowIso,
        exceptDeviceId,
      );
      return revoked;
    }
    const countRows = storage.sql
      .exec<{ [key: string]: SqlStorageValue; count: number }>(
        "SELECT COUNT(*) AS count FROM device_sessions",
      )
      .toArray();
    const revoked = countRows[0]?.count ?? 0;
    storage.sql.exec("DELETE FROM device_sessions");
    storage.sql.exec(
      `UPDATE agents
       SET status = 'paused', session_device_id = NULL, mcp_token_enc = NULL, updated_at = ?
       WHERE session_device_id IS NOT NULL`,
      nowIso,
    );
    return revoked;
  });
}

export function pruneExpiredSessionsAndPauseAgentsAtomic(
  storage: { readonly sql: SqlExecLike; transactionSync<T>(fn: () => T): T },
  nowMs: number,
): void {
  const nowIso = new Date(nowMs).toISOString();
  storage.transactionSync(() => {
    backfillCallLogForExpiredSessions(storage.sql, nowMs);
    storage.sql.exec("DELETE FROM device_sessions WHERE expires_at_ms <= ?", nowMs);
    storage.sql.exec(
      `UPDATE agents
       SET status = 'paused', session_device_id = NULL, mcp_token_enc = NULL, updated_at = ?
       WHERE session_device_id IS NOT NULL
         AND session_device_id NOT IN (SELECT device_id FROM device_sessions)`,
      nowIso,
    );
  });
}

export function insertWebHandoffRow(
  sql: SqlStorage,
  tokenHash: string,
  nowMs: number,
  expiresAtMs: number,
): void {
  sql.exec(
    `INSERT INTO web_handoffs (token_hash, created_at_ms, expires_at_ms)
     VALUES (?, ?, ?)`,
    tokenHash,
    nowMs,
    expiresAtMs,
  );
}

export async function ensureAccountMetaRow(
  sql: SqlExecLike,
  userId: string,
  selfOrigin?: string,
): Promise<AccountMetaRow> {
  const existing = readAccountMetaRow(sql);
  if (existing) {
    if (selfOrigin && existing.self_origin !== selfOrigin) {
      sql.exec("UPDATE account_meta SET self_origin = ? WHERE id = 1", selfOrigin);
      return { ...existing, self_origin: selfOrigin };
    }
    return existing;
  }

  const userSlug = await computeUserSlug(userId);
  sql.exec(
    `INSERT INTO account_meta (id, user_id, user_slug, config_version, self_origin, created_at)
     VALUES (1, ?, ?, 0, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
    userId,
    userSlug,
    selfOrigin ?? null,
    new Date().toISOString(),
  );
  const created = readAccountMetaRow(sql);
  if (!created) {
    throw new HttpError(500, "Failed to initialize account metadata");
  }
  return created;
}

export interface OAuthAuthCodeRow {
  [key: string]: SqlStorageValue;
  code_hash: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  allowed_servers_json: string | null;
  created_at_ms: number;
  expires_at_ms: number;
}

export function insertOAuthAuthCodeRow(
  sql: SqlStorage,
  row: {
    readonly codeHash: string;
    readonly clientId: string;
    readonly clientName: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly allowedServersJson: string | null;
    readonly createdAtMs: number;
    readonly expiresAtMs: number;
  },
): void {
  sql.exec(
    `INSERT INTO oauth_auth_codes (
       code_hash, client_id, client_name, redirect_uri, code_challenge,
       allowed_servers_json, created_at_ms, expires_at_ms
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    row.codeHash,
    row.clientId,
    row.clientName,
    row.redirectUri,
    row.codeChallenge,
    row.allowedServersJson,
    row.createdAtMs,
    row.expiresAtMs,
  );
}

export function consumeAndExchangeOAuthCodeAtomic(
  storage: DurableObjectStorage,
  input: {
    readonly codeHash: string;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly computedChallenge: string;
    readonly nowMs: number;
    readonly newDeviceId: string;
    readonly newTokenHash: string;
    readonly newCreatedAt: string;
    readonly newExpiresAtMs: number;
    readonly meta?: SessionRequestMeta;
  },
):
  | { readonly ok: true; readonly clientName: string; readonly allowedServers?: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  return storage.transactionSync(() => {
    const rows = storage.sql
      .exec<OAuthAuthCodeRow>(
        `DELETE FROM oauth_auth_codes
         WHERE code_hash = ? AND expires_at_ms > ?
         RETURNING code_hash, client_id, client_name, redirect_uri, code_challenge,
                   allowed_servers_json, created_at_ms, expires_at_ms`,
        input.codeHash,
        input.nowMs,
      )
      .toArray();
    const row = rows[0];
    if (!row) {
      return { ok: false as const, reason: "Authorization code is invalid, expired, or already used" };
    }
    if (row.client_id !== input.clientId) {
      return { ok: false as const, reason: "Authorization code does not match client_id" };
    }
    if (row.redirect_uri !== input.redirectUri) {
      return { ok: false as const, reason: "Authorization code does not match redirect_uri" };
    }
    if (!constantTimeEqualStrings(input.computedChallenge, row.code_challenge)) {
      return { ok: false as const, reason: "Invalid PKCE code_verifier" };
    }

    backfillCallLogForDedupedSessions(storage.sql, "oauth", row.client_name);
    storage.sql.exec(
      `DELETE FROM device_sessions
       WHERE kind = 'oauth' AND LOWER(TRIM(device_name)) = LOWER(TRIM(?))`,
      row.client_name,
    );
    storage.sql.exec(
      `INSERT INTO device_sessions (
         device_id, device_name, kind, token_hash, created_at, last_active_at,
         expires_at_ms, allowed_servers_json, client_ip, location, user_agent
       )
       VALUES (?, ?, 'oauth', ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.newDeviceId,
      row.client_name,
      input.newTokenHash,
      input.newCreatedAt,
      input.newCreatedAt,
      input.newExpiresAtMs,
      row.allowed_servers_json,
      input.meta?.ip ?? null,
      input.meta?.location ?? null,
      input.meta?.userAgent ?? null,
    );
    const allowedServers = parseStoredAllowedServers(row.allowed_servers_json);
    return {
      ok: true as const,
      clientName: row.client_name,
      ...(allowedServers !== undefined ? { allowedServers } : {}),
    };
  });
}

export function consumeWebHandoffRow(sql: SqlStorage, tokenHash: string, nowMs: number): boolean {
  const rows = sql
    .exec<{ [key: string]: SqlStorageValue; token_hash: string }>(
      `DELETE FROM web_handoffs
       WHERE token_hash = ? AND expires_at_ms > ?
       RETURNING token_hash`,
      tokenHash,
      nowMs,
    )
    .toArray();
  return rows.length > 0;
}

export function parsePendingOAuthStatus(raw: string | null | undefined): PendingOAuthFlowStatus {
  if (raw === "ready" || raw === "failed") return raw;
  return "pending";
}

export function insertPendingOAuthServerRow(
  sql: SqlStorage,
  row: {
    readonly flowId: string;
    readonly flowHash: string | null;
    readonly serverName: string;
    readonly url: string;
    readonly kind?: string;
    readonly connectorConfigJson?: string | null;
    readonly headersEnc: string | null;
    readonly hasHeaders: boolean;
    readonly discoveryJson: string | null;
    readonly clientEnc: string | null;
    readonly oauthAppId?: string | null;
    readonly createdAtMs: number;
    readonly expiresAtMs: number;
    readonly returnTo?: string | null;
  },
): void {
  sql.exec(
    `INSERT INTO pending_oauth_servers (
       flow_id, flow_hash, server_name, url, kind, connector_config_json, headers_enc, has_headers,
       oauth_discovery_json, oauth_client_enc, oauth_app_id, status, tools_count, error,
       created_at_ms, expires_at_ms, return_to
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?)`,
    row.flowId,
    row.flowHash,
    row.serverName,
    row.url,
    row.kind ?? "mcp",
    row.connectorConfigJson ?? null,
    row.headersEnc,
    row.hasHeaders ? 1 : 0,
    row.discoveryJson,
    row.clientEnc,
    row.oauthAppId ?? null,
    row.createdAtMs,
    row.expiresAtMs,
    row.returnTo ?? null,
  );
}

export function readPendingOAuthServerByFlowId(
  sql: SqlStorage,
  flowId: string,
): PendingOAuthServerRow | null {
  const rows = sql
    .exec<PendingOAuthServerRow>(
      `SELECT flow_id, flow_hash, server_name, url, kind, connector_config_json, headers_enc, has_headers,
              oauth_discovery_json, oauth_client_enc, oauth_app_id, status, tools_count, error,
              created_at_ms, expires_at_ms, return_to
       FROM pending_oauth_servers WHERE flow_id = ?`,
      flowId,
    )
    .toArray();
  return rows[0] ?? null;
}

export function readPendingOAuthServerByFlowHash(
  sql: SqlStorage,
  flowHash: string,
): PendingOAuthServerRow | null {
  const rows = sql
    .exec<PendingOAuthServerRow>(
      `SELECT flow_id, flow_hash, server_name, url, kind, connector_config_json, headers_enc, has_headers,
              oauth_discovery_json, oauth_client_enc, oauth_app_id, status, tools_count, error,
              created_at_ms, expires_at_ms, return_to
       FROM pending_oauth_servers WHERE flow_hash = ?`,
      flowHash,
    )
    .toArray();
  return rows[0] ?? null;
}

/** Awaited OAuth work must still belong to the same live candidate before commit. */
export function readBoundPendingOAuthServer(
  sql: SqlStorage,
  expected: PendingOAuthServerRow,
): PendingOAuthServerRow {
  const live = readPendingOAuthServerByFlowId(sql, expected.flow_id);
  const fields = ["flow_hash", "server_name", "url", "kind", "connector_config_json", "headers_enc", "has_headers",
    "oauth_discovery_json", "oauth_client_enc", "oauth_app_id"] as const;
  if (!live || live.status !== "pending" || live.expires_at_ms <= Date.now() ||
      fields.some(field => live[field] !== expected[field])) {
    throw new HttpError(409, "OAuth candidate changed or expired; start sign-in again");
  }
  return live;
}

export function readLatestPendingOAuthServerByName(
  sql: SqlStorage,
  serverName: string,
  nowMs: number,
): PendingOAuthServerRow | null {
  const rows = sql
    .exec<PendingOAuthServerRow>(
      `SELECT flow_id, flow_hash, server_name, url, kind, connector_config_json, headers_enc, has_headers,
              oauth_discovery_json, oauth_client_enc, oauth_app_id, status, tools_count, error,
              created_at_ms, expires_at_ms, return_to
       FROM pending_oauth_servers
       WHERE server_name = ? AND status = 'pending' AND expires_at_ms > ?
       ORDER BY created_at_ms DESC
       LIMIT 1`,
      serverName,
      nowMs,
    )
    .toArray();
  return rows[0] ?? null;
}

export function updatePendingOAuthServerClient(
  sql: SqlStorage,
  params: {
    readonly flowId: string;
    readonly flowHash: string;
    readonly clientEnc: string;
    readonly oauthAppId?: string | null;
    readonly returnTo?: string | null;
    readonly expiresAtMs: number;
  },
): void {
  sql.exec(
    `UPDATE pending_oauth_servers
     SET oauth_client_enc = ?, oauth_app_id = ?, flow_hash = ?, status = 'pending', error = NULL,
         expires_at_ms = ?, return_to = COALESCE(?, return_to)
     WHERE flow_id = ?`,
    params.clientEnc,
    params.oauthAppId ?? null,
    params.flowHash,
    params.expiresAtMs,
    params.returnTo ?? null,
    params.flowId,
  );
}

export function markPendingOAuthServerTerminal(
  sql: SqlStorage,
  params: {
    readonly flowId: string;
    readonly status: "ready" | "failed";
    readonly toolsCount?: number;
    readonly error?: string;
    readonly expiresAtMs: number;
  },
): void {
  sql.exec(
    `UPDATE pending_oauth_servers
     SET status = ?, tools_count = ?, error = ?, expires_at_ms = ?
     WHERE flow_id = ?`,
    params.status,
    params.toolsCount ?? null,
    params.error ?? null,
    params.expiresAtMs,
    params.flowId,
  );
}

export function promotePendingOAuthServerAtomic(
  storage: DurableObjectStorage,
  params: {
    readonly pending: PendingOAuthServerRow;
    readonly grantEnc: string;
    readonly verifiedScope?: string | null;
    readonly expiresAtMs: number | null;
    readonly updatedAt: string;
    readonly beforeCommit?: () => void;
    readonly onCommitted?: (generation: number) => void;
  },
): number {
  const sql = storage.sql;
  return storage.transactionSync(() => {
    params.beforeCommit?.();
    const nextGen = allocateNextOAuthGeneration(sql);
    sql.exec(
      `INSERT INTO servers (
         name, url, kind, connector_config_json, headers_enc, has_headers, updated_at, status, last_error,
         oauth_discovery_json, oauth_client_enc, oauth_grant_enc,
         oauth_generation, oauth_expires_at_ms, oauth_app_id, oauth_verified_scope
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', NULL, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         url = excluded.url,
         kind = excluded.kind,
         connector_config_json = excluded.connector_config_json,
         headers_enc = excluded.headers_enc,
         has_headers = excluded.has_headers,
         updated_at = excluded.updated_at,
         status = 'ready',
         last_error = NULL,
         oauth_discovery_json = excluded.oauth_discovery_json,
         oauth_client_enc = excluded.oauth_client_enc,
         oauth_grant_enc = excluded.oauth_grant_enc,
         oauth_verified_scope = excluded.oauth_verified_scope,
         oauth_generation = excluded.oauth_generation,
         oauth_expires_at_ms = excluded.oauth_expires_at_ms,
         oauth_app_id = excluded.oauth_app_id`,
      params.pending.server_name,
      params.pending.url,
      params.pending.kind ?? "mcp",
      params.pending.connector_config_json ?? null,
      params.pending.headers_enc,
      params.pending.has_headers,
      params.updatedAt,
      params.pending.oauth_discovery_json,
      params.pending.oauth_client_enc,
      params.grantEnc,
      nextGen,
      params.expiresAtMs,
      params.pending.oauth_app_id ?? null,
      params.verifiedScope ?? null,
    );
    bumpAccountConfigVersion(sql);
    params.onCommitted?.(nextGen);
    return nextGen;
  });
}

export function queryEarliestPendingOAuthExpiry(sql: SqlStorage): number | null {
  const candidates = [
    sql
      .exec<MinNumberRow>("SELECT MIN(expires_at_ms) AS min_val FROM pending_oauth_servers")
      .toArray()[0]?.min_val,
    sql
      .exec<MinNumberRow>("SELECT MIN(expires_at_ms) AS min_val FROM oauth_flows")
      .toArray()[0]?.min_val,
    sql
      .exec<MinNumberRow>("SELECT MIN(expires_at_ms) AS min_val FROM web_handoffs")
      .toArray()[0]?.min_val,
    sql
      .exec<MinNumberRow>("SELECT MIN(expires_at_ms) AS min_val FROM oauth_auth_codes")
      .toArray()[0]?.min_val,
  ].filter((v): v is number => typeof v === "number");
  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}

export function pruneExpiredPendingOAuthRows(sql: SqlStorage, nowMs: number): void {
  sql.exec("DELETE FROM pending_oauth_servers WHERE expires_at_ms <= ?", nowMs);
  sql.exec("DELETE FROM oauth_flows WHERE expires_at_ms <= ?", nowMs);
  sql.exec("DELETE FROM web_handoffs WHERE expires_at_ms <= ?", nowMs);
  sql.exec("DELETE FROM oauth_auth_codes WHERE expires_at_ms <= ?", nowMs);
}

function splitIdentifierTerms(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim();
}

function buildToolSearchTerms(serverName: string, toolName: string): string {
  const parts = [
    splitIdentifierTerms(serverName),
    splitIdentifierTerms(toolName),
    toolName,
  ].filter((part) => part.length > 0);
  return parts.join(" ");
}

function insertToolCatalogFtsRow(
  sql: SqlExecLike,
  serverName: string,
  toolName: string,
  description: string,
): void {
  const searchTerms = buildToolSearchTerms(serverName, toolName);
  sql.exec(
    "INSERT INTO tool_catalog_fts (server_name, tool_name, search_terms, description) VALUES (?, ?, ?, ?)",
    serverName,
    toolName,
    searchTerms,
    description,
  );
  sql.exec(
    "INSERT INTO tool_catalog_trigram (server_name, tool_name, description) VALUES (?, ?, ?)",
    serverName,
    toolName,
    description,
  );
}

export function replaceToolCatalogAtomic(
  storage: DurableObjectStorage,
  discovered: readonly DiscoveredServer[],
  updatedAt: string,
  expectedConfigVersion?: number,
): boolean {
  const sql = storage.sql;
  return storage.transactionSync(() => {
    if (expectedConfigVersion !== undefined) {
      const currentVer = readAccountMetaRow(sql)?.config_version ?? 0;
      if (currentVer !== expectedConfigVersion) {
        return false;
      }
    }
    sql.exec("DELETE FROM tool_catalog");
    sql.exec("DELETE FROM tool_catalog_fts");
    sql.exec("DELETE FROM tool_catalog_trigram");
    for (const srv of discovered) {
      for (const tool of srv.tools) {
        const description = tool.description ?? "";
        sql.exec(
          `INSERT INTO tool_catalog (
             server_name, tool_name, description, input_schema_json, output_schema_json, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?)`,
          srv.name,
          tool.name,
          description,
          JSON.stringify(tool.inputSchema),
          tool.outputSchema ? JSON.stringify(tool.outputSchema) : null,
          updatedAt,
        );
        insertToolCatalogFtsRow(sql, srv.name, tool.name, description);
      }
    }
    return true;
  });
}

export function readFailedMaintenanceAlarmNames(sql: SqlStorage): string[] {
  try {
    const rows = sql
      .exec<{ [key: string]: SqlStorageValue; name: string }>(
        "SELECT name FROM durability_alarms WHERE status = 'failed'",
      )
      .toArray();
    return rows.map((r) => r.name);
  } catch {
    return [];
  }
}

export function upsertServerToolCatalogAtomic(
  storage: DurableObjectStorage,
  discovered: readonly DiscoveredServer[],
  updatedAt: string,
): void {
  if (discovered.length === 0) return;
  const sql = storage.sql;
  storage.transactionSync(() => {
    for (const srv of discovered) {
      sql.exec("DELETE FROM tool_catalog WHERE server_name = ?", srv.name);
      sql.exec("DELETE FROM tool_catalog_fts WHERE server_name = ?", srv.name);
      sql.exec("DELETE FROM tool_catalog_trigram WHERE server_name = ?", srv.name);
      for (const tool of srv.tools) {
        const description = tool.description ?? "";
        sql.exec(
          `INSERT INTO tool_catalog (
             server_name, tool_name, description, input_schema_json, output_schema_json, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?)`,
          srv.name,
          tool.name,
          description,
          JSON.stringify(tool.inputSchema),
          tool.outputSchema ? JSON.stringify(tool.outputSchema) : null,
          updatedAt,
        );
        insertToolCatalogFtsRow(sql, srv.name, tool.name, description);
      }
    }
  });
}

export function queryCatalogedServerNames(sql: SqlStorage): Set<string> {
  const rows = sql
    .exec<{ [key: string]: SqlStorageValue; server_name: string }>(
      "SELECT DISTINCT server_name FROM tool_catalog",
    )
    .toArray();
  return new Set(rows.map((r) => r.server_name));
}

export function queryToolCatalogRows(
  sql: SqlExecLike,
  allowedServers?: readonly string[],
): ToolCatalogRow[] {
  if (allowedServers !== undefined) {
    if (allowedServers.length === 0) return [];
    const placeholders = allowedServers.map(() => "?").join(", ");
    return sql
      .exec<ToolCatalogRow>(
        `SELECT server_name, tool_name, description, input_schema_json, output_schema_json, updated_at
         FROM tool_catalog
         WHERE server_name IN (${placeholders})
         ORDER BY server_name ASC, tool_name ASC`,
        ...allowedServers,
      )
      .toArray();
  }
  return sql
    .exec<ToolCatalogRow>(
      `SELECT server_name, tool_name, description, input_schema_json, output_schema_json, updated_at
       FROM tool_catalog
       ORDER BY server_name ASC, tool_name ASC`,
    )
    .toArray();
}

export function readSingleToolCatalogRow(
  sql: SqlStorage,
  serverName: string,
  toolName: string,
): ToolCatalogRow | null {
  const rows = sql
    .exec<ToolCatalogRow>(
      `SELECT server_name, tool_name, description, input_schema_json, output_schema_json, updated_at
       FROM tool_catalog
       WHERE server_name = ? AND tool_name = ?`,
      serverName,
      toolName,
    )
    .toArray();
  return rows[0] ?? null;
}

export function parseCatalogRowToTool(row: ToolCatalogRow): McpTool {
  let inputSchema: Record<string, unknown> = { type: "object", properties: {} };
  try {
    const parsed: unknown = JSON.parse(row.input_schema_json);
    if (isRecord(parsed)) inputSchema = parsed;
  } catch {
    // Keep default object schema.
  }
  let outputSchema: Record<string, unknown> | undefined;
  if (row.output_schema_json) {
    try {
      const parsedOut: unknown = JSON.parse(row.output_schema_json);
      if (isRecord(parsedOut)) outputSchema = parsedOut;
    } catch {
      // Ignore malformed output schema.
    }
  }
  return {
    name: row.tool_name,
    ...(row.description ? { description: row.description } : {}),
    inputSchema,
    ...(outputSchema ? { outputSchema } : {}),
  };
}

interface FtsToolSearchRow {
  [key: string]: SqlStorageValue;
  server_name: string;
  tool_name: string;
  description: string;
}

interface CountRow {
  [key: string]: SqlStorageValue;
  cnt: number;
}

function readTableCount(sql: SqlExecLike, tableName: string): number {
  const row = sql.exec<CountRow>(`SELECT COUNT(*) AS cnt FROM ${tableName}`).toArray()[0];
  return typeof row?.cnt === "number" ? row.cnt : Number(row?.cnt ?? 0);
}

/**
 * Lazily backfill FTS5 indexes from `tool_catalog` for existing Durable Objects
 * whose catalog rows predate the FTS5 migration.
 */
export function ensureToolCatalogFtsSynced(sql: SqlExecLike): void {
  const baseCount = readTableCount(sql, "tool_catalog");
  const ftsCount = readTableCount(sql, "tool_catalog_fts");
  const triCount = readTableCount(sql, "tool_catalog_trigram");
  if (ftsCount === baseCount && triCount === baseCount) {
    return;
  }
  sql.exec("DELETE FROM tool_catalog_fts");
  sql.exec("DELETE FROM tool_catalog_trigram");
  if (baseCount === 0) return;
  const rows = sql
    .exec<FtsToolSearchRow>("SELECT server_name, tool_name, description FROM tool_catalog")
    .toArray();
  for (const row of rows) {
    insertToolCatalogFtsRow(sql, row.server_name, row.tool_name, row.description);
  }
}

function tokenizeFtsClauses(rawQuery: string): readonly string[] {
  const clauses: string[] = [];
  const seen = new Set<string>();
  for (const rawWord of rawQuery.trim().split(/\s+/)) {
    const subTokens = splitIdentifierTerms(rawWord)
      .toLowerCase()
      .split(/\s+/)
      .map((part) => part.replace(/[^a-z0-9]/g, ""))
      .filter((part) => part.length > 0);
    if (subTokens.length === 0) continue;
    const phrase = subTokens.join(" ");
    if (!seen.has(phrase)) {
      seen.add(phrase);
      clauses.push(`"${phrase}"*`);
    }
  }
  return clauses;
}

function buildTrigramExactQuery(rawQuery: string): string | null {
  const chunks = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^a-z0-9_-]/g, ""))
    .filter((w) => w.length >= 3);
  if (chunks.length === 0) return null;
  return chunks.map((chunk) => `"${chunk}"`).join(" ");
}

function buildTrigramFuzzyQuery(rawQuery: string): {
  readonly matchExpr: string;
  readonly words: readonly string[];
} | null {
  const words = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^a-z0-9_-]/g, ""))
    .filter((w) => w.length >= 3);
  if (words.length === 0) return null;
  const groups: string[] = [];
  let totalTrigrams = 0;
  for (const word of words) {
    const wordTrigrams = new Set<string>();
    for (let i = 0; i <= word.length - 3; i++) {
      wordTrigrams.add(`"${word.slice(i, i + 3)}"`);
      totalTrigrams++;
      if (totalTrigrams >= 24) break;
    }
    if (wordTrigrams.size > 0) {
      groups.push(
        wordTrigrams.size === 1 ? [...wordTrigrams][0]! : `(${[...wordTrigrams].join(" OR ")})`,
      );
    }
    if (totalTrigrams >= 24) break;
  }
  if (groups.length === 0) return null;
  return { matchExpr: groups.join(" "), words };
}

function damerauLevenshteinBounded(a: string, b: string, maxDist: number): number {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;
  const prev2 = new Array<number>(lenB + 1).fill(0);
  const prev = new Array<number>(lenB + 1).fill(0);
  const curr = new Array<number>(lenB + 1).fill(0);
  for (let j = 0; j <= lenB; j++) prev[j] = j;
  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    let rowMin = curr[0]!;
    for (let j = 1; j <= lenB; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      if (
        i > 1 &&
        j > 1 &&
        a.charCodeAt(i - 1) === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === b.charCodeAt(j - 1)
      ) {
        val = Math.min(val, prev2[j - 2]! + cost);
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    for (let j = 0; j <= lenB; j++) {
      prev2[j] = prev[j]!;
      prev[j] = curr[j]!;
    }
  }
  return prev[lenB]!;
}

function fuzzyHitMatchesQueryWords(hit: ToolSearchHit, queryWords: readonly string[]): boolean {
  const candidateTokens = new Set<string>([
    hit.server.toLowerCase(),
    hit.tool.toLowerCase(),
    ...splitIdentifierTerms(`${hit.server} ${hit.tool} ${hit.description}`)
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 2),
  ]);
  for (const word of queryWords) {
    const maxDist = word.length <= 4 ? 1 : 2;
    let matched = false;
    for (const token of candidateTokens) {
      if (token.includes(word) || damerauLevenshteinBounded(word, token, maxDist) <= maxDist) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

function runFtsToolQuery(params: {
  readonly sql: SqlExecLike;
  readonly table: "tool_catalog_fts" | "tool_catalog_trigram";
  readonly matchExpr: string;
  readonly bm25Expr: string;
  readonly exactQuery: string;
  readonly prefixLike: string;
  readonly limit: number;
  readonly allowedServers?: readonly string[];
}): { readonly tools: ToolSearchHit[]; readonly totalMatches: number } {
  const { sql, table, matchExpr, bm25Expr, exactQuery, prefixLike, limit, allowedServers } = params;
  const scopeClause =
    allowedServers !== undefined
      ? ` AND server_name IN (${allowedServers.map(() => "?").join(", ")})`
      : "";
  const scopeBindings: readonly unknown[] = allowedServers ?? [];

  const countRow = sql
    .exec<CountRow>(
      `SELECT COUNT(*) AS cnt FROM ${table} WHERE ${table} MATCH ?${scopeClause}`,
      matchExpr,
      ...scopeBindings,
    )
    .toArray()[0];
  const totalMatches = typeof countRow?.cnt === "number" ? countRow.cnt : Number(countRow?.cnt ?? 0);
  if (totalMatches === 0) {
    return { tools: [], totalMatches: 0 };
  }

  const rows = sql
    .exec<FtsToolSearchRow>(
      `SELECT server_name, tool_name, description
       FROM ${table}
       WHERE ${table} MATCH ?${scopeClause}
       ORDER BY
         CASE
           WHEN lower(tool_name) = ? OR lower(server_name || '.' || tool_name) = ? THEN 0
           WHEN lower(tool_name) LIKE ? ESCAPE '\\' THEN 1
           WHEN lower(server_name) = ? THEN 2
           ELSE 3
         END ASC,
         ${bm25Expr} ASC,
         server_name ASC,
         tool_name ASC
       LIMIT ?`,
      matchExpr,
      ...scopeBindings,
      exactQuery,
      exactQuery,
      prefixLike,
      exactQuery,
      limit,
    )
    .toArray();

  return {
    totalMatches,
    tools: rows.map((row) => ({
      server: row.server_name,
      tool: row.tool_name,
      description: row.description,
    })),
  };
}

function escapeSqlLikePrefix(raw: string): string {
  return `${raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
}

/**
 * Full-text & fuzzy tool catalog search powered natively by SQLite FTS5:
 * 1. Porter-stemmed prefix AND query with BM25 column weights + exact-match priority.
 * 2. Relaxed Porter-stemmed OR fallback when multi-term AND yields 0 matches.
 * 3. FTS5 trigram fallback for mid-word substrings and typos (e.g. `isue`, `linera`, `shoktit`).
 */
export function searchToolCatalogFts(
  sql: SqlExecLike,
  rawQuery: string,
  rawLimit: number,
  allowedServers?: readonly string[],
): { readonly tools: ToolSearchHit[]; readonly totalMatches: number } {
  const limit = Math.min(Math.max(Math.trunc(rawLimit) || 15, 1), 50);
  if (allowedServers !== undefined && allowedServers.length === 0) {
    return { tools: [], totalMatches: 0 };
  }

  const trimmed = rawQuery.trim();
  if (trimmed.length === 0) {
    const scopeClause =
      allowedServers !== undefined
        ? ` WHERE server_name IN (${allowedServers.map(() => "?").join(", ")})`
        : "";
    const scopeBindings: readonly unknown[] = allowedServers ?? [];
    const countRow = sql
      .exec<CountRow>(`SELECT COUNT(*) AS cnt FROM tool_catalog${scopeClause}`, ...scopeBindings)
      .toArray()[0];
    const totalMatches = typeof countRow?.cnt === "number" ? countRow.cnt : Number(countRow?.cnt ?? 0);
    const rows = sql
      .exec<FtsToolSearchRow>(
        `SELECT server_name, tool_name, description
         FROM tool_catalog${scopeClause}
         ORDER BY server_name ASC, tool_name ASC
         LIMIT ?`,
        ...scopeBindings,
        limit,
      )
      .toArray();
    return {
      totalMatches,
      tools: rows.map((row) => ({
        server: row.server_name,
        tool: row.tool_name,
        description: row.description,
      })),
    };
  }

  ensureToolCatalogFtsSynced(sql);

  const clauses = tokenizeFtsClauses(trimmed);
  const exactQuery = trimmed.toLowerCase();
  const prefixLike = escapeSqlLikePrefix(exactQuery);

  if (clauses.length > 0) {
    const andExpr = clauses.join(" ");
    const andHits = runFtsToolQuery({
      sql,
      table: "tool_catalog_fts",
      matchExpr: andExpr,
      bm25Expr: "bm25(tool_catalog_fts, 4.0, 6.0, 5.0, 1.0)",
      exactQuery,
      prefixLike,
      limit,
      allowedServers,
    });
    if (andHits.totalMatches > 0) {
      return andHits;
    }

    if (clauses.length >= 2) {
      const orExpr = clauses.join(" OR ");
      const orHits = runFtsToolQuery({
        sql,
        table: "tool_catalog_fts",
        matchExpr: orExpr,
        bm25Expr: "bm25(tool_catalog_fts, 4.0, 6.0, 5.0, 1.0)",
        exactQuery,
        prefixLike,
        limit,
        allowedServers,
      });
      if (orHits.totalMatches > 0) {
        return orHits;
      }
    }
  }

  const exactTrigramExpr = buildTrigramExactQuery(trimmed);
  if (exactTrigramExpr) {
    const subHits = runFtsToolQuery({
      sql,
      table: "tool_catalog_trigram",
      matchExpr: exactTrigramExpr,
      bm25Expr: "bm25(tool_catalog_trigram, 4.0, 6.0, 1.0)",
      exactQuery,
      prefixLike,
      limit,
      allowedServers,
    });
    if (subHits.totalMatches > 0) {
      return subHits;
    }
  }

  const fuzzyTrigram = buildTrigramFuzzyQuery(trimmed);
  if (fuzzyTrigram) {
    const candidates = runFtsToolQuery({
      sql,
      table: "tool_catalog_trigram",
      matchExpr: fuzzyTrigram.matchExpr,
      bm25Expr: "bm25(tool_catalog_trigram, 4.0, 6.0, 1.0)",
      exactQuery,
      prefixLike,
      limit: Math.max(limit * 4, 50),
      allowedServers,
    });
    const verified = candidates.tools.filter((hit) =>
      fuzzyHitMatchesQueryWords(hit, fuzzyTrigram.words),
    );
    if (verified.length > 0) {
      return {
        tools: verified.slice(0, limit),
        totalMatches: verified.length,
      };
    }
  }

  return { tools: [], totalMatches: 0 };
}

export function searchToolCatalogRows(
  rows: readonly ToolCatalogRow[],
  rawQuery: string,
  rawLimit: number,
): { readonly tools: ToolSearchHit[]; readonly totalMatches: number } {
  const limit = Math.min(Math.max(Math.trunc(rawLimit) || 15, 1), 50);
  const terms = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  const scored: Array<{ readonly score: number; readonly row: ToolCatalogRow }> = [];
  for (const row of rows) {
    const score = scoreToolCatalogMatch(row, terms);
    if (score !== null) {
      scored.push({ score, row });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.row.server_name !== b.row.server_name) {
      return a.row.server_name < b.row.server_name ? -1 : 1;
    }
    if (a.row.tool_name !== b.row.tool_name) {
      return a.row.tool_name < b.row.tool_name ? -1 : 1;
    }
    return 0;
  });

  return {
    totalMatches: scored.length,
    tools: scored.slice(0, limit).map(({ row }) => ({
      server: row.server_name,
      tool: row.tool_name,
      description: row.description,
    })),
  };
}

function scoreToolCatalogMatch(row: ToolCatalogRow, terms: readonly string[]): number | null {
  if (terms.length === 0) return 1;
  const serverLower = row.server_name.toLowerCase();
  const toolLower = row.tool_name.toLowerCase();
  const descLower = row.description.toLowerCase();
  const fullName = `${serverLower}.${toolLower}`;

  let score = 0;
  for (const term of terms) {
    if (toolLower === term || fullName === term) {
      score += 100;
    } else if (toolLower.startsWith(term)) {
      score += 60;
    } else if (serverLower === term) {
      score += 50;
    } else if (toolLower.includes(term)) {
      score += 40;
    } else if (serverLower.includes(term)) {
      score += 25;
    } else if (descLower.includes(term)) {
      score += 10;
    } else {
      return null;
    }
  }
  return score;
}

export function readWorkspaceRows(sql: SqlStorage): WorkspaceRow[] {
  return sql
    .exec<WorkspaceRow>(
      "SELECT name, repo, remote, created_at FROM workspaces ORDER BY created_at ASC",
    )
    .toArray();
}

export function readSyncStateRow(sql: SqlExecLike): SyncRecord | null {
  const rows = sql
    .exec<SyncStateRow>(
      `SELECT repo, remote, commit_sha, config_version, changed, synced_at, summary_json
       FROM sync_state WHERE id = 1`,
    )
    .toArray();
  const row = rows[0];
  if (!row) return null;
  return {
    repo: row.repo,
    remote: row.remote,
    commit: row.commit_sha,
    configVersion: row.config_version,
    changed: row.changed === 1,
    syncedAt: row.synced_at,
    summary: JSON.parse(row.summary_json),
  };
}

export function writeSyncStateRow(sql: SqlExecLike, record: SyncRecord): void {
  sql.exec(
    `INSERT INTO sync_state (id, repo, remote, commit_sha, config_version, changed, synced_at, summary_json)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       repo = excluded.repo,
       remote = excluded.remote,
       commit_sha = excluded.commit_sha,
       config_version = excluded.config_version,
       changed = excluded.changed,
       synced_at = excluded.synced_at,
       summary_json = excluded.summary_json`,
    record.repo,
    record.remote,
    record.commit,
    record.configVersion,
    record.changed ? 1 : 0,
    record.syncedAt,
    JSON.stringify(record.summary),
  );
}

export function normalizeSessionKind(raw: string | null | undefined): SessionKind | undefined {
  if (!raw) return undefined;
  if (raw === "web" || raw === "oauth" || raw === "agent" || raw === "cli") return raw;
  if (raw === "device") return "cli";
  return undefined;
}

const AUDIT_SELECT_SQL = `SELECT
  c.id,
  c.device_id,
  COALESCE(c.device_name, s.device_name) AS device_name,
  COALESCE(c.session_kind, s.kind) AS session_kind,
  COALESCE(c.agent_id, a.id) AS agent_id,
  COALESCE(c.agent_name, a.name) AS agent_name,
  COALESCE(c.location, s.location) AS location,
  COALESCE(c.ip, s.client_ip) AS ip,
  COALESCE(c.user_agent, s.user_agent) AS user_agent,
  c.server,
  c.tool,
  c.at,
  c.at_ms,
  c.duration_ms,
  c.is_error,
  c.error_summary
FROM call_log c
LEFT JOIN device_sessions s ON s.device_id = c.device_id
LEFT JOIN agents a ON a.session_device_id = c.device_id`;

function callLogRowToEntry(row: CallLogRow): AuditCallEntry {
  const sessionKind = normalizeSessionKind(row.session_kind);
  return {
    id: row.id,
    deviceId: row.device_id,
    ...(row.device_name ? { deviceName: row.device_name } : {}),
    ...(sessionKind ? { sessionKind } : {}),
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    ...(row.agent_name ? { agentName: row.agent_name } : {}),
    ...(row.location ? { location: row.location } : {}),
    ...(row.ip ? { ip: row.ip } : {}),
    ...(row.user_agent ? { userAgent: row.user_agent } : {}),
    server: row.server,
    tool: row.tool,
    at: row.at,
    durationMs: row.duration_ms,
    isError: row.is_error === 1,
    ...(row.error_summary ? { errorSummary: row.error_summary } : {}),
  };
}

export function readCallLogCallerMetadata(
  sql: SqlExecLike,
  deviceId: string,
): CallLogCallerMetadata {
  const rows = sql
    .exec<{
      [key: string]: SqlStorageValue;
      device_name: string | null;
      kind: string | null;
      location: string | null;
      client_ip: string | null;
      user_agent: string | null;
      agent_id: string | null;
      agent_name: string | null;
    }>(
      `SELECT
         s.device_name,
         s.kind,
         s.location,
         s.client_ip,
         s.user_agent,
         a.id AS agent_id,
         a.name AS agent_name
       FROM device_sessions s
       LEFT JOIN agents a ON a.session_device_id = s.device_id
       WHERE s.device_id = ?
       LIMIT 1`,
      deviceId,
    )
    .toArray();
  const row = rows[0];
  if (!row) {
    return {
      deviceName: null,
      sessionKind: null,
      agentId: null,
      agentName: null,
      location: null,
      ip: null,
      userAgent: null,
    };
  }
  return {
    deviceName: row.device_name,
    sessionKind: normalizeSessionKind(row.kind) ?? null,
    agentId: row.agent_id,
    agentName: row.agent_name,
    location: row.location,
    ip: row.client_ip,
    userAgent: row.user_agent,
  };
}

export function queryAuditCalls(
  sql: SqlExecLike,
  query: AuditQueryOptions,
  allowedServers?: readonly string[],
): AuditCallEntry[] {
  if (allowedServers !== undefined && allowedServers.length === 0) {
    return [];
  }
  const clauses: string[] = [];
  const bindings: SqlStorageValue[] = [];
  if (query.beforeMs !== undefined) {
    clauses.push("c.at_ms < ?");
    bindings.push(query.beforeMs);
  }
  if (query.server !== undefined) {
    clauses.push("c.server = ?");
    bindings.push(query.server);
  }
  if (query.deviceId !== undefined) {
    clauses.push("c.device_id = ?");
    bindings.push(query.deviceId);
  }
  if (allowedServers !== undefined) {
    const placeholders = allowedServers.map(() => "?").join(", ");
    clauses.push(`c.server IN (${placeholders})`);
    bindings.push(...allowedServers);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = sql
    .exec<CallLogRow>(
      `${AUDIT_SELECT_SQL}
       ${whereSql}
       ORDER BY c.at_ms DESC
       LIMIT ?`,
      ...bindings,
      query.limit,
    )
    .toArray();
  return rows.map(callLogRowToEntry);
}

export function readAuditCallById(sql: SqlExecLike, id: string): AuditCallEntry | null {
  const rows = sql
    .exec<CallLogRow>(
      `${AUDIT_SELECT_SQL}
       WHERE c.id = ?
       LIMIT 1`,
      id,
    )
    .toArray();
  const row = rows[0];
  return row ? callLogRowToEntry(row) : null;
}

export function getAuditCallOrThrow(
  sql: SqlExecLike,
  id: string,
  allowedServers?: readonly string[],
): { call: AuditCallEntry } {
  const call = readAuditCallById(sql, id);
  if (!call) {
    throw new HttpError(404, `Unknown activity record "${id}"`, undefined, "activity_not_found");
  }
  if (allowedServers !== undefined && !allowedServers.includes(call.server)) {
    throw new HttpError(
      403,
      `Device session is not allowed to view activity for server "${call.server}"`,
    );
  }
  return { call };
}

export function queryEarliestSessionExpiry(sql: SqlExecLike): number | null {
  const rows = sql
    .exec<MinNumberRow>("SELECT MIN(expires_at_ms) AS min_val FROM device_sessions")
    .toArray();
  const val = rows[0]?.min_val;
  return typeof val === "number" ? val : null;
}

/** Scheduling and execution must agree: retained, unproven Google grants are reconnect-only. */
export function queryOAuthRefreshCandidates(sql: SqlStorage, dueByMs = Infinity): ServerRow[] {
  return readServerRows(sql).filter(row =>
    row.status === "ready" && row.oauth_grant_enc !== null &&
    row.oauth_expires_at_ms !== null && row.oauth_expires_at_ms <= dueByMs &&
    resolveEffectiveServerStatus(row) === "ready");
}

export function queryEarliestOAuthExpiry(sql: SqlStorage): number | null {
  const rows = queryOAuthRefreshCandidates(sql);
  return rows.reduce<number | null>((earliest, row) =>
    earliest === null ? row.oauth_expires_at_ms : Math.min(earliest, row.oauth_expires_at_ms!), null);
}

export function queryEarliestCallLogAt(sql: SqlExecLike): number | null {
  const rows = sql
    .exec<MinNumberRow>("SELECT MIN(at_ms) AS min_val FROM call_log")
    .toArray();
  const val = rows[0]?.min_val;
  return typeof val === "number" ? val : null;
}

export function parseServerStatus(raw: string): ServerConnectionStatus {
  if (raw === "needs_sign_in" || raw === "needs_client" || raw === "error") {
    return raw;
  }
  return "ready";
}

/**
 * Return true when a server requires an OAuth grant before it can be considered ready:
 * - `oauth_api` connectors always require an OAuth grant.
 * - Remote `mcp` servers without explicit static headers require OAuth when they have
 *   stored OAuth discovery metadata (RFC 9728/8414) or a curated catalog entry with
 *   `auth === "oauth"`.
 */
export function mcpServerRequiresOAuth(params: {
  readonly kind?: string | null;
  readonly url: string;
  readonly hasHeaders: boolean;
  readonly oauthDiscoveryJson?: string | null;
}): boolean {
  const kind = parseServerKind(params.kind);
  if (kind === "oauth_api") {
    return true;
  }
  if (kind !== "mcp") {
    return false;
  }
  if (params.hasHeaders) {
    return false;
  }
  if (parseStoredDiscovery(params.oauthDiscoveryJson ?? null) !== null) {
    return true;
  }
  return findCuratedAppByUrl(params.url)?.auth === "oauth";
}

/** Generic request headers are not evidence of a key on hosted search endpoints. */
export function hasSearchApiKeyHeader(headers: Readonly<Record<string, string>> | undefined): boolean {
  return Object.entries(headers ?? {}).some(([name, value]) => {
    return (name.toLowerCase() === "authorization" && /^Bearer\s+\S+$/i.test(value.trim())) ||
      (name.toLowerCase() === "x-api-key" && /^\S+$/.test(value.trim()));
  });
}

export function isSearchApiKeyMcp(server: { readonly kind?: string | null; readonly url: string }): boolean {
  return parseServerKind(server.kind) === "mcp" && requiresSearchApiKey(findCuratedAppByUrl(server.url));
}

export function isCuratedBearerMcp(server: { readonly kind?: string | null; readonly url: string }): boolean {
  return parseServerKind(server.kind) === "mcp" && findCuratedAppByUrl(server.url)?.auth === "bearer";
}

export function serverRowLacksApiKey(
  row: Pick<ServerRow, "kind" | "url" | "has_headers" | "oauth_grant_enc" | "oauth_client_enc" | "oauth_discovery_json">,
): boolean {
  // Keep pre-existing authenticated connections, including real OAuth grants.
  return !row.oauth_grant_enc && !row.oauth_client_enc && !row.oauth_discovery_json &&
    row.has_headers !== 1 && isSearchApiKeyMcp(row);
}

export function serverRowLacksRequiredOAuthGrant(
  row: Pick<ServerRow, "kind" | "url" | "has_headers" | "oauth_discovery_json" | "oauth_grant_enc">,
): boolean {
  return (
    !row.oauth_grant_enc &&
    mcpServerRequiresOAuth({
      kind: row.kind,
      url: row.url,
      hasHeaders: row.has_headers === 1,
      oauthDiscoveryJson: row.oauth_discovery_json,
    })
  );
}

/** Projection and cached search cannot decrypt grants. The scope marker is written atomically
 * with each verified grant; legacy rows have NULL, never inferred from requested scopes. */
export function googleConsentBlock(row: Pick<ServerRow,
  "kind" | "connector_config_json" | "oauth_client_enc" | "oauth_grant_enc" | "oauth_verified_scope" | "last_error"
>) {
  if (row.kind !== "oauth_api") return null;
  const required = requiredGoogleScope(parseConnectorConfigJson(row.connector_config_json));
  if (!required) return null;
  if (!row.oauth_client_enc) {
    return { status: "needs_client", errorCode: "needs_client", error: "Configure a Google OAuth client before signing in." } as const;
  }
  const missingScope = missingGoogleScopeMessage(required);
  if (!row.oauth_grant_enc && row.last_error !== missingScope) {
    return { status: "needs_sign_in", errorCode: "needs_sign_in", error: "Google sign-in required." } as const;
  }
  if (!row.oauth_grant_enc || row.oauth_verified_scope !== required) {
    return { status: "needs_sign_in", errorCode: "oauth_missing_scope", error: missingScope } as const;
  }
  return null;
}

export function resolveEffectiveServerStatus(
  row: Pick<
    ServerRow,
    "status" | "kind" | "url" | "has_headers" | "oauth_discovery_json" | "oauth_grant_enc" | "oauth_client_enc" |
    "connector_config_json" | "oauth_verified_scope" | "last_error"
  >,
): ServerConnectionStatus {
  const googleBlock = googleConsentBlock(row);
  if (googleBlock) return googleBlock.status;
  if (serverRowLacksApiKey(row)) return "needs_sign_in";
  const stored = parseServerStatus(row.status);
  if (stored === "ready" && serverRowLacksRequiredOAuthGrant(row)) {
    return "needs_sign_in";
  }
  return stored;
}

export function toPublicServerInfo(row: ServerRow, toolsCount?: number): PublicServerInfo {
  const kind = parseServerKind(row.kind);
  const connectorCfg =
    kind === "oauth_api" || kind === "apikey_api"
      ? parseConnectorConfigJson(row.connector_config_json)
      : null;
  const localCfg = kind === "local" ? parseLocalMcpConfigJson(row.connector_config_json) : null;
  const effectiveStatus = resolveEffectiveServerStatus(row);
  const lastError = googleConsentBlock(row)?.error ?? row.last_error;
  const exposedToolsCount =
    toolsCount === undefined
      ? undefined
      : effectiveStatus === "needs_sign_in" || effectiveStatus === "needs_client"
        ? 0
        : toolsCount;
  return {
    name: row.name,
    url: row.url,
    kind,
    ...(connectorCfg?.templateId ? { templateId: connectorCfg.templateId } : {}),
    ...(connectorCfg?.hosts ? { hosts: connectorCfg.hosts } : {}),
    ...(connectorCfg?.authHeaderName ? { authHeaderName: connectorCfg.authHeaderName } : {}),
    ...(localCfg ? { localConfig: localCfg } : {}),
    hasHeaders: row.has_headers === 1,
    updatedAt: row.updated_at,
    status: effectiveStatus,
    oauthGeneration: row.oauth_generation,
    hasOAuth: Boolean(row.oauth_grant_enc),
    ...(row.oauth_discovery_json || row.oauth_client_enc ? { hasOAuthConfig: true } : {}),
    ...(exposedToolsCount !== undefined ? { toolsCount: exposedToolsCount } : {}),
    ...(lastError !== null ? { lastError } : {}),
  };
}

export function requirePublicServerInfo(sql: SqlStorage, name: string): PublicServerInfo {
  const row = readServerRow(sql, name);
  if (!row) {
    throw new HttpError(404, `Unknown MCP server "${name}"`);
  }
  const countRow = sql
    .exec<{ [key: string]: SqlStorageValue; count: number }>(
      "SELECT COUNT(*) AS count FROM tool_catalog WHERE server_name = ?",
      name,
    )
    .toArray()[0];
  return toPublicServerInfo(row, countRow?.count);
}

export function readPublicServers(sql: SqlStorage): PublicServerInfo[] {
  const counts = new Map<string, number>();
  const countRows = sql
    .exec<ServerToolCountRow>(
      "SELECT server_name, COUNT(*) AS tool_count FROM tool_catalog GROUP BY server_name",
    )
    .toArray();
  for (const r of countRows) {
    counts.set(r.server_name, r.tool_count);
  }
  return readServerRows(sql).map((row) => toPublicServerInfo(row, counts.get(row.name) ?? 0));
}

export function updateServerSyncStatusRow(
  sql: SqlExecLike,
  serverName: string,
  status: ServerConnectionStatus,
  lastError: string | null,
): void {
  sql.exec(
    `UPDATE servers
     SET status = ?,
         last_error = ?,
         updated_at = ?
     WHERE name = ?`,
    status,
    lastError,
    new Date().toISOString(),
    serverName,
  );
}

export function markServerNeedsSignInRow(
  sql: { exec(query: string, ...bindings: unknown[]): unknown },
  serverName: string,
  generation: number,
  reason: string,
): void {
  // Guarded by oauth_generation so a stale failure never clobbers a newer sign-in.
  sql.exec(
    `UPDATE servers
     SET oauth_grant_enc = NULL,
         oauth_verified_scope = NULL,
         oauth_expires_at_ms = NULL,
         status = 'needs_sign_in',
         last_error = ?,
         updated_at = ?
     WHERE name = ? AND oauth_generation = ?`,
    reason,
    new Date().toISOString(),
    serverName,
    generation,
  );
}

export function normalizeAllowedServers(
  raw: readonly string[] | undefined,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  const unique = new Set<string>();
  for (const name of raw) {
    unique.add(parseValidName(name, "allowed server name"));
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function parseStoredAllowedServers(rawJson: string | null): readonly string[] | undefined {
  if (rawJson === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return undefined;
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return undefined;
  }
}

export async function decryptStoredOAuthClient(
  userId: string,
  serverName: string,
  envelopeJson: string,
  masterKey: string,
): Promise<OAuthClient | null> {
  const raw = await decryptJsonEnvelope({
    envelopeJson,
    purpose: "oauth-client",
    accountId: userId,
    serverName,
    masterKeyMaterial: masterKey,
  });
  return parseDecryptedOAuthClient(raw);
}

export async function decryptStoredOAuthGrant(
  userId: string,
  serverName: string,
  envelopeJson: string,
  masterKey: string,
): Promise<OAuthGrant | null> {
  const raw = await decryptJsonEnvelope({
    envelopeJson,
    purpose: "oauth-grant",
    accountId: userId,
    serverName,
    masterKeyMaterial: masterKey,
  });
  return parseDecryptedOAuthGrant(raw);
}
