import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAuditedRpcCall } from "../../src/account/repos.js";
import { ensureAccountSchema, type SqlExecLike } from "../../src/account/store.js";
import {
  McpCloudflareAccessError,
  McpHttpClient,
  McpRpcError,
  McpTimeoutError,
  type FetchLike,
} from "../../src/mcp-client.js";
import { AsyncMutex } from "../../src/sync-lock.js";
import { HttpError, isRecord, type McpToolCallResult } from "../../src/types.js";

// Synthetic payload, deliberately not a recognizable credential/secret pattern.
const PAYLOAD = "SYNTHETIC_PROVIDER_PAYLOAD_MARKER_20261223";

function sqliteBinding(value: unknown): SQLInputValue {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error("Unsupported test SQL binding");
}

function makeAuditHarness() {
  const db = new DatabaseSync(":memory:");
  const auditWrites: unknown[][] = [];
  const sql: SqlExecLike = {
    exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): T[] } {
      const trimmed = query.trim();
      if (/^INSERT INTO call_log/.test(trimmed)) auditWrites.push(bindings);
      if (trimmed.includes(";") && bindings.length === 0 && !trimmed.startsWith("SELECT")) {
        db.exec(trimmed);
        return { toArray: () => [] };
      }
      const statement = db.prepare(trimmed);
      const params = bindings.map(sqliteBinding);
      const rows = statement.columns().length > 0
        ? statement.all(...params)
        : (statement.run(...params), []);
      return { toArray: () => rows as T[] };
    },
  };
  ensureAccountSchema(sql);
  const auditLock = new AsyncMutex();
  const run = (executeUpstream: () => Promise<McpToolCallResult>) => runAuditedRpcCall({
    sql,
    auditLock,
    armPruneCallLog: async () => undefined,
    input: { server: "synthetic-provider", tool: "search", arguments: { query: PAYLOAD } },
    deviceId: "synthetic-device",
    executeUpstream,
  });
  const expectAudit = (summary: string | null, isError = true) => {
    const rows = db.prepare("SELECT * FROM call_log").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      server: "synthetic-provider",
      tool: "search",
      is_error: isError ? 1 : 0,
      error_summary: summary,
    });
    expect(rows[0]?.duration_ms).toBeGreaterThanOrEqual(0);
    expect(summary?.length ?? 0).toBeLessThanOrEqual(160);
    expect(auditWrites).toHaveLength(1);
    // Inspect both the actual persistent row and every value bound to its INSERT.
    expect(JSON.stringify(rows)).not.toContain(PAYLOAD);
    expect(JSON.stringify(auditWrites)).not.toContain(PAYLOAD);
    expect(Object.keys(rows[0] ?? {})).not.toContain("arguments");
    expect(Object.keys(rows[0] ?? {})).not.toContain("result");
  };
  return { db, run, expectAudit };
}

function mockUpstream(toolResponse: (id: unknown) => Response): FetchLike {
  return async (_url, init) => {
    const parsed: unknown = JSON.parse(String(init?.body));
    if (!isRecord(parsed)) throw new Error("Invalid synthetic request");
    if (parsed.method === "initialize") return Response.json({ jsonrpc: "2.0", id: parsed.id, result: {} });
    if (parsed.method === "notifications/initialized") return new Response(null, { status: 202 });
    expect(parsed.method).toBe("tools/call");
    return toolResponse(parsed.id);
  };
}

describe("persistent audit error summaries are metadata-only", () => {
  let harness: ReturnType<typeof makeAuditHarness>;
  beforeEach(() => { harness = makeAuditHarness(); });
  afterEach(() => { harness.db.close(); });

  it.each([403, 429, 502])("omits provider HTTP %s bodies/headers without changing the thrown error", async (status) => {
    const client = new McpHttpClient("https://synthetic.example.test/mcp", {}, mockUpstream(() =>
      new Response(PAYLOAD, { status, headers: { server: PAYLOAD } }),
    ));
    let original: unknown;
    const failure: unknown = await harness.run(async () => {
      try {
        return await client.callTool("search", { query: PAYLOAD });
      } catch (err) {
        original = err;
        throw err;
      }
    }).then(() => { throw new Error("Expected upstream rejection"); }, (err: unknown) => err);
    expect(failure).toBe(original);
    expect(failure).toBeInstanceOf(McpRpcError);
    expect(failure).toHaveProperty("code", -32000);
    expect(failure).toHaveProperty("message", expect.stringContaining(PAYLOAD));
    // HTTP transport errors carry only RPC -32000; do not recover status by parsing the message.
    harness.expectAudit("Upstream MCP server error (-32000)");
  });

  it.each([
    [-32700, "Upstream MCP parse error (-32700)"],
    [-32600, "Upstream MCP invalid request (-32600)"],
    [-32601, "Upstream MCP method not found (-32601)"],
    [-32602, "Upstream MCP invalid parameters (-32602)"],
    [-32603, "Upstream MCP internal error (-32603)"],
    [-32000, "Upstream MCP server error (-32000)"],
    [123456789, "Upstream MCP error"],
  ] as const)("omits RPC message/data and allowlists code %s", async (code, summary) => {
    const client = new McpHttpClient("https://synthetic.example.test/mcp", {}, mockUpstream((id) =>
      Response.json({ jsonrpc: "2.0", id, error: { code, message: PAYLOAD, data: { query: PAYLOAD } } }),
    ));
    await expect(harness.run(() => client.callTool("search", {}))).rejects.toMatchObject({
      code, message: PAYLOAD, data: { query: PAYLOAD },
    });
    harness.expectAudit(summary);
  });

  it.each([400, 401, 403, 404, 408, 409, 413, 422, 429, 500, 502, 503, 504])(
    "preserves allowlisted HTTP %s without message, errorCode, details or extra",
    async (status) => {
      const err = new HttpError(status, PAYLOAD, { query: PAYLOAD }, PAYLOAD, { response: PAYLOAD });
      await expect(harness.run(async () => { throw err; })).rejects.toBe(err);
      harness.expectAudit(`Tool call failed (HTTP ${status})`);
    },
  );

  it.each([418, -1, 123456789, NaN, Infinity])("does not interpolate an unrecognized HTTP status %s", async (status) => {
    const err = new HttpError(status, PAYLOAD, undefined, PAYLOAD);
    await expect(harness.run(async () => { throw err; })).rejects.toBe(err);
    harness.expectAudit("Tool call failed (HTTP error)");
  });

  it.each([
    new Error(PAYLOAD, { cause: PAYLOAD }),
    PAYLOAD,
    { message: PAYLOAD, toString() { throw new Error("Must not stringify thrown objects"); } },
    null,
    undefined,
  ])("uses a fixed fallback and rethrows an unrecognized value (case %#)", async (err) => {
    await expect(harness.run(async () => { throw err; })).rejects.toBe(err);
    harness.expectAudit("Tool call failed");
  });

  it.each([
    [new McpTimeoutError(30_000), "Upstream MCP tool call timed out"],
    [new McpCloudflareAccessError(`https://synthetic.example.test/${PAYLOAD}`, 403), "Upstream server requires Cloudflare Access"],
  ] as const)("keeps fixed timeout/access classifications (case %#)", async (err, summary) => {
    err.message = PAYLOAD;
    await expect(harness.run(async () => { throw err; })).rejects.toBe(err);
    harness.expectAudit(summary);
  });

  it.each([false, true])("omits arguments/results for returned isError=%s without changing the result", async (isError) => {
    const result: McpToolCallResult = {
      content: [{ type: "text", text: PAYLOAD }],
      structuredContent: { response: PAYLOAD },
      isError,
    };
    expect(await harness.run(async () => result)).toBe(result);
    harness.expectAudit(isError ? "Tool returned an error response" : null, isError);
  });
});
