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

import { Account } from "../../src/account-do";
import {
  reconcileSyncDiscoveryOutcomes,
  type SettledServerDiscovery,
} from "../../src/account/discover";
import {
  ensureAccountMetaRow,
  ensureAccountSchema,
  readLatestPendingOAuthServerByName,
  readServerRow,
  type ServerRow,
  type SqlExecLike,
} from "../../src/account/store";
import { encryptJsonEnvelope } from "../../src/secrets";
import { AsyncMutex, DeviceConcurrencyLimiter } from "../../src/sync-lock";
import { isRecord } from "../../src/types";

const MASTER_KEY = "test-master-key-for-oauth-required-mcp-status-0123456789";
const SELF_ORIGIN = "https://alice.mcpfs.xyz";
const GOOGLE_MAPS_URL = "https://mapstools.googleapis.com/mcp";
const CLOUDFLARE_DOCS_URL = "https://docs.mcp.cloudflare.com/mcp";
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
  readonly onMcpRequest?: (url: string, method: string, authHeader: string | null) => void;
  readonly customOAuthSupportsDcr?: boolean;
}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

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
      url === GOOGLE_MAPS_URL ||
      url === CLOUDFLARE_DOCS_URL ||
      url === CUSTOM_PUBLIC_URL ||
      url === CUSTOM_OAUTH_URL
    ) {
      const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
      const body = isRecord(parsed) ? parsed : {};
      const method = typeof body.method === "string" ? body.method : "";
      const authHeader = new Headers(init?.headers).get("Authorization");
      options?.onMcpRequest?.(url, method, authHeader);

      if (method === "initialize") {
        return jsonRpcOk(body.id, {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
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
      if (method === "tools/call") {
        if (url === GOOGLE_MAPS_URL && !authHeader) {
          return new Response("Permission denied on the service", { status: 403 });
        }
        return jsonRpcOk(body.id, { content: [{ type: "text", text: "ok" }] });
      }
    }

    return new Response(`Unexpected URL in test: ${url}`, { status: 404 });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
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
});
