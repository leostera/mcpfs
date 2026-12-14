import {
  type McpElicitationAction,
  type McpElicitationRequestEvent,
  type McpElicitationResponse,
} from "../../mcp-client.js";
import { HttpError, isRecord } from "../../types.js";
import { emitAccountEventNow, type WebSocketHostContext } from "./ws-events-hub.js";

export const INTERNAL_ELICITATIONS_PREFIX = "/internal/elicitations";
export const ELICITATION_INTERNAL_ALLOWED_SERVERS_HEADER = "x-mcpfs-allowed-servers";

const DEFAULT_ELICITATION_TTL_MS = 300_000;

export interface ElicitationSqlLike {
  exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): T[] };
}

type PendingElicitationRow = {
  [key: string]: SqlStorageValue;
  readonly id: string;
  readonly server: string;
  readonly tool: string;
  readonly server_request_id: string;
  readonly mode: string;
  readonly message: string;
  readonly url: string | null;
  readonly requested_schema_json: string | null;
  readonly status: string;
  readonly created_at: string;
  readonly expires_at: string;
};

export interface PublicElicitationRecord {
  readonly id: string;
  readonly server: string;
  readonly tool: string;
  readonly mode: "form" | "url";
  readonly message: string;
  readonly requestedSchema?: Record<string, unknown>;
  readonly url?: string;
  readonly status: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

interface LivePendingElicitation {
  readonly id: string;
  readonly server: string;
  readonly tool: string;
  readonly expiresAtMs: number;
  readonly respond: (response: McpElicitationResponse) => Promise<void>;
}

const LIVE_ELICITATIONS_BY_DO = new WeakMap<
  WebSocketHostContext,
  Map<string, LivePendingElicitation>
>();

function getLiveElicitationMap(ctx: WebSocketHostContext): Map<string, LivePendingElicitation> {
  let map = LIVE_ELICITATIONS_BY_DO.get(ctx);
  if (!map) {
    map = new Map();
    LIVE_ELICITATIONS_BY_DO.set(ctx, map);
  }
  return map;
}

function ensurePendingElicitationsTable(sql: ElicitationSqlLike): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS pending_elicitations (
      id TEXT PRIMARY KEY,
      server TEXT NOT NULL,
      tool TEXT NOT NULL,
      server_request_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      message TEXT NOT NULL,
      url TEXT,
      requested_schema_json TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )
  `);
}

function rowToPublicElicitation(row: PendingElicitationRow): PublicElicitationRecord {
  let requestedSchema: Record<string, unknown> | undefined;
  if (row.requested_schema_json) {
    try {
      const parsed: unknown = JSON.parse(row.requested_schema_json);
      if (isRecord(parsed)) requestedSchema = parsed;
    } catch {
      // Ignore malformed stored schema.
    }
  }
  return {
    id: row.id,
    server: row.server,
    tool: row.tool,
    mode: row.mode === "url" ? "url" : "form",
    message: row.message,
    ...(requestedSchema ? { requestedSchema } : {}),
    ...(row.url ? { url: row.url } : {}),
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function parseAllowedServersHeader(headerValue: string | null): readonly string[] | undefined {
  if (!headerValue) return undefined;
  try {
    const parsed: unknown = JSON.parse(headerValue);
    if (Array.isArray(parsed) && parsed.every((v): v is string => typeof v === "string")) {
      return parsed;
    }
  } catch {
    // Ignore malformed header.
  }
  return undefined;
}

function isServerAllowed(server: string, allowedServers?: readonly string[]): boolean {
  if (allowedServers === undefined) return true;
  return allowedServers.includes(server);
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export interface RegisteredElicitationHandle {
  readonly id: string;
  readonly finalizeIfPending: (reason: "timeout" | "cancel") => void;
}

export function registerPendingElicitation(params: {
  readonly ctx: WebSocketHostContext;
  readonly sql: ElicitationSqlLike;
  readonly server: string;
  readonly tool: string;
  readonly event: McpElicitationRequestEvent;
}): RegisteredElicitationHandle {
  const { ctx, sql, server, tool, event } = params;
  ensurePendingElicitationsTable(sql);

  const nowMs = Date.now();
  const expiresAtMs = nowMs + DEFAULT_ELICITATION_TTL_MS;
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(expiresAtMs).toISOString();
  const id = `elicit_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;

  sql.exec(
    `INSERT INTO pending_elicitations
       (id, server, tool, server_request_id, mode, message, url, requested_schema_json, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    id,
    server,
    tool,
    String(event.requestId),
    event.mode,
    event.message,
    event.url ?? null,
    event.requestedSchema ? JSON.stringify(event.requestedSchema) : null,
    createdAt,
    expiresAt,
  );

  const liveMap = getLiveElicitationMap(ctx);
  liveMap.set(id, {
    id,
    server,
    tool,
    expiresAtMs,
    respond: event.respond,
  });

  emitAccountEventNow(ctx, {
    type: "elicitation.requested",
    topic: "elicitations",
    at: createdAt,
    id,
    server,
    tool,
    mode: event.mode,
    message: event.message,
    ...(event.requestedSchema ? { requestedSchema: event.requestedSchema } : {}),
    ...(event.url ? { url: event.url } : {}),
    expiresAt,
  });

  return {
    id,
    finalizeIfPending: (reason) => {
      if (!liveMap.delete(id)) return;
      try {
        sql.exec(
          "UPDATE pending_elicitations SET status = ? WHERE id = ? AND status = 'pending'",
          reason,
          id,
        );
      } catch {
        // Ignore cleanup SQL errors.
      }
      emitAccountEventNow(ctx, {
        type: "elicitation.resolved",
        topic: "elicitations",
        at: new Date().toISOString(),
        id,
        server,
        tool,
        action: reason,
      });
    },
  };
}

function parseAction(raw: unknown): McpElicitationAction {
  if (raw === "accept" || raw === "decline" || raw === "cancel") {
    return raw;
  }
  throw new HttpError(400, 'Field "action" must be "accept", "decline", or "cancel"');
}

function parseRespondBody(raw: unknown): McpElicitationResponse {
  if (!isRecord(raw)) {
    throw new HttpError(400, "Elicitation response body must be a JSON object");
  }
  const action = parseAction(raw.action);
  if (raw.content !== undefined && !isRecord(raw.content)) {
    throw new HttpError(400, 'Field "content" must be an object when provided');
  }
  return {
    action,
    ...(isRecord(raw.content) ? { content: raw.content } : {}),
  };
}

function listActiveElicitations(
  ctx: WebSocketHostContext,
  sql: ElicitationSqlLike,
  allowedServers?: readonly string[],
): PublicElicitationRecord[] {
  ensurePendingElicitationsTable(sql);
  const nowIso = new Date().toISOString();
  const liveMap = getLiveElicitationMap(ctx);
  const rows = sql
    .exec<PendingElicitationRow>(
      `SELECT id, server, tool, server_request_id, mode, message, url, requested_schema_json, status, created_at, expires_at
       FROM pending_elicitations
       WHERE status = 'pending' AND expires_at > ?
       ORDER BY created_at DESC`,
      nowIso,
    )
    .toArray();
  return rows
    .filter((row) => liveMap.has(row.id) && isServerAllowed(row.server, allowedServers))
    .map(rowToPublicElicitation);
}

export async function handleInternalElicitationRequest(params: {
  readonly ctx: WebSocketHostContext;
  readonly sql: ElicitationSqlLike;
  readonly request: Request;
}): Promise<Response> {
  const { ctx, sql, request } = params;
  const url = new URL(request.url);
  const allowedServers = parseAllowedServersHeader(
    request.headers.get(ELICITATION_INTERNAL_ALLOWED_SERVERS_HEADER),
  );

  try {
    if (request.method === "GET" && url.pathname === INTERNAL_ELICITATIONS_PREFIX) {
      return jsonResp({ elicitations: listActiveElicitations(ctx, sql, allowedServers) });
    }

    const respondPrefix = `${INTERNAL_ELICITATIONS_PREFIX}/`;
    if (
      request.method === "POST" &&
      url.pathname.startsWith(respondPrefix) &&
      url.pathname.endsWith("/respond")
    ) {
      const encodedId = url.pathname.slice(respondPrefix.length, -"/respond".length);
      const id = decodeURIComponent(encodedId);
      if (!id) throw new HttpError(400, "Missing elicitation id");

      ensurePendingElicitationsTable(sql);
      const row = sql
        .exec<PendingElicitationRow>(
          `SELECT id, server, tool, server_request_id, mode, message, url, requested_schema_json, status, created_at, expires_at
           FROM pending_elicitations WHERE id = ?`,
          id,
        )
        .toArray()[0];
      if (!row || !isServerAllowed(row.server, allowedServers)) {
        throw new HttpError(404, `Unknown elicitation "${id}"`);
      }
      if (row.status !== "pending") {
        throw new HttpError(409, `Elicitation "${id}" was already resolved (${row.status})`);
      }

      const liveMap = getLiveElicitationMap(ctx);
      const live = liveMap.get(id);
      if (!live || live.expiresAtMs <= Date.now()) {
        liveMap.delete(id);
        sql.exec(
          "UPDATE pending_elicitations SET status = 'timeout' WHERE id = ? AND status = 'pending'",
          id,
        );
        throw new HttpError(410, `Elicitation "${id}" expired or its upstream stream closed`);
      }

      let rawBody: unknown;
      try {
        rawBody = await request.json();
      } catch {
        throw new HttpError(400, "Invalid JSON body");
      }
      const responsePayload = parseRespondBody(rawBody);

      liveMap.delete(id);
      try {
        await live.respond(responsePayload);
      } catch (err) {
        if (live.expiresAtMs > Date.now()) {
          liveMap.set(id, live);
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new HttpError(502, `Failed to deliver elicitation response upstream: ${msg}`);
      }

      sql.exec("UPDATE pending_elicitations SET status = ? WHERE id = ?", responsePayload.action, id);
      emitAccountEventNow(ctx, {
        type: "elicitation.resolved",
        topic: "elicitations",
        at: new Date().toISOString(),
        id,
        server: row.server,
        tool: row.tool,
        action: responsePayload.action,
      });

      return jsonResp({ ok: true, id, action: responsePayload.action });
    }

    return jsonResp({ error: "Not found" }, 404);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResp({ error: err.message }, err.status);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return jsonResp({ error: msg }, 500);
  }
}
