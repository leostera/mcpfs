import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import { SESSION_COOKIE_NAME } from "../../src/account/web-auth.js";
import { handleWorkerRequest, type AccountStub } from "../../src/index.js";
import {
  buildRepoFileCacheUrl,
  buildRepoSummaryCacheUrl,
  buildSkillsListCacheUrl,
  buildWorkspaceTreeCacheUrl,
  normalizeCommitHint,
  prewarmCachedRepoFiles,
  readCachedRepoFile,
  readCachedRepoSummary,
  readCachedSkillsList,
  readCachedWorkspaceTree,
  RepoReadTokenCache,
  writeCachedRepoFile,
  writeCachedRepoSummary,
  writeCachedSkillsList,
  writeCachedWorkspaceTree,
  type ArtifactsCacheContext,
  type ArtifactsEdgeCacheLike,
} from "../../src/projection/artifacts-cache.js";
import { generateDeviceToken } from "../../src/secrets.js";
import type { ListWorkspacesOptions, RepoFileAction } from "../../src/types.js";

function createInMemoryEdgeCache(): {
  readonly cache: ArtifactsEdgeCacheLike;
  readonly entries: Map<string, string>;
  readonly hits: () => number;
} {
  const entries = new Map<string, string>();
  let hitCount = 0;
  return {
    entries,
    hits: () => hitCount,
    cache: {
      async match(req: Request): Promise<Response | undefined> {
        const body = entries.get(req.url);
        if (body === undefined) return undefined;
        hitCount++;
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      },
      async put(req: Request, res: Response): Promise<void> {
        entries.set(req.url, await res.text());
      },
    },
  };
}

describe("Artifacts commit-SHA cache (Workers Cache API + read token cache)", () => {
  const commitA = "a".repeat(40);
  const commitB = "b".repeat(40);

  it("validates commit hints and builds repo+commit scoped immutable cache URLs", () => {
    expect(normalizeCommitHint(commitA)).toBe(commitA);
    expect(normalizeCommitHint("ABCDEF0123456789abcdef0123456789ABCDEF01")).toBe(
      "abcdef0123456789abcdef0123456789abcdef01",
    );
    expect(normalizeCommitHint("not-a-sha")).toBeUndefined();
    expect(normalizeCommitHint(null)).toBeUndefined();

    expect(buildRepoSummaryCacheUrl("u-abc-ws-notes", commitA)).toContain(`/u-abc-ws-notes/${commitA}/summary`);
    expect(buildSkillsListCacheUrl("u-abc-skills", commitA)).toContain(`/u-abc-skills/${commitA}/skills`);
    expect(buildWorkspaceTreeCacheUrl("u-abc-ws-notes", commitA)).toContain(`/u-abc-ws-notes/${commitA}/tree`);
    expect(buildRepoFileCacheUrl("u-abc-ws-notes", commitA, "dir/hello.md")).toContain(
      `/u-abc-ws-notes/${commitA}/file/dir%2Fhello.md`,
    );
  });

  it("caches, deduplicates, refreshes near expiry, and invalidates DO read tokens in memory", async () => {
    const cache = new RepoReadTokenCache();
    let mintCalls = 0;
    const baseMs = Date.parse("2026-12-10T10:00:00.000Z");

    const mint = async () => {
      mintCalls++;
      return {
        remote: "https://artifacts.example/u-alice-skills.git",
        token: `tok-${mintCalls}`,
        expiresAt: new Date(baseMs + 3600_000).toISOString(),
      };
    };

    // Concurrent calls deduplicate to 1 mint
    const [first, second] = await Promise.all([
      cache.getOrMint("u-alice-skills", mint, baseMs),
      cache.getOrMint("u-alice-skills", mint, baseMs),
    ]);
    expect(mintCalls).toBe(1);
    expect(first.token).toBe("tok-1");
    expect(second.token).toBe("tok-1");

    // Reuses cached token 50 minutes later (10 min left > 5 min lead)
    const reused = await cache.getOrMint("u-alice-skills", mint, baseMs + 50 * 60_000);
    expect(mintCalls).toBe(1);
    expect(reused.token).toBe("tok-1");

    // Refreshes automatically when within 5 minutes of expiry
    const refreshed = await cache.getOrMint("u-alice-skills", mint, baseMs + 56 * 60_000);
    expect(mintCalls).toBe(2);
    expect(refreshed.token).toBe("tok-2");

    // Explicit invalidation forces a fresh mint
    cache.invalidate("u-alice-skills");
    const afterInvalidate = await cache.getOrMint("u-alice-skills", mint, baseMs + 56 * 60_000);
    expect(mintCalls).toBe(3);
    expect(afterInvalidate.token).toBe("tok-3");
  });

  it("caches summary, skills, workspace tree, and pre-warmed files by commit OID with zero cross-commit staleness", async () => {
    const { cache, hits } = createInMemoryEdgeCache();
    const pending: Promise<unknown>[] = [];
    const ctx: ArtifactsCacheContext = {
      edgeCache: cache,
      waitUntil: (p) => {
        pending.push(p);
      },
    };

    writeCachedRepoSummary(ctx, "u-alice-ws-notes", commitA, {
      lastCommit: { oid: commitA, message: "init", timestamp: 1700000000000 },
      fileCount: 3,
    });
    writeCachedSkillsList(ctx, "u-alice-skills", commitA, {
      repo: "u-alice-skills",
      commit: commitA,
      skills: [],
      files: [],
      commits: [],
    });
    writeCachedWorkspaceTree(ctx, "u-alice-ws-notes", commitA, {
      workspace: "notes",
      repo: "u-alice-ws-notes",
      commit: commitA,
      files: [],
      commits: [],
    });
    prewarmCachedRepoFiles(ctx, "u-alice-ws-notes", commitA, [
      {
        path: "README.md",
        size: 11,
        isBinary: false,
        content: "# Workspace",
        sha256: "c".repeat(64),
        commit: commitA,
      },
    ]);
    writeCachedRepoFile(ctx, "u-alice-ws-notes", commitA, "oversized.bin", {
      path: "oversized.bin",
      size: 512 * 1024,
      isBinary: true,
      content: null,
      sha256: "d".repeat(64),
      commit: commitA,
    });
    await Promise.all(pending);

    expect(await readCachedRepoSummary(ctx, "u-alice-ws-notes", commitA)).toEqual({
      lastCommit: { oid: commitA, message: "init", timestamp: 1700000000000 },
      fileCount: 3,
    });
    expect(await readCachedSkillsList(ctx, "u-alice-skills", commitA)).not.toBeNull();
    expect(await readCachedWorkspaceTree(ctx, "u-alice-ws-notes", commitA)).not.toBeNull();
    const readmeHit = await readCachedRepoFile(ctx, "u-alice-ws-notes", commitA, "README.md");
    expect(readmeHit?.content).toBe("# Workspace");
    expect(hits()).toBe(4);

    // Oversized files are not cached
    expect(await readCachedRepoFile(ctx, "u-alice-ws-notes", commitA, "oversized.bin")).toBeNull();

    // New commit OID misses cleanly (zero stale reads after push!)
    expect(await readCachedRepoSummary(ctx, "u-alice-ws-notes", commitB)).toBeNull();
    expect(await readCachedWorkspaceTree(ctx, "u-alice-ws-notes", commitB)).toBeNull();
    expect(await readCachedRepoFile(ctx, "u-alice-ws-notes", commitB, "README.md")).toBeNull();
  });

  it("passes commit hints on REST file reads and avoids redundant summary/token work on web & MCP resources/list", async () => {
    const webToken = generateDeviceToken("alice");
    const devToken = generateDeviceToken("alice");
    const listWorkspacesCalls: (ListWorkspacesOptions | undefined)[] = [];
    const repoFileCalls: RepoFileAction[] = [];

    const stub: AccountStub = {
      login: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      verifyDeviceToken: vi.fn(async (tok: string) => {
        if (tok === webToken) return { deviceId: "web-1", deviceName: "Browser", userId: "alice" };
        if (tok === devToken) return { deviceId: "dev-1", deviceName: "CLI", userId: "alice" };
        return null;
      }),
      listSessions: vi.fn(async () => ({ sessions: [] })),
      mcpOAuthCode: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      webHandoff: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      revokeSession: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      revokeAllSessions: vi.fn(async () => ({ revoked: 0 })),
      bootstrap: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      listServers: vi.fn(async () => ({ servers: [], lastSync: null })),
      upsertServer: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      deleteServer: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      setServerOAuthClient: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      prepareServerSignIn: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      getOAuthFlowStatus: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      openOAuthFlow: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      completeOAuthFlow: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      syncNow: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      enqueueSync: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      getSyncOperation: vi.fn(async () => ({ status: "not_found" as const })),
      listWorkspaces: vi.fn(async (_userId: string, options?: ListWorkspacesOptions) => {
        listWorkspacesCalls.push(options);
        return {
          ok: true as const,
          value: [
            {
              name: "notes",
              repo: "u-alice-ws-notes",
              remote: "https://r/notes",
              token: "",
              expiresAt: "",
              createdAt: "2026-12-10T00:00:00.000Z",
            },
          ],
        };
      }),
      ensureWorkspace: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      deleteWorkspace: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      repoFiles: vi.fn(async (_userId: string, action: RepoFileAction) => {
        repoFileCalls.push(action);
        if (action.op === "list") {
          return {
            ok: true as const,
            value: { repo: "u-alice-skills", commit: commitA, skills: [], files: [], commits: [] },
          };
        }
        if (action.op === "tree") {
          return {
            ok: true as const,
            value: {
              workspace: action.workspace,
              repo: "u-alice-ws-notes",
              commit: commitA,
              files: [],
              commits: [],
            },
          };
        }
        if (action.op === "history") {
          return {
            ok: true as const,
            value: {
              path: action.path,
              commit: commitA,
              commits: [],
            },
          };
        }
        return {
          ok: true as const,
          value: {
            path: "README.md",
            size: 5,
            isBinary: false,
            content: "hello",
            sha256: "e".repeat(64),
            commit: commitA,
          },
        };
      }),
      agents: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      providers: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      invokeTool: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      listAuditCalls: vi.fn(async () => ({ calls: [] })),
      getAuditCall: vi.fn(async () => ({ ok: false as const, status: 404, error: "unused" })),
      queryToolCatalog: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    };

    // 1. Web GET /api/workspaces skips write-token minting
    const wsRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/workspaces", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(wsRes.status).toBe(200);
    expect(listWorkspacesCalls[0]).toEqual({ includeTokens: false, includeSummaries: true });

    // 2. REST file read forwards valid ?commit= hint
    const fileRes = await handleWorkerRequest(
      new Request(`https://alice.mcpfs.xyz/api/workspaces/notes/file?path=README.md&commit=${commitA}`, {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(fileRes.status).toBe(200);
    expect(repoFileCalls[0]).toEqual({
      scope: "workspace",
      workspace: "notes",
      op: "read",
      path: "README.md",
      commitHint: commitA,
    });

    // 2b. REST skills file read forwards valid ?at= commit SHA and rejects malformed SHAs
    const skillAtRes = await handleWorkerRequest(
      new Request(`https://alice.mcpfs.xyz/api/skills/file?path=demo/SKILL.md&at=${commitB}&commit=${commitA}`, {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(skillAtRes.status).toBe(200);
    expect(repoFileCalls[1]).toEqual({
      scope: "skills",
      op: "read",
      path: "demo/SKILL.md",
      at: commitB,
    });

    const badAtRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/skills/file?path=demo/SKILL.md&at=not-a-sha", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(badAtRes.status).toBe(400);

    // 2c. REST skills file history forwards path & commitHint
    const historyRes = await handleWorkerRequest(
      new Request(`https://alice.mcpfs.xyz/api/skills/history?path=demo/SKILL.md&commit=${commitA}`, {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(historyRes.status).toBe(200);
    expect(repoFileCalls[2]).toEqual({
      scope: "skills",
      op: "history",
      path: "demo/SKILL.md",
      commitHint: commitA,
    });

    // 3. MCP resources/list skips both token minting and redundant summary clones
    const mcpRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${devToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/list", params: {} }),
      }),
      {},
      () => stub,
    );
    expect(mcpRes.status).toBe(200);
    expect(listWorkspacesCalls[1]).toEqual({ includeTokens: false, includeSummaries: false });
  });
});
