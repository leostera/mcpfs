import { DatabaseSync } from "node:sqlite";
import { readScope, useSingleScopeFixture } from "./single-scope-fixture";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import { executeConnectorRpc } from "../../src/account/connector-rpc";
import { discoverAllServers } from "../../src/account/discover";
import {
  executeSingleOAuthRefresh,
  stagePendingConnectorOAuthServer,
} from "../../src/account/oauth-flow";
import {
  ensureAccountMetaRow,
  ensureAccountSchema,
  promotePendingOAuthServerAtomic,
  readPendingOAuthServerByFlowId,
  readPublicServers,
  readServerRow,
  upsertServerRowAtomic,
  type SqlExecLike,
} from "../../src/account/store";
import {
  assertAllowedConnectorUrl,
  createConnectorApi,
  isAllowedConnectorUrl,
  isPrivateOrMetadataHost,
  validatePublicHttpsUrl,
  validateSafeRedirectTarget,
} from "../../src/connectors/http";
import {
  buildConnectorAuthorizationUrl,
  buildConnectorOAuthCallbackUrl,
  CONNECTOR_OAUTH_COOKIE_NAME,
  exchangeConnectorOAuthCode,
  refreshConnectorOAuthToken,
  resolveEnvOAuthClient,
} from "../../src/connectors/oauth";
import {
  buildValidatedConnectorConfig,
  invokeConnectorTool,
  listConnectorMcpTools,
  serializeConnectorTemplatesForClient,
} from "../../src/connectors/registry";
import { findConnectorTemplate } from "../../src/connectors/templates";
import {
  ConnectorHostBlockedError,
  ConnectorUnauthorizedError,
  serializeConnectorConfig,
  type StoredConnectorConfig,
} from "../../src/connectors/types";
import { handleWorkerRequest, type AccountStub } from "../../src/index";
import {
  computePkceChallenge,
  generateOAuthFlowToken,
  generatePkceVerifier,
  sealFlowState,
} from "../../src/mcp-oauth";
import { projectCodeMode } from "../../src/projection/projector";
import {
  assertNoSecretsInProjectedFiles,
  collectRedactionPatterns,
  encryptHeaders,
  encryptJsonEnvelope,
  generateDeviceToken,
  resolveMasterKeyMaterial,
  sha256Hex,
} from "../../src/secrets";
import { HttpError, isRecord, parseServerUpsertInput } from "../../src/types";

afterEach(() => vi.restoreAllMocks());

const MASTER_KEY = "test-master-key-for-connectors-suite-0123456789";

describe("Google single-scope consent boundary", () => {
  it("pins authorization to the preset even for an old broad config and authorizeParams override", () => {
    const fixture = useSingleScopeFixture();
    const config = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: fixture.id });
    const url = new URL(buildConnectorAuthorizationUrl({
      config: { ...config, scopes: ["broad"], authorizeParams: { scope: "broader" } },
      client: { clientId: "fixture", clientSecret: null },
      callbackUrl: "https://alice.mcpfs.xyz/callback", codeChallenge: "fixture", state: "fixture",
    }));
    expect(url.searchParams.get("scope")).toBe(readScope);
  });

  it("never discovers static preset tools from headers or requested scopes alone", async () => {
    const fixture = useSingleScopeFixture();
    const config = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: fixture.id });
    const server = { name: "mail", url: config.apiOrigin, kind: "oauth_api", connectorConfigJson: JSON.stringify(config),
      headers: { Authorization: "Bearer fixture" } } as const;
    await expect(discoverAllServers([server], "https://alice.mcpfs.xyz")).rejects.toMatchObject({ reason: "insufficient_scope" });
    expect((await discoverAllServers([{ ...server, verifiedGoogleScope: readScope }], "https://alice.mcpfs.xyz"))[0]?.tools.length)
      .toBeGreaterThan(0);
  });

  it.each([
    { scope: undefined, previousScopes: [readScope], allowed: true },
    { scope: undefined, previousScopes: undefined, allowed: false },
    { scope: readScope, previousScopes: undefined, allowed: true },
    { scope: "openid", previousScopes: [readScope], allowed: false },
    { scope: "", previousScopes: [readScope], allowed: false },
  ])("keeps refresh consent lossless and fails closed: %j", async ({ scope, previousScopes, allowed }) => {
    const fixture = useSingleScopeFixture();
    const config = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: fixture.id });
    const storage = createSqliteStorage();
    storage.sql.exec(`INSERT INTO servers (name,url,kind,connector_config_json,has_headers,updated_at,status,oauth_generation,oauth_grant_enc)
      VALUES ('mail',?,'oauth_api',?,0,'now','ready',2,'old')`, config.apiOrigin, JSON.stringify(config));
    const refresh = (generation: number) => executeSingleOAuthRefresh({
      sql: storage.sql, rescheduleOAuthAlarm: async () => {}, env: {}, userId: "alice", serverName: "mail",
      generation, discovery: null, connectorConfig: config, client: { clientId: "fixture", clientSecret: null },
      refreshToken: "fixture", previousScopes, masterKey: MASTER_KEY, selfOrigin: "https://alice.mcpfs.xyz",
      fetchImpl: async () => Response.json({ access_token: "fixture", scope }),
    });
    // An old in-flight refresh must never alter a newer sign-in, even on consent loss.
    expect(await refresh(1)).toBeNull();
    expect(readServerRow(storage.sql, "mail")).toMatchObject({ status: "ready", oauth_grant_enc: "old" });
    const result = await refresh(2);
    if (allowed) {
      expect(result?.grantedScopes).toEqual([readScope]);
      expect(readServerRow(storage.sql, "mail")).toMatchObject({ status: "ready", oauth_verified_scope: readScope });
    } else {
      expect(result).toBeNull();
      expect(readServerRow(storage.sql, "mail")).toMatchObject({ status: "needs_sign_in", oauth_grant_enc: null, oauth_verified_scope: null });
    }
  });
});

function requirePresent<T>(val: T | null | undefined, label: string): T {
  if (val === null || val === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return val;
}

function createSqliteStorage(): DurableObjectStorage {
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
  };
  return Object.assign(Object.create(null), storageObj);
}

function makeStub(overrides: Partial<AccountStub>): AccountStub {
  const unimplemented = () => {
    throw new Error("Unexpected AccountStub call");
  };
  return {
    login: unimplemented,
    verifyDeviceToken: unimplemented,
    listSessions: unimplemented,
    mcpOAuthCode: unimplemented,
    webHandoff: unimplemented,
    revokeSession: unimplemented,
    revokeAllSessions: unimplemented,
    bootstrap: unimplemented,
    providers: unimplemented,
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
    invokeTool: unimplemented,
    listAuditCalls: unimplemented,
    getAuditCall: unimplemented,
    queryToolCatalog: unimplemented,
    ...overrides,
  };
}

describe("Connector SSRF, host-allowlist, redirect & header security", () => {
  it("blocks private, loopback, link-local, metadata, IPv6, and obfuscated numeric IPs", () => {
    const blockedHosts = [
      "localhost",
      "sub.localhost",
      "printer.local",
      "metadata.google.internal",
      "127.0.0.1",
      "127.0.1.1",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "2130706433",
      "0x7f000001",
      "0177.0.0.1",
      "127.1",
      "[::1]",
      "::1",
      "::",
      "[fe80::1]",
      "[fc00::1]",
      "[fd12:3456::1]",
      "[::ffff:127.0.0.1]",
      "[::ffff:169.254.169.254]",
    ];

    for (const host of blockedHosts) {
      expect(isPrivateOrMetadataHost(host), `expected ${host} to be blocked`).toBe(true);
    }
    expect(isPrivateOrMetadataHost("api.spotify.com")).toBe(false);
    expect(isPrivateOrMetadataHost("gmail.googleapis.com")).toBe(false);
  });

  it("enforces HTTPS-only, no embedded creds, no custom ports, and strict wildcard matching", () => {
    const hosts = ["api.example.com", "*.googleapis.com"];
    expect(isAllowedConnectorUrl(hosts, new URL("https://api.example.com/v1/items"))).toBe(true);
    expect(isAllowedConnectorUrl(hosts, new URL("https://gmail.googleapis.com/gmail/v1"))).toBe(true);

    expect(isAllowedConnectorUrl(hosts, new URL("http://api.example.com/v1"))).toBe(false);
    expect(isAllowedConnectorUrl(hosts, new URL("https://user:pass@api.example.com/v1"))).toBe(false);
    expect(isAllowedConnectorUrl(hosts, new URL("https://api.example.com:8443/v1"))).toBe(false);
    expect(isAllowedConnectorUrl(hosts, new URL("https://evil.example.net/v1"))).toBe(false);
    expect(isAllowedConnectorUrl(hosts, new URL("https://evilgoogleapis.com/v1"))).toBe(false);
    expect(isAllowedConnectorUrl(hosts, new URL("https://googleapis.com/v1"))).toBe(false);
    expect(isAllowedConnectorUrl(["169.254.169.254"], new URL("https://169.254.169.254/latest"))).toBe(false);

    expect(() => validatePublicHttpsUrl("http://api.example.com", "apiOrigin")).toThrow(HttpError);
    expect(() => validatePublicHttpsUrl("https://169.254.169.254", "apiOrigin")).toThrow(HttpError);
    expect(() => validatePublicHttpsUrl("https://127.0.0.1", "apiOrigin")).toThrow(HttpError);
    expect(() => assertAllowedConnectorUrl(hosts, new URL("https://evil.test/steal"))).toThrow(
      ConnectorHostBlockedError,
    );
  });

  it("refuses cross-host redirects and never forwards credentials off-host", async () => {
    const config: StoredConnectorConfig = {
      kind: "apikey_api",
      title: "Acme",
      apiOrigin: "https://api.acme.example",
      hosts: ["api.acme.example"],
      authHeaderName: "Authorization",
      authHeaderPrefix: "Bearer ",
    };

    const calls: string[] = [];
    const api = createConnectorApi({
      config,
      authHeaders: { Authorization: "Bearer secret-acme-token-999" },
      fetchImpl: async (input) => {
        calls.push(String(input));
        return new Response(null, {
          status: 302,
          headers: { Location: "https://attacker.example/harvest" },
        });
      },
    });

    await expect(api.request("GET", "/v1/me")).rejects.toBeInstanceOf(ConnectorHostBlockedError);
    expect(calls).toEqual(["https://api.acme.example/v1/me"]);

    expect(
      validateSafeRedirectTarget(
        new URL("https://api.acme.example/v1/old"),
        "/v1/new",
        config.hosts,
      ).toString(),
    ).toBe("https://api.acme.example/v1/new");
  });

  it("rejects caller-supplied Authorization and configured authHeaderName in `request` tool", async () => {
    const config = buildValidatedConnectorConfig({
      kind: "apikey_api",
      apiOrigin: "https://api.acme.example",
      authHeaderName: "X-Acme-Key",
      authHeaderPrefix: "",
    });

    const spyFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

    await expect(
      invokeConnectorTool({
        config,
        authHeaders: { "X-Acme-Key": "real-secret" },
        toolName: "request",
        args: {
          method: "GET",
          path: "/v1/ping",
          headers: { Authorization: "Bearer spoofed" },
        },
        fetchImpl: spyFetch,
      }),
    ).rejects.toThrow(/managed by mcpfs/i);

    await expect(
      invokeConnectorTool({
        config,
        authHeaders: { "X-Acme-Key": "real-secret" },
        toolName: "request",
        args: {
          method: "GET",
          path: "/v1/ping",
          headers: { "x-acme-key": "spoofed" },
        },
        fetchImpl: spyFetch,
      }),
    ).rejects.toThrow(/managed by mcpfs/i);

    expect(spyFetch).not.toHaveBeenCalled();

    const okRes = await invokeConnectorTool({
      config,
      authHeaders: { "X-Acme-Key": "real-secret-value-123" },
      toolName: "request",
      args: { method: "GET", path: "/v1/ping", query: { verbose: "1" } },
      fetchImpl: async (input, init) => {
        const hdrs = new Headers(init?.headers);
        expect(String(input)).toBe("https://api.acme.example/v1/ping?verbose=1");
        expect(hdrs.get("X-Acme-Key")).toBe("real-secret-value-123");
        return new Response(JSON.stringify({ pong: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    expect(okRes.structuredContent).toEqual({
      status: 200,
      contentType: "application/json",
      json: { pong: true },
      truncated: false,
    });
  });
});

describe("Custom OAuth 2.0 connector PKCE flow, encryption & 401 refresh-once safety", () => {
  it("runs PKCE S256 authorize -> code exchange -> refresh, keeping secrets encrypted", async () => {
    const config = buildValidatedConnectorConfig({
      kind: "oauth_api",
      title: "Acme CRM",
      apiOrigin: "https://api.crm.example",
      authorizeUrl: "https://auth.crm.example/oauth/authorize",
      tokenUrl: "https://auth.crm.example/oauth/token",
      scopes: ["contacts:read", "deals:write"],
      customTools: [
        {
          name: "get_contact",
          description: "Fetch a CRM contact by ID",
          method: "GET",
          path: "/v1/contacts/{id}",
          queryParams: ["expand"],
        },
      ],
    });

    const verifier = generatePkceVerifier();
    const challenge = await computePkceChallenge(verifier);
    const callbackUrl = buildConnectorOAuthCallbackUrl("https://alice.mcpfs.xyz");
    const authUrl = new URL(
      buildConnectorAuthorizationUrl({
        config,
        client: { clientId: "crm-client-id", clientSecret: "crm-secret-xyz" },
        callbackUrl,
        codeChallenge: challenge,
        state: "sealed-state-123",
      }),
    );

    expect(authUrl.origin + authUrl.pathname).toBe("https://auth.crm.example/oauth/authorize");
    expect(authUrl.searchParams.get("code_challenge")).toBe(challenge);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("scope")).toBe("contacts:read deals:write");
    expect(authUrl.searchParams.get("redirect_uri")).toBe(callbackUrl);
    expect(authUrl.searchParams.has("resource")).toBe(false);

    const grant = await exchangeConnectorOAuthCode({
      config,
      client: { clientId: "crm-client-id", clientSecret: "crm-secret-xyz" },
      code: "auth-code-777",
      codeVerifier: verifier,
      callbackUrl,
      nowMs: 1_700_000_000_000,
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe("https://auth.crm.example/oauth/token");
        const body = new URLSearchParams(String(init?.body ?? ""));
        expect(body.get("grant_type")).toBe("authorization_code");
        expect(body.get("code")).toBe("auth-code-777");
        expect(body.get("code_verifier")).toBe(verifier);
        expect(body.get("client_id")).toBe("crm-client-id");
        expect(body.get("client_secret")).toBe("crm-secret-xyz");
        return Response.json({
          access_token: "crm_access_tok_v1",
          refresh_token: "crm_refresh_tok_v1",
          expires_in: 3600,
        });
      },
    });
    expect(grant.accessToken).toBe("crm_access_tok_v1");
    expect(grant.refreshToken).toBe("crm_refresh_tok_v1");
    expect(grant.expiresAtMs).toBe(1_700_003_600_000);

    const refreshed = await refreshConnectorOAuthToken({
      config,
      client: { clientId: "crm-client-id", clientSecret: "crm-secret-xyz" },
      refreshToken: "crm_refresh_tok_v1",
      nowMs: 1_700_003_500_000,
      fetchImpl: async () =>
        Response.json({
          access_token: "crm_access_tok_v2",
          expires_in: 3600,
        }),
    });
    expect(refreshed.accessToken).toBe("crm_access_tok_v2");
    expect(refreshed.refreshToken).toBe("crm_refresh_tok_v1");

    const storage = createSqliteStorage();
    await ensureAccountMetaRow(storage.sql, "alice", "https://alice.mcpfs.xyz");
    const env = Object.assign(Object.create(null), { MCPFS_MASTER_KEY: MASTER_KEY });

    const staged = await stagePendingConnectorOAuthServer({
      storage,
      env,
      armPruneAlarm: async () => undefined,
      userId: "alice",
      serverName: "my-crm",
      connectorConfig: config,
      client: { clientId: "crm-client-id", clientSecret: "crm-secret-xyz" },
      headersEnc: null,
      hasHeaders: false,
      selfOrigin: "https://alice.mcpfs.xyz",
      returnTo: "/mcp_servers",
    });

    expect(staged.status).toBe("pending_auth");
    expect(staged.signInUrl).toContain("/api/auth/connector/start?flow=");
    expect(readPublicServers(storage.sql)).toHaveLength(0);

    const pendingRow = requirePresent(
      readPendingOAuthServerByFlowId(storage.sql, staged.flowId),
      "pendingRow",
    );
    expect(pendingRow.connector_config_json).not.toContain("crm-secret-xyz");
    expect(pendingRow.oauth_client_enc).not.toContain("crm-secret-xyz");

    const grantEnc = await encryptJsonEnvelope({
      payload: grant,
      purpose: "oauth-grant",
      accountId: "alice",
      serverName: "my-crm",
      masterKeyMaterial: MASTER_KEY,
    });
    const gen = promotePendingOAuthServerAtomic(storage, {
      pending: pendingRow,
      grantEnc,
      expiresAtMs: grant.expiresAtMs,
      updatedAt: new Date().toISOString(),
    });
    expect(gen).toBe(1);

    const activeServers = readPublicServers(storage.sql);
    expect(activeServers).toHaveLength(1);
    expect(activeServers[0]?.kind).toBe("oauth_api");
    expect(JSON.stringify(activeServers)).not.toContain("crm-secret-xyz");
    expect(JSON.stringify(activeServers)).not.toContain("crm_access_tok_v1");
  });

  it("refreshes OAuth token ONCE on 401 and retries; downgrades to needs_sign_in if retry still 401s", async () => {
    const storage = createSqliteStorage();
    await ensureAccountMetaRow(storage.sql, "alice", "https://alice.mcpfs.xyz");
    const env = Object.assign(Object.create(null), { MCPFS_MASTER_KEY: MASTER_KEY });
    const config = buildValidatedConnectorConfig({
      kind: "oauth_api",
      templateId: "spotify",
    });

    const clientEnc = await encryptJsonEnvelope({
      payload: { clientId: "sp-id", clientSecret: "sp-secret" },
      purpose: "oauth-client",
      accountId: "alice",
      serverName: "spotify",
      masterKeyMaterial: MASTER_KEY,
    });
    const grantEnc = await encryptJsonEnvelope({
      payload: {
        accessToken: "sp_expired_access_token_111",
        refreshToken: "sp_refresh_token_111",
        expiresAtMs: Date.now() + 3600_000,
      },
      purpose: "oauth-grant",
      accountId: "alice",
      serverName: "spotify",
      masterKeyMaterial: MASTER_KEY,
    });

    storage.sql.exec(
      `INSERT INTO servers (
         name, url, kind, connector_config_json, headers_enc, has_headers, updated_at,
         status, oauth_client_enc, oauth_grant_enc, oauth_generation, oauth_expires_at_ms
       ) VALUES (?, ?, 'oauth_api', ?, NULL, 0, ?, 'ready', ?, ?, 1, ?)`,
      "spotify",
      config.apiOrigin,
      serializeConnectorConfig(config),
      new Date().toISOString(),
      clientEnc,
      grantEnc,
      Date.now() + 3600_000,
    );

    const row = requirePresent(readServerRow(storage.sql, "spotify"), "spotify row");
    let apiAttempts = 0;
    let refreshCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const reqUrl = String(input);
      const auth = new Headers(init?.headers).get("Authorization");
      if (reqUrl.includes("api.spotify.com")) {
        apiAttempts++;
        if (auth === "Bearer sp_expired_access_token_111") {
          return new Response(JSON.stringify({ error: { message: "expired" } }), { status: 401 });
        }
        if (auth === "Bearer sp_fresh_access_token_222") {
          return Response.json({
            id: "leo-spotify",
            echoed: "sp_fresh_access_token_222",
          });
        }
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      const res = await executeConnectorRpc({
        storage,
        env,
        armPrunePendingOAuth: async () => undefined,
        userId: "alice",
        targetRow: row,
        targetServer: {
          name: "spotify",
          url: config.apiOrigin,
          kind: "oauth_api",
          connectorConfigJson: serializeConnectorConfig(config),
          headers: { Authorization: "Bearer sp_expired_access_token_111" },
        },
        input: { server: "spotify", tool: "get_me", arguments: {} },
        selfOrigin: "https://alice.mcpfs.xyz",
        redactionPatterns: collectRedactionPatterns([], ["sp_expired_access_token_111"]),
        renewGrant: async (r, force) => {
          expect(force).toBe(true);
          refreshCalls++;
          return executeSingleOAuthRefresh({
            sql: storage.sql,
            rescheduleOAuthAlarm: async () => undefined,
            env,
            userId: "alice",
            serverName: r.name,
            generation: r.oauth_generation,
            discovery: null,
            connectorConfig: config,
            client: { clientId: "sp-id", clientSecret: "sp-secret" },
            refreshToken: "sp_refresh_token_111",
            masterKey: MASTER_KEY,
            selfOrigin: "https://alice.mcpfs.xyz",
            fetchImpl: async () =>
              Response.json({
                access_token: "sp_fresh_access_token_222",
                refresh_token: "sp_refresh_token_222",
                expires_in: 3600,
              }),
          });
        },
      });

      expect(apiAttempts).toBe(2);
      expect(refreshCalls).toBe(1);
      expect(JSON.stringify(res)).toContain("leo-spotify");
      expect(JSON.stringify(res)).not.toContain("sp_fresh_access_token_222");

      // Bounded 401 retry: if retry ALSO returns 401, stops after 1 refresh & marks needs_sign_in
      let retryAttempts = 0;
      refreshCalls = 0;
      fetchSpy.mockImplementation(async () => {
        retryAttempts++;
        return new Response("unauthorized", { status: 401 });
      });

      const currentRow = requirePresent(readServerRow(storage.sql, "spotify"), "spotify row");
      await expect(
        executeConnectorRpc({
          storage,
          env,
          armPrunePendingOAuth: async () => undefined,
          userId: "alice",
          targetRow: currentRow,
          targetServer: {
            name: "spotify",
            url: config.apiOrigin,
            kind: "oauth_api",
            connectorConfigJson: serializeConnectorConfig(config),
            headers: { Authorization: "Bearer sp_fresh_access_token_222" },
          },
          input: { server: "spotify", tool: "get_me", arguments: {} },
          selfOrigin: "https://alice.mcpfs.xyz",
          redactionPatterns: [],
          renewGrant: async () => {
            refreshCalls++;
            return {
              accessToken: "sp_still_bad_333",
              refreshToken: "sp_refresh_token_222",
              expiresAtMs: Date.now() + 3600_000,
            };
          },
        }),
      ).rejects.toMatchObject({ status: 401, errorCode: "needs_sign_in" });

      expect(refreshCalls).toBe(1);
      expect(retryAttempts).toBe(2);
      expect(readServerRow(storage.sql, "spotify")?.status).toBe("needs_sign_in");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("Connector routes, built-in templates, POST /mcp, and TypeScript projection", () => {
  it("exposes GET /api/connectors/templates and enforces CSRF flow cookie on /api/auth/connector/callback", async () => {
    const token = generateDeviceToken("alice");
    const flowToken = generateOAuthFlowToken("alice");
    const masterKey = resolveMasterKeyMaterial(MASTER_KEY, "alice.mcpfs.xyz");
    const flowHash = await sha256Hex(flowToken);
    const cookieNonce = "browser-nonce-value-123";
    const nonceHash = await sha256Hex(cookieNonce);
    const sealedState = await sealFlowState(
      {
        v: 1,
        accountId: "alice",
        serverName: "gmail",
        flowHash,
        nonceHash,
        exp: Date.now() + 60_000,
      },
      masterKey,
    );

    const completeSpy = vi.fn(async () => ({
      ok: true as const,
      value: { serverName: "gmail", generation: 1, toolsCount: 6, returnTo: "/mcp_servers" },
    }));

    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "dev-1",
        deviceName: "mac",
        userId: "alice",
      })),
      openOAuthFlow: vi.fn(async () => ({
        ok: true as const,
        value: {
          authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
          cookieNonce,
          serverName: "gmail",
        },
      })),
      completeOAuthFlow: completeSpy,
    });

    const authEnv = { MCPFS_MASTER_KEY: MASTER_KEY };
    const runtimeOptions = {
      connectorEnv: {
        OAUTH_GOOGLE_CLIENT_ID: "google-env-id",
        OAUTH_GOOGLE_CLIENT_SECRET: "google-env-secret",
      },
    };

    const tplRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/connectors/templates", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      authEnv,
      () => stub,
      runtimeOptions,
    );
    expect(tplRes.status).toBe(200);
    const tplRaw: unknown = await tplRes.json();
    expect(isRecord(tplRaw)).toBe(true);
    if (!isRecord(tplRaw) || !Array.isArray(tplRaw.templates)) {
      throw new Error("Expected templates array");
    }
    expect(tplRaw.callbackUrl).toBe("https://alice.mcpfs.xyz/api/auth/connector/callback");
    expect(tplRaw.templates.length).toBeGreaterThanOrEqual(10);
    const gmailEntry = tplRaw.templates.find((t) => isRecord(t) && t.id === "gmail");
    const spotifyEntry = tplRaw.templates.find((t) => isRecord(t) && t.id === "spotify");
    expect(isRecord(gmailEntry) && isRecord(gmailEntry.oauth) && gmailEntry.oauth.hasBuiltInClient).toBe(true);
    expect(isRecord(spotifyEntry) && isRecord(spotifyEntry.oauth) && spotifyEntry.oauth.hasBuiltInClient).toBe(false);

    const startRes = await handleWorkerRequest(
      new Request(`https://alice.mcpfs.xyz/api/auth/connector/start?flow=${encodeURIComponent(flowToken)}`),
      authEnv,
      () => stub,
      runtimeOptions,
    );
    expect(startRes.status).toBe(302);
    expect(startRes.headers.get("Location")).toContain("accounts.google.com");
    const setCookie = startRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain(`${CONNECTOR_OAUTH_COOKIE_NAME}=${cookieNonce}`);
    expect(setCookie).toContain("Path=/api/auth/connector");
    expect(setCookie).toContain("HttpOnly");

    const csrfRes = await handleWorkerRequest(
      new Request(
        `https://alice.mcpfs.xyz/api/auth/connector/callback?code=abc&state=${encodeURIComponent(sealedState)}`,
      ),
      authEnv,
      () => stub,
      runtimeOptions,
    );
    expect(csrfRes.status).toBe(403);
    expect(completeSpy).not.toHaveBeenCalled();

    const cbRes = await handleWorkerRequest(
      new Request(
        `https://alice.mcpfs.xyz/api/auth/connector/callback?code=abc&state=${encodeURIComponent(sealedState)}`,
        { headers: { Cookie: `${CONNECTOR_OAUTH_COOKIE_NAME}=${cookieNonce}` } },
      ),
      authEnv,
      () => stub,
      runtimeOptions,
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("Location")).toBe("/mcp_servers?connected=gmail");
    expect(completeSpy).toHaveBeenCalledOnce();
  });

  it("handles Slack HTTP 200 error payloads as ConnectorUnauthorizedError and projects connectors to /Users/Shared/mcpfs/servers/<alias>/", async () => {
    const slackConfig = buildValidatedConnectorConfig({
      kind: "oauth_api",
      templateId: "slack",
    });

    await expect(
      invokeConnectorTool({
        config: slackConfig,
        authHeaders: { Authorization: "Bearer xoxb-expired" },
        toolName: "list_channels",
        args: {},
        fetchImpl: async () =>
          Response.json({ ok: false, error: "token_expired" }, { status: 200 }),
      }),
    ).rejects.toBeInstanceOf(ConnectorUnauthorizedError);

    const gmailTpl = requirePresent(findConnectorTemplate("gmail"), "gmail template");
    const gmailOAuth = requirePresent(gmailTpl.oauth, "gmail oauth config");
    expect(
      resolveEnvOAuthClient(
        { OAUTH_GOOGLE_CLIENT_ID: "gid", OAUTH_GOOGLE_CLIENT_SECRET: "gsec" },
        gmailOAuth,
      ),
    ).toEqual({ clientId: "gid", clientSecret: "gsec" });
    expect(serializeConnectorTemplatesForClient({}).length).toBeGreaterThanOrEqual(10);

    const hetznerConfig = buildValidatedConnectorConfig({
      kind: "apikey_api",
      templateId: "hetzner",
    });
    const customConfig = buildValidatedConnectorConfig({
      kind: "oauth_api",
      title: "Acme",
      apiOrigin: "https://api.acme.example",
      authorizeUrl: "https://auth.acme.example/authorize",
      tokenUrl: "https://auth.acme.example/token",
      customTools: [
        {
          name: "list_projects",
          description: "List Acme projects",
          method: "GET",
          path: "/v1/projects",
          queryParams: ["status"],
        },
      ],
    });

    const discovered = await discoverAllServers(
      [
        {
          name: "hetzner",
          url: hetznerConfig.apiOrigin,
          kind: "apikey_api",
          connectorConfigJson: serializeConnectorConfig(hetznerConfig),
          headers: { Authorization: "Bearer hz_super_secret_token_987654" },
        },
        {
          name: "acme",
          url: customConfig.apiOrigin,
          kind: "oauth_api",
          connectorConfigJson: serializeConnectorConfig(customConfig),
          headers: { Authorization: "Bearer acme_access_secret_987654" },
        },
      ],
      "https://alice.mcpfs.xyz",
    );

    expect(discovered.map((d) => d.name)).toEqual(["hetzner", "acme"]);
    const firstDiscovered = requirePresent(discovered[0], "first discovered server");
    const hetznerTools = firstDiscovered.tools.map((t) => t.name);
    expect(hetznerTools).toContain("list_servers");
    expect(hetznerTools).toContain("get_server");
    expect(hetznerTools).toContain("request");

    const projection = projectCodeMode({ servers: discovered });
    const paths = projection.files.map((f) => f.path);
    expect(paths).toContain("servers/hetzner/index.ts");
    expect(paths).toContain("servers/hetzner/listServers.ts");
    expect(paths).toContain("servers/hetzner/request.ts");
    expect(paths).toContain("servers/acme/index.ts");
    expect(paths).toContain("servers/acme/listProjects.ts");
    expect(paths).toContain("servers/acme/request.ts");

    const patterns = collectRedactionPatterns(
      [{ Authorization: "Bearer hz_super_secret_token_987654" }],
      ["acme_access_secret_987654"],
    );
    expect(() => assertNoSecretsInProjectedFiles(projection.files, patterns)).not.toThrow();
  });

  it("parses API-key connector upsert, encrypts credentials in SQLite, and invokes via POST /mcp", async () => {
    const parsed = parseServerUpsertInput("hetzner-prod", {
      kind: "apikey_api",
      templateId: "hetzner",
      apiKey: "hz_prod_token_secret_abc123",
      sync: true,
    });
    expect(parsed.kind).toBe("apikey_api");
    expect(parsed.connector?.templateId).toBe("hetzner");
    expect(parsed.connector?.apiKey).toBe("hz_prod_token_secret_abc123");

    const storage = createSqliteStorage();
    await ensureAccountMetaRow(storage.sql, "alice", "https://alice.mcpfs.xyz");
    const config = buildValidatedConnectorConfig(
      requirePresent(parsed.connector, "parsed connector"),
    );
    const headersEnc = await encryptHeaders({
      headers: { Authorization: "Bearer hz_prod_token_secret_abc123" },
      accountId: "alice",
      serverName: "hetzner-prod",
      masterKeyMaterial: MASTER_KEY,
    });

    upsertServerRowAtomic(storage, {
      name: "hetzner-prod",
      url: config.apiOrigin,
      kind: "apikey_api",
      connectorConfigJson: serializeConnectorConfig(config),
      headersEnc,
      hasHeaders: true,
      updatedAt: new Date().toISOString(),
      nextStatus: "ready",
      urlChanged: false,
    });

    const storedRow = requirePresent(readServerRow(storage.sql, "hetzner-prod"), "hetzner-prod row");
    expect(storedRow.connector_config_json).not.toContain("hz_prod_token_secret_abc123");
    expect(storedRow.headers_enc).not.toContain("hz_prod_token_secret_abc123");

    const deviceToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "dev-mcp",
        deviceName: "claude",
        userId: "alice",
      })),
      queryToolCatalog: vi.fn(async () => ({
        ok: true as const,
        value: {
          tools: listConnectorMcpTools(config).map((t) => ({
            server: "hetzner-prod",
            tool: t.name,
            description: t.description ?? "",
          })),
          totalMatches: listConnectorMcpTools(config).length,
        },
      })),
      invokeTool: vi.fn(async (_uid, rpcInput) => {
        const res = await invokeConnectorTool({
          config,
          authHeaders: { Authorization: "Bearer hz_prod_token_secret_abc123" },
          toolName: rpcInput.tool,
          args: rpcInput.arguments,
          fetchImpl: async (input, init) => {
            expect(String(input)).toBe("https://api.hetzner.cloud/v1/servers");
            expect(new Headers(init?.headers).get("Authorization")).toBe(
              "Bearer hz_prod_token_secret_abc123",
            );
            return Response.json({ servers: [{ id: 42, name: "web-1" }] });
          },
        });
        return { ok: true as const, value: res };
      }),
    });

    const mcpRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "call_tool",
            arguments: {
              server: "hetzner-prod",
              tool: "list_servers",
              arguments: {},
            },
          },
        }),
      }),
      { MCPFS_MASTER_KEY: MASTER_KEY },
      () => stub,
    );

    expect(mcpRes.status).toBe(200);
    const mcpRaw: unknown = await mcpRes.json();
    expect(JSON.stringify(mcpRaw)).toContain("web-1");
  });
});
