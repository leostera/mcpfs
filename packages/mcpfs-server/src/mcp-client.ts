import {
  isRecord,
  type McpContentBlock,
  type McpResource,
  type McpResourceContent,
  type McpResourceTemplate,
  type McpTool,
  type McpToolCallResult,
  type McpUpstreamEventDefinition,
} from "./types.js";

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

export type McpElicitationAction = "accept" | "decline" | "cancel";

export interface McpElicitationResponse {
  readonly action: McpElicitationAction;
  readonly content?: Record<string, unknown>;
}

export interface McpElicitationRequestEvent {
  readonly requestId: string | number;
  readonly sessionId: string | null;
  readonly mode: "form" | "url";
  readonly message: string;
  readonly requestedSchema?: Record<string, unknown>;
  readonly url?: string;
  readonly elicitationId?: string;
  readonly respond: (response: McpElicitationResponse) => Promise<void>;
}

export type McpUpstreamNotification =
  | { readonly method: "notifications/resources/updated"; readonly uri: string }
  | { readonly method: "notifications/tools/list_changed" };

export interface McpUpstreamSubscribeParams {
  readonly name: string;
  readonly arguments?: Record<string, unknown>;
  readonly delivery: {
    readonly mode: "webhook";
    readonly url: string;
    readonly secret: string;
  };
  readonly cursor?: string | null;
  readonly maxAgeMs?: number;
  readonly ttlMs?: number | null;
}

export interface McpUpstreamUnsubscribeParams {
  readonly name: string;
  readonly arguments?: Record<string, unknown>;
  readonly delivery: {
    readonly url: string;
  };
}

export interface McpUpstreamSubscribeResult {
  readonly id: string;
  readonly refreshBefore?: string | null;
  readonly cursor?: string | null;
  readonly truncated?: boolean;
}

export const SEP3415_EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

export interface McpHttpClientOptions {
  readonly timeoutMs?: number;
  readonly onElicitationRequest?: (event: McpElicitationRequestEvent) => void | Promise<void>;
  readonly onNotification?: (notification: McpUpstreamNotification) => void | Promise<void>;
}

export const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const ELICITATION_WAIT_EXTENSION_MS = 310_000;
const MAX_ELICITATION_TOTAL_MS = 360_000;
const MAX_PAGINATION_DEPTH = 50;
const MAX_SAME_ORIGIN_REDIRECTS = 5;
const CLOUDFLARE_ACCESS_HOST_SUFFIX = ".cloudflareaccess.com";
const CLOUDFLARE_ACCESS_LOGIN_PREFIX = "/cdn-cgi/access/login";
const CLOUDFLARE_ACCESS_PATH_MARKER = "/cdn-cgi/access/";

/**
 * Detect whether a redirect Location header points to a Cloudflare Access login gate
 * (e.g. https://<team>.cloudflareaccess.com/cdn-cgi/access/login/... or custom-domain /cdn-cgi/access/login).
 */
export function isCloudflareAccessRedirectUrl(location: string | null, currentUrl: string): boolean {
  if (!location || location.trim().length === 0) return false;
  let target: URL;
  try {
    target = new URL(location, currentUrl);
  } catch {
    return false;
  }
  const host = target.hostname.toLowerCase();
  const path = target.pathname.toLowerCase();
  return (
    host === "cloudflareaccess.com" ||
    host.endsWith(CLOUDFLARE_ACCESS_HOST_SUFFIX) ||
    path.startsWith(CLOUDFLARE_ACCESS_LOGIN_PREFIX)
  );
}

/**
 * Detect whether an upstream response carries an explicit Cloudflare Access header.
 */
export function hasCloudflareAccessHeader(response: Response): boolean {
  const wwwAuth = (response.headers.get("www-authenticate") ?? "").toLowerCase();
  return wwwAuth.includes("cloudflare-access");
}

/**
 * Detect whether an upstream 401/403 response body is a Cloudflare Access gate page.
 */
export function isCloudflareAccessBody(body: string): boolean {
  const lower = body.toLowerCase();
  return lower.includes("cloudflare access") || lower.includes(CLOUDFLARE_ACCESS_PATH_MARKER);
}

function formatForbiddenError(response: Response, body: string): string {
  const server = response.headers.get("server")?.trim();
  const lower = body.toLowerCase();
  if (server?.toLowerCase() === "cloudflare" && (
    lower.includes("attention required! | cloudflare") || lower.includes("sorry, you have been blocked")
  )) {
    return "Upstream Cloudflare firewall blocked this cloud request (HTTP 403). Try signing in with OAuth or adding the provider's API key. If it persists, contact the provider.";
  }
  const serverNote = server ? ` (server: ${server.slice(0, 60)})` : "";
  const plain = body
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) {
    return `Upstream MCP server returned HTTP 403 Forbidden${serverNote}`;
  }
  const snippet = plain.length > 140 ? `${plain.slice(0, 139)}…` : plain;
  return `Upstream MCP server returned HTTP 403 Forbidden${serverNote}: ${snippet}`;
}

/**
 * Validate an upstream redirect target against the server's allowed origin.
 * Credentials (Authorization / decrypted headers) are NEVER forwarded to another origin.
 */
export function resolveSameOriginRedirect(
  currentUrl: string,
  location: string | null,
  allowedOrigin: string,
): string {
  if (!location || location.trim().length === 0) {
    throw new McpRpcError(-32000, "Upstream MCP redirect missing Location header");
  }
  let nextUrl: URL;
  try {
    nextUrl = new URL(location, currentUrl);
  } catch {
    throw new McpRpcError(-32000, "Upstream MCP redirect has malformed Location URL");
  }
  if (nextUrl.origin !== allowedOrigin) {
    throw new McpRpcError(
      -32000,
      `Refused cross-origin redirect from ${allowedOrigin} to ${nextUrl.origin}; credentials are never forwarded across origins`,
    );
  }
  if (nextUrl.username !== "" || nextUrl.password !== "") {
    throw new McpRpcError(
      -32000,
      "Refused upstream MCP redirect containing embedded URL credentials",
    );
  }
  return nextUrl.toString();
}

/**
 * Streamable HTTP MCP client supporting JSON and SSE responses,
 * deduplicated session initialization, no-credential-redirect same-origin enforcement,
 * hard request timeouts, and cycle-safe pagination.
 */
export class McpHttpClient {
  private sessionId: string | null = null;
  private nextId = 1;
  private initialized = false;
  private serverHasResources = false;
  private serverHasEvents = false;
  private initPromise: Promise<void> | null = null;
  private readonly timeoutMs: number;
  private readonly allowedOrigin: string;
  private readonly onElicitationRequest?: (event: McpElicitationRequestEvent) => void | Promise<void>;
  private readonly onNotification?: (notification: McpUpstreamNotification) => void | Promise<void>;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string> = {},
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
    options: McpHttpClientOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.allowedOrigin = new URL(url).origin;
    if (options.onElicitationRequest) {
      this.onElicitationRequest = options.onElicitationRequest;
    }
    if (options.onNotification) {
      this.onNotification = options.onNotification;
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    const pending = (async () => {
      const capabilities = this.onElicitationRequest
        ? { elicitation: { form: {}, url: {} } }
        : {};
      const initResult = await this.rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities,
        clientInfo: { name: "mcpfs-artifacts", version: "0.1.0" },
      });
      if (isRecord(initResult) && isRecord(initResult.capabilities)) {
        const resCap = initResult.capabilities.resources;
        this.serverHasResources = resCap !== undefined && resCap !== null && resCap !== false;
        const extensions = initResult.capabilities.extensions;
        const eventsExt = isRecord(extensions) ? extensions[SEP3415_EVENTS_EXTENSION_ID] : undefined;
        this.serverHasEvents = eventsExt !== undefined && eventsExt !== null && eventsExt !== false;
      }
      await this.notify("notifications/initialized", {}).catch(() => {});
      this.initialized = true;
    })();

    this.initPromise = pending;
    try {
      await pending;
    } catch (err) {
      this.initPromise = null;
      throw err;
    }
  }

  hasResourcesCapability(): boolean {
    return this.serverHasResources;
  }

  hasEventsCapability(): boolean {
    return this.serverHasEvents;
  }

  async listEvents(): Promise<McpUpstreamEventDefinition[]> {
    await this.initialize();
    try {
      return await this.collectPages<McpUpstreamEventDefinition>(
        "events/list",
        "events",
        parseUpstreamEventDefinition,
      );
    } catch (err) {
      if (isMethodNotFound(err)) return [];
      throw err;
    }
  }

  async subscribeEvent(params: McpUpstreamSubscribeParams): Promise<McpUpstreamSubscribeResult> {
    await this.initialize();
    const res = await this.rpc("events/subscribe", {
      name: params.name,
      ...(params.arguments !== undefined ? { arguments: params.arguments } : {}),
      delivery: params.delivery,
      ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
      ...(params.maxAgeMs !== undefined ? { maxAgeMs: params.maxAgeMs } : {}),
      ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
    });
    const rawId =
      isRecord(res) && typeof res.id === "string" && res.id.trim() !== ""
        ? res.id.trim()
        : isRecord(res) && typeof res.subscriptionId === "string" && res.subscriptionId.trim() !== ""
          ? res.subscriptionId.trim()
          : "";
    if (!isRecord(res) || !rawId) {
      throw new McpRpcError(-32000, "Upstream events/subscribe response missing id");
    }
    const refreshBeforeRaw =
      typeof res.refreshBefore === "string" || res.refreshBefore === null
        ? res.refreshBefore
        : typeof res.expiresAt === "string" || res.expiresAt === null
          ? res.expiresAt
          : undefined;
    return {
      id: rawId,
      ...(refreshBeforeRaw !== undefined ? { refreshBefore: refreshBeforeRaw } : {}),
      ...(typeof res.cursor === "string" || res.cursor === null ? { cursor: res.cursor } : {}),
      ...(typeof res.truncated === "boolean" ? { truncated: res.truncated } : {}),
    };
  }

  async unsubscribeEvent(params: McpUpstreamUnsubscribeParams): Promise<void> {
    await this.initialize();
    await this.rpc("events/unsubscribe", {
      name: params.name,
      ...(params.arguments !== undefined ? { arguments: params.arguments } : {}),
      delivery: params.delivery,
    });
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
    seenCursors = new Set<string>(),
  ): Promise<T[]> {
    if (depth >= MAX_PAGINATION_DEPTH) return acc;
    if (cursor !== undefined) {
      if (seenCursors.has(cursor)) return acc;
      seenCursors.add(cursor);
    }

    const res = await this.rpc(method, cursor ? { cursor } : {});
    if (!isRecord(res)) return acc;
    const items = res[field];
    if (Array.isArray(items)) {
      for (const item of items) {
        const parsed = parser(item);
        if (parsed) acc.push(parsed);
      }
    }
    const nextCursor =
      typeof res.nextCursor === "string" && res.nextCursor.length > 0 ? res.nextCursor : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) return acc;
    return this.collectPages(method, field, parser, nextCursor, depth + 1, acc, seenCursors);
  }

  private async fetchSameOrigin(
    body: string,
    signal?: AbortSignal,
    timeoutOverrideMs?: number,
  ): Promise<Response> {
    const timeoutMs = timeoutOverrideMs ?? this.timeoutMs;
    return this.fetchSameOriginStep(this.url, body, Date.now() + timeoutMs, 0, signal, timeoutMs);
  }

  private async fetchSameOriginStep(
    currentUrl: string,
    body: string,
    deadlineMs: number,
    redirects: number,
    externalSignal?: AbortSignal,
    effectiveTimeoutMs = this.timeoutMs,
  ): Promise<Response> {
    const remainingMs = Math.max(1, deadlineMs - Date.now());
    let response: Response;
    try {
      response = await this.fetchImpl(currentUrl, {
        method: "POST",
        headers: this.buildHeaders(),
        body,
        redirect: "manual",
        signal: externalSignal ?? AbortSignal.timeout(remainingMs),
      });
    } catch (err) {
      if (isTimeoutError(err)) {
        throw new McpTimeoutError(effectiveTimeoutMs);
      }
      throw err;
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("Location");
      await response.body?.cancel().catch(() => {});
      if (isCloudflareAccessRedirectUrl(location, currentUrl)) {
        throw new McpCloudflareAccessError(this.url, 401);
      }
      if (redirects >= MAX_SAME_ORIGIN_REDIRECTS) {
        throw new McpRpcError(-32000, "Upstream MCP server exceeded maximum redirects");
      }
      const nextUrl = resolveSameOriginRedirect(currentUrl, location, this.allowedOrigin);
      return this.fetchSameOriginStep(
        nextUrl,
        body,
        deadlineMs,
        redirects + 1,
        externalSignal,
        effectiveTimeoutMs,
      );
    }

    if (response.status === 401) {
      const wwwAuthenticate = response.headers.get("WWW-Authenticate");
      if (hasCloudflareAccessHeader(response)) {
        await response.body?.cancel().catch(() => {});
        throw new McpCloudflareAccessError(this.url, 401);
      }
      if (isHtmlResponse(response)) {
        const htmlBody = await response.text().catch(() => "");
        if (isCloudflareAccessBody(htmlBody)) {
          throw new McpCloudflareAccessError(this.url, 401);
        }
      } else {
        await response.body?.cancel().catch(() => {});
      }
      throw new McpAuthRequiredError(wwwAuthenticate);
    }

    if (response.status === 403) {
      const wwwAuthenticate = response.headers.get("WWW-Authenticate");
      if (hasCloudflareAccessHeader(response)) {
        await response.body?.cancel().catch(() => {});
        throw new McpCloudflareAccessError(this.url, 403);
      }
      if (isInsufficientScopeChallenge(wwwAuthenticate)) {
        await response.body?.cancel().catch(() => {});
        throw new McpAuthRequiredError(wwwAuthenticate, "insufficient_scope");
      }
      if (isHtmlResponse(response)) {
        const htmlBody = await response.text().catch(() => "");
        if (isCloudflareAccessBody(htmlBody)) {
          throw new McpCloudflareAccessError(this.url, 403);
        }
        throw new McpRpcError(
          -32000,
          formatForbiddenError(response, htmlBody),
          undefined,
          403,
          wwwAuthenticate,
          isInsufficientScopeText(htmlBody),
        );
      }
    }

    return response;
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    const response = await this.fetchSameOrigin(
      JSON.stringify({ jsonrpc: "2.0", method, params }),
    );
    await response.body?.cancel().catch(() => {});
  }

  private async sendJsonRpcResponse(
    requestId: string | number,
    result: McpElicitationResponse,
  ): Promise<void> {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: requestId,
      result: {
        action: result.action,
        ...(result.content !== undefined ? { content: result.content } : {}),
      },
    });
    const response = await this.fetchSameOrigin(payload, undefined, DEFAULT_RPC_TIMEOUT_MS);
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new McpRpcError(
        -32000,
        `Upstream MCP server rejected elicitation response (HTTP ${response.status}): ${body.slice(0, 200)}`,
      );
    }
    await response.body?.cancel().catch(() => {});
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const startedAt = Date.now();
    const controller = new AbortController();
    let activeTimeoutMs = this.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      controller.abort(new McpTimeoutError(activeTimeoutMs));
    }, activeTimeoutMs);
    const extendDeadline = (minRemainingMs: number): void => {
      const elapsed = Date.now() - startedAt;
      const maxRemaining = Math.max(1_000, MAX_ELICITATION_TOTAL_MS - elapsed);
      const nextRemaining = Math.min(maxRemaining, Math.max(minRemainingMs, 1_000));
      activeTimeoutMs = Math.min(MAX_ELICITATION_TOTAL_MS, elapsed + nextRemaining);
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        controller.abort(new McpTimeoutError(activeTimeoutMs));
      }, nextRemaining);
    };

    try {
      const response = await this.fetchSameOrigin(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        controller.signal,
        activeTimeoutMs,
      );

      const sid = response.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        if (
          response.status === 403 &&
          (hasCloudflareAccessHeader(response) ||
            (isHtmlResponse(response) && isCloudflareAccessBody(body)))
        ) {
          throw new McpCloudflareAccessError(this.url, 403);
        }
        if (response.status === 403) {
          throw new McpRpcError(
            -32000,
            formatForbiddenError(response, body),
            undefined,
            403,
            response.headers.get("WWW-Authenticate"),
            isInsufficientScopeText(body),
          );
        }
        throw new McpRpcError(
          -32000,
          `MCP HTTP ${response.status} on ${method}: ${body.slice(0, 300)}`,
        );
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      let msg: JsonRpcResponse;
      if (
        contentType.includes("text/event-stream") &&
        response.body &&
        (this.onElicitationRequest || this.onNotification)
      ) {
        msg = await readSseRpcResponseStream({
          body: response.body,
          expectedId: id,
          sessionId: this.sessionId,
          ...(this.onElicitationRequest
            ? {
                onElicitation: async (ev) => {
                  extendDeadline(ELICITATION_WAIT_EXTENSION_MS);
                  await this.onElicitationRequest?.(ev);
                },
              }
            : {}),
          ...(this.onNotification ? { onNotification: this.onNotification } : {}),
          sendElicitationResponse: (reqId, res) => this.sendJsonRpcResponse(reqId, res),
        });
      } else if (contentType.includes("text/event-stream")) {
        msg = await parseSseRpcResponse(await response.text(), id, this.onNotification);
      } else {
        msg = parseHttpJsonRpcResponse(await response.text(), id);
      }

      if (msg.error) {
        throw new McpRpcError(msg.error.code, msg.error.message, msg.error.data);
      }
      return msg.result;
    } catch (err) {
      if (isTimeoutError(err)) {
        throw new McpTimeoutError(activeTimeoutMs);
      }
      throw err;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private buildHeaders(): Headers {
    const headers = new Headers();
    for (const [k, v] of Object.entries(this.headers)) {
      headers.set(k, v);
    }
    headers.set("Content-Type", "application/json");
    headers.set("Accept", "application/json, text/event-stream");
    if (this.sessionId) {
      headers.set("Mcp-Session-Id", this.sessionId);
    }
    return headers;
  }
}

export type McpAuthRequiredReason = "unauthorized" | "insufficient_scope" | "oauth_required";

export class McpAuthRequiredError extends Error {
  public readonly status = 401;

  constructor(
    public readonly wwwAuthenticate: string | null,
    public readonly reason: McpAuthRequiredReason = "unauthorized",
  ) {
    super(
      reason === "insufficient_scope"
        ? "Upstream MCP server requires additional OAuth scopes (HTTP 403 insufficient_scope)"
        : reason === "oauth_required"
          ? "OAuth sign-in required to use tools on this server"
          : "Upstream MCP server requires authentication (HTTP 401)",
    );
    this.name = "McpAuthRequiredError";
  }
}

export class McpCloudflareAccessError extends Error {
  public readonly errorCode = "cloudflare_access_required" as const;

  constructor(
    public readonly url: string,
    public readonly status: 401 | 403 = 401,
  ) {
    super("This MCP server is protected by Cloudflare Access");
    this.name = "McpCloudflareAccessError";
  }
}

export class McpTimeoutError extends Error {
  public readonly status = 504;

  constructor(public readonly timeoutMs: number) {
    super(`Upstream MCP request timed out after ${timeoutMs}ms`);
    this.name = "McpTimeoutError";
  }
}

export class McpRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
    public readonly httpStatus?: number,
    public readonly wwwAuthenticate?: string | null,
    public readonly insufficientScope = false,
  ) {
    super(message);
    this.name = "McpRpcError";
  }
}

export function isInsufficientScopeText(text: string): boolean {
  return /\bACCESS_TOKEN_SCOPE_INSUFFICIENT\b|insufficient[_\s]+(?:authentication[_\s]+)?scope/i.test(
    text,
  );
}

function isInsufficientScopeChallenge(wwwAuthenticate: string | null): boolean {
  if (!wwwAuthenticate) return false;
  return /\berror\s*=\s*"?insufficient_scope"?/i.test(wwwAuthenticate);
}

function isHtmlResponse(response: Response): boolean {
  const ct = (response.headers.get("content-type") ?? "").toLowerCase();
  return ct.includes("text/html") || ct.includes("application/xhtml+xml");
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || err.name === "AbortError";
}

function isMethodNotFound(err: unknown): boolean {
  return err instanceof McpRpcError && (err.code === -32601 || /method not found/i.test(err.message));
}

function parseHttpJsonRpcResponse(rawText: string, expectedId: number): JsonRpcResponse {
  if (!rawText.trim()) {
    throw new McpRpcError(-32700, "Empty JSON-RPC response body");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new McpRpcError(-32700, `Invalid JSON-RPC response: ${msg}`);
  }
  const matched = matchJsonRpcPayload(parsed, expectedId);
  if (!matched) {
    throw new McpRpcError(-32700, `No matching JSON-RPC response for id ${expectedId}`);
  }
  return matched;
}

function matchJsonRpcPayload(raw: unknown, expectedId: number): JsonRpcResponse | null {
  if (Array.isArray(raw)) {
    let errorFallback: JsonRpcResponse | null = null;
    for (const item of raw) {
      const msg = tryParseJsonRpcResponse(item);
      if (!msg) continue;
      if (matchesRpcId(msg.id, expectedId)) return msg;
      if (msg.error && (msg.id === null || msg.id === undefined)) {
        errorFallback = msg;
      }
    }
    return errorFallback;
  }

  const msg = tryParseJsonRpcResponse(raw);
  if (!msg) {
    throw new McpRpcError(-32700, "Invalid JSON-RPC payload");
  }
  if (matchesRpcId(msg.id, expectedId)) return msg;
  if (msg.error && (msg.id === null || msg.id === undefined)) return msg;
  return null;
}

function matchesRpcId(id: JsonRpcResponse["id"], expectedId: number): boolean {
  return id === expectedId || id === String(expectedId);
}

function tryParseJsonRpcResponse(raw: unknown): JsonRpcResponse | null {
  if (!isRecord(raw)) return null;
  let error: JsonRpcError | undefined;
  if (isRecord(raw.error)) {
    error = {
      code: typeof raw.error.code === "number" ? raw.error.code : -32000,
      message: typeof raw.error.message === "string" ? raw.error.message : "Unknown RPC error",
      ...("data" in raw.error ? { data: raw.error.data } : {}),
    };
  }
  const id =
    typeof raw.id === "string" || typeof raw.id === "number" || raw.id === null ? raw.id : undefined;
  if (!("result" in raw) && !error) return null;
  return {
    jsonrpc: typeof raw.jsonrpc === "string" ? raw.jsonrpc : undefined,
    id,
    ...("result" in raw ? { result: raw.result } : {}),
    ...(error ? { error } : {}),
  };
}

function extractSseEventData(block: string): string | null {
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    // Per WHATWG SSE spec, strip at most one leading U+0020 space after "data:".
    dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
  }
  if (dataLines.length === 0) return null;
  const payload = dataLines.join("\n").trim();
  return payload.length > 0 ? payload : null;
}

function parseElicitationServerRequest(
  decoded: unknown,
  sessionId: string | null,
  sendElicitationResponse: (
    requestId: string | number,
    response: McpElicitationResponse,
  ) => Promise<void>,
): McpElicitationRequestEvent | null {
  if (!isRecord(decoded)) return null;
  if (decoded.method !== "elicitation/create") return null;
  const requestId = decoded.id;
  if (typeof requestId !== "string" && typeof requestId !== "number") return null;
  const params = isRecord(decoded.params) ? decoded.params : {};
  const mode = params.mode === "url" ? "url" : "form";
  const message = typeof params.message === "string" ? params.message : "Approval required";
  const requestedSchema = isRecord(params.requestedSchema) ? params.requestedSchema : undefined;
  const url = typeof params.url === "string" ? params.url : undefined;
  const elicitationId =
    typeof params.elicitationId === "string" ? params.elicitationId : undefined;
  return {
    requestId,
    sessionId,
    mode,
    message,
    ...(requestedSchema ? { requestedSchema } : {}),
    ...(url ? { url } : {}),
    ...(elicitationId ? { elicitationId } : {}),
    respond: (response) => sendElicitationResponse(requestId, response),
  };
}

function parseUpstreamNotification(decoded: unknown): McpUpstreamNotification | null {
  if (!isRecord(decoded)) return null;
  if (typeof decoded.method !== "string" || decoded.id !== undefined) return null;

  if (decoded.method === "notifications/resources/updated") {
    if (!isRecord(decoded.params)) return null;
    if (typeof decoded.params.uri !== "string" || decoded.params.uri.trim().length === 0) {
      return null;
    }
    return { method: "notifications/resources/updated", uri: decoded.params.uri };
  }

  if (decoded.method === "notifications/tools/list_changed") {
    return { method: "notifications/tools/list_changed" };
  }

  return null;
}

async function deliverNotification(
  onNotification: ((notification: McpUpstreamNotification) => void | Promise<void>) | undefined,
  notification: McpUpstreamNotification,
): Promise<void> {
  if (!onNotification) return;
  try {
    await onNotification(notification);
  } catch {
    // Best-effort: notification handler errors never break the primary RPC call.
  }
}

async function readSseRpcResponseStream(params: {
  readonly body: ReadableStream<Uint8Array>;
  readonly expectedId: number;
  readonly sessionId: string | null;
  readonly onElicitation?: (event: McpElicitationRequestEvent) => Promise<void>;
  readonly onNotification?: (notification: McpUpstreamNotification) => void | Promise<void>;
  readonly sendElicitationResponse: (
    requestId: string | number,
    response: McpElicitationResponse,
  ) => Promise<void>;
}): Promise<JsonRpcResponse> {
  const reader = params.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let errorFallback: JsonRpcResponse | null = null;

  const processBlock = async (block: string): Promise<JsonRpcResponse | null> => {
    const payload = extractSseEventData(block);
    if (!payload) return null;
    let decoded: unknown;
    try {
      decoded = JSON.parse(payload);
    } catch {
      return null;
    }
    const items = Array.isArray(decoded) ? decoded : [decoded];
    const elicitationPromises: Promise<void>[] = [];
    const notificationPromises: Promise<void>[] = [];
    let matchedMsg: JsonRpcResponse | null = null;
    for (const item of items) {
      if (params.onElicitation) {
        const elicitReq = parseElicitationServerRequest(
          item,
          params.sessionId,
          params.sendElicitationResponse,
        );
        if (elicitReq) {
          elicitationPromises.push(params.onElicitation(elicitReq));
          continue;
        }
      }
      const notification = parseUpstreamNotification(item);
      if (notification) {
        notificationPromises.push(deliverNotification(params.onNotification, notification));
        continue;
      }
      const msg = tryParseJsonRpcResponse(item);
      if (!msg) continue;
      if (!matchedMsg && matchesRpcId(msg.id, params.expectedId)) {
        matchedMsg = msg;
        continue;
      }
      if (msg.error && (msg.id === null || msg.id === undefined)) {
        errorFallback = msg;
      }
    }
    if (notificationPromises.length > 0) {
      await Promise.all(notificationPromises);
    }
    if (elicitationPromises.length > 0) {
      await Promise.all(elicitationPromises);
    }
    return matchedMsg;
  };

  const drainBufferedBlocks = async (): Promise<JsonRpcResponse | null> => {
    const sepMatch = /\r?\n\r?\n/.exec(buffer);
    if (!sepMatch) return null;
    const block = buffer.slice(0, sepMatch.index);
    buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
    const matched = await processBlock(block);
    if (matched) return matched;
    return drainBufferedBlocks();
  };

  const readUntilResponse = async (): Promise<JsonRpcResponse | null> => {
    const { done, value } = await reader.read();
    if (done) {
      buffer += decoder.decode();
      return buffer.trim().length > 0 ? processBlock(buffer) : null;
    }
    buffer += decoder.decode(value, { stream: true });
    const matched = await drainBufferedBlocks();
    if (matched) {
      await reader.cancel().catch(() => {});
      return matched;
    }
    return readUntilResponse();
  };

  try {
    const matched = await readUntilResponse();
    if (matched) return matched;
  } finally {
    reader.releaseLock();
  }

  if (errorFallback) return errorFallback;
  throw new McpRpcError(-32700, `No matching JSON-RPC response in SSE stream for id ${params.expectedId}`);
}

async function parseSseRpcResponse(
  raw: string,
  expectedId: number,
  onNotification?: (notification: McpUpstreamNotification) => void | Promise<void>,
): Promise<JsonRpcResponse> {
  const events = raw.split(/\r?\n\r?\n/);
  let errorFallback: JsonRpcResponse | null = null;
  let matchedResponse: JsonRpcResponse | null = null;
  const notificationPromises: Promise<void>[] = [];

  for (const event of events) {
    const payload = extractSseEventData(event);
    if (!payload) continue;
    let decoded: unknown;
    try {
      decoded = JSON.parse(payload);
    } catch {
      continue;
    }
    const items = Array.isArray(decoded) ? decoded : [decoded];
    for (const item of items) {
      const notification = parseUpstreamNotification(item);
      if (notification) {
        notificationPromises.push(deliverNotification(onNotification, notification));
        continue;
      }
      const msg = tryParseJsonRpcResponse(item);
      if (!msg) continue;
      if (!matchedResponse && matchesRpcId(msg.id, expectedId)) {
        matchedResponse = msg;
        continue;
      }
      if (msg.error && (msg.id === null || msg.id === undefined)) {
        errorFallback = msg;
      }
    }
  }

  if (notificationPromises.length > 0) {
    await Promise.all(notificationPromises);
  }

  if (matchedResponse) return matchedResponse;
  if (errorFallback) return errorFallback;
  throw new McpRpcError(-32700, `No matching JSON-RPC response for id ${expectedId} in SSE stream`);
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

function parseUpstreamEventDefinition(raw: unknown): McpUpstreamEventDefinition | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || raw.name.trim() === "") return null;
  const delivery = Array.isArray(raw.delivery)
    ? raw.delivery.filter((item): item is string => typeof item === "string")
    : undefined;
  const schema = isRecord(raw.inputSchema)
    ? raw.inputSchema
    : isRecord(raw.argumentsSchema)
      ? raw.argumentsSchema
      : undefined;
  return {
    name: raw.name.trim(),
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
    ...(schema !== undefined ? { inputSchema: schema } : {}),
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
