/**
 * GitLab OAuth 2.0 (with PKCE S256 & automatic token refresh), project browsing,
 * branch listing, and folder / SKILL.md discovery for mcpfs workspaces and skills.
 *
 * Supports both GitLab.com and self-hosted GitLab instances via optional `GITLAB_BASE_URL`.
 *
 * Security invariants:
 * - GitLab OAuth access + refresh tokens are encrypted at rest with AES-256-GCM via
 *   `encryptJsonEnvelope` and decrypted only in memory for API / clone calls.
 * - OAuth state tokens + PKCE verifiers are single-use, 10-minute TTL, and cross-checked
 *   with an HttpOnly SameSite=Lax CSRF cookie on the callback endpoint.
 * - `GITLAB_BASE_URL` is strictly validated with `assertSafeExternalUrl` (HTTPS, port 443,
 *   non-private host), and all authenticated GitLab API requests use `redirect: "manual"` with
 *   explicit 3xx rejection.
 * - All external GitLab API calls enforce explicit timeouts and strict Zod boundary parsing.
 */

import { z } from "zod";
import { computePkceS256 } from "../mcp-oauth-as.js";
import { assertSafeExternalUrl } from "../../projection/git-import.js";
import {
  base64UrlEncode,
  decryptJsonEnvelope,
  encryptJsonEnvelope,
  resolveMasterKeyMaterial,
} from "../../secrets.js";
import {
  HttpError,
  type GitHubDiscoveredSkill,
  type GitLabConnectionStatus,
  type GitLabDisconnectResult,
  type GitLabOAuthCompleteResult,
  type GitLabOAuthStartResult,
  type GitLabRepoInspectResult,
  type GitLabRepoSummary,
  type GitLabReposListResult,
  type McpfsDurableEnv,
} from "../../types.js";
import { extractTreeInsights } from "./github.js";
import { findConnectedGitLabMcpServer, readGitLabTokenFromMcpServer } from "./mcp-token-fallback.js";
import type { RepoGitOpsStorageLike } from "./repo-git-ops.js";

const DEFAULT_GITLAB_BASE_URL = "https://gitlab.com";
const GITLAB_OAUTH_SCOPE = "read_api read_repository read_user";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const GITLAB_FETCH_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_LEAD_MS = 60_000;
const MAX_TREE_PAGES = 5;

const PROJECT_PATH_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,120}$/;

type GitLabConnectionRow = {
  readonly gitlab_user_id: string;
  readonly login: string;
  readonly name: string | null;
  readonly avatar_url: string | null;
  readonly scope: string;
  readonly base_url: string;
  readonly access_token_enc: string;
  readonly expires_at_ms: number | null;
  readonly connected_at: string;
  readonly [key: string]: SqlStorageValue;
};

type GitLabOAuthStateRow = {
  readonly state: string;
  readonly code_verifier: string;
  readonly return_to: string;
  readonly origin: string;
  readonly created_at_ms: number;
  readonly expires_at_ms: number;
  readonly [key: string]: SqlStorageValue;
};

const GitLabTokenEnvelopeSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
});

const GitLabTokenExchangeSchema = z.object({
  access_token: z.string().min(1).optional(),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
  token_type: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

const GitLabUserSchema = z.object({
  id: z.union([z.number(), z.string()]),
  username: z.string().min(1),
  name: z.string().nullable().optional(),
  avatar_url: z.string().nullable().optional(),
});

const GitLabProjectSchema = z.object({
  path_with_namespace: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1).optional(),
  namespace: z
    .object({
      full_path: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
    })
    .optional(),
  description: z.string().nullable().optional(),
  visibility: z.string().optional(),
  default_branch: z.string().nullable().optional(),
  last_activity_at: z.string().optional(),
  web_url: z.string().min(1).optional(),
  http_url_to_repo: z.string().min(1).optional(),
});

const GitLabProjectsArraySchema = z.array(GitLabProjectSchema);

const GitLabBranchSchema = z.object({
  name: z.string().min(1),
});

const GitLabBranchesArraySchema = z.array(GitLabBranchSchema);

const GitLabTreeEntrySchema = z.object({
  path: z.string().optional(),
  type: z.string().optional(),
});

const GitLabTreeArraySchema = z.array(GitLabTreeEntrySchema);

function ensureGitLabTables(storage: RepoGitOpsStorageLike): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS gitlab_connection (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      gitlab_user_id TEXT NOT NULL,
      login TEXT NOT NULL,
      name TEXT,
      avatar_url TEXT,
      scope TEXT NOT NULL,
      base_url TEXT NOT NULL,
      access_token_enc TEXT NOT NULL,
      expires_at_ms INTEGER,
      connected_at TEXT NOT NULL
    );
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS gitlab_oauth_states (
      state TEXT PRIMARY KEY,
      code_verifier TEXT NOT NULL,
      return_to TEXT NOT NULL,
      origin TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );
  `);
}

export function resolveGitLabBaseUrl(env?: Pick<McpfsDurableEnv, "GITLAB_BASE_URL">): string {
  const raw = env?.GITLAB_BASE_URL?.trim();
  if (!raw) return DEFAULT_GITLAB_BASE_URL;
  const normalized = raw.replace(/\/+$/, "");
  const parsed = assertSafeExternalUrl(normalized);
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new HttpError(
      400,
      "GITLAB_BASE_URL must be an HTTPS origin without a path",
      undefined,
      "invalid_gitlab_base_url",
    );
  }
  return parsed.origin;
}

function getGitLabOAuthConfig(env: McpfsDurableEnv): {
  readonly configured: boolean;
  readonly clientId: string | null;
  readonly clientSecret: string | null;
  readonly baseUrl: string;
} {
  const clientId = env.GITLAB_CLIENT_ID?.trim() || null;
  const clientSecret = env.GITLAB_CLIENT_SECRET?.trim() || null;
  const baseUrl = resolveGitLabBaseUrl(env);
  return {
    configured: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
    baseUrl,
  };
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function generatePkceVerifier(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

function sanitizeReturnPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || /[\r\n\0]/.test(trimmed)) {
    return "/workspaces";
  }
  return trimmed;
}

function resolveHostnameFromOrigin(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return "mcpfs.xyz";
  }
}

/**
 * Parse a GitLab project path (`group/project` or nested `group/sub/project`) or
 * GitLab web/clone URL (including `/-/tree/<branch>/<subpath>` and `/-/blob/...`)
 * bound strictly to the configured GitLab host.
 */
export function parseGitLabRepoSpec(
  raw: string,
  baseUrl = DEFAULT_GITLAB_BASE_URL,
): {
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly branch?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HttpError(400, "Missing GitLab project (expected group/project)", undefined, "invalid_repo");
  }

  const baseHost = new URL(baseUrl).hostname.toLowerCase();
  let pathPart = trimmed;

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new HttpError(400, "Invalid GitLab project URL", undefined, "invalid_repo");
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== baseHost && host !== `www.${baseHost}`) {
      throw new HttpError(
        400,
        `GitLab browser is configured for ${baseHost}`,
        undefined,
        "invalid_repo",
      );
    }
    pathPart = parsed.pathname.replace(/^\/+/, "");
  } else if (trimmed.toLowerCase().startsWith(`${baseHost}/`)) {
    pathPart = trimmed.slice(`${baseHost}/`.length);
  }

  const rawSegments = pathPart.split("/").filter(Boolean);
  const dashIdx = rawSegments.indexOf("-");
  const projectSegments = dashIdx >= 0 ? rawSegments.slice(0, dashIdx) : rawSegments;
  const tailSegments = dashIdx >= 0 ? rawSegments.slice(dashIdx + 1) : [];

  if (projectSegments.length < 2 || projectSegments.length > 20) {
    throw new HttpError(
      400,
      "GitLab project must be in group/project format (e.g. my-org/skills)",
      undefined,
      "invalid_repo",
    );
  }

  const normalizedSegments = projectSegments.map((seg, idx) =>
    idx === projectSegments.length - 1 ? seg.replace(/\.git$/i, "") : seg,
  );
  for (const seg of normalizedSegments) {
    if (!PROJECT_PATH_SEGMENT_RE.test(seg) || seg === "." || seg === "..") {
      throw new HttpError(
        400,
        "GitLab project path contains invalid segments",
        undefined,
        "invalid_repo",
      );
    }
  }

  const name = normalizedSegments[normalizedSegments.length - 1] ?? "";
  const owner = normalizedSegments.slice(0, -1).join("/");
  const fullName = normalizedSegments.join("/");

  let branch: string | undefined;
  if (
    (tailSegments[0] === "tree" || tailSegments[0] === "blob" || tailSegments[0] === "raw") &&
    tailSegments[1]
  ) {
    try {
      branch = decodeURIComponent(tailSegments[1]);
    } catch {
      branch = tailSegments[1];
    }
  }

  return {
    owner,
    name,
    fullName,
    ...(branch ? { branch } : {}),
  };
}

function buildGitLabHeaders(token: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "mcpfs-gitlab-integration",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchGitLabJson(
  url: string,
  token: string | null,
): Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly body: unknown;
  readonly nextPage: string | null;
}> {
  const res = await fetch(url, {
    method: "GET",
    headers: buildGitLabHeaders(token),
    redirect: "manual",
    signal: AbortSignal.timeout(GITLAB_FETCH_TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) {
    throw new HttpError(
      502,
      `GitLab API returned unexpected redirect (HTTP ${res.status})`,
      undefined,
      "gitlab_redirect_blocked",
    );
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const nextPage = res.headers.get("x-next-page")?.trim() || null;
  return { status: res.status, ok: res.ok, body, nextPage };
}

function mapProjectSummary(
  raw: z.infer<typeof GitLabProjectSchema>,
  baseUrl: string,
): GitLabRepoSummary {
  const fullName = raw.path_with_namespace;
  const slashIdx = fullName.lastIndexOf("/");
  const owner =
    raw.namespace?.full_path ?? (slashIdx > 0 ? fullName.slice(0, slashIdx) : fullName);
  const projectSlug = raw.path ?? (slashIdx > 0 ? fullName.slice(slashIdx + 1) : raw.name);
  const htmlUrl = raw.web_url ?? `${baseUrl}/${fullName}`;
  const cloneUrl = raw.http_url_to_repo ?? `${baseUrl}/${fullName}.git`;

  return {
    fullName,
    owner,
    name: projectSlug,
    description: raw.description ?? null,
    isPrivate: raw.visibility !== "public",
    defaultBranch: raw.default_branch?.trim() || "main",
    updatedAt: raw.last_activity_at ?? new Date().toISOString(),
    htmlUrl,
    cloneUrl,
  };
}

async function refreshGitLabTokenIfNeeded(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly row: GitLabConnectionRow;
  readonly envelope: { readonly accessToken: string; readonly refreshToken?: string };
}): Promise<string> {
  const { row, envelope } = params;
  const now = Date.now();
  const needsRefresh =
    row.expires_at_ms !== null &&
    row.expires_at_ms - TOKEN_REFRESH_LEAD_MS <= now &&
    Boolean(envelope.refreshToken);

  if (!needsRefresh || !envelope.refreshToken) {
    return envelope.accessToken;
  }

  const cfg = getGitLabOAuthConfig(params.env);
  if (!cfg.configured || !cfg.clientId || !cfg.clientSecret || row.base_url !== cfg.baseUrl) {
    return envelope.accessToken;
  }

  const tokenRes = await fetch(`${row.base_url}/oauth/token`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "mcpfs-gitlab-integration",
    },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: "refresh_token",
      refresh_token: envelope.refreshToken,
    }).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(GITLAB_FETCH_TIMEOUT_MS),
  });

  if (tokenRes.status >= 300 && tokenRes.status < 400) {
    throw new HttpError(
      502,
      `GitLab token refresh returned unexpected redirect (HTTP ${tokenRes.status})`,
      undefined,
      "gitlab_redirect_blocked",
    );
  }

  if (!tokenRes.ok) {
    throw new HttpError(
      401,
      "GitLab authorization expired; reconnect GitLab",
      undefined,
      "gitlab_reauth_required",
    );
  }

  const parsed = GitLabTokenExchangeSchema.safeParse(await tokenRes.json().catch(() => null));
  if (!parsed.success || !parsed.data.access_token) {
    throw new HttpError(
      401,
      "GitLab authorization expired; reconnect GitLab",
      undefined,
      "gitlab_reauth_required",
    );
  }

  const nextAccess = parsed.data.access_token;
  const nextRefresh = parsed.data.refresh_token ?? envelope.refreshToken;
  const nextExpiresAtMs = parsed.data.expires_in
    ? Date.now() + parsed.data.expires_in * 1000
    : null;

  const masterKeyMaterial = resolveMasterKeyMaterial(
    params.env.MCPFS_MASTER_KEY,
    resolveHostnameFromOrigin(params.selfOrigin),
  );
  const nextEnc = await encryptJsonEnvelope({
    payload: {
      accessToken: nextAccess,
      ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
    },
    purpose: "gitlab_oauth",
    accountId: params.userId,
    serverName: "gitlab",
    masterKeyMaterial,
  });

  params.storage.sql.exec(
    `UPDATE gitlab_connection
     SET access_token_enc = ?, expires_at_ms = ?, scope = ?
     WHERE id = 1`,
    nextEnc,
    nextExpiresAtMs,
    parsed.data.scope ?? row.scope,
  );

  return nextAccess;
}

export async function readConnectedGitLabAccessToken(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
}): Promise<{ readonly accessToken: string; readonly baseUrl: string } | null> {
  ensureGitLabTables(params.storage);
  const row = params.storage.sql
    .exec<GitLabConnectionRow>(
      "SELECT gitlab_user_id, login, name, avatar_url, scope, base_url, access_token_enc, expires_at_ms, connected_at FROM gitlab_connection WHERE id = 1",
    )
    .toArray()[0];
  if (row) {
    const masterKeyMaterial = resolveMasterKeyMaterial(
      params.env.MCPFS_MASTER_KEY,
      resolveHostnameFromOrigin(params.selfOrigin),
    );
    const decrypted = await decryptJsonEnvelope({
      envelopeJson: row.access_token_enc,
      purpose: "gitlab_oauth",
      accountId: params.userId,
      serverName: "gitlab",
      masterKeyMaterial,
    });
    const parsed = GitLabTokenEnvelopeSchema.safeParse(decrypted);
    if (parsed.success) {
      const accessToken = await refreshGitLabTokenIfNeeded({
        storage: params.storage,
        env: params.env,
        userId: params.userId,
        selfOrigin: params.selfOrigin,
        row,
        envelope: parsed.data,
      });
      return { accessToken, baseUrl: row.base_url };
    }
  }

  const baseUrl = resolveGitLabBaseUrl(params.env);
  const mcpCred = await readGitLabTokenFromMcpServer({
    ...params,
    gitlabBaseUrl: baseUrl,
  });
  return mcpCred ? { accessToken: mcpCred.accessToken, baseUrl } : null;
}

export function getGitLabConnectionStatus(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
}): GitLabConnectionStatus {
  ensureGitLabTables(params.storage);
  const cfg = getGitLabOAuthConfig(params.env);
  const row = params.storage.sql
    .exec<GitLabConnectionRow>(
      "SELECT gitlab_user_id, login, name, avatar_url, scope, base_url, access_token_enc, expires_at_ms, connected_at FROM gitlab_connection WHERE id = 1",
    )
    .toArray()[0];

  if (row) {
    return {
      configured: cfg.configured,
      connected: true,
      source: "oauth",
      baseUrl: row.base_url,
      login: row.login,
      ...(row.name ? { name: row.name } : {}),
      ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}),
      scope: row.scope,
      connectedAt: row.connected_at,
    };
  }

  const mcpServer = findConnectedGitLabMcpServer(params.storage, cfg.baseUrl);
  if (mcpServer) {
    return {
      configured: cfg.configured,
      connected: true,
      source: "mcp_server",
      mcpServerName: mcpServer.serverName,
      baseUrl: cfg.baseUrl,
      connectedAt: mcpServer.updatedAt,
    };
  }

  return { configured: cfg.configured, connected: false, baseUrl: cfg.baseUrl };
}

export async function startGitLabOAuth(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly returnTo: string;
  readonly origin: string;
  readonly callbackUrl: string;
}): Promise<GitLabOAuthStartResult> {
  const cfg = getGitLabOAuthConfig(params.env);
  if (!cfg.configured || !cfg.clientId) {
    throw new HttpError(
      503,
      "GitLab OAuth is not configured on this server (missing GITLAB_CLIENT_ID / GITLAB_CLIENT_SECRET)",
      undefined,
      "gitlab_not_configured",
    );
  }

  ensureGitLabTables(params.storage);
  const now = Date.now();
  const state = `${params.userId}.${randomHex(24)}`;
  const codeVerifier = generatePkceVerifier();
  const codeChallenge = await computePkceS256(codeVerifier);
  const safeReturnTo = sanitizeReturnPath(params.returnTo);

  params.storage.transactionSync(() => {
    params.storage.sql.exec("DELETE FROM gitlab_oauth_states WHERE expires_at_ms <= ?", now);
    params.storage.sql.exec(
      `INSERT INTO gitlab_oauth_states (state, code_verifier, return_to, origin, created_at_ms, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      state,
      codeVerifier,
      safeReturnTo,
      params.origin,
      now,
      now + OAUTH_STATE_TTL_MS,
    );
  });

  const authorizeUrl = new URL(`${cfg.baseUrl}/oauth/authorize`);
  authorizeUrl.searchParams.set("client_id", cfg.clientId);
  authorizeUrl.searchParams.set("redirect_uri", params.callbackUrl);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("scope", GITLAB_OAUTH_SCOPE);
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");

  return {
    authorizeUrl: authorizeUrl.toString(),
    state,
  };
}

export async function completeGitLabOAuth(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly state: string;
  readonly code: string;
  readonly callbackUrl: string;
}): Promise<GitLabOAuthCompleteResult> {
  const cfg = getGitLabOAuthConfig(params.env);
  if (!cfg.configured || !cfg.clientId || !cfg.clientSecret) {
    throw new HttpError(503, "GitLab OAuth is not configured", undefined, "gitlab_not_configured");
  }

  ensureGitLabTables(params.storage);
  const now = Date.now();

  const stateRow = params.storage.transactionSync(() => {
    const found = params.storage.sql
      .exec<GitLabOAuthStateRow>(
        "SELECT state, code_verifier, return_to, origin, created_at_ms, expires_at_ms FROM gitlab_oauth_states WHERE state = ?",
        params.state,
      )
      .toArray()[0];
    if (found) {
      params.storage.sql.exec("DELETE FROM gitlab_oauth_states WHERE state = ?", params.state);
    }
    params.storage.sql.exec("DELETE FROM gitlab_oauth_states WHERE expires_at_ms <= ?", now);
    return found;
  });

  if (!stateRow || stateRow.expires_at_ms <= now) {
    throw new HttpError(
      400,
      "GitLab sign-in expired or invalid; try connecting again",
      undefined,
      "invalid_oauth_state",
    );
  }

  const tokenRes = await fetch(`${cfg.baseUrl}/oauth/token`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "mcpfs-gitlab-integration",
    },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code: params.code,
      grant_type: "authorization_code",
      redirect_uri: params.callbackUrl,
      code_verifier: stateRow.code_verifier,
    }).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(GITLAB_FETCH_TIMEOUT_MS),
  });

  if (tokenRes.status >= 300 && tokenRes.status < 400) {
    throw new HttpError(
      502,
      `GitLab token exchange returned unexpected redirect (HTTP ${tokenRes.status})`,
      undefined,
      "gitlab_redirect_blocked",
    );
  }

  if (!tokenRes.ok) {
    throw new HttpError(
      502,
      `GitLab token exchange failed (HTTP ${tokenRes.status})`,
      undefined,
      "gitlab_oauth_failed",
    );
  }

  const tokenJson = GitLabTokenExchangeSchema.safeParse(await tokenRes.json().catch(() => null));
  if (!tokenJson.success || !tokenJson.data.access_token) {
    const reason = tokenJson.success
      ? (tokenJson.data.error_description ?? tokenJson.data.error)
      : "invalid_response";
    throw new HttpError(
      502,
      `GitLab sign-in rejected: ${reason ?? "unknown error"}`,
      undefined,
      "gitlab_oauth_failed",
    );
  }

  const accessToken = tokenJson.data.access_token;
  const refreshToken = tokenJson.data.refresh_token;
  const expiresAtMs = tokenJson.data.expires_in
    ? Date.now() + tokenJson.data.expires_in * 1000
    : null;
  const scope = tokenJson.data.scope ?? GITLAB_OAUTH_SCOPE;

  const userRes = await fetchGitLabJson(`${cfg.baseUrl}/api/v4/user`, accessToken);
  if (!userRes.ok) {
    throw new HttpError(
      502,
      `Failed to read GitLab profile (HTTP ${userRes.status})`,
      undefined,
      "gitlab_api_failed",
    );
  }
  const userParsed = GitLabUserSchema.safeParse(userRes.body);
  if (!userParsed.success) {
    throw new HttpError(502, "Unexpected GitLab user profile response", undefined, "gitlab_api_failed");
  }

  const masterKeyMaterial = resolveMasterKeyMaterial(
    params.env.MCPFS_MASTER_KEY,
    resolveHostnameFromOrigin(params.selfOrigin),
  );
  const accessTokenEnc = await encryptJsonEnvelope({
    payload: {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
    },
    purpose: "gitlab_oauth",
    accountId: params.userId,
    serverName: "gitlab",
    masterKeyMaterial,
  });

  const connectedAt = new Date().toISOString();
  params.storage.sql.exec(
    `INSERT INTO gitlab_connection (
       id, gitlab_user_id, login, name, avatar_url, scope, base_url, access_token_enc, expires_at_ms, connected_at
     )
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       gitlab_user_id = excluded.gitlab_user_id,
       login = excluded.login,
       name = excluded.name,
       avatar_url = excluded.avatar_url,
       scope = excluded.scope,
       base_url = excluded.base_url,
       access_token_enc = excluded.access_token_enc,
       expires_at_ms = excluded.expires_at_ms,
       connected_at = excluded.connected_at`,
    String(userParsed.data.id),
    userParsed.data.username,
    userParsed.data.name ?? null,
    userParsed.data.avatar_url ?? null,
    scope,
    cfg.baseUrl,
    accessTokenEnc,
    expiresAtMs,
    connectedAt,
  );

  return {
    login: userParsed.data.username,
    returnOrigin: stateRow.origin,
    returnTo: stateRow.return_to,
  };
}

export function disconnectGitLab(params: {
  readonly storage: RepoGitOpsStorageLike;
}): GitLabDisconnectResult {
  ensureGitLabTables(params.storage);
  params.storage.transactionSync(() => {
    params.storage.sql.exec("DELETE FROM gitlab_connection");
    params.storage.sql.exec("DELETE FROM gitlab_oauth_states");
  });
  return { disconnected: true };
}

export async function listConnectedGitLabRepos(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly query?: string;
  readonly page?: number;
}): Promise<GitLabReposListResult> {
  const status = getGitLabConnectionStatus({ storage: params.storage, env: params.env });
  if (!status.connected) {
    return {
      configured: status.configured,
      connected: false,
      baseUrl: status.baseUrl,
      repos: [],
    };
  }

  const cred = await readConnectedGitLabAccessToken({
    storage: params.storage,
    env: params.env,
    userId: params.userId,
    selfOrigin: params.selfOrigin,
  });
  if (!cred) {
    return {
      configured: status.configured,
      connected: false,
      baseUrl: status.baseUrl,
      repos: [],
    };
  }

  const page = Math.max(1, Math.min(10, Math.floor(params.page ?? 1)));
  const q = params.query?.trim() ?? "";

  const listUrl = new URL(`${cred.baseUrl}/api/v4/projects`);
  listUrl.searchParams.set("membership", "true");
  listUrl.searchParams.set("min_access_level", "10");
  listUrl.searchParams.set("order_by", "last_activity_at");
  listUrl.searchParams.set("sort", "desc");
  listUrl.searchParams.set("simple", "true");
  listUrl.searchParams.set("per_page", "50");
  listUrl.searchParams.set("page", String(page));
  if (q.length > 0) {
    listUrl.searchParams.set("search", q);
  }

  const res = await fetchGitLabJson(listUrl.toString(), cred.accessToken);
  if (res.status === 401) {
    throw new HttpError(
      401,
      "GitLab authorization expired; reconnect GitLab",
      undefined,
      "gitlab_reauth_required",
    );
  }
  if (!res.ok) {
    throw new HttpError(502, `GitLab API returned HTTP ${res.status}`, undefined, "gitlab_api_failed");
  }

  const parsed = GitLabProjectsArraySchema.safeParse(res.body);
  if (!parsed.success) {
    throw new HttpError(502, "Unexpected GitLab projects response", undefined, "gitlab_api_failed");
  }

  return {
    configured: status.configured,
    connected: true,
    ...(status.source ? { source: status.source } : {}),
    ...(status.mcpServerName ? { mcpServerName: status.mcpServerName } : {}),
    baseUrl: cred.baseUrl,
    ...(status.login ? { login: status.login } : {}),
    repos: parsed.data.map((p) => mapProjectSummary(p, cred.baseUrl)),
  };
}

export async function inspectGitLabRepo(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly repo: string;
  readonly branch?: string;
}): Promise<GitLabRepoInspectResult> {
  const cred = await readConnectedGitLabAccessToken({
    storage: params.storage,
    env: params.env,
    userId: params.userId,
    selfOrigin: params.selfOrigin,
  });
  const baseUrl = cred?.baseUrl ?? resolveGitLabBaseUrl(params.env);
  const token = cred?.accessToken ?? null;
  const spec = parseGitLabRepoSpec(params.repo, baseUrl);
  const encodedPath = encodeURIComponent(spec.fullName);
  const projectApiBase = `${baseUrl}/api/v4/projects/${encodedPath}`;

  const [repoRes, branchesRes] = await Promise.all([
    fetchGitLabJson(projectApiBase, token),
    fetchGitLabJson(`${projectApiBase}/repository/branches?per_page=60`, token),
  ]);

  if (repoRes.status === 404) {
    throw new HttpError(
      404,
      token
        ? `Project "${spec.fullName}" not found or inaccessible`
        : `Project "${spec.fullName}" not found (connect GitLab if it is private)`,
      undefined,
      "gitlab_repo_not_found",
    );
  }
  if (repoRes.status === 401) {
    throw new HttpError(
      401,
      "GitLab authorization expired; reconnect GitLab",
      undefined,
      "gitlab_reauth_required",
    );
  }
  if (repoRes.status === 429) {
    throw new HttpError(
      429,
      "GitLab API rate limit exceeded; retry shortly",
      undefined,
      "gitlab_rate_limited",
    );
  }
  if (!repoRes.ok) {
    throw new HttpError(502, `GitLab API returned HTTP ${repoRes.status}`, undefined, "gitlab_api_failed");
  }

  const parsedRepo = GitLabProjectSchema.safeParse(repoRes.body);
  if (!parsedRepo.success) {
    throw new HttpError(502, "Unexpected GitLab project response", undefined, "gitlab_api_failed");
  }

  const summary = mapProjectSummary(parsedRepo.data, baseUrl);
  const parsedBranches = branchesRes.ok ? GitLabBranchesArraySchema.safeParse(branchesRes.body) : null;
  const branches =
    parsedBranches && parsedBranches.success && parsedBranches.data.length > 0
      ? parsedBranches.data.map((b) => b.name)
      : [summary.defaultBranch];

  const activeBranch = params.branch?.trim() || spec.branch || summary.defaultBranch;

  const allEntries: Array<{ readonly path?: string; readonly type?: string }> = [];
  let truncated = false;
  let currentPage = "1";

  for (let pageIdx = 0; pageIdx < MAX_TREE_PAGES; pageIdx++) {
    const treeUrl = new URL(`${projectApiBase}/repository/tree`);
    treeUrl.searchParams.set("recursive", "true");
    treeUrl.searchParams.set("per_page", "100");
    treeUrl.searchParams.set("page", currentPage);
    treeUrl.searchParams.set("ref", activeBranch);

    const treeRes = await fetchGitLabJson(treeUrl.toString(), token);
    if (!treeRes.ok) break;
    const parsedTree = GitLabTreeArraySchema.safeParse(treeRes.body);
    if (!parsedTree.success) break;

    allEntries.push(...parsedTree.data);
    if (!treeRes.nextPage) break;
    if (pageIdx === MAX_TREE_PAGES - 1) {
      truncated = true;
      break;
    }
    currentPage = treeRes.nextPage;
  }

  const insights = extractTreeInsights({
    repoName: summary.name,
    entries: allEntries,
  });

  const skills: readonly GitHubDiscoveredSkill[] = insights.skills;

  return {
    fullName: summary.fullName,
    owner: summary.owner,
    name: summary.name,
    description: summary.description,
    isPrivate: summary.isPrivate,
    defaultBranch: summary.defaultBranch,
    branch: activeBranch,
    branches,
    directories: insights.directories,
    skills,
    truncated,
    baseUrl,
    cloneUrl: summary.cloneUrl,
  };
}
