import { describe, expect, it } from "vitest";
import { McpHttpClient, type FetchLike } from "../../src/mcp-client.js";
import { runAuditedRpcCall } from "../../src/account/repos.js";
import type { SqlExecLike } from "../../src/account/store.js";
import { AsyncMutex } from "../../src/sync-lock.js";
import { HttpError, type McpToolCallResult } from "../../src/types.js";

// All values and upstream responses are synthetic; no provider is contacted.
const providerContent = "SYNTHETIC_PROVIDER_RESULT_51.5007_0.1246";
const argumentContent = "SYNTHETIC_USER_QUERY_123_TEST_STREET";

function rpcResponse(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function mockUpstream(toolResponse: (id: unknown) => Response): FetchLike {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "initialize") return rpcResponse(body.id, { protocolVersion: "2025-03-26" });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    return toolResponse(body.id);
  };
}

function auditHarness() {
  const writes: { statement: string; bindings: unknown[] }[] = [];
  const sql: SqlExecLike = {
    exec(statement, ...bindings) {
      if (/^\s*INSERT INTO call_log/.test(statement)) writes.push({ statement, bindings });
      return { toArray: () => [] };
    },
  };
  const run = (executeUpstream: () => Promise<McpToolCallResult>) => runAuditedRpcCall({
    sql,
    auditLock: new AsyncMutex(),
    armPruneCallLog: async () => undefined,
    input: { server: "synthetic-maps", tool: "search", arguments: { query: argumentContent } },
    deviceId: "synthetic-device",
    executeUpstream,
  });
  return { writes, run };
}

describe("independent everyday Google-readiness QA", () => {
  it("forwards configured Google-style headers on initialize, notification and tool call", async () => {
    const seen: { headers: Headers; redirect: RequestInit["redirect"] }[] = [];
    const upstream = mockUpstream((id) => rpcResponse(id, { content: [] }));
    const client = new McpHttpClient("https://maps.example.test/mcp", {
      "X-Goog-Api-Key": "synthetic-not-a-real-key",
      "X-Goog-User-Project": "synthetic-billing-project",
      "Authorization": "Bearer synthetic-not-a-real-token",
    }, async (url, init) => {
      seen.push({ headers: new Headers(init?.headers), redirect: init?.redirect });
      return upstream(url, init);
    });
    await client.callTool("search", {});
    expect(seen).toHaveLength(3);
    for (const request of seen) {
      expect(request.headers.get("x-goog-api-key")).toBe("synthetic-not-a-real-key");
      expect(request.headers.get("x-goog-user-project")).toBe("synthetic-billing-project");
      expect(request.headers.get("authorization")).toBe("Bearer synthetic-not-a-real-token");
      expect(request.redirect).toBe("manual");
    }
  });

  it.each([
    "https://maps.example.test.evil.test/mcp",
    "https://other.example.test/mcp",
    "http://maps.example.test/mcp",
    "https://maps.example.test:444/mcp",
    "https://user:password@maps.example.test/mcp",
  ])("refuses credential-bearing redirect to %s before a second request", async (location) => {
    let calls = 0;
    const client = new McpHttpClient("https://maps.example.test/mcp", {
      "X-Goog-Api-Key": "synthetic-key",
    }, async () => {
      calls++;
      return new Response(null, { status: 307, headers: { location } });
    });
    await expect(client.callTool("search", {})).rejects.toThrow(/Refused/);
    expect(calls).toBe(1);
  });

  it.each([false, true])("does not persist ordinary tool result blocks (isError=%s)", async (isError) => {
    const harness = auditHarness();
    const output: McpToolCallResult = {
      content: [{ type: "text", text: providerContent }],
      structuredContent: { address: providerContent },
      isError,
    };
    expect(await harness.run(async () => output)).toBe(output);
    expect(harness.writes).toHaveLength(1);
    expect(JSON.stringify(harness.writes)).not.toContain(providerContent);
    expect(JSON.stringify(harness.writes)).not.toContain(argumentContent);
  });

  it.each(["http", "jsonrpc", "unknown", "local-http", "non-error"])(
    "does not persist provider/user content from thrown %s errors",
    async (failureKind) => {
      const harness = auditHarness();
      const client = new McpHttpClient("https://maps.example.test/mcp", {}, mockUpstream((id) => {
        if (failureKind === "http") return new Response(providerContent, { status: 502 });
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: providerContent } });
      }));
      await expect(harness.run(async () => {
        if (failureKind === "unknown") throw new Error(providerContent);
        if (failureKind === "local-http") throw new HttpError(502, argumentContent, undefined, argumentContent);
        if (failureKind === "non-error") throw providerContent;
        return client.callTool("search", {});
      })).rejects.toBeDefined();
      expect(harness.writes).toHaveLength(1);
      expect(JSON.stringify(harness.writes)).not.toContain(providerContent);
      expect(JSON.stringify(harness.writes)).not.toContain(argumentContent);
    },
  );
});
