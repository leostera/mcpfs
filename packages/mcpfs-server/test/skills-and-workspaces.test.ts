import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  assertNoSecretsInRepoContent,
  enrichWorkspacesWithSummaries,
  executeAccountRepoFileAction,
  normalizeRepoRelativePath,
  parseSkillFrontmatter,
} from "../src/account/repo-files";
import { AsyncMutex } from "../src/sync-lock";
import { sanitizeWebReturnTo, SESSION_COOKIE_NAME } from "../src/account/web-auth";
import { handleWorkerRequest, type AccountStub } from "../src/index";
import { generateDeviceToken } from "../src/secrets";
import { HttpError, type RepoFileEntry, type WorkspaceRepoInfo } from "../src/types";

const FULL_TOKEN = generateDeviceToken("alice");
const SCOPED_TOKEN = generateDeviceToken("alice");

function makeInMemoryFilesAccountStub(options?: {
  allowedServers?: readonly string[];
  accountSecrets?: readonly string[];
}): {
  stub: AccountStub;
  skillFiles: Map<string, string>;
  workspaces: Map<string, Map<string, string>>;
} {
  const skillFiles = new Map<string, string>([
    [
      "code-review/SKILL.md",
      "---\nname: code-review\ndescription: Review pull requests cleanly\ntags: [git, review]\n---\n\n# Code Review\n\nCheck invariants first.\n",
    ],
    ["README.md", "# Skills\n"],
  ]);
  const workspaces = new Map<string, Map<string, string>>([
    ["hello-world", new Map<string, string>([["README.md", "# Hello World\n"]])],
  ]);
  const accountSecrets = options?.accountSecrets ?? [];

  const unimplemented = async (): Promise<never> => {
    throw new Error("Unexpected stub call");
  };

  const toEntries = (map: Map<string, string>): RepoFileEntry[] =>
    [...map.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([path, content]) => ({
        path,
        size: new TextEncoder().encode(content).byteLength,
        isBinary: false,
      }));

  const stub: AccountStub = {
    login: unimplemented,
    verifyDeviceToken: async (token) => {
      if (token === FULL_TOKEN) {
        return {
          userId: "alice",
          deviceId: "dev-web",
          deviceName: "Web Browser",
          kind: "web",
          ...(options?.allowedServers ? { allowedServers: options.allowedServers } : {}),
        };
      }
      if (token === SCOPED_TOKEN) {
        return {
          userId: "alice",
          deviceId: "dev-oauth",
          deviceName: "Scoped Client",
          kind: "oauth",
          allowedServers: ["linear"],
        };
      }
      return null;
    },
    listSessions: unimplemented,
    mcpOAuthCode: unimplemented,
    webHandoff: unimplemented,
    revokeSession: unimplemented,
    revokeAllSessions: unimplemented,
    bootstrap: unimplemented,
    listServers: unimplemented,
    upsertServer: unimplemented,
    deleteServer: unimplemented,
    setServerOAuthClient: unimplemented,
    prepareServerSignIn: unimplemented,
    getOAuthFlowStatus: unimplemented,
    openOAuthFlow: unimplemented,
    completeOAuthFlow: unimplemented,
    syncNow: unimplemented,
    enqueueSync: unimplemented,
    getSyncOperation: unimplemented,
    listWorkspaces: async () => ({
      ok: true,
      value: [...workspaces.entries()].map(
        ([name, filesMap]): WorkspaceRepoInfo => ({
          name,
          repo: `u-alice-ws-${name}`,
          remote: `https://artifacts.example/u-alice-ws-${name}.git`,
          token: "secret-git-write-token-should-not-leak-to-web",
          expiresAt: "2026-12-31T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
          lastCommit: {
            oid: "8e405bd1234567890abcdef1234567890abcdef1",
            message: "initialize workspace",
            timestamp: 1_700_000_000_000,
          },
          fileCount: [...filesMap.keys()].filter((p) => p !== ".gitkeep").length,
        }),
      ),
    }),
    ensureWorkspace: async (_userId, rawName) => {
      const created = !workspaces.has(rawName);
      if (created) {
        workspaces.set(rawName, new Map([["README.md", `# ${rawName}\n`]]));
      }
      return {
        ok: true,
        value: {
          name: rawName,
          repo: `u-alice-ws-${rawName}`,
          remote: `https://artifacts.example/u-alice-ws-${rawName}.git`,
          token: "secret-git-write-token-should-not-leak-to-web",
          expiresAt: "2026-12-31T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
          created,
        },
      };
    },
    deleteWorkspace: async (rawName) => {
      if (!workspaces.delete(rawName)) {
        return { ok: false, status: 404, error: `Unknown workspace "${rawName}"` };
      }
      return { ok: true, value: { deleted: true } };
    },
    repoFiles: async (_userId, action) => {
      if (action.scope === "github" || action.scope === "gitlab") {
        return { ok: false, status: 501, error: "unused" };
      }
      try {
        const filesMap =
          action.scope === "skills" ? skillFiles : workspaces.get(action.workspace);
        if (!filesMap) {
          return {
            ok: false,
            status: 404,
            error: `Unknown workspace "${action.scope === "workspace" ? action.workspace : ""}"`,
          };
        }

        if (action.op === "list") {
          const files = toEntries(filesMap);
          const skills = files
            .filter((f) => f.path.endsWith("/SKILL.md"))
            .map((f) => {
              const dir = f.path.slice(0, f.path.lastIndexOf("/"));
              const parsed = parseSkillFrontmatter(filesMap.get(f.path) ?? "");
              return {
                id: dir,
                name: parsed.name ?? dir,
                description: parsed.description ?? "",
                entryPath: f.path,
                dir,
                tags: parsed.tags,
                files: files.filter((entry) => entry.path.startsWith(`${dir}/`)),
              };
            });
          return {
            ok: true,
            value: {
              repo: "u-alice-skills",
              commit: "abcdef1234567890",
              skills,
              files,
              commits: [
                {
                  oid: "abcdef1234567890",
                  shortOid: "abcdef1",
                  message: "Initialize skills",
                  author: "mcpfs",
                  timestamp: 1_700_000_000_000,
                },
              ],
            },
          };
        }

        if (action.op === "tree") {
          return {
            ok: true,
            value: {
              workspace: action.workspace,
              repo: `u-alice-ws-${action.workspace}`,
              commit: "abcdef1234567890",
              files: toEntries(filesMap),
              commits: [],
            },
          };
        }

        if (action.op === "read") {
          const rel = normalizeRepoRelativePath(action.path);
          const content = filesMap.get(rel);
          if (content === undefined) {
            return { ok: false, status: 404, error: "Not found", errorCode: "file_not_found" };
          }
          return {
            ok: true,
            value: {
              path: rel,
              size: new TextEncoder().encode(content).byteLength,
              isBinary: false,
              content,
              commit: "abcdef1234567890",
            },
          };
        }

        if (action.op === "write") {
          const rel = normalizeRepoRelativePath(action.input.path);
          assertNoSecretsInRepoContent(rel, action.input.content, accountSecrets);
          filesMap.set(rel, action.input.content);
          return {
            ok: true,
            value: {
              path: rel,
              size: new TextEncoder().encode(action.input.content).byteLength,
              commit: "1234567890abcdef",
              changed: true,
            },
          };
        }

        if (action.op !== "delete") {
          return { ok: false, status: 501, error: "Unsupported test op" };
        }

        const rel = normalizeRepoRelativePath(action.path, { allowTrailingSlash: true });
        const deletedFiles = [...filesMap.keys()].filter(
          (p) => p === rel || p.startsWith(`${rel}/`),
        );
        if (deletedFiles.length === 0) {
          return { ok: false, status: 404, error: "Not found", errorCode: "file_not_found" };
        }
        for (const p of deletedFiles) filesMap.delete(p);
        return {
          ok: true,
          value: { path: rel, deletedFiles, commit: "fedcba0987654321", changed: true },
        };
      } catch (err) {
        if (err instanceof HttpError) {
          return { ok: false, status: err.status, error: err.message, errorCode: err.errorCode };
        }
        throw err;
      }
    },
    agents: unimplemented,
    invokeTool: unimplemented,
    providers: unimplemented,
    listAuditCalls: unimplemented,
    getAuditCall: unimplemented,
    queryToolCatalog: unimplemented,
  };

  return { stub, skillFiles, workspaces };
}

describe("repo-files unit invariants", () => {
  it("rejects path traversal, absolute paths, backslashes, and .git segments", () => {
    for (const bad of [
      "",
      "../etc/passwd",
      "foo/../../etc/passwd",
      "/etc/passwd",
      ".git/config",
      "sub/.GIT/hooks/pre-commit",
      "foo\\bar.md",
      "./SKILL.md",
      "foo//bar.md",
      "foo/",
      "bad\0name.md",
    ]) {
      expect(() => normalizeRepoRelativePath(bad), `expected reject for ${JSON.stringify(bad)}`).toThrow(
        HttpError,
      );
    }
    expect(normalizeRepoRelativePath("my-skill/SKILL.md")).toBe("my-skill/SKILL.md");
    expect(normalizeRepoRelativePath("my-skill/", { allowTrailingSlash: true })).toBe("my-skill");
  });

  it("blocks built-in secret patterns and stored account secrets before commit", () => {
    const leakyPayloads = [
      "token = ghp_abcdefghijklmnopqrstuvwxyz1234567890",
      "aws = AKIAIOSFODNN7EXAMPLE",
      "openai = sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA",
      "slack = xoxb-1234567890-abcdef123456",
      "mcpfs = mcpfs_tok_alice_supersecrettoken123456",
      "API_KEY=super_secret_production_key_12345678",
    ];
    for (const payload of leakyPayloads) {
      expect(() => assertNoSecretsInRepoContent("notes.md", payload, [])).toThrow(/Secret scan blocked/);
    }
    expect(() =>
      assertNoSecretsInRepoContent("notes.md", "Using my-custom-stored-secret-999 here", [
        "my-custom-stored-secret-999",
      ]),
    ).toThrow(/stored account credential/);

    expect(() =>
      assertNoSecretsInRepoContent("skill/SKILL.md", "# Clean Skill\n\nNo credentials here.\n", [
        "my-custom-stored-secret-999",
      ]),
    ).not.toThrow();
  });

  it("parses SKILL.md YAML frontmatter and falls back to heading + paragraph", () => {
    const withFm = parseSkillFrontmatter(
      "---\nname: deploy-guide\ndescription: Ship Cloudflare Workers safely\ntags:\n  - cf\n  - ops\n---\n\n# Ignored\n",
    );
    expect(withFm).toEqual({
      name: "deploy-guide",
      description: "Ship Cloudflare Workers safely",
      tags: ["cf", "ops"],
    });

    const fallback = parseSkillFrontmatter("# Quick Notes\n\nAlways verify before merging.\n");
    expect(fallback).toEqual({
      name: "Quick Notes",
      description: "Always verify before merging.",
      tags: [],
    });
  });
});

describe("Skills & Workspaces HTTP API + SPA routes", () => {
  const cookieHeader = `${SESSION_COOKIE_NAME}=${FULL_TOKEN}`;
  const csrfHeaders = {
    Cookie: cookieHeader,
    Origin: "https://alice.mcpfs.xyz",
    "X-Requested-With": "mcpfs-web",
  };
  const fakeAssets = {
    fetch: async () =>
      new Response("<!doctype html><div id='root'></div>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
  };

  it("serves SPA index with private, no-cache for /skills, /workspaces, and /w/:name routes", async () => {
    const { stub } = makeInMemoryFilesAccountStub();
    const handle = (req: Request) => handleWorkerRequest(req, {}, () => stub, { assets: fakeAssets });

    for (const path of [
      "/skills",
      "/skills/code-review",
      "/workspaces",
      "/workspaces/hello-world",
      "/w/my-workspace",
      "/w/my-workspace/",
    ]) {
      const res = await handle(new Request(`https://alice.mcpfs.xyz${path}`));
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-cache");
      expect(await res.text()).toContain("id='root'");
    }

    const postIde = await handle(
      new Request("https://alice.mcpfs.xyz/w/my-workspace", { method: "POST" }),
    );
    expect(postIde.status).toBe(405);
    expect(postIde.headers.get("Allow")).toBe("GET");

    expect(sanitizeWebReturnTo("/w/my-workspace")).toBe("/w/my-workspace");
  });

  it("returns lastCommit and fileCount on GET /api/workspaces without leaking git tokens to web", async () => {
    const { stub } = makeInMemoryFilesAccountStub();
    const handle = (req: Request) => handleWorkerRequest(req, {}, () => stub, { assets: fakeAssets });

    const res = await handle(
      new Request("https://alice.mcpfs.xyz/api/workspaces", {
        headers: { Cookie: cookieHeader },
      }),
    );
    expect(res.status).toBe(200);
    const rawText = await res.text();
    expect(rawText).not.toContain("secret-git-write-token");
    const parsed: {
      workspaces: Array<{
        name: string;
        fileCount: number;
        lastCommit: { oid: string; message: string; timestamp: number } | null;
      }>;
    } = JSON.parse(rawText);
    expect(parsed.workspaces).toHaveLength(1);
    expect(parsed.workspaces[0]).toMatchObject({
      name: "hello-world",
      fileCount: 1,
      lastCommit: {
        oid: "8e405bd1234567890abcdef1234567890abcdef1",
        message: "initialize workspace",
        timestamp: 1_700_000_000_000,
      },
    });

    // enrichWorkspacesWithSummaries falls back cleanly if a remote cannot be reached
    const enriched = await enrichWorkspacesWithSummaries([
      {
        name: "offline",
        repo: "u-alice-ws-offline",
        remote: "http://127.0.0.1:1/unreachable.git",
        token: "tok",
        expiresAt: "2026-12-31T00:00:00.000Z",
      },
    ]);
    expect(enriched[0]?.lastCommit).toBeNull();
    expect(enriched[0]?.fileCount).toBe(0);
  });

  it("supports full skills CRUD, blocks traversal and secret leaks, and enforces CSRF + scope", async () => {
    const { stub, skillFiles } = makeInMemoryFilesAccountStub({
      accountSecrets: ["stored-linear-api-key-9876543210"],
    });
    const handle = (req: Request) => handleWorkerRequest(req, {}, () => stub, { assets: fakeAssets });

    // List skills
    const listRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/skills", { headers: { Cookie: cookieHeader } }),
    );
    expect(listRes.status).toBe(200);
    const listBody: { skills: Array<{ name: string }> } = await listRes.json();
    expect(listBody.skills.map((s) => s.name)).toEqual(["code-review"]);

    // Read file
    const readRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/skills/file?path=code-review/SKILL.md", {
        headers: { Cookie: cookieHeader },
      }),
    );
    expect(readRes.status).toBe(200);
    const readBody: { content: string } = await readRes.json();
    expect(readBody.content).toContain("Review pull requests cleanly");

    // Path traversal rejected
    for (const badPath of ["../etc/passwd", ".git/config", "/etc/passwd"]) {
      const badRes = await handle(
        new Request(
          `https://alice.mcpfs.xyz/api/skills/file?path=${encodeURIComponent(badPath)}`,
          { headers: { Cookie: cookieHeader } },
        ),
      );
      expect(badRes.status).toBe(400);
    }

    // Secret leak on PUT rejected (both built-in and stored account secret)
    const leakRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/skills/file", {
        method: "PUT",
        headers: { ...csrfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "leaked/SKILL.md",
          content: "Do not leak ghp_abcdefghijklmnopqrstuvwxyz1234567890",
        }),
      }),
    );
    expect(leakRes.status).toBe(400);
    const leakJson: { code?: string } = await leakRes.json();
    expect(leakJson.code).toBe("secret_detected");
    expect(skillFiles.has("leaked/SKILL.md")).toBe(false);

    // Cross-origin CSRF blocked on PUT & DELETE
    const csrfRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/skills/file", {
        method: "PUT",
        headers: {
          Cookie: cookieHeader,
          Origin: "https://evil.example",
          "X-Requested-With": "mcpfs-web",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "evil/SKILL.md", content: "# Evil" }),
      }),
    );
    expect(csrfRes.status).toBe(403);

    // Scoped OAuth Bearer token cannot mutate skills
    const scopedRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/skills/file", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${SCOPED_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "scoped/SKILL.md", content: "# Scoped" }),
      }),
    );
    expect(scopedRes.status).toBe(403);
    const scopedJson: { code?: string } = await scopedRes.json();
    expect(scopedJson.code).toBe("scoped_session_forbidden");

    // Legitimate write + delete
    const putRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/skills/file", {
        method: "PUT",
        headers: { ...csrfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "deploy/SKILL.md",
          content: "---\nname: deploy\ndescription: Ship safely\n---\n\n# Deploy\n",
          message: "Add deploy skill",
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    expect(skillFiles.has("deploy/SKILL.md")).toBe(true);

    const delRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/skills/file?path=deploy", {
        method: "DELETE",
        headers: csrfHeaders,
      }),
    );
    expect(delRes.status).toBe(200);
    expect(skillFiles.has("deploy/SKILL.md")).toBe(false);
  });

  it("supports workspace CRUD, strips git tokens for web cookies, and blocks secrets + scoped tokens", async () => {
    const { stub, workspaces } = makeInMemoryFilesAccountStub();
    const handle = (req: Request) => handleWorkerRequest(req, {}, () => stub, { assets: fakeAssets });

    // Web cookie GET /api/workspaces strips raw git token
    const webWsRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/workspaces", {
        headers: { Cookie: cookieHeader },
      }),
    );
    expect(webWsRes.status).toBe(200);
    const webWsJson: { workspaces: Array<{ name: string; token?: string }> } =
      await webWsRes.json();
    expect(webWsJson.workspaces[0]?.name).toBe("hello-world");
    expect(webWsJson.workspaces[0]?.token).toBeUndefined();

    // Bearer CLI token still receives git write token
    const cliWsRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/workspaces", {
        headers: { Authorization: `Bearer ${FULL_TOKEN}` },
      }),
    );
    expect(cliWsRes.status).toBe(200);
    const cliWsJson: { workspaces: Array<{ name: string; token?: string }> } =
      await cliWsRes.json();
    expect(cliWsJson.workspaces[0]?.token).toBe("secret-git-write-token-should-not-leak-to-web");

    // Create workspace, write file, read tree & file, reject secret, delete file & workspace
    const createRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/workspaces/scratch", {
        method: "POST",
        headers: csrfHeaders,
      }),
    );
    expect(createRes.status).toBe(200);
    expect(workspaces.has("scratch")).toBe(true);

    const writeRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/workspaces/scratch/file", {
        method: "PUT",
        headers: { ...csrfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "notes/todo.md", content: "# Todo\n\n- Ship /workspaces\n" }),
      }),
    );
    expect(writeRes.status).toBe(200);

    const treeRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/workspaces/scratch/tree", {
        headers: { Cookie: cookieHeader },
      }),
    );
    expect(treeRes.status).toBe(200);
    const treeJson: { files: Array<{ path: string }> } = await treeRes.json();
    expect(treeJson.files.map((f) => f.path)).toContain("notes/todo.md");

    // Secret scan rejects workspace write
    const secretWsRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/workspaces/scratch/file", {
        method: "PUT",
        headers: { ...csrfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "notes/bad.env",
          content: "AWS_KEY=AKIAIOSFODNN7EXAMPLE\n",
        }),
      }),
    );
    expect(secretWsRes.status).toBe(400);

    // Scoped token GET /api/workspaces strips raw git write token (least privilege)
    const scopedListWsRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/workspaces", {
        headers: { Authorization: `Bearer ${SCOPED_TOKEN}` },
      }),
    );
    expect(scopedListWsRes.status).toBe(200);
    const scopedListWsJson: { workspaces: Array<{ name: string; token?: string }> } =
      await scopedListWsRes.json();
    expect(scopedListWsJson.workspaces.length).toBeGreaterThan(0);
    for (const ws of scopedListWsJson.workspaces) {
      expect(ws.token).toBeUndefined();
    }

    // Scoped token blocked from workspace mutations
    const scopedWsRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/workspaces/scratch/file", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${SCOPED_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "notes/x.md", content: "hi" }),
      }),
    );
    expect(scopedWsRes.status).toBe(403);

    // Delete file + workspace
    const delFileRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/workspaces/scratch/file?path=notes/todo.md", {
        method: "DELETE",
        headers: csrfHeaders,
      }),
    );
    expect(delFileRes.status).toBe(200);

    const delWsRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/workspaces/scratch", {
        method: "DELETE",
        headers: csrfHeaders,
      }),
    );
    expect(delWsRes.status).toBe(200);
    expect(workspaces.has("scratch")).toBe(false);
  });

  it("rejects path traversal and secret-tainted writes strictly BEFORE touching Artifacts (even on a fresh account)", async () => {
    let artifactsCalls = 0;
    const failTouch = (): never => {
      artifactsCalls += 1;
      throw new Error("ARTIFACTS must not be touched before validation!");
    };
    const trapArtifacts: Artifacts = {
      get: failTouch,
      create: failTouch,
      list: failTouch,
      delete: failTouch,
      import: failTouch,
    };
    const fakeStorage = {
      sql: {
        exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>() {
          return { toArray: (): T[] => [] };
        },
      },
      transactionSync<T>(fn: () => T): T {
        return fn();
      },
    };
    const fakeEnv = {
      ARTIFACTS: trapArtifacts,
      MCPFS_MASTER_KEY: "test-master-key-0123456789abcdef0123456789abcdef",
    };

    const repoInitLock = new AsyncMutex();
    const repoWriteLock = new AsyncMutex();

    await expect(
      executeAccountRepoFileAction({
        storage: fakeStorage,
        env: fakeEnv,
        repoInitLock,
        repoWriteLock,
        userId: "alice",
        selfOrigin: "https://alice.mcpfs.xyz",
        action: {
          scope: "skills",
          op: "write",
          input: { path: "../escape/SKILL.md", content: "# bad" },
        },
      }),
    ).rejects.toThrow(/../);

    await expect(
      executeAccountRepoFileAction({
        storage: fakeStorage,
        env: fakeEnv,
        repoInitLock,
        repoWriteLock,
        userId: "alice",
        selfOrigin: "https://alice.mcpfs.xyz",
        action: {
          scope: "skills",
          op: "write",
          input: { path: ".git/config", content: "[core]" },
        },
      }),
    ).rejects.toThrow(/.git/);

    await expect(
      executeAccountRepoFileAction({
        storage: fakeStorage,
        env: fakeEnv,
        repoInitLock,
        repoWriteLock,
        userId: "alice",
        selfOrigin: "https://alice.mcpfs.xyz",
        action: {
          scope: "skills",
          op: "write",
          input: { path: "bad/SKILL.md", content: "token=ghp_abcdefghijklmnopqrstuvwxyz1234567890" },
        },
      }),
    ).rejects.toThrow(/Secret scan blocked/);

    expect(artifactsCalls).toBe(0);
  });
});
