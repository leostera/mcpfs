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

import { readScope, useSingleScopeFixture } from "./single-scope-fixture";
import { Account } from "../../src/account-do";
import {
  stagePendingConnectorOAuthServer,
  stagePendingOAuthServer,
} from "../../src/account/oauth-flow";
import {
  ensureAccountMetaRow,
  ensureAccountSchema,
  readOAuthFlowRow,
  readPendingOAuthServerByFlowHash,
  toPublicServerInfo,
  readServerRow,
  type SqlExecLike,
} from "../../src/account/store";
import { CONNECTOR_OAUTH_COOKIE_NAME } from "../../src/connectors/oauth";
import { buildValidatedConnectorConfig } from "../../src/connectors/registry";
import { handleWorkerRequest, type AccountStub } from "../../src/index";
import { OAUTH_FLOW_COOKIE_NAME, sealFlowState } from "../../src/mcp-oauth";
import { encryptJsonEnvelope, sha256Hex } from "../../src/secrets";
import { AsyncMutex } from "../../src/sync-lock";
import { HttpError, type DiscoveredServer } from "../../src/types";

const MASTER_KEY = "test-master-key-for-oauth-callback-idempotency-0123456789";
const SELF_ORIGIN = "https://alice.mcpfs.xyz";

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

function requireDefined<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function createSqliteStorage(options?: {
  readonly skipEnsure?: boolean;
  readonly onBeforeSelectOAuthFlow?: (db: DatabaseSync, count: number) => void;
}): {
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
} {
  const db = new DatabaseSync(":memory:");
  let oauthFlowSelectCount = 0;
  const sqlImpl: SqlExecLike = {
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
      if (trimmed.includes("FROM oauth_flows WHERE flow_hash = ?")) {
        oauthFlowSelectCount += 1;
        options?.onBeforeSelectOAuthFlow?.(db, oauthFlowSelectCount);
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

  if (!options?.skipEnsure) {
    ensureAccountSchema(sqlImpl);
  }

  const storageObj = {
    sql: sqlImpl,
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
  const storage: DurableObjectStorage = Object.assign(Object.create(null), storageObj);
  return {
    storage,
    sql: storage.sql,
  };
}

function createTestAccountHarness(options?: {
  readonly syncStarted?: Deferred;
  readonly syncGate?: Deferred;
  readonly discoveredToolsCount?: number;
  readonly onBeforeSelectOAuthFlow?: (db: DatabaseSync, count: number) => void;
  readonly onRefreshOAuthGrantsAlarm?: (atMs: number) => Promise<void>;
}): {
  readonly account: Account;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  readonly stub: AccountStub;
  readonly getSyncCalls: () => number;
} {
  const { storage, sql } = createSqliteStorage(
    options?.onBeforeSelectOAuthFlow
      ? { onBeforeSelectOAuthFlow: options.onBeforeSelectOAuthFlow }
      : undefined,
  );
  const env = { MCPFS_MASTER_KEY: MASTER_KEY };
  const noopAlarm = Object.assign(async () => undefined, { cancel: async () => undefined });
  const refreshAlarm = options?.onRefreshOAuthGrantsAlarm
    ? Object.assign(options.onRefreshOAuthGrantsAlarm, { cancel: async () => undefined })
    : noopAlarm;
  let syncCalls = 0;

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
        syncServers: async () => undefined,
      },
      alarms: {
        pruneExpiredSessions: noopAlarm,
        refreshOAuthGrants: refreshAlarm,
        pruneAuditLog: noopAlarm,
        prunePendingOAuth: noopAlarm,
        deliverEventWebhooks: noopAlarm,
      },
      refreshing: new Map(),
      completingOAuthFlows: new Map(),
    },
    executeSyncSerialized: async (
      _userId: string,
      _origin: string,
      _attempt = 0,
      onDiscovered?: (discovered: readonly DiscoveredServer[]) => void,
    ) => {
      syncCalls += 1;
      options?.syncStarted?.resolve();
      if (options?.syncGate) {
        await options.syncGate.promise;
      }
      if (onDiscovered && options?.discoveredToolsCount !== undefined) {
        const rows = sql
          .exec<{ name: string; url: string }>("SELECT name, url FROM servers")
          .toArray();
        const tools = Array.from({ length: options.discoveredToolsCount }, (_, idx) => ({
          name: `tool_${idx + 1}`,
          description: `Tool ${idx + 1}`,
          inputSchema: { type: "object" },
        }));
        onDiscovered(
          rows.map((r) => ({
            name: r.name,
            url: r.url,
            tools,
          })),
        );
      }
      return {
        configVersion: 1,
        commitSha: "deadbeef",
        syncedAt: "2026-12-24T00:00:00.000Z",
        servers: [],
      };
    },
  });

  const unimplemented = (): never => {
    throw new Error("unexpected stub call");
  };

  const stub: AccountStub = {
    login: unimplemented,
    verifyDeviceToken: unimplemented,
    listSessions: unimplemented,
    mcpOAuthCode: unimplemented,
    webHandoff: unimplemented,
    revokeSession: unimplemented,
    revokeAllSessions: unimplemented,
    bootstrap: unimplemented,
    listServers: unimplemented,
    upsertServer: unimplemented,
    deleteServer: unimplemented,
    setServerOAuthClient: unimplemented,
    prepareServerSignIn: unimplemented,
    getOAuthFlowStatus: (flowId, allowed) => account.getOAuthFlowStatus(flowId, allowed),
    openOAuthFlow: (userId, token, origin) => account.openOAuthFlow(userId, token, origin),
    completeOAuthFlow: (userId, params) => account.completeOAuthFlow(userId, params),
    getCompletedOAuthFlowOutcome: (params) => account.getCompletedOAuthFlowOutcome(params),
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

  return { account, storage, sql, stub, getSyncCalls: () => syncCalls };
}

async function openConnectorFlowViaRoute(params: {
  readonly stub: AccountStub;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  readonly serverName: string;
  readonly templateId: string;
  readonly returnTo?: string;
}): Promise<{
  readonly flowToken: string;
  readonly flowHash: string;
  readonly state: string;
  readonly cookieHeader: string;
  readonly cookieNonce: string;
}> {
  await ensureAccountMetaRow(params.sql, "alice", SELF_ORIGIN);
  const connectorConfig = buildValidatedConnectorConfig({
    kind: "oauth_api",
    templateId: params.templateId,
  });
  const staged = await stagePendingConnectorOAuthServer({
    storage: params.storage,
    env: { MCPFS_MASTER_KEY: MASTER_KEY },
    armPruneAlarm: async () => undefined,
    userId: "alice",
    serverName: params.serverName,
    connectorConfig,
    client: { clientId: "google-user-client-id", clientSecret: "google-user-client-secret" },
    headersEnc: null,
    hasHeaders: false,
    selfOrigin: SELF_ORIGIN,
    ...(params.returnTo ? { returnTo: params.returnTo } : {}),
  });
  expect(staged.status).toBe("pending_auth");
  const signInUrl = requireDefined(staged.signInUrl, "signInUrl");
  const flowToken = requireDefined(new URL(signInUrl).searchParams.get("flow"), "flowToken");
  const flowHash = await sha256Hex(flowToken);

  const startRes = await handleWorkerRequest(
    new Request(signInUrl),
    { MCPFS_MASTER_KEY: MASTER_KEY },
    () => params.stub,
  );
  expect(startRes.status).toBe(302);
  const authorizeLocation = requireDefined(startRes.headers.get("Location"), "Location");
  const state = requireDefined(new URL(authorizeLocation).searchParams.get("state"), "state");
  const setCookie = requireDefined(startRes.headers.get("Set-Cookie"), "Set-Cookie");
  const cookiePair = requireDefined(setCookie.split(";")[0], "cookiePair");
  const cookieNonce = cookiePair.slice(`${CONNECTOR_OAUTH_COOKIE_NAME}=`.length);
  return { flowToken, flowHash, state, cookieHeader: cookiePair, cookieNonce };
}

async function openMcpFlowViaRoute(params: {
  readonly stub: AccountStub;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  readonly serverName: string;
  readonly returnTo?: string;
}): Promise<{
  readonly flowToken: string;
  readonly flowHash: string;
  readonly state: string;
  readonly cookieHeader: string;
  readonly cookieNonce: string;
}> {
  await ensureAccountMetaRow(params.sql, "alice", SELF_ORIGIN);
  const discoveryFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      const target =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target.includes("/.well-known/oauth-protected-resource")) {
        return Response.json({
          resource: "https://mcp.example.com/mcp",
          authorization_servers: ["https://auth.example.com"],
        });
      }
      if (target.includes("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer: "https://auth.example.com",
          authorization_endpoint: "https://auth.example.com/authorize",
          token_endpoint: "https://auth.example.com/token",
          registration_endpoint: "https://auth.example.com/register",
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (target === "https://auth.example.com/register") {
        return Response.json({
          client_id: "mcp-cid",
          client_secret: "mcp-secret",
        });
      }
      throw new Error(`Unexpected discovery fetch: ${target}`);
    },
    { preconnect: () => undefined },
  );
  const staged = await stagePendingOAuthServer({
    storage: params.storage,
    env: { MCPFS_MASTER_KEY: MASTER_KEY },
    armPruneAlarm: async () => undefined,
    userId: "alice",
    serverName: params.serverName,
    url: "https://mcp.example.com/mcp",
    headersEnc: null,
    hasHeaders: false,
    wwwAuthenticate: null,
    selfOrigin: SELF_ORIGIN,
    ...(params.returnTo ? { returnTo: params.returnTo } : {}),
    fetchImpl: discoveryFetch,
  });
  expect(staged.status).toBe("pending_auth");
  const signInUrl = requireDefined(staged.signInUrl, "signInUrl");
  const flowToken = requireDefined(new URL(signInUrl).searchParams.get("flow"), "flowToken");
  const flowHash = await sha256Hex(flowToken);

  const startRes = await handleWorkerRequest(
    new Request(signInUrl),
    { MCPFS_MASTER_KEY: MASTER_KEY },
    () => params.stub,
  );
  expect(startRes.status).toBe(302);
  const authorizeLocation = requireDefined(startRes.headers.get("Location"), "Location");
  const state = requireDefined(new URL(authorizeLocation).searchParams.get("state"), "state");
  const setCookie = requireDefined(startRes.headers.get("Set-Cookie"), "Set-Cookie");
  const cookiePair = requireDefined(setCookie.split(";")[0], "cookiePair");
  const cookieNonce = cookiePair.slice(`${OAUTH_FLOW_COOKIE_NAME}=`.length);
  return { flowToken, flowHash, state, cookieHeader: cookiePair, cookieNonce };
}

describe("OAuth callback idempotency, race safety, and replay security", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { scope: undefined, legacyFlow: false, accepted: true },
    { scope: undefined, legacyFlow: true, accepted: false },
    { scope: `openid ${readScope}`, legacyFlow: false, accepted: true },
    { scope: "openid email", legacyFlow: false, accepted: false },
    { scope: "", legacyFlow: false, accepted: false },
    { scope: [readScope], legacyFlow: false, accepted: false },
    { scope: `openid\t${readScope}`, legacyFlow: false, accepted: false },
    { scope: `bad"token ${readScope}`, legacyFlow: false, accepted: false },
  ])("only commits evidenced Google preset consent: %j", async ({ scope, legacyFlow, accepted }) => {
    const fixture = useSingleScopeFixture();
    const { account, storage, sql, stub } = createTestAccountHarness();
    const flow = await openConnectorFlowViaRoute({ stub, storage, sql, serverName: "mail", templateId: fixture.id });
    expect(readOAuthFlowRow(sql, flow.flowHash)?.requested_google_scope).toBe(readScope);
    if (legacyFlow) sql.exec("UPDATE oauth_flows SET requested_google_scope = NULL WHERE flow_hash = ?", flow.flowHash);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ access_token: "fixture", scope }));
    const result = await account.completeOAuthFlow("alice", {
      flowHash: flow.flowHash, cookieNonceHash: await sha256Hex(flow.cookieNonce),
      code: "fixture-code", selfOrigin: SELF_ORIGIN,
    });
    if (accepted) {
      expect(result).toMatchObject({ ok: true });
      expect(readServerRow(sql, "mail")).toMatchObject({ status: "ready", oauth_verified_scope: readScope });
    } else {
      expect(result).toMatchObject({ ok: false, errorCode: "oauth_missing_scope", error: expect.stringContaining(readScope) });
      expect(readServerRow(sql, "mail")).toBeNull();
    }
  });

  it.each([null, readScope])("preserves the prior profile on rejected reconnect (prior evidence=%s)", async priorScope => {
    const fixture = useSingleScopeFixture();
    const { account, storage, sql, stub, getSyncCalls } = createTestAccountHarness();
    const config = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: fixture.id });
    const retainedGrant = await encryptJsonEnvelope({
      purpose: "oauth-grant", accountId: "alice", serverName: "mail", masterKeyMaterial: MASTER_KEY,
      payload: { accessToken: "retained-old-access", refreshToken: "retained-old-refresh", expiresAtMs: Date.now() + 3600_000,
        ...(priorScope ? { grantedScopes: [priorScope] } : {}) },
    });
    const retainedClient = await encryptJsonEnvelope({
      purpose: "oauth-client", accountId: "alice", serverName: "mail", masterKeyMaterial: MASTER_KEY,
      payload: { clientId: "old-client", clientSecret: "retained-old-client-secret" },
    });
    sql.exec(`INSERT INTO servers (name,url,kind,connector_config_json,has_headers,updated_at,status,
      oauth_client_enc,oauth_grant_enc,oauth_generation,oauth_verified_scope,oauth_expires_at_ms)
      VALUES ('mail',?,'oauth_api',?,0,'original','ready',?,?,7,?,?)`,
      config.apiOrigin, JSON.stringify(config), retainedClient, retainedGrant, priorScope, Date.now() + 3600_000);
    const original = readServerRow(sql, "mail");
    const cases = [undefined, "", "openid email", [readScope], `bad"token ${readScope}`];
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const scope of cases) {
      const flow = await openConnectorFlowViaRoute({ stub, storage, sql, serverName: "mail", templateId: fixture.id });
      // Older open flows cannot infer omitted scope; explicit bad scopes reject regardless.
      if (scope === undefined) sql.exec("UPDATE oauth_flows SET requested_google_scope = NULL WHERE flow_hash = ?", flow.flowHash);
      fetchSpy.mockResolvedValueOnce(Response.json({ access_token: "rejected-new-access", refresh_token: "rejected-new-refresh", scope }));
      const params = { flowHash: flow.flowHash, cookieNonceHash: await sha256Hex(flow.cookieNonce),
        code: "reconnect-code", selfOrigin: SELF_ORIGIN };
      const result = await account.completeOAuthFlow("alice", params);
      expect(result).toMatchObject({ ok: false, errorCode: "oauth_missing_scope" });
      expect(await account.completeOAuthFlow("alice", params)).toEqual(result);
      expect(readServerRow(sql, "mail")).toEqual(original);
      expect(readPendingOAuthServerByFlowHash(sql, flow.flowHash)?.status).toBe("failed");
      expect(toPublicServerInfo(readServerRow(sql, "mail")!, 3)).toMatchObject({
        status: priorScope ? "ready" : "needs_sign_in", toolsCount: priorScope ? 3 : 0,
      });
      const publicResult = JSON.stringify(result);
      for (const secret of ["retained-old-access", "retained-old-refresh", "retained-old-client-secret",
        "rejected-new-access", "rejected-new-refresh"]) expect(publicResult).not.toContain(secret);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(cases.length);
    expect(getSyncCalls()).toBe(0);
  });

  it("handles concurrent duplicate connector callbacks with one token exchange, one grant commit, and identical success redirects", async () => {
    const syncStarted = createDeferred();
    const syncGate = createDeferred();
    const { storage, sql, stub, getSyncCalls } = createTestAccountHarness({
      syncStarted,
      syncGate,
      discoveredToolsCount: 7,
    });
    const { state, cookieHeader } = await openConnectorFlowViaRoute({
      stub,
      storage,
      sql,
      serverName: "google-calendar",
      templateId: "google-calendar",
      returnTo: "/mcp_servers",
    });

    const tokenStarted = createDeferred();
    const tokenGate = createDeferred();
    let tokenExchangeCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const target =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target === "https://oauth2.googleapis.com/token") {
        tokenExchangeCalls += 1;
        tokenStarted.resolve();
        await tokenGate.promise;
        return Response.json({
          access_token: "ya29.calendar-access-token",
          refresh_token: "1//calendar-refresh-token",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });

    const callbackUrl = `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(state)}&iss=https://accounts.google.com&code=4/0A-google-code`;

    // Start Request A and wait until it is suspended inside Google's token exchange.
    const promiseA = handleWorkerRequest(
      new Request(callbackUrl, { headers: { Cookie: cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    await tokenStarted.promise;

    // Fire duplicate Request B (with cookie) AND duplicate Request C (without cookie) while A is in-flight!
    const promiseB = handleWorkerRequest(
      new Request(callbackUrl, { headers: { Cookie: cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const promiseC = handleWorkerRequest(
      new Request(callbackUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );

    tokenGate.resolve();
    await syncStarted.promise;
    syncGate.resolve();

    const [resA, resB, resC] = await Promise.all([promiseA, promiseB, promiseC]);
    expect(resA.status).toBe(302);
    expect(resB.status).toBe(302);
    expect(resC.status).toBe(302);
    expect(resA.headers.get("Location")).toBe("/mcp_servers?connected=google-calendar");
    expect(resB.headers.get("Location")).toBe("/mcp_servers?connected=google-calendar");
    expect(resC.headers.get("Location")).toBe("/mcp_servers?connected=google-calendar");
    expect(tokenExchangeCalls).toBe(1);
    expect(getSyncCalls()).toBe(1);

    const server = readServerRow(sql, "google-calendar");
    expect(server?.status).toBe("ready");
    expect(server?.oauth_generation).toBe(1);

    // Sequential replay with cookie still present -> same redirect, still 1 exchange & 1 commit
    const replayWithCookie = await handleWorkerRequest(
      new Request(callbackUrl, { headers: { Cookie: cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(replayWithCookie.status).toBe(302);
    expect(replayWithCookie.headers.get("Location")).toBe("/mcp_servers?connected=google-calendar");
    expect(tokenExchangeCalls).toBe(1);
    expect(readServerRow(sql, "google-calendar")?.oauth_generation).toBe(1);

    // Sequential replay AFTER cookie was cleared by Set-Cookie: Max-Age=0 -> same redirect
    const replayWithoutCookie = await handleWorkerRequest(
      new Request(callbackUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(replayWithoutCookie.status).toBe(302);
    expect(replayWithoutCookie.headers.get("Location")).toBe("/mcp_servers?connected=google-calendar");
    expect(tokenExchangeCalls).toBe(1);
    expect(readServerRow(sql, "google-calendar")?.oauth_generation).toBe(1);
  });

  it("handles concurrent duplicate callbacks when re-authenticating an existing connector server", async () => {
    const { storage, sql, stub, getSyncCalls } = createTestAccountHarness({
      discoveredToolsCount: 5,
    });
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const gmailCfg = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: "gmail" });
    const oldClientEnc = await encryptJsonEnvelope({
      payload: { clientId: "old-cid", clientSecret: "old-sec" },
      purpose: "oauth-client",
      accountId: "alice",
      serverName: "gmail",
      masterKeyMaterial: MASTER_KEY,
    });
    sql.exec(
      `INSERT INTO servers (name, url, kind, connector_config_json, has_headers, updated_at, status, oauth_client_enc, oauth_generation)
       VALUES ('gmail', 'https://gmail.googleapis.com', 'oauth_api', ?, 0, '2026-12-24T00:00:00Z', 'ready', ?, 1)`,
      JSON.stringify(gmailCfg),
      oldClientEnc,
    );

    const { state, cookieHeader } = await openConnectorFlowViaRoute({
      stub,
      storage,
      sql,
      serverName: "gmail",
      templateId: "gmail",
      returnTo: "/mcp_servers",
    });

    const tokenStarted = createDeferred();
    const tokenGate = createDeferred();
    let tokenExchangeCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const target =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target === "https://oauth2.googleapis.com/token") {
        tokenExchangeCalls += 1;
        tokenStarted.resolve();
        await tokenGate.promise;
        return Response.json({
          access_token: "ya29.gmail-reauth-token",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });

    const callbackUrl = `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(state)}&code=reauth-code`;
    const promiseA = handleWorkerRequest(
      new Request(callbackUrl, { headers: { Cookie: cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    await tokenStarted.promise;
    const promiseB = handleWorkerRequest(
      new Request(callbackUrl, { headers: { Cookie: cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    tokenGate.resolve();

    const [resA, resB] = await Promise.all([promiseA, promiseB]);
    expect(resA.status).toBe(302);
    expect(resB.status).toBe(302);
    expect(resA.headers.get("Location")).toBe("/mcp_servers?connected=gmail");
    expect(resB.headers.get("Location")).toBe("/mcp_servers?connected=gmail");
    expect(tokenExchangeCalls).toBe(1);
    expect(getSyncCalls()).toBe(1);
    // Generation allocated exactly once for the re-auth flow (account_meta.next_oauth_generation starts at 0 -> 1).
    expect(readServerRow(sql, "gmail")?.oauth_generation).toBe(1);
  });

  it("handles concurrent duplicate MCP callbacks without returnTo and mirrors identical success HTML + toolsCount", async () => {
    const syncStarted = createDeferred();
    const syncGate = createDeferred();
    const { storage, sql, stub, getSyncCalls } = createTestAccountHarness({
      syncStarted,
      syncGate,
      discoveredToolsCount: 4,
    });
    const { state, cookieHeader } = await openMcpFlowViaRoute({
      stub,
      storage,
      sql,
      serverName: "github",
    });

    let tokenExchangeCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const target =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target === "https://auth.example.com/token") {
        tokenExchangeCalls += 1;
        return Response.json({
          access_token: "mcp-access-token",
          refresh_token: "mcp-refresh-token",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });

    const callbackUrl = `${SELF_ORIGIN}/auth/mcp/callback?code=mcp-code-1&state=${encodeURIComponent(state)}`;
    // Hold Request A inside executeSyncSerialized so Request B arrives AFTER grant commit
    // but BEFORE toolsCount is populated — verifying B still waits and mirrors toolsCount!
    const promiseA = handleWorkerRequest(
      new Request(callbackUrl, { headers: { Cookie: cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    await syncStarted.promise;
    const promiseB = handleWorkerRequest(
      new Request(callbackUrl, { headers: { Cookie: cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    syncGate.resolve();

    const [resA, resB] = await Promise.all([promiseA, promiseB]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = await resA.text();
    const bodyB = await resB.text();
    expect(bodyA).toContain("github connected");
    expect(bodyA).toContain("4 tools ready across your devices and agents.");
    expect(bodyB).toContain("github connected");
    expect(bodyB).toContain("4 tools ready across your devices and agents.");
    expect(tokenExchangeCalls).toBe(1);
    expect(getSyncCalls()).toBe(1);
    expect(readServerRow(sql, "github")?.oauth_generation).toBe(1);

    // Reload after cookie was cleared -> still renders the same 200 connected page with toolsCount
    const reloadNoCookie = await handleWorkerRequest(
      new Request(callbackUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(reloadNoCookie.status).toBe(200);
    const reloadBody = await reloadNoCookie.text();
    expect(reloadBody).toContain("github connected");
    expect(reloadBody).toContain("4 tools ready across your devices and agents.");
    expect(tokenExchangeCalls).toBe(1);
  });

  it("replays the original failure on concurrent, sequential, and cookie-cleared replays of a failed token exchange", async () => {
    const { storage, sql, stub } = createTestAccountHarness();
    const { state, cookieHeader } = await openConnectorFlowViaRoute({
      stub,
      storage,
      sql,
      serverName: "google-calendar",
      templateId: "google-calendar",
    });

    const tokenStarted = createDeferred();
    const tokenGate = createDeferred();
    let tokenExchangeCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const target =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target === "https://oauth2.googleapis.com/token") {
        tokenExchangeCalls += 1;
        tokenStarted.resolve();
        await tokenGate.promise;
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });

    const callbackUrl = `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(state)}&code=bad-code`;
    const promiseA = handleWorkerRequest(
      new Request(callbackUrl, { headers: { Cookie: cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    await tokenStarted.promise;
    const promiseB = handleWorkerRequest(
      new Request(callbackUrl, { headers: { Cookie: cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    tokenGate.resolve();

    const [resA, resB] = await Promise.all([promiseA, promiseB]);
    expect(resA.status).toBe(500);
    expect(resB.status).toBe(500);
    const bodyA = await resA.text();
    const bodyB = await resB.text();
    expect(bodyA).toContain("OAuth token endpoint refused request (HTTP 400)");
    expect(bodyB).toContain("OAuth token endpoint refused request (HTTP 400)");
    expect(bodyB).not.toContain("already completed");
    expect(tokenExchangeCalls).toBe(1);
    expect(readServerRow(sql, "google-calendar")).toBeNull();

    // Sequential replay with cookie cleared also mirrors the original failure, not 403 or "already completed"
    const reloadAfterError = await handleWorkerRequest(
      new Request(callbackUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(reloadAfterError.status).toBe(500);
    const reloadBody = await reloadAfterError.text();
    expect(reloadBody).toContain("OAuth token endpoint refused request (HTTP 400)");
    expect(reloadBody).not.toContain("already completed");
    expect(tokenExchangeCalls).toBe(1);
  });

  it("replays provider-declined oauth errors consistently including returnTo redirects", async () => {
    const { storage, sql, stub } = createTestAccountHarness();
    const { state, cookieHeader } = await openConnectorFlowViaRoute({
      stub,
      storage,
      sql,
      serverName: "google-calendar",
      templateId: "google-calendar",
      returnTo: "/mcp_servers",
    });

    const declinedUrl = `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(state)}&error=access_denied`;
    const first = await handleWorkerRequest(
      new Request(declinedUrl, { headers: { Cookie: cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(first.status).toBe(302);
    expect(first.headers.get("Location")).toBe(
      `/mcp_servers?error=${encodeURIComponent("The MCP provider declined sign-in (access_denied).")}`,
    );

    const replay = await handleWorkerRequest(
      new Request(declinedUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(replay.status).toBe(302);
    expect(replay.headers.get("Location")).toBe(first.headers.get("Location"));
    expect(readServerRow(sql, "google-calendar")).toBeNull();
  });

  it("fails closed on login CSRF (unredeemed flow without cookie), wrong non-empty cookie, superseded browser state, and cross-subdomain replay", async () => {
    const { storage, sql, stub } = createTestAccountHarness();
    const firstOpen = await openConnectorFlowViaRoute({
      stub,
      storage,
      sql,
      serverName: "google-calendar",
      templateId: "google-calendar",
      returnTo: "/mcp_servers",
    });

    let tokenExchangeCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      tokenExchangeCalls += 1;
      return Response.json({
        access_token: "ya29.token",
        expires_in: 3600,
        token_type: "Bearer",
      });
    });

    // 1. Login CSRF: unredeemed flow without cookie MUST be 403 and MUST NOT redeem or exchange!
    const csrfAttempt = await handleWorkerRequest(
      new Request(
        `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(firstOpen.state)}&code=attacker-code`,
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(csrfAttempt.status).toBe(403);
    expect(tokenExchangeCalls).toBe(0);
    expect(readOAuthFlowRow(sql, firstOpen.flowHash)?.redeemed).toBe(0);
    expect(readServerRow(sql, "google-calendar")).toBeNull();

    // 2. Re-open the same flow in Browser B (rotates cookie_nonce_hash), then complete in Browser B
    const startB = await handleWorkerRequest(
      new Request(`${SELF_ORIGIN}/api/auth/connector/start?flow=${encodeURIComponent(firstOpen.flowToken)}`),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(startB.status).toBe(302);
    const stateB = requireDefined(
      new URL(requireDefined(startB.headers.get("Location"), "Location")).searchParams.get("state"),
      "stateB",
    );
    const cookieB = requireDefined(
      requireDefined(startB.headers.get("Set-Cookie"), "Set-Cookie").split(";")[0],
      "cookieB",
    );

    const completeB = await handleWorkerRequest(
      new Request(
        `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(stateB)}&code=legit-code`,
        { headers: { Cookie: cookieB } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(completeB.status).toBe(302);
    expect(tokenExchangeCalls).toBe(1);

    // 3. Completed flow with a WRONG non-empty cookie MUST be rejected with 403 (never replays)
    const wrongCookieRes = await handleWorkerRequest(
      new Request(
        `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(stateB)}&code=legit-code`,
        { headers: { Cookie: `${CONNECTOR_OAUTH_COOKIE_NAME}=wrong-nonce` } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(wrongCookieRes.status).toBe(403);

    // 4. Superseded Browser A state (nonceHash A !== completed nonceHash B) without cookie -> 403
    const staleNoCookieRes = await handleWorkerRequest(
      new Request(
        `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(firstOpen.state)}&code=legit-code`,
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(staleNoCookieRes.status).toBe(403);

    // 5. Cross-subdomain replay (bob.mcpfs.xyz presenting alice's completed state) -> 403
    const crossSubdomainRes = await handleWorkerRequest(
      new Request(
        `https://bob.mcpfs.xyz/api/auth/connector/callback?state=${encodeURIComponent(stateB)}&code=legit-code`,
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(crossSubdomainRes.status).toBe(403);
  });

  it("keeps expired, unknown, and never-opened flows failing closed", async () => {
    const { account, storage, sql, stub } = createTestAccountHarness();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

    // Unknown flowHash -> 400
    const unknown = await account.completeOAuthFlow("alice", {
      flowHash: "0".repeat(64),
      cookieNonceHash: "1".repeat(64),
      code: "abc",
      selfOrigin: SELF_ORIGIN,
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.status).toBe(400);
      expect(unknown.error).toBe("OAuth flow is invalid, expired, or already completed");
    }

    // Never-opened flow -> 400
    const connectorConfig = buildValidatedConnectorConfig({
      kind: "oauth_api",
      templateId: "gmail",
    });
    const staged = await stagePendingConnectorOAuthServer({
      storage,
      env: { MCPFS_MASTER_KEY: MASTER_KEY },
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "gmail",
      connectorConfig,
      client: { clientId: "cid", clientSecret: "csec" },
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: SELF_ORIGIN,
    });
    const flowToken = requireDefined(
      new URL(requireDefined(staged.signInUrl, "signInUrl")).searchParams.get("flow"),
      "flowToken",
    );
    const flowHash = await sha256Hex(flowToken);
    const unopened = await account.completeOAuthFlow("alice", {
      flowHash,
      cookieNonceHash: "1".repeat(64),
      code: "abc",
      selfOrigin: SELF_ORIGIN,
    });
    expect(unopened.ok).toBe(false);
    if (!unopened.ok) {
      expect(unopened.status).toBe(400);
    }

    // Expired already-completed flow -> fails closed on both completeOAuthFlow and getCompletedOAuthFlowOutcome
    const nonce = "nonce-for-expiry-test";
    const nonceHash = await sha256Hex(nonce);
    sql.exec(
      `UPDATE oauth_flows
       SET opened = 1,
           redeemed = 1,
           cookie_nonce_hash = ?,
           completed_result_json = ?,
           completed_at_ms = ?,
           expires_at_ms = ?
       WHERE flow_hash = ?`,
      nonceHash,
      JSON.stringify({ serverName: "gmail", generation: 1, returnTo: "/mcp_servers" }),
      Date.now() - 10_000,
      Date.now() - 1_000,
      flowHash,
    );

    const expiredComplete = await account.completeOAuthFlow("alice", {
      flowHash,
      cookieNonceHash: nonceHash,
      code: "abc",
      selfOrigin: SELF_ORIGIN,
    });
    expect(expiredComplete.ok).toBe(false);
    if (!expiredComplete.ok) {
      expect(expiredComplete.status).toBe(400);
    }

    const expiredReadonly = await account.getCompletedOAuthFlowOutcome({
      flowHash,
      expectedNonceHash: nonceHash,
    });
    expect(expiredReadonly).toEqual({ ok: true, value: null });

    // Route-level expired sealed state -> 400 Sign-in expired
    const expiredSealedState = await sealFlowState(
      {
        v: 1,
        accountId: "alice",
        serverName: "gmail",
        flowHash,
        nonceHash,
        exp: Date.now() - 1_000,
      },
      MASTER_KEY,
    );
    const expiredRouteRes = await handleWorkerRequest(
      new Request(
        `${SELF_ORIGIN}/api/auth/connector/callback?code=abc&state=${encodeURIComponent(expiredSealedState)}`,
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(expiredRouteRes.status).toBe(400);
    expect(await expiredRouteRes.text()).toContain("Sign-in expired");
  });

  it("returns outcome written during the SQLite fallback poll when the in-memory inflight map is empty", async () => {
    let targetFlowHash = "";
    let pollReads = 0;
    const { storage, sql, stub } = createTestAccountHarness({
      onBeforeSelectOAuthFlow: (db) => {
        if (!targetFlowHash) return;
        pollReads += 1;
        // Simulate another isolate/writer committing completed_result_json on the 3rd SELECT
        // (1st: initial read in completeOAuthFlow; 2nd: 1st poll read; 3rd: 2nd poll read).
        if (pollReads === 3) {
          db.prepare(
            `UPDATE oauth_flows
             SET completed_result_json = ?, completed_at_ms = ?
             WHERE flow_hash = ?`,
          ).run(
            JSON.stringify({
              serverName: "google-calendar",
              generation: 1,
              toolsCount: 6,
              returnTo: "/mcp_servers",
            }),
            Date.now(),
            targetFlowHash,
          );
        }
      },
    });
    const opened = await openConnectorFlowViaRoute({
      stub,
      storage,
      sql,
      serverName: "google-calendar",
      templateId: "google-calendar",
      returnTo: "/mcp_servers",
    });

    // Simulate an in-flight flow with redeemed = 1, completed_* = NULL, and empty in-memory map.
    sql.exec("UPDATE oauth_flows SET redeemed = 1 WHERE flow_hash = ?", opened.flowHash);
    targetFlowHash = opened.flowHash;

    const res = await handleWorkerRequest(
      new Request(
        `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(opened.state)}&code=dup-code`,
        { headers: { Cookie: opened.cookieHeader } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );

    expect(pollReads).toBeGreaterThanOrEqual(3);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/mcp_servers?connected=google-calendar");
  });

  it("returns retryable 503 oauth_in_progress when the SQLite fallback poll expires while redeemed and unexpired", async () => {
    const { account, storage, sql, stub } = createTestAccountHarness();
    const opened = await openConnectorFlowViaRoute({
      stub,
      storage,
      sql,
      serverName: "google-calendar",
      templateId: "google-calendar",
      returnTo: "/mcp_servers",
    });

    // Redeemed and unexpired, with no terminal outcome and no in-memory inflight entry.
    sql.exec("UPDATE oauth_flows SET redeemed = 1 WHERE flow_hash = ?", opened.flowHash);

    const callbackUrl = `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(opened.state)}&code=dup-code`;
    const withCookieRes = await handleWorkerRequest(
      new Request(callbackUrl, { headers: { Cookie: opened.cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(withCookieRes.status).toBe(503);
    expect(withCookieRes.headers.get("Retry-After")).toBe("2");
    expect(withCookieRes.headers.get("Location")).toBeNull();
    expect(withCookieRes.headers.get("Set-Cookie")).toBeNull();
    const body = await withCookieRes.text();
    expect(body).toContain("Sign-in still completing");
    expect(body).toContain("Sign-in is still completing");
    expect(body).not.toContain("already completed");

    // Direct DO call exposes structured errorCode = "oauth_in_progress" (503) rather than 400.
    const nonceHash = await sha256Hex(opened.cookieNonce);
    const direct = await account.completeOAuthFlow("alice", {
      flowHash: opened.flowHash,
      cookieNonceHash: nonceHash,
      code: "dup-code",
      selfOrigin: SELF_ORIGIN,
    });
    expect(direct.ok).toBe(false);
    if (!direct.ok) {
      expect(direct.status).toBe(503);
      expect(direct.errorCode).toBe("oauth_in_progress");
    }

    // Cookieless replay during in-progress state also returns retryable 503 rather than 403/400.
    const withoutCookieRes = await handleWorkerRequest(
      new Request(callbackUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(withoutCookieRes.status).toBe(503);
    expect(withoutCookieRes.headers.get("Retry-After")).toBe("2");
    expect(withoutCookieRes.headers.get("Location")).toBeNull();
  });

  it("redacts flow secrets, caps error length, allowlists extra keys, and bounds oauthError before persisting completed_error_json", async () => {
    const accessSecret = "ya29.super-secret-access-token-987654321";
    const refreshSecret = "1//super-secret-refresh-token-123456789";
    const clientSecret = "google-user-client-secret";
    const longPadding = "x".repeat(400);

    const { storage, sql, stub } = createTestAccountHarness({
      onRefreshOAuthGrantsAlarm: async () => {
        throw new HttpError(
          500,
          `Alarm scheduling failed with client=${clientSecret} access=${accessSecret} refresh=${refreshSecret} tail=${longPadding}`,
          undefined,
          "alarm_failed",
          {
            returnTo: "/mcp_servers",
            leakedSecret: accessSecret,
            internalNode: "do-shard-42",
          },
        );
      },
    });
    const opened = await openConnectorFlowViaRoute({
      stub,
      storage,
      sql,
      serverName: "google-calendar",
      templateId: "google-calendar",
      returnTo: "/mcp_servers",
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const target =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target === "https://oauth2.googleapis.com/token") {
        return Response.json({
          access_token: accessSecret,
          refresh_token: refreshSecret,
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });

    const callbackUrl = `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(opened.state)}&code=auth-code-secret-test`;
    const first = await handleWorkerRequest(
      new Request(callbackUrl, { headers: { Cookie: opened.cookieHeader } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(first.status).toBe(302);
    const firstLocation = requireDefined(first.headers.get("Location"), "Location");
    expect(firstLocation).toContain("/mcp_servers?error=");
    expect(firstLocation).not.toContain(clientSecret);
    expect(firstLocation).not.toContain(accessSecret);
    expect(firstLocation).not.toContain(refreshSecret);

    // Inspect raw persisted JSON in SQLite directly.
    const row = readOAuthFlowRow(sql, opened.flowHash);
    const rawErrorJson = requireDefined(row?.completed_error_json, "completed_error_json");
    expect(rawErrorJson).not.toContain(clientSecret);
    expect(rawErrorJson).not.toContain(accessSecret);
    expect(rawErrorJson).not.toContain(refreshSecret);
    expect(rawErrorJson).not.toContain("leakedSecret");
    expect(rawErrorJson).not.toContain("internalNode");
    expect(rawErrorJson).toContain("[REDACTED]");

    const parsed: unknown = JSON.parse(rawErrorJson);
    expect(parsed).toMatchObject({
      status: 500,
      errorCode: "alarm_failed",
      extra: { returnTo: "/mcp_servers" },
    });
    if (typeof parsed === "object" && parsed !== null && "error" in parsed && typeof parsed.error === "string") {
      expect(parsed.error.length).toBeLessThanOrEqual(256);
    } else {
      throw new Error("Expected persisted error string");
    }

    // Cookieless replay returns the exact same sanitized redirect without secrets.
    const replay = await handleWorkerRequest(
      new Request(callbackUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(replay.status).toBe(302);
    expect(replay.headers.get("Location")).toBe(firstLocation);

    // Also verify unbounded query-string oauthError is bounded before interpolation & persistence.
    const secondHarness = createTestAccountHarness();
    const declinedOpened = await openConnectorFlowViaRoute({
      stub: secondHarness.stub,
      storage: secondHarness.storage,
      sql: secondHarness.sql,
      serverName: "gmail",
      templateId: "gmail",
    });
    const hugeOAuthError = "e".repeat(200);
    const declinedRes = await handleWorkerRequest(
      new Request(
        `${SELF_ORIGIN}/api/auth/connector/callback?state=${encodeURIComponent(declinedOpened.state)}&error=${hugeOAuthError}`,
        { headers: { Cookie: declinedOpened.cookieHeader } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => secondHarness.stub,
    );
    expect(declinedRes.status).toBe(400);
    const declinedRow = readOAuthFlowRow(secondHarness.sql, declinedOpened.flowHash);
    const declinedRaw = requireDefined(declinedRow?.completed_error_json, "declined completed_error_json");
    expect(declinedRaw).not.toContain("e".repeat(65));
    expect(declinedRaw).toContain("e".repeat(64));
  });

  it("migrates legacy oauth_flows tables non-destructively while preserving existing rows", () => {
    const { sql } = createSqliteStorage({ skipEnsure: true });
    sql.exec(`
      CREATE TABLE oauth_flows (
        flow_hash TEXT PRIMARY KEY,
        flow_id TEXT,
        server_name TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        cookie_nonce_hash TEXT,
        opened INTEGER NOT NULL DEFAULT 0,
        redeemed INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        return_to TEXT
      );
    `);
    sql.exec(
      `INSERT INTO oauth_flows (flow_hash, flow_id, server_name, code_verifier, cookie_nonce_hash, opened, redeemed, created_at_ms, expires_at_ms, return_to)
       VALUES ('legacy-hash', 'flow-1', 'gmail', 'verifier-1', 'nonce-hash-1', 1, 0, 1000, 9999999999999, '/mcp_servers')`,
    );

    ensureAccountSchema(sql);

    const row = readOAuthFlowRow(sql, "legacy-hash");
    expect(row).not.toBeNull();
    expect(row?.server_name).toBe("gmail");
    expect(row?.completed_result_json).toBeNull();
    expect(row?.completed_error_json).toBeNull();
    expect(row?.completed_at_ms).toBeNull();
  });
});
