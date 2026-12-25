import { parseStoredScopeList } from "../auth.js";
import {
  cleanupQueuedEventPayloads,
  readQueuedEventPayload,
  retainQueuedEventPayloads,
  type StoredDeliveryEvent,
} from "./event-delivery-payloads.js";
import { isPrivateOrBlockedHostname } from "../projection/git-import.js";
import { decryptJsonEnvelope, encryptJsonEnvelope } from "../secrets.js";
import { HttpError, isRecord } from "../types.js";
import {
  canDeliverEventToAttachment,
  parseEventTopicsArray,
  parseEventTopicsParam,
  type AccountEvent,
  type AccountEventTopic,
  type WsEventAttachment,
} from "./mcp/ws-events-hub.js";
import { resolveMasterKeyForEnv } from "./oauth-flow.js";
import type { SqlExecLike } from "./store.js";
import { computeHmacSha256Hex } from "./upstream-webhooks.js";

export const INTERNAL_EVENT_SUBS_PREFIX = "/internal/event-subscriptions";
export const INTERNAL_EVENTS_HISTORY_PATH = "/internal/events-history";
export const EVENT_SUB_USER_ID_HEADER = "X-Mcpfs-EventSub-User-Id";
export const EVENT_SUB_ORIGIN_HEADER = "X-Mcpfs-EventSub-Origin";
export const EVENT_SUB_ALLOWED_SERVERS_HEADER = "X-Mcpfs-EventSub-Allowed-Servers";
export const EVENT_SUB_ALLOWED_SKILLS_HEADER = "X-Mcpfs-EventSub-Allowed-Skills";
export const EVENT_SUB_ALLOWED_WORKSPACES_HEADER = "X-Mcpfs-EventSub-Allowed-Workspaces";

export const DEFAULT_EVENT_SUBSCRIPTION_TOPICS: readonly AccountEventTopic[] = [
  "upstream",
  "resources",
  "servers",
  "elicitations",
];
export const MAX_EVENT_SUBSCRIPTIONS_PER_ACCOUNT = 32;
export const EVENT_DELIVERY_BACKOFF_MS: readonly number[] = [
  5_000,
  30_000,
  120_000,
  600_000,
  1_800_000,
];
export const MAX_EVENT_DELIVERY_ATTEMPTS = 5;
export const MAX_RETRY_AFTER_MS = 3_600_000;
export const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_ACCOUNT_EVENTS_ROWS = 1_000;
export const EVENT_DELIVERY_TIMEOUT_MS = 5_000;
export const DEFAULT_EVENTS_HISTORY_LIMIT = 50;
export const MAX_EVENTS_HISTORY_LIMIT = 200;

const EVENT_SUB_SECRET_PURPOSE = "event-subscription-secret-v1";
const MIN_EVENT_SUB_SECRET_LEN = 32;
const MAX_CALLBACK_URL_LEN = 2048;
const MAX_FILTER_ENTRIES = 100;
const MAX_LABEL_LEN = 200;
const MAX_EXTERNAL_ID_LEN = 128;
const MAX_LAST_ERROR_LEN = 500;
const DEFAULT_MAX_SIGNATURE_SKEW_SEC = 300;
const DEFAULT_DELIVERY_BATCH_SIZE = 25;

export interface EventSubscriptionFilters {
  readonly servers?: readonly string[];
  readonly eventTypes?: readonly string[];
  readonly uriPrefixes?: readonly string[];
}

export interface OutboundEventEnvelopeV1 {
  readonly version: 1;
  readonly id: string;
  readonly seq: number;
  readonly accountId: string;
  readonly subscriptionId: string;
  readonly occurredAt: string;
  readonly topic: AccountEventTopic;
  readonly type: AccountEvent["type"];
  readonly server?: string;
  readonly eventType?: string;
  readonly resourceUri?: string;
  readonly event: AccountEvent;
}

export type EventHistoryEntryV1 = Omit<OutboundEventEnvelopeV1, "subscriptionId">;

export interface PublicEventSubscription {
  readonly id: string;
  readonly externalId?: string;
  readonly label: string;
  readonly callbackUrl: string;
  readonly topics: readonly AccountEventTopic[];
  readonly filters: EventSubscriptionFilters;
  readonly active: boolean;
  readonly lastDeliveredSeq: number;
  readonly lastError?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreatedEventSubscription extends PublicEventSubscription {
  readonly secret?: string;
}

export interface EventTokenScopes {
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
}

export interface RecordAndFanoutEventParams {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly accountId: string;
  readonly origin: string;
  readonly event: AccountEvent;
  readonly nowMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly scheduleNextAlarm?: (nextAtMs: number | null) => void | Promise<void>;
}

export interface RecordAndFanoutEventResult {
  readonly seq: number;
  readonly id: string;
  readonly queuedDeliveries: number;
}

export interface ProcessDueEventDeliveriesParams {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly accountId: string;
  readonly origin: string;
  readonly nowMs?: number;
  readonly maxBatch?: number;
  readonly fetchImpl?: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
  readonly scheduleNextAlarm?: (nextAtMs: number | null) => void | Promise<void>;
}

export interface EventDeliveryRunSummary {
  readonly attempted: number;
  readonly delivered: number;
  readonly retried: number;
  readonly deadLettered: number;
  readonly deletedSubscriptions: number;
}

type AccountEventRow = {
  [key: string]: SqlStorageValue;
  readonly seq: number;
  readonly id: string;
  readonly topic: string;
  readonly event_type: string;
  readonly server_name: string | null;
  readonly resource_uri: string | null;
  readonly occurred_at: string;
  readonly occurred_at_ms: number;
  readonly event_json: string;
};

type EventSubscriptionRow = {
  [key: string]: SqlStorageValue;
  readonly id: string;
  readonly external_id: string | null;
  readonly label: string;
  readonly callback_url: string;
  readonly secret_enc: string;
  readonly topics_json: string;
  readonly filters_json: string;
  readonly allowed_servers_json: string | null;
  readonly allowed_skills_json: string | null;
  readonly allowed_workspaces_json: string | null;
  readonly active: number;
  readonly last_delivered_seq: number;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
};

type EventDeliveryRow = {
  [key: string]: SqlStorageValue;
  readonly id: string;
  readonly subscription_id: string;
  readonly event_seq: number;
  readonly event_id: string;
  readonly status: string;
  readonly attempts: number;
  readonly next_attempt_at_ms: number;
  readonly last_status: number | null;
  readonly last_error: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
};

type CountRow = {
  [key: string]: SqlStorageValue;
  readonly count: number;
};

type SeqRow = {
  [key: string]: SqlStorageValue;
  readonly seq: number;
};

type MinNumberRow = {
  [key: string]: SqlStorageValue;
  readonly min_val: number | null;
};

interface EventRoutingFields {
  readonly server?: string;
  readonly eventType: string;
  readonly resourceUri?: string;
}

const SUBSCRIPTION_COLUMNS = `
  id, external_id, label, callback_url, secret_enc, topics_json, filters_json,
  allowed_servers_json, allowed_skills_json, allowed_workspaces_json,
  active, last_delivered_seq, last_error, created_at, updated_at
`;

export function ensureEventSubscriptionsSchema(sql: SqlExecLike): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS account_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      topic TEXT NOT NULL,
      event_type TEXT NOT NULL,
      server_name TEXT,
      resource_uri TEXT,
      occurred_at TEXT NOT NULL,
      occurred_at_ms INTEGER NOT NULL,
      event_json TEXT NOT NULL
    )
  `);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_account_events_occurred_at_ms ON account_events (occurred_at_ms)",
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_account_events_topic_seq ON account_events (topic, seq)",
  );

  sql.exec(`
    CREATE TABLE IF NOT EXISTS event_subscriptions (
      id TEXT PRIMARY KEY,
      external_id TEXT UNIQUE,
      label TEXT NOT NULL DEFAULT '',
      callback_url TEXT NOT NULL,
      secret_enc TEXT NOT NULL,
      topics_json TEXT NOT NULL,
      filters_json TEXT NOT NULL DEFAULT '{}',
      allowed_servers_json TEXT,
      allowed_skills_json TEXT,
      allowed_workspaces_json TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      last_delivered_seq INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);

  sql.exec(`
    CREATE TABLE IF NOT EXISTS event_deliveries (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL,
      event_seq INTEGER NOT NULL,
      event_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at_ms INTEGER NOT NULL,
      last_status INTEGER,
      last_error TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_event_deliveries_status_next ON event_deliveries (status, next_attempt_at_ms)",
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_event_deliveries_subscription_id ON event_deliveries (subscription_id)",
  );
  sql.exec("CREATE INDEX IF NOT EXISTS idx_event_deliveries_event_seq ON event_deliveries (event_seq)");
}

function generatePrefixedHexToken(prefix: string, byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let out = prefix;
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function generateEventSubscriptionSecret(): string {
  return generatePrefixedHexToken("whsec_", 24);
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function normalizeCallbackHostname(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

export function validateEventCallbackUrl(
  rawUrl: string,
  options?: { readonly allowLoopbackHttp?: boolean },
): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_CALLBACK_URL_LEN) {
    throw new HttpError(400, "Invalid callbackUrl", undefined, "invalid_callback_url");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, "Invalid callbackUrl", undefined, "invalid_callback_url");
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(
      400,
      "Callback URL must not include embedded credentials",
      undefined,
      "invalid_callback_url",
    );
  }
  const host = normalizeCallbackHostname(parsed.hostname);
  const isAllowedTestLoopback =
    options?.allowLoopbackHttp === true && (host === "127.0.0.1" || host === "localhost");
  if (parsed.protocol === "http:") {
    if (!isAllowedTestLoopback) {
      throw new HttpError(400, "Only https:// callback URLs are allowed", undefined, "invalid_callback_url");
    }
    return parsed;
  }
  if (parsed.protocol !== "https:") {
    throw new HttpError(400, "Only https:// callback URLs are allowed", undefined, "invalid_callback_url");
  }
  if (!isAllowedTestLoopback && isPrivateOrBlockedHostname(parsed.hostname)) {
    throw new HttpError(
      400,
      "Private, loopback, or local callback hosts are not allowed",
      undefined,
      "ssrf_blocked",
    );
  }
  return parsed;
}

export async function computeTimestampedHmacSignature(
  secret: string,
  timestampSec: number,
  rawBody: string,
): Promise<string> {
  const signingInput = new TextEncoder().encode(`${timestampSec}.${rawBody}`);
  const hex = await computeHmacSha256Hex(secret, signingInput);
  return `sha256=${hex}`;
}

export async function verifyTimestampedHmacSignature(params: {
  readonly secret: string;
  readonly timestampSec: number;
  readonly rawBody: string;
  readonly signatureHeader: string | null;
  readonly nowSec?: number;
  readonly maxSkewSec?: number;
}): Promise<boolean> {
  const maxSkewSec = params.maxSkewSec ?? DEFAULT_MAX_SIGNATURE_SKEW_SEC;
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (
    !Number.isFinite(params.timestampSec) ||
    params.timestampSec < 0 ||
    !Number.isFinite(maxSkewSec) ||
    maxSkewSec < 0 ||
    !Number.isFinite(nowSec)
  ) {
    return false;
  }
  if (Math.abs(nowSec - params.timestampSec) > maxSkewSec) {
    return false;
  }
  if (!params.signatureHeader) return false;
  const trimmed = params.signatureHeader.trim();
  const hexPart = trimmed.toLowerCase().startsWith("sha256=")
    ? trimmed.slice("sha256=".length).trim().toLowerCase()
    : "";
  if (!/^[0-9a-f]{64}$/.test(hexPart)) {
    return false;
  }
  const signingInput = new TextEncoder().encode(`${params.timestampSec}.${params.rawBody}`);
  const expectedHex = await computeHmacSha256Hex(params.secret, signingInput);
  return constantTimeEqualHex(expectedHex, hexPart);
}

function parseOptionalScopeHeader(
  raw: string | null,
  label: string,
): readonly string[] | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, `Invalid ${label} header`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new HttpError(400, `Invalid ${label} header`);
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function parseFilterStringArray(raw: unknown, fieldName: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new HttpError(400, `Field 'filters.${fieldName}' must be an array of strings`);
  }
  if (raw.length > MAX_FILTER_ENTRIES) {
    throw new HttpError(400, `Field 'filters.${fieldName}' exceeds maximum of ${MAX_FILTER_ENTRIES} entries`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new HttpError(400, `Field 'filters.${fieldName}' must contain non-empty strings`);
    }
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseFiltersInput(raw: unknown): EventSubscriptionFilters {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    throw new HttpError(400, "Field 'filters' must be a JSON object");
  }
  const servers = parseFilterStringArray(raw.servers, "servers");
  const eventTypes = parseFilterStringArray(raw.eventTypes, "eventTypes");
  const uriPrefixes = parseFilterStringArray(raw.uriPrefixes, "uriPrefixes");
  return {
    ...(servers ? { servers } : {}),
    ...(eventTypes ? { eventTypes } : {}),
    ...(uriPrefixes ? { uriPrefixes } : {}),
  };
}

function parseStoredFilters(raw: string): EventSubscriptionFilters {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const toList = (v: unknown): readonly string[] | undefined => {
      if (!Array.isArray(v)) return undefined;
      const items = v.filter((item): item is string => typeof item === "string" && item.length > 0);
      return items.length > 0 ? items : undefined;
    };
    const servers = toList(parsed.servers);
    const eventTypes = toList(parsed.eventTypes);
    const uriPrefixes = toList(parsed.uriPrefixes);
    return {
      ...(servers ? { servers } : {}),
      ...(eventTypes ? { eventTypes } : {}),
      ...(uriPrefixes ? { uriPrefixes } : {}),
    };
  } catch {
    return {};
  }
}

function parseStoredTopics(raw: string): readonly AccountEventTopic[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parseEventTopicsArray(parsed) ?? [];
  } catch {
    return [];
  }
}

function assertFilterServersAuthorized(
  filters: EventSubscriptionFilters,
  allowedServers: readonly string[] | undefined,
): void {
  if (allowedServers === undefined || !filters.servers) return;
  for (const server of filters.servers) {
    if (!allowedServers.includes(server)) {
      throw new HttpError(
        403,
        `This token is not authorized to subscribe to server "${server}"`,
      );
    }
  }
}

function isScopeSubset(
  callerAllowed: readonly string[] | undefined,
  subAllowed: readonly string[] | undefined,
): boolean {
  if (callerAllowed === undefined) return true;
  if (subAllowed === undefined) return false;
  return subAllowed.every((item) => callerAllowed.includes(item));
}

function canCallerAccessSubscription(
  callerScopes: EventTokenScopes,
  sub: EventSubscriptionRow,
): boolean {
  const subServers = parseStoredScopeList(sub.allowed_servers_json);
  const subSkills = parseStoredScopeList(sub.allowed_skills_json);
  const subWorkspaces = parseStoredScopeList(sub.allowed_workspaces_json);
  if (!isScopeSubset(callerScopes.allowedServers, subServers)) return false;
  if (!isScopeSubset(callerScopes.allowedSkills, subSkills)) return false;
  if (!isScopeSubset(callerScopes.allowedWorkspaces, subWorkspaces)) return false;
  if (callerScopes.allowedServers !== undefined) {
    const filters = parseStoredFilters(sub.filters_json);
    if (
      filters.servers &&
      filters.servers.some((srv) => !callerScopes.allowedServers?.includes(srv))
    ) {
      return false;
    }
  }
  return true;
}

function formatPublicSubscription(row: EventSubscriptionRow): PublicEventSubscription {
  return {
    id: row.id,
    ...(row.external_id !== null ? { externalId: row.external_id } : {}),
    label: row.label,
    callbackUrl: row.callback_url,
    topics: parseStoredTopics(row.topics_json),
    filters: parseStoredFilters(row.filters_json),
    active: row.active !== 0,
    lastDeliveredSeq: row.last_delivered_seq,
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseOptionalSecretInput(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new HttpError(400, "Field 'secret' must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed.length < MIN_EVENT_SUB_SECRET_LEN) {
    throw new HttpError(
      400,
      `Subscription secret must be at least ${MIN_EVENT_SUB_SECRET_LEN} characters`,
    );
  }
  return trimmed;
}

function parseOptionalLabelInput(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new HttpError(400, "Field 'label' must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_LABEL_LEN) {
    throw new HttpError(400, `Field 'label' exceeds maximum of ${MAX_LABEL_LEN} characters`);
  }
  return trimmed;
}

function parseOptionalExternalIdInput(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new HttpError(400, "Field 'externalId' must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_EXTERNAL_ID_LEN) {
    throw new HttpError(
      400,
      `Field 'externalId' exceeds maximum of ${MAX_EXTERNAL_ID_LEN} characters`,
    );
  }
  return trimmed;
}

function parseOptionalBooleanInput(raw: unknown, fieldName: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw new HttpError(400, `Field '${fieldName}' must be a boolean`);
  }
  return raw;
}

function parseTopicsInputOrDefault(
  raw: unknown,
  fallback: readonly AccountEventTopic[],
): readonly AccountEventTopic[] {
  if (raw === undefined) return fallback;
  const parsed = parseEventTopicsArray(raw);
  if (!parsed) {
    throw new HttpError(400, "Field 'topics' must be a non-empty array of valid event topics");
  }
  return parsed;
}

async function encryptSubscriptionSecret(params: {
  readonly env: unknown;
  readonly origin: string;
  readonly accountId: string;
  readonly subscriptionId: string;
  readonly secret: string;
}): Promise<string> {
  const masterKey = resolveMasterKeyForEnv(params.env, params.origin);
  return encryptJsonEnvelope({
    payload: { secret: params.secret },
    purpose: EVENT_SUB_SECRET_PURPOSE,
    accountId: params.accountId,
    serverName: params.subscriptionId,
    masterKeyMaterial: masterKey,
  });
}

async function decryptSubscriptionSecret(params: {
  readonly env: unknown;
  readonly origin: string;
  readonly accountId: string;
  readonly subscriptionId: string;
  readonly secretEnc: string;
}): Promise<string | null> {
  const masterKey = resolveMasterKeyForEnv(params.env, params.origin);
  try {
    const decoded = await decryptJsonEnvelope({
      envelopeJson: params.secretEnc,
      purpose: EVENT_SUB_SECRET_PURPOSE,
      accountId: params.accountId,
      serverName: params.subscriptionId,
      masterKeyMaterial: masterKey,
    });
    if (!isRecord(decoded) || typeof decoded.secret !== "string" || !decoded.secret) {
      return null;
    }
    return decoded.secret;
  } catch {
    return null;
  }
}

async function readJsonObjectBody(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new HttpError(400, "Body must be valid JSON");
  }
  if (!isRecord(body)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  return body;
}

function serializeOptionalScope(scopes: readonly string[] | undefined): string | null {
  return scopes !== undefined ? JSON.stringify(scopes) : null;
}

function readSubscriptionById(sql: SqlExecLike, id: string): EventSubscriptionRow | null {
  const rows = sql
    .exec<EventSubscriptionRow>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM event_subscriptions WHERE id = ?`,
      id,
    )
    .toArray();
  return rows[0] ?? null;
}

function readSubscriptionByExternalId(
  sql: SqlExecLike,
  externalId: string,
): EventSubscriptionRow | null {
  const rows = sql
    .exec<EventSubscriptionRow>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM event_subscriptions WHERE external_id = ?`,
      externalId,
    )
    .toArray();
  return rows[0] ?? null;
}

export interface RecentServerEventEntry {
  readonly id: string;
  readonly seq: number;
  readonly eventType: string;
  readonly occurredAt: string;
  readonly uri?: string;
}

export async function upsertEventSubscriptionRecord(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly userId: string;
  readonly origin: string;
  readonly callerScopes: EventTokenScopes;
  readonly callbackUrl: string;
  readonly externalId?: string;
  readonly label?: string;
  readonly secret?: string;
  readonly rotateSecret?: boolean;
  readonly rotateSecretOnUrlChange?: boolean;
  readonly topics?: readonly AccountEventTopic[];
  readonly filters?: EventSubscriptionFilters;
  readonly active?: boolean;
  readonly allowLoopbackHttp?: boolean;
}): Promise<{ readonly subscription: CreatedEventSubscription; readonly created: boolean }> {
  const { sql, env, userId, origin, callerScopes, allowLoopbackHttp } = params;
  const callbackUrl = validateEventCallbackUrl(params.callbackUrl, { allowLoopbackHttp }).toString();
  const externalId = parseOptionalExternalIdInput(params.externalId);
  const label = parseOptionalLabelInput(params.label);
  const providedSecret = parseOptionalSecretInput(params.secret);
  const rotateSecret = params.rotateSecret ?? false;
  const rotateSecretOnUrlChange = params.rotateSecretOnUrlChange ?? false;
  const topics =
    params.topics && params.topics.length > 0
      ? [...params.topics]
      : [...DEFAULT_EVENT_SUBSCRIPTION_TOPICS];
  const filters = params.filters ?? {};
  assertFilterServersAuthorized(filters, callerScopes.allowedServers);
  const active = params.active ?? true;

  ensureEventSubscriptionsSchema(sql);
  const nowIso = new Date().toISOString();
  const serversJson = serializeOptionalScope(callerScopes.allowedServers);
  const skillsJson = serializeOptionalScope(callerScopes.allowedSkills);
  const workspacesJson = serializeOptionalScope(callerScopes.allowedWorkspaces);

  if (externalId !== undefined) {
    const existing = readSubscriptionByExternalId(sql, externalId);
    if (existing) {
      if (!canCallerAccessSubscription(callerScopes, existing)) {
        throw new HttpError(403, "This token is not authorized to update this event subscription");
      }
      const shouldRotate =
        rotateSecret || (rotateSecretOnUrlChange && existing.callback_url !== callbackUrl);
      const nextSecret =
        providedSecret !== undefined
          ? providedSecret
          : shouldRotate
            ? generateEventSubscriptionSecret()
            : undefined;
      const nextSecretEnc =
        nextSecret !== undefined
          ? await encryptSubscriptionSecret({
              env,
              origin,
              accountId: userId,
              subscriptionId: existing.id,
              secret: nextSecret,
            })
          : existing.secret_enc;
      const nextLabel = label ?? existing.label;
      sql.exec(
        `UPDATE event_subscriptions
         SET label = ?, callback_url = ?, secret_enc = ?, topics_json = ?, filters_json = ?,
             allowed_servers_json = ?, allowed_skills_json = ?, allowed_workspaces_json = ?,
             active = ?, updated_at = ?
         WHERE id = ?`,
        nextLabel,
        callbackUrl,
        nextSecretEnc,
        JSON.stringify(topics),
        JSON.stringify(filters),
        serversJson,
        skillsJson,
        workspacesJson,
        active ? 1 : 0,
        nowIso,
        existing.id,
      );
      const updated = readSubscriptionById(sql, existing.id);
      if (!updated) {
        throw new HttpError(500, "Failed to read updated event subscription");
      }
      return {
        subscription: {
          ...formatPublicSubscription(updated),
          ...(nextSecret !== undefined ? { secret: nextSecret } : {}),
        },
        created: false,
      };
    }
  }

  const countRow = sql
    .exec<CountRow>("SELECT COUNT(*) AS count FROM event_subscriptions")
    .toArray()[0];
  if ((countRow?.count ?? 0) >= MAX_EVENT_SUBSCRIPTIONS_PER_ACCOUNT) {
    throw new HttpError(
      400,
      `Maximum of ${MAX_EVENT_SUBSCRIPTIONS_PER_ACCOUNT} event subscriptions per account reached`,
    );
  }

  const id = generatePrefixedHexToken("esub_", 12);
  const secret = providedSecret ?? generateEventSubscriptionSecret();
  const secretEnc = await encryptSubscriptionSecret({
    env,
    origin,
    accountId: userId,
    subscriptionId: id,
    secret,
  });

  sql.exec(
    `INSERT INTO event_subscriptions (
       id, external_id, label, callback_url, secret_enc, topics_json, filters_json,
       allowed_servers_json, allowed_skills_json, allowed_workspaces_json,
       active, last_delivered_seq, last_error, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
    id,
    externalId ?? null,
    label ?? "",
    callbackUrl,
    secretEnc,
    JSON.stringify(topics),
    JSON.stringify(filters),
    serversJson,
    skillsJson,
    workspacesJson,
    active ? 1 : 0,
    nowIso,
    nowIso,
  );

  const created = readSubscriptionById(sql, id);
  if (!created) {
    throw new HttpError(500, "Failed to read created event subscription");
  }
  return {
    subscription: {
      ...formatPublicSubscription(created),
      secret,
    },
    created: true,
  };
}

export function listEventSubscriptionsForServer(
  sql: SqlExecLike,
  server: string,
  callerScopes: EventTokenScopes = {},
): PublicEventSubscription[] {
  ensureEventSubscriptionsSchema(sql);
  const rows = sql
    .exec<EventSubscriptionRow>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM event_subscriptions ORDER BY created_at DESC, id ASC`,
    )
    .toArray();
  const expectedExternalId = `server-events:${server}`;
  return rows
    .filter((row) => {
      if (!canCallerAccessSubscription(callerScopes, row)) return false;
      if (row.external_id === expectedExternalId) return true;
      const filters = parseStoredFilters(row.filters_json);
      return Boolean(filters.servers?.includes(server));
    })
    .map(formatPublicSubscription);
}

export function listRecentAccountEventsForServer(
  sql: SqlExecLike,
  server: string,
  limit = 10,
): RecentServerEventEntry[] {
  ensureEventSubscriptionsSchema(sql);
  const boundedLimit = Math.max(1, Math.min(limit, 50));
  const rows = sql
    .exec<AccountEventRow>(
      `SELECT seq, id, topic, event_type, server_name, resource_uri,
              occurred_at, occurred_at_ms, event_json
       FROM account_events
       WHERE server_name = ? AND topic = 'upstream'
       ORDER BY seq DESC
       LIMIT ?`,
      server,
      boundedLimit,
    )
    .toArray();
  return rows.map((row) => ({
    id: row.id,
    seq: row.seq,
    eventType: row.event_type,
    occurredAt: row.occurred_at,
    ...(row.resource_uri ? { uri: row.resource_uri } : {}),
  }));
}

async function handleCreateOrUpsertSubscription(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly userId: string;
  readonly origin: string;
  readonly callerScopes: EventTokenScopes;
  readonly request: Request;
  readonly allowLoopbackHttp?: boolean;
}): Promise<Response> {
  const { sql, env, userId, origin, callerScopes, request, allowLoopbackHttp } = params;
  const body = await readJsonObjectBody(request);
  if (typeof body.callbackUrl !== "string") {
    throw new HttpError(400, "Missing required 'callbackUrl' field");
  }
  const externalId = parseOptionalExternalIdInput(body.externalId);
  const label = parseOptionalLabelInput(body.label);
  const providedSecret = parseOptionalSecretInput(body.secret);
  const rotateSecret = parseOptionalBooleanInput(body.rotateSecret, "rotateSecret") ?? false;
  const topics = parseTopicsInputOrDefault(body.topics, DEFAULT_EVENT_SUBSCRIPTION_TOPICS);
  const filters = parseFiltersInput(body.filters);
  const active = parseOptionalBooleanInput(body.active, "active") ?? true;

  const { subscription, created } = await upsertEventSubscriptionRecord({
    sql,
    env,
    userId,
    origin,
    callerScopes,
    callbackUrl: body.callbackUrl,
    ...(externalId !== undefined ? { externalId } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(providedSecret !== undefined ? { secret: providedSecret } : {}),
    rotateSecret,
    topics,
    filters,
    active,
    allowLoopbackHttp,
  });
  return Response.json(subscription, { status: created ? 201 : 200 });
}

function handleListSubscriptions(params: {
  readonly sql: SqlExecLike;
  readonly callerScopes: EventTokenScopes;
}): Response {
  ensureEventSubscriptionsSchema(params.sql);
  const rows = params.sql
    .exec<EventSubscriptionRow>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM event_subscriptions ORDER BY created_at DESC, id ASC`,
    )
    .toArray();
  const subscriptions = rows
    .filter((row) => canCallerAccessSubscription(params.callerScopes, row))
    .map(formatPublicSubscription);
  return Response.json({ subscriptions });
}

async function handlePatchSubscription(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly userId: string;
  readonly origin: string;
  readonly id: string;
  readonly callerScopes: EventTokenScopes;
  readonly request: Request;
  readonly allowLoopbackHttp?: boolean;
}): Promise<Response> {
  const { sql, env, userId, origin, id, callerScopes, request, allowLoopbackHttp } = params;
  ensureEventSubscriptionsSchema(sql);
  const existing = readSubscriptionById(sql, id);
  if (!existing) {
    throw new HttpError(404, `Unknown event subscription "${id}"`);
  }
  if (!canCallerAccessSubscription(callerScopes, existing)) {
    throw new HttpError(403, "This token is not authorized to modify this event subscription");
  }

  const body = await readJsonObjectBody(request);
  const callbackUrl =
    body.callbackUrl !== undefined
      ? (() => {
          if (typeof body.callbackUrl !== "string") {
            throw new HttpError(400, "Field 'callbackUrl' must be a string");
          }
          return validateEventCallbackUrl(body.callbackUrl, { allowLoopbackHttp }).toString();
        })()
      : existing.callback_url;
  const topics =
    body.topics !== undefined
      ? parseTopicsInputOrDefault(body.topics, DEFAULT_EVENT_SUBSCRIPTION_TOPICS)
      : parseStoredTopics(existing.topics_json);
  const filters =
    body.filters !== undefined
      ? parseFiltersInput(body.filters)
      : parseStoredFilters(existing.filters_json);
  assertFilterServersAuthorized(filters, callerScopes.allowedServers);
  const label = parseOptionalLabelInput(body.label) ?? existing.label;
  const active =
    parseOptionalBooleanInput(body.active, "active") ?? existing.active !== 0;
  const providedSecret = parseOptionalSecretInput(body.secret);
  const rotateSecret = parseOptionalBooleanInput(body.rotateSecret, "rotateSecret") ?? false;

  const nextSecret =
    providedSecret !== undefined
      ? providedSecret
      : rotateSecret
        ? generateEventSubscriptionSecret()
        : undefined;
  const nextSecretEnc =
    nextSecret !== undefined
      ? await encryptSubscriptionSecret({
          env,
          origin,
          accountId: userId,
          subscriptionId: existing.id,
          secret: nextSecret,
        })
      : existing.secret_enc;
  const nowIso = new Date().toISOString();

  sql.exec(
    `UPDATE event_subscriptions
     SET label = ?, callback_url = ?, secret_enc = ?, topics_json = ?, filters_json = ?,
         active = ?, updated_at = ?
     WHERE id = ?`,
    label,
    callbackUrl,
    nextSecretEnc,
    JSON.stringify(topics),
    JSON.stringify(filters),
    active ? 1 : 0,
    nowIso,
    existing.id,
  );

  const updated = readSubscriptionById(sql, existing.id);
  if (!updated) {
    throw new HttpError(500, "Failed to read updated event subscription");
  }
  const responseBody: CreatedEventSubscription = {
    ...formatPublicSubscription(updated),
    ...(nextSecret !== undefined ? { secret: nextSecret } : {}),
  };
  return Response.json(responseBody, { status: 200 });
}

function handleDeleteSubscription(params: {
  readonly sql: SqlExecLike;
  readonly id: string;
  readonly callerScopes: EventTokenScopes;
}): Response {
  const { sql, id, callerScopes } = params;
  ensureEventSubscriptionsSchema(sql);
  const existing = readSubscriptionById(sql, id);
  if (!existing) {
    throw new HttpError(404, `Unknown event subscription "${id}"`);
  }
  if (!canCallerAccessSubscription(callerScopes, existing)) {
    throw new HttpError(403, "This token is not authorized to delete this event subscription");
  }
  sql.exec("DELETE FROM event_deliveries WHERE subscription_id = ?", id);
  sql.exec("DELETE FROM event_subscriptions WHERE id = ?", id);
  cleanupQueuedEventPayloads(sql);
  return Response.json({ deleted: true, id });
}

function parseNonNegativeIntParam(raw: string | null, name: string, fallback: number): number {
  if (raw === null || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new HttpError(400, `Invalid '${name}' query parameter`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(400, `Invalid '${name}' query parameter`);
  }
  return value;
}

function parseResourceChangedEvent(raw: Record<string, unknown>, at: string): AccountEvent | null {
  const scope = raw.scope;
  const effect = raw.effect;
  if (
    (scope !== "skills" && scope !== "workspace" && scope !== "upstream") ||
    (effect !== "created" && effect !== "updated" && effect !== "deleted") ||
    typeof raw.path !== "string" ||
    typeof raw.uri !== "string"
  ) {
    return null;
  }
  return {
    type: "resource.changed",
    topic: "resources",
    at,
    scope,
    ...(typeof raw.server === "string" ? { server: raw.server } : {}),
    ...(typeof raw.workspace === "string" ? { workspace: raw.workspace } : {}),
    path: raw.path,
    uri: raw.uri,
    effect,
    ...(typeof raw.revision === "string" ? { revision: raw.revision } : {}),
    ...(typeof raw.previousRevision === "string" ? { previousRevision: raw.previousRevision } : {}),
    ...(typeof raw.commit === "string" ? { commit: raw.commit } : {}),
  };
}

function parseElicitationEvent(raw: Record<string, unknown>, at: string): AccountEvent | null {
  if (
    typeof raw.id !== "string" ||
    typeof raw.server !== "string" ||
    typeof raw.tool !== "string"
  ) {
    return null;
  }
  if (raw.type === "elicitation.requested") {
    if (
      (raw.mode !== "form" && raw.mode !== "url") ||
      typeof raw.message !== "string" ||
      typeof raw.expiresAt !== "string"
    ) {
      return null;
    }
    return {
      type: "elicitation.requested",
      topic: "elicitations",
      at,
      id: raw.id,
      server: raw.server,
      tool: raw.tool,
      mode: raw.mode,
      message: raw.message,
      ...(isRecord(raw.requestedSchema) ? { requestedSchema: raw.requestedSchema } : {}),
      ...(typeof raw.url === "string" ? { url: raw.url } : {}),
      expiresAt: raw.expiresAt,
    };
  }
  if (
    raw.type === "elicitation.resolved" &&
    (raw.action === "accept" ||
      raw.action === "decline" ||
      raw.action === "cancel" ||
      raw.action === "timeout")
  ) {
    return {
      type: "elicitation.resolved",
      topic: "elicitations",
      at,
      id: raw.id,
      server: raw.server,
      tool: raw.tool,
      action: raw.action,
    };
  }
  return null;
}

function parseSimpleAccountEvent(raw: Record<string, unknown>, at: string): AccountEvent | null {
  if (
    raw.type === "workspace.changed" &&
    raw.topic === "workspaces" &&
    typeof raw.workspace === "string" &&
    (raw.effect === "created" || raw.effect === "deleted")
  ) {
    return {
      type: "workspace.changed",
      topic: "workspaces",
      at,
      workspace: raw.workspace,
      effect: raw.effect,
    };
  }
  if (
    raw.type === "server.changed" &&
    raw.topic === "servers" &&
    (raw.effect === "upserted" ||
      raw.effect === "deleted" ||
      raw.effect === "synced" ||
      raw.effect === "oauth_updated")
  ) {
    return {
      type: "server.changed",
      topic: "servers",
      at,
      ...(typeof raw.server === "string" ? { server: raw.server } : {}),
      effect: raw.effect,
    };
  }
  if (
    raw.type === "agent.changed" &&
    raw.topic === "agents" &&
    (raw.effect === "created" ||
      raw.effect === "updated" ||
      raw.effect === "deleted" ||
      raw.effect === "run_completed")
  ) {
    return {
      type: "agent.changed",
      topic: "agents",
      at,
      ...(typeof raw.agentId === "string" ? { agentId: raw.agentId } : {}),
      effect: raw.effect,
    };
  }
  if (
    raw.type === "session.changed" &&
    raw.topic === "sessions" &&
    (raw.effect === "created" || raw.effect === "revoked" || raw.effect === "revoked_all")
  ) {
    return {
      type: "session.changed",
      topic: "sessions",
      at,
      ...(typeof raw.deviceId === "string" ? { deviceId: raw.deviceId } : {}),
      effect: raw.effect,
    };
  }
  return null;
}

function parseStoredAccountEvent(rawJson: string): AccountEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.at !== "string") return null;
  if (parsed.type === "resource.changed" && parsed.topic === "resources") {
    return parseResourceChangedEvent(parsed, parsed.at);
  }
  if (parsed.topic === "elicitations") {
    return parseElicitationEvent(parsed, parsed.at);
  }
  if (
    parsed.type === "activity.recorded" &&
    parsed.topic === "activity" &&
    typeof parsed.server === "string" &&
    typeof parsed.tool === "string" &&
    (parsed.status === "ok" || parsed.status === "error")
  ) {
    return {
      type: "activity.recorded",
      topic: "activity",
      at: parsed.at,
      server: parsed.server,
      tool: parsed.tool,
      status: parsed.status,
    };
  }
  if (
    parsed.type === "upstream.event" &&
    parsed.topic === "upstream" &&
    typeof parsed.server === "string" &&
    typeof parsed.subscriptionId === "string" &&
    typeof parsed.eventType === "string" &&
    isRecord(parsed.payload)
  ) {
    return {
      type: "upstream.event",
      topic: "upstream",
      at: parsed.at,
      server: parsed.server,
      subscriptionId: parsed.subscriptionId,
      eventType: parsed.eventType,
      ...(typeof parsed.deliveryId === "string" ? { deliveryId: parsed.deliveryId } : {}),
      ...(typeof parsed.uri === "string" ? { uri: parsed.uri } : {}),
      payload: parsed.payload,
    };
  }
  return parseSimpleAccountEvent(parsed, parsed.at);
}

function extractEventRoutingFields(event: AccountEvent): EventRoutingFields {
  if (event.type === "upstream.event") {
    return {
      server: event.server,
      eventType: event.eventType,
      ...(event.uri !== undefined ? { resourceUri: event.uri } : {}),
    };
  }
  if (event.type === "resource.changed") {
    return {
      ...(event.scope === "upstream" && event.server !== undefined ? { server: event.server } : {}),
      eventType: event.type,
      resourceUri: event.uri,
    };
  }
  if (
    event.type === "server.changed" ||
    event.type === "activity.recorded" ||
    event.type === "elicitation.requested" ||
    event.type === "elicitation.resolved"
  ) {
    return {
      ...(event.server !== undefined ? { server: event.server } : {}),
      eventType: event.type,
    };
  }
  return { eventType: event.type };
}

function buildScopeAttachment(
  id: string,
  topics: readonly AccountEventTopic[],
  scopes: EventTokenScopes,
  connectedAt: string,
): WsEventAttachment {
  return {
    v: 1,
    deviceId: id,
    authMode: "device-token",
    ...(scopes.allowedServers !== undefined ? { allowedServers: scopes.allowedServers } : {}),
    ...(scopes.allowedSkills !== undefined ? { allowedSkills: scopes.allowedSkills } : {}),
    ...(scopes.allowedWorkspaces !== undefined
      ? { allowedWorkspaces: scopes.allowedWorkspaces }
      : {}),
    topics,
    connectedAt,
  };
}

function handleGetEventsHistory(params: {
  readonly sql: SqlExecLike;
  readonly userId: string;
  readonly callerScopes: EventTokenScopes;
  readonly url: URL;
}): Response {
  const { sql, userId, callerScopes, url } = params;
  ensureEventSubscriptionsSchema(sql);
  const afterSeq = parseNonNegativeIntParam(url.searchParams.get("afterSeq"), "afterSeq", 0);
  const rawLimit = parseNonNegativeIntParam(
    url.searchParams.get("limit"),
    "limit",
    DEFAULT_EVENTS_HISTORY_LIMIT,
  );
  if (rawLimit < 1) {
    throw new HttpError(400, "Query parameter 'limit' must be at least 1");
  }
  const limit = Math.min(rawLimit, MAX_EVENTS_HISTORY_LIMIT);
  const topics = parseEventTopicsParam(url.searchParams.get("topics"));

  const scopeAttachment = buildScopeAttachment("history", topics, callerScopes, "");
  const rows = sql
    .exec<AccountEventRow>(
      `SELECT seq, id, topic, event_type, server_name, resource_uri,
              occurred_at, occurred_at_ms, event_json
       FROM account_events
       WHERE seq > ?
       ORDER BY seq ASC`,
      afterSeq,
    )
    .toArray();

  const matched: EventHistoryEntryV1[] = [];
  for (const row of rows) {
    const event = parseStoredAccountEvent(row.event_json);
    if (!event || !canDeliverEventToAttachment(event, scopeAttachment)) {
      continue;
    }
    const routing = extractEventRoutingFields(event);
    matched.push({
      version: 1,
      id: row.id,
      seq: row.seq,
      accountId: userId,
      occurredAt: row.occurred_at,
      topic: event.topic,
      type: event.type,
      ...(routing.server !== undefined ? { server: routing.server } : {}),
      eventType: routing.eventType,
      ...(routing.resourceUri !== undefined ? { resourceUri: routing.resourceUri } : {}),
      event,
    });
    if (matched.length > limit) break;
  }

  const hasMore = matched.length > limit;
  const events = hasMore ? matched.slice(0, limit) : matched;
  const lastSeq = events.length > 0 ? (events[events.length - 1]?.seq ?? afterSeq) : afterSeq;
  return Response.json({ events, lastSeq, hasMore });
}

export async function handleInternalEventSubscriptionsRequest(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly request: Request;
  readonly allowLoopbackHttp?: boolean;
}): Promise<Response> {
  const { sql, env, request, allowLoopbackHttp } = params;
  const url = new URL(request.url);
  const userId = request.headers.get(EVENT_SUB_USER_ID_HEADER)?.trim() ?? "";
  const origin = request.headers.get(EVENT_SUB_ORIGIN_HEADER)?.trim() || url.origin;

  try {
    const callerScopes: EventTokenScopes = {
      allowedServers: parseOptionalScopeHeader(
        request.headers.get(EVENT_SUB_ALLOWED_SERVERS_HEADER),
        "allowedServers",
      ),
      allowedSkills: parseOptionalScopeHeader(
        request.headers.get(EVENT_SUB_ALLOWED_SKILLS_HEADER),
        "allowedSkills",
      ),
      allowedWorkspaces: parseOptionalScopeHeader(
        request.headers.get(EVENT_SUB_ALLOWED_WORKSPACES_HEADER),
        "allowedWorkspaces",
      ),
    };

    if (url.pathname === INTERNAL_EVENTS_HISTORY_PATH) {
      if (request.method !== "GET") {
        return Response.json({ error: "Method Not Allowed" }, { status: 405 });
      }
      return handleGetEventsHistory({ sql, userId, callerScopes, url });
    }

    if (url.pathname === INTERNAL_EVENT_SUBS_PREFIX) {
      if (request.method === "GET") {
        return handleListSubscriptions({ sql, callerScopes });
      }
      if (request.method === "POST") {
        return await handleCreateOrUpsertSubscription({
          sql,
          env,
          userId,
          origin,
          callerScopes,
          request,
          allowLoopbackHttp,
        });
      }
      return Response.json({ error: "Method Not Allowed" }, { status: 405 });
    }

    const itemPrefix = `${INTERNAL_EVENT_SUBS_PREFIX}/`;
    if (url.pathname.startsWith(itemPrefix)) {
      let id: string;
      try {
        id = decodeURIComponent(url.pathname.slice(itemPrefix.length));
      } catch {
        throw new HttpError(400, "Invalid subscription id encoding");
      }
      if (!id || id.includes("/")) {
        return Response.json({ error: "Not Found" }, { status: 404 });
      }
      if (request.method === "PATCH") {
        return await handlePatchSubscription({
          sql,
          env,
          userId,
          origin,
          id,
          callerScopes,
          request,
          allowLoopbackHttp,
        });
      }
      if (request.method === "DELETE") {
        return handleDeleteSubscription({ sql, id, callerScopes });
      }
      return Response.json({ error: "Method Not Allowed" }, { status: 405 });
    }

    return Response.json({ error: "Not Found" }, { status: 404 });
  } catch (err) {
    if (err instanceof HttpError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}

function matchesSubscription(
  sub: EventSubscriptionRow,
  event: AccountEvent,
  routing: EventRoutingFields,
): boolean {
  const topics = parseStoredTopics(sub.topics_json);
  if (!topics.includes(event.topic)) return false;

  const subScopes: EventTokenScopes = {
    allowedServers: parseStoredScopeList(sub.allowed_servers_json),
    allowedSkills: parseStoredScopeList(sub.allowed_skills_json),
    allowedWorkspaces: parseStoredScopeList(sub.allowed_workspaces_json),
  };
  const attachment = buildScopeAttachment(sub.id, topics, subScopes, sub.created_at);
  if (!canDeliverEventToAttachment(event, attachment)) {
    return false;
  }

  const filters = parseStoredFilters(sub.filters_json);
  if (filters.servers && filters.servers.length > 0) {
    if (routing.server === undefined || !filters.servers.includes(routing.server)) {
      return false;
    }
  }
  if (filters.eventTypes && filters.eventTypes.length > 0) {
    if (
      !filters.eventTypes.includes(routing.eventType) &&
      !filters.eventTypes.includes(event.type)
    ) {
      return false;
    }
  }
  if (filters.uriPrefixes && filters.uriPrefixes.length > 0) {
    if (
      routing.resourceUri === undefined ||
      !filters.uriPrefixes.some((prefix) => routing.resourceUri?.startsWith(prefix))
    ) {
      return false;
    }
  }
  return true;
}

export function recordAndFanoutAccountEvent(
  params: RecordAndFanoutEventParams,
): RecordAndFanoutEventResult {
  const { sql, env, accountId, origin, event } = params;
  ensureEventSubscriptionsSchema(sql);

  const nowMs = params.nowMs ?? Date.now();
  const occurredAt = event.at || new Date(nowMs).toISOString();
  const routing = extractEventRoutingFields(event);
  const eventId = `evt_${crypto.randomUUID()}`;

  const insertedRows = sql
    .exec<SeqRow>(
      `INSERT INTO account_events (
         id, topic, event_type, server_name, resource_uri, occurred_at, occurred_at_ms, event_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING seq`,
      eventId,
      event.topic,
      routing.eventType,
      routing.server ?? null,
      routing.resourceUri ?? null,
      occurredAt,
      nowMs,
      JSON.stringify(event),
    )
    .toArray();
  const seq = insertedRows[0]?.seq ?? 0;

  // Delivery ownership outlives the public replay window. Backfill existing queues
  // before their history rows can disappear, including on the first upgraded write.
  retainQueuedEventPayloads(sql, {
    beforeMs: nowMs - EVENT_RETENTION_MS, newestRows: MAX_ACCOUNT_EVENTS_ROWS,
  });
  // Prune events older than 7 days or beyond the newest 1,000 rows.
  sql.exec("DELETE FROM account_events WHERE occurred_at_ms < ?", nowMs - EVENT_RETENTION_MS);
  sql.exec(
    `DELETE FROM account_events
     WHERE seq NOT IN (
       SELECT seq FROM account_events ORDER BY seq DESC LIMIT ?
     )`,
    MAX_ACCOUNT_EVENTS_ROWS,
  );

  const activeSubs = sql
    .exec<EventSubscriptionRow>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM event_subscriptions WHERE active = 1`,
    )
    .toArray();

  let queuedDeliveries = 0;
  for (const sub of activeSubs) {
    if (!matchesSubscription(sub, event, routing)) continue;
    const deliveryId = generatePrefixedHexToken("edlv_", 12);
    sql.exec(
      `INSERT INTO event_deliveries (
         id, subscription_id, event_seq, event_id, status, attempts, next_attempt_at_ms,
         last_status, last_error, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?)`,
      deliveryId,
      sub.id,
      seq,
      eventId,
      nowMs,
      nowMs,
      nowMs,
    );
    queuedDeliveries++;
  }

  if (queuedDeliveries > 0 && params.waitUntil) {
    const work = processDueEventDeliveries({
      sql,
      env,
      accountId,
      origin,
      nowMs,
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      ...(params.allowLoopbackHttp !== undefined
        ? { allowLoopbackHttp: params.allowLoopbackHttp }
        : {}),
      ...(params.scheduleNextAlarm ? { scheduleNextAlarm: params.scheduleNextAlarm } : {}),
    }).catch(() => undefined);
    params.waitUntil(work);
  }

  return { seq, id: eventId, queuedDeliveries };
}

export function queryEarliestEventDeliveryAttempt(sql: SqlExecLike): number | null {
  ensureEventSubscriptionsSchema(sql);
  const rows = sql
    .exec<MinNumberRow>(
      "SELECT MIN(next_attempt_at_ms) AS min_val FROM event_deliveries WHERE status = 'pending'",
    )
    .toArray();
  const val = rows[0]?.min_val;
  return typeof val === "number" ? val : null;
}

function truncateError(raw: string): string {
  return raw.length > MAX_LAST_ERROR_LEN ? raw.slice(0, MAX_LAST_ERROR_LEN) : raw;
}

function parseNumericRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

function markDeliveryDeadLetter(params: {
  readonly sql: SqlExecLike;
  readonly deliveryId: string;
  readonly subscriptionId: string;
  readonly attempts: number;
  readonly lastStatus: number | null;
  readonly lastError: string;
  readonly nowMs: number;
}): void {
  const errText = truncateError(params.lastError);
  params.sql.exec(
    `UPDATE event_deliveries
     SET status = 'dead_letter', attempts = ?, last_status = ?, last_error = ?, updated_at_ms = ?
     WHERE id = ?`,
    params.attempts,
    params.lastStatus,
    errText,
    params.nowMs,
    params.deliveryId,
  );
  params.sql.exec(
    "UPDATE event_subscriptions SET last_error = ?, updated_at = ? WHERE id = ?",
    errText,
    new Date(params.nowMs).toISOString(),
    params.subscriptionId,
  );
}

function recordRetryOrDeadLetter(params: {
  readonly sql: SqlExecLike;
  readonly delivery: EventDeliveryRow;
  readonly lastStatus: number | null;
  readonly lastError: string;
  readonly retryAfterHeader: string | null;
  readonly nowMs: number;
}): "retried" | "dead_lettered" {
  const nextAttempts = params.delivery.attempts + 1;
  const errText = truncateError(params.lastError);
  if (nextAttempts >= MAX_EVENT_DELIVERY_ATTEMPTS) {
    markDeliveryDeadLetter({
      sql: params.sql,
      deliveryId: params.delivery.id,
      subscriptionId: params.delivery.subscription_id,
      attempts: nextAttempts,
      lastStatus: params.lastStatus,
      lastError: errText,
      nowMs: params.nowMs,
    });
    return "dead_lettered";
  }

  const backoffIdx = Math.min(nextAttempts - 1, EVENT_DELIVERY_BACKOFF_MS.length - 1);
  const defaultDelayMs = EVENT_DELIVERY_BACKOFF_MS[backoffIdx] ?? 1_800_000;
  const delayMs = parseNumericRetryAfterMs(params.retryAfterHeader) ?? defaultDelayMs;
  const nextAttemptAtMs = params.nowMs + delayMs;

  params.sql.exec(
    `UPDATE event_deliveries
     SET attempts = ?, next_attempt_at_ms = ?, last_status = ?, last_error = ?, updated_at_ms = ?
     WHERE id = ?`,
    nextAttempts,
    nextAttemptAtMs,
    params.lastStatus,
    errText,
    params.nowMs,
    params.delivery.id,
  );
  params.sql.exec(
    "UPDATE event_subscriptions SET last_error = ?, updated_at = ? WHERE id = ?",
    errText,
    new Date(params.nowMs).toISOString(),
    params.delivery.subscription_id,
  );
  return "retried";
}

async function deliverSingleEvent(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly accountId: string;
  readonly origin: string;
  readonly delivery: EventDeliveryRow;
  readonly sub: EventSubscriptionRow;
  readonly eventRow: StoredDeliveryEvent;
  readonly nowMs: number;
  readonly fetchImpl: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
}): Promise<"delivered" | "retried" | "dead_lettered" | "deleted_subscription"> {
  const { sql, env, accountId, origin, delivery, sub, eventRow, nowMs, fetchImpl } = params;
  const event = parseStoredAccountEvent(eventRow.event_json);
  if (!event) {
    markDeliveryDeadLetter({
      sql,
      deliveryId: delivery.id,
      subscriptionId: sub.id,
      attempts: delivery.attempts + 1,
      lastStatus: null,
      lastError: "Corrupted stored event payload",
      nowMs,
    });
    return "dead_lettered";
  }

  try {
    validateEventCallbackUrl(sub.callback_url, { allowLoopbackHttp: params.allowLoopbackHttp });
  } catch (err) {
    markDeliveryDeadLetter({
      sql,
      deliveryId: delivery.id,
      subscriptionId: sub.id,
      attempts: delivery.attempts + 1,
      lastStatus: null,
      lastError: err instanceof Error ? err.message : "Blocked callback URL",
      nowMs,
    });
    return "dead_lettered";
  }

  const secret = await decryptSubscriptionSecret({
    env,
    origin,
    accountId,
    subscriptionId: sub.id,
    secretEnc: sub.secret_enc,
  });
  if (!secret) {
    markDeliveryDeadLetter({
      sql,
      deliveryId: delivery.id,
      subscriptionId: sub.id,
      attempts: delivery.attempts + 1,
      lastStatus: null,
      lastError: "Could not decrypt subscription secret",
      nowMs,
    });
    return "dead_lettered";
  }

  const routing = extractEventRoutingFields(event);
  const envelope: OutboundEventEnvelopeV1 = {
    version: 1,
    id: eventRow.id,
    seq: eventRow.seq,
    accountId,
    subscriptionId: sub.id,
    occurredAt: eventRow.occurred_at,
    topic: event.topic,
    type: event.type,
    ...(routing.server !== undefined ? { server: routing.server } : {}),
    eventType: routing.eventType,
    ...(routing.resourceUri !== undefined ? { resourceUri: routing.resourceUri } : {}),
    event,
  };
  const rawBody = JSON.stringify(envelope);
  const timestampSec = Math.floor(nowMs / 1000);
  const signature = await computeTimestampedHmacSignature(secret, timestampSec, rawBody);

  let response: Response;
  try {
    response = await fetchImpl(sub.callback_url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(EVENT_DELIVERY_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Mcpfs-Event-Id": eventRow.id,
        "X-Mcpfs-Seq": String(eventRow.seq),
        "X-Mcpfs-Timestamp": String(timestampSec),
        "X-Mcpfs-Subscription-Id": sub.id,
        "X-Mcpfs-Delivery-Attempt": String(delivery.attempts + 1),
        "X-Mcpfs-Signature": signature,
      },
      body: rawBody,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Network delivery error";
    return recordRetryOrDeadLetter({
      sql,
      delivery,
      lastStatus: null,
      lastError: message,
      retryAfterHeader: null,
      nowMs,
    });
  }

  await response.body?.cancel().catch(() => undefined);

  if (response.status >= 200 && response.status < 300) {
    sql.exec("DELETE FROM event_deliveries WHERE id = ?", delivery.id);
    sql.exec(
      `UPDATE event_subscriptions
       SET last_delivered_seq = MAX(last_delivered_seq, ?), last_error = NULL, updated_at = ?
       WHERE id = ?`,
      eventRow.seq,
      new Date(nowMs).toISOString(),
      sub.id,
    );
    return "delivered";
  }

  if (response.status === 410) {
    sql.exec("DELETE FROM event_deliveries WHERE subscription_id = ?", sub.id);
    sql.exec("DELETE FROM event_subscriptions WHERE id = ?", sub.id);
    return "deleted_subscription";
  }

  if (response.status === 429 || response.status >= 500) {
    return recordRetryOrDeadLetter({
      sql,
      delivery,
      lastStatus: response.status,
      lastError: `HTTP ${response.status}`,
      retryAfterHeader: response.headers.get("retry-after"),
      nowMs,
    });
  }

  markDeliveryDeadLetter({
    sql,
    deliveryId: delivery.id,
    subscriptionId: sub.id,
    attempts: delivery.attempts + 1,
    lastStatus: response.status,
    lastError:
      response.status >= 300 && response.status < 400
        ? `Redirect responses are not followed (HTTP ${response.status})`
        : `HTTP ${response.status}`,
    nowMs,
  });
  return "dead_lettered";
}

interface MutableDeliverySummary {
  attempted: number;
  delivered: number;
  retried: number;
  deadLettered: number;
  deletedSubscriptions: number;
}

async function deliverSubscriptionQueue(params: {
  readonly queue: readonly EventDeliveryRow[];
  readonly index: number;
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly accountId: string;
  readonly origin: string;
  readonly nowMs: number;
  readonly fetchImpl: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
  readonly summary: MutableDeliverySummary;
}): Promise<void> {
  const delivery = params.queue[params.index];
  if (!delivery) return;

  const sub = readSubscriptionById(params.sql, delivery.subscription_id);
  if (!sub || sub.active === 0) {
    params.sql.exec("DELETE FROM event_deliveries WHERE id = ?", delivery.id);
    return deliverSubscriptionQueue({ ...params, index: params.index + 1 });
  }

  const eventRow = readQueuedEventPayload(params.sql, delivery.event_seq);
  if (!eventRow) {
    // A legacy payload already pruned before this upgrade cannot be reconstructed.
    // Preserve an explicit diagnostic row instead of silently acknowledging loss.
    markDeliveryDeadLetter({
      sql: params.sql, deliveryId: delivery.id, subscriptionId: sub.id,
      attempts: delivery.attempts + 1, lastStatus: null,
      lastError: "Stored event payload missing", nowMs: params.nowMs,
    });
    params.summary.attempted++;
    params.summary.deadLettered++;
    return deliverSubscriptionQueue({ ...params, index: params.index + 1 });
  }

  params.summary.attempted++;
  const outcome = await deliverSingleEvent({
    sql: params.sql,
    env: params.env,
    accountId: params.accountId,
    origin: params.origin,
    delivery,
    sub,
    eventRow,
    nowMs: params.nowMs,
    fetchImpl: params.fetchImpl,
    allowLoopbackHttp: params.allowLoopbackHttp,
  });
  if (outcome === "delivered") {
    params.summary.delivered++;
  } else if (outcome === "retried") {
    params.summary.retried++;
  } else if (outcome === "dead_lettered") {
    params.summary.deadLettered++;
  } else {
    params.summary.deletedSubscriptions++;
    return;
  }

  return deliverSubscriptionQueue({ ...params, index: params.index + 1 });
}

export async function processDueEventDeliveries(
  params: ProcessDueEventDeliveriesParams,
): Promise<EventDeliveryRunSummary> {
  const { sql, env, accountId, origin } = params;
  ensureEventSubscriptionsSchema(sql);

  const nowMs = params.nowMs ?? Date.now();
  const maxBatch = Math.max(1, params.maxBatch ?? DEFAULT_DELIVERY_BATCH_SIZE);
  const fetchImpl: typeof fetch = params.fetchImpl ?? ((input, init) => fetch(input, init));

  // Clean up dead-letter deliveries older than 7 days.
  sql.exec(
    "DELETE FROM event_deliveries WHERE status = 'dead_letter' AND updated_at_ms < ?",
    nowMs - EVENT_RETENTION_MS,
  );

  const dueRows = sql
    .exec<EventDeliveryRow>(
      `SELECT id, subscription_id, event_seq, event_id, status, attempts,
              next_attempt_at_ms, last_status, last_error, created_at_ms, updated_at_ms
       FROM event_deliveries
       WHERE status = 'pending' AND next_attempt_at_ms <= ?
       ORDER BY next_attempt_at_ms ASC, event_seq ASC
       LIMIT ?`,
      nowMs,
      maxBatch,
    )
    .toArray();

  const queuesBySub = new Map<string, EventDeliveryRow[]>();
  for (const row of dueRows) {
    const existing = queuesBySub.get(row.subscription_id);
    if (existing) {
      existing.push(row);
    } else {
      queuesBySub.set(row.subscription_id, [row]);
    }
  }

  const summary: MutableDeliverySummary = {
    attempted: 0,
    delivered: 0,
    retried: 0,
    deadLettered: 0,
    deletedSubscriptions: 0,
  };

  await Promise.all(
    [...queuesBySub.values()].map((queue) =>
      deliverSubscriptionQueue({
        queue,
        index: 0,
        sql,
        env,
        accountId,
        origin,
        nowMs,
        fetchImpl,
        allowLoopbackHttp: params.allowLoopbackHttp,
        summary,
      }),
    ),
  );

  cleanupQueuedEventPayloads(sql);
  if (params.scheduleNextAlarm) {
    await params.scheduleNextAlarm(queryEarliestEventDeliveryAttempt(sql));
  }

  return summary;
}
