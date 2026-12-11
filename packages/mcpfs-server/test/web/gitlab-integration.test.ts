import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  completeGitLabOAuth,
  disconnectGitLab,
  getGitLabConnectionStatus,
  inspectGitLabRepo,
  listConnectedGitLabRepos,
  parseGitLabRepoSpec,
  readConnectedGitLabAccessToken,
  resolveGitLabBaseUrl,
  startGitLabOAuth,
} from "../../src/account/git/gitlab.js";
import {
  buildGitLabRedirectLocation,
  GITLAB_OAUTH_STATE_COOKIE,
  resolveGitLabCallbackUrl,
} from "../../src/account/git/gitlab-http.js";
import type { RepoGitOpsStorageLike } from "../../src/account/git/repo-git-ops.js";
import { computePkceS256 } from "../../src/account/mcp-oauth-as.js";
import { SESSION_COOKIE_NAME } from "../../src/account/web-auth.js";
import { handleWorkerRequest, type AccountStub } from "../../src/index.js";
import { parseExternalGitSource } from "../../src/projection/git-import.js";
import {
  getGitHubConnectionStatus,
  readConnectedGitHubAccessToken,
} from "../../src/account/git/github.js";
import {
  encryptHeaders,
  encryptJsonEnvelope,
  generateDeviceToken,
  resolveMasterKeyMaterial,
} from "../../src/secrets.js";
import type { McpfsDurableEnv, RepoFileAction } from "../../src/types.js";

function createInMemoryStorage(): {
  readonly db: DatabaseSync;
  readonly storage: RepoGitOpsStorageLike;
} {
  const db = new DatabaseSync(":memory:");
  const storage: RepoGitOpsStorageLike = {
    sql: {
      exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
        const stmt = db.prepare(query);
        const trimmed = query.trim().toUpperCase();
        if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA")) {
          const rows = stmt.all(...(bindings as never[])) as unknown as T[];
          return { toArray: () => rows };
        }
        stmt.run(...(bindings as never[]));
        return { toArray: () => [] as T[] };
      },
    },
    transactionSync<T>(fn: () => T): T {
      db.exec("BEGIN");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
  return { db, storage };
}

function createTestAccountStub(overrides: {
  readonly verifyDeviceToken: AccountStub["verifyDeviceToken"];
  readonly repoFiles?: AccountStub["repoFiles"];
}): AccountStub {
  return {
    login: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    verifyDeviceToken: overrides.verifyDeviceToken,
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
    listWorkspaces: vi.fn(async () => ({ ok: true as const, value: [] })),
    ensureWorkspace: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    deleteWorkspace: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    repoFiles:
      overrides.repoFiles ??
      vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    agents: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    providers: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    invokeTool: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    listAuditCalls: vi.fn(async () => ({ calls: [] })),
    getAuditCall: vi.fn(async () => ({ ok: false as const, status: 404, error: "unused" })),
    queryToolCatalog: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GitLab helpers & URL parsing", () => {
  it("parses shorthand, subgroups, and full GitLab URLs for cloud and self-hosted hosts", () => {
    expect(parseGitLabRepoSpec("leostera/skills", "https://gitlab.com")).toEqual({
      owner: "leostera",
      name: "skills",
      fullName: "leostera/skills",
    });
    expect(parseGitLabRepoSpec("org/sub/team/skills.git", "https://gitlab.com")).toEqual({
      owner: "org/sub/team",
      name: "skills",
      fullName: "org/sub/team/skills",
    });
    expect(
      parseGitLabRepoSpec(
        "https://gitlab.cfdata.org/lostera/platform/mcpfs/-/tree/release/ops",
        "https://gitlab.cfdata.org",
      ),
    ).toEqual({
      owner: "lostera/platform",
      name: "mcpfs",
      fullName: "lostera/platform/mcpfs",
      branch: "release",
    });
    expect(() =>
      parseGitLabRepoSpec("https://github.com/leostera/skills", "https://gitlab.com"),
    ).toThrow();
    expect(() =>
      parseGitLabRepoSpec("https://gitlab.com/leostera/skills", "https://gitlab.cfdata.org"),
    ).toThrow();
    expect(() => parseGitLabRepoSpec("../evil/repo", "https://gitlab.com")).toThrow();
  });

  it("validates GITLAB_BASE_URL strictly (HTTPS public hosts only)", () => {
    expect(resolveGitLabBaseUrl({})).toBe("https://gitlab.com");
    expect(resolveGitLabBaseUrl({ GITLAB_BASE_URL: "https://gitlab.cfdata.org/" })).toBe(
      "https://gitlab.cfdata.org",
    );
    expect(() => resolveGitLabBaseUrl({ GITLAB_BASE_URL: "http://gitlab.com" })).toThrow();
    expect(() => resolveGitLabBaseUrl({ GITLAB_BASE_URL: "https://127.0.0.1" })).toThrow();
    expect(() => resolveGitLabBaseUrl({ GITLAB_BASE_URL: "https://gitlab.com/subpath" })).toThrow();
  });

  it("parses GitLab /-/tree, /-/blob, and /-/raw URLs in parseExternalGitSource", () => {
    expect(
      parseExternalGitSource({
        rawUrl: "https://gitlab.com/org/sub/repo/-/tree/dev/skills/deploy",
      }),
    ).toEqual({
      kind: "git",
      cloneUrl: "https://gitlab.com/org/sub/repo.git",
      displayUrl: "https://gitlab.com/org/sub/repo/skills/deploy",
      inferredName: "deploy",
      branch: "dev",
      subpath: "skills/deploy",
    });

    expect(
      parseExternalGitSource({
        rawUrl: "https://gitlab.cfdata.org/lostera/mcpfs/-/blob/main/skills/audit/SKILL.md",
        allowRawSkillFile: true,
      }),
    ).toEqual({
      kind: "git",
      cloneUrl: "https://gitlab.cfdata.org/lostera/mcpfs.git",
      displayUrl: "https://gitlab.cfdata.org/lostera/mcpfs/skills/audit",
      inferredName: "audit",
      branch: "main",
      subpath: "skills/audit",
    });

    expect(
      parseExternalGitSource({
        rawUrl: "https://gitlab.cfdata.org/lostera/mcpfs/-/raw/main/SKILL.md",
        allowRawSkillFile: true,
      }),
    ).toEqual({
      kind: "raw-skill",
      cloneUrl: "https://gitlab.cfdata.org/lostera/mcpfs/-/raw/main/SKILL.md",
      displayUrl: "https://gitlab.cfdata.org/lostera/mcpfs/-/raw/main/SKILL.md",
      inferredName: "mcpfs",
    });
  });

  it("guards redirect locations against protocol-relative open redirects", () => {
    expect(
      buildGitLabRedirectLocation({
        returnOrigin: "https://mcpfs.example.com",
        returnTo: "//evil.example/pwn",
        status: "connected",
      }),
    ).toBe("https://mcpfs.example.com/workspaces?gitlab=connected");
    expect(
      resolveGitLabCallbackUrl(new URL("https://mcpfs.example.com/api/gitlab/oauth/start")),
    ).toBe("https://mcpfs.example.com/api/gitlab/callback");
    expect(
      resolveGitLabCallbackUrl(
        new URL("https://leostera.mcpfs.xyz/api/gitlab/oauth/start"),
        "mcpfs.xyz",
      ),
    ).toBe("https://mcpfs.xyz/api/gitlab/callback");
  });
});

describe("GitLab OAuth 2.0 (PKCE S256 + refresh) & project inspection", () => {
  it("runs full PKCE OAuth connect, encrypted storage, project listing, subgroup inspection, token refresh, and disconnect", async () => {
    const { db, storage } = createInMemoryStorage();
    const env: McpfsDurableEnv = {
      ARTIFACTS: {} as McpfsDurableEnv["ARTIFACTS"],
      GITLAB_CLIENT_ID: "gl-client-1",
      GITLAB_CLIENT_SECRET: "gl-secret-1",
      GITLAB_BASE_URL: "https://gitlab.cfdata.org",
      MCPFS_MASTER_KEY: "test-master-key-32-bytes-minimum!!",
    };
    const selfOrigin = "https://mcpfs.lostera.me.cloudflare.dev";
    const callbackUrl = `${selfOrigin}/api/gitlab/callback`;

    expect(getGitLabConnectionStatus({ storage, env })).toEqual({
      configured: true,
      connected: false,
      baseUrl: "https://gitlab.cfdata.org",
    });

    const started = await startGitLabOAuth({
      storage,
      env,
      userId: "lostera",
      returnTo: "/skills",
      origin: selfOrigin,
      callbackUrl,
    });
    const authUrl = new URL(started.authorizeUrl);
    expect(authUrl.origin).toBe("https://gitlab.cfdata.org");
    expect(authUrl.pathname).toBe("/oauth/authorize");
    expect(authUrl.searchParams.get("client_id")).toBe("gl-client-1");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const challenge = authUrl.searchParams.get("code_challenge");
    expect(challenge).toBeTruthy();

    let lastTokenBody: URLSearchParams | null = null;
    let refreshCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url === "https://gitlab.cfdata.org/oauth/token") {
        expect(init?.redirect).toBe("manual");
        const body = new URLSearchParams(String(init?.body ?? ""));
        lastTokenBody = body;
        const grantType = body.get("grant_type");
        if (grantType === "authorization_code") {
          const verifier = body.get("code_verifier") ?? "";
          expect(await computePkceS256(verifier)).toBe(challenge);
          return Response.json({
            access_token: "glpat-access-1",
            refresh_token: "glpat-refresh-1",
            expires_in: 7200,
            scope: "read_api read_repository read_user",
            token_type: "Bearer",
          });
        }
        if (grantType === "refresh_token") {
          refreshCalls += 1;
          expect(body.get("refresh_token")).toBe("glpat-refresh-1");
          return Response.json({
            access_token: "glpat-access-2",
            refresh_token: "glpat-refresh-2",
            expires_in: 7200,
            scope: "read_api read_repository read_user",
            token_type: "Bearer",
          });
        }
      }

      if (url === "https://gitlab.cfdata.org/api/v4/user") {
        const headers = new Headers(init?.headers);
        expect(headers.get("Authorization")).toBe("Bearer glpat-access-1");
        expect(init?.redirect).toBe("manual");
        return Response.json({
          id: 42,
          username: "lostera",
          name: "Leo Ostera",
          avatar_url: "https://gitlab.cfdata.org/uploads/user/42.png",
        });
      }

      if (url.startsWith("https://gitlab.cfdata.org/api/v4/projects?")) {
        return Response.json([
          {
            path_with_namespace: "lostera/team/agent-skills",
            name: "agent-skills",
            description: "Internal skills",
            visibility: "private",
            default_branch: "main",
            last_activity_at: "2026-04-20T00:00:00Z",
            web_url: "https://gitlab.cfdata.org/lostera/team/agent-skills",
            http_url_to_repo: "https://gitlab.cfdata.org/lostera/team/agent-skills.git",
          },
        ]);
      }

      if (url === "https://gitlab.cfdata.org/api/v4/projects/lostera%2Fteam%2Fagent-skills") {
        return Response.json({
          path_with_namespace: "lostera/team/agent-skills",
          name: "agent-skills",
          description: "Internal skills",
          visibility: "private",
          default_branch: "main",
          last_activity_at: "2026-04-20T00:00:00Z",
          web_url: "https://gitlab.cfdata.org/lostera/team/agent-skills",
          http_url_to_repo: "https://gitlab.cfdata.org/lostera/team/agent-skills.git",
        });
      }

      if (url.startsWith("https://gitlab.cfdata.org/api/v4/projects/lostera%2Fteam%2Fagent-skills/repository/branches")) {
        return Response.json([{ name: "main" }, { name: "dev" }]);
      }

      if (url.startsWith("https://gitlab.cfdata.org/api/v4/projects/lostera%2Fteam%2Fagent-skills/repository/tree")) {
        return new Response(
          JSON.stringify([
            { path: "SKILL.md", type: "blob" },
            { path: "skills", type: "tree" },
            { path: "skills/deploy", type: "tree" },
            { path: "skills/deploy/SKILL.md", type: "blob" },
          ]),
          { status: 200, headers: { "Content-Type": "application/json", "X-Next-Page": "" } },
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const completed = await completeGitLabOAuth({
      storage,
      env,
      userId: "lostera",
      selfOrigin,
      state: started.state,
      code: "gl-auth-code",
      callbackUrl,
    });
    expect(completed).toEqual({
      login: "lostera",
      returnOrigin: selfOrigin,
      returnTo: "/skills",
    });
    expect(lastTokenBody).not.toBeNull();

    // Replay of consumed state must fail
    await expect(
      completeGitLabOAuth({
        storage,
        env,
        userId: "lostera",
        selfOrigin,
        state: started.state,
        code: "gl-auth-code",
        callbackUrl,
      }),
    ).rejects.toThrow(/expired or invalid/i);

    // Raw token must NOT appear in SQLite plaintext
    const rawRow = db
      .prepare("SELECT access_token_enc FROM gitlab_connection WHERE id = 1")
      .get() as { access_token_enc: string };
    expect(rawRow.access_token_enc).not.toContain("glpat-access-1");
    expect(rawRow.access_token_enc).not.toContain("glpat-refresh-1");

    const listed = await listConnectedGitLabRepos({
      storage,
      env,
      userId: "lostera",
      selfOrigin,
      query: "skills",
    });
    expect(listed.connected).toBe(true);
    expect(listed.baseUrl).toBe("https://gitlab.cfdata.org");
    expect(listed.repos).toHaveLength(1);
    expect(listed.repos[0]).toMatchObject({
      fullName: "lostera/team/agent-skills",
      isPrivate: true,
      cloneUrl: "https://gitlab.cfdata.org/lostera/team/agent-skills.git",
    });

    const inspected = await inspectGitLabRepo({
      storage,
      env,
      userId: "lostera",
      selfOrigin,
      repo: "lostera/team/agent-skills",
    });
    expect(inspected).toMatchObject({
      fullName: "lostera/team/agent-skills",
      branch: "main",
      branches: ["main", "dev"],
      cloneUrl: "https://gitlab.cfdata.org/lostera/team/agent-skills.git",
      skills: [
        { name: "agent-skills", subpath: "", skillMdPath: "SKILL.md" },
        { name: "deploy", subpath: "skills/deploy", skillMdPath: "skills/deploy/SKILL.md" },
      ],
    });

    // Simulate near-expiry to verify automatic refresh_token rotation
    db.prepare("UPDATE gitlab_connection SET expires_at_ms = ? WHERE id = 1").run(Date.now() - 1000);
    const refreshed = await readConnectedGitLabAccessToken({
      storage,
      env,
      userId: "lostera",
      selfOrigin,
    });
    expect(refreshCalls).toBe(1);
    expect(refreshed).toEqual({
      accessToken: "glpat-access-2",
      baseUrl: "https://gitlab.cfdata.org",
    });

    expect(disconnectGitLab({ storage })).toEqual({ disconnected: true });
    expect(getGitLabConnectionStatus({ storage, env }).connected).toBe(false);
    db.close();
  });
});

describe("GitLab HTTP routes & CSRF/scoping guards", () => {
  it("completes CSRF-verified OAuth redirect, handles access_denied, and blocks scoped tokens", async () => {
    const cookieToken = generateDeviceToken("leostera");
    const seen: RepoFileAction[] = [];

    const stub = createTestAccountStub({
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === cookieToken
          ? { deviceId: "web-1", deviceName: "Browser", userId: "leostera" }
          : null,
      ),
      repoFiles: vi.fn(async (_userId: string, action: RepoFileAction) => {
        seen.push(action);
        if (action.scope === "gitlab" && action.op === "oauthStart") {
          return {
            ok: true as const,
            value: {
              authorizeUrl: "https://gitlab.com/oauth/authorize?client_id=cid&state=leostera.gl123",
              state: "leostera.gl123",
            },
          };
        }
        if (action.scope === "gitlab" && action.op === "oauthComplete") {
          return {
            ok: true as const,
            value: {
              login: "leostera",
              returnOrigin: "https://leostera.mcpfs.xyz",
              returnTo: "/workspaces",
            },
          };
        }
        if (action.scope === "gitlab" && action.op === "inspectRepo") {
          return {
            ok: true as const,
            value: {
              fullName: "leostera/sub/skills",
              owner: "leostera/sub",
              name: "skills",
              description: "GitLab skills",
              isPrivate: true,
              defaultBranch: "main",
              branch: "main",
              branches: ["main", "dev"],
              directories: ["ops"],
              skills: [],
              truncated: false,
              baseUrl: "https://gitlab.com",
              cloneUrl: "https://gitlab.com/leostera/sub/skills.git",
            },
          };
        }
        return {
          ok: true as const,
          value: {
            configured: true,
            connected: true,
            baseUrl: "https://gitlab.com",
            login: "leostera",
            repos: [],
          },
        };
      }),
    });

    const startRes = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/gitlab/oauth/start", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${cookieToken}`,
          Origin: "https://leostera.mcpfs.xyz",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ returnTo: "/workspaces" }),
      }),
      { MCPFS_PUBLIC_DOMAIN: "mcpfs.xyz" },
      () => stub,
    );
    expect(startRes.status).toBe(200);
    const setCookie = startRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain(`${GITLAB_OAUTH_STATE_COOKIE}=leostera.gl123`);
    expect(setCookie).toContain("Domain=.mcpfs.xyz");
    expect(setCookie).toContain("HttpOnly");

    // Missing CSRF cookie rejected
    const badCb = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/gitlab/callback?code=glcode&state=leostera.gl123"),
      { MCPFS_PUBLIC_DOMAIN: "mcpfs.xyz" },
      () => stub,
    );
    expect(badCb.status).toBe(400);

    // Access denied redirects cleanly and clears state cookie
    const deniedCb = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/gitlab/callback?error=access_denied&error_description=User+cancelled"),
      { MCPFS_PUBLIC_DOMAIN: "mcpfs.xyz" },
      () => stub,
    );
    expect(deniedCb.status).toBe(302);
    expect(deniedCb.headers.get("Location")).toBe(
      "https://mcpfs.xyz/workspaces?gitlab_error=User+cancelled",
    );
    expect(deniedCb.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");

    // Matching CSRF cookie succeeds
    const okCb = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/gitlab/callback?code=glcode&state=leostera.gl123", {
        headers: { Cookie: `${GITLAB_OAUTH_STATE_COOKIE}=leostera.gl123` },
      }),
      { MCPFS_PUBLIC_DOMAIN: "mcpfs.xyz" },
      () => stub,
    );
    expect(okCb.status).toBe(302);
    expect(okCb.headers.get("Location")).toBe(
      "https://leostera.mcpfs.xyz/workspaces?gitlab=connected",
    );
    expect(okCb.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");

    // Inspect forwards nested group/sub/repo cleanly
    const inspectRes = await handleWorkerRequest(
      new Request(
        "https://leostera.mcpfs.xyz/api/gitlab/inspect?repo=leostera%2Fsub%2Fskills&branch=main",
        { headers: { Cookie: `${SESSION_COOKIE_NAME}=${cookieToken}` } },
      ),
      { MCPFS_PUBLIC_DOMAIN: "mcpfs.xyz" },
      () => stub,
    );
    expect(inspectRes.status).toBe(200);
    expect(await inspectRes.json()).toMatchObject({
      fullName: "leostera/sub/skills",
      cloneUrl: "https://gitlab.com/leostera/sub/skills.git",
    });

    // Scoped agent token blocked with 403
    const scopedToken = generateDeviceToken("leostera");
    const scopedStub = createTestAccountStub({
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === scopedToken
          ? {
              deviceId: "dev-scoped",
              deviceName: "Agent",
              userId: "leostera",
              allowedServers: ["linear"],
            }
          : null,
      ),
    });
    const scopedRes = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/gitlab/status", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => scopedStub,
    );
    expect(scopedRes.status).toBe(403);

    expect(seen.map((a) => `${a.scope}:${a.op}`)).toEqual([
      "gitlab:oauthStart",
      "gitlab:oauthComplete",
      "gitlab:inspectRepo",
    ]);
  });
});

describe("MCP server OAuth / token reuse for GitHub & GitLab", () => {
  it("reuses a connected GitHub MCP server OAuth grant and GitLab MCP server header token", async () => {
    const { db, storage } = createInMemoryStorage();
    db.exec(`
      CREATE TABLE servers (
        name TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        headers_enc TEXT,
        oauth_grant_enc TEXT,
        status TEXT NOT NULL DEFAULT 'ready',
        updated_at TEXT NOT NULL
      );
    `);

    const env: McpfsDurableEnv = {
      ARTIFACTS: {} as McpfsDurableEnv["ARTIFACTS"],
      GITLAB_BASE_URL: "https://gitlab.cfdata.org",
      MCPFS_MASTER_KEY: "test-master-key-32-bytes-minimum!!",
    };
    const selfOrigin = "https://mcpfs.lostera.me.cloudflare.dev";
    const masterKey = resolveMasterKeyMaterial(
      env.MCPFS_MASTER_KEY,
      new URL(selfOrigin).hostname,
    );

    const ghGrantEnc = await encryptJsonEnvelope({
      payload: { accessToken: "gho_from_mcp_server_token_123456" },
      purpose: "oauth-grant",
      accountId: "lostera",
      serverName: "github",
      masterKeyMaterial: masterKey,
    });
    const glHeadersEnc = await encryptHeaders({
      headers: { "PRIVATE-TOKEN": "glpat-from-mcp-server-98765" },
      accountId: "lostera",
      serverName: "gitlab-cf",
      masterKeyMaterial: masterKey,
    });

    db.prepare(
      "INSERT INTO servers (name, url, headers_enc, oauth_grant_enc, status, updated_at) VALUES (?, ?, ?, ?, 'ready', ?)",
    ).run(
      "github",
      "https://api.githubcopilot.com/mcp/",
      null,
      ghGrantEnc,
      "2026-04-20T00:00:00Z",
    );
    db.prepare(
      "INSERT INTO servers (name, url, headers_enc, oauth_grant_enc, status, updated_at) VALUES (?, ?, ?, ?, 'ready', ?)",
    ).run(
      "gitlab-cf",
      "https://gitlab.cfdata.org/api/v4/mcp",
      glHeadersEnc,
      null,
      "2026-04-20T00:00:00Z",
    );

    expect(getGitHubConnectionStatus({ storage, env })).toMatchObject({
      connected: true,
      source: "mcp_server",
      mcpServerName: "github",
    });
    expect(
      await readConnectedGitHubAccessToken({
        storage,
        env,
        userId: "lostera",
        selfOrigin,
      }),
    ).toBe("gho_from_mcp_server_token_123456");

    expect(getGitLabConnectionStatus({ storage, env })).toMatchObject({
      connected: true,
      source: "mcp_server",
      mcpServerName: "gitlab-cf",
      baseUrl: "https://gitlab.cfdata.org",
    });
    expect(
      await readConnectedGitLabAccessToken({
        storage,
        env,
        userId: "lostera",
        selfOrigin,
      }),
    ).toEqual({
      accessToken: "glpat-from-mcp-server-98765",
      baseUrl: "https://gitlab.cfdata.org",
    });

    db.close();
  });
});
