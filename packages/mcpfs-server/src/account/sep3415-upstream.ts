import type { ControlPlaneAuthEnv } from "../auth.js";
import { isPublicDomainHost, resolvePublicDomain } from "../email-auth.js";
import { decryptJsonEnvelope, encryptJsonEnvelope, redactError } from "../secrets.js";
import {
  HttpError,
  isRecord,
  parseValidName,
  type DiscoveredServer,
  type McpUpstreamEventDefinition,
  type UpstreamServerConfig,
} from "../types.js";
import { createUpstreamClient } from "./discover.js";
import { emitAccountEventNow, type WebSocketHostContext } from "./mcp/ws-events-hub.js";
import {
  EVENT_DISPLAY_META_KEY,
  sanitizeEventDisplayMetadata,
} from "./mcp/ws-events-types.js";
import { resolveMasterKeyForEnv } from "./oauth-flow.js";
import { readServerRow, type SqlExecLike } from "./store.js";

export const INTERNAL_SEP3415_UPSTREAM_PREFIX = "/internal/sep3415-upstream";
export const SEP3415_UPSTREAM_CALLBACK_PREFIX = "/api/webhooks/sep3415/";
export const SEP3415_UPSTREAM_USER_ID_HEADER = "X-Mcpfs-Sep3415-Upstream-User-Id";
export const SEP3415_UPSTREAM_ORIGIN_HEADER = "X-Mcpfs-Sep3415-Upstream-Origin";
export const SEP3415_UPSTREAM_ALLOWED_SERVERS_HEADER = "X-Mcpfs-Sep3415-Upstream-Allowed-Servers";

const UPSTREAM_SECRET_PURPOSE = "upstream-sep3415-secret-v1";
const STANDARD_WEBHOOK_TOLERANCE_SEC = 300;
const SECRET_ROTATION_GRACE_MS = 5 * 60 * 1000;
const DEFAULT_REFRESH_LEAD_MS = 5 * 60 * 1000;
const SEEN_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SEEN_EVENTS_PER_SUB = 500;
const SUBSCRIBE_TIMEOUT_MS = 12_000;

type UpstreamSep3415Row = {
  [key: string]: SqlStorageValue;
  readonly local_id: string;
  readonly server: string;
  readonly event_name: string;
  readonly arguments_json: string;
  readonly remote_subscription_id: string;
  readonly secret_enc: string;
  readonly prev_secret_enc: string | null;
  readonly prev_secret_expires_at_ms: number | null;
  readonly cursor: string | null;
  readonly expires_at_ms: number | null;
  readonly refresh_before_ms: number | null;
  readonly status: string;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
};

type EarliestRefreshRow = {
  [key: string]: SqlStorageValue;
  readonly earliest: number | null;
};

type SeenCountRow = {
  [key: string]: SqlStorageValue;
  readonly count: number;
};

export interface PublicUpstreamSep3415Subscription {
  readonly id: string;
  readonly server: string;
  readonly eventName: string;
  readonly remoteSubscriptionId: string;
  readonly callbackUrl: string;
  readonly status: string;
  readonly cursor: string | null;
  readonly expiresAt: string | null;
  readonly refreshBefore: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpstreamSep3415ClientFactory {
  (server: UpstreamServerConfig, selfOrigin: string, authEnv: ControlPlaneAuthEnv): {
    subscribeEvent: (params: {
      readonly name: string;
      readonly arguments?: Record<string, unknown>;
      readonly delivery: {
        readonly mode: "webhook";
        readonly url: string;
        readonly secret: string;
      };
      readonly cursor?: string | null;
      readonly ttlMs?: number | null;
    }) => Promise<{
      readonly id: string;
      readonly refreshBefore?: string | null;
      readonly cursor?: string | null;
      readonly truncated?: boolean;
    }>;
    unsubscribeEvent: (params: {
      readonly name: string;
      readonly arguments?: Record<string, unknown>;
      readonly delivery: { readonly url: string };
    }) => Promise<void>;
  };
}

export function ensureUpstreamSep3415Tables(sql: SqlExecLike): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS upstream_sep3415_subscriptions (
      local_id TEXT PRIMARY KEY,
      server TEXT NOT NULL,
      event_name TEXT NOT NULL,
      arguments_json TEXT NOT NULL DEFAULT '{}',
      remote_subscription_id TEXT NOT NULL DEFAULT '',
      secret_enc TEXT NOT NULL,
      prev_secret_enc TEXT,
      prev_secret_expires_at_ms INTEGER,
      cursor TEXT,
      expires_at_ms INTEGER,
      refresh_before_ms INTEGER,
      status TEXT NOT NULL DEFAULT 'verifying',
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(server, event_name, arguments_json)
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS upstream_sep3415_seen_events (
      local_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      seen_at_ms INTEGER NOT NULL,
      PRIMARY KEY (local_id, event_id)
    )
  `);
}

export function resolveSep3415ReceiverOrigin(
  selfOrigin: string,
  userId: string,
  configuredPublicDomain?: string,
): string {
  const trimmed = selfOrigin.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    const publicDomain = resolvePublicDomain(configuredPublicDomain);
    if (isPublicDomainHost(parsed.hostname, publicDomain)) {
      return `https://${userId}.${publicDomain}`;
    }
    return parsed.origin;
  } catch {
    return trimmed;
  }
}

export function buildUpstreamSep3415CallbackUrl(
  origin: string,
  server: string,
  localId: string,
): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return `${cleanOrigin}${SEP3415_UPSTREAM_CALLBACK_PREFIX}${encodeURIComponent(server)}/${encodeURIComponent(localId)}`;
}

function generateWhsecSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const byte of bytes) {
    bin += String.fromCharCode(byte);
  }
  return `whsec_${btoa(bin)}`;
}

function generateLocalSubId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return `usep_${hex}`;
}

function decodeWhsecRawKey(secret: string): Uint8Array | null {
  const trimmed = secret.trim();
  if (!trimmed.startsWith("whsec_")) return null;
  let b64 = trimmed.slice("whsec_".length).replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const rem = b64.length % 4;
  if (rem === 1) return null;
  if (rem > 0) b64 += "=".repeat(4 - rem);
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out.length >= 16 ? out : null;
  } catch {
    return null;
  }
}

function constantTimeEqualStrings(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signStandardWebhookPayload(
  secret: string,
  webhookId: string,
  timestampSec: string,
  rawBody: string,
): Promise<string> {
  const keyBytes = decodeWhsecRawKey(secret);
  if (!keyBytes) {
    throw new Error("Invalid Standard Webhooks whsec_ secret");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${webhookId}.${timestampSec}.${rawBody}`),
  );
  const bytes = new Uint8Array(sigBuf);
  let bin = "";
  for (const byte of bytes) {
    bin += String.fromCharCode(byte);
  }
  return `v1,${btoa(bin)}`;
}

export async function verifyStandardWebhookSignature(params: {
  readonly secrets: readonly string[];
  readonly webhookId: string | null;
  readonly webhookTimestamp: string | null;
  readonly webhookSignature: string | null;
  readonly rawBody: string;
  readonly nowMs?: number;
}): Promise<boolean> {
  const webhookId = params.webhookId?.trim() ?? "";
  const webhookTimestamp = params.webhookTimestamp?.trim() ?? "";
  const webhookSignature = params.webhookSignature?.trim() ?? "";
  if (!webhookId || !/^\d{1,15}$/.test(webhookTimestamp) || !webhookSignature) {
    return false;
  }
  const tsSec = Number.parseInt(webhookTimestamp, 10);
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > STANDARD_WEBHOOK_TOLERANCE_SEC) {
    return false;
  }

  const providedTokens = webhookSignature
    .split(/\s+/)
    .map((tok) => tok.trim())
    .filter((tok) => tok.startsWith("v1,"));
  if (providedTokens.length === 0) {
    return false;
  }

  for (const secret of params.secrets) {
    let expected: string;
    try {
      expected = await signStandardWebhookPayload(secret, webhookId, webhookTimestamp, params.rawBody);
    } catch {
      continue;
    }
    for (const token of providedTokens) {
      if (constantTimeEqualStrings(expected, token)) {
        return true;
      }
    }
  }
  return false;
}

function canAutoSubscribeEvent(eventDef: McpUpstreamEventDefinition): boolean {
  if (eventDef.delivery !== undefined && !eventDef.delivery.includes("webhook")) {
    return false;
  }
  const schema = eventDef.inputSchema;
  if (!schema) return true;
  const required = schema.required;
  if (Array.isArray(required) && required.some((item) => typeof item === "string" && item.length > 0)) {
    return false;
  }
  return true;
}

function parseIsoMs(raw: string | null | undefined): number | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function computeRefreshBeforeMs(
  expiresAtMs: number | null,
  explicitRefreshMs: number | null,
  nowMs: number,
): number | null {
  if (explicitRefreshMs !== null) {
    return explicitRefreshMs;
  }
  if (expiresAtMs === null) {
    return null;
  }
  const remaining = expiresAtMs - nowMs;
  if (remaining <= 0) return nowMs;
  const lead = Math.min(DEFAULT_REFRESH_LEAD_MS, Math.floor(remaining / 4));
  return Math.max(nowMs + 10_000, expiresAtMs - Math.max(lead, 10_000));
}

function rowToPublicSubscription(
  row: UpstreamSep3415Row,
  origin: string,
): PublicUpstreamSep3415Subscription {
  return {
    id: row.local_id,
    server: row.server,
    eventName: row.event_name,
    remoteSubscriptionId: row.remote_subscription_id,
    callbackUrl: buildUpstreamSep3415CallbackUrl(origin, row.server, row.local_id),
    status: row.status,
    cursor: row.cursor,
    expiresAt: row.expires_at_ms !== null ? new Date(row.expires_at_ms).toISOString() : null,
    refreshBefore:
      row.refresh_before_ms !== null ? new Date(row.refresh_before_ms).toISOString() : null,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readRowByServerEvent(
  sql: SqlExecLike,
  server: string,
  eventName: string,
  argumentsJson: string,
): UpstreamSep3415Row | null {
  return (
    sql
      .exec<UpstreamSep3415Row>(
        `SELECT local_id, server, event_name, arguments_json, remote_subscription_id,
                secret_enc, prev_secret_enc, prev_secret_expires_at_ms, cursor,
                expires_at_ms, refresh_before_ms, status, last_error, created_at, updated_at
         FROM upstream_sep3415_subscriptions
         WHERE server = ? AND event_name = ? AND arguments_json = ?`,
        server,
        eventName,
        argumentsJson,
      )
      .toArray()[0] ?? null
  );
}

async function subscribeOneUpstreamEvent(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly receiverOrigin: string;
  readonly authEnv: ControlPlaneAuthEnv;
  readonly serverConfig: UpstreamServerConfig;
  readonly eventName: string;
  readonly argumentsObj: Record<string, unknown>;
  readonly redactionPatterns?: readonly string[];
  readonly nowMs?: number;
  readonly forceRefresh?: boolean;
  readonly clientFactory?: UpstreamSep3415ClientFactory;
}): Promise<void> {
  const {
    sql,
    env,
    userId,
    selfOrigin,
    receiverOrigin,
    authEnv,
    serverConfig,
    eventName,
    argumentsObj,
    redactionPatterns = [],
    forceRefresh = false,
  } = params;
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const argumentsJson = JSON.stringify(argumentsObj);
  const existing = readRowByServerEvent(sql, serverConfig.name, eventName, argumentsJson);

  if (
    !forceRefresh &&
    existing &&
    existing.status === "active" &&
    existing.remote_subscription_id !== "" &&
    (existing.refresh_before_ms === null || nowMs < existing.refresh_before_ms)
  ) {
    return;
  }

  const localId = existing?.local_id ?? generateLocalSubId();
  const callbackUrl = buildUpstreamSep3415CallbackUrl(receiverOrigin, serverConfig.name, localId);
  const newSecret = generateWhsecSecret();
  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);
  const newSecretEnc = await encryptJsonEnvelope({
    payload: { secret: newSecret },
    purpose: UPSTREAM_SECRET_PURPOSE,
    accountId: userId,
    serverName: `${serverConfig.name}:${localId}`,
    masterKeyMaterial: masterKey,
  });

  if (existing) {
    const keepPrev = existing.status === "active" ? existing.secret_enc : existing.prev_secret_enc;
    const prevExp =
      existing.status === "active"
        ? nowMs + SECRET_ROTATION_GRACE_MS
        : existing.prev_secret_expires_at_ms;
    sql.exec(
      `UPDATE upstream_sep3415_subscriptions
       SET secret_enc = ?, prev_secret_enc = ?, prev_secret_expires_at_ms = ?,
           status = ?, updated_at = ?
       WHERE local_id = ?`,
      newSecretEnc,
      keepPrev,
      prevExp,
      existing.status === "active" ? "active" : "verifying",
      nowIso,
      localId,
    );
  } else {
    sql.exec(
      `INSERT INTO upstream_sep3415_subscriptions
         (local_id, server, event_name, arguments_json, remote_subscription_id,
          secret_enc, prev_secret_enc, prev_secret_expires_at_ms, cursor,
          expires_at_ms, refresh_before_ms, status, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', ?, NULL, NULL, NULL, NULL, NULL, 'verifying', NULL, ?, ?)`,
      localId,
      serverConfig.name,
      eventName,
      argumentsJson,
      newSecretEnc,
      nowIso,
      nowIso,
    );
  }

  const client = params.clientFactory
    ? params.clientFactory(serverConfig, selfOrigin, authEnv)
    : createUpstreamClient(serverConfig, selfOrigin, authEnv, { timeoutMs: SUBSCRIBE_TIMEOUT_MS });

  try {
    const result = await client.subscribeEvent({
      name: eventName,
      arguments: argumentsObj,
      delivery: {
        mode: "webhook",
        url: callbackUrl,
        secret: newSecret,
      },
      cursor: existing?.cursor ?? null,
      ttlMs: null,
    });
    const completedAtMs = Date.now();
    const grantedRefreshMs = parseIsoMs(result.refreshBefore);
    const refreshBeforeMs = computeRefreshBeforeMs(grantedRefreshMs, null, completedAtMs);
    sql.exec(
      `UPDATE upstream_sep3415_subscriptions
       SET remote_subscription_id = ?,
           cursor = COALESCE(?, cursor),
           expires_at_ms = ?,
           refresh_before_ms = ?,
           status = 'active',
           last_error = NULL,
           updated_at = ?
       WHERE local_id = ?`,
      result.id,
      result.cursor ?? null,
      grantedRefreshMs,
      refreshBeforeMs,
      new Date(completedAtMs).toISOString(),
      localId,
    );
  } catch (err) {
    const redacted = redactError(err, redactionPatterns);
    const detail = (redacted instanceof Error ? redacted.message : String(redacted)).slice(0, 300);
    console.warn("[sep3415-upstream] subscribe failed", {
      server: serverConfig.name,
      eventName,
      error: detail,
    });
    sql.exec(
      `UPDATE upstream_sep3415_subscriptions
       SET status = 'error', last_error = ?, updated_at = ?
       WHERE local_id = ?`,
      detail,
      new Date().toISOString(),
      localId,
    );
  }
}

export async function reconcileUpstreamSep3415ForDiscoveredServers(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly authEnv: ControlPlaneAuthEnv;
  readonly discovered: readonly DiscoveredServer[];
  readonly decryptedServers: readonly UpstreamServerConfig[];
  readonly redactionPatterns?: readonly string[];
  readonly clientFactory?: UpstreamSep3415ClientFactory;
}): Promise<boolean> {
  ensureUpstreamSep3415Tables(params.sql);
  const receiverOrigin = resolveSep3415ReceiverOrigin(
    params.selfOrigin,
    params.userId,
    params.authEnv.MCPFS_PUBLIC_DOMAIN,
  );
  const configByName = new Map(params.decryptedServers.map((s) => [s.name, s]));
  const tasks: Array<Promise<void>> = [];

  for (const srv of params.discovered) {
    if (!srv.hasEvents || !srv.events || srv.events.length === 0) continue;
    const serverConfig = configByName.get(srv.name);
    if (!serverConfig) continue;
    for (const eventDef of srv.events) {
      if (!canAutoSubscribeEvent(eventDef)) continue;
      tasks.push(
        subscribeOneUpstreamEvent({
          sql: params.sql,
          env: params.env,
          userId: params.userId,
          selfOrigin: params.selfOrigin,
          receiverOrigin,
          authEnv: params.authEnv,
          serverConfig,
          eventName: eventDef.name,
          argumentsObj: {},
          ...(params.redactionPatterns ? { redactionPatterns: params.redactionPatterns } : {}),
          ...(params.clientFactory ? { clientFactory: params.clientFactory } : {}),
        }),
      );
    }
  }

  if (tasks.length === 0) return false;
  await Promise.allSettled(tasks);
  return true;
}

export function queryEarliestUpstreamSep3415RefreshMs(sql: SqlExecLike): number | null {
  ensureUpstreamSep3415Tables(sql);
  const row = sql
    .exec<EarliestRefreshRow>(
      `SELECT MIN(refresh_before_ms) AS earliest
       FROM upstream_sep3415_subscriptions
       WHERE status = 'active' AND refresh_before_ms IS NOT NULL`,
    )
    .toArray()[0];
  return row && typeof row.earliest === "number" ? row.earliest : null;
}

export async function refreshDueUpstreamSep3415Subscriptions(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly authEnv: ControlPlaneAuthEnv;
  readonly resolveServerConfig: (serverName: string) => Promise<UpstreamServerConfig | null>;
  readonly nowMs?: number;
  readonly clientFactory?: UpstreamSep3415ClientFactory;
}): Promise<number> {
  ensureUpstreamSep3415Tables(params.sql);
  const nowMs = params.nowMs ?? Date.now();
  const dueRows = params.sql
    .exec<UpstreamSep3415Row>(
      `SELECT local_id, server, event_name, arguments_json, remote_subscription_id,
              secret_enc, prev_secret_enc, prev_secret_expires_at_ms, cursor,
              expires_at_ms, refresh_before_ms, status, last_error, created_at, updated_at
       FROM upstream_sep3415_subscriptions
       WHERE status = 'active' AND refresh_before_ms IS NOT NULL AND refresh_before_ms <= ?`,
      nowMs,
    )
    .toArray();
  if (dueRows.length === 0) return 0;

  const receiverOrigin = resolveSep3415ReceiverOrigin(
    params.selfOrigin,
    params.userId,
    params.authEnv.MCPFS_PUBLIC_DOMAIN,
  );
  let refreshed = 0;

  await Promise.allSettled(
    dueRows.map(async (row) => {
      const serverConfig = await params.resolveServerConfig(row.server);
      if (!serverConfig) return;
      let argsObj: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(row.arguments_json);
        if (isRecord(parsed)) argsObj = parsed;
      } catch {
        argsObj = {};
      }
      await subscribeOneUpstreamEvent({
        sql: params.sql,
        env: params.env,
        userId: params.userId,
        selfOrigin: params.selfOrigin,
        receiverOrigin,
        authEnv: params.authEnv,
        serverConfig,
        eventName: row.event_name,
        argumentsObj: argsObj,
        nowMs,
        forceRefresh: true,
        ...(params.clientFactory ? { clientFactory: params.clientFactory } : {}),
      });
      refreshed++;
    }),
  );

  return refreshed;
}

export function deleteUpstreamSep3415ForServer(
  sql: SqlExecLike,
  server: string,
): Array<{
  readonly localId: string;
  readonly eventName: string;
  readonly argumentsJson: string;
  readonly remoteSubscriptionId: string;
}> {
  ensureUpstreamSep3415Tables(sql);
  const rows = sql
    .exec<{
      local_id: string;
      event_name: string;
      arguments_json: string;
      remote_subscription_id: string;
    }>(
      `SELECT local_id, event_name, arguments_json, remote_subscription_id
       FROM upstream_sep3415_subscriptions
       WHERE server = ?`,
      server,
    )
    .toArray();
  for (const row of rows) {
    sql.exec("DELETE FROM upstream_sep3415_seen_events WHERE local_id = ?", row.local_id);
  }
  sql.exec("DELETE FROM upstream_sep3415_subscriptions WHERE server = ?", server);
  return rows.map((r) => ({
    localId: r.local_id,
    eventName: r.event_name,
    argumentsJson: r.arguments_json,
    remoteSubscriptionId: r.remote_subscription_id,
  }));
}

function parseAllowedServersHeader(raw: string | null): readonly string[] | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid allowedServers header");
  }
  if (!Array.isArray(parsed)) {
    throw new HttpError(400, "Invalid allowedServers header");
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function isEventAlreadySeen(sql: SqlExecLike, localId: string, eventId: string): boolean {
  const row = sql
    .exec<SeenCountRow>(
      "SELECT COUNT(*) AS count FROM upstream_sep3415_seen_events WHERE local_id = ? AND event_id = ?",
      localId,
      eventId,
    )
    .toArray()[0];
  return (row?.count ?? 0) > 0;
}

function recordSeenEvent(sql: SqlExecLike, localId: string, eventId: string, nowMs: number): void {
  sql.exec(
    `INSERT OR IGNORE INTO upstream_sep3415_seen_events (local_id, event_id, seen_at_ms)
     VALUES (?, ?, ?)`,
    localId,
    eventId,
    nowMs,
  );
  sql.exec(
    "DELETE FROM upstream_sep3415_seen_events WHERE seen_at_ms < ?",
    nowMs - SEEN_EVENT_RETENTION_MS,
  );
  const count =
    sql
      .exec<SeenCountRow>(
        "SELECT COUNT(*) AS count FROM upstream_sep3415_seen_events WHERE local_id = ?",
        localId,
      )
      .toArray()[0]?.count ?? 0;
  if (count > MAX_SEEN_EVENTS_PER_SUB) {
    sql.exec(
      `DELETE FROM upstream_sep3415_seen_events
       WHERE local_id = ? AND event_id IN (
         SELECT event_id FROM upstream_sep3415_seen_events
         WHERE local_id = ?
         ORDER BY seen_at_ms ASC
         LIMIT ?
       )`,
      localId,
      localId,
      count - MAX_SEEN_EVENTS_PER_SUB,
    );
  }
}

async function decryptSubscriptionSecrets(params: {
  readonly row: UpstreamSep3415Row;
  readonly env: unknown;
  readonly userId: string;
  readonly origin: string;
  readonly nowMs: number;
}): Promise<string[]> {
  const { row, env, userId, origin, nowMs } = params;
  const masterKey = resolveMasterKeyForEnv(env, origin);
  const serverKey = `${row.server}:${row.local_id}`;
  const secrets: string[] = [];

  try {
    const primary = await decryptJsonEnvelope({
      envelopeJson: row.secret_enc,
      purpose: UPSTREAM_SECRET_PURPOSE,
      accountId: userId,
      serverName: serverKey,
      masterKeyMaterial: masterKey,
    });
    if (isRecord(primary) && typeof primary.secret === "string" && primary.secret.length > 0) {
      secrets.push(primary.secret);
    }
  } catch {
    // Primary secret undecryptable
  }

  if (
    row.prev_secret_enc &&
    row.prev_secret_expires_at_ms !== null &&
    row.prev_secret_expires_at_ms > nowMs
  ) {
    try {
      const prev = await decryptJsonEnvelope({
        envelopeJson: row.prev_secret_enc,
        purpose: UPSTREAM_SECRET_PURPOSE,
        accountId: userId,
        serverName: serverKey,
        masterKeyMaterial: masterKey,
      });
      if (isRecord(prev) && typeof prev.secret === "string" && prev.secret.length > 0) {
        secrets.push(prev.secret);
      }
    } catch {
      // Previous secret undecryptable
    }
  }

  return secrets;
}

async function handleDeliverSep3415Webhook(params: {
  readonly ctx: WebSocketHostContext;
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly userId: string;
  readonly origin: string;
  readonly server: string;
  readonly localId: string;
  readonly request: Request;
}): Promise<Response> {
  const { ctx, sql, env, userId, origin, server, localId, request } = params;
  ensureUpstreamSep3415Tables(sql);

  const row = sql
    .exec<UpstreamSep3415Row>(
      `SELECT local_id, server, event_name, arguments_json, remote_subscription_id,
              secret_enc, prev_secret_enc, prev_secret_expires_at_ms, cursor,
              expires_at_ms, refresh_before_ms, status, last_error, created_at, updated_at
       FROM upstream_sep3415_subscriptions
       WHERE local_id = ? AND server = ?`,
      localId,
      server,
    )
    .toArray()[0];

  if (!row) {
    return Response.json({ error: "Unknown or deleted subscription" }, { status: 410 });
  }

  // Verify the server still exists unless we are in verifying state for a newly synced server.
  if (row.status !== "verifying" && !readServerRow(sql, server)) {
    return Response.json({ error: "Server no longer registered" }, { status: 410 });
  }

  const rawBody = await request.text();
  const nowMs = Date.now();
  const secrets = await decryptSubscriptionSecrets({ row, env, userId, origin, nowMs });
  if (secrets.length === 0) {
    return Response.json({ error: "Subscription secret unavailable" }, { status: 500 });
  }

  const webhookId = request.headers.get("webhook-id");
  const webhookTimestamp = request.headers.get("webhook-timestamp");
  const webhookSignature = request.headers.get("webhook-signature");

  const validSig = await verifyStandardWebhookSignature({
    secrets,
    webhookId,
    webhookTimestamp,
    webhookSignature,
    rawBody,
    nowMs,
  });
  if (!validSig) {
    return Response.json({ error: "Invalid Standard Webhooks signature" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "Body must be valid JSON" }, { status: 400 });
  }
  if (!isRecord(body)) {
    return Response.json({ error: "Body must be a JSON object" }, { status: 400 });
  }

  // SEP-3415 non-event control envelopes (top-level `type` field)
  if (typeof body.type === "string") {
    if (body.type === "verification" && typeof body.challenge === "string" && body.challenge.length > 0) {
      return Response.json({ challenge: body.challenge }, { status: 200 });
    }
    const nowIso = new Date(nowMs).toISOString();
    if (body.type === "gap") {
      const freshCursor = typeof body.cursor === "string" && body.cursor.length > 0 ? body.cursor : null;
      if (freshCursor !== null) {
        sql.exec(
          "UPDATE upstream_sep3415_subscriptions SET cursor = ?, updated_at = ? WHERE local_id = ?",
          freshCursor,
          nowIso,
          row.local_id,
        );
      }
      return Response.json({ ok: true, control: "gap" }, { status: 200 });
    }
    if (body.type === "terminated") {
      const errMsg =
        isRecord(body.error) && typeof body.error.message === "string"
          ? body.error.message.slice(0, 300)
          : "Subscription terminated by upstream server";
      sql.exec(
        "UPDATE upstream_sep3415_subscriptions SET status = 'terminated', last_error = ?, updated_at = ? WHERE local_id = ?",
        errMsg,
        nowIso,
        row.local_id,
      );
      return Response.json({ ok: true, control: "terminated" }, { status: 200 });
    }
    return Response.json({ ok: true, control: body.type }, { status: 200 });
  }

  // Validate subscription ID match if we already know the remote subscription ID.
  const headerSubId = request.headers.get("x-mcp-subscription-id")?.trim();
  const bodySubId = typeof body.subscriptionId === "string" ? body.subscriptionId.trim() : "";
  const effectiveSubId = headerSubId || bodySubId;
  if (
    row.remote_subscription_id !== "" &&
    effectiveSubId !== "" &&
    effectiveSubId !== row.remote_subscription_id
  ) {
    return Response.json({ error: "Subscription ID mismatch" }, { status: 401 });
  }

  // Normative SEP-3415 sends a single top-level EventOccurrence ({ eventId, name, timestamp, data, cursor }).
  // Also accept legacy/batch `{ events: [...] }` envelopes defensively.
  const eventsRaw: readonly unknown[] = Array.isArray(body.events)
    ? body.events
    : typeof body.eventId === "string" || typeof body.name === "string"
      ? [body]
      : [];
  let emitted = 0;
  let deduplicated = 0;
  let latestCursor: string | null =
    typeof body.cursor === "string" && body.cursor.length > 0 ? body.cursor : null;
  const nowIso = new Date(nowMs).toISOString();

  for (const item of eventsRaw) {
    if (!isRecord(item)) continue;
    const occName =
      typeof item.name === "string" && item.name.trim().length > 0
        ? item.name.trim()
        : row.event_name;
    const occEventId =
      typeof item.eventId === "string" && item.eventId.trim().length > 0
        ? item.eventId.trim()
        : `${webhookId?.trim() ?? "wh"}:${emitted + deduplicated}`;
    const occTimestamp =
      typeof item.timestamp === "string" && item.timestamp.trim().length > 0
        ? item.timestamp.trim()
        : nowIso;
    const occData: Record<string, unknown> = isRecord(item.data) ? item.data : { value: item.data };
    if (typeof item.cursor === "string" && item.cursor.length > 0) {
      latestCursor = item.cursor;
    }

    if (isEventAlreadySeen(sql, row.local_id, occEventId)) {
      deduplicated++;
      continue;
    }
    recordSeenEvent(sql, row.local_id, occEventId, nowMs);

    const uri =
      typeof occData.uri === "string" && occData.uri.length > 0
        ? occData.uri
        : typeof occData.resourceUri === "string" && occData.resourceUri.length > 0
          ? occData.resourceUri
          : undefined;
    const display = isRecord(item._meta)
      ? sanitizeEventDisplayMetadata(item._meta[EVENT_DISPLAY_META_KEY])
      : undefined;

    emitAccountEventNow(ctx, {
      type: "upstream.event",
      topic: "upstream",
      at: occTimestamp,
      server,
      subscriptionId: row.remote_subscription_id || row.local_id,
      eventType: occName,
      deliveryId: occEventId,
      ...(uri !== undefined ? { uri } : {}),
      ...(display !== undefined ? { display } : {}),
      payload: occData,
    });
    emitted++;
  }

  if (latestCursor !== null || emitted > 0) {
    sql.exec(
      `UPDATE upstream_sep3415_subscriptions
       SET cursor = COALESCE(?, cursor), updated_at = ?
       WHERE local_id = ?`,
      latestCursor,
      nowIso,
      row.local_id,
    );
  }

  return Response.json({
    ok: true,
    received: eventsRaw.length,
    emitted,
    deduplicated,
  });
}

export function listUpstreamSep3415SubscriptionsForServer(
  sql: SqlExecLike,
  origin: string,
  server: string,
): PublicUpstreamSep3415Subscription[] {
  ensureUpstreamSep3415Tables(sql);
  const rows = sql
    .exec<UpstreamSep3415Row>(
      `SELECT local_id, server, event_name, arguments_json, remote_subscription_id,
              secret_enc, prev_secret_enc, prev_secret_expires_at_ms, cursor,
              expires_at_ms, refresh_before_ms, status, last_error, created_at, updated_at
       FROM upstream_sep3415_subscriptions
       WHERE server = ?
       ORDER BY event_name ASC, local_id ASC`,
      server,
    )
    .toArray();
  return rows.map((row) => rowToPublicSubscription(row, origin));
}

function handleListUpstreamSubscriptions(params: {
  readonly sql: SqlExecLike;
  readonly origin: string;
  readonly allowedServers?: readonly string[];
}): Response {
  ensureUpstreamSep3415Tables(params.sql);
  const rows = params.sql
    .exec<UpstreamSep3415Row>(
      `SELECT local_id, server, event_name, arguments_json, remote_subscription_id,
              secret_enc, prev_secret_enc, prev_secret_expires_at_ms, cursor,
              expires_at_ms, refresh_before_ms, status, last_error, created_at, updated_at
       FROM upstream_sep3415_subscriptions
       ORDER BY server ASC, event_name ASC`,
    )
    .toArray();
  const filtered =
    params.allowedServers !== undefined
      ? rows.filter((row) => params.allowedServers?.includes(row.server) ?? false)
      : rows;
  return Response.json({
    subscriptions: filtered.map((row) => rowToPublicSubscription(row, params.origin)),
  });
}

export async function handleInternalSep3415UpstreamRequest(params: {
  readonly ctx: WebSocketHostContext;
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly request: Request;
}): Promise<Response> {
  const { ctx, sql, env, request } = params;
  const url = new URL(request.url);
  const userId = request.headers.get(SEP3415_UPSTREAM_USER_ID_HEADER)?.trim() ?? "";
  const origin = request.headers.get(SEP3415_UPSTREAM_ORIGIN_HEADER)?.trim() ?? url.origin;
  const allowedServers = parseAllowedServersHeader(
    request.headers.get(SEP3415_UPSTREAM_ALLOWED_SERVERS_HEADER),
  );

  try {
    if (url.pathname === INTERNAL_SEP3415_UPSTREAM_PREFIX && request.method === "GET") {
      return handleListUpstreamSubscriptions({ sql, origin, allowedServers });
    }
    const deliverPrefix = `${INTERNAL_SEP3415_UPSTREAM_PREFIX}/deliver/`;
    if (url.pathname.startsWith(deliverPrefix) && request.method === "POST") {
      const rest = url.pathname.slice(deliverPrefix.length);
      const slashIdx = rest.indexOf("/");
      if (slashIdx <= 0 || slashIdx === rest.length - 1) {
        throw new HttpError(400, "Invalid SEP-3415 upstream webhook delivery path");
      }
      const server = parseValidName(decodeURIComponent(rest.slice(0, slashIdx)), "server name");
      const localId = decodeURIComponent(rest.slice(slashIdx + 1));
      if (!userId) throw new HttpError(500, "Missing account identity header");
      return await handleDeliverSep3415Webhook({
        ctx,
        sql,
        env,
        userId,
        origin,
        server,
        localId,
        request,
      });
    }
    throw new HttpError(404, "Not found");
  } catch (err) {
    if (err instanceof HttpError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
