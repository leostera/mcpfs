import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  acceptAccountEventWebSocket,
  broadcastAccountEvent,
  buildInternalEventsRequest,
  buildResourceChangedEvents,
  closeRevokedDeviceWebSockets,
  deviceSocketTag,
  handleAccountEventWebSocketMessage,
  parseWsAttachment,
  WS_CLOSE_SESSION_REVOKED,
  WS_INTERNAL_ALLOWED_SERVERS_HEADER,
  WS_INTERNAL_AUTH_MODE_HEADER,
  WS_INTERNAL_DEVICE_ID_HEADER,
  WS_INTERNAL_TOPICS_HEADER,
  WS_MAX_CLIENT_MESSAGE_BYTES,
  WS_MAX_CONNECTIONS_PER_ACCOUNT,
  type WebSocketHostContext,
  type WsEventAttachment,
} from "../../src/account/mcp/ws-events-hub";
import { handleWorkerRequest, type AccountStub } from "../../src/index";
import { generateDeviceToken } from "../../src/secrets";
import { isRecord } from "../../src/types";

interface FakeSocket {
  readonly sent: string[];
  readonly closeCalls: Array<{ readonly code: number; readonly reason: string }>;
  attachment: unknown;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

function createFakeSocket(initialAttachment?: WsEventAttachment): FakeSocket {
  const socket: FakeSocket = {
    sent: [],
    closeCalls: [],
    attachment: initialAttachment ?? null,
    send(data: string) {
      socket.sent.push(data);
    },
    close(code = 1000, reason = "") {
      socket.closeCalls.push({ code, reason });
    },
    serializeAttachment(value: unknown) {
      socket.attachment = structuredClone(value);
    },
    deserializeAttachment() {
      return socket.attachment;
    },
  };
  return socket;
}

function asWebSocket(fake: FakeSocket): WebSocket {
  // Structural adapter without type assertions for unit tests running in Node.
  return Object.assign(Object.create(null), fake);
}

function createFakeHostContext(): {
  readonly ctx: WebSocketHostContext;
  readonly entries: Array<{ readonly ws: WebSocket; readonly tags: readonly string[] }>;
} {
  const entries: Array<{ readonly ws: WebSocket; readonly tags: readonly string[] }> = [];
  const ctx: WebSocketHostContext = {
    acceptWebSocket(ws, tags = []) {
      entries.push({ ws, tags: [...tags] });
    },
    getWebSockets(tag?: string) {
      if (!tag) return entries.map((e) => e.ws);
      return entries.filter((e) => e.tags.includes(tag)).map((e) => e.ws);
    },
  };
  return { ctx, entries };
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error("Expected JSON object");
  }
  return parsed;
}

function makeEventsRouteStub(
  validToken: string,
  options?: {
    readonly allowedServers?: readonly string[];
    readonly onFetch?: (req: Request) => Response;
  },
): { readonly stub: AccountStub; readonly captured: Request[] } {
  const captured: Request[] = [];
  const unimplemented = async (): Promise<never> => {
    throw new Error("Unexpected stub method call");
  };
  const stub: AccountStub = {
    login: unimplemented,
    verifyDeviceToken: async (tok) =>
      tok === validToken
        ? {
            userId: "alice",
            deviceId: "dev-1",
            deviceName: "laptop",
            ...(options?.allowedServers ? { allowedServers: options.allowedServers } : {}),
          }
        : null,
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
    fetch: async (input) => {
      const req = input instanceof Request ? input : new Request(String(input));
      captured.push(req);
      return options?.onFetch ? options.onFetch(req) : Response.json({ ok: true });
    },
  };
  return { stub, captured };
}

describe("GET /api/events WebSocket route security", () => {
  it("rejects non-WebSocket upgrades with 426 and unauthenticated upgrades with 401", async () => {
    const token = generateDeviceToken("alice");
    const { stub } = makeEventsRouteStub(token);

    const noUpgrade = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/events", {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      }),
      {},
      () => stub,
    );
    expect(noUpgrade.status).toBe(426);

    const noAuth = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/events", {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }),
      {},
      () => stub,
    );
    expect(noAuth.status).toBe(401);
  });

  it("enforces same-origin CSWSH protection on cookie-authenticated upgrades", async () => {
    const token = generateDeviceToken("alice");
    const { stub, captured } = makeEventsRouteStub(token);

    // Missing Origin on cookie auth -> 403
    const missingOrigin = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/events", {
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Cookie: `mcpfs_session=${token}`,
        },
      }),
      {},
      () => stub,
    );
    expect(missingOrigin.status).toBe(403);

    // Cross-origin cookie upgrade -> 403
    const evilOrigin = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/events", {
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Cookie: `mcpfs_session=${token}`,
          Origin: "https://evil.example",
        },
      }),
      {},
      () => stub,
    );
    expect(evilOrigin.status).toBe(403);

    // Exact same-origin cookie upgrade -> allowed and forwarded
    const ok = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/events?topics=resources,servers", {
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Cookie: `mcpfs_session=${token}`,
          Origin: "https://alice.mcpfs.xyz",
        },
      }),
      {},
      () => stub,
    );
    expect(ok.status).toBe(200);
    expect(captured).toHaveLength(1);
    const forwarded = captured[0];
    expect(forwarded?.headers.get(WS_INTERNAL_AUTH_MODE_HEADER)).toBe("web-cookie");
    expect(forwarded?.headers.get(WS_INTERNAL_DEVICE_ID_HEADER)).toBe("dev-1");
    expect(forwarded?.headers.get(WS_INTERNAL_TOPICS_HEADER)).toBe("resources,servers");
  });

  it("allows device Bearer tokens without Origin, enforces subdomain match, and validates topics", async () => {
    const token = generateDeviceToken("alice");
    const { stub, captured } = makeEventsRouteStub(token, { allowedServers: ["linear"] });

    // Subdomain mismatch -> 403
    const wrongSub = await handleWorkerRequest(
      new Request("https://bob.mcpfs.xyz/api/events", {
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${token}`,
        },
      }),
      {},
      () => stub,
    );
    expect(wrongSub.status).toBe(403);

    // Invalid topic -> 400
    const badTopic = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/events?topics=nope", {
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${token}`,
        },
      }),
      {},
      () => stub,
    );
    expect(badTopic.status).toBe(400);

    // Valid Bearer without Origin -> forwards allowedServers
    const ok = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/events", {
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${token}`,
        },
      }),
      {},
      () => stub,
    );
    expect(ok.status).toBe(200);
    expect(captured[0]?.headers.get(WS_INTERNAL_AUTH_MODE_HEADER)).toBe("device-token");
    expect(captured[0]?.headers.get(WS_INTERNAL_ALLOWED_SERVERS_HEADER)).toBe('["linear"]');
  });

  it("does not attempt to mutate immutable headers on 101 WebSocket responses", async () => {
    const token = generateDeviceToken("alice");
    const immutable101 = Object.defineProperties(Object.create(Response.prototype), {
      status: { value: 101 },
      headers: {
        value: {
          has: () => false,
          set: () => {
            throw new TypeError("Can't modify immutable headers.");
          },
        },
      },
    });
    const { stub } = makeEventsRouteStub(token, {
      onFetch: () => immutable101,
    });

    const res = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/events", {
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${token}`,
        },
      }),
      {},
      () => stub,
    );
    expect(res.status).toBe(101);
  });
});

describe("Hibernatable WebSocket Hub (ws-hub)", () => {
  it("rejects inactive sessions and enforces max connections per account", () => {
    const { ctx } = createFakeHostContext();
    const req = buildInternalEventsRequest({
      origin: "https://alice.mcpfs.xyz",
      deviceId: "revoked-dev",
      authMode: "device-token",
      topics: ["resources"],
    });
    const inactive = acceptAccountEventWebSocket({
      ctx,
      request: req,
      isDeviceSessionActive: () => false,
    });
    expect(inactive.status).toBe(401);

    for (let i = 0; i < WS_MAX_CONNECTIONS_PER_ACCOUNT; i++) {
      ctx.acceptWebSocket(asWebSocket(createFakeSocket()), [deviceSocketTag(`dev-${i}`)]);
    }
    const tooMany = acceptAccountEventWebSocket({
      ctx,
      request: req,
      isDeviceSessionActive: () => true,
    });
    expect(tooMany.status).toBe(429);
  });

  it("handles ping, subscribe updates persisted in attachment, and invalid frames", () => {
    const fake = createFakeSocket({
      v: 1,
      deviceId: "dev-1",
      authMode: "web-cookie",
      topics: ["resources"],
      connectedAt: "2026-10-09T14:00:00.000Z",
    });
    const ws = asWebSocket(fake);

    handleAccountEventWebSocketMessage(ws, JSON.stringify({ type: "ping" }));
    expect(parseJsonRecord(fake.sent[0] ?? "{}")).toMatchObject({ type: "pong" });

    handleAccountEventWebSocketMessage(
      ws,
      JSON.stringify({ type: "subscribe", topics: ["servers", "workspaces"] }),
    );
    expect(parseJsonRecord(fake.sent[1] ?? "{}")).toEqual({
      type: "subscribed",
      topics: ["servers", "workspaces"],
    });
    expect(parseWsAttachment(fake.deserializeAttachment())?.topics).toEqual([
      "servers",
      "workspaces",
    ]);

    handleAccountEventWebSocketMessage(ws, "not-json");
    expect(parseJsonRecord(fake.sent[2] ?? "{}")).toMatchObject({
      type: "error",
      code: "invalid_message",
    });

    handleAccountEventWebSocketMessage(ws, "x".repeat(WS_MAX_CLIENT_MESSAGE_BYTES + 1));
    expect(parseJsonRecord(fake.sent[3] ?? "{}")).toMatchObject({
      type: "error",
      code: "message_too_large",
    });
  });

  it("broadcasts by topic and enforces allowedServers isolation for scoped sessions", () => {
    const { ctx } = createFakeHostContext();

    const adminSock = createFakeSocket({
      v: 1,
      deviceId: "admin-dev",
      authMode: "web-cookie",
      topics: ["resources", "servers", "sessions", "activity"],
      connectedAt: "2026-10-09T14:00:00.000Z",
    });
    const scopedSock = createFakeSocket({
      v: 1,
      deviceId: "agent-dev",
      authMode: "device-token",
      allowedServers: ["linear"],
      topics: ["resources", "servers", "sessions", "activity"],
      connectedAt: "2026-10-09T14:00:00.000Z",
    });
    const resourcesOnlySock = createFakeSocket({
      v: 1,
      deviceId: "daemon-dev",
      authMode: "device-token",
      topics: ["resources"],
      connectedAt: "2026-10-09T14:00:00.000Z",
    });

    ctx.acceptWebSocket(asWebSocket(adminSock), [deviceSocketTag("admin-dev")]);
    ctx.acceptWebSocket(asWebSocket(scopedSock), [deviceSocketTag("agent-dev")]);
    ctx.acceptWebSocket(asWebSocket(resourcesOnlySock), [deviceSocketTag("daemon-dev")]);

    // Session event: admin only (scoped denied, resourcesOnly unsubscribed)
    expect(
      broadcastAccountEvent(ctx, {
        type: "session.changed",
        topic: "sessions",
        at: "2026-10-09T14:01:00.000Z",
        deviceId: "other-dev",
        effect: "created",
      }),
    ).toBe(1);
    expect(adminSock.sent).toHaveLength(1);
    expect(scopedSock.sent).toHaveLength(0);

    // Server event for disallowed server "github": admin only
    expect(
      broadcastAccountEvent(ctx, {
        type: "server.changed",
        topic: "servers",
        at: "2026-10-09T14:02:00.000Z",
        server: "github",
        effect: "upserted",
      }),
    ).toBe(1);
    expect(scopedSock.sent).toHaveLength(0);

    // Server event for allowed server "linear": admin + scoped
    expect(
      broadcastAccountEvent(ctx, {
        type: "server.changed",
        topic: "servers",
        at: "2026-10-09T14:03:00.000Z",
        server: "linear",
        effect: "upserted",
      }),
    ).toBe(2);
    expect(scopedSock.sent).toHaveLength(1);

    // Resource event: delivered to all three
    expect(
      broadcastAccountEvent(ctx, {
        type: "resource.changed",
        topic: "resources",
        at: "2026-10-09T14:04:00.000Z",
        scope: "workspace",
        workspace: "notes",
        path: "plan.md",
        uri: "file:///workspaces/notes/plan.md",
        effect: "updated",
        revision: "sha256:abc",
      }),
    ).toBe(3);
    expect(resourcesOnlySock.sent).toHaveLength(1);
  });

  it("closes revoked device sockets immediately with code 4401", () => {
    const { ctx } = createFakeHostContext();
    const keepSock = createFakeSocket({
      v: 1,
      deviceId: "keep-dev",
      authMode: "web-cookie",
      topics: ["resources"],
      connectedAt: "2026-10-09T14:00:00.000Z",
    });
    const dropSock = createFakeSocket({
      v: 1,
      deviceId: "drop-dev",
      authMode: "device-token",
      topics: ["resources"],
      connectedAt: "2026-10-09T14:00:00.000Z",
    });
    ctx.acceptWebSocket(asWebSocket(keepSock), [deviceSocketTag("keep-dev")]);
    ctx.acceptWebSocket(asWebSocket(dropSock), [deviceSocketTag("drop-dev")]);

    expect(closeRevokedDeviceWebSockets(ctx, { kind: "device", deviceId: "drop-dev" })).toBe(1);
    expect(dropSock.closeCalls).toEqual([{ code: WS_CLOSE_SESSION_REVOKED, reason: "Session revoked" }]);
    expect(keepSock.closeCalls).toEqual([]);

    // Revoke all except keep-dev -> does not close keep-dev
    expect(closeRevokedDeviceWebSockets(ctx, { kind: "all", exceptDeviceId: "keep-dev" })).toBe(1);
    expect(keepSock.closeCalls).toEqual([]);
  });

  it("builds canonical resource.changed events for created, updated, and deleted files", () => {
    const created = buildResourceChangedEvents(
      { scope: "skills", op: "write", input: { path: "deploy/SKILL.md", content: "hi" } },
      { path: "deploy/SKILL.md", size: 2, commit: "c1", changed: true, sha256: "aaa" },
      "2026-10-09T14:00:00.000Z",
    );
    expect(created).toEqual([
      {
        type: "resource.changed",
        topic: "resources",
        at: "2026-10-09T14:00:00.000Z",
        scope: "skills",
        path: "deploy/SKILL.md",
        uri: "file:///skills/deploy/SKILL.md",
        effect: "created",
        revision: "sha256:aaa",
        commit: "c1",
      },
    ]);

    const updated = buildResourceChangedEvents(
      { scope: "workspace", workspace: "notes", op: "write", input: { path: "plan.md", content: "v2" } },
      {
        path: "plan.md",
        size: 2,
        commit: "c2",
        changed: true,
        sha256: "bbb",
        previousSha256: "aaa",
      },
      "2026-10-09T14:01:00.000Z",
    );
    expect(updated[0]).toMatchObject({
      uri: "file:///workspaces/notes/plan.md",
      effect: "updated",
      revision: "sha256:bbb",
      previousRevision: "sha256:aaa",
    });

    const deleted = buildResourceChangedEvents(
      { scope: "workspace", workspace: "notes", op: "delete", path: "plan.md" },
      {
        path: "plan.md",
        deletedFiles: ["plan.md"],
        commit: "c3",
        changed: true,
        previousSha256: "bbb",
      },
      "2026-10-09T14:02:00.000Z",
    );
    expect(deleted).toEqual([
      {
        type: "resource.changed",
        topic: "resources",
        at: "2026-10-09T14:02:00.000Z",
        scope: "workspace",
        workspace: "notes",
        path: "plan.md",
        uri: "file:///workspaces/notes/plan.md",
        effect: "deleted",
        previousRevision: "sha256:bbb",
        commit: "c3",
      },
    ]);
  });
});
