/**
 * Reuse OAuth or token credentials from an already-connected MCP server
 * (e.g. GitHub MCP server, `github-rest` connector, or GitLab MCP server)
 * so users don't have to authenticate twice to browse & import private repos.
 */

import { z } from "zod";
import { decryptHeaders, decryptJsonEnvelope, resolveMasterKeyMaterial } from "../../secrets.js";
import type { McpfsDurableEnv } from "../../types.js";
import type { RepoGitOpsStorageLike } from "./repo-git-ops.js";

type ServerCredRow = {
  readonly name: string;
  readonly url: string;
  readonly headers_enc: string | null;
  readonly oauth_grant_enc: string | null;
  readonly status: string;
  readonly updated_at: string;
  readonly [key: string]: SqlStorageValue;
};

const StoredOAuthGrantSchema = z.object({
  accessToken: z.string().min(1),
  expiresAtMs: z.number().optional(),
});

const GITHUB_MCP_HOSTS = new Set([
  "api.github.com",
  "api.githubcopilot.com",
  "github.com",
  "www.github.com",
]);

function hasServersTable(storage: RepoGitOpsStorageLike): boolean {
  try {
    const row = storage.sql
      .exec<{ readonly name: string; readonly [key: string]: SqlStorageValue }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'servers'",
      )
      .toArray()[0];
    return Boolean(row);
  } catch {
    return false;
  }
}

function resolveHostname(origin: string): string {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return "localhost";
  }
}

function isGitHubServerUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && GITHUB_MCP_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isGitLabServerUrl(rawUrl: string, gitlabBaseUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const target = new URL(gitlabBaseUrl);
    return parsed.protocol === "https:" && parsed.origin === target.origin;
  } catch {
    return false;
  }
}

function listCandidateServerRows(
  storage: RepoGitOpsStorageLike,
  matcher: (url: string) => boolean,
): ServerCredRow[] {
  if (!hasServersTable(storage)) return [];
  const rows = storage.sql
    .exec<ServerCredRow>(
      `SELECT name, url, headers_enc, oauth_grant_enc, status, updated_at
       FROM servers
       WHERE status = 'ready' AND (oauth_grant_enc IS NOT NULL OR headers_enc IS NOT NULL)
       ORDER BY updated_at DESC`,
    )
    .toArray();
  return rows.filter((row) => matcher(row.url));
}

function extractTokenFromHeaders(
  headers: Record<string, string>,
  provider: "github" | "gitlab",
): string | null {
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim().toLowerCase();
    const val = rawVal.trim();
    if (!val) continue;
    if (key === "authorization") {
      const bearer = /^(?:Bearer|token)\s+(\S+)$/i.exec(val);
      if (bearer?.[1]) return bearer[1];
    }
    if (provider === "gitlab" && key === "private-token") {
      return val;
    }
  }
  return null;
}

export function findConnectedGitHubMcpServer(
  storage: RepoGitOpsStorageLike,
): { readonly serverName: string; readonly updatedAt: string } | null {
  const row = listCandidateServerRows(storage, isGitHubServerUrl)[0];
  if (!row) return null;
  return { serverName: row.name, updatedAt: row.updated_at };
}

export function findConnectedGitLabMcpServer(
  storage: RepoGitOpsStorageLike,
  gitlabBaseUrl: string,
): { readonly serverName: string; readonly updatedAt: string } | null {
  const row = listCandidateServerRows(storage, (url) => isGitLabServerUrl(url, gitlabBaseUrl))[0];
  if (!row) return null;
  return { serverName: row.name, updatedAt: row.updated_at };
}

async function readMcpServerToken(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly provider: "github" | "gitlab";
  readonly matcher: (url: string) => boolean;
}): Promise<{ readonly accessToken: string; readonly serverName: string } | null> {
  const rows = listCandidateServerRows(params.storage, params.matcher);
  if (rows.length === 0) return null;

  const masterKeyMaterial = resolveMasterKeyMaterial(
    params.env.MCPFS_MASTER_KEY,
    resolveHostname(params.selfOrigin),
  );
  const now = Date.now();

  for (const row of rows) {
    if (row.oauth_grant_enc) {
      try {
        const decrypted = await decryptJsonEnvelope({
          envelopeJson: row.oauth_grant_enc,
          purpose: "oauth-grant",
          accountId: params.userId,
          serverName: row.name,
          masterKeyMaterial,
        });
        const parsed = StoredOAuthGrantSchema.safeParse(decrypted);
        if (parsed.success && (!parsed.data.expiresAtMs || parsed.data.expiresAtMs > now + 10_000)) {
          return { accessToken: parsed.data.accessToken, serverName: row.name };
        }
      } catch {
        // Try header credentials or next server
      }
    }
    if (row.headers_enc) {
      try {
        const headers = await decryptHeaders({
          envelopeJson: row.headers_enc,
          accountId: params.userId,
          serverName: row.name,
          masterKeyMaterial,
        });
        const tok = extractTokenFromHeaders(headers, params.provider);
        if (tok) {
          return { accessToken: tok, serverName: row.name };
        }
      } catch {
        // Try next server
      }
    }
  }
  return null;
}

export async function readGitHubTokenFromMcpServer(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
}): Promise<{ readonly accessToken: string; readonly serverName: string } | null> {
  return readMcpServerToken({
    ...params,
    provider: "github",
    matcher: isGitHubServerUrl,
  });
}

export async function readGitLabTokenFromMcpServer(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: McpfsDurableEnv;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly gitlabBaseUrl: string;
}): Promise<{ readonly accessToken: string; readonly serverName: string } | null> {
  return readMcpServerToken({
    storage: params.storage,
    env: params.env,
    userId: params.userId,
    selfOrigin: params.selfOrigin,
    provider: "gitlab",
    matcher: (url) => isGitLabServerUrl(url, params.gitlabBaseUrl),
  });
}
