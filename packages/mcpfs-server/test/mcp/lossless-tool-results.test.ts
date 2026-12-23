import { runInNewContext } from "node:vm";
import { ModuleKind, transpileModule } from "typescript";
import { describe, expect, it, vi } from "vitest";
import {
  parseCodeRunInput,
  runAccountCodemode,
  type CodemodeAccountStub,
  type CodemodeLoader,
  type McpfsToolBridge,
} from "../../src/codemode-runner.js";
import { McpHttpClient, type FetchLike } from "../../src/mcp-client.js";
import { projectCodeMode } from "../../src/projection/projector.js";
import type { McpToolCallResult } from "../../src/types.js";

// Synthetic fixtures only: no provider, credentials, daemon, or network access.
const attribution = "SYNTHETIC_SOURCE_ATTRIBUTION";
const companionResult: McpToolCallResult = {
  content: [
    { type: "text", text: attribution, annotations: { audience: ["user"] } },
    { type: "resource_link", uri: "https://source.example.test", name: "Source" },
    { type: "image", data: "c3ludGhldGlj", mimeType: "image/png" },
  ],
  structuredContent: { items: [{ id: "synthetic-item" }] },
};

interface GeneratedClient {
  callMCPToolRaw(server: string, tool: string): Promise<unknown>;
  callMCPTool(server: string, tool: string, input?: object, options?: object): Promise<unknown>;
}

function generatedClient(result: McpToolCallResult, status = 200) {
  const file = projectCodeMode({ servers: [] }).files.find((file) => file.path === "client.ts")!;
  const javascript = transpileModule(new TextDecoder().decode(file.content), {
    compilerOptions: { module: ModuleKind.CommonJS },
  }).outputText;
  const exports = {} as GeneratedClient;
  const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json(result, { status }));
  runInNewContext(javascript, {
    exports,
    require: () => ({}),
    process: { env: { MCPFS_URL: "https://synthetic.example.test", MCPFS_TOKEN: "synthetic-token" } },
    fetch,
  });
  return { client: exports, fetch };
}

/** Execute the actual emitted runner and user source, substituting only module loading.
 * This is an offline functional harness, not a claim of WorkerLoader isolation parity.
 */
function sourceExecutingLoader(): CodemodeLoader {
  return {
    get(_name, getCode) {
      const config = getCode();
      return {
        getEntrypoint() {
          return {
            async evaluate(bridge: McpfsToolBridge, toolsJson: string, maxSingleLogBytes: number) {
              const { modules } = await config;
              const runner = modules["runner.js"];
              const user = modules["user.js"];
              if (typeof runner !== "string" || typeof user !== "string") throw new Error("Expected source modules");
              const loadUser = async () => ({
                default: runInNewContext(`(${user.replace("export default ", "")})`),
              });
              const runnable = runner
                .replace('import { WorkerEntrypoint } from "cloudflare:workers";', "")
                .replace("export default class", "const Runner = class")
                .replace('await import("./user.js")', "await loadUser()");
              const entrypoint = runInNewContext(`${runnable}\nnew Runner();`, {
                WorkerEntrypoint: class {}, structuredClone, loadUser, Error, SyntaxError,
              });
              return entrypoint.evaluate(bridge, toolsJson, maxSingleLogBytes);
            },
          };
        },
      };
    },
  };
}

function accountHarness(result: McpToolCallResult = companionResult) {
  const invokeTool = vi.fn<CodemodeAccountStub["invokeTool"]>(async () => ({ ok: true, value: result }));
  const queryToolCatalog = vi.fn<CodemodeAccountStub["queryToolCatalog"]>(async () => ({
    ok: true,
    value: { tools: [{ server: "synthetic", tool: "find_items", description: "Synthetic tool" }], totalMatches: 1 },
  }));
  const auth = { userId: "synthetic-user", deviceId: "synthetic-device", allowedServers: ["synthetic"], stub: { invokeTool, queryToolCatalog } };
  const run = (code: string, extra: object = {}, limits: object = {}) => runAccountCodemode({
    loader: sourceExecutingLoader(), auth,
    input: parseCodeRunInput({ code, ...limits }),
    selfOrigin: "https://synthetic.example.test", ...extra,
  });
  return { run, invokeTool };
}

describe("generated result mode", () => {
  it.each([
    companionResult,
    { content: [{ type: "text", text: attribution }] },
    { content: [], structuredContent: null },
    { content: [], structuredContent: false },
    { content: [], structuredContent: 0 },
    { content: [], structuredContent: "" },
    { content: [], structuredContent: {} },
  ] satisfies McpToolCallResult[])("raw mode matches the existing raw helper without interpreting content: %j", async (result) => {
    const { client } = generatedClient(result);
    const raw = await client.callMCPTool("synthetic", "find_items", {}, { resultMode: "raw" });
    expect(raw).toEqual(await client.callMCPToolRaw("synthetic", "find_items"));
    expect(raw).toEqual(result);
  });

  it("retains default extraction and does not send resultMode to RPC", async () => {
    const { client, fetch } = generatedClient(companionResult);
    expect(await client.callMCPTool("synthetic", "find_items")).toEqual(companionResult.structuredContent);
    expect(await client.callMCPTool("synthetic", "find_items", {}, { resultMode: "value" })).toEqual(companionResult.structuredContent);
    await client.callMCPTool("synthetic", "find_items", { resultMode: "provider-argument" }, { resultMode: "raw" });
    const init = fetch.mock.calls.at(-1)?.[1] as RequestInit | undefined;
    expect(JSON.parse(String(init?.body))).toEqual({ server: "synthetic", tool: "find_items", arguments: { resultMode: "provider-argument" } });
  });

  it("rejects invalid modes rather than silently discarding companion content", async () => {
    const { client, fetch } = generatedClient(companionResult);
    await expect(client.callMCPTool("synthetic", "find_items", {}, { resultMode: "invalid" })).rejects.toThrow("resultMode");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("raw mode preserves tool-error envelopes, but does not suppress transport errors", async () => {
    const error = { content: [{ type: "text", text: "synthetic failure" }], isError: true };
    const { client } = generatedClient(error);
    expect(await client.callMCPTool("synthetic", "fail", {}, { resultMode: "raw" })).toEqual(error);
    await expect(client.callMCPTool("synthetic", "fail")).rejects.toThrow("synthetic failure");
    const unavailable = generatedClient(error, 503).client;
    await expect(unavailable.callMCPTool("synthetic", "fail", {}, { resultMode: "raw" })).rejects.toThrow("503");
  });
});

describe("native MCP result through actual codemode proxy and account bridge", () => {
  it("preserves companion blocks and structured payload together, with unchanged default extraction", async () => {
    const upstream: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: body.method === "initialize" ? { protocolVersion: "2025-03-26" } : companionResult });
    };
    const normalized = await new McpHttpClient("https://synthetic.example.test/mcp", {}, upstream).callTool("find_items", {});
    const { run, invokeTool } = accountHarness(normalized);
    const outcome = await run(`
const raw = await mcpfs.synthetic.findItems({ query: "synthetic" }, { resultMode: "raw" });
const value = await servers.synthetic.findItems({});
return { raw, value };
`);
    expect(outcome).toMatchObject({ ok: true, toolCalls: 2, result: { raw: companionResult, value: companionResult.structuredContent } });
    expect(JSON.stringify(outcome)).toContain(attribution);
    expect(invokeTool.mock.calls[0]).toEqual([
      "synthetic-user", { server: "synthetic", tool: "find_items", arguments: { query: "synthetic" } },
      "https://synthetic.example.test", { deviceId: "synthetic-device", allowedServers: ["synthetic"] },
    ]);
  });

  it("keeps text as text and null as null in raw mode", async () => {
    for (const result of [
      { content: [{ type: "text", text: '{"citation":"synthetic"}' }] },
      { content: [], structuredContent: null },
    ]) {
      const { run } = accountHarness(result);
      expect(await run('return await mcpfs.synthetic.find_items({}, { resultMode: "raw" });')).toMatchObject({ ok: true, result });
    }
  });

  it("returns isError only in raw mode; transport/account failures still fail", async () => {
    const error = { content: [{ type: "text", text: "synthetic failure" }], isError: true };
    const { run, invokeTool } = accountHarness(error);
    expect(await run('return await mcpfs.synthetic.fail({}, { resultMode: "raw" });')).toMatchObject({ ok: true, result: error });
    expect(await run('return await mcpfs.synthetic.fail({});')).toMatchObject({ ok: false, code: "runtime_error", error: expect.stringContaining("synthetic failure") });
    invokeTool.mockResolvedValue({ ok: false, status: 503, error: "synthetic unavailable" });
    expect(await run('return await mcpfs.synthetic.fail({}, { resultMode: "raw" });')).toMatchObject({ ok: false, error: expect.stringContaining("synthetic unavailable") });
  });

  it("cannot bypass server scoping or tool budgets in raw mode", async () => {
    const { run, invokeTool } = accountHarness();
    expect(await run('return await mcpfs.forbidden.find_items({}, { resultMode: "raw" });')).toMatchObject({ ok: false, code: "server_not_allowed", toolCalls: 0 });
    expect(invokeTool).not.toHaveBeenCalled();
    expect(await run(`
await mcpfs.synthetic.find_items({}, { resultMode: "raw" });
return await mcpfs.synthetic.find_items({}, { resultMode: "raw" });
`, {}, { maxToolCalls: 1 })).toMatchObject({ ok: false, code: "max_tool_calls_exceeded", toolCalls: 1 });
  });

  it("rejects invalid modes before invoking a tool", async () => {
    const { run, invokeTool } = accountHarness();
    expect(await run('return await mcpfs.synthetic.find_items({}, { resultMode: "invalid" });')).toMatchObject({ ok: false, error: expect.stringContaining("resultMode") });
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("preserves existing output redaction and explicitly signals output truncation", async () => {
    const { run } = accountHarness();
    const redacted = await run('return await mcpfs.synthetic.find_items({}, { resultMode: "raw" });', { redactionPatterns: [attribution] });
    expect(redacted.ok).toBe(true);
    expect(JSON.stringify(redacted)).not.toContain(attribution);
    const huge = accountHarness({ content: [{ type: "text", text: attribution.repeat(1000) }], structuredContent: { id: 1 } });
    expect(await huge.run('return await mcpfs.synthetic.find_items({}, { resultMode: "raw" });', {}, { maxOutputBytes: 1024 })).toMatchObject({ ok: true, truncated: true });
  });
});
