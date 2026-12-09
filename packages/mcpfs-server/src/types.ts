import { z } from "zod";

z.config({ jitless: true });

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

export type SessionKind = "cli" | "oauth" | "web";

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
  readonly ip?: string;
  readonly location?: string;
  readonly userAgent?: string;
  readonly isCurrent?: boolean;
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
const VALID_CODE_RE = /^\d{6}$/;

export const ValidNameSchema = z.string().regex(VALID_NAME_RE);
export const WorkspaceNameSchema = z.string().regex(VALID_WORKSPACE_RE);
export const HeaderNameSchema = z.string().regex(VALID_HEADER_NAME_RE);
export const AuthCodeSchema = z.string().trim().regex(VALID_CODE_RE);

export const AllowedServersSchema = z
  .array(z.string())
  .max(128, "Field 'allowedServers' may list at most 128 servers");

export const ServerUpsertBodySchema = z.object({
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  sync: z.boolean().optional(),
  returnTo: z.string().optional(),
});

export const RpcCallBodySchema = z.object({
  server: z.string().trim().min(1, "Missing required 'server' field"),
  tool: z.string().trim().min(1, "Missing required 'tool' field"),
  arguments: z.record(z.string(), z.unknown()).optional(),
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
    throw new HttpError(400, "Invalid server configuration payload");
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

  let headers: Record<string, string> | undefined;
  if (checked.data.headers !== undefined) {
    headers = {};
    for (const [k, v] of Object.entries(checked.data.headers)) {
      if (!HeaderNameSchema.safeParse(k).success) {
        throw new HttpError(400, `Invalid HTTP header name "${k}"`);
      }
      if (/[\r\n\0]/.test(v)) {
        throw new HttpError(400, `Header "${k}" value contains invalid control characters`);
      }
      headers[k] = v;
    }
  }

  const sync = checked.data.sync ?? true;
  const returnTo =
    checked.data.returnTo === "/mcp_servers" || checked.data.returnTo === "/apps"
      ? "/mcp_servers"
      : undefined;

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
  readonly commit: string | null;
  readonly files: readonly RepoFileEntry[];
  readonly commits: readonly RepoCommitEntry[];
}

export interface RepoFileReadResult {
  readonly path: string;
  readonly size: number;
  readonly isBinary: boolean;
  readonly content: string | null;
  readonly commit: string | null;
}

export interface RepoFileWriteInput {
  readonly path: string;
  readonly content: string;
  readonly message?: string;
}

export interface RepoFileWriteResult {
  readonly path: string;
  readonly size: number;
  readonly commit: string;
  readonly changed: boolean;
}

export interface RepoFileDeleteResult {
  readonly path: string;
  readonly deletedFiles: readonly string[];
  readonly commit: string;
  readonly changed: boolean;
}

export type RepoFileAction =
  | { readonly scope: "skills"; readonly op: "list" }
  | { readonly scope: "skills"; readonly op: "read"; readonly path: string }
  | { readonly scope: "skills"; readonly op: "write"; readonly input: RepoFileWriteInput }
  | { readonly scope: "skills"; readonly op: "delete"; readonly path: string; readonly message?: string }
  | { readonly scope: "workspace"; readonly workspace: string; readonly op: "tree" }
  | { readonly scope: "workspace"; readonly workspace: string; readonly op: "read"; readonly path: string }
  | { readonly scope: "workspace"; readonly workspace: string; readonly op: "write"; readonly input: RepoFileWriteInput }
  | {
      readonly scope: "workspace";
      readonly workspace: string;
      readonly op: "delete";
      readonly path: string;
      readonly message?: string;
    };

export type RepoFileActionResult =
  | SkillsListResult
  | WorkspaceTreeResult
  | RepoFileReadResult
  | RepoFileWriteResult
  | RepoFileDeleteResult;

const RepoFileWriteBodySchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string().max(524_288),
  message: z.string().max(240).optional(),
});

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
  return {
    path: checked.data.path,
    content: checked.data.content,
    ...(trimmedMessage ? { message: trimmedMessage } : {}),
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
