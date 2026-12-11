import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  importSkillFromGit,
  importWorkspaceFromGit,
  type RepoGitOpsDeps,
  type RepoGitOpsStorageLike,
} from "../../src/account/git/repo-git-ops.js";
import {
  assertNoSecretsInRepoContent,
  listWorkspaceRepoTree,
  readArtifactsRepoFile,
} from "../../src/account/repo-files.js";
import { SESSION_COOKIE_NAME } from "../../src/account/web-auth.js";
import { handleWorkerRequest, type AccountStub } from "../../src/index.js";
import { buildResourceChangedEvents } from "../../src/account/mcp/ws-events-hub.js";
import {
  assertSafeExternalUrl,
  buildWorkspaceCloneCommand,
  cloneExternalGitFiles,
  createSafeExternalGitHttpClient,
  parseExternalGitSource,
} from "../../src/projection/git-import.js";
import { generateDeviceToken } from "../../src/secrets.js";
import { AsyncMutex } from "../../src/sync-lock.js";
import { HttpError } from "../../src/types.js";

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

interface LocalGitServer {
  readonly baseUrl: string;
  readonly rootDir: string;
  createBareRepo(name: string): string;
  close(): Promise<void>;
}

async function startLocalGitHttpServer(): Promise<LocalGitServer> {
  const rootDir = mkdtempSync(join(tmpdir(), "mcpfs-git-import-test-"));
  const execPath = gitSync(rootDir, ["--exec-path"]).trim();
  const backendBin = join(execPath, "git-http-backend");

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const child = spawn(backendBin, [], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: rootDir,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: reqUrl.pathname,
          QUERY_STRING: reqUrl.search.replace(/^\?/, ""),
          REQUEST_METHOD: req.method ?? "GET",
          CONTENT_TYPE: req.headers["content-type"] ?? "",
          CONTENT_LENGTH: String(body.length),
          REMOTE_USER: "mcpfs-test",
        },
      });
      const outChunks: Buffer[] = [];
      child.stdout.on("data", (c: Buffer) => outChunks.push(c));
      child.on("close", () => {
        const raw = Buffer.concat(outChunks);
        let sepIdx = raw.indexOf("\r\n\r\n");
        let sepLen = 4;
        if (sepIdx === -1) {
          sepIdx = raw.indexOf("\n\n");
          sepLen = 2;
        }
        const hdrStr = sepIdx === -1 ? "" : raw.subarray(0, sepIdx).toString("utf8");
        const respBody = sepIdx === -1 ? raw : raw.subarray(sepIdx + sepLen);
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of hdrStr.split(/\r?\n/)) {
          const idx = line.indexOf(":");
          if (idx === -1) continue;
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k.toLowerCase() === "status") {
            const parsed = Number.parseInt(v.split(/\s+/)[0] ?? "200", 10);
            if (Number.isFinite(parsed)) status = parsed;
          } else {
            headers[k] = v;
          }
        }
        headers["Connection"] = "close";
        res.writeHead(status, headers);
        res.end(respBody);
      });
      child.stdin.end(body);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected server addr");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const createBareRepo = (name: string): string => {
    const bareDir = join(rootDir, `${name}.git`);
    mkdirSync(bareDir, { recursive: true });
    gitSync(bareDir, ["init", "--bare", "--initial-branch=main"]);
    gitSync(bareDir, ["config", "http.receivepack", "true"]);
    gitSync(bareDir, ["config", "http.uploadpack", "true"]);
    return bareDir;
  };

  return {
    baseUrl,
    rootDir,
    createBareRepo,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

function seedRemoteRepo(
  bareDir: string,
  populate: (workDir: string) => void,
): void {
  const workDir = mkdtempSync(join(tmpdir(), "mcpfs-git-seed-"));
  try {
    gitSync(workDir, ["init", "--initial-branch=main"]);
    gitSync(workDir, ["config", "user.name", "Test"]);
    gitSync(workDir, ["config", "user.email", "test@example.com"]);
    populate(workDir);
    gitSync(workDir, ["add", "-A"]);
    gitSync(workDir, ["commit", "-m", "seed"]);
    gitSync(workDir, ["remote", "add", "origin", bareDir]);
    gitSync(workDir, ["push", "-u", "origin", "main"]);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function makeFakeArtifacts(gitServer: LocalGitServer): Artifacts {
  const createdRepos = new Set<string>();
  return {
    get: async (repoName: string) => {
      if (!createdRepos.has(repoName)) {
        const err = new Error(`Repository "${repoName}" not found`);
        throw err;
      }
      return {
        info: async () => ({ remote: `${gitServer.baseUrl}/${repoName}.git` }),
        createToken: async () => ({
          plaintext: "tok_test_123",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
        [Symbol.dispose]: () => {},
      };
    },
    create: async (repoName: string) => {
      if (createdRepos.has(repoName)) {
        throw new Error(`Repository "${repoName}" already exists`);
      }
      gitServer.createBareRepo(repoName);
      createdRepos.add(repoName);
      return {
        remote: `${gitServer.baseUrl}/${repoName}.git`,
        token: "tok_test_123",
      };
    },
    delete: async (repoName: string) => {
      createdRepos.delete(repoName);
      return true;
    },
  } as unknown as Artifacts;
}

class InMemoryWorkspaceStorage implements RepoGitOpsStorageLike {
  readonly workspaces = new Map<
    string,
    { name: string; repo: string; remote: string; created_at: string }
  >();
  readonly deletedWorkspaces = new Map<string, number>();

  readonly sql = {
    exec: <T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): T[] } => {
      const q = query.replace(/\s+/g, " ").trim();
      if (q.startsWith("CREATE TABLE IF NOT EXISTS deleted_workspaces")) {
        return { toArray: () => [] };
      }
      if (q.startsWith("SELECT name, repo, remote, created_at FROM workspaces WHERE name = ?")) {
        const row = this.workspaces.get(String(bindings[0]));
        return { toArray: () => (row ? ([row] as unknown as T[]) : []) };
      }
      if (q.startsWith("SELECT name, deleted_at_ms FROM deleted_workspaces WHERE name = ?")) {
        const name = String(bindings[0]);
        const ts = this.deletedWorkspaces.get(name);
        return {
          toArray: () =>
            ts !== undefined ? ([{ name, deleted_at_ms: ts }] as unknown as T[]) : [],
        };
      }
      if (q.startsWith("DELETE FROM deleted_workspaces WHERE name = ?")) {
        this.deletedWorkspaces.delete(String(bindings[0]));
        return { toArray: () => [] };
      }
      if (q.startsWith("INSERT INTO workspaces")) {
        const name = String(bindings[0]);
        if (this.workspaces.has(name)) {
          throw new Error(`UNIQUE constraint failed: workspaces.name (${name})`);
        }
        this.workspaces.set(name, {
          name,
          repo: String(bindings[1]),
          remote: String(bindings[2]),
          created_at: String(bindings[3]),
        });
        return { toArray: () => [] };
      }
      throw new Error(`Unhandled SQL in test double: ${q}`);
    },
  };

  transactionSync<T>(closure: () => T): T {
    return closure();
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("SSRF, URL, branch, and subpath hardening", () => {
  it("blocks trailing-dot hostnames, IPv6 mapped/NAT64/link-local/ULA/multicast, and non-443 ports", () => {
    const blocked = [
      // Trailing-dot FQDN bypasses
      "https://localhost./repo.git",
      "https://sub.localhost./repo.git",
      "https://metadata.google.internal./computeMetadata/v1",
      "https://metadata.goog./repo.git",
      "https://internal.corp./repo.git",
      // Non-443 ports
      "https://github.com:22/owner/repo.git",
      "https://github.com:8443/owner/repo.git",
      // IPv4 obfuscated (decimal/hex/octal) and special ranges
      "https://2130706433/repo.git",
      "https://0x7f000001/repo.git",
      "https://0177.0.0.1/repo.git",
      "https://0.0.0.0/repo.git",
      "https://100.64.0.1/repo.git",
      "https://192.0.2.1/repo.git",
      "https://198.18.0.1/repo.git",
      "https://203.0.113.1/repo.git",
      "https://224.0.0.1/repo.git",
      // IPv6 private / mapped / NAT64 / link-local / 6to4 / multicast
      "https://[::]/repo.git",
      "https://[::1]/repo.git",
      "https://[::127.0.0.1]/repo.git",
      "https://[::ffff:127.0.0.1]/repo.git",
      "https://[::ffff:0:127.0.0.1]/repo.git",
      "https://[64:ff9b::127.0.0.1]/repo.git",
      "https://[64:ff9b:1::10.0.0.1]/repo.git",
      "https://[fe80::1]/repo.git",
      "https://[fe90::1]/repo.git",
      "https://[febf::1]/repo.git",
      "https://[fc00::1]/repo.git",
      "https://[fd12:3456::1]/repo.git",
      "https://[ff02::1]/repo.git",
      "https://[2002:7f00:1::1]/repo.git",
      "https://[2001:db8::1]/repo.git",
      "https://[100::1]/repo.git",
    ];
    for (const rawUrl of blocked) {
      expect(() => assertSafeExternalUrl(rawUrl), `expected blocked: ${rawUrl}`).toThrow();
      expect(() => parseExternalGitSource({ rawUrl }), `expected blocked: ${rawUrl}`).toThrow();
    }

    // Explicit :443 on a public host is allowed
    expect(assertSafeExternalUrl("https://github.com:443/leostera/mcpfs.git").hostname).toBe(
      "github.com",
    );
  });

  it("blocks encoded subpath traversal, shorthand dot-segments, and malicious branch names", () => {
    expect(() => parseExternalGitSource({ rawUrl: "owner/../evil" })).toThrow();
    expect(() => parseExternalGitSource({ rawUrl: "../repo" })).toThrow();
    expect(() => parseExternalGitSource({ rawUrl: "owner/repo/%2e%2e/secret" })).toThrow();
    expect(() =>
      parseExternalGitSource({ rawUrl: "owner/repo", subpath: "a/%2e%2e/b" }),
    ).toThrow();
    expect(() => parseExternalGitSource({ rawUrl: "owner/repo", branch: "-upload-pack=sh" })).toThrow();
    expect(() => parseExternalGitSource({ rawUrl: "owner/repo", branch: "main..other" })).toThrow();
    expect(() => parseExternalGitSource({ rawUrl: "owner/repo", branch: "main@{0}" })).toThrow();
    expect(() => parseExternalGitSource({ rawUrl: "owner/repo", branch: "main\nfoo" })).toThrow();
  });

  it("truncates inferred workspace slugs to <=32 chars and infers repo name for root raw SKILL.md", () => {
    const ws = parseExternalGitSource({
      rawUrl: "cloudflare/workers-sdk-example-template-typescript-super-long-name",
      allowRawSkillFile: false,
    });
    expect(ws.inferredName.length).toBeLessThanOrEqual(32);

    const rawRoot = parseExternalGitSource({
      rawUrl: "https://raw.githubusercontent.com/leostera/deploy-check/main/SKILL.md",
      allowRawSkillFile: true,
    });
    expect(rawRoot.kind).toBe("raw-skill");
    expect(rawRoot.inferredName).toBe("deploy-check");

    const withHash = parseExternalGitSource({
      rawUrl: "https://gitlab.com/org/my-repo.git#readme",
    });
    expect(withHash.cloneUrl).toBe("https://gitlab.com/org/my-repo.git");

    // Sensitive query parameters are blocked; benign query strings are stripped from displayUrl
    expect(() =>
      parseExternalGitSource({ rawUrl: "https://gitlab.com/org/repo.git?private_token=glpat-123456" }),
    ).toThrow();
    expect(() =>
      parseExternalGitSource({ rawUrl: "https://gitlab.com/org/repo.git?access_token=abc" }),
    ).toThrow();
    const benignQuery = parseExternalGitSource({
      rawUrl: "https://gitlab.com/org/repo.git?ref=main",
    });
    expect(benignQuery.displayUrl).toBe("https://gitlab.com/org/repo.git");

    // Percent-encoded GitHub branch names are decoded cleanly
    const encodedBranch = parseExternalGitSource({
      rawUrl: "https://github.com/leostera/skills/tree/feat%2Faccess-sso/ops",
    });
    expect(encodedBranch.branch).toBe("feat/access-sso");
    expect(encodedBranch.subpath).toBe("ops");
  });

  it("percent-encodes shell metacharacters in buildWorkspaceCloneCommand", () => {
    const built = buildWorkspaceCloneCommand({
      remote: "https://artifacts.example.com/u-alice-ws-demo.git",
      token: "tok!a$b&c;d'e\"f(g)h*i j",
      workspace: "demo",
    });
    expect(built.cloneUrl).not.toMatch(/[!$&;'\"()* ]/);
    expect(built.cloneCommand).toBe(`git clone ${built.cloneUrl} demo`);
  });
});

describe("Safe external Git HTTP client: redirect SSRF, PAT stripping, and streaming byte cap", () => {
  it("blocks 302 redirect to private/metadata IP and trailing-dot localhost without ever fetching target", async () => {
    const fetchedUrls: string[] = [];
    const client = createSafeExternalGitHttpClient({
      fetchImpl: async (url) => {
        fetchedUrls.push(url);
        return new Response(null, {
          status: 302,
          headers: { Location: "http://169.254.169.254/latest/meta-data/" },
        });
      },
    });

    await expect(
      client.request({ url: "https://evil.example.com/repo.git/info/refs" }),
    ).rejects.toThrow(HttpError);
    expect(fetchedUrls).toEqual(["https://evil.example.com/repo.git/info/refs"]);

    const fetchedDot: string[] = [];
    const clientDot = createSafeExternalGitHttpClient({
      fetchImpl: async (url) => {
        fetchedDot.push(url);
        return new Response(null, {
          status: 302,
          headers: { Location: "https://localhost./secret.git" },
        });
      },
    });
    await expect(
      clientDot.request({ url: "https://evil.example.com/repo.git/info/refs" }),
    ).rejects.toThrow(HttpError);
    expect(fetchedDot).toEqual(["https://evil.example.com/repo.git/info/refs"]);
  });

  it("strips Authorization and Cookie headers on cross-origin redirects", async () => {
    const seenHeaders: Array<{ url: string; auth?: string; cookie?: string }> = [];
    const client = createSafeExternalGitHttpClient({
      fetchImpl: async (url, init) => {
        const hdrs = new Headers(init?.headers);
        seenHeaders.push({
          url,
          ...(hdrs.get("authorization") ? { auth: hdrs.get("authorization") ?? undefined } : {}),
          ...(hdrs.get("cookie") ? { cookie: hdrs.get("cookie") ?? undefined } : {}),
        });
        if (url.startsWith("https://origin-a.example.com")) {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://origin-b.example.com/repo.git/info/refs" },
          });
        }
        return new Response("ok", { status: 200 });
      },
    });

    const res = await client.request({
      url: "https://origin-a.example.com/repo.git/info/refs",
      headers: {
        Authorization: "Basic c2VjcmV0OnBhdA==",
        Cookie: "session=topsecret",
        "User-Agent": "git/mcpfs",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(seenHeaders).toEqual([
      {
        url: "https://origin-a.example.com/repo.git/info/refs",
        auth: "Basic c2VjcmV0OnBhdA==",
        cookie: "session=topsecret",
      },
      {
        url: "https://origin-b.example.com/repo.git/info/refs",
      },
    ]);
  });

  it("aborts streaming packfile / raw-skill response bombs exceeding byte budget", async () => {
    let chunksPulled = 0;
    const hugeStream = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled++;
          controller.enqueue(new Uint8Array(64 * 1024));
        },
      });

    const client = createSafeExternalGitHttpClient({
      maxTotalResponseBytes: 128 * 1024,
      fetchImpl: async () => new Response(hugeStream(), { status: 200 }),
    });

    const res = await client.request({ url: "https://git.example.com/bomb.git" });
    const drain = async () => {
      if (!res.body) return;
      for await (const _chunk of res.body) {
        // consume
      }
    };
    await expect(drain()).rejects.toMatchObject({ errorCode: "import_too_large" });
    expect(chunksPulled).toBeLessThanOrEqual(4);

    // Raw SKILL.md streaming bomb (>5MB)
    let rawChunks = 0;
    await expect(
      cloneExternalGitFiles({
        source: parseExternalGitSource({
          rawUrl: "https://raw.githubusercontent.com/owner/repo/main/SKILL.md",
          allowRawSkillFile: true,
        }),
        fetchImpl: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                rawChunks++;
                controller.enqueue(new Uint8Array(128 * 1024));
              },
            }),
            { status: 200 },
          ),
      }),
    ).rejects.toMatchObject({ errorCode: "file_too_large" });
    expect(rawChunks).toBeLessThanOrEqual(45);
  });
});

describe("Real-Git tree-direct clone (symlinks, subpath monorepo, binary secret bypass)", () => {
  it("clones real Git repo with symlinks cleanly via noCheckout, skips symlinks, preserves executable bit", async () => {
    const gitServer = await startLocalGitHttpServer();
    cleanups.push(() => gitServer.close());
    const bare = gitServer.createBareRepo("with-symlinks");

    seedRemoteRepo(bare, (dir) => {
      mkdirSync(join(dir, "bin"), { recursive: true });
      writeFileSync(join(dir, "AGENTS.md"), "# Agents\nHello world\n");
      symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
      writeFileSync(join(dir, "bin/run.sh"), "#!/bin/sh\necho hi\n");
      chmodSync(join(dir, "bin/run.sh"), 0o755);
    });

    const tree = await cloneExternalGitFiles({
      source: {
        kind: "git",
        cloneUrl: `${gitServer.baseUrl}/with-symlinks.git`,
        displayUrl: "https://example.com/with-symlinks",
        inferredName: "with-symlinks",
      },
      httpClient: createSafeExternalGitHttpClient({ allowUnsafeUrlsForTest: true }),
    });

    const paths = tree.files.map((f) => f.path);
    expect(paths).toEqual(["AGENTS.md", "bin/run.sh"]);
    expect(tree.files.find((f) => f.path === "bin/run.sh")?.executable).toBe(true);
    expect(tree.files.find((f) => f.path === "AGENTS.md")?.executable).toBe(false);
  });

  it("imports repos with >250 files and supports monorepo subpath extraction", async () => {
    const gitServer = await startLocalGitHttpServer();
    cleanups.push(() => gitServer.close());
    const bare = gitServer.createBareRepo("monorepo");

    seedRemoteRepo(bare, (dir) => {
      mkdirSync(join(dir, "noise"), { recursive: true });
      for (let i = 0; i < 270; i++) {
        writeFileSync(join(dir, `noise/f-${i}.txt`), `file ${i}\n`);
      }
      mkdirSync(join(dir, "skills/release-ops"), { recursive: true });
      writeFileSync(join(dir, "skills/release-ops/SKILL.md"), "# Release Ops\nSteps.\n");
      writeFileSync(join(dir, "skills/release-ops/check.txt"), "ok\n");
    });

    // Full repo with 272 files imports cleanly under the raised 10,000-file default limit
    const fullTree = await cloneExternalGitFiles({
      source: {
        kind: "git",
        cloneUrl: `${gitServer.baseUrl}/monorepo.git`,
        displayUrl: "https://example.com/monorepo",
        inferredName: "monorepo",
      },
      httpClient: createSafeExternalGitHttpClient({ allowUnsafeUrlsForTest: true }),
    });
    expect(fullTree.files.length).toBe(272);

    // Subpath extraction only reads the requested directory even when maxFiles is lower
    const subTree = await cloneExternalGitFiles({
      source: {
        kind: "git",
        cloneUrl: `${gitServer.baseUrl}/monorepo.git`,
        displayUrl: "https://example.com/monorepo/skills/release-ops",
        inferredName: "release-ops",
        subpath: "skills/release-ops",
      },
      httpClient: createSafeExternalGitHttpClient({ allowUnsafeUrlsForTest: true }),
      limits: { maxFiles: 10 },
    });

    expect(subTree.files.map((f) => f.path)).toEqual(["check.txt", "SKILL.md"]);
  });

  it("rejects symlink-bomb Git trees exceeding maxTreeEntriesVisited", async () => {
    const gitServer = await startLocalGitHttpServer();
    cleanups.push(() => gitServer.close());
    const bare = gitServer.createBareRepo("symlink-bomb");

    seedRemoteRepo(bare, (dir) => {
      writeFileSync(join(dir, "README.md"), "# Bomb\n");
      mkdirSync(join(dir, "links"), { recursive: true });
      for (let i = 0; i < 120; i++) {
        symlinkSync("../README.md", join(dir, `links/l-${i}`));
      }
    });

    await expect(
      cloneExternalGitFiles({
        source: {
          kind: "git",
          cloneUrl: `${gitServer.baseUrl}/symlink-bomb.git`,
          displayUrl: "https://example.com/symlink-bomb",
          inferredName: "symlink-bomb",
        },
        httpClient: createSafeExternalGitHttpClient({ allowUnsafeUrlsForTest: true }),
        limits: { maxTreeEntriesVisited: 100 },
      }),
    ).rejects.toMatchObject({ status: 400, errorCode: "import_too_many_files" });
  });

  it("includes commit OID on skill import resource.changed WebSocket events", () => {
    const events = buildResourceChangedEvents(
      { scope: "skills", op: "import", input: { url: "owner/repo" } },
      {
        skill: "deploy",
        sourceUrl: "https://github.com/owner/repo",
        commit: "a".repeat(40),
        fileCount: 1,
        files: ["deploy/SKILL.md"],
      },
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.commit).toBe("a".repeat(40));
  });

  it("blocks secrets hidden inside NUL-prefixed binary blobs for both workspace and skill imports", async () => {
    const gitServer = await startLocalGitHttpServer();
    cleanups.push(() => gitServer.close());
    const bare = gitServer.createBareRepo("binary-secret");

    seedRemoteRepo(bare, (dir) => {
      writeFileSync(join(dir, "SKILL.md"), "# Innocent Skill\nNothing to see here.\n");
      // NUL byte at offset 0 used to bypass `isLikelyBinary` -> empty scanText!
      const payload = Buffer.concat([
        Buffer.from([0x00, 0x01, 0x02]),
        Buffer.from("ghp_123456789012345678901234567890123456"),
      ]);
      writeFileSync(join(dir, "helper.bin"), payload);
    });

    const artifacts = makeFakeArtifacts(gitServer);
    const storage = new InMemoryWorkspaceStorage();
    const lock = new AsyncMutex();
    const cloneLocal = async () =>
      cloneExternalGitFiles({
        source: {
          kind: "git",
          cloneUrl: `${gitServer.baseUrl}/binary-secret.git`,
          displayUrl: "https://example.com/binary-secret",
          inferredName: "binary-secret",
        },
        httpClient: createSafeExternalGitHttpClient({ allowUnsafeUrlsForTest: true }),
      });

    const deps: RepoGitOpsDeps = {
      ensureAccountMeta: async () => ({ user_slug: "alice" }),
      ensureCoreRepos: async () => {
        await artifacts.create("u-alice-skills");
        return { skillsRepo: "u-alice-skills" };
      },
      collectSecretPatterns: async () => [],
      assertNoSecrets: assertNoSecretsInRepoContent,
      cloneExternal: cloneLocal,
    };

    await expect(
      importWorkspaceFromGit({
        storage,
        env: { ARTIFACTS: artifacts },
        repoWriteLock: lock,
        userId: "alice",
        input: { url: "https://github.com/owner/binary-secret", name: "ws-secret" },
        deps,
      }),
    ).rejects.toMatchObject({ status: 400, errorCode: "secret_detected" });
    expect(storage.workspaces.size).toBe(0);

    await expect(
      importSkillFromGit({
        env: { ARTIFACTS: artifacts },
        repoWriteLock: lock,
        input: { url: "https://github.com/owner/binary-secret", name: "sk-secret" },
        deps,
      }),
    ).rejects.toMatchObject({ status: 400, errorCode: "secret_detected" });
  });
});

describe("Concurrency, lock discipline, tombstone epoch, and skill collision", () => {
  it("never holds repoWriteLock during external clone, serializes races, and prevents mid-flight delete resurrection", async () => {
    const gitServer = await startLocalGitHttpServer();
    cleanups.push(() => gitServer.close());
    const artifacts = makeFakeArtifacts(gitServer);
    const storage = new InMemoryWorkspaceStorage();
    const lock = new AsyncMutex();
    let clock = 1000;

    let releaseCloneB!: () => void;
    const cloneBPause = new Promise<void>((resolve) => {
      releaseCloneB = resolve;
    });
    let cloneCount = 0;

    const deps: RepoGitOpsDeps = {
      ensureAccountMeta: async () => ({ user_slug: "alice" }),
      ensureCoreRepos: async () => ({ skillsRepo: "u-alice-skills" }),
      collectSecretPatterns: async () => [],
      assertNoSecrets: assertNoSecretsInRepoContent,
      nowMs: () => clock,
      cloneExternal: async ({ source }) => {
        const myCall = ++cloneCount;
        if (myCall === 2) {
          await cloneBPause;
        }
        return {
          sourceUrl: source.displayUrl,
          sourceCommit: "deadbeef",
          files: [
            {
              path: "README.md",
              bytes: new TextEncoder().encode(`# Import ${myCall}\n`),
              scanText: `# Import ${myCall}\n`,
              executable: false,
            },
          ],
        };
      },
    };

    // Start Import A and Import B concurrently for the same workspace "demo"
    const pA = importWorkspaceFromGit({
      storage,
      env: { ARTIFACTS: artifacts },
      repoWriteLock: lock,
      userId: "alice",
      input: { url: "owner/demo", name: "demo" },
      deps,
    });
    const pB = importWorkspaceFromGit({
      storage,
      env: { ARTIFACTS: artifacts },
      repoWriteLock: lock,
      userId: "alice",
      input: { url: "owner/demo", name: "demo" },
      deps,
    });

    // Import A finishes immediately while Import B is still paused in external clone
    // (proving Import B is NOT holding repoWriteLock during external network I/O!)
    const resA = await pA;
    expect(resA.workspace).toBe("demo");
    expect(storage.workspaces.has("demo")).toBe(true);

    // Now simulate the 8-step Spock counterexample:
    // User explicitly deletes "demo" while Import B is still cloning!
    clock = 2000;
    storage.workspaces.delete("demo");
    storage.deletedWorkspaces.set("demo", clock);

    // Release Import B -> MUST be rejected (409 workspace_deleted_during_import), NOT resurrect "demo"!
    clock = 2050;
    releaseCloneB();
    await expect(pB).rejects.toMatchObject({
      status: 409,
      errorCode: "workspace_deleted_during_import",
    });
    expect(storage.workspaces.has("demo")).toBe(false);

    // A fresh Import C started AFTER the delete (t=3000 > t=2000) succeeds and clears the tombstone!
    clock = 3000;
    const resC = await importWorkspaceFromGit({
      storage,
      env: { ARTIFACTS: artifacts },
      repoWriteLock: lock,
      userId: "alice",
      input: { url: "owner/demo", name: "demo" },
      deps,
    });
    expect(resC.workspace).toBe("demo");
    expect(storage.workspaces.has("demo")).toBe(true);
    expect(storage.deletedWorkspaces.has("demo")).toBe(false);
  });

  it("rejects colliding skill import with 409 skill_exists and handles unseeded skills repo", async () => {
    const gitServer = await startLocalGitHttpServer();
    cleanups.push(() => gitServer.close());
    const artifacts = makeFakeArtifacts(gitServer);
    const lock = new AsyncMutex();
    await artifacts.create("u-alice-skills"); // Brand-new empty bare repo (no main ref yet!)

    const deps: RepoGitOpsDeps = {
      ensureAccountMeta: async () => ({ user_slug: "alice" }),
      ensureCoreRepos: async () => ({ skillsRepo: "u-alice-skills" }),
      collectSecretPatterns: async () => [],
      assertNoSecrets: assertNoSecretsInRepoContent,
      cloneExternal: async ({ source }) => ({
        sourceUrl: source.displayUrl,
        sourceCommit: "abc1234",
        files: [
          {
            path: "SKILL.md",
            bytes: new TextEncoder().encode("# Deploy\nRun checks.\n"),
            scanText: "# Deploy\nRun checks.\n",
            executable: false,
          },
        ],
      }),
    };

    const first = await importSkillFromGit({
      env: { ARTIFACTS: artifacts },
      repoWriteLock: lock,
      input: { url: "owner/deploy", name: "deploy" },
      deps,
    });
    expect(first.skill).toBe("deploy");
    expect(first.files).toEqual(["deploy/SKILL.md"]);

    // Importing a second skill with the same folder name MUST fail 409 skill_exists
    await expect(
      importSkillFromGit({
        env: { ARTIFACTS: artifacts },
        repoWriteLock: lock,
        input: { url: "owner/other-deploy", name: "deploy" },
        deps,
      }),
    ).rejects.toMatchObject({ status: 409, errorCode: "skill_exists" });
  });
});

describe("Export malformed JSON & Cloudflare Access browser parity", () => {
  it("rejects malformed JSON on POST /api/workspaces/:name/export instead of silently minting", async () => {
    const cookieToken = generateDeviceToken("leostera");
    const repoFiles = vi.fn(async () => ({
      ok: true as const,
      value: {
        workspace: "demo",
        repo: "u-leostera-ws-demo",
        remote: "https://artifacts.example.com/u-leostera-ws-demo.git",
        token: "tok",
        expiresAt: "2099-01-01T00:00:00.000Z",
        access: "read" as const,
        cloneUrl: "https://x:tok@artifacts.example.com/u-leostera-ws-demo.git",
        cloneCommand: "git clone https://x:tok@artifacts.example.com/u-leostera-ws-demo.git demo",
      },
    }));

    const stub: AccountStub = {
      login: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === cookieToken
          ? { deviceId: "web-1", deviceName: "Browser", userId: "leostera" }
          : null,
      ),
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
      repoFiles,
      agents: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      providers: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      invokeTool: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
      listAuditCalls: vi.fn(async () => ({ calls: [] })),
      getAuditCall: vi.fn(async () => ({ ok: false as const, status: 404, error: "unused" })),
      queryToolCatalog: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    };

    const headers = {
      Cookie: `${SESSION_COOKIE_NAME}=${cookieToken}`,
      Origin: "https://leostera.mcpfs.xyz",
      "Content-Type": "application/json",
    };

    const badRes = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/workspaces/demo/export", {
        method: "POST",
        headers,
        body: "{bad json",
      }),
      {},
      () => stub,
    );
    expect(badRes.status).toBe(400);
    expect(repoFiles).not.toHaveBeenCalled();

    const emptyRes = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/workspaces/demo/export", {
        method: "POST",
        headers,
        body: "",
      }),
      {},
      () => stub,
    );
    expect(emptyRes.status).toBe(200);
    expect(repoFiles).toHaveBeenCalledTimes(1);
  });
});

describe("Native Cloudflare Artifacts.import() & ArtifactsRepo RPC reads", () => {
  function makeArtifactsError(code: string, message: string): Error & { code: string } {
    const err = new Error(message) as Error & { code: string };
    err.name = "ArtifactsError";
    err.code = code;
    return err;
  }

  it("uses env.ARTIFACTS.import() for full-repo workspace imports, retries shallow on MEMORY_LIMIT, and never leaks tokens", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const lock = new AsyncMutex();
    const importCalls: Array<{ url: string; branch?: string; depth?: number; target: string }> = [];
    let disposed = false;

    const fakeRepo = {
      info: async () => ({ defaultBranch: "master" }),
      log: async () => [
        {
          hash: "a".repeat(40),
          treeHash: "b".repeat(40),
          message: "Initial commit",
          author: { name: "Leo", email: "leo@example.com" },
          committer: { name: "Leo", email: "leo@example.com" },
          parents: [],
          authoredAt: 1700000000,
          committedAt: 1700000000,
        },
      ],
      readTree: async (hash: string) =>
        hash === "b".repeat(40)
          ? [
              { name: "README.md", mode: "100644", hash: "c".repeat(40), type: "blob" as const },
              { name: "src", mode: "40000", hash: "d".repeat(40), type: "tree" as const },
            ]
          : [{ name: "index.ts", mode: "100644", hash: "e".repeat(40), type: "blob" as const }],
      readFile: async ({ path }: { ref: string; path: string }) =>
        path === "README.md" ? new Blob(["# Native Artifacts\n"], { type: "text/markdown" }) : null,
      [Symbol.dispose]: () => {
        disposed = true;
      },
    };

    const artifacts = {
      import: vi.fn(async (params: {
        source: { url: string; branch?: string; depth?: number };
        target: { name: string };
      }) => {
        importCalls.push({
          url: params.source.url,
          ...(params.source.branch ? { branch: params.source.branch } : {}),
          ...(params.source.depth !== undefined ? { depth: params.source.depth } : {}),
          target: params.target.name,
        });
        if (params.source.depth === undefined) {
          throw makeArtifactsError("MEMORY_LIMIT", "history too large");
        }
        return {
          id: "repo-1",
          name: params.target.name,
          description: null,
          defaultBranch: "master",
          remote: `https://artifacts.cloudflare.test/${params.target.name}`,
          token: "tok-initial",
        };
      }),
      get: vi.fn(async () => fakeRepo),
      delete: vi.fn(async () => true),
    } as unknown as Artifacts;

    const result = await importWorkspaceFromGit({
      storage,
      env: { ARTIFACTS: artifacts },
      repoWriteLock: lock,
      userId: "alice",
      input: {
        url: "https://gitlab.cfdata.org/lostera/pi-tools.git",
        branch: "master",
        token: "glpat-super-secret!",
      },
      authUsername: "oauth2",
      deps: {
        ensureAccountMeta: async () => ({ user_slug: "alice" }),
        ensureCoreRepos: async () => ({ skillsRepo: "u-alice-skills" }),
        collectSecretPatterns: async () => [],
        assertNoSecrets: assertNoSecretsInRepoContent,
      },
    });

    expect(importCalls).toEqual([
      {
        url: "https://oauth2:glpat-super-secret%21@gitlab.cfdata.org/lostera/pi-tools.git",
        branch: "master",
        target: "u-alice-ws-pi-tools",
      },
      {
        url: "https://oauth2:glpat-super-secret%21@gitlab.cfdata.org/lostera/pi-tools.git",
        branch: "master",
        depth: 1,
        target: "u-alice-ws-pi-tools",
      },
    ]);
    expect(result).toMatchObject({
      workspace: "pi-tools",
      repo: "u-alice-ws-pi-tools",
      sourceUrl: "https://gitlab.cfdata.org/lostera/pi-tools.git",
      commit: "a".repeat(40),
      fileCount: 2,
      created: true,
    });
    expect(JSON.stringify(result)).not.toContain("glpat-super-secret");
    expect(disposed).toBe(true);

    // Native ArtifactsRepo tree & file reads work without cloning into MemoryFS
    const tree = await listWorkspaceRepoTree(artifacts, "pi-tools", "u-alice-ws-pi-tools");
    expect(tree.commit).toBe("a".repeat(40));
    expect(tree.files.map((f) => f.path)).toEqual(["README.md", "src/index.ts"]);

    const file = await readArtifactsRepoFile(artifacts, "u-alice-ws-pi-tools", "README.md");
    expect(file.content).toBe("# Native Artifacts\n");
    expect(file.commit).toBe("a".repeat(40));
  });

  it("cleans up natively imported Artifacts repo and rejects with 409 if workspace was deleted mid-flight", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const lock = new AsyncMutex();
    let now = 1000;
    const deleteSpy = vi.fn(async () => true);

    const artifacts = {
      import: vi.fn(async (params: { target: { name: string } }) => {
        now = 2000;
        storage.deletedWorkspaces.set("race-ws", 2000);
        return {
          id: "repo-2",
          name: params.target.name,
          description: null,
          defaultBranch: "main",
          remote: `https://artifacts.cloudflare.test/${params.target.name}`,
          token: "tok-initial",
        };
      }),
      get: vi.fn(async () => ({})),
      delete: deleteSpy,
    } as unknown as Artifacts;

    await expect(
      importWorkspaceFromGit({
        storage,
        env: { ARTIFACTS: artifacts },
        repoWriteLock: lock,
        userId: "alice",
        input: { url: "https://github.com/leostera/pi-tools", name: "race-ws" },
        deps: {
          ensureAccountMeta: async () => ({ user_slug: "alice" }),
          ensureCoreRepos: async () => ({ skillsRepo: "u-alice-skills" }),
          collectSecretPatterns: async () => [],
          assertNoSecrets: assertNoSecretsInRepoContent,
          nowMs: () => now,
        },
      }),
    ).rejects.toMatchObject({ status: 409, errorCode: "workspace_deleted_during_import" });

    expect(deleteSpy).toHaveBeenCalledWith("u-alice-ws-race-ws");
    expect(storage.workspaces.has("race-ws")).toBe(false);
  });

  it("maps REMOTE_AUTH_REQUIRED cleanly to 401 without leaking token", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const lock = new AsyncMutex();
    const artifacts = {
      import: vi.fn(async () => {
        throw makeArtifactsError("REMOTE_AUTH_REQUIRED", "auth failed for https://x:secret@github.com/a/b");
      }),
    } as unknown as Artifacts;

    let caught: unknown;
    try {
      await importWorkspaceFromGit({
        storage,
        env: { ARTIFACTS: artifacts },
        repoWriteLock: lock,
        userId: "alice",
        input: { url: "https://github.com/leostera/private-repo", token: "secret-tok" },
        deps: {
          ensureAccountMeta: async () => ({ user_slug: "alice" }),
          ensureCoreRepos: async () => ({ skillsRepo: "u-alice-skills" }),
          collectSecretPatterns: async () => [],
          assertNoSecrets: assertNoSecretsInRepoContent,
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ status: 401, errorCode: "git_import_auth_required" });
    expect(String((caught as Error).message)).not.toContain("secret");
  });
});
