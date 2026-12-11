import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import { executeAccountAgentAction } from "../src/account/agents";
import { collectStoredAccountSecretPatterns } from "../src/account/oauth-flow";
import {
  executeAccountProviderAction,
  extractOpenAiAccountIdFromJwt,
  parseAuthorizationCodeInput,
} from "../src/account/providers";
import { captureDoResult } from "../src/account/repos";
import { ensureAccountSchema, type SqlExecLike } from "../src/account/store";
import { SESSION_COOKIE_NAME } from "../src/account/web-auth";
import { handleWorkerRequest, type AccountStub } from "../src/index";
import { base64UrlEncode, generateDeviceToken } from "../src/secrets";
import { AsyncMutex } from "../src/sync-lock";
import type { ProviderAction } from "../src/types";

function toSqliteBinding(v: SqlStorageValue): string | number | Uint8Array | null {
  if (v === null) return null;
  if (typeof v === "string" || typeof v === "number") return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return String(v);
}

function isPlainSqlRow(val: unknown): val is Record<string, SqlStorageValue> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function makeRealSqliteStorage(): {
  db: DatabaseSync;
  storage: { sql: SqlExecLike; transactionSync<T>(fn: () => T): T };
} {
  const db = new DatabaseSync(":memory:");
  const sql: SqlExecLike = {
    exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): T[] } {
      const trimmed = query.trim();
      if (trimmed.includes(";") && bindings.length === 0 && !trimmed.toUpperCase().startsWith("SELECT")) {
        db.exec(trimmed);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(trimmed);
      const params = bindings.map((b) =>
        b === null || typeof b === "string" || typeof b === "number" || b instanceof ArrayBuffer
          ? toSqliteBinding(b)
          : null,
      );
      const upper = trimmed.toUpperCase();
      const rawRows: unknown[] =
        upper.startsWith("SELECT") || upper.startsWith("PRAGMA")
          ? stmt.all(...params)
          : (stmt.run(...params), []);
      const rows: T[] = [];
      for (const r of rawRows) {
        if (isPlainSqlRow(r)) {
          const plain: Record<string, SqlStorageValue> = {};
          for (const [k, v] of Object.entries(r)) plain[k] = v;
          rows.push(Object.assign(Object.create(null), plain));
        }
      }
      return { toArray: () => rows };
    },
  };
  ensureAccountSchema(sql);
  return {
    db,
    storage: {
      sql,
      transactionSync: <T,>(fn: () => T): T => fn(),
    },
  };
}

function makeFakeJwt(accountId: string, extraSeed = "1"): string {
  const encoder = new TextEncoder();
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = base64UrlEncode(
    encoder.encode(
      JSON.stringify({
        sub: `user_${extraSeed}`,
        "https://api.openai.com/auth": { chatgpt_account_id: accountId },
      }),
    ),
  );
  const sig = base64UrlEncode(encoder.encode(`signature-secret-material-${extraSeed}`));
  return `${header}.${payload}.${sig}`;
}

function makeHttpTestHarness(fetchImpl: typeof fetch) {
  const { db, storage } = makeRealSqliteStorage();
  const env = { MCPFS_MASTER_KEY: "test-master-key-material-for-oauth-pairing-suite" };
  const origin = "https://alice.mcpfs.xyz";
  const webToken = generateDeviceToken("alice");
  const scopedToken = generateDeviceToken("alice");
  const cookieHeader = `${SESSION_COOKIE_NAME}=${webToken}`;

  const stub: AccountStub = {
    login: vi.fn(),
    verifyDeviceToken: vi.fn(async (tok: string) => {
      if (tok === webToken) return { userId: "alice", deviceId: "web-1", deviceName: "Browser" };
      if (tok === scopedToken) {
        return {
          userId: "alice",
          deviceId: "agent-dev",
          deviceName: "Agent",
          allowedServers: ["linear"],
        };
      }
      return null;
    }),
    listSessions: vi.fn(),
    mcpOAuthCode: vi.fn(),
    webHandoff: vi.fn(),
    revokeSession: vi.fn(),
    revokeAllSessions: vi.fn(),
    bootstrap: vi.fn(),
    listServers: vi.fn(),
    upsertServer: vi.fn(),
    deleteServer: vi.fn(),
    setServerOAuthClient: vi.fn(),
    prepareServerSignIn: vi.fn(),
    getOAuthFlowStatus: vi.fn(),
    openOAuthFlow: vi.fn(),
    completeOAuthFlow: vi.fn(),
    syncNow: vi.fn(),
    enqueueSync: vi.fn(),
    getSyncOperation: vi.fn(),
    listWorkspaces: vi.fn(),
    ensureWorkspace: vi.fn(),
    deleteWorkspace: vi.fn(),
    repoFiles: vi.fn(),
    agents: vi.fn(),
    providers: vi.fn(async (userId: string, action: ProviderAction, selfOrigin: string) =>
      captureDoResult(() =>
        executeAccountProviderAction({ storage, env, userId, action, selfOrigin, fetchImpl }),
      ),
    ),
    invokeTool: vi.fn(),
    listAuditCalls: vi.fn(),
    getAuditCall: vi.fn(),
    queryToolCatalog: vi.fn(),
  };

  const call = (req: Request) => handleWorkerRequest(req, {}, () => stub);
  const authedPost = (path: string, body?: unknown) =>
    call(
      new Request(`${origin}${path}`, {
        method: "POST",
        headers: {
          Cookie: cookieHeader,
          Origin: origin,
          "X-Requested-With": "mcpfs-web",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );

  return { db, storage, env, origin, webToken, scopedToken, cookieHeader, call, authedPost };
}

describe("Provider OAuth pairing helpers", () => {
  it("parses code#state, redirect URLs, query strings, and raw codes cleanly", () => {
    expect(parseAuthorizationCodeInput("abc123#state456")).toEqual({
      code: "abc123",
      state: "state456",
    });
    expect(
      parseAuthorizationCodeInput(
        "https://platform.claude.com/oauth/code/callback?code=c_url&state=s_url",
      ),
    ).toEqual({ code: "c_url", state: "s_url" });
    expect(parseAuthorizationCodeInput("code=c_qs&state=s_qs")).toEqual({
      code: "c_qs",
      state: "s_qs",
    });
    expect(parseAuthorizationCodeInput("raw_code_only")).toEqual({ code: "raw_code_only" });

    const jwt = makeFakeJwt("acct_openai_9999");
    expect(extractOpenAiAccountIdFromJwt(jwt)).toBe("acct_openai_9999");
    expect(extractOpenAiAccountIdFromJwt("not-a-jwt")).toBeUndefined();
  });
});

describe("OpenAI device-code pairing routes & encrypted storage", () => {
  it("runs start -> pending -> slow_down -> token exchange, encrypts tokens at rest, and never leaks secrets", async () => {
    const deviceAuthId = "devauth_secret_id_1234567890";
    const accountId = "acct_chatgpt_live_9999";
    const accessToken = makeFakeJwt(accountId, "initial");
    const refreshToken = "rt_openai_super_secret_refresh_token_001";

    let pollCount = 0;
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);

      if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        expect(body.client_id).toBe("app_EMoamEEZ73f0CkXaXp7hrann");
        return Response.json({
          device_auth_id: deviceAuthId,
          user_code: "ABCD-1234",
          interval: "5",
        });
      }

      if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        expect(body).toEqual({ device_auth_id: deviceAuthId, user_code: "ABCD-1234" });
        pollCount += 1;
        if (pollCount === 1) {
          return new Response("not ready", { status: 403 });
        }
        if (pollCount === 2) {
          return Response.json({ error: { code: "slow_down" } }, { status: 400 });
        }
        return Response.json({
          authorization_code: "oa_auth_code_xyz",
          code_verifier: "oa_code_verifier_xyz",
        });
      }

      if (url === "https://auth.openai.com/oauth/token") {
        const form = new URLSearchParams(String(init?.body ?? ""));
        expect(form.get("grant_type")).toBe("authorization_code");
        expect(form.get("code")).toBe("oa_auth_code_xyz");
        expect(form.get("code_verifier")).toBe("oa_code_verifier_xyz");
        expect(form.get("redirect_uri")).toBe("https://auth.openai.com/deviceauth/callback");
        return Response.json({
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: 3600,
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const { db, storage, env, origin, scopedToken, cookieHeader, call, authedPost } =
      makeHttpTestHarness(mockFetch);

    // Auth & CSRF guards
    const unauthRes = await call(
      new Request(`${origin}/api/providers/openai/pair/start`, { method: "POST" }),
    );
    expect(unauthRes.status).toBe(401);

    const scopedRes = await call(
      new Request(`${origin}/api/providers/openai/pair/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
    );
    expect(scopedRes.status).toBe(403);

    const csrfRes = await call(
      new Request(`${origin}/api/providers/openai/pair/start`, {
        method: "POST",
        headers: { Cookie: cookieHeader, Origin: "https://evil.example" },
      }),
    );
    expect(csrfRes.status).toBe(403);

    // 1. Start pairing
    const startRes = await authedPost("/api/providers/openai/pair/start");
    expect(startRes.status).toBe(200);
    const startJson: {
      flowId: string;
      userCode: string;
      verificationUrl: string;
      intervalSeconds: number;
      expiresAt: string;
    } = await startRes.json();
    expect(startJson.userCode).toBe("ABCD-1234");
    expect(startJson.verificationUrl).toBe("https://auth.openai.com/codex/device");
    expect(startJson.intervalSeconds).toBe(5);
    expect(startJson.flowId).toBeTruthy();

    // Pending flow state is encrypted in SQLite (no plaintext device_auth_id)
    const pendingDump = JSON.stringify(db.prepare("SELECT * FROM provider_oauth_flows").all());
    expect(pendingDump).not.toContain(deviceAuthId);
    expect(pendingDump).toContain("AES-256-GCM");

    // 2. Poll #1 -> pending (403)
    const poll1 = await authedPost("/api/providers/openai/pair/poll", { flowId: startJson.flowId });
    expect(poll1.status).toBe(200);
    expect(await poll1.json()).toEqual({ status: "pending" });

    // 3. Poll #2 -> slow_down with increased intervalSeconds
    const poll2 = await authedPost("/api/providers/openai/pair/poll", { flowId: startJson.flowId });
    expect(poll2.status).toBe(200);
    expect(await poll2.json()).toEqual({ status: "slow_down", intervalSeconds: 10 });

    // 4. Poll #3 -> completes exchange and connects OpenAI
    const poll3 = await authedPost("/api/providers/openai/pair/poll", { flowId: startJson.flowId });
    expect(poll3.status).toBe(200);
    const poll3Text = await poll3.text();
    expect(poll3Text).not.toContain(accessToken);
    expect(poll3Text).not.toContain(refreshToken);
    expect(poll3Text).not.toContain(accountId);
    expect(JSON.parse(poll3Text)).toMatchObject({
      status: "connected",
      provider: {
        id: "openai",
        label: "OpenAI / Codex",
        connected: true,
        authType: "oauth",
        keyHint: "OAuth · …9999",
        accountHint: "OAuth · …9999",
      },
    });

    // Pending flow deleted after completion; re-poll returns 404
    expect(db.prepare("SELECT * FROM provider_oauth_flows").all()).toHaveLength(0);
    const replayRes = await authedPost("/api/providers/openai/pair/poll", {
      flowId: startJson.flowId,
    });
    expect(replayRes.status).toBe(404);

    // Encrypted at rest in `providers` (zero plaintext tokens or accountId)
    const providersDump = JSON.stringify(db.prepare("SELECT * FROM providers").all());
    expect(providersDump).not.toContain(accessToken);
    expect(providersDump).not.toContain(refreshToken);
    expect(providersDump).not.toContain(accountId);
    expect(providersDump).toContain("AES-256-GCM");

    // GET /api/providers exposes authType: "oauth" and safe hint, zero secret leakage
    const listRes = await call(
      new Request(`${origin}/api/providers`, { headers: { Cookie: cookieHeader } }),
    );
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(accessToken);
    expect(listText).not.toContain(refreshToken);
    expect(listText).not.toContain(accountId);
    const listJson: { providers: Array<{ id: string; connected: boolean; authType?: string }> } =
      JSON.parse(listText);
    const openAiEntry = listJson.providers.find((p) => p.id === "openai");
    expect(openAiEntry).toMatchObject({
      id: "openai",
      connected: true,
      authType: "oauth",
      keyHint: "OAuth · …9999",
    });

    // Redaction patterns collect both OAuth accessToken and refreshToken
    const patterns = await collectStoredAccountSecretPatterns(storage.sql, env, "alice", origin);
    expect(patterns).toContain(accessToken);
    expect(patterns).toContain(refreshToken);
    expect(seenUrls).toContain("https://auth.openai.com/oauth/token");
  });
});

describe("Anthropic Claude copy-code PKCE pairing routes & encrypted storage", () => {
  it("validates state mismatch, completes PKCE token exchange, encrypts tokens, and never leaks secrets", async () => {
    const accessToken = "sk-ant-oat01-super-secret-claude-oauth-access-token";
    const refreshToken = "sk-ant-ort01-super-secret-claude-oauth-refresh-token";

    let tokenExchangeCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://platform.claude.com/v1/oauth/token") {
        tokenExchangeCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}"));
        expect(body.grant_type).toBe("authorization_code");
        expect(body.client_id).toBe("9d1c250a-e61b-44d9-88ed-5944d1962f5e");
        expect(body.redirect_uri).toBe("https://platform.claude.com/oauth/code/callback");
        expect(body.code).toBe("claude_auth_code_777");
        expect(body.state).toBe(body.code_verifier);
        return Response.json({
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: 3600,
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const { db, storage, env, origin, scopedToken, cookieHeader, call, authedPost } =
      makeHttpTestHarness(mockFetch);

    // Scoped token blocked (403)
    const scopedRes = await call(
      new Request(`${origin}/api/providers/claude/pair/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
    );
    expect(scopedRes.status).toBe(403);

    // 1. Start Claude PKCE flow
    const startRes = await authedPost("/api/providers/claude/pair/start");
    expect(startRes.status).toBe(200);
    const startJson: { flowId: string; authorizeUrl: string; expiresAt: string } =
      await startRes.json();
    const authUrl = new URL(startJson.authorizeUrl);
    expect(authUrl.origin + authUrl.pathname).toBe("https://claude.ai/oauth/authorize");
    expect(authUrl.searchParams.get("redirect_uri")).toBe(
      "https://platform.claude.com/oauth/code/callback",
    );
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("code")).toBe("true");
    const expectedState = authUrl.searchParams.get("state") ?? "";
    expect(expectedState.length).toBeGreaterThan(20);

    // Verifier is encrypted in SQLite (never stored plaintext!)
    const flowDump = JSON.stringify(db.prepare("SELECT * FROM provider_oauth_flows").all());
    expect(flowDump).not.toContain(expectedState);
    expect(flowDump).toContain("AES-256-GCM");

    // 2. Reject mismatched state WITHOUT calling Anthropic token endpoint
    const badStateRes = await authedPost("/api/providers/claude/pair/complete", {
      flowId: startJson.flowId,
      code: "claude_auth_code_777#wrong_state_value",
    });
    expect(badStateRes.status).toBe(400);
    expect(await badStateRes.json()).toMatchObject({ code: "oauth_state_mismatch" });
    expect(tokenExchangeCalls).toBe(0);

    // 3. Complete with valid code#state
    const completeRes = await authedPost("/api/providers/claude/pair/complete", {
      flowId: startJson.flowId,
      code: `claude_auth_code_777#${expectedState}`,
    });
    expect(completeRes.status).toBe(200);
    const completeText = await completeRes.text();
    expect(completeText).not.toContain(accessToken);
    expect(completeText).not.toContain(refreshToken);
    expect(JSON.parse(completeText)).toMatchObject({
      status: "connected",
      provider: {
        id: "claude",
        label: "Claude",
        connected: true,
        authType: "oauth",
        keyHint: "OAuth · paired",
        accountHint: "OAuth · paired",
      },
    });
    expect(tokenExchangeCalls).toBe(1);

    // Pending flow deleted and stored tokens encrypted
    expect(db.prepare("SELECT * FROM provider_oauth_flows").all()).toHaveLength(0);
    const providersDump = JSON.stringify(db.prepare("SELECT * FROM providers").all());
    expect(providersDump).not.toContain(accessToken);
    expect(providersDump).not.toContain(refreshToken);

    // GET /api/providers never leaks secrets
    const listRes = await call(
      new Request(`${origin}/api/providers`, { headers: { Cookie: cookieHeader } }),
    );
    const listText = await listRes.text();
    expect(listText).not.toContain(accessToken);
    expect(listText).not.toContain(refreshToken);

    const patterns = await collectStoredAccountSecretPatterns(storage.sql, env, "alice", origin);
    expect(patterns).toContain(accessToken);
    expect(patterns).toContain(refreshToken);
  });
});

describe("Automatic OAuth token refresh at agent run time", () => {
  it("pre-flight refreshes near-expiry Claude OAuth tokens, persists rotated tokens, and sends OAuth headers", async () => {
    const { db, storage } = makeRealSqliteStorage();
    const sessionLock = new AsyncMutex();
    const env = { MCPFS_MASTER_KEY: "test-master-key-for-claude-refresh-test" };
    const origin = "https://alice.mcpfs.xyz";

    const initialAccess = "sk-ant-oat01-expiring-access-token-111111";
    const initialRefresh = "sk-ant-ort01-initial-refresh-token-111111";
    const rotatedAccess = "sk-ant-oat01-rotated-access-token-222222";
    const rotatedRefresh = "sk-ant-ort01-rotated-refresh-token-222222";

    // Pair Claude with a token expiring in 60s (inside 5-minute refresh lead window)
    const started = await executeAccountProviderAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: origin,
      action: { op: "pair_start", id: "claude" },
    });
    if (!("authorizeUrl" in started)) throw new Error("Expected Claude start result");
    const state = new URL(started.authorizeUrl).searchParams.get("state") ?? "";

    await executeAccountProviderAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: origin,
      action: {
        op: "pair_complete",
        id: "claude",
        flowId: started.flowId,
        code: `code_ok#${state}`,
      },
      fetchImpl: async () =>
        Response.json({
          access_token: initialAccess,
          refresh_token: initialRefresh,
          expires_in: 60,
        }),
    });

    const created = await executeAccountAgentAction({
      storage,
      env,
      sessionLock,
      armPruneSessions: async () => undefined,
      rescheduleSessionsAlarm: async () => undefined,
      userId: "alice",
      selfOrigin: origin,
      action: {
        op: "create",
        input: {
          name: "claude-oauth-agent",
          provider: "claude",
          model: "claude-sonnet-4-5",
          systemPrompt: "Be helpful.",
          allowedServers: ["linear"],
          skills: [],
        },
      },
    });
    if (!("agent" in created)) throw new Error("Expected agent create result");

    let refreshCalled = false;
    let capturedHeaders: Record<string, string> = {};
    const runRes = await executeAccountAgentAction({
      storage,
      env,
      sessionLock,
      armPruneSessions: async () => undefined,
      rescheduleSessionsAlarm: async () => undefined,
      userId: "alice",
      selfOrigin: origin,
      action: { op: "run", id: created.agent.id, input: { prompt: "Hello Claude" } },
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://platform.claude.com/v1/oauth/token") {
          refreshCalled = true;
          const body = JSON.parse(String(init?.body ?? "{}"));
          expect(body).toEqual({
            grant_type: "refresh_token",
            client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
            refresh_token: initialRefresh,
          });
          return Response.json({
            access_token: rotatedAccess,
            refresh_token: rotatedRefresh,
            expires_in: 7200,
          });
        }
        if (url === "https://api.anthropic.com/v1/messages") {
          const hdrs = new Headers(init?.headers);
          capturedHeaders = {
            authorization: hdrs.get("authorization") ?? "",
            xApiKey: hdrs.get("x-api-key") ?? "",
            anthropicBeta: hdrs.get("anthropic-beta") ?? "",
          };
          return Response.json({
            id: "msg_oauth_1",
            content: [{ type: "text", text: `Hi! echo ${rotatedAccess} ${rotatedRefresh}` }],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    expect(refreshCalled).toBe(true);
    expect(capturedHeaders.authorization).toBe(`Bearer ${rotatedAccess}`);
    expect(capturedHeaders.xApiKey).toBe("");
    expect(capturedHeaders.anthropicBeta).toContain("oauth-2025-04-20");
    if (!("output" in runRes)) throw new Error("Expected agent run result");
    expect(runRes.output).not.toContain(rotatedAccess);
    expect(runRes.output).not.toContain(rotatedRefresh);
    expect(runRes.output).toContain("[REDACTED]");

    // Verify rotated tokens were persisted encrypted in SQLite
    const rawDump = JSON.stringify(db.prepare("SELECT * FROM providers").all());
    expect(rawDump).not.toContain(rotatedAccess);
    expect(rawDump).not.toContain(rotatedRefresh);
    const patterns = await collectStoredAccountSecretPatterns(storage.sql, env, "alice", origin);
    expect(patterns).toContain(rotatedAccess);
    expect(patterns).toContain(rotatedRefresh);
  });

  it("retries OpenAI OAuth run once on 401 with refreshed token and uses Codex endpoint + chatgpt-account-id header", async () => {
    const { storage } = makeRealSqliteStorage();
    const sessionLock = new AsyncMutex();
    const env = { MCPFS_MASTER_KEY: "test-master-key-for-openai-401-refresh" };
    const origin = "https://alice.mcpfs.xyz";

    const accountId = "acct_codex_user_8888";
    const initialAccess = makeFakeJwt(accountId, "first");
    const initialRefresh = "rt_openai_initial_secret_8888";
    const rotatedAccess = makeFakeJwt(accountId, "second");
    const rotatedRefresh = "rt_openai_rotated_secret_8888";

    // Pair OpenAI with long-lived token (won't trigger pre-flight refresh)
    const started = await executeAccountProviderAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: origin,
      action: { op: "pair_start", id: "openai" },
      fetchImpl: async () =>
        Response.json({ device_auth_id: "dev_1", user_code: "WXYZ-9876", interval: 5 }),
    });
    if (!("flowId" in started)) throw new Error("Expected OpenAI start result");

    await executeAccountProviderAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: origin,
      action: { op: "pair_poll", id: "openai", flowId: started.flowId },
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/deviceauth/token")) {
          return Response.json({ authorization_code: "c1", code_verifier: "v1" });
        }
        return Response.json({
          access_token: initialAccess,
          refresh_token: initialRefresh,
          expires_in: 3600,
        });
      },
    });

    const created = await executeAccountAgentAction({
      storage,
      env,
      sessionLock,
      armPruneSessions: async () => undefined,
      rescheduleSessionsAlarm: async () => undefined,
      userId: "alice",
      selfOrigin: origin,
      action: {
        op: "create",
        input: {
          name: "codex-oauth-agent",
          provider: "openai",
          model: "gpt-5",
          systemPrompt: "Review code.",
          allowedServers: ["github"],
          skills: [],
        },
      },
    });
    if (!("agent" in created)) throw new Error("Expected agent create result");

    let codexCalls = 0;
    let refreshCalls = 0;
    const seenAuthHeaders: string[] = [];
    const seenAccountHeaders: string[] = [];

    const runRes = await executeAccountAgentAction({
      storage,
      env,
      sessionLock,
      armPruneSessions: async () => undefined,
      rescheduleSessionsAlarm: async () => undefined,
      userId: "alice",
      selfOrigin: origin,
      action: { op: "run", id: created.agent.id, input: { prompt: "Check PR" } },
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://auth.openai.com/oauth/token") {
          refreshCalls += 1;
          const form = new URLSearchParams(String(init?.body ?? ""));
          expect(form.get("grant_type")).toBe("refresh_token");
          expect(form.get("refresh_token")).toBe(initialRefresh);
          return Response.json({
            access_token: rotatedAccess,
            refresh_token: rotatedRefresh,
            expires_in: 3600,
          });
        }
        if (url === "https://chatgpt.com/backend-api/codex/responses") {
          codexCalls += 1;
          const hdrs = new Headers(init?.headers);
          seenAuthHeaders.push(hdrs.get("authorization") ?? "");
          seenAccountHeaders.push(hdrs.get("chatgpt-account-id") ?? "");
          if (codexCalls === 1) {
            return new Response("token revoked", { status: 401 });
          }
          return Response.json({
            id: "resp_codex_2",
            output_text: `All good! echo ${rotatedAccess}`,
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    expect(codexCalls).toBe(2);
    expect(refreshCalls).toBe(1);
    expect(seenAuthHeaders).toEqual([`Bearer ${initialAccess}`, `Bearer ${rotatedAccess}`]);
    expect(seenAccountHeaders).toEqual([accountId, accountId]);
    if (!("output" in runRes)) throw new Error("Expected run output");
    expect(runRes.output).toContain("All good!");
    expect(runRes.output).not.toContain(rotatedAccess);

    // Persisted rotated token is now in redaction patterns
    const patterns = await collectStoredAccountSecretPatterns(storage.sql, env, "alice", origin);
    expect(patterns).toContain(rotatedAccess);
    expect(patterns).toContain(rotatedRefresh);
  });
});
