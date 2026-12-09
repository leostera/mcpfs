import {
  base64UrlDecode,
  base64UrlEncode,
  decryptJsonEnvelope,
  encryptJsonEnvelope,
} from "../secrets.js";
import {
  HttpError,
  isRecord,
  type AccountProviderId,
  type ClaudePairCompleteResult,
  type ClaudePairStartResult,
  type OpenAiPairPollResult,
  type OpenAiPairStartResult,
  type ProviderAction,
  type ProviderActionResult,
  type ProviderAuthType,
  type ProviderUpsertInput,
  type PublicProviderInfo,
} from "../types.js";
import { constantTimeEqualStrings } from "./mcp-oauth-as.js";
import { resolveMasterKeyForEnv } from "./oauth-flow.js";
import type { SqlExecLike } from "./store.js";

export interface ProviderStorageLike {
  readonly sql: SqlExecLike;
  transactionSync<T>(fn: () => T): T;
}

function buildHttpsUrl(host: string, path: string): string {
  const url = new URL(`https://${host}`);
  url.pathname = path;
  return url.toString();
}

const OPENAI_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const OPENAI_AUTH_HOST = "auth.openai.com";
const OPENAI_API_HOST = "api.openai.com";
const OPENAI_DEVICE_USER_CODE_URL = buildHttpsUrl(
  OPENAI_AUTH_HOST,
  "/api/accounts/deviceauth/usercode",
);
const OPENAI_DEVICE_TOKEN_URL = buildHttpsUrl(OPENAI_AUTH_HOST, "/api/accounts/deviceauth/token");
const OPENAI_OAUTH_TOKEN_URL = buildHttpsUrl(OPENAI_AUTH_HOST, "/oauth/token");
const OPENAI_DEVICE_VERIFICATION_URL = buildHttpsUrl(OPENAI_AUTH_HOST, "/codex/device");
const OPENAI_DEVICE_REDIRECT_URI = buildHttpsUrl(OPENAI_AUTH_HOST, "/deviceauth/callback");
const OPENAI_JWT_CLAIM_PATH = buildHttpsUrl(OPENAI_API_HOST, "/auth");

const CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_AUTH_HOST = "claude.ai";
const CLAUDE_PLATFORM_HOST = "platform.claude.com";
const CLAUDE_AUTHORIZE_URL = buildHttpsUrl(CLAUDE_AUTH_HOST, "/oauth/authorize");
const CLAUDE_OAUTH_TOKEN_URL = buildHttpsUrl(CLAUDE_PLATFORM_HOST, "/v1/oauth/token");
const CLAUDE_COPY_CODE_REDIRECT_URI = buildHttpsUrl(CLAUDE_PLATFORM_HOST, "/oauth/code/callback");
const CLAUDE_OAUTH_SCOPES =
  "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

const PAIRING_FLOW_TTL_MS = 15 * 60 * 1000;
const PROVIDER_OAUTH_REFRESH_LEAD_MS = 5 * 60 * 1000;
const PROVIDER_OAUTH_TIMEOUT_MS = 30_000;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

interface ProviderRow {
  [key: string]: SqlStorageValue;
  id: string;
  label: string;
  config_json: string;
  secret_enc: string;
  connected_at: number;
  updated_at: number;
}

interface ProviderOAuthFlowRow {
  [key: string]: SqlStorageValue;
  flow_id: string;
  provider_id: string;
  state_enc: string;
  created_at_ms: number;
  expires_at_ms: number;
}

interface StoredProviderConfig {
  readonly authType?: ProviderAuthType;
  readonly keyHint?: string;
  readonly accountHint?: string;
  readonly accountId?: string;
  readonly endpointUrl?: string;
}

type StoredProviderSecretPayload =
  | {
      readonly authType: "api_key";
      readonly apiKey: string;
    }
  | {
      readonly authType: "oauth";
      readonly accessToken: string;
      readonly refreshToken: string;
      readonly expiresAtMs: number;
      readonly accountId?: string;
    };

type StoredPendingFlowState =
  | {
      readonly kind: "openai_device";
      readonly deviceAuthId: string;
      readonly userCode: string;
      readonly intervalSeconds: number;
    }
  | {
      readonly kind: "claude_pkce";
      readonly verifier: string;
    };

export type DecryptedProviderCredential =
  | {
      readonly authType: "api_key";
      readonly secret: string;
      readonly accountId?: string;
      readonly endpointUrl?: string;
    }
  | {
      readonly authType: "oauth";
      readonly secret: string;
      readonly refreshToken: string;
      readonly expiresAtMs: number;
      readonly accountId?: string;
      readonly endpointUrl?: string;
    };

export const PROVIDER_CATALOG: ReadonlyArray<{
  readonly id: AccountProviderId;
  readonly label: string;
}> = [
  { id: "cloudflare", label: "Cloudflare" },
  { id: "claude", label: "Claude" },
  { id: "openai", label: "OpenAI / Codex" },
];

export function providerCatalogLabel(id: AccountProviderId): string {
  return PROVIDER_CATALOG.find((p) => p.id === id)?.label ?? id;
}

/**
 * Mask a provider API key/token for display, exposing at most the last 4 characters
 * and a standard non-secret key prefix when the key is sufficiently long.
 */
export function buildProviderKeyHint(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 4) return "••••";
  const tail = trimmed.slice(-4);
  if (trimmed.length >= 16) {
    if (trimmed.startsWith("sk-ant-")) return `sk-ant-…${tail}`;
    if (trimmed.startsWith("sk-proj-")) return `sk-proj-…${tail}`;
    if (trimmed.startsWith("sk-")) return `sk-…${tail}`;
  }
  return `••••${tail}`;
}

function buildOAuthAccountHint(accountId?: string): string {
  if (accountId && accountId.length >= 6) {
    return `OAuth · …${accountId.slice(-4)}`;
  }
  return "OAuth · paired";
}

function parseProviderConfigJson(raw: string): StoredProviderConfig {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const authType: ProviderAuthType | undefined =
      parsed.authType === "oauth"
        ? "oauth"
        : parsed.authType === "api_key"
          ? "api_key"
          : undefined;
    return {
      ...(authType ? { authType } : {}),
      ...(typeof parsed.keyHint === "string" && parsed.keyHint ? { keyHint: parsed.keyHint } : {}),
      ...(typeof parsed.accountHint === "string" && parsed.accountHint
        ? { accountHint: parsed.accountHint }
        : {}),
      ...(typeof parsed.accountId === "string" && parsed.accountId
        ? { accountId: parsed.accountId }
        : {}),
      ...(typeof parsed.endpointUrl === "string" && parsed.endpointUrl
        ? { endpointUrl: parsed.endpointUrl }
        : {}),
    };
  } catch {
    return {};
  }
}

function parseStoredSecretPayload(raw: unknown): StoredProviderSecretPayload | null {
  if (!isRecord(raw)) return null;
  if (raw.authType === "oauth") {
    if (
      typeof raw.accessToken === "string" &&
      raw.accessToken.length > 0 &&
      typeof raw.refreshToken === "string" &&
      raw.refreshToken.length > 0 &&
      typeof raw.expiresAtMs === "number" &&
      Number.isFinite(raw.expiresAtMs)
    ) {
      return {
        authType: "oauth",
        accessToken: raw.accessToken,
        refreshToken: raw.refreshToken,
        expiresAtMs: raw.expiresAtMs,
        ...(typeof raw.accountId === "string" && raw.accountId.length > 0
          ? { accountId: raw.accountId }
          : {}),
      };
    }
    return null;
  }
  const apiKey =
    typeof raw.apiKey === "string" && raw.apiKey.length > 0
      ? raw.apiKey
      : typeof raw.secret === "string" && raw.secret.length > 0
        ? raw.secret
        : null;
  if (!apiKey) return null;
  return { authType: "api_key", apiKey };
}

function readProviderRow(sql: SqlExecLike, id: AccountProviderId): ProviderRow | null {
  return (
    sql
      .exec<ProviderRow>(
        `SELECT id, label, config_json, secret_enc, connected_at, updated_at
         FROM providers
         WHERE id = ?`,
        id,
      )
      .toArray()[0] ?? null
  );
}

function rowToPublicProvider(
  id: AccountProviderId,
  label: string,
  row: ProviderRow | null,
): PublicProviderInfo {
  if (!row) {
    return { id, label, connected: false };
  }
  const cfg = parseProviderConfigJson(row.config_json);
  const authType: ProviderAuthType = cfg.authType ?? "api_key";
  return {
    id,
    label,
    connected: true,
    authType,
    ...(cfg.keyHint ? { keyHint: cfg.keyHint } : {}),
    ...(cfg.accountHint ? { accountHint: cfg.accountHint } : {}),
    ...(cfg.accountId ? { accountId: cfg.accountId } : {}),
    ...(cfg.endpointUrl ? { endpointUrl: cfg.endpointUrl } : {}),
    connectedAt: new Date(row.connected_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/**
 * Single encrypted write path into `providers`. Always wraps the secret payload
 * with `encryptJsonEnvelope` in this scope before inserting/updating SQLite.
 */
async function writeEncryptedProviderRow(params: {
  sql: SqlExecLike;
  masterKey: string;
  userId: string;
  id: AccountProviderId;
  payload: StoredProviderSecretPayload;
  config: StoredProviderConfig;
  connectedAtMs?: number;
  nowMs?: number;
}): Promise<PublicProviderInfo> {
  const { sql, masterKey, userId, id, payload, config } = params;
  const label = providerCatalogLabel(id);
  const nowMs = params.nowMs ?? Date.now();
  const existing = readProviderRow(sql, id);
  const connectedAt = params.connectedAtMs ?? existing?.connected_at ?? nowMs;

  const secretEnc = await encryptJsonEnvelope({
    payload,
    purpose: "account-provider-secret",
    accountId: userId,
    serverName: `provider:${id}`,
    masterKeyMaterial: masterKey,
  });

  sql.exec(
    `INSERT INTO providers (id, label, config_json, secret_enc, connected_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       label = excluded.label,
       config_json = excluded.config_json,
       secret_enc = excluded.secret_enc,
       updated_at = excluded.updated_at`,
    id,
    label,
    JSON.stringify(config),
    secretEnc,
    connectedAt,
    nowMs,
  );

  const saved = readProviderRow(sql, id);
  return rowToPublicProvider(id, label, saved);
}

export function listAccountProviders(sql: SqlExecLike): PublicProviderInfo[] {
  let rows: ProviderRow[] = [];
  try {
    rows = sql
      .exec<ProviderRow>(
        `SELECT id, label, config_json, secret_enc, connected_at, updated_at
         FROM providers`,
      )
      .toArray();
  } catch {
    rows = [];
  }
  const byId = new Map<string, ProviderRow>();
  for (const row of rows) {
    byId.set(row.id, row);
  }
  return PROVIDER_CATALOG.map((entry) =>
    rowToPublicProvider(entry.id, entry.label, byId.get(entry.id) ?? null),
  );
}

export function readConnectedProviderIds(sql: SqlExecLike): ReadonlySet<AccountProviderId> {
  const connected = new Set<AccountProviderId>();
  try {
    const rows = sql
      .exec<{ [key: string]: SqlStorageValue; id: string }>("SELECT id FROM providers")
      .toArray();
    for (const row of rows) {
      if (row.id === "cloudflare" || row.id === "claude" || row.id === "openai") {
        connected.add(row.id);
      }
    }
  } catch {
    // Table not initialized in minimal unit-test stubs.
  }
  return connected;
}

async function upsertAccountProvider(params: {
  storage: ProviderStorageLike;
  env: unknown;
  userId: string;
  id: AccountProviderId;
  input: ProviderUpsertInput;
  selfOrigin: string;
}): Promise<{ provider: PublicProviderInfo }> {
  const { storage, env, userId, id, input, selfOrigin } = params;
  const label = providerCatalogLabel(id);
  const existing = readProviderRow(storage.sql, id);
  const prevCfg = existing ? parseProviderConfigJson(existing.config_json) : {};

  const nextEndpoint =
    input.endpointUrl !== undefined ? (input.endpointUrl ?? undefined) : prevCfg.endpointUrl;
  const nextAccountId =
    input.accountId !== undefined ? (input.accountId ?? undefined) : prevCfg.accountId;

  if (id === "cloudflare" && !nextEndpoint) {
    throw new HttpError(400, "Cloudflare requires an endpoint URL.");
  }

  if (input.apiKey !== undefined) {
    const masterKey = resolveMasterKeyForEnv(env, selfOrigin);
    const nextConfig: StoredProviderConfig = {
      authType: "api_key",
      keyHint: buildProviderKeyHint(input.apiKey),
      ...(nextAccountId ? { accountId: nextAccountId } : {}),
      ...(nextEndpoint ? { endpointUrl: nextEndpoint } : {}),
    };
    const provider = await writeEncryptedProviderRow({
      sql: storage.sql,
      masterKey,
      userId,
      id,
      payload: { authType: "api_key", apiKey: input.apiKey },
      config: nextConfig,
    });
    return { provider };
  }

  if (existing) {
    const nextConfig: StoredProviderConfig = {
      authType: prevCfg.authType ?? "api_key",
      ...(prevCfg.keyHint ? { keyHint: prevCfg.keyHint } : {}),
      ...(prevCfg.accountHint ? { accountHint: prevCfg.accountHint } : {}),
      ...(nextAccountId ? { accountId: nextAccountId } : {}),
      ...(nextEndpoint ? { endpointUrl: nextEndpoint } : {}),
    };
    storage.sql.exec(
      `UPDATE providers
       SET label = ?, config_json = ?, updated_at = ?
       WHERE id = ?`,
      label,
      JSON.stringify(nextConfig),
      Date.now(),
      id,
    );
    const saved = readProviderRow(storage.sql, id);
    return { provider: rowToPublicProvider(id, label, saved) };
  }

  throw new HttpError(400, "API key or token is required.");
}

function deleteAccountProvider(
  sql: SqlExecLike,
  id: AccountProviderId,
): { deleted: true; id: AccountProviderId } {
  sql.exec("DELETE FROM providers WHERE id = ?", id);
  try {
    sql.exec("DELETE FROM provider_oauth_flows WHERE provider_id = ?", id);
  } catch {
    // Minimal test stubs may not initialize provider_oauth_flows.
  }
  return { deleted: true, id };
}

async function fetchOAuthWithTimeout(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_OAUTH_TIMEOUT_MS);
  try {
    return await fetchImpl(url, {
      ...init,
      redirect: "manual",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function generatePkcePair(): Promise<{ readonly verifier: string; readonly challenge: string }> {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const verifier = base64UrlEncode(verifierBytes);
  const encoded = utf8Encoder.encode(verifier);
  const copy = new Uint8Array(encoded.byteLength);
  copy.set(encoded);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  const challenge = base64UrlEncode(new Uint8Array(digest));
  return { verifier, challenge };
}

export function extractOpenAiAccountIdFromJwt(accessToken: string): string | undefined {
  try {
    const parts = accessToken.split(".");
    if (parts.length !== 3 || !parts[1]) return undefined;
    const payloadBytes = base64UrlDecode(parts[1]);
    const parsed: unknown = JSON.parse(utf8Decoder.decode(payloadBytes));
    if (!isRecord(parsed)) return undefined;
    const authClaim = parsed[OPENAI_JWT_CLAIM_PATH];
    if (!isRecord(authClaim)) return undefined;
    const accountId = authClaim.chatgpt_account_id;
    return typeof accountId === "string" && accountId.trim().length > 0
      ? accountId.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseAuthorizationCodeInput(rawInput: string): {
  readonly code?: string;
  readonly state?: string;
} {
  const value = rawInput.trim();
  if (!value) return {};
  try {
    const url = new URL(value);
    const code = url.searchParams.get("code")?.trim() || undefined;
    const state = url.searchParams.get("state")?.trim() || undefined;
    return { ...(code ? { code } : {}), ...(state ? { state } : {}) };
  } catch {
    // Not a URL; try code#state or query string or raw code.
  }
  if (value.includes("#")) {
    const [rawCode, rawState] = value.split("#", 2);
    const code = rawCode?.trim() || undefined;
    const state = rawState?.trim() || undefined;
    return { ...(code ? { code } : {}), ...(state ? { state } : {}) };
  }
  if (value.includes("code=")) {
    const params = new URLSearchParams(value);
    const code = params.get("code")?.trim() || undefined;
    const state = params.get("state")?.trim() || undefined;
    return { ...(code ? { code } : {}), ...(state ? { state } : {}) };
  }
  return { code: value };
}

function pruneExpiredPendingFlows(sql: SqlExecLike, nowMs: number): void {
  sql.exec("DELETE FROM provider_oauth_flows WHERE expires_at_ms <= ?", nowMs);
}

function readPendingFlowRow(
  sql: SqlExecLike,
  flowId: string,
  providerId: "openai" | "claude",
): ProviderOAuthFlowRow | null {
  return (
    sql
      .exec<ProviderOAuthFlowRow>(
        `SELECT flow_id, provider_id, state_enc, created_at_ms, expires_at_ms
         FROM provider_oauth_flows
         WHERE flow_id = ? AND provider_id = ?`,
        flowId,
        providerId,
      )
      .toArray()[0] ?? null
  );
}

function deletePendingFlowRow(sql: SqlExecLike, flowId: string): void {
  sql.exec("DELETE FROM provider_oauth_flows WHERE flow_id = ?", flowId);
}

async function savePendingFlowRow(params: {
  sql: SqlExecLike;
  masterKey: string;
  userId: string;
  flowId: string;
  providerId: "openai" | "claude";
  state: StoredPendingFlowState;
  nowMs: number;
  expiresAtMs: number;
}): Promise<void> {
  const stateEnc = await encryptJsonEnvelope({
    payload: params.state,
    purpose: "provider-oauth-flow",
    accountId: params.userId,
    serverName: `provider-flow:${params.flowId}`,
    masterKeyMaterial: params.masterKey,
  });
  params.sql.exec(
    `INSERT INTO provider_oauth_flows (flow_id, provider_id, state_enc, created_at_ms, expires_at_ms)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(flow_id) DO UPDATE SET
       state_enc = excluded.state_enc,
       expires_at_ms = excluded.expires_at_ms`,
    params.flowId,
    params.providerId,
    stateEnc,
    params.nowMs,
    params.expiresAtMs,
  );
}

async function decryptPendingFlowState(params: {
  row: ProviderOAuthFlowRow;
  userId: string;
  masterKey: string;
}): Promise<StoredPendingFlowState> {
  const raw = await decryptJsonEnvelope({
    envelopeJson: params.row.state_enc,
    purpose: "provider-oauth-flow",
    accountId: params.userId,
    serverName: `provider-flow:${params.row.flow_id}`,
    masterKeyMaterial: params.masterKey,
  });
  if (!isRecord(raw)) {
    throw new HttpError(500, "Stored pairing flow state is corrupted");
  }
  if (
    raw.kind === "openai_device" &&
    typeof raw.deviceAuthId === "string" &&
    typeof raw.userCode === "string" &&
    typeof raw.intervalSeconds === "number" &&
    Number.isFinite(raw.intervalSeconds)
  ) {
    return {
      kind: "openai_device",
      deviceAuthId: raw.deviceAuthId,
      userCode: raw.userCode,
      intervalSeconds: raw.intervalSeconds,
    };
  }
  if (raw.kind === "claude_pkce" && typeof raw.verifier === "string" && raw.verifier.length > 0) {
    return { kind: "claude_pkce", verifier: raw.verifier };
  }
  throw new HttpError(500, "Stored pairing flow state is invalid");
}

function parseTokenExchangeJson(
  rawJson: unknown,
  providerLabel: string,
  operation: "exchange" | "refresh",
  fallbackRefreshToken?: string,
): {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAtMs: number;
} {
  if (!isRecord(rawJson)) {
    throw new HttpError(502, `${providerLabel} token ${operation} returned invalid JSON`);
  }
  const accessToken = typeof rawJson.access_token === "string" ? rawJson.access_token.trim() : "";
  const refreshToken =
    typeof rawJson.refresh_token === "string" && rawJson.refresh_token.trim().length > 0
      ? rawJson.refresh_token.trim()
      : (fallbackRefreshToken ?? "");
  const expiresIn = typeof rawJson.expires_in === "number" ? rawJson.expires_in : Number.NaN;
  if (!accessToken || !refreshToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new HttpError(502, `${providerLabel} token ${operation} response missing required fields`);
  }
  return {
    accessToken,
    refreshToken,
    expiresAtMs: Date.now() + Math.floor(expiresIn * 1000),
  };
}

async function startOpenAiDevicePairing(params: {
  storage: ProviderStorageLike;
  env: unknown;
  userId: string;
  selfOrigin: string;
  fetchImpl: typeof fetch;
}): Promise<OpenAiPairStartResult> {
  const { storage, env, userId, selfOrigin, fetchImpl } = params;
  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);
  const nowMs = Date.now();
  pruneExpiredPendingFlows(storage.sql, nowMs);

  let res: Response;
  try {
    res = await fetchOAuthWithTimeout(
      OPENAI_DEVICE_USER_CODE_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ client_id: OPENAI_OAUTH_CLIENT_ID }),
      },
      fetchImpl,
    );
  } catch {
    throw new HttpError(502, "Failed to reach OpenAI device authorization endpoint");
  }

  if (!res.ok) {
    if (res.status === 404) {
      throw new HttpError(502, "OpenAI device-code sign-in is currently unavailable");
    }
    throw new HttpError(502, `OpenAI device-code start failed (HTTP ${res.status})`);
  }

  const parsed: unknown = await res.json().catch(() => null);
  if (!isRecord(parsed)) {
    throw new HttpError(502, "Invalid OpenAI device-code response");
  }
  const deviceAuthId =
    typeof parsed.device_auth_id === "string" ? parsed.device_auth_id.trim() : "";
  const userCode = typeof parsed.user_code === "string" ? parsed.user_code.trim() : "";
  const rawInterval =
    typeof parsed.interval === "string" ? Number(parsed.interval.trim()) : parsed.interval;
  if (
    !deviceAuthId ||
    !userCode ||
    typeof rawInterval !== "number" ||
    !Number.isFinite(rawInterval) ||
    rawInterval < 0
  ) {
    throw new HttpError(502, "OpenAI device-code response missing required fields");
  }
  const intervalSeconds = Math.max(1, Math.floor(rawInterval || 5));
  const flowId = crypto.randomUUID();
  const expiresAtMs = nowMs + PAIRING_FLOW_TTL_MS;

  await savePendingFlowRow({
    sql: storage.sql,
    masterKey,
    userId,
    flowId,
    providerId: "openai",
    state: {
      kind: "openai_device",
      deviceAuthId,
      userCode,
      intervalSeconds,
    },
    nowMs,
    expiresAtMs,
  });

  return {
    flowId,
    userCode,
    verificationUrl: OPENAI_DEVICE_VERIFICATION_URL,
    intervalSeconds,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

async function pollOpenAiDevicePairing(params: {
  storage: ProviderStorageLike;
  env: unknown;
  userId: string;
  flowId: string;
  selfOrigin: string;
  fetchImpl: typeof fetch;
}): Promise<OpenAiPairPollResult> {
  const { storage, env, userId, flowId, selfOrigin, fetchImpl } = params;
  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);
  const nowMs = Date.now();
  const row = readPendingFlowRow(storage.sql, flowId, "openai");
  if (!row) {
    throw new HttpError(404, "Pairing session not found. Start a new pairing code.");
  }
  if (row.expires_at_ms <= nowMs) {
    deletePendingFlowRow(storage.sql, flowId);
    throw new HttpError(410, "Pairing code expired. Start a new pairing code.");
  }

  const state = await decryptPendingFlowState({ row, userId, masterKey });
  if (state.kind !== "openai_device") {
    throw new HttpError(400, "Pairing flow does not match OpenAI device sign-in");
  }

  let pollRes: Response;
  try {
    pollRes = await fetchOAuthWithTimeout(
      OPENAI_DEVICE_TOKEN_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          device_auth_id: state.deviceAuthId,
          user_code: state.userCode,
        }),
      },
      fetchImpl,
    );
  } catch {
    throw new HttpError(502, "Failed to poll OpenAI device authorization status");
  }

  if (pollRes.status === 403 || pollRes.status === 404) {
    return { status: "pending" };
  }

  if (!pollRes.ok) {
    const bodyText = await pollRes.text().catch(() => "");
    let errorCode: string | undefined;
    try {
      const errJson: unknown = JSON.parse(bodyText);
      if (isRecord(errJson)) {
        const errField = errJson.error;
        if (typeof errField === "string") {
          errorCode = errField;
        } else if (isRecord(errField) && typeof errField.code === "string") {
          errorCode = errField.code;
        }
      }
    } catch {
      // Non-JSON error body.
    }
    if (errorCode === "deviceauth_authorization_pending" || errorCode === "authorization_pending") {
      return { status: "pending" };
    }
    if (errorCode === "slow_down") {
      const nextInterval = Math.min(30, Math.max(5, state.intervalSeconds + 5));
      await savePendingFlowRow({
        sql: storage.sql,
        masterKey,
        userId,
        flowId,
        providerId: "openai",
        state: { ...state, intervalSeconds: nextInterval },
        nowMs,
        expiresAtMs: row.expires_at_ms,
      });
      return { status: "slow_down", intervalSeconds: nextInterval };
    }
    deletePendingFlowRow(storage.sql, flowId);
    throw new HttpError(502, `OpenAI device authorization failed (HTTP ${pollRes.status})`);
  }

  const pollJson: unknown = await pollRes.json().catch(() => null);
  const authCode =
    isRecord(pollJson) && typeof pollJson.authorization_code === "string"
      ? pollJson.authorization_code.trim()
      : "";
  const codeVerifier =
    isRecord(pollJson) && typeof pollJson.code_verifier === "string"
      ? pollJson.code_verifier.trim()
      : "";
  if (!authCode || !codeVerifier) {
    deletePendingFlowRow(storage.sql, flowId);
    throw new HttpError(502, "Invalid OpenAI device authorization completion response");
  }

  let tokenRes: Response;
  try {
    tokenRes = await fetchOAuthWithTimeout(
      OPENAI_OAUTH_TOKEN_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: OPENAI_OAUTH_CLIENT_ID,
          code: authCode,
          code_verifier: codeVerifier,
          redirect_uri: OPENAI_DEVICE_REDIRECT_URI,
        }).toString(),
      },
      fetchImpl,
    );
  } catch {
    throw new HttpError(502, "Failed to exchange OpenAI authorization code for tokens");
  }

  if (!tokenRes.ok) {
    deletePendingFlowRow(storage.sql, flowId);
    throw new HttpError(502, `OpenAI token exchange failed (HTTP ${tokenRes.status})`);
  }

  const tokenJson: unknown = await tokenRes.json().catch(() => null);
  const tokens = parseTokenExchangeJson(tokenJson, "OpenAI", "exchange");
  const accountId = extractOpenAiAccountIdFromJwt(tokens.accessToken);
  const accountHint = buildOAuthAccountHint(accountId);

  const existing = readProviderRow(storage.sql, "openai");
  const prevCfg = existing ? parseProviderConfigJson(existing.config_json) : {};

  const provider = await writeEncryptedProviderRow({
    sql: storage.sql,
    masterKey,
    userId,
    id: "openai",
    payload: {
      authType: "oauth",
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAtMs: tokens.expiresAtMs,
      ...(accountId ? { accountId } : {}),
    },
    config: {
      authType: "oauth",
      keyHint: accountHint,
      accountHint,
      ...(prevCfg.endpointUrl ? { endpointUrl: prevCfg.endpointUrl } : {}),
    },
  });

  deletePendingFlowRow(storage.sql, flowId);
  return { status: "connected", provider };
}

async function startClaudePkcePairing(params: {
  storage: ProviderStorageLike;
  env: unknown;
  userId: string;
  selfOrigin: string;
}): Promise<ClaudePairStartResult> {
  const { storage, env, userId, selfOrigin } = params;
  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);
  const nowMs = Date.now();
  pruneExpiredPendingFlows(storage.sql, nowMs);

  const { verifier, challenge } = await generatePkcePair();
  const flowId = crypto.randomUUID();
  const expiresAtMs = nowMs + PAIRING_FLOW_TTL_MS;

  await savePendingFlowRow({
    sql: storage.sql,
    masterKey,
    userId,
    flowId,
    providerId: "claude",
    state: { kind: "claude_pkce", verifier },
    nowMs,
    expiresAtMs,
  });

  const authParams = new URLSearchParams({
    code: "true",
    client_id: CLAUDE_OAUTH_CLIENT_ID,
    response_type: "code",
    redirect_uri: CLAUDE_COPY_CODE_REDIRECT_URI,
    scope: CLAUDE_OAUTH_SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: verifier,
  });

  return {
    flowId,
    authorizeUrl: `${CLAUDE_AUTHORIZE_URL}?${authParams.toString()}`,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

async function completeClaudePkcePairing(params: {
  storage: ProviderStorageLike;
  env: unknown;
  userId: string;
  flowId: string;
  code: string;
  selfOrigin: string;
  fetchImpl: typeof fetch;
}): Promise<ClaudePairCompleteResult> {
  const { storage, env, userId, flowId, code, selfOrigin, fetchImpl } = params;
  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);
  const nowMs = Date.now();
  const row = readPendingFlowRow(storage.sql, flowId, "claude");
  if (!row) {
    throw new HttpError(404, "Pairing session not found. Start a new Claude sign-in.");
  }
  if (row.expires_at_ms <= nowMs) {
    deletePendingFlowRow(storage.sql, flowId);
    throw new HttpError(410, "Pairing session expired. Start a new Claude sign-in.");
  }

  const state = await decryptPendingFlowState({ row, userId, masterKey });
  if (state.kind !== "claude_pkce") {
    throw new HttpError(400, "Pairing flow does not match Claude sign-in");
  }

  const parsed = parseAuthorizationCodeInput(code);
  if (parsed.state !== undefined && !constantTimeEqualStrings(parsed.state, state.verifier)) {
    throw new HttpError(
      400,
      "OAuth state mismatch. Paste the code from this sign-in session or start again.",
      undefined,
      "oauth_state_mismatch",
    );
  }
  if (!parsed.code) {
    throw new HttpError(400, "Missing authorization code.");
  }

  let tokenRes: Response;
  try {
    tokenRes = await fetchOAuthWithTimeout(
      CLAUDE_OAUTH_TOKEN_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: CLAUDE_OAUTH_CLIENT_ID,
          code: parsed.code,
          state: parsed.state ?? state.verifier,
          redirect_uri: CLAUDE_COPY_CODE_REDIRECT_URI,
          code_verifier: state.verifier,
        }),
      },
      fetchImpl,
    );
  } catch {
    throw new HttpError(502, "Failed to exchange Claude authorization code for tokens");
  }

  if (!tokenRes.ok) {
    throw new HttpError(502, `Claude token exchange failed (HTTP ${tokenRes.status})`);
  }

  const tokenJson: unknown = await tokenRes.json().catch(() => null);
  const tokens = parseTokenExchangeJson(tokenJson, "Claude", "exchange");
  const existing = readProviderRow(storage.sql, "claude");
  const prevCfg = existing ? parseProviderConfigJson(existing.config_json) : {};

  const provider = await writeEncryptedProviderRow({
    sql: storage.sql,
    masterKey,
    userId,
    id: "claude",
    payload: {
      authType: "oauth",
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAtMs: tokens.expiresAtMs,
    },
    config: {
      authType: "oauth",
      keyHint: "OAuth · paired",
      accountHint: "OAuth · paired",
      ...(prevCfg.endpointUrl ? { endpointUrl: prevCfg.endpointUrl } : {}),
    },
  });

  deletePendingFlowRow(storage.sql, flowId);
  return { status: "connected", provider };
}

async function refreshProviderOAuthTokens(params: {
  id: "claude" | "openai";
  refreshToken: string;
  priorAccountId?: string;
  fetchImpl: typeof fetch;
}): Promise<{
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAtMs: number;
  readonly accountId?: string;
}> {
  const { id, refreshToken, priorAccountId, fetchImpl } = params;
  if (id === "claude") {
    let res: Response;
    try {
      res = await fetchOAuthWithTimeout(
        CLAUDE_OAUTH_TOKEN_URL,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            grant_type: "refresh_token",
            client_id: CLAUDE_OAUTH_CLIENT_ID,
            refresh_token: refreshToken,
          }),
        },
        fetchImpl,
      );
    } catch {
      throw new HttpError(502, "Failed to refresh Claude OAuth token");
    }
    if (!res.ok) {
      throw new HttpError(
        401,
        "Claude OAuth session expired. Reconnect Claude in Settings.",
        undefined,
        "provider_oauth_expired",
        { provider: "claude", connectUrl: "/settings#providers" },
      );
    }
    const json: unknown = await res.json().catch(() => null);
    return parseTokenExchangeJson(json, "Claude", "refresh", refreshToken);
  }

  let res: Response;
  try {
    res = await fetchOAuthWithTimeout(
      OPENAI_OAUTH_TOKEN_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: OPENAI_OAUTH_CLIENT_ID,
        }).toString(),
      },
      fetchImpl,
    );
  } catch {
    throw new HttpError(502, "Failed to refresh OpenAI OAuth token");
  }
  if (!res.ok) {
    throw new HttpError(
      401,
      "OpenAI OAuth session expired. Reconnect OpenAI in Settings.",
      undefined,
      "provider_oauth_expired",
      { provider: "openai", connectUrl: "/settings#providers" },
    );
  }
  const json: unknown = await res.json().catch(() => null);
  const refreshed = parseTokenExchangeJson(json, "OpenAI", "refresh", refreshToken);
  const accountId = extractOpenAiAccountIdFromJwt(refreshed.accessToken) ?? priorAccountId;
  return {
    ...refreshed,
    ...(accountId ? { accountId } : {}),
  };
}

export async function resolveDecryptedProviderCredential(params: {
  sql: SqlExecLike;
  env: unknown;
  userId: string;
  selfOrigin: string;
  id: AccountProviderId;
  fetchImpl?: typeof fetch;
  forceRefresh?: boolean;
  nowMs?: number;
}): Promise<DecryptedProviderCredential | null> {
  let row: ProviderRow | null = null;
  try {
    row = readProviderRow(params.sql, params.id);
  } catch {
    return null;
  }
  if (!row) return null;
  const masterKey = resolveMasterKeyForEnv(params.env, params.selfOrigin);
  const raw = await decryptJsonEnvelope({
    envelopeJson: row.secret_enc,
    purpose: "account-provider-secret",
    accountId: params.userId,
    serverName: `provider:${params.id}`,
    masterKeyMaterial: masterKey,
  });
  const payload = parseStoredSecretPayload(raw);
  if (!payload) return null;
  const cfg = parseProviderConfigJson(row.config_json);

  if (payload.authType === "api_key") {
    return {
      authType: "api_key",
      secret: payload.apiKey,
      ...(cfg.accountId ? { accountId: cfg.accountId } : {}),
      ...(cfg.endpointUrl ? { endpointUrl: cfg.endpointUrl } : {}),
    };
  }

  const nowMs = params.nowMs ?? Date.now();
  const needsRefresh =
    (params.id === "claude" || params.id === "openai") &&
    (params.forceRefresh === true || nowMs + PROVIDER_OAUTH_REFRESH_LEAD_MS >= payload.expiresAtMs);

  if (needsRefresh && (params.id === "claude" || params.id === "openai")) {
    const refreshed = await refreshProviderOAuthTokens({
      id: params.id,
      refreshToken: payload.refreshToken,
      ...(payload.accountId ? { priorAccountId: payload.accountId } : {}),
      fetchImpl: params.fetchImpl ?? fetch,
    });
    const accountHint =
      params.id === "openai" ? buildOAuthAccountHint(refreshed.accountId) : "OAuth · paired";
    await writeEncryptedProviderRow({
      sql: params.sql,
      masterKey,
      userId: params.userId,
      id: params.id,
      payload: {
        authType: "oauth",
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        expiresAtMs: refreshed.expiresAtMs,
        ...(refreshed.accountId ? { accountId: refreshed.accountId } : {}),
      },
      config: {
        authType: "oauth",
        keyHint: accountHint,
        accountHint,
        ...(cfg.endpointUrl ? { endpointUrl: cfg.endpointUrl } : {}),
      },
      connectedAtMs: row.connected_at,
      nowMs,
    });
    return {
      authType: "oauth",
      secret: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      expiresAtMs: refreshed.expiresAtMs,
      ...(refreshed.accountId ? { accountId: refreshed.accountId } : {}),
      ...(cfg.endpointUrl ? { endpointUrl: cfg.endpointUrl } : {}),
    };
  }

  return {
    authType: "oauth",
    secret: payload.accessToken,
    refreshToken: payload.refreshToken,
    expiresAtMs: payload.expiresAtMs,
    ...(payload.accountId ? { accountId: payload.accountId } : {}),
    ...(cfg.endpointUrl ? { endpointUrl: cfg.endpointUrl } : {}),
  };
}

export async function executeAccountProviderAction(params: {
  storage: ProviderStorageLike;
  env: unknown;
  userId: string;
  action: ProviderAction;
  selfOrigin: string;
  fetchImpl?: typeof fetch;
}): Promise<ProviderActionResult> {
  const { storage, env, userId, action, selfOrigin } = params;
  const fetchImpl = params.fetchImpl ?? fetch;
  switch (action.op) {
    case "list":
      return { providers: listAccountProviders(storage.sql) };
    case "upsert":
      return upsertAccountProvider({
        storage,
        env,
        userId,
        id: action.id,
        input: action.input,
        selfOrigin,
      });
    case "delete":
      return deleteAccountProvider(storage.sql, action.id);
    case "pair_start":
      if (action.id === "openai") {
        return startOpenAiDevicePairing({ storage, env, userId, selfOrigin, fetchImpl });
      }
      return startClaudePkcePairing({ storage, env, userId, selfOrigin });
    case "pair_poll":
      return pollOpenAiDevicePairing({
        storage,
        env,
        userId,
        flowId: action.flowId,
        selfOrigin,
        fetchImpl,
      });
    case "pair_complete":
      return completeClaudePkcePairing({
        storage,
        env,
        userId,
        flowId: action.flowId,
        code: action.code,
        selfOrigin,
        fetchImpl,
      });
  }
}
