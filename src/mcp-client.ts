import type {
  McpResource,
  McpResourceContent,
  McpResourceTemplate,
  McpTool,
  McpToolCallResult,
} from "./types";

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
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
    // Best-effort initialized notification (some servers return 202/204/405).
    await this.notify("notifications/initialized", {}).catch(() => {});
    this.initialized = true;
  }

  async listTools(): Promise<McpTool[]> {
    await this.initialize();
    const out: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = (await this.rpc("tools/list", cursor ? { cursor } : {})) as {
        tools?: McpTool[];
        nextCursor?: string;
      };
      if (Array.isArray(res?.tools)) {
        for (const t of res.tools) {
          out.push({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema ?? { type: "object", properties: {} },
            ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
          });
        }
      }
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return out;
  }

  async listResources(): Promise<McpResource[]> {
    await this.initialize();
    const out: McpResource[] = [];
    let cursor: string | undefined;
    try {
      for (let page = 0; page < 50; page++) {
        const res = (await this.rpc("resources/list", cursor ? { cursor } : {})) as {
          resources?: McpResource[];
          nextCursor?: string;
        };
        if (Array.isArray(res?.resources)) {
          out.push(...res.resources);
        }
        if (!res?.nextCursor) break;
        cursor = res.nextCursor;
      }
    } catch (err) {
      if (isMethodNotFound(err)) return [];
      throw err;
    }
    return out;
  }

  async listResourceTemplates(): Promise<McpResourceTemplate[]> {
    await this.initialize();
    const out: McpResourceTemplate[] = [];
    let cursor: string | undefined;
    try {
      for (let page = 0; page < 50; page++) {
        const res = (await this.rpc("resources/templates/list", cursor ? { cursor } : {})) as {
          resourceTemplates?: McpResourceTemplate[];
          nextCursor?: string;
        };
        if (Array.isArray(res?.resourceTemplates)) {
          out.push(...res.resourceTemplates);
        }
        if (!res?.nextCursor) break;
        cursor = res.nextCursor;
      }
    } catch (err) {
      if (isMethodNotFound(err)) return [];
      throw err;
    }
    return out;
  }

  async readResource(uri: string): Promise<McpResourceContent[]> {
    await this.initialize();
    const res = (await this.rpc("resources/read", { uri })) as {
      contents?: McpResourceContent[];
    };
    return Array.isArray(res?.contents) ? res.contents : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    await this.initialize();
    const res = (await this.rpc("tools/call", { name, arguments: args })) as McpToolCallResult;
    return {
      content: Array.isArray(res?.content) ? res.content : [],
      ...(res && "structuredContent" in res ? { structuredContent: res.structuredContent } : {}),
      ...(res?.isError ? { isError: true } : {}),
    };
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
      : ((await response.json()) as JsonRpcResponse);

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
      const parsed = JSON.parse(payload) as JsonRpcResponse;
      if (parsed.id === expectedId) return parsed;
      if ("result" in parsed || "error" in parsed) fallback = parsed;
    } catch {
      // Ignore non-JSON SSE comments/keepalives
    }
  }
  if (fallback) return fallback;
  throw new McpRpcError(-32700, "No JSON-RPC response found in SSE stream");
}
