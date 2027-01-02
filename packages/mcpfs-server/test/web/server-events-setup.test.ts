import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  handleInternalServerEventsRequest,
  INTERNAL_SERVER_EVENTS_PREFIX,
  SERVER_EVENTS_ALLOWED_SERVERS_HEADER,
  SERVER_EVENTS_ORIGIN_HEADER,
  SERVER_EVENTS_USER_ID_HEADER,
  type ServerEventsSetupResponse,
  type ServerEventsStatusResponse,
  type ServerEventsTestResponse,
} from "../../src/account/server-events-setup.js";
import {
  computeHmacSha256Hex,
  handleInternalWebhookRequest,
  INTERNAL_WEBHOOKS_PREFIX,
  WEBHOOK_INTERNAL_ALLOWED_SERVERS_HEADER,
  WEBHOOK_INTERNAL_ORIGIN_HEADER,
  WEBHOOK_INTERNAL_USER_ID_HEADER,
} from "../../src/account/upstream-webhooks.js";
import {
  handleInternalIncomingWebhookRequest,
  INCOMING_WEBHOOK_ORIGIN_HEADER,
  INCOMING_WEBHOOK_USER_ID_HEADER,
  INTERNAL_INCOMING_WEBHOOKS_PREFIX,
} from "../../src/account/incoming-webhooks.js";
import type { IncomingWebhookStorage } from "../../src/account/incoming-webhook-store.js";
import {
  type WebSocketHostContext,
  type WsEventAttachment,
} from "../../src/account/mcp/ws-events-hub.js";
import { ensureSep3415EventsSchema } from "../../src/account/sep3415-events.js";
import { ensureEventSubscriptionsSchema } from "../../src/account/event-subscriptions.js";
import type { SqlExecLike } from "../../src/account/store.js";
import { handleWorkerRequest, type AccountStub } from "../../src/index.js";
import { MAX_INCOMING_WEBHOOK_SETUP_BYTES } from "../../src/incoming-webhooks.js";
import { generateDeviceToken } from "../../src/secrets.js";
import {
  buildIncomingSourcePollSnippet,
  formatMcpPollSnippet,
  formatMcpSubscribeSnippet,
  pickInitialEventTarget,
  summarizeServerEventsBadge,
  validateIncomingSourceName,
  validateOptionalCallbackUrl,
} from "../../web/events-setup-model.js";

const TEST_ENV = {
  MCPFS_MASTER_KEY: "test-master-key-for-server-events-setup-v1",
  MCPFS_PUBLIC_DOMAIN: "mcpfs.test",
};
const ORIGIN = "https://alice.mcpfs.test";
const TOKEN = generateDeviceToken("alice");

function createTestDb(): {
  readonly db: DatabaseSync;
  readonly sql: SqlExecLike;
  readonly storage: IncomingWebhookStorage;
} {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE servers (
      name TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'mcp',
      connector_config_json TEXT,
      headers_enc TEXT,
      has_headers INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ready',
      last_error TEXT,
      oauth_discovery_json TEXT,
      oauth_client_enc TEXT,
      oauth_grant_enc TEXT,
      oauth_verified_scope TEXT,
      oauth_generation INTEGER NOT NULL DEFAULT 0,
      oauth_expires_at_ms INTEGER,
      oauth_app_id TEXT
    )
  `);
  const sql: SqlExecLike = {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const args = bindings.map((v) =>
        v === undefined ? null : (v as string | number | Uint8Array | null),
      );
      if (stmt.columns().length === 0) {
        stmt.run(...args);
        return { toArray: () => [] as T[] };
      }
      const rows = stmt.all(...args);
      return { toArray: () => rows.map((r) => Object.assign({}, r)) as unknown as T[] };
    },
  };
  ensureEventSubscriptionsSchema(sql);
  ensureSep3415EventsSchema(sql);
  const storage: IncomingWebhookStorage = {
    sql,
    transactionSync<T>(fn: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
  return { db, sql, storage };
}

function createFakeWsHost(attachments: readonly WsEventAttachment[]): {
  readonly ctx: WebSocketHostContext;
  readonly sent: string[][];
} {
  const sent: string[][] = attachments.map(() => []);
  const sockets: WebSocket[] = attachments.map((att, idx) => {
    const fake = Object.create(WebSocket.prototype);
    Object.defineProperties(fake, {
      deserializeAttachment: { value: () => att },
      send: {
        value: (msg: string) => {
          sent[idx]?.push(msg);
        },
      },
      close: { value: () => {} },
    });
    return fake;
  });
  return {
    ctx: {
      acceptWebSocket: () => {},
      getWebSockets: () => sockets,
    },
    sent,
  };
}

function createRouteFixture(scope: {
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
} = {}) {
  const requests: Request[] = [];
  const fetch = vi.fn(async (request: Request) => {
    requests.push(request);
    return Response.json({ ok: true });
  });
  const verifyDeviceToken = vi.fn(async (token: string) =>
    token === TOKEN
      ? {
          deviceId: "dev-1",
          deviceName: "laptop",
          userId: "alice",
          ...scope,
        }
      : null,
  );
  const stub = { fetch, verifyDeviceToken } as unknown as AccountStub;
  const resolve = vi.fn((userId: string) => {
    if (userId !== "alice") throw new Error("Unexpected account");
    return stub;
  });
  const request = (path: string, init?: RequestInit, origin = ORIGIN) =>
    handleWorkerRequest(new Request(`${origin}${path}`, init), TEST_ENV, resolve);
  return { request, requests, fetch, verifyDeviceToken, resolve };
}

describe("Server events setup HTTP route auth, CSRF, and scoping", () => {
  it("enforces authentication, tenant isolation, scoping, and private no-store headers", async () => {
    const f = createRouteFixture();
    const deviceHeaders = {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    };

    // Unauthenticated
    expect((await f.request("/api/servers/github/events")).status).toBe(401);
    expect((await f.request("/api/servers/github/events/setup", { method: "POST" })).status).toBe(401);
    expect((await f.request("/api/servers/github/events/test", { method: "POST" })).status).toBe(401);
    expect((await f.request("/api/events/sources/iwh_1234/test", { method: "POST" })).status).toBe(401);

    // Cross-account subdomain mismatch
    expect(
      (await f.request("/api/servers/github/events", { headers: deviceHeaders }, "https://bob.mcpfs.test"))
        .status,
    ).toBe(403);
    expect(f.fetch).not.toHaveBeenCalled();

    // Authenticated requests forward trusted identity/origin and strip spoofed headers
    const getRes = await f.request(
      "/api/servers/github/events",
      {
        headers: {
          ...deviceHeaders,
          [SERVER_EVENTS_USER_ID_HEADER]: "mallory",
        },
      },
      "https://api.mcpfs.test",
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Cache-Control")).toBe("private, no-store");
    const internalGet = f.requests.at(-1)!;
    expect(new URL(internalGet.url).pathname).toBe(`${INTERNAL_SERVER_EVENTS_PREFIX}/github`);
    expect(internalGet.headers.get(SERVER_EVENTS_USER_ID_HEADER)).toBe("alice");
    expect(internalGet.headers.get(SERVER_EVENTS_ORIGIN_HEADER)).toBe(ORIGIN);

    const setupRes = await f.request("/api/servers/github/events/setup", {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify({ mode: "auto" }),
    });
    expect(setupRes.status).toBe(200);
    expect(setupRes.headers.get("Cache-Control")).toBe("private, no-store");
    const internalSetup = f.requests.at(-1)!;
    expect(new URL(internalSetup.url).pathname).toBe(`${INTERNAL_SERVER_EVENTS_PREFIX}/github/setup`);

    // Oversized setup payload rejected with 413
    const hugeRes = await f.request("/api/servers/github/events/setup", {
      method: "POST",
      headers: deviceHeaders,
      body: "x".repeat(MAX_INCOMING_WEBHOOK_SETUP_BYTES + 1),
    });
    expect(hugeRes.status).toBe(413);
  });

  it("forwards webhook secret rotation to the account DO with trusted identity/origin and scoped servers", async () => {
    const f = createRouteFixture({ allowedServers: ["github"] });
    const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

    const res = await f.request("/api/webhooks/wh_1/secret", {
      method: "POST",
      headers: { ...headers, [SERVER_EVENTS_USER_ID_HEADER]: "mallory" },
      body: JSON.stringify({ secret: "caller-supplied-secret-1234" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const internal = f.requests.at(-1)!;
    expect(new URL(internal.url).pathname).toBe(`${INTERNAL_WEBHOOKS_PREFIX}/wh_1/secret`);
    expect(internal.headers.get(WEBHOOK_INTERNAL_USER_ID_HEADER)).toBe("alice");
    expect(internal.headers.get(WEBHOOK_INTERNAL_ORIGIN_HEADER)).toBe(ORIGIN);
    expect(internal.headers.get("X-Mcpfs-Webhook-Allowed-Servers")).toBe(JSON.stringify(["github"]));    expect(await internal.json()).toEqual({ secret: "caller-supplied-secret-1234" });
  });

  it("denies scoped sessions on setup/test mutations and scopes GET to allowedServers", async () => {
    const f = createRouteFixture({ allowedServers: ["github"] });
    const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

    expect((await f.request("/api/servers/github/events", { headers })).status).toBe(200);
    expect((await f.request("/api/servers/linear/events", { headers })).status).toBe(403);
    expect((await f.request("/api/servers/github/events/setup", { method: "POST", headers, body: "{}" })).status).toBe(403);
    expect((await f.request("/api/servers/github/events/test", { method: "POST", headers })).status).toBe(403);
    expect((await f.request("/api/events/sources/iwh_1234/test", { method: "POST", headers })).status).toBe(403);
  });

  it("enforces cookie CSRF on browser POST/DELETE mutations including /api/webhooks", async () => {
    const f = createRouteFixture();
    const cookieHeaders = { Cookie: `mcpfs_session=${TOKEN}`, "Content-Type": "application/json" };

    // Missing Origin rejected
    expect((await f.request("/api/servers/github/events/setup", { method: "POST", headers: cookieHeaders, body: "{}" })).status).toBe(403);
    expect((await f.request("/api/servers/github/events/test", { method: "POST", headers: cookieHeaders })).status).toBe(403);
    expect((await f.request("/api/events/sources/iwh_1234/test", { method: "POST", headers: cookieHeaders })).status).toBe(403);
    expect((await f.request("/api/webhooks/wh_1", { method: "DELETE", headers: cookieHeaders })).status).toBe(403);
    expect((await f.request("/api/webhooks/wh_1/secret", { method: "POST", headers: cookieHeaders, body: "{}" })).status).toBe(403);
    expect(f.fetch).not.toHaveBeenCalled();

    // Matching Origin succeeds
    expect((await f.request("/api/servers/github/events/setup", { method: "POST", headers: { ...cookieHeaders, Origin: ORIGIN }, body: "{}" })).status).toBe(200);
    expect((await f.request("/api/servers/github/events/test", { method: "POST", headers: { ...cookieHeaders, Origin: ORIGIN } })).status).toBe(200);
    expect((await f.request("/api/events/sources/iwh_1234/test", { method: "POST", headers: { ...cookieHeaders, Origin: ORIGIN } })).status).toBe(200);
    expect((await f.request("/api/webhooks", { method: "GET", headers: cookieHeaders })).status).toBe(200);
    expect((await f.request("/api/webhooks/wh_1", { method: "DELETE", headers: { ...cookieHeaders, Origin: ORIGIN } })).status).toBe(200);
    expect((await f.request("/api/webhooks/wh_1/secret", { method: "POST", headers: { ...cookieHeaders, Origin: ORIGIN }, body: "{}" })).status).toBe(200);
  });
});

describe("Account DO server events setup orchestration", () => {
  it("enforces grant-gate and readiness checks before setup or test events", async () => {
    const { db, sql } = createTestDb();
    db.exec(`
      INSERT INTO servers (name, url, kind, updated_at, status, oauth_discovery_json, oauth_grant_enc)
      VALUES
        ('gmail', 'https://gmail.googleapis.com', 'oauth_api', '2026-12-24T00:00:00Z', 'ready', NULL, NULL),
        ('broken', 'https://broken.example/mcp', 'mcp', '2026-12-24T00:00:00Z', 'error', NULL, NULL)
    `);
    const { ctx } = createFakeWsHost([]);
    const scheduleEventsAlarm = vi.fn(async () => {});

    // Unknown server -> 404
    const missing = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/unknown/setup`, {
        method: "POST",
        headers: { [SERVER_EVENTS_USER_ID_HEADER]: "alice", [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN },
      }),
      scheduleEventsAlarm,
    });
    expect(missing.status).toBe(404);

    // OAuth connector lacking grant -> 409 needs_sign_in
    const unauthed = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/gmail/setup`, {
        method: "POST",
        headers: { [SERVER_EVENTS_USER_ID_HEADER]: "alice", [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN },
      }),
      scheduleEventsAlarm,
    });
    expect(unauthed.status).toBe(409);
    expect((await unauthed.json() as { code?: string }).code).toBe("needs_sign_in");

    // Errored server -> 409 server_not_ready
    const errored = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/broken/test`, {
        method: "POST",
        headers: { [SERVER_EVENTS_USER_ID_HEADER]: "alice", [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN },
      }),
      scheduleEventsAlarm,
    });
    expect(errored.status).toBe(409);
    expect((await errored.json() as { code?: string }).code).toBe("server_not_ready");
  });

  it("auto-discovers and subscribes SEP-3415 upstream MCP events with encrypted whsec_ secret", async () => {
    const { db, sql } = createTestDb();
    db.exec(`
      INSERT INTO servers (name, url, kind, updated_at, status)
      VALUES ('clankmail', 'https://clank.im/mcp', 'mcp', '2026-12-24T00:00:00Z', 'ready')
    `);
    const { ctx } = createFakeWsHost([]);
    const scheduleEventsAlarm = vi.fn(async () => {});
    const subscribedCalls: Array<{ name: string; url: string; secret: string }> = [];

    const runSetup = () =>
      handleInternalServerEventsRequest({
        ctx,
        sql,
        env: TEST_ENV,
        authEnv: TEST_ENV,
        request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/clankmail/setup`, {
          method: "POST",
          headers: {
            [SERVER_EVENTS_USER_ID_HEADER]: "alice",
            [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ mode: "auto" }),
        }),
        resolveReadyServerConfig: async (name) => ({
          name,
          url: "https://clank.im/mcp",
          kind: "mcp",
        }),
        discoverServer: async (srv) => ({
          name: srv.name,
          url: srv.url,
          tools: [],
          hasEvents: true,
          events: [
            {
              name: "mail.received",
              title: "Mail Received",
              description: "Fires when new mail arrives",
              delivery: ["webhook", "poll"],
              inputSchema: { type: "object", properties: {} },
            },
          ],
        }),
        clientFactory: () => ({
          subscribeEvent: async (p) => {
            subscribedCalls.push({
              name: p.name,
              url: p.delivery.url,
              secret: p.delivery.secret,
            });
            return { id: "remote_sub_1", cursor: "seq:1", refreshBefore: null };
          },
          unsubscribeEvent: async () => {},
        }),
        scheduleEventsAlarm,
      });

    const res = await runSetup();
    expect(res.status).toBe(201);
    const body = (await res.json()) as ServerEventsSetupResponse;
    expect(body.mode).toBe("sep3415_upstream");
    expect(body.created).toBe(true);
    expect(body.webhookSecret).toBeUndefined();
    expect(body.upstreamSubscriptions).toHaveLength(1);
    expect(body.upstreamSubscriptions[0]?.eventName).toBe("mail.received");
    expect(body.upstreamSubscriptions[0]?.status).toBe("active");
    expect(body.upstreamSubscriptions[0]?.callbackUrl).toContain(`${ORIGIN}/api/webhooks/sep3415/clankmail/`);
    expect(body.discoveredEvents?.[0]?.name).toBe("mail.received");
    expect(body.mcpSubscribe.cliWatchCommand).toBe("mcpfs events watch --server clankmail");
    expect(scheduleEventsAlarm).toHaveBeenCalledTimes(1);

    // Upstream secret is encrypted at rest and never exposed in response
    expect(subscribedCalls).toHaveLength(1);
    const issuedSecret = subscribedCalls[0]!.secret;
    expect(issuedSecret.startsWith("whsec_")).toBe(true);
    const row = db
      .prepare("SELECT secret_enc FROM upstream_sep3415_subscriptions WHERE server = 'clankmail'")
      .get() as { secret_enc: string };
    expect(row.secret_enc).not.toContain(issuedSecret);

    // Idempotent second call does not re-subscribe active subscription
    const res2 = await runSetup();
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as ServerEventsSetupResponse;
    expect(body2.created).toBe(false);
    expect(subscribedCalls).toHaveLength(1);

    // Transient probe failure on an already-configured SEP-3415 server must NOT create a spurious webhook
    for (const reqMode of ["auto", "sep3415"] as const) {
      const failRes = await handleInternalServerEventsRequest({
        ctx,
        sql,
        env: TEST_ENV,
        authEnv: TEST_ENV,
        request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/clankmail/setup`, {
          method: "POST",
          headers: {
            [SERVER_EVENTS_USER_ID_HEADER]: "alice",
            [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ mode: reqMode }),
        }),
        resolveReadyServerConfig: async (name) => ({
          name,
          url: "https://clank.im/mcp",
          kind: "mcp",
        }),
        discoverServer: async () => {
          throw new Error("upstream 503 unavailable");
        },
        scheduleEventsAlarm,
      });
      expect(failRes.status).toBe(502);
      const failBody = (await failRes.json()) as { code?: string };
      expect(failBody.code).toBe("sep3415_probe_failed");
    }
    const orphanWebhooks = db
      .prepare("SELECT COUNT(*) AS c FROM upstream_webhooks WHERE server = 'clankmail'")
      .get() as { c: number };
    expect(orphanWebhooks.c).toBe(0);
  });

  it("creates signed webhook for REST connector, stays idempotent, supports outbound callback, and delivers signed + test events", async () => {
    const { db, sql } = createTestDb();
    db.exec(`
      INSERT INTO servers (name, url, kind, connector_config_json, updated_at, status, oauth_grant_enc)
      VALUES (
        'github',
        'https://api.github.com',
        'oauth_api',
        '{"kind":"oauth_api","templateId":"github","apiOrigin":"https://api.github.com","hosts":["api.github.com"]}',
        '2026-12-24T00:00:00Z',
        'ready',
        'encrypted-grant-sentinel'
      )
    `);
    const { ctx, sent } = createFakeWsHost([
      {
        v: 1,
        deviceId: "dev-gh",
        authMode: "device-token",
        allowedServers: ["github"],
        topics: ["upstream"],
        connectedAt: "2026-12-24T00:00:00Z",
      },
      {
        v: 1,
        deviceId: "dev-other",
        authMode: "device-token",
        allowedServers: ["linear"],
        topics: ["upstream"],
        connectedAt: "2026-12-24T00:00:00Z",
      },
    ]);
    const scheduleEventsAlarm = vi.fn(async () => {});

    // 1. One-step setup creates signed webhook + optional outbound subscription
    const setupRes = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/github/setup`, {
        method: "POST",
        headers: {
          [SERVER_EVENTS_USER_ID_HEADER]: "alice",
          [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          callbackUrl: "https://hooks.example.com/mcpfs-events",
        }),
      }),
      scheduleEventsAlarm,
    });
    expect(setupRes.status).toBe(201);
    const setup = (await setupRes.json()) as ServerEventsSetupResponse;
    expect(setup.mode).toBe("webhook");
    expect(setup.created).toBe(true);
    expect(setup.webhook?.webhookUrl).toContain(`${ORIGIN}/api/webhooks/upstream/github/`);
    expect(setup.webhookSecret?.startsWith("whsec_")).toBe(true);
    expect(setup.webhookHint.signatureHeader).toBe("X-Hub-Signature-256");
    expect(setup.eventSubscription?.callbackUrl).toBe("https://hooks.example.com/mcpfs-events");
    expect(setup.eventSubscription?.topics).toEqual(["upstream"]);
    expect(setup.eventSubscription?.filters.servers).toEqual(["github"]);
    expect(setup.eventSubscription?.secret?.startsWith("whsec_")).toBe(true);

    // Secrets are stored encrypted at rest
    const whRow = db
      .prepare("SELECT secret_enc FROM upstream_webhooks WHERE id = ?")
      .get(setup.webhook!.id) as { secret_enc: string };
    expect(whRow.secret_enc).not.toContain(setup.webhookSecret!);
    const subRow = db
      .prepare("SELECT secret_enc FROM event_subscriptions WHERE id = ?")
      .get(setup.eventSubscription!.id) as { secret_enc: string };
    expect(subRow.secret_enc).not.toContain(setup.eventSubscription!.secret!);

    // 2. GET /events never exposes secrets (unscoped sees outbound sub; scoped cannot see unscoped sub)
    const statusRes = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/github`, {
        method: "GET",
        headers: {
          [SERVER_EVENTS_USER_ID_HEADER]: "alice",
          [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN,
        },
      }),
      scheduleEventsAlarm,
    });
    expect(statusRes.status).toBe(200);
    const statusText = await statusRes.text();
    expect(statusText).not.toContain(setup.webhookSecret!);
    expect(statusText).not.toContain(setup.eventSubscription!.secret!);
    const status = JSON.parse(statusText) as ServerEventsStatusResponse;
    expect(status.mode).toBe("webhook");
    expect(status.webhooks).toHaveLength(1);
    expect(status.eventSubscriptions).toHaveLength(1);

    const scopedStatusRes = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/github`, {
        method: "GET",
        headers: {
          [SERVER_EVENTS_USER_ID_HEADER]: "alice",
          [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN,
          [SERVER_EVENTS_ALLOWED_SERVERS_HEADER]: JSON.stringify(["github"]),
        },
      }),
      scheduleEventsAlarm,
    });
    expect(scopedStatusRes.status).toBe(200);
    const scopedStatus = (await scopedStatusRes.json()) as ServerEventsStatusResponse;
    expect(scopedStatus.webhooks).toHaveLength(1);
    expect(scopedStatus.eventSubscriptions).toHaveLength(0);

    // 3. Re-running setup without createNewWebhook is idempotent (no secret rotation/loss)
    const repeatRes = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/github/setup`, {
        method: "POST",
        headers: {
          [SERVER_EVENTS_USER_ID_HEADER]: "alice",
          [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      scheduleEventsAlarm,
    });
    expect(repeatRes.status).toBe(200);
    const repeat = (await repeatRes.json()) as ServerEventsSetupResponse;
    expect(repeat.created).toBe(false);
    expect(repeat.webhookSecret).toBeUndefined();
    expect(repeat.webhooks).toHaveLength(1);

    // 3b. Updating outbound callbackUrl preserves secret when URL is unchanged and rotates+returns secret when URL changes
    const sameUrlRes = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/github/setup`, {
        method: "POST",
        headers: {
          [SERVER_EVENTS_USER_ID_HEADER]: "alice",
          [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          callbackUrl: "https://hooks.example.com/mcpfs-events",
        }),
      }),
      scheduleEventsAlarm,
    });
    expect(sameUrlRes.status).toBe(200);
    const sameUrlBody = (await sameUrlRes.json()) as ServerEventsSetupResponse;
    expect(sameUrlBody.eventSubscription?.secret).toBeUndefined();
    const subRowSame = db
      .prepare("SELECT secret_enc FROM event_subscriptions WHERE id = ?")
      .get(setup.eventSubscription!.id) as { secret_enc: string };
    expect(subRowSame.secret_enc).toBe(subRow.secret_enc);

    const newUrlRes = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/github/setup`, {
        method: "POST",
        headers: {
          [SERVER_EVENTS_USER_ID_HEADER]: "alice",
          [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          callbackUrl: "https://hooks-v2.example.com/mcpfs-events",
        }),
      }),
      scheduleEventsAlarm,
    });
    expect(newUrlRes.status).toBe(200);
    const newUrlBody = (await newUrlRes.json()) as ServerEventsSetupResponse;
    expect(newUrlBody.eventSubscription?.id).toBe(setup.eventSubscription!.id);
    expect(newUrlBody.eventSubscription?.callbackUrl).toBe("https://hooks-v2.example.com/mcpfs-events");
    expect(newUrlBody.eventSubscription?.secret?.startsWith("whsec_")).toBe(true);
    expect(newUrlBody.eventSubscription?.secret).not.toBe(setup.eventSubscription!.secret);
    const subRowRotated = db
      .prepare("SELECT secret_enc FROM event_subscriptions WHERE id = ?")
      .get(setup.eventSubscription!.id) as { secret_enc: string };
    expect(subRowRotated.secret_enc).not.toBe(subRow.secret_enc);
    expect(subRowRotated.secret_enc).not.toContain(newUrlBody.eventSubscription!.secret!);

    // 4. Signed delivery to the generated webhook succeeds with X-Hub-Signature-256
    const rawPayload = JSON.stringify({ type: "push", ref: "refs/heads/main" });
    const sigHex = await computeHmacSha256Hex(
      setup.webhookSecret!,
      new TextEncoder().encode(rawPayload),
    );
    const deliverRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env: TEST_ENV,
      request: new Request(
        `${ORIGIN}${INTERNAL_WEBHOOKS_PREFIX}/deliver/github/${setup.webhook!.id}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Hub-Signature-256": `sha256=${sigHex}`,
            [WEBHOOK_INTERNAL_USER_ID_HEADER]: "alice",
            [WEBHOOK_INTERNAL_ORIGIN_HEADER]: ORIGIN,
          },
          body: rawPayload,
        },
      ),
    });
    expect(deliverRes.status).toBe(200);
    expect(sent[0]).toHaveLength(1);
    expect(sent[1]).toHaveLength(0);

    // 5. Sending a test event records in account_events, queues outbound delivery, and broadcasts to authorized WS only
    const testRes = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/github/test`, {
        method: "POST",
        headers: {
          [SERVER_EVENTS_USER_ID_HEADER]: "alice",
          [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN,
        },
      }),
      scheduleEventsAlarm,
    });
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as ServerEventsTestResponse;
    expect(testBody.ok).toBe(true);
    expect(testBody.eventType).toBe("webhook.test");
    expect(testBody.seq).toBeGreaterThanOrEqual(1);
    expect(sent[0]).toHaveLength(2);
    expect(sent[1]).toHaveLength(0);
    expect(scheduleEventsAlarm).toHaveBeenCalled();

    // Outbound delivery row queued for the subscribed callbackUrl
    const queuedCount = db
      .prepare("SELECT COUNT(*) AS c FROM event_deliveries WHERE subscription_id = ?")
      .get(setup.eventSubscription!.id) as { c: number };
    expect(queuedCount.c).toBe(1);

    // Test event immediately visible in GET /events recentEvents
    const afterStatusRes = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/github`, {
        method: "GET",
        headers: {
          [SERVER_EVENTS_USER_ID_HEADER]: "alice",
          [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN,
        },
      }),
      scheduleEventsAlarm,
    });
    const afterStatus = (await afterStatusRes.json()) as ServerEventsStatusResponse;
    expect(afterStatus.recentEvents[0]?.eventType).toBe("webhook.test");
    expect(afterStatus.recentEvents[0]?.seq).toBe(testBody.seq);

    // 6. Private/SSRF callbackUrl rejected with 400
    const ssrfRes = await handleInternalServerEventsRequest({
      ctx,
      sql,
      env: TEST_ENV,
      authEnv: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_SERVER_EVENTS_PREFIX}/github/setup`, {
        method: "POST",
        headers: {
          [SERVER_EVENTS_USER_ID_HEADER]: "alice",
          [SERVER_EVENTS_ORIGIN_HEADER]: ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ callbackUrl: "https://169.254.169.254/latest/meta-data" }),
      }),
      scheduleEventsAlarm,
    });
    expect(ssrfRes.status).toBe(400);
  });

  it("emits normalized test event for active incoming webhook source and rejects revoked sources", async () => {
    const { storage } = createTestDb();
    const { ctx, sent } = createFakeWsHost([
      {
        v: 1,
        deviceId: "dev-all",
        authMode: "device-token",
        topics: ["upstream"],
        connectedAt: "2026-12-24T00:00:00Z",
      },
    ]);
    const scheduleNextAlarm = vi.fn(async () => {});
    const headers = {
      [INCOMING_WEBHOOK_USER_ID_HEADER]: "alice",
      [INCOMING_WEBHOOK_ORIGIN_HEADER]: ORIGIN,
      "Content-Type": "application/json",
    };

    const createRes = await handleInternalIncomingWebhookRequest({
      ctx,
      storage,
      env: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_INCOMING_WEBHOOKS_PREFIX}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "orders" }),
      }),
      scheduleNextAlarm,
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; server: string };
    expect(created.server).toBe("incoming:orders");

    const testRes = await handleInternalIncomingWebhookRequest({
      ctx,
      storage,
      env: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_INCOMING_WEBHOOKS_PREFIX}/${created.id}/test`, {
        method: "POST",
        headers,
      }),
      scheduleNextAlarm,
    });
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as { ok: boolean; eventType: string };
    expect(testBody.ok).toBe(true);
    expect(testBody.eventType).toBe("incoming.test");
    expect(sent[0]).toHaveLength(1);
    expect(JSON.parse(sent[0]![0]!)).toMatchObject({
      type: "upstream.event",
      server: "incoming:orders",
      eventType: "incoming.test",
    });

    // Revoke then test -> 404
    const revokeRes = await handleInternalIncomingWebhookRequest({
      ctx,
      storage,
      env: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_INCOMING_WEBHOOKS_PREFIX}/${created.id}`, {
        method: "DELETE",
        headers,
      }),
      scheduleNextAlarm,
    });
    expect(revokeRes.status).toBe(200);

    const revokedTestRes = await handleInternalIncomingWebhookRequest({
      ctx,
      storage,
      env: TEST_ENV,
      request: new Request(`${ORIGIN}${INTERNAL_INCOMING_WEBHOOKS_PREFIX}/${created.id}/test`, {
        method: "POST",
        headers,
      }),
      scheduleNextAlarm,
    });
    expect(revokedTestRes.status).toBe(404);
  });
});

describe("Web events setup model helpers", () => {
  it("summarizes badges, builds MCP snippets, and validates inputs cleanly", () => {
    expect(
      summarizeServerEventsBadge({
        mode: "unconfigured",
        upstreamSubscriptions: [],
        webhooks: [],
      }),
    ).toEqual({ label: "Not configured", tone: "neutral" });

    expect(
      summarizeServerEventsBadge({
        mode: "sep3415_upstream",
        upstreamSubscriptions: [
          {
            id: "usep_1",
            server: "clankmail",
            eventName: "mail.received",
            remoteSubscriptionId: "r1",
            callbackUrl: "https://alice.mcpfs.test/api/webhooks/sep3415/clankmail/usep_1",
            status: "active",
            cursor: null,
            expiresAt: null,
            refreshBefore: null,
            lastError: null,
            createdAt: "2026-12-24T00:00:00Z",
            updatedAt: "2026-12-24T00:00:00Z",
          },
        ],
        webhooks: [],
      }),
    ).toEqual({ label: "MCP events active (1)", tone: "ok" });

    expect(
      summarizeServerEventsBadge({
        mode: "webhook",
        upstreamSubscriptions: [],
        webhooks: [
          {
            id: "wh_1",
            server: "github",
            uri: "",
            webhookUrl: "https://alice.mcpfs.test/api/webhooks/upstream/github/wh_1",
            createdAt: "2026-12-24T00:00:00Z",
          },
        ],
      }),
    ).toEqual({ label: "Webhook ready", tone: "ok" });

    const pollJson = JSON.parse(
      formatMcpPollSnippet({
        mcpSubscribe: {
          mcpUrl: "https://alice.mcpfs.test/mcp",
          eventName: "upstream.event",
          arguments: { server: "github" },
          pollRequest: {
            jsonrpc: "2.0",
            id: 1,
            method: "events/poll",
            params: {
              name: "upstream.event",
              arguments: { server: "github" },
              cursor: "seq:0",
            },
          },
          cliWatchCommand: "mcpfs events watch --server github",
        },
      }),
    );
    expect(pollJson.method).toBe("events/poll");
    expect(pollJson.params.arguments.server).toBe("github");

    const subJson = JSON.parse(formatMcpSubscribeSnippet("github"));
    expect(subJson.method).toBe("events/subscribe");
    expect(subJson.params.arguments.server).toBe("github");

    const incomingJson = JSON.parse(buildIncomingSourcePollSnippet("orders"));
    expect(incomingJson.params.arguments.server).toBe("incoming:orders");

    expect(validateOptionalCallbackUrl("")).toBeNull();
    expect(validateOptionalCallbackUrl("https://hooks.example.com/events")).toBeNull();
    expect(validateOptionalCallbackUrl("http://insecure.example.com/events")).not.toBeNull();
    expect(validateOptionalCallbackUrl("https://user:pass@example.com/events")).not.toBeNull();

    expect(validateIncomingSourceName("orders")).toBeNull();
    expect(validateIncomingSourceName("stripe.live_1")).toBeNull();
    expect(validateIncomingSourceName("UPPERCASE")).not.toBeNull();
    expect(validateIncomingSourceName("")).not.toBeNull();

    expect(
      pickInitialEventTarget(
        [
          { serverName: "gmail", label: "Gmail" },
          { serverName: "google-drive", label: "Google Drive" },
        ],
        "google-drive",
      ),
    ).toBe("google-drive");
    expect(
      pickInitialEventTarget([{ serverName: "gmail", label: "Gmail" }], "missing"),
    ).toBe("gmail");
  });
});
