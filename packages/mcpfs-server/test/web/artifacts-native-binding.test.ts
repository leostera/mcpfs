import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  enrichWorkspacesWithSummaries,
  listSkillsRepo,
  listWorkspaceRepoTree,
} from "../../src/account/repo-files.js";
import type {
  ArtifactsCacheContext,
  ArtifactsEdgeCacheLike,
} from "../../src/projection/artifacts-cache.js";
import {
  countRepoFilesNative,
  listRepoBranchesNative,
  readRepoTreeRecursiveNative,
  type ArtifactsListRefsOptions,
  type ArtifactsListRefsResult,
  type ArtifactsReadTreeAtPathOptions,
  type ArtifactsReadTreeAtPathResult,
} from "../../src/projection/artifacts-native.js";
import type { WorkspaceRepoInfo } from "../../src/types.js";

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

function makeCommit(
  hash: string,
  treeHash: string,
  message = "initial",
): Awaited<ReturnType<ArtifactsRepo["log"]>>[number] {
  return {
    hash,
    treeHash,
    message,
    author: { name: "mcpfs", email: "mcpfs@example.com" },
    committer: { name: "mcpfs", email: "mcpfs@example.com" },
    parents: [],
    authoredAt: 1_700_000_000,
    committedAt: 1_700_000_000,
  };
}

describe("Artifacts native listRefs & readTreeAtPath integration", () => {
  it("paginates repo.listRefs with prefix refs/heads/ and respects head.target as default branch", async () => {
    const calls: ArtifactsListRefsOptions[] = [];
    const fakeRepo = {
      async listRefs(opts?: ArtifactsListRefsOptions): Promise<ArtifactsListRefsResult> {
        calls.push(opts ?? {});
        if (!opts?.cursor) {
          return {
            head: { target: "refs/heads/trunk", hash: "a".repeat(40) },
            refs: [
              { name: "refs/heads/zeta", hash: "b".repeat(40), type: "commit" },
              { name: "refs/heads/trunk", hash: "a".repeat(40), type: "commit" },
            ],
            cursor: "page-2",
          };
        }
        return {
          head: { target: "refs/heads/trunk", hash: "a".repeat(40) },
          refs: [
            { name: "refs/heads/alpha", hash: "c".repeat(40), type: "commit" },
            { name: "refs/heads/feat/v2", hash: "d".repeat(40), type: "commit" },
          ],
        };
      },
    };

    const res = await listRepoBranchesNative(fakeRepo as never, "main");
    expect(res).toEqual({
      defaultBranch: "trunk",
      headHash: "a".repeat(40),
      branches: ["trunk", "alpha", "feat/v2", "zeta"],
    });
    expect(calls).toEqual([
      { prefix: "refs/heads/", limit: 100 },
      { prefix: "refs/heads/", limit: 100, cursor: "page-2" },
    ]);
  });

  it("paginates repo.readTreeAtPath while repeating exact ref and traversal options on every cursor call", async () => {
    const calls: ArtifactsReadTreeAtPathOptions[] = [];
    const treeHash = "9".repeat(40);
    const fakeRepo = {
      async readTreeAtPath(
        opts?: ArtifactsReadTreeAtPathOptions,
      ): Promise<ArtifactsReadTreeAtPathResult | null> {
        calls.push(opts ?? {});
        if (opts?.cursor) {
          // Enforce production contract: mismatched ref or traversal options throw INVALID_INPUT
          if (opts.ref !== "feat/v2" || opts.recursive !== true || opts.limit !== 2) {
            throw new Error("INVALID_INPUT: cursor options mismatch");
          }
          return {
            treeHash,
            path: "",
            entries: [
              {
                name: "submod",
                path: "deps/submod",
                type: "commit",
                hash: "e".repeat(40),
                mode: "160000",
              },
              {
                name: "run.sh",
                path: "bin/run.sh",
                type: "exec",
                hash: "f".repeat(40),
                mode: "100755",
                size: 128,
              },
            ],
          };
        }
        return {
          treeHash,
          path: "",
          entries: [
            {
              name: "src",
              path: "src",
              type: "tree",
              hash: "1".repeat(40),
              mode: "040000",
            },
            {
              name: "index.ts",
              path: "src/index.ts",
              type: "blob",
              hash: "2".repeat(40),
              mode: "100644",
              size: 4096,
            },
          ],
          cursor: "cursor-1",
        };
      },
    };

    const res = await readRepoTreeRecursiveNative(fakeRepo as never, {
      ref: "feat/v2",
      pageLimit: 2,
    });
    expect(res?.exists).toBe(true);
    expect(res?.treeHash).toBe(treeHash);
    expect(res?.entries).toHaveLength(4);
    expect(calls).toEqual([
      { ref: "feat/v2", recursive: true, limit: 2 },
      { ref: "feat/v2", recursive: true, limit: 2, cursor: "cursor-1" },
    ]);
  });

  it("uses listRefs + readTreeAtPath in listWorkspaceRepoTree with real byte sizes and zero readTree calls", async () => {
    const commitHash = "a".repeat(40);
    const treeHash = "b".repeat(40);
    const readTreeSpy = vi.fn();
    const createTokenSpy = vi.fn();
    const readTreeAtPathSpy = vi.fn(
      async (): Promise<ArtifactsReadTreeAtPathResult> => ({
        treeHash,
        path: "",
        entries: [
          {
            name: "src",
            path: "src",
            type: "tree",
            hash: "1".repeat(40),
            mode: "040000",
          },
          {
            name: "app.ts",
            path: "src/app.ts",
            type: "blob",
            hash: "2".repeat(40),
            mode: "100644",
            size: 1536,
          },
          {
            name: "logo.png",
            path: "assets/logo.png",
            type: "blob",
            hash: "3".repeat(40),
            mode: "100644",
            size: 20480,
          },
          {
            name: "link",
            path: "link",
            type: "symlink",
            hash: "4".repeat(40),
            mode: "120000",
            size: 12,
          },
        ],
      }),
    );

    const fakeRepo = {
      createToken: createTokenSpy,
      readTree: readTreeSpy,
      async log(opts?: { ref?: string }) {
        // Mirror production Artifacts quirk: literal ref="HEAD" returns []
        if (opts?.ref === "HEAD") return [];
        return [makeCommit(commitHash, treeHash, "add app")];
      },
      async listRefs(): Promise<ArtifactsListRefsResult> {
        return {
          head: { target: "refs/heads/main", hash: commitHash },
          refs: [
            { name: "refs/heads/main", hash: commitHash, type: "commit" },
            { name: "refs/heads/feat/native", hash: "c".repeat(40), type: "commit" },
          ],
        };
      },
      readTreeAtPath: readTreeAtPathSpy,
      [Symbol.dispose]() {},
    };

    const cache: ArtifactsCacheContext = { edgeCache: createInMemoryEdgeCache() };
    const artifacts = { async get() { return fakeRepo; } };

    const tree1 = await listWorkspaceRepoTree(
      artifacts as never,
      "demo",
      "u-alice-ws-demo",
      cache,
    );
    expect(tree1.branch).toBe("main");
    expect(tree1.branches).toEqual(["main", "feat/native"]);
    expect(tree1.files).toEqual([
      { path: "assets/logo.png", size: 20480, isBinary: true, sha256: "3".repeat(40) },
      { path: "src/app.ts", size: 1536, isBinary: false, sha256: "2".repeat(40) },
    ]);
    expect(readTreeSpy).not.toHaveBeenCalled();
    expect(createTokenSpy).not.toHaveBeenCalled();
    expect(readTreeAtPathSpy).toHaveBeenCalledTimes(1);

    // Second call hits commit-SHA edge cache and skips readTreeAtPath completely
    const tree2 = await listWorkspaceRepoTree(
      artifacts as never,
      "demo",
      "u-alice-ws-demo",
      cache,
    );
    expect(tree2.files).toEqual(tree1.files);
    expect(readTreeAtPathSpy).toHaveBeenCalledTimes(1);
  });

  it("uses readTreeAtPath + readFile in listSkillsRepo without cloning or reading non-SKILL files", async () => {
    const commitHash = "d".repeat(40);
    const treeHash = "e".repeat(40);
    const readFilePaths: string[] = [];

    const fakeRepo = {
      async log(opts?: { ref?: string }) {
        if (opts?.ref === "HEAD") return [];
        return [makeCommit(commitHash, treeHash, "add skill")];
      },
      async readTreeAtPath(): Promise<ArtifactsReadTreeAtPathResult> {
        return {
          treeHash,
          path: "",
          entries: [
            {
              name: "README.md",
              path: "README.md",
              type: "blob",
              hash: "1".repeat(40),
              mode: "100644",
              size: 42,
            },
            {
              name: "SKILL.md",
              path: "deploy/SKILL.md",
              type: "blob",
              hash: "2".repeat(40),
              mode: "100644",
              size: 98,
            },
            {
              name: "helper.ts",
              path: "deploy/helper.ts",
              type: "blob",
              hash: "3".repeat(40),
              mode: "100644",
              size: 512,
            },
          ],
        };
      },
      async readFile(opts: { ref?: string; path: string }): Promise<Blob | null> {
        readFilePaths.push(opts.path);
        if (opts.path === "deploy/SKILL.md") {
          return new Blob([
            "---\nname: deploy\ndescription: Ship builds\ntags: [ops]\n---\n\n# Deploy\n",
          ]);
        }
        return null;
      },
      [Symbol.dispose]() {},
    };

    const artifacts = { async get() { return fakeRepo; } };
    const result = await listSkillsRepo(artifacts as never, "u-alice-skills");

    expect(result.commit).toBe(commitHash);
    expect(result.files).toHaveLength(3);
    expect(result.files.find((f) => f.path === "deploy/helper.ts")?.size).toBe(512);
    expect(result.skills).toHaveLength(1);
    expect(result.skills[0]?.name).toBe("deploy");
    expect(result.skills[0]?.description).toBe("Ship builds");
    expect(result.skills[0]?.files.map((f) => f.path)).toEqual([
      "deploy/helper.ts",
      "deploy/SKILL.md",
    ]);
    expect(readFilePaths).toEqual(["deploy/SKILL.md"]);
  });

  it("uses readTreeAtPath in enrichWorkspacesWithSummaries and falls back to readTree when absent", async () => {
    const commitHash = "7".repeat(40);
    const treeHash = "8".repeat(40);
    const readTreeAtPathSpy = vi.fn(
      async (): Promise<ArtifactsReadTreeAtPathResult> => ({
        treeHash,
        path: "",
        entries: [
          { name: ".gitkeep", path: ".gitkeep", type: "blob", hash: "1".repeat(40), mode: "100644", size: 0 },
          { name: "a.ts", path: "a.ts", type: "blob", hash: "2".repeat(40), mode: "100644", size: 10 },
          { name: "b.sh", path: "bin/b.sh", type: "exec", hash: "3".repeat(40), mode: "100755", size: 20 },
        ],
      }),
    );
    const fakeRepo = {
      async log(opts?: { ref?: string }) {
        if (opts?.ref === "HEAD") return [];
        return [makeCommit(commitHash, treeHash, "seed workspace")];
      },
      readTreeAtPath: readTreeAtPathSpy,
      [Symbol.dispose]() {},
    };
    const artifacts = { async get() { return fakeRepo; } };
    const cache: ArtifactsCacheContext = { edgeCache: createInMemoryEdgeCache() };
    const workspaces: WorkspaceRepoInfo[] = [
      {
        name: "demo",
        repo: "u-alice-ws-demo",
        remote: "https://example.invalid/demo.git",
        token: "",
        expiresAt: "2026-01-01T01:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    const enriched = await enrichWorkspacesWithSummaries(workspaces, {
      artifacts: artifacts as never,
      cache,
    });
    expect(enriched[0]?.fileCount).toBe(2);
    expect(enriched[0]?.lastCommit?.oid).toBe(commitHash);
    expect(readTreeAtPathSpy).toHaveBeenCalledTimes(1);

    // Fallback test: repo with only readTree (no readTreeAtPath) still counts accurately
    const legacyRepo = {
      async readTree(hash: string) {
        if (hash === treeHash) {
          return [
            { name: ".gitkeep", mode: "100644", hash: "1".repeat(40), type: "blob" as const },
            { name: "src", mode: "040000", hash: "sub".padEnd(40, "0"), type: "tree" as const },
          ];
        }
        return [
          { name: "index.ts", mode: "100644", hash: "2".repeat(40), type: "blob" as const },
        ];
      },
    };
    expect(
      await countRepoFilesNative(legacyRepo as never, { fallbackTreeHash: treeHash }),
    ).toBe(1);
  });
});
