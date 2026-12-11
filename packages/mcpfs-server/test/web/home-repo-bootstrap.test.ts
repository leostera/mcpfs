import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import git from "isomorphic-git";
import gitHttp from "isomorphic-git/http/web";
import {
  ensureAccountCoreRepos,
  ensureAccountHomeRepo,
  type CoreReposStorageLike,
} from "../../src/account/repos.js";
import {
  collectAccountCleanupTargetsFromSql,
  exportAccountDataFromSql,
} from "../../src/account/identity/privacy-data.js";
import type { AccountMetaRow, SqlExecLike } from "../../src/account/store.js";
import { handleWorkerRequest, type AccountStub } from "../../src/index.js";
import { MemoryFS } from "../../src/projection/memory-fs.js";
import { generateDeviceToken } from "../../src/secrets.js";
import { AsyncMutex } from "../../src/sync-lock.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function runGitCmd(args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: "pipe" });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`git ${args.join(" ")} failed (${code}): ${stderr}`));
    });
  });
}

async function startBareGitHttpServer(): Promise<{
  baseUrl: string;
  createRepo: (name: string) => Promise<string>;
  close: () => Promise<void>;
}> {
  const root = mkdtempSync(join(tmpdir(), "mcpfs-home-repo-"));
  const repos = new Set<string>();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const env = {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      REQUEST_METHOD: req.method ?? "GET",
      PATH_INFO: reqUrl.pathname,
      QUERY_STRING: reqUrl.search.slice(1),
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      CONTENT_LENGTH: req.headers["content-length"] ?? "",
    };
    const cgi = spawn("git", ["http-backend"], { env });
    req.pipe(cgi.stdin);
    const chunks: Buffer[] = [];
    cgi.stdout.on("data", (c: Buffer) => chunks.push(c));
    cgi.on("close", () => {
      const full = Buffer.concat(chunks);
      const sep = full.indexOf("\r\n\r\n");
      const sepLen = sep >= 0 ? 4 : 2;
      const splitIdx = sep >= 0 ? sep : full.indexOf("\n\n");
      const headerRaw = splitIdx >= 0 ? full.subarray(0, splitIdx).toString("utf8") : "";
      const body = splitIdx >= 0 ? full.subarray(splitIdx + sepLen) : full;
      let status = 200;
      for (const line of headerRaw.split(/\r?\n/)) {
        const idx = line.indexOf(":");
        if (idx <= 0) continue;
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k.toLowerCase() === "status") {
          status = Number.parseInt(v, 10) || 200;
        } else {
          res.setHeader(k, v);
        }
      }
      res.writeHead(status);
      res.end(body);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    createRepo: async (name: string) => {
      const bareDir = join(root, `${name}.git`);
      if (!repos.has(name)) {
        await runGitCmd(["init", "--bare", "-b", "main", bareDir], root);
        await runGitCmd(["config", "http.receivepack", "true"], bareDir);
        repos.add(name);
      }
      return `${baseUrl}/${name}.git`;
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function makeFakeMetaStorage() {
  const meta: AccountMetaRow = {
    user_id: "alice",
    user_slug: "alice",
    config_version: 0,
    next_oauth_generation: 0,
    servers_repo: null,
    servers_remote: null,
    skills_repo: null,
    skills_remote: null,
    home_repo: null,
    home_remote: null,
    self_origin: "https://alice.mcpfs.xyz",
    created_at: "2026-01-01T00:00:00.000Z",
  };

  const sql: SqlExecLike = {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
      const q = query.trim();
      if (q.startsWith("SELECT user_id")) {
        return { toArray: () => [{ ...meta } as unknown as T] };
      }
      if (q.startsWith("UPDATE account_meta") && q.includes("SET servers_repo")) {
        meta.servers_repo = String(bindings[0]);
        meta.servers_remote = String(bindings[1]);
        meta.skills_repo = String(bindings[2]);
        meta.skills_remote = String(bindings[3]);
      } else if (q.startsWith("UPDATE account_meta") && q.includes("SET home_repo")) {
        meta.home_repo = String(bindings[0]);
        meta.home_remote = String(bindings[1]);
      }
      return { toArray: () => [] as T[] };
    },
  };

  const storage: CoreReposStorageLike = {
    sql,
    transactionSync<T>(fn: () => T): T {
      return fn();
    },
  };

  return {
    meta,
    storage,
    ensureMeta: async () => ({ ...meta }),
  };
}

describe("home repo provisioning, migration, GDPR cleanup, and bootstrap scoping", () => {
  it("seeds u-<slug>-home from existing skills files without altering u-<slug>-skills and includes homeRepo in GDPR export/delete", async () => {
    const srv = await startBareGitHttpServer();
    cleanups.push(() => srv.close());

    const createdRepos = new Map<string, string>();
    const artifacts = {
      get: async (repoName: string) => {
        const remote = createdRepos.get(repoName);
        if (!remote) throw new Error(`repo not found: ${repoName}`);
        return {
          info: async () => ({ remote }),
          createToken: async () => ({
            plaintext: "tok-secret-123",
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
          [Symbol.dispose]: () => {},
        };
      },
      create: async (repoName: string) => {
        const remote = await srv.createRepo(repoName);
        createdRepos.set(repoName, remote);
        return { remote, token: "tok-secret-123" };
      },
      delete: async (repoName: string) => createdRepos.delete(repoName),
    } as unknown as Artifacts;

    const { meta, storage, ensureMeta } = makeFakeMetaStorage();
    const lock = new AsyncMutex();

    // 1. Provision legacy core repos (servers + skills) and push a custom skill into skills repo.
    const core = await ensureAccountCoreRepos(storage, { ARTIFACTS: artifacts }, lock, "alice", ensureMeta);
    const skillsFs = new MemoryFS();
    await git.clone({
      fs: skillsFs,
      http: gitHttp,
      dir: "/skills",
      url: core.skillsRemote,
      ref: "main",
      singleBranch: true,
      onAuth: () => ({ username: "x", password: "tok-secret-123" }),
    });
    await skillsFs.mkdir("/skills/deploy", { recursive: true });
    await skillsFs.writeFile("/skills/deploy/SKILL.md", "# Deploy skill\nRun deploys safely.\n");
    await git.add({ fs: skillsFs, dir: "/skills", filepath: "deploy/SKILL.md" });
    await git.commit({
      fs: skillsFs,
      dir: "/skills",
      message: "add deploy skill",
      author: { name: "alice", email: "alice@example.com" },
    });
    await git.push({
      fs: skillsFs,
      http: gitHttp,
      dir: "/skills",
      url: core.skillsRemote,
      ref: "main",
      onAuth: () => ({ username: "x", password: "tok-secret-123" }),
    });

    // 2. Lazily initialize home repo — must migrate existing skills into skills/* while preserving skills repo!
    const home = await ensureAccountHomeRepo(storage, { ARTIFACTS: artifacts }, lock, "alice", ensureMeta);
    expect(home.homeRepo).toBe("u-alice-home");
    expect(meta.home_repo).toBe("u-alice-home");

    const homeFs = new MemoryFS();
    await git.clone({
      fs: homeFs,
      http: gitHttp,
      dir: "/home",
      url: home.homeRemote,
      ref: "main",
      singleBranch: true,
      onAuth: () => ({ username: "x", password: "tok-secret-123" }),
    });
    const homeFiles = await git.listFiles({ fs: homeFs, dir: "/home" });
    expect(homeFiles).toContain("README.md");
    expect(homeFiles).toContain("skills/README.md");
    expect(homeFiles).toContain("skills/deploy/SKILL.md");
    const migratedSkill = await homeFs.readFile("/home/skills/deploy/SKILL.md", "utf8");
    expect(migratedSkill).toContain("Run deploys safely.");

    // Idempotent second call returns the same repo without recreating.
    const homeAgain = await ensureAccountHomeRepo(storage, { ARTIFACTS: artifacts }, lock, "alice", ensureMeta);
    expect(homeAgain).toEqual(home);

    // 3. GDPR export and cleanup targets both include home_repo!
    const cleanup = collectAccountCleanupTargetsFromSql(storage.sql as never, "alice");
    expect(cleanup.repoNames).toContain("u-alice-servers");
    expect(cleanup.repoNames).toContain("u-alice-skills");
    expect(cleanup.repoNames).toContain("u-alice-home");

    const exported = exportAccountDataFromSql(storage.sql as never, "alice");
    expect(exported.account.homeRepo).toBe("u-alice-home");
  });

  it("redacts homeRepo.token alongside skillsRepo.token when a device session has allowedSkills scope", async () => {
    const token = generateDeviceToken("alice");
    const unimpl = () => {
      throw new Error("unexpected");
    };
    const stub = {
      verifyDeviceToken: async (tok: string) =>
        tok === token
          ? {
              userId: "alice",
              deviceId: "dev-scoped",
              deviceName: "Scoped Agent",
              allowedSkills: ["deploy"],
            }
          : null,
      bootstrap: async () => ({
        ok: true as const,
        value: {
          userId: "alice",
          serversRepo: {
            name: "u-alice-servers",
            remote: "https://artifacts.example/u-alice-servers.git",
            token: "srv-tok",
            expiresAt: "2099-01-01T00:00:00Z",
            commit: "abc",
          },
          skillsRepo: {
            name: "u-alice-skills",
            remote: "https://artifacts.example/u-alice-skills.git",
            token: "skills-secret-tok",
            expiresAt: "2099-01-01T00:00:00Z",
          },
          homeRepo: {
            name: "u-alice-home",
            remote: "https://artifacts.example/u-alice-home.git",
            token: "home-secret-tok",
            expiresAt: "2099-01-01T00:00:00Z",
          },
          workspaces: [],
          servers: [],
        },
      }),
      login: unimpl,
      listSessions: unimpl,
      mcpOAuthCode: unimpl,
      webHandoff: unimpl,
      revokeSession: unimpl,
      revokeAllSessions: unimpl,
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
      listWorkspaces: unimpl,
      ensureWorkspace: unimpl,
      deleteWorkspace: unimpl,
      repoFiles: unimpl,
      rpcCall: unimpl,
      queryAudit: unimpl,
      getAuditCall: unimpl,
      listTools: unimpl,
      getTool: unimpl,
      searchTools: unimpl,
      providers: unimpl,
      agents: unimpl,
      mcpSelf: unimpl,
      ownership: unimpl,
      lifecycle: unimpl,
    } as unknown as AccountStub;

    const req = new Request("https://alice.mcpfs.xyz/api/bootstrap", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const res = await handleWorkerRequest(req, {}, () => stub);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      skillsRepo: { token: string };
      homeRepo?: { token: string };
    };
    expect(body.skillsRepo.token).toBe("");
    expect(body.homeRepo?.token).toBe("");
  });
});
