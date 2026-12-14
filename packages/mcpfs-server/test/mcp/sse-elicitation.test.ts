import { describe, expect, it } from "vitest";
import {
  ELICITATION_INTERNAL_ALLOWED_SERVERS_HEADER,
  handleInternalElicitationRequest,
  INTERNAL_ELICITATIONS_PREFIX,
  registerPendingElicitation,
  type ElicitationSqlLike,
} from "../../src/account/mcp/elicitations.js";
import type { WebSocketHostContext } from "../../src/account/mcp/ws-events-hub.js";
import { McpHttpClient, type FetchLike } from "../../src/mcp-client.js";
import { isRecord } from "../../src/types.js";

interface ElicitationRow {
  id: string;
  server: string;
  tool: string;
  server_request_id: string;
  mode: string;
  message: string;
  url: string | null;
  requested_schema_json: string | null;
  status: string;
  created_at: string;
  expires_at: string;
}

function createFakeElicitationSql(): {
  readonly sql: ElicitationSqlLike;
  readonly rows: Map<string, ElicitationRow>;
} {
  const rows = new Map<string, ElicitationRow>();
  const coerce = <R,>(items: unknown[]): R[] => {
    const encoded = JSON.stringify(items);
    return JSON.parse(encoded);
  };
  const sql: ElicitationSqlLike = {
    exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): T[] } {
      const q = query.replace(/\s+/g, " ").trim();
      if (q.startsWith("CREATE TABLE")) return { toArray: () => [] };
      if (q.startsWith("INSERT INTO pending_elicitations")) {
        const row: ElicitationRow = {
          id: String(bindings[0] ?? ""),
          server: String(bindings[1] ?? ""),
          tool: String(bindings[2] ?? ""),
          server_request_id: String(bindings[3] ?? ""),
          mode: String(bindings[4] ?? ""),
          message: String(bindings[5] ?? ""),
          url: bindings[6] === null || bindings[6] === undefined ? null : String(bindings[6]),
          requested_schema_json:
            bindings[7] === null || bindings[7] === undefined ? null : String(bindings[7]),
          status: "pending",
          created_at: String(bindings[8] ?? ""),
          expires_at: String(bindings[9] ?? ""),
        };
        rows.set(row.id, row);
        return { toArray: () => [] };
      }
      if (q.startsWith("SELECT") && q.includes("WHERE id = ?")) {
        const found = rows.get(String(bindings[0] ?? ""));
        return { toArray: () => coerce<T>(found ? [found] : []) };
      }
      if (q.startsWith("SELECT") && q.includes("WHERE status = 'pending'")) {
        const nowIso = String(bindings[0] ?? "");
        const matching = [...rows.values()].filter(
          (r) => r.status === "pending" && r.expires_at > nowIso,
        );
        return { toArray: () => coerce<T>(matching) };
      }
      if (q.startsWith("UPDATE pending_elicitations SET status = ? WHERE id = ?")) {
        const status = String(bindings[0] ?? "");
        const id = String(bindings[1] ?? "");
        const existing = rows.get(id);
        if (existing && (!q.includes("AND status = 'pending'") || existing.status === "pending")) {
          existing.status = status;
        }
        return { toArray: () => [] };
      }
      return { toArray: () => [] };
    },
  };
  return { sql, rows };
}

function createFakeDoCtx(): {
  readonly ctx: WebSocketHostContext;
  readonly sentFrames: unknown[];
} {
  const sentFrames: unknown[] = [];
  const fakeWs = {
    send(msg: string) {
      sentFrames.push(JSON.parse(msg));
    },
    close() {},
    deserializeAttachment() {
      return {
        v: 1,
        deviceId: "dev_1",
        authMode: "device-token",
        topics: ["elicitations"],
        connectedAt: "2026-01-01T00:00:00.000Z",
      };
    },
    serializeAttachment() {},
  };
  const wsAdapter: WebSocket = Object.assign(Object.create(null), fakeWs);
  const ctx: WebSocketHostContext = {
    acceptWebSocket() {},
    getWebSockets() {
      return [wsAdapter];
    },
  };
  return { ctx, sentFrames };
}

describe("Streamable HTTP SSE elicitation/create bridge", () => {
  it("advertises elicitation capability, streams SSE elicitation/create, answers over POST /mcp, and resolves tool call", async () => {
    const { sql } = createFakeElicitationSql();
    const { ctx, sentFrames } = createFakeDoCtx();

    let initializeBody: unknown = null;
    const answerCapture: { headers: Headers | null; body: unknown } = {
      headers: null,
      body: null,
    };
    let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let toolRpcId: string | number | null = null;
    const encoder = new TextEncoder();

    const fetchImpl: FetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const rawBody = typeof init?.body === "string" ? init.body : "";
      const parsed: unknown = rawBody ? JSON.parse(rawBody) : {};

      if (isRecord(parsed) && parsed.method === "initialize") {
        initializeBody = parsed;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "clankmail", version: "1.0.0" },
            },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Mcp-Session-Id": "sess_clank_123",
            },
          },
        );
      }

      if (isRecord(parsed) && parsed.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }

      if (isRecord(parsed) && parsed.method === "tools/call") {
        expect(headers.get("Mcp-Session-Id")).toBe("sess_clank_123");
        expect(headers.get("Authorization")).toBe("Bearer secret_upstream_tok");
        toolRpcId = typeof parsed.id === "number" || typeof parsed.id === "string" ? parsed.id : 2;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            sseController = controller;
            const frame = JSON.stringify({
              jsonrpc: "2.0",
              id: "elicit:elicit_abc123",
              method: "elicitation/create",
              params: {
                mode: "form",
                message: "Approve sending email?",
                requestedSchema: {
                  type: "object",
                  properties: { ok: { type: "boolean" } },
                  required: ["ok"],
                },
              },
            });
            controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "Mcp-Session-Id": "sess_clank_123",
          },
        });
      }

      // Elicitation JSON-RPC response POST back to upstream /mcp.
      if (isRecord(parsed) && parsed.id === "elicit:elicit_abc123" && "result" in parsed) {
        answerCapture.headers = headers;
        answerCapture.body = parsed;
        const finalFrame = JSON.stringify({
          jsonrpc: "2.0",
          id: toolRpcId,
          result: {
            content: [{ type: "text", text: '{"status":"accepted","content":{"ok":true}}' }],
            structuredContent: { status: "accepted", content: { ok: true } },
          },
        });
        sseController?.enqueue(encoder.encode(`data: ${finalFrame}\n\n`));
        sseController?.close();
        return new Response(null, { status: 202 });
      }

      return new Response("unexpected", { status: 500 });
    };

    let resolveRegistered: ((id: string) => void) | null = null;
    const registeredPromise = new Promise<string>((resolve) => {
      resolveRegistered = resolve;
    });
    const client = new McpHttpClient(
      "https://mcp.clank.im/mcp",
      { Authorization: "Bearer secret_upstream_tok" },
      fetchImpl,
      {
        onElicitationRequest: (event) => {
          const handle = registerPendingElicitation({
            ctx,
            sql,
            server: "clankmail",
            tool: "elicitation_create",
            event,
          });
          resolveRegistered?.(handle.id);
        },
      },
    );

    const callPromise = client.callTool("elicitation_create", {
      mode: "form",
      message: "Approve sending email?",
    });

    const registeredId = await registeredPromise;
    expect(registeredId).toMatch(/^elicit_/);

    // Verify initialize advertised form + url elicitation capabilities.
    expect(initializeBody).toMatchObject({
      method: "initialize",
      params: { capabilities: { elicitation: { form: {}, url: {} } } },
    });

    // Verify WS broadcast fired elicitation.requested.
    expect(sentFrames[0]).toMatchObject({
      type: "elicitation.requested",
      topic: "elicitations",
      id: registeredId,
      server: "clankmail",
      tool: "elicitation_create",
      mode: "form",
      message: "Approve sending email?",
    });

    // GET /internal/elicitations enforces allowedServers scoping.
    const hiddenRes = await handleInternalElicitationRequest({
      ctx,
      sql,
      request: new Request(`https://alice.mcpfs.xyz${INTERNAL_ELICITATIONS_PREFIX}`, {
        headers: { [ELICITATION_INTERNAL_ALLOWED_SERVERS_HEADER]: JSON.stringify(["github"]) },
      }),
    });
    expect(await hiddenRes.json()).toEqual({ elicitations: [] });

    const listRes = await handleInternalElicitationRequest({
      ctx,
      sql,
      request: new Request(`https://alice.mcpfs.xyz${INTERNAL_ELICITATIONS_PREFIX}`, {
        headers: { [ELICITATION_INTERNAL_ALLOWED_SERVERS_HEADER]: JSON.stringify(["clankmail"]) },
      }),
    });
    const listBody = await listRes.json();
    expect(listBody).toMatchObject({
      elicitations: [
        {
          id: registeredId,
          server: "clankmail",
          tool: "elicitation_create",
          mode: "form",
          status: "pending",
        },
      ],
    });

    // POST /internal/elicitations/:id/respond delivers the JSON-RPC answer upstream!
    const respondRes = await handleInternalElicitationRequest({
      ctx,
      sql,
      request: new Request(
        `https://alice.mcpfs.xyz${INTERNAL_ELICITATIONS_PREFIX}/${registeredId}/respond`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "accept", content: { ok: true } }),
        },
      ),
    });
    expect(respondRes.status).toBe(200);
    expect(await respondRes.json()).toEqual({ ok: true, id: registeredId, action: "accept" });

    // Duplicate response must return 409 Conflict.
    const dupRes = await handleInternalElicitationRequest({
      ctx,
      sql,
      request: new Request(
        `https://alice.mcpfs.xyz${INTERNAL_ELICITATIONS_PREFIX}/${registeredId}/respond`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "decline" }),
        },
      ),
    });
    expect(dupRes.status).toBe(409);

    // Original tool call resolves cleanly with the upstream final SSE result!
    const toolResult = await callPromise;
    expect(toolResult.structuredContent).toEqual({
      status: "accepted",
      content: { ok: true },
    });

    // Upstream answer POST included Mcp-Session-Id + Authorization + exact JSON-RPC id.
    expect(answerCapture.headers?.get("Mcp-Session-Id")).toBe("sess_clank_123");
    expect(answerCapture.headers?.get("Authorization")).toBe("Bearer secret_upstream_tok");
    expect(answerCapture.body).toEqual({
      jsonrpc: "2.0",
      id: "elicit:elicit_abc123",
      result: { action: "accept", content: { ok: true } },
    });

    // WS broadcast also emitted elicitation.resolved.
    expect(sentFrames[1]).toMatchObject({
      type: "elicitation.resolved",
      topic: "elicitations",
      id: registeredId,
      server: "clankmail",
      action: "accept",
    });
  });
});
