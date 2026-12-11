import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import { extractTreeInsights, parseGitHubRepoSpec } from "../../src/account/git/github.js";
import { GITHUB_OAUTH_STATE_COOKIE } from "../../src/account/git/github-http.js";
import { SESSION_COOKIE_NAME } from "../../src/account/web-auth.js";
import { handleWorkerRequest, type AccountStub } from "../../src/index.js";
import { generateDeviceToken } from "../../src/secrets.js";
import type { RepoFileAction } from "../../src/types.js";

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

describe("GitHub helpers", () => {
  it("parses GitHub owner/repo shorthand and URLs", () => {
    expect(parseGitHubRepoSpec("leostera/skills")).toEqual({
      owner: "leostera",
      name: "skills",
      fullName: "leostera/skills",
    });
    expect(parseGitHubRepoSpec("https://github.com/leostera/skills/tree/dev/ops")).toEqual({
      owner: "leostera",
      name: "skills",
      fullName: "leostera/skills",
      branch: "dev",
    });
    expect(() => parseGitHubRepoSpec("https://gitlab.com/leostera/skills")).toThrow();
    expect(() => parseGitHubRepoSpec("../evil/repo")).toThrow();
  });

  it("extracts directories and auto-discovers nested & root SKILL.md entries", () => {
    const insights = extractTreeInsights({
      repoName: "agent-skills",
      entries: [
        { path: "SKILL.md", type: "blob" },
        { path: "skills", type: "tree" },
        { path: "skills/release-checklist", type: "tree" },
        { path: "skills/release-checklist/SKILL.md", type: "blob" },
        { path: "node_modules/pkg", type: "tree" },
        { path: "node_modules/pkg/SKILL.md", type: "blob" },
        { path: ".git/hooks", type: "tree" },
      ],
    });
    expect(insights.directories).toEqual(["skills", "skills/release-checklist"]);
    expect(insights.skills).toEqual([
      { name: "agent-skills", subpath: "", skillMdPath: "SKILL.md" },
      {
        name: "release-checklist",
        subpath: "skills/release-checklist",
        skillMdPath: "skills/release-checklist/SKILL.md",
      },
    ]);
  });
});

describe("GitHub OAuth & repository picker HTTP routes", () => {
  it("binds OAuth start cookie to apex callback and completes CSRF-verified redirect", async () => {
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
        if (action.scope === "github" && action.op === "oauthStart") {
          return {
            ok: true as const,
            value: {
              authorizeUrl: "https://github.com/login/oauth/authorize?client_id=cid&state=leostera.abc123",
              state: "leostera.abc123",
            },
          };
        }
        if (action.scope === "github" && action.op === "oauthComplete") {
          return {
            ok: true as const,
            value: {
              login: "leostera",
              returnOrigin: "https://leostera.mcpfs.xyz",
              returnTo: "/workspaces",
            },
          };
        }
        if (action.scope === "github" && action.op === "inspectRepo") {
          return {
            ok: true as const,
            value: {
              fullName: "leostera/skills",
              owner: "leostera",
              name: "skills",
              description: "Agent skills",
              isPrivate: false,
              defaultBranch: "main",
              branch: "main",
              branches: ["main", "dev"],
              directories: ["release-checklist"],
              skills: [
                {
                  name: "release-checklist",
                  subpath: "release-checklist",
                  skillMdPath: "release-checklist/SKILL.md",
                },
              ],
              truncated: false,
            },
          };
        }
        return { ok: true as const, value: { configured: true, connected: true, login: "leostera", repos: [] } };
      }),
    });

    const startRes = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/github/oauth/start", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${cookieToken}`,
          Origin: "https://leostera.mcpfs.xyz",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ returnTo: "/workspaces" }),
      }),
      {},
      () => stub,
    );
    expect(startRes.status).toBe(200);
    const setCookie = startRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain(`${GITHUB_OAUTH_STATE_COOKIE}=leostera.abc123`);
    expect(setCookie).toContain("Domain=.mcpfs.xyz");
    expect(setCookie).toContain("HttpOnly");

    // Reject missing/mismatched CSRF cookie on apex callback
    const badCb = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/github/callback?code=ghcode&state=leostera.abc123"),
      {},
      () => stub,
    );
    expect(badCb.status).toBe(400);

    // Succeed when CSRF cookie matches state
    const okCb = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/github/callback?code=ghcode&state=leostera.abc123", {
        headers: { Cookie: `${GITHUB_OAUTH_STATE_COOKIE}=leostera.abc123` },
      }),
      {},
      () => stub,
    );
    expect(okCb.status).toBe(302);
    expect(okCb.headers.get("Location")).toBe("https://leostera.mcpfs.xyz/workspaces?github=connected");
    expect(okCb.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");

    // Inspect endpoint forwards repo + branch cleanly
    const inspectRes = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/github/inspect?repo=leostera/skills&branch=main", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${cookieToken}` },
      }),
      {},
      () => stub,
    );
    expect(inspectRes.status).toBe(200);
    const inspectJson: unknown = await inspectRes.json();
    expect(inspectJson).toMatchObject({ fullName: "leostera/skills", branches: ["main", "dev"] });
    expect(seen.map((a) => `${a.scope}:${a.op}`)).toEqual([
      "github:oauthStart",
      "github:oauthComplete",
      "github:inspectRepo",
    ]);
  });

  it("blocks scoped sessions from GitHub routes", async () => {
    const devToken = generateDeviceToken("leostera");
    const stub = createTestAccountStub({
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === devToken
          ? {
              deviceId: "dev-scoped",
              deviceName: "Agent",
              userId: "leostera",
              allowedServers: ["linear"],
            }
          : null,
      ),
    });

    const res = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/github/repos", {
        headers: { Authorization: `Bearer ${devToken}` },
      }),
      {},
      () => stub,
    );
    expect(res.status).toBe(403);
  });
});
