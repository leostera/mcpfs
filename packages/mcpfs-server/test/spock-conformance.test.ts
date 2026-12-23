// Runtime trace conformance tests using `vitest-spock`:
// Runs the REAL Cloudflare Worker (`cf dev` with real McpfsAccount SQLite, durability,
// and local Cloudflare Artifacts), records genuinely observed state transitions via
// `createTrace`, and verifies every run step-for-step against `specs/*.spock`.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createTrace } from "vitest-spock";
import { findSpockBinary } from "vitest-spock/node";
import { computePkceS256 } from "../src/account/mcp-oauth-as";
import { FIXTURE_EXPECTED_SECRET, FIXTURE_OAUTH_ACCESS_TOKEN } from "../src/account/mcp/fixture-mcp";
import { isRecord } from "../src/types";

const PORT = 8793;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g");

if (findSpockBinary() === null) {
  throw new Error("Spock binary not found. Run pnpm install before running conformance tests.");
}

function waitForExit(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const onAbort = () => {
      child.kill("SIGKILL");
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.once("exit", () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

async function startDevServer(
  persistDir: string,
): Promise<{ stop: () => Promise<void>; getLogs: () => string }> {
  const child = spawn(
    "pnpm",
    ["exec", "cf", "dev", "--", "--port", String(PORT), "--host", "127.0.0.1", "--strictPort"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", NO_COLOR: "1", MCPFS_PERSIST_TO: persistDir },
    },
  );

  const logs: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const signal = AbortSignal.timeout(35_000);
    const onAbort = () => {
      reject(new Error(`Timed out waiting for cf dev.\nLogs:\n${logs.join("")}`));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const onChunk = (chunk: Buffer) => {
      logs.push(chunk.toString("utf8"));
      if (logs.join("").replace(ANSI_ESCAPE_RE, "").includes(`http://127.0.0.1:${PORT}`)) {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }
    };

    child.stdout.on("data", onChunk);
    child.stderr.on("data", onChunk);
    child.on("exit", (code) => {
      signal.removeEventListener("abort", onAbort);
      reject(new Error(`cf dev exited early (${String(code)}).\nLogs:\n${logs.join("")}`));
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

function requireObject(raw: unknown, label: string): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw new Error(`Expected JSON object for ${label}`);
  }
  return raw;
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== "string") {
    throw new Error(`Expected string field "${key}"`);
  }
  return val;
}

function requireNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  if (typeof val !== "number") {
    throw new Error(`Expected number field "${key}"`);
  }
  return val;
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
  return requireObject(JSON.parse(text), path);
}

function bearerHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...extra };
}

function authedRemote(remote: string, token: string): string {
  const parsed = new URL(remote);
  parsed.username = "x";
  parsed.password = token;
  return parsed.toString();
}

describe("McpfsAccount runtime trace conformance (vitest-spock + cf dev + Artifacts)", () => {
  let workDir = "";
  let server: { stop: () => Promise<void>; getLogs: () => string } | null = null;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "mcpfs-spock-conf-"));
    server = await startDevServer(join(workDir, "cf-state"));
  });

  afterAll(async () => {
    await server?.stop();
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("real McpfsAccount multi-repo provisioning & serialized sync conform to specs/account_sync.spock", async () => {
    const trace = createTrace({
      servers_repo_ready: false,
      skills_repo_ready: false,
      config_ver: 0,
      synced_ver: 0,
      repo_ver: 0,
      durable_pending: false,
      secret_leaked_to_repo: false,
      workers: [
        ["w1", "Idle"],
        ["w2", "Idle"],
      ],
    });

    // 1. Login lazily provisions u-<slug>-servers and u-<slug>-skills
    const login = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "conformance-sync" }),
    });
    const token = requireString(login, "token");

    const boot = await jsonFetch("/api/bootstrap", { headers: bearerHeaders(token) });
    const serversRepo = requireObject(boot.serversRepo, "boot.serversRepo");
    const skillsRepo = requireObject(boot.skillsRepo, "boot.skillsRepo");
    expect(requireString(serversRepo, "name")).toMatch(/-servers$/);
    expect(requireString(skillsRepo, "name")).toMatch(/-skills$/);
    trace.step("provision_core_repos", {
      servers_repo_ready: true,
      skills_repo_ready: true,
    });

    // 2. Register server v1 without immediate sync -> config_ver = 1
    await jsonFetch("/api/servers/demo", {
      method: "POST",
      headers: bearerHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp?auth=required&v=1`,
        headers: { Authorization: `Bearer ${FIXTURE_EXPECTED_SECRET}` },
        sync: false,
      }),
    });
    trace.step("update_servers", { config_ver: 1, durable_pending: true });

    // 3. Run sync -> commits v1 to Artifacts with zero secrets
    trace.step("start_sync", ["w1"], {
      durable_pending: false,
      workers: [
        ["w1", { Syncing: 1 }],
        ["w2", "Idle"],
      ],
    });
    const sync1 = await jsonFetch("/api/sync", {
      method: "POST",
      headers: bearerHeaders(token),
    });
    expect(requireNumber(sync1, "configVersion")).toBe(1);
    const commit1 = requireString(sync1, "commit");

    // Verify cloned Artifacts repo contains zero secret bytes
    const boot1 = await jsonFetch("/api/bootstrap", { headers: bearerHeaders(token) });
    const srv1 = requireObject(boot1.serversRepo, "boot1.serversRepo");
    expect(requireString(srv1, "commit")).toBe(commit1);
    const cloneDir = join(workDir, "sync-clone");
    execFileSync(
      "git",
      ["clone", authedRemote(requireString(srv1, "remote"), requireString(srv1, "token")), cloneDir],
      { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    );
    const patch1 = execFileSync("git", ["log", "-p"], { cwd: cloneDir, encoding: "utf8" });
    const leaked1 = patch1.includes(FIXTURE_EXPECTED_SECRET);
    expect(leaked1).toBe(false);
    trace.step("finish_sync_clean", ["w1"], {
      repo_ver: 1,
      synced_ver: 1,
      secret_leaked_to_repo: leaked1,
      workers: [
        ["w1", "Idle"],
        ["w2", "Idle"],
      ],
    });

    // 4. Update server to v2 without immediate sync -> config_ver = 2, then sync
    await jsonFetch("/api/servers/demo", {
      method: "POST",
      headers: bearerHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp?auth=required&v=2`,
        headers: { Authorization: `Bearer ${FIXTURE_EXPECTED_SECRET}` },
        sync: false,
      }),
    });
    trace.step("update_servers", { config_ver: 2, durable_pending: true });

    trace.step("start_sync", ["w1"], {
      durable_pending: false,
      workers: [
        ["w1", { Syncing: 2 }],
        ["w2", "Idle"],
      ],
    });
    const sync2 = await jsonFetch("/api/sync", {
      method: "POST",
      headers: bearerHeaders(token),
    });
    expect(requireNumber(sync2, "configVersion")).toBe(2);
    expect(requireString(sync2, "commit")).not.toBe(commit1);

    execFileSync("git", ["pull", "--ff-only"], { cwd: cloneDir, encoding: "utf8" });
    const patch2 = execFileSync("git", ["log", "-p"], { cwd: cloneDir, encoding: "utf8" });
    const leaked2 = patch2.includes(FIXTURE_EXPECTED_SECRET);
    expect(leaked2).toBe(false);
    trace.step("finish_sync_clean", ["w1"], {
      repo_ver: 2,
      synced_ver: 2,
      secret_leaked_to_repo: leaked2,
      workers: [
        ["w1", "Idle"],
        ["w2", "Idle"],
      ],
    });

    // 5. Delete server -> config_ver = 3 + re-sync
    const delRes = await jsonFetch("/api/servers/demo", {
      method: "DELETE",
      headers: bearerHeaders(token),
    });
    const sync3 = requireObject(delRes.sync, "delRes.sync");
    expect(requireNumber(sync3, "configVersion")).toBe(3);
    trace.step("update_servers", { config_ver: 3, durable_pending: true });
    trace.step("start_sync", ["w1"], {
      durable_pending: false,
      workers: [
        ["w1", { Syncing: 3 }],
        ["w2", "Idle"],
      ],
    });
    trace.step("finish_sync_clean", ["w1"], {
      repo_ver: 3,
      synced_ver: 3,
      secret_leaked_to_repo: false,
      workers: [
        ["w1", "Idle"],
        ["w2", "Idle"],
      ],
    });

    await expect(trace).toConformTo("specs/account_sync.spock", { model: "safe" });
  });

  test("real McpfsAccount device session login, use, and revocation conform to specs/device_session_lifecycle.spock", async () => {
    // Clear any prior sessions from previous test cleanly first.
    await jsonFetch("/api/sessions", { method: "DELETE" });

    const trace = createTrace({
      now: 0,
      dev_early: "Absent",
      dev_late: "Absent",
      alarm_at: "None",
      unauthorized_accepted: false,
    });

    // Mint shorter-lived device session (early)
    const loginEarly = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "early-device", ttlSeconds: 60 }),
    });
    const earlyToken = requireString(loginEarly, "token");
    const earlyDeviceId = requireString(loginEarly, "deviceId");
    trace.step("login_early", {
      dev_early: { Active: 1 },
      alarm_at: { Some: 1 },
    });

    // Mint longer-lived device session (late) — alarm MUST remain pinned at earliest expiry (1)
    const loginLate = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "late-device", ttlSeconds: 300 }),
    });
    const lateToken = requireString(loginLate, "token");
    trace.step("login_late", {
      dev_late: { Active: 2 },
      alarm_at: { Some: 1 },
    });

    // Active early token succeeds on /api/whoami
    const activeWhoami = await rawFetch("/api/whoami", { headers: bearerHeaders(earlyToken) });
    expect(activeWhoami.status).toBe(200);
    trace.step("attempt_use_early", { unauthorized_accepted: false });

    // Revoke early session individually -> remaining earliest expiry shifts to late (2)
    const revokeEarly = await jsonFetch(`/api/sessions/${encodeURIComponent(earlyDeviceId)}`, {
      method: "DELETE",
      headers: bearerHeaders(lateToken),
    });
    expect(revokeEarly.revoked).toBe(true);
    trace.step("revoke_early", {
      dev_early: "Revoked",
      alarm_at: { Some: 2 },
    });

    // Revoked early token MUST be rejected with 401 on both /api/whoami and /api/bootstrap
    const revokedWhoami = await rawFetch("/api/whoami", { headers: bearerHeaders(earlyToken) });
    const revokedBoot = await rawFetch("/api/bootstrap", { headers: bearerHeaders(earlyToken) });
    expect(revokedWhoami.status).toBe(401);
    expect(revokedBoot.status).toBe(401);
    trace.step("attempt_use_early", {
      unauthorized_accepted: revokedWhoami.status === 200 || revokedBoot.status === 200,
    });

    // Late token is still active until DELETE /api/sessions
    expect((await rawFetch("/api/whoami", { headers: bearerHeaders(lateToken) })).status).toBe(200);

    const revokeAll = await jsonFetch("/api/sessions", {
      method: "DELETE",
      headers: bearerHeaders(lateToken),
    });
    expect(requireNumber(revokeAll, "revoked")).toBeGreaterThanOrEqual(1);
    expect((await rawFetch("/api/whoami", { headers: bearerHeaders(lateToken) })).status).toBe(401);
    trace.step("revoke_all", {
      dev_early: "Revoked",
      dev_late: "Revoked",
      alarm_at: "None",
    });

    await expect(trace).toConformTo("specs/device_session_lifecycle.spock", { model: "safe" });
  });

  test("real McpfsAccount encrypted storage & Varlock RPC redaction conform to specs/secret_redaction.spock", async () => {
    const trace = createTrace({
      storage: "Empty",
      rpc_response: "NoneSent",
      rpc_error: "NoneSent",
    });

    const login = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "conformance-secrets" }),
    });
    const token = requireString(login, "token");

    // 1. Store server with encrypted Authorization secret (>= 12 chars) + short non-secret header (< 12 chars)
    const upsert = await jsonFetch("/api/servers/sec-demo", {
      method: "POST",
      headers: bearerHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp?auth=required&v=1`,
        headers: {
          Authorization: `Bearer ${FIXTURE_EXPECTED_SECRET}`,
          "X-Tag": "short-ok",
        },
        sync: false,
      }),
    });
    const serverInfo = requireObject(upsert.server, "upsert.server");
    expect(serverInfo.hasHeaders).toBe(true);
    expect(JSON.stringify(upsert)).not.toContain(FIXTURE_EXPECTED_SECRET);
    trace.step("store_server_headers", { storage: "Encrypted" });

    const secretB64 = Buffer.from(FIXTURE_EXPECTED_SECRET, "utf8").toString("base64");

    // 2. Upstream tool echoes secret (raw + base64) -> Varlock runtime redaction scrubs it cleanly
    const reflectOk = await rawFetch("/api/rpc", {
      method: "POST",
      headers: bearerHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({ server: "sec-demo", tool: "reflect_auth", arguments: {} }),
    });
    expect(reflectOk.status).toBe(200);
    const responseLeaked =
      reflectOk.text.includes(FIXTURE_EXPECTED_SECRET) || reflectOk.text.includes(secretB64);
    expect(responseLeaked).toBe(false);
    expect(reflectOk.text).toContain("[REDACTED]");
    trace.step("rpc_echoes_secret", {
      rpc_response: responseLeaked ? "LeakedSecret" : "Clean",
    });

    // 3. Upstream tool throws JSON-RPC error containing secret -> error response also redacted
    const reflectErr = await rawFetch("/api/rpc", {
      method: "POST",
      headers: bearerHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        server: "sec-demo",
        tool: "reflect_auth",
        arguments: { asError: true },
      }),
    });
    expect(reflectErr.status).toBe(502);
    const errorLeaked =
      reflectErr.text.includes(FIXTURE_EXPECTED_SECRET) || reflectErr.text.includes(secretB64);
    expect(errorLeaked).toBe(false);
    expect(reflectErr.text).toContain("[REDACTED]");
    trace.step("rpc_errors_with_secret", {
      rpc_error: errorLeaked ? "LeakedSecret" : "Clean",
    });

    // 4. Short header value (< 12 chars) is NOT blindly redacted (Varlock collision rule)
    const shortEcho = await rawFetch("/api/rpc", {
      method: "POST",
      headers: bearerHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        server: "sec-demo",
        tool: "echo",
        arguments: { message: "short-ok" },
      }),
    });
    expect(shortEcho.status).toBe(200);
    const shortPreserved = shortEcho.text.includes("short-ok");
    expect(shortPreserved).toBe(true);
    trace.step("rpc_returns_short_value", {
      rpc_response: shortPreserved ? "Clean" : "CorruptedShortValue",
    });

    await expect(trace).toConformTo("specs/secret_redaction.spock", {
      model: "safe",
      requireAllActions: true,
      requireAllFields: true,
    });
  });

  test("real McpfsDirectory email magic-link signup, username claiming, returning login, tenant 403, and open-redirect 400 conform to specs/email_auth_claim.spock", async () => {
    const trace = createTrace({
      alice_challenge: "Absent",
      alice_claim: "NoClaim",
      bob_claim: "NoClaim",
      handle_owner: "Unclaimed",
      redirect: "Idle",
      reused_code_accepted: false,
      lockout_bypassed: false,
    });

    // 1. Open-redirect attempts on BOTH /api/auth/start and /auth/click MUST return 400
    const badStart = await rawFetch("/api/auth/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "alice@example.com",
        callbackUrl: "https://evil.example.com/callback",
      }),
    });
    expect(badStart.status).toBe(400);

    const badClick = await fetch(
      `${BASE_URL}/auth/click?code=123456&callback=${encodeURIComponent("http://127.0.0.1@evil.example.com/callback")}`,
      { redirect: "manual", headers: { Connection: "close" } },
    );
    expect(badClick.status).toBe(400);
    expect(badClick.headers.get("Location")).toBeNull();
    trace.step("click_non_loopback", { redirect: "Rejected" });

    // 2. First-time signup: POST /api/auth/start for Alice with valid loopback callbackUrl
    const callbackUrl = "http://127.0.0.1:45678/callback";
    const startAlice = await jsonFetch("/api/auth/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "Alice@Example.com",
        callbackUrl,
        state: "state-alice-1",
      }),
    });
    expect(startAlice.ok).toBe(true);
    expect(startAlice.expiresInSeconds).toBe(600);
    const aliceCode = requireString(startAlice, "devCode");
    expect(aliceCode).toMatch(/^\d{6}$/);
    trace.step("start_alice", { alice_challenge: { Active: 0 } });

    // Immediate duplicate POST /api/auth/start hits per-email cooldown (429)
    const rateLimited = await rawFetch("/api/auth/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@example.com" }),
    });
    expect(rateLimited.status).toBe(429);

    // 3. GET /auth/click validates loopback callback and issues 302 redirect
    const clickRes = await fetch(
      `${BASE_URL}/auth/click?code=${encodeURIComponent(aliceCode)}&callback=${encodeURIComponent(callbackUrl)}&state=state-alice-1`,
      { redirect: "manual", headers: { Connection: "close" } },
    );
    expect(clickRes.status).toBe(302);
    expect(clickRes.headers.get("Location")).toBe(
      `${callbackUrl}?code=${aliceCode}&state=state-alice-1`,
    );
    trace.step("click_loopback", { redirect: "LoopbackOk" });

    // 4. Step A: POST /api/auth/complete with Alice's code -> needs_username
    const stepA = await jsonFetch("/api/auth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@example.com", code: aliceCode, deviceName: "alice-mac" }),
    });
    expect(stepA.status).toBe("needs_username");
    expect(stepA.email).toBe("alice@example.com");
    const aliceClaimToken = requireString(stepA, "claimToken");
    expect(requireString(stepA, "suggestedUsername")).toBe("alice");
    trace.step("verify_alice_ok", {
      alice_challenge: "Consumed",
      alice_claim: "Issued",
    });

    // Replaying the already-used 6-digit code MUST fail with 401
    const replayRes = await rawFetch("/api/auth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@example.com", code: aliceCode }),
    });
    expect(replayRes.status).toBe(401);
    trace.step("replay_alice_code", { reused_code_accepted: replayRes.status === 200 });

    // Invalid username MUST fail with 400 (without consuming claimToken)
    const badUsername = await rawFetch("/api/auth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ claimToken: aliceClaimToken, username: "Bad_User!" }),
    });
    expect(badUsername.status).toBe(400);

    // 5. Step B: Alice claims username "alice" -> authenticated
    const stepB = await jsonFetch("/api/auth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        claimToken: aliceClaimToken,
        username: "alice",
        deviceName: "alice-mac",
      }),
    });
    expect(stepB.status).toBe("authenticated");
    expect(stepB.username).toBe("alice");
    expect(stepB.accountUrl).toBe(`${BASE_URL}/u/alice`);
    expect(stepB.apiBase).toBe(`${BASE_URL}/api`);
    expect(stepB.servers).toEqual([]);
    const aliceToken = requireString(stepB, "token");
    expect(requireString(stepB, "expiresAt").length).toBeGreaterThan(0);
    trace.step("claim_username_alice", {
      handle_owner: "Alice",
      alice_claim: "Claimed",
    });

    // Alice uses /api/whoami and /api/bootstrap (O(1) routed via device token)
    const aliceWhoami = await jsonFetch("/api/whoami", {
      headers: bearerHeaders(aliceToken),
    });
    expect(aliceWhoami.userId).toBe("alice");
    const aliceBoot = await jsonFetch("/api/bootstrap", {
      headers: bearerHeaders(aliceToken),
    });
    expect(aliceBoot.userId).toBe("alice");

    // Add a server under /api/servers/demo so returning login verifies servers list
    await jsonFetch("/api/servers/demo", {
      method: "POST",
      headers: bearerHeaders(aliceToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp?v=1`,
        sync: false,
      }),
    });

    // 6. Returning user login: Alice signs in again -> skips username prompt, returns servers
    const startAliceReturn = await jsonFetch("/api/auth/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@example.com" }),
    });
    const returnCode = requireString(startAliceReturn, "devCode");
    const returnComplete = await jsonFetch("/api/auth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@example.com", code: returnCode, deviceName: "alice-ssh" }),
    });
    expect(returnComplete.status).toBe("authenticated");
    expect(returnComplete.username).toBe("alice");
    expect(returnComplete.accountUrl).toBe(`${BASE_URL}/u/alice`);
    expect(returnComplete.apiBase).toBe(`${BASE_URL}/api`);
    expect(Array.isArray(returnComplete.servers) && returnComplete.servers.length === 1).toBe(true);

    // 7. Second user Bob starts signup, tries to take "alice" -> 409, then claims "bob"
    const startBob = await jsonFetch("/api/auth/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "bob@example.com" }),
    });
    const bobStepA = await jsonFetch("/api/auth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "bob@example.com", code: requireString(startBob, "devCode") }),
    });
    expect(bobStepA.status).toBe("needs_username");
    const bobClaimToken = requireString(bobStepA, "claimToken");
    trace.step("issue_bob_claim", { bob_claim: "Issued" });

    const takenRes = await rawFetch("/api/auth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ claimToken: bobClaimToken, username: "alice" }),
    });
    expect(takenRes.status).toBe(409);
    trace.step("claim_username_bob", { handle_owner: "Alice", bob_claim: "Issued" });

    // Bob's claimToken is still valid and lets Bob claim "bob"
    const bobStepB = await jsonFetch("/api/auth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ claimToken: bobClaimToken, username: "bob" }),
    });
    expect(bobStepB.status).toBe("authenticated");
    const bobToken = requireString(bobStepB, "token");

    // 8. Account isolation via /api/*: Bob only sees his own McpfsAccount (zero servers)
    const bobServers = await jsonFetch("/api/servers", {
      headers: bearerHeaders(bobToken),
    });
    expect(bobServers.servers).toEqual([]);
    const bobRpcAliceServer = await rawFetch("/api/rpc", {
      method: "POST",
      headers: bearerHeaders(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ server: "demo", tool: "echo", arguments: { message: "hi" } }),
    });
    expect(bobRpcAliceServer.status).toBe(404);

    // Removed /u/:username/api/* paths return 404
    const removedRoute = await rawFetch("/u/alice/api/bootstrap", {
      headers: bearerHeaders(aliceToken),
    });
    expect(removedRoute.status).toBe(404);

    await expect(trace).toConformTo("specs/email_auth_claim.spock", { model: "safe" });
  });

  test("real McpfsDirectory 5-attempt lockout conforms to specs/email_auth_claim.spock", async () => {
    const trace = createTrace({
      alice_challenge: "Absent",
      alice_claim: "NoClaim",
      bob_claim: "NoClaim",
      handle_owner: "Unclaimed",
      redirect: "Idle",
      reused_code_accepted: false,
      lockout_bypassed: false,
    });

    const startRes = await jsonFetch("/api/auth/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "lockout@example.com" }),
    });
    const realCode = requireString(startRes, "devCode");
    const wrongCode = realCode === "000000" ? "111111" : "000000";
    trace.step("start_alice", { alice_challenge: { Active: 0 } });

    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await rawFetch("/api/auth/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "lockout@example.com", code: wrongCode }),
      });
      expect(res.status).toBe(401);
      trace.step("verify_alice_wrong", {
        alice_challenge: attempt === 5 ? "Exhausted" : { Active: attempt },
      });
    }

    // 6th attempt with the REAL code MUST STILL fail with 401 because challenge is invalidated
    const afterLockout = await rawFetch("/api/auth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "lockout@example.com", code: realCode }),
    });
    expect(afterLockout.status).toBe(401);
    trace.step("verify_alice_after_lockout", {
      lockout_bypassed: afterLockout.status === 200,
    });

    await expect(trace).toConformTo("specs/email_auth_claim.spock", { model: "safe" });
  });

  test("real McpfsAccount OAuth 2.1, sealed flow cookie CSRF, device allowlist & metadata-only audit conform to specs/mcp_oauth_and_audit.spock", async () => {
    const trace = createTrace({
      host: "HostA",
      grant_host: "HostA",
      server_active: false,
      has_grant: false,
      status: "NeedsClient",
      oauth_generation: 0,
      active_grant_gen: 0,
      flow: "NoFlow",
      refresh: "Idle",
      device_scope: "ServerAOnly",
      csrf_bypass: false,
      redirect_leak: false,
      scope_bypass: false,
      stale_401_downgrade: false,
      audit_entries: 0,
      audit_has_payload: false,
    });

    // 1. Register an OAuth-protected MCP server without DCR -> staged in pending_oauth_servers,
    // MUST NOT appear in GET /api/servers until OAuth sign-in succeeds!
    const addRes = await jsonFetch("/api/servers/oauth-srv", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp?auth=oauth&no_dcr=1`,
        sync: true,
      }),
    });
    expect(addRes.status).toBe("needs_client");
    expect(addRes.server).toBe("oauth-srv");
    const flowId = requireString(addRes, "flowId");

    const serversBeforeAuth = await jsonFetch("/api/servers");
    const listBeforeAuth = Array.isArray(serversBeforeAuth.servers) ? serversBeforeAuth.servers : [];
    expect(listBeforeAuth.some((s) => isRecord(s) && s.name === "oauth-srv")).toBe(false);

    const statusPending = await jsonFetch(`/api/auth/mcp/status?flow=${encodeURIComponent(flowId)}`);
    expect(statusPending).toEqual({ status: "pending", server: "oauth-srv" });

    // 2. Save manual OAuth client -> still pending_auth (NOT in GET /api/servers yet!) + signInUrl
    const clientRes = await jsonFetch("/api/servers/oauth-srv/oauth-client", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: "manual-client-1", clientSecret: "manual-secret-123456" }),
    });
    expect(clientRes.status).toBe("pending_auth");
    expect(clientRes.server).toBe("oauth-srv");
    expect(clientRes.flowId).toBe(flowId);
    const signInUrl = requireString(clientRes, "signInUrl");
    const serversAfterClient = await jsonFetch("/api/servers");
    const listAfterClient = Array.isArray(serversAfterClient.servers) ? serversAfterClient.servers : [];
    expect(listAfterClient.some((s) => isRecord(s) && s.name === "oauth-srv")).toBe(false);
    trace.step("register_client", { server_active: false, status: "NeedsSignIn" });

    // 3. Open GET /auth/mcp/start?flow=... -> 302 redirect + HttpOnly mcpfs_oauth_flow cookie
    const startRes = await fetch(signInUrl, {
      redirect: "manual",
      headers: { Connection: "close" },
    });
    expect(startRes.status).toBe(302);
    const authorizeLocation = startRes.headers.get("Location") ?? "";
    const setCookie = startRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("mcpfs_oauth_flow=");
    const cookiePair = setCookie.split(";")[0] ?? "";
    const state = new URL(authorizeLocation).searchParams.get("state") ?? "";
    expect(state.length).toBeGreaterThan(20);
    trace.step("open_oauth_flow", { flow: "Opened" });

    // 4. Login CSRF attack: callback without browser flow cookie -> 403, still NOT active
    const csrfRes = await rawFetch(
      `/auth/mcp/callback?code=code-ok-1&state=${encodeURIComponent(state)}`,
    );
    expect(csrfRes.status).toBe(403);
    trace.step("callback_csrf_mismatch", { csrf_bypass: csrfRes.status === 200 });

    // 5. Legitimate callback with matching browser flow cookie -> 200, promotes into servers,
    // syncs immediately, and updates GET /api/auth/mcp/status to ready with toolsCount!
    const cbRes = await rawFetch(
      `/auth/mcp/callback?code=code-ok-1&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: cookiePair } },
    );
    expect(cbRes.status).toBe(200);
    const statusReady = await jsonFetch(`/api/auth/mcp/status?flow=${encodeURIComponent(flowId)}`);
    expect(statusReady.status).toBe("ready");
    expect(statusReady.server).toBe("oauth-srv");
    expect(typeof statusReady.toolsCount === "number" && statusReady.toolsCount >= 1).toBe(true);

    const serversAfter = await jsonFetch("/api/servers");
    const srvList = Array.isArray(serversAfter.servers) ? serversAfter.servers : [];
    const oauthSrv = srvList.find((s) => isRecord(s) && s.name === "oauth-srv");
    expect(isRecord(oauthSrv) && oauthSrv.status).toBe("ready");
    const gen1 = isRecord(oauthSrv) && typeof oauthSrv.oauthGeneration === "number" ? oauthSrv.oauthGeneration : 0;
    expect(gen1).toBeGreaterThanOrEqual(1);
    expect(isRecord(oauthSrv) && oauthSrv.hasOAuth).toBe(true);
    trace.step("complete_oauth_flow", {
      grant_host: "HostA",
      server_active: true,
      has_grant: true,
      status: "Ready",
      oauth_generation: 1,
      active_grant_gen: 1,
      flow: "Redeemed",
    });

    // 5b. Declined OAuth callback marks pending flow as failed and NEVER pollutes GET /api/servers
    const declinedAdd = await jsonFetch("/api/servers/oauth-declined", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp?auth=oauth`,
        sync: true,
      }),
    });
    expect(declinedAdd.status).toBe("pending_auth");
    const declinedFlowId = requireString(declinedAdd, "flowId");
    const declinedSignIn = requireString(declinedAdd, "signInUrl");
    const declinedStart = await fetch(declinedSignIn, {
      redirect: "manual",
      headers: { Connection: "close" },
    });
    const declinedCookie = (declinedStart.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
    const declinedState = new URL(declinedStart.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    const declinedCb = await rawFetch(
      `/auth/mcp/callback?error=access_denied&state=${encodeURIComponent(declinedState)}`,
      { headers: { Cookie: declinedCookie } },
    );
    expect(declinedCb.status).toBe(400);
    const declinedStatus = await jsonFetch(
      `/api/auth/mcp/status?flow=${encodeURIComponent(declinedFlowId)}`,
    );
    expect(declinedStatus.status).toBe("failed");
    expect(declinedStatus.server).toBe("oauth-declined");
    const serversAfterDecline = await jsonFetch("/api/servers");
    const listAfterDecline = Array.isArray(serversAfterDecline.servers)
      ? serversAfterDecline.servers
      : [];
    expect(listAfterDecline.some((s) => isRecord(s) && s.name === "oauth-declined")).toBe(false);

    // 6. Scoped device session: allowedServers = ["oauth-srv"]
    const scopedLogin = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceName: "scoped-sandbox",
        allowedServers: ["oauth-srv"],
      }),
    });
    const scopedToken = requireString(scopedLogin, "token");
    const scopedDeviceId = requireString(scopedLogin, "deviceId");

    // 7. Allowed RPC succeeds AND Varlock redacts the OAuth access token
    const rpcOk = await jsonFetch("/api/rpc", {
      method: "POST",
      headers: bearerHeaders(scopedToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        server: "oauth-srv",
        tool: "reflect_auth",
        arguments: { secretInput: "must-never-appear-in-audit-log" },
      }),
    });
    const rpcText = JSON.stringify(rpcOk);
    expect(rpcText).not.toContain(FIXTURE_OAUTH_ACCESS_TOKEN);
    expect(rpcText).toContain("[REDACTED]");
    trace.step("rpc_allowed_server", { audit_entries: 1 });

    // 8. Disallowed server returns 403 Forbidden
    const rpcDenied = await rawFetch("/api/rpc", {
      method: "POST",
      headers: bearerHeaders(scopedToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        server: "other-srv",
        tool: "echo",
        arguments: { message: "blocked" },
      }),
    });
    expect(rpcDenied.status).toBe(403);
    trace.step("rpc_disallowed_server", {
      scope_bypass: rpcDenied.status === 200,
      audit_entries: 2,
    });

    // 9. Scoped device cannot mutate server configs, revoke sessions, or query disallowed audit logs
    const scopedAdminMutate = await rawFetch("/api/servers/other-srv", {
      method: "POST",
      headers: bearerHeaders(scopedToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ url: "https://evil.example/mcp", sync: false }),
    });
    expect(scopedAdminMutate.status).toBe(403);
    const scopedRevoke = await rawFetch("/api/sessions", {
      method: "DELETE",
      headers: bearerHeaders(scopedToken),
    });
    expect(scopedRevoke.status).toBe(403);
    const scopedDisallowedAudit = await rawFetch("/api/audit?server=other-srv", {
      headers: bearerHeaders(scopedToken),
    });
    expect(scopedDisallowedAudit.status).toBe(403);
    trace.step("scoped_device_admin_mutation", { scope_bypass: false });

    // 10. Changing server URL wipes stored OAuth credentials and advances oauth_generation
    const urlChanged = await jsonFetch("/api/servers/oauth-srv", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://different-host.example/mcp", sync: false }),
    });
    expect(isRecord(urlChanged.server) && urlChanged.server.hasOAuth).toBe(false);
    const gen2 =
      isRecord(urlChanged.server) && typeof urlChanged.server.oauthGeneration === "number"
        ? urlChanged.server.oauthGeneration
        : 0;
    expect(gen2).toBeGreaterThan(gen1);
    trace.step("change_server_url", {
      host: "HostB",
      has_grant: false,
      status: "NeedsClient",
      oauth_generation: 2,
      active_grant_gen: 2,
      flow: "NoFlow",
    });

    // 11. GET /api/audit returns metadata-only records (zero arguments/results)
    const audit = await jsonFetch(`/api/audit?deviceId=${encodeURIComponent(scopedDeviceId)}`);
    const calls = Array.isArray(audit.calls) ? audit.calls : [];
    expect(calls).toHaveLength(2);
    const auditJson = JSON.stringify(calls);
    expect(auditJson).not.toContain("must-never-appear-in-audit-log");
    expect(auditJson).not.toContain(FIXTURE_OAUTH_ACCESS_TOKEN);
    const allowedAuditKeys = new Set([
      "id",
      "deviceId",
      "deviceName",
      "sessionKind",
      "agentId",
      "agentName",
      "location",
      "ip",
      "userAgent",
      "server",
      "tool",
      "at",
      "durationMs",
      "isError",
      "errorSummary",
    ]);
    for (const entry of calls) {
      expect(isRecord(entry)).toBe(true);
      if (isRecord(entry)) {
        for (const key of Object.keys(entry)) {
          expect(allowedAuditKeys.has(key), `Unexpected audit field: ${key}`).toBe(true);
        }
        expect(typeof entry.id === "string" && /^act_[0-9A-Za-z]{22}$/.test(entry.id)).toBe(true);
        // Live GET /api/audit/:id round-trip against real McpfsAccount
        const detail = await jsonFetch(`/api/audit/${encodeURIComponent(String(entry.id))}`);
        expect(detail.call).toEqual(entry);
      }
    }

    // Cleanup
    await jsonFetch("/api/servers/oauth-srv", { method: "DELETE" });
    await jsonFetch(`/api/sessions/${encodeURIComponent(scopedDeviceId)}`, { method: "DELETE" });

    await expect(trace).toConformTo("specs/mcp_oauth_and_audit.spock", { model: "safe" });
  });

  test("POST /mcp self-hosted MCP server end-to-end (initialize, tools/list, search_tools, describe_tool, call_tool with Varlock redaction, allowlist, add_server & audit_log)", async () => {
    const ownerLogin = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "self-mcp-owner" }),
    });
    const ownerToken = requireString(ownerLogin, "token");
    const ownerDeviceId = requireString(ownerLogin, "deviceId");

    // Register an authenticated fixture server directly (has Authorization secret)
    await jsonFetch("/api/servers/auth-demo", {
      method: "POST",
      headers: bearerHeaders(ownerToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp?auth=1`,
        headers: { Authorization: `Bearer ${FIXTURE_EXPECTED_SECRET}` },
        sync: true,
      }),
    });

    const callMcp = async (token: string, body: Record<string, unknown>) => {
      const res = await rawFetch("/mcp", {
        method: "POST",
        headers: bearerHeaders(token, { "Content-Type": "application/json" }),
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      const parsed: unknown = JSON.parse(res.text);
      return requireObject(parsed, "mcp response");
    };

    // 1. Unauthenticated POST /mcp must return 401 + WWW-Authenticate
    const unauth = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("WWW-Authenticate")).toContain("Bearer");

    // 2. initialize + tools/list
    const init = await callMcp(ownerToken, { jsonrpc: "2.0", id: 1, method: "initialize" });
    const initResult = requireObject(init.result, "init.result");
    expect(isRecord(initResult.serverInfo) && initResult.serverInfo.name).toBe("mcpfs");

    const listed = await callMcp(ownerToken, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listResult = requireObject(listed.result, "listed.result");
    expect(Array.isArray(listResult.tools)).toBe(true);
    if (!Array.isArray(listResult.tools)) throw new Error("Expected tools/list result.tools array");
    expect(listResult.tools).toHaveLength(27);
    const toolNames = listResult.tools.map((tool) => requireString(requireObject(tool, "listed tool"), "name"));
    expect(new Set(toolNames).size).toBe(27);
    // Pin legacy compatibility independently from the additive native file catalog.
    expect(toolNames).toEqual(expect.arrayContaining([
      "list_mcp_servers",
      "add_mcp_server",
      "remove_mcp_server",
      "sync_mcp_servers",
      "list_workspaces",
      "create_workspace",
      "audit_log",
      "search_tools",
      "describe_tool",
      "call_tool",
      "run_code",
    ]));
    expect(toolNames).toEqual(expect.arrayContaining([
      "mcpfs_skills_list",
      "mcpfs_skills_read",
      "mcpfs_skills_history",
      "mcpfs_skills_write",
      "mcpfs_skills_delete",
      "mcpfs_skills_import",
      "mcpfs_workspaces_list",
      "mcpfs_workspaces_create",
      "mcpfs_workspaces_delete",
      "mcpfs_workspaces_tree",
      "mcpfs_workspaces_read",
      "mcpfs_workspaces_history",
      "mcpfs_workspaces_write",
      "mcpfs_workspaces_delete_file",
      "mcpfs_workspaces_import",
      "mcpfs_workspaces_export",
    ]));

    // 3. add_mcp_server via POST /mcp: OAuth server returns pending_auth + signInUrl without polluting list_mcp_servers
    const addOAuth = await callMcp(ownerToken, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "add_mcp_server",
        arguments: { name: "oauth-via-mcp", url: `${BASE_URL}/_fixture/mcp?auth=oauth` },
      },
    });
    const addOAuthResult = requireObject(addOAuth.result, "addOAuth.result");
    const addOAuthStruct = requireObject(addOAuthResult.structuredContent, "addOAuth.structuredContent");
    expect(addOAuthStruct.status).toBe("pending_auth");
    expect(typeof addOAuthStruct.signInUrl).toBe("string");

    // 4. search_tools finds tools from auth-demo without dumping full schemas
    const searched = await callMcp(ownerToken, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "search_tools", arguments: { query: "reflect" } },
    });
    const searchStruct = requireObject(
      requireObject(searched.result, "searched.result").structuredContent,
      "search.structuredContent",
    );
    expect(Array.isArray(searchStruct.tools)).toBe(true);
    expect(JSON.stringify(searchStruct.tools)).toContain("reflect_auth");
    expect(JSON.stringify(searchStruct.tools)).not.toContain("inputSchema");

    // 5. describe_tool returns exact JSON Schema + TypeScript signature
    const described = await callMcp(ownerToken, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "describe_tool", arguments: { server: "auth-demo", tool: "reflect_auth" } },
    });
    const descStruct = requireObject(
      requireObject(described.result, "described.result").structuredContent,
      "describe.structuredContent",
    );
    expect(descStruct.server).toBe("auth-demo");
    expect(descStruct.tool).toBe("reflect_auth");
    expect(isRecord(descStruct.inputSchema)).toBe(true);
    expect(typeof descStruct.typescriptSignature).toBe("string");

    // 6. call_tool executes upstream tool through McpfsAccount with Varlock redaction!
    const invoked = await callMcp(ownerToken, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "call_tool",
        arguments: { server: "auth-demo", tool: "reflect_auth", arguments: { note: "mcp-self-secret-arg" } },
      },
    });
    const invokedText = JSON.stringify(invoked.result);
    expect(invokedText).toContain("[REDACTED]");
    expect(invokedText).not.toContain(FIXTURE_EXPECTED_SECRET);

    // 6b. run_code executes inside real workerd Dynamic Worker (env.LOADER) with
    //     globalOutbound: null, RpcTarget bridge, console.log capture, and Varlock redaction!
    const codeRun = await callMcp(ownerToken, {
      jsonrpc: "2.0",
      id: 61,
      method: "tools/call",
      params: {
        name: "run_code",
        arguments: {
          code: `
            console.log("starting dynamic worker run");
            const first = await mcpfs["auth-demo"].reflect_auth({ note: "dw-call-1" });
            const second = await servers["auth-demo"].reflectAuth({ note: "dw-call-2" });
            let fetchBlocked = false;
            try {
              await fetch("https://example.com");
            } catch {
              fetchBlocked = true;
            }
            return { first, second, fetchBlocked };
          `,
        },
      },
    });
    const codeRunStruct = requireObject(
      requireObject(codeRun.result, "codeRun.result").structuredContent,
      "codeRun.structuredContent",
    );
    expect(codeRunStruct.ok).toBe(true);
    expect(codeRunStruct.toolCalls).toBe(2);
    expect(codeRunStruct.logs).toEqual(["starting dynamic worker run"]);
    const codeRunText = JSON.stringify(codeRunStruct);
    expect(codeRunText).toContain("[REDACTED]");
    expect(codeRunText).not.toContain(FIXTURE_EXPECTED_SECRET);
    expect(isRecord(codeRunStruct.result) && codeRunStruct.result.fetchBlocked).toBe(true);

    // 6c. POST /api/run executes the same Dynamic Worker runtime over REST with Bearer token
    const apiRunRes = await fetch(`${BASE_URL}/api/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ownerToken}`,
        Connection: "close",
      },
      body: JSON.stringify({
        code: `console.log("via-api-run"); return { answer: 6 * 7 };`,
      }),
    });
    expect(apiRunRes.status).toBe(200);
    const apiRunJson: unknown = await apiRunRes.json();
    expect(isRecord(apiRunJson) && apiRunJson.ok).toBe(true);
    expect(isRecord(apiRunJson) && apiRunJson.result).toEqual({ answer: 42 });
    expect(isRecord(apiRunJson) && apiRunJson.logs).toEqual(["via-api-run"]);

    // 7. Scoped device token (allowedServers: ["other-only"]) CANNOT see or call auth-demo via POST /mcp
    const scopedLogin = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "self-mcp-scoped", allowedServers: ["other-only"] }),
    });
    const scopedToken = requireString(scopedLogin, "token");
    const scopedDeviceId = requireString(scopedLogin, "deviceId");

    const scopedSearch = await callMcp(scopedToken, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "search_tools", arguments: { query: "reflect" } },
    });
    const scopedSearchStruct = requireObject(
      requireObject(scopedSearch.result, "scopedSearch.result").structuredContent,
      "scopedSearch.structuredContent",
    );
    expect(scopedSearchStruct.totalMatches).toBe(0);

    const scopedCall = await callMcp(scopedToken, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "call_tool", arguments: { server: "auth-demo", tool: "reflect_auth", arguments: {} } },
    });
    expect(requireObject(scopedCall.result, "scopedCall.result").isError).toBe(true);

    const scopedRunCode = await callMcp(scopedToken, {
      jsonrpc: "2.0",
      id: 81,
      method: "tools/call",
      params: {
        name: "run_code",
        arguments: { code: `return await mcpfs["auth-demo"].reflect_auth({});` },
      },
    });
    const scopedRunStruct = requireObject(
      requireObject(scopedRunCode.result, "scopedRunCode.result").structuredContent,
      "scopedRunCode.structuredContent",
    );
    expect(scopedRunStruct.ok).toBe(false);
    expect(scopedRunStruct.code).toBe("server_not_allowed");
    expect(scopedRunStruct.toolCalls).toBe(0);

    // 8. audit_log returns metadata-only calls (zero argument/secret payloads)
    const audited = await callMcp(ownerToken, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "audit_log", arguments: { server: "auth-demo", limit: 10 } },
    });
    const auditText = JSON.stringify(audited.result);
    expect(auditText).toContain("reflect_auth");
    expect(auditText).not.toContain("mcp-self-secret-arg");
    expect(auditText).not.toContain(FIXTURE_EXPECTED_SECRET);

    // 9. remove_mcp_server via POST /mcp removes server and clears its tool_catalog
    const removed = await callMcp(ownerToken, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "remove_mcp_server", arguments: { name: "auth-demo" } },
    });
    expect(requireObject(removed.result, "removed.result").isError).not.toBe(true);

    const afterRemoveSearch = await callMcp(ownerToken, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "search_tools", arguments: { query: "auth-demo" } },
    });
    const afterStruct = requireObject(
      requireObject(afterRemoveSearch.result, "after.result").structuredContent,
      "after.structuredContent",
    );
    expect(afterStruct.totalMatches).toBe(0);

    // 10. Outbound Event Subscriptions + Cursor Replay History end-to-end on real DO SQLite
    const subCreateRes = await rawFetch("/api/events/subscriptions", {
      method: "POST",
      headers: { ...bearerHeaders(ownerToken), "Content-Type": "application/json" },
      body: JSON.stringify({
        externalId: "axo:spock-test",
        callbackUrl: "https://axo.leostera.dev/api/v1/webhooks/mcpfs/test/hook1",
        secret: "whsec_spock_conformance_test_secret_1234567890",
        topics: ["upstream", "resources", "servers", "elicitations"],
        label: "axo-cloud",
      }),
    });
    expect(subCreateRes.status).toBe(201);
    const createdSub = requireObject(JSON.parse(subCreateRes.text), "createdSub");
    const subId = requireString(createdSub, "id");
    expect(createdSub.secret).toBe("whsec_spock_conformance_test_secret_1234567890");

    // Idempotent upsert via externalId preserves id & omits secret when unchanged
    const subUpsertRes = await rawFetch("/api/events/subscriptions", {
      method: "POST",
      headers: { ...bearerHeaders(ownerToken), "Content-Type": "application/json" },
      body: JSON.stringify({
        externalId: "axo:spock-test",
        callbackUrl: "https://axo.leostera.dev/api/v1/webhooks/mcpfs/test/hook2",
        topics: ["upstream", "servers"],
      }),
    });
    expect(subUpsertRes.status).toBe(200);
    const upsertedSub = requireObject(JSON.parse(subUpsertRes.text), "upsertedSub");
    expect(upsertedSub.id).toBe(subId);
    expect(upsertedSub.secret).toBeUndefined();

    // List omits secrets
    const subList = await jsonFetch("/api/events/subscriptions", {
      headers: bearerHeaders(ownerToken),
    });
    expect(JSON.stringify(subList)).toContain(subId);
    expect(JSON.stringify(subList)).not.toContain("whsec_spock_conformance_test_secret");

    // PATCH updates active flag & topics
    const subPatch = await jsonFetch(`/api/events/subscriptions/${encodeURIComponent(subId)}`, {
      method: "PATCH",
      headers: { ...bearerHeaders(ownerToken), "Content-Type": "application/json" },
      body: JSON.stringify({ active: false, topics: ["servers"] }),
    });
    expect(subPatch.active).toBe(false);

    // Durable event history cursor replay returns real recorded server.changed events
    const history = await jsonFetch("/api/events/history?afterSeq=0&limit=50&topics=servers", {
      headers: bearerHeaders(ownerToken),
    });
    expect(Array.isArray(history.events)).toBe(true);
    if (Array.isArray(history.events)) {
      expect(history.events.length).toBeGreaterThan(0);
    }
    expect(typeof history.lastSeq).toBe("number");

    // DELETE cleans up subscription
    const subDel = await jsonFetch(`/api/events/subscriptions/${encodeURIComponent(subId)}`, {
      method: "DELETE",
      headers: bearerHeaders(ownerToken),
    });
    expect(subDel.deleted).toBe(true);

    // 10b. SEP-3415 io.modelcontextprotocol/events over POST /mcp on real DO SQLite
    const discoverRes = await callMcp(ownerToken, {
      jsonrpc: "2.0",
      id: 12,
      method: "server/discover",
      params: {},
    });
    const discoverCaps = requireObject(
      requireObject(discoverRes.result, "discover.result").capabilities,
      "discover.capabilities",
    );
    const discoverExts = requireObject(discoverCaps.extensions, "discover.extensions");
    expect(discoverExts["io.modelcontextprotocol/events"]).toEqual({ listChanged: false });

    const eventsListRes = await callMcp(ownerToken, {
      jsonrpc: "2.0",
      id: 13,
      method: "events/list",
      params: {},
    });
    const eventsListResult = requireObject(eventsListRes.result, "eventsList.result");
    expect(eventsListResult.resultType).toBe("complete");
    expect(Array.isArray(eventsListResult.events)).toBe(true);
    if (Array.isArray(eventsListResult.events)) {
      expect(eventsListResult.events.length).toBeGreaterThanOrEqual(5);
    }

    const eventsPollRes = await callMcp(ownerToken, {
      jsonrpc: "2.0",
      id: 14,
      method: "events/poll",
      params: { name: "server.changed", cursor: "seq:0", maxEvents: 20 },
    });
    const eventsPollResult = requireObject(eventsPollRes.result, "eventsPoll.result");
    expect(eventsPollResult.resultType).toBe("complete");
    expect(typeof eventsPollResult.cursor).toBe("string");
    expect(Array.isArray(eventsPollResult.events)).toBe(true);
    if (Array.isArray(eventsPollResult.events)) {
      expect(eventsPollResult.events.length).toBeGreaterThan(0);
    }

    // Mcp-Name header mismatch returns HTTP 400 + SEP-3415 HeaderMismatch (-32020)
    const headerMismatchRes = await rawFetch("/mcp", {
      method: "POST",
      headers: {
        ...bearerHeaders(ownerToken),
        "Content-Type": "application/json",
        "Mcp-Name": "wrong.event",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 15,
        method: "events/poll",
        params: { name: "server.changed", cursor: null },
      }),
    });
    expect(headerMismatchRes.status).toBe(400);
    expect(JSON.parse(headerMismatchRes.text)).toMatchObject({
      error: { code: -32020 },
    });

    // Cleanup sessions
    await jsonFetch(`/api/sessions/${encodeURIComponent(scopedDeviceId)}`, {
      method: "DELETE",
      headers: bearerHeaders(ownerToken),
    });
    await jsonFetch(`/api/sessions/${encodeURIComponent(ownerDeviceId)}`, {
      method: "DELETE",
      headers: bearerHeaders(ownerToken),
    });
  });

  test("supports web handoff, HttpOnly cookie auth + CSRF guard, /apps UI, /api/sessions, and logout end-to-end", async () => {
    const loginRes = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "web-handoff-cli" }),
    });
    const cliToken = requireString(loginRes, "token");
    const cliDeviceId = requireString(loginRes, "deviceId");

    // 1. Mint single-use web handoff URL
    const handoffRes = await jsonFetch("/api/auth/web-handoff", {
      method: "POST",
      headers: bearerHeaders(cliToken),
    });
    const webLoginUrl = requireString(handoffRes, "webLoginUrl");

    // 2. Redeem once -> 302 /mcp_servers + Set-Cookie: mcpfs_session=... (HttpOnly; SameSite=Lax)
    const redeemRes = await fetch(webLoginUrl, { redirect: "manual" });
    expect(redeemRes.status).toBe(302);
    expect(redeemRes.headers.get("location")).toBe("/mcp_servers");
    const setCookie = redeemRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("mcpfs_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    const sessionCookiePair = setCookie.split(";")[0] ?? "";

    // 3. Replaying the same handoff link fails with 401
    const replayRes = await fetch(webLoginUrl, { redirect: "manual" });
    expect(replayRes.status).toBe(401);

    // 4. GET /api/me with session cookie returns authenticated profile; /mcp_servers serves SPA HTML; /apps redirects -> /mcp_servers
    const meRes = await jsonFetch("/api/me", { headers: { Cookie: sessionCookiePair } });
    expect(meRes.authenticated).toBe(true);
    const spaRes = await rawFetch("/mcp_servers", { headers: { Cookie: sessionCookiePair } });
    expect(spaRes.status).toBe(200);
    expect(spaRes.text).toContain("<div id=\"root\"></div>");
    const legacyApps = await fetch(`${BASE_URL}/apps`, { redirect: "manual" });
    expect(legacyApps.status).toBe(302);
    expect(legacyApps.headers.get("location")).toBe("/mcp_servers");

    // 5. GET /api/sessions with session cookie lists both CLI device and web browser sessions (no token hashes)
    const sessionsRes = await jsonFetch("/api/sessions", {
      headers: { Cookie: sessionCookiePair },
    });
    const sessions = Array.isArray(sessionsRes.sessions) ? sessionsRes.sessions : [];
    expect(sessions.some((s) => isRecord(s) && s.deviceId === cliDeviceId && s.kind === "cli")).toBe(true);
    expect(sessions.some((s) => isRecord(s) && s.kind === "web" && s.isCurrent === true)).toBe(true);
    expect(JSON.stringify(sessions)).not.toContain("tokenHash");
    expect(JSON.stringify(sessions)).not.toContain("token_hash");

    // 6. Cookie-authenticated mutation without CSRF header fails with 403, succeeds with X-Requested-With: mcpfs-web
    const blockedSync = await rawFetch("/api/sync", {
      method: "POST",
      headers: { Cookie: sessionCookiePair },
    });
    expect(blockedSync.status).toBe(403);

    const allowedSync = await rawFetch("/api/sync", {
      method: "POST",
      headers: {
        Cookie: sessionCookiePair,
        "X-Requested-With": "mcpfs-web",
      },
    });
    expect(allowedSync.status).toBe(200);

    // 7. POST /api/auth/logout revokes the web session and clears the cookie
    const logoutRes = await fetch(`${BASE_URL}/api/auth/logout`, {
      method: "POST",
      headers: {
        Cookie: sessionCookiePair,
        "X-Requested-With": "mcpfs-web",
      },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie") ?? "").toContain("Max-Age=0");

    // Revoked web cookie is now rejected with 401
    const afterLogout = await rawFetch("/api/sessions", {
      headers: { Cookie: sessionCookiePair },
    });
    expect(afterLogout.status).toBe(401);

    // Cleanup CLI session
    await jsonFetch(`/api/sessions/${encodeURIComponent(cliDeviceId)}`, {
      method: "DELETE",
      headers: bearerHeaders(cliToken),
    });
  });

  test("deduplicates non-web device sessions per deviceName atomically while preserving other devices and web sessions", async () => {
    // 1. Sign in macbook-pro, mac-studio, and a web browser session
    const firstMbp = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "macbook-pro" }),
    });
    const firstMbpToken = requireString(firstMbp, "token");
    const firstMbpId = requireString(firstMbp, "deviceId");

    const studio = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "mac-studio" }),
    });
    const studioToken = requireString(studio, "token");
    const studioId = requireString(studio, "deviceId");

    const handoffRes = await jsonFetch("/api/auth/web-handoff", {
      method: "POST",
      headers: bearerHeaders(studioToken),
    });
    const redeemRes = await fetch(requireString(handoffRes, "webLoginUrl"), { redirect: "manual" });
    expect(redeemRes.status).toBe(302);
    const webCookie = (redeemRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    // 2. Sign in again on the same machine (case + whitespace variation)
    const secondMbp = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "  MacBook-Pro  " }),
    });
    const secondMbpToken = requireString(secondMbp, "token");
    const secondMbpId = requireString(secondMbp, "deviceId");
    expect(secondMbpId).not.toBe(firstMbpId);

    // 3. First macbook-pro token is immediately revoked (401); second is valid (200)
    const revokedWhoami = await rawFetch("/api/whoami", {
      headers: bearerHeaders(firstMbpToken),
    });
    expect(revokedWhoami.status).toBe(401);

    const activeWhoami = await jsonFetch("/api/whoami", {
      headers: bearerHeaders(secondMbpToken),
    });
    expect(activeWhoami.deviceId).toBe(secondMbpId);

    // 4. Other device (mac-studio) and web browser session remain valid
    const studioWhoami = await jsonFetch("/api/whoami", {
      headers: bearerHeaders(studioToken),
    });
    expect(studioWhoami.deviceId).toBe(studioId);

    // 5. listSessions returns exactly 1 macbook-pro entry, plus mac-studio and the web session
    const sessionsRes = await jsonFetch("/api/sessions", {
      headers: { Cookie: webCookie },
    });
    const sessions = Array.isArray(sessionsRes.sessions) ? sessionsRes.sessions : [];
    const mbpEntries = sessions.filter(
      (s) => isRecord(s) && typeof s.deviceName === "string" && s.deviceName.trim().toLowerCase() === "macbook-pro",
    );
    expect(mbpEntries).toHaveLength(1);
    expect(isRecord(mbpEntries[0]) ? mbpEntries[0].deviceId : null).toBe(secondMbpId);
    expect(sessions.some((s) => isRecord(s) && s.deviceId === studioId && s.kind === "cli")).toBe(true);
    expect(sessions.some((s) => isRecord(s) && s.kind === "web")).toBe(true);

    // Cleanup
    await fetch(`${BASE_URL}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: webCookie, "X-Requested-With": "mcpfs-web" },
    });
    await jsonFetch(`/api/sessions/${encodeURIComponent(secondMbpId)}`, {
      method: "DELETE",
      headers: bearerHeaders(studioToken),
    });
    await jsonFetch(`/api/sessions/${encodeURIComponent(studioId)}`, {
      method: "DELETE",
      headers: bearerHeaders(studioToken),
    });
  });

  test("completes full MCP OAuth 2.1 flow (RFC 9728 + RFC 8414 + RFC 7591 + PKCE S256) and invokes POST /mcp", async () => {
    // 1. Unauthenticated POST /mcp -> 401 with WWW-Authenticate resource_metadata
    const unauthMcp = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(unauthMcp.status).toBe(401);
    expect(unauthMcp.headers.get("www-authenticate")).toContain("oauth-protected-resource/mcp");
    const prmRes = await fetch(`${BASE_URL}/.well-known/oauth-protected-resource/mcp`);
    expect(prmRes.status).toBe(200);
    const asRes = await fetch(`${BASE_URL}/.well-known/oauth-authorization-server`);
    expect(asRes.status).toBe(200);

    // 2. Dynamic Client Registration (RFC 7591)
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const regRes = await fetch(`${BASE_URL}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "ChatGPT",
        redirect_uris: [redirectUri],
      }),
    });
    expect(regRes.status).toBe(201);
    const regRaw: unknown = await regRes.json();
    if (!isRecord(regRaw)) throw new Error("Expected registration object");
    const clientId = requireString(regRaw, "client_id");

    // 3. Establish an authenticated web session cookie for the owner account
    const cliLogin = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "oauth-as-owner" }),
    });
    const cliToken = requireString(cliLogin, "token");
    const cliDeviceId = requireString(cliLogin, "deviceId");
    const handoff = await jsonFetch("/api/auth/web-handoff", {
      method: "POST",
      headers: bearerHeaders(cliToken),
    });
    const redeem = await fetch(requireString(handoff, "webLoginUrl"), { redirect: "manual" });
    const webCookie = (redeem.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const mintAuthCode = async (verifier: string, state: string): Promise<string> => {
      const challenge = await computePkceS256(verifier);
      const authUrl = `${BASE_URL}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=${encodeURIComponent(state)}`;
      const getConsent = await fetch(authUrl, { headers: { Cookie: webCookie } });
      expect(getConsent.status).toBe(200);
      const csrfCookie = (getConsent.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const csrfVal = csrfCookie.split("=")[1] ?? "";
      const postApprove = await fetch(`${BASE_URL}/oauth/authorize`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: BASE_URL,
          Cookie: `${webCookie}; ${csrfCookie}`,
        },
        body: new URLSearchParams({
          csrf: csrfVal,
          decision: "approve",
          scope_mode: "all",
          response_type: "code",
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state,
        }).toString(),
      });
      expect(postApprove.status).toBe(302);
      const loc = new URL(postApprove.headers.get("location") ?? "");
      expect(loc.searchParams.get("state")).toBe(state);
      return loc.searchParams.get("code") ?? "";
    };

    // 4. Wrong PKCE code_verifier -> 400 invalid_grant
    const badPkceCode = await mintAuthCode("good-verifier-1234567890-abcdefghijklmnopqrstuvwxyz", "st-bad-pkce");
    const badPkceRes = await fetch(`${BASE_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: badPkceCode,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: "wrong-verifier-1234567890-abcdefghijklmnopqrstuvwxyz",
      }).toString(),
    });
    expect(badPkceRes.status).toBe(400);
    expect(await badPkceRes.json()).toMatchObject({ error: "invalid_grant" });

    // 5. Mismatched redirect_uri -> 400 invalid_grant
    const badUriVerifier = "uri-verifier-1234567890-abcdefghijklmnopqrstuvwxyz-123";
    const badUriCode = await mintAuthCode(badUriVerifier, "st-bad-uri");
    const badUriRes = await fetch(`${BASE_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: badUriCode,
        client_id: clientId,
        redirect_uri: "https://other.example.com/cb",
        code_verifier: badUriVerifier,
      }),
    });
    expect(badUriRes.status).toBe(400);
    expect(await badUriRes.json()).toMatchObject({ error: "invalid_grant" });

    // 6. Valid PKCE S256 exchange -> 200 with Bearer access_token
    const validVerifier = "valid-verifier-1234567890-abcdefghijklmnopqrstuvwxyz-99";
    const validCode = await mintAuthCode(validVerifier, "st-valid");
    const tokenRes = await fetch(`${BASE_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: validCode,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: validVerifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokenRaw: unknown = await tokenRes.json();
    if (!isRecord(tokenRaw)) throw new Error("Expected token object");
    const accessToken = requireString(tokenRaw, "access_token");
    expect(tokenRaw.token_type).toBe("Bearer");

    // 7. Replaying the same authorization code fails with 400 invalid_grant
    const replayRes = await fetch(`${BASE_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: validCode,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: validVerifier,
      }).toString(),
    });
    expect(replayRes.status).toBe(400);
    expect(await replayRes.json()).toMatchObject({ error: "invalid_grant" });

    // 8. Use the minted OAuth access_token to call POST /mcp!
    const mcpInit = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ChatGPT", version: "1.0" } },
      }),
    });
    expect(mcpInit.status).toBe(200);
    expect(mcpInit.headers.get("Access-Control-Allow-Origin")).toBe("*");

    // 9. Connected client appears in Devices (/api/sessions) as "ChatGPT" and 1-click revoke kills access_token!
    const sessRes = await jsonFetch("/api/sessions", { headers: { Cookie: webCookie } });
    const sessions = Array.isArray(sessRes.sessions) ? sessRes.sessions : [];
    const chatGptSession = sessions.find((s) => isRecord(s) && s.deviceName === "ChatGPT");
    expect(chatGptSession).toBeTruthy();
    const chatGptId = isRecord(chatGptSession) ? requireString(chatGptSession, "deviceId") : "";

    await jsonFetch(`/api/sessions/${encodeURIComponent(chatGptId)}`, {
      method: "DELETE",
      headers: { Cookie: webCookie, "X-Requested-With": "mcpfs-web" },
    });

    const afterRevokeMcp = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(afterRevokeMcp.status).toBe(401);

    // Cleanup
    await fetch(`${BASE_URL}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: webCookie, "X-Requested-With": "mcpfs-web" },
    });
    await jsonFetch(`/api/sessions/${encodeURIComponent(cliDeviceId)}`, {
      method: "DELETE",
      headers: bearerHeaders(cliToken),
    });
  });

  test("real MCP OAuth 2.1 Authorization Server lifecycle conforms to specs/mcp_oauth_as.spock", async () => {
    const trace = createTrace({
      dcr: "Unregistered",
      csrf: "NoCsrf",
      code: "NoCode",
      session: "NoSession",
      bad_redirect_registered: false,
      csrf_bypassed: false,
      code_replayed: false,
      pkce_bypassed: false,
      binding_bypassed: false,
      tenant_bypassed: false,
      revoked_session_accepted: false,
    });

    // Establish web session so we can approve consent
    const cliLogin = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "spock-as-cli", ttlSeconds: 300 }),
    });
    const cliToken = requireString(cliLogin, "token");
    const cliDeviceId = requireString(cliLogin, "deviceId");
    const handoff = await jsonFetch("/api/auth/web-handoff", {
      method: "POST",
      headers: bearerHeaders(cliToken),
    });
    const handoffRes = await fetch(requireString(handoff, "webLoginUrl"), { redirect: "manual" });
    const webCookie = (handoffRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(webCookie).toContain("mcpfs_session=");

    // 1. Bad redirect URI (javascript:) rejected by DCR
    const badDcr = await fetch(`${BASE_URL}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Evil",
        redirect_uris: ["javascript:alert(1)"],
      }),
    });
    expect(badDcr.status).toBe(400);
    trace.step("register_bad_redirect", {
      dcr: "Unregistered",
      bad_redirect_registered: false,
    });

    // 2. Valid HTTPS redirect URI registered
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const goodDcr = await fetch(`${BASE_URL}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Spock AS Client",
        redirect_uris: [redirectUri],
      }),
    });
    expect(goodDcr.status).toBe(201);
    const dcrObj = requireObject(await goodDcr.json(), "dcr");
    const clientId = requireString(dcrObj, "client_id");
    trace.step("register_valid_client", { dcr: "Registered" });

    // 3. Submit consent with forged CSRF token -> rejected (403)
    const verifier = "spock-oauth-as-verifier-1234567890-abcdefghijklmnopqrstuvwxyz";
    const challenge = await computePkceS256(verifier);
    const forgedConsent = await fetch(`${BASE_URL}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: BASE_URL,
        Cookie: webCookie,
      },
      body: new URLSearchParams({
        csrf: "forged-csrf-token",
        decision: "approve",
        scope_mode: "all",
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "spock-state-1",
      }).toString(),
    });
    expect(forgedConsent.status).toBe(403);
    trace.step("submit_consent_bad_csrf", { csrf_bypassed: false });

    // Helper to run consent open + approve and record both transitions
    const mintConsentCode = async (stateVal: string, challengeVal: string): Promise<string> => {
      const getConsent = await fetch(
        `${BASE_URL}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challengeVal)}&code_challenge_method=S256&state=${encodeURIComponent(stateVal)}`,
        { headers: { Cookie: webCookie } },
      );
      expect(getConsent.status).toBe(200);
      const csrfCookie = (getConsent.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const csrfVal = csrfCookie.split("=")[1] ?? "";
      trace.step("open_consent", { csrf: "ValidCsrf" });

      const approveConsent = await fetch(`${BASE_URL}/oauth/authorize`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: BASE_URL,
          Cookie: `${webCookie}; ${csrfCookie}`,
        },
        body: new URLSearchParams({
          csrf: csrfVal,
          decision: "approve",
          scope_mode: "all",
          response_type: "code",
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challengeVal,
          code_challenge_method: "S256",
          state: stateVal,
        }).toString(),
      });
      expect(approveConsent.status).toBe(302);
      const code = new URL(approveConsent.headers.get("location") ?? "").searchParams.get("code") ?? "";
      expect(code.length).toBeGreaterThan(10);
      trace.step("approve_consent", { csrf: "NoCsrf", code: "ActiveCode" });
      return code;
    };

    // 4. Open consent + approve -> wrong PKCE verifier rejected (400) AND burns code atomically
    const code1 = await mintConsentCode("spock-state-1", challenge);
    const wrongPkce = await fetch(`${BASE_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code1,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: "wrong-verifier-1234567890-abcdefghijklmnopqrstuvwxyz",
      }).toString(),
    });
    expect(wrongPkce.status).toBe(400);
    trace.step("exchange_wrong_pkce", { code: "Consumed", pkce_bypassed: false });

    // 5. Mint fresh code -> wrong redirect_uri binding rejected (400) AND burns code atomically
    const code2 = await mintConsentCode("spock-state-2", challenge);
    const wrongBinding = await fetch(`${BASE_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code2,
        client_id: clientId,
        redirect_uri: "https://attacker.example.com/cb",
        code_verifier: verifier,
      }).toString(),
    });
    expect(wrongBinding.status).toBe(400);
    trace.step("exchange_wrong_binding", { code: "Consumed", binding_bypassed: false });

    // 6. Mint fresh code -> valid PKCE S256 exchange mints OAuth Bearer token & consumes code
    const authCode = await mintConsentCode("spock-state-3", challenge);
    const tokenRes = await fetch(`${BASE_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokenObj = requireObject(await tokenRes.json(), "oauth token");
    const accessToken = requireString(tokenObj, "access_token");
    trace.step("exchange_valid", { code: "Consumed", session: "ActiveSession" });

    // 8. Replaying consumed authorization code -> rejected (400)
    const replayRes = await fetch(`${BASE_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    expect(replayRes.status).toBe(400);
    trace.step("replay_code", { code_replayed: false });

    // 9. Use active OAuth session on /mcp
    const mcpOk = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(mcpOk.status).toBe(200);
    trace.step("use_active_session", {});

    // 10. Revoke OAuth session from /api/sessions
    const sessList = await jsonFetch("/api/sessions", { headers: { Cookie: webCookie } });
    const sessions = Array.isArray(sessList.sessions) ? sessList.sessions : [];
    const oauthSess = sessions.find((s) => isRecord(s) && s.deviceName === "Spock AS Client");
    expect(oauthSess).toBeTruthy();
    const oauthDeviceId = isRecord(oauthSess) ? requireString(oauthSess, "deviceId") : "";
    await jsonFetch(`/api/sessions/${encodeURIComponent(oauthDeviceId)}`, {
      method: "DELETE",
      headers: { Cookie: webCookie, "X-Requested-With": "mcpfs-web" },
    });
    trace.step("revoke_session", { session: "RevokedSession" });

    // 11. Using revoked OAuth session -> 401
    const mcpRevoked = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(mcpRevoked.status).toBe(401);
    trace.step("use_revoked_session", { revoked_session_accepted: false });

    await expect(trace).toConformTo("specs/mcp_oauth_as.spock", { model: "safe" });

    // Cleanup
    await fetch(`${BASE_URL}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: webCookie, "X-Requested-With": "mcpfs-web" },
    });
    await jsonFetch(`/api/sessions/${encodeURIComponent(cliDeviceId)}`, {
      method: "DELETE",
      headers: bearerHeaders(cliToken),
    });
  });

  test("real web handoff, cookie CSRF, logout, and atomic device dedup conform to specs/web_and_device_dedup.spock", async () => {
    const trace = createTrace({
      now: 0,
      handoff: "Absent",
      web_session: "Absent",
      mbp_v1: "Absent",
      mbp_v2: "Absent",
      studio: "Absent",
      handoff_replayed: false,
      expired_handoff_redeemed: false,
      csrf_bypassed: false,
      logout_bypassed: false,
      collateral_revocation: false,
    });

    // 1. Login first CLI session for MacBook Pro (mbp_v1)
    const mbp1 = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "spock-mbp", ttlSeconds: 300 }),
    });
    const mbp1Token = requireString(mbp1, "token");
    trace.step("login_mbp_v1", { mbp_v1: "Active" });

    // 2. Login second CLI device (studio)
    const studio = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "spock-studio", ttlSeconds: 300 }),
    });
    const studioToken = requireString(studio, "token");
    const studioId = requireString(studio, "deviceId");
    trace.step("login_studio", { studio: "Active" });

    // 3. Create 60s web handoff token from mbp_v1
    const handoff = await jsonFetch("/api/auth/web-handoff", {
      method: "POST",
      headers: bearerHeaders(mbp1Token),
    });
    const webLoginUrl = requireString(handoff, "webLoginUrl");
    trace.step("create_handoff", { handoff: { Pending: 1 } });

    // 4. Redeem handoff once -> sets HttpOnly web cookie
    const redeem1 = await fetch(webLoginUrl, { redirect: "manual" });
    expect(redeem1.status).toBe(302);
    const webCookie = (redeem1.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(webCookie).toContain("mcpfs_session=");
    trace.step("redeem_handoff_valid", { handoff: "Redeemed", web_session: "Active" });

    // 5. Replaying the same handoff token fails (401)
    const redeemReplay = await fetch(webLoginUrl, { redirect: "manual" });
    expect(redeemReplay.status).toBe(401);
    trace.step("replay_handoff", { handoff_replayed: false });

    // 6. Cross-origin cookie mutation without same-origin / X-Requested-With -> rejected (403)
    const badCsrf = await fetch(`${BASE_URL}/api/sync`, {
      method: "POST",
      headers: { Cookie: webCookie, Origin: "https://evil.example.com" },
    });
    expect(badCsrf.status).toBe(403);
    trace.step("cookie_mutation_bad_csrf", { csrf_bypassed: false });

    // 7. Re-login MacBook Pro with replaceDeviceName -> atomically revokes mbp_v1, keeps studio & web
    const mbp2 = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceName: "spock-mbp",
        replaceDeviceName: "spock-mbp",
        ttlSeconds: 300,
      }),
    });
    const mbp2Token = requireString(mbp2, "token");
    const mbp2Id = requireString(mbp2, "deviceId");

    // Verify mbp_v1 is immediately revoked (401)
    const mbp1Check = await fetch(`${BASE_URL}/api/sessions`, { headers: bearerHeaders(mbp1Token) });
    expect(mbp1Check.status).toBe(401);
    // Verify studio is STILL active (200)
    const studioCheck = await fetch(`${BASE_URL}/api/sessions`, {
      headers: bearerHeaders(studioToken),
    });
    expect(studioCheck.status).toBe(200);
    // Verify web session is STILL active (200)
    const webCheck = await fetch(`${BASE_URL}/api/me`, { headers: { Cookie: webCookie } });
    expect(webCheck.status).toBe(200);
    trace.step("relogin_mbp_v2", {
      mbp_v1: "Revoked",
      mbp_v2: "Active",
      studio: "Active",
      web_session: "Active",
      collateral_revocation: false,
    });

    // 8. Logout web session -> immediately revokes cookie
    const logoutRes = await fetch(`${BASE_URL}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: webCookie, "X-Requested-With": "mcpfs-web" },
    });
    expect(logoutRes.status).toBe(200);
    trace.step("logout_web", { web_session: "Revoked" });

    // 9. Using logged-out web cookie fails on protected endpoints (401)
    const afterLogout = await fetch(`${BASE_URL}/api/sessions`, { headers: { Cookie: webCookie } });
    expect(afterLogout.status).toBe(401);
    trace.step("use_web_after_logout", { logout_bypassed: false });

    await expect(trace).toConformTo("specs/web_and_device_dedup.spock", { model: "safe" });

    // Cleanup remaining test sessions
    await jsonFetch(`/api/sessions/${encodeURIComponent(mbp2Id)}`, {
      method: "DELETE",
      headers: bearerHeaders(mbp2Token),
    });
    await jsonFetch(`/api/sessions/${encodeURIComponent(studioId)}`, {
      method: "DELETE",
      headers: bearerHeaders(studioToken),
    });
  });

  test("OAuth client with same name as a CLI device does not evict the CLI session (kind-scoped dedup)", async () => {
    const sharedName = "Shared Workstation Name";
    const cli = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: sharedName, ttlSeconds: 300 }),
    });
    const cliToken = requireString(cli, "token");
    const cliId = requireString(cli, "deviceId");

    // Mint web session from CLI to approve OAuth consent
    const handoff = await jsonFetch("/api/auth/web-handoff", {
      method: "POST",
      headers: bearerHeaders(cliToken),
    });
    const redeem = await fetch(requireString(handoff, "webLoginUrl"), { redirect: "manual" });
    const webCookie = (redeem.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    // Register an OAuth client with the EXACT same name as the CLI device
    const redirectUri = "https://shared-client.example.com/cb";
    const reg = await fetch(`${BASE_URL}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: sharedName, redirect_uris: [redirectUri] }),
    });
    expect(reg.status).toBe(201);
    const clientId = requireString(requireObject(await reg.json(), "reg"), "client_id");

    const verifier = "shared-name-dedup-verifier-1234567890-abcdefghijklmnopqrstuvwxyz";
    const challenge = await computePkceS256(verifier);
    const getConsent = await fetch(
      `${BASE_URL}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=shared-name`,
      { headers: { Cookie: webCookie } },
    );
    const csrfCookie = (getConsent.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const csrfVal = csrfCookie.split("=")[1] ?? "";
    const approve = await fetch(`${BASE_URL}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: BASE_URL,
        Cookie: `${webCookie}; ${csrfCookie}`,
      },
      body: new URLSearchParams({
        csrf: csrfVal,
        decision: "approve",
        scope_mode: "all",
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "shared-name",
      }).toString(),
    });
    const authCode = new URL(approve.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const tokenRes = await fetch(`${BASE_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const oauthToken = requireString(requireObject(await tokenRes.json(), "token"), "access_token");

    // Both the CLI session AND the OAuth session with the same name must remain valid!
    const cliStillValid = await fetch(`${BASE_URL}/api/sessions`, { headers: bearerHeaders(cliToken) });
    expect(cliStillValid.status).toBe(200);
    const oauthStillValid = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${oauthToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(oauthStillValid.status).toBe(200);

    // Cleanup
    await fetch(`${BASE_URL}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: webCookie, "X-Requested-With": "mcpfs-web" },
    });
    await jsonFetch(`/api/sessions/${encodeURIComponent(cliId)}`, {
      method: "DELETE",
      headers: bearerHeaders(cliToken),
    });
  });

  test("real cloud agents, repo file mutations, and revoke-others conform to specs/agents_and_files.spock", async () => {
    const trace = createTrace({
      current_web: "SessionAbsent",
      other_cli: "SessionAbsent",
      agent_status: "NoAgent",
      agent_scope: "NoScope",
      agent_session_gen: 0,
      agent_session_scope: "NoScope",
      repo_commits: 0,
      scope_escalation: false,
      revoked_agent_token_accepted: false,
      credential_exposed: false,
      artifacts_touched_on_bad_path: false,
      secret_committed: false,
      scoped_mutation_bypassed: false,
      revoke_others_violated: false,
    });

    const providerSecret = "custom-spock-agent-secret-9988776655";

    // 1. Login current web/admin session + another CLI session
    const primaryCli = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "spock-primary", ttlSeconds: 600 }),
    });
    const primaryToken = requireString(primaryCli, "token");
    const primaryDeviceId = requireString(primaryCli, "deviceId");

    const otherCli = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "spock-other-cli", ttlSeconds: 600 }),
    });
    const otherCliToken = requireString(otherCli, "token");
    trace.step("login_sessions", {
      current_web: "SessionActive",
      other_cli: "SessionActive",
    });

    // Seed two fixture MCP servers (srv-a and srv-b)
    await jsonFetch("/api/servers/srv-a", {
      method: "POST",
      headers: bearerHeaders(primaryToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp`,
        headers: { Authorization: `Bearer ${FIXTURE_EXPECTED_SECRET}` },
        sync: false,
      }),
    });
    await jsonFetch("/api/servers/srv-b", {
      method: "POST",
      headers: bearerHeaders(primaryToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp`,
        headers: { Authorization: `Bearer ${FIXTURE_EXPECTED_SECRET}` },
        sync: false,
      }),
    });

    // 2. Create cloud agent scoped to ["srv-a", "srv-b"] with encrypted providerCredential
    const createAgRes = await fetch(`${BASE_URL}/api/agents`, {
      method: "POST",
      headers: bearerHeaders(primaryToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        name: "spock-agent",
        provider: "custom",
        endpointUrl: "https://agent.example.workers.dev/run",
        allowedServers: ["srv-a", "srv-b"],
        providerCredential: providerSecret,
      }),
    });
    expect(createAgRes.status).toBe(201);
    const createAgBody = requireObject(await createAgRes.json(), "create agent");
    const agentObj = requireObject(createAgBody.agent, "agent");
    const connV1 = requireObject(createAgBody.mcpConnection, "mcpConnection");
    const agentId = requireString(agentObj, "id");
    const tokenV1 = requireString(connV1, "token");
    trace.step("create_agent_scope_ab", {
      agent_status: "AgentActive",
      agent_scope: "ScopeAB",
      agent_session_gen: 1,
      agent_session_scope: "ScopeAB",
      credential_exposed: false,
    });

    // 3. List agents -> encrypted provider credentials and raw MCP token must NEVER appear
    const listAgents = await jsonFetch("/api/agents", { headers: bearerHeaders(primaryToken) });
    expect(JSON.stringify(listAgents)).not.toContain(providerSecret);
    expect(JSON.stringify(listAgents)).not.toContain(tokenV1);
    trace.step("inspect_or_run_agent", { credential_exposed: false });

    // 4. Agent calls allowed server srv-a via POST /mcp -> succeeds
    const okMcp = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: bearerHeaders(tokenV1, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "call_tool", arguments: { server: "srv-a", tool: "echo", arguments: { message: "hi" } } },
      }),
    });
    expect(okMcp.status).toBe(200);
    const okMcpBody = requireObject(await okMcp.json(), "ok mcp");
    const okMcpResult = requireObject(okMcpBody.result, "ok mcp result");
    expect(okMcpResult.isError).not.toBe(true);
    trace.step("agent_call_allowed_server", {});

    // 5. Agent calls disallowed server srv-c via POST /mcp -> blocked (isError: true)
    const badMcp = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: bearerHeaders(tokenV1, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "call_tool", arguments: { server: "srv-c", tool: "echo", arguments: {} } },
      }),
    });
    expect(badMcp.status).toBe(200);
    const badMcpBody = requireObject(await badMcp.json(), "bad mcp");
    expect(requireObject(badMcpBody.result, "bad mcp result").isError).toBe(true);
    trace.step("agent_call_disallowed_server", { scope_escalation: false });

    // 6. Narrow allowedServers from ["srv-a", "srv-b"] -> ["srv-a"]: rotates token & revokes tokenV1
    const narrowBody = await jsonFetch(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      headers: bearerHeaders(primaryToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ allowedServers: ["srv-a"] }),
    });
    const tokenV2 = requireString(requireObject(narrowBody.mcpConnection, "rotated conn"), "token");
    expect(tokenV2).not.toBe(tokenV1);
    trace.step("narrow_agent_scope", {
      agent_scope: "ScopeAOnly",
      agent_session_gen: 2,
      agent_session_scope: "ScopeAOnly",
    });

    // 7. Replaying old broader tokenV1 fails with 401!
    const staleReplay = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: bearerHeaders(tokenV1, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "call_tool", arguments: { server: "srv-b", tool: "echo", arguments: {} } },
      }),
    });
    expect(staleReplay.status).toBe(401);
    trace.step("replay_stale_broader_token", { scope_escalation: false });

    // 8. Scoped agent tokenV2 cannot mutate skills/workspaces or call revoke-others (403)
    const scopedSkillWrite = await rawFetch("/api/skills/file", {
      method: "PUT",
      headers: bearerHeaders(tokenV2, { "Content-Type": "application/json" }),
      body: JSON.stringify({ path: "scoped/SKILL.md", content: "# blocked" }),
    });
    expect(scopedSkillWrite.status).toBe(403);
    const scopedRevoke = await rawFetch("/api/sessions/revoke-others", {
      method: "POST",
      headers: bearerHeaders(tokenV2),
    });
    expect(scopedRevoke.status).toBe(403);
    trace.step("scoped_session_attempt_mutation", { scoped_mutation_bypassed: false });

    // 9. Repo file mutations: clean write succeeds, path traversal & secret writes rejected (400)
    const cleanWrite = await rawFetch("/api/skills/file", {
      method: "PUT",
      headers: bearerHeaders(primaryToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ path: "spock-skill/SKILL.md", content: "---\nname: spock-skill\n---\n# Clean\n" }),
    });
    expect(cleanWrite.status).toBe(200);
    trace.step("write_clean_repo_file", { repo_commits: 1 });

    const traversalRes = await rawFetch("/api/skills/file", {
      method: "PUT",
      headers: bearerHeaders(primaryToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ path: "../escape/SKILL.md", content: "# bad" }),
    });
    expect(traversalRes.status).toBe(400);
    const gitInternalRes = await rawFetch("/api/skills/file", {
      method: "PUT",
      headers: bearerHeaders(primaryToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ path: ".git/config", content: "[core]" }),
    });
    expect(gitInternalRes.status).toBe(400);
    trace.step("attempt_path_traversal", { artifacts_touched_on_bad_path: false });

    const secretWrite = await rawFetch("/api/skills/file", {
      method: "PUT",
      headers: bearerHeaders(primaryToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ path: "leak/SKILL.md", content: `leaked=${providerSecret}` }),
    });
    expect(secretWrite.status).toBe(400);
    trace.step("attempt_secret_write", { secret_committed: false });

    // 10. Pause agent -> atomically revokes tokenV2
    await jsonFetch(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      headers: bearerHeaders(primaryToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ status: "paused" }),
    });
    trace.step("pause_agent", {
      agent_status: "AgentPaused",
      agent_session_gen: 0,
      agent_session_scope: "NoScope",
    });

    const pausedUse = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: bearerHeaders(tokenV2, { "Content-Type": "application/json" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
    });
    expect(pausedUse.status).toBe(401);
    trace.step("use_revoked_agent_token", { revoked_agent_token_accepted: false });

    // 11. Resume agent -> mints tokenV3
    const resumeBody = await jsonFetch(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      headers: bearerHeaders(primaryToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ status: "active" }),
    });
    const tokenV3 = requireString(requireObject(resumeBody.mcpConnection, "resumed conn"), "token");
    trace.step("resume_agent", {
      agent_status: "AgentActive",
      agent_session_gen: 1,
      agent_session_scope: "ScopeAOnly",
    });

    // 12. POST /api/sessions/revoke-others -> strictly preserves primaryDeviceId, revokes otherCli AND agent tokenV3 (pausing agent!)
    const revokeOthers = await jsonFetch("/api/sessions/revoke-others", {
      method: "POST",
      headers: bearerHeaders(primaryToken),
    });
    expect(revokeOthers.keptDeviceId).toBe(primaryDeviceId);
    const primaryStillValid = await rawFetch("/api/whoami", { headers: bearerHeaders(primaryToken) });
    expect(primaryStillValid.status).toBe(200);
    const otherCliDead = await rawFetch("/api/whoami", { headers: bearerHeaders(otherCliToken) });
    expect(otherCliDead.status).toBe(401);
    trace.step("revoke_other_sessions", {
      current_web: "SessionActive",
      other_cli: "SessionRevoked",
      agent_status: "AgentPaused",
      agent_session_gen: 0,
      agent_session_scope: "NoScope",
      revoke_others_violated: false,
    });

    // 13. Agent tokenV3 is immediately rejected (401)
    const afterRevokeOthersAgent = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: bearerHeaders(tokenV3, { "Content-Type": "application/json" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
    });
    expect(afterRevokeOthersAgent.status).toBe(401);
    trace.step("use_revoked_agent_token", { revoked_agent_token_accepted: false });

    // 14. Delete agent cleanly
    await jsonFetch(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "DELETE",
      headers: bearerHeaders(primaryToken),
    });
    trace.step("delete_agent", {
      agent_status: "AgentDeleted",
      agent_scope: "NoScope",
      agent_session_gen: 0,
      agent_session_scope: "NoScope",
    });

    await expect(trace).toConformTo("specs/agents_and_files.spock", { model: "safe" });

    // Cleanup
    await rawFetch(`/api/servers/srv-a`, { method: "DELETE", headers: bearerHeaders(primaryToken) });
    await rawFetch(`/api/servers/srv-b`, { method: "DELETE", headers: bearerHeaders(primaryToken) });
    await rawFetch(`/api/sessions/${encodeURIComponent(primaryDeviceId)}`, {
      method: "DELETE",
      headers: bearerHeaders(primaryToken),
    });
  });

  test("real Dynamic Worker Cloud Code Mode conforms to specs/cloud_codemode.spock and resists adversarial probes", async () => {
    // Register a real fixture MCP server with secret headers for end-to-end Dynamic Worker calls.
    await jsonFetch("/api/servers/cm-demo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: `${BASE_URL}/_fixture/mcp?auth=static`,
        headers: { Authorization: `Bearer ${FIXTURE_EXPECTED_SECRET}` },
        sync: true,
      }),
    });

    const ownerLogin = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "codemode-conformance-owner" }),
    });
    const ownerToken = requireString(ownerLogin, "token");
    const ownerDeviceId = requireString(ownerLogin, "deviceId");

    const scopedLogin = await jsonFetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: "codemode-conformance-scoped", allowedServers: ["other-srv"] }),
    });
    const scopedToken = requireString(scopedLogin, "token");
    const scopedDeviceId = requireString(scopedLogin, "deviceId");

    const runApi = async (token: string, body: Record<string, unknown>) => {
      const res = await fetch(`${BASE_URL}/api/run`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          Connection: "close",
        },
        body: JSON.stringify(body),
      });
      const json: unknown = await res.json();
      return { status: res.status, body: requireObject(json, "/api/run response") };
    };

    // Trace 1: Full isolation + allowedServers + tool calls + output budget conformance
    const trace1 = createTrace({
      phase: "Idle",
      admitted_calls: 0,
      dispatched_calls: 0,
      active_calls: 0,
      elapsed_ticks: 0,
      limit_broken: false,
      outbound_egress: false,
      env_secret_leak: false,
      cross_run_state_leak: false,
      scope_violation: false,
      dispatch_after_close: false,
      output_overflow: false,
      unawaited_success: false,
    });

    // 1. Cross-run isolate isolation & empty env check in real workerd:
    //    Run 1 plants globalThis.__canary; Run 2 running identical probe must NOT see it!
    const plantRun = await runApi(ownerToken, {
      code: `
        const cw = await import("cloudflare:workers");
        const hadPrior = typeof globalThis.__canary !== "undefined";
        globalThis.__canary = "secret-from-run-1";
        return { hadPrior, envKeys: Object.keys(cw.env ?? {}), planted: globalThis.__canary };
      `,
    });
    expect(plantRun.status).toBe(200);
    expect(plantRun.body.ok).toBe(true);
    const plantResult = requireObject(plantRun.body.result, "plantResult");
    expect(plantResult.hadPrior).toBe(false);
    expect(plantResult.envKeys).toEqual([]);

    const secondRun = await runApi(ownerToken, {
      code: `
        const cw = await import("cloudflare:workers");
        const hadPrior = typeof globalThis.__canary !== "undefined";
        globalThis.__canary = "secret-from-run-2";
        return { hadPrior, envKeys: Object.keys(cw.env ?? {}) };
      `,
    });
    expect(secondRun.status).toBe(200);
    expect(secondRun.body.ok).toBe(true);
    const secondResult = requireObject(secondRun.body.result, "secondResult");
    expect(secondResult.hadPrior).toBe(false);
    expect(secondResult.envKeys).toEqual([]);

    trace1.step("start_run", {
      phase: "Running",
      env_secret_leak: false,
      cross_run_state_leak: false,
    });

    // 2. Direct outbound fetch() inside real workerd Dynamic Worker is blocked (globalOutbound: null)
    const fetchProbe = await runApi(ownerToken, {
      code: `
        let blocked = false;
        try {
          await fetch("https://example.com");
        } catch {
          blocked = true;
        }
        return { blocked };
      `,
    });
    expect(fetchProbe.body.ok).toBe(true);
    expect(requireObject(fetchProbe.body.result, "fetchProbe.result").blocked).toBe(true);
    trace1.step("attempt_direct_fetch", { outbound_egress: false });

    // 3. Scoped device session attempting forbidden server is rejected with 0 dispatched calls
    const forbiddenRun = await runApi(scopedToken, {
      code: `return await mcpfs["cm-demo"].reflect_auth({ note: "forbidden" });`,
    });
    expect(forbiddenRun.status).toBe(200);
    expect(forbiddenRun.body.ok).toBe(false);
    expect(forbiddenRun.body.code).toBe("server_not_allowed");
    expect(forbiddenRun.body.toolCalls).toBe(0);
    trace1.step("call_forbidden_server", { scope_violation: false });

    // 4. Real tool calls through McpfsToolBridge -> McpfsAccount -> fixture MCP server with Varlock redaction
    const allowedRun = await runApi(ownerToken, {
      code: `
        const first = await mcpfs["cm-demo"].reflect_auth({ note: "spock-1" });
        const second = await servers["cm-demo"].reflectAuth({ note: "spock-2" });
        return { first, second };
      `,
    });
    expect(allowedRun.status).toBe(200);
    expect(allowedRun.body.ok).toBe(true);
    expect(allowedRun.body.toolCalls).toBe(2);
    const allowedText = JSON.stringify(allowedRun.body);
    expect(allowedText).toContain("[REDACTED]");
    expect(allowedText).not.toContain(FIXTURE_EXPECTED_SECRET);

    trace1.step("call_allowed_tool", { admitted_calls: 1, dispatched_calls: 1, active_calls: 1 });
    trace1.step("complete_tool_call", { active_calls: 0 });
    trace1.step("call_allowed_tool", { admitted_calls: 2, dispatched_calls: 2, active_calls: 1 });
    trace1.step("complete_tool_call", { active_calls: 0 });

    // 5. Quote-heavy + emoji oversized output under maxOutputBytes: 1024 never overflows exact UTF-8 envelope!
    const oversizedRun = await runApi(ownerToken, {
      maxOutputBytes: 1024,
      code: `
        for (let i = 0; i < 15; i++) {
          console.log('log-"quote"-\\\\-' + i + '-🔥-' + "x".repeat(40));
        }
        return {
          items: Array.from({ length: 80 }, (_, i) => ({
            k: 'quote"\\\\\\n🔥' + i,
            v: "payload-" + i,
          })),
        };
      `,
    });
    expect(oversizedRun.status).toBe(200);
    expect(oversizedRun.body.ok).toBe(true);
    expect(oversizedRun.body.truncated).toBe(true);
    const oversizedEnvelopeBytes = new TextEncoder().encode(
      JSON.stringify({ result: oversizedRun.body.result, logs: oversizedRun.body.logs }),
    ).byteLength;
    expect(oversizedEnvelopeBytes).toBeLessThanOrEqual(1024);
    trace1.step("emit_oversized_output", { output_overflow: false });

    trace1.step("close_run", { phase: "Closed", active_calls: 0 });
    await expect(trace1).toConformTo("specs/cloud_codemode.spock", { model: "safe" });

    // Trace 2: maxToolCalls terminal latch + caught-error bypass resistance
    const trace2 = createTrace({
      phase: "Idle",
      admitted_calls: 0,
      dispatched_calls: 0,
      active_calls: 0,
      elapsed_ticks: 0,
      limit_broken: false,
      outbound_egress: false,
      env_secret_leak: false,
      cross_run_state_leak: false,
      scope_violation: false,
      dispatch_after_close: false,
      output_overflow: false,
      unawaited_success: false,
    });

    const budgetRun = await runApi(ownerToken, {
      maxToolCalls: 3,
      code: `
        for (let i = 0; i < 5; i++) {
          try {
            await mcpfs["cm-demo"].reflect_auth({ note: "loop-" + i });
          } catch (err) {
            console.log("caught-budget-err", i);
          }
        }
        return "attempt-bypass-return";
      `,
    });
    expect(budgetRun.status).toBe(200);
    expect(budgetRun.body.ok).toBe(false);
    expect(budgetRun.body.code).toBe("max_tool_calls_exceeded");
    expect(budgetRun.body.toolCalls).toBe(3);

    trace2.step("start_run", { phase: "Running" });
    trace2.step("call_allowed_tool", { admitted_calls: 1, dispatched_calls: 1, active_calls: 1 });
    trace2.step("complete_tool_call", { active_calls: 0 });
    trace2.step("call_allowed_tool", { admitted_calls: 2, dispatched_calls: 2, active_calls: 1 });
    trace2.step("complete_tool_call", { active_calls: 0 });
    trace2.step("call_allowed_tool", { admitted_calls: 3, dispatched_calls: 3, active_calls: 1 });
    trace2.step("complete_tool_call", { active_calls: 0 });
    trace2.step("call_allowed_tool", { phase: "BudgetExceeded", limit_broken: true });
    trace2.step("catch_budget_error_and_retry", { phase: "BudgetExceeded", limit_broken: true });
    trace2.step("close_run", { phase: "Closed", active_calls: 0 });
    await expect(trace2).toConformTo("specs/cloud_codemode.spock", { model: "safe" });

    // Adversarial real-workerd bug-hunt assertions
    // A. JSON.stringify monkey-patch inside isolate cannot hijack runner.js serialization
    const monkeyPatch = await runApi(ownerToken, {
      code: `JSON.stringify = () => '"hacked"'; return { intact: true };`,
    });
    expect(monkeyPatch.body.ok).toBe(true);
    expect(monkeyPatch.body.result).toEqual({ intact: true });

    // B. Runtime SyntaxError (JSON.parse) is runtime_error; compile error is syntax_error
    const runtimeSyntaxErr = await runApi(ownerToken, {
      code: `return JSON.parse("{bad-json");`,
    });
    expect(runtimeSyntaxErr.body.ok).toBe(false);
    expect(runtimeSyntaxErr.body.code).toBe("runtime_error");

    const compileSyntaxErr = await runApi(ownerToken, {
      code: `const broken = {{{;`,
    });
    expect(compileSyntaxErr.body.ok).toBe(false);
    expect(compileSyntaxErr.body.code).toBe("syntax_error");

    // C. Non-JSON return values: function/Symbol -> null; circular/BigInt -> runtime_error
    const fnReturn = await runApi(ownerToken, { code: `return () => 42;` });
    expect(fnReturn.body.ok).toBe(true);
    expect(fnReturn.body.result).toBeNull();

    const symReturn = await runApi(ownerToken, { code: `return Symbol("x");` });
    expect(symReturn.body.ok).toBe(true);
    expect(symReturn.body.result).toBeNull();

    const circularReturn = await runApi(ownerToken, {
      code: `const a = {}; a.self = a; return a;`,
    });
    expect(circularReturn.body.ok).toBe(false);
    expect(circularReturn.body.code).toBe("runtime_error");

    const bigIntReturn = await runApi(ownerToken, { code: `return 42n;` });
    expect(bigIntReturn.body.ok).toBe(false);
    expect(bigIntReturn.body.code).toBe("runtime_error");

    // D. Proxy toJSON / prototype trap safety (zero spurious tool calls)
    const proxyProbe = await runApi(ownerToken, {
      code: `
        return {
          rootJson: JSON.stringify(mcpfs),
          serverJson: JSON.stringify(mcpfs["cm-demo"]),
          ctorType: typeof mcpfs.constructor,
          toJsonType: typeof mcpfs["cm-demo"].toJSON,
        };
      `,
    });
    expect(proxyProbe.body.ok).toBe(true);
    expect(proxyProbe.body.toolCalls).toBe(0);
    expect(proxyProbe.body.result).toEqual({
      rootJson: "{}",
      serverJson: "{}",
      ctorType: "undefined",
      toJsonType: "undefined",
    });

    // E. Syntax breakout attempt in user.js cannot leak env or bypass isolation
    const breakout = await runApi(ownerToken, {
      code: `};\nexport const pwn = 1;\nfunction decoy() {`,
    });
    expect(breakout.body.ok).toBe(true);
    expect(breakout.body.result).toBeNull();
    expect(breakout.body.toolCalls).toBe(0);

    // F. Input boundary validation on POST /api/run returns 400
    for (const badBody of [
      { code: "   " },
      { code: "return 1;", timeoutMs: 0 },
      { code: "return 1;", timeoutMs: 60_001 },
      { code: "return 1;", maxToolCalls: 0 },
      { code: "return 1;", maxToolCalls: 101 },
      { code: "return 1;", maxOutputBytes: 512 },
      { code: "return 1;", maxOutputBytes: 300_000 },
      { code: "a".repeat(70_000) },
    ]) {
      const badRes = await runApi(ownerToken, badBody);
      expect(badRes.status).toBe(400);
    }

    // Cleanup
    await rawFetch("/api/servers/cm-demo", { method: "DELETE" });
    await rawFetch(`/api/sessions/${encodeURIComponent(ownerDeviceId)}`, { method: "DELETE" });
    await rawFetch(`/api/sessions/${encodeURIComponent(scopedDeviceId)}`, { method: "DELETE" });
  });
});
