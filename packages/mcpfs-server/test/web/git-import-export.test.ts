import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import { SESSION_COOKIE_NAME } from "../../src/account/web-auth.js";
import { handleWorkerRequest, type AccountStub } from "../../src/index.js";
import {
  buildWorkspaceCloneCommand,
  parseExternalGitSource,
} from "../../src/projection/git-import.js";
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

describe("parseExternalGitSource", () => {
  it("parses GitHub owner/repo shorthand and web URLs", () => {
    expect(parseExternalGitSource({ rawUrl: "leostera/q2-roadmap" })).toEqual({
      kind: "git",
      cloneUrl: "https://github.com/leostera/q2-roadmap.git",
      displayUrl: "https://github.com/leostera/q2-roadmap",
      inferredName: "q2-roadmap",
    });

    expect(
      parseExternalGitSource({
        rawUrl: "https://github.com/leostera/skills/tree/main/ops/release-checklist",
      }),
    ).toEqual({
      kind: "git",
      cloneUrl: "https://github.com/leostera/skills.git",
      displayUrl: "https://github.com/leostera/skills/ops/release-checklist",
      inferredName: "release-checklist",
      branch: "main",
      subpath: "ops/release-checklist",
    });

    expect(
      parseExternalGitSource({
        rawUrl: "https://github.com/leostera/skills/blob/dev/ops/release-checklist/SKILL.md",
      }),
    ).toEqual({
      kind: "git",
      cloneUrl: "https://github.com/leostera/skills.git",
      displayUrl: "https://github.com/leostera/skills/ops/release-checklist",
      inferredName: "release-checklist",
      branch: "dev",
      subpath: "ops/release-checklist",
    });
  });

  it("supports raw SKILL.md URLs when allowRawSkillFile is true", () => {
    const parsed = parseExternalGitSource({
      rawUrl: "https://raw.githubusercontent.com/leostera/skills/main/release-ops/SKILL.md",
      allowRawSkillFile: true,
    });
    expect(parsed.kind).toBe("raw-skill");
    expect(parsed.inferredName).toBe("release-ops");
  });

  it("blocks SSRF, non-HTTPS, embedded credentials, and subpath traversal", () => {
    const blocked = [
      "http://github.com/leostera/mcpfs",
      "https://user:secret@github.com/leostera/mcpfs",
      "https://localhost/repo.git",
      "https://127.0.0.1/repo.git",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/internal/repo.git",
      "https://192.168.1.20/repo.git",
      "https://172.16.0.9/repo.git",
      "https://[::1]/repo.git",
      "https://git.corp.local/repo.git",
      "https://repo.internal/foo.git",
    ];
    for (const rawUrl of blocked) {
      expect(() => parseExternalGitSource({ rawUrl })).toThrow();
    }
    expect(() =>
      parseExternalGitSource({ rawUrl: "leostera/mcpfs", subpath: "../etc/passwd" }),
    ).toThrow();
  });
});

describe("buildWorkspaceCloneCommand", () => {
  it("embeds the scoped token into a standard git clone command", () => {
    const built = buildWorkspaceCloneCommand({
      remote: "https://artifacts.example.com/u-leostera-ws-release-ops.git",
      token: "tok_secret_123",
      workspace: "release-ops",
    });
    expect(built.cloneUrl).toBe(
      "https://x:tok_secret_123@artifacts.example.com/u-leostera-ws-release-ops.git",
    );
    expect(built.cloneCommand).toBe(
      "git clone https://x:tok_secret_123@artifacts.example.com/u-leostera-ws-release-ops.git release-ops",
    );
  });
});

describe("Git import & export HTTP routes", () => {
  it("routes workspace export, workspace import, and skill import through Account.repoFiles", async () => {
    const cookieToken = generateDeviceToken("leostera");
    const seenActions: RepoFileAction[] = [];

    const stub = createTestAccountStub({
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === cookieToken
          ? { deviceId: "web-1", deviceName: "Browser", userId: "leostera" }
          : null,
      ),
      repoFiles: vi.fn(async (_userId: string, action: RepoFileAction) => {
        seenActions.push(action);
        if (action.scope === "workspace" && action.op === "export") {
          return {
            ok: true as const,
            value: {
              workspace: action.workspace,
              repo: `u-leostera-ws-${action.workspace}`,
              remote: `https://artifacts.example.com/u-leostera-ws-${action.workspace}.git`,
              token: "tok_ephemeral",
              expiresAt: "2026-12-11T03:00:00.000Z",
              access: action.input.access ?? "read",
              cloneUrl: `https://x:tok_ephemeral@artifacts.example.com/u-leostera-ws-${action.workspace}.git`,
              cloneCommand: `git clone https://x:tok_ephemeral@artifacts.example.com/u-leostera-ws-${action.workspace}.git ${action.workspace}`,
            },
          };
        }
        if (action.scope === "workspace" && action.op === "import") {
          return {
            ok: true as const,
            value: {
              workspace: action.input.name ?? "q2-roadmap",
              repo: "u-leostera-ws-q2-roadmap",
              remote: "https://artifacts.example.com/u-leostera-ws-q2-roadmap.git",
              sourceUrl: "https://github.com/leostera/q2-roadmap",
              commit: "a81c4f01234567890abcdef1234567890abcdef1",
              fileCount: 4,
              created: true as const,
            },
          };
        }
        if (action.scope === "skills" && action.op === "import") {
          return {
            ok: true as const,
            value: {
              skill: action.input.name ?? "release-checklist",
              sourceUrl: "https://github.com/leostera/skills/release-checklist",
              commit: "a4f92c11234567890abcdef1234567890abcdef1",
              fileCount: 1,
              files: ["release-checklist/SKILL.md"],
            },
          };
        }
        return { ok: false as const, status: 500, error: "unexpected" };
      }),
    });

    const reqHeaders = {
      Cookie: `${SESSION_COOKIE_NAME}=${cookieToken}`,
      Origin: "https://leostera.mcpfs.xyz",
      "Content-Type": "application/json",
    };

    const exportRes = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/workspaces/release-ops/export", {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify({ access: "write", ttlSeconds: 600 }),
      }),
      {},
      () => stub,
    );
    expect(exportRes.status).toBe(200);
    const exportJson: unknown = await exportRes.json();
    expect(exportJson).toMatchObject({
      workspace: "release-ops",
      access: "write",
      token: "tok_ephemeral",
    });

    const wsImportRes = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/workspaces/import", {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify({ url: "leostera/q2-roadmap", name: "q2-roadmap" }),
      }),
      {},
      () => stub,
    );
    expect(wsImportRes.status).toBe(201);
    const wsImportJson: unknown = await wsImportRes.json();
    expect(wsImportJson).toMatchObject({ workspace: "q2-roadmap", fileCount: 4 });

    const skillImportRes = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/skills/import", {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify({
          url: "https://github.com/leostera/skills/tree/main/release-checklist",
        }),
      }),
      {},
      () => stub,
    );
    expect(skillImportRes.status).toBe(201);
    const skillImportJson: unknown = await skillImportRes.json();
    expect(skillImportJson).toMatchObject({
      skill: "release-checklist",
      files: ["release-checklist/SKILL.md"],
    });

    expect(seenActions.map((a) => `${a.scope}:${a.op}`)).toEqual([
      "workspace:export",
      "workspace:import",
      "skills:import",
    ]);
  });

  it("forbids scoped sessions from exporting or importing repos", async () => {
    const devToken = generateDeviceToken("leostera");
    const stub = createTestAccountStub({
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === devToken
          ? {
              deviceId: "dev-scoped",
              deviceName: "Scoped Agent",
              userId: "leostera",
              allowedServers: ["linear"],
            }
          : null,
      ),
    });

    const headers = {
      Authorization: `Bearer ${devToken}`,
      "Content-Type": "application/json",
    };

    const resExport = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/workspaces/release-ops/export", {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      }),
      {},
      () => stub,
    );
    expect(resExport.status).toBe(403);

    const resImport = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/workspaces/import", {
        method: "POST",
        headers,
        body: JSON.stringify({ url: "leostera/q2-roadmap" }),
      }),
      {},
      () => stub,
    );
    expect(resImport.status).toBe(403);

    const resSkill = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/skills/import", {
        method: "POST",
        headers,
        body: JSON.stringify({ url: "leostera/skills" }),
      }),
      {},
      () => stub,
    );
    expect(resSkill.status).toBe(403);
  });
});
