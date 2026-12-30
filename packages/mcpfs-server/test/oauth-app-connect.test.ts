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

import { Account } from "../src/account-do";
import {
  advanceOAuthAppConnectBatch,
  buildBatchSummaryRedirectUrl,
  parseBatchIdFromReturnTo,
  parseOAuthAppConnectInput,
  sanitizeBatchReturnTo,
  startOAuthAppConnectBatch,
} from "../src/account/oauth-app-connect";
import {
  type OAuthAppConnectStartResponse,
  type OAuthAppConnectionsResponse,
  type OAuthAppView,
} from "../src/account/oauth-apps";
import { createOAuthFlowLinkRow } from "../src/account/oauth-flow";
import {
  ensureAccountMetaRow,
  ensureAccountSchema,
  readServerRow,
  readServerRows,
  type SqlExecLike,
} from "../src/account/store";
import { buildValidatedConnectorConfig } from "../src/connectors/registry";
import { handleWorkerRequest, type AccountStub } from "../src/index";
import { sealFlowState } from "../src/mcp-oauth";
import {
  encryptJsonEnvelope,
  generateDeviceToken,
  sha256Hex,
} from "../src/secrets";
import { AsyncMutex } from "../src/sync-lock";

import { HttpError, isRecord } from "../src/types";

import { GOOGLE_READ_SCOPES, GOOGLE_READ_TARGETS, GOOGLE_TARGETS, GOOGLE_WRITE_TARGETS } from "./oauth/google-connect-fixture";

const MASTER_KEY = "test-master-key-for-oauth-app-connect-suite-0123456789";

async function readJson<T>(res: Response): Promise<T> {
  return res.json();
}

function createSqliteStorage(): {
  readonly storage: DurableObjectStorage;
  readonly sql: SqlExecLike;
} {
  const db = new DatabaseSync(":memory:");
  const sql: SqlExecLike = {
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

function createRealAccountHarness(params: {
  readonly userId: string;
  readonly selfOrigin: string;
  readonly validToken: string;
  readonly scopedToken?: string;
}) {
  const { storage, sql } = createSqliteStorage();
  const env = { MCPFS_MASTER_KEY: MASTER_KEY };
  const noopAlarm = Object.assign(async () => undefined, { cancel: async () => undefined });
  const noopOp = async () => undefined;

  const account: Account = Object.assign(Object.create(Account.prototype), {
    ctx: {
      storage,
      getWebSockets: () => [],
      waitUntil: () => undefined,
    },
    env,
    runtime: {
      alarms: {
        pruneExpiredSessions: noopAlarm,
        refreshOAuthGrants: noopAlarm,
        pruneCallLog: noopAlarm,
        prunePendingOAuth: noopAlarm,
        deliverEventWebhooks: noopAlarm,
      },
      ops: {
        syncServers: noopOp,
      },
      locks: {
        sync: new AsyncMutex(),
        audit: new AsyncMutex(),
        repoWrites: new Map(),
      },
      refreshing: new Map(),
      completingOAuthFlows: new Map(),
    },
    // Avoid remote Artifacts git push during OAuth completion tests
    executeSyncSerialized: async () => ({
      repo: `${params.userId}-servers`,
      remote: "https://artifacts.example/repo.git",
      commit: "0000000",
      configVersion: 1,
      changed: false,
      syncedAt: new Date().toISOString(),
      summary: { servers: 0, tools: 0 },
      servers: [],
    }),
  });

  const unimplemented = () => {
    throw new Error("Unexpected DO method call in test");
  };

  const stub: AccountStub = {
    login: unimplemented,
    verifyDeviceToken: async (token: string) => {
      if (token === params.validToken) {
        return { userId: params.userId, deviceId: "dev_owner", deviceName: "Owner" };
      }
      if (params.scopedToken && token === params.scopedToken) {
        return {
          userId: params.userId,
          deviceId: "dev_scoped",
          deviceName: "Scoped",
          allowedServers: ["gmail"],
        };
      }
      return null;
    },
    listSessions: unimplemented,
    mcpOAuthCode: unimplemented,
    webHandoff: unimplemented,
    revokeSession: unimplemented,
    revokeAllSessions: unimplemented,
    bootstrap: unimplemented,
    listServers: unimplemented,
    upsertServer: unimplemented,
    deleteServer: unimplemented,
    setServerOAuthClient: (u, n, input, origin, returnTo) =>
      account.setServerOAuthClient(u, n, input, origin, returnTo),
    prepareServerSignIn: (u, n, origin, returnTo, oauthAppId) =>
      account.prepareServerSignIn(u, n, origin, returnTo, oauthAppId),
    getOAuthFlowStatus: unimplemented,
    openOAuthFlow: (u, token, origin) => account.openOAuthFlow(u, token, origin),
    completeOAuthFlow: (u, p) => account.completeOAuthFlow(u, p),
    getCompletedOAuthFlowOutcome: (p) => account.getCompletedOAuthFlowOutcome(p),
    oauthApps: (u, action, origin) => account.oauthApps(u, action, origin),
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

  return { storage, sql, env, account, stub };
}

function extractCookiePair(setCookieHeader: string | null): string {
  if (!setCookieHeader) throw new Error("Expected Set-Cookie header");
  const first = setCookieHeader.split(";")[0]?.trim();
  if (!first) throw new Error(`Malformed Set-Cookie: ${setCookieHeader}`);
  return first;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OAuth app usage/connections listing & batch connect", () => {
  it("lists provider-matched templates, explicit app bindings, MCP servers, connected/pending states, and 404/empty cases", async () => {
    const origin = "https://alice.mcpfs.xyz";
    const token = generateDeviceToken("alice");
    const scopedToken = generateDeviceToken("alice");
    const { sql, stub } = createRealAccountHarness({
      userId: "alice",
      selfOrigin: origin,
      validToken: token,
      scopedToken,
    });
    await ensureAccountMetaRow(sql, "alice", origin);

    const apiReq = (method: string, path: string, body?: unknown, authToken = token) =>
      handleWorkerRequest(
        new Request(`${origin}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${authToken}`,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        { MCPFS_MASTER_KEY: MASTER_KEY },
        () => stub,
      );

    // Create a Google app, a GitLab app (no built-in OAuth templates), and a Custom app
    const googleSecret = "google-super-secret-value-never-leak-1234";
    const createGoogle = await apiReq("POST", "/api/oauth-apps", {
      provider: "google",
      name: "Work Google",
      clientId: "work-google-cid",
      clientSecret: googleSecret,
    });
    expect(createGoogle.status).toBe(201);
    const createdGoogleJson = await readJson<{ app: OAuthAppView }>(createGoogle);
    const googleApp = createdGoogleJson.app;
    expect(googleApp.connections.map((c) => c.serverName)).toEqual(GOOGLE_TARGETS);
    expect(googleApp.connections.filter((c) => c.access === "read").map((c) => c.serverName)).toEqual(GOOGLE_READ_TARGETS);
    expect(googleApp.connections.filter((c) => c.access === "write").map((c) => c.serverName)).toEqual(GOOGLE_WRITE_TARGETS);
    expect(googleApp.connections.every((c) => c.kind === "connector" && !c.connected && c.connectable)).toBe(true);
    expect(JSON.stringify(createdGoogleJson)).not.toContain(googleSecret);

    // Seed: gmail connected with grant, google-calendar pending, gws-mcp discovered MCP server needs_sign_in
    const gmailCfg = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: "gmail" });
    const gmailGrantEnc = await encryptJsonEnvelope({
      payload: { accessToken: "ya29.secret-gmail-access-token-12345", refreshToken: "1//secret-refresh-12345", expiresAtMs: Date.now() + 3600_000, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"] },
      purpose: "oauth-grant",
      accountId: "alice",
      serverName: "gmail",
      masterKeyMaterial: MASTER_KEY,
    });
    sql.exec(
      `INSERT INTO servers (name, url, kind, connector_config_json, has_headers, updated_at, status, oauth_grant_enc, oauth_app_id)
       VALUES ('gmail', 'https://gmail.googleapis.com', 'oauth_api', ?, 0, '2026-12-24T00:00:00Z', 'ready', ?, ?)`,
      JSON.stringify(gmailCfg),
      gmailGrantEnc,
      googleApp.id,
    );
    sql.exec(`UPDATE servers SET oauth_client_enc = ?, oauth_verified_scope = ? WHERE name = 'gmail'`,
      await encryptJsonEnvelope({ payload: { clientId: "work-google-cid", clientSecret: googleSecret }, purpose: "oauth-client", accountId: "alice", serverName: "gmail", masterKeyMaterial: MASTER_KEY }),
      "https://www.googleapis.com/auth/gmail.readonly",
    );

    const calCfg = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: "google-calendar" });
    sql.exec(
      `INSERT INTO pending_oauth_servers (flow_id, flow_hash, server_name, url, kind, connector_config_json, has_headers, oauth_app_id, status, created_at_ms, expires_at_ms)
       VALUES ('flow-cal', 'hash-cal', 'google-calendar', 'https://www.googleapis.com', 'oauth_api', ?, 0, ?, 'pending', ?, ?)`,
      JSON.stringify(calCfg),
      googleApp.id,
      Date.now(),
      Date.now() + 60_000,
    );

    const gwsDiscovery = {
      resource: "https://mcp.google.example/mcp",
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: null,
      scopes: ["openid"],
    };
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_discovery_json)
       VALUES ('gws-mcp', 'https://mcp.google.example/mcp', 'mcp', 0, '2026-12-24T00:00:00Z', 'needs_sign_in', ?)`,
      JSON.stringify(gwsDiscovery),
    );

    // Add a second Google app to verify explicit oauth_app_id binding stays exclusively on app 1
    const createGoogle2 = await apiReq("POST", "/api/oauth-apps", {
      provider: "google",
      name: "Personal Google",
      clientId: "personal-google-cid",
    });
    expect(createGoogle2.status).toBe(201);
    const googleApp2 = (await readJson<{ app: OAuthAppView }>(createGoogle2)).app;

    // GET /api/oauth-apps/:id/connections for app 1
    const connRes1 = await apiReq("GET", `/api/oauth-apps/${googleApp.id}/connections`);
    expect(connRes1.status).toBe(200);
    const connJson1 = await readJson<OAuthAppConnectionsResponse>(connRes1);
    expect(connJson1.appId).toBe(googleApp.id);
    const byName1 = new Map(connJson1.connections.map((c) => [c.serverName, c]));
    expect(byName1.get("gmail")).toMatchObject({
      serverName: "gmail",
      label: "Gmail",
      kind: "connector",
      access: "read",
      status: "connected",
      connected: true,
      pending: false,
      connectable: false,
      matchSource: "explicit",
    });
    expect(byName1.get("google-calendar")).toMatchObject({
      serverName: "google-calendar",
      label: "Google Calendar",
      kind: "connector",
      access: "read",
      status: "pending",
      connected: false,
      pending: true,
      connectable: true,
      matchSource: "explicit",
    });
    expect(byName1.get("google-drive")).toMatchObject({
      serverName: "google-drive",
      label: "Google Drive",
      kind: "connector",
      status: "not_connected",
      connected: false,
      pending: false,
      connectable: true,
      matchSource: "provider",
    });
    // Never expose tokens or secrets
    const rawConnText = JSON.stringify(connJson1);
    expect(rawConnText).not.toContain(googleSecret);
    expect(rawConnText).not.toContain("ya29.secret-gmail-access-token-12345");
    expect(rawConnText).not.toContain("1//secret-refresh-12345");

    // Only unconfigured templates are available to both apps.
    const connRes2 = await apiReq("GET", `/api/oauth-apps/${googleApp2.id}/connections`);
    expect(connRes2.status).toBe(200);
    const connJson2 = await readJson<OAuthAppConnectionsResponse>(connRes2);
    expect(connJson2.connections.map((c) => c.serverName)).toEqual(
      GOOGLE_TARGETS.filter((id) => id !== "gmail" && id !== "google-calendar"),
    );

    // Delete App 2 -> App 1 now uniquely auto-matches gws-mcp as well!
    expect((await apiReq("DELETE", `/api/oauth-apps/${googleApp2.id}`)).status).toBe(200);
    const connResAfter = await apiReq("GET", `/api/oauth-apps/${googleApp.id}/connections`);
    const connJsonAfter = await readJson<OAuthAppConnectionsResponse>(connResAfter);
    const gwsTarget = connJsonAfter.connections.find((c) => c.serverName === "gws-mcp");
    expect(gwsTarget).toMatchObject({
      serverName: "gws-mcp",
      kind: "mcp",
      status: "needs_sign_in",
      connected: false,
      connectable: true,
    });

    // A retained legacy grant is not proof of canonical consent. Keep it, but offer reconnect.
    sql.exec(`UPDATE servers SET oauth_verified_scope = NULL WHERE name = 'gmail'`);
    const legacyConnections = await readJson<OAuthAppConnectionsResponse>(
      await apiReq("GET", `/api/oauth-apps/${googleApp.id}/connections`),
    );
    expect(legacyConnections.connections.find((c) => c.serverName === "gmail")).toMatchObject({
      connected: false, status: "needs_sign_in", connectable: true,
    });
    const reconnect = await readJson<OAuthAppConnectStartResponse>(
      await apiReq("POST", `/api/oauth-apps/${googleApp.id}/connect`, {}),
    );
    expect(reconnect.targets).toContain("gmail");
    expect(reconnect.skipped).not.toContain("gmail");
    expect(readServerRow(sql, "gmail")?.oauth_grant_enc).toBe(gmailGrantEnc);

    // App with no targets (GitLab / Custom)
    const createGitlab = await apiReq("POST", "/api/oauth-apps", {
      provider: "gitlab",
      name: "GitLab App",
      clientId: "gl-cid",
    });
    const gitlabApp = (await readJson<{ app: OAuthAppView }>(createGitlab)).app;
    expect(gitlabApp.connections).toEqual([]);
    const gitlabConn = await apiReq("GET", `/api/oauth-apps/${gitlabApp.id}/connections`);
    expect(gitlabConn.status).toBe(200);
    expect((await readJson<OAuthAppConnectionsResponse>(gitlabConn)).connections).toEqual([]);

    const gitlabConnect = await apiReq("POST", `/api/oauth-apps/${gitlabApp.id}/connect`, {});
    expect(gitlabConnect.status).toBe(400);

    // Unknown app ID -> 404
    const missingId = "oa_nonexistent0000000000";
    expect((await apiReq("GET", `/api/oauth-apps/${missingId}/connections`)).status).toBe(404);
    expect((await apiReq("POST", `/api/oauth-apps/${missingId}/connect`, {})).status).toBe(404);

    // Scoped device session blocked with 403
    expect(
      (await apiReq("GET", `/api/oauth-apps/${googleApp.id}/connections`, undefined, scopedToken)).status,
    ).toBe(403);
    expect(
      (await apiReq("POST", `/api/oauth-apps/${googleApp.id}/connect`, {}, scopedToken)).status,
    ).toBe(403);
  });

  it("chains multi-target batch connect (connectors + MCP server) end to end and returns to /oauth_apps with summary", async () => {
    const origin = "https://alice.mcpfs.xyz";
    const token = generateDeviceToken("alice");
    const { sql, stub } = createRealAccountHarness({
      userId: "alice",
      selfOrigin: origin,
      validToken: token,
    });
    await ensureAccountMetaRow(sql, "alice", origin);

    const googleSecret = "google-batch-secret-9876543210";
    const createRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "google",
          name: "Google Workspace",
          clientId: "google-batch-cid",
          clientSecret: googleSecret,
        }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(createRes.status).toBe(201);
    const app = (await readJson<{ app: OAuthAppView }>(createRes)).app;

    // Also add an MCP server matching Google endpoints (needs_sign_in) to test mixed connector + MCP chaining
    const gwsDiscovery = {
      resource: "https://mcp.google.example/mcp",
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: null,
      scopes: ["openid", "email"],
    };
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_discovery_json)
       VALUES ('gws-mcp', 'https://mcp.google.example/mcp', 'mcp', 0, '2026-12-24T00:00:00Z', 'needs_sign_in', ?)`,
      JSON.stringify(gwsDiscovery),
    );

    const tokenRequests: Array<{ readonly url: string; readonly body: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const reqUrl = String(input);
      tokenRequests.push({ url: reqUrl, body: String(init?.body ?? "") });
      return Response.json({
        access_token: `access-token-step-${tokenRequests.length}`,
        refresh_token: `refresh-token-step-${tokenRequests.length}`,
        expires_in: 3600,
        token_type: "Bearer",
      });
    });

    // Start batch connect
    const startRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${app.id}/connect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ returnTo: "/oauth_apps" }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(startRes.status).toBe(200);
    const startJson = await readJson<OAuthAppConnectStartResponse>(startRes);
    expect(startJson.status).toBe("pending_auth");
    const targets = [...GOOGLE_READ_TARGETS, "gws-mcp"].sort();
    expect(startJson.total).toBe(targets.length);
    expect(startJson.targets).toEqual(targets);
    expect(startJson.skipped).toEqual([]);
    expect(startJson.signInUrl).toContain("/api/auth/connector/start?flow=");

    // Follow each connector and MCP start -> authorize -> callback redirect.
    let nextStartUrl: string = startJson.signInUrl ?? "";
    const seenNonces = new Set<string>();

    for (const [step, target] of targets.entries()) {
      const startHttp = await handleWorkerRequest(
        new Request(nextStartUrl, { method: "GET" }),
        { MCPFS_MASTER_KEY: MASTER_KEY },
        () => stub,
      );
      expect(startHttp.status).toBe(302);
      const authzLocation = startHttp.headers.get("Location") ?? "";
      const authzUrl = new URL(authzLocation);
      expect(authzUrl.origin).toBe("https://accounts.google.com");
      expect(authzUrl.searchParams.get("client_id")).toBe("google-batch-cid");
      expect(authzUrl.searchParams.get("code_challenge_method")).toBe("S256");
      const expectedScope = target === "gws-mcp" ? "openid email" : `https://www.googleapis.com/auth/${GOOGLE_READ_SCOPES[target]}`;
      expect(authzUrl.searchParams.get("scope")).toBe(expectedScope);

      const cookiePair = extractCookiePair(startHttp.headers.get("Set-Cookie"));
      seenNonces.add(cookiePair);

      const callbackUrl = new URL(authzUrl.searchParams.get("redirect_uri") ?? "");
      callbackUrl.searchParams.set("code", `auth-code-step-${step + 1}`);
      callbackUrl.searchParams.set("state", authzUrl.searchParams.get("state") ?? "");

      const cbHttp = await handleWorkerRequest(
        new Request(callbackUrl.toString(), {
          method: "GET",
          headers: { Cookie: cookiePair },
        }),
        { MCPFS_MASTER_KEY: MASTER_KEY },
        () => stub,
      );
      expect(cbHttp.status).toBe(302);
      // Flow cookie must be cleared on every callback
      expect(cbHttp.headers.get("Set-Cookie")).toContain("Max-Age=0");
      const nextLoc = cbHttp.headers.get("Location") ?? "";

      // Cookieless reload / duplicate delivery of the completed batch callback must
      // replay the exact same redirect URL without advancing twice or mutating state
      if (step === 0 || step === targets.length - 1) {
        const cookielessReplay = await handleWorkerRequest(
          new Request(callbackUrl.toString(), { method: "GET" }),
          { MCPFS_MASTER_KEY: MASTER_KEY },
          () => stub,
        );
        expect(cookielessReplay.status).toBe(302);
        expect(cookielessReplay.headers.get("Location")).toBe(nextLoc);
      }

      const nextTarget = targets[step + 1];
      if (nextTarget) {
        expect(nextLoc).toContain(nextTarget === "gws-mcp" ? "/auth/mcp/start?flow=" : "/api/auth/connector/start?flow=");
        nextStartUrl = nextLoc;
      } else {
        // Final callback redirects to /oauth_apps with summary
        const finalUrl = new URL(nextLoc, origin);
        expect(finalUrl.pathname).toBe("/oauth_apps");
        expect(finalUrl.searchParams.get("connect_app")).toBe(app.id);
        expect(finalUrl.searchParams.get("connect_total")).toBe(String(targets.length));
        expect(finalUrl.searchParams.get("connect_done")).toBe(targets.join(","));
        expect(finalUrl.searchParams.get("connect_failed")).toBeNull();
        expect(finalUrl.searchParams.get("connect_remaining")).toBeNull();
      }
    }

    expect(seenNonces.size).toBe(targets.length);
    expect(tokenRequests).toHaveLength(targets.length);
    for (const req of tokenRequests) {
      expect(req.body).toContain("client_id=google-batch-cid");
      expect(req.body).toContain(`client_secret=${encodeURIComponent(googleSecret)}`);
    }

    // Each selected target has its own grant bound to this app; no write server was created.
    for (const name of targets) {
      const row = readServerRow(sql, name);
      expect(row?.status).toBe("ready");
      expect(row?.oauth_app_id).toBe(app.id);
      expect(row?.oauth_grant_enc).toBeTruthy();
    }
    for (const name of GOOGLE_WRITE_TARGETS) expect(readServerRow(sql, name)).toBeNull();

    // Re-triggering Connect returns already_connected without starting any flow
    const againRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${app.id}/connect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(againRes.status).toBe(200);
    const againJson = await readJson<OAuthAppConnectStartResponse>(againRes);
    expect(againJson).toMatchObject({
      status: "already_connected",
      total: 0,
      targets: [],
      skipped: targets,
      signInUrl: null,
    });
  });

  it("connects a write preset only when selected and skips already-connected defaults", async () => {
    const origin = "https://alice.mcpfs.xyz";
    const token = generateDeviceToken("alice");
    const { sql, stub, storage, env } = createRealAccountHarness({
      userId: "alice",
      selfOrigin: origin,
      validToken: token,
    });
    await ensureAccountMetaRow(sql, "alice", origin);

    const createGoogle = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "google",
          name: "Google",
          clientId: "g-cid",
        }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const googleApp = (await readJson<{ app: OAuthAppView }>(createGoogle)).app;

    // Pre-connect Gmail
    const gmailCfg = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: "gmail" });
    const grantEnc = await encryptJsonEnvelope({
      payload: { accessToken: "existing-gmail-token", refreshToken: null, expiresAtMs: null, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"] },
      purpose: "oauth-grant",
      accountId: "alice",
      serverName: "gmail",
      masterKeyMaterial: MASTER_KEY,
    });
    sql.exec(
      `INSERT INTO servers (name, url, kind, connector_config_json, has_headers, updated_at, status, oauth_grant_enc, oauth_app_id)
       VALUES ('gmail', 'https://gmail.googleapis.com', 'oauth_api', ?, 0, '2026-12-24T00:00:00Z', 'ready', ?, ?)`,
      JSON.stringify(gmailCfg),
      grantEnc,
      googleApp.id,
    );
    sql.exec(`UPDATE servers SET oauth_client_enc = ?, oauth_verified_scope = ? WHERE name = 'gmail'`,
      await encryptJsonEnvelope({ payload: { clientId: "g-cid" }, purpose: "oauth-client", accountId: "alice", serverName: "gmail", masterKeyMaterial: MASTER_KEY }),
      "https://www.googleapis.com/auth/gmail.readonly",
    );

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ access_token: "fresh-cal-tok", expires_in: 3600, token_type: "Bearer" }),
    );

    // Explicit selection stages only this write preset.
    const singleRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${googleApp.id}/connect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ targets: ["google-calendar-write"] }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(singleRes.status).toBe(200);
    const singleJson = await readJson<OAuthAppConnectStartResponse>(singleRes);
    expect(singleJson.total).toBe(1);
    expect(singleJson.targets).toEqual(["google-calendar-write"]);
    expect(singleJson.skipped).toEqual([]);

    // A pending explicit write can still be continued, but Connect All must not take it over.
    const whilePending = await startOAuthAppConnectBatch({
      storage, env, armPruneAlarm: async () => undefined, userId: "alice", appId: googleApp.id, selfOrigin: origin,
    });
    expect(whilePending.targets).toEqual(GOOGLE_READ_TARGETS.filter((name) => name !== "gmail"));

    const startHttp = await handleWorkerRequest(
      new Request(singleJson.signInUrl ?? "", { method: "GET" }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const authzUrl = new URL(startHttp.headers.get("Location") ?? "");
    expect(authzUrl.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/calendar.events");
    const cookiePair = extractCookiePair(startHttp.headers.get("Set-Cookie"));
    const cbUrl = new URL(authzUrl.searchParams.get("redirect_uri") ?? "");
    cbUrl.searchParams.set("code", "cal-code");
    cbUrl.searchParams.set("state", authzUrl.searchParams.get("state") ?? "");

    const cbHttp = await handleWorkerRequest(
      new Request(cbUrl.toString(), { method: "GET", headers: { Cookie: cookiePair } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(cbHttp.status).toBe(302);
    const finalUrl = new URL(cbHttp.headers.get("Location") ?? "", origin);
    expect(finalUrl.pathname).toBe("/oauth_apps");
    expect(finalUrl.searchParams.get("connect_total")).toBe("1");
    expect(finalUrl.searchParams.get("connect_done")).toBe("google-calendar-write");
    expect(readServerRow(sql, "google-calendar-write")?.oauth_app_id).toBe(googleApp.id);

    // Generic connect ignores the opt-in preset, even after it has been bound.
    const remainingRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${googleApp.id}/connect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const remainingJson = await readJson<OAuthAppConnectStartResponse>(remainingRes);
    expect(remainingJson.status).toBe("pending_auth");
    expect(remainingJson.targets).toEqual(GOOGLE_READ_TARGETS.filter((name) => name !== "gmail"));
    expect(remainingJson.skipped).toEqual(["gmail"]);

    // If another connection takes a queued name, its write scope must not replace the selected read scope.
    const nextQueuedName = remainingJson.targets[1]!;
    const docsWrite = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: "google-docs-write" });
    sql.exec(
      `INSERT INTO servers (name, url, kind, connector_config_json, has_headers, updated_at, status, oauth_app_id)
       VALUES (?, ?, 'oauth_api', ?, 0, '2026-12-24T00:00:00Z', 'needs_sign_in', ?)`,
      nextQueuedName, docsWrite.apiOrigin, JSON.stringify(docsWrite), googleApp.id,
    );
    const flow = new URL(remainingJson.signInUrl ?? "").searchParams.get("flow") ?? "";
    const advanced = await advanceOAuthAppConnectBatch({
      storage, env, armPruneAlarm: async () => undefined, userId: "alice", selfOrigin: origin,
      batchId: remainingJson.batchId, flowHash: await sha256Hex(flow),
      outcome: { ok: true, serverName: "google-calendar" },
    });
    const stopped = new URL(advanced.redirectUrl ?? "", origin);
    expect(stopped.pathname).toBe("/oauth_apps");
    expect(stopped.searchParams.get("connect_failed")).toBe(nextQueuedName);
    expect(stopped.searchParams.get("connect_error")).toContain("changed");
  });

  it("stops cleanly on mid-batch cancel/failure, returns partial progress + retryable remaining, redacts secrets, and never loops", async () => {
    const origin = "https://alice.mcpfs.xyz";
    const token = generateDeviceToken("alice");
    const { sql, storage, env, stub } = createRealAccountHarness({
      userId: "alice",
      selfOrigin: origin,
      validToken: token,
    });
    await ensureAccountMetaRow(sql, "alice", origin);

    const secretVal = "super-sensitive-oauth-secret-do-not-expose";
    const createRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "google",
          name: "Google",
          clientId: "g-fail-cid",
          clientSecret: secretVal,
        }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const app = (await readJson<{ app: OAuthAppView }>(createRes)).app;

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ access_token: "gmail-ok-token", expires_in: 3600, token_type: "Bearer" }),
    );

    // Start with the default read targets.
    const startRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${app.id}/connect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const startJson = await readJson<OAuthAppConnectStartResponse>(startRes);
    expect(startJson.targets).toEqual(GOOGLE_READ_TARGETS);

    // First target (gmail) succeeds and redirects to google-calendar start
    const start1 = await handleWorkerRequest(
      new Request(startJson.signInUrl ?? ""),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const authz1 = new URL(start1.headers.get("Location") ?? "");
    const cookie1 = extractCookiePair(start1.headers.get("Set-Cookie"));
    const cb1Url = new URL(authz1.searchParams.get("redirect_uri") ?? "");
    cb1Url.searchParams.set("code", "gmail-code");
    cb1Url.searchParams.set("state", authz1.searchParams.get("state") ?? "");
    const cb1 = await handleWorkerRequest(
      new Request(cb1Url.toString(), { headers: { Cookie: cookie1 } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(cb1.status).toBe(302);
    const step2StartUrl = cb1.headers.get("Location") ?? "";
    expect(step2StartUrl).toContain("/api/auth/connector/start?flow=");

    // Second target (google-calendar): user declines consent (?error=access_denied)
    const start2 = await handleWorkerRequest(
      new Request(step2StartUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const authz2 = new URL(start2.headers.get("Location") ?? "");
    const cookie2 = extractCookiePair(start2.headers.get("Set-Cookie"));
    const cb2Url = new URL(authz2.searchParams.get("redirect_uri") ?? "");
    cb2Url.searchParams.set("error", "access_denied");
    cb2Url.searchParams.set("state", authz2.searchParams.get("state") ?? "");
    const cb2 = await handleWorkerRequest(
      new Request(cb2Url.toString(), { headers: { Cookie: cookie2 } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(cb2.status).toBe(302);
    const stoppedUrl = new URL(cb2.headers.get("Location") ?? "", origin);
    expect(stoppedUrl.pathname).toBe("/oauth_apps");
    expect(stoppedUrl.searchParams.get("connect_app")).toBe(app.id);
    expect(stoppedUrl.searchParams.get("connect_total")).toBe(String(GOOGLE_READ_TARGETS.length));
    expect(stoppedUrl.searchParams.get("connect_done")).toBe("gmail");
    expect(stoppedUrl.searchParams.get("connect_failed")).toBe("google-calendar");
    expect(stoppedUrl.searchParams.get("connect_remaining")).toBe(GOOGLE_READ_TARGETS.slice(2).join(","));
    expect(stoppedUrl.searchParams.get("connect_cancelled")).toBe("1");

    // Gmail stayed connected; the failed and remaining targets did not.
    expect(readServerRow(sql, "gmail")?.status).toBe("ready");
    for (const name of GOOGLE_READ_TARGETS.slice(1)) expect(readServerRow(sql, name)).toBeNull();

    // Retry remaining targets; simulate upstream token exchange error that echoes the client secret!
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "invalid_client",
          error_description: `Rejected secret ${secretVal}`,
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    );

    const retryRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${app.id}/connect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ targets: ["google-calendar", "google-drive"] }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(retryRes.status).toBe(200);
    const retryJson = await readJson<OAuthAppConnectStartResponse>(retryRes);
    expect(retryJson.targets).toEqual(["google-calendar", "google-drive"]);

    const retryStart = await handleWorkerRequest(
      new Request(retryJson.signInUrl ?? ""),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const retryAuthz = new URL(retryStart.headers.get("Location") ?? "");
    const retryCookie = extractCookiePair(retryStart.headers.get("Set-Cookie"));
    const retryCbUrl = new URL(retryAuthz.searchParams.get("redirect_uri") ?? "");
    retryCbUrl.searchParams.set("code", "bad-code");
    retryCbUrl.searchParams.set("state", retryAuthz.searchParams.get("state") ?? "");
    const retryCb = await handleWorkerRequest(
      new Request(retryCbUrl.toString(), { headers: { Cookie: retryCookie } }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(retryCb.status).toBe(302);
    const retryLoc = retryCb.headers.get("Location") ?? "";
    expect(retryLoc).not.toContain(secretVal);
    const retryStopped = new URL(retryLoc, origin);
    expect(retryStopped.pathname).toBe("/oauth_apps");
    expect(retryStopped.searchParams.get("connect_failed")).toBe("google-calendar");
    expect(retryStopped.searchParams.get("connect_remaining")).toBe("google-drive");
    expect(retryStopped.searchParams.get("connect_error")).toContain("HTTP 400");

    // Defense-in-depth: even if an upstream error message directly echoes a client secret,
    // advanceOAuthAppConnectBatch redacts it before putting connect_error in the redirect URL.
    const redactBatch = await startOAuthAppConnectBatch({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      appId: app.id,
      targets: ["google-calendar"],
      selfOrigin: origin,
    });
    const redactFlowToken = new URL(redactBatch.signInUrl ?? "").searchParams.get("flow") ?? "";
    const redactFlowHash = await sha256Hex(redactFlowToken);
    const redactedAdvance = await advanceOAuthAppConnectBatch({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      batchId: redactBatch.batchId,
      flowHash: redactFlowHash,
      outcome: { ok: false, error: `Upstream rejected secret ${secretVal}` },
      selfOrigin: origin,
    });
    expect(redactedAdvance.matched).toBe(true);
    expect(redactedAdvance.redirectUrl).not.toContain(secretVal);
    expect(redactedAdvance.redirectUrl).toContain("REDACTED");

    // Idempotent replay of advanceOAuthAppConnectBatch returns the exact same redirect and never loops
    const flowToken = new URL(retryJson.signInUrl ?? "").searchParams.get("flow") ?? "";
    const flowHash = await sha256Hex(flowToken);
    const replay = await advanceOAuthAppConnectBatch({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      batchId: retryJson.batchId,
      flowHash,
      outcome: { ok: false, error: "duplicate delivery" },
      selfOrigin: origin,
    });
    expect(replay).toEqual({ matched: true, redirectUrl: retryLoc });
  });

  it("enforces security invariants: bad/foreign state, missing CSRF cookie, cross-account isolation, and returnTo sanitization", async () => {
    const aliceOrigin = "https://alice.mcpfs.xyz";
    const bobOrigin = "https://bob.mcpfs.xyz";
    const aliceToken = generateDeviceToken("alice");
    const bobToken = generateDeviceToken("bob");

    const alice = createRealAccountHarness({
      userId: "alice",
      selfOrigin: aliceOrigin,
      validToken: aliceToken,
    });
    const bob = createRealAccountHarness({
      userId: "bob",
      selfOrigin: bobOrigin,
      validToken: bobToken,
    });
    await ensureAccountMetaRow(alice.sql, "alice", aliceOrigin);
    await ensureAccountMetaRow(bob.sql, "bob", bobOrigin);

    const resolveStub = (userId: string) => (userId === "alice" ? alice.stub : bob.stub);

    const createAliceApp = await handleWorkerRequest(
      new Request(`${aliceOrigin}/api/oauth-apps`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "spotify", name: "Alice Spotify", clientId: "sp-cid" }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      resolveStub,
    );
    const aliceApp = (await readJson<{ app: OAuthAppView }>(createAliceApp)).app;

    // 1. Open redirect attempts in returnTo are sanitized back to /oauth_apps
    for (const badReturnTo of [
      "https://evil.example/phish",
      "//evil.example/phish",
      "javascript:alert(1)",
      "/oauth/authorize?client_id=abc",
      "/oauth_apps\r\nSet-Cookie: evil=1",
    ]) {
      expect(sanitizeBatchReturnTo(badReturnTo)).toBe("/oauth_apps");
    }
    expect(sanitizeBatchReturnTo("/mcp_servers?foo=bar")).toBe("/mcp_servers");
    expect(parseOAuthAppConnectInput({ returnTo: "https://evil.example" }).returnTo).toBe(
      "/oauth_apps",
    );
    const summaryUrl = buildBatchSummaryRedirectUrl({
      returnTo: "https://evil.example/steal",
      appId: aliceApp.id,
      total: 1,
      connected: ["spotify"],
      skipped: [],
      failed: [],
      remaining: [],
    });
    expect(summaryUrl.startsWith("/oauth_apps?")).toBe(true);
    expect(summaryUrl).not.toContain("evil.example");

    // 2. Start batch for Alice with an attempted evil returnTo -> sanitized to /oauth_apps
    const startRes = await handleWorkerRequest(
      new Request(`${aliceOrigin}/api/oauth-apps/${aliceApp.id}/connect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ returnTo: "https://evil.example/redirect" }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      resolveStub,
    );
    expect(startRes.status).toBe(200);
    const startJson = await readJson<OAuthAppConnectStartResponse>(startRes);

    // 3. Cross-account start attempt on Bob's subdomain with Alice's flow token -> 403
    const crossSubdomainStart = await handleWorkerRequest(
      new Request((startJson.signInUrl ?? "").replace(aliceOrigin, bobOrigin)),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      resolveStub,
    );
    expect(crossSubdomainStart.status).toBe(403);

    // Legitimately open on Alice's origin
    const opened = await handleWorkerRequest(
      new Request(startJson.signInUrl ?? ""),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      resolveStub,
    );
    expect(opened.status).toBe(302);
    const authzUrl = new URL(opened.headers.get("Location") ?? "");
    const validState = authzUrl.searchParams.get("state") ?? "";
    const cookiePair = extractCookiePair(opened.headers.get("Set-Cookie"));

    // 4. Tampered state -> 400 HTML, does not advance batch
    const badStateCb = await handleWorkerRequest(
      new Request(
        `${aliceOrigin}/api/auth/connector/callback?code=abc&state=${encodeURIComponent(`${validState}tampered`)}`,
        { headers: { Cookie: cookiePair } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      resolveStub,
    );
    expect(badStateCb.status).toBe(400);

    // 5. Missing CSRF cookie -> 403 HTML, does not advance batch
    const noCookieCb = await handleWorkerRequest(
      new Request(
        `${aliceOrigin}/api/auth/connector/callback?code=abc&state=${encodeURIComponent(validState)}`,
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      resolveStub,
    );
    expect(noCookieCb.status).toBe(403);

    // 6. Cross-account callback: Alice's sealed state replayed on Bob's subdomain -> 403
    const crossSubdomainCb = await handleWorkerRequest(
      new Request(
        `${bobOrigin}/api/auth/connector/callback?code=abc&state=${encodeURIComponent(validState)}`,
        { headers: { Cookie: cookiePair } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      resolveStub,
    );
    expect(crossSubdomainCb.status).toBe(403);

    // 7. Cross-account batch advance: Bob cannot advance Alice's batchId
    const flowToken = new URL(startJson.signInUrl ?? "").searchParams.get("flow") ?? "";
    const aliceFlowHash = await sha256Hex(flowToken);
    const bobAdvance = await advanceOAuthAppConnectBatch({
      storage: bob.storage,
      env: bob.env,
      armPruneAlarm: async () => undefined,
      userId: "bob",
      batchId: startJson.batchId,
      flowHash: aliceFlowHash,
      outcome: { ok: true, serverName: "spotify" },
      selfOrigin: bobOrigin,
    });
    expect(bobAdvance).toEqual({ matched: false, redirectUrl: null });

    // 8. Forged foreign state sealed with wrong flowHash cannot advance Alice's batch
    const wrongFlowHash = await sha256Hex("unrelated-flow");
    const wrongAdvance = await advanceOAuthAppConnectBatch({
      storage: alice.storage,
      env: alice.env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      batchId: startJson.batchId,
      flowHash: wrongFlowHash,
      outcome: { ok: true, serverName: "spotify" },
      selfOrigin: aliceOrigin,
    });
    expect(wrongAdvance).toEqual({ matched: false, redirectUrl: null });

    // 9. Foreign state sealed with a different key is rejected with 400
    const foreignState = await sealFlowState(
      {
        v: 1,
        accountId: "alice",
        serverName: "spotify",
        flowHash: aliceFlowHash,
        nonceHash: await sha256Hex("nonce"),
        exp: Date.now() + 60_000,
      },
      "wrong-master-key-0123456789abcdef",
    );
    const foreignCb = await handleWorkerRequest(
      new Request(
        `${aliceOrigin}/api/auth/connector/callback?code=abc&state=${encodeURIComponent(foreignState)}`,
        { headers: { Cookie: cookiePair } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      resolveStub,
    );
    expect(foreignCb.status).toBe(400);

    // 10. Marker parser rejects malformed batch IDs
    expect(parseBatchIdFromReturnTo("/oauth_apps?batch=evil")).toBeNull();
    expect(parseBatchIdFromReturnTo("https://evil.com/oauth_apps?batch=oab_0123456789abcdef0123")).toBeNull();

    // 11. Unknown targets in POST /api/oauth-apps/:id/connect are rejected with 400
    const badTarget = await startOAuthAppConnectBatch({
      storage: alice.storage,
      env: alice.env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      appId: aliceApp.id,
      targets: ["gmail"],
      selfOrigin: aliceOrigin,
    }).catch((err: unknown) => err);
    expect(badTarget).toBeInstanceOf(HttpError);
    expect(isRecord(badTarget) ? badTarget.status : undefined).toBe(400);
  });

  it("does not abort a running connect-all batch when a duplicate callback returns retryable oauth_in_progress (503)", async () => {
    const origin = "https://alice.mcpfs.xyz";
    const token = generateDeviceToken("alice");
    const { sql, stub } = createRealAccountHarness({
      userId: "alice",
      selfOrigin: origin,
      validToken: token,
    });
    await ensureAccountMetaRow(sql, "alice", origin);

    const createRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: "google",
          name: "Google Cloud",
          clientId: "google-client-503.apps.googleusercontent.com",
          clientSecret: "google-secret-503",
        }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(createRes.status).toBe(201);
    const { app } = (await createRes.json()) as { app: { id: string } };

    // Start a 2-target batch: gmail -> google-calendar
    const startRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${encodeURIComponent(app.id)}/connect`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ targets: ["gmail", "google-calendar"] }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as { batchId: string; signInUrl: string };

    // Open step 1 (gmail) to obtain flow cookie + sealed state
    const step1Open = await handleWorkerRequest(
      new Request(startJson.signInUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(step1Open.status).toBe(302);
    const step1Cookie = extractCookiePair(step1Open.headers.get("Set-Cookie"));
    const step1State = new URL(step1Open.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    expect(step1State).toBeTruthy();

    // Simulate a duplicate callback hitting retryable 503 oauth_in_progress while primary exchange is in flight
    const inProgressStub: AccountStub = {
      ...stub,
      completeOAuthFlow: async () => ({
        ok: false,
        status: 503,
        error: "Sign-in is still completing. Please retry in a moment.",
        errorCode: "oauth_in_progress",
      }),
    };
    const dup503Res = await handleWorkerRequest(
      new Request(
        `${origin}/api/auth/connector/callback?code=google-code-1&state=${encodeURIComponent(step1State)}`,
        { headers: { Cookie: step1Cookie } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => inProgressStub,
    );
    expect(dup503Res.status).toBe(503);
    expect(dup503Res.headers.get("Retry-After")).toBe("2");
    // Must preserve the flow cookie so retry works
    expect(dup503Res.headers.get("Set-Cookie")).toBeNull();

    // Batch must STILL be running (NOT stopped or poisoned with last_completed_flow_hash)
    const batchAfter503 = sql
      .exec<{
        status: string;
        current_flow_hash: string | null;
        last_completed_flow_hash: string | null;
        last_redirect_url: string | null;
      }>(
        "SELECT status, current_flow_hash, last_completed_flow_hash, last_redirect_url FROM oauth_app_connect_batches WHERE batch_id = ?",
        startJson.batchId,
      )
      .toArray()[0];
    expect(batchAfter503?.status).toBe("running");
    expect(batchAfter503?.current_flow_hash).toBeTruthy();
    expect(batchAfter503?.last_completed_flow_hash).toBeNull();
    expect(batchAfter503?.last_redirect_url).toBeNull();

    // Now the primary callback finishes token exchange and advances the batch normally!
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://oauth2.googleapis.com/token") {
          return Response.json({
            access_token: "google-tok-ok",
            refresh_token: "google-ref-ok",
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }),
    );

    const step1Cb = await handleWorkerRequest(
      new Request(
        `${origin}/api/auth/connector/callback?code=google-code-1&state=${encodeURIComponent(step1State)}`,
        { headers: { Cookie: step1Cookie } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(step1Cb.status).toBe(302);
    const step2StartUrl = step1Cb.headers.get("Location") ?? "";
    expect(step2StartUrl).toContain("/api/auth/connector/start?flow=");

    // Finish step 2 (google-calendar) and verify the entire batch completes cleanly
    const step2Open = await handleWorkerRequest(
      new Request(step2StartUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(step2Open.status).toBe(302);
    const step2Cookie = extractCookiePair(step2Open.headers.get("Set-Cookie"));
    const step2State = new URL(step2Open.headers.get("Location") ?? "").searchParams.get("state") ?? "";

    const step2Cb = await handleWorkerRequest(
      new Request(
        `${origin}/api/auth/connector/callback?code=google-code-2&state=${encodeURIComponent(step2State)}`,
        { headers: { Cookie: step2Cookie } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(step2Cb.status).toBe(302);
    const doneUrl = new URL(step2Cb.headers.get("Location") ?? "", origin);
    expect(doneUrl.pathname).toBe("/oauth_apps");
    expect(doneUrl.searchParams.get("connect_done")).toBe("gmail,google-calendar");
    expect(doneUrl.searchParams.get("connect_failed")).toBeNull();
  });

  it("coalesces concurrent duplicate callbacks for the same batch step so next-step flow token is never overwritten", async () => {
    const origin = "https://alice.mcpfs.xyz";
    const token = generateDeviceToken("alice");
    const { storage, sql, env, stub } = createRealAccountHarness({
      userId: "alice",
      selfOrigin: origin,
      validToken: token,
    });
    await ensureAccountMetaRow(sql, "alice", origin);

    const createRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: "google",
          name: "Google Concurrency",
          clientId: "google-client-race.apps.googleusercontent.com",
          clientSecret: "google-secret-race",
        }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const { app } = (await createRes.json()) as { app: { id: string } };

    // Start 2-target batch: gmail -> google-calendar
    const startRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${encodeURIComponent(app.id)}/connect`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ targets: ["gmail", "google-calendar"] }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const startJson = (await startRes.json()) as { batchId: string; signInUrl: string };

    // Open step 1 (gmail)
    const step1Open = await handleWorkerRequest(
      new Request(startJson.signInUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(step1Open.status).toBe(302);
    const step1Cookie = extractCookiePair(step1Open.headers.get("Set-Cookie"));
    const step1State = new URL(step1Open.headers.get("Location") ?? "").searchParams.get("state") ?? "";

    // Hold Google token exchange open until BOTH duplicate callback requests are in flight
    let releaseTokenExchange!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      releaseTokenExchange = resolve;
    });
    let tokenFetchCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://oauth2.googleapis.com/token") {
          tokenFetchCount += 1;
          await tokenGate;
          return Response.json({
            access_token: "google-tok-race",
            refresh_token: "google-ref-race",
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }),
    );

    const makeStep1Cb = () =>
      handleWorkerRequest(
        new Request(
          `${origin}/api/auth/connector/callback?code=race-code-1&state=${encodeURIComponent(step1State)}`,
          { headers: { Cookie: step1Cookie } },
        ),
        { MCPFS_MASTER_KEY: MASTER_KEY },
        () => stub,
      );

    // Fire BOTH duplicate callbacks concurrently — both coalesce in completeOAuthFlow and
    // simultaneously invoke advanceOAuthAppConnectBatch for the exact same step 1 flowHash.
    const cb1Promise = makeStep1Cb();
    const cb2Promise = makeStep1Cb();
    // Let both reach completeOAuthFlow before releasing token exchange
    await new Promise((resolve) => setTimeout(resolve, 15));
    releaseTokenExchange();

    const [cb1, cb2] = await Promise.all([cb1Promise, cb2Promise]);
    expect(tokenFetchCount).toBe(1);
    expect(cb1.status).toBe(302);
    expect(cb2.status).toBe(302);
    const loc1 = cb1.headers.get("Location");
    const loc2 = cb2.headers.get("Location");
    expect(loc1).toBeTruthy();
    // Both callbacks MUST receive the exact same step-2 sign-in URL
    expect(loc2).toBe(loc1);
    expect(loc1).toContain("/api/auth/connector/start?flow=");

    // Step 2's staged flow token must NOT have been deleted by a racing second staging call!
    const step2Open = await handleWorkerRequest(
      new Request(loc1 ?? ""),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(step2Open.status).toBe(302);
    expect(step2Open.headers.get("Location")).toContain("https://accounts.google.com/o/oauth2/v2/auth");

    // Batch advanced exactly once: current_index = 1, connected = ["gmail"]
    const batchMid = sql
      .exec<{ status: string; current_index: number; connected_json: string; current_flow_hash: string | null }>(
        "SELECT status, current_index, connected_json, current_flow_hash FROM oauth_app_connect_batches WHERE batch_id = ?",
        startJson.batchId,
      )
      .toArray()[0];
    expect(batchMid?.status).toBe("running");
    expect(batchMid?.current_index).toBe(1);
    expect(JSON.parse(batchMid?.connected_json ?? "[]")).toEqual(["gmail"]);

    // Direct concurrent advanceOAuthAppConnectBatch for step 2's flowHash ALSO coalesces cleanly
    const step2FlowHash = batchMid?.current_flow_hash ?? "";
    expect(step2FlowHash).toBeTruthy();
    const [adv1, adv2] = await Promise.all([
      advanceOAuthAppConnectBatch({
        storage,
        env,
        armPruneAlarm: async () => undefined,
        userId: "alice",
        batchId: startJson.batchId,
        flowHash: step2FlowHash,
        outcome: { ok: true, serverName: "google-calendar" },
        selfOrigin: origin,
      }),
      advanceOAuthAppConnectBatch({
        storage,
        env,
        armPruneAlarm: async () => undefined,
        userId: "alice",
        batchId: startJson.batchId,
        flowHash: step2FlowHash,
        outcome: { ok: true, serverName: "google-calendar" },
        selfOrigin: origin,
      }),
    ]);
    expect(adv1.matched).toBe(true);
    expect(adv2).toEqual(adv1);
    expect(adv1.redirectUrl).toContain("connect_done=gmail%2Cgoogle-calendar");

    // Stale flowHash CAS guard: calling advance with an unrelated stale flowHash never regresses completed batch
    const staleAdv = await advanceOAuthAppConnectBatch({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      batchId: startJson.batchId,
      flowHash: await sha256Hex("stale-step-flow"),
      outcome: { ok: false, error: "stale error", declined: false },
      selfOrigin: origin,
    });
    expect(staleAdv).toEqual({ matched: false, redirectUrl: null });
    const batchFinal = sql
      .exec<{ status: string; current_index: number }>(
        "SELECT status, current_index FROM oauth_app_connect_batches WHERE batch_id = ?",
        startJson.batchId,
      )
      .toArray()[0];
    expect(batchFinal).toEqual({ status: "completed", current_index: 2 });
  });

  it("clears servers.oauth_app_id and pending_oauth_servers.oauth_app_id when switching to a manual OAuth client", async () => {
    const origin = "https://alice.mcpfs.xyz";
    const token = generateDeviceToken("alice");
    const { sql, stub } = createRealAccountHarness({
      userId: "alice",
      selfOrigin: origin,
      validToken: token,
    });
    await ensureAccountMetaRow(sql, "alice", origin);

    // Create a custom OAuth app and connect a custom MCP server explicitly bound to it
    const createRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: "custom",
          name: "Corp SSO App",
          clientId: "corp-app-client-id",
          clientSecret: "corp-app-secret",
          authorizationEndpoint: "https://auth.corp.example/authorize",
          tokenEndpoint: "https://auth.corp.example/token",
        }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(createRes.status).toBe(201);
    const { app } = (await createRes.json()) as { app: { id: string } };

    // Insert a connected MCP server explicitly bound to this OAuth app
    const nowIso = new Date().toISOString();
    const discoveryJson = JSON.stringify({
      resource: "https://mcp.corp.example/mcp",
      issuer: "https://auth.corp.example",
      authorizationEndpoint: "https://auth.corp.example/authorize",
      tokenEndpoint: "https://auth.corp.example/token",
      registrationEndpoint: null,
      scopes: ["mcp:read"],
    });
    sql.exec(
      `INSERT INTO servers (
         name, url, kind, connector_config_json, headers_enc, has_headers, updated_at,
         status, last_error, oauth_discovery_json, oauth_client_enc, oauth_grant_enc,
         oauth_generation, oauth_expires_at_ms, oauth_app_id
       ) VALUES (?, ?, 'mcp', NULL, NULL, 0, ?, 'ready', NULL, ?, ?, ?, 1, NULL, ?)`,
      "corp-mcp",
      "https://mcp.corp.example/mcp",
      nowIso,
      discoveryJson,
      "enc-client-app",
      "enc-grant-app",
      app.id,
    );

    // Confirm the app initially claims corp-mcp via matchSource === "explicit"
    const beforeConn = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${encodeURIComponent(app.id)}/connections`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(beforeConn.status).toBe(200);
    const beforeJson = (await beforeConn.json()) as {
      connections: Array<{ serverName: string; matchSource: string }>;
    };
    expect(beforeJson.connections.find((c) => c.serverName === "corp-mcp")?.matchSource).toBe("explicit");

    // Switch corp-mcp to a manually configured OAuth client via setServerOAuthClient
    const setManual = await stub.setServerOAuthClient(
      "alice",
      "corp-mcp",
      { clientId: "manual-client-id", clientSecret: "manual-client-secret" },
      origin,
    );
    expect(setManual.ok).toBe(true);
    if (!setManual.ok) throw new Error("Expected setServerOAuthClient ok");

    // servers.oauth_app_id must be cleared immediately
    const rowAfterManual = sql
      .exec<{ oauth_app_id: string | null }>("SELECT oauth_app_id FROM servers WHERE name = ?", "corp-mcp")
      .toArray()[0];
    expect(rowAfterManual?.oauth_app_id).toBeNull();

    // Complete the manual OAuth sign-in callback and verify oauth_app_id stays NULL
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://auth.corp.example/token") {
          return Response.json({
            access_token: "manual-access-tok",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "mcp:read",
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }),
    );

    const openManual = await handleWorkerRequest(
      new Request(setManual.value.signInUrl),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(openManual.status).toBe(302);
    const manualCookie = extractCookiePair(openManual.headers.get("Set-Cookie"));
    const manualState = new URL(openManual.headers.get("Location") ?? "").searchParams.get("state") ?? "";

    const cbManual = await handleWorkerRequest(
      new Request(
        `${origin}/auth/mcp/callback?code=manual-code&state=${encodeURIComponent(manualState)}`,
        { headers: { Cookie: manualCookie } },
      ),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(cbManual.status).toBe(200);

    const rowAfterCallback = sql
      .exec<{ oauth_app_id: string | null }>("SELECT oauth_app_id FROM servers WHERE name = ?", "corp-mcp")
      .toArray()[0];
    expect(rowAfterCallback?.oauth_app_id).toBeNull();

    // App connections no longer claims corp-mcp as explicit (only endpoint match if same endpoints, never explicit)
    const afterConn = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${encodeURIComponent(app.id)}/connections`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const afterJson = (await afterConn.json()) as {
      connections: Array<{ serverName: string; matchSource: string }>;
    };
    expect(afterJson.connections.find((c) => c.serverName === "corp-mcp")?.matchSource).not.toBe("explicit");

    // Also verify pending_oauth_servers.oauth_app_id is cleared when attaching a manual client to a pending server
    const now = Date.now();
    sql.exec(
      `INSERT INTO pending_oauth_servers (
         flow_id, flow_hash, server_name, url, kind, connector_config_json,
         headers_enc, has_headers, oauth_discovery_json, oauth_client_enc, oauth_app_id,
         status, tools_count, error, created_at_ms, expires_at_ms, return_to
       ) VALUES (?, ?, ?, ?, 'mcp', NULL, NULL, 0, ?, NULL, ?, 'pending', NULL, NULL, ?, ?, NULL)`,
      "flow-pending-manual",
      await sha256Hex("old-pending-flow"),
      "pending-corp-mcp",
      "https://pending.corp.example/mcp",
      discoveryJson,
      app.id,
      now,
      now + 600_000,
    );

    const setPendingManual = await stub.setServerOAuthClient(
      "alice",
      "pending-corp-mcp",
      { clientId: "pending-manual-client", clientSecret: "pending-manual-secret" },
      origin,
    );
    expect(setPendingManual.ok).toBe(true);
    const pendingAfter = sql
      .exec<{ oauth_app_id: string | null }>(
        "SELECT oauth_app_id FROM pending_oauth_servers WHERE flow_id = ?",
        "flow-pending-manual",
      )
      .toArray()[0];
    expect(pendingAfter?.oauth_app_id).toBeNull();
  });

  it("preserves servers.oauth_app_id across re-authentication via both prepareServerSignIn (with activePending) and createOAuthFlowLinkRow (without activePending), while still clearing it on manual client switch", async () => {
    const origin = "https://alice.mcpfs.xyz";
    const token = generateDeviceToken("alice");
    const { storage, sql, stub } = createRealAccountHarness({
      userId: "alice",
      selfOrigin: origin,
      validToken: token,
    });
    await ensureAccountMetaRow(sql, "alice", origin);

    // Create TWO Google OAuth apps so explicit oauth_app_id binding is the only thing keeping
    // the server exclusively attached to app 2 (detachment would shift or drop explicit ownership).
    const createApp = async (name: string, clientId: string) => {
      const res = await handleWorkerRequest(
        new Request(`${origin}/api/oauth-apps`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "google",
            name,
            clientId,
            clientSecret: `${clientId}-secret`,
          }),
        }),
        { MCPFS_MASTER_KEY: MASTER_KEY },
        () => stub,
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { app: { id: string } }).app;
    };
    const app1 = await createApp("Google Primary", "google-reauth-1.apps.googleusercontent.com");
    const app2 = await createApp("Google Secondary", "google-reauth-2.apps.googleusercontent.com");

    // Connect gmail explicitly via app2
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://oauth2.googleapis.com/token") {
          return Response.json({
            access_token: "google-reauth-access",
            refresh_token: "google-reauth-refresh",
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }),
    );

    const completeConnectorSignIn = async (signInUrl: string, code: string) => {
      const openRes = await handleWorkerRequest(
        new Request(signInUrl),
        { MCPFS_MASTER_KEY: MASTER_KEY },
        () => stub,
      );
      expect(openRes.status).toBe(302);
      const cookie = extractCookiePair(openRes.headers.get("Set-Cookie"));
      const state = new URL(openRes.headers.get("Location") ?? "").searchParams.get("state") ?? "";
      expect(state).toBeTruthy();
      return handleWorkerRequest(
        new Request(
          `${origin}/api/auth/connector/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
          { headers: { Cookie: cookie } },
        ),
        { MCPFS_MASTER_KEY: MASTER_KEY },
        () => stub,
      );
    };

    const startRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${encodeURIComponent(app2.id)}/connect`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ targets: ["gmail"] }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as { signInUrl: string };
    const initialCb = await completeConnectorSignIn(startJson.signInUrl, "code-initial");
    expect(initialCb.status).toBe(302);

    // Verify readServerRow & readServerRows both return oauth_app_id === app2.id
    expect(readServerRow(sql, "gmail")?.oauth_app_id).toBe(app2.id);
    expect(readServerRows(sql).find((r) => r.name === "gmail")?.oauth_app_id).toBe(app2.id);

    // Re-auth path A: prepareServerSignIn (creates pending_oauth_servers row -> activePending !== null)
    const prep = await stub.prepareServerSignIn("alice", "gmail", origin);
    expect(prep.ok).toBe(true);
    if (!prep.ok || !prep.value.signInUrl) {
      throw new Error("Expected prepareServerSignIn signInUrl");
    }
    const pendingRow = sql
      .exec<{ oauth_app_id: string | null }>(
        "SELECT oauth_app_id FROM pending_oauth_servers WHERE flow_id = ?",
        prep.value.flowId,
      )
      .toArray()[0];
    expect(pendingRow?.oauth_app_id).toBe(app2.id);

    const reauthACb = await completeConnectorSignIn(prep.value.signInUrl, "code-reauth-a");
    expect(reauthACb.status).toBe(200);
    expect(readServerRow(sql, "gmail")?.oauth_app_id).toBe(app2.id);

    // Re-auth path B: createOAuthFlowLinkRow (no pending_oauth_servers row -> activePending === null)
    const directLink = await createOAuthFlowLinkRow(
      storage.sql,
      async () => undefined,
      "alice",
      "gmail",
      origin,
      "oauth_api",
    );
    const reauthBCb = await completeConnectorSignIn(directLink, "code-reauth-b");
    expect(reauthBCb.status).toBe(200);
    expect(readServerRow(sql, "gmail")?.oauth_app_id).toBe(app2.id);

    // App 2 must still own gmail via matchSource === "explicit", and App 1 must NOT claim it
    const app2ConnsRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${encodeURIComponent(app2.id)}/connections`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const app2Conns = (await app2ConnsRes.json()) as OAuthAppConnectionsResponse;
    expect(app2Conns.connections.find((c) => c.serverName === "gmail")?.matchSource).toBe("explicit");

    const app1ConnsRes = await handleWorkerRequest(
      new Request(`${origin}/api/oauth-apps/${encodeURIComponent(app1.id)}/connections`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    const app1Conns = (await app1ConnsRes.json()) as OAuthAppConnectionsResponse;
    expect(app1Conns.connections.find((c) => c.serverName === "gmail")).toBeUndefined();

    // Switching to a manual client via setServerOAuthClient STILL clears oauth_app_id immediately and after callback
    const manualPrep = await stub.setServerOAuthClient(
      "alice",
      "gmail",
      { clientId: "manual-gmail-cid", clientSecret: "manual-gmail-secret" },
      origin,
    );
    expect(manualPrep.ok).toBe(true);
    if (!manualPrep.ok) throw new Error("Expected manual setServerOAuthClient ok");
    expect(readServerRow(sql, "gmail")?.oauth_app_id).toBeNull();

    const manualCb = await completeConnectorSignIn(manualPrep.value.signInUrl, "code-manual");
    expect(manualCb.status).toBe(200);
    expect(readServerRow(sql, "gmail")?.oauth_app_id).toBeNull();
  });
});
