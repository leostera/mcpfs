import { Hono } from "hono";
import { extractTenantSubdomain, isPublicDomainHost, resolvePublicDomain } from "../email-auth.js";
import {
  INCOMING_WEBHOOK_CALLBACK_PREFIX,
  INCOMING_WEBHOOK_ORIGIN_HEADER,
  INCOMING_WEBHOOK_USER_ID_HEADER,
  INTERNAL_INCOMING_WEBHOOKS_PREFIX,
  MAX_INCOMING_WEBHOOK_SETUP_BYTES,
  isIncomingWebhookLoopbackHost,
  parseIncomingWebhookId,
  readBoundedIncomingWebhookBody,
} from "../incoming-webhooks.js";
import { HttpError } from "../types.js";
import {
  assertUnscopedDeviceSession,
  authenticateContextDeviceOrWebCookie,
  decodePathParam,
  type McpfsAppEnv,
  type McpfsContext,
} from "./context.js";

function privateResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  return new Response(response.body, { status: response.status, headers });
}

function sourceId(c: McpfsContext): string {
  return parseIncomingWebhookId(decodePathParam(c.req.param("id") ?? "", "source identifier"));
}

async function manageSources(c: McpfsContext, id?: string, suffix = ""): Promise<Response> {
  const auth = await authenticateContextDeviceOrWebCookie(c);
  assertUnscopedDeviceSession(auth);
  if (typeof auth.stub.fetch !== "function") {
    throw new HttpError(501, "Incoming webhooks are not available on this AccountStub");
  }
  const url = c.get("reqUrl");
  const publicDomain = resolvePublicDomain(c.get("authEnv").MCPFS_PUBLIC_DOMAIN);
  const origin = isPublicDomainHost(url.hostname, publicDomain)
    ? `https://${auth.userId}.${publicDomain}`
    : url.origin;
  const headers = new Headers({
    [INCOMING_WEBHOOK_USER_ID_HEADER]: auth.userId,
    [INCOMING_WEBHOOK_ORIGIN_HEADER]: origin,
  });
  const body = c.req.method === "POST" && suffix === ""
    ? await readBoundedIncomingWebhookBody(c.req.raw, MAX_INCOMING_WEBHOOK_SETUP_BYTES)
    : undefined;
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const path = `${INTERNAL_INCOMING_WEBHOOKS_PREFIX}${id === undefined ? "" : `/${id}${suffix}`}`;
  return privateResponse(await auth.stub.fetch(new Request(`${url.origin}${path}`, {
    method: c.req.method,
    headers,
    ...(body !== undefined ? { body } : {}),
  })));
}

export function createIncomingWebhookRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();
  app.get("/api/events/sources", (c) => manageSources(c));
  app.post("/api/events/sources", (c) => manageSources(c));
  app.post("/api/events/sources/:id/test", (c) => manageSources(c, sourceId(c), "/test"));
  app.delete("/api/events/sources/:id", (c) => manageSources(c, sourceId(c)));

  app.post(`${INCOMING_WEBHOOK_CALLBACK_PREFIX}:id`, async (c) => {
    const url = c.get("reqUrl");
    const publicDomain = resolvePublicDomain(c.get("authEnv").MCPFS_PUBLIC_DOMAIN);
    // An explicit account query is local-only. On public hosts the hostname is the
    // sole tenant authority; signatures remain mandatory in either case.
    const tenant = isIncomingWebhookLoopbackHost(url.hostname)
      ? url.searchParams.get("account")
      : extractTenantSubdomain(url.hostname, publicDomain);
    if (!tenant || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(tenant)) {
      throw new HttpError(404, "Incoming webhook requires an account subdomain or loopback account");
    }
    const id = sourceId(c);
    const body = await readBoundedIncomingWebhookBody(c.req.raw);
    const stub = c.get("resolveAccountStub")(tenant);
    if (typeof stub.fetch !== "function") {
      throw new HttpError(501, "Incoming webhooks are not available on this AccountStub");
    }
    const headers = new Headers({
      [INCOMING_WEBHOOK_USER_ID_HEADER]: tenant,
      [INCOMING_WEBHOOK_ORIGIN_HEADER]: url.origin,
    });
    // Never forward authorization, cookies, sender-supplied internal scope, or other headers.
    for (const name of ["content-type", "webhook-id", "webhook-timestamp", "webhook-signature"]) {
      const value = c.req.raw.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return privateResponse(await stub.fetch(new Request(
      `${url.origin}${INTERNAL_INCOMING_WEBHOOKS_PREFIX}/deliver/${id}`,
      { method: "POST", headers, body },
    )));
  });
  return app;
}
