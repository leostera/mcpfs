/**
 * Deterministic fault-injection & simulation tests for mcpfs-server's
 * 3-tier Artifacts cache (commit-SHA Workers Cache, DO in-memory read-token cache,
 * and DO SQLite repo_summaries cache) plus concurrent Git HTTP sync.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  deleteArtifactsRepoPath,
  enrichWorkspacesWithSummaries,
  listArtifactsRepoFileHistory,
  listSkillsRepo,
  listWorkspaceRepoTree,
  readArtifactsRepoFile,
  writeArtifactsRepoFile,
} from "../src/account/repo-files";
import { deleteWorkspaceRepo, ensureWorkspaceRepo } from "../src/account/repos";
import {
  deleteRepoSummaryFromSql,
  readRepoSummaryFromSql,
  RepoReadTokenCache,
  type ArtifactsCacheContext,
  type ArtifactsEdgeCacheLike,
} from "../src/projection/artifacts-cache";
import { parseRepoFileWriteInput } from "../src/types";

const execFileAsync = promisify(execFile);

// ============================================================================
// Seeded PRNG (Mulberry32) & Virtual Clock
// ============================================================================

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// Real Local git-http-backend Server with Token Auth & Per-Endpoint Faults
// ============================================================================

function findGitHttpBackend(): string {
  const execPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  return join(execPath, "git-http-backend");
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "sim",
      GIT_AUTHOR_EMAIL: "sim@mcpfs.test",
      GIT_COMMITTER_NAME: "sim",
      GIT_COMMITTER_EMAIL: "sim@mcpfs.test",
    },
  });
}

async function gitAsync(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "sim",
      GIT_AUTHOR_EMAIL: "sim@mcpfs.test",
      GIT_COMMITTER_NAME: "sim",
      GIT_COMMITTER_EMAIL: "sim@mcpfs.test",
    },
  });
  return stdout;
}

interface SimGitServer {
  readonly baseUrl: string;
  readonly rootDir: string;
  readonly repos: Map<string, string>;
  validToken: string;
  tokenEpoch: number;
  uploadPackFaults: number[];
  infoRefsFaults: number[];
  requestLog: string[];
  createBareRepo(repoName: string, seedFiles?: Record<string, string>): string;
  deleteBareRepo(repoName: string): void;
  rotateToken(): string;
  externalPush(repoName: string, files: Record<string, string>, message: string): Promise<string>;
  close(): Promise<void>;
}

async function startSimGitServer(): Promise<SimGitServer> {
  const rootDir = mkdtempSync(join(tmpdir(), "mcpfs-cache-dst-"));
  const backendPath = findGitHttpBackend();
  const repos = new Map<string, string>();
  const uploadPackFaults: number[] = [];
  const infoRefsFaults: number[] = [];
  const requestLog: string[] = [];
  let tokenEpoch = 1;
  let validToken = "tok-epoch-1";

  const extractBasicPassword = (authHeader: string | undefined): string | null => {
    if (!authHeader) return null;
    if (authHeader.startsWith("Basic ")) {
      const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
      const idx = decoded.indexOf(":");
      return idx >= 0 ? decoded.slice(idx + 1) : decoded;
    }
    if (authHeader.startsWith("Bearer ")) {
      return authHeader.slice(7);
    }
    return null;
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathInfo = parsedUrl.pathname;
      const query = parsedUrl.search.slice(1);
      requestLog.push(`${req.method ?? "GET"} ${pathInfo}${parsedUrl.search}`);

      // Enforce token auth on every Git HTTP request.
      const pass = extractBasicPassword(req.headers.authorization);
      if (pass !== validToken) {
        res.statusCode = 401;
        res.setHeader("WWW-Authenticate", 'Basic realm="mcpfs-sim"');
        res.end("Unauthorized");
        return;
      }

      if (pathInfo.endsWith("/info/refs") && infoRefsFaults.length > 0) {
        const code = infoRefsFaults.shift()!;
        res.statusCode = code;
        res.end(`Injected info/refs fault ${code}`);
        return;
      }
      if (pathInfo.endsWith("/git-upload-pack") && uploadPackFaults.length > 0) {
        const code = uploadPackFaults.shift()!;
        res.statusCode = code;
        res.end(`Injected upload-pack fault ${code}`);
        return;
      }

      const child = spawn(backendPath, [], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: rootDir,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: pathInfo,
          QUERY_STRING: query,
          REQUEST_METHOD: req.method ?? "GET",
          CONTENT_TYPE: req.headers["content-type"] ?? "",
          CONTENT_LENGTH: String(body.length),
          REMOTE_USER: "x",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const outChunks: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => outChunks.push(d));
      child.on("close", () => {
        const raw = Buffer.concat(outChunks);
        let splitAt = raw.indexOf("\r\n\r\n");
        let sepLen = 4;
        if (splitAt === -1) {
          splitAt = raw.indexOf("\n\n");
          sepLen = 2;
        }
        if (splitAt === -1) {
          res.statusCode = 500;
          res.end("CGI missing header terminator");
          return;
        }
        const headerStr = raw.subarray(0, splitAt).toString("utf8");
        const respBody = raw.subarray(splitAt + sepLen);
        let status = 200;
        for (const line of headerStr.split(/\r?\n/)) {
          const idx = line.indexOf(":");
          if (idx <= 0) continue;
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k.toLowerCase() === "status") {
            const code = parseInt(v.split(/\s+/)[0] ?? "200", 10);
            if (!Number.isNaN(code)) status = code;
          } else {
            res.setHeader(k, v);
          }
        }
        res.statusCode = status;
        res.end(respBody);
      });

      child.stdin.end(body);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected server addr");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let pushCounter = 0;

  const createBareRepo = (repoName: string, seedFiles?: Record<string, string>): string => {
    const bareDir = join(rootDir, `${repoName}.git`);
    rmSync(bareDir, { recursive: true, force: true });
    gitSync(rootDir, ["init", "--bare", "--initial-branch=main", bareDir]);
    gitSync(bareDir, ["config", "http.receivepack", "true"]);
    gitSync(bareDir, ["config", "http.uploadpack", "true"]);
    repos.set(repoName, bareDir);

    if (seedFiles && Object.keys(seedFiles).length > 0) {
      const seedDir = join(rootDir, `seed-${repoName}-${++pushCounter}`);
      gitSync(rootDir, ["clone", bareDir, seedDir]);
      gitSync(seedDir, ["checkout", "-B", "main"]);
      for (const [rel, content] of Object.entries(seedFiles)) {
        const full = join(seedDir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
      gitSync(seedDir, ["add", "-A"]);
      gitSync(seedDir, ["commit", "-m", "seed"]);
      gitSync(seedDir, ["push", "-u", "origin", "main"]);
      rmSync(seedDir, { recursive: true, force: true });
    }
    return bareDir;
  };

  const deleteBareRepo = (repoName: string): void => {
    const bareDir = repos.get(repoName);
    if (bareDir) {
      rmSync(bareDir, { recursive: true, force: true });
      repos.delete(repoName);
    }
  };

  const externalPush = async (
    repoName: string,
    files: Record<string, string>,
    message: string,
  ): Promise<string> => {
    const bareDir = repos.get(repoName);
    if (!bareDir) throw new Error(`missing repo ${repoName}`);
    const work = join(rootDir, `ext-${repoName}-${++pushCounter}`);
    await gitAsync(rootDir, ["clone", bareDir, work]);
    await gitAsync(work, ["checkout", "-B", "main"]);
    for (const [rel, content] of Object.entries(files)) {
      writeFileSync(join(work, rel), content);
    }
    await gitAsync(work, ["add", "-A"]);
    await gitAsync(work, ["commit", "-m", message]);
    await gitAsync(work, ["push", "origin", "main"]);
    const oid = (await gitAsync(work, ["rev-parse", "HEAD"])).trim();
    rmSync(work, { recursive: true, force: true });
    return oid;
  };

  return {
    baseUrl,
    rootDir,
    repos,
    get validToken() {
      return validToken;
    },
    set validToken(v: string) {
      validToken = v;
    },
    get tokenEpoch() {
      return tokenEpoch;
    },
    uploadPackFaults,
    infoRefsFaults,
    requestLog,
    createBareRepo,
    deleteBareRepo,
    rotateToken() {
      tokenEpoch += 1;
      validToken = `tok-epoch-${tokenEpoch}`;
      return validToken;
    },
    externalPush,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

// ============================================================================
// Fault-Injecting Edge Cache & SQLite DO Storage Fakes
// ============================================================================

class FaultyEdgeCache implements ArtifactsEdgeCacheLike {
  readonly store = new Map<string, string>();
  readonly pendingWaitUntil: Promise<unknown>[] = [];
  matchFailRate = 0;
  putFailRate = 0;
  corruptReadRate = 0;
  dropWaitUntilRate = 0;
  matchHits = 0;
  matchMisses = 0;
  private readonly rng: () => number;

  constructor(seed: number) {
    this.rng = createRng(seed);
  }

  async match(request: Request): Promise<Response | undefined> {
    if (this.matchFailRate > 0 && this.rng() < this.matchFailRate) {
      throw new Error("Simulated Workers Cache match failure");
    }
    const raw = this.store.get(request.url);
    if (raw === undefined) {
      this.matchMisses += 1;
      return undefined;
    }
    if (this.corruptReadRate > 0 && this.rng() < this.corruptReadRate) {
      return new Response("{not-valid-json", { status: 200 });
    }
    this.matchHits += 1;
    return new Response(raw, {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  async put(request: Request, response: Response): Promise<void> {
    if (this.putFailRate > 0 && this.rng() < this.putFailRate) {
      throw new Error("Simulated Workers Cache put failure");
    }
    const text = await response.text();
    this.store.set(request.url, text);
  }

  waitUntil = (promise: Promise<unknown>): void => {
    if (this.dropWaitUntilRate > 0 && this.rng() < this.dropWaitUntilRate) {
      // Simulate dropped background work on isolate recycle.
      void promise.catch(() => undefined);
      return;
    }
    this.pendingWaitUntil.push(promise);
  };

  async drainWaitUntil(): Promise<void> {
    while (this.pendingWaitUntil.length > 0) {
      const batch = this.pendingWaitUntil.splice(0);
      await Promise.allSettled(batch);
    }
  }
}

class FaultyDoSql {
  readonly summaries = new Map<
    string,
    { repo_name: string; head_oid: string; last_commit_json: string | null; file_count: number; updated_at_ms: number }
  >();
  readonly workspaces = new Map<
    string,
    { name: string; repo: string; remote: string; created_at: string }
  >();
  failRate = 0;
  private readonly rng: () => number;

  constructor(seed: number) {
    this.rng = createRng(seed ^ 0x55aa55aa);
  }

  asSqlStorage(): SqlStorage {
    return {
      exec: (query: string, ...bindings: unknown[]) => {
        if (this.failRate > 0 && this.rng() < this.failRate && query.includes("repo_summaries")) {
          throw new Error("Simulated transient SQLite busy error");
        }
        if (query.startsWith("SELECT") && query.includes("FROM repo_summaries WHERE repo_name = ?")) {
          const row = this.summaries.get(String(bindings[0]));
          return { toArray: () => (row ? [row] : []) };
        }
        if (query.includes("INSERT INTO repo_summaries")) {
          const repoName = String(bindings[0]);
          this.summaries.set(repoName, {
            repo_name: repoName,
            head_oid: String(bindings[1]),
            last_commit_json: bindings[2] === null ? null : String(bindings[2]),
            file_count: Number(bindings[3]),
            updated_at_ms: Number(bindings[4]),
          });
          return { toArray: () => [] };
        }
        if (query.includes("DELETE FROM repo_summaries WHERE repo_name = ?")) {
          this.summaries.delete(String(bindings[0]));
          return { toArray: () => [] };
        }
        if (query.startsWith("SELECT name, repo, remote, created_at FROM workspaces WHERE name = ?")) {
          const row = this.workspaces.get(String(bindings[0]));
          return { toArray: () => (row ? [row] : []) };
        }
        if (query.startsWith("INSERT INTO workspaces")) {
          this.workspaces.set(String(bindings[0]), {
            name: String(bindings[0]),
            repo: String(bindings[1]),
            remote: String(bindings[2]),
            created_at: String(bindings[3]),
          });
          return { toArray: () => [] };
        }
        if (query.startsWith("DELETE FROM workspaces WHERE name = ?")) {
          this.workspaces.delete(String(bindings[0]));
          return { toArray: () => [] };
        }
        return { toArray: () => [] };
      },
    } as unknown as SqlStorage;
  }
}

function makeSimArtifacts(
  srv: SimGitServer,
  opts?: {
    mintDelayMs?: () => number;
    onMint?: (repoName: string, scope: string) => void;
    tokenTtlMs?: number;
  },
): Artifacts {
  return {
    get: async (repoName: string) => {
      if (!srv.repos.has(repoName)) {
        throw new Error(`Repository "${repoName}" not found (NOT_FOUND)`);
      }
      return {
        info: async () => ({ remote: `${srv.baseUrl}/${repoName}.git` }),
        createToken: async (scope: "read" | "write" = "write") => {
          opts?.onMint?.(repoName, scope);
          const delay = opts?.mintDelayMs?.() ?? 0;
          if (delay > 0) {
            await new Promise((r) => setTimeout(r, delay));
          }
          const ttlMs = opts?.tokenTtlMs ?? 3600_000;
          return {
            plaintext: srv.validToken,
            expiresAt: new Date(Date.now() + ttlMs).toISOString(),
          };
        },
        [Symbol.dispose]: () => {},
      };
    },
    create: async (repoName: string) => {
      srv.createBareRepo(repoName);
      return { remote: `${srv.baseUrl}/${repoName}.git`, token: srv.validToken };
    },
    delete: async (repoName: string) => {
      srv.deleteBareRepo(repoName);
      return true;
    },
  } as unknown as Artifacts;
}

// ============================================================================
// Tests
// ============================================================================

describe("mcpfs-server deterministic cache & sync fault-injection simulations", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  // ==========================================================================
  // TEST 1: RepoReadTokenCache getOrMint <-> invalidate generation race
  // ==========================================================================
  it("RepoReadTokenCache invalidate() prevents in-flight slow mint() from resurrecting a stale token", async () => {
    const cache = new RepoReadTokenCache();
    let releaseFirstMint!: (v: { remote: string; token: string; expiresAt: string }) => void;
    const firstMintPromise = new Promise<{ remote: string; token: string; expiresAt: string }>((r) => {
      releaseFirstMint = r;
    });

    const now = 1_700_000_000_000;
    const futureExp = new Date(now + 3600_000).toISOString();

    // Caller 1 starts minting a token for u-alice-ws-demo.
    const caller1 = cache.getOrMint("u-alice-ws-demo", () => firstMintPromise, now);

    // Mid-flight, workspace is deleted (or 401 received) -> invalidate() fires!
    cache.invalidate("u-alice-ws-demo");

    // Caller 2 arrives right after invalidate() -> MUST start a fresh mint, NOT join stale inflight!
    let mint2Calls = 0;
    const caller2 = cache.getOrMint(
      "u-alice-ws-demo",
      async () => {
        mint2Calls += 1;
        return { remote: "https://remote/v2", token: "tok-fresh-v2", expiresAt: futureExp };
      },
      now,
    );
    const res2 = await caller2;
    expect(mint2Calls).toBe(1);
    expect(res2.token).toBe("tok-fresh-v2");

    // Now the stale first mint finally resolves!
    releaseFirstMint({ remote: "https://remote/v1", token: "tok-stale-dead-v1", expiresAt: futureExp });
    await caller1;

    // Subsequent reads MUST still get tok-fresh-v2, NEVER the resurrected tok-stale-dead-v1!
    let mint3Calls = 0;
    const res3 = await cache.getOrMint(
      "u-alice-ws-demo",
      async () => {
        mint3Calls += 1;
        return { remote: "https://remote/v3", token: "tok-v3", expiresAt: futureExp };
      },
      now,
    );
    expect(mint3Calls).toBe(0);
    expect(res3.token).toBe("tok-fresh-v2");
  });

  // ==========================================================================
  // TEST 2: Mid-clone token revocation (info/refs 200 -> git-upload-pack 401)
  // ==========================================================================
  it("invalidates cached read token and transparently retries when 401 occurs mid-clone on git-upload-pack", async () => {
    const srv = await startSimGitServer();
    cleanups.push(() => srv.close());
    srv.createBareRepo("u-alice-skills", { "hello.md": "v1 content\n" });

    let mintCount = 0;
    const artifacts = makeSimArtifacts(srv, {
      onMint: () => {
        mintCount += 1;
      },
    });
    const edgeCache = new FaultyEdgeCache(0x101);
    const readTokens = new RepoReadTokenCache();
    const cache: ArtifactsCacheContext = {
      edgeCache,
      waitUntil: edgeCache.waitUntil,
      readTokens,
    };

    // Warm the read token cache with tok-epoch-1.
    const first = await readArtifactsRepoFile(artifacts, "u-alice-skills", "hello.md", { cache });
    expect(first.content).toBe("v1 content\n");
    expect(mintCount).toBe(1);

    // External push creates a new commit (so edge cache misses on the new OID).
    await srv.externalPush("u-alice-skills", { "hello.md": "v2 content\n" }, "v2");

    // Inject a 401 specifically on git-upload-pack AFTER listServerRefs succeeds!
    srv.uploadPackFaults.push(401);

    const second = await readArtifactsRepoFile(artifacts, "u-alice-skills", "hello.md", { cache });
    expect(second.content).toBe("v2 content\n");
    // Must have invalidated and minted a fresh token on the mid-clone 401!
    expect(mintCount).toBe(2);
  });

  // ==========================================================================
  // TEST 3: DO eviction/reset + Workers Cache + SQLite summary consistency
  // ==========================================================================
  it("survives DO memory eviction while keeping SQLite summaries and Workers Cache consistent across commits and deletes", async () => {
    const srv = await startSimGitServer();
    cleanups.push(() => srv.close());
    srv.createBareRepo("u-alice-ws-demo", { ".gitkeep": "", "a.md": "v1\n" });

    const edgeCache = new FaultyEdgeCache(0x202);
    const sqlStore = new FaultyDoSql(0x202);
    sqlStore.workspaces.set("demo", {
      name: "demo",
      repo: "u-alice-ws-demo",
      remote: `${srv.baseUrl}/u-alice-ws-demo.git`,
      created_at: "2026-01-01T00:00:00.000Z",
    });

    let readTokens = new RepoReadTokenCache();
    const makeCacheCtx = (): ArtifactsCacheContext => ({
      edgeCache,
      waitUntil: edgeCache.waitUntil,
      readTokens,
      sql: sqlStore.asSqlStorage(),
    });
    const artifacts = makeSimArtifacts(srv);

    // 1. Cold tree read populates edge cache + SQLite repo_summaries.
    const tree1 = await listWorkspaceRepoTree(artifacts, "demo", "u-alice-ws-demo", makeCacheCtx());
    await edgeCache.drainWaitUntil();
    expect(tree1.files.some((f) => f.path === "a.md")).toBe(true);
    expect(readRepoSummaryFromSql(sqlStore.asSqlStorage(), "u-alice-ws-demo", tree1.commit!)).toEqual({
      lastCommit: expect.objectContaining({ oid: tree1.commit }),
      fileCount: 1,
    });

    // 2. Simulate DO hibernation/eviction (wipes in-memory readTokens) + token rotation + external push!
    readTokens = new RepoReadTokenCache();
    srv.rotateToken();
    const oid2 = await srv.externalPush("u-alice-ws-demo", { "b.md": "from machine A\n" }, "machine-a");

    // 3. Enrich workspace summaries after eviction -> must detect new OID2 and NOT serve stale OID1!
    const enriched = await enrichWorkspacesWithSummaries(
      [
        {
          name: "demo",
          repo: "u-alice-ws-demo",
          remote: `${srv.baseUrl}/u-alice-ws-demo.git`,
          token: srv.validToken,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
      ],
      { artifacts, cache: makeCacheCtx() },
    );
    expect(enriched[0]?.lastCommit?.oid).toBe(oid2);
    expect(enriched[0]?.fileCount).toBe(2);

    // 4. Delete workspace -> must invalidate SQLite summary and read token cache cleanly.
    const deleted = await deleteWorkspaceRepo({
      sql: sqlStore.asSqlStorage(),
      artifacts,
      rawName: "demo",
    });
    readTokens.invalidate(deleted.repo);
    deleteRepoSummaryFromSql(sqlStore.asSqlStorage(), deleted.repo);
    expect(sqlStore.summaries.has("u-alice-ws-demo")).toBe(false);
    expect(sqlStore.workspaces.has("demo")).toBe(false);
  });

  // ==========================================================================
  // TEST 4: Corrupt Edge Cache, throwing put/match, and dropped waitUntil
  // ==========================================================================
  it("never fails live reads/writes when Workers Cache throws, returns corrupt JSON, or drops waitUntil", async () => {
    const srv = await startSimGitServer();
    cleanups.push(() => srv.close());
    srv.createBareRepo("u-alice-skills", { "skill/SKILL.md": "---\nname: s1\ndescription: d1\n---\nv1\n" });

    const edgeCache = new FaultyEdgeCache(0x303);
    edgeCache.matchFailRate = 0.4;
    edgeCache.putFailRate = 0.4;
    edgeCache.corruptReadRate = 0.4;
    edgeCache.dropWaitUntilRate = 0.5;

    const sqlStore = new FaultyDoSql(0x303);
    sqlStore.failRate = 0.5;

    const cache: ArtifactsCacheContext = {
      edgeCache,
      waitUntil: edgeCache.waitUntil,
      readTokens: new RepoReadTokenCache(),
      sql: sqlStore.asSqlStorage(),
    };
    const artifacts = makeSimArtifacts(srv);

    for (let i = 0; i < 6; i++) {
      const content = `---\nname: s1\ndescription: iter ${i}\n---\nbody ${i}\n`;
      const wr = await writeArtifactsRepoFile({
        artifacts,
        repoName: "u-alice-skills",
        input: { path: "skill/SKILL.md", content },
        accountSecretPatterns: [],
        cache,
      });
      expect(wr.changed).toBe(true);

      const rd = await readArtifactsRepoFile(artifacts, "u-alice-skills", "skill/SKILL.md", {
        cache,
        commitHint: wr.commit,
      });
      expect(rd.content).toBe(content);

      const list = await listSkillsRepo(artifacts, "u-alice-skills", cache);
      expect(list.commit).toBe(wr.commit);
      expect(list.skills.length).toBe(1);
    }
    await edgeCache.drainWaitUntil();
  });

  // ==========================================================================
  // TEST 5: Virtual clock jumps across TOKEN_REFRESH_LEAD_MS + storm coalescing
  // ==========================================================================
  it("coalesces concurrent read token mints and refreshes cleanly when virtual clock crosses 5m lead window", async () => {
    const cache = new RepoReadTokenCache();
    let mintCalls = 0;
    let simNow = 1_700_000_000_000;

    const mint = async () => {
      mintCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return {
        remote: "https://remote/r",
        token: `tok-${mintCalls}`,
        expiresAt: new Date(simNow + 60 * 60_000).toISOString(),
      };
    };

    // 8 concurrent callers on cold cache -> single-flight coalesces to 1 mint!
    const batch1 = await Promise.all(
      Array.from({ length: 8 }, () => cache.getOrMint("u-alice-skills", mint, simNow)),
    );
    expect(mintCalls).toBe(1);
    expect(batch1.every((x) => x.token === "tok-1")).toBe(true);

    // Advance virtual clock 54 minutes (still > 5m before expiry) -> 0 mints!
    simNow += 54 * 60_000;
    const mid = await cache.getOrMint("u-alice-skills", mint, simNow);
    expect(mintCalls).toBe(1);
    expect(mid.token).toBe("tok-1");

    // Advance virtual clock 2 more minutes (now 4m before expiry, inside 5m lead!) -> 1 fresh mint!
    simNow += 2 * 60_000;
    const batch2 = await Promise.all(
      Array.from({ length: 6 }, () => cache.getOrMint("u-alice-skills", mint, simNow)),
    );
    expect(mintCalls).toBe(2);
    expect(batch2.every((x) => x.token === "tok-2")).toBe(true);
  });

  // ==========================================================================
  // TEST 6: 5-Seed Deterministic Server Chaos Fuzz (Cache + Sync + Evictions + 401s)
  // ==========================================================================
  it("maintains strict read-after-write freshness and zero data loss across 5 deterministic chaos seeds", async () => {
    for (const seed of [0x1001, 0x2002, 0x3003, 0x4004, 0x5005]) {
      const rng = createRng(seed);
      const srv = await startSimGitServer();
      cleanups.push(() => srv.close());
      srv.createBareRepo("u-alice-skills", { "notes.md": "seed-0\n" });

      const edgeCache = new FaultyEdgeCache(seed);
      edgeCache.matchFailRate = 0.15;
      edgeCache.putFailRate = 0.15;
      edgeCache.corruptReadRate = 0.1;
      edgeCache.dropWaitUntilRate = 0.25;

      const sqlStore = new FaultyDoSql(seed);
      sqlStore.failRate = 0.15;

      let readTokens = new RepoReadTokenCache();
      const cacheCtx = (): ArtifactsCacheContext => ({
        edgeCache,
        waitUntil: edgeCache.waitUntil,
        readTokens,
        sql: sqlStore.asSqlStorage(),
      });
      const artifacts = makeSimArtifacts(srv);

      // Ground-truth oracle of the latest committed file map.
      const oracle = new Map<string, string>([["notes.md", "seed-0\n"]]);
      let lastKnownSha = (await readArtifactsRepoFile(artifacts, "u-alice-skills", "notes.md", {
        cache: cacheCtx(),
      })).sha256;

      for (let step = 1; step <= 10; step++) {
        const op = Math.floor(rng() * 6);
        if (op === 0) {
          // Token rotation + optional mid-clone 401!
          srv.rotateToken();
          if (rng() < 0.5) srv.uploadPackFaults.push(401);
        } else if (op === 1) {
          // Simulate DO eviction/hibernation wiping in-memory token cache!
          readTokens = new RepoReadTokenCache();
        } else if (op === 2) {
          // External Machine A git push to disjoint file!
          const fname = `ext-${step}.md`;
          const val = `seed=${seed} ext=${step}\n`;
          await srv.externalPush("u-alice-skills", { [fname]: val }, `ext ${step}`);
          oracle.set(fname, val);
        } else if (op === 3) {
          // Web IDE write with ifMatch precondition on notes.md!
          const val = `seed=${seed} web=${step}\n`;
          const parsed = parseRepoFileWriteInput({
            path: "notes.md",
            content: val,
            ifMatch: `sha256:${lastKnownSha}`,
          });
          const wr = await writeArtifactsRepoFile({
            artifacts,
            repoName: "u-alice-skills",
            input: parsed,
            accountSecretPatterns: [],
            cache: cacheCtx(),
          });
          oracle.set("notes.md", val);
          lastKnownSha = wr.sha256;
        } else if (op === 4) {
          // Stale Web IDE ifMatch write MUST be rejected with 412 and NEVER mutate oracle!
          const staleInput = parseRepoFileWriteInput({
            path: "notes.md",
            content: "STALE MUST NOT WIN\n",
            ifMatch: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
          });
          await expect(
            writeArtifactsRepoFile({
              artifacts,
              repoName: "u-alice-skills",
              input: staleInput,
              accountSecretPatterns: [],
              cache: cacheCtx(),
            }),
          ).rejects.toThrow(/ifMatch does not match/);
        } else {
          // Write + delete temporary file cleanly!
          const tmpFile = `tmp-${step}.md`;
          await writeArtifactsRepoFile({
            artifacts,
            repoName: "u-alice-skills",
            input: { path: tmpFile, content: `temp ${step}\n` },
            accountSecretPatterns: [],
            cache: cacheCtx(),
          });
          await deleteArtifactsRepoPath({
            artifacts,
            repoName: "u-alice-skills",
            rawPath: tmpFile,
            cache: cacheCtx(),
          });
        }

        // Invariant check: live read of notes.md MUST ALWAYS match oracle (zero stale cache hits!).
        const rd = await readArtifactsRepoFile(artifacts, "u-alice-skills", "notes.md", {
          cache: cacheCtx(),
        });
        expect(rd.content, `seed=${seed} step=${step}: stale notes.md`).toBe(oracle.get("notes.md"));
      }

      // Final convergence check: every file in oracle exists with exact content!
      await edgeCache.drainWaitUntil();
      const finalList = await listSkillsRepo(artifacts, "u-alice-skills", cacheCtx());
      const listedPaths = new Set(finalList.files.map((f) => f.path));
      for (const [path, expected] of oracle.entries()) {
        expect(listedPaths.has(path), `seed=${seed}: missing ${path}`).toBe(true);
        const rd = await readArtifactsRepoFile(artifacts, "u-alice-skills", path, {
          cache: cacheCtx(),
          commitHint: finalList.commit ?? undefined,
        });
        expect(rd.content, `seed=${seed}: mismatch on ${path}`).toBe(expected);
      }

      // Clean up workspace creation/deletion under faults as well.
      const ensureMeta = async () => ({
        user_id: "alice",
        user_slug: "alice",
        servers_repo: "u-alice-servers",
        servers_remote: `${srv.baseUrl}/u-alice-servers.git`,
        skills_repo: "u-alice-skills",
        skills_remote: `${srv.baseUrl}/u-alice-skills.git`,
        home_repo: null,
        home_remote: null,
        config_version: 1,
        next_oauth_generation: 1,
        self_origin: "https://alice.mcpfs.xyz",
        created_at: "2026-01-01T00:00:00.000Z",
      });
      const ws = await ensureWorkspaceRepo({
        sql: sqlStore.asSqlStorage(),
        artifacts,
        userId: "alice",
        rawName: `ws${seed.toString(16)}`,
        tokenTtlSeconds: 3600,
        ensureMeta,
      });
      const del = await deleteWorkspaceRepo({
        sql: sqlStore.asSqlStorage(),
        artifacts,
        rawName: ws.name,
      });
      readTokens.invalidate(del.repo);
      deleteRepoSummaryFromSql(sqlStore.asSqlStorage(), del.repo);
      expect(sqlStore.workspaces.has(ws.name)).toBe(false);
    }
  });

  // ==========================================================================
  // TEST 7: Per-file git log history & time-travel (?at=<oid>) under mid-clone 401 & corrupt cache
  // ==========================================================================
  it("recovers from mid-clone 401 and corrupt edge cache on per-file history and historical time-travel reads", async () => {
    const srv = await startSimGitServer();
    cleanups.push(() => srv.close());
    srv.createBareRepo("u-alice-skills", {
      "alpha/SKILL.md": "---\nname: alpha\ndescription: v1\n---\nv1\n",
      "other/SKILL.md": "---\nname: other\ndescription: o1\n---\no1\n",
    });

    let mintCount = 0;
    const artifacts = makeSimArtifacts(srv, {
      onMint: () => {
        mintCount += 1;
      },
    });
    const edgeCache = new FaultyEdgeCache(0x707);
    const readTokens = new RepoReadTokenCache();
    const cache: ArtifactsCacheContext = {
      edgeCache,
      waitUntil: edgeCache.waitUntil,
      readTokens,
    };

    const wr1 = await writeArtifactsRepoFile({
      artifacts,
      repoName: "u-alice-skills",
      input: { path: "alpha/SKILL.md", content: "---\nname: alpha\ndescription: v2\n---\nv2\n", message: "alpha v2" },
      accountSecretPatterns: [],
      cache,
    });
    // Commit touching ONLY other/SKILL.md — must NOT appear in alpha/SKILL.md's per-file history!
    await writeArtifactsRepoFile({
      artifacts,
      repoName: "u-alice-skills",
      input: { path: "other/SKILL.md", content: "---\nname: other\ndescription: o2\n---\no2\n", message: "other v2" },
      accountSecretPatterns: [],
      cache,
    });
    const wr3 = await writeArtifactsRepoFile({
      artifacts,
      repoName: "u-alice-skills",
      input: { path: "alpha/SKILL.md", content: "---\nname: alpha\ndescription: v3\n---\nv3\n", message: "alpha v3" },
      accountSecretPatterns: [],
      cache,
    });

    // Warm read token cache first.
    await readArtifactsRepoFile(artifacts, "u-alice-skills", "alpha/SKILL.md", { cache });
    const mintsBeforeHistory = mintCount;

    // Inject mid-clone 401 on git-upload-pack during listArtifactsRepoFileHistory!
    srv.uploadPackFaults.push(401);
    const hist = await listArtifactsRepoFileHistory(artifacts, "u-alice-skills", "alpha/SKILL.md", { cache });
    expect(hist.commit).toBe(wr3.commit);
    expect(hist.commits.map((c) => c.message)).toEqual(["alpha v3", "alpha v2", "seed"]);
    expect(mintCount).toBe(mintsBeforeHistory + 1);

    // Inject corrupt JSON into edge cache for wr1's file entry + mid-clone 401 during time-travel (?at=wr1.commit)!
    await edgeCache.drainWaitUntil();
    for (const key of [...edgeCache.store.keys()]) {
      if (key.includes(wr1.commit)) {
        edgeCache.store.set(key, JSON.stringify({ corrupt: true }));
      }
    }
    srv.uploadPackFaults.push(401);
    const atV2 = await readArtifactsRepoFile(artifacts, "u-alice-skills", "alpha/SKILL.md", {
      cache,
      at: wr1.commit,
    });
    expect(atV2.commit).toBe(wr1.commit);
    expect(atV2.content).toBe("---\nname: alpha\ndescription: v2\n---\nv2\n");
    expect(mintCount).toBe(mintsBeforeHistory + 2);

    // Querying history for a non-existent path returns empty commits (never crashes 500).
    const missingHist = await listArtifactsRepoFileHistory(
      artifacts,
      "u-alice-skills",
      "alpha/does-not-exist.md",
      { cache },
    );
    expect(missingHist.commits).toEqual([]);
  });
});
