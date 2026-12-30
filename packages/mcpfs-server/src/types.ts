import { z } from "zod";

z.config({ jitless: true });

export type ServerKind = "mcp" | "oauth_api" | "apikey_api" | "local";

export type LocalMcpTransport =
  | {
      readonly type: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      readonly cwd?: string;
    }
  | {
      readonly type: "unix";
      readonly socketPath: string;
      readonly httpPath?: string;
    }
  | {
      readonly type: "http";
      readonly url: string;
    };

/**
 * Bindings read inside Durable Object classes (`Account`, `Identity`).
 * Separated from `McpfsEnv` so DO modules never form a cycle with `index.ts`.
 */
export interface McpfsDurableEnv {
  readonly ARTIFACTS: Artifacts;
  readonly ASSETS?: {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
  readonly EMAIL?: SendEmail;
  readonly CDN?: R2Bucket;
  readonly LOADER?: WorkerLoader;
  readonly MCPFS_MASTER_KEY?: string;
  readonly MCPFS_EMAIL_FROM?: string;
  readonly MCPFS_PUBLIC_DOMAIN?: string;
  readonly MCPFS_ADMIN_TOKEN?: string;
  readonly MCPFS_ENABLE_FIXTURE?: string;
  readonly CF_ACCESS_TEAM_DOMAIN?: string;
  readonly CF_ACCESS_AUD?: string;
  readonly GITHUB_CLIENT_ID?: string;
  readonly GITHUB_CLIENT_SECRET?: string;
  readonly GITHUB_OAUTH_REDIRECT_URI?: string;
  readonly GITLAB_CLIENT_ID?: string;
  readonly GITLAB_CLIENT_SECRET?: string;
  readonly GITLAB_BASE_URL?: string;
  readonly GITLAB_OAUTH_REDIRECT_URI?: string;
}

export interface ConnectorCustomToolInput {
  readonly name: string;
  readonly description: string;
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  readonly queryParams?: readonly string[];
  readonly hasBody?: boolean;
}

export interface ConnectorUpsertPayload {
  readonly kind: "oauth_api" | "apikey_api";
  readonly templateId?: string;
  readonly title?: string;
  readonly apiOrigin?: string;
  readonly hosts?: readonly string[];
  readonly authorizeUrl?: string;
  readonly tokenUrl?: string;
  readonly scopes?: readonly string[];
  readonly scopeSeparator?: " " | ",";
  readonly tokenAuth?: "body" | "basic";
  readonly pkce?: boolean;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly apiKey?: string;
  readonly authHeaderName?: string;
  readonly authHeaderPrefix?: string;
  readonly defaultHeaders?: Record<string, string>;
  readonly customTools?: readonly ConnectorCustomToolInput[];
}

export interface ServerUpsertInput {
  readonly name: string;
  readonly url: string;
  readonly kind?: ServerKind;
  readonly connector?: ConnectorUpsertPayload;
  readonly localConfig?: unknown;
  readonly localTools?: unknown;
  readonly headers?: Record<string, string>;
  readonly oauthAppId?: string;
  readonly sync: boolean;
  readonly returnTo?: string;
}

export type ServerConnectionStatus = "ready" | "needs_sign_in" | "needs_client" | "error";

export interface PublicServerInfo {
  readonly name: string;
  readonly url: string;
  readonly kind?: ServerKind;
  readonly templateId?: string | null;
  readonly hosts?: readonly string[];
  readonly authHeaderName?: string | null;
  readonly localConfig?: LocalMcpTransport;
  readonly hasHeaders: boolean;
  readonly updatedAt: string;
  readonly status?: ServerConnectionStatus;
  readonly oauthGeneration?: number;
  readonly hasOAuth?: boolean;
  readonly hasOAuthConfig?: boolean;
  readonly toolsCount?: number;
  readonly lastError?: string | null;
  readonly signInUrl?: string | null;
}

export type SessionKind = "cli" | "oauth" | "web" | "agent";

export interface SessionRequestMeta {
  readonly ip?: string;
  readonly location?: string;
  readonly userAgent?: string;
}

export interface PublicSessionInfo {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly kind: SessionKind;
  readonly createdAt: string;
  readonly lastSeenAt?: string;
  readonly expiresAt: string;
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
  readonly ip?: string;
  readonly location?: string;
  readonly userAgent?: string;
  readonly isCurrent?: boolean;
}

export interface UpdateSessionScopeInput {
  readonly allowedServers?: readonly string[] | null;
  readonly allowedSkills?: readonly string[] | null;
  readonly allowedWorkspaces?: readonly string[] | null;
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
  readonly deviceName?: string;
  readonly sessionKind?: SessionKind;
  readonly agentId?: string;
  readonly agentName?: string;
  readonly location?: string;
  readonly ip?: string;
  readonly userAgent?: string;
  readonly server: string;
  readonly tool: string;
  readonly at: string;
  readonly durationMs: number;
  readonly isError: boolean;
  readonly errorSummary?: string;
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
  readonly kind?: ServerKind;
  readonly connectorConfigJson?: string | null;
  /** Derived from the decrypted grant for local REST connector discovery. */
  readonly verifiedGoogleScope?: string;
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

export interface McpUpstreamEventDefinition {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly delivery?: readonly string[];
  readonly inputSchema?: Record<string, unknown>;
}

export interface DiscoveredServer {
  readonly name: string;
  readonly url: string;
  readonly tools: readonly McpTool[];
  readonly resources?: readonly McpResource[];
  readonly resourceTemplates?: readonly McpResourceTemplate[];
  readonly hasResources?: boolean;
  readonly hasEvents?: boolean;
  readonly events?: readonly McpUpstreamEventDefinition[];
  readonly localConfig?: LocalMcpTransport;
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
  readonly resources?: number;
  readonly resourceTemplates?: number;
}

export interface SyncServerFailure {
  readonly server: string;
  readonly url: string;
  readonly error: string;
  readonly errorCode?: string;
  readonly status?: ServerConnectionStatus;
}

export interface SyncServerOutcome {
  readonly server: string;
  readonly url: string;
  readonly status: "ok" | "error" | "needs_sign_in";
  readonly tools?: number;
  readonly added?: number;
  readonly removed?: number;
  readonly error?: string;
  readonly errorCode?: string;
  readonly durationMs?: number;
}

export type SyncStreamEvent =
  | {
      readonly type: "start";
      readonly servers: readonly {
        readonly name: string;
        readonly url: string;
        readonly kind: ServerKind;
      }[];
    }
  | {
      readonly type: "server";
      readonly outcome: SyncServerOutcome;
    }
  | { readonly type: "projecting" }
  | { readonly type: "done"; readonly result: SyncRecord }
  | {
      readonly type: "error";
      readonly error: string;
      readonly errorCode?: string;
      readonly signInUrl?: string;
    };

export interface SyncRecord {
  readonly repo: string;
  readonly remote: string;
  readonly commit: string;
  readonly configVersion: number;
  readonly changed: boolean;
  readonly syncedAt: string;
  readonly summary: SyncSummary;
  readonly servers?: readonly SyncServerOutcome[];
  readonly failedServers?: readonly SyncServerFailure[];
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

export interface WorkspaceLastCommit {
  readonly oid: string;
  readonly message: string;
  readonly timestamp: number;
}

export interface WorkspaceRepoInfo {
  readonly name: string;
  readonly repo: string;
  readonly remote: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly createdAt?: string;
  readonly lastCommit?: WorkspaceLastCommit | null;
  readonly fileCount?: number;
}

export interface BootstrapPayload {
  readonly userId: string;
  readonly serversRepo: ServersRepoInfo;
  readonly skillsRepo: RepoTokenInfo;
  readonly homeRepo?: RepoTokenInfo;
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
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
  readonly renewedExpiresAtMs?: number;
}

export const MIN_RPC_TIMEOUT_MS = 1_000;
export const MAX_RPC_TIMEOUT_MS = 360_000;
export const MAX_UPSTREAM_UPLOAD_BYTES = 25 * 1024 * 1024;

export interface RpcCallInput {
  readonly server: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly timeoutMs?: number;
}

export interface UpstreamUploadRequest {
  readonly server: string;
  readonly uploadUrl: string;
  readonly method: "PUT" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: ArrayBuffer;
}

export interface UpstreamUploadResult {
  readonly status: number;
  readonly contentType: string | null;
  readonly body: string;
}

export type UpstreamResourceRequest =
  | { readonly server: string; readonly op: "list" }
  | { readonly server: string; readonly op: "templates" }
  | { readonly server: string; readonly op: "read"; readonly uri: string };

export type UpstreamResourceResult =
  | { readonly resources: readonly McpResource[] }
  | { readonly resourceTemplates: readonly McpResourceTemplate[] }
  | { readonly contents: readonly McpResourceContent[] };

const VALID_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const VALID_WORKSPACE_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const VALID_CODE_RE = /^\d{6}$/;

export const ValidNameSchema = z.string().regex(VALID_NAME_RE);
export const WorkspaceNameSchema = z.string().regex(VALID_WORKSPACE_RE);
export const HeaderNameSchema = z.string().regex(VALID_HEADER_NAME_RE);
export const AuthCodeSchema = z.string().trim().regex(VALID_CODE_RE);

export const AllowedServersSchema = z
  .array(z.string())
  .max(128, "Field 'allowedServers' may list at most 128 servers");

export const ConnectorCustomToolInputSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
  description: z.string().min(1).max(512),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().min(1).max(1024),
  queryParams: z.array(z.string().min(1).max(64)).max(32).optional(),
  hasBody: z.boolean().optional(),
});

export const ServerUpsertBodySchema = z.object({
  kind: z.enum(["mcp", "oauth_api", "apikey_api", "local"]).optional(),
  url: z.string().optional(),
  localConfig: z.unknown().optional(),
  tools: z.array(z.unknown()).max(256).optional(),
  apiOrigin: z.string().optional(),
  templateId: z.string().max(64).optional(),
  title: z.string().max(128).optional(),
  hosts: z.array(z.string().max(255)).max(16).optional(),
  authorizeUrl: z.string().optional(),
  tokenUrl: z.string().optional(),
  scopes: z.union([z.array(z.string().max(256)).max(64), z.string().max(2048)]).optional(),
  scopeSeparator: z.enum([" ", ","]).optional(),
  tokenAuth: z.enum(["body", "basic"]).optional(),
  pkce: z.boolean().optional(),
  clientId: z.string().max(512).optional(),
  clientSecret: z.string().max(2048).nullable().optional(),
  apiKey: z.string().max(4096).optional(),
  authHeaderName: z.string().max(128).optional(),
  authHeaderPrefix: z.string().max(128).optional(),
  defaultHeaders: z.record(z.string(), z.string()).optional(),
  customTools: z.array(ConnectorCustomToolInputSchema).max(32).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  oauthAppId: z.string().max(128).optional(),
  sync: z.boolean().optional(),
  returnTo: z.string().optional(),
});

export const RpcCallBodySchema = z.object({
  server: z.string().trim().min(1, "Missing required 'server' field"),
  tool: z.string().trim().min(1, "Missing required 'tool' field"),
  arguments: z.record(z.string(), z.unknown()).optional(),
  timeoutMs: z.number().finite().int().min(MIN_RPC_TIMEOUT_MS).max(MAX_RPC_TIMEOUT_MS).optional(),
});

export const LoginBodySchema = z.object({
  deviceName: z.string().optional(),
  ttlSeconds: z.number().optional(),
  allowedServers: z.array(z.string()).nullable().optional(),
});

export const OAuthClientBodySchema = z.object({
  clientId: z.string(),
  clientSecret: z.string().nullable().optional(),
});

export const AuthStartBodySchema = z.object({
  email: z.string(),
  username: z.string().nullable().optional(),
  callbackUrl: z.string().optional(),
  state: z.string().nullable().optional(),
  web: z.boolean().optional(),
  returnTo: z.string().optional(),
});

export const AuthCompleteBodySchema = z.object({
  email: z.string().optional(),
  code: z.string().optional(),
  claimToken: z.string().optional(),
  username: z.string().optional(),
  deviceName: z.string().nullable().optional(),
  allowedServers: z.array(z.string()).nullable().optional(),
  web: z.boolean().optional(),
  returnTo: z.string().optional(),
});

export const OAuthRegisterBodySchema = z.object({
  client_name: z.string().optional(),
  redirect_uris: z.array(z.string()).min(1).max(16),
});

export const OAuthTokenBodySchema = z.object({
  grant_type: z.string(),
  code: z.string().trim().min(1),
  client_id: z.string().trim().min(1),
  redirect_uri: z.string().trim().min(1),
  code_verifier: z.string().trim().min(43).max(128),
});

export const OAuthAuthorizeQuerySchema = z.object({
  response_type: z.literal("code"),
  client_id: z.string().trim().min(1),
  redirect_uri: z.string().trim().min(1),
  code_challenge: z.string().trim().min(43).max(128),
  code_challenge_method: z.literal("S256"),
  state: z.string().max(1024).optional(),
  scope: z.string().max(512).optional(),
});

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseValidName(raw: string, label: string): string {
  if (!ValidNameSchema.safeParse(raw).success) {
    throw new HttpError(
      400,
      `Invalid ${label} "${raw}": must start with a letter or digit and use only [A-Za-z0-9._-] (max 63 chars)`,
    );
  }
  return raw;
}

export function parseWorkspaceName(raw: string): string {
  if (!WorkspaceNameSchema.safeParse(raw).success) {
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
  const checked = ServerUpsertBodySchema.safeParse(rawBody);
  if (!checked.success) {
    const field = checked.error.issues[0]?.path[0];
    if (field === "url") throw new HttpError(400, "Field 'url' must be a string");
    if (field === "headers") throw new HttpError(400, "Field 'headers' must be a string map");
    if (field === "sync") throw new HttpError(400, "Field 'sync' must be a boolean");
    if (field === "customTools") throw new HttpError(400, "Field 'customTools' contains an invalid tool definition");
    throw new HttpError(400, "Invalid server configuration payload");
  }

  const kind: ServerKind = checked.data.kind ?? "mcp";
  const sync = checked.data.sync ?? true;
  const returnTo = normalizeServerReturnTo(checked.data.returnTo);

  if (kind === "oauth_api" || kind === "apikey_api") {
    return parseConnectorServerUpsertInput(name, kind, checked.data, sync, returnTo);
  }

  if (kind === "local") {
    if (checked.data.localConfig === undefined) {
      throw new HttpError(400, "Field 'localConfig' is required for local MCP servers");
    }
    return {
      name,
      kind: "local",
      url: typeof checked.data.url === "string" ? checked.data.url : "",
      localConfig: checked.data.localConfig,
      localTools: checked.data.tools ?? [],
      sync,
      ...(returnTo ? { returnTo } : {}),
    };
  }

  if (typeof checked.data.url !== "string" || checked.data.url.trim().length === 0) {
    throw new HttpError(400, "Field 'url' must be a string");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(checked.data.url);
  } catch {
    throw new HttpError(400, "Field 'url' is not a valid URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new HttpError(400, "Field 'url' must use http:// or https://");
  }

  const headers = validateHeaderMap(checked.data.headers);
  const oauthAppId = parseOptionalOAuthAppId(checked.data.oauthAppId);

  return {
    name,
    kind: "mcp",
    url: parsedUrl.toString(),
    ...(headers ? { headers } : {}),
    ...(oauthAppId ? { oauthAppId } : {}),
    sync,
    ...(returnTo ? { returnTo } : {}),
  };
}

/** Server connection flows return only to the list or one opaque detail identity. */
export function normalizeServerReturnTo(raw: unknown): string | undefined {
  if (raw === "/apps" || raw === "/mcp_servers") return "/mcp_servers";
  if (typeof raw !== "string" || raw.length > 4096) return undefined;
  return /^\/mcp_servers\/[^/?#\\\u0000-\u0020]+$/.test(raw) ? raw : undefined;
}

export function parseOptionalOAuthAppId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new HttpError(400, "Field 'oauthAppId' must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > 128 || /[\r\n\0]/.test(trimmed)) {
    throw new HttpError(400, "Field 'oauthAppId' must be 1..128 printable characters");
  }
  return trimmed;
}

function validateHeaderMap(
  raw: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!HeaderNameSchema.safeParse(k).success) {
      throw new HttpError(400, `Invalid HTTP header name "${k}"`);
    }
    if (/[\r\n\0]/.test(v)) {
      throw new HttpError(400, `Header "${k}" value contains invalid control characters`);
    }
    headers[k] = v;
  }
  return headers;
}

function parseConnectorServerUpsertInput(
  name: string,
  kind: "oauth_api" | "apikey_api",
  data: z.infer<typeof ServerUpsertBodySchema>,
  sync: boolean,
  returnTo: string | undefined,
): ServerUpsertInput {
  const apiOrigin = (data.apiOrigin ?? data.url ?? "").trim();
  const scopes =
    typeof data.scopes === "string"
      ? data.scopes
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : data.scopes?.map((s) => s.trim()).filter(Boolean);

  const clientId = data.clientId?.trim() || undefined;
  const clientSecret =
    typeof data.clientSecret === "string" && data.clientSecret.trim().length > 0
      ? data.clientSecret.trim()
      : undefined;
  const apiKey = data.apiKey?.trim() || undefined;

  if (clientId && /[\r\n\0]/.test(clientId)) {
    throw new HttpError(400, "Field 'clientId' contains invalid control characters");
  }
  if (clientSecret && /[\r\n\0]/.test(clientSecret)) {
    throw new HttpError(400, "Field 'clientSecret' contains invalid control characters");
  }
  if (apiKey && /[\r\n\0]/.test(apiKey)) {
    throw new HttpError(400, "Field 'apiKey' contains invalid control characters");
  }

  const defaultHeaders = validateHeaderMap(data.defaultHeaders);
  const headers = validateHeaderMap(data.headers);
  const oauthAppId = parseOptionalOAuthAppId(data.oauthAppId);

  const connector: ConnectorUpsertPayload = {
    kind,
    ...(data.templateId?.trim() ? { templateId: data.templateId.trim() } : {}),
    ...(data.title?.trim() ? { title: data.title.trim() } : {}),
    ...(apiOrigin ? { apiOrigin } : {}),
    ...(data.hosts && data.hosts.length > 0 ? { hosts: data.hosts } : {}),
    ...(data.authorizeUrl?.trim() ? { authorizeUrl: data.authorizeUrl.trim() } : {}),
    ...(data.tokenUrl?.trim() ? { tokenUrl: data.tokenUrl.trim() } : {}),
    ...(scopes && scopes.length > 0 ? { scopes } : {}),
    ...(data.scopeSeparator ? { scopeSeparator: data.scopeSeparator } : {}),
    ...(data.tokenAuth ? { tokenAuth: data.tokenAuth } : {}),
    ...(data.pkce !== undefined ? { pkce: data.pkce } : {}),
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(data.authHeaderName?.trim() ? { authHeaderName: data.authHeaderName.trim() } : {}),
    ...(data.authHeaderPrefix !== undefined ? { authHeaderPrefix: data.authHeaderPrefix } : {}),
    ...(defaultHeaders ? { defaultHeaders } : {}),
    ...(data.customTools && data.customTools.length > 0 ? { customTools: data.customTools } : {}),
  };

  return {
    name,
    kind,
    url: apiOrigin,
    connector,
    ...(headers ? { headers } : {}),
    ...(oauthAppId ? { oauthAppId } : {}),
    sync,
    ...(returnTo ? { returnTo } : {}),
  };
}

const UpstreamResourceBodySchema = z.discriminatedUnion("op", [
  z.object({
    server: z.string().trim().min(1),
    op: z.literal("list"),
  }),
  z.object({
    server: z.string().trim().min(1),
    op: z.literal("templates"),
  }),
  z.object({
    server: z.string().trim().min(1),
    op: z.literal("read"),
    uri: z.string().trim().min(1).max(4096),
  }),
]);

export function parseUpstreamResourceRequest(rawBody: unknown): UpstreamResourceRequest {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = UpstreamResourceBodySchema.safeParse(rawBody);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    throw new HttpError(400, issue?.message ?? "Invalid resource request payload");
  }
  return checked.data;
}

export function parseRpcCallInput(rawBody: unknown): RpcCallInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = RpcCallBodySchema.safeParse(rawBody);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    const field = issue?.path[0];
    if (field === "server") throw new HttpError(400, "Missing required 'server' field");
    if (field === "tool") throw new HttpError(400, "Missing required 'tool' field");
    if (field === "arguments") throw new HttpError(400, "Field 'arguments' must be an object");
    throw new HttpError(400, issue?.message ?? "Invalid RPC call payload");
  }
  return {
    server: checked.data.server,
    tool: checked.data.tool,
    arguments: checked.data.arguments ?? {},
    ...(checked.data.timeoutMs !== undefined ? { timeoutMs: checked.data.timeoutMs } : {}),
  };
}

export function parseOptionalAllowedServers(raw: unknown): readonly string[] | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const checked = AllowedServersSchema.safeParse(raw);
  if (!checked.success) {
    if (!Array.isArray(raw)) {
      throw new HttpError(400, "Field 'allowedServers' must be an array of server names");
    }
    if (raw.length > 128) {
      throw new HttpError(400, "Field 'allowedServers' may list at most 128 servers");
    }
    throw new HttpError(400, "Each entry in 'allowedServers' must be a server name string");
  }
  const unique = new Set<string>();
  for (const item of checked.data) {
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
  const checked = LoginBodySchema.safeParse(rawBody);
  if (!checked.success) {
    const field = checked.error.issues[0]?.path[0];
    if (field === "deviceName") throw new HttpError(400, "Field 'deviceName' must be a string");
    if (field === "ttlSeconds") throw new HttpError(400, "Field 'ttlSeconds' must be a number");
    if (field === "allowedServers") {
      throw new HttpError(400, "Field 'allowedServers' must be an array of server names");
    }
    throw new HttpError(400, "Invalid login payload");
  }
  let deviceName = "default";
  if (checked.data.deviceName !== undefined) {
    const trimmed = checked.data.deviceName.trim();
    if (!trimmed || trimmed.length > 128 || /[\r\n\0]/.test(trimmed)) {
      throw new HttpError(400, "Field 'deviceName' must be 1..128 printable characters");
    }
    deviceName = trimmed;
  }
  const allowedServers = parseOptionalAllowedServers(checked.data.allowedServers);
  return {
    deviceName,
    ...(checked.data.ttlSeconds !== undefined ? { ttlSeconds: checked.data.ttlSeconds } : {}),
    ...(allowedServers !== undefined ? { allowedServers } : {}),
  };
}

export function parseOAuthClientInput(rawBody: unknown): OAuthClientInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = OAuthClientBodySchema.safeParse(rawBody);
  if (!checked.success) {
    const field = checked.error.issues[0]?.path[0];
    if (field === "clientSecret") throw new HttpError(400, "Field 'clientSecret' must be a string");
    throw new HttpError(400, "Field 'clientId' must be a non-empty string");
  }
  const clientId = checked.data.clientId.trim();
  if (clientId.length === 0 || clientId.length > 512 || /[\r\n\0]/.test(clientId)) {
    throw new HttpError(400, "Field 'clientId' must be 1..512 printable characters");
  }
  let clientSecret: string | undefined;
  if (checked.data.clientSecret !== undefined && checked.data.clientSecret !== null) {
    const trimmed = checked.data.clientSecret.trim();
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

export interface RepoFileEntry {
  readonly path: string;
  readonly size: number;
  readonly isBinary: boolean;
  readonly sha256?: string;
}

export interface RepoCommitEntry {
  readonly oid: string;
  readonly shortOid: string;
  readonly message: string;
  readonly author: string;
  readonly timestamp: number;
}

export interface SkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly entryPath: string;
  readonly dir: string;
  readonly tags: readonly string[];
  readonly files: readonly RepoFileEntry[];
  readonly frontmatter?: Readonly<Record<string, unknown>>;
}

export interface SkillsListResult {
  readonly repo: string;
  readonly commit: string | null;
  readonly skills: readonly SkillSummary[];
  readonly files: readonly RepoFileEntry[];
  readonly commits: readonly RepoCommitEntry[];
}

export interface WorkspaceTreeResult {
  readonly workspace: string;
  readonly repo: string;
  readonly branch?: string;
  readonly branches?: readonly string[];
  readonly commit: string | null;
  readonly files: readonly RepoFileEntry[];
  readonly commits: readonly RepoCommitEntry[];
}

export type RepoWritePrecondition =
  | { readonly mode: "if_none_match" }
  | { readonly mode: "if_match"; readonly expectedRevision: string };

export interface RepoDeletePrecondition {
  readonly mode: "if_match";
  readonly expectedRevision: string;
}

export interface RepoFileReadResult {
  readonly path: string;
  readonly size: number;
  readonly isBinary: boolean;
  readonly content: string | null;
  readonly blobBase64?: string;
  readonly sha256?: string;
  readonly lastModified?: string;
  readonly commit: string | null;
}

export interface RepoFileWriteInput {
  readonly path: string;
  readonly content: string;
  readonly blobBase64?: string;
  readonly message?: string;
  readonly precondition?: RepoWritePrecondition;
}

export interface RepoFileWriteResult {
  readonly path: string;
  readonly size: number;
  readonly commit: string;
  readonly changed: boolean;
  readonly sha256?: string;
  readonly previousSha256?: string;
  readonly lastModified?: string;
}

export interface RepoFileDeleteResult {
  readonly path: string;
  readonly deletedFiles: readonly string[];
  readonly commit: string;
  readonly changed: boolean;
  readonly previousSha256?: string;
}

export interface RepoFileHistoryResult {
  readonly path: string;
  readonly commit: string | null;
  readonly commits: readonly RepoCommitEntry[];
}

export interface ListWorkspacesOptions {
  readonly includeTokens?: boolean;
  readonly includeSummaries?: boolean;
}

export interface WorkspaceExportInput {
  readonly access?: "read" | "write";
  readonly ttlSeconds?: number;
}

export interface WorkspaceExportResult {
  readonly workspace: string;
  readonly repo: string;
  readonly remote: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly access: "read" | "write";
  readonly cloneUrl: string;
  readonly cloneCommand: string;
}

export interface WorkspaceImportInput {
  readonly url: string;
  readonly name?: string;
  readonly branch?: string;
  readonly subpath?: string;
  readonly token?: string;
}

export interface WorkspaceImportResult {
  readonly workspace: string;
  readonly repo: string;
  readonly remote: string;
  readonly sourceUrl: string;
  readonly commit: string;
  readonly fileCount: number;
  readonly created: true;
}

export interface SkillImportInput {
  readonly url: string;
  readonly name?: string;
  readonly branch?: string;
  readonly subpath?: string;
  readonly token?: string;
}

export interface SkillImportResult {
  readonly skill: string;
  readonly sourceUrl: string;
  readonly commit: string;
  readonly fileCount: number;
  readonly files: readonly string[];
}

export type GitConnectionSource = "oauth" | "mcp_server";

export interface GitHubConnectionStatus {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly source?: GitConnectionSource;
  readonly mcpServerName?: string;
  readonly login?: string;
  readonly name?: string;
  readonly avatarUrl?: string;
  readonly scope?: string;
  readonly connectedAt?: string;
}

export interface GitHubOAuthStartResult {
  readonly authorizeUrl: string;
  readonly state: string;
}

export interface GitHubOAuthCompleteResult {
  readonly login: string;
  readonly returnOrigin: string;
  readonly returnTo: string;
}

export interface GitHubDisconnectResult {
  readonly disconnected: true;
}

export interface GitHubRepoSummary {
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly description: string | null;
  readonly isPrivate: boolean;
  readonly defaultBranch: string;
  readonly updatedAt: string;
  readonly htmlUrl: string;
}

export interface GitHubReposListResult {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly source?: GitConnectionSource;
  readonly mcpServerName?: string;
  readonly login?: string;
  readonly repos: readonly GitHubRepoSummary[];
}

export interface GitHubDiscoveredSkill {
  readonly name: string;
  readonly subpath: string;
  readonly skillMdPath: string;
}

export interface GitHubRepoInspectResult {
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly description: string | null;
  readonly isPrivate: boolean;
  readonly defaultBranch: string;
  readonly branch: string;
  readonly branches: readonly string[];
  readonly directories: readonly string[];
  readonly skills: readonly GitHubDiscoveredSkill[];
  readonly truncated: boolean;
}

export interface GitLabConnectionStatus {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly source?: GitConnectionSource;
  readonly mcpServerName?: string;
  readonly baseUrl: string;
  readonly login?: string;
  readonly name?: string;
  readonly avatarUrl?: string;
  readonly scope?: string;
  readonly connectedAt?: string;
}

export interface GitLabOAuthStartResult {
  readonly authorizeUrl: string;
  readonly state: string;
}

export interface GitLabOAuthCompleteResult {
  readonly login: string;
  readonly returnOrigin: string;
  readonly returnTo: string;
}

export interface GitLabDisconnectResult {
  readonly disconnected: true;
}

export interface GitLabRepoSummary {
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly description: string | null;
  readonly isPrivate: boolean;
  readonly defaultBranch: string;
  readonly updatedAt: string;
  readonly htmlUrl: string;
  readonly cloneUrl: string;
}

export interface GitLabReposListResult {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly source?: GitConnectionSource;
  readonly mcpServerName?: string;
  readonly baseUrl: string;
  readonly login?: string;
  readonly repos: readonly GitLabRepoSummary[];
}

export interface GitLabRepoInspectResult {
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly description: string | null;
  readonly isPrivate: boolean;
  readonly defaultBranch: string;
  readonly branch: string;
  readonly branches: readonly string[];
  readonly directories: readonly string[];
  readonly skills: readonly GitHubDiscoveredSkill[];
  readonly truncated: boolean;
  readonly baseUrl: string;
  readonly cloneUrl: string;
}

export type RepoFileAction =
  | { readonly scope: "skills"; readonly op: "list" }
  | {
      readonly scope: "skills";
      readonly op: "read";
      readonly path: string;
      readonly commitHint?: string;
      readonly at?: string;
    }
  | {
      readonly scope: "skills";
      readonly op: "history";
      readonly path: string;
      readonly commitHint?: string;
    }
  | { readonly scope: "skills"; readonly op: "write"; readonly input: RepoFileWriteInput }
  | {
      readonly scope: "skills";
      readonly op: "delete";
      readonly path: string;
      readonly message?: string;
      readonly precondition?: RepoDeletePrecondition;
    }
  | { readonly scope: "skills"; readonly op: "import"; readonly input: SkillImportInput }
  | { readonly scope: "workspace"; readonly workspace: string; readonly op: "tree"; readonly branch?: string }
  | {
      readonly scope: "workspace";
      readonly workspace: string;
      readonly op: "read";
      readonly path: string;
      readonly branch?: string;
      readonly commitHint?: string;
      readonly at?: string;
    }
  | {
      readonly scope: "workspace";
      readonly workspace: string;
      readonly op: "history";
      readonly path: string;
      readonly branch?: string;
      readonly commitHint?: string;
    }
  | {
      readonly scope: "workspace";
      readonly workspace: string;
      readonly op: "write";
      readonly input: RepoFileWriteInput;
      readonly branch?: string;
    }
  | {
      readonly scope: "workspace";
      readonly workspace: string;
      readonly op: "delete";
      readonly path: string;
      readonly branch?: string;
      readonly message?: string;
      readonly precondition?: RepoDeletePrecondition;
    }
  | {
      readonly scope: "workspace";
      readonly workspace: string;
      readonly op: "export";
      readonly input: WorkspaceExportInput;
    }
  | {
      readonly scope: "workspace";
      readonly workspace: string;
      readonly op: "import";
      readonly input: WorkspaceImportInput;
    }
  | { readonly scope: "github"; readonly op: "status" }
  | {
      readonly scope: "github";
      readonly op: "oauthStart";
      readonly returnTo: string;
      readonly origin: string;
      readonly callbackUrl: string;
    }
  | {
      readonly scope: "github";
      readonly op: "oauthComplete";
      readonly state: string;
      readonly code: string;
      readonly callbackUrl: string;
    }
  | { readonly scope: "github"; readonly op: "disconnect" }
  | { readonly scope: "github"; readonly op: "listRepos"; readonly query?: string; readonly page?: number }
  | {
      readonly scope: "github";
      readonly op: "inspectRepo";
      readonly repo: string;
      readonly branch?: string;
    }
  | { readonly scope: "gitlab"; readonly op: "status" }
  | {
      readonly scope: "gitlab";
      readonly op: "oauthStart";
      readonly returnTo: string;
      readonly origin: string;
      readonly callbackUrl: string;
    }
  | {
      readonly scope: "gitlab";
      readonly op: "oauthComplete";
      readonly state: string;
      readonly code: string;
      readonly callbackUrl: string;
    }
  | { readonly scope: "gitlab"; readonly op: "disconnect" }
  | { readonly scope: "gitlab"; readonly op: "listRepos"; readonly query?: string; readonly page?: number }
  | {
      readonly scope: "gitlab";
      readonly op: "inspectRepo";
      readonly repo: string;
      readonly branch?: string;
    };

export type RepoFileActionResult =
  | SkillsListResult
  | WorkspaceTreeResult
  | RepoFileReadResult
  | RepoFileHistoryResult
  | RepoFileWriteResult
  | RepoFileDeleteResult
  | WorkspaceExportResult
  | WorkspaceImportResult
  | SkillImportResult
  | GitHubConnectionStatus
  | GitHubOAuthStartResult
  | GitHubOAuthCompleteResult
  | GitHubDisconnectResult
  | GitHubReposListResult
  | GitHubRepoInspectResult
  | GitLabConnectionStatus
  | GitLabOAuthStartResult
  | GitLabOAuthCompleteResult
  | GitLabDisconnectResult
  | GitLabReposListResult
  | GitLabRepoInspectResult;

const WorkspaceExportBodySchema = z.object({
  access: z.enum(["read", "write"]).optional(),
  ttlSeconds: z.number().int().min(300).max(86_400).optional(),
});

const GitImportBodySchema = z.object({
  url: z.string().trim().min(1).max(2048),
  name: z.string().trim().min(1).max(64).optional(),
  branch: z.string().trim().min(1).max(200).optional(),
  subpath: z.string().trim().min(1).max(512).optional(),
  token: z.string().trim().min(1).max(512).optional(),
});

const WORKSPACE_BRANCH_INVALID_RE = /[\u0000-\u001f\u007f\s~^:?*[\]\\]/;

/**
 * Strictly validates a Git branch name for workspace operations (blocks ref traversal,
 * `refs/` prefixes, `..`, `@{`, `.lock`, leading/trailing `/` or `.`, and control/glob chars).
 */
export function parseWorkspaceBranchName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new HttpError(400, "Invalid branch name", undefined, "invalid_branch");
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.startsWith(".") ||
    trimmed.endsWith(".") ||
    trimmed.startsWith("-") ||
    trimmed.startsWith("refs/") ||
    trimmed === "HEAD" ||
    trimmed === "@" ||
    trimmed.includes("//") ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    trimmed.endsWith(".lock") ||
    WORKSPACE_BRANCH_INVALID_RE.test(trimmed)
  ) {
    throw new HttpError(400, `Invalid branch name "${trimmed}"`, undefined, "invalid_branch");
  }
  for (const seg of trimmed.split("/")) {
    if (!seg || seg.startsWith(".") || seg.endsWith(".") || seg.endsWith(".lock")) {
      throw new HttpError(400, `Invalid branch name "${trimmed}"`, undefined, "invalid_branch");
    }
  }
  return trimmed;
}

export function parseWorkspaceExportInput(raw: unknown): WorkspaceExportInput {
  if (raw === undefined || raw === null) return {};
  const parsed = WorkspaceExportBodySchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, "Invalid workspace export payload", parsed.error.issues, "invalid_input");
  }
  return parsed.data;
}

export function parseWorkspaceImportInput(raw: unknown): WorkspaceImportInput {
  const parsed = GitImportBodySchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, "Invalid workspace import payload", parsed.error.issues, "invalid_input");
  }
  return parsed.data;
}

export function parseSkillImportInput(raw: unknown): SkillImportInput {
  const parsed = GitImportBodySchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, "Invalid skill import payload", parsed.error.issues, "invalid_input");
  }
  return parsed.data;
}

const RepoFileWriteBodySchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string().max(524_288),
  message: z.string().max(240).optional(),
  ifMatch: z.string().min(1).max(128).optional(),
  ifNoneMatch: z.literal("*").optional(),
});

const MAX_REPO_PATH_LENGTH = 512;
const MAX_REPO_PATH_SEGMENTS = 20;

/**
 * Normalize and strictly validate a repository-relative file or folder path.
 * Rejects path traversal (`..`, `.`), leading slashes, backslashes, control chars,
 * and any `.git` path segment.
 */
export function normalizeRepoRelativePath(
  rawPath: string,
  options?: { allowTrailingSlash?: boolean },
): string {
  if (typeof rawPath !== "string") {
    throw new HttpError(400, "Path must be a string", undefined, "invalid_path");
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > MAX_REPO_PATH_LENGTH) {
    throw new HttpError(
      400,
      `Path must be 1..${MAX_REPO_PATH_LENGTH} characters`,
      undefined,
      "invalid_path",
    );
  }
  if (/[\0-\x1f\x7f]/.test(trimmed)) {
    throw new HttpError(400, "Path contains invalid control characters", undefined, "invalid_path");
  }
  if (trimmed.includes("\\")) {
    throw new HttpError(400, "Path must use forward slashes '/'", undefined, "invalid_path");
  }
  if (trimmed.startsWith("/")) {
    throw new HttpError(400, "Path must be relative (no leading '/')", undefined, "invalid_path");
  }
  const normalized =
    options?.allowTrailingSlash && trimmed.endsWith("/")
      ? trimmed.replace(/\/+$/, "")
      : trimmed;
  if (!normalized || normalized.endsWith("/")) {
    throw new HttpError(400, "Path must not be empty or end with '/'", undefined, "invalid_path");
  }

  const segments = normalized.split("/");
  if (segments.length > MAX_REPO_PATH_SEGMENTS) {
    throw new HttpError(
      400,
      `Path nesting exceeds maximum depth (${MAX_REPO_PATH_SEGMENTS})`,
      undefined,
      "invalid_path",
    );
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new HttpError(
        400,
        "Path must not contain empty, '.', or '..' segments",
        undefined,
        "invalid_path",
      );
    }
    if (seg.toLowerCase() === ".git") {
      throw new HttpError(
        400,
        "Path must not reference '.git' internals",
        undefined,
        "invalid_path",
      );
    }
  }
  return segments.join("/");
}

export function parseRepoFileWriteInput(rawBody: unknown): RepoFileWriteInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = RepoFileWriteBodySchema.safeParse(rawBody);
  if (!checked.success) {
    const field = checked.error.issues[0]?.path[0];
    if (field === "path") {
      throw new HttpError(400, "Field 'path' must be a non-empty relative path string", undefined, "invalid_path");
    }
    if (field === "content") {
      throw new HttpError(400, "Field 'content' must be a string up to 512 KiB");
    }
    if (field === "message") {
      throw new HttpError(400, "Field 'message' must be a string up to 240 characters");
    }
    throw new HttpError(400, "Invalid file write payload");
  }
  const trimmedMessage = checked.data.message?.trim();
  const trimmedIfMatch = checked.data.ifMatch?.trim();
  if (trimmedIfMatch && checked.data.ifNoneMatch) {
    throw new HttpError(400, "Cannot specify both 'ifMatch' and 'ifNoneMatch'");
  }
  const precondition: RepoWritePrecondition | undefined = trimmedIfMatch
    ? { mode: "if_match", expectedRevision: trimmedIfMatch }
    : checked.data.ifNoneMatch
      ? { mode: "if_none_match" }
      : undefined;
  return {
    path: checked.data.path,
    content: checked.data.content,
    ...(trimmedMessage ? { message: trimmedMessage } : {}),
    ...(precondition ? { precondition } : {}),
  };
}

export type AgentProvider = "cloudflare" | "claude" | "openai" | "custom";
export type AccountProviderId = "cloudflare" | "claude" | "openai";
export type ProviderAuthType = "api_key" | "oauth";
export type AgentStatus = "active" | "paused" | "revoked";

export interface PublicProviderInfo {
  readonly id: AccountProviderId;
  readonly label: string;
  readonly connected: boolean;
  readonly authType?: ProviderAuthType;
  readonly keyHint?: string;
  readonly accountHint?: string;
  readonly accountId?: string;
  readonly endpointUrl?: string;
  readonly connectedAt?: string;
  readonly updatedAt?: string;
}

export interface ProviderUpsertInput {
  readonly apiKey?: string;
  readonly accountId?: string | null;
  readonly endpointUrl?: string | null;
}

export interface OpenAiPairStartResult {
  readonly flowId: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly intervalSeconds: number;
  readonly expiresAt: string;
}

export type OpenAiPairPollResult =
  | { readonly status: "pending" }
  | { readonly status: "slow_down"; readonly intervalSeconds: number }
  | { readonly status: "connected"; readonly provider: PublicProviderInfo };

export interface ClaudePairStartResult {
  readonly flowId: string;
  readonly authorizeUrl: string;
  readonly expiresAt: string;
}

export interface ClaudePairCompleteResult {
  readonly status: "connected";
  readonly provider: PublicProviderInfo;
}

export type ProviderAction =
  | { readonly op: "list" }
  | { readonly op: "upsert"; readonly id: AccountProviderId; readonly input: ProviderUpsertInput }
  | { readonly op: "delete"; readonly id: AccountProviderId }
  | { readonly op: "pair_start"; readonly id: "openai" | "claude" }
  | { readonly op: "pair_poll"; readonly id: "openai"; readonly flowId: string }
  | {
      readonly op: "pair_complete";
      readonly id: "claude";
      readonly flowId: string;
      readonly code: string;
    };

export type ProviderActionResult =
  | { readonly providers: readonly PublicProviderInfo[] }
  | { readonly provider: PublicProviderInfo }
  | { readonly deleted: true; readonly id: AccountProviderId }
  | OpenAiPairStartResult
  | OpenAiPairPollResult
  | ClaudePairStartResult
  | ClaudePairCompleteResult;

export interface PublicAgentInfo {
  readonly id: string;
  readonly name: string;
  readonly provider: AgentProvider;
  readonly model: string;
  readonly systemPrompt: string;
  readonly endpointUrl: string | null;
  readonly remoteAgentId: string | null;
  readonly allowedServers: readonly string[];
  readonly skills: readonly string[];
  readonly workspace: string | null;
  readonly sessionDeviceId: string | null;
  readonly mcpUrl: string;
  readonly status: AgentStatus;
  readonly hasCredentials: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentMcpConnection {
  readonly url: string;
  readonly token: string;
  readonly deviceId: string;
  readonly expiresAt: string;
}

export interface AgentCreateInput {
  readonly name: string;
  readonly provider: AgentProvider;
  readonly model: string;
  readonly systemPrompt: string;
  readonly endpointUrl?: string | null;
  readonly allowedServers: readonly string[];
  readonly skills: readonly string[];
  readonly workspace?: string | null;
  readonly providerCredential?: string;
  readonly registerRemote?: boolean;
}

export interface AgentCreateResult {
  readonly agent: PublicAgentInfo;
  readonly mcpConnection: AgentMcpConnection;
  readonly remoteRegistration?: {
    readonly id?: string;
    readonly status: string;
  };
}

export interface AgentUpdateInput {
  readonly name?: string;
  readonly model?: string;
  readonly systemPrompt?: string;
  readonly endpointUrl?: string | null;
  readonly allowedServers?: readonly string[];
  readonly skills?: readonly string[];
  readonly workspace?: string | null;
  readonly status?: "active" | "paused";
  readonly providerCredential?: string;
  readonly clearCredentials?: boolean;
  readonly rotateToken?: boolean;
}

export interface AgentUpdateResult {
  readonly agent: PublicAgentInfo;
  readonly mcpConnection?: AgentMcpConnection;
}

export interface AgentRunInput {
  readonly prompt: string;
}

export interface AgentRunResult {
  readonly runId: string;
  readonly agentId: string;
  readonly provider: AgentProvider;
  readonly status: "completed" | "queued" | "error";
  readonly output: string;
  readonly remoteRunId?: string;
  readonly at: string;
  readonly durationMs: number;
}

export type AgentAction =
  | { readonly op: "list" }
  | { readonly op: "create"; readonly input: AgentCreateInput }
  | { readonly op: "update"; readonly id: string; readonly input: AgentUpdateInput }
  | { readonly op: "run"; readonly id: string; readonly input: AgentRunInput }
  | { readonly op: "delete"; readonly id: string };

export type AgentActionResult =
  | { readonly agents: readonly PublicAgentInfo[] }
  | AgentCreateResult
  | AgentUpdateResult
  | AgentRunResult
  | { readonly deleted: true; readonly id: string; readonly revokedDeviceId: string | null };

const AgentProviderSchema = z.enum(["cloudflare", "claude", "openai", "custom"]);
const AccountProviderIdSchema = z.enum(["cloudflare", "claude", "openai"]);

const ProviderUpsertBodySchema = z.object({
  apiKey: z.string().max(4096).optional(),
  accountId: z.string().max(128).nullable().optional(),
  endpointUrl: z.string().max(1024).nullable().optional(),
});

const ProviderPairPollBodySchema = z.object({
  flowId: z.string().min(1).max(128),
});

const ProviderPairCompleteBodySchema = z.object({
  flowId: z.string().min(1).max(128),
  code: z.string().min(1).max(4096),
});

const AgentCreateBodySchema = z.object({
  name: z.string().min(1).max(80),
  provider: AgentProviderSchema,
  model: z.string().max(120).optional(),
  systemPrompt: z.string().max(16_000).optional(),
  endpointUrl: z.string().max(1024).nullable().optional(),
  allowedServers: z.array(z.string()).max(128).optional(),
  skills: z.array(z.string().max(128)).max(64).optional(),
  workspace: z.string().max(64).nullable().optional(),
  providerCredential: z.string().max(4096).optional(),
  registerRemote: z.boolean().optional(),
});

const AgentUpdateBodySchema = z.object({
  name: z.string().min(1).max(80).optional(),
  model: z.string().min(1).max(120).optional(),
  systemPrompt: z.string().max(16_000).optional(),
  endpointUrl: z.string().max(1024).nullable().optional(),
  allowedServers: z.array(z.string()).max(128).optional(),
  skills: z.array(z.string().max(128)).max(64).optional(),
  workspace: z.string().max(64).nullable().optional(),
  status: z.enum(["active", "paused"]).optional(),
  providerCredential: z.string().max(4096).optional(),
  clearCredentials: z.boolean().optional(),
  rotateToken: z.boolean().optional(),
});

const AgentRunBodySchema = z.object({
  prompt: z.string().min(1).max(32_000),
});

function defaultModelForProvider(provider: AgentProvider): string {
  if (provider === "claude") return "claude-sonnet-4-5";
  if (provider === "openai") return "gpt-5";
  if (provider === "cloudflare") return "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
  return "custom";
}

export function parseAccountProviderId(raw: string): AccountProviderId {
  const checked = AccountProviderIdSchema.safeParse(raw.trim().toLowerCase());
  if (!checked.success) {
    throw new HttpError(400, `Unsupported provider "${raw}"`);
  }
  return checked.data;
}

export function parseProviderUpsertInput(
  id: AccountProviderId,
  rawBody: unknown,
): ProviderUpsertInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = ProviderUpsertBodySchema.safeParse(rawBody);
  if (!checked.success) {
    throw new HttpError(400, checked.error.issues[0]?.message ?? "Invalid provider payload");
  }
  const rawApiKey = checked.data.apiKey;
  const apiKey = rawApiKey !== undefined ? rawApiKey.trim() : undefined;
  if (apiKey !== undefined && (apiKey.length === 0 || /[\r\n\0]/.test(apiKey))) {
    throw new HttpError(400, "Field 'apiKey' must be a non-empty single-line secret");
  }
  const rawAccountId = checked.data.accountId;
  const accountId =
    rawAccountId === undefined
      ? undefined
      : rawAccountId === null || rawAccountId.trim() === ""
        ? null
        : rawAccountId.trim();
  if (accountId && /[\r\n\0]/.test(accountId)) {
    throw new HttpError(400, "Field 'accountId' contains invalid characters");
  }
  const endpointUrl =
    checked.data.endpointUrl !== undefined
      ? parseOptionalAgentEndpointUrl(checked.data.endpointUrl)
      : undefined;
  if (id !== "cloudflare" && endpointUrl !== undefined && endpointUrl !== null) {
    // Allow optional custom endpoint override if provided, otherwise ignore
  }
  return {
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(endpointUrl !== undefined ? { endpointUrl } : {}),
  };
}

export function parseProviderPairPollInput(rawBody: unknown): { readonly flowId: string } {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = ProviderPairPollBodySchema.safeParse(rawBody);
  if (!checked.success) {
    throw new HttpError(400, "Field 'flowId' must be a non-empty string");
  }
  const flowId = checked.data.flowId.trim();
  if (!flowId || /[\r\n\0]/.test(flowId)) {
    throw new HttpError(400, "Field 'flowId' is invalid");
  }
  return { flowId };
}

export function parseProviderPairCompleteInput(rawBody: unknown): {
  readonly flowId: string;
  readonly code: string;
} {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = ProviderPairCompleteBodySchema.safeParse(rawBody);
  if (!checked.success) {
    const field = checked.error.issues[0]?.path[0];
    if (field === "flowId") {
      throw new HttpError(400, "Field 'flowId' must be a non-empty string");
    }
    throw new HttpError(400, "Field 'code' must be a non-empty authorization code");
  }
  const flowId = checked.data.flowId.trim();
  const code = checked.data.code.trim();
  if (!flowId || /[\r\n\0]/.test(flowId)) {
    throw new HttpError(400, "Field 'flowId' is invalid");
  }
  if (!code || /[\r\n\0]/.test(code)) {
    throw new HttpError(400, "Field 'code' must be a single-line authorization code");
  }
  return { flowId, code };
}

function parseOptionalAgentEndpointUrl(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, "Field 'endpointUrl' must be a valid URL");
  }
  const isLoopback =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new HttpError(400, "Field 'endpointUrl' must use HTTPS");
  }
  return parsed.toString();
}

function parseSkillIds(raw: readonly string[] | undefined): readonly string[] {
  if (!raw) return [];
  const unique = new Set<string>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 128 || /[\0-\x1f\x7f\\]/.test(trimmed) || trimmed.includes("..")) {
      throw new HttpError(400, "Each skill identifier must be a valid relative skill name");
    }
    unique.add(trimmed);
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function parseAgentCreateInput(rawBody: unknown): AgentCreateInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = AgentCreateBodySchema.safeParse(rawBody);
  if (!checked.success) {
    throw new HttpError(400, checked.error.issues[0]?.message ?? "Invalid agent payload");
  }
  const name = checked.data.name.trim();
  if (!name || /[\r\n\0]/.test(name)) {
    throw new HttpError(400, "Field 'name' must be 1..80 printable characters");
  }
  const model = checked.data.model?.trim() || defaultModelForProvider(checked.data.provider);
  const allowedServers = parseOptionalAllowedServers(checked.data.allowedServers ?? []) ?? [];
  const skills = parseSkillIds(checked.data.skills);
  const rawWs = checked.data.workspace?.trim();
  const workspace = rawWs ? parseWorkspaceName(rawWs) : null;
  const endpointUrl = parseOptionalAgentEndpointUrl(checked.data.endpointUrl);
  const credential = checked.data.providerCredential?.trim();
  return {
    name,
    provider: checked.data.provider,
    model,
    systemPrompt: checked.data.systemPrompt ?? "",
    endpointUrl,
    allowedServers,
    skills,
    workspace,
    ...(credential ? { providerCredential: credential } : {}),
    ...(checked.data.registerRemote !== undefined ? { registerRemote: checked.data.registerRemote } : {}),
  };
}

export function parseAgentUpdateInput(rawBody: unknown): AgentUpdateInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = AgentUpdateBodySchema.safeParse(rawBody);
  if (!checked.success) {
    throw new HttpError(400, checked.error.issues[0]?.message ?? "Invalid agent update payload");
  }
  const d = checked.data;
  let name: string | undefined;
  if (d.name !== undefined) {
    name = d.name.trim();
    if (!name || /[\r\n\0]/.test(name)) {
      throw new HttpError(400, "Field 'name' must be 1..80 printable characters");
    }
  }
  const model = d.model !== undefined ? d.model.trim() : undefined;
  if (model !== undefined && (!model || /[\r\n\0]/.test(model))) {
    throw new HttpError(400, "Field 'model' must be 1..120 printable characters");
  }
  const allowedServers =
    d.allowedServers !== undefined ? (parseOptionalAllowedServers(d.allowedServers) ?? []) : undefined;
  const skills = d.skills !== undefined ? parseSkillIds(d.skills) : undefined;
  const workspace =
    d.workspace !== undefined
      ? d.workspace && d.workspace.trim()
        ? parseWorkspaceName(d.workspace.trim())
        : null
      : undefined;
  const endpointUrl =
    d.endpointUrl !== undefined ? parseOptionalAgentEndpointUrl(d.endpointUrl) : undefined;
  const credential = d.providerCredential?.trim();

  return {
    ...(name !== undefined ? { name } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(d.systemPrompt !== undefined ? { systemPrompt: d.systemPrompt } : {}),
    ...(endpointUrl !== undefined ? { endpointUrl } : {}),
    ...(allowedServers !== undefined ? { allowedServers } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(d.status !== undefined ? { status: d.status } : {}),
    ...(credential ? { providerCredential: credential } : {}),
    ...(d.clearCredentials !== undefined ? { clearCredentials: d.clearCredentials } : {}),
    ...(d.rotateToken !== undefined ? { rotateToken: d.rotateToken } : {}),
  };
}

export function parseAgentRunInput(rawBody: unknown): AgentRunInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = AgentRunBodySchema.safeParse(rawBody);
  if (!checked.success) {
    throw new HttpError(400, "Field 'prompt' must be a non-empty string up to 32,000 characters");
  }
  const prompt = checked.data.prompt.trim();
  if (!prompt) {
    throw new HttpError(400, "Field 'prompt' must not be blank");
  }
  return { prompt };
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
