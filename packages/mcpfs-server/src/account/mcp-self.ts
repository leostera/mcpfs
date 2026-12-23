import { isSessionScoped, isWorkspaceAllowed } from "../auth.js";
import { executeNativeFileTool, isNativeFileTool, NATIVE_FILE_TOOLS } from "./mcp/native-file-tools.js";
import {
  parseCodeRunInput,
  runAccountCodemode,
  type CodemodeLoader,
} from "../codemode-runner.js";
import { McpRpcError } from "../mcp-client.js";
import {
  EVENTS_EXTENSION_ID,
  INTERNAL_MCP_EVENTS_PATH,
  MCP_EVENTS_ALLOWED_SERVERS_HEADER,
  MCP_EVENTS_ALLOWED_SKILLS_HEADER,
  MCP_EVENTS_ALLOWED_WORKSPACES_HEADER,
  MCP_EVENTS_ORIGIN_HEADER,
  MCP_EVENTS_PRINCIPAL_HEADER,
  MCP_EVENTS_USER_ID_HEADER,
  SEP3415_ERR_HEADER_MISMATCH,
  SEP3415_EVENT_TYPES,
} from "./sep3415-events.js";
import {
  handleResourcesDelete,
  handleResourcesStat,
  handleResourcesWrite,
} from "./mcp/resource-ops.js";
import {
  handleResourcesDirectoryRead,
  handleResourcesList,
  handleResourcesRead,
  handleResourcesTemplatesList,
  handleSkillsGet,
  handleSkillsList,
  McpJsonRpcError,
  MCP_INTERNAL_ERROR_CODE,
  RESOURCE_OPS_EXTENSION_ID,
} from "./mcp/resources.js";
import { extractSessionRequestMeta } from "./web-auth.js";
import { trackEvent, type AnalyticsDatasetLike } from "./identity/analytics.js";
import {
  HttpError,
  isRecord,
  parseServerUpsertInput,
  parseValidName,
  parseWorkspaceName,
  type AuditCallEntry,
  type AuditQueryOptions,
  type ListWorkspacesOptions,
  type McpToolCallResult,
  type PublicServerInfo,
  type RepoFileAction,
  type RepoFileActionResult,
  type RpcCallInput,
  type SessionRequestMeta,
  type ServerUpsertInput,
  type ServerUpsertResult,
  type SyncRecord,
  type ToolCatalogQuery,
  type ToolCatalogResult,
  type WorkspaceRepoInfo,
} from "../types.js";

export type McpDoResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly details?: unknown;
      readonly code?: number;
      readonly errorCode?: string;
      readonly extra?: Record<string, unknown>;
    };

export interface McpSelfAccountStub {
  listServers(): Promise<{ servers: PublicServerInfo[]; lastSync: SyncRecord | null }>;
  upsertServer(
    userId: string,
    input: ServerUpsertInput,
    selfOrigin: string,
  ): Promise<McpDoResult<ServerUpsertResult>>;
  deleteServer(
    userId: string,
    rawName: string,
    selfOrigin: string,
  ): Promise<McpDoResult<{ deleted: true; sync: SyncRecord }>>;
  syncNow(userId: string, selfOrigin: string): Promise<McpDoResult<SyncRecord>>;
  listWorkspaces(
    userId: string,
    options?: ListWorkspacesOptions,
  ): Promise<McpDoResult<WorkspaceRepoInfo[]>>;
  ensureWorkspace(
    userId: string,
    rawName: string,
    options?: { readonly allowRecreateDeleted?: boolean },
  ): Promise<McpDoResult<WorkspaceRepoInfo & { created: boolean }>>;
  deleteWorkspace(rawName: string): Promise<McpDoResult<{ deleted: true }>>;
  repoFiles(
    userId: string,
    action: RepoFileAction,
    selfOrigin: string,
  ): Promise<McpDoResult<RepoFileActionResult>>;
  listAuditCalls(
    query: AuditQueryOptions,
    allowedServers?: readonly string[],
  ): Promise<{ calls: AuditCallEntry[] }>;
  queryToolCatalog(
    userId: string,
    query: ToolCatalogQuery,
    selfOrigin: string,
    allowedServers?: readonly string[],
  ): Promise<McpDoResult<ToolCatalogResult>>;
  invokeTool(
    userId: string,
    input: RpcCallInput,
    selfOrigin: string,
    caller?: {
      readonly deviceId?: string;
      readonly allowedServers?: readonly string[];
      readonly requestMeta?: SessionRequestMeta;
    },
  ): Promise<McpDoResult<McpToolCallResult>>;
  fetch?(request: Request): Promise<Response>;
}

export interface McpSelfAuthContext {
  readonly userId: string;
  readonly deviceId?: string;
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
  readonly stub: McpSelfAccountStub;
}

const MCP_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;
const SUPPORTED_PROTOCOL_VERSION_SET = new Set<string>(SUPPORTED_PROTOCOL_VERSIONS);
const SERVER_DISCOVER_TTL_MS = 300_000;

const SERVER_CAPABILITIES = {
  tools: { listChanged: false },
  resources: {},
  extensions: {
    "io.modelcontextprotocol/skills": {
      directoryRead: true,
    },
    [RESOURCE_OPS_EXTENSION_ID]: {
      directoryRead: true,
    },
    [EVENTS_EXTENSION_ID]: {
      listChanged: false,
    },
  },
};

const SERVER_INSTRUCTIONS =
  "Use search_tools to discover tools across connected MCP servers, describe_tool to inspect schemas, and run_code to batch multi-tool workflows in a single sandboxed JavaScript turn (or call_tool for one-off calls). Skills and workspace files are exposed as MCP resources under file:///skills/... and file:///workspaces/<name>/... with SEP-2640 Skills (skills/list, skills/get, resources/directory/read) and MCP Filesystems resource operations (resources/stat, resources/write, resources/delete with revision-checked concurrency).";

interface McpSelfToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const MCPFS_SELF_TOOLS: readonly McpSelfToolDefinition[] = [
  ...NATIVE_FILE_TOOLS,
  {
    name: "list_mcp_servers",
    description:
      "List connected upstream MCP servers for this account and their statuses (ready, needs_sign_in, needs_client, error).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "add_mcp_server",
    description:
      "Register an upstream MCP server by name and URL. Returns signInUrl + flowId when OAuth sign-in is required, or syncs immediately.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short MCP server identifier (e.g. linear, github, cf)." },
        url: { type: "string", description: "HTTPS URL of the upstream MCP Streamable HTTP endpoint." },
      },
      required: ["name", "url"],
      additionalProperties: false,
    },
  },
  {
    name: "remove_mcp_server",
    description: "Remove a connected MCP server and delete its encrypted credentials.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name of the MCP server to remove." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "sync_mcp_servers",
    description: "Re-discover tools across all ready MCP servers and recompile servers/ in Artifacts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_workspaces",
    description: "List cloud-synced Git workspaces for this account.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "create_workspace",
    description: "Create (or return existing) cloud-synced Git workspace by name.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Workspace name (letters, digits, hyphens, underscores)." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "audit_log",
    description: "Inspect recent metadata-only tool invocation audit entries (zero arguments or results).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum entries to return (default 50)." },
        server: { type: "string", description: "Optional server name filter." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_tools",
    description:
      "Search tools across all connected MCP servers by keyword without dumping full schemas. Call describe_tool before call_tool.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords to match against server name, tool name, and description." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max matching tools to return (default 15)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "describe_tool",
    description: "Return the full JSON Schema and TypeScript signature for one tool on demand.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Connected MCP server name." },
        tool: { type: "string", description: "Tool name on that server." },
      },
      required: ["server", "tool"],
      additionalProperties: false,
    },
  },
  {
    name: "call_tool",
    description:
      "Execute a single tool on a connected MCP server through McpfsAccount (enforces device allowlist, Varlock secret redaction, 30s timeout, concurrency cap, and audit log). For multi-step workflows, loops, or combining servers, prefer run_code.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Connected MCP server name." },
        tool: { type: "string", description: "Tool name to invoke." },
        arguments: { type: "object", description: "JSON object of arguments for the tool." },
      },
      required: ["server", "tool"],
      additionalProperties: false,
    },
  },
  {
    name: "run_code",
    description:
      "PREFERRED for multi-tool workflows, loops, filtering, pagination, and combining multiple MCP servers in one turn. Recommended workflow: search_tools -> describe_tool -> run_code. Runs a JavaScript async function body inside a network-isolated Cloudflare Dynamic Worker (globalOutbound: null, zero internet/env access) with `mcpfs.<server>.<tool>(args)` and `servers.<server>.<tool>(args)` proxies, `mcpfs.tools()`, and `console.log(...)` capture. Top-level `await` and `return` work directly, e.g. `const me = await mcpfs.cf.whoami({}); return me;`. Every call routes through McpfsAccount with device `allowedServers` scoping, secret redaction, audit logging, and hard budgets (timeoutMs default 30000 / max 60000, maxToolCalls default 32 / max 100, maxOutputBytes 256 KB).",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          minLength: 1,
          maxLength: 65536,
          description:
            "Raw JavaScript async function body (no code fences). Top-level `await` and `return` work. Call tools via `await mcpfs.<server>.<tool>(args)` or `await servers.<server>.<tool>(args)`.",
        },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          maximum: 60000,
          description: "Optional execution timeout in milliseconds (default 30000, max 60000).",
        },
        maxToolCalls: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Optional max tool calls allowed in this run (default 32, max 100).",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
];

interface JsonRpcRequest {
  readonly id: string | number | null | undefined;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export async function handleSelfMcpRequest(
  request: Request,
  url: URL,
  auth: McpSelfAuthContext,
  loader?: CodemodeLoader,
  analytics?: AnalyticsDatasetLike,
): Promise<Response> {
  const parsed = await parseJsonRpcRequest(request);
  if (!parsed.ok) {
    return parsed.response;
  }

  const rpc = parsed.value;
  if (rpc.method.startsWith("notifications/") && rpc.id === undefined) {
    return new Response(null, { status: 202 });
  }

  const id = rpc.id ?? null;
  if (rpc.method === "initialize") {
    const requestedVersion =
      typeof rpc.params.protocolVersion === "string" ? rpc.params.protocolVersion : "";
    const protocolVersion = SUPPORTED_PROTOCOL_VERSION_SET.has(requestedVersion)
      ? requestedVersion
      : MCP_PROTOCOL_VERSION;
    return jsonRpcResult(id, {
      protocolVersion,
      capabilities: SERVER_CAPABILITIES,
      serverInfo: { name: "mcpfs", version: "0.17.0" },
      instructions: SERVER_INSTRUCTIONS,
    });
  }

  if (rpc.method === "server/discover") {
    return jsonRpcResult(id, {
      resultType: "complete",
      supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      capabilities: SERVER_CAPABILITIES,
      instructions: SERVER_INSTRUCTIONS,
      ttlMs: SERVER_DISCOVER_TTL_MS,
      cacheScope: "private",
    });
  }

  if (rpc.method === "ping") {
    return jsonRpcResult(id, {});
  }

  if (rpc.method === "tools/list") {
    return jsonRpcResult(id, { tools: MCPFS_SELF_TOOLS });
  }

  if (rpc.method === "tools/call") {
    const toolName = typeof rpc.params.name === "string" ? rpc.params.name.trim() : "";
    if (!toolName) {
      return jsonRpcError(id, -32602, "tools/call requires a non-empty string 'name'");
    }
    const rawArgs = rpc.params.arguments;
    if (rawArgs !== undefined && !isRecord(rawArgs)) {
      return jsonRpcError(id, -32602, "tools/call 'arguments' must be a JSON object");
    }
    const result = await executeSelfTool(
      toolName,
      rawArgs ?? {},
      url,
      auth,
      extractSessionRequestMeta(request),
      loader,
      analytics,
    );
    return jsonRpcResult(id, result);
  }

  const resourceOrSkillResponse = await dispatchResourceOrSkillMethod(id, rpc.method, rpc.params, url, auth);
  if (resourceOrSkillResponse !== null) {
    return resourceOrSkillResponse;
  }

  const eventsResponse = await dispatchSep3415EventsMethod(id, rpc.method, rpc.params, request, url, auth);
  if (eventsResponse !== null) {
    return eventsResponse;
  }

  return jsonRpcError(id, -32601, `Unsupported MCP method: ${rpc.method}`);
}

const SEP3415_NAMED_METHODS = new Set([
  "events/poll",
  "events/subscribe",
  "events/unsubscribe",
]);

async function dispatchSep3415EventsMethod(
  id: string | number | null,
  method: string,
  params: Record<string, unknown>,
  request: Request,
  url: URL,
  auth: McpSelfAuthContext,
): Promise<Response | null> {
  if (method !== "events/list" && !SEP3415_NAMED_METHODS.has(method)) {
    return null;
  }
  if (SEP3415_NAMED_METHODS.has(method)) {
    const mcpNameHeader = request.headers.get("mcp-name");
    if (mcpNameHeader !== null) {
      const expectedName = typeof params.name === "string" ? params.name : "";
      if (mcpNameHeader.trim() !== expectedName) {
        return jsonRpcError(
          id,
          SEP3415_ERR_HEADER_MISMATCH,
          `Mcp-Name header "${mcpNameHeader}" does not match params.name "${expectedName}"`,
          400,
        );
      }
    }
  }
  if (method === "events/list" && typeof auth.stub.fetch !== "function") {
    return jsonRpcResult(id, {
      resultType: "complete",
      events: SEP3415_EVENT_TYPES,
    });
  }
  if (typeof auth.stub.fetch !== "function") {
    return jsonRpcError(id, MCP_INTERNAL_ERROR_CODE, "MCP Events are not available on this AccountStub");
  }

  const headers = new Headers({
    "Content-Type": "application/json",
    [MCP_EVENTS_PRINCIPAL_HEADER]: auth.userId,
    [MCP_EVENTS_USER_ID_HEADER]: auth.userId,
    [MCP_EVENTS_ORIGIN_HEADER]: url.origin,
  });
  if (auth.allowedServers !== undefined) {
    headers.set(MCP_EVENTS_ALLOWED_SERVERS_HEADER, JSON.stringify(auth.allowedServers));
  }
  if (auth.allowedSkills !== undefined) {
    headers.set(MCP_EVENTS_ALLOWED_SKILLS_HEADER, JSON.stringify(auth.allowedSkills));
  }
  if (auth.allowedWorkspaces !== undefined) {
    headers.set(MCP_EVENTS_ALLOWED_WORKSPACES_HEADER, JSON.stringify(auth.allowedWorkspaces));
  }

  const res = await auth.stub.fetch(
    new Request(`${url.origin}${INTERNAL_MCP_EVENTS_PATH}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ method, params }),
    }),
  );
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    return jsonRpcError(id, MCP_INTERNAL_ERROR_CODE, "Invalid response from events backend");
  }
  if (isRecord(payload) && payload.ok === true) {
    return jsonRpcResult(id, payload.result);
  }
  const code = isRecord(payload) && typeof payload.code === "number" ? payload.code : MCP_INTERNAL_ERROR_CODE;
  const message =
    isRecord(payload) && typeof payload.message === "string" ? payload.message : "Events request failed";
  const data = isRecord(payload) ? payload.data : undefined;
  return jsonRpcError(id, code, message, 200, data);
}

async function dispatchResourceOrSkillMethod(
  id: string | number | null,
  method: string,
  params: Record<string, unknown>,
  url: URL,
  auth: McpSelfAuthContext,
): Promise<Response | null> {
  try {
    switch (method) {
      case "resources/list":
        return jsonRpcResult(id, await handleResourcesList(params, url, auth));
      case "resources/templates/list":
        return jsonRpcResult(id, handleResourcesTemplatesList());
      case "resources/read":
        return jsonRpcResult(id, await handleResourcesRead(params, url, auth));
      case "resources/directory/read":
        return jsonRpcResult(id, await handleResourcesDirectoryRead(params, url, auth));
      case "resources/stat":
        return jsonRpcResult(id, await handleResourcesStat(params, url, auth));
      case "resources/write":
        return jsonRpcResult(id, await handleResourcesWrite(params, url, auth));
      case "resources/delete":
        return jsonRpcResult(id, await handleResourcesDelete(params, url, auth));
      case "skills/list":
        return jsonRpcResult(id, await handleSkillsList(params, url, auth));
      case "skills/get":
        return jsonRpcResult(id, await handleSkillsGet(params, url, auth));
      default:
        return null;
    }
  } catch (err) {
    if (err instanceof McpJsonRpcError) {
      return jsonRpcError(id, err.code, err.message, 200, err.data);
    }
    const message = err instanceof Error ? err.message : String(err);
    return jsonRpcError(id, MCP_INTERNAL_ERROR_CODE, message);
  }
}

async function parseJsonRpcRequest(
  request: Request,
): Promise<{ readonly ok: true; readonly value: JsonRpcRequest } | { readonly ok: false; readonly response: Response }> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return {
      ok: false,
      response: jsonRpcError(null, -32700, "Parse error: request body must be valid JSON", 400),
    };
  }
  if (!isRecord(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return {
      ok: false,
      response: jsonRpcError(null, -32600, "Invalid Request: expected JSON-RPC 2.0 object with method", 400),
    };
  }
  const rawId = body.id;
  if (rawId !== undefined && rawId !== null && typeof rawId !== "string" && typeof rawId !== "number") {
    return {
      ok: false,
      response: jsonRpcError(null, -32600, "Invalid Request: 'id' must be string, number, or null", 400),
    };
  }
  const params = isRecord(body.params) ? body.params : {};
  return {
    ok: true,
    value: { id: rawId, method: body.method, params },
  };
}

async function executeSelfTool(
  toolName: string,
  args: Record<string, unknown>,
  url: URL,
  auth: McpSelfAuthContext,
  requestMeta?: SessionRequestMeta,
  loader?: CodemodeLoader,
  analytics?: AnalyticsDatasetLike,
): Promise<McpToolCallResult> {
  try {
    if (toolName === "call_tool") {
      return await runProxyCallTool(args, url, auth, requestMeta, analytics);
    }
    if (toolName === "run_code") {
      const input = parseCodeRunInput(args);
      const startedAt = Date.now();
      const outcome = await runAccountCodemode({
        loader,
        auth,
        input,
        selfOrigin: url.origin,
        requestMeta,
      });
      trackEvent(analytics, {
        event: "run_code",
        status: outcome.ok
          ? "ok"
          : outcome.code === "max_tool_calls_exceeded"
            ? "cap_exceeded"
            : "error",
        durationMs: Date.now() - startedAt,
        subToolCalls: outcome.toolCalls,
      });
      return toJsonToolResult(outcome, !outcome.ok);
    }
    const payload = isNativeFileTool(toolName)
      ? await executeNativeFileTool(toolName, args, url, auth)
      : await dispatchManagementOrSearchTool(toolName, args, url, auth);
    return toJsonToolResult(payload, false);
  } catch (err) {
    return formatToolExecutionError(err);
  }
}

async function runProxyCallTool(
  args: Record<string, unknown>,
  url: URL,
  auth: McpSelfAuthContext,
  requestMeta?: SessionRequestMeta,
  analytics?: AnalyticsDatasetLike,
): Promise<McpToolCallResult> {
  const server = parseValidName(requireStringArg(args, "server"), "server name");
  const tool = requireStringArg(args, "tool");
  const rawToolArgs = args.arguments;
  if (rawToolArgs !== undefined && !isRecord(rawToolArgs)) {
    throw new HttpError(400, "Field 'arguments' must be a JSON object");
  }
  const hasRequestMeta =
    requestMeta !== undefined &&
    (requestMeta.ip !== undefined ||
      requestMeta.location !== undefined ||
      requestMeta.userAgent !== undefined);
  const startedAt = Date.now();
  try {
    const out = unwrapResult(
      await auth.stub.invokeTool(
        auth.userId,
        { server, tool, arguments: rawToolArgs ?? {} },
        url.origin,
        {
          deviceId: auth.deviceId ?? "unknown",
          ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
          ...(hasRequestMeta ? { requestMeta } : {}),
        },
      ),
    );
    trackEvent(analytics, {
      event: "tool_call",
      server,
      tool,
      transport: "mcp-http",
      status: "ok",
      durationMs: Date.now() - startedAt,
    });
    return out;
  } catch (err) {
    const status =
      err instanceof HttpError && err.status === 401
        ? "needs_sign_in"
        : err instanceof HttpError && err.status === 403
          ? "forbidden"
          : "error";
    trackEvent(analytics, {
      event: "tool_call",
      server,
      tool,
      transport: "mcp-http",
      status,
      durationMs: Date.now() - startedAt,
    });
    throw err;
  }
}

async function dispatchManagementOrSearchTool(
  toolName: string,
  args: Record<string, unknown>,
  url: URL,
  auth: McpSelfAuthContext,
): Promise<unknown> {
  switch (toolName) {
    case "list_mcp_servers": {
      const res = await auth.stub.listServers();
      if (auth.allowedServers !== undefined) {
        const allowed = new Set(auth.allowedServers);
        return {
          ...res,
          servers: res.servers.filter((srv) => allowed.has(srv.name)),
        };
      }
      return res;
    }
    case "add_mcp_server": {
      assertUnscopedForSelfTool(auth);
      const name = parseValidName(requireStringArg(args, "name"), "server name");
      const input = parseServerUpsertInput(name, { url: args.url, sync: true });
      return unwrapResult(await auth.stub.upsertServer(auth.userId, input, url.origin));
    }
    case "remove_mcp_server": {
      assertUnscopedForSelfTool(auth);
      const name = parseValidName(requireStringArg(args, "name"), "server name");
      return unwrapResult(await auth.stub.deleteServer(auth.userId, name, url.origin));
    }
    case "sync_mcp_servers": {
      assertUnscopedForSelfTool(auth);
      return unwrapResult(await auth.stub.syncNow(auth.userId, url.origin));
    }
    case "list_workspaces": {
      const list = unwrapResult(
        await auth.stub.listWorkspaces(auth.userId, {
          includeTokens: false,
          includeSummaries: false,
        }),
      );
      const visible =
        auth.allowedWorkspaces !== undefined
          ? list.filter((ws) => isWorkspaceAllowed(auth.allowedWorkspaces, ws.name))
          : list;
      return {
        workspaces: visible.map(({ name, repo, remote, createdAt }) => ({
          name,
          repo,
          remote,
          ...(createdAt ? { createdAt } : {}),
        })),
      };
    }
    case "create_workspace": {
      assertUnscopedForSelfTool(auth);
      const name = parseWorkspaceName(requireStringArg(args, "name"));
      const ws = unwrapResult(await auth.stub.ensureWorkspace(auth.userId, name));
      return {
        name: ws.name,
        repo: ws.repo,
        remote: ws.remote,
        created: ws.created,
        ...(ws.createdAt ? { createdAt: ws.createdAt } : {}),
      };
    }
    case "audit_log":
      return runAuditLogTool(args, auth);
    case "search_tools":
      return runSearchTools(args, url, auth);
    case "describe_tool":
      return runDescribeTool(args, url, auth);
    default:
      throw new HttpError(404, `Unknown mcpfs tool "${toolName}"`);
  }
}

async function runAuditLogTool(
  args: Record<string, unknown>,
  auth: McpSelfAuthContext,
): Promise<{ calls: AuditCallEntry[] }> {
  const limit = parseOptionalBoundedInt(args.limit, "limit", 50, 1, 200);
  const rawServer = args.server;
  let server: string | undefined;
  if (rawServer !== undefined) {
    if (typeof rawServer !== "string" || !rawServer.trim()) {
      throw new HttpError(400, "Field 'server' must be a non-empty string");
    }
    server = parseValidName(rawServer.trim(), "server name");
  }
  if (auth.allowedServers !== undefined && server !== undefined && !auth.allowedServers.includes(server)) {
    throw new HttpError(403, `Device session is not allowed to view audit logs for server "${server}"`);
  }
  const query: AuditQueryOptions = {
    limit,
    ...(server !== undefined ? { server } : {}),
  };
  return auth.stub.listAuditCalls(query, auth.allowedServers);
}

async function runSearchTools(
  args: Record<string, unknown>,
  url: URL,
  auth: McpSelfAuthContext,
): Promise<unknown> {
  if (typeof args.query !== "string") {
    throw new HttpError(400, "Field 'query' must be a string");
  }
  const limit = parseOptionalBoundedInt(args.limit, "limit", 15, 1, 50);
  return unwrapResult(
    await auth.stub.queryToolCatalog(
      auth.userId,
      { mode: "search", query: args.query, limit },
      url.origin,
      auth.allowedServers,
    ),
  );
}

async function runDescribeTool(
  args: Record<string, unknown>,
  url: URL,
  auth: McpSelfAuthContext,
): Promise<unknown> {
  const server = parseValidName(requireStringArg(args, "server"), "server name");
  const tool = requireStringArg(args, "tool");
  return unwrapResult(
    await auth.stub.queryToolCatalog(
      auth.userId,
      { mode: "describe", server, tool },
      url.origin,
      auth.allowedServers,
    ),
  );
}

function assertUnscopedForSelfTool(auth: McpSelfAuthContext): void {
  if (isSessionScoped(auth)) {
    throw new HttpError(
      403,
      "Scoped device session is not permitted to perform administrative account mutations",
      undefined,
      "scoped_device_forbidden",
    );
  }
}

function requireStringArg(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, `Field '${field}' must be a non-empty string`);
  }
  return value.trim();
}

function parseOptionalBoundedInt(
  raw: unknown,
  field: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new HttpError(400, `Field '${field}' must be an integer between ${min} and ${max}`);
  }
  return raw;
}

function unwrapResult<T>(res: McpDoResult<T>): T {
  if (res.ok) return res.value;
  if (res.code !== undefined) {
    throw new McpRpcError(res.code, res.error);
  }
  throw new HttpError(res.status, res.error, res.details, res.errorCode, res.extra);
}

function formatToolExecutionError(err: unknown): McpToolCallResult {
  if (err instanceof HttpError) {
    return toJsonToolResult(
      {
        error: err.message,
        status: err.status,
        ...(err.errorCode !== undefined ? { code: err.errorCode } : {}),
        ...(err.extra ?? {}),
      },
      true,
    );
  }
  if (err instanceof McpRpcError) {
    return toJsonToolResult({ error: err.message, code: err.code }, true);
  }
  const message = err instanceof Error ? err.message : String(err);
  return toJsonToolResult({ error: message }, true);
}

function toJsonToolResult(payload: unknown, isError: boolean): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    ...(isRecord(payload) ? { structuredContent: payload } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function jsonRpcResult(id: string | number | null, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
  data?: unknown,
): Response {
  const error: Record<string, unknown> = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  return Response.json({ jsonrpc: "2.0", id, error }, { status });
}
