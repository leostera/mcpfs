import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import { listWorkspaceRepoTree } from "../../src/account/repo-files.js";
import { SESSION_COOKIE_NAME } from "../../src/account/web-auth.js";
import { handleWorkerRequest, type AccountStub } from "../../src/index.js";
import {
  type ArtifactsCacheContext,
  type ArtifactsEdgeCacheLike,
} from "../../src/projection/artifacts-cache.js";
import { generateDeviceToken } from "../../src/secrets.js";
import { HttpError, parseWorkspaceBranchName, type RepoFileAction } from "../../src/types.js";

function createInMemoryEdgeCache(): ArtifactsEdgeCacheLike {
  const entries = new Map<string, string>();
  return {
    async match(req: Request): Promise<Response | undefined> {
      const body = entries.get(req.url);
      if (body === undefined) return undefined;
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    },
    async put(req: Request, res: Response): Promise<void> {
      entries.set(req.url, await res.text());
    },
  };
}

describe("workspace branch validation & routing", () => {
  it("accepts valid branch names and blocks ref traversal & git injection payloads", () => {
    for (const valid of ["main", "feat-1", "feat/auth-v2", "release/v1.0.0", "user_1/fix.2"]) {
      expect(parseWorkspaceBranchName(valid)).toBe(valid);
    }

    const malicious = [
      "",
      "   ",
      "HEAD",
      "@",
      "refs/heads/main",
      "../HEAD",
      "feat/../main",
      "a..b",
      "main@{0}",
      "feat.lock",
      "feat/sub.lock",
      "-c",
      "/leading",
      "trailing/",
      "double//slash",
      ".hidden",
      "dir/.hidden",
      "dir/trailing.",
      "with space",
      "tilde~1",
      "caret^2",
      "colon:ref",
      "glob*star",
      "back\\slash",
      "ctrl\x00byte",
      "a".repeat(129),
    ];

    for (const bad of malicious) {
      expect(() => parseWorkspaceBranchName(bad), `should reject ${JSON.stringify(bad)}`).toThrow(
        HttpError,
      );
    }
  });

  it("threads ?branch=... through workspace tree/file/history/write/delete routes and rejects invalid branches", async () => {
    const token = generateDeviceToken("alice");
    const recorded: RepoFileAction[] = [];

    const stub: Partial<AccountStub> = {
      async verifyDeviceToken(tok: string) {
        if (tok === token) return { deviceId: "dev-1", deviceName: "CLI", userId: "alice" };
        return null;
      },
      async repoFiles(_userId: string, action: RepoFileAction) {
        recorded.push(action);
        if (action.scope === "workspace" && action.op === "tree") {
          return {
            ok: true as const,
            value: {
              workspace: action.workspace,
              repo: "u-alice-ws-demo",
              branch: action.branch ?? "main",
              branches: ["main", "feat/auth-v2"],
              commit: "a".repeat(40),
              files: [],
              commits: [],
            },
          };
        }
        if (action.scope === "workspace" && action.op === "read") {
          return {
            ok: true as const,
            value: {
              path: action.path,
              size: 2,
              isBinary: false,
              content: "ok",
              commit: "a".repeat(40),
            },
          };
        }
        if (action.scope === "workspace" && action.op === "history") {
          return {
            ok: true as const,
            value: { path: action.path, commit: "a".repeat(40), commits: [] },
          };
        }
        if (action.scope === "workspace" && action.op === "write") {
          return {
            ok: true as const,
            value: { path: action.input.path, size: 2, commit: "b".repeat(40), changed: true },
          };
        }
        if (action.scope === "workspace" && action.op === "delete") {
          return {
            ok: true as const,
            value: {
              path: action.path,
              deletedFiles: [action.path],
              commit: "c".repeat(40),
              changed: true,
            },
          };
        }
        return { ok: false as const, status: 500, error: "unexpected" };
      },
    };

    const resolveStub = () => stub as unknown as AccountStub;
    const headers = {
      Authorization: `Bearer ${token}`,
      Cookie: `${SESSION_COOKIE_NAME}=ignored`,
    };

    // Valid branch across all 5 endpoints
    const resTree = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/workspaces/demo/tree?branch=feat%2Fauth-v2", {
        headers,
      }),
      {},
      resolveStub,
    );
    expect(resTree.status).toBe(200);

    const resRead = await handleWorkerRequest(
      new Request(
        "https://alice.mcpfs.xyz/api/workspaces/demo/file?path=README.md&branch=feat%2Fauth-v2",
        { headers },
      ),
      {},
      resolveStub,
    );
    expect(resRead.status).toBe(200);

    const resHist = await handleWorkerRequest(
      new Request(
        "https://alice.mcpfs.xyz/api/workspaces/demo/history?path=README.md&branch=feat%2Fauth-v2",
        { headers },
      ),
      {},
      resolveStub,
    );
    expect(resHist.status).toBe(200);

    const resWrite = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/workspaces/demo/file?branch=feat%2Fauth-v2", {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "README.md", content: "hi" }),
      }),
      {},
      resolveStub,
    );
    expect(resWrite.status).toBe(200);

    const resDel = await handleWorkerRequest(
      new Request(
        "https://alice.mcpfs.xyz/api/workspaces/demo/file?path=README.md&branch=feat%2Fauth-v2",
        { method: "DELETE", headers },
      ),
      {},
      resolveStub,
    );
    expect(resDel.status).toBe(200);

    expect(recorded).toHaveLength(5);
    for (const act of recorded) {
      expect(act.scope === "workspace" && "branch" in act ? act.branch : undefined).toBe(
        "feat/auth-v2",
      );
    }

    // Invalid branch fails closed with 400 BEFORE hitting stub.repoFiles
    const badRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/workspaces/demo/tree?branch=..%2FHEAD", {
        headers,
      }),
      {},
      resolveStub,
    );
    expect(badRes.status).toBe(400);
    expect(recorded).toHaveLength(5);
  });

  it("preserves active branch name on commit-SHA cache hit when two branches share the same commit", async () => {
    const sharedCommit = "1".repeat(40);
    const rootTree = "2".repeat(40);
    const cache: ArtifactsCacheContext = {
      edgeCache: createInMemoryEdgeCache(),
    };

    const fakeRepo = {
      async info() {
        return { defaultBranch: "main" };
      },
      async log(opts?: { ref?: string }) {
        if (opts?.ref === "main" || opts?.ref === "feat-same") {
          return [
            {
              hash: sharedCommit,
              treeHash: rootTree,
              message: "initial",
              author: { name: "mcpfs", email: "mcpfs@example.com" },
              committer: { name: "mcpfs", email: "mcpfs@example.com" },
              parents: [],
              authoredAt: 1_700_000_000,
              committedAt: 1_700_000_000,
            },
          ];
        }
        return [];
      },
      async readTree(hash: string) {
        if (hash === rootTree) {
          return [{ name: "README.md", mode: "100644", hash: "3".repeat(40), type: "blob" }];
        }
        return [];
      },
      [Symbol.dispose]() {},
    };

    const fakeArtifacts = {
      async get() {
        return fakeRepo;
      },
    };

    const treeMain = await listWorkspaceRepoTree(
      fakeArtifacts as never,
      "demo",
      "u-alice-ws-demo",
      cache,
      "main",
    );
    expect(treeMain.branch).toBe("main");
    expect(treeMain.commit).toBe(sharedCommit);

    // Same commit SHA on another branch must still report branch="feat-same"!
    const treeFeat = await listWorkspaceRepoTree(
      fakeArtifacts as never,
      "demo",
      "u-alice-ws-demo",
      cache,
      "feat-same",
    );
    expect(treeFeat.branch).toBe("feat-same");
    expect(treeFeat.branches).toContain("feat-same");

    // Requesting a nonexistent branch must throw 404 branch_not_found!
    await expect(
      listWorkspaceRepoTree(
        fakeArtifacts as never,
        "demo",
        "u-alice-ws-demo",
        cache,
        "does-not-exist",
      ),
    ).rejects.toMatchObject({ status: 404, errorCode: "branch_not_found" });
  });
});
