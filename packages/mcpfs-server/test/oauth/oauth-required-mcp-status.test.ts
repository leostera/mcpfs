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

vi.mock("../../src/artifacts-sync.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/artifacts-sync.js")>(
    "../../src/artifacts-sync.js",
  );
  return {
    ...actual,
    pushProjectionToArtifacts: vi.fn(async ({ repoName }: { repoName: string }) => ({
      repo: repoName,
      remote: `https://artifacts.example/${repoName}.git`,
      commit: "abc123def456",
      changed: true,
    })),
  };
});

vi.mock("../../src/account/repos.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/account/repos.js")>(
    "../../src/account/repos.js",
  );
  return {
    ...actual,
    ensureAccountCoreRepos: vi.fn(async () => ({
      serversRepo: "u-alice-servers",
      skillsRepo: "u-alice-skills",
      homeRepo: "u-alice-home",
    })),
  };
});

import { refreshDueOAuthGrants, rescheduleAccountAlarms } from "../../src/account/alarms";
import { queryEarliestOAuthExpiry } from "../../src/account/store";
import { computeNextOAuthRefreshAlarmTime } from "../../src/sync-lock";
import type { OAuthGrant } from "../../src/mcp-oauth";
import { readScope, useSingleScopeFixture } from "./single-scope-fixture";
import { exaOAuthMetadata } from "../fixtures/exa-oauth-metadata";
import { Account } from "../../src/account-do";
import { handleWorkerRequest } from "../../src/index";
import {
  reconcileSyncDiscoveryOutcomes,
  type SettledServerDiscovery,
} from "../../src/account/discover";
import { exportAccountDataFromSql } from "../../src/account/identity/privacy-data";
import { backfillMissingToolCatalog } from "../../src/account/oauth-flow";
import {
  ensureAccountMetaRow,
  markServerNeedsSignInRow,
  ensureAccountSchema,
  queryToolCatalogRows,
  readLatestPendingOAuthServerByName,
  readServerRow,
  type ServerRow,
  type SqlExecLike,
} from "../../src/account/store";
import { buildValidatedConnectorConfig } from "../../src/connectors/registry";
import { serializeConnectorConfig } from "../../src/connectors/types";
import { encryptHeaders, encryptJsonEnvelope, sha256Hex } from "../../src/secrets";
import { AsyncMutex, DeviceConcurrencyLimiter } from "../../src/sync-lock";
import { isRecord, parseServerUpsertInput } from "../../src/types";

const MASTER_KEY = "test-master-key-for-oauth-required-mcp-status-0123456789";
const SELF_ORIGIN = "https://alice.mcpfs.xyz";
const GOOGLE_MAPS_URL = "https://mapstools.googleapis.com/mcp";
const EXA_URL = "https://mcp.exa.ai/mcp";
const CLOUDFLARE_DOCS_URL = "https://docs.mcp.cloudflare.com/mcp";
const BEARER_URL = "https://mcp.kagi.com/mcp";
const SEARCH_BEARER_URLS = [BEARER_URL, "https://mcp.linkup.so/mcp", "https://api.perplexity.ai/mcp"];
const CUSTOM_PUBLIC_URL = "https://public-mcp.example/mcp";
const CUSTOM_OAUTH_URL = "https://custom-oauth.example/mcp";

const GOOGLE_MAPS_TOOLS = [
  { name: "search_places", description: "Search places", inputSchema: { type: "object" } },
  { name: "lookup_weather", description: "Lookup weather", inputSchema: { type: "object" } },
  { name: "compute_routes", description: "Compute routes", inputSchema: { type: "object" } },
  { name: "geocode_address", description: "Geocode address", inputSchema: { type: "object" } },
  { name: "reverse_geocode", description: "Reverse geocode", inputSchema: { type: "object" } },
  { name: "get_place_details", description: "Place details", inputSchema: { type: "object" } },
];

function createSqliteStorage(): {
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
} {
  const db = new DatabaseSync(":memory:");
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
  ensureAccountSchema(sqlImpl);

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
  return { storage, sql: storage.sql };
}

function createTestAccount(): {
  readonly account: Account;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
} {
  const { storage, sql } = createSqliteStorage();
  const noopAlarm = Object.assign(async () => undefined, { cancel: async () => undefined });
  const env = {
    MCPFS_MASTER_KEY: MASTER_KEY,
    ARTIFACTS: {},
  };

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
        refreshOAuthGrants: noopAlarm,
        pruneCallLog: noopAlarm,
        prunePendingOAuth: noopAlarm,
        deliverEventWebhooks: noopAlarm,
      },
      rpcLimiter: new DeviceConcurrencyLimiter(16),
      refreshing: new Map(),
      completingOAuthFlows: new Map(),
    },
  });

  return { account, storage, sql };
}

function jsonRpcOk(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function mockMcpAndOAuthFetch(options?: {
  readonly onMcpRequest?: (url: string, method: string, authHeader: string | null, headers?: Headers) => void;
  readonly onTokenRefresh?: (url: string, init?: RequestInit) => Response;
  readonly customOAuthSupportsDcr?: boolean;
  readonly unauthenticatedExaStatus?: 401 | 403;
  readonly exaMetadataBlocked?: boolean;
  readonly exaManualClientOnly?: boolean;
}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    if (
      url === "https://oauth2.googleapis.com/token" ||
      url === "https://accounts.spotify.com/api/token" ||
      url === "https://auth.custom-oauth.example/token" ||
      url === exaOAuthMetadata.authorizationServer.token_endpoint
    ) {
      if (options?.onTokenRefresh) {
        return options.onTokenRefresh(url, init);
      }
      return Response.json(
        { error: "invalid_grant", error_description: "Token has been revoked" },
        { status: 400 },
      );
    }

    if (url.startsWith("https://mcp.exa.ai/.well-known/") || url.startsWith("https://auth.exa.ai/.well-known/")) {
      if (options?.exaMetadataBlocked) {
        return new Response("<title>Attention Required! | Cloudflare</title><p>Sorry, you have been blocked</p>", {
          status: 403, headers: { Server: "cloudflare", "Content-Type": "text/html" },
        });
      }
      if (url === exaOAuthMetadata.protectedResourceUrl) return Response.json(exaOAuthMetadata.protectedResource);
      if (url === exaOAuthMetadata.authorizationServerUrl) return Response.json(options?.exaManualClientOnly
        ? { ...exaOAuthMetadata.authorizationServer, registration_endpoint: undefined, client_id_metadata_document_supported: false }
        : exaOAuthMetadata.authorizationServer);
      return new Response(null, { status: 404 });
    }

    // Google Maps OAuth metadata (RFC 9728 + OIDC discovery)
    if (
      url === "https://mapstools.googleapis.com/.well-known/oauth-protected-resource/mcp" ||
      url === "https://mapstools.googleapis.com/.well-known/oauth-protected-resource"
    ) {
      return Response.json({
        resource: GOOGLE_MAPS_URL,
        authorization_servers: ["https://accounts.google.com"],
        scopes_supported: ["https://www.googleapis.com/auth/maps-platform.mapstools"],
      });
    }
    if (
      url === "https://accounts.google.com/.well-known/oauth-authorization-server" ||
      url === "https://accounts.google.com/.well-known/openid-configuration"
    ) {
      return Response.json({
        issuer: "https://accounts.google.com",
        authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        token_endpoint: "https://oauth2.googleapis.com/token",
        code_challenge_methods_supported: ["S256"],
      });
    }

    // Custom OAuth server metadata
    if (
      url === "https://custom-oauth.example/.well-known/oauth-protected-resource/mcp" ||
      url === "https://custom-oauth.example/.well-known/oauth-protected-resource"
    ) {
      return Response.json({
        resource: CUSTOM_OAUTH_URL,
        authorization_servers: ["https://auth.custom-oauth.example"],
        scopes_supported: ["tools:use"],
      });
    }
    if (url === "https://auth.custom-oauth.example/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: "https://auth.custom-oauth.example",
        authorization_endpoint: "https://auth.custom-oauth.example/authorize",
        token_endpoint: "https://auth.custom-oauth.example/token",
        ...(options?.customOAuthSupportsDcr
          ? { registration_endpoint: "https://auth.custom-oauth.example/register" }
          : {}),
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url === "https://auth.custom-oauth.example/register") {
      return Response.json({ client_id: "dcr-custom-client", client_secret: "dcr-secret" }, { status: 201 });
    }

    // MCP JSON-RPC endpoints (unauthenticated tools/list succeeds with 200!)
    if (
      url === GOOGLE_MAPS_URL || url === EXA_URL ||
      url === CLOUDFLARE_DOCS_URL ||
      SEARCH_BEARER_URLS.includes(url) || url === "https://mcp.serpapi.com/mcp" ||
      url === CUSTOM_PUBLIC_URL ||
      url === CUSTOM_OAUTH_URL
    ) {
      const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
      const body = isRecord(parsed) ? parsed : {};
      const method = typeof body.method === "string" ? body.method : "";
      const reqHeaders = new Headers(init?.headers);
      const authHeader = reqHeaders.get("Authorization");
      options?.onMcpRequest?.(url, method, authHeader, reqHeaders);
      if (url === EXA_URL && !authHeader && !reqHeaders.has("x-api-key")) {
        return new Response("<title>Attention Required! | Cloudflare</title><p>Sorry, you have been blocked</p>", {
          status: options?.unauthenticatedExaStatus ?? 403,
          headers: { Server: "cloudflare", "Content-Type": "text/html" },
        });
      }

      if (method === "initialize") {
        return jsonRpcOk(body.id, {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "test-mcp", version: "1.0.0" },
        });
      }
      if (method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (method === "tools/list") {
        const tools =
          url === GOOGLE_MAPS_URL
            ? GOOGLE_MAPS_TOOLS
            : [{ name: "ping", description: "Ping tool", inputSchema: { type: "object" } }];
        return jsonRpcOk(body.id, { tools });
      }
      if (method === "resources/list") {
        return jsonRpcOk(body.id, { resources: [] });
      }
      if (method === "tools/call") {
        const apiKeyHeader = reqHeaders.get("X-Goog-Api-Key");
        if (url === GOOGLE_MAPS_URL && !authHeader && !apiKeyHeader) {
          return new Response("Permission denied on the service", { status: 403 });
        }
        return jsonRpcOk(body.id, { content: [{ type: "text", text: "ok" }] });
      }
    }

    if (url.startsWith("https://mapstools.googleapis.com/upload")) {
      options?.onMcpRequest?.(url, "upload", new Headers(init?.headers).get("Authorization"));
      return new Response("Permission denied", { status: 403 });
    }

    return new Response(`Unexpected URL in test: ${url}`, { status: 404 });
  });
}

async function completeMcpSignIn(account: Account, signInUrl: string, oauthError?: string) {
  const flowToken = new URL(signInUrl).searchParams.get("flow");
  if (!flowToken) throw new Error("Expected an OAuth flow token");
  const env = { MCPFS_MASTER_KEY: MASTER_KEY };
  const start = await handleWorkerRequest(new Request(signInUrl), env, () => account);
  expect(start.status).toBe(302);
  const authorizeUrl = new URL(start.headers.get("Location")!);
  expect(authorizeUrl.origin).toBe("https://auth.exa.ai");
  const cookiePair = start.headers.get("Set-Cookie")!.split(";")[0]!;
  const cookieNonce = cookiePair.slice(cookiePair.indexOf("=") + 1);
  const callbackUrl = new URL(authorizeUrl.searchParams.get("redirect_uri")!);
  callbackUrl.searchParams.set("state", authorizeUrl.searchParams.get("state")!);
  callbackUrl.searchParams.set(oauthError ? "error" : "code", oauthError ?? "fixture-exa-auth-code");
  const callback = await handleWorkerRequest(new Request(callbackUrl, { headers: { Cookie: cookiePair } }), env, () => account);
  const outcome = await account.getCompletedOAuthFlowOutcome({
    flowHash: await sha256Hex(flowToken), expectedNonceHash: await sha256Hex(cookieNonce),
  });
  if (!outcome.ok || !outcome.value) throw new Error("Expected durable HTTP callback outcome");
  if (outcome.value.ok) expect(callback.status).toBe(outcome.value.value.returnTo ? 302 : 200);
  else if (callback.status === 302) expect(callback.headers.get("Location")).toBeTruthy();
  else expect(callback.status).toBe(outcome.value.status);
  return outcome.value;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("hosted web search tool discovery", () => {
  it("indexes an authenticated Linkup tools/list response and exposes its discovered schema", async () => {
    const { account } = createTestAccount();
    const url = "https://mcp.linkup.so/mcp";
    const tool = "linkup-search";
    // Small provider fixture, not a locally maintained copy of the upstream schema.
    const inputSchema = {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      expect(req.url).toBe(url);
      expect(req.headers.get("Authorization")).toBe("Bearer fixture-only");
      const rpc = await req.json();
      if (!isRecord(rpc)) throw new Error("Expected MCP request");
      const { method, id } = rpc;
      switch (method) {
        case "initialize":
          return jsonRpcOk(id, {
            protocolVersion: "2025-03-26", capabilities: { tools: {} },
            serverInfo: { name: "linkup-fixture", version: "1" },
          });
        case "notifications/initialized":
          return new Response(null, { status: 202 });
        case "tools/list":
          return jsonRpcOk(id, { tools: [{ name: tool, description: "Web search", inputSchema }] });
        default:
          throw new Error(`Unexpected MCP method: ${method}`);
      }
    });

    const profile = "research";
    expect(await account.upsertServer("alice", {
      name: profile, url, headers: { Authorization: "Bearer fixture-only" }, sync: true,
    }, SELF_ORIGIN)).toMatchObject({ ok: true, value: { server: { status: "ready" } } });
    expect(await account.queryToolCatalog("alice", {
      mode: "search", query: "web search", limit: 10,
    }, SELF_ORIGIN)).toMatchObject({
      ok: true, value: { tools: [{ server: profile, tool }] },
    });
    expect(await account.queryToolCatalog("alice", {
      mode: "describe", server: profile, tool,
    }, SELF_ORIGIN)).toMatchObject({ ok: true, value: { server: profile, tool, inputSchema } });
  });
});

describe("curated bearer MCP credentials", () => {
  it.each(SEARCH_BEARER_URLS.flatMap((url) => [true, false].map((sync) => ({ url, sync }))))
    ("saves keyless $url in needs_sign_in without probing or OAuth (sync=$sync)", async ({ url, sync }) => {
    const { account, sql } = createTestAccount();
    const fetchSpy = mockMcpAndOAuthFetch();
    const missingHeaders: Record<string, string>[] = [
      {}, { Authorization: "Bearer  " }, { "X-API-Key": "  " }, { Accept: "application/json" }, { Prefer: "respond-async" },
      { "Content-Type": "application/json", "X-Request-ID": "request-123", traceparent: "trace-123" },
    ];
    for (const headers of missingHeaders) {
      const res = await account.upsertServer("alice", { name: "search", url, headers, sync }, SELF_ORIGIN);
      expect(res).toMatchObject({ ok: true, value: { server: { status: "needs_sign_in", hasHeaders: false, toolsCount: 0 } } });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readServerRow(sql, "search")?.status).toBe("needs_sign_in");
    expect(readLatestPendingOAuthServerByName(sql, "search", Date.now())).toBeNull();
  });

  it.each(SEARCH_BEARER_URLS)("accepts an explicit credential without probing %s when sync is disabled", async (url) => {
    const { account } = createTestAccount();
    const fetchSpy = mockMcpAndOAuthFetch();
    for (const headers of [{ Authorization: "Bearer fixture" }, { "X-API-Key": "fixture" }] as Record<string, string>[]) {
      expect(await account.upsertServer("alice", { name: "search", url, headers, sync: false }, SELF_ORIGIN))
        .toMatchObject({ ok: true, value: { server: { status: "ready", hasHeaders: true } } });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps a working key when its replacement is rejected and never starts OAuth", async () => {
    const { account, sql } = createTestAccount();
    const config = { name: "search", url: BEARER_URL, sync: true };
    const authHeaders: (string | null)[] = [];
    const fetchSpy = mockMcpAndOAuthFetch({ onMcpRequest: (_url, _method, auth) => authHeaders.push(auth) });
    expect(await account.upsertServer("alice", {
      ...config, headers: { authorization: "Bearer fixture-key" },
    }, SELF_ORIGIN)).toMatchObject({ ok: true, value: { server: { status: "ready", toolsCount: 1 } } });
    expect(authHeaders.length).toBeGreaterThan(0);
    expect(new Set(authHeaders)).toEqual(new Set(["Bearer fixture-key"]));
    const original = readServerRow(sql, "search");
    fetchSpy.mockClear().mockResolvedValue(new Response(null, { status: 401 }));
    expect(await account.upsertServer("alice", {
      ...config, headers: { Authorization: "Bearer rejected" },
    }, SELF_ORIGIN)).toMatchObject({ ok: false, status: 401, error: expect.stringContaining("API key") });
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([BEARER_URL]);
    expect(readServerRow(sql, "search")).toEqual(original);
    expect(readLatestPendingOAuthServerByName(sql, "search", Date.now())).toBeNull();
  });

  it("preserves custom static headers on omitted-header updates, but never carries them to a changed URL", async () => {
    const { account, sql } = createTestAccount();
    const observedHeaders: (string | null | undefined)[] = [];
    mockMcpAndOAuthFetch({ onMcpRequest: (_url, _method, _auth, headers) => observedHeaders.push(headers?.get("X-Search-Token")) });
    const config = { name: "search", url: "https://mcp.serpapi.com/mcp", sync: true };
    expect(await account.upsertServer("alice", { ...config, headers: { "X-Search-Token": "fixture-custom-key" } }, SELF_ORIGIN))
      .toMatchObject({ ok: true, value: { server: { status: "ready" } } });
    const original = readServerRow(sql, "search");
    for (const sync of [false, true]) {
      expect(await account.upsertServer("alice", { ...config, sync }, SELF_ORIGIN))
        .toMatchObject({ ok: true, value: { server: { status: "ready", hasHeaders: true } } });
      expect(readServerRow(sql, "search")?.headers_enc).toBe(original?.headers_enc);
    }
    expect(new Set(observedHeaders)).toEqual(new Set(["fixture-custom-key"]));
    expect(await account.upsertServer("alice", { ...config, url: BEARER_URL, sync: false }, SELF_ORIGIN))
      .toMatchObject({ ok: true, value: { server: { status: "needs_sign_in", hasHeaders: false } } });
    expect(readServerRow(sql, "search")?.headers_enc).toBeNull();
  });

  it.each(["https://mcp.kagi.com/mcp", "https://api.perplexity.ai/mcp"])
    ("retains OAuth grants, token refresh, and manual reauth on %s", async (url) => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const clientEnc = await encryptJsonEnvelope({
      payload: { clientId: "manual-client", clientSecret: "manual-secret" },
      purpose: "oauth-client", accountId: "alice", serverName: "search", masterKeyMaterial: MASTER_KEY,
    });
    const grantEnc = await encryptJsonEnvelope({
      payload: { accessToken: "old-access", refreshToken: "fixture-refresh", expiresAtMs: Date.now() - 60_000 },
      purpose: "oauth-grant", accountId: "alice", serverName: "search", masterKeyMaterial: MASTER_KEY,
    });
    const discovery = JSON.stringify({
      resource: url, issuer: "https://auth.custom-oauth.example",
      authorizationEndpoint: "https://auth.custom-oauth.example/authorize",
      tokenEndpoint: "https://auth.custom-oauth.example/token", registrationEndpoint: null, scopes: [],
    });
    sql.exec(`INSERT INTO servers (name, url, has_headers, updated_at, status, oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_expires_at_ms)
      VALUES ('search', ?, 0, 'now', 'ready', ?, ?, ?, ?)`, url, discovery, clientEnc, grantEnc, Date.now() - 60_000);
    const headers: (string | null)[] = [];
    const refresh = vi.fn(() => Response.json({ access_token: "fresh-access", expires_in: 3600, token_type: "Bearer" }));
    mockMcpAndOAuthFetch({ onTokenRefresh: refresh, onMcpRequest: (_url, _method, auth) => headers.push(auth) });
    expect(await account.upsertServer("alice", { name: "search", url, sync: true }, SELF_ORIGIN))
      .toMatchObject({ ok: true, value: { server: { status: "ready", hasOAuth: true, hasOAuthConfig: true } } });
    expect(refresh).toHaveBeenCalledOnce();
    expect(new Set(headers)).toEqual(new Set(["Bearer fresh-access"]));
    markServerNeedsSignInRow(sql, "search", 0, "expired grant");
    expect((await account.listServers()).servers).toMatchObject([{ status: "needs_sign_in", hasOAuthConfig: true }]);
    expect(await account.prepareServerSignIn("alice", "search", SELF_ORIGIN)).toMatchObject({
      ok: true, value: { signInUrl: expect.stringContaining("/auth/mcp/start?flow=") },
    });
    expect(readServerRow(sql, "search")?.oauth_client_enc).toBe(clientEnc);
  });

  it("does not reuse a previous URL's OAuth intent when the replacement key is rejected", async () => {
    const { account, sql } = createTestAccount();
    sql.exec(`INSERT INTO servers (name, url, has_headers, updated_at, status, oauth_client_enc, oauth_grant_enc)
      VALUES ('search', ?, 0, 'now', 'ready', 'old-client', 'old-grant')`, GOOGLE_MAPS_URL);
    const original = readServerRow(sql, "search");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
    expect(await account.upsertServer("alice", {
      name: "search", url: BEARER_URL, headers: { "X-API-Key": "rejected-key" }, sync: true,
    }, SELF_ORIGIN)).toMatchObject({ ok: false, status: 401, error: expect.stringContaining("API key") });
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([BEARER_URL]);
    expect(readServerRow(sql, "search")).toEqual(original);
    expect(readLatestPendingOAuthServerByName(sql, "search", Date.now())).toBeNull();
  });

  it("does not start OAuth discovery after an API key is refused during a tool call", async () => {
    const { account, sql } = createTestAccount();
    const fetchSpy = mockMcpAndOAuthFetch();
    await account.upsertServer("alice", {
      name: "search", url: BEARER_URL, headers: { Authorization: "Bearer key" }, sync: true,
    }, SELF_ORIGIN);
    fetchSpy.mockClear().mockResolvedValue(new Response(null, { status: 401 }));
    expect(await account.invokeTool("alice", { server: "search", tool: "ping", arguments: {} }, SELF_ORIGIN))
      .toMatchObject({ ok: false, status: 401, errorCode: "needs_sign_in" });
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([BEARER_URL]);
    expect(readServerRow(sql, "search")?.status).toBe("needs_sign_in");
    expect(readServerRow(sql, "search")?.oauth_discovery_json).toBeNull();
  });

  it.each(["ready", "error"])("blocks keyless legacy %s rows across reads, discovery, and calls until repaired", async (status) => {
    const { account, sql } = createTestAccount();
    const fetchSpy = mockMcpAndOAuthFetch();
    sql.exec(
      "INSERT INTO servers (name, url, has_headers, updated_at, status) VALUES ('search', ?, 0, 'now', ?)",
      BEARER_URL, status,
    );
    sql.exec(`INSERT INTO tool_catalog (server_name, tool_name, description, input_schema_json, updated_at)
      VALUES ('search', 'ping', 'Ping', '{}', 'now')`);
    expect((await account.listServers()).servers).toMatchObject([{ status: "needs_sign_in", toolsCount: 0 }]);
    expect(await account.queryToolCatalog("alice", { mode: "search", query: "", limit: 10 }, SELF_ORIGIN))
      .toMatchObject({ ok: true, value: { tools: [] } });
    expect(await account.queryToolCatalog("alice", { mode: "describe", server: "search", tool: "ping" }, SELF_ORIGIN))
      .toMatchObject({ ok: false, status: 404 });
    expect(await account.invokeTool("alice", { server: "search", tool: "ping", arguments: {} }, SELF_ORIGIN))
      .toMatchObject({ ok: false, status: 401, error: expect.stringContaining("API key") });
    expect(await account.syncNow("alice", SELF_ORIGIN)).toMatchObject({
      ok: true, value: { failedServers: [{ server: "search", status: "needs_sign_in", error: "API key required" }] },
    });
    expect(readServerRow(sql, "search")?.status).toBe("needs_sign_in");
    expect(queryToolCatalogRows(sql, ["search"])).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await account.upsertServer("alice", {
      name: "search", url: BEARER_URL, headers: { Authorization: "Bearer repaired" }, sync: true,
    }, SELF_ORIGIN)).toMatchObject({ ok: true, value: { server: { status: "ready", toolsCount: 1 } } });
  });
});

describe("Google preset dispatch consistency", () => {
  async function prepare(templateId = "gmail") {
    const { account, sql } = createTestAccount();
    const cfg = buildValidatedConnectorConfig({ kind: "oauth_api", templateId });
    const envelope = (purpose: "oauth-client" | "oauth-grant", payload: unknown) =>
      encryptJsonEnvelope({ purpose, payload, accountId: "alice", serverName: "fixture", masterKeyMaterial: MASTER_KEY });
    const grant = { accessToken: "initial", refreshToken: "refresh", grantedScopes: cfg.scopes };
    const grantEnc = await envelope("oauth-grant", grant);
    sql.exec(`INSERT INTO servers (name,url,kind,connector_config_json,has_headers,updated_at,status,oauth_client_enc,oauth_grant_enc,oauth_verified_scope)
      VALUES ('fixture',?,'oauth_api',?,0,'now','ready',?,?,?)`, cfg.apiOrigin, JSON.stringify(cfg),
      await envelope("oauth-client", { clientId: "fixture" }), grantEnc, cfg.scopes![0]);
    const call = (tool = "get_profile", args = {}) =>
      account.invokeTool("alice", { server: "fixture", tool, arguments: args }, SELF_ORIGIN);
    return { account, sql, cfg, call, grant, grantEnc };
  }

  it.each([false, true])("preserves legacy unproven grants on direct renewal (force=%s) and alarm execution", async force => {
    const { account, sql, grantEnc } = await prepare();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    sql.exec("UPDATE servers SET oauth_verified_scope = NULL, oauth_expires_at_ms = ? WHERE name = 'fixture'", Date.now() - 60_000);
    const before = readServerRow(sql, "fixture")!;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      access_token: "must-not-be-promoted", scope: "https://www.googleapis.com/auth/gmail.readonly",
    }));
    const renew = Reflect.get(account, "renewOAuthGrant") as
      (userId: string, row: typeof before, origin: string, force: boolean) => Promise<OAuthGrant | null>;
    expect(await renew.call(account, "alice", before, SELF_ORIGIN, force)).toBeNull();
    const alarm = Object.assign(vi.fn(async () => {}), { cancel: vi.fn(async () => {}) });
    const alarms = Object.assign(Object.create(null), { refreshOAuthGrants: alarm });
    const callback = vi.fn(async () => {});
    await refreshDueOAuthGrants(sql, alarms, callback);
    expect(callback).not.toHaveBeenCalled();
    expect(queryEarliestOAuthExpiry(sql)).toBeNull();
    expect(alarm).not.toHaveBeenCalled();
    expect(alarm.cancel).toHaveBeenCalledOnce();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readServerRow(sql, "fixture")).toEqual(before);
    expect(readServerRow(sql, "fixture")?.oauth_grant_enc).toBe(grantEnc);
  });

  it("excludes earlier unproven expiry from scheduling while renewing an eligible profile", async () => {
    const { account, sql, cfg, grantEnc } = await prepare();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const past = Date.now() - 60_000;
    const expiredGrant = await encryptJsonEnvelope({ purpose: "oauth-grant", accountId: "alice", serverName: "fixture",
      masterKeyMaterial: MASTER_KEY, payload: { accessToken: "initial", refreshToken: "refresh", expiresAtMs: past, grantedScopes: cfg.scopes } });
    sql.exec("UPDATE servers SET oauth_expires_at_ms = ?, oauth_grant_enc = ? WHERE name = 'fixture'", past, expiredGrant);
    sql.exec(`INSERT INTO servers (name,url,kind,connector_config_json,has_headers,updated_at,status,oauth_client_enc,oauth_grant_enc,oauth_expires_at_ms)
      SELECT 'legacy',url,kind,connector_config_json,has_headers,updated_at,status,oauth_client_enc,oauth_grant_enc,?
      FROM servers WHERE name = 'fixture'`, past - 60_000);
    const legacy = readServerRow(sql, "legacy");
    expect(queryEarliestOAuthExpiry(sql)).toBe(past);
    const future = Date.now() + 3600_000;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      access_token: "renewed", scope: cfg.scopes![0], expires_in: 3600,
    }));
    const alarm = Object.assign(vi.fn(async () => {}), { cancel: vi.fn(async () => {}) });
    const alarms = Object.assign(Object.create(null), { refreshOAuthGrants: alarm });
    const renew = Reflect.get(account, "renewOAuthGrant") as
      (userId: string, row: NonNullable<typeof legacy>, origin: string, force: boolean) => Promise<OAuthGrant | null>;
    const callback = vi.fn((userId: string, row: NonNullable<typeof legacy>, origin: string) =>
      renew.call(account, userId, row, origin, false));
    await refreshDueOAuthGrants(sql, alarms, callback);
    expect(callback).toHaveBeenCalledOnce();
    expect(callback.mock.calls[0]?.[1].name).toBe("fixture");
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(readServerRow(sql, "legacy")).toEqual(legacy);
    const renewed = readServerRow(sql, "fixture")!;
    expect(renewed.oauth_grant_enc).not.toBe(grantEnc);
    expect(renewed.oauth_expires_at_ms).toBeGreaterThanOrEqual(future);
    expect(queryEarliestOAuthExpiry(sql)).toBe(renewed.oauth_expires_at_ms);
    expect(alarm).toHaveBeenLastCalledWith(computeNextOAuthRefreshAlarmTime(renewed.oauth_expires_at_ms, Date.now()));
    sql.exec("UPDATE servers SET status = 'needs_sign_in' WHERE name = 'fixture'");
    await rescheduleAccountAlarms(sql, alarms, "oauth");
    expect(alarm.cancel).toHaveBeenCalledOnce();
  });

  it.each([
    "oauth_generation = oauth_generation + 1",
    "kind = 'local'",
    "url = 'https://example.invalid/changed'",
    "connector_config_json = connector_config_json || ' '",
  ])("rejects a changed target before the first dispatch: %s", async change => {
    const { account, sql, call, grant } = await prepare();
    Object.assign(account, { renewOAuthGrant: async () => {
      sql.exec(`UPDATE servers SET ${change} WHERE name = 'fixture'`);
      return grant;
    } });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
    expect(await call()).toMatchObject({ ok: false, status: 401, errorCode: "credentials_rotated" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects an old prepared grant after replacement by a different valid grant with the same scope", async () => {
    const { account, sql, call, grant, cfg } = await prepare();
    const replacementGrant = { ...grant, accessToken: "replacement-account-access" };
    const replacementEnvelope = await encryptJsonEnvelope({
      purpose: "oauth-grant", payload: replacementGrant, accountId: "alice",
      serverName: "fixture", masterKeyMaterial: MASTER_KEY,
    });
    const originalGeneration = readServerRow(sql, "fixture")!.oauth_generation;
    Object.assign(account, { renewOAuthGrant: async () => {
      sql.exec(`UPDATE servers SET oauth_grant_enc = ?, oauth_generation = oauth_generation + 1,
        oauth_verified_scope = ? WHERE name = 'fixture'`, replacementEnvelope, cfg.scopes![0]);
      return grant;
    } });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
    expect(await call()).toMatchObject({ ok: false, status: 401, errorCode: "credentials_rotated" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readServerRow(sql, "fixture")).toMatchObject({
      oauth_grant_enc: replacementEnvelope, oauth_generation: originalGeneration + 1,
      oauth_verified_scope: cfg.scopes![0], status: "ready",
    });
  });

  it("does not commit or replay a refresh for a changed same-generation target", async () => {
    const { sql, cfg, grantEnc, call } = await prepare();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      if (String(input) === cfg.tokenUrl) {
        sql.exec("UPDATE servers SET connector_config_json = connector_config_json || ' ' WHERE name = 'fixture'");
        return Response.json({ access_token: "new", scope: cfg.scopes![0] });
      }
      return new Response(null, { status: 401 });
    });
    expect(await call()).toMatchObject({ ok: false, status: 401, errorCode: "credentials_rotated" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(readServerRow(sql, "fixture")?.oauth_grant_enc).toBe(grantEnc);
  });

  it("rechecks the target even if a completed refresh returns an otherwise valid grant", async () => {
    const { account, sql, call, grant } = await prepare();
    Object.assign(account, { renewOAuthGrant: async (_user: string, _row: unknown, _origin: string, force: boolean) => {
      if (force) sql.exec("UPDATE servers SET oauth_generation = oauth_generation + 1 WHERE name = 'fixture'");
      return grant;
    } });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
    expect(await call()).toMatchObject({ ok: false, status: 401, errorCode: "credentials_rotated" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("refreshes authorization without replaying a write after a 401", async () => {
    const { cfg, call } = await prepare("google-docs-write");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async input => String(input) === cfg.tokenUrl
      ? Response.json({ access_token: "new", scope: cfg.scopes![0] }) : new Response(null, { status: 401 }));
    expect(await call("create_document", { title: "fixture" })).toMatchObject({
      ok: false, status: 401, errorCode: "write_not_replayed",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls.filter(([url]) => String(url) !== cfg.tokenUrl)).toHaveLength(1);
  });
});

describe("Google preset readiness", () => {
  it.each([
    { tokenScope: undefined, permitted: true },
    { tokenScope: `openid ${readScope}`, permitted: true },
    { tokenScope: "email openid", permitted: false },
    { tokenScope: "", permitted: false },
  ])("rechecks consent before dispatch after a 401 refresh: %j", async ({ tokenScope, permitted }) => {
    const fixture = useSingleScopeFixture();
    const { account, sql } = createTestAccount();
    const cfg = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: fixture.id });
    const envelope = (purpose: "oauth-client" | "oauth-grant", payload: unknown) =>
      encryptJsonEnvelope({ purpose, payload, accountId: "alice", serverName: "mail", masterKeyMaterial: MASTER_KEY });
    const client = await envelope("oauth-client", { clientId: "fixture" });
    const grant = await envelope("oauth-grant", { accessToken: "initial", refreshToken: "refresh", grantedScopes: [readScope] });
    sql.exec(`INSERT INTO servers (name,url,kind,connector_config_json,has_headers,updated_at,status,oauth_client_enc,oauth_grant_enc,oauth_verified_scope)
      VALUES ('mail',?,'oauth_api',?,0,'now','ready',?,?,?)`, cfg.apiOrigin, JSON.stringify(cfg), client, grant, readScope);
    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === cfg.tokenUrl) return Response.json({ access_token: "refreshed", scope: tokenScope });
      expect(new URL(String(input)).origin).toBe(cfg.apiOrigin);
      calls++;
      expect(new Headers(init?.headers).get("Authorization")).toBe(calls === 1 ? "Bearer initial" : "Bearer refreshed");
      return calls === 1 ? new Response(null, { status: 401 }) : Response.json({ messages: [] });
    });
    const query = { mode: "describe", server: "mail", tool: "list_messages" } as const;
    expect(await account.queryToolCatalog("alice", query, SELF_ORIGIN)).toMatchObject({ ok: true });
    const result = await account.invokeTool("alice", { server: "mail", tool: query.tool, arguments: {} }, SELF_ORIGIN);
    if (permitted) {
      expect(result).toMatchObject({ ok: true });
      expect(calls).toBe(2);
    } else {
      expect(result).toMatchObject({ ok: false, status: 401, errorCode: "oauth_missing_scope" });
      expect(calls).toBe(1);
      expect(await account.queryToolCatalog("alice", query, SELF_ORIGIN)).toMatchObject({ ok: false, status: 404 });
      expect(readServerRow(sql, "mail")).toMatchObject({ oauth_grant_enc: null, status: "needs_sign_in" });
    }
    expect(fetchSpy).toHaveBeenCalledTimes(calls + 1);
  });

  it.each([
    { client: null, grant: null, code: "needs_client", status: "needs_client" },
    { client: "fixture-client", grant: null, code: "needs_sign_in", status: "needs_sign_in" },
    { client: "fixture-client", grant: "legacy", code: "oauth_missing_scope", status: "needs_sign_in" },
  ])("hides stale cached tools and blocks calls without $code", async ({ client, grant, code, status }) => {
    const fixture = useSingleScopeFixture();
    const { account, sql } = createTestAccount();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
    const config = JSON.stringify({ kind: "oauth_api", templateId: fixture.id, apiOrigin: fixture.apiOrigin, hosts: fixture.hosts,
      // Requested config scopes, even exact matches, do not constitute a grant.
      scopes: [readScope] });
    sql.exec(`INSERT INTO servers (name, url, kind, connector_config_json, has_headers, updated_at, status, oauth_client_enc, oauth_grant_enc)
      VALUES ('mail', ?, 'oauth_api', ?, 1, 'now', 'error', ?, ?)`, fixture.apiOrigin, config, client, grant);
    sql.exec(`INSERT INTO tool_catalog (server_name, tool_name, description, input_schema_json, updated_at)
      VALUES ('mail','list_messages','stale','{}','now')`);
    expect((await account.listServers()).servers).toMatchObject([{ status, toolsCount: 0 }]);
    expect(await account.queryToolCatalog("alice", { mode: "search", query: "", limit: 10 }, SELF_ORIGIN))
      .toMatchObject({ ok: true, value: { tools: [] } });
    expect(await account.queryToolCatalog("alice", { mode: "describe", server: "mail", tool: "list_messages" }, SELF_ORIGIN))
      .toMatchObject({ ok: false, status: 404 });
    expect(await account.invokeTool("alice", { server: "mail", tool: "list_messages", arguments: {} }, SELF_ORIGIN))
      .toMatchObject({ ok: false, status: 401, errorCode: code });
    expect(await account.syncNow("alice", SELF_ORIGIN)).toMatchObject({
      ok: true, value: { failedServers: [{ server: "mail", status, errorCode: code }] },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readServerRow(sql, "mail")?.oauth_grant_enc).toBe(grant);
  });
});

describe("Exa OAuth connection without anonymous MCP probes", () => {
  it.each([401, 403] as const)("enters OAuth directly when anonymous initialize would return %s, preserving URL and returnTo", async unauthenticatedExaStatus => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const mcpRequests: string[] = [];
    const fetchMock = mockMcpAndOAuthFetch({ unauthenticatedExaStatus, onMcpRequest: url => { mcpRequests.push(url); } });
    const returnTo = "/mcp_servers/research";
    const input = parseServerUpsertInput("research", { url: EXA_URL, sync: true, returnTo });
    expect(input.returnTo).toBe(returnTo);
    const result = await account.upsertServer("alice", input, SELF_ORIGIN);
    expect(result).toMatchObject({ ok: true, value: { status: "pending_auth", server: "research", signInUrl: expect.stringContaining("/auth/mcp/start?flow=") } });
    expect(mcpRequests).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith(exaOAuthMetadata.protectedResourceUrl, expect.objectContaining({ method: "GET" }));
    expect(fetchMock).toHaveBeenCalledWith(exaOAuthMetadata.authorizationServerUrl, expect.objectContaining({ method: "GET" }));
    expect(readServerRow(sql, "research")).toBeNull();
    const pending = readLatestPendingOAuthServerByName(sql, "research", Date.now());
    expect(pending).toMatchObject({ url: EXA_URL, return_to: returnTo, has_headers: 0, headers_enc: null });
    const discovery = JSON.parse(pending!.oauth_discovery_json!);
    expect(discovery).toMatchObject({ resource: EXA_URL, issuer: "https://auth.exa.ai", scopes: ["mcp:tools"], clientIdMetadataDocumentSupported: true });
    expect(discovery.authorizationEndpoint).toBe("https://auth.exa.ai/oauth/authorize");
    expect(sql.exec("SELECT return_to FROM oauth_flows WHERE server_name = 'research'").toArray()).toEqual([{ return_to: returnTo }]);
    expect((await account.listServers()).servers).toHaveLength(0);
  });

  it("preserves the old connection until a replacement target completes OAuth", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    sql.exec(`INSERT INTO servers (name,url,kind,has_headers,updated_at,status,oauth_grant_enc,oauth_generation)
      VALUES ('research',?,'mcp',0,'prior','ready','preserved-grant',3)`, CUSTOM_PUBLIC_URL);
    const before = readServerRow(sql, "research");
    const mcpRequests: string[] = [];
    mockMcpAndOAuthFetch({ onMcpRequest: url => { mcpRequests.push(url); } });
    expect(await account.upsertServer("alice", { name: "research", url: EXA_URL, sync: true }, SELF_ORIGIN))
      .toMatchObject({ ok: true, value: { status: "pending_auth" } });
    expect(readServerRow(sql, "research")).toEqual(before);
    expect(readLatestPendingOAuthServerByName(sql, "research", Date.now())?.url).toBe(EXA_URL);
    expect(mcpRequests).toEqual([]);
  });

  it("re-adds a legacy keyless Exa profile into OAuth without discarding cached metadata", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    sql.exec(`INSERT INTO servers (name,url,kind,has_headers,updated_at,status,oauth_generation)
      VALUES ('research',?,'mcp',0,'prior','error',2)`, EXA_URL);
    sql.exec(`INSERT INTO tool_catalog (server_name, tool_name, description, input_schema_json, updated_at)
      VALUES ('research','cached_tool','Preserved metadata','{}','prior')`);
    const mcpRequests: string[] = [];
    mockMcpAndOAuthFetch({ onMcpRequest: url => { mcpRequests.push(url); } });
    const returnTo = "/mcp_servers/research";
    expect(await account.upsertServer("alice", { name: "research", url: EXA_URL, sync: true, returnTo }, SELF_ORIGIN))
      .toMatchObject({ ok: true, value: { status: "pending_auth" } });
    expect(readServerRow(sql, "research")).toMatchObject({ name: "research", url: EXA_URL, oauth_grant_enc: null, status: "needs_sign_in" });
    expect(sql.exec("SELECT tool_name, description FROM tool_catalog WHERE server_name = 'research'").toArray())
      .toEqual([{ tool_name: "cached_tool", description: "Preserved metadata" }]);
    expect(sql.exec("SELECT return_to FROM oauth_flows WHERE server_name = 'research'").toArray()).toEqual([{ return_to: returnTo }]);
    expect(mcpRequests).toEqual([]);
  });

  it("keeps sync=false keyless profiles disconnected without fetching OAuth or MCP", async () => {
    const { account, sql } = createTestAccount();
    const fetchMock = mockMcpAndOAuthFetch();
    expect(await account.upsertServer("alice", { name: "research", url: EXA_URL, sync: false }, SELF_ORIGIN))
      .toMatchObject({ ok: true, value: { server: { status: "needs_sign_in", hasOAuth: false } } });
    expect(readServerRow(sql, "research")?.oauth_grant_enc).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("preserves an existing valid Exa OAuth grant and syncs with its token instead of reauthorizing", async () => {
    const { account, sql } = createTestAccount();
    const expiresAtMs = Date.now() + 3_600_000;
    const grantEnc = await encryptJsonEnvelope({
      payload: { accessToken: "fixture-exa-token", refreshToken: "fixture-exa-refresh", expiresAtMs, grantedScopes: ["mcp:tools"] },
      purpose: "oauth-grant", accountId: "alice", serverName: "research", masterKeyMaterial: MASTER_KEY,
    });
    sql.exec(`INSERT INTO servers (name,url,kind,has_headers,updated_at,status,oauth_grant_enc,oauth_generation,oauth_expires_at_ms)
      VALUES ('research',?,'mcp',0,'prior','ready',?,3,?)`, EXA_URL, grantEnc, expiresAtMs);
    const methods: string[] = [];
    mockMcpAndOAuthFetch({ onMcpRequest: (url, method, auth) => {
      expect(url).toBe(EXA_URL);
      expect(auth).toBe("Bearer fixture-exa-token");
      methods.push(method);
    } });
    expect(await account.upsertServer("alice", { name: "research", url: EXA_URL, sync: true }, SELF_ORIGIN))
      .toMatchObject({ ok: true, value: { server: { status: "ready", hasOAuth: true } } });
    expect(readServerRow(sql, "research")?.oauth_grant_enc).toBe(grantEnc);
    expect(readLatestPendingOAuthServerByName(sql, "research", Date.now())).toBeNull();
    expect(methods).toContain("tools/list");
  });

  it("continues to validate explicit Exa API-key headers through MCP rather than starting OAuth", async () => {
    const { account } = createTestAccount();
    const methods: string[] = [];
    const fetchMock = mockMcpAndOAuthFetch({ onMcpRequest: (url, method, _auth, headers) => {
      expect(url).toBe(EXA_URL);
      expect(headers?.get("x-api-key")).toBe("fixture-exa-key");
      methods.push(method);
    } });
    expect(await account.upsertServer("alice", { name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-exa-key" }, sync: true }, SELF_ORIGIN))
      .toMatchObject({ ok: true, value: { server: { status: "ready", hasHeaders: true } } });
    expect(methods).toContain("initialize");
    expect(methods).toContain("tools/list");
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === "POST")).toBe(true);
  });

  it("retains a same-URL static key on omitted-header re-adds even when OAuth metadata is blocked", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    expect(await account.upsertServer("alice", {
      name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-existing-key" }, sync: false,
    }, SELF_ORIGIN)).toMatchObject({ ok: true });
    const before = readServerRow(sql, "research")!;
    const methods: string[] = [];
    const fetchMock = mockMcpAndOAuthFetch({ exaMetadataBlocked: true, onMcpRequest: (_url, method, _auth, headers) => {
      expect(headers?.get("x-api-key")).toBe("fixture-existing-key");
      methods.push(method);
    } });
    for (const sync of [false, true]) {
      expect(await account.upsertServer("alice", { name: "research", url: EXA_URL, sync }, SELF_ORIGIN))
        .toMatchObject({ ok: true, value: { server: { status: "ready", hasHeaders: true } } });
      expect(readServerRow(sql, "research")).toMatchObject({
        headers_enc: before.headers_enc, has_headers: 1, oauth_grant_enc: before.oauth_grant_enc,
        oauth_discovery_json: before.oauth_discovery_json, oauth_client_enc: before.oauth_client_enc,
        oauth_generation: before.oauth_generation,
      });
      expect(readLatestPendingOAuthServerByName(sql, "research", Date.now())).toBeNull();
    }
    expect(methods).toContain("tools/list");
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === "POST")).toBe(true);
  });

  it("does not change a same-URL key profile when explicit key-to-OAuth preparation fails", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    await account.upsertServer("alice", {
      name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-existing-key" }, sync: false,
    }, SELF_ORIGIN);
    sql.exec(`INSERT INTO tool_catalog (server_name,tool_name,description,input_schema_json,updated_at)
      VALUES ('research','cached_tool','Preserved metadata','{}','prior')`);
    const before = readServerRow(sql, "research");
    const cached = queryToolCatalogRows(sql, ["research"]);
    const fetchMock = mockMcpAndOAuthFetch({ exaMetadataBlocked: true });
    expect(await account.upsertServer("alice", {
      name: "research", url: EXA_URL, headers: {}, sync: true, returnTo: "/mcp_servers/research",
    }, SELF_ORIGIN)).toMatchObject({ ok: false, error: expect.stringContaining("metadata") });
    expect(readServerRow(sql, "research")).toEqual(before);
    expect(queryToolCatalogRows(sql, ["research"])).toEqual(cached);
    expect(readLatestPendingOAuthServerByName(sql, "research", Date.now())).toBeNull();
    expect(sql.exec("SELECT * FROM oauth_flows WHERE server_name = 'research'").toArray()).toEqual([]);
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    // The preserved credentials remain usable, not merely present in SQLite.
    expect(await account.invokeTool("alice", {
      server: "research", tool: "cached_tool", arguments: {},
    }, SELF_ORIGIN)).toMatchObject({ ok: true });
  });

  it("replaces a same-URL static key through the real OAuth callback and dispatches only the new grant", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    await account.upsertServer("alice", {
      name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-existing-key" }, sync: false,
    }, SELF_ORIGIN);
    sql.exec(`INSERT INTO tool_catalog (server_name,tool_name,description,input_schema_json,updated_at)
      VALUES ('research','cached_tool','Preserved metadata','{}','prior')`);
    const before = readServerRow(sql, "research");
    const cached = queryToolCatalogRows(sql, ["research"]);
    const returnTo = "/mcp_servers/research";
    const seen: Headers[] = [];
    let tokenRequests = 0;
    mockMcpAndOAuthFetch({
      onMcpRequest: (_url, _method, _auth, headers) => { seen.push(headers!); },
      onTokenRefresh: () => {
        tokenRequests++;
        expect(readServerRow(sql, "research")).toEqual(before);
        return Response.json({ access_token: "fixture-new-oauth-token", refresh_token: "fixture-new-refresh", scope: "mcp:tools", expires_in: 3600 });
      },
    });
    const staged = await account.upsertServer("alice", {
      name: "research", url: EXA_URL, headers: {}, sync: true, returnTo,
    }, SELF_ORIGIN);
    expect(staged).toMatchObject({ ok: true, value: { status: "pending_auth" } });
    if (!staged.ok || !("signInUrl" in staged.value) || !staged.value.signInUrl) throw new Error("Expected sign-in URL");
    expect(readServerRow(sql, "research")).toEqual(before);
    expect(queryToolCatalogRows(sql, ["research"])).toEqual(cached);
    expect(readLatestPendingOAuthServerByName(sql, "research", Date.now()))
      .toMatchObject({ url: EXA_URL, has_headers: 0, headers_enc: null, return_to: returnTo });
    expect(await account.invokeTool("alice", { server: "research", tool: "cached_tool", arguments: {} }, SELF_ORIGIN))
      .toMatchObject({ ok: true });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(h => h.get("x-api-key") === "fixture-existing-key" && h.get("Authorization") === null)).toBe(true);
    seen.length = 0;

    expect(await completeMcpSignIn(account, staged.value.signInUrl))
      .toMatchObject({ ok: true, value: { returnTo } });
    expect(readServerRow(sql, "research")).toMatchObject({ status: "ready", has_headers: 0, headers_enc: null, url: EXA_URL });
    expect(readServerRow(sql, "research")?.oauth_grant_enc).toBeTruthy();
    expect(await account.invokeTool("alice", { server: "research", tool: "ping", arguments: {} }, SELF_ORIGIN))
      .toMatchObject({ ok: true });
    expect(tokenRequests).toBe(1);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(h => h.get("Authorization") === "Bearer fixture-new-oauth-token" && h.get("x-api-key") === null)).toBe(true);
  });

  it("keeps a same-URL static key active when staged OAuth still needs a client", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    await account.upsertServer("alice", {
      name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-existing-key" }, sync: false,
    }, SELF_ORIGIN);
    const before = readServerRow(sql, "research");
    const fetchMock = mockMcpAndOAuthFetch();
    const normalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => input === exaOAuthMetadata.authorizationServerUrl
      ? Response.json({ ...exaOAuthMetadata.authorizationServer, registration_endpoint: undefined, client_id_metadata_document_supported: false })
      : normalFetch(input, init));
    expect(await account.upsertServer("alice", {
      name: "research", url: EXA_URL, headers: {}, sync: true,
    }, SELF_ORIGIN)).toMatchObject({ ok: true, value: { status: "needs_client", signInUrl: null } });
    expect(readServerRow(sql, "research")).toEqual(before);
    expect(readLatestPendingOAuthServerByName(sql, "research", Date.now()))
      .toMatchObject({ has_headers: 0, headers_enc: null, oauth_client_enc: null });
  });

  it.each(["complete", "decline", "token-failure", "abandon"] as const)("configures a pending manual client without changing the active key: %s", async outcome => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    await account.upsertServer("alice", {
      name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-existing-key" }, sync: false,
    }, SELF_ORIGIN);
    sql.exec(`INSERT INTO tool_catalog (server_name,tool_name,description,input_schema_json,updated_at)
      VALUES ('research','cached_tool','Preserved metadata','{}','prior')`);
    const before = readServerRow(sql, "research");
    const cached = queryToolCatalogRows(sql, ["research"]);
    const seen: Headers[] = [];
    mockMcpAndOAuthFetch({ exaManualClientOnly: true,
      onMcpRequest: (_url, _method, _auth, headers) => { seen.push(headers!); },
      onTokenRefresh: (_url, init) => {
        expect(readServerRow(sql, "research")).toEqual(before);
        expect(new URLSearchParams(String(init?.body)).get("client_id")).toBe("fixture-manual-client");
        expect(new Headers(init?.headers).has("x-api-key")).toBe(false);
        return outcome === "token-failure"
          ? Response.json({ error: "invalid_grant" }, { status: 400 })
          : Response.json({ access_token: "fixture-manual-oauth-token", scope: "mcp:tools", expires_in: 3600 });
      },
    });
    expect(await account.upsertServer("alice", {
      name: "research", url: EXA_URL, headers: {}, sync: true, returnTo: "/mcp_servers/research",
    }, SELF_ORIGIN)).toMatchObject({ ok: true, value: { status: "needs_client" } });
    expect(await account.prepareServerSignIn("alice", "research", SELF_ORIGIN))
      .toMatchObject({ ok: true, value: { status: "needs_client", signInUrl: null } });
    const configured = await account.setServerOAuthClient("alice", "research", { clientId: "fixture-manual-client" }, SELF_ORIGIN);
    expect(configured).toMatchObject({ ok: true, value: { status: "pending_auth", server: "research" } });
    if (!configured.ok || !configured.value.signInUrl) throw new Error("Expected configured candidate sign-in URL");
    expect(readServerRow(sql, "research")).toEqual(before);
    expect(queryToolCatalogRows(sql, ["research"])).toEqual(cached);
    expect(readLatestPendingOAuthServerByName(sql, "research", Date.now()))
      .toMatchObject({ has_headers: 0, headers_enc: null, return_to: "/mcp_servers/research" });
    expect(await account.invokeTool("alice", { server: "research", tool: "cached_tool", arguments: {} }, SELF_ORIGIN))
      .toMatchObject({ ok: true });
    expect(seen.every(h => h.get("x-api-key") === "fixture-existing-key")).toBe(true);
    seen.length = 0;
    if (outcome === "abandon") return;

    const completed = await completeMcpSignIn(account, configured.value.signInUrl, outcome === "decline" ? "access_denied" : undefined);
    if (outcome === "complete") {
      expect(completed).toMatchObject({ ok: true, value: { returnTo: "/mcp_servers/research" } });
      expect(readServerRow(sql, "research")).toMatchObject({ has_headers: 0, headers_enc: null, status: "ready" });
      expect(await account.invokeTool("alice", { server: "research", tool: "ping", arguments: {} }, SELF_ORIGIN))
        .toMatchObject({ ok: true });
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every(h => h.get("Authorization") === "Bearer fixture-manual-oauth-token" && !h.has("x-api-key"))).toBe(true);
    } else {
      expect(completed.ok).toBe(false);
      expect(readServerRow(sql, "research")).toEqual(before);
      expect(queryToolCatalogRows(sql, ["research"])).toEqual(cached);
      expect(await account.invokeTool("alice", { server: "research", tool: "cached_tool", arguments: {} }, SELF_ORIGIN))
        .toMatchObject({ ok: true });
      expect(seen.every(h => h.get("x-api-key") === "fixture-existing-key")).toBe(true);
    }
  });

  it("reopens only the pending replacement and rejects superseded links rather than using the active profile", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    await account.upsertServer("alice", { name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-existing-key" }, sync: false }, SELF_ORIGIN);
    const before = readServerRow(sql, "research");
    mockMcpAndOAuthFetch({ onTokenRefresh: () => Response.json({ access_token: "fixture-renewed-link-token", scope: "mcp:tools" }) });
    const staged = await account.upsertServer("alice", { name: "research", url: EXA_URL, headers: {}, sync: true }, SELF_ORIGIN);
    if (!staged.ok || !("signInUrl" in staged.value) || !staged.value.signInUrl) throw new Error("Expected sign-in URL");
    const oldToken = new URL(staged.value.signInUrl).searchParams.get("flow")!;
    const reopened = await account.prepareServerSignIn("alice", "research", SELF_ORIGIN, "/mcp_servers/research");
    expect(reopened).toMatchObject({ ok: true, value: { status: "needs_sign_in" } });
    if (!reopened.ok || !reopened.value.signInUrl) throw new Error("Expected renewed candidate link");
    expect(readServerRow(sql, "research")).toEqual(before);
    expect(await account.openOAuthFlow("alice", oldToken, SELF_ORIGIN)).toMatchObject({ ok: false });
    expect(await completeMcpSignIn(account, reopened.value.signInUrl)).toMatchObject({ ok: true });
    expect(readServerRow(sql, "research")).toMatchObject({ has_headers: 0, headers_enc: null, status: "ready" });
  });

  it("preserves auxiliary headers during ordinary active OAuth reauthorization", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    await account.upsertServer("alice", { name: "research", url: EXA_URL, headers: { "X-Tenant": "fixture-tenant" }, sync: false }, SELF_ORIGIN);
    const before = readServerRow(sql, "research")!;
    const clientEnc = await encryptJsonEnvelope({ payload: { clientId: "fixture-reauth-client", clientSecret: null },
      purpose: "oauth-client", accountId: "alice", serverName: "research", masterKeyMaterial: MASTER_KEY });
    const grantEnc = await encryptJsonEnvelope({ payload: { accessToken: "fixture-old-token", refreshToken: null, expiresAtMs: null },
      purpose: "oauth-grant", accountId: "alice", serverName: "research", masterKeyMaterial: MASTER_KEY });
    sql.exec("UPDATE servers SET oauth_client_enc = ?, oauth_grant_enc = ?, oauth_discovery_json = ? WHERE name = 'research'", clientEnc, grantEnc,
      JSON.stringify({ resource: EXA_URL, issuer: "https://auth.exa.ai", authorizationEndpoint: "https://auth.exa.ai/oauth/authorize",
        tokenEndpoint: "https://auth.exa.ai/api/oauth/token", registrationEndpoint: null, scopes: ["mcp:tools"] }));
    const seen: Headers[] = [];
    mockMcpAndOAuthFetch({ onTokenRefresh: () => Response.json({ access_token: "fixture-reauth-token", scope: "mcp:tools" }),
      onMcpRequest: (_url, _method, _auth, headers) => { seen.push(headers!); } });
    const prepared = await account.prepareServerSignIn("alice", "research", SELF_ORIGIN);
    if (!prepared.ok || !prepared.value.signInUrl) throw new Error("Expected ordinary reauth sign-in URL");
    expect(readLatestPendingOAuthServerByName(sql, "research", Date.now())?.headers_enc).toBe(before.headers_enc);
    expect(await completeMcpSignIn(account, prepared.value.signInUrl)).toMatchObject({ ok: true });
    expect(readServerRow(sql, "research")).toMatchObject({ headers_enc: before.headers_enc, has_headers: 1, status: "ready" });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(h => h.get("Authorization") === "Bearer fixture-reauth-token" && h.get("X-Tenant") === "fixture-tenant")).toBe(true);
  });

  it("rejects staging if the active key changes while OAuth metadata is being fetched", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    await account.upsertServer("alice", { name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-existing-key" }, sync: false }, SELF_ORIGIN);
    const fetchMock = mockMcpAndOAuthFetch();
    const normalFetch = fetchMock.getMockImplementation()!;
    let newer = readServerRow(sql, "research");
    fetchMock.mockImplementation(async (input, init) => {
      if (input === exaOAuthMetadata.authorizationServerUrl) {
        await account.upsertServer("alice", { name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-newer-key" }, sync: false }, SELF_ORIGIN);
        newer = readServerRow(sql, "research");
      }
      return normalFetch(input, init);
    });
    expect(await account.upsertServer("alice", { name: "research", url: EXA_URL, headers: {}, sync: true }, SELF_ORIGIN))
      .toMatchObject({ ok: false, status: 401, errorCode: "credentials_rotated" });
    expect(readServerRow(sql, "research")).toEqual(newer);
    expect(readLatestPendingOAuthServerByName(sql, "research", Date.now())).toBeNull();
  });

  it("does not overwrite a newly occupied alias when a fresh-profile callback commits", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    const concurrentKey = await encryptHeaders({ headers: { "x-api-key": "fixture-concurrent-key" },
      accountId: "alice", serverName: "research", masterKeyMaterial: MASTER_KEY });
    let concurrentRow: ServerRow | null = null;
    mockMcpAndOAuthFetch({ onTokenRefresh: () => {
      sql.exec(`INSERT INTO servers (name,url,kind,headers_enc,has_headers,updated_at,status,oauth_generation)
        VALUES ('research',?,'mcp',?,1,'concurrent','ready',7)`, EXA_URL, concurrentKey);
      concurrentRow = readServerRow(sql, "research");
      return Response.json({ access_token: "fixture-stale-token", scope: "mcp:tools" });
    } });
    const staged = await account.upsertServer("alice", { name: "research", url: EXA_URL, sync: true }, SELF_ORIGIN);
    if (!staged.ok || !("signInUrl" in staged.value) || !staged.value.signInUrl) throw new Error("Expected sign-in URL");
    expect(await completeMcpSignIn(account, staged.value.signInUrl)).toMatchObject({ ok: false, status: 409 });
    expect(readServerRow(sql, "research")).toEqual(concurrentRow);
  });

  it("retires an uncompleted candidate when the owner installs a newer same-URL key", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    await account.upsertServer("alice", { name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-existing-key" }, sync: false }, SELF_ORIGIN);
    mockMcpAndOAuthFetch();
    const staged = await account.upsertServer("alice", { name: "research", url: EXA_URL, headers: {}, sync: true }, SELF_ORIGIN);
    if (!staged.ok || !("signInUrl" in staged.value) || !staged.value.signInUrl) throw new Error("Expected sign-in URL");
    const oldGeneration = readServerRow(sql, "research")!.oauth_generation;
    expect(await account.upsertServer("alice", {
      name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-newer-key" }, sync: false,
    }, SELF_ORIGIN)).toMatchObject({ ok: true });
    const newer = readServerRow(sql, "research")!;
    expect(newer.oauth_generation).toBeGreaterThan(oldGeneration);
    expect(readLatestPendingOAuthServerByName(sql, "research", Date.now())).toBeNull();
    expect(await account.openOAuthFlow("alice", new URL(staged.value.signInUrl).searchParams.get("flow")!, SELF_ORIGIN))
      .toMatchObject({ ok: false });
    expect(readServerRow(sql, "research")).toEqual(newer);
  });

  it.each(["generation", "target", "headers", "candidate"] as const)("rejects a stale callback when %s changes during token exchange", async changed => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    await account.upsertServer("alice", { name: "research", url: EXA_URL, headers: { "x-api-key": "fixture-existing-key" }, sync: false }, SELF_ORIGIN);
    let concurrentRow = readServerRow(sql, "research");
    const requests: string[] = [];
    mockMcpAndOAuthFetch({ onMcpRequest: (_url, method) => { requests.push(method); }, onTokenRefresh: () => {
      if (changed === "generation") sql.exec("UPDATE servers SET oauth_generation = oauth_generation + 1 WHERE name = 'research'");
      if (changed === "target") sql.exec("UPDATE servers SET url = 'https://changed.example/mcp' WHERE name = 'research'");
      if (changed === "headers") sql.exec("UPDATE servers SET headers_enc = 'concurrent-encrypted-value' WHERE name = 'research'");
      if (changed === "candidate") sql.exec("UPDATE pending_oauth_servers SET oauth_client_enc = 'concurrent-client' WHERE server_name = 'research'");
      concurrentRow = readServerRow(sql, "research");
      return Response.json({ access_token: "fixture-stale-token", scope: "mcp:tools" });
    } });
    const staged = await account.upsertServer("alice", { name: "research", url: EXA_URL, headers: {}, sync: true }, SELF_ORIGIN);
    if (!staged.ok || !("signInUrl" in staged.value) || !staged.value.signInUrl) throw new Error("Expected sign-in URL");
    const completed = await completeMcpSignIn(account, staged.value.signInUrl);
    expect(completed).toMatchObject({ ok: false, status: changed === "candidate" ? 409 : 401 });
    expect(readServerRow(sql, "research")).toEqual(concurrentRow);
    expect(readServerRow(sql, "research")?.oauth_grant_enc).toBeNull();
    expect(requests).toEqual([]);
  });

  it("fails closed with actionable metadata errors, without changing an existing connection", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    sql.exec(`INSERT INTO servers (name,url,kind,has_headers,updated_at,status,oauth_generation)
      VALUES ('research',?,'mcp',0,'prior','ready',2)`, CUSTOM_PUBLIC_URL);
    const before = readServerRow(sql, "research");
    const mcpRequests: string[] = [];
    mockMcpAndOAuthFetch({ exaMetadataBlocked: true, onMcpRequest: url => { mcpRequests.push(url); } });
    const result = await account.upsertServer("alice", { name: "research", url: EXA_URL, sync: true }, SELF_ORIGIN);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("API key") });
    expect(JSON.stringify(result)).not.toContain("<title>");
    expect(JSON.stringify(result)).not.toContain("Sorry, you have been blocked");
    expect(readServerRow(sql, "research")).toEqual(before);
    expect(readLatestPendingOAuthServerByName(sql, "research", Date.now())).toBeNull();
    expect(mcpRequests).toEqual([]);
  });
});

describe("OAuth-required MCP server status, add, and sync invariants", () => {
  it("(a) curated oauth MCP server whose unauthenticated tools/list succeeds returns pending_auth + signInUrl, never ready, and no grant", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

    // Register a Google account OAuth app (matching live production setup)
    const appRes = await account.oauthApps(
      "alice",
      {
        op: "create",
        input: {
          provider: "google",
          name: "Google",
          clientId: "514409806935-test.apps.googleusercontent.com",
          clientSecret: "google-secret-1234",
        },
      },
      SELF_ORIGIN,
    );
    expect(appRes.ok).toBe(true);

    mockMcpAndOAuthFetch();

    // 1. Fresh add with sync=true (same contract as 401 path: pending_auth + signInUrl, not committed as ready)
    const freshAdd = await account.upsertServer(
      "alice",
      { name: "google-maps", url: GOOGLE_MAPS_URL, sync: true },
      SELF_ORIGIN,
    );
    expect(freshAdd.ok).toBe(true);
    if (!freshAdd.ok) return;
    expect(freshAdd.value).toMatchObject({
      status: "pending_auth",
      server: "google-maps",
    });
    expect("signInUrl" in freshAdd.value && freshAdd.value.signInUrl).toMatch(
      /^https:\/\/alice\.mcpfs\.xyz\/auth\/mcp\/start\?flow=/,
    );
    expect(readServerRow(sql, "google-maps")).toBeNull();
    expect(readLatestPendingOAuthServerByName(sql, "google-maps", Date.now())).not.toBeNull();
    expect((await account.listServers()).servers).toHaveLength(0);

    // 2. Add with sync=false persists needs_sign_in with no grant (never ready)
    const noSyncAdd = await account.upsertServer(
      "alice",
      { name: "google-maps", url: GOOGLE_MAPS_URL, sync: false },
      SELF_ORIGIN,
    );
    expect(noSyncAdd.ok).toBe(true);
    if (!noSyncAdd.ok) return;
    expect("server" in noSyncAdd.value && typeof noSyncAdd.value.server === "object").toBe(true);
    if ("server" in noSyncAdd.value && typeof noSyncAdd.value.server === "object") {
      expect(noSyncAdd.value.server.status).toBe("needs_sign_in");
      expect(noSyncAdd.value.server.hasOAuth).toBe(false);
    }
    const rowAfterNoSync = readServerRow(sql, "google-maps");
    expect(rowAfterNoSync?.status).toBe("needs_sign_in");
    expect(rowAfterNoSync?.oauth_grant_enc).toBeNull();

    // 3. Re-add existing row with sync=true returns pending_auth + signInUrl and stores needs_sign_in, no grant
    const reAdd = await account.upsertServer(
      "alice",
      { name: "google-maps", url: GOOGLE_MAPS_URL, sync: true },
      SELF_ORIGIN,
    );
    expect(reAdd.ok).toBe(true);
    if (!reAdd.ok) return;
    expect(reAdd.value).toMatchObject({
      status: "pending_auth",
      server: "google-maps",
    });
    expect("signInUrl" in reAdd.value && reAdd.value.signInUrl).toMatch(
      /^https:\/\/alice\.mcpfs\.xyz\/auth\/mcp\/start\?flow=/,
    );
    const rowAfterReAdd = readServerRow(sql, "google-maps");
    expect(rowAfterReAdd?.status).toBe("needs_sign_in");
    expect(rowAfterReAdd?.oauth_grant_enc).toBeNull();
    expect(rowAfterReAdd?.oauth_discovery_json).toContain("https://accounts.google.com");
  });

  it("(a2) curated oauth MCP server with no resolvable OAuth client returns needs_client and persists needs_client on existing row", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    mockMcpAndOAuthFetch();

    // Fresh add without any Google OAuth app or DCR -> needs_client
    const freshAdd = await account.upsertServer(
      "alice",
      { name: "google-maps", url: GOOGLE_MAPS_URL, sync: true },
      SELF_ORIGIN,
    );
    expect(freshAdd.ok).toBe(true);
    if (!freshAdd.ok) return;
    expect(freshAdd.value).toMatchObject({
      status: "needs_client",
      server: "google-maps",
      signInUrl: null,
    });
    expect(readServerRow(sql, "google-maps")).toBeNull();

    // Existing row without grant + no resolvable client -> persists needs_client
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_generation)
       VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'ready', 0)`,
      GOOGLE_MAPS_URL,
    );
    const reAdd = await account.upsertServer(
      "alice",
      { name: "google-maps", url: GOOGLE_MAPS_URL, sync: true },
      SELF_ORIGIN,
    );
    expect(reAdd.ok).toBe(true);
    if (!reAdd.ok) return;
    expect(reAdd.value).toMatchObject({
      status: "needs_client",
      server: "google-maps",
      signInUrl: null,
    });
    const row = readServerRow(sql, "google-maps");
    expect(row?.status).toBe("needs_client");
    expect(row?.oauth_grant_enc).toBeNull();
  });

  it("(a3) custom MCP server with stored oauth_discovery_json and no grant never flips to ready when tools/list succeeds unauthenticated", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

    const storedDiscovery = JSON.stringify({
      resource: CUSTOM_OAUTH_URL,
      issuer: "https://auth.custom-oauth.example",
      authorizationEndpoint: "https://auth.custom-oauth.example/authorize",
      tokenEndpoint: "https://auth.custom-oauth.example/token",
      registrationEndpoint: "https://auth.custom-oauth.example/register",
      scopes: ["tools:use"],
    });
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_discovery_json, oauth_grant_enc, oauth_generation)
       VALUES ('custom-oauth', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'needs_sign_in', ?, NULL, 1)`,
      CUSTOM_OAUTH_URL,
      storedDiscovery,
    );

    mockMcpAndOAuthFetch({ customOAuthSupportsDcr: true });

    const res = await account.upsertServer(
      "alice",
      { name: "custom-oauth", url: CUSTOM_OAUTH_URL, sync: true },
      SELF_ORIGIN,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toMatchObject({
      status: "pending_auth",
      server: "custom-oauth",
    });
    expect("signInUrl" in res.value && res.value.signInUrl).toMatch(
      /^https:\/\/alice\.mcpfs\.xyz\/auth\/mcp\/start\?flow=/,
    );
    const row = readServerRow(sql, "custom-oauth");
    expect(row?.status).toBe("needs_sign_in");
    expect(row?.oauth_grant_enc).toBeNull();
  });

  it("(b) sync keeps needs_sign_in when probe succeeds without grant and repairs stale ready rows without clearing metadata", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

    const storedDiscovery = JSON.stringify({
      resource: CUSTOM_OAUTH_URL,
      issuer: "https://auth.custom-oauth.example",
      authorizationEndpoint: "https://auth.custom-oauth.example/authorize",
      tokenEndpoint: "https://auth.custom-oauth.example/token",
      registrationEndpoint: null,
      scopes: ["tools:use"],
    });

    // Seed: (1) google-maps in needs_sign_in, (2) stale google-maps-stale in ready with no grant,
    // (3) custom OAuth server with stored discovery in needs_sign_in and preserved oauth_client_enc.
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_client_enc, oauth_grant_enc, oauth_generation)
       VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'needs_sign_in', 'preserved-client-1', NULL, 0)`,
      GOOGLE_MAPS_URL,
    );
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_client_enc, oauth_grant_enc, oauth_generation)
       VALUES ('google-maps-stale', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'ready', 'preserved-client-2', NULL, 0)`,
      GOOGLE_MAPS_URL,
    );
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_generation)
       VALUES ('custom-oauth', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'needs_sign_in', ?, 'preserved-client-3', NULL, 1)`,
      CUSTOM_OAUTH_URL,
      storedDiscovery,
    );

    // Direct reconciliation check: even if an unauthenticated probe returns ok: true, never flip to ready!
    const rowsByName = new Map<string, ServerRow>();
    for (const name of ["google-maps", "custom-oauth"]) {
      const row = readServerRow(sql, name);
      if (row) rowsByName.set(name, row);
    }
    const outcomes: SettledServerDiscovery[] = [
      {
        ok: true,
        server: { name: "google-maps", url: GOOGLE_MAPS_URL },
        discovered: { name: "google-maps", url: GOOGLE_MAPS_URL, tools: GOOGLE_MAPS_TOOLS },
      },
      {
        ok: true,
        server: { name: "custom-oauth", url: CUSTOM_OAUTH_URL },
        discovered: {
          name: "custom-oauth",
          url: CUSTOM_OAUTH_URL,
          tools: [{ name: "ping", inputSchema: { type: "object" } }],
        },
      },
    ];
    const reconciled = reconcileSyncDiscoveryOutcomes({
      sql,
      rowsByName,
      outcomes,
      redactionPatterns: [],
    });
    expect(reconciled.discovered).toHaveLength(0);
    expect(reconciled.failedServers.map((f) => ({ server: f.server, status: f.status }))).toEqual([
      { server: "google-maps", status: "needs_sign_in" },
      { server: "custom-oauth", status: "needs_sign_in" },
    ]);
    expect(readServerRow(sql, "google-maps")?.status).toBe("needs_sign_in");
    expect(readServerRow(sql, "google-maps")?.oauth_client_enc).toBe("preserved-client-1");
    expect(readServerRow(sql, "custom-oauth")?.status).toBe("needs_sign_in");
    expect(readServerRow(sql, "custom-oauth")?.oauth_client_enc).toBe("preserved-client-3");

    // Full Account.syncNow(): keeps needs_sign_in and repairs stale ready row to needs_sign_in without clearing data
    const probedUrls: string[] = [];
    mockMcpAndOAuthFetch({
      onMcpRequest: (url) => probedUrls.push(url),
    });
    const syncRes = await account.syncNow("alice", SELF_ORIGIN);
    expect(syncRes.ok).toBe(true);
    if (!syncRes.ok) return;
    expect(probedUrls).toEqual([]);
    expect(readServerRow(sql, "google-maps")?.status).toBe("needs_sign_in");
    expect(readServerRow(sql, "google-maps-stale")?.status).toBe("needs_sign_in");
    expect(readServerRow(sql, "google-maps-stale")?.oauth_client_enc).toBe("preserved-client-2");
    expect(readServerRow(sql, "custom-oauth")?.status).toBe("needs_sign_in");
    expect(syncRes.value.failedServers).toEqual([
      expect.objectContaining({ server: "google-maps-stale", status: "needs_sign_in" }),
    ]);
  });

  it("(c) curated oauth MCP server WITH stored oauth_grant_enc remains ready across listServers and sync", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

    const grantEnc = await encryptJsonEnvelope({
      payload: {
        accessToken: "ya29.valid-google-maps-token",
        refreshToken: "1//valid-refresh-token",
        expiresAtMs: Date.now() + 3_600_000,
      },
      purpose: "oauth-grant",
      accountId: "alice",
      serverName: "google-maps",
      masterKeyMaterial: MASTER_KEY,
    });

    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_grant_enc, oauth_generation, oauth_expires_at_ms)
       VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'ready', ?, 1, ?)`,
      GOOGLE_MAPS_URL,
      grantEnc,
      Date.now() + 3_600_000,
    );

    const seenAuthHeaders: Array<string | null> = [];
    mockMcpAndOAuthFetch({
      onMcpRequest: (_url, method, auth) => {
        if (method === "tools/list") seenAuthHeaders.push(auth);
      },
    });

    const before = await account.listServers();
    expect(before.servers).toEqual([
      expect.objectContaining({
        name: "google-maps",
        status: "ready",
        hasOAuth: true,
        oauthGeneration: 1,
      }),
    ]);

    const syncRes = await account.syncNow("alice", SELF_ORIGIN);
    expect(syncRes.ok).toBe(true);
    if (!syncRes.ok) return;
    expect(syncRes.value.failedServers).toBeUndefined();
    expect(syncRes.value.summary.servers).toBe(1);
    expect(syncRes.value.summary.tools).toBe(6);
    expect(seenAuthHeaders).toEqual(["Bearer ya29.valid-google-maps-token"]);

    const after = await account.listServers();
    expect(after.servers[0]).toMatchObject({
      name: "google-maps",
      status: "ready",
      hasOAuth: true,
      toolsCount: 6,
    });
  });

  it("(d) listServers reports needs_sign_in for stale ready row with curated oauth or stored discovery and no grant, and RPC blocks unauthenticated calls", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

    const storedDiscovery = JSON.stringify({
      resource: CUSTOM_OAUTH_URL,
      issuer: "https://auth.custom-oauth.example",
      authorizationEndpoint: "https://auth.custom-oauth.example/authorize",
      tokenEndpoint: "https://auth.custom-oauth.example/token",
      registrationEndpoint: null,
      scopes: ["tools:use"],
    });

    // Exact live bug state for google-maps: status='ready', hasOAuth=false, oauthGeneration=0
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_grant_enc, oauth_generation)
       VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'ready', NULL, 0)`,
      GOOGLE_MAPS_URL,
    );
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_discovery_json, oauth_grant_enc, oauth_generation)
       VALUES ('custom-oauth', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'ready', ?, NULL, 0)`,
      CUSTOM_OAUTH_URL,
      storedDiscovery,
    );

    const listed = await account.listServers();
    const byName = new Map(listed.servers.map((s) => [s.name, s]));
    expect(byName.get("google-maps")).toMatchObject({
      name: "google-maps",
      status: "needs_sign_in",
      hasOAuth: false,
      oauthGeneration: 0,
    });
    expect(byName.get("custom-oauth")).toMatchObject({
      name: "custom-oauth",
      status: "needs_sign_in",
      hasOAuth: false,
      oauthGeneration: 0,
    });

    // Non-destructive derivation: SQLite rows were not deleted or stripped
    expect(readServerRow(sql, "google-maps")?.url).toBe(GOOGLE_MAPS_URL);
    expect(readServerRow(sql, "custom-oauth")?.oauth_discovery_json).toBe(storedDiscovery);

    // Calling a tool on the stale row must fail locally with 401 needs_sign_in rather than hitting upstream without Authorization
    const upstreamCalls: string[] = [];
    mockMcpAndOAuthFetch({
      onMcpRequest: (url, method) => upstreamCalls.push(`${method}@${url}`),
    });
    const rpcRes = await account.invokeTool(
      "alice",
      { server: "google-maps", tool: "search_places", arguments: { query: "coffee" } },
      SELF_ORIGIN,
    );
    expect(rpcRes.ok).toBe(false);
    if (!rpcRes.ok) {
      expect(rpcRes.status).toBe(401);
      expect(rpcRes.errorCode).toBe("needs_sign_in");
    }
    expect(upstreamCalls).toEqual([]);
  });

  it("(e) non-OAuth servers (curated instant, custom non-OAuth, and explicit static header servers) remain ready and unaffected", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
    mockMcpAndOAuthFetch();

    // 1. Curated instant server (auth: "instant")
    const instantRes = await account.upsertServer(
      "alice",
      { name: "cf-docs", url: CLOUDFLARE_DOCS_URL, sync: true },
      SELF_ORIGIN,
    );
    expect(instantRes.ok).toBe(true);
    if (!instantRes.ok) return;
    expect("server" in instantRes.value && typeof instantRes.value.server === "object").toBe(true);
    if ("server" in instantRes.value && typeof instantRes.value.server === "object") {
      expect(instantRes.value.server.status).toBe("ready");
      expect(instantRes.value.server.hasOAuth).toBe(false);
    }

    // 2. Custom non-OAuth MCP server
    const customRes = await account.upsertServer(
      "alice",
      { name: "public-mcp", url: CUSTOM_PUBLIC_URL, sync: true },
      SELF_ORIGIN,
    );
    expect(customRes.ok).toBe(true);
    if (!customRes.ok) return;
    if ("server" in customRes.value && typeof customRes.value.server === "object") {
      expect(customRes.value.server.status).toBe("ready");
      expect(customRes.value.server.hasOAuth).toBe(false);
    }

    // 3. Curated OAuth server explicitly configured with static headers (e.g. API key / PAT header)
    const headerRes = await account.upsertServer(
      "alice",
      {
        name: "maps-apikey",
        url: GOOGLE_MAPS_URL,
        headers: { "X-Goog-Api-Key": "AIza-test-key" },
        sync: true,
      },
      SELF_ORIGIN,
    );
    expect(headerRes.ok).toBe(true);
    if (!headerRes.ok) return;
    if ("server" in headerRes.value && typeof headerRes.value.server === "object") {
      expect(headerRes.value.server.status).toBe("ready");
      expect(headerRes.value.server.hasHeaders).toBe(true);
      expect(headerRes.value.server.hasOAuth).toBe(false);
    }

    const listed = await account.listServers();
    expect(listed.servers.map((s) => ({ name: s.name, status: s.status }))).toEqual([
      { name: "cf-docs", status: "ready" },
      { name: "maps-apikey", status: "ready" },
      { name: "public-mcp", status: "ready" },
    ]);
  });

  it("regression(1): expired/refused OAuth grants during sync never publish tools or flip back to ready (MCP + oauth_api, starting from ready and error)", async () => {
    const googleDiscovery = JSON.stringify({
      resource: GOOGLE_MAPS_URL,
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: null,
      scopes: ["https://www.googleapis.com/auth/maps-platform.mapstools"],
    });
    const spotifyConfig = buildValidatedConnectorConfig({
      kind: "oauth_api",
      templateId: "spotify",
    });

    for (const initialStatus of ["ready", "error"] as const) {
      const { account, sql } = createTestAccount();
      await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

      const expiredNoRefresh = async (serverName: string) =>
        encryptJsonEnvelope({
          payload: {
            accessToken: `expired-no-refresh-${serverName}`,
            refreshToken: null,
            expiresAtMs: Date.now() - 60_000,
          },
          purpose: "oauth-grant",
          accountId: "alice",
          serverName,
          masterKeyMaterial: MASTER_KEY,
        });
      const expiredWithRefresh = async (serverName: string) =>
        encryptJsonEnvelope({
          payload: {
            accessToken: `expired-refused-${serverName}`,
            refreshToken: `refresh-revoked-${serverName}`,
            expiresAtMs: Date.now() - 60_000,
          },
          purpose: "oauth-grant",
          accountId: "alice",
          serverName,
          masterKeyMaterial: MASTER_KEY,
        });
      const clientEnc = async (serverName: string) =>
        encryptJsonEnvelope({
          payload: { clientId: `client-${serverName}`, clientSecret: `secret-${serverName}` },
          purpose: "oauth-client",
          accountId: "alice",
          serverName,
          masterKeyMaterial: MASTER_KEY,
        });

      const lastErr = initialStatus === "error" ? "transient 503" : null;
      sql.exec(
        `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, last_error, oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_generation, oauth_expires_at_ms)
         VALUES ('maps-norefresh', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', ?, ?, ?, ?, ?, 1, ?)`,
        GOOGLE_MAPS_URL,
        initialStatus,
        lastErr,
        googleDiscovery,
        await clientEnc("maps-norefresh"),
        await expiredNoRefresh("maps-norefresh"),
        Date.now() - 60_000,
      );
      sql.exec(
        `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, last_error, oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_generation, oauth_expires_at_ms)
         VALUES ('maps-refused', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', ?, ?, ?, ?, ?, 1, ?)`,
        GOOGLE_MAPS_URL,
        initialStatus,
        lastErr,
        googleDiscovery,
        await clientEnc("maps-refused"),
        await expiredWithRefresh("maps-refused"),
        Date.now() - 60_000,
      );
      sql.exec(
        `INSERT INTO servers (name, url, kind, connector_config_json, has_headers, updated_at, status, last_error, oauth_client_enc, oauth_grant_enc, oauth_generation, oauth_expires_at_ms)
         VALUES ('spotify-norefresh', ?, 'oauth_api', ?, 0, '2026-12-24T00:00:00.000Z', ?, ?, ?, ?, 1, ?)`,
        spotifyConfig.apiOrigin,
        serializeConnectorConfig(spotifyConfig),
        initialStatus,
        lastErr,
        await clientEnc("spotify-norefresh"),
        await expiredNoRefresh("spotify-norefresh"),
        Date.now() - 60_000,
      );
      sql.exec(
        `INSERT INTO servers (name, url, kind, connector_config_json, has_headers, updated_at, status, last_error, oauth_client_enc, oauth_grant_enc, oauth_generation, oauth_expires_at_ms)
         VALUES ('spotify-refused', ?, 'oauth_api', ?, 0, '2026-12-24T00:00:00.000Z', ?, ?, ?, ?, 1, ?)`,
        spotifyConfig.apiOrigin,
        serializeConnectorConfig(spotifyConfig),
        initialStatus,
        lastErr,
        await clientEnc("spotify-refused"),
        await expiredWithRefresh("spotify-refused"),
        Date.now() - 60_000,
      );

      const mcpRequests: string[] = [];
      mockMcpAndOAuthFetch({
        onMcpRequest: (url, method) => mcpRequests.push(`${method}@${url}`),
        onTokenRefresh: () =>
          Response.json(
            { error: "invalid_grant", error_description: "Refresh token revoked" },
            { status: 400 },
          ),
      });

      const syncRes = await account.syncNow("alice", SELF_ORIGIN);
      expect(syncRes.ok).toBe(true);
      if (!syncRes.ok) return;

      // None of the expired/refused servers may be probed unauthenticated or publish tools
      expect(mcpRequests).toEqual([]);
      expect(syncRes.value.summary.servers).toBe(0);
      expect(syncRes.value.summary.tools).toBe(0);
      expect(queryToolCatalogRows(sql)).toHaveLength(0);

      const failedNames = (syncRes.value.failedServers ?? [])
        .map((f) => f.server)
        .sort((a, b) => a.localeCompare(b));
      expect(failedNames).toEqual([
        "maps-norefresh",
        "maps-refused",
        "spotify-norefresh",
        "spotify-refused",
      ]);

      for (const name of failedNames) {
        const liveRow = readServerRow(sql, name);
        expect(liveRow?.status).toBe("needs_sign_in");
        expect(liveRow?.oauth_grant_enc).toBeNull();
      }
    }
  });

  it("regression(1b): reconcileSyncDiscoveryOutcomes checks live SQLite row rather than stale pre-renewal snapshot and emits needs_client errorCode", () => {
    const { sql } = createTestAccount();
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, last_error, oauth_grant_enc, oauth_generation)
       VALUES ('maps-live', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'needs_sign_in', 'Refresh token revoked', NULL, 1)`,
      GOOGLE_MAPS_URL,
    );
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, last_error, oauth_grant_enc, oauth_generation)
       VALUES ('maps-needs-client', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'needs_client', 'Client ID required', NULL, 0)`,
      GOOGLE_MAPS_URL,
    );

    const liveMaps = readServerRow(sql, "maps-live");
    const liveClient = readServerRow(sql, "maps-needs-client");
    if (!liveMaps || !liveClient) throw new Error("expected seeded rows");

    // Stale pre-renewal snapshot still shows status='error' and non-null oauth_grant_enc!
    const staleSnapshot: ServerRow = {
      ...liveMaps,
      status: "error",
      last_error: "temporary 503",
      oauth_grant_enc: "stale-pre-renewal-grant-ciphertext",
    };
    const rowsByName = new Map<string, ServerRow>([
      ["maps-live", staleSnapshot],
      ["maps-needs-client", liveClient],
    ]);
    const outcomes: SettledServerDiscovery[] = [
      {
        ok: true,
        server: { name: "maps-live", url: GOOGLE_MAPS_URL },
        discovered: { name: "maps-live", url: GOOGLE_MAPS_URL, tools: GOOGLE_MAPS_TOOLS },
      },
      {
        ok: true,
        server: { name: "maps-needs-client", url: GOOGLE_MAPS_URL },
        discovered: { name: "maps-needs-client", url: GOOGLE_MAPS_URL, tools: GOOGLE_MAPS_TOOLS },
      },
    ];

    const res = reconcileSyncDiscoveryOutcomes({
      sql,
      rowsByName,
      outcomes,
      redactionPatterns: [],
    });

    expect(res.discovered).toHaveLength(0);
    expect(res.failedServers).toEqual([
      expect.objectContaining({
        server: "maps-live",
        status: "needs_sign_in",
        errorCode: "needs_sign_in",
      }),
      expect.objectContaining({
        server: "maps-needs-client",
        status: "needs_client",
        errorCode: "needs_client",
      }),
    ]);
    expect(readServerRow(sql, "maps-live")?.status).toBe("needs_sign_in");
    expect(readServerRow(sql, "maps-needs-client")?.status).toBe("needs_client");
  });

  it("regression(2): switching needs_client/needs_sign_in row with oauth_discovery_json to static headers succeeds (sync true & false) and legacy ready+has_headers row works", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

    const googleDiscovery = JSON.stringify({
      resource: GOOGLE_MAPS_URL,
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: null,
      scopes: ["https://www.googleapis.com/auth/maps-platform.mapstools"],
    });

    // Seed two OAuth-discovered rows (needs_client and needs_sign_in) with oauth_discovery_json + oauth_client_enc
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_generation)
       VALUES ('maps-switch-sync', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'needs_client', ?, 'stale-client-1', NULL, 1)`,
      GOOGLE_MAPS_URL,
      googleDiscovery,
    );
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_generation)
       VALUES ('maps-switch-nosync', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'needs_sign_in', ?, 'stale-client-2', NULL, 1)`,
      GOOGLE_MAPS_URL,
      googleDiscovery,
    );

    // Seed legacy static-header row: status='ready', has_headers=1, oauth_discovery_json!=NULL, no grant
    const legacyHeadersEnc = await encryptHeaders({
      headers: { "X-Goog-Api-Key": "AIza-legacy-static-key" },
      accountId: "alice",
      serverName: "maps-legacy-header",
      masterKeyMaterial: MASTER_KEY,
    });
    sql.exec(
      `INSERT INTO servers (name, url, kind, headers_enc, has_headers, updated_at, status, oauth_discovery_json, oauth_grant_enc, oauth_generation)
       VALUES ('maps-legacy-header', ?, 'mcp', ?, 1, '2026-12-24T00:00:00.000Z', 'ready', ?, NULL, 0)`,
      GOOGLE_MAPS_URL,
      legacyHeadersEnc,
      googleDiscovery,
    );

    const seenApiKeys: Array<string | null> = [];
    mockMcpAndOAuthFetch({
      onMcpRequest: (_url, method, _auth, headers) => {
        if (method === "tools/call") {
          seenApiKeys.push(headers?.get("X-Goog-Api-Key") ?? null);
        }
      },
    });

    // 1. Legacy ready+has_headers+oauth_discovery_json row stays ready in listServers and works in RPC
    const beforeList = await account.listServers();
    expect(beforeList.servers.find((s) => s.name === "maps-legacy-header")).toMatchObject({
      status: "ready",
      hasHeaders: true,
      hasOAuth: false,
    });
    const legacyRpc = await account.invokeTool(
      "alice",
      { server: "maps-legacy-header", tool: "search_places", arguments: {} },
      SELF_ORIGIN,
    );
    expect(legacyRpc.ok).toBe(true);

    // 2. Switch needs_client row to static headers with sync=true -> commits ready, clears stale OAuth metadata
    const syncSwitchRes = await account.upsertServer(
      "alice",
      {
        name: "maps-switch-sync",
        url: GOOGLE_MAPS_URL,
        headers: { "X-Goog-Api-Key": "AIza-switched-sync" },
        sync: true,
      },
      SELF_ORIGIN,
    );
    expect(syncSwitchRes.ok).toBe(true);
    if (!syncSwitchRes.ok) return;
    expect("server" in syncSwitchRes.value && typeof syncSwitchRes.value.server === "object").toBe(true);
    if ("server" in syncSwitchRes.value && typeof syncSwitchRes.value.server === "object") {
      expect(syncSwitchRes.value.server.status).toBe("ready");
      expect(syncSwitchRes.value.server.hasHeaders).toBe(true);
    }
    const switchedSyncRow = readServerRow(sql, "maps-switch-sync");
    expect(switchedSyncRow?.status).toBe("ready");
    expect(switchedSyncRow?.has_headers).toBe(1);
    expect(switchedSyncRow?.oauth_discovery_json).toBeNull();
    expect(switchedSyncRow?.oauth_client_enc).toBeNull();

    // 3. Switch needs_sign_in row to static headers with sync=false -> commits ready, clears stale OAuth metadata, subsequent sync + RPC succeed
    const noSyncSwitchRes = await account.upsertServer(
      "alice",
      {
        name: "maps-switch-nosync",
        url: GOOGLE_MAPS_URL,
        headers: { "X-Goog-Api-Key": "AIza-switched-nosync" },
        sync: false,
      },
      SELF_ORIGIN,
    );
    expect(noSyncSwitchRes.ok).toBe(true);
    if (!noSyncSwitchRes.ok) return;
    if ("server" in noSyncSwitchRes.value && typeof noSyncSwitchRes.value.server === "object") {
      expect(noSyncSwitchRes.value.server.status).toBe("ready");
      expect(noSyncSwitchRes.value.server.hasHeaders).toBe(true);
    }
    const switchedNoSyncRow = readServerRow(sql, "maps-switch-nosync");
    expect(switchedNoSyncRow?.status).toBe("ready");
    expect(switchedNoSyncRow?.oauth_discovery_json).toBeNull();
    expect(switchedNoSyncRow?.oauth_client_enc).toBeNull();

    const syncAfter = await account.syncNow("alice", SELF_ORIGIN);
    expect(syncAfter.ok).toBe(true);
    if (syncAfter.ok) {
      expect(syncAfter.value.failedServers).toBeUndefined();
      expect(syncAfter.value.summary.servers).toBe(3);
    }

    const rpcAfterNoSync = await account.invokeTool(
      "alice",
      { server: "maps-switch-nosync", tool: "search_places", arguments: {} },
      SELF_ORIGIN,
    );
    expect(rpcAfterNoSync.ok).toBe(true);
    expect(seenApiKeys).toEqual(["AIza-legacy-static-key", "AIza-switched-nosync"]);
  });

  it("regression(2b): OAuth server carrying auxiliary non-auth headers still transitions to needs_sign_in and blocks sync/RPC when its grant expires", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

    const googleDiscovery = JSON.stringify({
      resource: GOOGLE_MAPS_URL,
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: null,
      scopes: ["https://www.googleapis.com/auth/maps-platform.mapstools"],
    });
    const auxHeadersEnc = await encryptHeaders({
      headers: { "X-Tenant-Id": "acme" },
      accountId: "alice",
      serverName: "maps-aux",
      masterKeyMaterial: MASTER_KEY,
    });
    const expiredGrantEnc = await encryptJsonEnvelope({
      payload: {
        accessToken: "expired-aux-token",
        refreshToken: null,
        expiresAtMs: Date.now() - 60_000,
      },
      purpose: "oauth-grant",
      accountId: "alice",
      serverName: "maps-aux",
      masterKeyMaterial: MASTER_KEY,
    });

    sql.exec(
      `INSERT INTO servers (name, url, kind, headers_enc, has_headers, updated_at, status, oauth_discovery_json, oauth_grant_enc, oauth_generation, oauth_expires_at_ms)
       VALUES ('maps-aux', ?, 'mcp', ?, 1, '2026-12-24T00:00:00.000Z', 'ready', ?, ?, 1, ?)`,
      GOOGLE_MAPS_URL,
      auxHeadersEnc,
      googleDiscovery,
      expiredGrantEnc,
      Date.now() - 60_000,
    );

    const upstreamCalls: string[] = [];
    mockMcpAndOAuthFetch({
      onMcpRequest: (url, method) => upstreamCalls.push(`${method}@${url}`),
    });

    const syncRes = await account.syncNow("alice", SELF_ORIGIN);
    expect(syncRes.ok).toBe(true);
    if (syncRes.ok) {
      expect(syncRes.value.summary.servers).toBe(0);
      expect(syncRes.value.failedServers).toEqual([
        expect.objectContaining({ server: "maps-aux", status: "needs_sign_in" }),
      ]);
    }
    expect(readServerRow(sql, "maps-aux")?.status).toBe("needs_sign_in");
    expect(readServerRow(sql, "maps-aux")?.oauth_grant_enc).toBeNull();
    expect(upstreamCalls).toEqual([]);

    const rpcRes = await account.invokeTool(
      "alice",
      { server: "maps-aux", tool: "search_places", arguments: {} },
      SELF_ORIGIN,
    );
    expect(rpcRes.ok).toBe(false);
    if (!rpcRes.ok) {
      expect(rpcRes.status).toBe(401);
      expect(rpcRes.errorCode).toBe("needs_sign_in");
    }
    expect(upstreamCalls).toEqual([]);
  });

  it("regression(3): post-renewal missing-grant fast-fails with 401 needs_sign_in on tool call, resource, upload, and skips catalog backfill without hitting upstream", async () => {
    const googleDiscovery = JSON.stringify({
      resource: GOOGLE_MAPS_URL,
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: null,
      scopes: ["https://www.googleapis.com/auth/maps-platform.mapstools"],
    });

    const seedExpiredMaps = async (sql: SqlStorage) => {
      const grantEnc = await encryptJsonEnvelope({
        payload: {
          accessToken: "expired-google-token",
          refreshToken: null,
          expiresAtMs: Date.now() - 60_000,
        },
        purpose: "oauth-grant",
        accountId: "alice",
        serverName: "google-maps",
        masterKeyMaterial: MASTER_KEY,
      });
      const clientEnc = await encryptJsonEnvelope({
        payload: { clientId: "google-client-1", clientSecret: "google-secret-1" },
        purpose: "oauth-client",
        accountId: "alice",
        serverName: "google-maps",
        masterKeyMaterial: MASTER_KEY,
      });
      sql.exec(
        `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_generation, oauth_expires_at_ms)
         VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'ready', ?, ?, ?, 1, ?)`,
        GOOGLE_MAPS_URL,
        googleDiscovery,
        clientEnc,
        grantEnc,
        Date.now() - 60_000,
      );
    };

    // 3a. Tool call fast-fails with 401 needs_sign_in (never sends unauthenticated tools/call -> 403)
    {
      const { account, sql } = createTestAccount();
      await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
      await seedExpiredMaps(sql);
      const upstreamCalls: string[] = [];
      mockMcpAndOAuthFetch({
        onMcpRequest: (url, method) => upstreamCalls.push(`${method}@${url}`),
      });

      const rpcRes = await account.invokeTool(
        "alice",
        { server: "google-maps", tool: "search_places", arguments: { query: "coffee" } },
        SELF_ORIGIN,
      );
      expect(rpcRes.ok).toBe(false);
      if (!rpcRes.ok) {
        expect(rpcRes.status).toBe(401);
        expect(rpcRes.errorCode).toBe("needs_sign_in");
      }
      expect(upstreamCalls).toEqual([]);
      expect(readServerRow(sql, "google-maps")?.status).toBe("needs_sign_in");
    }

    // 3b. Resource op fast-fails with 401 needs_sign_in without hitting upstream
    {
      const { account, sql } = createTestAccount();
      await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
      await seedExpiredMaps(sql);
      const upstreamCalls: string[] = [];
      mockMcpAndOAuthFetch({
        onMcpRequest: (url, method) => upstreamCalls.push(`${method}@${url}`),
      });

      const resourceRes = await account.invokeResource(
        "alice",
        { server: "google-maps", op: "list" },
        SELF_ORIGIN,
      );
      expect(resourceRes.ok).toBe(false);
      if (!resourceRes.ok) {
        expect(resourceRes.status).toBe(401);
        expect(resourceRes.errorCode).toBe("needs_sign_in");
      }
      expect(upstreamCalls).toEqual([]);
    }

    // 3c. Upload op fast-fails with 401 needs_sign_in without hitting upstream
    {
      const { account, sql } = createTestAccount();
      await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
      await seedExpiredMaps(sql);
      const upstreamCalls: string[] = [];
      mockMcpAndOAuthFetch({
        onMcpRequest: (url, method) => upstreamCalls.push(`${method}@${url}`),
      });

      const uploadRes = await account.invokeUpload(
        "alice",
        {
          server: "google-maps",
          uploadUrl: "https://mapstools.googleapis.com/upload/test",
          method: "POST",
          headers: {},
          body: new Uint8Array([1, 2, 3]).buffer,
        },
        SELF_ORIGIN,
      );
      expect(uploadRes.ok).toBe(false);
      if (!uploadRes.ok) {
        expect(uploadRes.status).toBe(401);
        expect(uploadRes.errorCode).toBe("needs_sign_in");
      }
      expect(upstreamCalls).toEqual([]);
    }

    // 3d. Catalog backfill skips probing and writes no tools when renewal clears expired grant
    {
      const { account, storage, sql } = createTestAccount();
      await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
      await seedExpiredMaps(sql);
      const upstreamCalls: string[] = [];
      mockMcpAndOAuthFetch({
        onMcpRequest: (url, method) => upstreamCalls.push(`${method}@${url}`),
      });

      const row = readServerRow(sql, "google-maps");
      if (!row) throw new Error("expected google-maps row");
      await backfillMissingToolCatalog({
        storage,
        env: { MCPFS_MASTER_KEY: MASTER_KEY },
        userId: "alice",
        rows: [row],
        selfOrigin: SELF_ORIGIN,
        renewGrant: async (r) => {
          sql.exec(
            `UPDATE servers SET oauth_grant_enc = NULL, oauth_expires_at_ms = NULL, status = 'needs_sign_in', last_error = 'Expired'
             WHERE name = ? AND oauth_generation = ?`,
            r.name,
            r.oauth_generation,
          );
          return null;
        },
      });
      expect(upstreamCalls).toEqual([]);
      expect(queryToolCatalogRows(sql, ["google-maps"])).toHaveLength(0);

      // Also verify account.queryToolCatalog triggers the same guard when backfilling
      sql.exec("DELETE FROM servers WHERE name = 'google-maps'");
      await seedExpiredMaps(sql);
      const searchRes = await account.queryToolCatalog(
        "alice",
        { mode: "search", query: "places", limit: 10 },
        SELF_ORIGIN,
      );
      expect(searchRes.ok).toBe(true);
      expect(upstreamCalls).toEqual([]);
      expect(queryToolCatalogRows(sql, ["google-maps"])).toHaveLength(0);
      expect(readServerRow(sql, "google-maps")?.status).toBe("needs_sign_in");
    }
  });

  it("regression(4): privacy export uses resolveEffectiveServerStatus without leaking encrypted grants", async () => {
    const { sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_grant_enc, oauth_generation)
       VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'ready', NULL, 0)`,
      GOOGLE_MAPS_URL,
    );
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_grant_enc, oauth_generation)
       VALUES ('maps-authed', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'ready', 'SUPER_SECRET_GRANT_CIPHERTEXT', 1)`,
      GOOGLE_MAPS_URL,
    );
    sql.exec(
      `INSERT INTO servers (name, url, kind, headers_enc, has_headers, updated_at, status, oauth_discovery_json, oauth_grant_enc, oauth_generation)
       VALUES ('maps-legacy-header', ?, 'mcp', 'SUPER_SECRET_HEADER_CIPHERTEXT', 1, '2026-12-24T00:00:00.000Z', 'ready', '{}', NULL, 0)`,
      GOOGLE_MAPS_URL,
    );

    const exported = exportAccountDataFromSql(sql, "alice", "2026-12-24T00:00:00.000Z");
    expect(exported.servers.map((s) => ({ name: s.name, status: s.status }))).toEqual([
      { name: "google-maps", status: "needs_sign_in" },
      { name: "maps-authed", status: "ready" },
      { name: "maps-legacy-header", status: "ready" },
    ]);
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain("SUPER_SECRET_GRANT_CIPHERTEXT");
    expect(serialized).not.toContain("SUPER_SECRET_HEADER_CIPHERTEXT");
  });

  it("audit(A): invalid stored grant payload downgrades to needs_sign_in and concurrent generation rotation fails with 401 credentials_rotated (never sends unauthenticated upstream requests)", async () => {
    const googleDiscovery = JSON.stringify({
      resource: GOOGLE_MAPS_URL,
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: null,
      scopes: ["https://www.googleapis.com/auth/maps-platform.mapstools"],
    });

    // A1: Encrypted grant envelope whose decrypted JSON fails parseDecryptedOAuthGrant (empty accessToken)
    {
      const { account, sql } = createTestAccount();
      await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
      const invalidGrantEnc = await encryptJsonEnvelope({
        payload: { accessToken: "", refreshToken: null, expiresAtMs: null },
        purpose: "oauth-grant",
        accountId: "alice",
        serverName: "google-maps",
        masterKeyMaterial: MASTER_KEY,
      });
      sql.exec(
        `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_discovery_json, oauth_grant_enc, oauth_generation)
         VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'ready', ?, ?, 1)`,
        GOOGLE_MAPS_URL,
        googleDiscovery,
        invalidGrantEnc,
      );

      const upstreamCalls: string[] = [];
      mockMcpAndOAuthFetch({
        onMcpRequest: (url, method) => upstreamCalls.push(`${method}@${url}`),
      });

      const rpcRes = await account.invokeTool(
        "alice",
        { server: "google-maps", tool: "search_places", arguments: {} },
        SELF_ORIGIN,
      );
      expect(rpcRes.ok).toBe(false);
      if (!rpcRes.ok) {
        expect(rpcRes.status).toBe(401);
        expect(rpcRes.errorCode).toBe("needs_sign_in");
      }
      expect(upstreamCalls).toEqual([]);
      expect(readServerRow(sql, "google-maps")?.status).toBe("needs_sign_in");
      expect(readServerRow(sql, "google-maps")?.oauth_grant_enc).toBeNull();
    }

    // A2: Concurrent generation rotation during refresh -> executeSingleOAuthRefresh returns null (landed=0)
    // while live row is ready at gen 2. Must return 401 credentials_rotated and NEVER call upstream unauthenticated!
    {
      const { account, sql } = createTestAccount();
      await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);
      const expiredGrantEnc = await encryptJsonEnvelope({
        payload: {
          accessToken: "expired-gen1-token",
          refreshToken: "refresh-gen1",
          expiresAtMs: Date.now() - 60_000,
        },
        purpose: "oauth-grant",
        accountId: "alice",
        serverName: "google-maps",
        masterKeyMaterial: MASTER_KEY,
      });
      const clientEnc = await encryptJsonEnvelope({
        payload: { clientId: "google-client-1", clientSecret: "google-secret-1" },
        purpose: "oauth-client",
        accountId: "alice",
        serverName: "google-maps",
        masterKeyMaterial: MASTER_KEY,
      });
      sql.exec(
        `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_discovery_json, oauth_client_enc, oauth_grant_enc, oauth_generation, oauth_expires_at_ms)
         VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'ready', ?, ?, ?, 1, ?)`,
        GOOGLE_MAPS_URL,
        googleDiscovery,
        clientEnc,
        expiredGrantEnc,
        Date.now() - 60_000,
      );

      const upstreamCalls: string[] = [];
      mockMcpAndOAuthFetch({
        onMcpRequest: (url, method) => upstreamCalls.push(`${method}@${url}`),
        onTokenRefresh: () => {
          // Simulate concurrent re-sign-in rotating oauth_generation from 1 -> 2 before UPDATE lands
          sql.exec(
            `UPDATE servers SET oauth_generation = 2, status = 'ready' WHERE name = 'google-maps'`,
          );
          return Response.json({
            access_token: "refreshed-gen1-token",
            token_type: "Bearer",
            expires_in: 3600,
          });
        },
      });

      const rpcRes = await account.invokeTool(
        "alice",
        { server: "google-maps", tool: "search_places", arguments: {} },
        SELF_ORIGIN,
      );
      expect(rpcRes.ok).toBe(false);
      if (!rpcRes.ok) {
        expect(rpcRes.status).toBe(401);
        expect(rpcRes.errorCode).toBe("credentials_rotated");
      }
      expect(upstreamCalls).toEqual([]);
    }
  });

  it("audit(C): explicitly switching static headers to OAuth stages a header-free candidate without clearing the active key", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

    const appRes = await account.oauthApps(
      "alice",
      {
        op: "create",
        input: {
          provider: "google",
          name: "Google",
          clientId: "514409806935-test.apps.googleusercontent.com",
          clientSecret: "google-secret-1234",
        },
      },
      SELF_ORIGIN,
    );
    expect(appRes.ok).toBe(true);

    mockMcpAndOAuthFetch();

    // Start in static-header mode
    const initial = await account.upsertServer(
      "alice",
      {
        name: "google-maps",
        url: GOOGLE_MAPS_URL,
        headers: { "X-Goog-Api-Key": "AIza-old-static-key" },
        sync: true,
      },
      SELF_ORIGIN,
    );
    expect(initial.ok).toBe(true);
    expect(readServerRow(sql, "google-maps")?.has_headers).toBe(1);

    const initialRow = readServerRow(sql, "google-maps");
    // An explicit empty map starts OAuth. Omission retains existing credentials.
    const switched = await account.upsertServer(
      "alice",
      { name: "google-maps", url: GOOGLE_MAPS_URL, headers: {}, sync: true },
      SELF_ORIGIN,
    );
    expect(switched.ok).toBe(true);
    if (!switched.ok) return;
    expect(switched.value).toMatchObject({
      status: "pending_auth",
      server: "google-maps",
    });
    expect("signInUrl" in switched.value && switched.value.signInUrl).toMatch(
      /^https:\/\/alice\.mcpfs\.xyz\/auth\/mcp\/start\?flow=/,
    );

    const row = readServerRow(sql, "google-maps");
    expect(row).toEqual(initialRow);
    expect(row?.status).toBe("ready");
    expect(row?.has_headers).toBe(1);
    expect(row?.oauth_grant_enc).toBeNull();
    const pending = readLatestPendingOAuthServerByName(sql, "google-maps", Date.now());
    expect(pending?.has_headers).toBe(0);
    expect(pending?.headers_enc).toBeNull();
  });

  it("audit(D): stale cached tool_catalog entries are hidden from listServers toolsCount and queryToolCatalog for needs_sign_in servers while preserved for ready and transient error servers", async () => {
    const { account, sql } = createTestAccount();
    await ensureAccountMetaRow(sql, "alice", SELF_ORIGIN);

    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, oauth_grant_enc, oauth_generation)
       VALUES ('google-maps', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'ready', NULL, 0)`,
      GOOGLE_MAPS_URL,
    );
    sql.exec(
      `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, last_error, oauth_grant_enc, oauth_generation)
       VALUES ('public-blip', ?, 'mcp', 0, '2026-12-24T00:00:00.000Z', 'error', 'temporary 503', NULL, 0)`,
      CUSTOM_PUBLIC_URL,
    );
    sql.exec(
      `INSERT INTO tool_catalog (server_name, tool_name, description, input_schema_json, output_schema_json, updated_at)
       VALUES ('google-maps', 'search_places', 'Search places', '{"type":"object"}', NULL, '2026-12-24T00:00:00.000Z')`,
    );
    sql.exec(
      `INSERT INTO tool_catalog (server_name, tool_name, description, input_schema_json, output_schema_json, updated_at)
       VALUES ('public-blip', 'ping', 'Ping tool', '{"type":"object"}', NULL, '2026-12-24T00:00:00.000Z')`,
    );

    const listed = await account.listServers();
    const byName = new Map(listed.servers.map((s) => [s.name, s]));
    expect(byName.get("google-maps")).toMatchObject({
      status: "needs_sign_in",
      toolsCount: 0,
    });
    expect(byName.get("public-blip")).toMatchObject({
      status: "error",
      toolsCount: 1,
    });

    // search_tools must not expose stale google-maps tools, while keeping transient-error public-blip tools
    const searchAll = await account.queryToolCatalog(
      "alice",
      { mode: "search", query: "", limit: 20 },
      SELF_ORIGIN,
    );
    expect(searchAll.ok).toBe(true);
    if (searchAll.ok && "tools" in searchAll.value) {
      expect(searchAll.value.tools.map((t) => `${t.server}:${t.tool}`)).toEqual(["public-blip:ping"]);
    }

    // GET /api/servers/google-maps/tools equivalent (scoped search) returns 0 tools
    const searchMaps = await account.queryToolCatalog(
      "alice",
      { mode: "search", query: "", limit: 20 },
      SELF_ORIGIN,
      ["google-maps"],
    );
    expect(searchMaps.ok).toBe(true);
    if (searchMaps.ok && "tools" in searchMaps.value) {
      expect(searchMaps.value.tools).toEqual([]);
      expect(searchMaps.value.totalMatches).toBe(0);
    }

    // describe_tool must not expose stale google-maps tool schema
    const describeMaps = await account.queryToolCatalog(
      "alice",
      { mode: "describe", server: "google-maps", tool: "search_places" },
      SELF_ORIGIN,
    );
    expect(describeMaps.ok).toBe(false);
    if (!describeMaps.ok) {
      expect(describeMaps.status).toBe(404);
    }

    // Non-destructive: SQLite tool_catalog row was not deleted by read paths
    expect(queryToolCatalogRows(sql, ["google-maps"])).toHaveLength(1);
  });
});
