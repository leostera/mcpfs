import {
  buildIncomingWebhookCallbackUrl,
  MAX_INCOMING_WEBHOOK_BODY_BYTES,
  type VerifiedIncomingWebhook,
} from "../incoming-webhooks.js";
import { base64Encode, decryptJsonEnvelope, encryptJsonEnvelope } from "../secrets.js";
import { HttpError, isRecord } from "../types.js";
import { recordAndFanoutAccountEvent } from "./event-subscriptions.js";
import { resolveMasterKeyForEnv } from "./oauth-flow.js";
import { fanoutSep3415Event } from "./sep3415-events.js";
import type { SqlExecLike } from "./store.js";
import type { UpstreamWebhookEvent } from "./mcp/ws-events-types.js";

export const MAX_INCOMING_WEBHOOK_SOURCES = 64;
export const MAX_INCOMING_WEBHOOK_DELIVERIES = 4096;
export const INCOMING_WEBHOOK_DEDUP_RETENTION_MS = 24 * 60 * 60 * 1000;
const SECRET_PURPOSE = "incoming-webhook-secret-v1";

export interface IncomingWebhookStorage {
  readonly sql: SqlExecLike;
  transactionSync<T>(fn: () => T): T;
}

interface SourceRow extends Record<string, SqlStorageValue> {
  readonly id: string;
  readonly name: string;
  readonly secret_enc: string;
  readonly active: number;
  readonly created_at: string;
}

export interface IncomingWebhookSource {
  readonly id: string;
  readonly name: string;
  readonly server: string;
  readonly uri: string;
  readonly webhookUrl: string;
  readonly active: boolean;
  readonly createdAt: string;
}

interface AccountContext {
  readonly env: unknown;
  readonly userId: string;
  readonly origin: string;
}

export function ensureIncomingWebhookSchema(sql: SqlExecLike): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS incoming_webhook_sources (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    secret_enc TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS incoming_webhook_deliveries (
    source_id TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    accepted_at_ms INTEGER NOT NULL,
    event_id TEXT NOT NULL,
    PRIMARY KEY (source_id, delivery_id)
  )`);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_incoming_webhook_deliveries_accepted
    ON incoming_webhook_deliveries (accepted_at_ms)`);
}

function readSource(sql: SqlExecLike, id: string): SourceRow {
  const row = sql.exec<SourceRow>(
    "SELECT id, name, secret_enc, active, created_at FROM incoming_webhook_sources WHERE id = ?",
    id,
  ).toArray()[0];
  // Do not distinguish unknown from revoked on the public delivery endpoint.
  if (!row || row.active !== 1) throw new HttpError(404, "Unknown incoming webhook source");
  return row;
}

function publicSource(row: SourceRow, origin: string, userId: string): IncomingWebhookSource {
  return {
    id: row.id,
    name: row.name,
    // ':' is forbidden in connector names, so an incoming source cannot impersonate one.
    server: `incoming:${row.name}`,
    uri: `mcpfs://incoming-webhooks/${row.id}`,
    webhookUrl: buildIncomingWebhookCallbackUrl(origin, userId, row.id),
    active: row.active === 1,
    createdAt: row.created_at,
  };
}

export async function createIncomingWebhookSource(params: AccountContext & {
  readonly storage: IncomingWebhookStorage;
  readonly name: unknown;
}): Promise<IncomingWebhookSource & { readonly webhookSecret: string }> {
  if (typeof params.name !== "string" || !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(params.name)) {
    throw new HttpError(400, "Source name must use lowercase letters, digits, '.', '_' or '-' (1-63 characters)");
  }
  const id = `iwh_${crypto.randomUUID().replaceAll("-", "")}`;
  const webhookSecret = `whsec_${base64Encode(crypto.getRandomValues(new Uint8Array(32)))}`;
  const secretEnc = await encryptJsonEnvelope({
    payload: { secret: webhookSecret },
    purpose: SECRET_PURPOSE,
    accountId: params.userId,
    serverName: id,
    masterKeyMaterial: resolveMasterKeyForEnv(params.env, params.origin),
  });
  const row: SourceRow = {
    id, name: params.name, secret_enc: secretEnc, active: 1, created_at: new Date().toISOString(),
  };
  const { sql } = params.storage;
  ensureIncomingWebhookSchema(sql);
  params.storage.transactionSync(() => {
    if (sql.exec("SELECT id FROM incoming_webhook_sources WHERE name = ?", row.name).toArray().length > 0) {
      throw new HttpError(409, "Source name already exists");
    }
    const count = sql.exec("SELECT COUNT(*) AS count FROM incoming_webhook_sources").toArray()[0]?.count;
    // Count tombstones too: source names/identities are never silently recycled.
    if (typeof count !== "number" || count >= MAX_INCOMING_WEBHOOK_SOURCES) {
      throw new HttpError(429, "Incoming webhook source limit reached");
    }
    sql.exec(`INSERT INTO incoming_webhook_sources (id, name, secret_enc, active, created_at)
      VALUES (?, ?, ?, 1, ?)`, row.id, row.name, row.secret_enc, row.created_at);
  });
  return { ...publicSource(row, params.origin, params.userId), webhookSecret };
}

export function listIncomingWebhookSources(sql: SqlExecLike, origin: string, userId: string): IncomingWebhookSource[] {
  ensureIncomingWebhookSchema(sql);
  // Secret envelopes are not even selected for management listing.
  return sql.exec<SourceRow>(
    "SELECT id, name, active, created_at FROM incoming_webhook_sources ORDER BY created_at, id",
  ).toArray().map((row) => publicSource(row, origin, userId));
}

export function revokeIncomingWebhookSource(sql: SqlExecLike, id: string): void {
  ensureIncomingWebhookSchema(sql);
  const existing = sql.exec("SELECT id FROM incoming_webhook_sources WHERE id = ?", id).toArray()[0];
  if (!existing) throw new HttpError(404, "Unknown incoming webhook source");
  sql.exec("UPDATE incoming_webhook_sources SET active = 0, secret_enc = '' WHERE id = ?", id);
}

export async function readIncomingWebhookSecret(params: AccountContext & {
  readonly sql: SqlExecLike;
  readonly id: string;
}): Promise<string> {
  ensureIncomingWebhookSchema(params.sql);
  const row = readSource(params.sql, params.id);
  const decoded = await decryptJsonEnvelope({
    envelopeJson: row.secret_enc,
    purpose: SECRET_PURPOSE,
    accountId: params.userId,
    serverName: row.id,
    masterKeyMaterial: resolveMasterKeyForEnv(params.env, params.origin),
  });
  if (!isRecord(decoded) || typeof decoded.secret !== "string") {
    throw new HttpError(500, "Could not read incoming webhook secret");
  }
  return decoded.secret;
}

/** Only call with a signature-verified delivery. No raw body crosses this boundary. */
export function publishIncomingWebhook(params: AccountContext & {
  readonly storage: IncomingWebhookStorage;
  readonly id: string;
  readonly delivery: VerifiedIncomingWebhook;
  readonly nowMs?: number;
}): { readonly duplicate: boolean; readonly eventId: string; readonly event?: UpstreamWebhookEvent } {
  const { storage, delivery } = params;
  const { sql } = storage;
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(delivery.deliveryId) ||
      !/^[a-z][a-z0-9._-]{0,95}$/.test(delivery.eventType) ||
      !Number.isInteger(delivery.bodyBytes) || delivery.bodyBytes < 0 || delivery.bodyBytes > MAX_INCOMING_WEBHOOK_BODY_BYTES) {
    throw new HttpError(400, "Invalid verified incoming webhook metadata");
  }
  const nowMs = params.nowMs ?? Date.now();
  ensureIncomingWebhookSchema(sql);
  return storage.transactionSync(() => {
    // Recheck after asynchronous body reading/signature verification: revocation wins the race.
    const row = readSource(sql, params.id);
    sql.exec("DELETE FROM incoming_webhook_deliveries WHERE accepted_at_ms <= ?",
      nowMs - INCOMING_WEBHOOK_DEDUP_RETENTION_MS);
    const prior = sql.exec("SELECT event_id FROM incoming_webhook_deliveries WHERE source_id = ? AND delivery_id = ?",
      row.id, delivery.deliveryId).toArray()[0];
    if (prior && typeof prior.event_id === "string") return { duplicate: true, eventId: prior.event_id };
    const count = sql.exec("SELECT COUNT(*) AS count FROM incoming_webhook_deliveries").toArray()[0]?.count;
    // Never evict a live key to admit a new one: retries remain idempotent for the whole window.
    if (typeof count !== "number" || count >= MAX_INCOMING_WEBHOOK_DELIVERIES) {
      throw new HttpError(429, "Incoming webhook retry capacity reached");
    }
    const source = publicSource(row, params.origin, params.userId);
    const event: UpstreamWebhookEvent = {
      type: "upstream.event",
      topic: "upstream",
      at: new Date(nowMs).toISOString(),
      server: source.server,
      subscriptionId: row.id,
      eventType: `incoming.${delivery.eventType}`,
      deliveryId: delivery.deliveryId,
      uri: source.uri,
      payload: { kind: "incoming-webhook", sourceId: row.id, sourceName: row.name, bodyBytes: delivery.bodyBytes },
    };
    // No async/network fanout inside this transaction. Both existing durable subscription
    // queues, their replay log, and the dedup key commit together or all roll back.
    const recorded = recordAndFanoutAccountEvent({
      sql, env: params.env, accountId: params.userId, origin: params.origin, event, nowMs,
    });
    fanoutSep3415Event({ sql, env: params.env, origin: params.origin,
      eventSeq: recorded.seq, eventId: recorded.id, event, nowMs });
    sql.exec(`INSERT INTO incoming_webhook_deliveries (source_id, delivery_id, accepted_at_ms, event_id)
      VALUES (?, ?, ?, ?)`, row.id, delivery.deliveryId, nowMs, recorded.id);
    return { duplicate: false, eventId: recorded.id, event };
  });
}
