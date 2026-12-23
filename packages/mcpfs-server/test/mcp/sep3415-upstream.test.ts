import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { McpHttpClient, SEP3415_EVENTS_EXTENSION_ID } from "../../src/mcp-client.js";
import {
  INTERNAL_SEP3415_UPSTREAM_PREFIX,
  SEP3415_UPSTREAM_ALLOWED_SERVERS_HEADER,
  SEP3415_UPSTREAM_ORIGIN_HEADER,
  SEP3415_UPSTREAM_USER_ID_HEADER,
  deleteUpstreamSep3415ForServer,
  ensureUpstreamSep3415Tables,
  handleInternalSep3415UpstreamRequest,
  queryEarliestUpstreamSep3415RefreshMs,
  reconcileUpstreamSep3415ForDiscoveredServers,
  refreshDueUpstreamSep3415Subscriptions,
  signStandardWebhookPayload,
} from "../../src/account/sep3415-upstream.js";
import { registerAccountEventSink, type WebSocketHostContext } from "../../src/account/mcp/ws-events-hub.js";
import type { AccountEvent } from "../../src/account/mcp/ws-events-types.js";
import type { SqlExecLike } from "../../src/account/store.js";
import { createMcpfsWorker } from "../../src/index.js";

const TEST_ENV = {
  MCPFS_MASTER_KEY: "test-master-key-for-sep3415-upstream-v1",
  MCPFS_PUBLIC_DOMAIN: "mcpfs.xyz",
};

function createTestSql(): SqlExecLike {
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
      oauth_generation INTEGER NOT NULL DEFAULT 0,
      oauth_expires_at_ms INTEGER
    )
  `);
  db.exec(
    `INSERT INTO servers (name, url, kind, updated_at, status) VALUES ('clankmail', 'https://clank.im/mcp', 'mcp', '2026-01-01T00:00:00Z', 'ready')`,
  );
  return {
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
}

function createMockWsCtx(): {
  ctx: WebSocketHostContext;
  emitted: AccountEvent[];
} {
  const emitted: AccountEvent[] = [];
  const ctx: WebSocketHostContext = {
    acceptWebSocket: () => {},
    getWebSockets: () => [],
  };
  registerAccountEventSink(ctx, (event) => {
    emitted.push(event);
  });
  return { ctx, emitted };
}

describe("SEP-3415 upstream relay client", () => {
  it("detects io.modelcontextprotocol/events capability and runs events/list, subscribe, unsubscribe on McpHttpClient", async () => {
    const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    const client = new McpHttpClient(
      "https://clank.im/mcp",
      { Authorization: "Bearer test-token" },
      async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: Record<string, unknown>;
        };
        rpcLog.push({ method: body.method, params: body.params ?? {} });
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: {
                tools: {},
                extensions: {
                  [SEP3415_EVENTS_EXTENSION_ID]: { listChanged: false },
                },
              },
              serverInfo: { name: "clankmail", version: "1.0.0" },
            },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "events/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              events: [
                {
                  name: "mail.received",
                  title: "Mail Received",
                  delivery: ["webhook", "poll"],
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          });
        }
        if (body.method === "events/subscribe") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              resultType: "complete",
              id: "sub_clank_1",
              refreshBefore: null,
              cursor: "seq:10",
              truncated: false,
            },
          });
        }
        if (body.method === "events/unsubscribe") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Unknown" } });
      },
    );

    await client.initialize();
    expect(client.hasEventsCapability()).toBe(true);
    const events = await client.listEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.name).toBe("mail.received");

    const sub = await client.subscribeEvent({
      name: "mail.received",
      arguments: {},
      delivery: {
        mode: "webhook",
        url: "https://leostera.mcpfs.xyz/api/webhooks/sep3415/clankmail/usep_123",
        secret: "whsec_dGVzdHNlY3JldGtleWZvcnNlcDM0MTUxMjM0NTY=",
      },
      cursor: null,
      ttlMs: null,
    });
    expect(sub.id).toBe("sub_clank_1");
    expect(sub.cursor).toBe("seq:10");

    await client.unsubscribeEvent({
      name: "mail.received",
      arguments: {},
      delivery: { url: "https://leostera.mcpfs.xyz/api/webhooks/sep3415/clankmail/usep_123" },
    });
    expect(rpcLog.map((r) => r.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "events/list",
      "events/subscribe",
      "events/unsubscribe",
    ]);
  });

  it("serves /.well-known/mcp-webhook-receiver.json on account subdomains and rejects apex", async () => {
    const worker = createMcpfsWorker();
    const env = {
      MCPFS_PUBLIC_DOMAIN: "mcpfs.xyz",
      ACCOUNTS: {
        idFromName: (name: string) => name,
        get: () => ({}),
      },
    } as never;

    const fetchFn = worker.fetch;
    expect(fetchFn).toBeDefined();
    if (!fetchFn) throw new Error("worker.fetch missing");

    const tenantRes = await fetchFn(
      new Request("https://leostera.mcpfs.xyz/.well-known/mcp-webhook-receiver.json"),
      env,
      {} as ExecutionContext,
    );
    expect(tenantRes.status).toBe(200);
    expect(tenantRes.headers.get("access-control-allow-origin")).toBe("*");
    const tenantJson = (await tenantRes.json()) as { receivers: string[] };
    expect(tenantJson.receivers).toEqual(["/api/webhooks/sep3415/"]);

    const apexRes = await fetchFn(
      new Request("https://mcpfs.xyz/.well-known/mcp-webhook-receiver.json"),
      env,
      {} as ExecutionContext,
    );
    expect(apexRes.status).toBe(404);
  });

  it("auto-subscribes on sync, answers signed verification challenges, relays signed EventOccurrences into upstream.event with dedup, rotates on alarm, and returns 410 after server deletion", async () => {
    const sql = createTestSql();
    ensureUpstreamSep3415Tables(sql);
    const { ctx, emitted } = createMockWsCtx();

    const subscribedCalls: Array<{
      name: string;
      url: string;
      secret: string;
      localId: string;
    }> = [];

    const clientFactory = () => ({
      subscribeEvent: async (params: {
        readonly name: string;
        readonly arguments?: Record<string, unknown>;
        readonly delivery: { readonly mode: "webhook"; readonly url: string; readonly secret: string };
        readonly cursor?: string | null;
        readonly ttlMs?: number | null;
      }) => {
        expect(params.delivery.mode).toBe("webhook");
        const parts = params.delivery.url.split("/");
        const localId = parts[parts.length - 1] ?? "";
        subscribedCalls.push({
          name: params.name,
          url: params.delivery.url,
          secret: params.delivery.secret,
          localId,
        });

        // Upstream synchronously sends a signed SEP-3415 §6.1 verification challenge!
        const challengeBody = JSON.stringify({
          type: "verification",
          challenge: "chk_clankmail_999",
        });
        const tsSec = String(Math.floor(Date.now() / 1000));
        const whId = `msg_verification_${subscribedCalls.length}`;
        const sig = await signStandardWebhookPayload(
          params.delivery.secret,
          whId,
          tsSec,
          challengeBody,
        );
        const challengeRes = await handleInternalSep3415UpstreamRequest({
          ctx,
          sql,
          env: TEST_ENV,
          request: new Request(
            `https://leostera.mcpfs.xyz${INTERNAL_SEP3415_UPSTREAM_PREFIX}/deliver/clankmail/${encodeURIComponent(localId)}`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                [SEP3415_UPSTREAM_USER_ID_HEADER]: "leostera",
                [SEP3415_UPSTREAM_ORIGIN_HEADER]: "https://leostera.mcpfs.xyz",
                "webhook-id": whId,
                "webhook-timestamp": tsSec,
                "webhook-signature": sig,
                "x-mcp-subscription-id": "sub_clank_live_1",
              },
              body: challengeBody,
            },
          ),
        });
        expect(challengeRes.status).toBe(200);
        const challengeJson = (await challengeRes.json()) as { challenge: string };
        expect(challengeJson.challenge).toBe("chk_clankmail_999");

        const refreshBefore = new Date(Date.now() + 50 * 60 * 1000).toISOString();
        return {
          id: "sub_clank_live_1",
          refreshBefore,
          cursor: "cm_ev_1_1",
          truncated: false,
        };
      },
      unsubscribeEvent: async () => {},
    });

    // 1. Reconcile after sync — only mail.received should auto-subscribe (required-arg and poll-only skipped)
    const changed = await reconcileUpstreamSep3415ForDiscoveredServers({
      sql,
      env: TEST_ENV,
      userId: "leostera",
      selfOrigin: "https://mcpfs.xyz",
      authEnv: { MCPFS_PUBLIC_DOMAIN: "mcpfs.xyz" },
      discovered: [
        {
          name: "clankmail",
          url: "https://clank.im/mcp",
          tools: [],
          hasEvents: true,
          events: [
            {
              name: "mail.received",
              delivery: ["webhook", "poll"],
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "folder.watched",
              delivery: ["webhook"],
              inputSchema: { type: "object", required: ["folderId"] },
            },
            {
              name: "poll.only",
              delivery: ["poll"],
              inputSchema: { type: "object" },
            },
          ],
        },
      ],
      decryptedServers: [{ name: "clankmail", url: "https://clank.im/mcp", headers: {} }],
      clientFactory,
    });
    expect(changed).toBe(true);
    expect(subscribedCalls).toHaveLength(1);
    const firstSub = subscribedCalls[0];
    expect(firstSub?.name).toBe("mail.received");
    expect(firstSub?.url).toMatch(/^https:\/\/leostera\.mcpfs\.xyz\/api\/webhooks\/sep3415\/clankmail\/usep_/);

    // Repeat sync is idempotent (no duplicate subscribe RPC!)
    await reconcileUpstreamSep3415ForDiscoveredServers({
      sql,
      env: TEST_ENV,
      userId: "leostera",
      selfOrigin: "https://leostera.mcpfs.xyz",
      authEnv: { MCPFS_PUBLIC_DOMAIN: "mcpfs.xyz" },
      discovered: [
        {
          name: "clankmail",
          url: "https://clank.im/mcp",
          tools: [],
          hasEvents: true,
          events: [{ name: "mail.received", delivery: ["webhook"] }],
        },
      ],
      decryptedServers: [{ name: "clankmail", url: "https://clank.im/mcp", headers: {} }],
      clientFactory,
    });
    expect(subscribedCalls).toHaveLength(1);

    // 2. Deliver a signed normative SEP-3415 single EventOccurrence with _meta["io.modelcontextprotocol/display"] -> re-emitted into mcpfs upstream.event!
    const deliveryBody = JSON.stringify({
      eventId: "evt_mail_001",
      name: "mail.received",
      timestamp: "2026-12-22T23:00:00.000Z",
      data: {
        address: "leo@clank.im",
        count: 1,
        uri: "clankmail://inbox/msg_001",
      },
      cursor: "cm_ev_1_2",
      _meta: {
        "io.modelcontextprotocol/display": {
          title: "You got mail!\n",
          detail: "leo@clank.im",
          tone: "info",
          icon: "mail",
          url: "javascript:alert(1)",
        },
      },
    });
    const tsSec = String(Math.floor(Date.now() / 1000));
    const sig1 = await signStandardWebhookPayload(firstSub!.secret, "msg_deliv_1", tsSec, deliveryBody);

    const deliverReq = (headersOverride?: Record<string, string>) =>
      handleInternalSep3415UpstreamRequest({
        ctx,
        sql,
        env: TEST_ENV,
        request: new Request(
          `https://leostera.mcpfs.xyz${INTERNAL_SEP3415_UPSTREAM_PREFIX}/deliver/clankmail/${encodeURIComponent(firstSub!.localId)}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              [SEP3415_UPSTREAM_USER_ID_HEADER]: "leostera",
              [SEP3415_UPSTREAM_ORIGIN_HEADER]: "https://leostera.mcpfs.xyz",
              "webhook-id": "msg_deliv_1",
              "webhook-timestamp": tsSec,
              "webhook-signature": sig1,
              "x-mcp-subscription-id": "sub_clank_live_1",
              ...(headersOverride ?? {}),
            },
            body: deliveryBody,
          },
        ),
      });

    const delivRes = await deliverReq();
    expect(delivRes.status).toBe(200);
    expect(await delivRes.json()).toEqual({ ok: true, received: 1, emitted: 1, deduplicated: 0 });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual({
      type: "upstream.event",
      topic: "upstream",
      at: "2026-12-22T23:00:00.000Z",
      server: "clankmail",
      subscriptionId: "sub_clank_live_1",
      eventType: "mail.received",
      deliveryId: "evt_mail_001",
      uri: "clankmail://inbox/msg_001",
      display: {
        title: "You got mail!",
        detail: "leo@clank.im",
        tone: "info",
        icon: "mail",
      },
      payload: {
        address: "leo@clank.im",
        count: 1,
        uri: "clankmail://inbox/msg_001",
      },
    });

    // Re-delivery of same eventId is deduplicated
    const dupRes = await deliverReq();
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toEqual({ ok: true, received: 1, emitted: 0, deduplicated: 1 });
    expect(emitted).toHaveLength(1);

    // Bad signature, stale timestamp, and mismatched subscriptionId rejected with 401
    expect((await deliverReq({ "webhook-signature": "v1,deadbeef" })).status).toBe(401);
    expect((await deliverReq({ "webhook-timestamp": "1000000" })).status).toBe(401);
    expect((await deliverReq({ "x-mcp-subscription-id": "sub_wrong" })).status).toBe(401);

    // 3. Inspection endpoint lists subscription without secrets and respects allowedServers
    const listRes = await handleInternalSep3415UpstreamRequest({
      ctx,
      sql,
      env: TEST_ENV,
      request: new Request(`https://leostera.mcpfs.xyz${INTERNAL_SEP3415_UPSTREAM_PREFIX}`, {
        method: "GET",
        headers: {
          [SEP3415_UPSTREAM_USER_ID_HEADER]: "leostera",
          [SEP3415_UPSTREAM_ORIGIN_HEADER]: "https://leostera.mcpfs.xyz",
        },
      }),
    });
    const listText = await listRes.text();
    expect(listRes.status).toBe(200);
    expect(listText).not.toContain("whsec_");
    const listJson = JSON.parse(listText) as { subscriptions: Array<{ server: string; cursor: string }> };
    expect(listJson.subscriptions).toHaveLength(1);
    expect(listJson.subscriptions[0]?.cursor).toBe("cm_ev_1_2");

    // 3b. Gap control envelope advances cursor without emitting an event
    const gapBody = JSON.stringify({ type: "gap", cursor: "cm_ev_1_9" });
    const gapSig = await signStandardWebhookPayload(firstSub!.secret, "msg_gap_1", tsSec, gapBody);
    const gapRes = await handleInternalSep3415UpstreamRequest({
      ctx,
      sql,
      env: TEST_ENV,
      request: new Request(
        `https://leostera.mcpfs.xyz${INTERNAL_SEP3415_UPSTREAM_PREFIX}/deliver/clankmail/${encodeURIComponent(firstSub!.localId)}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [SEP3415_UPSTREAM_USER_ID_HEADER]: "leostera",
            [SEP3415_UPSTREAM_ORIGIN_HEADER]: "https://leostera.mcpfs.xyz",
            "webhook-id": "msg_gap_1",
            "webhook-timestamp": tsSec,
            "webhook-signature": gapSig,
            "x-mcp-subscription-id": "sub_clank_live_1",
          },
          body: gapBody,
        },
      ),
    });
    expect(gapRes.status).toBe(200);
    expect(emitted).toHaveLength(1);

    const scopedListRes = await handleInternalSep3415UpstreamRequest({
      ctx,
      sql,
      env: TEST_ENV,
      request: new Request(`https://leostera.mcpfs.xyz${INTERNAL_SEP3415_UPSTREAM_PREFIX}`, {
        method: "GET",
        headers: {
          [SEP3415_UPSTREAM_USER_ID_HEADER]: "leostera",
          [SEP3415_UPSTREAM_ORIGIN_HEADER]: "https://leostera.mcpfs.xyz",
          [SEP3415_UPSTREAM_ALLOWED_SERVERS_HEADER]: JSON.stringify(["other-server"]),
        },
      }),
    });
    expect((await scopedListRes.json() as { subscriptions: unknown[] }).subscriptions).toHaveLength(0);

    // 4. Alarm refresh rotates secret while preserving previous secret during 5m grace window
    const earliest = queryEarliestUpstreamSep3415RefreshMs(sql);
    expect(earliest).not.toBeNull();
    const refreshedCount = await refreshDueUpstreamSep3415Subscriptions({
      sql,
      env: TEST_ENV,
      userId: "leostera",
      selfOrigin: "https://leostera.mcpfs.xyz",
      authEnv: { MCPFS_PUBLIC_DOMAIN: "mcpfs.xyz" },
      resolveServerConfig: async () => ({ name: "clankmail", url: "https://clank.im/mcp", headers: {} }),
      nowMs: (earliest ?? Date.now()) + 1_000,
      clientFactory,
    });
    expect(refreshedCount).toBe(1);
    expect(subscribedCalls).toHaveLength(2);
    const secondSub = subscribedCalls[1]!;
    expect(secondSub.secret).not.toBe(firstSub!.secret);

    // Delivery signed with PREVIOUS secret still succeeds inside grace window!
    const graceBody = JSON.stringify({
      eventId: "evt_mail_002",
      name: "mail.received",
      timestamp: "2026-12-22T23:05:00.000Z",
      data: { address: "leo@clank.im", count: 2 },
      cursor: "cm_ev_1_10",
    });
    const graceSig = await signStandardWebhookPayload(firstSub!.secret, "msg_grace_1", tsSec, graceBody);
    const graceRes = await handleInternalSep3415UpstreamRequest({
      ctx,
      sql,
      env: TEST_ENV,
      request: new Request(
        `https://leostera.mcpfs.xyz${INTERNAL_SEP3415_UPSTREAM_PREFIX}/deliver/clankmail/${encodeURIComponent(firstSub!.localId)}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [SEP3415_UPSTREAM_USER_ID_HEADER]: "leostera",
            [SEP3415_UPSTREAM_ORIGIN_HEADER]: "https://leostera.mcpfs.xyz",
            "webhook-id": "msg_grace_1",
            "webhook-timestamp": tsSec,
            "webhook-signature": graceSig,
          },
          body: graceBody,
        },
      ),
    });
    expect(graceRes.status).toBe(200);
    expect(emitted).toHaveLength(2);

    // 5. Deleting server removes local subscriptions -> subsequent webhook returns 410 Gone
    const removed = deleteUpstreamSep3415ForServer(sql, "clankmail");
    expect(removed).toHaveLength(1);
    expect(removed[0]?.remoteSubscriptionId).toBe("sub_clank_live_1");

    const goneRes = await deliverReq();
    expect(goneRes.status).toBe(410);
  });
});
