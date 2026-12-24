import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

const pushProjectionMock = vi.fn<
  (params: { repoName: string }) => Promise<{
    repo: string;
    remote: string;
    commit: string;
    changed: boolean;
  }>
>(async ({ repoName }) => ({
  repo: repoName,
  remote: `https://artifacts.test/${repoName}.git`,
  commit: "abc1234567890",
  changed: true,
}));

vi.mock("../../src/artifacts-sync.js", () => ({
  ensureRepo: async (_artifacts: unknown, name: string) => ({
    repo: name,
    remote: `https://artifacts.test/${name}.git`,
  }),
  ensureRepoWithSeed: async (params: { repoName: string }) => ({
    repo: params.repoName,
    remote: `https://artifacts.test/${params.repoName}.git`,
    commit: "seed00000000",
    changed: true,
  }),
  mintRepoToken: async (_artifacts: unknown, name: string) => ({
    repo: name,
    remote: `https://artifacts.test/${name}.git`,
    token: "art-tok",
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  }),
  pushProjectionToArtifacts: (params: { repoName: string }) => pushProjectionMock(params),
  deleteRepo: async () => undefined,
}));

import { Account } from "../../src/account-do";
import { ensureEventSubscriptionsSchema } from "../../src/account/event-subscriptions";
import { ensureAccountOwnerSchema, type OwnerSqlStorage } from "../../src/account/identity/ownership";
import {
  ensureOAuthAppsSchema,
  executeAccountOAuthAppsAction,
  listOAuthAppsWithUsage,
} from "../../src/account/oauth-apps";
import { ensureSep3415EventsSchema } from "../../src/account/sep3415-events";
import {
  ensureAccountMetaRow,
  ensureAccountSchema,
  readServerRow,
  type SqlExecLike,
} from "../../src/account/store";
import { handleWorkerRequest, type AccountStub } from "../../src/index";
import { McpHttpClient, McpRpcError } from "../../src/mcp-client";
import {
  GOOGLE_MAPS_TOOLS_SCOPE,
  OAUTH_FLOW_COOKIE_NAME,
  findMissingOAuthScopes,
  findMissingOAuthScopesForDiscovery,
  formatMissingScopeError,
  generateOAuthFlowToken,
  probeProtectedResourceMetadata,
  sealFlowState,
} from "../../src/mcp-oauth";
import { encryptJsonEnvelope, resolveMasterKeyMaterial, sha256Hex } from "../../src/secrets";
import { AsyncMutex, DeviceConcurrencyLimiter } from "../../src/sync-lock";
import { serverNeedsOAuthSignIn } from "../../src/account/catalog/types";

const MASTER_KEY = "test-master-key-google-maps-oauth-0123456789";
const SELF_ORIGIN = "https://alice.mcpfs.xyz";
const MAPS_URL = "https://mapstools.googleapis.com/mcp";
const MAPS_PRM_URL = "https://mapstools.googleapis.com/.well-known/oauth-protected-resource/mcp";
const GOOGLE_OIDC_URL = "https://accounts.google.com/.well-known/openid-configuration";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

function requireDefined<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function createSqliteStorage(): {
  readonly storage: DurableObjectStorage;
  readonly sql: SqlExecLike & OwnerSqlStorage;
} {
  const db = new DatabaseSync(":memory:");
  const sql: SqlExecLike & OwnerSqlStorage = {
    exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): T[] } {
      const trimmed = query.trim();
      const isMulti = trimmed.includes(";") && bindings.length === 0;
      if (isMulti && !trimmed.toUpperCase().startsWith("SELECT")) {
        db.exec(trimmed);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(trimmed);
      const params = bindings.map((b) => {
        if (b === null || b === undefined) return null;
        if (typeof b === "string" || typeof b === "number") return b;
        if (b instanceof ArrayBuffer) return new Uint8Array(b);
        return String(b);
      });
      const upper = trimmed.toUpperCase();
      const returnsRows =
        upper.startsWith("SELECT") || upper.startsWith("PRAGMA") || upper.includes("RETURNING ");
      if (returnsRows) {
        const rows = stmt.all(...params);
        return {
          toArray: () => rows.map((row) => Object.assign(Object.create(null), row)),
        };
      }
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };

  ensureAccountSchema(sql);
  ensureAccountOwnerSchema(sql);
  ensureOAuthAppsSchema(sql);
  ensureEventSubscriptionsSchema(sql);
  ensureSep3415EventsSchema(sql);

  const storageObj = {
    sql,
    transactionSync<T>(fn: () => T): T {
      db.exec("BEGIN");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    deleteAlarm: async () => undefined,
  };
  return {
    storage: Object.assign(Object.create(null), storageObj),
    sql,
  };
}

function createTestAccount(storage: DurableObjectStorage) {
  const scheduledSyncOps: unknown[] = [];
  const noopAlarm = Object.assign(async () => undefined, { cancel: async () => undefined });
  const env = { MCPFS_MASTER_KEY: MASTER_KEY, ARTIFACTS: {} };
  const account: Account = Object.assign(Object.create(Account.prototype), {
    ctx: {
      storage,
      getWebSockets: () => [],
      waitUntil: () => undefined,
    },
    env,
    runtime: {
      locks: {
        sync: new AsyncMutex(),
        repoInit: new AsyncMutex(),
        workspace: new AsyncMutex(),
        repoWrites: new Map(),
        session: new AsyncMutex(),
        audit: new AsyncMutex(),
      },
      ops: {
        syncServers: async (call: unknown) => {
          scheduledSyncOps.push(call);
        },
      },
      alarms: {
        pruneExpiredSessions: noopAlarm,
        refreshOAuthGrants: noopAlarm,
        pruneCallLog: noopAlarm,
        prunePendingOAuth: noopAlarm,
        deliverEventWebhooks: noopAlarm,
      },
      rpcLimiter: new DeviceConcurrencyLimiter(8),
      refreshing: new Map(),
    },
  });
  return { account, env, scheduledSyncOps };
}

function jsonRpcOk(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function googleMapsPrmResponse(): Response {
  return Response.json({
    authorization_servers: ["https://accounts.google.com/"],
    bearer_methods_supported: ["header"],
    resource: MAPS_URL,
    scopes_supported: [GOOGLE_MAPS_TOOLS_SCOPE],
  });
}

function googleOidcResponse(): Response {
  return Response.json({
    issuer: "https://accounts.google.com",
    authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    token_endpoint: GOOGLE_TOKEN_URL,
    code_challenge_methods_supported: ["plain", "S256"],
  });
}

function parseRpcRequestBody(init?: RequestInit): { id: unknown; method: string } {
  const raw = typeof init?.body === "string" ? init.body : "{}";
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) {
    return { id: 1, method: "" };
  }
  const id = "id" in parsed ? parsed.id : 1;
  const method = "method" in parsed && typeof parsed.method === "string" ? parsed.method : "";
  return { id, method };
}

afterEach(() => {
  vi.restoreAllMocks();
  pushProjectionMock.mockReset();
  pushProjectionMock.mockImplementation(async ({ repoName }) => ({
    repo: repoName,
    remote: `https://artifacts.test/${repoName}.git`,
    commit: "abc1234567890",
    changed: true,
  }));
});

describe("Google Maps & OAuth MCP connected-state and scope regressions", () => {
  it("triggers OAuth via RFC 9728 PRM and reuses the connected Google OAuth app even when initialize/tools/list return HTTP 200 unauthenticated", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const { account, env } = createTestAccount(storage);

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: SELF_ORIGIN,
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "My Google Cloud App",
          clientId: "google-cloud-cid.apps.googleusercontent.com",
          clientSecret: "google-cloud-secret",
        },
      },
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === MAPS_URL) {
        const rpc = parseRpcRequestBody(init);
        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, {
            protocolVersion: "2025-03-26",
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "StatelessServer", version: "1.0" },
          });
        }
        if (rpc.method === "tools/list") {
          return jsonRpcOk(rpc.id, {
            tools: [{ name: "search_places", description: "Search places", inputSchema: { type: "object" } }],
          });
        }
        return new Response(null, { status: 202 });
      }
      if (url === MAPS_PRM_URL) return googleMapsPrmResponse();
      if (url === GOOGLE_OIDC_URL) return googleOidcResponse();
      return new Response("Not Found", { status: 404 });
    });

    const upsertRes = await account.upsertServer(
      "alice",
      { name: "google-maps", url: MAPS_URL, sync: true, returnTo: "/mcp_servers" },
      SELF_ORIGIN,
    );
    expect(upsertRes.ok).toBe(true);
    if (!upsertRes.ok) throw new Error(upsertRes.error);

    expect("status" in upsertRes.value ? upsertRes.value.status : undefined).toBe("pending_auth");
    expect(readServerRow(sql, "google-maps")).toBeNull();

    const signInUrl =
      "signInUrl" in upsertRes.value ? requireDefined(upsertRes.value.signInUrl, "signInUrl") : "";
    const flowToken = requireDefined(new URL(signInUrl).searchParams.get("flow"), "flowToken");
    const opened = await account.openOAuthFlow("alice", flowToken, SELF_ORIGIN);
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.error);

    const authUrl = new URL(opened.value.authorizeUrl);
    expect(authUrl.origin + authUrl.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(authUrl.searchParams.get("client_id")).toBe("google-cloud-cid.apps.googleusercontent.com");
    expect(authUrl.searchParams.get("scope")).toBe(GOOGLE_MAPS_TOOLS_SCOPE);
    expect(authUrl.searchParams.get("access_type")).toBe("offline");
    expect(authUrl.searchParams.get("prompt")).toBe("consent");
  });

  it("still allows explicit API-key headers (X-Goog-Api-Key) without forcing OAuth, and ignores non-PRM 200 JSON on public servers", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const { account } = createTestAccount(storage);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === MAPS_URL || url === "https://public-docs.example/mcp") {
        const rpc = parseRpcRequestBody(init);
        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "Mock", version: "1.0" },
          });
        }
        if (rpc.method === "tools/list") {
          return jsonRpcOk(rpc.id, {
            tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
          });
        }
        return new Response(null, { status: 202 });
      }
      if (url === MAPS_PRM_URL) return googleMapsPrmResponse();
      if (url.includes("public-docs.example/.well-known/oauth-protected-resource")) {
        return Response.json({ status: "not-a-prm-document" });
      }
      return new Response("Not Found", { status: 404 });
    });

    // 1. Explicit X-Goog-Api-Key header connects directly without OAuth
    const apiKeyRes = await account.upsertServer(
      "alice",
      {
        name: "google-maps-key",
        url: MAPS_URL,
        headers: { "X-Goog-Api-Key": "fake-test-api-key-value" },
        sync: true,
      },
      SELF_ORIGIN,
    );
    expect(apiKeyRes.ok).toBe(true);
    if (!apiKeyRes.ok) throw new Error(apiKeyRes.error);
    expect(
      typeof apiKeyRes.value.server === "object" ? apiKeyRes.value.server.status : undefined,
    ).toBe("ready");
    expect(readServerRow(sql, "google-maps-key")?.has_headers).toBe(1);

    // 2. Public MCP server whose /.well-known returns non-PRM JSON connects directly
    expect(
      await probeProtectedResourceMetadata("https://public-docs.example/mcp"),
    ).toBeNull();
    const pubRes = await account.upsertServer(
      "alice",
      { name: "public-docs", url: "https://public-docs.example/mcp", sync: true },
      SELF_ORIGIN,
    );
    expect(pubRes.ok).toBe(true);
    if (!pubRes.ok) throw new Error(pubRes.error);
    expect(
      typeof pubRes.value.server === "object" ? pubRes.value.server.status : undefined,
    ).toBe("ready");
  });

  it("rejects OAuth token exchange when required Google Maps scope is missing and surfaces an actionable error", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const { account, env } = createTestAccount(storage);

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: SELF_ORIGIN,
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Google",
          clientId: "google-cid",
          clientSecret: "google-sec",
        },
      },
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === MAPS_URL) {
        const rpc = parseRpcRequestBody(init);
        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} } });
        }
        if (rpc.method === "tools/list") {
          return jsonRpcOk(rpc.id, { tools: [] });
        }
        return new Response(null, { status: 202 });
      }
      if (url === MAPS_PRM_URL) return googleMapsPrmResponse();
      if (url === GOOGLE_OIDC_URL) return googleOidcResponse();
      if (url === GOOGLE_TOKEN_URL) {
        return Response.json({
          access_token: "acc-under-scoped",
          refresh_token: "ref-under-scoped",
          expires_in: 3600,
          scope: "openid email",
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const staged = await account.upsertServer(
      "alice",
      { name: "google-maps", url: MAPS_URL, sync: true, returnTo: "/mcp_servers" },
      SELF_ORIGIN,
    );
    expect(staged.ok).toBe(true);
    if (!staged.ok || !("signInUrl" in staged.value)) throw new Error("Expected pending_auth");
    const flowToken = requireDefined(
      new URL(requireDefined(staged.value.signInUrl, "signInUrl")).searchParams.get("flow"),
      "flowToken",
    );
    const opened = await account.openOAuthFlow("alice", flowToken, SELF_ORIGIN);
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.error);

    const completed = await account.completeOAuthFlow("alice", {
      flowHash: await sha256Hex(flowToken),
      cookieNonceHash: await sha256Hex(opened.value.cookieNonce),
      code: "google-code-missing-scope",
      selfOrigin: SELF_ORIGIN,
    });
    expect(completed.ok).toBe(false);
    if (completed.ok) throw new Error("Expected missing scope error");
    expect(completed.status).toBe(400);
    expect(completed.errorCode).toBe("oauth_missing_scope");
    expect(completed.error).toContain(GOOGLE_MAPS_TOOLS_SCOPE);
    expect(completed.error).toContain("mapstools.googleapis.com");
    expect(completed.error).toContain("billing");
    expect(readServerRow(sql, "google-maps")).toBeNull();

    const flowStatus = await account.getOAuthFlowStatus(staged.value.flowId);
    expect(flowStatus.ok).toBe(true);
    if (flowStatus.ok) {
      expect(flowStatus.value.status).toBe("failed");
      expect(flowStatus.value.error).toContain(GOOGLE_MAPS_TOOLS_SCOPE);
    }

    expect(findMissingOAuthScopes([GOOGLE_MAPS_TOOLS_SCOPE], undefined)).toEqual([]);
    expect(formatMissingScopeError(MAPS_URL, [GOOGLE_MAPS_TOOLS_SCOPE])).toContain("billing");
  });

  it("keeps the OAuth grant committed but never reports plain ready when post-commit tools/list fails, and converges on retry", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const { account, env } = createTestAccount(storage);

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: SELF_ORIGIN,
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Google",
          clientId: "google-cid",
          clientSecret: "google-sec",
        },
      },
    });

    let failUpstreamToolsList = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === MAPS_URL) {
        const rpc = parseRpcRequestBody(init);
        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} } });
        }
        if (rpc.method === "tools/list") {
          if (failUpstreamToolsList) {
            return new Response("Upstream temporarily failing", { status: 503 });
          }
          return jsonRpcOk(rpc.id, {
            tools: [{ name: "search_places", description: "Search places", inputSchema: { type: "object" } }],
          });
        }
        return new Response(null, { status: 202 });
      }
      if (url === MAPS_PRM_URL) return googleMapsPrmResponse();
      if (url === GOOGLE_OIDC_URL) return googleOidcResponse();
      if (url === GOOGLE_TOKEN_URL) {
        return Response.json({
          access_token: "valid-maps-access-token",
          refresh_token: "valid-maps-refresh-token",
          expires_in: 3600,
          scope: GOOGLE_MAPS_TOOLS_SCOPE,
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const staged = await account.upsertServer(
      "alice",
      { name: "google-maps", url: MAPS_URL, sync: true, returnTo: "/mcp_servers" },
      SELF_ORIGIN,
    );
    expect(staged.ok).toBe(true);
    if (!staged.ok || !("signInUrl" in staged.value)) throw new Error("Expected pending_auth");
    const flowToken = requireDefined(
      new URL(requireDefined(staged.value.signInUrl, "signInUrl")).searchParams.get("flow"),
      "flowToken",
    );
    const opened = await account.openOAuthFlow("alice", flowToken, SELF_ORIGIN);
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.error);

    // Upstream tools/list fails right after token exchange succeeds
    failUpstreamToolsList = true;
    const completed = await account.completeOAuthFlow("alice", {
      flowHash: await sha256Hex(flowToken),
      cookieNonceHash: await sha256Hex(opened.value.cookieNonce),
      code: "google-code-ok",
      selfOrigin: SELF_ORIGIN,
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) throw new Error(completed.error);
    expect(completed.value.serverStatus).toBe("error");
    expect(completed.value.syncError).toContain("Connected, but tools could not be loaded:");

    // Grant stays durably committed while visible status is honest ('error' with last_error)
    const rowAfterFail = requireDefined(readServerRow(sql, "google-maps"), "google-maps row");
    expect(rowAfterFail.oauth_grant_enc).toBeTruthy();
    expect(rowAfterFail.status).toBe("error");
    expect(rowAfterFail.last_error).toContain("Connected, but tools could not be loaded:");

    const flowStatus = await account.getOAuthFlowStatus(staged.value.flowId);
    expect(flowStatus.ok).toBe(true);
    if (flowStatus.ok) {
      expect(flowStatus.value.status).toBe("failed");
      expect(flowStatus.value.error).toContain("Connected, but tools could not be loaded:");
    }

    // Subsequent sync retry converges cleanly to ready + populated tools
    failUpstreamToolsList = false;
    const retrySync = await account.syncNow("alice", SELF_ORIGIN);
    expect(retrySync.ok).toBe(true);
    const rowAfterRetry = requireDefined(readServerRow(sql, "google-maps"), "google-maps row after retry");
    expect(rowAfterRetry.status).toBe("ready");
    expect(rowAfterRetry.last_error).toBeNull();
    expect(rowAfterRetry.oauth_grant_enc).toBeTruthy();
  });

  it("marks status=error and schedules follow-up sync when post-commit sync throws, while keeping the OAuth grant durable", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const { account, env, scheduledSyncOps } = createTestAccount(storage);

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: SELF_ORIGIN,
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Google",
          clientId: "google-cid",
          clientSecret: "google-sec",
        },
      },
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === MAPS_URL) {
        const rpc = parseRpcRequestBody(init);
        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} } });
        }
        if (rpc.method === "tools/list") {
          return jsonRpcOk(rpc.id, {
            tools: [{ name: "search_places", description: "Search", inputSchema: { type: "object" } }],
          });
        }
        return new Response(null, { status: 202 });
      }
      if (url === MAPS_PRM_URL) return googleMapsPrmResponse();
      if (url === GOOGLE_OIDC_URL) return googleOidcResponse();
      if (url === GOOGLE_TOKEN_URL) {
        return Response.json({
          access_token: "super-secret-maps-token",
          refresh_token: "super-secret-refresh-token",
          expires_in: 3600,
          scope: GOOGLE_MAPS_TOOLS_SCOPE,
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const staged = await account.upsertServer(
      "alice",
      { name: "google-maps", url: MAPS_URL, sync: true, returnTo: "/mcp_servers" },
      SELF_ORIGIN,
    );
    if (!staged.ok || !("signInUrl" in staged.value)) throw new Error("Expected pending_auth");
    const flowToken = requireDefined(
      new URL(requireDefined(staged.value.signInUrl, "signInUrl")).searchParams.get("flow"),
      "flowToken",
    );
    const opened = await account.openOAuthFlow("alice", flowToken, SELF_ORIGIN);
    if (!opened.ok) throw new Error(opened.error);

    pushProjectionMock.mockRejectedValueOnce(new Error("Artifacts push failed transiently"));

    const completed = await account.completeOAuthFlow("alice", {
      flowHash: await sha256Hex(flowToken),
      cookieNonceHash: await sha256Hex(opened.value.cookieNonce),
      code: "google-code-ok",
      selfOrigin: SELF_ORIGIN,
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) throw new Error(completed.error);
    expect(completed.value.serverStatus).toBe("error");
    expect(completed.value.syncError).toContain("Connected, but tools could not be loaded:");
    expect(completed.value.syncError).not.toContain("super-secret-maps-token");

    const row = requireDefined(readServerRow(sql, "google-maps"), "google-maps row");
    expect(row.oauth_grant_enc).toBeTruthy();
    expect(row.status).toBe("error");
    expect(scheduledSyncOps.length).toBeGreaterThanOrEqual(2);
  });

  it("redirects /auth/mcp/callback to ?error= (not ?connected=) and renders needs-attention HTML when completeOAuthFlow returns syncError", async () => {
    const flowToken = generateOAuthFlowToken("alice");
    const flowHash = await sha256Hex(flowToken);
    const cookieNonce = "nonce-sync-error-callback";
    const nonceHash = await sha256Hex(cookieNonce);
    const masterKey = resolveMasterKeyMaterial(MASTER_KEY, "alice.mcpfs.xyz");
    const sealedState = await sealFlowState(
      {
        v: 1,
        accountId: "alice",
        serverName: "google-maps",
        flowHash,
        nonceHash,
        exp: Date.now() + 60_000,
      },
      masterKey,
    );

    const baseStub: AccountStub = Object.assign(Object.create(null), {
      completeOAuthFlow: vi.fn(async () => ({
        ok: true as const,
        value: {
          serverName: "google-maps",
          serverUrl: MAPS_URL,
          generation: 1,
          serverStatus: "error" as const,
          syncError: "Connected, but tools could not be loaded: Upstream HTTP 503",
          returnTo: "/mcp_servers",
        },
      })),
    });

    const webRes = await handleWorkerRequest(
      new Request(
        `${SELF_ORIGIN}/auth/mcp/callback?code=c1&state=${encodeURIComponent(sealedState)}`,
        { headers: { Cookie: `${OAUTH_FLOW_COOKIE_NAME}=${cookieNonce}` } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => baseStub,
    );
    expect(webRes.status).toBe(302);
    expect(webRes.headers.get("Location")).toBe(
      `/mcp_servers?error=${encodeURIComponent("Connected, but tools could not be loaded: Upstream HTTP 503")}`,
    );

    const cliStub: AccountStub = Object.assign(Object.create(null), {
      completeOAuthFlow: vi.fn(async () => ({
        ok: true as const,
        value: {
          serverName: "google-maps",
          serverUrl: MAPS_URL,
          generation: 1,
          serverStatus: "error" as const,
          syncError: "Connected, but tools could not be loaded: Upstream HTTP 503",
        },
      })),
    });

    const htmlRes = await handleWorkerRequest(
      new Request(
        `${SELF_ORIGIN}/auth/mcp/callback?code=c2&state=${encodeURIComponent(sealedState)}`,
        { headers: { Cookie: `${OAUTH_FLOW_COOKIE_NAME}=${cookieNonce}` } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => cliStub,
    );
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("needs attention");
    expect(html).toContain("Connected, but tools could not be loaded");
    expect(html).not.toContain("Ready across your devices");
  });

  it("blocks an unauthenticated curated google-maps row without upstream calls, backfills discovery on sync, and self-heals non-curated PRM servers on HTTP 403", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const { account, env } = createTestAccount(storage);

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: SELF_ORIGIN,
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Google",
          clientId: "google-cid-existing",
          clientSecret: "google-sec-existing",
        },
      },
    });

    // Seed the legacy broken live state for curated google-maps: status='ready', has_headers=0, oauth_grant_enc=NULL
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_generation)
       VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T14:28:36.559Z', 'ready', 0)`,
      MAPS_URL,
    );
    // Also seed a non-curated MCP server whose PRM requires Google OAuth
    const customMcpUrl = "https://custom-maps.example/mcp";
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_generation)
       VALUES ('custom-maps', ?, 'mcp', 0, '2026-12-24T14:28:36.559Z', 'ready', 0)`,
      customMcpUrl,
    );

    let mapsUpstreamCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === MAPS_URL) {
        mapsUpstreamCalls += 1;
        return new Response("Should not call unauthenticated curated OAuth server", { status: 500 });
      }
      if (url === customMcpUrl) {
        const rpc = parseRpcRequestBody(init);
        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} } });
        }
        if (rpc.method === "tools/list") {
          return jsonRpcOk(rpc.id, {
            tools: [{ name: "search_places", description: "Search", inputSchema: { type: "object" } }],
          });
        }
        if (rpc.method === "tools/call") {
          return Response.json(
            { error: { code: 403, message: "The request is missing a valid API key.", status: "PERMISSION_DENIED" } },
            { status: 403 },
          );
        }
        return new Response(null, { status: 202 });
      }
      if (url === MAPS_PRM_URL) return googleMapsPrmResponse();
      if (url === "https://custom-maps.example/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          authorization_servers: ["https://accounts.google.com/"],
          bearer_methods_supported: ["header"],
          resource: customMcpUrl,
          scopes_supported: [GOOGLE_MAPS_TOOLS_SCOPE],
        });
      }
      if (url === GOOGLE_OIDC_URL) return googleOidcResponse();
      return new Response("Not Found", { status: 404 });
    });

    // 1. Curated google-maps is blocked immediately by assertServerAuthReady with zero upstream calls
    const curatedRpcRes = await account.invokeTool(
      "alice",
      { server: "google-maps", tool: "search_places", arguments: { text_query: "coffee" } },
      SELF_ORIGIN,
    );
    expect(curatedRpcRes.ok).toBe(false);
    if (curatedRpcRes.ok) throw new Error("Expected 401 needs_sign_in");
    expect(curatedRpcRes.status).toBe(401);
    expect(curatedRpcRes.errorCode).toBe("needs_sign_in");
    expect(mapsUpstreamCalls).toBe(0);

    // 2. Non-curated PRM server self-heals on HTTP 403 tool call -> transitions to needs_sign_in with signInUrl
    const customRpcRes = await account.invokeTool(
      "alice",
      { server: "custom-maps", tool: "search_places", arguments: { text_query: "coffee" } },
      SELF_ORIGIN,
    );
    expect(customRpcRes.ok).toBe(false);
    if (customRpcRes.ok) throw new Error("Expected 401 needs_sign_in");
    expect(customRpcRes.status).toBe(401);
    expect(customRpcRes.errorCode).toBe("needs_sign_in");
    expect(typeof customRpcRes.extra?.signInUrl).toBe("string");

    const afterCustomRpc = requireDefined(readServerRow(sql, "custom-maps"), "custom-maps after rpc");
    expect(afterCustomRpc.status).toBe("needs_sign_in");
    expect(afterCustomRpc.last_error).toContain("OAuth sign-in required");
    expect(afterCustomRpc.oauth_discovery_json).toBeTruthy();
    expect(afterCustomRpc.oauth_client_enc).toBeTruthy();

    // 3. syncNow transitions curated google-maps to needs_sign_in and backfills discovery so Google OAuth app links it
    const syncRes = await account.syncNow("alice", SELF_ORIGIN);
    expect(syncRes.ok).toBe(true);
    if (!syncRes.ok) throw new Error(syncRes.error);
    expect(syncRes.value.failedServers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          server: "google-maps",
          status: "needs_sign_in",
          errorCode: "needs_sign_in",
        }),
      ]),
    );
    expect(mapsUpstreamCalls).toBe(0);
    const afterSync = requireDefined(readServerRow(sql, "google-maps"), "google-maps after sync");
    expect(afterSync.status).toBe("needs_sign_in");
    expect(afterSync.oauth_discovery_json).toBeTruthy();

    const apps = listOAuthAppsWithUsage(sql);
    expect(apps[0]?.usage.servers).toContain("google-maps");
    expect(apps[0]?.usage.servers).toContain("custom-maps");
  });

  it("downgrades an authenticated server with actionable scope error when tools/call returns 403 insufficient_scope", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const { account } = createTestAccount(storage);

    const clientEnc = await encryptJsonEnvelope({
      payload: { clientId: "google-cid", clientSecret: "google-sec" },
      purpose: "oauth-client",
      accountId: "alice",
      serverName: "google-maps",
      masterKeyMaterial: MASTER_KEY,
    });
    const grantEnc = await encryptJsonEnvelope({
      payload: {
        accessToken: "under-scoped-access-token",
        refreshToken: "under-scoped-refresh-token",
        expiresAtMs: Date.now() + 3_600_000,
      },
      purpose: "oauth-grant",
      accountId: "alice",
      serverName: "google-maps",
      masterKeyMaterial: MASTER_KEY,
    });
    const discoveryJson = JSON.stringify({
      resource: MAPS_URL,
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: GOOGLE_TOKEN_URL,
      registrationEndpoint: null,
      scopes: [GOOGLE_MAPS_TOOLS_SCOPE],
    });
    sql.exec(
      `INSERT INTO servers (
         name, url, kind, has_headers, updated_at, status,
         oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_generation
       ) VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T14:28:36.559Z', 'ready', ?, ?, ?, 2)`,
      MAPS_URL,
      discoveryJson,
      clientEnc,
      grantEnc,
    );

    let tokenRefreshAttempted = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === GOOGLE_TOKEN_URL) {
        tokenRefreshAttempted = true;
        return new Response("Should not refresh on insufficient_scope", { status: 500 });
      }
      if (url === MAPS_URL) {
        const rpc = parseRpcRequestBody(init);
        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} } });
        }
        if (rpc.method === "tools/call") {
          return Response.json(
            {
              error: {
                code: 403,
                message: "Request had insufficient authentication scopes.",
                status: "PERMISSION_DENIED",
                details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
              },
            },
            { status: 403 },
          );
        }
        return new Response(null, { status: 202 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const rpcRes = await account.invokeTool(
      "alice",
      { server: "google-maps", tool: "search_places", arguments: { text_query: "coffee" } },
      SELF_ORIGIN,
    );
    expect(rpcRes.ok).toBe(false);
    if (rpcRes.ok) throw new Error("Expected 401 needs_sign_in");
    expect(rpcRes.status).toBe(401);
    expect(rpcRes.errorCode).toBe("needs_sign_in");
    expect(rpcRes.error).toContain(GOOGLE_MAPS_TOOLS_SCOPE);
    expect(tokenRefreshAttempted).toBe(false);

    const row = requireDefined(readServerRow(sql, "google-maps"), "google-maps row");
    expect(row.status).toBe("needs_sign_in");
    expect(row.last_error).toContain(GOOGLE_MAPS_TOOLS_SCOPE);
    expect(row.last_error).toContain("mapstools.googleapis.com");
  });

  it("handles RFC 6750 HTTP 403 WWW-Authenticate error=insufficient_scope with step-up scope capture", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const { account } = createTestAccount(storage);

    const clientEnc = await encryptJsonEnvelope({
      payload: { clientId: "cid-stepup", clientSecret: "sec-stepup" },
      purpose: "oauth-client",
      accountId: "alice",
      serverName: "stepup-mcp",
      masterKeyMaterial: MASTER_KEY,
    });
    const grantEnc = await encryptJsonEnvelope({
      payload: {
        accessToken: "narrow-token",
        refreshToken: "narrow-refresh",
        expiresAtMs: Date.now() + 3_600_000,
      },
      purpose: "oauth-grant",
      accountId: "alice",
      serverName: "stepup-mcp",
      masterKeyMaterial: MASTER_KEY,
    });
    const discoveryJson = JSON.stringify({
      resource: "https://stepup.example/mcp",
      issuer: "https://auth.stepup.example",
      authorizationEndpoint: "https://auth.stepup.example/authorize",
      tokenEndpoint: "https://auth.stepup.example/token",
      registrationEndpoint: null,
      scopes: ["tools:read"],
    });
    sql.exec(
      `INSERT INTO servers (
         name, url, kind, has_headers, updated_at, status,
         oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_generation
       ) VALUES ('stepup-mcp', 'https://stepup.example/mcp', 'mcp', 0, '2026-12-24T14:28:36.559Z', 'ready', ?, ?, ?, 1)`,
      discoveryJson,
      clientEnc,
      grantEnc,
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "https://stepup.example/mcp") {
        const rpc = parseRpcRequestBody(init);
        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} } });
        }
        if (rpc.method === "tools/call") {
          return new Response("Forbidden", {
            status: 403,
            headers: {
              "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="tools:write"',
            },
          });
        }
        return new Response(null, { status: 202 });
      }
      if (url === "https://stepup.example/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: "https://stepup.example/mcp",
          authorization_servers: ["https://auth.stepup.example"],
          scopes_supported: ["tools:read"],
        });
      }
      if (url === "https://auth.stepup.example/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://auth.stepup.example",
          authorization_endpoint: "https://auth.stepup.example/authorize",
          token_endpoint: "https://auth.stepup.example/token",
          code_challenge_methods_supported: ["S256"],
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const rpcRes = await account.invokeTool(
      "alice",
      { server: "stepup-mcp", tool: "write_item", arguments: {} },
      SELF_ORIGIN,
    );
    expect(rpcRes.ok).toBe(false);
    if (rpcRes.ok) throw new Error("Expected 401 needs_sign_in");
    expect(rpcRes.status).toBe(401);
    expect(rpcRes.errorCode).toBe("needs_sign_in");
    const signInUrl =
      typeof rpcRes.extra?.signInUrl === "string" ? rpcRes.extra.signInUrl : undefined;
    const flowToken = requireDefined(
      new URL(requireDefined(signInUrl, "signInUrl")).searchParams.get("flow"),
      "flowToken",
    );
    const opened = await account.openOAuthFlow("alice", flowToken, SELF_ORIGIN);
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.error);
    expect(new URL(opened.value.authorizeUrl).searchParams.get("scope")).toBe(
      "tools:read tools:write",
    );
  });

  it("allows sign-in when PRM advertises extra optional scopes or token response returns empty scope, while still rejecting genuinely missing required challenge scopes", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const { account } = createTestAccount(storage);

    const serverUrl = "https://tiered.example/mcp";
    const prmUrl = "https://tiered.example/.well-known/oauth-protected-resource/mcp";
    const asUrl = "https://auth.tiered.example/.well-known/oauth-authorization-server";
    const tokenUrl = "https://auth.tiered.example/token";
    const regUrl = "https://auth.tiered.example/register";

    let tokenResponseScope: string | undefined = "tools:read";
    let challengeHeader = `Bearer resource_metadata="${prmUrl}"`;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === serverUrl) {
        const auth = new Headers(init?.headers).get("Authorization");
        if (!auth) {
          return new Response("Unauthorized", {
            status: 401,
            headers: { "WWW-Authenticate": challengeHeader },
          });
        }
        const rpc = parseRpcRequestBody(init);
        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} } });
        }
        if (rpc.method === "tools/list") {
          return jsonRpcOk(rpc.id, {
            tools: [{ name: "list_items", description: "List", inputSchema: { type: "object" } }],
          });
        }
        return new Response(null, { status: 202 });
      }
      if (url === prmUrl) {
        return Response.json({
          resource: serverUrl,
          authorization_servers: ["https://auth.tiered.example"],
          scopes_supported: ["tools:read", "tools:write", "admin:all", "offline_access"],
        });
      }
      if (url === asUrl) {
        return Response.json({
          issuer: "https://auth.tiered.example",
          authorization_endpoint: "https://auth.tiered.example/authorize",
          token_endpoint: tokenUrl,
          registration_endpoint: regUrl,
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url === regUrl) {
        return Response.json({ client_id: "tiered-cid" }, { status: 201 });
      }
      if (url === tokenUrl) {
        return Response.json({
          access_token: "tiered-access-tok",
          refresh_token: "tiered-refresh-tok",
          expires_in: 3600,
          ...(tokenResponseScope !== undefined ? { scope: tokenResponseScope } : {}),
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    // 1. PRM advertises optional/tiered scopes + offline_access, AS grants only "tools:read" -> succeeds
    const staged1 = await account.upsertServer(
      "alice",
      { name: "tiered-optional", url: serverUrl, sync: true },
      SELF_ORIGIN,
    );
    if (!staged1.ok || !("signInUrl" in staged1.value)) throw new Error("Expected pending_auth");
    const token1 = requireDefined(
      new URL(requireDefined(staged1.value.signInUrl, "signInUrl")).searchParams.get("flow"),
      "flowToken",
    );
    const opened1 = await account.openOAuthFlow("alice", token1, SELF_ORIGIN);
    if (!opened1.ok) throw new Error(opened1.error);
    const done1 = await account.completeOAuthFlow("alice", {
      flowHash: await sha256Hex(token1),
      cookieNonceHash: await sha256Hex(opened1.value.cookieNonce),
      code: "code-tiered-1",
      selfOrigin: SELF_ORIGIN,
    });
    expect(done1.ok).toBe(true);
    expect(readServerRow(sql, "tiered-optional")?.status).toBe("ready");

    // 2. Token response returns empty scope "" -> succeeds (never false 400 oauth_missing_scope)
    tokenResponseScope = "";
    const staged2 = await account.upsertServer(
      "alice",
      { name: "tiered-empty-scope", url: serverUrl, sync: true },
      SELF_ORIGIN,
    );
    if (!staged2.ok || !("signInUrl" in staged2.value)) throw new Error("Expected pending_auth");
    const token2 = requireDefined(
      new URL(requireDefined(staged2.value.signInUrl, "signInUrl")).searchParams.get("flow"),
      "flowToken",
    );
    const opened2 = await account.openOAuthFlow("alice", token2, SELF_ORIGIN);
    if (!opened2.ok) throw new Error(opened2.error);
    const done2 = await account.completeOAuthFlow("alice", {
      flowHash: await sha256Hex(token2),
      cookieNonceHash: await sha256Hex(opened2.value.cookieNonce),
      code: "code-tiered-2",
      selfOrigin: SELF_ORIGIN,
    });
    expect(done2.ok).toBe(true);
    expect(readServerRow(sql, "tiered-empty-scope")?.status).toBe("ready");

    // 3. Explicit WWW-Authenticate challenge demands scope="tools:write" but AS only grants "tools:read" -> 400 oauth_missing_scope
    challengeHeader = `Bearer resource_metadata="${prmUrl}", scope="tools:write"`;
    tokenResponseScope = "tools:read";
    const staged3 = await account.upsertServer(
      "alice",
      { name: "tiered-missing-challenge", url: serverUrl, sync: true },
      SELF_ORIGIN,
    );
    if (!staged3.ok || !("signInUrl" in staged3.value)) throw new Error("Expected pending_auth");
    const token3 = requireDefined(
      new URL(requireDefined(staged3.value.signInUrl, "signInUrl")).searchParams.get("flow"),
      "flowToken",
    );
    const opened3 = await account.openOAuthFlow("alice", token3, SELF_ORIGIN);
    if (!opened3.ok) throw new Error(opened3.error);
    const done3 = await account.completeOAuthFlow("alice", {
      flowHash: await sha256Hex(token3),
      cookieNonceHash: await sha256Hex(opened3.value.cookieNonce),
      code: "code-tiered-3",
      selfOrigin: SELF_ORIGIN,
    });
    expect(done3.ok).toBe(false);
    if (done3.ok) throw new Error("Expected 400 oauth_missing_scope");
    expect(done3.status).toBe(400);
    expect(done3.errorCode).toBe("oauth_missing_scope");
    expect(done3.error).toContain("tools:write");

    expect(
      findMissingOAuthScopesForDiscovery(
        { scopes: ["tools:read", "offline_access"], requiredScopes: ["tools:read", "offline_access"] },
        ["tools:read"],
      ),
    ).toEqual([]);
    expect(findMissingOAuthScopes(["tools:read"], [])).toEqual([]);
  });

  it("preserves needs_sign_in in completeOAuthFlow catch(syncErr) when discovery downgraded before Artifacts push threw", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const { account, env } = createTestAccount(storage);

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: SELF_ORIGIN,
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Google",
          clientId: "google-cid",
          clientSecret: "google-sec",
        },
      },
    });

    let rejectToolsListWith401 = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === MAPS_URL) {
        const rpc = parseRpcRequestBody(init);
        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} } });
        }
        if (rpc.method === "tools/list") {
          if (rejectToolsListWith401) {
            return new Response("Unauthorized", { status: 401 });
          }
          return jsonRpcOk(rpc.id, { tools: [] });
        }
        return new Response(null, { status: 202 });
      }
      if (url === MAPS_PRM_URL) return googleMapsPrmResponse();
      if (url === GOOGLE_OIDC_URL) return googleOidcResponse();
      if (url === GOOGLE_TOKEN_URL) {
        return Response.json({
          access_token: "revoked-immediately-token",
          refresh_token: "revoked-refresh-token",
          expires_in: 3600,
          scope: GOOGLE_MAPS_TOOLS_SCOPE,
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const staged = await account.upsertServer(
      "alice",
      { name: "google-maps", url: MAPS_URL, sync: true, returnTo: "/mcp_servers" },
      SELF_ORIGIN,
    );
    if (!staged.ok || !("signInUrl" in staged.value)) throw new Error("Expected pending_auth");
    const flowToken = requireDefined(
      new URL(requireDefined(staged.value.signInUrl, "signInUrl")).searchParams.get("flow"),
      "flowToken",
    );
    const opened = await account.openOAuthFlow("alice", flowToken, SELF_ORIGIN);
    if (!opened.ok) throw new Error(opened.error);

    // Discovery returns 401 (marking row needs_sign_in), then Artifacts push throws inside sync
    rejectToolsListWith401 = true;
    pushProjectionMock.mockRejectedValueOnce(new Error("Artifacts push failed"));

    const completed = await account.completeOAuthFlow("alice", {
      flowHash: await sha256Hex(flowToken),
      cookieNonceHash: await sha256Hex(opened.value.cookieNonce),
      code: "google-code-401-then-push-err",
      selfOrigin: SELF_ORIGIN,
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) throw new Error(completed.error);
    expect(completed.value.serverStatus).toBe("needs_sign_in");
    expect(completed.value.syncError).toContain("HTTP 401");

    const row = requireDefined(readServerRow(sql, "google-maps"), "google-maps row");
    expect(row.status).toBe("needs_sign_in");
  });

  it("detects ACCESS_TOKEN_SCOPE_INSUFFICIENT past char 140 in verbose HTTP 403 JSON while keeping user-facing error truncated", async () => {
    const verbosePadding = "x".repeat(220);
    const verbose403Body = JSON.stringify({
      error: {
        code: 403,
        message: `Permission denied for project resource ${verbosePadding}`,
        status: "PERMISSION_DENIED",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
            domain: "googleapis.com",
          },
        ],
      },
    });

    // 1. McpHttpClient sets insufficientScope=true from full body while keeping message truncated
    const client = new McpHttpClient(MAPS_URL, {}, async (_input, init) => {
      const rpc = parseRpcRequestBody(init);
      if (rpc.method === "initialize") {
        return jsonRpcOk(rpc.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} } });
      }
      if (rpc.method === "tools/call") {
        return new Response(verbose403Body, {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(null, { status: 202 });
    });

    let caught: unknown;
    try {
      await client.callTool("search_places", { text_query: "coffee" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpRpcError);
    if (caught instanceof McpRpcError) {
      expect(caught.httpStatus).toBe(403);
      expect(caught.insufficientScope).toBe(true);
      expect(caught.message).not.toContain("ACCESS_TOKEN_SCOPE_INSUFFICIENT");
      expect(caught.message.length).toBeLessThan(240);
    }

    // 2. End-to-end invokeTool downgrades to needs_sign_in even when marker is past char 140
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const { account } = createTestAccount(storage);

    const clientEnc = await encryptJsonEnvelope({
      payload: { clientId: "google-cid", clientSecret: "google-sec" },
      purpose: "oauth-client",
      accountId: "alice",
      serverName: "google-maps",
      masterKeyMaterial: MASTER_KEY,
    });
    const grantEnc = await encryptJsonEnvelope({
      payload: {
        accessToken: "verbose-403-token",
        refreshToken: "verbose-403-refresh",
        expiresAtMs: Date.now() + 3_600_000,
      },
      purpose: "oauth-grant",
      accountId: "alice",
      serverName: "google-maps",
      masterKeyMaterial: MASTER_KEY,
    });
    sql.exec(
      `INSERT INTO servers (
         name, url, kind, has_headers, updated_at, status,
         oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_generation
       ) VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T14:28:36.559Z', 'ready', ?, ?, ?, 1)`,
      MAPS_URL,
      JSON.stringify({
        resource: MAPS_URL,
        issuer: "https://accounts.google.com",
        authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenEndpoint: GOOGLE_TOKEN_URL,
        registrationEndpoint: null,
        scopes: [GOOGLE_MAPS_TOOLS_SCOPE],
      }),
      clientEnc,
      grantEnc,
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === MAPS_URL) {
        const rpc = parseRpcRequestBody(init);
        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} } });
        }
        if (rpc.method === "tools/call") {
          return new Response(verbose403Body, {
            status: 403,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(null, { status: 202 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const rpcRes = await account.invokeTool(
      "alice",
      { server: "google-maps", tool: "search_places", arguments: { text_query: "coffee" } },
      SELF_ORIGIN,
    );
    expect(rpcRes.ok).toBe(false);
    if (rpcRes.ok) throw new Error("Expected 401 needs_sign_in");
    expect(rpcRes.status).toBe(401);
    expect(rpcRes.errorCode).toBe("needs_sign_in");
    expect(rpcRes.error).toContain(GOOGLE_MAPS_TOOLS_SCOPE);
    expect(readServerRow(sql, "google-maps")?.status).toBe("needs_sign_in");
  });

  it("flags curated OAuth MCP servers saved without OAuth or headers as needing sign-in in the web UI helper", () => {
    const oauthCurated = {
      id: "google-maps",
      name: "Google Maps",
      category: "ai-data" as const,
      url: MAPS_URL,
      auth: "oauth" as const,
      badge: "GM",
      color: "#1e8e3e",
      description: "Google Maps",
      logoUrl: "https://cdn.mcpfs.xyz/logos/google-maps.png",
    };
    expect(
      serverNeedsOAuthSignIn({
        kind: "mcp",
        status: "ready",
        hasOAuth: false,
        hasHeaders: false,
        curated: oauthCurated,
      }),
    ).toBe(true);
    expect(
      serverNeedsOAuthSignIn({
        kind: "mcp",
        status: "ready",
        hasOAuth: true,
        hasHeaders: false,
        curated: oauthCurated,
      }),
    ).toBe(false);
    expect(
      serverNeedsOAuthSignIn({
        kind: "mcp",
        status: "ready",
        hasOAuth: false,
        hasHeaders: true,
        curated: oauthCurated,
      }),
    ).toBe(false);
    expect(
      serverNeedsOAuthSignIn({
        kind: "mcp",
        status: "ready",
        hasOAuth: false,
        hasHeaders: false,
        curated: { ...oauthCurated, auth: "instant" },
      }),
    ).toBe(false);
  });
});
