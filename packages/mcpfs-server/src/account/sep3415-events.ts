import {
  extractSkillNameFromPath,
  isSkillPathAllowed,
  isWorkspaceAllowed,
  parseStoredScopeList,
} from "../auth.js";
import {
  base64Decode,
  base64Encode,
  decryptJsonEnvelope,
  encryptJsonEnvelope,
  sha256Hex,
} from "../secrets.js";
import { HttpError, isRecord } from "../types.js";
import {
  cleanupQueuedEventPayloads,
  readQueuedEventPayload,
  type StoredDeliveryEvent,
} from "./event-delivery-payloads.js";
import {
  validateEventCallbackUrl,
  type EventTokenScopes,
} from "./event-subscriptions.js";
import { resolveMasterKeyForEnv } from "./oauth-flow.js";
import type { SqlExecLike } from "./store.js";
import {
  canDeliverEventToAttachment,
  type AccountEvent,
  type AccountEventTopic,
  type WsEventAttachment,
} from "./mcp/ws-events-hub.js";
import {
  EVENT_DISPLAY_META_KEY,
  sanitizeEventDisplayMetadata,
  type EventDisplayMetadata,
} from "./mcp/ws-events-types.js";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const INTERNAL_MCP_EVENTS_PATH = "/internal/mcp-events";
export const MCP_EVENTS_PRINCIPAL_HEADER = "X-Mcpfs-Events-Principal";
export const MCP_EVENTS_USER_ID_HEADER = "X-Mcpfs-Events-User-Id";
export const MCP_EVENTS_ORIGIN_HEADER = "X-Mcpfs-Events-Origin";
export const MCP_EVENTS_ALLOWED_SERVERS_HEADER = "X-Mcpfs-Events-Allowed-Servers";
export const MCP_EVENTS_ALLOWED_SKILLS_HEADER = "X-Mcpfs-Events-Allowed-Skills";
export const MCP_EVENTS_ALLOWED_WORKSPACES_HEADER = "X-Mcpfs-Events-Allowed-Workspaces";

export const SEP3415_ERR_INVALID_PARAMS = -32602;
export const SEP3415_ERR_HEADER_MISMATCH = -32020;
export const SEP3415_ERR_NOT_FOUND = -32023;
export const SEP3415_ERR_FORBIDDEN = -32024;
export const SEP3415_ERR_RESOURCE_EXHAUSTED = -32025;
export const SEP3415_ERR_UNSUPPORTED = -32026;
export const SEP3415_ERR_CALLBACK_ENDPOINT = -32027;

export const MAX_SEP3415_SUBSCRIPTIONS_PER_ACCOUNT = 32;
export const SEP3415_DEFAULT_TTL_MS = 86_400_000;
export const SEP3415_MIN_TTL_MS = 60_000;
export const SEP3415_SECRET_GRACE_WINDOW_MS = 5 * 60_000;
export const SEP3415_DELIVERY_BACKOFF_MS: readonly number[] = [
  5_000,
  30_000,
  120_000,
  300_000,
  450_000,
];
export const SEP3415_MAX_DELIVERY_ATTEMPTS = 5;
export const SEP3415_MAX_RETRY_AFTER_MS = 10 * 60_000;
export const SEP3415_DEFAULT_POLL_MAX_EVENTS = 50;
export const SEP3415_MAX_POLL_EVENTS = 200;
export const SEP3415_DEFAULT_NEXT_POLL_MS = 15_000;
export const SEP3415_MAX_REPLAY_QUEUE = 100;

const SEP3415_ERR_METHOD_NOT_FOUND = -32601;
const SEP3415_SECRET_PURPOSE = "sep3415-webhook-secret-v1";
const STANDARD_WEBHOOK_SECRET_RE = /^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/;
const CURSOR_SEQ_RE = /^seq:(\d+)$/;
const DEFAULT_MAX_SIGNATURE_SKEW_SEC = 300;
const WELL_KNOWN_TIMEOUT_MS = 3_000;
const DELIVERY_TIMEOUT_MS = 5_000;
const DEFAULT_DELIVERY_BATCH_SIZE = 25;
const ABANDONED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const WELL_KNOWN_PATH = "/.well-known/mcp-webhook-receiver.json";

const encoder = new TextEncoder();

export type Sep3415EventDeliveryMode = "poll" | "push" | "webhook";

export interface Sep3415EventType {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly delivery: readonly Sep3415EventDeliveryMode[];
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly payloadSchema: Readonly<Record<string, unknown>>;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

export interface Sep3415EventOccurrence {
  readonly eventId: string;
  readonly name: string;
  readonly timestamp: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly cursor?: string | null;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

export type Sep3415WebhookErrorCategory =
  | "connection_refused"
  | "timeout"
  | "tls_error"
  | "http_4xx"
  | "http_5xx"
  | "challenge_failed"
  | "stored_event_missing";

export interface Sep3415DeliveryStatus {
  readonly active: boolean;
  readonly lastDeliveryAt?: string;
  readonly lastError: Sep3415WebhookErrorCategory | null;
  readonly failedSince?: string;
  readonly throttled?: boolean;
  readonly retryAfterMs?: number;
}

export class Sep3415EventsError extends Error {
  readonly code: number;
  readonly data?: Record<string, unknown>;

  constructor(code: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.name = "Sep3415EventsError";
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

export const SEP3415_EVENT_TYPES: readonly Sep3415EventType[] = [
  {
    name: "upstream.event",
    title: "Upstream Webhook Event",
    description: "Fires when an upstream MCP server or connector delivers a webhook event",
    delivery: ["webhook", "poll"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        server: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific upstream server name",
        },
        eventType: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific upstream event type",
        },
        uriPrefix: {
          type: "string",
          minLength: 1,
          description: "Filter to events whose resource URI starts with this prefix",
        },
      },
    },
    payloadSchema: {
      type: "object",
      required: ["server", "subscriptionId", "eventType", "payload"],
      properties: {
        server: { type: "string" },
        subscriptionId: { type: "string" },
        eventType: { type: "string" },
        deliveryId: { type: "string" },
        uri: { type: "string" },
        payload: { type: "object" },
      },
    },
  },
  {
    name: "resource.changed",
    title: "Resource Changed",
    description:
      "Fires when a file or resource in skills, a workspace, or an upstream server is created, updated, or deleted",
    delivery: ["webhook", "poll"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        scope: {
          type: "string",
          enum: ["skills", "workspace", "upstream"],
          description: "Filter by resource scope",
        },
        server: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific upstream server name",
        },
        workspace: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific workspace name",
        },
        uriPrefix: {
          type: "string",
          minLength: 1,
          description: "Filter to resources whose URI starts with this prefix",
        },
        pathPrefix: {
          type: "string",
          minLength: 1,
          description: "Filter to resources whose path starts with this prefix",
        },
        effect: {
          type: "string",
          enum: ["created", "updated", "deleted"],
          description: "Filter by change effect",
        },
      },
    },
    payloadSchema: {
      type: "object",
      required: ["scope", "path", "uri", "effect"],
      properties: {
        scope: { type: "string", enum: ["skills", "workspace", "upstream"] },
        server: { type: "string" },
        workspace: { type: "string" },
        path: { type: "string" },
        uri: { type: "string" },
        effect: { type: "string", enum: ["created", "updated", "deleted"] },
        revision: { type: "string" },
        previousRevision: { type: "string" },
        commit: { type: "string" },
      },
    },
  },
  {
    name: "server.changed",
    title: "Server Changed",
    description:
      "Fires when a mounted MCP server is added, updated, deleted, synced, or has its OAuth state updated",
    delivery: ["webhook", "poll"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        server: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific server name",
        },
        effect: {
          type: "string",
          enum: ["upserted", "deleted", "synced", "oauth_updated"],
          description: "Filter by server change effect",
        },
      },
    },
    payloadSchema: {
      type: "object",
      required: ["effect"],
      properties: {
        server: { type: "string" },
        effect: { type: "string", enum: ["upserted", "deleted", "synced", "oauth_updated"] },
      },
    },
  },
  {
    name: "elicitation.requested",
    title: "Elicitation Requested",
    description: "Fires when an upstream tool call requests human confirmation or structured input",
    delivery: ["webhook", "poll"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        server: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific upstream server name",
        },
        tool: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific tool name",
        },
        mode: {
          type: "string",
          enum: ["form", "url"],
          description: "Filter by elicitation mode",
        },
      },
    },
    payloadSchema: {
      type: "object",
      required: ["id", "server", "tool", "mode", "message", "expiresAt"],
      properties: {
        id: { type: "string" },
        server: { type: "string" },
        tool: { type: "string" },
        mode: { type: "string", enum: ["form", "url"] },
        message: { type: "string" },
        requestedSchema: { type: "object" },
        url: { type: "string" },
        expiresAt: { type: "string", format: "date-time" },
      },
    },
  },
  {
    name: "elicitation.resolved",
    title: "Elicitation Resolved",
    description:
      "Fires when a pending elicitation request is accepted, declined, cancelled, or times out",
    delivery: ["webhook", "poll"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        server: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific upstream server name",
        },
        tool: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific tool name",
        },
        action: {
          type: "string",
          enum: ["accept", "decline", "cancel", "timeout"],
          description: "Filter by resolution action",
        },
      },
    },
    payloadSchema: {
      type: "object",
      required: ["id", "server", "tool", "action"],
      properties: {
        id: { type: "string" },
        server: { type: "string" },
        tool: { type: "string" },
        action: { type: "string", enum: ["accept", "decline", "cancel", "timeout"] },
      },
    },
  },
  {
    name: "workspace.changed",
    title: "Workspace Changed",
    description: "Fires when a workspace is created or deleted",
    delivery: ["webhook", "poll"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        workspace: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific workspace name",
        },
        effect: {
          type: "string",
          enum: ["created", "deleted"],
          description: "Filter by workspace change effect",
        },
      },
    },
    payloadSchema: {
      type: "object",
      required: ["workspace", "effect"],
      properties: {
        workspace: { type: "string" },
        effect: { type: "string", enum: ["created", "deleted"] },
      },
    },
  },
  {
    name: "activity.recorded",
    title: "Activity Recorded",
    description: "Fires when a tool invocation completes against an upstream MCP server",
    delivery: ["webhook", "poll"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        server: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific server name",
        },
        tool: {
          type: "string",
          minLength: 1,
          description: "Filter to a specific tool name",
        },
        status: {
          type: "string",
          enum: ["ok", "error"],
          description: "Filter by execution status",
        },
      },
    },
    payloadSchema: {
      type: "object",
      required: ["server", "tool", "status"],
      properties: {
        server: { type: "string" },
        tool: { type: "string" },
        status: { type: "string", enum: ["ok", "error"] },
      },
    },
  },
];

type Sep3415EventName =
  | "upstream.event"
  | "resource.changed"
  | "server.changed"
  | "elicitation.requested"
  | "elicitation.resolved"
  | "workspace.changed"
  | "activity.recorded";

const EVENT_TYPE_BY_NAME: ReadonlyMap<string, Sep3415EventType> = new Map(
  SEP3415_EVENT_TYPES.map((t) => [t.name, t]),
);

const EVENT_TOPIC_BY_NAME: Readonly<Record<Sep3415EventName, AccountEventTopic>> = {
  "upstream.event": "upstream",
  "resource.changed": "resources",
  "server.changed": "servers",
  "elicitation.requested": "elicitations",
  "elicitation.resolved": "elicitations",
  "workspace.changed": "workspaces",
  "activity.recorded": "activity",
};

const VALID_ERROR_CATEGORIES: ReadonlySet<string> = new Set<Sep3415WebhookErrorCategory>([
  "connection_refused",
  "timeout",
  "tls_error",
  "http_4xx",
  "http_5xx",
  "challenge_failed",
  "stored_event_missing",
]);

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

type McpEventSubscriptionRow = {
  [key: string]: SqlStorageValue;
  readonly id: string;
  readonly principal: string;
  readonly user_id: string;
  readonly callback_url: string;
  readonly event_name: string;
  readonly canonical_args_json: string;
  readonly secret_enc: string;
  readonly prev_secret_enc: string | null;
  readonly prev_secret_expires_at_ms: number | null;
  readonly allowed_servers_json: string | null;
  readonly allowed_skills_json: string | null;
  readonly allowed_workspaces_json: string | null;
  readonly active: number;
  readonly expires_at_ms: number | null;
  readonly watermark_seq: number;
  readonly last_delivery_at: string | null;
  readonly last_error_category: string | null;
  readonly failed_since: string | null;
  readonly consecutive_failures: number;
  readonly created_at: string;
  readonly updated_at: string;
};

type McpEventDeliveryRow = {
  [key: string]: SqlStorageValue;
  readonly id: string;
  readonly subscription_id: string;
  readonly event_seq: number;
  readonly event_id: string;
  readonly status: string;
  readonly attempts: number;
  readonly next_attempt_at_ms: number;
  readonly last_status: number | null;
  readonly last_error_category: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
};

type CountRow = {
  [key: string]: SqlStorageValue;
  readonly count: number;
};

type MinMaxValRow = {
  [key: string]: SqlStorageValue;
  readonly val: number | null;
};

type IdRow = {
  [key: string]: SqlStorageValue;
  readonly id: string;
};

const SUB_COLUMNS = `
  id, principal, user_id, callback_url, event_name, canonical_args_json,
  secret_enc, prev_secret_enc, prev_secret_expires_at_ms,
  allowed_servers_json, allowed_skills_json, allowed_workspaces_json,
  active, expires_at_ms, watermark_seq, last_delivery_at,
  last_error_category, failed_since, consecutive_failures, created_at, updated_at
`;

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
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

function constantTimeEqualStrings(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

function isSep3415EventName(value: string): value is Sep3415EventName {
  return EVENT_TYPE_BY_NAME.has(value);
}

function parseErrorCategory(raw: string | null): Sep3415WebhookErrorCategory | null {
  if (raw === null || !VALID_ERROR_CATEGORIES.has(raw)) return null;
  switch (raw) {
    case "connection_refused":
    case "timeout":
    case "tls_error":
    case "http_4xx":
    case "http_5xx":
    case "challenge_failed":
    case "stored_event_missing":
      return raw;
    default:
      return null;
  }
}

export function validateStandardWebhookSecret(secret: string): Uint8Array {
  if (typeof secret !== "string" || !STANDARD_WEBHOOK_SECRET_RE.test(secret)) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "delivery.secret must match whsec_<base64 of 24..64 bytes>",
    );
  }
  const rawB64 = secret.slice("whsec_".length);
  const b64 = rawB64.length % 4 === 0 ? rawB64 : `${rawB64}${"=".repeat(4 - (rawB64.length % 4))}`;
  let decoded: Uint8Array;
  try {
    decoded = base64Decode(b64);
  } catch {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "delivery.secret base64 decoding failed",
    );
  }
  if (decoded.byteLength < 24 || decoded.byteLength > 64 || base64Encode(decoded) !== b64) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "delivery.secret must decode to 24..64 bytes",
    );
  }
  return decoded;
}

async function computeSingleV1Signature(
  secretBytes: Uint8Array,
  signingInput: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBufferView(secretBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, signingInput);
  return `v1,${base64Encode(new Uint8Array(sigBuf))}`;
}

export async function signStandardWebhook(
  secrets: readonly string[],
  webhookId: string,
  timestampSec: number,
  rawBody: string,
): Promise<string> {
  if (secrets.length === 0) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "At least one signing secret is required",
    );
  }
  const decodedSecrets = secrets.map((s) => validateStandardWebhookSecret(s));
  const signingInput = toArrayBufferView(
    encoder.encode(`${webhookId}.${timestampSec}.${rawBody}`),
  );
  const sigs = await Promise.all(
    decodedSecrets.map((bytes) => computeSingleV1Signature(bytes, signingInput)),
  );
  return sigs.join(" ");
}

export async function verifyStandardWebhook(params: {
  readonly secrets: readonly string[];
  readonly webhookId: string;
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
  if (!params.signatureHeader || params.secrets.length === 0) {
    return false;
  }
  const candidates = params.signatureHeader
    .trim()
    .split(/\s+/)
    .filter((token) => token.startsWith("v1,") && token.length > 3);
  if (candidates.length === 0) {
    return false;
  }

  const decodedSecrets: Uint8Array[] = [];
  for (const secret of params.secrets) {
    try {
      decodedSecrets.push(validateStandardWebhookSecret(secret));
    } catch {
      // Ignore malformed candidate secrets during verification.
    }
  }
  if (decodedSecrets.length === 0) {
    return false;
  }

  const signingInput = toArrayBufferView(
    encoder.encode(`${params.webhookId}.${params.timestampSec}.${params.rawBody}`),
  );
  const expectedSigs = await Promise.all(
    decodedSecrets.map((bytes) => computeSingleV1Signature(bytes, signingInput)),
  );

  let matched = false;
  for (const expected of expectedSigs) {
    for (const candidate of candidates) {
      if (constantTimeEqualStrings(expected, candidate)) {
        matched = true;
      }
    }
  }
  return matched;
}

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined ? "null" : canonicalJsonStringify(item),
    );
    return `[${items.join(",")}]`;
  }
  const record = isRecord(value) ? value : {};
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const entryVal = record[key];
    if (entryVal === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJsonStringify(entryVal)}`);
  }
  return `{${pairs.join(",")}}`;
}

export async function deriveSubscriptionId(
  principal: string,
  url: string,
  name: string,
  canonicalArgsJson: string,
): Promise<string> {
  const material = JSON.stringify([principal, url, name, canonicalArgsJson]);
  const digest = await sha256Hex(material);
  return `sub_${digest.slice(0, 24)}`;
}

export function ensureSep3415EventsSchema(sql: SqlExecLike): void {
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
    CREATE TABLE IF NOT EXISTS mcp_event_subscriptions (
      id TEXT PRIMARY KEY,
      principal TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT '',
      callback_url TEXT NOT NULL,
      event_name TEXT NOT NULL,
      canonical_args_json TEXT NOT NULL,
      secret_enc TEXT NOT NULL,
      prev_secret_enc TEXT,
      prev_secret_expires_at_ms INTEGER,
      allowed_servers_json TEXT,
      allowed_skills_json TEXT,
      allowed_workspaces_json TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      expires_at_ms INTEGER,
      watermark_seq INTEGER NOT NULL DEFAULT 0,
      last_delivery_at TEXT,
      last_error_category TEXT,
      failed_since TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_mcp_event_subs_principal ON mcp_event_subscriptions (principal)",
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_mcp_event_subs_event_active ON mcp_event_subscriptions (event_name, active)",
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_mcp_event_subs_expires ON mcp_event_subscriptions (expires_at_ms)",
  );

  sql.exec(`
    CREATE TABLE IF NOT EXISTS mcp_event_verified_endpoints (
      principal TEXT NOT NULL,
      callback_url TEXT NOT NULL,
      method TEXT NOT NULL,
      verified_at_ms INTEGER NOT NULL,
      PRIMARY KEY (principal, callback_url)
    )
  `);

  sql.exec(`
    CREATE TABLE IF NOT EXISTS mcp_event_deliveries (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL,
      event_seq INTEGER NOT NULL,
      event_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at_ms INTEGER NOT NULL,
      last_status INTEGER,
      last_error_category TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_mcp_event_deliveries_status_next ON mcp_event_deliveries (status, next_attempt_at_ms)",
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_mcp_event_deliveries_sub_seq ON mcp_event_deliveries (subscription_id, status, event_seq)",
  );
  sql.exec("CREATE INDEX IF NOT EXISTS idx_mcp_event_deliveries_event_seq ON mcp_event_deliveries (event_seq)");
}

function readSubscriptionById(sql: SqlExecLike, id: string): McpEventSubscriptionRow | null {
  const rows = sql
    .exec<McpEventSubscriptionRow>(
      `SELECT ${SUB_COLUMNS} FROM mcp_event_subscriptions WHERE id = ?`,
      id,
    )
    .toArray();
  return rows[0] ?? null;
}

function queryHeadSeq(sql: SqlExecLike): number {
  const row = sql.exec<MinMaxValRow>("SELECT MAX(seq) AS val FROM account_events").toArray()[0];
  return typeof row?.val === "number" ? row.val : 0;
}

function queryMinRetainedSeq(sql: SqlExecLike): number | null {
  const row = sql.exec<MinMaxValRow>("SELECT MIN(seq) AS val FROM account_events").toArray()[0];
  return typeof row?.val === "number" ? row.val : null;
}

function queryMinPendingSeq(sql: SqlExecLike, subscriptionId: string): number | null {
  const row = sql
    .exec<MinMaxValRow>(
      "SELECT MIN(event_seq) AS val FROM mcp_event_deliveries WHERE subscription_id = ? AND status = 'pending'",
      subscriptionId,
    )
    .toArray()[0];
  return typeof row?.val === "number" ? row.val : null;
}

function queryEarlierPendingSeq(
  sql: SqlExecLike,
  subscriptionId: string,
  eventSeq: number,
): number | null {
  const row = sql
    .exec<MinMaxValRow>(
      `SELECT MIN(event_seq) AS val
       FROM mcp_event_deliveries
       WHERE subscription_id = ? AND status = 'pending' AND event_seq < ?`,
      subscriptionId,
      eventSeq,
    )
    .toArray()[0];
  return typeof row?.val === "number" ? row.val : null;
}

function pruneExpiredSubscriptions(sql: SqlExecLike, nowMs: number): number {
  const expired = sql
    .exec<IdRow>(
      "SELECT id FROM mcp_event_subscriptions WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?",
      nowMs,
    )
    .toArray();
  for (const row of expired) {
    sql.exec("DELETE FROM mcp_event_deliveries WHERE subscription_id = ?", row.id);
    sql.exec("DELETE FROM mcp_event_subscriptions WHERE id = ?", row.id);
  }
  if (expired.length > 0) cleanupQueuedEventPayloads(sql);
  return expired.length;
}

function serializeOptionalScope(scopes: readonly string[] | undefined): string | null {
  return scopes !== undefined ? JSON.stringify(scopes) : null;
}

function buildScopeAttachment(
  id: string,
  topic: AccountEventTopic,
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
    topics: [topic],
    connectedAt,
  };
}

function validateArgsAgainstSchema(
  eventType: Sep3415EventType,
  rawArgs: unknown,
): Record<string, string> {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (!isRecord(rawArgs)) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "Field 'arguments' must be a JSON object",
    );
  }
  const propsRaw = eventType.inputSchema.properties;
  const props = isRecord(propsRaw) ? propsRaw : {};
  const validated: Record<string, string> = {};

  for (const [key, val] of Object.entries(rawArgs)) {
    if (val === undefined) continue;
    const propSchema = props[key];
    if (!isRecord(propSchema)) {
      throw new Sep3415EventsError(
        SEP3415_ERR_INVALID_PARAMS,
        `Unknown argument "${key}" for event "${eventType.name}"`,
      );
    }
    if (typeof val !== "string" || val.length === 0) {
      throw new Sep3415EventsError(
        SEP3415_ERR_INVALID_PARAMS,
        `Argument "${key}" must be a non-empty string`,
      );
    }
    if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(val)) {
      throw new Sep3415EventsError(
        SEP3415_ERR_INVALID_PARAMS,
        `Argument "${key}" has invalid value "${val}"`,
      );
    }
    validated[key] = val;
  }
  return validated;
}

function assertCallerScopesForEventArgs(
  name: Sep3415EventName,
  args: Readonly<Record<string, string>>,
  scopes: EventTokenScopes,
): void {
  if (args.server !== undefined && scopes.allowedServers !== undefined) {
    if (!scopes.allowedServers.includes(args.server)) {
      throw new Sep3415EventsError(
        SEP3415_ERR_FORBIDDEN,
        `Principal is not authorized for server "${args.server}"`,
      );
    }
  }
  if (args.workspace !== undefined && !isWorkspaceAllowed(scopes.allowedWorkspaces, args.workspace)) {
    throw new Sep3415EventsError(
      SEP3415_ERR_FORBIDDEN,
      `Principal is not authorized for workspace "${args.workspace}"`,
    );
  }
  if (
    name === "resource.changed" &&
    args.scope === "skills" &&
    args.pathPrefix !== undefined &&
    scopes.allowedSkills !== undefined
  ) {
    const skillName = extractSkillNameFromPath(args.pathPrefix);
    if (skillName !== null && !isSkillPathAllowed(scopes.allowedSkills, args.pathPrefix)) {
      throw new Sep3415EventsError(
        SEP3415_ERR_FORBIDDEN,
        `Principal is not authorized for skill path "${args.pathPrefix}"`,
      );
    }
  }
}

function parseCursorSeq(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "Field 'cursor' must be a string or null",
    );
  }
  const match = CURSOR_SEQ_RE.exec(raw);
  const digits = match?.[1];
  if (!digits) {
    throw new Sep3415EventsError(SEP3415_ERR_INVALID_PARAMS, `Invalid cursor "${raw}"`);
  }
  const seq = Number(digits);
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Sep3415EventsError(SEP3415_ERR_INVALID_PARAMS, `Invalid cursor "${raw}"`);
  }
  return seq;
}

function parseOptionalNonNegativeInt(raw: unknown, fieldName: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      `Field '${fieldName}' must be a non-negative integer`,
    );
  }
  return raw;
}

function parseOptionalPositiveInt(raw: unknown, fieldName: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      `Field '${fieldName}' must be a positive integer`,
    );
  }
  return raw;
}

function resolveRequestedTtlExpiry(rawTtl: unknown, nowMs: number): number | null {
  if (rawTtl === undefined) {
    return nowMs + SEP3415_DEFAULT_TTL_MS;
  }
  if (rawTtl === null) {
    return null;
  }
  if (typeof rawTtl !== "number" || !Number.isFinite(rawTtl) || rawTtl <= 0) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "Field 'ttlMs' must be a positive number or null",
    );
  }
  const grantedMs = Math.max(SEP3415_MIN_TTL_MS, Math.floor(rawTtl));
  return nowMs + grantedMs;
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
    parsed.type === "upstream.event" &&
    parsed.topic === "upstream" &&
    typeof parsed.server === "string" &&
    typeof parsed.subscriptionId === "string" &&
    typeof parsed.eventType === "string" &&
    isRecord(parsed.payload)
  ) {
    const display = sanitizeEventDisplayMetadata(parsed.display);
    return {
      type: "upstream.event",
      topic: "upstream",
      at: parsed.at,
      server: parsed.server,
      subscriptionId: parsed.subscriptionId,
      eventType: parsed.eventType,
      ...(typeof parsed.deliveryId === "string" ? { deliveryId: parsed.deliveryId } : {}),
      ...(typeof parsed.uri === "string" ? { uri: parsed.uri } : {}),
      ...(display !== undefined ? { display } : {}),
      payload: parsed.payload,
    };
  }
  if (
    parsed.type === "server.changed" &&
    parsed.topic === "servers" &&
    (parsed.effect === "upserted" ||
      parsed.effect === "deleted" ||
      parsed.effect === "synced" ||
      parsed.effect === "oauth_updated")
  ) {
    return {
      type: "server.changed",
      topic: "servers",
      at: parsed.at,
      ...(typeof parsed.server === "string" ? { server: parsed.server } : {}),
      effect: parsed.effect,
    };
  }
  if (
    parsed.type === "workspace.changed" &&
    parsed.topic === "workspaces" &&
    typeof parsed.workspace === "string" &&
    (parsed.effect === "created" || parsed.effect === "deleted")
  ) {
    return {
      type: "workspace.changed",
      topic: "workspaces",
      at: parsed.at,
      workspace: parsed.workspace,
      effect: parsed.effect,
    };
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
  return null;
}

function buildSep3415EventDisplay(event: AccountEvent): EventDisplayMetadata | undefined {
  switch (event.type) {
    case "upstream.event": {
      if (event.display !== undefined) {
        return sanitizeEventDisplayMetadata(event.display);
      }
      return sanitizeEventDisplayMetadata({
        title: `${event.server}: ${event.eventType}`,
        ...(event.uri !== undefined ? { detail: event.uri } : {}),
        tone: "info",
        icon: "bolt",
      });
    }
    case "server.changed": {
      const title =
        event.effect === "synced"
          ? "Tools synced"
          : event.effect === "upserted"
            ? "Server connected"
            : event.effect === "deleted"
              ? "Server removed"
              : "Server signed in";
      const tone =
        event.effect === "upserted" || event.effect === "oauth_updated"
          ? "success"
          : event.effect === "deleted"
            ? "neutral"
            : "info";
      const icon = event.effect === "upserted" || event.effect === "oauth_updated" ? "check" : "bolt";
      return sanitizeEventDisplayMetadata({
        title,
        ...(event.server !== undefined ? { detail: event.server } : {}),
        tone,
        icon,
      });
    }
    case "resource.changed": {
      const title =
        event.effect === "created"
          ? "Resource created"
          : event.effect === "deleted"
            ? "Resource deleted"
            : "Resource updated";
      const detail = event.server ?? event.workspace ?? event.path;
      return sanitizeEventDisplayMetadata({
        title,
        ...(detail ? { detail } : {}),
        tone: event.effect === "deleted" ? "neutral" : "info",
        icon: "doc",
      });
    }
    case "workspace.changed":
      return sanitizeEventDisplayMetadata({
        title: event.effect === "created" ? "Workspace created" : "Workspace deleted",
        detail: event.workspace,
        tone: event.effect === "created" ? "success" : "neutral",
        icon: "folder",
      });
    case "elicitation.requested":
      return sanitizeEventDisplayMetadata({
        title: "Approval requested",
        detail: event.server,
        tone: "warning",
        icon: "bell",
      });
    case "elicitation.resolved":
      return sanitizeEventDisplayMetadata({
        title:
          event.action === "accept"
            ? "Approval accepted"
            : event.action === "timeout"
              ? "Approval timed out"
              : "Approval declined",
        detail: event.server,
        tone: event.action === "accept" ? "success" : "neutral",
        icon: event.action === "accept" ? "check" : "bell",
      });
    case "activity.recorded":
      return sanitizeEventDisplayMetadata({
        title: `${event.server}.${event.tool}`,
        detail: event.status,
        tone: event.status === "ok" ? "success" : "danger",
        icon: event.status === "ok" ? "check" : "warning",
      });
    default:
      return undefined;
  }
}

function buildSep3415EventMeta(event: AccountEvent): Readonly<Record<string, unknown>> | undefined {
  const display = buildSep3415EventDisplay(event);
  if (!display) return undefined;
  return { [EVENT_DISPLAY_META_KEY]: display };
}

function extractSep3415EventData(event: AccountEvent): Record<string, unknown> {
  switch (event.type) {
    case "upstream.event":
      return {
        server: event.server,
        subscriptionId: event.subscriptionId,
        eventType: event.eventType,
        ...(event.deliveryId !== undefined ? { deliveryId: event.deliveryId } : {}),
        ...(event.uri !== undefined ? { uri: event.uri } : {}),
        payload: event.payload,
      };
    case "resource.changed":
      return {
        scope: event.scope,
        ...(event.server !== undefined ? { server: event.server } : {}),
        ...(event.workspace !== undefined ? { workspace: event.workspace } : {}),
        path: event.path,
        uri: event.uri,
        effect: event.effect,
        ...(event.revision !== undefined ? { revision: event.revision } : {}),
        ...(event.previousRevision !== undefined
          ? { previousRevision: event.previousRevision }
          : {}),
        ...(event.commit !== undefined ? { commit: event.commit } : {}),
      };
    case "server.changed":
      return {
        ...(event.server !== undefined ? { server: event.server } : {}),
        effect: event.effect,
      };
    case "elicitation.requested":
      return {
        id: event.id,
        server: event.server,
        tool: event.tool,
        mode: event.mode,
        message: event.message,
        ...(event.requestedSchema !== undefined ? { requestedSchema: event.requestedSchema } : {}),
        ...(event.url !== undefined ? { url: event.url } : {}),
        expiresAt: event.expiresAt,
      };
    case "elicitation.resolved":
      return {
        id: event.id,
        server: event.server,
        tool: event.tool,
        action: event.action,
      };
    case "workspace.changed":
      return {
        workspace: event.workspace,
        effect: event.effect,
      };
    case "activity.recorded":
      return {
        server: event.server,
        tool: event.tool,
        status: event.status,
      };
    default:
      return {};
  }
}

function matchesSep3415Args(
  eventName: Sep3415EventName,
  args: Readonly<Record<string, string>>,
  event: AccountEvent,
): boolean {
  if (event.type !== eventName) return false;
  switch (event.type) {
    case "upstream.event":
      if (args.server !== undefined && event.server !== args.server) return false;
      if (args.eventType !== undefined && event.eventType !== args.eventType) return false;
      if (args.uriPrefix !== undefined && !(event.uri?.startsWith(args.uriPrefix) ?? false)) {
        return false;
      }
      return true;
    case "resource.changed":
      if (args.scope !== undefined && event.scope !== args.scope) return false;
      if (args.server !== undefined && event.server !== args.server) return false;
      if (args.workspace !== undefined && event.workspace !== args.workspace) return false;
      if (args.uriPrefix !== undefined && !event.uri.startsWith(args.uriPrefix)) return false;
      if (args.pathPrefix !== undefined && !event.path.startsWith(args.pathPrefix)) return false;
      if (args.effect !== undefined && event.effect !== args.effect) return false;
      return true;
    case "server.changed":
      if (args.server !== undefined && event.server !== args.server) return false;
      if (args.effect !== undefined && event.effect !== args.effect) return false;
      return true;
    case "elicitation.requested":
      if (args.server !== undefined && event.server !== args.server) return false;
      if (args.tool !== undefined && event.tool !== args.tool) return false;
      if (args.mode !== undefined && event.mode !== args.mode) return false;
      return true;
    case "elicitation.resolved":
      if (args.server !== undefined && event.server !== args.server) return false;
      if (args.tool !== undefined && event.tool !== args.tool) return false;
      if (args.action !== undefined && event.action !== args.action) return false;
      return true;
    case "workspace.changed":
      if (args.workspace !== undefined && event.workspace !== args.workspace) return false;
      if (args.effect !== undefined && event.effect !== args.effect) return false;
      return true;
    case "activity.recorded":
      if (args.server !== undefined && event.server !== args.server) return false;
      if (args.tool !== undefined && event.tool !== args.tool) return false;
      if (args.status !== undefined && event.status !== args.status) return false;
      return true;
    default:
      return false;
  }
}

function parseStoredCanonicalArgs(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function categorizeFetchError(err: unknown): Sep3415WebhookErrorCategory {
  if (err instanceof Error) {
    const combined = `${err.name} ${err.message}`;
    if (err.name === "TimeoutError" || err.name === "AbortError" || /timeout|timed out|abort/i.test(combined)) {
      return "timeout";
    }
    if (/tls|ssl|cert|certificate|handshake|x509/i.test(combined)) {
      return "tls_error";
    }
  }
  return "connection_refused";
}

function categorizeHttpStatus(status: number): Sep3415WebhookErrorCategory {
  return status >= 500 ? "http_5xx" : "http_4xx";
}

function matchesReceiverPrefix(pathname: string, prefix: string): boolean {
  if (!prefix.startsWith("/")) return false;
  if (pathname === prefix) return true;
  if (prefix.endsWith("/")) return pathname.startsWith(prefix);
  return pathname.startsWith(`${prefix}/`);
}

async function tryVerifyViaWellKnown(params: {
  readonly parsedUrl: URL;
  readonly fetchImpl: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
}): Promise<boolean> {
  const wellKnownUrl = `${params.parsedUrl.origin}${WELL_KNOWN_PATH}`;
  try {
    validateEventCallbackUrl(wellKnownUrl, { allowLoopbackHttp: params.allowLoopbackHttp });
  } catch {
    return false;
  }
  const { fetchImpl } = params;
  let res: Response;
  try {
    res = await fetchImpl(wellKnownUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(WELL_KNOWN_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    console.warn(
      "[sep3415] well-known fetch failed",
      JSON.stringify({
        origin: params.parsedUrl.origin,
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      }),
    );
    return false;
  }
  if (res.status < 200 || res.status >= 300) {
    await res.body?.cancel().catch(() => undefined);
    return false;
  }
  let doc: unknown;
  try {
    doc = await res.json();
  } catch {
    return false;
  }
  if (!isRecord(doc) || !Array.isArray(doc.receivers)) {
    return false;
  }
  return doc.receivers.some(
    (item) => typeof item === "string" && matchesReceiverPrefix(params.parsedUrl.pathname, item),
  );
}

async function verifyViaChallengePost(params: {
  readonly callbackUrl: string;
  readonly subscriptionId: string;
  readonly secret: string;
  readonly nowMs: number;
  readonly fetchImpl: typeof fetch;
}): Promise<void> {
  const challenge = generatePrefixedHexToken("ch_", 24);
  const webhookId = generatePrefixedHexToken("msg_verification_", 12);
  const timestampSec = Math.floor(params.nowMs / 1000);
  const rawBody = JSON.stringify({ type: "verification", challenge });
  const signature = await signStandardWebhook([params.secret], webhookId, timestampSec, rawBody);

  const { fetchImpl } = params;
  let res: Response;
  try {
    res = await fetchImpl(params.callbackUrl, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestampSec),
        "webhook-signature": signature,
        "X-MCP-Subscription-Id": params.subscriptionId,
      },
      body: rawBody,
    });
  } catch (err) {
    console.warn(
      "[sep3415] challenge fetch failed",
      JSON.stringify({
        origin: new URL(params.callbackUrl).origin,
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      }),
    );
    throw new Sep3415EventsError(
      SEP3415_ERR_CALLBACK_ENDPOINT,
      "Callback endpoint verification request failed",
      { reason: categorizeFetchError(err) },
    );
  }

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    throw new Sep3415EventsError(
      SEP3415_ERR_CALLBACK_ENDPOINT,
      "Callback endpoint rejected verification due to redirect",
      { reason: "challenge_failed" },
    );
  }
  if (res.status >= 400) {
    await res.body?.cancel().catch(() => undefined);
    throw new Sep3415EventsError(
      SEP3415_ERR_CALLBACK_ENDPOINT,
      "Callback endpoint returned an error during verification",
      { reason: categorizeHttpStatus(res.status) },
    );
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new Sep3415EventsError(
      SEP3415_ERR_CALLBACK_ENDPOINT,
      "Callback endpoint returned invalid verification response",
      { reason: "challenge_failed" },
    );
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.challenge !== "string" ||
    !constantTimeEqualStrings(parsed.challenge, challenge)
  ) {
    throw new Sep3415EventsError(
      SEP3415_ERR_CALLBACK_ENDPOINT,
      "Callback endpoint failed verification challenge",
      { reason: "challenge_failed" },
    );
  }
}

async function ensureEndpointVerified(params: {
  readonly sql: SqlExecLike;
  readonly principal: string;
  readonly callbackUrl: string;
  readonly parsedUrl: URL;
  readonly subscriptionId: string;
  readonly secret: string;
  readonly nowMs: number;
  readonly fetchImpl: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
}): Promise<void> {
  const existing = params.sql
    .exec<CountRow>(
      "SELECT COUNT(*) AS count FROM mcp_event_verified_endpoints WHERE principal = ? AND callback_url = ?",
      params.principal,
      params.callbackUrl,
    )
    .toArray()[0];
  if ((existing?.count ?? 0) > 0) {
    return;
  }

  const verifiedByWellKnown = await tryVerifyViaWellKnown({
    parsedUrl: params.parsedUrl,
    fetchImpl: params.fetchImpl,
    allowLoopbackHttp: params.allowLoopbackHttp,
  });
  if (verifiedByWellKnown) {
    params.sql.exec(
      `INSERT OR REPLACE INTO mcp_event_verified_endpoints
         (principal, callback_url, method, verified_at_ms)
       VALUES (?, ?, 'well_known', ?)`,
      params.principal,
      params.callbackUrl,
      params.nowMs,
    );
    return;
  }

  await verifyViaChallengePost({
    callbackUrl: params.callbackUrl,
    subscriptionId: params.subscriptionId,
    secret: params.secret,
    nowMs: params.nowMs,
    fetchImpl: params.fetchImpl,
  });
  params.sql.exec(
    `INSERT OR REPLACE INTO mcp_event_verified_endpoints
       (principal, callback_url, method, verified_at_ms)
     VALUES (?, ?, 'challenge', ?)`,
    params.principal,
    params.callbackUrl,
    params.nowMs,
  );
}

async function encryptSep3415Secret(params: {
  readonly env: unknown;
  readonly origin: string;
  readonly accountId: string;
  readonly subscriptionId: string;
  readonly secret: string;
}): Promise<string> {
  const masterKey = resolveMasterKeyForEnv(params.env, params.origin);
  return encryptJsonEnvelope({
    payload: { secret: params.secret },
    purpose: SEP3415_SECRET_PURPOSE,
    accountId: params.accountId,
    serverName: params.subscriptionId,
    masterKeyMaterial: masterKey,
  });
}

async function decryptSep3415Secret(params: {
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
      purpose: SEP3415_SECRET_PURPOSE,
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

function handleEventsList(rpcParams: Record<string, unknown>): Record<string, unknown> {
  if (
    rpcParams.cursor !== undefined &&
    rpcParams.cursor !== null &&
    typeof rpcParams.cursor !== "string"
  ) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "Field 'cursor' must be a string or null",
    );
  }
  return {
    resultType: "complete",
    events: SEP3415_EVENT_TYPES,
  };
}

function handleEventsPoll(params: {
  readonly sql: SqlExecLike;
  readonly scopes: EventTokenScopes;
  readonly rpcParams: Record<string, unknown>;
  readonly nowMs: number;
}): Record<string, unknown> {
  const { sql, scopes, rpcParams, nowMs } = params;
  const name = rpcParams.name;
  if (typeof name !== "string" || name.length === 0) {
    throw new Sep3415EventsError(SEP3415_ERR_INVALID_PARAMS, "Field 'name' must be a non-empty string");
  }
  const eventType = EVENT_TYPE_BY_NAME.get(name);
  if (!eventType || !isSep3415EventName(name)) {
    throw new Sep3415EventsError(SEP3415_ERR_NOT_FOUND, `Unknown event type "${name}"`, {
      kind: "event",
    });
  }
  const args = validateArgsAgainstSchema(eventType, rpcParams.arguments);
  assertCallerScopesForEventArgs(name, args, scopes);

  const afterSeq = parseCursorSeq(rpcParams.cursor);
  const maxAgeMs = parseOptionalNonNegativeInt(rpcParams.maxAgeMs, "maxAgeMs");
  const rawMaxEvents = parseOptionalPositiveInt(rpcParams.maxEvents, "maxEvents");
  const maxEvents = Math.min(rawMaxEvents ?? SEP3415_DEFAULT_POLL_MAX_EVENTS, SEP3415_MAX_POLL_EVENTS);

  const headSeq = queryHeadSeq(sql);
  if (afterSeq === null) {
    return {
      resultType: "complete",
      events: [],
      cursor: `seq:${headSeq}`,
      truncated: false,
      hasMore: false,
      nextPollMs: SEP3415_DEFAULT_NEXT_POLL_MS,
    };
  }

  if (afterSeq > headSeq) {
    return {
      resultType: "complete",
      events: [],
      cursor: `seq:${headSeq}`,
      truncated: true,
      hasMore: false,
      nextPollMs: SEP3415_DEFAULT_NEXT_POLL_MS,
    };
  }

  const minRetainedSeq = queryMinRetainedSeq(sql);
  let truncated = minRetainedSeq !== null && afterSeq < minRetainedSeq - 1;
  const cutoffMs = maxAgeMs !== undefined ? nowMs - maxAgeMs : null;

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

  const scopeAttachment = buildScopeAttachment("poll", EVENT_TOPIC_BY_NAME[name], scopes, "");
  const matched: Array<{ readonly seq: number; readonly occurrence: Sep3415EventOccurrence }> = [];

  for (const row of rows) {
    if (cutoffMs !== null && row.occurred_at_ms < cutoffMs) {
      truncated = true;
      continue;
    }
    const event = parseStoredAccountEvent(row.event_json);
    if (!event || !matchesSep3415Args(name, args, event)) continue;
    if (!canDeliverEventToAttachment(event, scopeAttachment)) continue;
    const meta = buildSep3415EventMeta(event);
    matched.push({
      seq: row.seq,
      occurrence: {
        eventId: row.id,
        name: event.type,
        timestamp: row.occurred_at,
        data: extractSep3415EventData(event),
        ...(meta !== undefined ? { _meta: meta } : {}),
      },
    });
    if (matched.length > maxEvents) break;
  }

  const hasMore = matched.length > maxEvents;
  const page = hasMore ? matched.slice(0, maxEvents) : matched;
  const nextSeq = hasMore
    ? (page[page.length - 1]?.seq ?? afterSeq)
    : Math.max(afterSeq, headSeq);

  return {
    resultType: "complete",
    events: page.map((item) => item.occurrence),
    cursor: `seq:${nextSeq}`,
    truncated,
    hasMore,
    nextPollMs: SEP3415_DEFAULT_NEXT_POLL_MS,
  };
}

function buildDeliveryStatus(row: McpEventSubscriptionRow): Sep3415DeliveryStatus {
  const lastError = parseErrorCategory(row.last_error_category);
  return {
    active: row.active !== 0,
    ...(row.last_delivery_at !== null ? { lastDeliveryAt: row.last_delivery_at } : {}),
    lastError,
    ...(row.failed_since !== null ? { failedSince: row.failed_since } : {}),
  };
}

function parseSubscribeDeliveryInput(
  rawDelivery: unknown,
  allowLoopbackHttp?: boolean,
): { readonly parsedUrl: URL; readonly callbackUrl: string; readonly secret: string } {
  if (!isRecord(rawDelivery)) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "Field 'delivery' must be a JSON object",
    );
  }
  if (typeof rawDelivery.mode !== "string") {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "Field 'delivery.mode' must be a string",
    );
  }
  if (rawDelivery.mode !== "webhook") {
    throw new Sep3415EventsError(
      SEP3415_ERR_UNSUPPORTED,
      `Delivery mode "${rawDelivery.mode}" is not supported for events/subscribe`,
      { feature: "deliveryMode", value: rawDelivery.mode },
    );
  }
  if (typeof rawDelivery.url !== "string" || rawDelivery.url.trim().length === 0) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "Field 'delivery.url' must be a non-empty https:// URL",
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = validateEventCallbackUrl(rawDelivery.url, { allowLoopbackHttp });
  } catch (err) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      err instanceof Error ? err.message : "Invalid delivery.url",
    );
  }
  if (typeof rawDelivery.secret !== "string") {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "Field 'delivery.secret' is required",
    );
  }
  validateStandardWebhookSecret(rawDelivery.secret);
  return {
    parsedUrl,
    callbackUrl: parsedUrl.toString(),
    secret: rawDelivery.secret,
  };
}

function queueReplayEventsForNewSubscription(params: {
  readonly sql: SqlExecLike;
  readonly subscriptionId: string;
  readonly eventName: Sep3415EventName;
  readonly args: Readonly<Record<string, string>>;
  readonly scopes: EventTokenScopes;
  readonly afterSeq: number;
  readonly maxAgeMs: number | undefined;
  readonly headSeq: number;
  readonly nowMs: number;
}): { readonly watermarkSeq: number; readonly truncated: boolean; readonly queued: number } {
  const { sql, subscriptionId, eventName, args, scopes, afterSeq, maxAgeMs, headSeq, nowMs } = params;
  if (afterSeq > headSeq) {
    return { watermarkSeq: headSeq, truncated: true, queued: 0 };
  }

  const minRetainedSeq = queryMinRetainedSeq(sql);
  let truncated = minRetainedSeq !== null && afterSeq < minRetainedSeq - 1;
  const cutoffMs = maxAgeMs !== undefined ? nowMs - maxAgeMs : null;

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

  const scopeAttachment = buildScopeAttachment(
    subscriptionId,
    EVENT_TOPIC_BY_NAME[eventName],
    scopes,
    new Date(nowMs).toISOString(),
  );
  const matching: AccountEventRow[] = [];

  for (const row of rows) {
    if (cutoffMs !== null && row.occurred_at_ms < cutoffMs) {
      truncated = true;
      continue;
    }
    const event = parseStoredAccountEvent(row.event_json);
    if (!event || !matchesSep3415Args(eventName, args, event)) continue;
    if (!canDeliverEventToAttachment(event, scopeAttachment)) continue;
    matching.push(row);
  }

  let toQueue = matching;
  if (matching.length > SEP3415_MAX_REPLAY_QUEUE) {
    truncated = true;
    toQueue = matching.slice(matching.length - SEP3415_MAX_REPLAY_QUEUE);
  }

  for (const row of toQueue) {
    const deliveryId = generatePrefixedHexToken("msg_", 12);
    sql.exec(
      `INSERT INTO mcp_event_deliveries (
         id, subscription_id, event_seq, event_id, status, attempts, next_attempt_at_ms,
         last_status, last_error_category, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?)`,
      deliveryId,
      subscriptionId,
      row.seq,
      row.id,
      nowMs,
      nowMs,
      nowMs,
    );
  }

  const firstQueued = toQueue[0];
  const watermarkSeq = firstQueued !== undefined ? Math.max(0, firstQueued.seq - 1) : headSeq;
  return { watermarkSeq, truncated, queued: toQueue.length };
}

async function handleEventsSubscribe(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly principal: string;
  readonly userId: string;
  readonly origin: string;
  readonly scopes: EventTokenScopes;
  readonly rpcParams: Record<string, unknown>;
  readonly nowMs: number;
  readonly fetchImpl: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
  readonly waitUntil?: (p: Promise<unknown>) => void;
  readonly scheduleNextAlarm?: (nextAtMs: number | null) => void | Promise<void>;
}): Promise<Record<string, unknown>> {
  const { sql, env, userId, origin, scopes, rpcParams, nowMs, fetchImpl, allowLoopbackHttp } = params;
  const principal = params.principal.trim();
  if (!principal) {
    throw new Sep3415EventsError(
      SEP3415_ERR_FORBIDDEN,
      "Webhook subscriptions require an authenticated principal",
    );
  }

  const name = rpcParams.name;
  if (typeof name !== "string" || name.length === 0) {
    throw new Sep3415EventsError(SEP3415_ERR_INVALID_PARAMS, "Field 'name' must be a non-empty string");
  }
  const eventType = EVENT_TYPE_BY_NAME.get(name);
  if (!eventType || !isSep3415EventName(name)) {
    throw new Sep3415EventsError(SEP3415_ERR_NOT_FOUND, `Unknown event type "${name}"`, {
      kind: "event",
    });
  }

  const args = validateArgsAgainstSchema(eventType, rpcParams.arguments);
  assertCallerScopesForEventArgs(name, args, scopes);
  const { parsedUrl, callbackUrl, secret } = parseSubscribeDeliveryInput(
    rpcParams.delivery,
    allowLoopbackHttp,
  );
  const afterSeq = parseCursorSeq(rpcParams.cursor);
  const maxAgeMs = parseOptionalNonNegativeInt(rpcParams.maxAgeMs, "maxAgeMs");
  const expiresAtMs = resolveRequestedTtlExpiry(rpcParams.ttlMs, nowMs);

  const canonicalArgsJson = canonicalJsonStringify(args);
  const id = await deriveSubscriptionId(principal, callbackUrl, name, canonicalArgsJson);

  pruneExpiredSubscriptions(sql, nowMs);
  const existing = readSubscriptionById(sql, id);

  if (!existing) {
    const countRow = sql
      .exec<CountRow>("SELECT COUNT(*) AS count FROM mcp_event_subscriptions")
      .toArray()[0];
    if ((countRow?.count ?? 0) >= MAX_SEP3415_SUBSCRIPTIONS_PER_ACCOUNT) {
      throw new Sep3415EventsError(
        SEP3415_ERR_RESOURCE_EXHAUSTED,
        `Maximum of ${MAX_SEP3415_SUBSCRIPTIONS_PER_ACCOUNT} webhook subscriptions reached`,
        { limit: "subscriptions", max: MAX_SEP3415_SUBSCRIPTIONS_PER_ACCOUNT },
      );
    }
  }

  await ensureEndpointVerified({
    sql,
    principal,
    callbackUrl,
    parsedUrl,
    subscriptionId: id,
    secret,
    nowMs,
    fetchImpl,
    allowLoopbackHttp,
  });

  const nowIso = new Date(nowMs).toISOString();
  const secretAccountId = existing ? existing.user_id : userId;
  const secretEnc = await encryptSep3415Secret({
    env,
    origin,
    accountId: secretAccountId,
    subscriptionId: id,
    secret,
  });
  const serversJson = serializeOptionalScope(scopes.allowedServers);
  const skillsJson = serializeOptionalScope(scopes.allowedSkills);
  const workspacesJson = serializeOptionalScope(scopes.allowedWorkspaces);
  const headSeq = queryHeadSeq(sql);
  const refreshBefore = expiresAtMs === null ? null : new Date(expiresAtMs).toISOString();

  if (existing) {
    const deliveryStatus = buildDeliveryStatus(existing);
    const oldSecret = await decryptSep3415Secret({
      env,
      origin,
      accountId: existing.user_id,
      subscriptionId: id,
      secretEnc: existing.secret_enc,
    });
    const secretChanged = oldSecret !== null && !constantTimeEqualStrings(oldSecret, secret);
    const nextPrevSecretEnc = secretChanged
      ? existing.secret_enc
      : existing.prev_secret_expires_at_ms !== null && existing.prev_secret_expires_at_ms > nowMs
        ? existing.prev_secret_enc
        : null;
    const nextPrevSecretExp = secretChanged
      ? nowMs + SEP3415_SECRET_GRACE_WINDOW_MS
      : nextPrevSecretEnc !== null
        ? existing.prev_secret_expires_at_ms
        : null;

    const minPendingSeq = queryMinPendingSeq(sql, id);
    const nextWatermark =
      minPendingSeq !== null
        ? Math.max(0, minPendingSeq - 1)
        : Math.max(existing.watermark_seq, headSeq);

    sql.exec(
      `UPDATE mcp_event_subscriptions
       SET secret_enc = ?, prev_secret_enc = ?, prev_secret_expires_at_ms = ?,
           allowed_servers_json = ?, allowed_skills_json = ?, allowed_workspaces_json = ?,
           active = 1, expires_at_ms = ?, watermark_seq = ?, updated_at = ?
       WHERE id = ?`,
      secretEnc,
      nextPrevSecretEnc,
      nextPrevSecretExp,
      serversJson,
      skillsJson,
      workspacesJson,
      expiresAtMs,
      nextWatermark,
      nowIso,
      id,
    );

    if (params.scheduleNextAlarm) {
      await params.scheduleNextAlarm(queryEarliestSep3415AlarmMs(sql));
    }
    return {
      resultType: "complete",
      id,
      refreshBefore,
      cursor: `seq:${nextWatermark}`,
      truncated: false,
      deliveryStatus,
    };
  }

  let watermarkSeq = headSeq;
  let truncated = false;
  let queuedReplay = 0;

  if (afterSeq !== null) {
    const replay = queueReplayEventsForNewSubscription({
      sql,
      subscriptionId: id,
      eventName: name,
      args,
      scopes,
      afterSeq,
      maxAgeMs,
      headSeq,
      nowMs,
    });
    watermarkSeq = replay.watermarkSeq;
    truncated = replay.truncated;
    queuedReplay = replay.queued;
  }

  sql.exec(
    `INSERT INTO mcp_event_subscriptions (
       id, principal, user_id, callback_url, event_name, canonical_args_json,
       secret_enc, prev_secret_enc, prev_secret_expires_at_ms,
       allowed_servers_json, allowed_skills_json, allowed_workspaces_json,
       active, expires_at_ms, watermark_seq, last_delivery_at,
       last_error_category, failed_since, consecutive_failures, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 1, ?, ?, NULL, NULL, NULL, 0, ?, ?)`,
    id,
    principal,
    userId,
    callbackUrl,
    name,
    canonicalArgsJson,
    secretEnc,
    serversJson,
    skillsJson,
    workspacesJson,
    expiresAtMs,
    watermarkSeq,
    nowIso,
    nowIso,
  );

  if (queuedReplay > 0 && params.waitUntil) {
    const work = processDueSep3415Deliveries({
      sql,
      env,
      origin,
      nowMs,
      fetchImpl,
      ...(allowLoopbackHttp !== undefined ? { allowLoopbackHttp } : {}),
      ...(params.scheduleNextAlarm ? { scheduleNextAlarm: params.scheduleNextAlarm } : {}),
    }).catch(() => undefined);
    params.waitUntil(work);
  }
  if (params.scheduleNextAlarm) {
    await params.scheduleNextAlarm(queryEarliestSep3415AlarmMs(sql));
  }

  return {
    resultType: "complete",
    id,
    refreshBefore,
    cursor: `seq:${watermarkSeq}`,
    truncated,
  };
}

async function handleEventsUnsubscribe(params: {
  readonly sql: SqlExecLike;
  readonly principal: string;
  readonly rpcParams: Record<string, unknown>;
  readonly nowMs: number;
  readonly scheduleNextAlarm?: (nextAtMs: number | null) => void | Promise<void>;
}): Promise<Record<string, unknown>> {
  const principal = params.principal.trim();
  if (!principal) {
    throw new Sep3415EventsError(
      SEP3415_ERR_FORBIDDEN,
      "Webhook unsubscribe requires an authenticated principal",
    );
  }
  const name = params.rpcParams.name;
  if (typeof name !== "string" || name.length === 0) {
    throw new Sep3415EventsError(SEP3415_ERR_INVALID_PARAMS, "Field 'name' must be a non-empty string");
  }
  const rawArgs = params.rpcParams.arguments;
  if (rawArgs !== undefined && !isRecord(rawArgs)) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "Field 'arguments' must be a JSON object",
    );
  }
  const rawDelivery = params.rpcParams.delivery;
  if (!isRecord(rawDelivery) || typeof rawDelivery.url !== "string" || rawDelivery.url.trim().length === 0) {
    throw new Sep3415EventsError(
      SEP3415_ERR_INVALID_PARAMS,
      "Field 'delivery.url' must be a non-empty URL string",
    );
  }
  let normalizedUrl: string;
  try {
    normalizedUrl = new URL(rawDelivery.url.trim()).toString();
  } catch {
    throw new Sep3415EventsError(SEP3415_ERR_INVALID_PARAMS, "Invalid delivery.url");
  }

  const canonicalArgsJson = canonicalJsonStringify(rawArgs ?? {});
  const id = await deriveSubscriptionId(principal, normalizedUrl, name, canonicalArgsJson);

  pruneExpiredSubscriptions(params.sql, params.nowMs);
  const existing = readSubscriptionById(params.sql, id);
  if (!existing) {
    throw new Sep3415EventsError(SEP3415_ERR_NOT_FOUND, "Subscription not found", {
      kind: "subscription",
    });
  }

  params.sql.exec("DELETE FROM mcp_event_deliveries WHERE subscription_id = ?", id);
  params.sql.exec("DELETE FROM mcp_event_subscriptions WHERE id = ?", id);
  cleanupQueuedEventPayloads(params.sql);

  if (params.scheduleNextAlarm) {
    await params.scheduleNextAlarm(queryEarliestSep3415AlarmMs(params.sql));
  }
  return { resultType: "complete" };
}

export async function handleSep3415Method(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly principal: string;
  readonly userId: string;
  readonly origin: string;
  readonly scopes: EventTokenScopes;
  readonly method: string;
  readonly rpcParams: Record<string, unknown>;
  readonly nowMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
  readonly waitUntil?: (p: Promise<unknown>) => void;
  readonly scheduleNextAlarm?: (nextAtMs: number | null) => void | Promise<void>;
}): Promise<Record<string, unknown>> {
  ensureSep3415EventsSchema(params.sql);
  const nowMs = params.nowMs ?? Date.now();
  const fetchImpl: typeof fetch = params.fetchImpl ?? ((input, init) => fetch(input, init));

  switch (params.method) {
    case "events/list":
      return handleEventsList(params.rpcParams);
    case "events/poll":
      return handleEventsPoll({
        sql: params.sql,
        scopes: params.scopes,
        rpcParams: params.rpcParams,
        nowMs,
      });
    case "events/subscribe":
      return handleEventsSubscribe({
        sql: params.sql,
        env: params.env,
        principal: params.principal,
        userId: params.userId,
        origin: params.origin,
        scopes: params.scopes,
        rpcParams: params.rpcParams,
        nowMs,
        fetchImpl,
        allowLoopbackHttp: params.allowLoopbackHttp,
        waitUntil: params.waitUntil,
        scheduleNextAlarm: params.scheduleNextAlarm,
      });
    case "events/unsubscribe":
      return handleEventsUnsubscribe({
        sql: params.sql,
        principal: params.principal,
        rpcParams: params.rpcParams,
        nowMs,
        scheduleNextAlarm: params.scheduleNextAlarm,
      });
    default:
      throw new Sep3415EventsError(
        SEP3415_ERR_METHOD_NOT_FOUND,
        `Method not found: ${params.method}`,
      );
  }
}

export function fanoutSep3415Event(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly eventSeq: number;
  readonly eventId: string;
  readonly event: AccountEvent;
  readonly origin: string;
  readonly nowMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
  readonly waitUntil?: (p: Promise<unknown>) => void;
  readonly scheduleNextAlarm?: (nextAtMs: number | null) => void | Promise<void>;
}): { readonly queuedDeliveries: number } {
  const { sql, env, eventSeq, eventId, event, origin } = params;
  ensureSep3415EventsSchema(sql);
  if (!isSep3415EventName(event.type)) {
    return { queuedDeliveries: 0 };
  }

  const nowMs = params.nowMs ?? Date.now();
  const subs = sql
    .exec<McpEventSubscriptionRow>(
      `SELECT ${SUB_COLUMNS}
       FROM mcp_event_subscriptions
       WHERE event_name = ? AND active = 1 AND (expires_at_ms IS NULL OR expires_at_ms > ?)`,
      event.type,
      nowMs,
    )
    .toArray();

  let queuedDeliveries = 0;
  for (const sub of subs) {
    const args = parseStoredCanonicalArgs(sub.canonical_args_json);
    if (!matchesSep3415Args(event.type, args, event)) continue;
    const subScopes: EventTokenScopes = {
      allowedServers: parseStoredScopeList(sub.allowed_servers_json),
      allowedSkills: parseStoredScopeList(sub.allowed_skills_json),
      allowedWorkspaces: parseStoredScopeList(sub.allowed_workspaces_json),
    };
    const attachment = buildScopeAttachment(sub.id, event.topic, subScopes, sub.created_at);
    if (!canDeliverEventToAttachment(event, attachment)) continue;

    const deliveryId = generatePrefixedHexToken("msg_", 12);
    sql.exec(
      `INSERT INTO mcp_event_deliveries (
         id, subscription_id, event_seq, event_id, status, attempts, next_attempt_at_ms,
         last_status, last_error_category, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?)`,
      deliveryId,
      sub.id,
      eventSeq,
      eventId,
      nowMs,
      nowMs,
      nowMs,
    );
    queuedDeliveries++;
  }

  if (queuedDeliveries > 0 && params.waitUntil) {
    const work = processDueSep3415Deliveries({
      sql,
      env,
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

  return { queuedDeliveries };
}

function parseNumericRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, SEP3415_MAX_RETRY_AFTER_MS);
}

function markDeliveryAbandoned(params: {
  readonly sql: SqlExecLike;
  readonly deliveryId: string;
  readonly attempts: number;
  readonly lastStatus: number | null;
  readonly category: Sep3415WebhookErrorCategory;
  readonly nowMs: number;
}): void {
  params.sql.exec(
    `UPDATE mcp_event_deliveries
     SET status = 'abandoned', attempts = ?, last_status = ?, last_error_category = ?, updated_at_ms = ?
     WHERE id = ?`,
    params.attempts,
    params.lastStatus,
    params.category,
    params.nowMs,
    params.deliveryId,
  );
}

function recordDeliveryFailure(params: {
  readonly sql: SqlExecLike;
  readonly delivery: McpEventDeliveryRow;
  readonly lastStatus: number | null;
  readonly category: Sep3415WebhookErrorCategory;
  readonly retryAfterHeader: string | null;
  readonly nowMs: number;
}): "retried" | "abandoned" {
  const nextAttempts = params.delivery.attempts + 1;
  const nowIso = new Date(params.nowMs).toISOString();

  params.sql.exec(
    `UPDATE mcp_event_subscriptions
     SET last_error_category = ?, failed_since = COALESCE(failed_since, ?),
         consecutive_failures = consecutive_failures + 1, updated_at = ?
     WHERE id = ?`,
    params.category,
    nowIso,
    nowIso,
    params.delivery.subscription_id,
  );

  if (nextAttempts >= SEP3415_MAX_DELIVERY_ATTEMPTS) {
    markDeliveryAbandoned({
      sql: params.sql,
      deliveryId: params.delivery.id,
      attempts: nextAttempts,
      lastStatus: params.lastStatus,
      category: params.category,
      nowMs: params.nowMs,
    });
    return "abandoned";
  }

  const backoffIdx = Math.min(nextAttempts - 1, SEP3415_DELIVERY_BACKOFF_MS.length - 1);
  const defaultDelay = SEP3415_DELIVERY_BACKOFF_MS[backoffIdx] ?? 450_000;
  const delayMs = parseNumericRetryAfterMs(params.retryAfterHeader) ?? defaultDelay;
  params.sql.exec(
    `UPDATE mcp_event_deliveries
     SET attempts = ?, next_attempt_at_ms = ?, last_status = ?, last_error_category = ?, updated_at_ms = ?
     WHERE id = ?`,
    nextAttempts,
    params.nowMs + delayMs,
    params.lastStatus,
    params.category,
    params.nowMs,
    params.delivery.id,
  );
  return "retried";
}

async function resolveSigningSecrets(params: {
  readonly env: unknown;
  readonly origin: string;
  readonly sub: McpEventSubscriptionRow;
  readonly nowMs: number;
}): Promise<string[] | null> {
  const current = await decryptSep3415Secret({
    env: params.env,
    origin: params.origin,
    accountId: params.sub.user_id,
    subscriptionId: params.sub.id,
    secretEnc: params.sub.secret_enc,
  });
  if (!current) return null;

  const secrets = [current];
  if (
    params.sub.prev_secret_enc !== null &&
    params.sub.prev_secret_expires_at_ms !== null &&
    params.sub.prev_secret_expires_at_ms > params.nowMs
  ) {
    const prev = await decryptSep3415Secret({
      env: params.env,
      origin: params.origin,
      accountId: params.sub.user_id,
      subscriptionId: params.sub.id,
      secretEnc: params.sub.prev_secret_enc,
    });
    if (prev && !constantTimeEqualStrings(prev, current)) {
      secrets.push(prev);
    }
  }
  return secrets;
}

async function deliverSingleSep3415Event(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly origin: string;
  readonly delivery: McpEventDeliveryRow;
  readonly sub: McpEventSubscriptionRow;
  readonly eventRow: StoredDeliveryEvent;
  readonly nowMs: number;
  readonly fetchImpl: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
}): Promise<"delivered" | "retried" | "abandoned"> {
  const { sql, env, origin, delivery, sub, eventRow, nowMs, fetchImpl } = params;
  const event = parseStoredAccountEvent(eventRow.event_json);
  if (!event) {
    markDeliveryAbandoned({
      sql,
      deliveryId: delivery.id,
      attempts: delivery.attempts + 1,
      lastStatus: null,
      category: "http_4xx",
      nowMs,
    });
    return "abandoned";
  }

  try {
    validateEventCallbackUrl(sub.callback_url, { allowLoopbackHttp: params.allowLoopbackHttp });
  } catch {
    markDeliveryAbandoned({
      sql,
      deliveryId: delivery.id,
      attempts: delivery.attempts + 1,
      lastStatus: null,
      category: "connection_refused",
      nowMs,
    });
    return "abandoned";
  }

  const signingSecrets = await resolveSigningSecrets({ env, origin, sub, nowMs });
  if (!signingSecrets) {
    markDeliveryAbandoned({
      sql,
      deliveryId: delivery.id,
      attempts: delivery.attempts + 1,
      lastStatus: null,
      category: "http_4xx",
      nowMs,
    });
    return "abandoned";
  }

  const earlierPending = queryEarlierPendingSeq(sql, sub.id, delivery.event_seq);
  const safeCursorSeq =
    earlierPending !== null
      ? Math.max(0, Math.min(sub.watermark_seq, earlierPending - 1))
      : Math.max(sub.watermark_seq, delivery.event_seq);

  const meta = buildSep3415EventMeta(event);
  const occurrence: Sep3415EventOccurrence = {
    eventId: delivery.event_id,
    name: event.type,
    timestamp: eventRow.occurred_at,
    data: extractSep3415EventData(event),
    cursor: `seq:${safeCursorSeq}`,
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
  const rawBody = JSON.stringify(occurrence);
  const timestampSec = Math.floor(nowMs / 1000);
  const signature = await signStandardWebhook(signingSecrets, delivery.id, timestampSec, rawBody);

  let response: Response;
  try {
    response = await fetchImpl(sub.callback_url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "webhook-id": delivery.id,
        "webhook-timestamp": String(timestampSec),
        "webhook-signature": signature,
        "X-MCP-Subscription-Id": sub.id,
      },
      body: rawBody,
    });
  } catch (err) {
    return recordDeliveryFailure({
      sql,
      delivery,
      lastStatus: null,
      category: categorizeFetchError(err),
      retryAfterHeader: null,
      nowMs,
    });
  }

  await response.body?.cancel().catch(() => undefined);

  if (response.status >= 200 && response.status < 300) {
    const nowIso = new Date(nowMs).toISOString();
    sql.exec("DELETE FROM mcp_event_deliveries WHERE id = ?", delivery.id);
    sql.exec(
      `UPDATE mcp_event_subscriptions
       SET watermark_seq = MAX(watermark_seq, ?),
           last_delivery_at = ?,
           last_error_category = NULL,
           failed_since = NULL,
           consecutive_failures = 0,
           updated_at = ?
       WHERE id = ?`,
      safeCursorSeq,
      nowIso,
      nowIso,
      sub.id,
    );
    return "delivered";
  }

  if (response.status === 410 || response.status === 413) {
    markDeliveryAbandoned({
      sql,
      deliveryId: delivery.id,
      attempts: delivery.attempts + 1,
      lastStatus: response.status,
      category: "http_4xx",
      nowMs,
    });
    return "abandoned";
  }

  return recordDeliveryFailure({
    sql,
    delivery,
    lastStatus: response.status,
    category: categorizeHttpStatus(response.status),
    retryAfterHeader: response.headers.get("retry-after"),
    nowMs,
  });
}

interface MutableSep3415Summary {
  attempted: number;
  delivered: number;
  retried: number;
  abandoned: number;
  expiredSubscriptions: number;
}

async function processSubscriptionDeliveryQueue(params: {
  readonly queue: readonly McpEventDeliveryRow[];
  readonly index: number;
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly origin: string;
  readonly nowMs: number;
  readonly fetchImpl: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
  readonly summary: MutableSep3415Summary;
}): Promise<void> {
  const delivery = params.queue[params.index];
  if (!delivery) return;

  const sub = readSubscriptionById(params.sql, delivery.subscription_id);
  if (!sub || (sub.expires_at_ms !== null && sub.expires_at_ms <= params.nowMs)) {
    params.sql.exec("DELETE FROM mcp_event_deliveries WHERE id = ?", delivery.id);
    return processSubscriptionDeliveryQueue({ ...params, index: params.index + 1 });
  }
  if (sub.active === 0) {
    return processSubscriptionDeliveryQueue({ ...params, index: params.index + 1 });
  }

  const eventRow = readQueuedEventPayload(params.sql, delivery.event_seq);
  if (!eventRow) {
    // Preserve evidence of an unrecoverable pre-upgrade gap; never silently drop it.
    const nowIso = new Date(params.nowMs).toISOString();
    params.sql.exec(`UPDATE mcp_event_subscriptions
      SET last_error_category = 'stored_event_missing', failed_since = COALESCE(failed_since, ?),
          consecutive_failures = consecutive_failures + 1, updated_at = ? WHERE id = ?`,
      nowIso, nowIso, sub.id);
    markDeliveryAbandoned({
      sql: params.sql, deliveryId: delivery.id, attempts: delivery.attempts + 1,
      lastStatus: null, category: "stored_event_missing", nowMs: params.nowMs,
    });
    params.summary.attempted++;
    params.summary.abandoned++;
    return processSubscriptionDeliveryQueue({ ...params, index: params.index + 1 });
  }

  params.summary.attempted++;
  const outcome = await deliverSingleSep3415Event({
    sql: params.sql,
    env: params.env,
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
  } else {
    params.summary.abandoned++;
  }

  return processSubscriptionDeliveryQueue({ ...params, index: params.index + 1 });
}

export async function processDueSep3415Deliveries(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly origin: string;
  readonly nowMs?: number;
  readonly maxBatch?: number;
  readonly fetchImpl?: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
  readonly scheduleNextAlarm?: (nextAtMs: number | null) => void | Promise<void>;
}): Promise<{
  readonly attempted: number;
  readonly delivered: number;
  readonly retried: number;
  readonly abandoned: number;
  readonly expiredSubscriptions: number;
}> {
  const { sql, env, origin } = params;
  ensureSep3415EventsSchema(sql);

  const nowMs = params.nowMs ?? Date.now();
  const maxBatch = Math.max(1, params.maxBatch ?? DEFAULT_DELIVERY_BATCH_SIZE);
  const fetchImpl: typeof fetch = params.fetchImpl ?? ((input, init) => fetch(input, init));

  const expiredSubscriptions = pruneExpiredSubscriptions(sql, nowMs);

  sql.exec(
    "DELETE FROM mcp_event_deliveries WHERE status = 'abandoned' AND updated_at_ms < ?",
    nowMs - ABANDONED_RETENTION_MS,
  );

  const dueRows = sql
    .exec<McpEventDeliveryRow>(
      `SELECT id, subscription_id, event_seq, event_id, status, attempts,
              next_attempt_at_ms, last_status, last_error_category, created_at_ms, updated_at_ms
       FROM mcp_event_deliveries
       WHERE status = 'pending' AND next_attempt_at_ms <= ?
       ORDER BY next_attempt_at_ms ASC, event_seq ASC
       LIMIT ?`,
      nowMs,
      maxBatch,
    )
    .toArray();

  const queuesBySub = new Map<string, McpEventDeliveryRow[]>();
  for (const row of dueRows) {
    const list = queuesBySub.get(row.subscription_id);
    if (list) {
      list.push(row);
    } else {
      queuesBySub.set(row.subscription_id, [row]);
    }
  }

  const summary: MutableSep3415Summary = {
    attempted: 0,
    delivered: 0,
    retried: 0,
    abandoned: 0,
    expiredSubscriptions,
  };

  await Promise.all(
    [...queuesBySub.values()].map((queue) =>
      processSubscriptionDeliveryQueue({
        queue,
        index: 0,
        sql,
        env,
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
    await params.scheduleNextAlarm(queryEarliestSep3415AlarmMs(sql));
  }

  return summary;
}

export function queryEarliestSep3415AlarmMs(sql: SqlExecLike): number | null {
  ensureSep3415EventsSchema(sql);
  const deliveryRow = sql
    .exec<MinMaxValRow>(
      "SELECT MIN(next_attempt_at_ms) AS val FROM mcp_event_deliveries WHERE status = 'pending'",
    )
    .toArray()[0];
  const expiryRow = sql
    .exec<MinMaxValRow>(
      "SELECT MIN(expires_at_ms) AS val FROM mcp_event_subscriptions WHERE expires_at_ms IS NOT NULL",
    )
    .toArray()[0];

  const nextDelivery = typeof deliveryRow?.val === "number" ? deliveryRow.val : null;
  const nextExpiry = typeof expiryRow?.val === "number" ? expiryRow.val : null;
  if (nextDelivery === null) return nextExpiry;
  if (nextExpiry === null) return nextDelivery;
  return Math.min(nextDelivery, nextExpiry);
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
    throw new Sep3415EventsError(SEP3415_ERR_INVALID_PARAMS, `Invalid ${label} header`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Sep3415EventsError(SEP3415_ERR_INVALID_PARAMS, `Invalid ${label} header`);
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

/** Trusted account origin only, never a sender flag or the callback's requested URL. */
export function allowsLoopbackEventCallbackHttp(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" && url.password === "" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
  } catch {
    return false;
  }
}

export async function handleInternalSep3415Request(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly request: Request;
  readonly allowLoopbackHttp?: boolean;
  readonly waitUntil?: (p: Promise<unknown>) => void;
  readonly scheduleNextAlarm?: (nextAtMs: number | null) => void | Promise<void>;
  readonly fetchImpl?: typeof fetch;
}): Promise<Response> {
  const url = new URL(params.request.url);
  if (url.pathname !== INTERNAL_MCP_EVENTS_PATH) {
    return Response.json({ ok: false, code: SEP3415_ERR_NOT_FOUND, message: "Not Found" }, { status: 404 });
  }
  if (params.request.method !== "POST") {
    return Response.json(
      { ok: false, code: SEP3415_ERR_INVALID_PARAMS, message: "Method Not Allowed" },
      { status: 405 },
    );
  }

  try {
    const principal = params.request.headers.get(MCP_EVENTS_PRINCIPAL_HEADER)?.trim() ?? "";
    const userId = params.request.headers.get(MCP_EVENTS_USER_ID_HEADER)?.trim() ?? "";
    const origin = params.request.headers.get(MCP_EVENTS_ORIGIN_HEADER)?.trim() || url.origin;
    const scopes: EventTokenScopes = {
      allowedServers: parseOptionalScopeHeader(
        params.request.headers.get(MCP_EVENTS_ALLOWED_SERVERS_HEADER),
        "allowedServers",
      ),
      allowedSkills: parseOptionalScopeHeader(
        params.request.headers.get(MCP_EVENTS_ALLOWED_SKILLS_HEADER),
        "allowedSkills",
      ),
      allowedWorkspaces: parseOptionalScopeHeader(
        params.request.headers.get(MCP_EVENTS_ALLOWED_WORKSPACES_HEADER),
        "allowedWorkspaces",
      ),
    };

    let methodForLog = "";
    let eventNameForLog = "";
    let rawBody: unknown;
    try {
      rawBody = await params.request.json();
    } catch {
      throw new Sep3415EventsError(SEP3415_ERR_INVALID_PARAMS, "Request body must be valid JSON");
    }
    if (!isRecord(rawBody) || typeof rawBody.method !== "string" || rawBody.method.length === 0) {
      throw new Sep3415EventsError(
        SEP3415_ERR_INVALID_PARAMS,
        "Request body must contain a non-empty string 'method'",
      );
    }
    methodForLog = rawBody.method;
    const rpcParams = rawBody.params === undefined ? {} : rawBody.params;
    if (!isRecord(rpcParams)) {
      throw new Sep3415EventsError(
        SEP3415_ERR_INVALID_PARAMS,
        "Field 'params' must be a JSON object",
      );
    }
    if (typeof rpcParams.name === "string") {
      eventNameForLog = rpcParams.name;
    }

    try {
      const result = await handleSep3415Method({
        sql: params.sql,
        env: params.env,
        principal,
        userId,
        origin,
        scopes,
        method: rawBody.method,
        rpcParams,
        allowLoopbackHttp: params.allowLoopbackHttp,
        waitUntil: params.waitUntil,
        scheduleNextAlarm: params.scheduleNextAlarm,
        fetchImpl: params.fetchImpl,
      });
      return Response.json({ ok: true, result });
    } catch (innerErr) {
      if (innerErr instanceof Sep3415EventsError) {
        console.warn(
          "[sep3415] method error",
          JSON.stringify({
            method: methodForLog,
            name: eventNameForLog,
            code: innerErr.code,
            message: innerErr.message,
            ...(innerErr.data !== undefined ? { data: innerErr.data } : {}),
          }),
        );
      }
      throw innerErr;
    }
  } catch (err) {
    if (err instanceof Sep3415EventsError) {
      return Response.json({
        ok: false,
        code: err.code,
        message: err.message,
        ...(err.data !== undefined ? { data: err.data } : {}),
      });
    }
    if (err instanceof HttpError) {
      return Response.json({
        ok: false,
        code: SEP3415_ERR_INVALID_PARAMS,
        message: err.message,
      });
    }
    throw err;
  }
}
