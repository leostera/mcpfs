import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createGroceryApp } from "../src/app.ts";
import { config, json, product } from "./fixtures.ts";

const endpoint = "http://127.0.0.1:8796/mcp";
const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", clientInfo: { name: "test", version: "1" }, capabilities: {} } };

describe("real SDK Streamable HTTP lifecycle (offline)", () => {
  it("negotiates initialize, tools/list and tools/call with the maintained SDK client", async () => {
    const fetchImpl = vi.fn(async () => json(product));
    const app = createGroceryApp(config, { fetchImpl });
    const client = new Client({ name: "groceries-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      fetch: async (input, init) => app.request(new Request(input, init)),
    });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual(["get_product", "search_observed_prices", "get_observed_price", "get_price_proof"]);
      expect(tools.tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
      const facts = await client.callTool({ name: "get_product", arguments: { barcode: "3017620422003" } });
      expect(facts.structuredContent).toMatchObject({ status: "found", product: { barcode: "3017620422003" } });
      const bad = await client.callTool({ name: "get_product", arguments: { barcode: "3017620422003", url: "https://evil.test" } });
      expect(bad.isError).toBe(true);
      const unknown = await client.callTool({ name: "request", arguments: { method: "POST" } });
      expect(unknown.isError).toBe(true);
      const limited = await client.callTool({ name: "get_product", arguments: { barcode: "3017620422003" } });
      expect(limited.isError).toBe(true);
      expect(limited.structuredContent).toMatchObject({ status: "error", error: { code: "rate_limited" } });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally { await client.close(); }
  });

  it("supports stateless JSON initialization without exposing writes or sessions", async () => {
    const app = createGroceryApp(config, { fetchImpl: vi.fn() });
    const response = await app.request(endpoint, { method: "POST", headers, body: JSON.stringify(initialize) });
    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect(await response.json()).toMatchObject({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "mcpfs-groceries" }, capabilities: { tools: {} } } });
  });

  it("handles parse errors, invalid accept headers, oversized requests and unsupported methods without providers", async () => {
    const fetchImpl = vi.fn();
    const app = createGroceryApp(config, { fetchImpl });
    expect((await app.request(endpoint, { method: "POST", headers, body: "{" })).status).toBe(400);
    expect((await app.request(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(initialize) })).status).toBe(406);
    expect((await app.request(endpoint, { method: "POST", headers, body: JSON.stringify({ ...initialize, filler: "x".repeat(17_000) }) })).status).toBe(413);
    for (const method of ["GET", "DELETE", "PUT"]) {
      expect((await app.request(endpoint, { method, headers })).status).toBe(405);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects browser-origin/DNS rebinding requests before MCP or provider work", async () => {
    const fetchImpl = vi.fn();
    const app = createGroceryApp(config, { fetchImpl });
    expect((await app.request("http://evil.test/mcp", { method: "POST", headers, body: JSON.stringify(initialize) })).status).toBe(403);
    expect((await app.request(endpoint, { method: "POST", headers: { ...headers, Origin: "https://evil.test" }, body: JSON.stringify(initialize) })).status).toBe(403);
    expect((await app.request(endpoint, { method: "POST", headers: { ...headers, Host: "evil.test" }, body: JSON.stringify(initialize) })).status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
