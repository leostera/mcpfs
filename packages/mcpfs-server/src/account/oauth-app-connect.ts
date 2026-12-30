import { buildConnectorOAuthStartUrl } from "../connectors/oauth.js";
import { buildValidatedConnectorConfig } from "../connectors/registry.js";
import { parseConnectorConfigJson } from "../connectors/config.js";
import {
  serializeConnectorConfig,
  type StoredConnectorConfig,
} from "../connectors/types.js";
import {
  buildOAuthStartUrl,
  generateOAuthFlowToken,
  generatePkceVerifier,
  OAUTH_FLOW_TTL_MS,
  parseStoredDiscovery,
} from "../mcp-oauth.js";
import {
  base64UrlEncode,
  collectRedactionPatterns,
  encryptJsonEnvelope,
  redactString,
  sha256Hex,
} from "../secrets.js";
import { AsyncMutex } from "../sync-lock.js";
import { HttpError, isRecord, parseValidName } from "../types.js";
import {
  collectStoredOAuthAppSecretPatterns,
  ensureOAuthAppsSchema,
  executeAccountOAuthAppsAction,
  getOAuthAppConnections,
  readOAuthAppRow,
  resolveOAuthAppClientById,
  type OAuthAppAction,
  type OAuthAppActionResult,
  type OAuthAppConnectAdvanceResponse,
  type OAuthAppConnectOutcome,
  type OAuthAppConnectStartResponse,
  type OAuthAppConnectionKind,
  type OAuthAppConnectionTarget,
  type OAuthAppsSqlLike,
} from "./oauth-apps.js";
import { armPendingOAuthPruneAlarm, resolveMasterKeyForEnv } from "./oauth-flow.js";
import {
  insertPendingOAuthServerRow,
  pruneExpiredPendingOAuthRows,
  readLatestPendingOAuthServerByName,
  readServerRow,
} from "./store.js";
import { sanitizeWebReturnTo } from "./web-auth.js";

export const OAUTH_APP_CONNECT_BATCH_PREFIX = "oab_";
export const OAUTH_APP_CONNECT_BATCH_ID_RE = /^oab_[A-Za-z0-9_-]{16,64}$/;
export const DEFAULT_OAUTH_APPS_PATH = "/oauth_apps";
const MAX_BATCH_TARGETS = 50;
const MAX_BATCH_TTL_MS = 30 * 60 * 1000;
const MAX_SUMMARY_ERROR_LEN = 200;

export const OAUTH_APP_CONNECT_BATCHES_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS oauth_app_connect_batches (
    batch_id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    app_name TEXT NOT NULL,
    return_to TEXT NOT NULL,
    targets_json TEXT NOT NULL,
    current_index INTEGER NOT NULL DEFAULT 0,
    current_flow_hash TEXT,
    connected_json TEXT NOT NULL DEFAULT '[]',
    skipped_json TEXT NOT NULL DEFAULT '[]',
    failed_json TEXT NOT NULL DEFAULT '[]',
    last_completed_flow_hash TEXT,
    last_redirect_url TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_oauth_app_connect_batches_flow
    ON oauth_app_connect_batches (current_flow_hash);
  CREATE INDEX IF NOT EXISTS idx_oauth_app_connect_batches_expires
    ON oauth_app_connect_batches (expires_at_ms);
`;

interface BatchTargetEntry {
  readonly serverName: string;
  readonly label: string;
  readonly kind: OAuthAppConnectionKind;
  readonly templateId: string | null;
}

interface BatchFailureEntry {
  readonly serverName: string;
  readonly error: string;
}

interface BatchRow {
  [key: string]: SqlStorageValue;
  batch_id: string;
  app_id: string;
  app_name: string;
  return_to: string;
  targets_json: string;
  current_index: number;
  current_flow_hash: string | null;
  connected_json: string;
  skipped_json: string;
  failed_json: string;
  last_completed_flow_hash: string | null;
  last_redirect_url: string | null;
  status: string;
  created_at_ms: number;
  expires_at_ms: number;
}

export interface ParsedOAuthAppConnectInput {
  readonly targets?: readonly string[];
  readonly returnTo: string;
}

export function ensureOAuthAppConnectBatchesSchema(sql: OAuthAppsSqlLike): void {
  sql.exec(OAUTH_APP_CONNECT_BATCHES_SCHEMA_SQL);
}

export function generateBatchId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `${OAUTH_APP_CONNECT_BATCH_PREFIX}${base64UrlEncode(bytes)}`;
}

export function buildBatchReturnToMarker(batchId: string): string {
  return `${DEFAULT_OAUTH_APPS_PATH}?batch=${encodeURIComponent(batchId)}`;
}

export function parseBatchIdFromReturnTo(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith(`${DEFAULT_OAUTH_APPS_PATH}?`)) return null;
  const qs = new URLSearchParams(trimmed.slice(`${DEFAULT_OAUTH_APPS_PATH}?`.length));
  const batchId = qs.get("batch");
  if (!batchId || !OAUTH_APP_CONNECT_BATCH_ID_RE.test(batchId)) {
    return null;
  }
  return batchId;
}

export function sanitizeBatchReturnTo(raw: unknown): string {
  const safe = sanitizeWebReturnTo(raw);
  if (!safe || safe.startsWith("/oauth/authorize?")) {
    return DEFAULT_OAUTH_APPS_PATH;
  }
  // Normalize `/apps` alias to `/mcp_servers` and strip any prior query params
  // so batch summary parameters are always appended cleanly on an allowlisted path.
  const qIdx = safe.indexOf("?");
  const basePath = qIdx === -1 ? safe : safe.slice(0, qIdx);
  if (basePath === "/apps") {
    return "/mcp_servers";
  }
  return sanitizeWebReturnTo(basePath) ?? DEFAULT_OAUTH_APPS_PATH;
}

export function parseOAuthAppConnectInput(rawBody: unknown): ParsedOAuthAppConnectInput {
  if (rawBody === undefined || rawBody === null) {
    return { returnTo: DEFAULT_OAUTH_APPS_PATH };
  }
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }

  let targets: string[] | undefined;
  if (rawBody.targets !== undefined) {
    if (!Array.isArray(rawBody.targets)) {
      throw new HttpError(400, "Field 'targets' must be an array of server names");
    }
    if (rawBody.targets.length === 0 || rawBody.targets.length > MAX_BATCH_TARGETS) {
      throw new HttpError(
        400,
        `Field 'targets' must contain 1..${MAX_BATCH_TARGETS} server names`,
      );
    }
    const seen = new Set<string>();
    const parsed: string[] = [];
    for (const rawItem of rawBody.targets) {
      if (typeof rawItem !== "string") {
        throw new HttpError(400, "Each entry in 'targets' must be a string");
      }
      const name = parseValidName(rawItem, "target");
      if (!seen.has(name)) {
        seen.add(name);
        parsed.push(name);
      }
    }
    targets = parsed;
  }

  return {
    ...(targets ? { targets } : {}),
    returnTo: sanitizeBatchReturnTo(rawBody.returnTo),
  };
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

function parseBatchTargetsJson(raw: string): BatchTargetEntry[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: BatchTargetEntry[] = [];
    for (const item of parsed) {
      if (
        isRecord(item) &&
        typeof item.serverName === "string" &&
        typeof item.label === "string" &&
        (item.kind === "connector" || item.kind === "mcp")
      ) {
        out.push({
          serverName: item.serverName,
          label: item.label,
          kind: item.kind,
          templateId: typeof item.templateId === "string" ? item.templateId : null,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function parseBatchFailuresJson(raw: string): BatchFailureEntry[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: BatchFailureEntry[] = [];
    for (const item of parsed) {
      if (
        isRecord(item) &&
        typeof item.serverName === "string" &&
        typeof item.error === "string"
      ) {
        out.push({ serverName: item.serverName, error: item.error });
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function sanitizeErrorForSummary(
  sql: OAuthAppsSqlLike,
  userId: string,
  masterKey: string,
  rawError: string,
): Promise<string> {
  const secretPatterns = await collectStoredOAuthAppSecretPatterns(sql, userId, masterKey);
  const redactionPatterns = collectRedactionPatterns([], secretPatterns);
  const redacted = redactString(rawError, redactionPatterns);
  const cleaned = redacted.replace(/[\r\n\0]+/g, " ").trim();
  if (cleaned.length <= MAX_SUMMARY_ERROR_LEN) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_SUMMARY_ERROR_LEN - 1)}…`;
}

export function buildBatchSummaryRedirectUrl(params: {
  readonly returnTo: string;
  readonly appId: string;
  readonly total: number;
  readonly connected: readonly string[];
  readonly skipped: readonly string[];
  readonly failed: readonly BatchFailureEntry[];
  readonly remaining: readonly string[];
  readonly error?: string;
  readonly declined?: boolean;
}): string {
  const safeBase = sanitizeBatchReturnTo(params.returnTo);
  const qs = new URLSearchParams();
  qs.set("connect_app", params.appId);
  qs.set("connect_total", String(params.total));
  if (params.connected.length > 0) {
    qs.set("connect_done", params.connected.join(","));
  }
  if (params.skipped.length > 0) {
    qs.set("connect_skipped", params.skipped.join(","));
  }
  if (params.failed.length > 0) {
    qs.set("connect_failed", params.failed.map((f) => f.serverName).join(","));
  }
  if (params.remaining.length > 0) {
    qs.set("connect_remaining", params.remaining.join(","));
  }
  if (params.error) {
    qs.set("connect_error", params.error);
  }
  if (params.declined) {
    qs.set("connect_cancelled", "1");
  }
  return `${safeBase}?${qs.toString()}`;
}

async function stageTargetForOAuthApp(params: {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPruneAlarm: (atMs: number) => Promise<unknown>;
  readonly userId: string;
  readonly appId: string;
  readonly target: BatchTargetEntry;
  readonly selfOrigin: string;
  readonly batchReturnTo: string;
}): Promise<{
  readonly flowId: string;
  readonly flowHash: string;
  readonly signInUrl: string;
}> {
  const { storage, env, armPruneAlarm, userId, appId, target, selfOrigin, batchReturnTo } = params;
  const sql = storage.sql;
  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);
  const client = await resolveOAuthAppClientById({
    sql,
    userId,
    appId,
    masterKey,
  });
  const clientEnc = await encryptJsonEnvelope({
    payload: client,
    purpose: "oauth-client",
    accountId: userId,
    serverName: target.serverName,
    masterKeyMaterial: masterKey,
  });

  const now = Date.now();
  const expiresAtMs = now + OAUTH_FLOW_TTL_MS;
  const flowId = crypto.randomUUID();
  const flowToken = generateOAuthFlowToken(userId);
  const flowHash = await sha256Hex(flowToken);
  const codeVerifier = generatePkceVerifier();

  const existingRow = readServerRow(sql, target.serverName);
  const existingPending = existingRow
    ? null
    : readLatestPendingOAuthServerByName(sql, target.serverName, now);

  let url: string;
  let kind: "oauth_api" | "mcp";
  let connectorConfigJson: string | null = null;
  let discoveryJson: string | null = null;
  let signInUrl: string;

  if (target.kind === "connector") {
    let connectorConfig: StoredConnectorConfig | null =
      parseConnectorConfigJson(existingRow?.connector_config_json ?? null) ??
      parseConnectorConfigJson(existingPending?.connector_config_json ?? null);
    // A name can be reused between consent steps. Don't substitute a different preset's permissions.
    if (connectorConfig && (connectorConfig.templateId ?? null) !== target.templateId) {
      throw new HttpError(409, `Connector "${target.serverName}" changed. Select it again before connecting.`);
    }
    if (!connectorConfig && target.templateId) {
      connectorConfig = buildValidatedConnectorConfig({
        kind: "oauth_api",
        templateId: target.templateId,
      });
    }
    if (!connectorConfig || !connectorConfig.authorizeUrl || !connectorConfig.tokenUrl) {
      throw new HttpError(
        400,
        `Connector "${target.serverName}" is missing OAuth configuration`,
      );
    }
    kind = "oauth_api";
    url = connectorConfig.apiOrigin;
    connectorConfigJson = serializeConnectorConfig(connectorConfig);
    signInUrl = buildConnectorOAuthStartUrl(selfOrigin, flowToken);
  } else {
    const sourceRow = existingRow ?? existingPending;
    const discovery = parseStoredDiscovery(sourceRow?.oauth_discovery_json ?? null);
    if (!sourceRow || !discovery) {
      throw new HttpError(
        400,
        `MCP server "${target.serverName}" is missing OAuth discovery metadata`,
      );
    }
    kind = "mcp";
    url = sourceRow.url;
    discoveryJson = JSON.stringify(discovery);
    signInUrl = buildOAuthStartUrl(selfOrigin, flowToken);
  }

  const headersEnc = existingRow?.headers_enc ?? existingPending?.headers_enc ?? null;
  const hasHeaders =
    existingRow !== null
      ? existingRow.has_headers === 1
      : existingPending !== null
        ? existingPending.has_headers === 1
        : false;

  await armPendingOAuthPruneAlarm(sql, armPruneAlarm, expiresAtMs, now);

  storage.transactionSync(() => {
    pruneExpiredPendingOAuthRows(sql, now);
    sql.exec("DELETE FROM oauth_flows WHERE server_name = ?", target.serverName);
    sql.exec(
      "DELETE FROM pending_oauth_servers WHERE server_name = ? AND status = 'pending'",
      target.serverName,
    );
    insertPendingOAuthServerRow(sql, {
      flowId,
      flowHash,
      serverName: target.serverName,
      url,
      kind,
      connectorConfigJson,
      headersEnc,
      hasHeaders,
      discoveryJson,
      clientEnc,
      oauthAppId: appId,
      createdAtMs: now,
      expiresAtMs,
      returnTo: batchReturnTo,
    });
    sql.exec(
      `INSERT INTO oauth_flows (flow_hash, flow_id, server_name, code_verifier, cookie_nonce_hash, opened, redeemed, created_at_ms, expires_at_ms, return_to)
       VALUES (?, ?, ?, ?, NULL, 0, 0, ?, ?, ?)`,
      flowHash,
      flowId,
      target.serverName,
      codeVerifier,
      now,
      expiresAtMs,
      batchReturnTo,
    );
  });

  return { flowId, flowHash, signInUrl };
}

function readBatchRowById(sql: OAuthAppsSqlLike, batchId: string): BatchRow | null {
  const rows = sql
    .exec<BatchRow>(
      `SELECT batch_id, app_id, app_name, return_to, targets_json, current_index,
              current_flow_hash, connected_json, skipped_json, failed_json,
              last_completed_flow_hash, last_redirect_url, status, created_at_ms, expires_at_ms
       FROM oauth_app_connect_batches
       WHERE batch_id = ?`,
      batchId,
    )
    .toArray();
  return rows[0] ?? null;
}

function readBatchRowByFlowHash(sql: OAuthAppsSqlLike, flowHash: string): BatchRow | null {
  const rows = sql
    .exec<BatchRow>(
      `SELECT batch_id, app_id, app_name, return_to, targets_json, current_index,
              current_flow_hash, connected_json, skipped_json, failed_json,
              last_completed_flow_hash, last_redirect_url, status, created_at_ms, expires_at_ms
       FROM oauth_app_connect_batches
       WHERE current_flow_hash = ? OR last_completed_flow_hash = ?
       LIMIT 1`,
      flowHash,
      flowHash,
    )
    .toArray();
  return rows[0] ?? null;
}

export async function startOAuthAppConnectBatch(params: {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPruneAlarm: (atMs: number) => Promise<unknown>;
  readonly userId: string;
  readonly appId: string;
  readonly targets?: readonly string[];
  readonly returnTo?: string;
  readonly selfOrigin: string;
}): Promise<OAuthAppConnectStartResponse> {
  const { storage, env, armPruneAlarm, userId, appId, selfOrigin } = params;
  const sql = storage.sql;
  const now = Date.now();
  ensureOAuthAppsSchema(sql);
  ensureOAuthAppConnectBatchesSchema(sql);
  sql.exec("DELETE FROM oauth_app_connect_batches WHERE expires_at_ms <= ?", now);

  const appRow = readOAuthAppRow(sql, appId);
  if (!appRow) {
    throw new HttpError(404, `Unknown OAuth app "${appId}"`);
  }

  const { connections } = getOAuthAppConnections(sql, appId, now);
  const byServerName = new Map<string, OAuthAppConnectionTarget>(
    connections.map((item) => [item.serverName, item]),
  );

  let selectedTargets: OAuthAppConnectionTarget[];
  if (params.targets && params.targets.length > 0) {
    selectedTargets = [];
    for (const targetName of params.targets) {
      const found = byServerName.get(targetName);
      if (!found) {
        throw new HttpError(
          400,
          `Target "${targetName}" is not associated with OAuth app "${appRow.name}"`,
        );
      }
      selectedTargets.push(found);
    }
  } else {
    // Write presets require an explicit target, even when resuming a pending flow.
    selectedTargets = connections.filter((item) => item.access !== "write");
  }

  const skipped: string[] = [];
  const queue: BatchTargetEntry[] = [];
  for (const item of selectedTargets) {
    if (item.connected) {
      skipped.push(item.serverName);
      continue;
    }
    if (!item.connectable) {
      if (params.targets && params.targets.length > 0) {
        throw new HttpError(
          400,
          `Target "${item.serverName}" cannot be connected right now`,
        );
      }
      continue;
    }
    queue.push({
      serverName: item.serverName,
      label: item.label,
      kind: item.kind,
      templateId: item.templateId,
    });
  }

  if (queue.length === 0) {
    if (skipped.length > 0) {
      return {
        status: "already_connected",
        appId: appRow.id,
        appName: appRow.name,
        batchId: null,
        total: 0,
        targets: [],
        skipped,
        signInUrl: null,
      };
    }
    throw new HttpError(
      400,
      `No connectable connectors or MCP servers found for OAuth app "${appRow.name}"`,
    );
  }

  const safeReturnTo = sanitizeBatchReturnTo(params.returnTo);
  const batchId = generateBatchId();
  const batchReturnTo = buildBatchReturnToMarker(batchId);
  const batchExpiresAtMs =
    now + Math.min(MAX_BATCH_TTL_MS, Math.max(OAUTH_FLOW_TTL_MS, queue.length * OAUTH_FLOW_TTL_MS));

  const firstTarget = queue[0];
  if (!firstTarget) {
    throw new HttpError(500, "Failed to resolve first OAuth connect target");
  }

  const staged = await stageTargetForOAuthApp({
    storage,
    env,
    armPruneAlarm,
    userId,
    appId: appRow.id,
    target: firstTarget,
    selfOrigin,
    batchReturnTo,
  });

  sql.exec(
    `INSERT INTO oauth_app_connect_batches (
       batch_id, app_id, app_name, return_to, targets_json, current_index,
       current_flow_hash, connected_json, skipped_json, failed_json,
       last_completed_flow_hash, last_redirect_url, status, created_at_ms, expires_at_ms
     )
     VALUES (?, ?, ?, ?, ?, 0, ?, '[]', ?, '[]', NULL, NULL, 'running', ?, ?)`,
    batchId,
    appRow.id,
    appRow.name,
    safeReturnTo,
    JSON.stringify(queue),
    staged.flowHash,
    JSON.stringify(skipped),
    now,
    batchExpiresAtMs,
  );

  return {
    status: "pending_auth",
    appId: appRow.id,
    appName: appRow.name,
    batchId,
    total: queue.length,
    targets: queue.map((t) => t.serverName),
    skipped,
    signInUrl: staged.signInUrl,
  };
}

interface RefCountedBatchLock {
  readonly mutex: AsyncMutex;
  active: number;
}

interface OAuthAppBatchCoordinator {
  readonly inFlightByFlow: Map<string, Promise<OAuthAppConnectAdvanceResponse>>;
  readonly batchLocks: Map<string, RefCountedBatchLock>;
}

const batchCoordinators = new WeakMap<DurableObjectStorage, OAuthAppBatchCoordinator>();

function getBatchCoordinator(storage: DurableObjectStorage): OAuthAppBatchCoordinator {
  let coord = batchCoordinators.get(storage);
  if (!coord) {
    coord = {
      inFlightByFlow: new Map(),
      batchLocks: new Map(),
    };
    batchCoordinators.set(storage, coord);
  }
  return coord;
}

function withBatchLock<T>(
  coord: OAuthAppBatchCoordinator,
  batchId: string,
  fn: () => Promise<T>,
): Promise<T> {
  let entry = coord.batchLocks.get(batchId);
  if (!entry) {
    entry = { mutex: new AsyncMutex(), active: 0 };
    coord.batchLocks.set(batchId, entry);
  }
  entry.active += 1;
  return entry.mutex.runExclusive(fn).finally(() => {
    entry.active -= 1;
    if (entry.active <= 0 && coord.batchLocks.get(batchId) === entry) {
      coord.batchLocks.delete(batchId);
    }
  });
}

function resolveCasMissReplay(
  sql: OAuthAppsSqlLike,
  batchId: string,
  flowHash: string,
): OAuthAppConnectAdvanceResponse {
  const latest = readBatchRowById(sql, batchId);
  if (latest && latest.last_completed_flow_hash === flowHash && latest.last_redirect_url) {
    return { matched: true, redirectUrl: latest.last_redirect_url };
  }
  return { matched: false, redirectUrl: null };
}

export async function advanceOAuthAppConnectBatch(params: {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPruneAlarm: (atMs: number) => Promise<unknown>;
  readonly userId: string;
  readonly batchId?: string | null;
  readonly flowHash: string;
  readonly outcome: OAuthAppConnectOutcome;
  readonly readOnly?: boolean;
  readonly selfOrigin: string;
}): Promise<OAuthAppConnectAdvanceResponse> {
  const { storage, batchId, flowHash, readOnly } = params;
  const coord = getBatchCoordinator(storage);

  // Coalesce concurrent duplicate callbacks (and concurrent cookieless replays) for
  // the same flowHash so only one advance stages the next target and updates the batch.
  const inFlight = coord.inFlightByFlow.get(flowHash);
  if (inFlight) {
    return inFlight;
  }

  const sql = storage.sql;
  const now = Date.now();
  ensureOAuthAppsSchema(sql);
  ensureOAuthAppConnectBatchesSchema(sql);

  if (readOnly) {
    const batch = batchId
      ? readBatchRowById(sql, batchId)
      : readBatchRowByFlowHash(sql, flowHash);
    if (!batch || batch.expires_at_ms <= now) {
      return { matched: false, redirectUrl: null };
    }
    if (batch.last_completed_flow_hash === flowHash && batch.last_redirect_url) {
      return { matched: true, redirectUrl: batch.last_redirect_url };
    }
    return { matched: false, redirectUrl: null };
  }

  const initialBatch = batchId
    ? readBatchRowById(sql, batchId)
    : readBatchRowByFlowHash(sql, flowHash);
  if (!initialBatch || initialBatch.expires_at_ms <= now) {
    return { matched: false, redirectUrl: null };
  }
  if (initialBatch.last_completed_flow_hash === flowHash && initialBatch.last_redirect_url) {
    return { matched: true, redirectUrl: initialBatch.last_redirect_url };
  }
  if (initialBatch.status !== "running" || initialBatch.current_flow_hash !== flowHash) {
    return { matched: false, redirectUrl: null };
  }

  const resolvedBatchId = initialBatch.batch_id;
  const promise = withBatchLock(coord, resolvedBatchId, () =>
    advanceOAuthAppConnectBatchLocked({ ...params, resolvedBatchId }),
  ).finally(() => {
    if (coord.inFlightByFlow.get(flowHash) === promise) {
      coord.inFlightByFlow.delete(flowHash);
    }
  });
  coord.inFlightByFlow.set(flowHash, promise);
  return promise;
}

async function advanceOAuthAppConnectBatchLocked(params: {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPruneAlarm: (atMs: number) => Promise<unknown>;
  readonly userId: string;
  readonly resolvedBatchId: string;
  readonly flowHash: string;
  readonly outcome: OAuthAppConnectOutcome;
  readonly selfOrigin: string;
}): Promise<OAuthAppConnectAdvanceResponse> {
  const { storage, env, armPruneAlarm, userId, resolvedBatchId, flowHash, outcome, selfOrigin } =
    params;
  const sql = storage.sql;
  const now = Date.now();
  ensureOAuthAppsSchema(sql);
  ensureOAuthAppConnectBatchesSchema(sql);
  sql.exec("DELETE FROM oauth_app_connect_batches WHERE expires_at_ms <= ?", now);

  const batch = readBatchRowById(sql, resolvedBatchId);
  if (!batch || batch.expires_at_ms <= now) {
    return { matched: false, redirectUrl: null };
  }

  // Idempotent replay: duplicate callback delivery for an already-processed step
  // returns the exact same redirect URL without advancing twice or looping.
  if (batch.last_completed_flow_hash === flowHash && batch.last_redirect_url) {
    return { matched: true, redirectUrl: batch.last_redirect_url };
  }

  if (batch.status !== "running" || batch.current_flow_hash !== flowHash) {
    return { matched: false, redirectUrl: null };
  }

  const targets = parseBatchTargetsJson(batch.targets_json);
  const connected = parseJsonStringArray(batch.connected_json);
  const skipped = parseJsonStringArray(batch.skipped_json);
  const failed = parseBatchFailuresJson(batch.failed_json);
  const currentTarget = targets[batch.current_index];

  if (!currentTarget) {
    const finalUrl = buildBatchSummaryRedirectUrl({
      returnTo: batch.return_to,
      appId: batch.app_id,
      total: targets.length,
      connected,
      skipped,
      failed,
      remaining: [],
    });
    const updated = sql
      .exec<{ batch_id: string }>(
        `UPDATE oauth_app_connect_batches
         SET status = 'completed',
             current_flow_hash = NULL,
             last_completed_flow_hash = ?,
             last_redirect_url = ?
         WHERE batch_id = ? AND status = 'running' AND current_flow_hash = ?
         RETURNING batch_id`,
        flowHash,
        finalUrl,
        batch.batch_id,
        flowHash,
      )
      .toArray();
    if (updated.length === 0) {
      return resolveCasMissReplay(sql, batch.batch_id, flowHash);
    }
    return { matched: true, redirectUrl: finalUrl };
  }

  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);

  // Mid-batch failure or user decline: stop immediately and return partial progress + retryable remaining targets.
  if (!outcome.ok) {
    const safeError = await sanitizeErrorForSummary(sql, userId, masterKey, outcome.error);
    failed.push({ serverName: currentTarget.serverName, error: safeError });
    const remaining = targets.slice(batch.current_index + 1).map((t) => t.serverName);
    const finalUrl = buildBatchSummaryRedirectUrl({
      returnTo: batch.return_to,
      appId: batch.app_id,
      total: targets.length,
      connected,
      skipped,
      failed,
      remaining,
      error: safeError,
      ...(outcome.declined ? { declined: true } : {}),
    });
    const updated = sql
      .exec<{ batch_id: string }>(
        `UPDATE oauth_app_connect_batches
         SET status = 'stopped',
             current_flow_hash = NULL,
             failed_json = ?,
             last_completed_flow_hash = ?,
             last_redirect_url = ?
         WHERE batch_id = ? AND status = 'running' AND current_flow_hash = ?
         RETURNING batch_id`,
        JSON.stringify(failed),
        flowHash,
        finalUrl,
        batch.batch_id,
        flowHash,
      )
      .toArray();
    if (updated.length === 0) {
      return resolveCasMissReplay(sql, batch.batch_id, flowHash);
    }
    return { matched: true, redirectUrl: finalUrl };
  }

  const completedName = currentTarget.serverName;
  if (!connected.includes(completedName)) {
    connected.push(completedName);
  }

  // Advance to the next not-yet-connected target
  let liveConnectionsByName: Map<string, OAuthAppConnectionTarget> | null = null;
  let appMissingError: string | null = null;
  try {
    const live = getOAuthAppConnections(sql, batch.app_id, now);
    liveConnectionsByName = new Map(live.connections.map((c) => [c.serverName, c]));
  } catch (err) {
    appMissingError = err instanceof Error ? err.message : String(err);
  }

  // Find the next not-yet-connected target synchronously, skipping any that became connected mid-batch
  let nextIndex = -1;
  if (appMissingError) {
    nextIndex = batch.current_index + 1 < targets.length ? batch.current_index + 1 : -1;
  } else {
    for (let i = batch.current_index + 1; i < targets.length; i += 1) {
      const candidate = targets[i];
      if (!candidate) continue;
      const liveTarget = liveConnectionsByName?.get(candidate.serverName);
      if (liveTarget?.connected) {
        if (!skipped.includes(candidate.serverName)) {
          skipped.push(candidate.serverName);
        }
        continue;
      }
      nextIndex = i;
      break;
    }
  }

  const nextTarget = nextIndex >= 0 ? targets[nextIndex] : undefined;
  if (nextTarget) {
    if (appMissingError) {
      const safeError = await sanitizeErrorForSummary(sql, userId, masterKey, appMissingError);
      failed.push({ serverName: nextTarget.serverName, error: safeError });
      const remaining = targets.slice(nextIndex + 1).map((t) => t.serverName);
      const finalUrl = buildBatchSummaryRedirectUrl({
        returnTo: batch.return_to,
        appId: batch.app_id,
        total: targets.length,
        connected,
        skipped,
        failed,
        remaining,
        error: safeError,
      });
      const updated = sql
        .exec<{ batch_id: string }>(
          `UPDATE oauth_app_connect_batches
           SET status = 'stopped',
               current_index = ?,
               current_flow_hash = NULL,
               connected_json = ?,
               skipped_json = ?,
               failed_json = ?,
               last_completed_flow_hash = ?,
               last_redirect_url = ?
           WHERE batch_id = ? AND status = 'running' AND current_flow_hash = ?
           RETURNING batch_id`,
          nextIndex,
          JSON.stringify(connected),
          JSON.stringify(skipped),
          JSON.stringify(failed),
          flowHash,
          finalUrl,
          batch.batch_id,
          flowHash,
        )
        .toArray();
      if (updated.length === 0) {
        return resolveCasMissReplay(sql, batch.batch_id, flowHash);
      }
      return { matched: true, redirectUrl: finalUrl };
    }

    const batchReturnTo = buildBatchReturnToMarker(batch.batch_id);
    try {
      const staged = await stageTargetForOAuthApp({
        storage,
        env,
        armPruneAlarm,
        userId,
        appId: batch.app_id,
        target: nextTarget,
        selfOrigin,
        batchReturnTo,
      });
      const updated = sql
        .exec<{ batch_id: string }>(
          `UPDATE oauth_app_connect_batches
           SET current_index = ?,
               current_flow_hash = ?,
               connected_json = ?,
               skipped_json = ?,
               failed_json = ?,
               last_completed_flow_hash = ?,
               last_redirect_url = ?
           WHERE batch_id = ? AND status = 'running' AND current_flow_hash = ?
           RETURNING batch_id`,
          nextIndex,
          staged.flowHash,
          JSON.stringify(connected),
          JSON.stringify(skipped),
          JSON.stringify(failed),
          flowHash,
          staged.signInUrl,
          batch.batch_id,
          flowHash,
        )
        .toArray();
      if (updated.length === 0) {
        return resolveCasMissReplay(sql, batch.batch_id, flowHash);
      }
      return { matched: true, redirectUrl: staged.signInUrl };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeError = await sanitizeErrorForSummary(sql, userId, masterKey, rawMsg);
      failed.push({ serverName: nextTarget.serverName, error: safeError });
      const remaining = targets.slice(nextIndex + 1).map((t) => t.serverName);
      const finalUrl = buildBatchSummaryRedirectUrl({
        returnTo: batch.return_to,
        appId: batch.app_id,
        total: targets.length,
        connected,
        skipped,
        failed,
        remaining,
        error: safeError,
      });
      const updated = sql
        .exec<{ batch_id: string }>(
          `UPDATE oauth_app_connect_batches
           SET status = 'stopped',
               current_index = ?,
               current_flow_hash = NULL,
               connected_json = ?,
               skipped_json = ?,
               failed_json = ?,
               last_completed_flow_hash = ?,
               last_redirect_url = ?
           WHERE batch_id = ? AND status = 'running' AND current_flow_hash = ?
           RETURNING batch_id`,
          nextIndex,
          JSON.stringify(connected),
          JSON.stringify(skipped),
          JSON.stringify(failed),
          flowHash,
          finalUrl,
          batch.batch_id,
          flowHash,
        )
        .toArray();
      if (updated.length === 0) {
        return resolveCasMissReplay(sql, batch.batch_id, flowHash);
      }
      return { matched: true, redirectUrl: finalUrl };
    }
  }

  // All targets finished!
  const finalUrl = buildBatchSummaryRedirectUrl({
    returnTo: batch.return_to,
    appId: batch.app_id,
    total: targets.length,
    connected,
    skipped,
    failed,
    remaining: [],
  });
  const updated = sql
    .exec<{ batch_id: string }>(
      `UPDATE oauth_app_connect_batches
       SET status = 'completed',
           current_index = ?,
           current_flow_hash = NULL,
           connected_json = ?,
           skipped_json = ?,
           failed_json = ?,
           last_completed_flow_hash = ?,
           last_redirect_url = ?
       WHERE batch_id = ? AND status = 'running' AND current_flow_hash = ?
       RETURNING batch_id`,
      targets.length,
      JSON.stringify(connected),
      JSON.stringify(skipped),
      JSON.stringify(failed),
      flowHash,
      finalUrl,
      batch.batch_id,
      flowHash,
    )
    .toArray();
  if (updated.length === 0) {
    return resolveCasMissReplay(sql, batch.batch_id, flowHash);
  }
  return { matched: true, redirectUrl: finalUrl };
}

export async function executeAccountOAuthAppsOrConnectAction(params: {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPruneAlarm: (atMs: number) => Promise<unknown>;
  readonly userId: string;
  readonly action: OAuthAppAction;
  readonly selfOrigin: string;
}): Promise<OAuthAppActionResult> {
  const { action } = params;
  if (action.op === "start_connect") {
    return startOAuthAppConnectBatch({
      storage: params.storage,
      env: params.env,
      armPruneAlarm: params.armPruneAlarm,
      userId: params.userId,
      appId: action.id,
      ...(action.targets ? { targets: action.targets } : {}),
      ...(action.returnTo ? { returnTo: action.returnTo } : {}),
      selfOrigin: params.selfOrigin,
    });
  }
  if (action.op === "advance_connect") {
    return advanceOAuthAppConnectBatch({
      storage: params.storage,
      env: params.env,
      armPruneAlarm: params.armPruneAlarm,
      userId: params.userId,
      ...(action.batchId !== undefined ? { batchId: action.batchId } : {}),
      flowHash: action.flowHash,
      outcome: action.outcome,
      ...(action.readOnly ? { readOnly: true } : {}),
      selfOrigin: params.selfOrigin,
    });
  }
  return executeAccountOAuthAppsAction({
    storage: params.storage,
    env: params.env,
    userId: params.userId,
    action,
    selfOrigin: params.selfOrigin,
  });
}

function isSafeSameOriginRedirect(redirectUrl: string, selfOrigin: string): boolean {
  if (redirectUrl.startsWith("/") && !redirectUrl.startsWith("//") && !/[\r\n\0\\]/.test(redirectUrl)) {
    return true;
  }
  try {
    const parsed = new URL(redirectUrl);
    return parsed.origin === new URL(selfOrigin).origin;
  } catch {
    return false;
  }
}

export async function tryResolveOAuthAppBatchCallbackRedirect(params: {
  readonly stub: {
    readonly oauthApps?: (
      userId: string,
      action: OAuthAppAction,
      selfOrigin: string,
    ) => Promise<{ readonly ok: true; readonly value: OAuthAppActionResult } | { readonly ok: false }>;
  };
  readonly accountId: string;
  readonly flowHash: string;
  readonly returnTo: string | null | undefined;
  readonly selfOrigin: string;
  readonly outcome: OAuthAppConnectOutcome;
  readonly readOnly?: boolean;
}): Promise<string | null> {
  if (!params.stub.oauthApps) return null;
  const batchId = parseBatchIdFromReturnTo(params.returnTo);
  // On success, skip DO lookup entirely unless returnTo carries a batch marker.
  // On failure, check by flowHash even when returnTo wasn't propagated (e.g. token exchange failure).
  if (params.outcome.ok && !batchId) {
    return null;
  }
  const res = await params.stub.oauthApps(
    params.accountId,
    {
      op: "advance_connect",
      ...(batchId ? { batchId } : {}),
      flowHash: params.flowHash,
      outcome: params.outcome,
      ...(params.readOnly ? { readOnly: true } : {}),
    },
    params.selfOrigin,
  );
  if (!res.ok || !("matched" in res.value) || !res.value.matched || !res.value.redirectUrl) {
    return null;
  }
  if (!isSafeSameOriginRedirect(res.value.redirectUrl, params.selfOrigin)) {
    return null;
  }
  return res.value.redirectUrl;
}
