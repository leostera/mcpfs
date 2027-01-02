import { Hono } from "hono";
import {
  EVENT_SUB_ALLOWED_SERVERS_HEADER,
  EVENT_SUB_ALLOWED_SKILLS_HEADER,
  EVENT_SUB_ALLOWED_WORKSPACES_HEADER,
  EVENT_SUB_ORIGIN_HEADER,
  EVENT_SUB_USER_ID_HEADER,
  INTERNAL_EVENT_SUBS_PREFIX,
  INTERNAL_EVENTS_HISTORY_PATH,
} from "../account/event-subscriptions.js";
import {
  ELICITATION_INTERNAL_ALLOWED_SERVERS_HEADER,
  INTERNAL_ELICITATIONS_PREFIX,
} from "../account/mcp/elicitations.js";
import {
  buildInternalEventsRequest,
  parseEventTopicsParam,
} from "../account/mcp/ws-events-hub.js";
import {
  INTERNAL_WEBHOOKS_PREFIX,
  MAX_WEBHOOK_BODY_BYTES,
  WEBHOOK_INTERNAL_ALLOWED_SERVERS_HEADER,
  WEBHOOK_INTERNAL_ORIGIN_HEADER,
  WEBHOOK_INTERNAL_USER_ID_HEADER,
} from "../account/upstream-webhooks.js";
import {
  INTERNAL_SEP3415_UPSTREAM_PREFIX,
  SEP3415_UPSTREAM_ALLOWED_SERVERS_HEADER,
  SEP3415_UPSTREAM_CALLBACK_PREFIX,
  SEP3415_UPSTREAM_ORIGIN_HEADER,
  SEP3415_UPSTREAM_USER_ID_HEADER,
} from "../account/sep3415-upstream.js";
import {
  INTERNAL_SERVER_EVENTS_PREFIX,
  SERVER_EVENTS_ALLOWED_SERVERS_HEADER,
  SERVER_EVENTS_ORIGIN_HEADER,
  SERVER_EVENTS_USER_ID_HEADER,
} from "../account/server-events-setup.js";
import {
  MAX_INCOMING_WEBHOOK_SETUP_BYTES,
  readBoundedIncomingWebhookBody,
} from "../incoming-webhooks.js";
import { extractTenantSubdomain, isPublicDomainHost, resolvePublicDomain } from "../email-auth.js";
import { HttpError, parseValidName } from "../types.js";
import {
  assertUnscopedDeviceSession,
  authenticateContextDeviceOrWebCookie,
  decodePathParam,
  parseServerPathParam,
  type McpfsAppEnv,
} from "./context.js";

function resolveWebhookPublicOrigin(
  url: URL,
  userId: string,
  configuredPublicDomain?: string,
): string {
  const publicDomain = resolvePublicDomain(configuredPublicDomain);
  if (isPublicDomainHost(url.hostname, publicDomain)) {
    return `https://${userId}.${publicDomain}`;
  }
  return url.origin;
}

function cloneMutableResponse(res: Response): Response {
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: new Headers(res.headers),
  });
}

function buildWebhookManagementHeaders(params: {
  readonly userId: string;
  readonly origin: string;
  readonly allowedServers?: readonly string[];
  readonly contentType?: string;
}): Headers {
  const headers = new Headers({
    [WEBHOOK_INTERNAL_USER_ID_HEADER]: params.userId,
    [WEBHOOK_INTERNAL_ORIGIN_HEADER]: params.origin,
  });
  if (params.allowedServers !== undefined) {
    headers.set(WEBHOOK_INTERNAL_ALLOWED_SERVERS_HEADER, JSON.stringify(params.allowedServers));
  }
  if (params.contentType) {
    headers.set("Content-Type", params.contentType);
  }
  return headers;
}

function buildEventSubscriptionHeaders(params: {
  readonly userId: string;
  readonly origin: string;
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
  readonly contentType?: string;
}): Headers {
  const headers = new Headers({
    [EVENT_SUB_USER_ID_HEADER]: params.userId,
    [EVENT_SUB_ORIGIN_HEADER]: params.origin,
  });
  if (params.allowedServers !== undefined) {
    headers.set(EVENT_SUB_ALLOWED_SERVERS_HEADER, JSON.stringify(params.allowedServers));
  }
  if (params.allowedSkills !== undefined) {
    headers.set(EVENT_SUB_ALLOWED_SKILLS_HEADER, JSON.stringify(params.allowedSkills));
  }
  if (params.allowedWorkspaces !== undefined) {
    headers.set(EVENT_SUB_ALLOWED_WORKSPACES_HEADER, JSON.stringify(params.allowedWorkspaces));
  }
  if (params.contentType) {
    headers.set("Content-Type", params.contentType);
  }
  return headers;
}

function clonePrivateResponse(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "private, no-store");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function buildServerEventsHeaders(params: {
  readonly userId: string;
  readonly origin: string;
  readonly allowedServers?: readonly string[];
  readonly contentType?: string;
}): Headers {
  const headers = new Headers({
    [SERVER_EVENTS_USER_ID_HEADER]: params.userId,
    [SERVER_EVENTS_ORIGIN_HEADER]: params.origin,
  });
  if (params.allowedServers !== undefined) {
    headers.set(SERVER_EVENTS_ALLOWED_SERVERS_HEADER, JSON.stringify(params.allowedServers));
  }
  if (params.contentType) {
    headers.set("Content-Type", params.contentType);
  }
  return headers;
}

export function createEventsRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.get("/api/servers/:name/events", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Server events are not available on this AccountStub");
    }
    const serverName = parseServerPathParam(c.req.param("name"));
    if (auth.allowedServers !== undefined && !auth.allowedServers.includes(serverName)) {
      throw new HttpError(403, `This device is not authorized to access server "${serverName}"`);
    }
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    return clonePrivateResponse(
      await auth.stub.fetch(
        new Request(
          `${url.origin}${INTERNAL_SERVER_EVENTS_PREFIX}/${encodeURIComponent(serverName)}`,
          {
            method: "GET",
            headers: buildServerEventsHeaders({
              userId: auth.userId,
              origin: webhookOrigin,
              allowedServers: auth.allowedServers,
            }),
          },
        ),
      ),
    );
  });

  app.post("/api/servers/:name/events/setup", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Server events are not available on this AccountStub");
    }
    const serverName = parseServerPathParam(c.req.param("name"));
    const body = await readBoundedIncomingWebhookBody(c.req.raw, MAX_INCOMING_WEBHOOK_SETUP_BYTES);
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    return clonePrivateResponse(
      await auth.stub.fetch(
        new Request(
          `${url.origin}${INTERNAL_SERVER_EVENTS_PREFIX}/${encodeURIComponent(serverName)}/setup`,
          {
            method: "POST",
            headers: buildServerEventsHeaders({
              userId: auth.userId,
              origin: webhookOrigin,
              contentType: "application/json",
            }),
            body,
          },
        ),
      ),
    );
  });

  app.post("/api/servers/:name/events/test", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Server events are not available on this AccountStub");
    }
    const serverName = parseServerPathParam(c.req.param("name"));
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    return clonePrivateResponse(
      await auth.stub.fetch(
        new Request(
          `${url.origin}${INTERNAL_SERVER_EVENTS_PREFIX}/${encodeURIComponent(serverName)}/test`,
          {
            method: "POST",
            headers: buildServerEventsHeaders({
              userId: auth.userId,
              origin: webhookOrigin,
            }),
          },
        ),
      ),
    );
  });

  app.get("/.well-known/mcp-webhook-receiver.json", (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);
    if (isPublicDomainHost(url.hostname, publicDomain)) {
      const tenant = extractTenantSubdomain(url.hostname, publicDomain);
      if (!tenant) {
        return Response.json(
          { error: "SEP-3415 webhook receiver metadata requires an account subdomain" },
          { status: 404 },
        );
      }
    }
    return Response.json(
      {
        receivers: [SEP3415_UPSTREAM_CALLBACK_PREFIX],
      },
      {
        status: 200,
        headers: {
          "Cache-Control": "public, max-age=300",
          "Access-Control-Allow-Origin": "*",
        },
      },
    );
  });

  app.get("/api/events/upstream", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Upstream event subscriptions are not available on this AccountStub");
    }
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    const headers = new Headers({
      [SEP3415_UPSTREAM_USER_ID_HEADER]: auth.userId,
      [SEP3415_UPSTREAM_ORIGIN_HEADER]: webhookOrigin,
    });
    if (auth.allowedServers !== undefined) {
      headers.set(SEP3415_UPSTREAM_ALLOWED_SERVERS_HEADER, JSON.stringify(auth.allowedServers));
    }
    return cloneMutableResponse(
      await auth.stub.fetch(
        new Request(`${url.origin}${INTERNAL_SEP3415_UPSTREAM_PREFIX}`, {
          method: "GET",
          headers,
        }),
      ),
    );
  });

  app.post("/api/webhooks/sep3415/:server/:id", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);
    const tenant = extractTenantSubdomain(url.hostname, publicDomain);
    if (!tenant) {
      throw new HttpError(404, "SEP-3415 webhook endpoint requires an account subdomain");
    }
    const server = parseValidName(decodePathParam(c.req.param("server"), "server name"), "server name");
    const id = decodePathParam(c.req.param("id"), "subscription id");
    const declaredLen = Number(c.req.raw.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLen) && declaredLen > MAX_WEBHOOK_BODY_BYTES) {
      throw new HttpError(413, "Webhook payload too large");
    }
    const rawBody = await c.req.raw.arrayBuffer();
    if (rawBody.byteLength > MAX_WEBHOOK_BODY_BYTES) {
      throw new HttpError(413, "Webhook payload too large");
    }
    const stub = resolveAccountStub(tenant);
    if (typeof stub.fetch !== "function") {
      throw new HttpError(501, "Webhooks are not available on this AccountStub");
    }
    const headers = new Headers({
      [SEP3415_UPSTREAM_USER_ID_HEADER]: tenant,
      [SEP3415_UPSTREAM_ORIGIN_HEADER]: url.origin,
    });
    for (const hdr of [
      "content-type",
      "webhook-id",
      "webhook-timestamp",
      "webhook-signature",
      "x-mcp-subscription-id",
    ]) {
      const val = c.req.raw.headers.get(hdr);
      if (val !== null) headers.set(hdr, val);
    }
    return cloneMutableResponse(
      await stub.fetch(
        new Request(
          `${url.origin}${INTERNAL_SEP3415_UPSTREAM_PREFIX}/deliver/${encodeURIComponent(server)}/${encodeURIComponent(id)}`,
          {
            method: "POST",
            headers,
            body: rawBody,
          },
        ),
      ),
    );
  });

  app.get("/api/events", async (c) => {
    const upgrade = c.req.raw.headers.get("Upgrade")?.trim().toLowerCase();
    if (upgrade !== "websocket") {
      return Response.json(
        { error: "Expected Upgrade: websocket" },
        { status: 426, headers: { Upgrade: "websocket" } },
      );
    }

    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);

    // Protect cookie/Access-authenticated WebSocket handshakes against Cross-Site
    // WebSocket Hijacking (CSWSH): browsers always send Origin on WS upgrades.
    if (auth.authMode === "web-cookie" || auth.authMode === "cloudflare-access") {
      const origin = c.req.raw.headers.get("Origin")?.trim();
      if (!origin || origin !== url.origin) {
        throw new HttpError(403, "Cross-origin WebSocket upgrade blocked");
      }
    }

    const topics = parseEventTopicsParam(url.searchParams.get("topics"));
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "WebSocket events are not available on this AccountStub");
    }

    const deviceId = auth.deviceId ?? `${auth.authMode}:${auth.userId}`;
    const internalReq = buildInternalEventsRequest({
      origin: url.origin,
      deviceId,
      authMode: auth.authMode,
      ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
      ...(auth.allowedSkills !== undefined ? { allowedSkills: auth.allowedSkills } : {}),
      ...(auth.allowedWorkspaces !== undefined
        ? { allowedWorkspaces: auth.allowedWorkspaces }
        : {}),
      topics,
    });
    return auth.stub.fetch(internalReq);
  });

  app.get("/api/events/subscriptions", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Event subscriptions are not available on this AccountStub");
    }
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    return cloneMutableResponse(
      await auth.stub.fetch(
        new Request(`${url.origin}${INTERNAL_EVENT_SUBS_PREFIX}`, {
          method: "GET",
          headers: buildEventSubscriptionHeaders({
            userId: auth.userId,
            origin: webhookOrigin,
            allowedServers: auth.allowedServers,
            allowedSkills: auth.allowedSkills,
            allowedWorkspaces: auth.allowedWorkspaces,
          }),
        }),
      ),
    );
  });

  app.post("/api/events/subscriptions", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Event subscriptions are not available on this AccountStub");
    }
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    const bodyText = await c.req.raw.text();
    return cloneMutableResponse(
      await auth.stub.fetch(
        new Request(`${url.origin}${INTERNAL_EVENT_SUBS_PREFIX}`, {
          method: "POST",
          headers: buildEventSubscriptionHeaders({
            userId: auth.userId,
            origin: webhookOrigin,
            allowedServers: auth.allowedServers,
            allowedSkills: auth.allowedSkills,
            allowedWorkspaces: auth.allowedWorkspaces,
            contentType: "application/json",
          }),
          body: bodyText,
        }),
      ),
    );
  });

  app.patch("/api/events/subscriptions/:id", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Event subscriptions are not available on this AccountStub");
    }
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    const id = decodePathParam(c.req.param("id"), "subscription id");
    const bodyText = await c.req.raw.text();
    return cloneMutableResponse(
      await auth.stub.fetch(
        new Request(`${url.origin}${INTERNAL_EVENT_SUBS_PREFIX}/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: buildEventSubscriptionHeaders({
            userId: auth.userId,
            origin: webhookOrigin,
            allowedServers: auth.allowedServers,
            allowedSkills: auth.allowedSkills,
            allowedWorkspaces: auth.allowedWorkspaces,
            contentType: "application/json",
          }),
          body: bodyText,
        }),
      ),
    );
  });

  app.delete("/api/events/subscriptions/:id", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Event subscriptions are not available on this AccountStub");
    }
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    const id = decodePathParam(c.req.param("id"), "subscription id");
    return cloneMutableResponse(
      await auth.stub.fetch(
        new Request(`${url.origin}${INTERNAL_EVENT_SUBS_PREFIX}/${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: buildEventSubscriptionHeaders({
            userId: auth.userId,
            origin: webhookOrigin,
            allowedServers: auth.allowedServers,
            allowedSkills: auth.allowedSkills,
            allowedWorkspaces: auth.allowedWorkspaces,
          }),
        }),
      ),
    );
  });

  app.get("/api/events/history", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Event history is not available on this AccountStub");
    }
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    return cloneMutableResponse(
      await auth.stub.fetch(
        new Request(`${url.origin}${INTERNAL_EVENTS_HISTORY_PATH}${url.search}`, {
          method: "GET",
          headers: buildEventSubscriptionHeaders({
            userId: auth.userId,
            origin: webhookOrigin,
            allowedServers: auth.allowedServers,
            allowedSkills: auth.allowedSkills,
            allowedWorkspaces: auth.allowedWorkspaces,
          }),
        }),
      ),
    );
  });

  app.get("/api/webhooks", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Webhooks are not available on this AccountStub");
    }
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    return clonePrivateResponse(
      await auth.stub.fetch(
        new Request(`${url.origin}${INTERNAL_WEBHOOKS_PREFIX}`, {
          method: "GET",
          headers: buildWebhookManagementHeaders({
            userId: auth.userId,
            origin: webhookOrigin,
            allowedServers: auth.allowedServers,
          }),
        }),
      ),
    );
  });

  app.post("/api/webhooks", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Webhooks are not available on this AccountStub");
    }
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    const bodyText = await c.req.raw.text();
    return clonePrivateResponse(
      await auth.stub.fetch(
        new Request(`${url.origin}${INTERNAL_WEBHOOKS_PREFIX}`, {
          method: "POST",
          headers: buildWebhookManagementHeaders({
            userId: auth.userId,
            origin: webhookOrigin,
            allowedServers: auth.allowedServers,
            contentType: "application/json",
          }),
          body: bodyText,
        }),
      ),
    );
  });

  app.delete("/api/webhooks/:id", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Webhooks are not available on this AccountStub");
    }
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    const id = decodePathParam(c.req.param("id"), "webhook id");
    return clonePrivateResponse(
      await auth.stub.fetch(
        new Request(`${url.origin}${INTERNAL_WEBHOOKS_PREFIX}/${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: buildWebhookManagementHeaders({
            userId: auth.userId,
            origin: webhookOrigin,
            allowedServers: auth.allowedServers,
          }),
        }),
      ),
    );
  });

  app.post("/api/webhooks/:id/secret", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Webhooks are not available on this AccountStub");
    }
    const webhookOrigin = resolveWebhookPublicOrigin(url, auth.userId, authEnv.MCPFS_PUBLIC_DOMAIN);
    const id = decodePathParam(c.req.param("id"), "webhook id");
    const bodyText = await c.req.raw.text();
    return clonePrivateResponse(
      await auth.stub.fetch(
        new Request(
          `${url.origin}${INTERNAL_WEBHOOKS_PREFIX}/${encodeURIComponent(id)}/secret`,
          {
            method: "POST",
            headers: buildWebhookManagementHeaders({
              userId: auth.userId,
              origin: webhookOrigin,
              allowedServers: auth.allowedServers,
              contentType: "application/json",
            }),
            body: bodyText,
          },
        ),
      ),
    );
  });

  app.post("/api/webhooks/upstream/:server/:id", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);
    const tenant = extractTenantSubdomain(url.hostname, publicDomain);
    if (!tenant) {
      throw new HttpError(404, "Webhook endpoint requires an account subdomain");
    }
    const server = parseValidName(decodePathParam(c.req.param("server"), "server name"), "server name");
    const id = decodePathParam(c.req.param("id"), "webhook id");
    const declaredLen = Number(c.req.raw.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLen) && declaredLen > MAX_WEBHOOK_BODY_BYTES) {
      throw new HttpError(413, "Webhook payload too large");
    }
    const rawBody = await c.req.raw.arrayBuffer();
    if (rawBody.byteLength > MAX_WEBHOOK_BODY_BYTES) {
      throw new HttpError(413, "Webhook payload too large");
    }
    const stub = resolveAccountStub(tenant);
    if (typeof stub.fetch !== "function") {
      throw new HttpError(501, "Webhooks are not available on this AccountStub");
    }
    const headers = new Headers({
      [WEBHOOK_INTERNAL_USER_ID_HEADER]: tenant,
      [WEBHOOK_INTERNAL_ORIGIN_HEADER]: url.origin,
    });
    for (const hdr of [
      "content-type",
      "x-clankmail-signature-256",
      "x-mcpfs-signature-256",
      "x-hub-signature-256",
      "x-clankmail-event",
      "x-mcpfs-event",
      "x-clankmail-delivery",
      "x-mcpfs-delivery",
    ]) {
      const val = c.req.raw.headers.get(hdr);
      if (val !== null) headers.set(hdr, val);
    }
    return cloneMutableResponse(
      await stub.fetch(
        new Request(
          `${url.origin}${INTERNAL_WEBHOOKS_PREFIX}/deliver/${encodeURIComponent(server)}/${encodeURIComponent(id)}`,
          {
            method: "POST",
            headers,
            body: rawBody,
          },
        ),
      ),
    );
  });

  app.get("/api/elicitations", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Elicitations are not available on this AccountStub");
    }
    const headers = new Headers();
    if (auth.allowedServers !== undefined) {
      headers.set(ELICITATION_INTERNAL_ALLOWED_SERVERS_HEADER, JSON.stringify(auth.allowedServers));
    }
    return cloneMutableResponse(
      await auth.stub.fetch(
        new Request(`${url.origin}${INTERNAL_ELICITATIONS_PREFIX}`, {
          method: "GET",
          headers,
        }),
      ),
    );
  });

  app.post("/api/elicitations/:id/respond", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "Elicitations are not available on this AccountStub");
    }
    const id = decodePathParam(c.req.param("id"), "elicitation id");
    const headers = new Headers({ "Content-Type": "application/json" });
    if (auth.allowedServers !== undefined) {
      headers.set(ELICITATION_INTERNAL_ALLOWED_SERVERS_HEADER, JSON.stringify(auth.allowedServers));
    }
    const bodyText = await c.req.raw.text();
    return cloneMutableResponse(
      await auth.stub.fetch(
        new Request(`${url.origin}${INTERNAL_ELICITATIONS_PREFIX}/${encodeURIComponent(id)}/respond`, {
          method: "POST",
          headers,
          body: bodyText,
        }),
      ),
    );
  });

  return app;
}
