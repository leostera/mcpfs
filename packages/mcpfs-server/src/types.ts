export interface ServerUpsertInput {
  readonly name: string;
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly sync: boolean;
  readonly returnTo?: string;
}

export type ServerConnectionStatus = "ready" | "needs_sign_in" | "needs_client" | "error";

export interface PublicServerInfo {
  readonly name: string;
  readonly url: string;
  readonly hasHeaders: boolean;
  readonly updatedAt: string;
  readonly status?: ServerConnectionStatus;
  readonly oauthGeneration?: number;
  readonly hasOAuth?: boolean;
  readonly toolsCount?: number;
  readonly lastError?: string | null;
  readonly signInUrl?: string | null;
}

export type SessionKind = "device" | "web";

export interface PublicSessionInfo {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly kind: SessionKind;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly allowedServers?: readonly string[];
}

export interface WebHandoffResult {
  readonly webLoginUrl: string;
  readonly expiresAt: string;
}

export interface OAuthClientInput {
  readonly clientId: string;
  readonly clientSecret?: string;
}

export type PendingOAuthFlowStatus = "pending" | "ready" | "failed";

export interface OAuthFlowStatusResponse {
  readonly status: PendingOAuthFlowStatus;
  readonly server: string;
  readonly toolsCount?: number;
  readonly error?: string;
}

export type ServerUpsertResult =
  | { readonly server: PublicServerInfo; readonly sync?: SyncRecord }
  | {
      readonly status: "pending_auth" | "needs_client";
      readonly server: string;
      readonly signInUrl: string | null;
      readonly flowId: string;
    };

export type SetOAuthClientResult =
  | { readonly server: PublicServerInfo; readonly signInUrl: string; readonly flowId: string }
  | {
      readonly status: "pending_auth";
      readonly server: string;
      readonly signInUrl: string;
      readonly flowId: string;
    };

export interface ToolSearchHit {
  readonly server: string;
  readonly tool: string;
  readonly description: string;
}

export interface ToolDescriptionResult {
  readonly server: string;
  readonly tool: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly typescriptSignature: string;
}

export type ToolCatalogQuery =
  | { readonly mode: "search"; readonly query: string; readonly limit: number }
  | { readonly mode: "describe"; readonly server: string; readonly tool: string };

export type ToolCatalogResult =
  | { readonly tools: readonly ToolSearchHit[]; readonly totalMatches: number }
  | ToolDescriptionResult;

export interface AuditCallEntry {
  readonly id: string;
  readonly deviceId: string;
  readonly server: string;
  readonly tool: string;
  readonly at: string;
  readonly durationMs: number;
  readonly isError: boolean;
}

export interface AuditQueryOptions {
  readonly limit: number;
  readonly beforeMs?: number;
  readonly server?: string;
  readonly deviceId?: string;
}

export interface UpstreamServerConfig {
  readonly name: string;
  readonly url: string;
  readonly headers?: Record<string, string>;
}

export interface McpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
}

export interface McpResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly size?: number;
}

export interface McpResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
  readonly [key: string]: unknown;
}

export interface McpToolCallResult {
  readonly content: readonly McpContentBlock[];
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}

export interface McpResourceContent {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text?: string;
  readonly blob?: string;
}

export interface DiscoveredServer {
  readonly name: string;
  readonly url: string;
  readonly tools: readonly McpTool[];
}

export interface ProjectedFile {
  readonly path: string;
  readonly content: Uint8Array;
  readonly executable: boolean;
}

export interface SyncSummary {
  readonly servers: number;
  readonly tools: number;
  readonly files: number;
}

export interface SyncRecord {
  readonly repo: string;
  readonly remote: string;
  readonly commit: string;
  readonly configVersion: number;
  readonly changed: boolean;
  readonly syncedAt: string;
  readonly summary: SyncSummary;
}

export interface RepoTokenInfo {
  readonly name: string;
  readonly remote: string;
  readonly token: string;
  readonly expiresAt: string;
}

export interface ServersRepoInfo extends RepoTokenInfo {
  readonly commit: string;
}

export interface WorkspaceRepoInfo {
  readonly name: string;
  readonly repo: string;
  readonly remote: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly createdAt?: string;
}

export interface BootstrapPayload {
  readonly userId: string;
  readonly serversRepo: ServersRepoInfo;
  readonly skillsRepo: RepoTokenInfo;
  readonly workspaces: readonly WorkspaceRepoInfo[];
  readonly servers: readonly PublicServerInfo[];
}

export interface DeviceSessionLogin {
  readonly userId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly allowedServers?: readonly string[];
}

export interface VerifiedDeviceSession {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly userId: string;
  readonly allowedServers?: readonly string[];
}

export interface RpcCallInput {
  readonly server: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
}

const VALID_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const VALID_WORKSPACE_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseValidName(raw: string, label: string): string {
  if (!VALID_NAME_RE.test(raw)) {
    throw new HttpError(
      400,
      `Invalid ${label} "${raw}": must start with a letter or digit and use only [A-Za-z0-9._-] (max 63 chars)`,
    );
  }
  return raw;
}

export function parseWorkspaceName(raw: string): string {
  if (!VALID_WORKSPACE_RE.test(raw)) {
    throw new HttpError(
      400,
      `Invalid workspace name "${raw}": must start with [a-z0-9] and use only [a-z0-9._-] (max 32 chars)`,
    );
  }
  return raw;
}

export function parseServerUpsertInput(rawName: string, rawBody: unknown): ServerUpsertInput {
  const name = parseValidName(rawName, "server name");
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  if (typeof rawBody.url !== "string") {
    throw new HttpError(400, "Field 'url' must be a string");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawBody.url);
  } catch {
    throw new HttpError(400, "Field 'url' is not a valid URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new HttpError(400, "Field 'url' must use http:// or https://");
  }

  let headers: Record<string, string> | undefined;
  if (rawBody.headers !== undefined) {
    if (!isRecord(rawBody.headers)) {
      throw new HttpError(400, "Field 'headers' must be a string map");
    }
    headers = {};
    for (const [k, v] of Object.entries(rawBody.headers)) {
      if (!VALID_HEADER_NAME_RE.test(k)) {
        throw new HttpError(400, `Invalid HTTP header name "${k}"`);
      }
      if (typeof v !== "string") {
        throw new HttpError(400, `Header "${k}" value must be a string`);
      }
      if (/[\r\n\0]/.test(v)) {
        throw new HttpError(400, `Header "${k}" value contains invalid control characters`);
      }
      headers[k] = v;
    }
  }

  let sync = true;
  if (rawBody.sync !== undefined) {
    if (typeof rawBody.sync !== "boolean") {
      throw new HttpError(400, "Field 'sync' must be a boolean");
    }
    sync = rawBody.sync;
  }

  const returnTo = rawBody.returnTo === "/apps" ? "/apps" : undefined;

  return {
    name,
    url: parsedUrl.toString(),
    ...(headers ? { headers } : {}),
    sync,
    ...(returnTo ? { returnTo } : {}),
  };
}

export function parseRpcCallInput(rawBody: unknown): RpcCallInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const server = typeof rawBody.server === "string" ? rawBody.server.trim() : "";
  if (!server) {
    throw new HttpError(400, "Missing required 'server' field");
  }
  const tool = typeof rawBody.tool === "string" ? rawBody.tool.trim() : "";
  if (!tool) {
    throw new HttpError(400, "Missing required 'tool' field");
  }
  if (rawBody.arguments !== undefined && !isRecord(rawBody.arguments)) {
    throw new HttpError(400, "Field 'arguments' must be an object");
  }
  return {
    server,
    tool,
    arguments: isRecord(rawBody.arguments) ? rawBody.arguments : {},
  };
}

export function parseOptionalAllowedServers(raw: unknown): readonly string[] | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new HttpError(400, "Field 'allowedServers' must be an array of server names");
  }
  if (raw.length > 128) {
    throw new HttpError(400, "Field 'allowedServers' may list at most 128 servers");
  }
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new HttpError(400, "Each entry in 'allowedServers' must be a server name string");
    }
    unique.add(parseValidName(item.trim(), "allowed server name"));
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function parseLoginInput(rawBody: unknown): {
  deviceName: string;
  ttlSeconds?: number;
  allowedServers?: readonly string[];
} {
  if (rawBody === undefined || rawBody === null) {
    return { deviceName: "default" };
  }
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  let deviceName = "default";
  if (rawBody.deviceName !== undefined) {
    if (typeof rawBody.deviceName !== "string") {
      throw new HttpError(400, "Field 'deviceName' must be a string");
    }
    const trimmed = rawBody.deviceName.trim();
    if (!trimmed || trimmed.length > 128 || /[\r\n\0]/.test(trimmed)) {
      throw new HttpError(400, "Field 'deviceName' must be 1..128 printable characters");
    }
    deviceName = trimmed;
  }
  let ttlSeconds: number | undefined;
  if (rawBody.ttlSeconds !== undefined) {
    if (typeof rawBody.ttlSeconds !== "number") {
      throw new HttpError(400, "Field 'ttlSeconds' must be a number");
    }
    ttlSeconds = rawBody.ttlSeconds;
  }
  const allowedServers = parseOptionalAllowedServers(rawBody.allowedServers);
  return {
    deviceName,
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    ...(allowedServers !== undefined ? { allowedServers } : {}),
  };
}

export function parseOAuthClientInput(rawBody: unknown): OAuthClientInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  if (typeof rawBody.clientId !== "string") {
    throw new HttpError(400, "Field 'clientId' must be a non-empty string");
  }
  const clientId = rawBody.clientId.trim();
  if (clientId.length === 0 || clientId.length > 512 || /[\r\n\0]/.test(clientId)) {
    throw new HttpError(400, "Field 'clientId' must be 1..512 printable characters");
  }
  let clientSecret: string | undefined;
  if (rawBody.clientSecret !== undefined && rawBody.clientSecret !== null) {
    if (typeof rawBody.clientSecret !== "string") {
      throw new HttpError(400, "Field 'clientSecret' must be a string");
    }
    const trimmed = rawBody.clientSecret.trim();
    if (trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) {
      throw new HttpError(400, "Field 'clientSecret' is malformed");
    }
    if (trimmed.length > 0) {
      clientSecret = trimmed;
    }
  }
  return {
    clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
  };
}

export function parseAuditQuery(params: URLSearchParams): AuditQueryOptions {
  const rawLimit = params.get("limit");
  let limit = 50;
  if (rawLimit !== null && rawLimit !== "") {
    const parsed = Number.parseInt(rawLimit, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
      throw new HttpError(400, "Query param 'limit' must be an integer between 1 and 200");
    }
    limit = parsed;
  }

  let beforeMs: number | undefined;
  const rawBefore = params.get("before");
  if (rawBefore !== null && rawBefore !== "") {
    const numeric = Number(rawBefore);
    if (Number.isFinite(numeric) && numeric > 0) {
      beforeMs = Math.floor(numeric);
    } else {
      const parsedDate = Date.parse(rawBefore);
      if (Number.isNaN(parsedDate)) {
        throw new HttpError(400, "Query param 'before' must be an ISO timestamp or epoch ms");
      }
      beforeMs = parsedDate;
    }
  }

  const rawServer = params.get("server");
  const server =
    rawServer !== null && rawServer.trim() !== ""
      ? parseValidName(rawServer.trim(), "server name")
      : undefined;

  const rawDeviceId = params.get("deviceId");
  const deviceId =
    rawDeviceId !== null && rawDeviceId.trim() !== "" ? rawDeviceId.trim() : undefined;

  return {
    limit,
    ...(beforeMs !== undefined ? { beforeMs } : {}),
    ...(server !== undefined ? { server } : {}),
    ...(deviceId !== undefined ? { deviceId } : {}),
  };
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
    public readonly errorCode?: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HttpError";
  }
}
