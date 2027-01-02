import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  computeHmacSha256Hex,
  handleInternalWebhookRequest,
  INTERNAL_WEBHOOKS_PREFIX,
  verifyHmacSha256Signature,
  WEBHOOK_INTERNAL_ALLOWED_SERVERS_HEADER,
  WEBHOOK_INTERNAL_ORIGIN_HEADER,
  WEBHOOK_INTERNAL_USER_ID_HEADER,
} from "../../src/account/upstream-webhooks.js";
import {
  canDeliverEventToAttachment,
  type WebSocketHostContext,
  type WsEventAttachment,
} from "../../src/account/mcp/ws-events-hub.js";
import type { SqlExecLike } from "../../src/account/store.js";
import { handleWorkerRequest, type AccountStub } from "../../src/index.js";

function createFakeSql(servers: readonly string[]): {
  readonly sql: SqlExecLike;
  readonly webhooks: Map<
    string,
    { id: string; server: string; uri: string; secret_enc: string; created_at: string }
  >;
} {
  const webhooks = new Map<
    string,
    { id: string; server: string; uri: string; secret_enc: string; created_at: string }
  >();
  const sql: SqlExecLike = {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] } {
      const normalized = query.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("CREATE TABLE")) {
        return { toArray: () => [] };
      }
      const coerce = <R,>(rows: unknown[]): R[] => {
        const encoded = JSON.stringify(rows);
        return JSON.parse(encoded);
      };
      if (normalized.startsWith("SELECT") && normalized.includes("FROM servers")) {
        const name = String(bindings[0] ?? "");
        const exists = servers.includes(name);
        const rows = exists
          ? [{ name, url: `https://${name}.example/mcp`, kind: "mcp", status: "ready" }]
          : [];
        return { toArray: () => coerce<T>(rows) };
      }
      if (normalized.startsWith("INSERT INTO upstream_webhooks")) {
        const id = String(bindings[0] ?? "");
        const server = String(bindings[1] ?? "");
        const uri = String(bindings[2] ?? "");
        const secret_enc = String(bindings[3] ?? "");
        const created_at = String(bindings[4] ?? "");
        webhooks.set(id, { id, server, uri, secret_enc, created_at });
        return { toArray: () => [] };
      }
      if (normalized.startsWith("UPDATE upstream_webhooks SET secret_enc = ? WHERE id = ?")) {
        const secretEnc = String(bindings[0] ?? "");
        const id = String(bindings[1] ?? "");
        const existing = webhooks.get(id);
        if (existing) webhooks.set(id, { ...existing, secret_enc: secretEnc });
        return { toArray: () => [] };
      }
      if (normalized.startsWith("DELETE FROM upstream_webhooks WHERE id = ?")) {
        webhooks.delete(String(bindings[0] ?? ""));
        return { toArray: () => [] };
      }
      if (normalized.includes("FROM upstream_webhooks WHERE id = ? AND server = ?")) {
        const id = String(bindings[0] ?? "");
        const server = String(bindings[1] ?? "");
        const found = webhooks.get(id);
        const rows = found && found.server === server ? [found] : [];
        return { toArray: () => coerce<T>(rows) };
      }
      if (normalized.includes("FROM upstream_webhooks WHERE id = ?")) {
        const id = String(bindings[0] ?? "");
        const found = webhooks.get(id);
        return { toArray: () => coerce<T>(found ? [found] : []) };
      }
      if (normalized.includes("FROM upstream_webhooks ORDER BY")) {
        return { toArray: () => coerce<T>([...webhooks.values()]) };
      }
      return { toArray: () => [] };
    },
  };
  return { sql, webhooks };
}

function createFakeWsHost(
  attachments: readonly WsEventAttachment[],
): {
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

describe("Upstream signed webhook ingress & WS event fan-out", () => {
  it("verifies HMAC-SHA256 sha256=<hex> signatures in constant time", async () => {
    const secret = "whsec_test_secret_0123456789abcdef";
    const body = new TextEncoder().encode('{"type":"mail.received","seq":1}');
    const sigHex = await computeHmacSha256Hex(secret, body);

    expect(await verifyHmacSha256Signature(secret, body, `sha256=${sigHex}`)).toBe(true);
    expect(await verifyHmacSha256Signature(secret, body, `sha256=${sigHex.toUpperCase()}`)).toBe(true);
    expect(await verifyHmacSha256Signature("wrong-secret-01234567", body, `sha256=${sigHex}`)).toBe(false);
    expect(
      await verifyHmacSha256Signature(
        secret,
        new TextEncoder().encode('{"type":"mail.received","seq":2}'),
        `sha256=${sigHex}`,
      ),
    ).toBe(false);
    expect(await verifyHmacSha256Signature(secret, body, null)).toBe(false);
    expect(await verifyHmacSha256Signature(secret, body, "sha256=not-hex")).toBe(false);
  });

  it("encrypts webhook secrets at rest, verifies HMAC on delivery, and enforces allowedServers on WS fan-out", async () => {
    const { sql, webhooks } = createFakeSql(["clankmail", "axo"]);
    const env = { MCPFS_MASTER_KEY: "test-master-key-for-webhooks" };
    const origin = "https://alice.mcpfs.xyz";
    const { ctx, sent } = createFakeWsHost([
      {
        v: 1,
        deviceId: "dev-clank",
        authMode: "device-token",
        allowedServers: ["clankmail"],
        topics: ["upstream"],
        connectedAt: "2026-12-14T00:00:00Z",
      },
      {
        v: 1,
        deviceId: "dev-axo-only",
        authMode: "device-token",
        allowedServers: ["axo"],
        topics: ["upstream"],
        connectedAt: "2026-12-14T00:00:00Z",
      },
    ]);

    const createRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [WEBHOOK_INTERNAL_USER_ID_HEADER]: "alice",
          [WEBHOOK_INTERNAL_ORIGIN_HEADER]: origin,
        },
        body: JSON.stringify({
          server: "clankmail",
          uri: "clankmail://mailboxes/leo@clank.im/inbox",
        }),
      }),
    });
    expect(createRes.status).toBe(201);
    const created: { id: string; webhookUrl: string; webhookSecret: string } = await createRes.json();
    expect(created.webhookUrl).toBe(`${origin}/api/webhooks/upstream/clankmail/${created.id}`);
    expect(created.webhookSecret.length).toBeGreaterThanOrEqual(32);

    // Stored secret must be encrypted (never plaintext)
    const storedRow = webhooks.get(created.id);
    expect(storedRow?.secret_enc).not.toContain(created.webhookSecret);

    // List hides secret and respects allowedServers
    const listRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}`, {
        method: "GET",
        headers: {
          [WEBHOOK_INTERNAL_USER_ID_HEADER]: "alice",
          [WEBHOOK_INTERNAL_ORIGIN_HEADER]: origin,
          [WEBHOOK_INTERNAL_ALLOWED_SERVERS_HEADER]: JSON.stringify(["axo"]),
        },
      }),
    });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({ webhooks: [] });

    // Invalid HMAC is rejected with 401 and sends nothing
    const rawPayload = JSON.stringify({
      type: "mail.received",
      subscriptionId: "sub_99",
      uri: "clankmail://mailboxes/leo@clank.im/inbox",
      mailbox: "leo@clank.im",
      seq: 42,
      timestamp: "2026-12-14T20:00:00Z",
    });
    const badRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}/deliver/clankmail/${created.id}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Clankmail-Event": "mail.received",
          "X-Clankmail-Signature-256": "sha256=" + "0".repeat(64),
          [WEBHOOK_INTERNAL_USER_ID_HEADER]: "alice",
          [WEBHOOK_INTERNAL_ORIGIN_HEADER]: origin,
        },
        body: rawPayload,
      }),
    });
    expect(badRes.status).toBe(401);
    expect(sent[0]).toHaveLength(0);

    // Valid HMAC succeeds and fans out ONLY to dev-clank (not dev-axo-only)
    const sigHex = await computeHmacSha256Hex(
      created.webhookSecret,
      new TextEncoder().encode(rawPayload),
    );
    const okRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}/deliver/clankmail/${created.id}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Clankmail-Event": "mail.received",
          "X-Clankmail-Delivery": "sub_99:42",
          "X-Clankmail-Signature-256": `sha256=${sigHex}`,
          [WEBHOOK_INTERNAL_USER_ID_HEADER]: "alice",
          [WEBHOOK_INTERNAL_ORIGIN_HEADER]: origin,
        },
        body: rawPayload,
      }),
    });
    expect(okRes.status).toBe(200);
    expect(sent[0]).toHaveLength(1);
    expect(sent[1]).toHaveLength(0);
    const delivered = JSON.parse(sent[0]?.[0] ?? "{}");
    expect(delivered.type).toBe("upstream.event");
    expect(delivered.topic).toBe("upstream");
    expect(delivered.server).toBe("clankmail");
    expect(delivered.eventType).toBe("mail.received");
    expect(delivered.deliveryId).toBe("sub_99:42");
    expect(delivered.subscriptionId).toBe("sub_99");
    expect(delivered.uri).toBe("clankmail://mailboxes/leo@clank.im/inbox");

    // Delete invalidates subsequent delivery
    const delRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}/${created.id}`, {
        method: "DELETE",
        headers: {
          [WEBHOOK_INTERNAL_USER_ID_HEADER]: "alice",
          [WEBHOOK_INTERNAL_ORIGIN_HEADER]: origin,
        },
      }),
    });
    expect(delRes.status).toBe(200);

    const afterDel = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}/deliver/clankmail/${created.id}`, {
        method: "POST",
        headers: {
          "X-Clankmail-Signature-256": `sha256=${sigHex}`,
          [WEBHOOK_INTERNAL_USER_ID_HEADER]: "alice",
          [WEBHOOK_INTERNAL_ORIGIN_HEADER]: origin,
        },
        body: rawPayload,
      }),
    });
    expect(afterDel.status).toBe(404);
  });

  it("rotates an existing webhook secret in place (generated or caller-supplied) and verifies against the new secret", async () => {
    const { sql, webhooks } = createFakeSql(["github", "axo"]);
    const env = { MCPFS_MASTER_KEY: "test-master-key-for-webhooks" };
    const origin = "https://alice.mcpfs.xyz";
    const { ctx, sent } = createFakeWsHost([
      {
        v: 1,
        deviceId: "dev-github",
        authMode: "device-token",
        allowedServers: ["github"],
        topics: ["upstream"],
        connectedAt: "2026-12-14T00:00:00Z",
      },
    ]);
    const internalHeaders = {
      "Content-Type": "application/json",
      [WEBHOOK_INTERNAL_USER_ID_HEADER]: "alice",
      [WEBHOOK_INTERNAL_ORIGIN_HEADER]: origin,
    };

    const createRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({ server: "github" }),
      }),
    });
    const created: { id: string; webhookUrl: string; webhookSecret: string } =
      await createRes.json();
    const originalSecretEnc = webhooks.get(created.id)?.secret_enc;

    // Caller-supplied secret (e.g. pasted from the provider) is adopted without changing the URL
    const adoptedSecret = "792E943F-BA78-43BB-85B0-630BCA396175";
    const adoptRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}/${created.id}/secret`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({ secret: adoptedSecret }),
      }),
    });
    expect(adoptRes.status).toBe(200);
    const adopted: { webhook: { id: string; webhookUrl: string }; webhookSecret: string } =
      await adoptRes.json();
    expect(adopted.webhook.id).toBe(created.id);
    expect(adopted.webhook.webhookUrl).toBe(created.webhookUrl);
    expect(adopted.webhookSecret).toBe(adoptedSecret);
    expect(webhooks.get(created.id)?.secret_enc).not.toBe(originalSecretEnc);
    expect(webhooks.get(created.id)?.secret_enc).not.toContain(adoptedSecret);

    // Delivery signed with the adopted secret succeeds
    const rawPayload = JSON.stringify({ type: "ping", zen: "hello" });
    const adoptedSig = await computeHmacSha256Hex(
      adoptedSecret,
      new TextEncoder().encode(rawPayload),
    );
    const okRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}/deliver/github/${created.id}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hub-Signature-256": `sha256=${adoptedSig}`,
          [WEBHOOK_INTERNAL_USER_ID_HEADER]: "alice",
          [WEBHOOK_INTERNAL_ORIGIN_HEADER]: origin,
        },
        body: rawPayload,
      }),
    });
    expect(okRes.status).toBe(200);
    expect(sent[0]).toHaveLength(1);

    // Delivery signed with the previous secret is now rejected
    const staleSig = await computeHmacSha256Hex(
      created.webhookSecret,
      new TextEncoder().encode(rawPayload),
    );
    const staleRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}/deliver/github/${created.id}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hub-Signature-256": `sha256=${staleSig}`,
          [WEBHOOK_INTERNAL_USER_ID_HEADER]: "alice",
          [WEBHOOK_INTERNAL_ORIGIN_HEADER]: origin,
        },
        body: rawPayload,
      }),
    });
    expect(staleRes.status).toBe(401);

    // Empty body generates a fresh random secret that differs from both prior secrets
    const rotateRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}/${created.id}/secret`, {
        method: "POST",
        headers: internalHeaders,
        body: "{}",
      }),
    });
    expect(rotateRes.status).toBe(200);
    const rotated: { webhookSecret: string } = await rotateRes.json();
    expect(rotated.webhookSecret).not.toBe(adoptedSecret);
    expect(rotated.webhookSecret).not.toBe(created.webhookSecret);
    expect(rotated.webhookSecret.length).toBeGreaterThanOrEqual(32);
  });

  it("rejects short secrets, unknown webhooks, and unauthorized servers on secret rotation", async () => {
    const { sql } = createFakeSql(["github", "axo"]);
    const env = { MCPFS_MASTER_KEY: "test-master-key-for-webhooks" };
    const origin = "https://alice.mcpfs.xyz";
    const { ctx } = createFakeWsHost([]);
    const internalHeaders = {
      "Content-Type": "application/json",
      [WEBHOOK_INTERNAL_USER_ID_HEADER]: "alice",
      [WEBHOOK_INTERNAL_ORIGIN_HEADER]: origin,
    };

    const createRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({ server: "github" }),
      }),
    });
    const created: { id: string } = await createRes.json();

    const shortRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}/${created.id}/secret`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({ secret: "too-short" }),
      }),
    });
    expect(shortRes.status).toBe(400);

    const unknownRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}/wh_missing/secret`, {
        method: "POST",
        headers: internalHeaders,
        body: "{}",
      }),
    });
    expect(unknownRes.status).toBe(404);

    const scopedRes = await handleInternalWebhookRequest({
      ctx,
      sql,
      env,
      request: new Request(`${origin}${INTERNAL_WEBHOOKS_PREFIX}/${created.id}/secret`, {
        method: "POST",
        headers: {
          ...internalHeaders,
          [WEBHOOK_INTERNAL_ALLOWED_SERVERS_HEADER]: JSON.stringify(["axo"]),
        },
        body: "{}",
      }),
    });
    expect(scopedRes.status).toBe(403);
  });

  it("requires an account subdomain on POST /api/webhooks/upstream/:server/:id", async () => {
    const unimplemented = async (): Promise<never> => {
      throw new Error("Unexpected call");
    };
    const stub: AccountStub = {
      login: unimplemented,
      verifyDeviceToken: unimplemented,
      listSessions: unimplemented,
      mcpOAuthCode: unimplemented,
      webHandoff: unimplemented,
      revokeSession: unimplemented,
      revokeAllSessions: unimplemented,
      bootstrap: unimplemented,
      listServers: unimplemented,
      upsertServer: unimplemented,
      deleteServer: unimplemented,
      setServerOAuthClient: unimplemented,
      prepareServerSignIn: unimplemented,
      getOAuthFlowStatus: unimplemented,
      openOAuthFlow: unimplemented,
      completeOAuthFlow: unimplemented,
      syncNow: unimplemented,
      enqueueSync: unimplemented,
      getSyncOperation: unimplemented,
      listWorkspaces: unimplemented,
      ensureWorkspace: unimplemented,
      deleteWorkspace: unimplemented,
      repoFiles: unimplemented,
      agents: unimplemented,
      providers: unimplemented,
      invokeTool: unimplemented,
      listAuditCalls: unimplemented,
      getAuditCall: unimplemented,
      queryToolCatalog: unimplemented,
      fetch: async () => Response.json({ ok: true, delivered: true }),
    };

    const apexRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/webhooks/upstream/clankmail/wh_123", {
        method: "POST",
        body: "{}",
      }),
      {},
      () => stub,
    );
    expect(apexRes.status).toBe(404);

    const tenantRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/webhooks/upstream/clankmail/wh_123", {
        method: "POST",
        body: "{}",
      }),
      {},
      () => stub,
    );
    expect(tenantRes.status).toBe(200);
    expect(
      canDeliverEventToAttachment(
        {
          type: "upstream.event",
          topic: "upstream",
          at: "2026-12-14T00:00:00Z",
          server: "clankmail",
          subscriptionId: "wh_1",
          eventType: "mail.received",
          payload: {},
        },
        {
          v: 1,
          deviceId: "d1",
          authMode: "device-token",
          allowedServers: ["axo"],
          topics: ["upstream"],
          connectedAt: "2026-12-14T00:00:00Z",
        },
      ),
    ).toBe(false);
  });
});
