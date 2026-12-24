import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  ensureAccountSchema,
  searchToolCatalogFts,
  searchToolCatalogRows,
  type SqlExecLike,
  type ToolCatalogRow,
} from "../../src/account/store";
import {
  McpfsToolBridge,
  applyOutputBudget,
  executeCodemode,
  parseCodeRunInput,
  utf8ByteLength,
  type CodemodeLoader,
} from "../../src/codemode-runner";
import { handleWorkerRequest, type AccountStub } from "../../src/index";
import { generateDeviceToken } from "../../src/secrets";
import { NATIVE_FILE_TOOLS } from "../../src/account/mcp/native-file-tools";
import { isRecord, type McpToolCallResult, type ToolSearchHit } from "../../src/types";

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
    const initInstructions =
      isRecord(initJson) && isRecord(initJson.result) && typeof initJson.result.instructions === "string"
        ? initJson.result.instructions
        : "";
    expect(initInstructions).toContain("mcpfs_skills_");
    expect(initInstructions).toContain("mcpfs_workspaces_");
    expect(initInstructions).toContain("file:///skills/");
    expect(initInstructions).toContain("skills/list");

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
      "run_code",
      "search_tools",
      "sync_mcp_servers",
      ...NATIVE_FILE_TOOLS.map((tool) => tool.name),
    ].sort());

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

    // search_tools forwards allowedServers to McpfsAccount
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

  it("searchToolCatalogFts supports SQLite FTS5 Porter stemming, BM25 ranking, camelCase, OR fallback, trigram typos, lazy backfill, and allowedServers scoping", () => {
    const db = new DatabaseSync(":memory:");
    const isSqlVal = (v: unknown): v is SqlStorageValue =>
      v === null || typeof v === "string" || typeof v === "number" || v instanceof ArrayBuffer;
    const isRow = (v: unknown): v is Record<string, SqlStorageValue> =>
      typeof v === "object" && v !== null && Object.values(v).every(isSqlVal);
    const sql: SqlExecLike = {
      exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
        const trimmed = query.trim();
        if (trimmed.includes(";") && bindings.length === 0 && !/^\s*SELECT\b/i.test(trimmed)) {
          db.exec(trimmed);
          return { toArray: () => [] };
        }
        const stmt = db.prepare(trimmed);
        const args = bindings.map((v) =>
          v === undefined ? null : typeof v === "string" || typeof v === "number" || v === null ? v : String(v),
        );
        if (/^\s*SELECT\b/i.test(trimmed)) {
          const out: T[] = [];
          for (const raw of stmt.all(...args)) {
            if (isRow(raw)) {
              const plain: Record<string, SqlStorageValue> = {};
              for (const [k, v] of Object.entries(raw)) {
                plain[k] = v;
              }
              out.push(Object.assign(Object.create(null), plain));
            }
          }
          return { toArray: () => out };
        }
        stmt.run(...args);
        return { toArray: () => [] };
      },
    };
    ensureAccountSchema(sql);

    // Seed directly into tool_catalog (simulating pre-FTS5 legacy DO rows) to verify lazy backfill
    const seedRows = [
      ["github", "create_comment", "Add a comment to a pull request or issue"],
      ["linear", "list_issues", "List Linear issues for a team"],
      ["linear", "create_issue", "Create a new issue in Linear"],
      ["linear", "issue", "Fetch one issue"],
      ["shotkit", "shotkitGetSession", "Fetch storyboard session state"],
    ] as const;
    for (const [server, tool, desc] of seedRows) {
      sql.exec(
        `INSERT INTO tool_catalog (server_name, tool_name, description, input_schema_json, output_schema_json, updated_at)
         VALUES (?, ?, ?, '{}', NULL, '2030-01-01T00:00:00Z')`,
        server,
        tool,
        desc,
      );
    }

    // 1. Exact match ranks #1, followed by identifier match, then description match
    const exact = searchToolCatalogFts(sql, "issue", 10);
    expect(exact.totalMatches).toBe(4);
    expect(exact.tools[0]?.tool).toBe("issue");

    // 2. Porter stemming: "creating linear" -> create_issue; "listing" -> list_issues
    const stemmed = searchToolCatalogFts(sql, "creating linear", 10);
    expect(stemmed.tools[0]?.tool).toBe("create_issue");
    const listing = searchToolCatalogFts(sql, "listing issues", 10);
    expect(listing.tools[0]?.tool).toBe("list_issues");

    // 3. camelCase / snake_case cross-matching
    const camelQuery = searchToolCatalogFts(sql, "listIssues", 10);
    expect(camelQuery.tools[0]?.tool).toBe("list_issues");
    const snakeQuery = searchToolCatalogFts(sql, "get_session", 10);
    expect(snakeQuery.tools[0]?.tool).toBe("shotkitGetSession");

    // 4. Multi-term OR fallback when one word doesn't exist in catalog
    const partial = searchToolCatalogFts(sql, "linear create nonexistentword", 10);
    expect(partial.totalMatches).toBeGreaterThan(0);
    expect(partial.tools[0]?.tool).toBe("create_issue");

    // 5. Trigram fuzzy typo & mid-word substring fallback
    const typoIssue = searchToolCatalogFts(sql, "isue", 10);
    expect(typoIssue.tools.some((t) => t.server === "linear")).toBe(true);
    const typoShotkit = searchToolCatalogFts(sql, "shoktit", 10);
    expect(typoShotkit.tools[0]?.tool).toBe("shotkitGetSession");
    const midSubstring = searchToolCatalogFts(sql, "oryboa", 10);
    expect(midSubstring.tools[0]?.tool).toBe("shotkitGetSession");

    // 6. Special FTS5 syntax characters never throw
    const special = searchToolCatalogFts(sql, 'issue* OR "evil":^()', 10);
    expect(special.totalMatches).toBeGreaterThan(0);

    // 7. Compound hyphenated identifier ("auth-demo") stays a phrase and does not cross-match demo.reflect_auth
    sql.exec(
      `INSERT INTO tool_catalog (server_name, tool_name, description, input_schema_json, output_schema_json, updated_at)
       VALUES ('demo', 'reflect_auth', 'Reflect authorization header', '{}', NULL, '2030-01-01T00:00:00Z')`,
    );
    expect(searchToolCatalogFts(sql, "auth-demo", 10).totalMatches).toBe(0);

    // 8. allowedServers strictly filters results
    const scoped = searchToolCatalogFts(sql, "issue", 10, ["github"]);
    expect(scoped.tools.map((t) => `${t.server}.${t.tool}`)).toEqual(["github.create_comment"]);
    expect(searchToolCatalogFts(sql, "issue", 10, []).tools).toEqual([]);
  });
});

interface RecordedWorkerConfig {
  readonly name: string | null;
  readonly config: WorkerLoaderWorkerCode;
}

function createTestCodemodeLoader(options?: {
  readonly blockOutboundFetch?: boolean;
}): {
  readonly loader: CodemodeLoader;
  readonly recorded: RecordedWorkerConfig[];
} {
  const recorded: RecordedWorkerConfig[] = [];
  const blockOutboundFetch = options?.blockOutboundFetch ?? true;

  const loader: CodemodeLoader = {
    get(name, getCode) {
      const maybeConfig = getCode();
      return {
        getEntrypoint() {
          return {
            async evaluate(
              bridge: McpfsToolBridge,
              toolsJson: string,
              maxSingleLogBytes: number,
            ) {
              const config = await maybeConfig;
              recorded.push({ name, config });

              const userMod = config.modules["user.js"];
              const userSource = typeof userMod === "string" ? userMod : "";
              const tools: unknown = JSON.parse(toolsJson);

              const pendingLogs: Array<Promise<void>> = [];
              let loggingError: unknown = null;
              const trackLog = (p: Promise<void>) => {
                pendingLogs.push(
                  p.catch((err) => {
                    loggingError = err;
                  }),
                );
              };
              const flushLogs = async () => {
                if (pendingLogs.length === 0) return;
                await Promise.all(pendingLogs.splice(0));
                if (loggingError) {
                  const err = loggingError;
                  loggingError = null;
                  throw err;
                }
              };

              const formatValue = (value: unknown): string => {
                if (typeof value === "string") return value;
                try {
                  return JSON.stringify(value);
                } catch {
                  return String(value);
                }
              };

              const emitLog = (...values: unknown[]) => {
                let line = values.map(formatValue).join(" ");
                if (line.length > maxSingleLogBytes) {
                  line = `${line.slice(0, maxSingleLogBytes)}... [truncated]`;
                }
                trackLog(Promise.resolve().then(() => bridge.log(line)));
              };

              const sandboxConsole = {
                log: emitLog,
                info: emitLog,
                warn: emitLog,
                error: emitLog,
                debug: emitLog,
              };

              const inflightCalls: Array<Promise<unknown>> = [];
              const makeServerProxy = (serverName: string) =>
                new Proxy(
                  {},
                  {
                    get(_, toolName) {
                      if (typeof toolName !== "string" || toolName === "then") {
                        return undefined;
                      }
                      return (input: unknown = {}) => {
                        const callPromise = (async () => {
                          await flushLogs();
                          const raw = await bridge.callTool(
                            serverName,
                            toolName,
                            JSON.stringify(input ?? {}),
                          );
                          return JSON.parse(raw);
                        })();
                        inflightCalls.push(callPromise);
                        return callPromise;
                      };
                    },
                  },
                );

              const rootProxy = new Proxy(
                {},
                {
                  get(_, prop) {
                    if (prop === "tools") {
                      return () => structuredClone(tools);
                    }
                    if (typeof prop !== "string" || prop === "then") {
                      return undefined;
                    }
                    return makeServerProxy(prop);
                  },
                },
              );

              const blockedFetch = () => {
                throw new Error("Global outbound fetch is disabled (globalOutbound: null)");
              };

              try {
                const prefix =
                  "export default async function __mcpfsUserMain(mcpfs, servers, console) {\n";
                const suffix = "\n}\n";
                const body =
                  userSource.startsWith(prefix) && userSource.endsWith(suffix)
                    ? userSource.slice(prefix.length, -suffix.length)
                    : userSource;

                const AsyncFnCtor = Object.getPrototypeOf(async function () {}).constructor;
                const compiled: unknown = blockOutboundFetch
                  ? new AsyncFnCtor("mcpfs", "servers", "console", "fetch", body)
                  : new AsyncFnCtor("mcpfs", "servers", "console", body);

                if (typeof compiled !== "function") {
                  throw new TypeError("Failed to compile user module");
                }
                const result: unknown = await (blockOutboundFetch
                  ? Reflect.apply(compiled, undefined, [
                      rootProxy,
                      rootProxy,
                      sandboxConsole,
                      blockedFetch,
                    ])
                  : Reflect.apply(compiled, undefined, [
                      rootProxy,
                      rootProxy,
                      sandboxConsole,
                    ]));
                await flushLogs();
                const serialized: unknown =
                  result === undefined ? null : structuredClone(result);
                return { ok: true, result: serialized };
              } catch (err) {
                await flushLogs().catch(() => {});
                const isSyntax = err instanceof SyntaxError;
                const rawMsg =
                  err instanceof Error
                    ? err.stack || `${err.name}: ${err.message}`
                    : formatValue(err);
                return {
                  ok: false,
                  error: rawMsg,
                  errorKind: isSyntax ? "syntax_error" : "runtime_error",
                };
              } finally {
                for (const p of inflightCalls) {
                  void p.catch(() => {});
                }
              }
            },
          };
        },
      };
    },
  };

  return { loader, recorded };
}

function extractMcpStructured(body: unknown): Record<string, unknown> {
  if (!isRecord(body) || !isRecord(body.result) || !isRecord(body.result.structuredContent)) {
    throw new Error(`Expected MCP structuredContent, got: ${JSON.stringify(body)}`);
  }
  return body.result.structuredContent;
}

describe("Cloud Code Mode (run_code) via Dynamic Workers", () => {
  it("executes multi-tool loops via POST /mcp with mcpfs.* and servers.* aliases, camelCase resolution, and console.log capture", async () => {
    const aliceToken = generateDeviceToken("alice");
    const { loader, recorded } = createTestCodemodeLoader();

    const catalogTools: ToolSearchHit[] = [
      { server: "linear", tool: "list_issues", description: "List issues" },
      { server: "cf", tool: "whoami", description: "Current account" },
    ];

    const invoked: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === aliceToken ? { deviceId: "dev-1", deviceName: "claude", userId: "alice" } : null,
      ),
      queryToolCatalog: vi.fn(async () => ({
        ok: true as const,
        value: { tools: catalogTools, totalMatches: catalogTools.length },
      })),
      invokeTool: vi.fn(async (_userId, input) => {
        invoked.push({ server: input.server, tool: input.tool, args: input.arguments });
        if (input.server === "cf" && input.tool === "whoami") {
          const res: McpToolCallResult = {
            content: [{ type: "text", text: JSON.stringify({ account: "leostera" }) }],
          };
          return { ok: true as const, value: res };
        }
        if (input.server === "linear" && input.tool === "list_issues") {
          const page = typeof input.arguments.page === "number" ? input.arguments.page : 1;
          const res: McpToolCallResult = {
            content: [{ type: "text", text: JSON.stringify({ items: [`ISS-${page}`] }) }],
            structuredContent: { items: [`ISS-${page}`] },
          };
          return { ok: true as const, value: res };
        }
        return { ok: false as const, status: 404, error: "Unknown tool" };
      }),
    });

    const code = `
      const me = await mcpfs.cf.whoami({});
      console.log("account", me.account);
      const issues = [];
      for (let page = 1; page <= 3; page++) {
        const res = await servers.linear.listIssues({ page });
        issues.push(...res.items);
      }
      console.warn("total", issues.length);
      return { me, issues, availableTools: mcpfs.tools().length };
    `;

    const response = await handleWorkerRequest(
      mcpReq(
        "https://alice.mcpfs.xyz/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_code", arguments: { code } } },
        aliceToken,
      ),
      {},
      () => stub,
      { loader },
    );

    expect(response.status).toBe(200);
    const out = extractMcpStructured(await response.json());

    expect(out.ok).toBe(true);
    expect(out.result).toEqual({
      me: { account: "leostera" },
      issues: ["ISS-1", "ISS-2", "ISS-3"],
      availableTools: 2,
    });
    expect(out.logs).toEqual(["account leostera", "total 3"]);
    expect(out.toolCalls).toBe(4);
    expect(typeof out.durationMs).toBe("number");
    expect(out.truncated).toBeUndefined();

    expect(invoked).toEqual([
      { server: "cf", tool: "whoami", args: {} },
      { server: "linear", tool: "list_issues", args: { page: 1 } },
      { server: "linear", tool: "list_issues", args: { page: 2 } },
      { server: "linear", tool: "list_issues", args: { page: 3 } },
    ]);

    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.config.globalOutbound).toBeNull();
    expect(recorded[0]?.config.env).toEqual({});
    expect(recorded[0]?.config.mainModule).toBe("runner.js");
  });

  it("also accepts Axo-style single async arrow function expressions", async () => {
    const { loader } = createTestCodemodeLoader();
    const outcome = await executeCodemode({
      loader,
      input: parseCodeRunInput({
        code: `async () => { const a = await mcpfs.math.double({ n: 21 }); return a; }`,
      }),
      caller: async (_srv, _tool, args) => ({ doubled: Number(args.n) * 2 }),
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result).toEqual({ doubled: 42 });
      expect(outcome.toolCalls).toBe(1);
    }
  });

  it("enforces allowedServers scope confinement and never calls forbidden servers on McpfsAccount", async () => {
    const scopedToken = generateDeviceToken("alice");
    const { loader } = createTestCodemodeLoader();
    const invokeSpy = vi.fn(async (_userId: string, _input: { server: string; tool: string }) => ({
      ok: true as const,
      value: { content: [{ type: "text", text: '{"ok":true}' }] },
    }));

    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "dev-scoped",
        deviceName: "agent-1",
        userId: "alice",
        allowedServers: ["linear"],
      })),
      queryToolCatalog: vi.fn(async () => ({
        ok: true as const,
        value: { tools: [], totalMatches: 0 },
      })),
      invokeTool: invokeSpy,
    });

    const response = await handleWorkerRequest(
      mcpReq(
        "https://alice.mcpfs.xyz/mcp",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "run_code",
            arguments: {
              code: `
                const ok = await mcpfs.linear.list_issues({});
                const forbidden = await mcpfs.github.delete_repo({ repo: "prod" });
                return { ok, forbidden };
              `,
            },
          },
        },
        scopedToken,
      ),
      {},
      () => stub,
      { loader },
    );

    expect(response.status).toBe(200);
    const out = extractMcpStructured(await response.json());

    expect(out.ok).toBe(false);
    expect(out.code).toBe("server_not_allowed");
    expect(String(out.error)).toContain('not allowed to access server "github"');
    expect(out.toolCalls).toBe(1);
    expect(invokeSpy).toHaveBeenCalledTimes(1);
    expect(invokeSpy.mock.calls[0]?.[1]).toMatchObject({ server: "linear" });
  });

  it("enforces maxToolCalls hard cap even if untrusted code catches the error", async () => {
    const aliceToken = generateDeviceToken("alice");
    const { loader } = createTestCodemodeLoader();
    const invokeSpy = vi.fn(async () => ({
      ok: true as const,
      value: { content: [{ type: "text", text: '{"ok":true}' }] },
    }));

    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "dev-1",
        deviceName: "agent",
        userId: "alice",
      })),
      queryToolCatalog: vi.fn(async () => ({
        ok: true as const,
        value: { tools: [], totalMatches: 0 },
      })),
      invokeTool: invokeSpy,
    });

    const response = await handleWorkerRequest(
      mcpReq(
        "https://alice.mcpfs.xyz/mcp",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "run_code",
            arguments: {
              maxToolCalls: 3,
              code: `
                for (let i = 0; i < 6; i++) {
                  try {
                    await mcpfs.cf.ping({ i });
                  } catch (err) {
                    console.log("caught", i);
                  }
                }
                return "sneaky success";
              `,
            },
          },
        },
        aliceToken,
      ),
      {},
      () => stub,
      { loader },
    );

    expect(response.status).toBe(200);
    const out = extractMcpStructured(await response.json());

    expect(out.ok).toBe(false);
    expect(out.code).toBe("max_tool_calls_exceeded");
    expect(out.toolCalls).toBe(3);
    expect(invokeSpy).toHaveBeenCalledTimes(3);
  });

  it("truncates oversized return payloads and console output cleanly under maxOutputBytes", async () => {
    const { loader } = createTestCodemodeLoader();

    const outcome = await executeCodemode({
      loader,
      input: parseCodeRunInput({
        maxOutputBytes: 1024,
        code: `
          for (let i = 0; i < 20; i++) {
            console.log("log-line-" + i + "-" + "a".repeat(80));
          }
          return { big: "z".repeat(4000) };
        `,
      }),
      caller: async () => ({}),
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.truncated).toBe(true);
      expect(isRecord(outcome.result)).toBe(true);
      if (isRecord(outcome.result)) {
        expect(outcome.result.truncated).toBe(true);
        expect(typeof outcome.result.originalBytes).toBe("number");
        expect(Number(outcome.result.originalBytes)).toBeGreaterThan(4000);
      }
      const totalBytes = new TextEncoder().encode(
        JSON.stringify({ result: outcome.result, logs: outcome.logs }),
      ).byteLength;
      expect(totalBytes).toBeLessThanOrEqual(1024 + 64);
    }
  });

  it("enforces timeoutMs budget and aborts hung tool calls cleanly", async () => {
    const { loader } = createTestCodemodeLoader();

    const outcome = await executeCodemode({
      loader,
      input: parseCodeRunInput({
        timeoutMs: 40,
        code: `
          await mcpfs.slow.hang({});
          return "never";
        `,
      }),
      caller: async (_srv, _tool, _args, run) =>
        new Promise((_resolve, reject) => {
          run.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe("timeout_exceeded");
      expect(outcome.error).toContain("timeout");
    }
  });

  it("reports syntax errors and runtime errors cleanly with structured error codes", async () => {
    const { loader } = createTestCodemodeLoader();

    const syntaxOutcome = await executeCodemode({
      loader,
      input: parseCodeRunInput({ code: `const x = {{{;` }),
      caller: async () => ({}),
    });
    expect(syntaxOutcome.ok).toBe(false);
    if (!syntaxOutcome.ok) {
      expect(syntaxOutcome.code).toBe("syntax_error");
      expect(syntaxOutcome.error.length).toBeGreaterThan(0);
    }

    const runtimeOutcome = await executeCodemode({
      loader,
      input: parseCodeRunInput({
        code: `
          console.log("before crash");
          throw new TypeError("boom on line 3");
        `,
      }),
      caller: async () => ({}),
    });
    expect(runtimeOutcome.ok).toBe(false);
    if (!runtimeOutcome.ok) {
      expect(runtimeOutcome.code).toBe("runtime_error");
      expect(runtimeOutcome.error).toContain("boom on line 3");
      expect(runtimeOutcome.logs).toEqual(["before crash"]);
    }
  });

  it("returns a clear fallback error when env.LOADER is not configured while call_tool keeps working", async () => {
    const aliceToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "dev-1",
        deviceName: "agent",
        userId: "alice",
      })),
      queryToolCatalog: vi.fn(async () => ({
        ok: true as const,
        value: { tools: [], totalMatches: 0 },
      })),
      invokeTool: vi.fn(async () => ({
        ok: true as const,
        value: { content: [{ type: "text", text: '{"pong":true}' }] },
      })),
    });

    const runRes = await handleWorkerRequest(
      mcpReq(
        "https://alice.mcpfs.xyz/mcp",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "run_code", arguments: { code: "return 1;" } },
        },
        aliceToken,
      ),
      {},
      () => stub,
    );
    expect(runRes.status).toBe(200);
    const runOut = extractMcpStructured(await runRes.json());
    expect(runOut.ok).toBe(false);
    expect(runOut.code).toBe("loader_unavailable");
    expect(String(runOut.error)).toContain("LOADER");

    const callRes = await handleWorkerRequest(
      mcpReq(
        "https://alice.mcpfs.xyz/mcp",
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "call_tool", arguments: { server: "cf", tool: "ping", arguments: {} } },
        },
        aliceToken,
      ),
      {},
      () => stub,
    );
    expect(callRes.status).toBe(200);
    const callJson: unknown = await callRes.json();
    expect(
      isRecord(callJson) &&
        isRecord(callJson.result) &&
        Array.isArray(callJson.result.content) &&
        isRecord(callJson.result.content[0]) &&
        callJson.result.content[0].text,
    ).toBe('{"pong":true}');
  });

  it("exposes POST /api/run with Bearer auth, web cookie CSRF Origin guard, and 503 when LOADER is absent", async () => {
    const aliceToken = generateDeviceToken("alice");
    const { loader } = createTestCodemodeLoader();
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === aliceToken ? { deviceId: "dev-web", deviceName: "browser", userId: "alice" } : null,
      ),
      queryToolCatalog: vi.fn(async () => ({
        ok: true as const,
        value: { tools: [], totalMatches: 0 },
      })),
      invokeTool: vi.fn(async () => ({
        ok: true as const,
        value: { content: [{ type: "text", text: '{"ok":true}' }] },
      })),
    });

    const csrfBlocked = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `mcpfs_session=${encodeURIComponent(aliceToken)}`,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ code: "return 1;" }),
      }),
      {},
      () => stub,
      { loader },
    );
    expect(csrfBlocked.status).toBe(403);

    const cookieAllowed = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `mcpfs_session=${encodeURIComponent(aliceToken)}`,
          Origin: "https://alice.mcpfs.xyz",
        },
        body: JSON.stringify({ code: "const r = await mcpfs.cf.ping({}); return r;" }),
      }),
      {},
      () => stub,
      { loader },
    );
    expect(cookieAllowed.status).toBe(200);
    const cookieJson: unknown = await cookieAllowed.json();
    expect(isRecord(cookieJson) && cookieJson.ok).toBe(true);
    expect(isRecord(cookieJson) && cookieJson.result).toEqual({ ok: true });

    const noLoader = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ code: "return 1;" }),
      }),
      {},
      () => stub,
    );
    expect(noLoader.status).toBe(503);
    const noLoaderJson: unknown = await noLoader.json();
    expect(isRecord(noLoaderJson) && noLoaderJson.code).toBe("loader_unavailable");
  });

  it("assigns a distinct ephemeral isolate ID on every run even for identical code", async () => {
    const { loader, recorded } = createTestCodemodeLoader();
    const input = parseCodeRunInput({ code: "return 42;" });
    await executeCodemode({ loader, input, caller: async () => ({}) });
    await executeCodemode({ loader, input, caller: async () => ({}) });

    expect(recorded).toHaveLength(2);
    expect(typeof recorded[0]?.name).toBe("string");
    expect(typeof recorded[1]?.name).toBe("string");
    expect(recorded[0]?.name).not.toBe(recorded[1]?.name);
  });

  it("enforces exact maxOutputBytes envelope ceiling across adversarial escaped JSON, Unicode, and failure paths", async () => {
    const adversarialPayloads: unknown[] = [
      { quotes: '"'.repeat(4000) },
      { slashes: "\\".repeat(4000) },
      { controls: "\u0000\u0007\n\r\t".repeat(1000) },
      { emojis: "🔥🚀👨‍👩‍👧‍👦".repeat(600) },
      Array.from({ length: 120 }, (_, i) => ({ k: `a"b\\c\nd🔥${i}` })),
    ];

    for (const budget of [1024, 2048, 4096]) {
      for (const payload of adversarialPayloads) {
        const logs = Array.from({ length: 20 }, (_, i) => `log-"${i}"-\\-🔥-${"x".repeat(60)}`);
        const out = applyOutputBudget(payload, logs, budget, false);
        expect(out.truncated).toBe(true);
        const finalBytes = utf8ByteLength(JSON.stringify({ result: out.result, logs: out.logs }));
        expect(finalBytes).toBeLessThanOrEqual(budget);
      }
    }

    // Failure path (huge error + huge logs) must ALSO stay strictly within maxOutputBytes!
    const { loader } = createTestCodemodeLoader();
    const failOutcome = await executeCodemode({
      loader,
      input: parseCodeRunInput({
        maxOutputBytes: 1024,
        code: `
          for (let i = 0; i < 30; i++) console.log("err-log-" + i + "-" + '"'.repeat(50));
          throw new Error('huge-error-' + '"\\\\🔥'.repeat(800));
        `,
      }),
      caller: async () => ({}),
    });
    expect(failOutcome.ok).toBe(false);
    if (!failOutcome.ok) {
      expect(failOutcome.truncated).toBe(true);
      const failEnvelopeBytes = utf8ByteLength(
        JSON.stringify({ error: failOutcome.error, logs: failOutcome.logs }),
      );
      expect(failEnvelopeBytes).toBeLessThanOrEqual(1024);
    }
  });

  it("enforces maxConcurrentCalls semaphore, rejects Promise.all oversubscription past maxToolCalls, and drains in-flight calls", async () => {
    const { loader } = createTestCodemodeLoader();
    let currentConcurrent = 0;
    let peakConcurrent = 0;
    let totalStarted = 0;

    const outcome = await executeCodemode({
      loader,
      input: parseCodeRunInput({
        maxToolCalls: 5,
        code: `
          await Promise.all(
            Array.from({ length: 8 }, (_, i) => mcpfs.cf.work({ i })),
          );
          return "done";
        `,
      }),
      caller: async (_srv, _tool, _args, run) => {
        totalStarted++;
        currentConcurrent++;
        peakConcurrent = Math.max(peakConcurrent, currentConcurrent);
        try {
          await new Promise<void>((resolve, reject) => {
            if (run.signal.aborted) {
              reject(new Error("aborted"));
              return;
            }
            const onAbort = () => reject(new Error("aborted"));
            run.signal.addEventListener("abort", onAbort, { once: true });
            queueMicrotask(() => {
              queueMicrotask(() => {
                run.signal.removeEventListener("abort", onAbort);
                resolve();
              });
            });
          });
          return { ok: true };
        } finally {
          currentConcurrent--;
        }
      },
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe("max_tool_calls_exceeded");
      expect(peakConcurrent).toBeLessThanOrEqual(4);
      expect(totalStarted).toBeLessThanOrEqual(5);
      expect(currentConcurrent).toBe(0);
    }
  });

  it("rejects scripts that return while tool calls are still unawaited and aborts in-flight work", async () => {
    const { loader } = createTestCodemodeLoader();
    let abortedInFlight = false;

    const outcome = await executeCodemode({
      loader,
      input: parseCodeRunInput({
        code: `
          mcpfs.slow.hang({});
          return "returned-too-early";
        `,
      }),
      caller: async (_srv, _tool, _args, run) =>
        new Promise((_resolve, reject) => {
          run.signal.addEventListener(
            "abort",
            () => {
              abortedInFlight = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe("unawaited_tool_calls");
      expect(abortedInFlight).toBe(true);
    }
  });

  it("accepts single arrow functions with trailing comments", async () => {
    const { loader } = createTestCodemodeLoader();
    const outcome = await executeCodemode({
      loader,
      input: parseCodeRunInput({
        code: `async () => { return 99; } // trailing comment`,
      }),
      caller: async () => ({}),
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result).toBe(99);
    }
  });
});
