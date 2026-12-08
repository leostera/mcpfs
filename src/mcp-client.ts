import {
  isRecord,
  type McpContentBlock,
  type McpResource,
  type McpResourceContent,
  type McpResourceTemplate,
  type McpTool,
  type McpToolCallResult,
} from "./types";

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * Minimal Streamable HTTP MCP client supporting JSON and SSE responses,
 * session IDs, and paginated list discovery.
 */
export class McpHttpClient {
  private sessionId: string | null = null;
  private nextId = 1;
  private initialized = false;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string> = {},
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {}

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "mcpfs-artifacts", version: "0.1.0" },
    });
    await this.notify("notifications/initialized", {}).catch(() => {});
    this.initialized = true;
  }

  async listTools(): Promise<McpTool[]> {
    await this.initialize();
    return this.collectPages<McpTool>("tools/list", "tools", parseTool);
  }

  async listResources(): Promise<McpResource[]> {
    await this.initialize();
    try {
      return await this.collectPages<McpResource>("resources/list", "resources", parseResource);
    } catch (err) {
      if (isMethodNotFound(err)) return [];
      throw err;
    }
  }

  async listResourceTemplates(): Promise<McpResourceTemplate[]> {
    await this.initialize();
    try {
      return await this.collectPages<McpResourceTemplate>(
        "resources/templates/list",
        "resourceTemplates",
        parseResourceTemplate,
      );
    } catch (err) {
      if (isMethodNotFound(err)) return [];
      throw err;
    }
  }

  async readResource(uri: string): Promise<McpResourceContent[]> {
    await this.initialize();
    const res = await this.rpc("resources/read", { uri });
    if (!isRecord(res) || !Array.isArray(res.contents)) return [];
    const out: McpResourceContent[] = [];
    for (const item of res.contents) {
      const parsed = parseResourceContent(item);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    await this.initialize();
    const res = await this.rpc("tools/call", { name, arguments: args });
    if (!isRecord(res)) return { content: [] };
    const content: McpContentBlock[] = Array.isArray(res.content)
      ? res.content.filter(isContentBlock)
      : [];
    return {
      content,
      ...("structuredContent" in res ? { structuredContent: res.structuredContent } : {}),
      ...(res.isError === true ? { isError: true } : {}),
    };
  }

  private async collectPages<T>(
    method: string,
    field: string,
    parser: (item: unknown) => T | null,
    cursor?: string,
    depth = 0,
    acc: T[] = [],
  ): Promise<T[]> {
    if (depth >= 50) return acc;
    const res = await this.rpc(method, cursor ? { cursor } : {});
    if (!isRecord(res)) return acc;
    const items = res[field];
    if (Array.isArray(items)) {
      for (const item of items) {
        const parsed = parser(item);
        if (parsed) acc.push(parsed);
      }
    }
    const nextCursor = typeof res.nextCursor === "string" && res.nextCursor.length > 0 ? res.nextCursor : undefined;
    if (!nextCursor) return acc;
    return this.collectPages(method, field, parser, nextCursor, depth + 1, acc);
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    await this.fetchImpl(this.url, {
      method: "POST",
      headers: this.buildHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
    });
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const response = await this.fetchImpl(this.url, {
      method: "POST",
      headers: this.buildHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });

    const sid = response.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new McpRpcError(
        -32000,
        `MCP HTTP ${response.status} on ${method}: ${body.slice(0, 300)}`,
      );
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const msg = contentType.includes("text/event-stream")
      ? parseSseRpcResponse(await response.text(), id)
      : parseJsonRpcResponse(await response.json());

    if (msg.error) {
      throw new McpRpcError(msg.error.code, msg.error.message, msg.error.data);
    }
    return msg.result;
  }

  private buildHeaders(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.headers,
      ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
    };
  }
}

export class McpRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = "McpRpcError";
  }
}

function isMethodNotFound(err: unknown): boolean {
  return err instanceof McpRpcError && (err.code === -32601 || /method not found/i.test(err.message));
}

function parseJsonRpcResponse(raw: unknown): JsonRpcResponse {
  if (!isRecord(raw)) {
    throw new McpRpcError(-32700, "Invalid JSON-RPC payload");
  }
  let error: JsonRpcError | undefined;
  if (isRecord(raw.error)) {
    error = {
      code: typeof raw.error.code === "number" ? raw.error.code : -32000,
      message: typeof raw.error.message === "string" ? raw.error.message : "Unknown RPC error",
      ...("data" in raw.error ? { data: raw.error.data } : {}),
    };
  }
  const id = typeof raw.id === "string" || typeof raw.id === "number" || raw.id === null ? raw.id : undefined;
  return {
    jsonrpc: typeof raw.jsonrpc === "string" ? raw.jsonrpc : undefined,
    id,
    ...("result" in raw ? { result: raw.result } : {}),
    ...(error ? { error } : {}),
  };
}

function parseSseRpcResponse(raw: string, expectedId: number): JsonRpcResponse {
  const events = raw.split(/\r?\n\r?\n/);
  let fallback: JsonRpcResponse | null = null;
  for (const event of events) {
    const dataLines = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload) continue;
    try {
      const parsed = parseJsonRpcResponse(JSON.parse(payload));
      if (parsed.id === expectedId) return parsed;
      if ("result" in parsed || "error" in parsed) fallback = parsed;
    } catch {
      // Ignore non-JSON SSE keepalives
    }
  }
  if (fallback) return fallback;
  throw new McpRpcError(-32700, "No JSON-RPC response found in SSE stream");
}

function parseTool(raw: unknown): McpTool | null {
  if (!isRecord(raw) || typeof raw.name !== "string") return null;
  return {
    name: raw.name,
    description: typeof raw.description === "string" ? raw.description : undefined,
    inputSchema: isRecord(raw.inputSchema) ? raw.inputSchema : { type: "object", properties: {} },
    ...(isRecord(raw.outputSchema) ? { outputSchema: raw.outputSchema } : {}),
  };
}

function parseResource(raw: unknown): McpResource | null {
  if (!isRecord(raw) || typeof raw.uri !== "string") return null;
  return {
    uri: raw.uri,
    name: typeof raw.name === "string" ? raw.name : raw.uri,
    description: typeof raw.description === "string" ? raw.description : undefined,
    mimeType: typeof raw.mimeType === "string" ? raw.mimeType : undefined,
    size: typeof raw.size === "number" ? raw.size : undefined,
  };
}

function parseResourceTemplate(raw: unknown): McpResourceTemplate | null {
  if (!isRecord(raw) || typeof raw.uriTemplate !== "string") return null;
  return {
    uriTemplate: raw.uriTemplate,
    name: typeof raw.name === "string" ? raw.name : raw.uriTemplate,
    description: typeof raw.description === "string" ? raw.description : undefined,
    mimeType: typeof raw.mimeType === "string" ? raw.mimeType : undefined,
  };
}

function parseResourceContent(raw: unknown): McpResourceContent | null {
  if (!isRecord(raw) || typeof raw.uri !== "string") return null;
  return {
    uri: raw.uri,
    mimeType: typeof raw.mimeType === "string" ? raw.mimeType : undefined,
    text: typeof raw.text === "string" ? raw.text : undefined,
    blob: typeof raw.blob === "string" ? raw.blob : undefined,
  };
}

function isContentBlock(raw: unknown): raw is McpContentBlock {
  return isRecord(raw) && typeof raw.type === "string";
}
