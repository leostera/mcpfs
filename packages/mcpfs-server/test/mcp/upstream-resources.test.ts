import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import { McpHttpClient } from "../../src/mcp-client.js";
import { projectCodeMode } from "../../src/projection/projector.js";
import { generateDeviceToken, redactUpstreamResourceResult } from "../../src/secrets.js";
import { handleWorkerRequest, type AccountStub } from "../../src/index.js";
import { isRecord, type DiscoveredServer, type UpstreamResourceRequest } from "../../src/types.js";

const decoder = new TextDecoder();

function fileText(files: ReadonlyArray<{ readonly path: string; readonly content: Uint8Array }>, relPath: string): string {
  const found = files.find((f) => f.path === relPath);
  if (!found) {
    throw new Error(`Expected projected file "${relPath}"`);
  }
  return decoder.decode(found.content);
}

function makeFakeMcpFetch(options: {
  readonly advertiseResources: boolean;
  readonly resources?: readonly Record<string, unknown>[];
  readonly resourceTemplates?: readonly Record<string, unknown>[];
  readonly methodCalls?: string[];
  readonly failResourcesListMethodNotFound?: boolean;
}) {
  return async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const parsed: unknown = JSON.parse(rawBody);
    const body = isRecord(parsed) ? parsed : {};
    const method = typeof body.method === "string" ? body.method : "";
    const id = body.id ?? null;
    options.methodCalls?.push(method);

    if (method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: {
            tools: {},
            ...(options.advertiseResources ? { resources: {} } : {}),
          },
          serverInfo: { name: "axo", version: "0.118" },
        },
      });
    }
    if (method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [{ name: "whoami", description: "Current session", inputSchema: { type: "object", properties: {} } }],
        },
      });
    }
    if (method === "resources/list") {
      if (options.failResourcesListMethodNotFound) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Method not found" },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { resources: options.resources ?? [] },
      });
    }
    if (method === "resources/templates/list") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { resourceTemplates: options.resourceTemplates ?? [] },
      });
    }
    if (method === "resources/read") {
      const params = isRecord(body.params) ? body.params : {};
      const uri = typeof params.uri === "string" ? params.uri : "";
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [{ uri, mimeType: "text/plain", text: `screen for ${uri}` }],
        },
      });
    }
    return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown" } });
  };
}

describe("Upstream MCP Resources discovery, projection, and proxy", () => {
  it("tracks capabilities.resources on McpHttpClient and reads resources/templates", async () => {
    const callsWithCap: string[] = [];
    const clientWithCap = new McpHttpClient(
      "https://axo.example.dev/mcp",
      {},
      makeFakeMcpFetch({
        advertiseResources: true,
        methodCalls: callsWithCap,
        resources: [{ uri: "axo://status", name: "Status", mimeType: "application/json" }],
        resourceTemplates: [
          { uriTemplate: "axo://assets/{sha256}", name: "Asset", mimeType: "application/octet-stream" },
          { uriTemplate: "ui://axo/widget/{sha256}", name: "Widget", mimeType: "text/html;profile=mcp-app" },
          { uriTemplate: "terminal://{terminalId}/screen", name: "Terminal Screen", mimeType: "text/plain" },
        ],
      }),
    );

    const tools = await clientWithCap.listTools();
    expect(tools).toHaveLength(1);
    expect(clientWithCap.hasResourcesCapability()).toBe(true);

    const [resources, templates, read] = await Promise.all([
      clientWithCap.listResources(),
      clientWithCap.listResourceTemplates(),
      clientWithCap.readResource("terminal://42/screen"),
    ]);
    expect(resources).toEqual([{ uri: "axo://status", name: "Status", mimeType: "application/json" }]);
    expect(templates).toHaveLength(3);
    expect(read).toEqual([
      { uri: "terminal://42/screen", mimeType: "text/plain", text: "screen for terminal://42/screen" },
    ]);

    const callsWithoutCap: string[] = [];
    const clientWithoutCap = new McpHttpClient(
      "https://tools-only.example.dev/mcp",
      {},
      makeFakeMcpFetch({ advertiseResources: false, methodCalls: callsWithoutCap }),
    );
    await clientWithoutCap.listTools();
    expect(clientWithoutCap.hasResourcesCapability()).toBe(false);
    expect(callsWithoutCap).not.toContain("resources/list");
  });

  it("projects servers/<name>/resources.ts with typed URI template readers and re-exports them", () => {
    const servers: DiscoveredServer[] = [
      {
        name: "axo",
        url: "https://axo.example.dev/mcp",
        hasResources: true,
        tools: [
          {
            name: "read_resource",
            description: "Tool colliding with readResource name",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "whoami",
            description: "Current session",
            inputSchema: { type: "object", properties: {} },
          },
        ],
        resources: [
          { uri: "axo://sessions/current", name: "Current Session", mimeType: "application/json" },
        ],
        resourceTemplates: [
          {
            uriTemplate: "axo://assets/{sha256}",
            name: "Asset",
            description: "Private session asset",
            mimeType: "application/octet-stream",
          },
          {
            uriTemplate: "ui://axo/widget/{sha256}",
            name: "Widget",
            mimeType: "text/html;profile=mcp-app",
          },
          {
            uriTemplate: "terminal://{terminalId}/screen",
            name: "Terminal Screen",
            mimeType: "text/plain",
          },
        ],
      },
      {
        name: "plain",
        url: "https://plain.example.dev/mcp",
        tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }],
      },
    ];

    const projection = projectCodeMode({ servers });
    expect(projection.summary.resources).toBe(1);
    expect(projection.summary.resourceTemplates).toBe(3);

    const clientTs = fileText(projection.files, "client.ts");
    expect(clientTs).toContain("export async function readMCPResource(");
    expect(clientTs).toContain("export async function listMCPResources(");
    expect(clientTs).toContain("export async function listMCPResourceTemplates(");
    expect(clientTs).toContain('postJsonToMcpfs("/resources", "/api/resources"');

    const axoResourcesTs = fileText(projection.files, "servers/axo/resources.ts");
    expect(axoResourcesTs).toContain("axo://assets/{sha256}");
    expect(axoResourcesTs).toContain("ui://axo/widget/{sha256}");
    expect(axoResourcesTs).toContain("terminal://{terminalId}/screen");
    expect(axoResourcesTs).toContain("export interface ReadAssetInput");
    expect(axoResourcesTs).toContain("export async function readAsset(input: ReadAssetInput)");
    expect(axoResourcesTs).toContain("export async function readWidget(input: ReadWidgetInput)");
    expect(axoResourcesTs).toContain("export async function readTerminalScreen(input: ReadTerminalScreenInput)");
    expect(axoResourcesTs).toContain("encodeURIComponent(String(input.terminalId))");

    // Re-exported from servers/axo/index.ts without colliding with the server's readResource tool.
    const axoIndexTs = fileText(projection.files, "servers/axo/index.ts");
    expect(axoIndexTs).toContain('from "./resources.ts"');
    expect(axoIndexTs).toContain("readAsset");
    expect(axoIndexTs).toContain("readTerminalScreen");
    expect(axoIndexTs).toContain("resourceCount: 1,");
    expect(axoIndexTs).toContain("resourceTemplates:");
    expect(axoIndexTs).not.toContain("axo://sessions/current");
    // readResource came from tool `read_resource`, so resources.ts import must omit duplicate readResource
    expect(axoIndexTs).not.toContain('import { resources, resourceTemplates, listResources, listResourceTemplates, readResource');

    // Servers without resources do not emit resources.ts
    expect(projection.files.some((f) => f.path === "servers/plain/resources.ts")).toBe(false);

    const rootCatalog = fileText(projection.files, "servers/index.ts");
    expect(rootCatalog).toContain("resourceCount: 1,");
    expect(rootCatalog).toContain("resourceTemplateCount: 3,");
  });

  it("handles POST /api/resources with auth, validation, and secret redaction", async () => {
    const token = generateDeviceToken("alice");
    const captured: UpstreamResourceRequest[] = [];
    const unimplemented = async (): Promise<never> => {
      throw new Error("Unexpected stub call");
    };
    const stub: AccountStub = {
      login: unimplemented,
      verifyDeviceToken: async (tok) =>
        tok === token
          ? { userId: "alice", deviceId: "dev-1", deviceName: "mbp", allowedServers: ["axo"] }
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
      invokeResource: async (_userId, input) => {
        captured.push(input);
        return {
          ok: true,
          value: {
            contents: [{ uri: input.op === "read" ? input.uri : "", text: "hello terminal" }],
          },
        };
      },
    };

    const bad = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/resources", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ server: "axo", op: "read" }),
      }),
      {},
      () => stub,
    );
    expect(bad.status).toBe(400);

    const ok = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/resources", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ server: "axo", op: "read", uri: "terminal://7/screen" }),
      }),
      {},
      () => stub,
    );
    expect(ok.status).toBe(200);
    expect(captured).toEqual([{ server: "axo", op: "read", uri: "terminal://7/screen" }]);

    const redacted = redactUpstreamResourceResult(
      { contents: [{ uri: "axo://assets/1", text: "token=super_secret_token_value" }] },
      ["super_secret_token_value"],
    );
    expect(redacted).toEqual({
      contents: [{ uri: "axo://assets/1", text: "token=[REDACTED]" }],
    });
  });
});
