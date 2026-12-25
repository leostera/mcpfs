import { HttpError, isRecord } from "../types.js";
import { verifyAndNormalizeIncomingWebhook } from "../incoming-webhooks.js";
import {
  createIncomingWebhookSource,
  listIncomingWebhookSources,
  publishIncomingWebhook,
  readIncomingWebhookSecret,
  revokeIncomingWebhookSource,
  type IncomingWebhookStorage,
} from "./incoming-webhook-store.js";
import { broadcastRecordedAccountEvent, type WebSocketHostContext } from "./mcp/ws-events-hub.js";

export const INTERNAL_INCOMING_WEBHOOKS_PREFIX = "/internal/incoming-webhooks";
export const INCOMING_WEBHOOK_USER_ID_HEADER = "X-Mcpfs-Incoming-User-Id";
export const INCOMING_WEBHOOK_ORIGIN_HEADER = "X-Mcpfs-Incoming-Origin";

function privateJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", Pragma: "no-cache" } });
}

/** Internal-only Account DO entry point. The Worker owns authentication and tenant resolution. */
export async function handleInternalIncomingWebhookRequest(params: {
  readonly ctx: WebSocketHostContext;
  readonly storage: IncomingWebhookStorage;
  readonly env: unknown;
  readonly request: Request;
  readonly scheduleNextAlarm: () => Promise<void>;
}): Promise<Response> {
  const { request, storage, env } = params;
  const userId = request.headers.get(INCOMING_WEBHOOK_USER_ID_HEADER)?.trim();
  const origin = request.headers.get(INCOMING_WEBHOOK_ORIGIN_HEADER)?.trim();
  if (!userId || !origin) return privateJson({ error: "Missing incoming webhook account context" }, 400);
  const account = { userId, origin, env };
  const path = new URL(request.url).pathname;
  try {
    if (path === INTERNAL_INCOMING_WEBHOOKS_PREFIX) {
      if (request.method === "GET") {
        return privateJson({ sources: listIncomingWebhookSources(storage.sql, origin, userId) });
      }
      if (request.method === "POST") {
        let body: unknown;
        try { body = await request.json(); } catch { throw new HttpError(400, "Body must be valid JSON"); }
        if (!isRecord(body) || Object.keys(body).some((key) => key !== "name")) {
          throw new HttpError(400, "Body must contain only a source name");
        }
        return privateJson(await createIncomingWebhookSource({ ...account, storage, name: body.name }), 201);
      }
      return privateJson({ error: "Method Not Allowed" }, 405);
    }
    const deliveryPrefix = `${INTERNAL_INCOMING_WEBHOOKS_PREFIX}/deliver/`;
    if (path.startsWith(deliveryPrefix) && request.method === "POST") {
      const id = path.slice(deliveryPrefix.length);
      if (!/^iwh_[0-9a-f]{32}$/.test(id)) return privateJson({ error: "Not Found" }, 404);
      const secret = await readIncomingWebhookSecret({ ...account, sql: storage.sql, id });
      const delivery = await verifyAndNormalizeIncomingWebhook({ secret, request });
      const published = publishIncomingWebhook({ ...account, storage, id, delivery });
      if (published.event) broadcastRecordedAccountEvent(params.ctx, published.event);
      // Also repair scheduling on duplicates (for example, a retry after scheduling failed).
      await params.scheduleNextAlarm();
      return privateJson({ ok: true, duplicate: published.duplicate, eventId: published.eventId });
    }
    const itemPrefix = `${INTERNAL_INCOMING_WEBHOOKS_PREFIX}/`;
    if (path.startsWith(itemPrefix) && path.endsWith("/test") && request.method === "POST") {
      const id = path.slice(itemPrefix.length, -"/test".length);
      if (!/^iwh_[0-9a-f]{32}$/.test(id)) return privateJson({ error: "Not Found" }, 404);
      const deliveryId = `test_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
      const published = publishIncomingWebhook({
        ...account,
        storage,
        id,
        delivery: { deliveryId, eventType: "test", bodyBytes: 0 },
      });
      if (published.event) broadcastRecordedAccountEvent(params.ctx, published.event);
      await params.scheduleNextAlarm();
      return privateJson({
        ok: true,
        eventId: published.eventId,
        deliveryId,
        eventType: "incoming.test",
        at: published.event?.at ?? new Date().toISOString(),
      });
    }
    if (path.startsWith(itemPrefix) && request.method === "DELETE") {
      const id = path.slice(itemPrefix.length);
      if (!/^iwh_[0-9a-f]{32}$/.test(id)) return privateJson({ error: "Not Found" }, 404);
      revokeIncomingWebhookSource(storage.sql, id);
      return privateJson({ revoked: true, id });
    }
    return privateJson({ error: "Not Found" }, 404);
  } catch (error) {
    if (error instanceof HttpError) return privateJson({ error: error.message }, error.status);
    // Never surface payloads, signing secrets, or storage/crypto internals on the public route.
    return privateJson({ error: "Incoming webhook operation failed" }, 500);
  }
}
