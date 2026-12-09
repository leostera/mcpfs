import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 8792;
const FIXTURE_SECRET = "fixture-upstream-secret-do-not-leak";
const USE_MOCK = process.argv.includes("--mock");

function runCmd(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; input?: string } = {},
): string {
  return execFileSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    input: opts.input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g");

function waitForOutput(
  child: ChildProcess,
  pattern: RegExp,
  label: string,
  timeoutMs = 30_000,
): Promise<string> {
  const logs: string[] = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${label}.\nLogs:\n${logs.join("")}`));
    }, timeoutMs);

    const onChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      logs.push(text);
      const cleaned = logs.join("").replace(ANSI_ESCAPE_RE, "");
      if (pattern.test(cleaned)) {
        cleanup();
        resolve(cleaned);
      }
    };

    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`${label} exited early (${code}).\nLogs:\n${logs.join("")}`));
    };

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onChunk);
      child.stderr?.off("data", onChunk);
      child.off("exit", onExit);
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.on("exit", onExit);
  });
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 5_000);
  });
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJsonObject(raw: string): Record<string, unknown> {
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  return isObj(parsed) ? parsed : {};
}

async function jsonFetch(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<Record<string, unknown>> {
  const headers = new Headers(init?.headers);
  headers.set("Connection", "close");
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${path}: ${text}`);
  const parsed: unknown = JSON.parse(text);
  if (!isObj(parsed)) throw new Error(`Expected JSON object from ${path}`);
  return parsed;
}

function collectHttpResponse(
  res: http.IncomingMessage,
  resolve: (val: { status: number; body: Record<string, unknown> }) => void,
  reject: (err: Error) => void,
) {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  res.on("end", () => {
    const text = Buffer.concat(chunks).toString("utf8");
    try {
      const parsed: unknown = JSON.parse(text);
      resolve({
        status: res.statusCode ?? 0,
        body: isObj(parsed) ? parsed : { raw: parsed },
      });
    } catch {
      reject(new Error(`Non-JSON socket response (${res.statusCode}): ${text}`));
    }
  });
}

function socketRequest(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath,
        path,
        method,
        headers:
          payload === undefined
            ? undefined
            : {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              },
      },
      (res) => collectHttpResponse(res, resolve, reject),
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function closeHttpServer(srv: http.Server): Promise<void> {
  return new Promise((resolve) => {
    srv.close(() => resolve());
  });
}

function initBareRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  runCmd("git", ["init", "--bare", "--initial-branch=main", dir]);
}

function commitServersFixture(bareDir: string, scratchDir: string, version: number) {
  const work = join(scratchDir, `srv-v${version}`);
  runCmd("git", ["clone", bareDir, work]);
  runCmd("git", ["config", "user.email", "smoke@mcpfs.local"], { cwd: work });
  runCmd("git", ["config", "user.name", "mcpfs-smoke"], { cwd: work });

  writeFileSync(
    join(work, "client.ts"),
    "export async function callMCPTool(server: string, tool: string, args: unknown) { return { server, tool, args }; }\n",
  );
  writeFileSync(join(work, "package.json"), JSON.stringify({ type: "module" }, null, 2) + "\n");
  mkdirSync(join(work, "servers", "demo"), { recursive: true });
  writeFileSync(
    join(work, "servers", "demo", "add_numbers.ts"),
    `export async function add_numbers(input: { a: number; b: number }) { return input.a + input.b; }\n`,
  );
  writeFileSync(
    join(work, "servers", "demo", "echo.ts"),
    version === 1
      ? `export async function echo(input: { message: string }) { return input.message; }\n`
      : `export async function echo(input: { message: string; uppercase?: boolean }) { return input.message; }\n`,
  );
  writeFileSync(
    join(work, "servers", "demo", "index.ts"),
    `export { add_numbers } from "./add_numbers.ts";\nexport { echo } from "./echo.ts";\n`,
  );

  runCmd("git", ["add", "-A"], { cwd: work });
  runCmd("git", ["commit", "-m", `sync demo v${version}`], { cwd: work });
  runCmd("git", ["push", "origin", "main"], { cwd: work });
  return runCmd("git", ["rev-parse", "HEAD"], { cwd: work }).trim();
}

async function startMockV2Worker(workDir: string): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const remotesDir = join(workDir, "mock-remotes");
  const scratchDir = join(workDir, "mock-scratch");
  const serversBare = join(remotesDir, "u-smoke-servers.git");
  const skillsBare = join(remotesDir, "u-smoke-skills.git");
  initBareRepo(serversBare);
  initBareRepo(skillsBare);

  const token = `mcpfs_dev_c21va2U.${"a".repeat(32)}`;
  const workspaces = new Map<string, { name: string; repo: string; remote: string }>();
  const servers = new Map<
    string,
    { name: string; url: string; hasHeaders: boolean; updatedAt: string }
  >();
  let serversCommit = "";

  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const parsedBody = parseJsonObject(Buffer.concat(chunks).toString("utf8"));
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    const send = (status: number, obj: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (req.method === "POST" && url.pathname === "/api/login") {
      return send(200, {
        userId: "smoke",
        deviceId: "dev_smoke",
        deviceName: String(parsedBody.deviceName ?? "smoke-host"),
        token,
        expiresAt: "2099-01-01T00:00:00Z",
        apiUrl: "",
      });
    }

    if (req.headers.authorization !== `Bearer ${token}`) {
      return send(401, { error: "unauthorized" });
    }

    if (req.method === "GET" && url.pathname === "/api/whoami") {
      return send(200, { ok: true, userId: "smoke", authMode: "device", deviceId: "dev_smoke" });
    }

    if (req.method === "GET" && url.pathname === "/api/bootstrap") {
      return send(200, {
        userId: "smoke",
        serversRepo: {
          name: "u-smoke-servers",
          remote: serversBare,
          token: "",
          expiresAt: "2099-01-01T00:00:00Z",
          commit: serversCommit,
        },
        skillsRepo: {
          name: "u-smoke-skills",
          remote: skillsBare,
          token: "",
          expiresAt: "2099-01-01T00:00:00Z",
        },
        workspaces: [...workspaces.values()].map((w) => ({
          ...w,
          token: "",
          expiresAt: "2099-01-01T00:00:00Z",
        })),
        servers: [...servers.values()],
      });
    }

    if (req.method === "POST" && url.pathname.startsWith("/api/servers/")) {
      const name = decodeURIComponent(url.pathname.slice("/api/servers/".length));
      const srvUrl = String(parsedBody.url ?? "");
      const version = srvUrl.includes("v=2") ? 2 : 1;
      const entry = {
        name,
        url: srvUrl,
        hasHeaders: isObj(parsedBody.headers) && Object.keys(parsedBody.headers).length > 0,
        updatedAt: new Date().toISOString(),
      };
      servers.set(name, entry);
      serversCommit = commitServersFixture(serversBare, scratchDir, version);
      return send(200, {
        server: entry,
        sync: { repo: "u-smoke-servers", commit: serversCommit, changed: true },
      });
    }

    if (req.method === "GET" && url.pathname === "/api/workspaces") {
      return send(200, {
        workspaces: [...workspaces.values()].map((w) => ({
          ...w,
          token: "",
          expiresAt: "2099-01-01T00:00:00Z",
          createdAt: new Date().toISOString(),
        })),
      });
    }

    if (req.method === "POST" && url.pathname.startsWith("/api/workspaces/")) {
      const name = decodeURIComponent(url.pathname.slice("/api/workspaces/".length));
      let ws = workspaces.get(name);
      const created = ws === undefined;
      if (ws === undefined) {
        const wsBare = join(remotesDir, `u-smoke-ws-${name}.git`);
        initBareRepo(wsBare);
        ws = { name, repo: `u-smoke-ws-${name}`, remote: wsBare };
        workspaces.set(name, ws);
      }
      return send(200, {
        ...ws,
        token: "",
        expiresAt: "2099-01-01T00:00:00Z",
        created,
      });
    }

    if (req.method === "POST" && url.pathname === "/api/rpc") {
      const args = isObj(parsedBody.arguments) ? parsedBody.arguments : {};
      if (parsedBody.server === "demo" && parsedBody.tool === "add_numbers") {
        const a = Number(args.a ?? 0);
        const b = Number(args.b ?? 0);
        const sum = a + b;
        return send(200, {
          content: [{ type: "text", text: String(sum) }],
          structuredContent: { a, b, sum },
        });
      }
      return send(404, { error: "unknown tool" });
    }

    return send(404, { error: `unhandled ${req.method} ${url.pathname}` });
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => closeHttpServer(srv),
  };
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "mcpfs-v2-vol-"));
  const mountDir = join(workDir, "mcpfs-vol");
  const sockPath = join(workDir, "mcpfsd.sock");
  const cacheDir = join(workDir, "cache", "servers.git");
  const worktreesDir = join(workDir, "worktrees");

  let baseUrl = `http://127.0.0.1:${PORT}`;
  let devServer: ChildProcess | null = null;
  let mockWorker: { baseUrl: string; close: () => Promise<void> } | null = null;
  let daemon: ChildProcess | null = null;

  try {
    if (USE_MOCK) {
      mockWorker = await startMockV2Worker(workDir);
      baseUrl = mockWorker.baseUrl;
      console.log(`0) Using mock v2 Worker at ${baseUrl}`);
    } else {
      devServer = spawn(
        "pnpm",
        [
          "--dir",
          "packages/mcpfs-server",
          "exec",
          "cf",
          "dev",
          "--",
          "--port",
          String(PORT),
          "--host",
          "127.0.0.1",
          "--strictPort",
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            CI: "1",
            NO_COLOR: "1",
            MCPFS_PERSIST_TO: join(workDir, "cf-state"),
          },
        },
      );
      await waitForOutput(devServer, new RegExp(`http://127\\.0\\.0\\.1:${PORT}`), "cf dev");
    }

    console.log("1) Authenticating device session via POST /api/login...");
    const loginRes = await jsonFetch(baseUrl, "/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "smoke-volume" }),
    });
    const deviceToken = String(loginRes.token);
    assert.ok(deviceToken.startsWith("mcpfs_dev_"), `Expected mcpfs_dev_ token, got ${deviceToken}`);
    const authHeaders = {
      Authorization: `Bearer ${deviceToken}`,
      "Content-Type": "application/json",
    };

    const whoami = await jsonFetch(baseUrl, "/api/whoami", { headers: authHeaders });
    assert.equal(whoami.ok, true);

    console.log("2) Registering upstream MCP server (v1) via POST /api/servers/demo...");
    await jsonFetch(baseUrl, "/api/servers/demo", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: `${baseUrl}/_fixture/mcp?auth=required&v=1`,
        headers: { Authorization: `Bearer ${FIXTURE_SECRET}` },
        sync: true,
      }),
    });

    console.log("3) Starting Rust mcpfsd NFSv3 daemon on loopback mountpoint...");
    daemon = spawn(
      "./bin/mcpfs",
      [
        "daemon",
        "--foreground",
        "--worker-url",
        baseUrl,
        "--mountpoint",
        mountDir,
        "--socket",
        sockPath,
        "--cache-dir",
        cacheDir,
        "--worktrees-dir",
        worktreesDir,
        "--debounce-ms",
        "150",
        "--refresh-secs",
        "0",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          MCPFS_TOKEN: deviceToken,
          MCPFS_TOKEN_STORE: "memory",
        },
      },
    );
    const readyLine = await waitForOutput(daemon, /READY mount=/, "mcpfs daemon");
    console.log("   " + readyLine.trim());

    const mountTable = runCmd("mount", []);
    assert.ok(mountTable.includes("mcpfs-vol"), "Expected mountDir in macOS mount table");

    console.log("4) Verifying unified v2 layout (client.ts, servers/, skills/, workspace/)...");
    const topEntries = readdirSync(mountDir).sort((a, b) => a.localeCompare(b));
    assert.ok(topEntries.includes("client.ts"), `Missing client.ts in ${topEntries}`);
    assert.ok(topEntries.includes("servers"), `Missing servers/ in ${topEntries}`);
    assert.ok(topEntries.includes("skills"), `Missing skills/ in ${topEntries}`);
    assert.ok(topEntries.includes("workspace"), `Missing workspace/ in ${topEntries}`);

    const echoV1 = readFileSync(join(mountDir, "servers", "demo", "echo.ts"), "utf8");
    assert.ok(echoV1.includes("export async function echo"));

    // Verify servers/ is read-only at OS level
    assert.throws(() => {
      writeFileSync(join(mountDir, "servers", "demo", "readonly-check.ts"), "fail");
    }, "Expected write to read-only servers/ to fail");

    console.log("5) Testing Unix socket GET /status and POST /rpc...");
    const sockStatus = await socketRequest(sockPath, "GET", "/status");
    assert.equal(sockStatus.status, 200);
    assert.equal(sockStatus.body.ok, true);

    const rpcRes = await socketRequest(sockPath, "POST", "/rpc", {
      server: "demo",
      tool: "add_numbers",
      arguments: { a: 19, b: 23 },
    });
    assert.equal(rpcRes.status, 200);
    assert.deepEqual(rpcRes.body.structuredContent, { a: 19, b: 23, sum: 42 });

    console.log("6) Writing reusable skill into read-write /skills/...");
    await mkdir(join(mountDir, "skills", "triage"), { recursive: true });
    await writeFile(
      join(mountDir, "skills", "triage", "SKILL.md"),
      "# Triage Skill\nCall servers/demo/add_numbers.ts\n",
    );
    const skillRead = await readFile(join(mountDir, "skills", "triage", "SKILL.md"), "utf8");
    assert.ok(skillRead.includes("# Triage Skill"));

    console.log("7) Lazily provisioning /workspace/demo via plain mkdir...");
    await mkdir(join(mountDir, "workspace", "demo"));
    await writeFile(join(mountDir, "workspace", "demo", "notes.md"), "workspace note v1\n");
    assert.equal(
      await readFile(join(mountDir, "workspace", "demo", "notes.md"), "utf8"),
      "workspace note v1\n",
    );

    const wsList = await jsonFetch(baseUrl, "/api/workspaces", { headers: authHeaders });
    const wsNames = Array.isArray(wsList.workspaces)
      ? wsList.workspaces.map((w: unknown) => (isObj(w) ? String(w.name) : ""))
      : [];
    assert.ok(wsNames.includes("demo"), `Expected demo in /api/workspaces, got ${wsNames}`);

    console.log("8) Updating server (v1 -> v2) & refreshing live via Unix socket POST /refresh...");
    await jsonFetch(baseUrl, "/api/servers/demo", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: `${baseUrl}/_fixture/mcp?auth=required&v=2`,
        headers: { Authorization: `Bearer ${FIXTURE_SECRET}` },
        sync: true,
      }),
    });
    const refreshRes = await socketRequest(sockPath, "POST", "/refresh");
    assert.equal(refreshRes.status, 200);

    const echoV2 = await readFile(join(mountDir, "servers", "demo", "echo.ts"), "utf8");
    assert.ok(echoV2.includes("uppercase"), "Expected mounted servers/demo/echo.ts to update to v2");

    console.log("\nALL V2 UNIFIED VOLUME CHECKS PASSED!");
  } finally {
    if (daemon) await stopProcess(daemon);
    if (devServer) await stopProcess(devServer);
    if (mockWorker) await mockWorker.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
