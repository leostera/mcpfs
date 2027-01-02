import {
  decryptJsonEnvelope,
  encryptJsonEnvelope,
} from "../secrets.js";
import { HttpError, isRecord, parseValidName } from "../types.js";
import { emitAccountEventNow, type WebSocketHostContext } from "./mcp/ws-events-hub.js";
import { resolveMasterKeyForEnv } from "./oauth-flow.js";
import { readServerRow, type SqlExecLike } from "./store.js";

export const INTERNAL_WEBHOOKS_PREFIX = "/internal/webhooks";
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
export const WEBHOOK_INTERNAL_USER_ID_HEADER = "X-Mcpfs-Webhook-User-Id";
export const WEBHOOK_INTERNAL_ORIGIN_HEADER = "X-Mcpfs-Webhook-Origin";
export const WEBHOOK_INTERNAL_ALLOWED_SERVERS_HEADER = "X-Mcpfs-Webhook-Allowed-Servers";

const WEBHOOK_SECRET_PURPOSE = "upstream-webhook-secret-v1";
const MIN_WEBHOOK_SECRET_LEN = 16;



type WebhookRow = {
  [key: string]: SqlStorageValue;
  readonly id: string;
  readonly server: string;
  readonly uri: string;
  readonly secret_enc: string;
  readonly created_at: string;
};

export interface PublicWebhookRecord {
  readonly id: string;
  readonly server: string;
  readonly uri: string;
  readonly webhookUrl: string;
  readonly createdAt: string;
}

export interface CreatedWebhookRecord extends PublicWebhookRecord {
  readonly webhookSecret: string;
}

export interface RotatedWebhookSecretRecord {
  readonly webhook: PublicWebhookRecord;
  readonly webhookSecret: string;
}

function generateUpstreamWebhookSecret(): string {
  return `whsec_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function normalizeWebhookSecretInput(raw: string): string {
  const candidate = raw.trim();
  if (candidate.length < MIN_WEBHOOK_SECRET_LEN) {
    throw new HttpError(400, `Webhook secret must be at least ${MIN_WEBHOOK_SECRET_LEN} characters`);
  }
  return candidate;
}

async function encryptWebhookSecret(params: {
  readonly env: unknown;
  readonly userId: string;
  readonly origin: string;
  readonly server: string;
  readonly id: string;
  readonly secret: string;
}): Promise<string> {
  return encryptJsonEnvelope({
    payload: { secret: params.secret },
    purpose: WEBHOOK_SECRET_PURPOSE,
    accountId: params.userId,
    serverName: `${params.server}:${params.id}`,
    masterKeyMaterial: resolveMasterKeyForEnv(params.env, params.origin),
  });
}

function ensureUpstreamWebhooksTable(sql: SqlExecLike): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS upstream_webhooks (
      id TEXT PRIMARY KEY,
      server TEXT NOT NULL,
      uri TEXT NOT NULL DEFAULT '',
      secret_enc TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
}

function buildPublicWebhookUrl(origin: string, server: string, id: string): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return `${cleanOrigin}/api/webhooks/upstream/${encodeURIComponent(server)}/${encodeURIComponent(id)}`;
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

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function computeHmacSha256Hex(
  secret: string,
  rawBody: Uint8Array,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, rawBody);
  const bytes = new Uint8Array(sigBuf);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

export async function verifyHmacSha256Signature(
  secret: string,
  rawBody: Uint8Array,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!signatureHeader) return false;
  const trimmed = signatureHeader.trim();
  const hexPart = trimmed.toLowerCase().startsWith("sha256=")
    ? trimmed.slice("sha256=".length).trim().toLowerCase()
    : "";
  if (!/^[0-9a-f]{64}$/.test(hexPart)) {
    return false;
  }
  const expected = await computeHmacSha256Hex(secret, rawBody);
  return constantTimeEqualHex(expected, hexPart);
}

function extractSignatureHeader(headers: Headers): string | null {
  return (
    headers.get("x-clankmail-signature-256") ??
    headers.get("x-mcpfs-signature-256") ??
    headers.get("x-hub-signature-256")
  );
}

export async function createUpstreamWebhookRecord(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly userId: string;
  readonly origin: string;
  readonly server: string;
  readonly uri?: string;
  readonly secret?: string;
}): Promise<CreatedWebhookRecord> {
  const { sql, env, userId, origin } = params;
  const server = parseValidName(params.server.trim(), "server name");
  const row = readServerRow(sql, server);
  if (!row) {
    throw new HttpError(404, `Unknown MCP server "${server}"`);
  }
  const uri = typeof params.uri === "string" ? params.uri.trim() : "";
  const webhookSecret =
    typeof params.secret === "string" && params.secret.trim().length > 0
      ? normalizeWebhookSecretInput(params.secret)
      : generateUpstreamWebhookSecret();

  const id = `wh_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
  const createdAt = new Date().toISOString();
  const secretEnc = await encryptWebhookSecret({
    env,
    userId,
    origin,
    server,
    id,
    secret: webhookSecret,
  });

  ensureUpstreamWebhooksTable(sql);
  sql.exec(
    `INSERT INTO upstream_webhooks (id, server, uri, secret_enc, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    id,
    server,
    uri,
    secretEnc,
    createdAt,
  );

  return {
    id,
    server,
    uri,
    webhookUrl: buildPublicWebhookUrl(origin, server, id),
    webhookSecret,
    createdAt,
  };
}

export function listUpstreamWebhooksForServer(
  sql: SqlExecLike,
  origin: string,
  server: string,
): PublicWebhookRecord[] {
  ensureUpstreamWebhooksTable(sql);
  const rows = sql
    .exec<WebhookRow>(
      "SELECT id, server, uri, created_at FROM upstream_webhooks WHERE server = ? ORDER BY created_at DESC",
      server,
    )
    .toArray();
  return rows.map((r) => ({
    id: r.id,
    server: r.server,
    uri: r.uri,
    webhookUrl: buildPublicWebhookUrl(origin, r.server, r.id),
    createdAt: r.created_at,
  }));
}

async function handleCreateWebhook(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly userId: string;
  readonly origin: string;
  readonly allowedServers?: readonly string[];
  readonly request: Request;
}): Promise<Response> {
  const { sql, env, userId, origin, allowedServers, request } = params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new HttpError(400, "Body must be valid JSON");
  }
  if (!isRecord(body)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const rawServer = typeof body.server === "string" ? body.server.trim() : "";
  if (!rawServer) {
    throw new HttpError(400, "Missing required 'server' field");
  }
  const server = parseValidName(rawServer, "server name");
  if (allowedServers !== undefined && !allowedServers.includes(server)) {
    throw new HttpError(403, `This device is not authorized to access server "${server}"`);
  }
  const created = await createUpstreamWebhookRecord({
    sql,
    env,
    userId,
    origin,
    server,
    ...(typeof body.uri === "string" ? { uri: body.uri } : {}),
    ...(typeof body.secret === "string" ? { secret: body.secret } : {}),
  });
  return Response.json(created, { status: 201 });
}

function handleListWebhooks(params: {
  readonly sql: SqlExecLike;
  readonly origin: string;
  readonly allowedServers?: readonly string[];
}): Response {
  const { sql, origin, allowedServers } = params;
  ensureUpstreamWebhooksTable(sql);
  const rows = sql
    .exec<WebhookRow>(
      "SELECT id, server, uri, secret_enc, created_at FROM upstream_webhooks ORDER BY created_at DESC",
    )
    .toArray();
  const filtered =
    allowedServers !== undefined ? rows.filter((r) => allowedServers.includes(r.server)) : rows;
  const webhooks: PublicWebhookRecord[] = filtered.map((r) => ({
    id: r.id,
    server: r.server,
    uri: r.uri,
    webhookUrl: buildPublicWebhookUrl(origin, r.server, r.id),
    createdAt: r.created_at,
  }));
  return Response.json({ webhooks });
}

function handleDeleteWebhook(params: {
  readonly sql: SqlExecLike;
  readonly id: string;
  readonly allowedServers?: readonly string[];
}): Response {
  const { sql, id, allowedServers } = params;
  ensureUpstreamWebhooksTable(sql);
  const row = sql
    .exec<WebhookRow>(
      "SELECT id, server, uri, secret_enc, created_at FROM upstream_webhooks WHERE id = ?",
      id,
    )
    .toArray()[0];
  if (!row) {
    throw new HttpError(404, `Unknown webhook "${id}"`);
  }
  if (allowedServers !== undefined && !allowedServers.includes(row.server)) {
    throw new HttpError(403, `This device is not authorized to access server "${row.server}"`);
  }
  sql.exec("DELETE FROM upstream_webhooks WHERE id = ?", id);
  return Response.json({ deleted: true, id });
}

async function handleRotateWebhookSecret(params: {
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly userId: string;
  readonly origin: string;
  readonly id: string;
  readonly allowedServers?: readonly string[];
  readonly request: Request;
}): Promise<Response> {
  const { sql, env, userId, origin, id, allowedServers, request } = params;
  ensureUpstreamWebhooksTable(sql);
  const row = sql
    .exec<WebhookRow>(
      "SELECT id, server, uri, secret_enc, created_at FROM upstream_webhooks WHERE id = ?",
      id,
    )
    .toArray()[0];
  if (!row) {
    throw new HttpError(404, `Unknown webhook "${id}"`);
  }
  if (allowedServers !== undefined && !allowedServers.includes(row.server)) {
    throw new HttpError(403, `This device is not authorized to access server "${row.server}"`);
  }

  let body: unknown = {};
  const rawBody = await request.text();
  if (rawBody.trim().length > 0) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      throw new HttpError(400, "Body must be valid JSON");
    }
  }
  if (!isRecord(body)) {
    throw new HttpError(400, "Body must be a JSON object");
  }

  const webhookSecret =
    typeof body.secret === "string" && body.secret.trim().length > 0
      ? normalizeWebhookSecretInput(body.secret)
      : generateUpstreamWebhookSecret();
  const secretEnc = await encryptWebhookSecret({
    env,
    userId,
    origin,
    server: row.server,
    id: row.id,
    secret: webhookSecret,
  });
  sql.exec("UPDATE upstream_webhooks SET secret_enc = ? WHERE id = ?", secretEnc, row.id);

  const rotated: RotatedWebhookSecretRecord = {
    webhook: {
      id: row.id,
      server: row.server,
      uri: row.uri,
      webhookUrl: buildPublicWebhookUrl(origin, row.server, row.id),
      createdAt: row.created_at,
    },
    webhookSecret,
  };
  return Response.json(rotated);
}

async function handleDeliverWebhook(params: {
  readonly ctx: WebSocketHostContext;
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly userId: string;
  readonly origin: string;
  readonly server: string;
  readonly id: string;
  readonly request: Request;
}): Promise<Response> {
  const { ctx, sql, env, userId, origin, server, id, request } = params;
  ensureUpstreamWebhooksTable(sql);
  const row = sql
    .exec<WebhookRow>(
      "SELECT id, server, uri, secret_enc, created_at FROM upstream_webhooks WHERE id = ? AND server = ?",
      id,
      server,
    )
    .toArray()[0];
  if (!row) {
    return Response.json({ error: "Unknown webhook" }, { status: 404 });
  }

  const rawBuf = await request.arrayBuffer();
  if (rawBuf.byteLength > MAX_WEBHOOK_BODY_BYTES) {
    return Response.json({ error: "Webhook payload too large" }, { status: 413 });
  }
  const rawBytes = new Uint8Array(rawBuf);

  const masterKey = resolveMasterKeyForEnv(env, origin);
  let secret: string;
  try {
    const decoded = await decryptJsonEnvelope({
      envelopeJson: row.secret_enc,
      purpose: WEBHOOK_SECRET_PURPOSE,
      accountId: userId,
      serverName: `${row.server}:${row.id}`,
      masterKeyMaterial: masterKey,
    });
    if (!isRecord(decoded) || typeof decoded.secret !== "string") {
      return Response.json({ error: "Corrupted webhook secret" }, { status: 500 });
    }
    secret = decoded.secret;
  } catch {
    return Response.json({ error: "Could not decrypt webhook secret" }, { status: 500 });
  }

  const sigHeader = extractSignatureHeader(request.headers);
  const valid = await verifyHmacSha256Signature(secret, rawBytes, sigHeader);
  if (!valid) {
    return Response.json({ error: "Invalid webhook signature" }, { status: 401 });
  }

  const bodyText = new TextDecoder().decode(rawBytes);
  let payload: Record<string, unknown> = {};
  if (bodyText.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(bodyText);
      if (isRecord(parsed)) {
        payload = parsed;
      }
    } catch {
      return Response.json({ error: "Webhook body must be valid JSON" }, { status: 400 });
    }
  }

  const headerEvent =
    request.headers.get("x-clankmail-event")?.trim() ||
    request.headers.get("x-mcpfs-event")?.trim() ||
    "";
  const payloadType = typeof payload.type === "string" ? payload.type.trim() : "";
  const eventType = headerEvent || payloadType || "webhook.event";
  const deliveryId =
    request.headers.get("x-clankmail-delivery")?.trim() ||
    request.headers.get("x-mcpfs-delivery")?.trim() ||
    undefined;
  const uri =
    (typeof payload.uri === "string" && payload.uri.trim().length > 0 ? payload.uri.trim() : undefined) ??
    (row.uri || undefined);
  const subscriptionId =
    typeof payload.subscriptionId === "string" && payload.subscriptionId.trim().length > 0
      ? payload.subscriptionId.trim()
      : row.id;

  emitAccountEventNow(ctx, {
    type: "upstream.event",
    topic: "upstream",
    at: new Date().toISOString(),
    server: row.server,
    subscriptionId,
    eventType,
    ...(deliveryId ? { deliveryId } : {}),
    ...(uri ? { uri } : {}),
    payload,
  });

  return Response.json({ ok: true, delivered: true });
}

export async function handleInternalWebhookRequest(params: {
  readonly ctx: WebSocketHostContext;
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly request: Request;
}): Promise<Response> {
  const { ctx, sql, env, request } = params;
  const url = new URL(request.url);
  const userId = request.headers.get(WEBHOOK_INTERNAL_USER_ID_HEADER)?.trim() ?? "";
  const origin = request.headers.get(WEBHOOK_INTERNAL_ORIGIN_HEADER)?.trim() || url.origin;
  const allowedServers = parseAllowedServersHeader(
    request.headers.get(WEBHOOK_INTERNAL_ALLOWED_SERVERS_HEADER),
  );

  try {
    if (url.pathname === INTERNAL_WEBHOOKS_PREFIX) {
      if (request.method === "GET") {
        return handleListWebhooks({ sql, origin, allowedServers });
      }
      if (request.method === "POST") {
        return await handleCreateWebhook({ sql, env, userId, origin, allowedServers, request });
      }
      return Response.json({ error: "Method Not Allowed" }, { status: 405 });
    }

    const deliverPrefix = `${INTERNAL_WEBHOOKS_PREFIX}/deliver/`;
    if (url.pathname.startsWith(deliverPrefix) && request.method === "POST") {
      const rest = url.pathname.slice(deliverPrefix.length);
      const parts = rest.split("/");
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return Response.json({ error: "Not Found" }, { status: 404 });
      }
      const server = decodeURIComponent(parts[0]);
      const id = decodeURIComponent(parts[1]);
      return await handleDeliverWebhook({ ctx, sql, env, userId, origin, server, id, request });
    }

    const secretPrefix = `${INTERNAL_WEBHOOKS_PREFIX}/`;
    if (url.pathname.startsWith(secretPrefix) && url.pathname.endsWith("/secret") && request.method === "POST") {
      const id = decodeURIComponent(
        url.pathname.slice(secretPrefix.length, url.pathname.length - "/secret".length),
      );
      if (!id || id.includes("/")) {
        return Response.json({ error: "Not Found" }, { status: 404 });
      }
      return await handleRotateWebhookSecret({
        sql,
        env,
        userId,
        origin,
        id,
        ...(allowedServers !== undefined ? { allowedServers } : {}),
        request,
      });
    }

    const itemPrefix = `${INTERNAL_WEBHOOKS_PREFIX}/`;
    if (url.pathname.startsWith(itemPrefix) && request.method === "DELETE") {
      const id = decodeURIComponent(url.pathname.slice(itemPrefix.length));
      if (!id || id.includes("/")) {
        return Response.json({ error: "Not Found" }, { status: 404 });
      }
      return handleDeleteWebhook({ sql, id, allowedServers });
    }

    return Response.json({ error: "Not Found" }, { status: 404 });
  } catch (err) {
    if (err instanceof HttpError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
