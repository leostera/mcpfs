import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  deleteArtifactsRepoPath,
  executeAccountRepoFileAction,
  readArtifactsRepoFile,
  writeArtifactsRepoFile,
} from "../src/account/repo-files";
import { deleteWorkspaceRepo, ensureWorkspaceRepo } from "../src/account/repos";
import { handleResourcesDelete, handleResourcesWrite } from "../src/account/mcp/resource-ops";
import { handleWorkerRequest, type AccountStub } from "../src/index";
import { generateDeviceToken } from "../src/secrets";
import { AsyncMutex } from "../src/sync-lock";
import {
  HttpError,
  parseRepoFileWriteInput,
  type BootstrapPayload,
  type RepoFileAction,
} from "../src/types";

interface LocalGitServer {
  readonly baseUrl: string;
  readonly rootDir: string;
  readonly bareDir: string;
  readonly pushDelayMs: { value: number };
  readonly pushCount: { value: number };
  readonly cloneBytesRequests: { value: number };
  close(): Promise<void>;
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function startLocalGitHttpServer(repoName = "u-alice-skills.git"): Promise<LocalGitServer> {
  const rootDir = mkdtempSync(join(tmpdir(), "mcpfs-server-chaos-"));
  const bareDir = join(rootDir, repoName);
  mkdirSync(bareDir, { recursive: true });
  gitSync(bareDir, ["init", "--bare", "--initial-branch=main"]);
  gitSync(bareDir, ["config", "http.receivepack", "true"]);
  gitSync(bareDir, ["config", "http.uploadpack", "true"]);

  const execPath = gitSync(rootDir, ["--exec-path"]).trim();
  const backendBin = join(execPath, "git-http-backend");
  const pushDelayMs = { value: 0 };
  const pushCount = { value: 0 };
  const cloneBytesRequests = { value: 0 };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const isPush =
      reqUrl.pathname.includes("git-receive-pack") ||
      reqUrl.searchParams.get("service") === "git-receive-pack";
    if (isPush && req.method === "POST") {
      pushCount.value += 1;
    }
    if (reqUrl.pathname.includes("git-upload-pack") && req.method === "POST") {
      cloneBytesRequests.value += 1;
    }

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const runBackend = () => {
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
            REMOTE_USER: "mcpfs-chaos",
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
      };

      if (isPush && req.method === "POST" && pushDelayMs.value > 0) {
        setTimeout(runBackend, pushDelayMs.value);
      } else {
        runBackend();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected server addr");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    rootDir,
    bareDir,
    pushDelayMs,
    pushCount,
    cloneBytesRequests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

function makeFakeArtifacts(baseUrl: string): Artifacts {
  return {
    get: async (repoName: string) => ({
      info: async () => ({ remote: `${baseUrl}/${repoName}.git` }),
      createToken: async () => ({
        plaintext: "tok_test_123",
        expiresAt: "2099-01-01T00:00:00.000Z",
      }),
      [Symbol.dispose]: () => {},
    }),
    create: async (repoName: string) => ({
      remote: `${baseUrl}/${repoName}.git`,
      token: "tok_test_123",
    }),
    delete: async () => true,
  } as unknown as Artifacts;
}

async function gitAsync(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
  return stdout;
}

async function cloneAndPush(
  rootDir: string,
  remoteUrl: string,
  subdir: string,
  mutate: (dir: string) => void,
  message: string,
): Promise<void> {
  const dir = join(rootDir, subdir);
  await gitAsync(rootDir, ["clone", remoteUrl, dir]);
  await gitAsync(dir, ["config", "user.name", "machine-a"]);
  await gitAsync(dir, ["config", "user.email", "machine-a@local"]);
  mutate(dir);
  await gitAsync(dir, ["add", "-A"]);
  await gitAsync(dir, ["commit", "-m", message]);
  await gitAsync(dir, ["push", "origin", "main"]);
}

describe("mcpfs-server real Git HTTP chaos & reliability stress", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  // ==========================================================================
  // TEST 1 (P0 DATA LOSS): Web IDE PUT with ifMatch rejects stale overwrite of concurrent Machine A edit!
  // ==========================================================================
  it("Web IDE PUT /api/skills/file parses ifMatch and rejects stale overwrite of concurrent Machine A edit", async () => {
    const srv = await startLocalGitHttpServer("u-alice-skills.git");
    cleanups.push(() => srv.close());
    const artifacts = makeFakeArtifacts(srv.baseUrl);
    const remoteUrl = `${srv.baseUrl}/u-alice-skills.git`;

    // Seed v1
    await writeArtifactsRepoFile({
      artifacts,
      repoName: "u-alice-skills",
      input: { path: "notes.md", content: "v1 base\n" },
      accountSecretPatterns: [],
    });

    // Web IDE reads v1 (receiving sha256 revision). Meanwhile Machine A pushes v2!
    const webRead = await readArtifactsRepoFile(artifacts, "u-alice-skills", "notes.md");
    expect(webRead.content).toBe("v1 base\n");
    expect(webRead.sha256).toBeTruthy();

    await cloneAndPush(
      srv.rootDir,
      remoteUrl,
      "machine-a",
      (dir) => writeFileSync(join(dir, "notes.md"), "v2 from Machine A (MUST NOT BE LOST!)\n"),
      "machine-a edit",
    );

    // Web IDE saves based on stale v1 via parseRepoFileWriteInput (with ifMatch from activeFile.sha256).
    const parsedInput = parseRepoFileWriteInput({
      path: "notes.md",
      content: "v2 from Web IDE (stale base)\n",
      ifMatch: `sha256:${webRead.sha256}`,
    });
    await expect(
      writeArtifactsRepoFile({
        artifacts,
        repoName: "u-alice-skills",
        input: parsedInput,
        accountSecretPatterns: [],
      }),
    ).rejects.toThrow(/ifMatch does not match/);

    const finalContent = gitSync(srv.bareDir, ["show", "refs/heads/main:notes.md"]);
    expect(finalContent).toContain("Machine A");
  });

  // ==========================================================================
  // TEST 2 (P1 DATA CORRUPTION): Web IDE / MCP write strips executable mode bit (0755 -> 0644)!
  // ==========================================================================
  it("Web IDE / MCP resources/write preserves POSIX executable bit (100755)", async () => {
    const srv = await startLocalGitHttpServer("u-alice-skills.git");
    cleanups.push(() => srv.close());
    const artifacts = makeFakeArtifacts(srv.baseUrl);
    const remoteUrl = `${srv.baseUrl}/u-alice-skills.git`;

    // Machine A commits an executable script (100755).
    const wt = join(srv.rootDir, "machine-a-exec");
    mkdirSync(wt, { recursive: true });
    await gitAsync(wt, ["init", "-b", "main"]);
    await gitAsync(wt, ["config", "user.name", "machine-a"]);
    await gitAsync(wt, ["config", "user.email", "machine-a@local"]);
    writeFileSync(join(wt, "run.sh"), "#!/bin/sh\necho v1\n", { mode: 0o755 });
    await gitAsync(wt, ["add", "-A"]);
    await gitAsync(wt, ["commit", "-m", "add executable script"]);
    await gitAsync(wt, ["remote", "add", "origin", remoteUrl]);
    await gitAsync(wt, ["push", "-u", "origin", "main"]);

    const modeBefore = gitSync(srv.bareDir, ["ls-tree", "refs/heads/main", "run.sh"]).split(/\s+/)[0];
    expect(modeBefore).toBe("100755");

    // User fixes a typo via Web IDE / MCP write.
    await writeArtifactsRepoFile({
      artifacts,
      repoName: "u-alice-skills",
      input: { path: "run.sh", content: "#!/bin/sh\necho v2\n" },
      accountSecretPatterns: [],
    });

    const modeAfter = gitSync(srv.bareDir, ["ls-tree", "refs/heads/main", "run.sh"]).split(/\s+/)[0];
    expect(
      modeAfter,
      "BUG(P1 MODE BIT LOSS): writeArtifactsRepoFile hardcoded mode 0o100644 and silently stripped +x (100755 -> 100644) from run.sh!",
    ).toBe("100755");
  });

  // ==========================================================================
  // TEST 3 (P1): Trailing slash in DELETE ?path=foo/ deletes regular file `foo`!
  // ==========================================================================
  it("DELETE with trailing slash `notes.md/` must NOT delete regular file `notes.md`", async () => {
    const srv = await startLocalGitHttpServer("u-alice-skills.git");
    cleanups.push(() => srv.close());
    const artifacts = makeFakeArtifacts(srv.baseUrl);

    await writeArtifactsRepoFile({
      artifacts,
      repoName: "u-alice-skills",
      input: { path: "notes.md", content: "regular file\n" },
      accountSecretPatterns: [],
    });

    let err: unknown = null;
    try {
      await deleteArtifactsRepoPath({
        artifacts,
        repoName: "u-alice-skills",
        rawPath: "notes.md/",
      });
    } catch (e) {
      err = e;
    }

    expect(
      err,
      "BUG(P2 SEMANTICS): deleteArtifactsRepoPath('notes.md/') stripped trailing slash and deleted regular file `notes.md` instead of returning 404/ENOTDIR!",
    ).not.toBeNull();
  });

  // ==========================================================================
  // TEST 4 (P1 RELIABILITY): Concurrent pushes exceed MAX_PUSH_ATTEMPTS=2 -> HTTP 502!
  // ==========================================================================
  it("concurrent burst of 4 disjoint writers (Web + Volume A + B) converges with zero 502s", async () => {
    const srv = await startLocalGitHttpServer("u-alice-skills.git");
    cleanups.push(() => srv.close());
    const artifacts = makeFakeArtifacts(srv.baseUrl);

    // Seed initial commit
    await writeArtifactsRepoFile({
      artifacts,
      repoName: "u-alice-skills",
      input: { path: "README.md", content: "# init\n" },
      accountSecretPatterns: [],
    });

    // Add realistic network push latency (80ms) and fire 4 concurrent writes WITHOUT
    // sharing a single local mutex (simulating Machine A, Machine B, and Web IDE racing on Artifacts).
    srv.pushDelayMs.value = 80;
    const results = await Promise.allSettled([
      writeArtifactsRepoFile({
        artifacts,
        repoName: "u-alice-skills",
        input: { path: "a.md", content: "A\n" },
        accountSecretPatterns: [],
      }),
      writeArtifactsRepoFile({
        artifacts,
        repoName: "u-alice-skills",
        input: { path: "b.md", content: "B\n" },
        accountSecretPatterns: [],
      }),
      writeArtifactsRepoFile({
        artifacts,
        repoName: "u-alice-skills",
        input: { path: "c.md", content: "C\n" },
        accountSecretPatterns: [],
      }),
      writeArtifactsRepoFile({
        artifacts,
        repoName: "u-alice-skills",
        input: { path: "d.md", content: "D\n" },
        accountSecretPatterns: [],
      }),
    ]);

    const rejected = results.filter((r) => r.status === "rejected");
    expect(
      rejected.length,
      `BUG(P1 PUSH RETRY BROKEN): ${rejected.length}/4 concurrent disjoint file writes failed with 502! srv.pushCount=${srv.pushCount.value} (note: if pushCount===4 then ZERO retries ran because isNonFastForwardError checks err.message instead of err.code/incorrect old value!). reasons=${JSON.stringify(rejected.map((r) => (r as PromiseRejectedResult).reason?.message))}`,
    ).toBe(0);
  });

  // ==========================================================================
  // TEST 5 (VERIFICATION): MCP resources/write & resources/delete with ifMatch catches Volume race!
  // ==========================================================================
  it("MCP resources/write & resources/delete ifMatch properly rejects concurrent Volume mutation", async () => {
    const srv = await startLocalGitHttpServer("u-alice-skills.git");
    cleanups.push(() => srv.close());
    const artifacts = makeFakeArtifacts(srv.baseUrl);
    const remoteUrl = `${srv.baseUrl}/u-alice-skills.git`;

    const initial = await writeArtifactsRepoFile({
      artifacts,
      repoName: "u-alice-skills",
      input: { path: "spec.md", content: "v1\n" },
      accountSecretPatterns: [],
    });
    const v1Rev = `sha256:${initial.sha256}`;

    // Machine A modifies spec.md on the mounted volume and pushes!
    await cloneAndPush(
      srv.rootDir,
      remoteUrl,
      "machine-a-mcp",
      (dir) => writeFileSync(join(dir, "spec.md"), "v2 from volume\n"),
      "volume edit",
    );

    const stub = {
      repoFiles: async (_userId: string, action: RepoFileAction) => {
        try {
          if (action.op === "write") {
            return {
              ok: true as const,
              value: await writeArtifactsRepoFile({
                artifacts,
                repoName: "u-alice-skills",
                input: action.input,
                accountSecretPatterns: [],
              }),
            };
          }
          if (action.op === "delete") {
            return {
              ok: true as const,
              value: await deleteArtifactsRepoPath({
                artifacts,
                repoName: "u-alice-skills",
                rawPath: action.path,
                precondition: action.precondition,
              }),
            };
          }
          throw new Error("unexpected op");
        } catch (err: unknown) {
          const e = err as { status?: number; message?: string; errorCode?: string; extra?: Record<string, unknown> };
          return {
            ok: false as const,
            status: e.status ?? 500,
            error: e.message ?? String(err),
            errorCode: e.errorCode,
            extra: e.extra,
          };
        }
      },
    } as unknown as AccountStub;

    const auth = { userId: "alice", stub, authMode: "device" as const };
    const url = new URL("https://alice.mcpfs.xyz/mcp");

    // Stale MCP write with v1Rev MUST fail with -32004 revisionMismatch!
    await expect(
      handleResourcesWrite(
        {
          uri: "file:///skills/spec.md",
          ifMatch: v1Rev,
          contents: { text: "stale mcp edit\n" },
        },
        url,
        auth,
      ),
    ).rejects.toThrow(/ifMatch does not match/);

    // Stale MCP delete with v1Rev MUST ALSO fail with -32004 revisionMismatch!
    await expect(
      handleResourcesDelete(
        {
          uri: "file:///skills/spec.md",
          ifMatch: v1Rev,
        },
        url,
        auth,
      ),
    ).rejects.toThrow(/ifMatch does not match/);

    // Volume's v2 survived intact!
    expect(gitSync(srv.bareDir, ["show", "refs/heads/main:spec.md"])).toBe("v2 from volume\n");
  });

  // ==========================================================================
  // TEST 6 (P0 SECURITY / SCOPE BYPASS): /api/bootstrap leaks full RW skills token to scoped sessions!
  // ==========================================================================
  it("scoped device session with allowedSkills=[] must NOT receive a full read-write skillsRepo token from /api/bootstrap", async () => {
    const scopedToken = generateDeviceToken("alice");
    const unimplemented = async (): Promise<never> => {
      throw new Error("unexpected");
    };

    const bootstrapPayload: BootstrapPayload = {
      userId: "alice",
      serversRepo: {
        name: "u-alice-servers",
        remote: "https://artifacts.example/u-alice-servers.git",
        token: "art_v2_FULL_ALL_SERVERS_READ_TOKEN",
        expiresAt: "2099-01-01T00:00:00.000Z",
        commit: "abc1234",
      },
      skillsRepo: {
        name: "u-alice-skills",
        remote: "https://artifacts.example/u-alice-skills.git",
        token: "art_v2_FULL_SKILLS_WRITE_TOKEN",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
      workspaces: [
        {
          name: "secret-ws",
          repo: "u-alice-ws-secret-ws",
          remote: "https://artifacts.example/u-alice-ws-secret-ws.git",
          token: "art_v2_SECRET_WS_TOKEN",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      ],
      servers: [
        { name: "linear", url: "https://linear.example", hasHeaders: false, updatedAt: "2026-01-01T00:00:00Z" },
        { name: "stripe", url: "https://stripe.example", hasHeaders: false, updatedAt: "2026-01-01T00:00:00Z" },
      ],
    };

    const stub: AccountStub = {
      login: unimplemented,
      verifyDeviceToken: async (tok) =>
        tok === scopedToken
          ? {
              userId: "alice",
              deviceId: "dev-scoped",
              deviceName: "Restricted Agent",
              allowedServers: ["linear"],
              allowedSkills: [],
              allowedWorkspaces: [],
            }
          : null,
      listSessions: unimplemented,
      mcpOAuthCode: unimplemented,
      webHandoff: unimplemented,
      revokeSession: unimplemented,
      revokeAllSessions: unimplemented,
      bootstrap: async () => ({ ok: true, value: bootstrapPayload }),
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
      listWorkspaces: unimplemented,
      ensureWorkspace: unimplemented,
      deleteWorkspace: unimplemented,
      repoFiles: unimplemented,
      agents: unimplemented,
      providers: unimplemented,
      invokeTool: unimplemented,
      listAuditCalls: unimplemented,
      getAuditCall: unimplemented,
      queryToolCatalog: unimplemented,
    };

    const res = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/bootstrap", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as BootstrapPayload;

    // Workspaces & servers list were filtered...
    expect(body.workspaces).toHaveLength(0);
    expect(body.servers.map((s) => s.name)).toEqual(["linear"]);

    // ...BUT skillsRepo STILL handed out the full READ-WRITE Artifacts Git token!
    expect(
      body.skillsRepo.token,
      "BUG(P0 SCOPE BYPASS): /api/bootstrap handed a full READ-WRITE skillsRepo Artifacts Git token to a scoped session with allowedSkills=[]!",
    ).toBe("");
  });

  // ==========================================================================
  // TEST 7 (P1 RACE): Concurrent ensureWorkspace & deleteWorkspace serialize cleanly!
  // ==========================================================================
  it("concurrent ensureWorkspace and deleteWorkspace serialize cleanly via workspaceLock", async () => {
    const srv = await startLocalGitHttpServer("u-alice-ws-demo.git");
    cleanups.push(() => srv.close());
    const existingRepos = new Set<string>(["u-alice-ws-demo"]);
    const sqlRows = new Map<string, { name: string; repo: string; remote: string; created_at: string }>([
      [
        "demo",
        {
          name: "demo",
          repo: "u-alice-ws-demo",
          remote: `${srv.baseUrl}/u-alice-ws-demo.git`,
          created_at: "2026-01-01T00:00:00.000Z",
        },
      ],
    ]);

    const fakeSql = {
      exec: (query: string, ...bindings: unknown[]) => {
        if (query.startsWith("SELECT name, repo, remote, created_at FROM workspaces WHERE name = ?")) {
          const row = sqlRows.get(String(bindings[0]));
          return { toArray: () => (row ? [row] : []) };
        }
        if (query.startsWith("INSERT INTO workspaces")) {
          sqlRows.set(String(bindings[0]), {
            name: String(bindings[0]),
            repo: String(bindings[1]),
            remote: String(bindings[2]),
            created_at: String(bindings[3]),
          });
          return { toArray: () => [] };
        }
        if (query.startsWith("DELETE FROM workspaces WHERE name = ?")) {
          sqlRows.delete(String(bindings[0]));
          return { toArray: () => [] };
        }
        return { toArray: () => [] };
      },
    } as unknown as SqlStorage;

    let releaseDelete!: () => void;
    const deletePaused = new Promise<void>((r) => {
      releaseDelete = r;
    });
    let deleteStarted!: () => void;
    const waitDeleteStarted = new Promise<void>((r) => {
      deleteStarted = r;
    });
    const events: string[] = [];

    const fakeArtifacts = {
      delete: async (repoName: string) => {
        events.push("delete:start");
        deleteStarted();
        await deletePaused;
        existingRepos.delete(repoName);
        events.push("delete:done");
        return true;
      },
      get: async (repoName: string) => {
        if (!existingRepos.has(repoName)) {
          throw new Error("404 not found");
        }
        return {
          info: async () => ({ remote: `${srv.baseUrl}/${repoName}.git` }),
          createToken: async () => ({ plaintext: "tok", expiresAt: "2099-01-01T00:00:00.000Z" }),
          [Symbol.dispose]: () => {},
        };
      },
      create: async (repoName: string) => {
        events.push("create:start");
        existingRepos.add(repoName);
        return { remote: `${srv.baseUrl}/${repoName}.git`, token: "tok" };
      },
    } as unknown as Artifacts;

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

    // Start deleteWorkspace("demo") — acquires workspace lock and pauses inside Artifacts delete.
    const delPromise = deleteWorkspaceRepo({
      sql: fakeSql,
      artifacts: fakeArtifacts,
      rawName: "demo",
    });
    await waitDeleteStarted;

    // Start ensureWorkspace("demo") concurrently — MUST wait for delete to finish first!
    const ensurePromise = ensureWorkspaceRepo({
      sql: fakeSql,
      artifacts: fakeArtifacts,
      userId: "alice",
      rawName: "demo",
      tokenTtlSeconds: 3600,
      ensureMeta,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(events).toEqual(["delete:start"]);

    releaseDelete();
    const [, ensureRes] = await Promise.all([delPromise, ensurePromise]);

    expect(events).toEqual(["delete:start", "delete:done", "create:start"]);
    expect(ensureRes.created).toBe(true);
    expect(existingRepos.has(ensureRes.repo)).toBe(true);
    expect(sqlRows.has("demo")).toBe(true);
  });

  // ==========================================================================
  // TEST 8 (P1 LOCK CONTENTION): Account DO per-repo write locks don't block on slow syncServers!
  // ==========================================================================
  it("skills/workspace file writes use dedicated per-repo write lock independent of slow syncServers", async () => {
    const srv = await startLocalGitHttpServer("u-alice-skills.git");
    cleanups.push(() => srv.close());
    const artifacts = makeFakeArtifacts(srv.baseUrl);

    const serverSyncLock = new AsyncMutex();
    const skillsWriteLock = new AsyncMutex();
    const repoInitLock = new AsyncMutex();

    let releaseSync!: () => void;
    const syncBlocked = new Promise<void>((r) => {
      releaseSync = r;
    });

    // Simulate a slow MCP server discovery sync holding `locks.sync`.
    const slowSync = serverSyncLock.runExclusive(async () => {
      await syncBlocked;
    });

    const storage = {
      sql: {
        exec: () => ({
          toArray: () => [
            {
              user_id: "alice",
              user_slug: "alice",
              servers_repo: "u-alice-servers",
              servers_remote: `${srv.baseUrl}/u-alice-servers.git`,
              skills_repo: "u-alice-skills",
              skills_remote: `${srv.baseUrl}/u-alice-skills.git`,
              config_version: 1,
              self_origin: "https://alice.mcpfs.xyz",
            },
          ],
        }),
      },
      transactionSync: <T,>(fn: () => T) => fn(),
    };

    const writePromise = executeAccountRepoFileAction({
      storage: storage as never,
      env: { ARTIFACTS: artifacts, MCPFS_MASTER_KEY: "test-master-key-0123456789abcdef" },
      repoInitLock,
      repoWriteLock: skillsWriteLock,
      userId: "alice",
      action: { scope: "skills", op: "write", input: { path: "hello.md", content: "hi\n" } },
      selfOrigin: "https://alice.mcpfs.xyz",
    });

    const raced = await Promise.race([
      writePromise.then(() => "completed"),
      new Promise<string>((r) => setTimeout(() => r("blocked_by_server_sync"), 2000)),
    ]);

    releaseSync();
    await Promise.all([slowSync, writePromise]);

    expect(raced).toBe("completed");
  });

  it("blocks zombie pre-0.10 daemons from resurrecting a deleted workspace while allowing explicit recreate", async () => {
    const srv = await startLocalGitHttpServer("u-alice-ws-scratch.git");
    cleanups.push(() => srv.close());
    const artifacts = makeFakeArtifacts(srv.baseUrl);
    const unimpl = vi.fn(async () => {
      throw new Error("unimplemented");
    });

    const workspaces = new Map<
      string,
      { name: string; repo: string; remote: string; created_at: string }
    >();
    const deletedWorkspaces = new Map<string, number>();

    const sql = {
      exec: <T extends Record<string, unknown>>(query: string, ...bindings: unknown[]) => {
        const q = query.trim();
        if (q.startsWith("CREATE TABLE IF NOT EXISTS deleted_workspaces")) {
          return { toArray: () => [] as T[] };
        }
        if (q.startsWith("SELECT name, repo, remote, created_at FROM workspaces WHERE name = ?")) {
          const row = workspaces.get(String(bindings[0]));
          return { toArray: () => (row ? [row] : []) as unknown as T[] };
        }
        if (q.startsWith("SELECT name FROM deleted_workspaces WHERE name = ?")) {
          const name = String(bindings[0]);
          return {
            toArray: () => (deletedWorkspaces.has(name) ? [{ name }] : []) as unknown as T[],
          };
        }
        if (q.startsWith("INSERT INTO workspaces")) {
          const name = String(bindings[0]);
          const repo = String(bindings[1]);
          const remote = String(bindings[2]);
          const created_at = String(bindings[3]);
          workspaces.set(name, { name, repo, remote, created_at });
          return { toArray: () => [] as T[] };
        }
        if (q.startsWith("DELETE FROM workspaces WHERE name = ?")) {
          workspaces.delete(String(bindings[0]));
          return { toArray: () => [] as T[] };
        }
        if (q.startsWith("INSERT INTO deleted_workspaces")) {
          deletedWorkspaces.set(String(bindings[0]), Number(bindings[1]));
          return { toArray: () => [] as T[] };
        }
        if (q.startsWith("DELETE FROM deleted_workspaces WHERE name = ?")) {
          deletedWorkspaces.delete(String(bindings[0]));
          return { toArray: () => [] as T[] };
        }
        return { toArray: () => [] as T[] };
      },
    } as never;

    const ensureMeta = async () => ({
      id: 1,
      user_id: "alice",
      user_slug: "alice",
      servers_repo: "u-alice-servers",
      servers_remote: `${srv.baseUrl}/u-alice-servers.git`,
      skills_repo: "u-alice-skills",
      skills_remote: `${srv.baseUrl}/u-alice-skills.git`,
      home_repo: null,
      home_remote: null,
      config_version: 1,
      next_oauth_generation: 0,
      self_origin: "https://alice.mcpfs.xyz",
      created_at: "2026-01-01T00:00:00Z",
    });

    const deviceToken = generateDeviceToken("alice");
    const stub: AccountStub = {
      login: unimpl,
      verifyDeviceToken: async (tok) =>
        tok === deviceToken
          ? { userId: "alice", deviceId: "dev-1", deviceName: "Old MacBook" }
          : null,
      listSessions: unimpl,
      mcpOAuthCode: unimpl,
      webHandoff: unimpl,
      revokeSession: unimpl,
      revokeAllSessions: unimpl,
      bootstrap: unimpl,
      listServers: unimpl,
      upsertServer: unimpl,
      deleteServer: unimpl,
      setServerOAuthClient: unimpl,
      prepareServerSignIn: unimpl,
      getOAuthFlowStatus: unimpl,
      openOAuthFlow: unimpl,
      completeOAuthFlow: unimpl,
      syncNow: unimpl,
      enqueueSync: unimpl,
      getSyncOperation: unimpl,
      listWorkspaces: async () => ({
        ok: true,
        value: [...workspaces.values()].map((w) => ({
          name: w.name,
          repo: w.repo,
          remote: w.remote,
          token: "",
          expiresAt: "",
          createdAt: w.created_at,
        })),
      }),
      ensureWorkspace: async (userId, rawName, options) => {
        try {
          const val = await ensureWorkspaceRepo({
            sql,
            artifacts,
            userId,
            rawName,
            tokenTtlSeconds: 3600,
            ensureMeta,
            ...(options?.allowRecreateDeleted !== undefined
              ? { allowRecreateDeleted: options.allowRecreateDeleted }
              : {}),
          });
          return { ok: true, value: val };
        } catch (err) {
          if (err instanceof HttpError) {
            return { ok: false, status: err.status, error: err.message, errorCode: err.errorCode };
          }
          throw err;
        }
      },
      deleteWorkspace: async (rawName) => {
        try {
          await deleteWorkspaceRepo({ sql, artifacts, rawName });
          return { ok: true, value: { deleted: true } };
        } catch (err) {
          if (err instanceof HttpError) {
            return { ok: false, status: err.status, error: err.message, errorCode: err.errorCode };
          }
          throw err;
        }
      },
      repoFiles: unimpl,
      agents: unimpl,
      providers: unimpl,
      invokeTool: unimpl,
      listAuditCalls: unimpl,
      getAuditCall: unimpl,
      queryToolCatalog: unimpl,
    };

    // 1. Legacy daemon can create a brand-new workspace name.
    const createRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/workspaces/scratch", {
        method: "POST",
        headers: { Authorization: `Bearer ${deviceToken}` },
      }),
      {},
      () => stub,
    );
    expect(createRes.status).toBe(200);
    expect(workspaces.has("scratch")).toBe(true);

    // 2. User deletes "scratch".
    const delRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/workspaces/scratch", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${deviceToken}` },
      }),
      {},
      () => stub,
    );
    expect(delRes.status).toBe(200);
    expect(workspaces.has("scratch")).toBe(false);
    expect(deletedWorkspaces.has("scratch")).toBe(true);

    // 3. Zombie pre-0.10 daemon calls POST /api/workspaces/scratch WITHOUT X-Mcpfs-Workspace-Create: explicit
    //    -> MUST return 410 Gone and keep the workspace deleted!
    const zombieRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/workspaces/scratch", {
        method: "POST",
        headers: { Authorization: `Bearer ${deviceToken}` },
      }),
      {},
      () => stub,
    );
    expect(zombieRes.status).toBe(410);
    expect(workspaces.has("scratch")).toBe(false);

    // 4. Upgraded CLI sending X-Mcpfs-Workspace-Create: explicit can explicitly recreate & clear tombstone.
    const explicitRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/workspaces/scratch", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Mcpfs-Workspace-Create": "explicit",
        },
      }),
      {},
      () => stub,
    );
    expect(explicitRes.status).toBe(200);
    expect(workspaces.has("scratch")).toBe(true);
    expect(deletedWorkspaces.has("scratch")).toBe(false);
  });
});
