/**
 * GitHub OAuth connection, repository browsing, branch listing, and
 * folder / SKILL.md discovery for mcpfs workspaces and skills.
 *
 * Security invariants:
 * - GitHub OAuth tokens are encrypted at rest with AES-256-GCM via
 *   `encryptJsonEnvelope` and decrypted only in memory for API / clone calls.
 * - OAuth state tokens are single-use, 10-minute TTL, and cross-checked with
 *   an HttpOnly SameSite=Lax CSRF cookie on the callback endpoint.
 * - All external GitHub API calls enforce explicit timeouts and strict Zod
 *   boundary parsing (zero `as` casts).
 */

import { z } from "zod";
import {
  decryptJsonEnvelope,
  encryptJsonEnvelope,
  resolveMasterKeyMaterial,
} from "../../secrets.js";
import {
  HttpError,
  type GitHubConnectionStatus,
  type GitHubDisconnectResult,
  type GitHubDiscoveredSkill,
  type GitHubOAuthCompleteResult,
  type GitHubOAuthStartResult,
  type GitHubRepoInspectResult,
  type GitHubRepoSummary,
  type GitHubReposListResult,
  type McpfsDurableEnv,
} from "../../types.js";
import { findConnectedGitHubMcpServer, readGitHubTokenFromMcpServer } from "./mcp-token-fallback.js";
import type { RepoGitOpsStorageLike } from "./repo-git-ops.js";

const GITHUB_API_HOST = "api.github.com";
const GITHUB_WEB_HOST = "github.com";
const GITHUB_API_BASE = `https://${GITHUB_API_HOST}`;
const GITHUB_OAUTH_AUTHORIZE = `https://${GITHUB_WEB_HOST}/login/oauth/authorize`;
const GITHUB_OAUTH_TOKEN = `https://${GITHUB_WEB_HOST}/login/oauth/access_token`;
const GITHUB_OAUTH_SCOPE = "repo read:user";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const GITHUB_FETCH_TIMEOUT_MS = 15_000;
const MAX_RETURNED_DIRS = 300;
const IGNORED_DIR_SEGMENTS = new Set([
  ".git",
  ".github",
  "node_modules",
  "target",
  "dist",
  ".next",
  ".nuxt",
  "__pycache__",
  ".venv",
]);

type GitHubConnectionRow = {
  readonly github_user_id: string;
  readonly login: string;
  readonly name: string | null;
  readonly avatar_url: string | null;
  readonly scope: string;
  readonly access_token_enc: string;
  readonly connected_at: string;
  readonly [key: string]: SqlStorageValue;
};

type GitHubOAuthStateRow = {
  readonly state: string;
  readonly return_to: string;
  readonly origin: string;
  readonly created_at_ms: number;
  readonly expires_at_ms: number;
  readonly [key: string]: SqlStorageValue;
};

const GitHubTokenEnvelopeSchema = z.object({
  accessToken: z.string().min(1),
});

const GitHubTokenExchangeSchema = z.object({
  access_token: z.string().min(1).optional(),
  scope: z.string().optional(),
  token_type: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

const GitHubUserSchema = z.object({
  id: z.union([z.number(), z.string()]),
  login: z.string().min(1),
  name: z.string().nullable().optional(),
  avatar_url: z.string().nullable().optional(),
});

const GitHubRepoSchema = z.object({
  full_name: z.string().min(1),
  name: z.string().min(1),
  owner: z.object({ login: z.string().min(1) }),
  description: z.string().nullable().optional(),
  private: z.boolean().optional(),
  default_branch: z.string().min(1).optional(),
  updated_at: z.string().optional(),
  pushed_at: z.string().nullable().optional(),
  html_url: z.string().min(1).optional(),
});

const GitHubReposArraySchema = z.array(GitHubRepoSchema);

const GitHubSearchReposSchema = z.object({
  items: z.array(GitHubRepoSchema),
});

const GitHubBranchSchema = z.object({
  name: z.string().min(1),
});

const GitHubBranchesArraySchema = z.array(GitHubBranchSchema);

const GitHubTreeResponseSchema = z.object({
  truncated: z.boolean().optional(),
  tree: z
    .array(
      z.object({
        path: z.string().optional(),
        type: z.string().optional(),
      }),
    )
    .optional(),
});

const OWNER_REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,100}$/;

function ensureGitHubTables(storage: RepoGitOpsStorageLike): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS github_connection (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      github_user_id TEXT NOT NULL,
      login TEXT NOT NULL,
      name TEXT,
      avatar_url TEXT,
      scope TEXT NOT NULL,
      access_token_enc TEXT NOT NULL,
      connected_at TEXT NOT NULL
    );
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS github_oauth_states (
      state TEXT PRIMARY KEY,
      return_to TEXT NOT NULL,
      origin TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );
  `);
}

function getGitHubOAuthConfig(env: McpfsDurableEnv): {
  readonly configured: boolean;
  readonly clientId: string | null;
  readonly clientSecret: string | null;
} {
  const clientId = env.GITHUB_CLIENT_ID?.trim() || null;
  const clientSecret = env.GITHUB_CLIENT_SECRET?.trim() || null;
  return {
    configured: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
  };
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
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

export function parseGitHubRepoSpec(raw: string): {
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly branch?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HttpError(400, "Missing GitHub repository (expected owner/repo)", undefined, "invalid_repo");
  }

  let pathPart = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new HttpError(400, "Invalid GitHub repository URL", undefined, "invalid_repo");
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== "github.com" && host !== "www.github.com") {
      throw new HttpError(400, "Repository browser currently supports github.com URLs", undefined, "invalid_repo");
    }
    pathPart = parsed.pathname.replace(/^\/+/, "");
  } else if (trimmed.toLowerCase().startsWith("github.com/")) {
    pathPart = trimmed.slice("github.com/".length);
  }

  const segments = pathPart.split("/").filter(Boolean);
  const rawOwner = segments[0] ?? "";
  const rawName = (segments[1] ?? "").replace(/\.git$/i, "");
  if (
    !OWNER_REPO_SEGMENT_RE.test(rawOwner) ||
    !OWNER_REPO_SEGMENT_RE.test(rawName) ||
    rawOwner === "." ||
    rawOwner === ".." ||
    rawName === "." ||
    rawName === ".."
  ) {
    throw new HttpError(
      400,
      "Repository must be in owner/repo format (e.g. leostera/skills)",
      undefined,
      "invalid_repo",
    );
  }

  let branch: string | undefined;
  if ((segments[2] === "tree" || segments[2] === "blob") && segments[3]) {
    branch = decodeURIComponent(segments[3]);
  }

  return {
    owner: rawOwner,
    name: rawName,
    fullName: `${rawOwner}/${rawName}`,
    ...(branch ? { branch } : {}),
  };
}

function buildGitHubHeaders(token: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "mcpfs-github-integration",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchGitHubJson(url: string, token: string | null): Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly body: unknown;
}> {
  const res = await fetch(url, {
    method: "GET",
    headers: buildGitHubHeaders(token),
    redirect: "manual",
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) {
    throw new HttpError(
      502,
      `GitHub API returned unexpected redirect (HTTP ${res.status})`,
      undefined,
      "github_redirect_blocked",
    );
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, ok: res.ok, body };
}

function mapRepoSummary(raw: z.infer<typeof GitHubRepoSchema>): GitHubRepoSummary {
  return {
    fullName: raw.full_name,
    owner: raw.owner.login,
    name: raw.name,
    description: raw.description ?? null,
    isPrivate: Boolean(raw.private),
    defaultBranch: raw.default_branch ?? "main",
    updatedAt: raw.pushed_at ?? raw.updated_at ?? new Date().toISOString(),
    htmlUrl: raw.html_url ?? `https://github.com/${raw.full_name}`,
  };
}

function sanitizeSkillDirName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, 64);
  return cleaned || "skill";
}

export function extractTreeInsights(params: {
  readonly repoName: string;
  readonly entries: readonly { readonly path?: string; readonly type?: string }[];
}): {
  readonly directories: readonly string[];
  readonly skills: readonly GitHubDiscoveredSkill[];
} {
  const dirSet = new Set<string>();
  const skills: GitHubDiscoveredSkill[] = [];

  for (const entry of params.entries) {
    const relPath = entry.path?.trim();
    if (!relPath) continue;
    const parts = relPath.split("/");
    if (parts.some((seg) => IGNORED_DIR_SEGMENTS.has(seg))) continue;

    if (entry.type === "tree") {
      if (dirSet.size < MAX_RETURNED_DIRS) {
        dirSet.add(relPath);
      }
      continue;
    }

    if (entry.type === "blob") {
      const base = parts[parts.length - 1] ?? "";
      if (base.toLowerCase() === "skill.md") {
        const subpath = parts.slice(0, -1).join("/");
        const folderName = parts.length >= 2 ? (parts[parts.length - 2] ?? params.repoName) : params.repoName;
        skills.push({
          name: sanitizeSkillDirName(folderName),
          subpath,
          skillMdPath: relPath,
        });
      }
    }
  }

  const directories = [...dirSet].sort((a, b) => a.localeCompare(b));
  skills.sort((a, b) => a.subpath.localeCompare(b.subpath));
  return { directories, skills };
}

export async function readConnectedGitHubAccessToken(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
}): Promise<string | null> {
  ensureGitHubTables(params.storage);
  const row = params.storage.sql
    .exec<GitHubConnectionRow>(
      "SELECT github_user_id, login, name, avatar_url, scope, access_token_enc, connected_at FROM github_connection WHERE id = 1",
    )
    .toArray()[0];
  if (row) {
    const masterKeyMaterial = resolveMasterKeyMaterial(
      params.env.MCPFS_MASTER_KEY,
      resolveHostnameFromOrigin(params.selfOrigin),
    );
    const decrypted = await decryptJsonEnvelope({
      envelopeJson: row.access_token_enc,
      purpose: "github_oauth",
      accountId: params.userId,
      serverName: "github",
      masterKeyMaterial,
    });
    const parsed = GitHubTokenEnvelopeSchema.safeParse(decrypted);
    if (parsed.success) return parsed.data.accessToken;
  }

  const mcpCred = await readGitHubTokenFromMcpServer(params);
  return mcpCred?.accessToken ?? null;
}

export function getGitHubConnectionStatus(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
}): GitHubConnectionStatus {
  ensureGitHubTables(params.storage);
  const cfg = getGitHubOAuthConfig(params.env);
  const row = params.storage.sql
    .exec<GitHubConnectionRow>(
      "SELECT github_user_id, login, name, avatar_url, scope, access_token_enc, connected_at FROM github_connection WHERE id = 1",
    )
    .toArray()[0];

  if (row) {
    return {
      configured: cfg.configured,
      connected: true,
      source: "oauth",
      login: row.login,
      ...(row.name ? { name: row.name } : {}),
      ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}),
      scope: row.scope,
      connectedAt: row.connected_at,
    };
  }

  const mcpServer = findConnectedGitHubMcpServer(params.storage);
  if (mcpServer) {
    return {
      configured: cfg.configured,
      connected: true,
      source: "mcp_server",
      mcpServerName: mcpServer.serverName,
      connectedAt: mcpServer.updatedAt,
    };
  }

  return { configured: cfg.configured, connected: false };
}

export function startGitHubOAuth(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly returnTo: string;
  readonly origin: string;
  readonly callbackUrl: string;
}): GitHubOAuthStartResult {
  const cfg = getGitHubOAuthConfig(params.env);
  if (!cfg.configured || !cfg.clientId) {
    throw new HttpError(
      503,
      "GitHub OAuth is not configured on this server (missing GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET)",
      undefined,
      "github_not_configured",
    );
  }

  ensureGitHubTables(params.storage);
  const now = Date.now();
  const state = `${params.userId}.${randomHex(24)}`;
  const safeReturnTo = sanitizeReturnPath(params.returnTo);

  params.storage.transactionSync(() => {
    params.storage.sql.exec("DELETE FROM github_oauth_states WHERE expires_at_ms <= ?", now);
    params.storage.sql.exec(
      `INSERT INTO github_oauth_states (state, return_to, origin, created_at_ms, expires_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
      state,
      safeReturnTo,
      params.origin,
      now,
      now + OAUTH_STATE_TTL_MS,
    );
  });

  const authorizeUrl = new URL(GITHUB_OAUTH_AUTHORIZE);
  authorizeUrl.searchParams.set("client_id", cfg.clientId);
  authorizeUrl.searchParams.set("redirect_uri", params.callbackUrl);
  authorizeUrl.searchParams.set("scope", GITHUB_OAUTH_SCOPE);
  authorizeUrl.searchParams.set("state", state);

  return {
    authorizeUrl: authorizeUrl.toString(),
    state,
  };
}

export async function completeGitHubOAuth(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly state: string;
  readonly code: string;
  readonly callbackUrl: string;
}): Promise<GitHubOAuthCompleteResult> {
  const cfg = getGitHubOAuthConfig(params.env);
  if (!cfg.configured || !cfg.clientId || !cfg.clientSecret) {
    throw new HttpError(503, "GitHub OAuth is not configured", undefined, "github_not_configured");
  }

  ensureGitHubTables(params.storage);
  const now = Date.now();

  const stateRow = params.storage.transactionSync(() => {
    const found = params.storage.sql
      .exec<GitHubOAuthStateRow>(
        "SELECT state, return_to, origin, created_at_ms, expires_at_ms FROM github_oauth_states WHERE state = ?",
        params.state,
      )
      .toArray()[0];
    if (found) {
      params.storage.sql.exec("DELETE FROM github_oauth_states WHERE state = ?", params.state);
    }
    params.storage.sql.exec("DELETE FROM github_oauth_states WHERE expires_at_ms <= ?", now);
    return found;
  });

  if (!stateRow || stateRow.expires_at_ms <= now) {
    throw new HttpError(400, "GitHub sign-in expired or invalid; try connecting again", undefined, "invalid_oauth_state");
  }

  const tokenRes = await fetch(GITHUB_OAUTH_TOKEN, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "mcpfs-github-integration",
    },
    body: JSON.stringify({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code: params.code,
      redirect_uri: params.callbackUrl,
    }),
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
  });

  if (!tokenRes.ok) {
    throw new HttpError(502, `GitHub token exchange failed (HTTP ${tokenRes.status})`, undefined, "github_oauth_failed");
  }

  const tokenJson = GitHubTokenExchangeSchema.safeParse(await tokenRes.json());
  if (!tokenJson.success || !tokenJson.data.access_token) {
    const reason = tokenJson.success ? tokenJson.data.error_description ?? tokenJson.data.error : "invalid_response";
    throw new HttpError(502, `GitHub sign-in rejected: ${reason ?? "unknown error"}`, undefined, "github_oauth_failed");
  }

  const accessToken = tokenJson.data.access_token;
  const scope = tokenJson.data.scope ?? GITHUB_OAUTH_SCOPE;

  const userRes = await fetchGitHubJson(`${GITHUB_API_BASE}/user`, accessToken);
  if (!userRes.ok) {
    throw new HttpError(502, `Failed to read GitHub profile (HTTP ${userRes.status})`, undefined, "github_api_failed");
  }
  const userParsed = GitHubUserSchema.safeParse(userRes.body);
  if (!userParsed.success) {
    throw new HttpError(502, "Unexpected GitHub user profile response", undefined, "github_api_failed");
  }

  const masterKeyMaterial = resolveMasterKeyMaterial(
    params.env.MCPFS_MASTER_KEY,
    resolveHostnameFromOrigin(params.selfOrigin),
  );
  const accessTokenEnc = await encryptJsonEnvelope({
    payload: { accessToken },
    purpose: "github_oauth",
    accountId: params.userId,
    serverName: "github",
    masterKeyMaterial,
  });

  const connectedAt = new Date().toISOString();
  params.storage.sql.exec(
    `INSERT INTO github_connection (id, github_user_id, login, name, avatar_url, scope, access_token_enc, connected_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       github_user_id = excluded.github_user_id,
       login = excluded.login,
       name = excluded.name,
       avatar_url = excluded.avatar_url,
       scope = excluded.scope,
       access_token_enc = excluded.access_token_enc,
       connected_at = excluded.connected_at`,
    String(userParsed.data.id),
    userParsed.data.login,
    userParsed.data.name ?? null,
    userParsed.data.avatar_url ?? null,
    scope,
    accessTokenEnc,
    connectedAt,
  );

  return {
    login: userParsed.data.login,
    returnOrigin: stateRow.origin,
    returnTo: stateRow.return_to,
  };
}

export function disconnectGitHub(params: {
  readonly storage: RepoGitOpsStorageLike;
}): GitHubDisconnectResult {
  ensureGitHubTables(params.storage);
  params.storage.transactionSync(() => {
    params.storage.sql.exec("DELETE FROM github_connection");
    params.storage.sql.exec("DELETE FROM github_oauth_states");
  });
  return { disconnected: true };
}

export async function listConnectedGitHubRepos(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly query?: string;
  readonly page?: number;
}): Promise<GitHubReposListResult> {
  const status = getGitHubConnectionStatus({ storage: params.storage, env: params.env });
  if (!status.connected) {
    return { configured: status.configured, connected: false, repos: [] };
  }

  const token = await readConnectedGitHubAccessToken({
    storage: params.storage,
    env: params.env,
    userId: params.userId,
    selfOrigin: params.selfOrigin,
  });
  if (!token) {
    return { configured: status.configured, connected: false, repos: [] };
  }

  const page = Math.max(1, Math.min(10, Math.floor(params.page ?? 1)));
  const q = params.query?.trim() ?? "";

  if (q.length > 0 && status.login) {
    const searchUrl = new URL(`${GITHUB_API_BASE}/search/repositories`);
    searchUrl.searchParams.set("q", `${q} user:${status.login}`);
    searchUrl.searchParams.set("sort", "updated");
    searchUrl.searchParams.set("per_page", "30");
    searchUrl.searchParams.set("page", String(page));
    const searchRes = await fetchGitHubJson(searchUrl.toString(), token);
    if (searchRes.ok) {
      const parsed = GitHubSearchReposSchema.safeParse(searchRes.body);
      if (parsed.success) {
        return {
          configured: status.configured,
          connected: true,
          ...(status.source ? { source: status.source } : {}),
          ...(status.mcpServerName ? { mcpServerName: status.mcpServerName } : {}),
          login: status.login,
          repos: parsed.data.items.map(mapRepoSummary),
        };
      }
    }
  }

  const listUrl = new URL(`${GITHUB_API_BASE}/user/repos`);
  listUrl.searchParams.set("affiliation", "owner,collaborator,organization_member");
  listUrl.searchParams.set("sort", "pushed");
  listUrl.searchParams.set("direction", "desc");
  listUrl.searchParams.set("per_page", "50");
  listUrl.searchParams.set("page", String(page));

  const res = await fetchGitHubJson(listUrl.toString(), token);
  if (res.status === 401) {
    throw new HttpError(401, "GitHub authorization expired; reconnect GitHub", undefined, "github_reauth_required");
  }
  if (!res.ok) {
    throw new HttpError(502, `GitHub API returned HTTP ${res.status}`, undefined, "github_api_failed");
  }

  const parsed = GitHubReposArraySchema.safeParse(res.body);
  if (!parsed.success) {
    throw new HttpError(502, "Unexpected GitHub repositories response", undefined, "github_api_failed");
  }

  const lowerQ = q.toLowerCase();
  const filtered = lowerQ
    ? parsed.data.filter(
        (r) =>
          r.full_name.toLowerCase().includes(lowerQ) ||
          (r.description ?? "").toLowerCase().includes(lowerQ),
      )
    : parsed.data;

  return {
    configured: status.configured,
    connected: true,
    ...(status.source ? { source: status.source } : {}),
    ...(status.mcpServerName ? { mcpServerName: status.mcpServerName } : {}),
    ...(status.login ? { login: status.login } : {}),
    repos: filtered.map(mapRepoSummary),
  };
}

export async function inspectGitHubRepo(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly repo: string;
  readonly branch?: string;
}): Promise<GitHubRepoInspectResult> {
  const spec = parseGitHubRepoSpec(params.repo);
  const token = await readConnectedGitHubAccessToken({
    storage: params.storage,
    env: params.env,
    userId: params.userId,
    selfOrigin: params.selfOrigin,
  });

  const baseRepoUrl = `${GITHUB_API_BASE}/repos/${encodeURIComponent(spec.owner)}/${encodeURIComponent(spec.name)}`;
  const [repoRes, branchesRes] = await Promise.all([
    fetchGitHubJson(baseRepoUrl, token),
    fetchGitHubJson(`${baseRepoUrl}/branches?per_page=60`, token),
  ]);

  if (repoRes.status === 404) {
    throw new HttpError(
      404,
      token
        ? `Repository "${spec.fullName}" not found or inaccessible`
        : `Repository "${spec.fullName}" not found (connect GitHub if it is private)`,
      undefined,
      "github_repo_not_found",
    );
  }
  if (repoRes.status === 403) {
    throw new HttpError(
      429,
      token
        ? "GitHub API rate limit exceeded; retry shortly"
        : "GitHub API rate limit reached; connect GitHub for higher limits",
      undefined,
      "github_rate_limited",
    );
  }
  if (!repoRes.ok) {
    throw new HttpError(502, `GitHub API returned HTTP ${repoRes.status}`, undefined, "github_api_failed");
  }

  const parsedRepo = GitHubRepoSchema.safeParse(repoRes.body);
  if (!parsedRepo.success) {
    throw new HttpError(502, "Unexpected GitHub repository response", undefined, "github_api_failed");
  }

  const defaultBranch = parsedRepo.data.default_branch ?? "main";
  const parsedBranches = branchesRes.ok ? GitHubBranchesArraySchema.safeParse(branchesRes.body) : null;
  const branches =
    parsedBranches && parsedBranches.success && parsedBranches.data.length > 0
      ? parsedBranches.data.map((b) => b.name)
      : [defaultBranch];

  const activeBranch = params.branch?.trim() || spec.branch || defaultBranch;

  const treeRes = await fetchGitHubJson(
    `${baseRepoUrl}/git/trees/${encodeURIComponent(activeBranch)}?recursive=1`,
    token,
  );

  let directories: readonly string[] = [];
  let skills: readonly GitHubDiscoveredSkill[] = [];
  let truncated = false;

  if (treeRes.ok) {
    const parsedTree = GitHubTreeResponseSchema.safeParse(treeRes.body);
    if (parsedTree.success) {
      truncated = Boolean(parsedTree.data.truncated);
      const insights = extractTreeInsights({
        repoName: parsedRepo.data.name,
        entries: parsedTree.data.tree ?? [],
      });
      directories = insights.directories;
      skills = insights.skills;
    }
  }

  return {
    fullName: parsedRepo.data.full_name,
    owner: parsedRepo.data.owner.login,
    name: parsedRepo.data.name,
    description: parsedRepo.data.description ?? null,
    isPrivate: Boolean(parsedRepo.data.private),
    defaultBranch,
    branch: activeBranch,
    branches,
    directories,
    skills,
    truncated,
  };
}
