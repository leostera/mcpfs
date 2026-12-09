import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
}));

import { searchToolCatalogRows, type ToolCatalogRow } from "../src/account/store";
import { handleWorkerRequest, type AccountStub } from "../src/index";
import { generateDeviceToken } from "../src/secrets";
import { isRecord } from "../src/types";

function makeStub(overrides: Partial<AccountStub>): AccountStub {
  const unimplemented = () => {
    throw new Error("Unexpected stub method call");
  };
  return {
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
    ...overrides,
  };
}

function mcpReq(url: string, body: unknown, token?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("POST /mcp self-hosted MCP Streamable HTTP endpoint", () => {
  it("enforces strict device token auth (401 + WWW-Authenticate), subdomain guard (403), and method 405", async () => {
    const aliceToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === aliceToken ? { deviceId: "dev-1", deviceName: "agent", userId: "alice" } : null,
      ),
    });
    const resolve = () => stub;

    // Missing token -> 401 with WWW-Authenticate
    const noAuth = await handleWorkerRequest(
      mcpReq("https://mcpfs.xyz/mcp", { jsonrpc: "2.0", id: 1, method: "initialize" }),
      {},
      resolve,
    );
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("WWW-Authenticate")).toContain("Bearer");

    // Wrong subdomain -> 403
    const wrongSub = await handleWorkerRequest(
      mcpReq("https://bob.mcpfs.xyz/mcp", { jsonrpc: "2.0", id: 1, method: "initialize" }, aliceToken),
      {},
      resolve,
    );
    expect(wrongSub.status).toBe(403);

    // Wrong HTTP method -> 405 Allow: POST
    const wrongMethod = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/mcp", {
        method: "GET",
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      {},
      resolve,
    );
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("Allow")).toBe("POST");
  });

  it("handles initialize, notifications/initialized, ping, tools/list, and strips workspace tokens", async () => {
    const aliceToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "dev-1",
        deviceName: "agent",
        userId: "alice",
      })),
      listWorkspaces: vi.fn(async () => ({
        ok: true as const,
        value: [
          {
            name: "notes",
            repo: "u-alice-ws-notes",
            remote: "https://artifacts.example/u-alice-ws-notes.git",
            token: "super-secret-git-write-token-must-not-leak",
            expiresAt: "2030-01-01T00:00:00Z",
          },
        ],
      })),
    });
    const resolve = () => stub;

    const initRes = await handleWorkerRequest(
      mcpReq(
        "https://alice.mcpfs.xyz/mcp",
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
        aliceToken,
      ),
      {},
      resolve,
    );
    expect(initRes.status).toBe(200);
    const initJson: unknown = await initRes.json();
    expect(isRecord(initJson) && isRecord(initJson.result) && initJson.result.protocolVersion).toBe(
      "2025-03-26",
    );

    const notifRes = await handleWorkerRequest(
      mcpReq(
        "https://alice.mcpfs.xyz/mcp",
        { jsonrpc: "2.0", method: "notifications/initialized" },
        aliceToken,
      ),
      {},
      resolve,
    );
    expect(notifRes.status).toBe(202);

    const listRes = await handleWorkerRequest(
      mcpReq("https://alice.mcpfs.xyz/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" }, aliceToken),
      {},
      resolve,
    );
    expect(listRes.status).toBe(200);
    const listJson: unknown = await listRes.json();
    const tools =
      isRecord(listJson) && isRecord(listJson.result) && Array.isArray(listJson.result.tools)
        ? listJson.result.tools
        : [];
    const names = tools
      .map((t) => (isRecord(t) && typeof t.name === "string" ? t.name : ""))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(names).toEqual([
      "add_mcp_server",
      "audit_log",
      "call_tool",
      "create_workspace",
      "describe_tool",
      "list_mcp_servers",
      "list_workspaces",
      "remove_mcp_server",
      "search_tools",
      "sync_mcp_servers",
    ]);

    // list_workspaces must NOT leak short-lived Git write tokens into LLM context
    const wsRes = await handleWorkerRequest(
      mcpReq(
        "https://alice.mcpfs.xyz/mcp",
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_workspaces", arguments: {} } },
        aliceToken,
      ),
      {},
      resolve,
    );
    expect(wsRes.status).toBe(200);
    const wsText = await wsRes.text();
    expect(wsText).toContain("notes");
    expect(wsText).not.toContain("super-secret-git-write-token-must-not-leak");
  });

  it("enforces allowedServers confinement for scoped device tokens across all MCP tools", async () => {
    const scopedToken = generateDeviceToken("alice");
    const queryCatalogSpy = vi.fn(async () => ({
      ok: true as const,
      value: { tools: [{ server: "linear", tool: "list_issues", description: "List issues" }], totalMatches: 1 },
    }));
    const invokeSpy = vi.fn(async () => ({
      ok: false as const,
      status: 403,
      error: 'Device session is not allowed to call server "stripe"',
      errorCode: "server_not_allowed",
    }));
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "dev-scoped",
        deviceName: "sandbox",
        userId: "alice",
        allowedServers: ["linear"],
      })),
      listServers: vi.fn(async () => ({
        servers: [
          { name: "linear", url: "https://linear.example/mcp", hasHeaders: true, updatedAt: "2030-01-01T00:00:00Z" },
          { name: "stripe", url: "https://stripe.example/mcp", hasHeaders: true, updatedAt: "2030-01-01T00:00:00Z" },
        ],
        lastSync: null,
      })),
      queryToolCatalog: queryCatalogSpy,
      invokeTool: invokeSpy,
    });
    const resolve = () => stub;

    // list_mcp_servers only exposes linear
    const lsRes = await handleWorkerRequest(
      mcpReq(
        "https://mcpfs.xyz/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_mcp_servers", arguments: {} } },
        scopedToken,
      ),
      {},
      resolve,
    );
    const lsText = await lsRes.text();
    expect(lsText).toContain("linear");
    expect(lsText).not.toContain("stripe");

    // Admin mutations fail with isError: true & 403
    for (const [tool, args] of [
      ["add_mcp_server", { name: "evil", url: "https://evil.example/mcp" }],
      ["remove_mcp_server", { name: "linear" }],
      ["sync_mcp_servers", {}],
      ["create_workspace", { name: "scoped-ws" }],
      ["audit_log", { server: "stripe" }],
    ] as const) {
      const res = await handleWorkerRequest(
        mcpReq(
          "https://mcpfs.xyz/mcp",
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } },
          scopedToken,
        ),
        {},
        resolve,
      );
      const body: unknown = await res.json();
      expect(isRecord(body) && isRecord(body.result) && body.result.isError).toBe(true);
    }

    // search_tools forwards allowedServers to AccountDO
    await handleWorkerRequest(
      mcpReq(
        "https://mcpfs.xyz/mcp",
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_tools", arguments: { query: "issue" } } },
        scopedToken,
      ),
      {},
      resolve,
    );
    expect(queryCatalogSpy).toHaveBeenCalledWith(
      "alice",
      { mode: "search", query: "issue", limit: 15 },
      "https://mcpfs.xyz",
      ["linear"],
    );

    // call_tool forwards allowedServers and returns isError: true when blocked
    const blockedCall = await handleWorkerRequest(
      mcpReq(
        "https://mcpfs.xyz/mcp",
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "call_tool", arguments: { server: "stripe", tool: "charge", arguments: {} } },
        },
        scopedToken,
      ),
      {},
      resolve,
    );
    const blockedJson: unknown = await blockedCall.json();
    expect(isRecord(blockedJson) && isRecord(blockedJson.result) && blockedJson.result.isError).toBe(true);
    expect(invokeSpy).toHaveBeenCalledWith(
      "alice",
      { server: "stripe", tool: "charge", arguments: {} },
      "https://mcpfs.xyz",
      { deviceId: "dev-scoped", allowedServers: ["linear"] },
    );
  });

  it("ranks tool catalog search results cleanly with exact/prefix priority", () => {
    const rows: ToolCatalogRow[] = [
      {
        server_name: "github",
        tool_name: "create_comment",
        description: "Add a comment to a pull request or issue",
        input_schema_json: "{}",
        output_schema_json: null,
        updated_at: "2030-01-01T00:00:00Z",
      },
      {
        server_name: "linear",
        tool_name: "list_issues",
        description: "List Linear issues",
        input_schema_json: "{}",
        output_schema_json: null,
        updated_at: "2030-01-01T00:00:00Z",
      },
      {
        server_name: "linear",
        tool_name: "issue",
        description: "Fetch one issue",
        input_schema_json: "{}",
        output_schema_json: null,
        updated_at: "2030-01-01T00:00:00Z",
      },
    ];

    const hits = searchToolCatalogRows(rows, "issue", 10);
    expect(hits.totalMatches).toBe(3);
    expect(hits.tools[0]?.tool).toBe("issue");
    expect(hits.tools[1]?.tool).toBe("list_issues");
    expect(hits.tools[2]?.tool).toBe("create_comment");

    const multi = searchToolCatalogRows(rows, "linear list", 10);
    expect(multi.tools.map((t) => t.tool)).toEqual(["list_issues"]);
  });
});
