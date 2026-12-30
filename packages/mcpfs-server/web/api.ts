import type { SerializedCatalogEntry } from "../src/account/catalog/types";

export interface AuthenticatedMe {
  readonly authenticated: true;
  readonly username: string;
  readonly deviceId: string;
  readonly email?: string;
  readonly createdAt?: string;
  readonly accountUrl: string;
  readonly mcpUrl: string;
  readonly handoffUrl?: string;
}

export type MeResponse = AuthenticatedMe | { readonly authenticated: false };

export type ServerStatus = "ready" | "needs_sign_in" | "needs_client" | "error";
export type ServerKind = "mcp" | "oauth_api" | "apikey_api" | "local";

export type LocalMcpTransport =
  | { readonly type: "stdio"; readonly command: string; readonly args: readonly string[]; readonly cwd?: string }
  | { readonly type: "unix"; readonly socketPath: string; readonly httpPath?: string }
  | { readonly type: "http"; readonly url: string };

export interface SyncServerFailure {
  readonly server: string;
  readonly url: string;
  readonly error: string;
  readonly errorCode?: string;
  readonly status?: ServerStatus;
}

export interface SyncResponse {
  readonly changed?: boolean;
  readonly failedServers?: readonly SyncServerFailure[];
}

export interface ServerInfo {
  readonly name: string;
  readonly url: string;
  readonly kind?: ServerKind;
  readonly templateId?: string | null;
  readonly hosts?: readonly string[];
  readonly authHeaderName?: string | null;
  readonly localConfig?: LocalMcpTransport;
  readonly hasHeaders: boolean;
  readonly updatedAt: string;
  readonly status?: ServerStatus;
  readonly oauthGeneration?: number;
  readonly hasOAuth?: boolean;
  readonly hasOAuthConfig?: boolean;
  readonly toolsCount?: number;
  readonly lastError?: string | null;
  readonly signInUrl?: string | null;
  readonly curated?: SerializedCatalogEntry;
}

export interface ConnectorTemplateInfo {
  readonly tags?: readonly string[];
  readonly access?: "read" | "write";
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly category:
    | "cloud"
    | "observability"
    | "developer"
    | "ai-data"
    | "productivity"
    | "design"
    | "comms"
    | "finance"
    | "security";
  readonly kind: "oauth_api" | "apikey_api";
  readonly apiOrigin: string;
  readonly hosts: readonly string[];
  readonly reference: string;
  readonly badge: string;
  readonly color: string;
  readonly logoUrl: string;
  readonly description: string;
  readonly toolsCount: number;
  readonly toolNames: readonly string[];
  readonly oauth?: {
    readonly authorizeUrl: string;
    readonly tokenUrl: string;
    readonly consoleUrl: string;
    readonly scopes: readonly string[];
    readonly hasBuiltInClient: boolean;
  };
  readonly apiKey?: {
    readonly helpUrl: string;
    readonly authHeaderName: string;
    readonly authHeaderPrefix: string;
    readonly placeholder: string;
  };
}

export interface ConnectorTemplatesResponse {
  readonly templates: readonly ConnectorTemplateInfo[];
  readonly callbackUrl: string;
}

export type {
  CreateOAuthAppPayload,
  OAuthAppConnectPayload,
  OAuthAppConnectStartResponse,
  OAuthAppConnectionKind,
  OAuthAppConnectionsResponse,
  OAuthAppConnectionStatus,
  OAuthAppConnectionTarget,
  OAuthAppDeleteResponse,
  OAuthAppMutationResponse,
  OAuthAppProviderKey,
  OAuthAppProviderPreset,
  OAuthAppProvidersResponse,
  OAuthAppRedirectUris,
  OAuthAppsListResponse,
  OAuthAppUsage,
  OAuthAppView,
  UpdateOAuthAppPayload,
} from "./oauth-apps-types";

export interface ServersListResponse {
  readonly servers: readonly ServerInfo[];
  readonly lastSync?: { readonly syncedAt?: string } | null;
}

export interface ToolSummary {
  readonly name: string;
  readonly description: string;
}

export interface ServerToolsResponse {
  readonly server: string;
  readonly total: number;
  readonly tools: readonly ToolSummary[];
}

export type SessionKind = "cli" | "oauth" | "web" | "agent";

export interface SessionInfo {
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

export interface UpdateSessionScopePayload {
  readonly allowedServers?: readonly string[] | null;
  readonly allowedSkills?: readonly string[] | null;
  readonly allowedWorkspaces?: readonly string[] | null;
}

export interface UpdateSessionScopeResponse {
  readonly session: SessionInfo;
}

export interface SessionsResponse {
  readonly sessions: readonly SessionInfo[];
}

export interface AuditEntry {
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

export interface AuditResponse {
  readonly calls: readonly AuditEntry[];
}

export interface AuditDetailResponse {
  readonly call: AuditEntry;
}

export interface UpsertServerResponse {
  readonly server?: ServerInfo | string;
  readonly status?: "pending_auth" | "needs_client";
  readonly signInUrl?: string | null;
  readonly flowId?: string;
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

export interface SkillsListResponse {
  readonly repo: string;
  readonly commit: string | null;
  readonly skills: readonly SkillSummary[];
  readonly files: readonly RepoFileEntry[];
  readonly commits: readonly RepoCommitEntry[];
}

export interface WorkspaceLastCommit {
  readonly oid: string;
  readonly message: string;
  readonly timestamp: number;
}

export interface WorkspaceSummary {
  readonly name: string;
  readonly repo: string;
  readonly remote: string;
  readonly createdAt: string;
  readonly lastCommit?: WorkspaceLastCommit | null;
  readonly fileCount?: number;
}

export interface WorkspacesListResponse {
  readonly workspaces: readonly WorkspaceSummary[];
}

export interface WorkspaceExportResponse {
  readonly workspace: string;
  readonly repo: string;
  readonly remote: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly access: "read" | "write";
  readonly cloneUrl: string;
  readonly cloneCommand: string;
}

export interface WorkspaceImportResponse {
  readonly workspace: string;
  readonly repo: string;
  readonly remote: string;
  readonly sourceUrl: string;
  readonly commit: string;
  readonly fileCount: number;
  readonly created: true;
}

export interface SkillImportResponse {
  readonly skill: string;
  readonly sourceUrl: string;
  readonly commit: string;
  readonly fileCount: number;
  readonly files: readonly string[];
}

export type GitConnectionSource = "oauth" | "mcp_server";

export interface GitHubConnectionStatusResponse {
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

export interface GitHubReposListResponse {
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

export interface GitHubRepoInspectResponse {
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

export interface GitLabConnectionStatusResponse extends GitHubConnectionStatusResponse {
  readonly baseUrl: string;
}

export interface GitLabRepoSummary extends GitHubRepoSummary {
  readonly cloneUrl: string;
}

export interface GitLabReposListResponse {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly source?: GitConnectionSource;
  readonly mcpServerName?: string;
  readonly baseUrl: string;
  readonly login?: string;
  readonly repos: readonly GitLabRepoSummary[];
}

export interface GitLabRepoInspectResponse extends GitHubRepoInspectResponse {
  readonly baseUrl: string;
  readonly cloneUrl: string;
}

export interface WorkspaceTreeResponse {
  readonly workspace: string;
  readonly repo: string;
  readonly branch?: string;
  readonly branches?: readonly string[];
  readonly commit: string | null;
  readonly files: readonly RepoFileEntry[];
  readonly commits: readonly RepoCommitEntry[];
}

export interface RepoFileReadResponse {
  readonly path: string;
  readonly size: number;
  readonly isBinary: boolean;
  readonly content: string | null;
  readonly commit: string | null;
  readonly sha256?: string;
}

export interface RepoFileHistoryResponse {
  readonly path: string;
  readonly commit: string | null;
  readonly commits: readonly RepoCommitEntry[];
}

export interface RepoFileWriteResponse {
  readonly path: string;
  readonly size: number;
  readonly commit: string;
  readonly changed: boolean;
  readonly sha256?: string;
}

export interface RepoFileDeleteResponse {
  readonly path: string;
  readonly deletedFiles: readonly string[];
  readonly commit: string;
  readonly changed: boolean;
}

export type AgentProvider = "cloudflare" | "claude" | "openai" | "custom";
export type AccountProviderId = "cloudflare" | "claude" | "openai";
export type ProviderAuthType = "api_key" | "oauth";
export type AgentStatus = "active" | "paused" | "revoked";

export interface ProviderInfo {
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

export interface ProvidersListResponse {
  readonly providers: readonly ProviderInfo[];
}

export interface ProviderUpsertResponse {
  readonly provider: ProviderInfo;
}

export interface OpenAiPairStartResponse {
  readonly flowId: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly intervalSeconds: number;
  readonly expiresAt: string;
}

export type OpenAiPairPollResponse =
  | { readonly status: "pending" }
  | { readonly status: "slow_down"; readonly intervalSeconds: number }
  | { readonly status: "connected"; readonly provider: ProviderInfo };

export interface ClaudePairStartResponse {
  readonly flowId: string;
  readonly authorizeUrl: string;
  readonly expiresAt: string;
}

export interface ClaudePairCompleteResponse {
  readonly status: "connected";
  readonly provider: ProviderInfo;
}

export interface AgentInfo {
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

export interface AgentsListResponse {
  readonly agents: readonly AgentInfo[];
}

export interface AgentMcpConnection {
  readonly url: string;
  readonly token: string;
  readonly deviceId: string;
  readonly expiresAt: string;
}

export interface AgentCreateResponse {
  readonly agent: AgentInfo;
  readonly mcpConnection: AgentMcpConnection;
  readonly remoteRegistration?: {
    readonly id?: string;
    readonly status: string;
  };
}

export interface AgentUpdateResponse {
  readonly agent: AgentInfo;
  readonly mcpConnection?: AgentMcpConnection;
}

export interface AgentRunResponse {
  readonly runId: string;
  readonly agentId: string;
  readonly provider: AgentProvider;
  readonly status: "completed" | "queued" | "error";
  readonly output: string;
  readonly remoteRunId?: string;
  readonly at: string;
  readonly durationMs: number;
}

export interface AuthStartResponse {
  readonly ok: boolean;
  readonly expiresInSeconds: number;
  readonly devCode?: string;
}

export interface AuthCompleteResponse {
  readonly status: "authenticated" | "needs_username";
  readonly username?: string;
  readonly redirectUrl?: string;
  readonly claimToken?: string;
  readonly suggestedUsername?: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function apiRequest<T>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (method !== "GET") {
    headers["X-Requested-With"] = "mcpfs-web";
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const init: RequestInit = {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  const canRetryTransientSocket = method === "GET" || path === "/api/auth/start";
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if (canRetryTransientSocket && err instanceof TypeError) {
      try {
        res = await fetch(path, init);
      } catch {
        throw new Error("Connection interrupted — please check your network and try again.");
      }
    } else if (err instanceof TypeError) {
      throw new Error("Connection interrupted — please check your network and try again.");
    } else {
      throw err;
    }
  }

  const parsed: T = await res.json().catch(() => null);

  if (!res.ok) {
    const message =
      isObjectRecord(parsed) && typeof parsed.error === "string"
        ? parsed.error
        : `Request failed (HTTP ${res.status})`;
    const code =
      isObjectRecord(parsed) && typeof parsed.code === "string" ? parsed.code : undefined;
    throw new ApiError(res.status, message, code);
  }

  return parsed;
}

export function formatRelativeTime(iso: string | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const diffSec = Math.round((Date.now() - ms) / 1000);
  if (diffSec < 15) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function formatExactTimestamp(iso: string | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function formatAuditDeviceLabel(deviceName: string | undefined): string {
  const trimmed = deviceName?.trim() ?? "";
  if (trimmed && !UUID_RE.test(trimmed)) return trimmed;
  return "Removed device";
}

export function summarizeUserAgent(ua: string | undefined): string | null {
  if (!ua) return null;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua)
      ? "Chrome"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua) && !/Chrome\//.test(ua)
          ? "Safari"
          : /curl\//i.test(ua)
            ? "curl"
            : null;
  const os = /Mac OS X|Macintosh/.test(ua)
    ? "macOS"
    : /iPhone|iPad/.test(ua)
      ? "iOS"
      : /Android/.test(ua)
        ? "Android"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : null;
  if (browser && os) return `${browser} · ${os}`;
  if (browser) return browser;
  if (os) return os;
  return ua.length > 48 ? `${ua.slice(0, 48)}…` : ua;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function sanitizeNextPath(raw: string | null): string {
  if (!raw) return "/mcp_servers";
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 4096 ||
    trimmed.startsWith("//") ||
    /[\r\n\0\\]/.test(trimmed)
  ) {
    return "/mcp_servers";
  }
  if (
    trimmed === "/mcp_servers" ||
    trimmed.startsWith("/mcp_servers/") ||
    trimmed.startsWith("/mcp_servers?") ||
    trimmed === "/oauth_apps" ||
    trimmed.startsWith("/oauth_apps/") ||
    trimmed.startsWith("/oauth_apps?") ||
    trimmed === "/agents" ||
    trimmed.startsWith("/agents/") ||
    trimmed.startsWith("/agents?") ||
    trimmed === "/skills" ||
    trimmed.startsWith("/skills/") ||
    trimmed.startsWith("/skills?") ||
    trimmed === "/workspaces" ||
    trimmed.startsWith("/workspaces/") ||
    trimmed.startsWith("/workspaces?") ||
    trimmed.startsWith("/w/") ||
    trimmed === "/access" ||
    trimmed.startsWith("/access?") ||
    trimmed === "/devices" ||
    trimmed.startsWith("/devices?") ||
    trimmed === "/activity" ||
    trimmed.startsWith("/activity/") ||
    trimmed.startsWith("/activity?") ||
    trimmed === "/settings" ||
    trimmed.startsWith("/settings?") ||
    trimmed.startsWith("/oauth/authorize?")
  ) {
    return trimmed;
  }
  return "/mcp_servers";
}
