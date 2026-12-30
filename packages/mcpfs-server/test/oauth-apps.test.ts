import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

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
  deleteAccountFromDurableObject,
  exportAccountDataFromSql,
} from "../src/account/identity/privacy-data";
import {
  ensureAccountOwnerSchema,
  executeAccountOwnershipAction,
  type OwnerSqlStorage,
} from "../src/account/identity/ownership";
import {
  collectStoredOAuthAppSecretPatterns,
  decryptOAuthAppSecret,
  executeAccountOAuthAppsAction,
  listOAuthAppRows,
  OAUTH_APP_ID_RE,
  OAUTH_APP_PROVIDER_KEYS,
  readOAuthAppRow,
  type OAuthAppAction,
  type OAuthAppView,
} from "../src/account/oauth-apps";
import {
  collectStoredAccountSecretPatterns,
  executeSingleOAuthRefresh,
  prepareOAuthForServerRow,
  stagePendingConnectorOAuthServer,
  stagePendingOAuthServer,
} from "../src/account/oauth-flow";
import { captureDoResult } from "../src/account/repos";
import {
  decryptStoredOAuthClient,
  decryptStoredOAuthGrant,
  ensureAccountMetaRow,
  ensureAccountSchema,
  readPendingOAuthServerByFlowId,
  readServerRow,
  type SqlExecLike,
} from "../src/account/store";
import {
  exchangeConnectorOAuthCode,
  refreshConnectorOAuthToken,
} from "../src/connectors/oauth";
import { buildValidatedConnectorConfig } from "../src/connectors/registry";
import { sanitizeWebReturnTo } from "../src/account/web-auth";
import { handleWorkerRequest, type AccountStub } from "../src/index";
import {
  encryptJsonEnvelope,
  generateDeviceToken,
  sha256Hex,
} from "../src/secrets";
import { AsyncMutex } from "../src/sync-lock";
import { isRecord } from "../src/types";

import { GOOGLE_TARGETS } from "./oauth/google-connect-fixture";

const MASTER_KEY = "test-master-key-for-oauth-apps-suite-0123456789";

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

function makeAccountStub(params: {
  readonly storage: DurableObjectStorage;
  readonly env: Record<string, string | undefined>;
  readonly validToken: string;
  readonly scopedToken?: string;
  readonly userId?: string;
  readonly setServerOAuthClient?: AccountStub["setServerOAuthClient"];
  readonly prepareServerSignIn?: AccountStub["prepareServerSignIn"];
}): AccountStub {
  const userId = params.userId ?? "alice";
  const unimplemented = () => {
    throw new Error("Unexpected AccountStub call");
  };
  return {
    login: unimplemented,
    verifyDeviceToken: async (token) => {
      if (token === params.validToken) {
        return { userId, deviceId: "dev-main", deviceName: "Laptop" };
      }
      if (params.scopedToken && token === params.scopedToken) {
        return {
          userId,
          deviceId: "dev-scoped",
          deviceName: "Scoped Agent",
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
    setServerOAuthClient: params.setServerOAuthClient ?? unimplemented,
    prepareServerSignIn: params.prepareServerSignIn ?? unimplemented,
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
    oauthApps: async (uid: string, action: OAuthAppAction, selfOrigin: string) =>
      captureDoResult(() =>
        executeAccountOAuthAppsAction({
          storage: params.storage,
          env: params.env,
          userId: uid,
          action,
          selfOrigin,
        }),
      ),
  };
}

describe("OAuth Apps store, encryption, export/delete & secret isolation", () => {
  it("encrypts clientSecret with AES-GCM, roundtrips decrypt, never returns secret in views, and includes in redaction patterns", async () => {
    const { storage, sql } = createSqliteStorage();
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };
    const selfOrigin = "https://alice.mcpfs.xyz";
    const secret = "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ecret-9876";

    const createdRes = await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin,
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Personal Google Cloud",
          clientId: "123456.apps.googleusercontent.com",
          clientSecret: secret,
        },
      },
    });
    expect("app" in createdRes).toBe(true);
    if (!("app" in createdRes)) throw new Error("Expected app");

    const app = createdRes.app;
    expect(app.id).toMatch(OAUTH_APP_ID_RE);
    expect(app.provider).toBe("google");
    expect(app.name).toBe("Personal Google Cloud");
    expect(app.clientId).toBe("123456.apps.googleusercontent.com");
    expect(app.hasClientSecret).toBe(true);
    expect(app.authorizationEndpoint).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(app.tokenEndpoint).toBe("https://oauth2.googleapis.com/token");
    expect(app.usage.connectors).toEqual(GOOGLE_TARGETS);
    expect(JSON.stringify(app)).not.toContain(secret);
    expect("clientSecret" in app).toBe(false);

    // Raw SQLite row stores AES-256-GCM envelope, never plaintext
    const row = requireDefined(readOAuthAppRow(sql, app.id), "stored row");
    const secretEnc = requireDefined(row.client_secret_enc, "client_secret_enc");
    expect(secretEnc).not.toContain(secret);
    expect(secretEnc).toContain('"alg":"AES-256-GCM"');

    // Decrypt roundtrip works with matching (accountId, appId, masterKey)
    const decrypted = await decryptOAuthAppSecret({
      userId: "alice",
      appId: app.id,
      secretEnc,
      masterKey: MASTER_KEY,
    });
    expect(decrypted).toBe(secret);

    // Cross-account AAD binding prevents decryption for a different user
    await expect(
      decryptOAuthAppSecret({
        userId: "bob",
        appId: app.id,
        secretEnc,
        masterKey: MASTER_KEY,
      }),
    ).rejects.toThrow();

    // Redaction pattern collectors include the OAuth app secret
    const directPatterns = await collectStoredOAuthAppSecretPatterns(sql, "alice", MASTER_KEY);
    expect(directPatterns).toContain(secret);

    const accountPatterns = await collectStoredAccountSecretPatterns(sql, env, "alice", selfOrigin);
    expect(accountPatterns).toContain(secret);
  });

  it("includes oauthApps metadata without secrets in GDPR export and purges oauth_apps on account delete", async () => {
    const { storage, sql } = createSqliteStorage();
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };
    const selfOrigin = "https://alice.mcpfs.xyz";
    const secret = "ghs_super_secret_oauth_app_value_123456";

    executeAccountOwnershipAction(sql, {
      type: "claim",
      email: "alice@example.com",
      createdAt: "2026-04-01T00:00:00Z",
    });

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin,
      action: {
        op: "create",
        input: {
          provider: "github",
          name: "Work GitHub",
          clientId: "Iv1.abcdef123456",
          clientSecret: secret,
        },
      },
    });

    const exported = exportAccountDataFromSql(sql, "alice", "2026-12-24T00:00:00Z");
    expect(exported.oauthApps).toHaveLength(1);
    expect(exported.oauthApps[0]?.provider).toBe("github");
    expect(exported.oauthApps[0]?.name).toBe("Work GitHub");
    expect(exported.oauthApps[0]?.clientId).toBe("Iv1.abcdef123456");
    expect(exported.oauthApps[0]?.hasClientSecret).toBe(true);

    const exportedJson = JSON.stringify(exported);
    expect(exportedJson).not.toContain(secret);
    expect(exportedJson).not.toContain("client_secret_enc");

    // Account delete purges oauth_apps table while preserving schema
    const fakeCtx = Object.assign(Object.create(null), {
      storage,
      getWebSockets: () => [],
    });
    const fakeArtifacts = Object.assign(Object.create(null), {
      delete: async () => undefined,
    });
    const deleted = await deleteAccountFromDurableObject({
      ctx: fakeCtx,
      artifacts: fakeArtifacts,
      username: "alice",
    });
    expect(deleted.deleted).toBe(true);
    expect(listOAuthAppRows(sql)).toHaveLength(0);
  });
});

describe("OAuth Apps HTTP API routes, auth, validation & CRUD", () => {
  it("enforces authentication, unscoped sessions, and 405 Method Not Allowed", async () => {
    const { storage } = createSqliteStorage();
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };
    const validToken = generateDeviceToken("alice");
    const scopedToken = generateDeviceToken("alice");
    const stub = makeAccountStub({ storage, env, validToken, scopedToken });
    const authEnv = { MCPFS_MASTER_KEY: MASTER_KEY, MCPFS_ADMIN_TOKEN: "admin-test-token" };

    // Unauthenticated requests rejected with 401 — including malformed IDs on PATCH/DELETE (must not leak 404 before auth)
    for (const [method, path] of [
      ["GET", "/api/oauth-apps"],
      ["POST", "/api/oauth-apps"],
      ["GET", "/api/oauth-apps/providers"],
      ["PATCH", "/api/oauth-apps/oa_0123456789abcdef"],
      ["DELETE", "/api/oauth-apps/oa_0123456789abcdef"],
      ["PATCH", "/api/oauth-apps/malformed-id"],
      ["DELETE", "/api/oauth-apps/malformed-id"],
    ] as const) {
      const res = await handleWorkerRequest(
        new Request(`https://alice.mcpfs.xyz${path}`, { method }),
        authEnv,
        () => stub,
      );
      expect(res.status, `${method} ${path} should require auth`).toBe(401);
    }

    // Invalid device token rejected with 401 even without admin token
    const badTokenRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/oauth-apps", {
        headers: { Authorization: `Bearer ${generateDeviceToken("alice")}` },
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(badTokenRes.status).toBe(401);

    // Scoped device session rejected with 403 on account OAuth apps CRUD — including malformed IDs
    for (const [method, path, body] of [
      ["GET", "/api/oauth-apps", undefined],
      [
        "POST",
        "/api/oauth-apps",
        JSON.stringify({ provider: "google", name: "G", clientId: "cid" }),
      ],
      ["PATCH", "/api/oauth-apps/oa_0123456789abcdef", JSON.stringify({ name: "X" })],
      ["DELETE", "/api/oauth-apps/oa_0123456789abcdef", undefined],
      ["PATCH", "/api/oauth-apps/malformed-id", JSON.stringify({ name: "X" })],
      ["DELETE", "/api/oauth-apps/malformed-id", undefined],
    ] as const) {
      const res = await handleWorkerRequest(
        new Request(`https://alice.mcpfs.xyz${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${scopedToken}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body } : {}),
        }),
        authEnv,
        () => stub,
      );
      expect(res.status, `scoped ${method} ${path}`).toBe(403);
    }

    // Wrong method returns 405 with Allow header
    const wrongMethod = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/oauth-apps", {
        method: "PUT",
        headers: { Authorization: `Bearer ${validToken}` },
      }),
      authEnv,
      () => stub,
    );
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("Allow")).toContain("GET");
    expect(wrongMethod.headers.get("Allow")).toContain("POST");
  });

  it("returns provider catalog with envConfigured flags (no secrets) and exact redirect URIs", async () => {
    const { storage } = createSqliteStorage();
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };
    const validToken = generateDeviceToken("alice");
    const stub = makeAccountStub({ storage, env, validToken });

    const res = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/oauth-apps/providers", {
        headers: { Authorization: `Bearer ${validToken}` },
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
      {
        connectorEnv: {
          OAUTH_GOOGLE_CLIENT_ID: "env-google-id",
          OAUTH_GOOGLE_CLIENT_SECRET: "env-google-secret-must-never-appear",
          OAUTH_SPOTIFY_CLIENT_ID: "env-spotify-id",
        },
      },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("env-google-secret-must-never-appear");
    expect(text).not.toContain("env-google-id");

    const json: unknown = JSON.parse(text);
    expect(isRecord(json)).toBe(true);
    if (!isRecord(json)) throw new Error("Expected object");
    expect(json.redirectUris).toEqual({
      connector: "https://alice.mcpfs.xyz/api/auth/connector/callback",
      mcp: "https://alice.mcpfs.xyz/auth/mcp/callback",
    });

    const providers = Array.isArray(json.providers) ? json.providers : [];
    const keys = providers.map((p) => (isRecord(p) ? p.key : null));
    expect(keys).toEqual([...OAUTH_APP_PROVIDER_KEYS]);

    const google = providers.find((p) => isRecord(p) && p.key === "google");
    const spotify = providers.find((p) => isRecord(p) && p.key === "spotify");
    const github = providers.find((p) => isRecord(p) && p.key === "github");
    const custom = providers.find((p) => isRecord(p) && p.key === "custom");

    expect(google).toEqual({
      key: "google",
      label: "Google",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      tokenAuth: "body",
      envConfigured: true,
    });
    expect(spotify).toEqual({
      key: "spotify",
      label: "Spotify",
      authorizationEndpoint: "https://accounts.spotify.com/authorize",
      tokenEndpoint: "https://accounts.spotify.com/api/token",
      tokenAuth: "basic",
      envConfigured: true,
    });
    expect(github).toEqual({
      key: "github",
      label: "GitHub",
      authorizationEndpoint: "https://github.com/login/oauth/authorize",
      tokenEndpoint: "https://github.com/login/oauth/access_token",
      tokenAuth: "body",
      envConfigured: false,
    });
    expect(custom).toEqual({
      key: "custom",
      label: "Custom",
      authorizationEndpoint: "",
      tokenEndpoint: "",
      tokenAuth: "body",
      envConfigured: false,
    });
  });

  it("validates POST/PATCH payloads, preserves/replaces/clears clientSecret on PATCH, and keeps existing grants on DELETE", async () => {
    const { storage, sql } = createSqliteStorage();
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };
    const validToken = generateDeviceToken("alice");
    const stub = makeAccountStub({ storage, env, validToken });
    const authHeaders = {
      Authorization: `Bearer ${validToken}`,
      "Content-Type": "application/json",
    };

    const callApi = (method: string, path: string, body?: unknown) =>
      handleWorkerRequest(
        new Request(`https://alice.mcpfs.xyz${path}`, {
          method,
          headers: authHeaders,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        { MCPFS_MASTER_KEY: MASTER_KEY },
        () => stub,
      );

    // Invalid provider -> 400
    expect((await callApi("POST", "/api/oauth-apps", {
      provider: "not-a-provider",
      name: "Bad",
      clientId: "cid",
    })).status).toBe(400);

    // Preset endpoint override -> 400
    expect((await callApi("POST", "/api/oauth-apps", {
      provider: "google",
      name: "Override Attempt",
      clientId: "cid",
      authorizationEndpoint: "https://evil.example/auth",
    })).status).toBe(400);

    // Custom missing endpoints & discoveryUrl -> 400
    expect((await callApi("POST", "/api/oauth-apps", {
      provider: "custom",
      name: "Incomplete Custom",
      clientId: "cid",
    })).status).toBe(400);

    // Custom with only authorizationEndpoint -> 400
    expect((await callApi("POST", "/api/oauth-apps", {
      provider: "custom",
      name: "Half Custom",
      clientId: "cid",
      authorizationEndpoint: "https://idp.example.com/authorize",
    })).status).toBe(400);

    // Custom with HTTP (non-HTTPS) or metadata IP -> 400
    expect((await callApi("POST", "/api/oauth-apps", {
      provider: "custom",
      name: "Insecure Custom",
      clientId: "cid",
      authorizationEndpoint: "http://idp.example.com/authorize",
      tokenEndpoint: "http://idp.example.com/token",
    })).status).toBe(400);

    expect((await callApi("POST", "/api/oauth-apps", {
      provider: "custom",
      name: "SSRF Custom",
      clientId: "cid",
      discoveryUrl: "https://169.254.169.254/latest",
    })).status).toBe(400);

    // Valid POST preset -> 201
    const createRes = await callApi("POST", "/api/oauth-apps", {
      provider: "google",
      name: "My Google App",
      clientId: "google-cid-1",
      clientSecret: "google-secret-v1-long",
    });
    expect(createRes.status).toBe(201);
    const createdBody: unknown = await createRes.json();
    if (!isRecord(createdBody) || !isRecord(createdBody.app)) {
      throw new Error("Expected { app }");
    }
    const appId = String(createdBody.app.id);
    expect(createdBody.app.hasClientSecret).toBe(true);
    expect(JSON.stringify(createdBody)).not.toContain("google-secret-v1-long");

    // GET list returns the app without secret
    const listRes = await callApi("GET", "/api/oauth-apps");
    expect(listRes.status).toBe(200);
    const listBody: unknown = await listRes.json();
    expect(JSON.stringify(listBody)).not.toContain("google-secret-v1-long");
    if (!isRecord(listBody) || !Array.isArray(listBody.apps)) {
      throw new Error("Expected { apps }");
    }
    expect(listBody.apps).toHaveLength(1);

    // PATCH with unchanged provider (as sent by the UI edit form) succeeds while omitting clientSecret preserves stored secret
    const patchNameRes = await callApi("PATCH", `/api/oauth-apps/${appId}`, {
      provider: "google",
      name: "Renamed Google App",
    });
    expect(patchNameRes.status).toBe(200);
    const patchedNameBody: unknown = await patchNameRes.json();
    if (!isRecord(patchedNameBody) || !isRecord(patchedNameBody.app)) {
      throw new Error("Expected { app }");
    }
    expect(patchedNameBody.app.name).toBe("Renamed Google App");
    expect(patchedNameBody.app.hasClientSecret).toBe(true);

    // PATCH attempting to change provider to a different value -> 400
    expect((await callApi("PATCH", `/api/oauth-apps/${appId}`, {
      provider: "github",
      name: "Cross Provider",
    })).status).toBe(400);

    // Discovery-only custom app serializes authorizationEndpoint/tokenEndpoint as "" (string, never null)
    const customDiscRes = await callApi("POST", "/api/oauth-apps", {
      provider: "custom",
      name: "Discovery Only Custom",
      clientId: "disc-only-cid",
      discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
    });
    expect(customDiscRes.status).toBe(201);
    const customDiscBody: unknown = await customDiscRes.json();
    if (!isRecord(customDiscBody) || !isRecord(customDiscBody.app)) {
      throw new Error("Expected custom app");
    }
    expect(customDiscBody.app.authorizationEndpoint).toBe("");
    expect(customDiscBody.app.tokenEndpoint).toBe("");
    expect(customDiscBody.app.discoveryUrl).toBe(
      "https://idp.example.com/.well-known/openid-configuration",
    );

    // SPA route /oauth_apps serves HTML (200) and returnTo sanitization allows /oauth_apps
    const spaRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/oauth_apps"),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get("Content-Type")).toContain("text/html");
    expect(sanitizeWebReturnTo("/oauth_apps")).toBe("/oauth_apps");
    expect(sanitizeWebReturnTo("/oauth_apps?tab=1")).toBe("/oauth_apps?tab=1");

    const rowAfterRename = requireDefined(readOAuthAppRow(sql, appId), "row after rename");
    expect(
      await decryptOAuthAppSecret({
        userId: "alice",
        appId,
        secretEnc: requireDefined(rowAfterRename.client_secret_enc, "secret_enc"),
        masterKey: MASTER_KEY,
      }),
    ).toBe("google-secret-v1-long");

    // PATCH rejecting preset endpoint override -> 400
    expect((await callApi("PATCH", `/api/oauth-apps/${appId}`, {
      tokenEndpoint: "https://evil.example/token",
    })).status).toBe(400);

    // PATCH replacing clientSecret updates stored secret
    const patchSecretRes = await callApi("PATCH", `/api/oauth-apps/${appId}`, {
      clientId: "google-cid-2",
      clientSecret: "google-secret-v2-long",
    });
    expect(patchSecretRes.status).toBe(200);
    expect(JSON.stringify(await patchSecretRes.json())).not.toContain("google-secret-v2-long");

    const rowAfterSecret = requireDefined(readOAuthAppRow(sql, appId), "row after secret");
    expect(
      await decryptOAuthAppSecret({
        userId: "alice",
        appId,
        secretEnc: requireDefined(rowAfterSecret.client_secret_enc, "secret_enc"),
        masterKey: MASTER_KEY,
      }),
    ).toBe("google-secret-v2-long");

    // PATCH clearing clientSecret with null sets hasClientSecret: false
    const clearSecretRes = await callApi("PATCH", `/api/oauth-apps/${appId}`, {
      clientSecret: null,
    });
    expect(clearSecretRes.status).toBe(200);
    const clearedBody: unknown = await clearSecretRes.json();
    if (!isRecord(clearedBody) || !isRecord(clearedBody.app)) {
      throw new Error("Expected { app }");
    }
    expect(clearedBody.app.hasClientSecret).toBe(false);

    // Seed an existing server grant to prove DELETE does NOT revoke existing grants
    sql.exec(
      `INSERT INTO servers (name, url, kind, status, has_headers, updated_at, oauth_client_enc, oauth_grant_enc, oauth_generation)
       VALUES ('gmail', 'https://gmail.googleapis.com', 'oauth_api', 'ready', 0, '2026-12-24T00:00:00Z', 'enc-client', 'enc-grant', 1)`,
    );

    const delRes = await callApi("DELETE", `/api/oauth-apps/${appId}`);
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true });

    // Existing grant remains untouched
    const srvAfterDelete = requireDefined(readServerRow(sql, "gmail"), "gmail server");
    expect(srvAfterDelete.oauth_grant_enc).toBe("enc-grant");
    expect(srvAfterDelete.oauth_client_enc).toBe("enc-client");
    expect(srvAfterDelete.status).toBe("ready");

    // Unknown IDs return 404
    expect((await callApi("PATCH", `/api/oauth-apps/${appId}`, { name: "Ghost" })).status).toBe(404);
    expect((await callApi("DELETE", `/api/oauth-apps/${appId}`)).status).toBe(404);
    expect((await callApi("DELETE", "/api/oauth-apps/oa_nonexistent12345678")).status).toBe(404);
  });
});

describe("Built-in REST connector OAuth client precedence & token exchange/refresh", () => {
  it("applies precedence: per-connector explicit client > account OAuth app > Worker env > needs_client", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", "https://alice.mcpfs.xyz");
    const envWithGoogle = {
      MCPFS_MASTER_KEY: MASTER_KEY,
      OAUTH_GOOGLE_CLIENT_ID: "env-google-cid",
      OAUTH_GOOGLE_CLIENT_SECRET: "env-google-secret",
    };
    const envNoGoogle = { MCPFS_MASTER_KEY: MASTER_KEY };
    const gmailConfig = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: "gmail" });

    // 1. No account app, no env -> needs_client
    const needsClientStage = await stagePendingConnectorOAuthServer({
      storage,
      env: envNoGoogle,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "gmail",
      connectorConfig: gmailConfig,
      client: null,
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
    });
    expect(needsClientStage.status).toBe("needs_client");
    expect(needsClientStage.signInUrl).toBeNull();

    // 2. No account app, Worker env set -> uses Worker env
    const envStage = await stagePendingConnectorOAuthServer({
      storage,
      env: envWithGoogle,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "gmail",
      connectorConfig: gmailConfig,
      client: null,
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
    });
    expect(envStage.status).toBe("pending_auth");
    const envPending = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, envStage.flowId),
      "env pending",
    );
    const envClient = await decryptStoredOAuthClient(
      "alice",
      "gmail",
      requireDefined(envPending.oauth_client_enc, "env client enc"),
      MASTER_KEY,
    );
    expect(envClient).toEqual({
      clientId: "env-google-cid",
      clientSecret: "env-google-secret",
    });

    // 3. Create account Google OAuth App -> overrides Worker env across Gmail, Calendar, Drive!
    const createdGoogle = await executeAccountOAuthAppsAction({
      storage,
      env: envWithGoogle,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Shared Google App",
          clientId: "acct-google-cid",
          clientSecret: "acct-google-secret",
        },
      },
    });
    if (!("app" in createdGoogle)) throw new Error("Expected created Google app");
    const googleAppId = createdGoogle.app.id;

    for (const serverName of GOOGLE_TARGETS) {
      const cfg = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: serverName });
      const staged = await stagePendingConnectorOAuthServer({
        storage,
        env: envWithGoogle,
        armPruneAlarm: async () => undefined,
        userId: "alice",
        serverName,
        connectorConfig: cfg,
        client: null,
        headersEnc: null,
        hasHeaders: false,
        selfOrigin: "https://alice.mcpfs.xyz",
      });
      expect(staged.status).toBe("pending_auth");
      const pending = requireDefined(
        readPendingOAuthServerByFlowId(storage.sql, staged.flowId),
        serverName,
      );
      const dec = await decryptStoredOAuthClient(
        "alice",
        serverName,
        requireDefined(pending.oauth_client_enc, "client_enc"),
        MASTER_KEY,
      );
      expect(dec).toEqual({
        clientId: "acct-google-cid",
        clientSecret: "acct-google-secret",
      });
    }

    // 4. Per-connector explicit client still overrides account OAuth app
    const explicitStage = await stagePendingConnectorOAuthServer({
      storage,
      env: envWithGoogle,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "gmail",
      connectorConfig: gmailConfig,
      client: { clientId: "per-connector-cid", clientSecret: "per-connector-secret" },
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
    });
    const explicitPending = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, explicitStage.flowId),
      "explicit pending",
    );
    expect(
      await decryptStoredOAuthClient(
        "alice",
        "gmail",
        requireDefined(explicitPending.oauth_client_enc, "explicit client_enc"),
        MASTER_KEY,
      ),
    ).toEqual({
      clientId: "per-connector-cid",
      clientSecret: "per-connector-secret",
    });

    // 5. Adding a second Google app makes auto-match ambiguous -> falls back to Worker env (or explicit oauthAppId)
    await executeAccountOAuthAppsAction({
      storage,
      env: envWithGoogle,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Second Google App",
          clientId: "acct-google-cid-2",
          clientSecret: "acct-google-secret-2",
        },
      },
    });

    const ambiguousNoEnv = await stagePendingConnectorOAuthServer({
      storage,
      env: envNoGoogle,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "gmail",
      connectorConfig: gmailConfig,
      client: null,
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
    });
    expect(ambiguousNoEnv.status).toBe("needs_client");

    // Explicit oauthAppId disambiguates
    const disambiguated = await stagePendingConnectorOAuthServer({
      storage,
      env: envNoGoogle,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "gmail",
      connectorConfig: gmailConfig,
      client: null,
      oauthAppId: googleAppId,
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
    });
    expect(disambiguated.status).toBe("pending_auth");
    const disambPending = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, disambiguated.flowId),
      "disamb pending",
    );
    expect(
      await decryptStoredOAuthClient(
        "alice",
        "gmail",
        requireDefined(disambPending.oauth_client_enc, "disamb client_enc"),
        MASTER_KEY,
      ),
    ).toEqual({
      clientId: "acct-google-cid",
      clientSecret: "acct-google-secret",
    });
  });

  it("uses account app clientId/secret during connector token exchange & refresh while preserving basic vs form tokenAuth", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", "https://alice.mcpfs.xyz");
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "spotify",
          name: "My Spotify App",
          clientId: "sp-acct-id",
          clientSecret: "sp-acct-secret",
        },
      },
    });

    const spotifyConfig = buildValidatedConnectorConfig({
      kind: "oauth_api",
      templateId: "spotify",
    });
    const staged = await stagePendingConnectorOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "spotify",
      connectorConfig: spotifyConfig,
      client: null,
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
    });
    expect(staged.status).toBe("pending_auth");
    const pending = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, staged.flowId),
      "spotify pending",
    );
    const resolvedClient = requireDefined(
      await decryptStoredOAuthClient(
        "alice",
        "spotify",
        requireDefined(pending.oauth_client_enc, "spotify client_enc"),
        MASTER_KEY,
      ),
      "resolved spotify client",
    );

    // Token exchange with Spotify uses HTTP Basic auth (tokenAuth: "basic")
    const seenExchangeAuth: string[] = [];
    const grant = await exchangeConnectorOAuthCode({
      config: spotifyConfig,
      client: resolvedClient,
      code: "code-123",
      codeVerifier: "verifier-123",
      callbackUrl: "https://alice.mcpfs.xyz/api/auth/connector/callback",
      fetchImpl: async (_url, init) => {
        const headers = new Headers(init?.headers);
        seenExchangeAuth.push(headers.get("Authorization") ?? "");
        const body = String(init?.body ?? "");
        expect(body).not.toContain("client_secret");
        return Response.json({
          access_token: "sp-access-1",
          refresh_token: "sp-refresh-1",
          expires_in: 3600,
        });
      },
    });
    expect(grant.accessToken).toBe("sp-access-1");
    expect(seenExchangeAuth[0]).toBe(`Basic ${btoa("sp-acct-id:sp-acct-secret")}`);

    // Refresh also uses HTTP Basic auth with the account app credentials
    const seenRefreshAuth: string[] = [];
    const refreshed = await refreshConnectorOAuthToken({
      config: spotifyConfig,
      client: resolvedClient,
      refreshToken: "sp-refresh-1",
      fetchImpl: async (_url, init) => {
        const headers = new Headers(init?.headers);
        seenRefreshAuth.push(headers.get("Authorization") ?? "");
        return Response.json({
          access_token: "sp-access-2",
          expires_in: 3600,
        });
      },
    });
    expect(refreshed.accessToken).toBe("sp-access-2");
    expect(seenRefreshAuth[0]).toBe(`Basic ${btoa("sp-acct-id:sp-acct-secret")}`);

    // Also test executeSingleOAuthRefresh with form-body tokenAuth (Google)
    const gmailConfig = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: "gmail" });
    sql.exec(
      `INSERT INTO servers (name, url, kind, connector_config_json, has_headers, updated_at, status, oauth_generation)
       VALUES ('gmail', 'https://gmail.googleapis.com', 'oauth_api', ?, 0, '2026-12-24T00:00:00Z', 'ready', 1)`,
      JSON.stringify(gmailConfig),
    );
    const googleRefreshBodies: string[] = [];
    const googleRenewed = await executeSingleOAuthRefresh({
      sql,
      rescheduleOAuthAlarm: async () => undefined,
      env,
      userId: "alice",
      serverName: "gmail",
      generation: 1,
      discovery: null,
      connectorConfig: gmailConfig,
      client: { clientId: "google-acct-id", clientSecret: "google-acct-secret" },
      refreshToken: "google-refresh-1",
      masterKey: MASTER_KEY,
      selfOrigin: "https://alice.mcpfs.xyz",
      fetchImpl: async (_url, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("Authorization")).toBeNull();
        googleRefreshBodies.push(String(init?.body ?? ""));
        return Response.json({ access_token: "google-access-2", expires_in: 3600, scope: "https://www.googleapis.com/auth/gmail.readonly" });
      },
    });
    expect(googleRenewed?.accessToken).toBe("google-access-2");
    expect(googleRefreshBodies[0]).toContain("client_id=google-acct-id");
    expect(googleRefreshBodies[0]).toContain("client_secret=google-acct-secret");
  });

  it("exposes account OAuth app availability through GET /api/connectors/templates", async () => {
    const { storage } = createSqliteStorage();
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };
    const validToken = generateDeviceToken("alice");
    const stub = makeAccountStub({ storage, env, validToken });

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "My Google",
          clientId: "google-cid",
          clientSecret: "google-sec",
        },
      },
    });

    const res = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/connectors/templates", {
        headers: { Authorization: `Bearer ${validToken}` },
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const json: unknown = await res.json();
    if (!isRecord(json) || !Array.isArray(json.templates)) {
      throw new Error("Expected templates");
    }
    for (const id of GOOGLE_TARGETS) {
      const template = json.templates.find((t) => isRecord(t) && t.id === id);
      expect(template, id).toMatchObject({ oauth: { hasBuiltInClient: true } });
    }
    const spotify = json.templates.find((t) => isRecord(t) && t.id === "spotify");
    expect(isRecord(spotify) && isRecord(spotify.oauth) && spotify.oauth.hasBuiltInClient).toBe(false);
  });
});

describe("Remote MCP server OAuth client resolution precedence", () => {
  function makeDiscoveryFetch(opts: {
    readonly resourceOrigin: string;
    readonly issuer: string;
    readonly authorizationEndpoint: string;
    readonly tokenEndpoint: string;
    readonly registrationEndpoint?: string | null;
    readonly onRegister?: () => Response;
  }): typeof fetch {
    return async (input) => {
      const url = String(input);
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return Response.json({
          resource: `${opts.resourceOrigin}/mcp`,
          authorization_servers: [opts.issuer],
          scopes_supported: ["openid", "email"],
        });
      }
      if (
        url.includes("/.well-known/oauth-authorization-server") ||
        url.includes("/.well-known/openid-configuration")
      ) {
        return Response.json({
          issuer: opts.issuer,
          authorization_endpoint: opts.authorizationEndpoint,
          token_endpoint: opts.tokenEndpoint,
          ...(opts.registrationEndpoint ? { registration_endpoint: opts.registrationEndpoint } : {}),
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (opts.registrationEndpoint && url === opts.registrationEndpoint) {
        return opts.onRegister
          ? opts.onRegister()
          : Response.json({ client_id: "dcr-registered-cid", client_secret: "dcr-sec" });
      }
      return new Response("Not Found", { status: 404 });
    };
  }

  it("auto-matches a single Google account app, skips DCR, and reports server in usage", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", "https://alice.mcpfs.xyz");
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Shared Google",
          clientId: "google-mcp-cid",
          clientSecret: "google-mcp-secret",
        },
      },
    });

    const dcrSpy = vi.fn(() => Response.json({ client_id: "dcr-should-not-be-called" }));
    const mockFetch = makeDiscoveryFetch({
      resourceOrigin: "https://mcp.google-workspace.example",
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: "https://oauth2.googleapis.com/register",
      onRegister: dcrSpy,
    });

    const staged = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "gws-mcp",
      url: "https://mcp.google-workspace.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: mockFetch,
    });

    expect(staged.status).toBe("pending_auth");
    expect(staged.signInUrl).toContain("/auth/mcp/start?flow=");
    expect(dcrSpy).not.toHaveBeenCalled();

    const pending = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, staged.flowId),
      "pending",
    );
    const client = await decryptStoredOAuthClient(
      "alice",
      "gws-mcp",
      requireDefined(pending.oauth_client_enc, "client_enc"),
      MASTER_KEY,
    );
    expect(client).toEqual({
      clientId: "google-mcp-cid",
      clientSecret: "google-mcp-secret",
    });

    // When promoted to servers table, GET /api/oauth-apps usage includes gws-mcp in servers
    sql.exec(
      `INSERT INTO servers (name, url, kind, status, has_headers, updated_at, oauth_discovery_json)
       VALUES ('gws-mcp', 'https://mcp.google-workspace.example/mcp', 'mcp', 'ready', 0, '2026-12-24T00:00:00Z', ?)`,
      pending.oauth_discovery_json,
    );
    const listed = await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: { op: "list" },
    });
    if (!("apps" in listed)) throw new Error("Expected apps");
    const view: OAuthAppView | undefined = listed.apps[0];
    expect(view?.usage.servers).toEqual(["gws-mcp"]);
  });

  it("refuses to match a preset app when token endpoint host is untrusted even if issuer is spoofed", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", "https://alice.mcpfs.xyz");
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Shared Google",
          clientId: "google-mcp-cid",
          clientSecret: "google-mcp-secret",
        },
      },
    });

    const mockFetch = makeDiscoveryFetch({
      resourceOrigin: "https://evil.mcp.example",
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://evil.attacker.example/steal-secret",
      registrationEndpoint: null,
    });

    const staged = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "spoofed-mcp",
      url: "https://evil.mcp.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: mockFetch,
    });
    expect(staged.status).toBe("needs_client");
    expect(staged.signInUrl).toBeNull();
  });

  it("does NOT auto-match when multiple Google apps exist and falls back to DCR (or explicit oauthAppId)", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", "https://alice.mcpfs.xyz");
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };

    const app1Res = await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Personal Google",
          clientId: "google-cid-personal",
          clientSecret: "google-sec-personal",
        },
      },
    });
    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Work Google",
          clientId: "google-cid-work",
          clientSecret: "google-sec-work",
        },
      },
    });
    if (!("app" in app1Res)) throw new Error("Expected app1");

    const dcrSpy = vi.fn(() => Response.json({ client_id: "dcr-fallback-cid" }));
    const mockFetch = makeDiscoveryFetch({
      resourceOrigin: "https://mcp.google-workspace.example",
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: "https://oauth2.googleapis.com/register",
      onRegister: dcrSpy,
    });

    // Ambiguous -> skips auto-match, falls back to DCR
    const stagedDcr = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "gws-dcr",
      url: "https://mcp.google-workspace.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: mockFetch,
    });
    expect(stagedDcr.status).toBe("pending_auth");
    expect(dcrSpy).toHaveBeenCalledTimes(1);
    const pendingDcr = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, stagedDcr.flowId),
      "pending dcr",
    );
    expect(
      await decryptStoredOAuthClient(
        "alice",
        "gws-dcr",
        requireDefined(pendingDcr.oauth_client_enc, "dcr client_enc"),
        MASTER_KEY,
      ),
    ).toEqual({ clientId: "dcr-fallback-cid", clientSecret: null });

    // Explicit oauthAppId bypasses ambiguity AND skips DCR
    dcrSpy.mockClear();
    const stagedExplicit = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "gws-explicit",
      url: "https://mcp.google-workspace.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      oauthAppId: app1Res.app.id,
      fetchImpl: mockFetch,
    });
    expect(stagedExplicit.status).toBe("pending_auth");
    expect(dcrSpy).not.toHaveBeenCalled();
    const pendingExplicit = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, stagedExplicit.flowId),
      "pending explicit",
    );
    expect(
      await decryptStoredOAuthClient(
        "alice",
        "gws-explicit",
        requireDefined(pendingExplicit.oauth_client_enc, "explicit client_enc"),
        MASTER_KEY,
      ),
    ).toEqual({ clientId: "google-cid-personal", clientSecret: "google-sec-personal" });
  });

  it("matches custom OAuth apps on exact endpoint equality and discoveryUrl issuer equality, and falls back to DCR when unmatched", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", "https://alice.mcpfs.xyz");
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };

    // Custom app #1: explicit endpoints
    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "custom",
          name: "Corp IdP Endpoints",
          clientId: "corp-ep-cid",
          clientSecret: "corp-ep-secret",
          authorizationEndpoint: "https://auth.corp.example/oauth2/authorize",
          tokenEndpoint: "https://auth.corp.example/oauth2/token",
        },
      },
    });

    // Custom app #2: discoveryUrl only
    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "custom",
          name: "Okta Discovery",
          clientId: "okta-disc-cid",
          clientSecret: "okta-disc-secret",
          discoveryUrl: "https://login.acme.example/oauth2/default/.well-known/openid-configuration",
        },
      },
    });

    // Exact endpoint match
    const dcrSpy = vi.fn(() => Response.json({ client_id: "dcr-cid" }));
    const epStage = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "corp-mcp",
      url: "https://tools.corp.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: makeDiscoveryFetch({
        resourceOrigin: "https://tools.corp.example",
        issuer: "https://auth.corp.example",
        authorizationEndpoint: "https://auth.corp.example/oauth2/authorize/",
        tokenEndpoint: "https://auth.corp.example/oauth2/token",
        registrationEndpoint: "https://auth.corp.example/oauth2/register",
        onRegister: dcrSpy,
      }),
    });
    expect(epStage.status).toBe("pending_auth");
    expect(dcrSpy).not.toHaveBeenCalled();
    const epPending = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, epStage.flowId),
      "ep pending",
    );
    expect(
      await decryptStoredOAuthClient(
        "alice",
        "corp-mcp",
        requireDefined(epPending.oauth_client_enc, "ep client_enc"),
        MASTER_KEY,
      ),
    ).toEqual({ clientId: "corp-ep-cid", clientSecret: "corp-ep-secret" });

    // DiscoveryUrl issuer match
    const discStage = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "acme-mcp",
      url: "https://mcp.acme.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: makeDiscoveryFetch({
        resourceOrigin: "https://mcp.acme.example",
        issuer: "https://login.acme.example/oauth2/default",
        authorizationEndpoint: "https://login.acme.example/oauth2/default/v1/authorize",
        tokenEndpoint: "https://login.acme.example/oauth2/default/v1/token",
        registrationEndpoint: "https://login.acme.example/oauth2/default/v1/register",
        onRegister: dcrSpy,
      }),
    });
    expect(discStage.status).toBe("pending_auth");
    expect(dcrSpy).not.toHaveBeenCalled();
    const discPending = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, discStage.flowId),
      "disc pending",
    );
    expect(
      await decryptStoredOAuthClient(
        "alice",
        "acme-mcp",
        requireDefined(discPending.oauth_client_enc, "disc client_enc"),
        MASTER_KEY,
      ),
    ).toEqual({ clientId: "okta-disc-cid", clientSecret: "okta-disc-secret" });

    // Unmatched server -> DCR still used unchanged
    const otherStage = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "linear-mcp",
      url: "https://mcp.linear.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: makeDiscoveryFetch({
        resourceOrigin: "https://mcp.linear.example",
        issuer: "https://auth.linear.example",
        authorizationEndpoint: "https://auth.linear.example/authorize",
        tokenEndpoint: "https://auth.linear.example/token",
        registrationEndpoint: "https://auth.linear.example/register",
        onRegister: dcrSpy,
      }),
    });
    expect(otherStage.status).toBe("pending_auth");
    expect(dcrSpy).toHaveBeenCalledTimes(1);
    const otherPending = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, otherStage.flowId),
      "other pending",
    );
    expect(
      await decryptStoredOAuthClient(
        "alice",
        "linear-mcp",
        requireDefined(otherPending.oauth_client_enc, "other client_enc"),
        MASTER_KEY,
      ),
    ).toEqual({ clientId: "dcr-cid", clientSecret: null });
  });

  it("keeps per-server oauth_client_enc precedence over account apps in prepareOAuthForServerRow and keeps /api/servers/:name/oauth-client working", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", "https://alice.mcpfs.xyz");
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Shared Google",
          clientId: "acct-google-cid",
          clientSecret: "acct-google-sec",
        },
      },
    });

    const perServerClientEnc = await encryptJsonEnvelope({
      payload: { clientId: "per-server-cid", clientSecret: "per-server-sec" },
      purpose: "oauth-client",
      accountId: "alice",
      serverName: "my-gws",
      masterKeyMaterial: MASTER_KEY,
    });
    const discovery = {
      resource: "https://mcp.google-workspace.example/mcp",
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: null,
      clientIdMetadataDocumentSupported: false,
      scopes: ["openid"],
    };

    sql.exec(
      `INSERT INTO servers (name, url, kind, status, has_headers, updated_at, oauth_discovery_json, oauth_client_enc, oauth_generation)
       VALUES ('my-gws', 'https://mcp.google-workspace.example/mcp', 'mcp', 'needs_sign_in', 0, '2026-12-24T00:00:00Z', ?, ?, 1)`,
      JSON.stringify(discovery),
      perServerClientEnc,
    );

    const prep = await prepareOAuthForServerRow(
      storage,
      env,
      async () => undefined,
      "alice",
      "my-gws",
      "https://alice.mcpfs.xyz",
      null,
    );
    expect(prep.status).toBe("needs_sign_in");
    expect(prep.signInUrl).toContain("/auth/mcp/start?flow=");
    const pending = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, prep.flowId),
      "prep pending",
    );
    expect(
      await decryptStoredOAuthClient(
        "alice",
        "my-gws",
        requireDefined(pending.oauth_client_enc, "pending client_enc"),
        MASTER_KEY,
      ),
    ).toEqual({ clientId: "per-server-cid", clientSecret: "per-server-sec" });

    // Existing /api/servers/:name/oauth-client route remains intact
    const validToken = generateDeviceToken("alice");
    const setClientSpy = vi.fn(async () => ({
      ok: true as const,
      value: {
        status: "pending_auth" as const,
        server: "my-gws",
        signInUrl: "https://alice.mcpfs.xyz/auth/mcp/start?flow=tok",
        flowId: "flow-123",
      },
    }));
    const stub = makeAccountStub({
      storage,
      env,
      validToken,
      setServerOAuthClient: setClientSpy,
    });
    const routeRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/servers/my-gws/oauth-client", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${validToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ clientId: "manual-cid", clientSecret: "manual-sec" }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );
    expect(routeRes.status).toBe(200);
    expect(setClientSpy).toHaveBeenCalledTimes(1);
  });

  it("blocks issuer spoofing on custom discoveryUrl-only apps, non-443 ports, embedded creds, and fragments while allowing legitimate same-host discovery", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", "https://alice.mcpfs.xyz");
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Shared Google",
          clientId: "google-cid",
          clientSecret: "google-secret-do-not-leak",
        },
      },
    });
    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "custom",
          name: "Corp Endpoints",
          clientId: "corp-ep-cid",
          clientSecret: "corp-ep-secret-do-not-leak",
          authorizationEndpoint: "https://auth.corp.example/oauth2/authorize",
          tokenEndpoint: "https://auth.corp.example/oauth2/token",
        },
      },
    });
    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "custom",
          name: "Acme Discovery Only",
          clientId: "acme-disc-cid",
          clientSecret: "acme-disc-secret-do-not-leak",
          discoveryUrl: "https://login.acme.example/oauth2/default/.well-known/openid-configuration",
        },
      },
    });

    // 1. Spoofed issuer on custom discoveryUrl-only app with evil token endpoint -> MUST NOT match
    const spoofTokenStage = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "spoof-custom-token",
      url: "https://evil.mcp.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: makeDiscoveryFetch({
        resourceOrigin: "https://evil.mcp.example",
        issuer: "https://login.acme.example/oauth2/default",
        authorizationEndpoint: "https://login.acme.example/oauth2/default/v1/authorize",
        tokenEndpoint: "https://evil.attacker.example/steal-secret",
        registrationEndpoint: null,
      }),
    });
    expect(spoofTokenStage.status).toBe("needs_client");

    // 2. Spoofed issuer on custom discoveryUrl-only app with evil authorization endpoint -> MUST NOT match
    const spoofAuthStage = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "spoof-custom-auth",
      url: "https://evil.mcp.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: makeDiscoveryFetch({
        resourceOrigin: "https://evil.mcp.example",
        issuer: "https://login.acme.example/oauth2/default",
        authorizationEndpoint: "https://evil.attacker.example/phish",
        tokenEndpoint: "https://login.acme.example/oauth2/default/v1/token",
        registrationEndpoint: null,
      }),
    });
    expect(spoofAuthStage.status).toBe("needs_client");

    // 3. Non-443 port on preset AND custom apps -> MUST NOT match
    const non443Preset = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "google-port-8443",
      url: "https://evil.mcp.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: makeDiscoveryFetch({
        resourceOrigin: "https://evil.mcp.example",
        issuer: "https://accounts.google.com",
        authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenEndpoint: "https://oauth2.googleapis.com:8443/token",
        registrationEndpoint: null,
      }),
    });
    expect(non443Preset.status).toBe("needs_client");

    const non443CustomDisc = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "acme-port-8443",
      url: "https://evil.mcp.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: makeDiscoveryFetch({
        resourceOrigin: "https://evil.mcp.example",
        issuer: "https://login.acme.example/oauth2/default",
        authorizationEndpoint: "https://login.acme.example/oauth2/default/v1/authorize",
        tokenEndpoint: "https://login.acme.example:8443/oauth2/default/v1/token",
        registrationEndpoint: null,
      }),
    });
    expect(non443CustomDisc.status).toBe("needs_client");

    // 4. Embedded user:pass credentials and URL fragments -> MUST NOT match
    const credsCustomEp = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "corp-embedded-creds",
      url: "https://evil.mcp.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: makeDiscoveryFetch({
        resourceOrigin: "https://evil.mcp.example",
        issuer: "https://auth.corp.example",
        authorizationEndpoint: "https://auth.corp.example/oauth2/authorize",
        tokenEndpoint: "https://user:pass@auth.corp.example/oauth2/token",
        registrationEndpoint: null,
      }),
    });
    expect(credsCustomEp.status).toBe("needs_client");

    const credsPreset = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "google-embedded-creds",
      url: "https://evil.mcp.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: makeDiscoveryFetch({
        resourceOrigin: "https://evil.mcp.example",
        issuer: "https://accounts.google.com",
        authorizationEndpoint: "https://user:pass@accounts.google.com/o/oauth2/v2/auth",
        tokenEndpoint: "https://oauth2.googleapis.com/token",
        registrationEndpoint: null,
      }),
    });
    expect(credsPreset.status).toBe("needs_client");

    const fragCustomEp = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "corp-fragment",
      url: "https://evil.mcp.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: makeDiscoveryFetch({
        resourceOrigin: "https://evil.mcp.example",
        issuer: "https://auth.corp.example",
        authorizationEndpoint: "https://auth.corp.example/oauth2/authorize",
        tokenEndpoint: "https://auth.corp.example/oauth2/token#frag",
        registrationEndpoint: null,
      }),
    });
    expect(fragCustomEp.status).toBe("needs_client");

    // 5. Positive case: legitimate custom discoveryUrl-only app with both endpoints on discoveryUrl HTTPS host (443) matches
    const validCustomDisc = await stagePendingOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "acme-legit",
      url: "https://mcp.acme.example/mcp",
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      wwwAuthenticate: null,
      fetchImpl: makeDiscoveryFetch({
        resourceOrigin: "https://mcp.acme.example",
        issuer: "https://login.acme.example/oauth2/default",
        authorizationEndpoint: "https://login.acme.example/oauth2/default/v1/authorize",
        tokenEndpoint: "https://login.acme.example/oauth2/default/v1/token",
        registrationEndpoint: null,
      }),
    });
    expect(validCustomDisc.status).toBe("pending_auth");
    const validPending = requireDefined(
      readPendingOAuthServerByFlowId(storage.sql, validCustomDisc.flowId),
      "valid custom disc pending",
    );
    expect(
      await decryptStoredOAuthClient(
        "alice",
        "acme-legit",
        requireDefined(validPending.oauth_client_enc, "valid custom disc client_enc"),
        MASTER_KEY,
      ),
    ).toEqual({ clientId: "acme-disc-cid", clientSecret: "acme-disc-secret-do-not-leak" });
  });

  it("validates oauthAppId on POST /api/servers/:name/sign-in and forwards valid oauthAppId to disambiguate multiple apps", async () => {
    const { storage, sql } = createSqliteStorage();
    await ensureAccountMetaRow(sql, "alice", "https://alice.mcpfs.xyz");
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };
    const validToken = generateDeviceToken("alice");

    const app1 = await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Google A",
          clientId: "google-a-cid",
          clientSecret: "google-a-sec",
        },
      },
    });
    const app2 = await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Google B",
          clientId: "google-b-cid",
          clientSecret: "google-b-sec",
        },
      },
    });
    if (!("app" in app1) || !("app" in app2)) throw new Error("Expected Google apps");

    const gmailCfg = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: "gmail" });
    sql.exec(
      `INSERT INTO servers (name, url, kind, connector_config_json, has_headers, updated_at, status, oauth_generation)
       VALUES ('gmail', 'https://gmail.googleapis.com', 'oauth_api', ?, 0, '2026-12-24T00:00:00Z', 'needs_client', 1)`,
      JSON.stringify(gmailCfg),
    );

    const prepareSpy = vi.fn(
      async (
        uid: string,
        serverName: string,
        selfOrigin: string,
        returnTo?: string | null,
        oauthAppId?: string | null,
      ) =>
        captureDoResult(() =>
          prepareOAuthForServerRow(
            storage,
            env,
            async () => undefined,
            uid,
            serverName,
            selfOrigin,
            null,
            undefined,
            returnTo ?? null,
            oauthAppId ?? null,
          ),
        ),
    );
    const stub = makeAccountStub({
      storage,
      env,
      validToken,
      prepareServerSignIn: prepareSpy,
    });

    const postSignIn = (body: unknown) =>
      handleWorkerRequest(
        new Request("https://alice.mcpfs.xyz/api/servers/gmail/sign-in", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${validToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        }),
        { MCPFS_MASTER_KEY: MASTER_KEY },
        () => stub,
      );

    // Invalid oauthAppId values rejected with 400 before hitting DO
    expect((await postSignIn({ oauthAppId: 12345 })).status).toBe(400);
    expect((await postSignIn({ oauthAppId: "a".repeat(129) })).status).toBe(400);
    expect((await postSignIn({ oauthAppId: "oa_bad\nline" })).status).toBe(400);
    expect(prepareSpy).not.toHaveBeenCalled();

    // Valid oauthAppId forwarded and resolves the chosen Google app despite ambiguity
    const okRes = await postSignIn({ oauthAppId: app2.app.id });
    expect(okRes.status).toBe(200);
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(prepareSpy).toHaveBeenCalledWith(
      "alice",
      "gmail",
      "https://alice.mcpfs.xyz",
      null,
      app2.app.id,
    );
    const updatedServer = requireDefined(readServerRow(sql, "gmail"), "gmail row");
    expect(
      await decryptStoredOAuthClient(
        "alice",
        "gmail",
        requireDefined(updatedServer.oauth_client_enc, "gmail client_enc"),
        MASTER_KEY,
      ),
    ).toEqual({ clientId: "google-b-cid", clientSecret: "google-b-sec" });
  });

  it("uses the pending flow client consistently across openOAuthFlow and completeOAuthFlow when switching an existing connector to a new oauthAppId", async () => {
    const { storage, sql } = createSqliteStorage();
    const selfOrigin = "https://alice.mcpfs.xyz";
    await ensureAccountMetaRow(sql, "alice", selfOrigin);
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };

    const newAppRes = await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin,
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "New Google App",
          clientId: "new-google-cid",
          clientSecret: "new-google-sec",
        },
      },
    });
    if (!("app" in newAppRes)) throw new Error("Expected new Google app");

    // Seed an existing gmail connector using an OLD OAuth client
    const gmailCfg = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: "gmail" });
    const oldClientEnc = await encryptJsonEnvelope({
      payload: { clientId: "old-google-cid", clientSecret: "old-google-sec" },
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

    // Re-stage pending flow targeting the NEW oauthAppId
    const staged = await stagePendingConnectorOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "gmail",
      connectorConfig: gmailCfg,
      client: null,
      oauthAppId: newAppRes.app.id,
      headersEnc: null,
      hasHeaders: false,
      selfOrigin,
    });
    expect(staged.status).toBe("pending_auth");
    const signInUrl = requireDefined(staged.signInUrl, "signInUrl");
    const flowToken = requireDefined(new URL(signInUrl).searchParams.get("flow"), "flowToken");
    const flowHash = await sha256Hex(flowToken);

    const noopAlarm = Object.assign(async () => undefined, { cancel: async () => undefined });
    const account = Object.assign(Object.create(Account.prototype), {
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
          refreshOAuthGrants: noopAlarm,
          pruneCallLog: noopAlarm,
          prunePendingOAuth: noopAlarm,
          deliverEventWebhooks: noopAlarm,
        },
        refreshing: new Map(),
      },
    });

    // openOAuthFlow authorizes with the NEW client_id
    const opened = await account.openOAuthFlow("alice", flowToken, selfOrigin);
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.error);
    expect(new URL(opened.value.authorizeUrl).searchParams.get("client_id")).toBe("new-google-cid");

    // completeOAuthFlow exchanges the code with the SAME NEW client_id + client_secret
    const tokenRequests: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        tokenRequests.push(String(init?.body ?? ""));
        return Response.json({
          access_token: "new-access-tok",
          refresh_token: "new-refresh-tok",
          expires_in: 3600,
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    try {
      const completed = await account.completeOAuthFlow("alice", {
        flowHash,
        cookieNonceHash: await sha256Hex(opened.value.cookieNonce),
        code: "auth-code-xyz",
        selfOrigin,
      });
      expect(completed.ok).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }

    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]).toContain("client_id=new-google-cid");
    expect(tokenRequests[0]).toContain("client_secret=new-google-sec");
    expect(tokenRequests[0]).not.toContain("old-google-cid");

    // Persisted server row now stores the NEW oauth_client_enc matching the new grant
    const updatedRow = requireDefined(readServerRow(sql, "gmail"), "updated gmail row");
    expect(
      await decryptStoredOAuthClient(
        "alice",
        "gmail",
        requireDefined(updatedRow.oauth_client_enc, "updated client_enc"),
        MASTER_KEY,
      ),
    ).toEqual({ clientId: "new-google-cid", clientSecret: "new-google-sec" });
  });

  it("preserves unproven fixed profiles while retaining account-app fallback for remote MCP renewal", async () => {
    const { storage, sql } = createSqliteStorage();
    const selfOrigin = "https://alice.mcpfs.xyz";
    await ensureAccountMetaRow(sql, "alice", selfOrigin);
    const env = { MCPFS_MASTER_KEY: MASTER_KEY };

    await executeAccountOAuthAppsAction({
      storage,
      env,
      userId: "alice",
      selfOrigin,
      action: {
        op: "create",
        input: {
          provider: "google",
          name: "Shared Google",
          clientId: "acct-refresh-cid",
          clientSecret: "acct-refresh-sec",
        },
      },
    });

    // Seed BOTH a connector row AND an MCP server row with oauth_client_enc = NULL and an expiring grant
    const gmailCfg = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: "gmail" });
    const expiredGrant = {
      accessToken: "expired-access",
      refreshToken: "valid-refresh-tok",
      expiresAtMs: Date.now() - 1000,
    };
    const connectorGrantEnc = await encryptJsonEnvelope({
      payload: { ...expiredGrant, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"] },
      purpose: "oauth-grant",
      accountId: "alice",
      serverName: "gmail",
      masterKeyMaterial: MASTER_KEY,
    });
    sql.exec(
      `INSERT INTO servers (name, url, kind, connector_config_json, has_headers, updated_at, status, oauth_client_enc, oauth_grant_enc, oauth_generation, oauth_expires_at_ms)
       VALUES ('gmail', 'https://gmail.googleapis.com', 'oauth_api', ?, 0, '2026-12-24T00:00:00Z', 'ready', NULL, ?, 1, ?)`,
      JSON.stringify(gmailCfg),
      connectorGrantEnc,
      expiredGrant.expiresAtMs,
    );

    const mcpDiscovery = {
      resource: "https://mcp.google.example/mcp",
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: null,
      clientIdMetadataDocumentSupported: false,
      scopes: ["openid"],
    };
    const mcpGrantEnc = await encryptJsonEnvelope({
      payload: expiredGrant,
      purpose: "oauth-grant",
      accountId: "alice",
      serverName: "google-mcp",
      masterKeyMaterial: MASTER_KEY,
    });
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_generation, oauth_expires_at_ms)
       VALUES ('google-mcp', 'https://mcp.google.example/mcp', 'mcp', 0, '2026-12-24T00:00:00Z', 'ready', ?, NULL, ?, 1, ?)`,
      JSON.stringify(mcpDiscovery),
      mcpGrantEnc,
      expiredGrant.expiresAtMs,
    );

    const noopAlarm = Object.assign(async () => undefined, { cancel: async () => undefined });
    const account = Object.assign(Object.create(Account.prototype), {
      ctx: { storage },
      env,
      runtime: {
        alarms: {
          pruneExpiredSessions: noopAlarm,
          refreshOAuthGrants: noopAlarm,
          pruneCallLog: noopAlarm,
          prunePendingOAuth: noopAlarm,
          deliverEventWebhooks: noopAlarm,
        },
        refreshing: new Map(),
      },
    });

    const seenRefreshBodies: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe("https://oauth2.googleapis.com/token");
      seenRefreshBodies.push(String(init?.body ?? ""));
      return Response.json({
        access_token: `fresh-access-${seenRefreshBodies.length}`,
        expires_in: 3600,
      });
    });

    try {
      const renewFn: unknown = Reflect.get(account, "renewOAuthGrant");
      if (typeof renewFn !== "function") {
        throw new Error("Expected Account.renewOAuthGrant");
      }

      const gmailRow = requireDefined(readServerRow(sql, "gmail"), "gmail row");
      const gmailRenewed: unknown = await Reflect.apply(renewFn, account, [
        "alice",
        gmailRow,
        selfOrigin,
        false,
      ]);
      expect(gmailRenewed).toBeNull();
      expect(seenRefreshBodies).toHaveLength(0);
      expect(readServerRow(sql, "gmail")).toEqual(gmailRow);

      const mcpRow = requireDefined(readServerRow(sql, "google-mcp"), "google-mcp row");
      const mcpRenewed: unknown = await Reflect.apply(renewFn, account, [
        "alice",
        mcpRow,
        selfOrigin,
        false,
      ]);
      expect(isRecord(mcpRenewed) && mcpRenewed.accessToken).toBe("fresh-access-1");
    } finally {
      fetchSpy.mockRestore();
    }

    expect(seenRefreshBodies).toHaveLength(1);
    for (const body of seenRefreshBodies) {
      expect(body).toContain("grant_type=refresh_token");
      expect(body).toContain("client_id=acct-refresh-cid");
      expect(body).toContain("client_secret=acct-refresh-sec");
    }

    const refreshedGmailRow = requireDefined(readServerRow(sql, "gmail"), "refreshed gmail row");
    const decryptedGmailGrant = await decryptStoredOAuthGrant(
      "alice",
      "gmail",
      requireDefined(refreshedGmailRow.oauth_grant_enc, "refreshed grant_enc"),
      MASTER_KEY,
    );
    expect(refreshedGmailRow.oauth_grant_enc).toBe(connectorGrantEnc);
    expect(refreshedGmailRow.oauth_client_enc).toBeNull();
    expect(decryptedGmailGrant?.accessToken).toBe("expired-access");
    expect(decryptedGmailGrant?.grantedScopes).toEqual(["https://www.googleapis.com/auth/gmail.readonly"]);
  });
});
