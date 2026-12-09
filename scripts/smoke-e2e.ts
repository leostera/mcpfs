import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 8791;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const FIXTURE_SECRET = "fixture-upstream-secret-do-not-leak";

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

function waitForExit(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const forceKill = () => {
      child.kill("SIGKILL");
      resolve();
    };
    const timer = setTimeout(forceKill, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g");

function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "");
}

async function startDevServer(
  persistDir: string,
): Promise<{ stop: () => Promise<void>; getLogs: () => string }> {
  const child = spawn(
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
      env: { ...process.env, CI: "1", NO_COLOR: "1", MCPFS_PERSIST_TO: persistDir },
    },
  );

  const logs: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for cf dev.\nLogs:\n${logs.join("")}`));
    }, 30_000);

    const onChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      logs.push(text);
      if (stripAnsi(logs.join("")).includes(`http://127.0.0.1:${PORT}`)) {
        clearTimeout(timer);
        resolve();
      }
    };

    child.stdout.on("data", onChunk);
    child.stderr.on("data", onChunk);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`cf dev exited early (${code}).\nLogs:\n${logs.join("")}`));
    });
  });

  return {
    getLogs: () => logs.join(""),
    stop: async () => {
      child.kill("SIGTERM");
      await waitForExit(child, 5_000);
    },
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function requireObj(v: unknown, label: string): Record<string, unknown> {
  if (!isObj(v)) {
    throw new Error(`Expected JSON object for ${label}`);
  }
  return v;
}

function requireStr(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  assert.equal(typeof val, "string", `Expected string field "${key}"`);
  return String(val);
}

async function rawFetch(path: string, init?: RequestInit): Promise<{ status: number; text: string }> {
  const headers = new Headers(init?.headers);
  headers.set("Connection", "close");
  const res = await fetch(`${BASE_URL}${path}`, { ...init, headers });
  return { status: res.status, text: await res.text() };
}

async function jsonFetch(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const { status, text } = await rawFetch(path, init);
  if (status < 200 || status >= 300) {
    throw new Error(`HTTP ${status} on ${path}: ${text}`);
  }
  return requireObj(JSON.parse(text), path);
}

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

function buildAuthedRemote(remote: string, token: string): string {
  const parsed = new URL(remote);
  parsed.username = "x";
  parsed.password = token;
  return parsed.toString();
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "mcpfs-v2-e2e-"));
  const serversCloneDir = join(workDir, "servers-repo");
  const skillsCloneDir = join(workDir, "skills-repo");
  const wsCloneDir = join(workDir, "ws-scratch");
  const server = await startDevServer(join(workDir, "cf-state"));

  try {
    console.log("1) Logging in via POST /api/login (local-dev control plane)...");
    const login = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "smoke-e2e-host" }),
    });
    const deviceToken = requireStr(login, "token");
    const deviceId = requireStr(login, "deviceId");
    const userId = requireStr(login, "userId");
    assert.ok(deviceToken.startsWith("mcpfs_dev_"), "Device token must start with mcpfs_dev_");
    assert.equal(requireStr(login, "apiUrl"), BASE_URL);
    console.log(`   Logged in as ${userId} (deviceId=${deviceId})`);

    console.log("2) Verifying GET /api/whoami and initial GET /api/bootstrap...");
    const whoami = await jsonFetch("/api/whoami", { headers: authHeaders(deviceToken) });
    assert.equal(whoami.ok, true);
    assert.equal(whoami.userId, userId);
    assert.equal(whoami.authMode, "device-token");
    assert.equal(whoami.deviceId, deviceId);

    const boot0 = await jsonFetch("/api/bootstrap", { headers: authHeaders(deviceToken) });
    const skillsRepo0 = requireObj(boot0.skillsRepo, "boot0.skillsRepo");
    const serversRepo0 = requireObj(boot0.serversRepo, "boot0.serversRepo");
    assert.ok(requireStr(serversRepo0, "name").endsWith("-servers"));
    assert.ok(requireStr(skillsRepo0, "name").endsWith("-skills"));
    assert.ok(requireStr(serversRepo0, "commit").length > 0);
    console.log(`   Core repos provisioned: ${requireStr(serversRepo0, "name")}, ${requireStr(skillsRepo0, "name")}`);

    console.log("3) Registering authenticated fixture MCP server via POST /api/servers/demo...");
    const addRes = await jsonFetch("/api/servers/demo", {
      method: "POST",
      headers: authHeaders(deviceToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp?auth=required&v=1`,
        headers: { Authorization: `Bearer ${FIXTURE_SECRET}` },
      }),
    });
    const serverInfo = requireObj(addRes.server, "addRes.server");
    const sync1 = requireObj(addRes.sync, "addRes.sync");
    const summary1 = requireObj(sync1.summary, "sync1.summary");
    assert.equal(serverInfo.name, "demo");
    assert.equal(serverInfo.hasHeaders, true);
    assert.equal(sync1.changed, true);
    assert.equal(summary1.servers, 1);
    assert.equal(summary1.tools, 3);
    const commit1 = requireStr(sync1, "commit");
    console.log(`   Synced ${requireStr(sync1, "repo")} @ ${commit1.slice(0, 10)} (${String(summary1.files)} files)`);

    console.log("4) Cloning u-*-servers & u-*-skills Artifacts repos and checking zero-secret invariant...");
    const boot1 = await jsonFetch("/api/bootstrap", { headers: authHeaders(deviceToken) });
    const serversRepo = requireObj(boot1.serversRepo, "boot1.serversRepo");
    const skillsRepo = requireObj(boot1.skillsRepo, "boot1.skillsRepo");
    assert.equal(requireStr(serversRepo, "commit"), commit1);

    runCmd("git", [
      "clone",
      buildAuthedRemote(requireStr(serversRepo, "remote"), requireStr(serversRepo, "token")),
      serversCloneDir,
    ]);
    runCmd("git", [
      "clone",
      buildAuthedRemote(requireStr(skillsRepo, "remote"), requireStr(skillsRepo, "token")),
      skillsCloneDir,
    ]);

    const gitLogPatch = runCmd("git", ["log", "-p"], { cwd: serversCloneDir });
    assert.ok(!gitLogPatch.includes(FIXTURE_SECRET), "Upstream secret MUST NEVER appear in Git history!");
    const pkgJson = requireObj(
      JSON.parse(readFileSync(join(serversCloneDir, "package.json"), "utf8")),
      "package.json",
    );
    assert.equal(pkgJson.type, "module");
    assert.ok(readFileSync(join(serversCloneDir, "servers/demo/index.ts"), "utf8").includes("export default"));

    console.log("5) Executing real Node TypeScript code-mode snippet against /api/rpc (incl. Varlock redaction)...");
    const snippetPath = join(serversCloneDir, "agent-snippet.ts");
    writeFileSync(
      snippetPath,
      `import assert from "node:assert/strict";
import demo from "./servers/demo/index.ts";
import * as demoNs from "./servers/demo/index.ts";
import demoHash from "#servers/demo";

const secret = ${JSON.stringify(FIXTURE_SECRET)};
const secretB64 = Buffer.from(secret, "utf8").toString("base64");

const sum = await demo.addNumbers({ a: 19, b: 23 });
assert.deepEqual(sum, { a: 19, b: 23, sum: 42 });

const echoed = await demoNs.echo({ message: "hello code mode" });
assert.equal(echoed, "fixture(v1): hello code mode");

// Verify an echoed secret in a normal tool response is scrubbed by Varlock runtime redaction
const leakedEcho = await demoHash.echo({ message: \`prefix \${secret} suffix\` });
assert.equal(typeof leakedEcho, "string");
assert.ok(!String(leakedEcho).includes(secret), "Echoed secret must be redacted");
assert.ok(String(leakedEcho).includes("[REDACTED]"), "Redaction placeholder expected");

// Verify upstream received decrypted Authorization header AND its reflected raw/base64 forms are scrubbed
const reflected = await demo.reflectAuth({});
const reflectedStr = JSON.stringify(reflected);
assert.ok(!reflectedStr.includes(secret), "Reflected raw secret must be redacted");
assert.ok(!reflectedStr.includes(secretB64), "Reflected base64 secret must be redacted");
assert.ok(reflectedStr.includes("[REDACTED]"), "Reflected payload must include [REDACTED]");
assert.ok(reflectedStr.includes("short-ok"), "Non-secret short values must remain intact");

// Verify error messages containing secrets are also redacted
let caughtMsg = "";
try {
  await demo.reflectAuth({ asError: true });
} catch (err) {
  caughtMsg = err instanceof Error ? err.message : String(err);
}
assert.ok(caughtMsg.length > 0, "Expected reflectAuth({ asError: true }) to throw");
assert.ok(!caughtMsg.includes(secret), "Error message must not leak raw secret");
assert.ok(!caughtMsg.includes(secretB64), "Error message must not leak base64 secret");
assert.ok(caughtMsg.includes("[REDACTED]"), "Error message must include [REDACTED]");

console.log(JSON.stringify({ ok: true, sum, echoed, reflected }));
`,
    );

    const snippetOut = runCmd(process.execPath, [snippetPath], {
      cwd: serversCloneDir,
      env: { MCPFS_URL: BASE_URL, MCPFS_TOKEN: deviceToken },
    });
    const snippetResult = requireObj(JSON.parse(snippetOut), "snippetResult");
    assert.equal(snippetResult.ok, true);
    console.log("   Node TS code-mode execution & Varlock redaction passed!");

    console.log("6) Verifying unauthorized /api/rpc fails with 401...");
    const badRpc = await rawFetch("/api/rpc", {
      method: "POST",
      headers: authHeaders("mcpfs_dev_invalid.token", { "Content-Type": "application/json" }),
      body: JSON.stringify({ server: "demo", tool: "echo", arguments: { message: "nope" } }),
    });
    assert.equal(badRpc.status, 401);

    console.log("7) Testing workspace lifecycle (POST / GET / clone / DELETE /api/workspaces/scratch)...");
    const ws1 = await jsonFetch("/api/workspaces/scratch", {
      method: "POST",
      headers: authHeaders(deviceToken),
    });
    assert.equal(ws1.name, "scratch");
    assert.equal(ws1.created, true);
    assert.ok(requireStr(ws1, "repo").endsWith("-ws-scratch"));

    const wsAgain = await jsonFetch("/api/workspaces/scratch", {
      method: "POST",
      headers: authHeaders(deviceToken),
    });
    assert.equal(wsAgain.created, false);

    runCmd("git", [
      "clone",
      buildAuthedRemote(requireStr(ws1, "remote"), requireStr(ws1, "token")),
      wsCloneDir,
    ]);

    const wsList = await jsonFetch("/api/workspaces", { headers: authHeaders(deviceToken) });
    assert.ok(Array.isArray(wsList.workspaces) && wsList.workspaces.length === 1);

    const wsDel = await jsonFetch("/api/workspaces/scratch", {
      method: "DELETE",
      headers: authHeaders(deviceToken),
    });
    assert.equal(wsDel.deleted, true);

    console.log("8) Testing idempotent sync + schema diff commit (v1 -> v2)...");
    const syncIdem = await jsonFetch("/api/sync", {
      method: "POST",
      headers: authHeaders(deviceToken),
    });
    assert.equal(syncIdem.changed, false);
    assert.equal(requireStr(syncIdem, "commit"), commit1);

    const upgradeRes = await jsonFetch("/api/servers/demo", {
      method: "POST",
      headers: authHeaders(deviceToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp?auth=required&v=2`,
        headers: { Authorization: `Bearer ${FIXTURE_SECRET}` },
      }),
    });
    const sync2 = requireObj(upgradeRes.sync, "upgradeRes.sync");
    assert.equal(sync2.changed, true);
    assert.notEqual(requireStr(sync2, "commit"), commit1);

    // Clean temp script before pulling repo update
    rmSync(snippetPath, { force: true });
    runCmd("git", ["pull", "--ff-only"], { cwd: serversCloneDir });
    const diff = runCmd("git", ["diff", "HEAD~1", "--", "servers/demo/echo.ts"], {
      cwd: serversCloneDir,
    });
    assert.ok(diff.includes("uppercase?: boolean;"), `Expected uppercase property in diff:\n${diff}`);

    const v2Out = runCmd(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import demo from "./servers/demo/index.ts"; console.log(await demo.echo({ message: "artifacts rocks", uppercase: true }));`,
      ],
      { cwd: serversCloneDir, env: { MCPFS_URL: BASE_URL, MCPFS_TOKEN: deviceToken } },
    );
    assert.equal(v2Out.trim(), "fixture(v2): ARTIFACTS ROCKS");

    console.log("9) Testing DELETE /api/servers/demo and DELETE /api/sessions/:deviceId revocation...");
    const delSrv = await jsonFetch("/api/servers/demo", {
      method: "DELETE",
      headers: authHeaders(deviceToken),
    });
    assert.equal(delSrv.deleted, true);

    const revoke = await jsonFetch(`/api/sessions/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
      headers: authHeaders(deviceToken),
    });
    assert.equal(revoke.revoked, true);

    const afterRevoke = await rawFetch("/api/whoami", { headers: authHeaders(deviceToken) });
    assert.equal(afterRevoke.status, 401, "Revoked device token must be rejected with 401");

    console.log("10) Testing email magic-link signup, /auth/click, username claim, /api/* O(1) routing & open-redirect guard...");
    const evilCallback = ["https:", "", "evil.example.com", "steal"].join("/");
    const badRedirect = await fetch(
      `${BASE_URL}/auth/click?code=123456&callback=${encodeURIComponent(evilCallback)}`,
      { redirect: "manual", headers: { Connection: "close" } },
    );
    assert.equal(badRedirect.status, 400, "Open redirect must be rejected with 400");

    const callbackUrl = "http://127.0.0.1:49152/callback";
    const authStart = await jsonFetch("/api/auth/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "smoke-alice@example.com",
        callbackUrl,
        state: "smoke-state",
      }),
    });
    assert.equal(authStart.ok, true);
    const devCode = requireStr(authStart, "devCode");

    const clickRedirect = await fetch(
      `${BASE_URL}/auth/click?code=${encodeURIComponent(devCode)}&callback=${encodeURIComponent(callbackUrl)}&state=smoke-state`,
      { redirect: "manual", headers: { Connection: "close" } },
    );
    assert.equal(clickRedirect.status, 302);
    assert.equal(
      clickRedirect.headers.get("Location"),
      `${callbackUrl}?code=${devCode}&state=smoke-state`,
    );

    const stepA = await jsonFetch("/api/auth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "smoke-alice@example.com", code: devCode }),
    });
    assert.equal(stepA.status, "needs_username");
    const claimToken = requireStr(stepA, "claimToken");

    const stepB = await jsonFetch("/api/auth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        claimToken,
        username: "smoke-alice",
        deviceName: "smoke-e2e-email",
      }),
    });
    assert.equal(stepB.status, "authenticated");
    assert.equal(stepB.username, "smoke-alice");
    assert.equal(stepB.accountUrl, `${BASE_URL}/u/smoke-alice`);
    assert.equal(stepB.apiBase, `${BASE_URL}/api`);
    const aliceToken = requireStr(stepB, "token");

    const aliceBoot = await jsonFetch("/api/bootstrap", {
      headers: authHeaders(aliceToken),
    });
    assert.equal(aliceBoot.userId, "smoke-alice");

    const removedPrefix = await rawFetch("/u/smoke-alice/api/bootstrap", {
      headers: authHeaders(aliceToken),
    });
    assert.equal(removedPrefix.status, 404, "Removed /u/:username/api/* prefix must return 404");

    console.log("11) Testing upstream MCP OAuth 2.1 pending registration, status polling, sealed flow cookie CSRF guard & /api/audit...");
    const oauthAdd = await jsonFetch("/api/servers/oauth-demo", {
      method: "POST",
      headers: authHeaders(aliceToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp?auth=oauth`,
        sync: true,
      }),
    });
    assert.equal(oauthAdd.status, "pending_auth");
    assert.equal(oauthAdd.server, "oauth-demo");
    const oauthFlowId = requireStr(oauthAdd, "flowId");
    const oauthSignInUrl = requireStr(oauthAdd, "signInUrl");

    // Server MUST NOT appear in GET /api/servers before OAuth succeeds
    const preAuthServers = await jsonFetch("/api/servers", {
      headers: authHeaders(aliceToken),
    });
    assert.ok(
      Array.isArray(preAuthServers.servers) &&
        !JSON.stringify(preAuthServers.servers).includes('"oauth-demo"'),
      "Pending OAuth server must not appear in GET /api/servers before authorization",
    );

    const pendingStatus = await jsonFetch(`/api/auth/mcp/status?flow=${encodeURIComponent(oauthFlowId)}`, {
      headers: authHeaders(aliceToken),
    });
    assert.equal(pendingStatus.status, "pending");
    assert.equal(pendingStatus.server, "oauth-demo");

    const oauthStart = await fetch(oauthSignInUrl, {
      redirect: "manual",
      headers: { Connection: "close" },
    });
    assert.equal(oauthStart.status, 302);
    const oauthCookie = (oauthStart.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
    assert.ok(oauthCookie.startsWith("mcpfs_oauth_flow="));
    const oauthState = new URL(oauthStart.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    assert.ok(oauthState.length > 20);

    const csrfBlocked = await rawFetch(
      `/auth/mcp/callback?code=smoke-code&state=${encodeURIComponent(oauthState)}`,
    );
    assert.equal(csrfBlocked.status, 403, "OAuth callback without matching flow cookie must fail 403");

    const oauthDone = await rawFetch(
      `/auth/mcp/callback?code=smoke-code&state=${encodeURIComponent(oauthState)}`,
      { headers: { Cookie: oauthCookie } },
    );
    assert.equal(oauthDone.status, 200);

    const readyStatus = await jsonFetch(`/api/auth/mcp/status?flow=${encodeURIComponent(oauthFlowId)}`, {
      headers: authHeaders(aliceToken),
    });
    assert.equal(readyStatus.status, "ready");
    assert.equal(readyStatus.server, "oauth-demo");
    assert.ok(typeof readyStatus.toolsCount === "number" && readyStatus.toolsCount >= 1);

    const oauthRpc = await jsonFetch("/api/rpc", {
      method: "POST",
      headers: authHeaders(aliceToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        server: "oauth-demo",
        tool: "echo",
        arguments: { message: "oauth-works" },
      }),
    });
    assert.ok(JSON.stringify(oauthRpc).includes("oauth-works"));

    const auditRes = await jsonFetch("/api/audit?server=oauth-demo", {
      headers: authHeaders(aliceToken),
    });
    assert.ok(Array.isArray(auditRes.calls) && auditRes.calls.length >= 1);
    assert.ok(!JSON.stringify(auditRes.calls).includes("oauth-works"), "Audit log must be metadata-only");

    console.log("\nALL V2 E2E CHECKS PASSED!");
  } catch (err) {
    console.error("--- cf dev logs ---\n" + server.getLogs());
    throw err;
  } finally {
    await server.stop();
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
