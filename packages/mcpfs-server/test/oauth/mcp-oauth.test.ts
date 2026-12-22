import { describe, expect, it, vi } from "vitest";
import { executeSingleOAuthRefresh } from "../../src/account/oauth-flow";
import type { FetchLike } from "../../src/mcp-client";
import {
  buildOAuthAuthorizationUrl,
  buildOAuthClientMetadataDocument,
  buildOAuthClientMetadataUrl,
  computePkceChallenge,
  discoverOAuthMetadata,
  exchangeOAuthCode,
  generateFlowCookieNonce,
  generateOAuthFlowToken,
  generatePkceVerifier,
  OAuthGrantRefusedError,
  parseOAuthFlowToken,
  parseStoredDiscovery,
  readCookieValue,
  refreshOAuthToken,
  registerOAuthClient,
  renderOAuthResultHtml,
  resolveOAuthClientForDiscovery,
  sealFlowState,
  unsealFlowState,
  verifyFlowCookieMatchesState,
} from "../../src/mcp-oauth";
import { sha256Hex } from "../../src/secrets";
import {
  computeNextOAuthRefreshAlarmTime,
  DeviceConcurrencyLimiter,
  OAUTH_REFRESH_LEAD_MS,
} from "../../src/sync-lock";
import { HttpError } from "../../src/types";

describe("MCP OAuth 2.1 discovery, DCR, sealed flow state, and refresh", () => {
  it("discovers RFC 9728 protected resource & RFC 8414 authorization server metadata", async () => {
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      if (url === "https://mcp.example/.well-known/oauth-protected-resource/v1") {
        return Response.json({
          resource: "https://mcp.example/v1",
          authorization_servers: ["https://auth.example"],
          scopes_supported: ["tools:read", "tools:call"],
        });
      }
      if (url === "https://auth.example/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://auth.example",
          authorization_endpoint: "https://auth.example/authorize",
          token_endpoint: "https://auth.example/token",
          registration_endpoint: "https://auth.example/register",
          code_challenge_methods_supported: ["S256"],
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const discovery = await discoverOAuthMetadata("https://mcp.example/v1", null, fetchMock);
    expect(discovery).toEqual({
      resource: "https://mcp.example/v1",
      issuer: "https://auth.example",
      authorizationEndpoint: "https://auth.example/authorize",
      tokenEndpoint: "https://auth.example/token",
      registrationEndpoint: "https://auth.example/register",
      clientIdMetadataDocumentSupported: false,
      scopes: ["tools:read", "tools:call"],
    });

    const dcrFetch: FetchLike = async () =>
      Response.json({ client_id: "dcr-123", client_secret: "sec-456" }, { status: 201 });
    const client = await registerOAuthClient(discovery, "https://alice.mcpfs.xyz/auth/mcp/callback", dcrFetch);
    expect(client).toEqual({ clientId: "dcr-123", clientSecret: "sec-456" });

    // Clean null fallback when DCR fails or is unsupported
    const noDcr = await registerOAuthClient(
      { ...discovery, registrationEndpoint: null },
      "https://alice.mcpfs.xyz/auth/mcp/callback",
      dcrFetch,
    );
    expect(noDcr).toBeNull();
    const failDcr = await registerOAuthClient(
      discovery,
      "https://alice.mcpfs.xyz/auth/mcp/callback",
      async () => new Response("Forbidden", { status: 403 }),
    );
    expect(failDcr).toBeNull();
  });

  it("seals and verifies OAuth state with browser flow cookie nonce hash and PKCE S256", async () => {
    const masterKey = "unit-test-master-key-0123456789abcdef";
    const flowToken = generateOAuthFlowToken("alice");
    expect(parseOAuthFlowToken(flowToken)).toEqual({ accountId: "alice", fullToken: flowToken });
    expect(parseOAuthFlowToken("mcpfs_flow_bad")).toBeNull();

    const verifier = generatePkceVerifier();
    const challenge = await computePkceChallenge(verifier);
    expect(verifier.length).toBeGreaterThanOrEqual(40);
    expect(challenge.length).toBeGreaterThanOrEqual(40);
    expect(challenge).not.toBe(verifier);

    const cookieNonce = generateFlowCookieNonce();
    const nonceHash = await sha256Hex(cookieNonce);
    const now = 1_700_000_000_000;
    const sealed = await sealFlowState(
      {
        v: 1,
        accountId: "alice",
        serverName: "github",
        flowHash: await sha256Hex(flowToken),
        nonceHash,
        exp: now + 60_000,
      },
      masterKey,
    );

    const opened = await unsealFlowState(sealed, masterKey, now + 1_000);
    expect(opened?.accountId).toBe("alice");
    expect(opened?.serverName).toBe("github");
    expect(await verifyFlowCookieMatchesState(cookieNonce, opened?.nonceHash ?? "")).toBe(true);
    expect(await verifyFlowCookieMatchesState("wrong-cookie", opened?.nonceHash ?? "")).toBe(false);
    expect(await verifyFlowCookieMatchesState(null, opened?.nonceHash ?? "")).toBe(false);

    // Expired or tampered state returns null
    expect(await unsealFlowState(sealed, masterKey, now + 60_001)).toBeNull();
    expect(await unsealFlowState(`${sealed}x`, masterKey, now + 1_000)).toBeNull();

    expect(readCookieValue("a=1; mcpfs_oauth_flow=abc123; b=2", "mcpfs_oauth_flow")).toBe("abc123");
    expect(readCookieValue("a=1", "mcpfs_oauth_flow")).toBeNull();

    const authUrl = buildOAuthAuthorizationUrl({
      discovery: {
        resource: "https://mcp.example",
        issuer: "https://auth.example",
        authorizationEndpoint: "https://auth.example/authorize",
        tokenEndpoint: "https://auth.example/token",
        registrationEndpoint: null,
        scopes: ["read"],
      },
      client: { clientId: "cid", clientSecret: null },
      callbackUrl: "https://alice.mcpfs.xyz/auth/mcp/callback",
      codeChallenge: challenge,
      state: sealed,
    });
    const parsed = new URL(authUrl);
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    expect(parsed.searchParams.get("code_challenge")).toBe(challenge);
    expect(parsed.searchParams.get("state")).toBe(sealed);
  });

  it("exchanges and refreshes OAuth grants, preserving unrotated refresh tokens and throwing on 4xx", async () => {
    const discovery = {
      resource: "https://mcp.example",
      issuer: "https://auth.example",
      authorizationEndpoint: "https://auth.example/authorize",
      tokenEndpoint: "https://auth.example/token",
      registrationEndpoint: null,
      scopes: [],
    };
    const client = { clientId: "cid", clientSecret: "csec" };
    const now = 1_700_000_000_000;

    const grant = await exchangeOAuthCode({
      discovery,
      client,
      code: "auth-code-1",
      codeVerifier: "verifier-1",
      callbackUrl: "https://alice.mcpfs.xyz/auth/mcp/callback",
      nowMs: now,
      fetchImpl: async () =>
        Response.json({
          access_token: "acc-1",
          refresh_token: "ref-1",
          expires_in: 3600,
        }),
    });
    expect(grant).toEqual({
      accessToken: "acc-1",
      refreshToken: "ref-1",
      expiresAtMs: now + 3_600_000,
    });

    const refreshed = await refreshOAuthToken({
      discovery,
      client,
      refreshToken: "ref-1",
      nowMs: now + 1000,
      fetchImpl: async () =>
        Response.json({
          access_token: "acc-2",
          expires_in: 1800,
        }),
    });
    expect(refreshed.accessToken).toBe("acc-2");
    expect(refreshed.refreshToken).toBe("ref-1");

    await expect(
      refreshOAuthToken({
        discovery,
        client,
        refreshToken: "spent-ref",
        fetchImpl: async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
      }),
    ).rejects.toThrow(OAuthGrantRefusedError);
  });

  it("enforces per-device concurrent RPC cap (max 8) and schedules proactive OAuth refresh 5 min early", async () => {
    const limiter = new DeviceConcurrencyLimiter(2);
    const gates: Array<() => void> = [];
    const startHold = (deviceId: string) =>
      limiter.run(
        deviceId,
        () =>
          new Promise<string>((resolve) => {
            gates.push(() => resolve("done"));
          }),
      );

    const p1 = startHold("dev-1");
    const p2 = startHold("dev-1");
    expect(limiter.current("dev-1")).toBe(2);

    // 3rd concurrent call on dev-1 is rejected with 429
    await expect(limiter.run("dev-1", async () => "overflow")).rejects.toThrow(HttpError);

    // Independent device dev-2 still succeeds
    expect(await limiter.run("dev-2", async () => "ok")).toBe("ok");

    for (const release of gates) release();
    expect(await Promise.all([p1, p2])).toEqual(["done", "done"]);
    expect(limiter.current("dev-1")).toBe(0);

    // Proactive refresh alarm scheduling: 5 min before expiry
    const now = 1_700_000_000_000;
    const exp = now + 20 * 60_000;
    expect(computeNextOAuthRefreshAlarmTime(exp, now)).toBe(exp - OAUTH_REFRESH_LEAD_MS);
    expect(computeNextOAuthRefreshAlarmTime(null, now)).toBeNull();
  });

  it("does not downgrade server status to needs_sign_in on transient 5xx or storage faults during refresh", async () => {
    const discovery = {
      resource: "https://mcp.example/v1",
      issuer: "https://auth.example",
      authorizationEndpoint: "https://auth.example/authorize",
      tokenEndpoint: "https://auth.example/token",
      registrationEndpoint: null,
      scopes: [],
    };
    const client = { clientId: "cid-1", clientSecret: null };
    const masterKey = "unit-test-master-key-0123456789abcdef";

    // 1. Transient HTTP 503 from token endpoint -> rethrows, never calls UPDATE status = 'needs_sign_in'
    const executedSql503: string[] = [];
    const sql503 = {
      exec: vi.fn((query: string) => {
        executedSql503.push(query);
        return { toArray: () => [] };
      }),
    };
    await expect(
      executeSingleOAuthRefresh({
        sql: sql503,
        rescheduleOAuthAlarm: vi.fn(async () => {}),
        env: {},
        userId: "alice",
        serverName: "demo",
        generation: 1,
        discovery,
        client,
        refreshToken: "ref-valid",
        masterKey,
        selfOrigin: "https://alice.mcpfs.xyz",
        fetchImpl: async () => new Response("Service Unavailable", { status: 503 }),
      }),
    ).rejects.toThrow(/HTTP 503/);
    expect(executedSql503.some((q) => q.includes("needs_sign_in"))).toBe(false);

    // 2. Transient SQLite failure persisting the refreshed token -> rethrows, never downgrades to needs_sign_in
    const executedSqlStorageErr: string[] = [];
    const sqlStorageErr = {
      exec: vi.fn((query: string) => {
        executedSqlStorageErr.push(query);
        throw new Error("transient storage failure");
      }),
    };
    await expect(
      executeSingleOAuthRefresh({
        sql: sqlStorageErr,
        rescheduleOAuthAlarm: vi.fn(async () => {}),
        env: {},
        userId: "alice",
        serverName: "demo",
        generation: 1,
        discovery,
        client,
        refreshToken: "ref-valid",
        masterKey,
        selfOrigin: "https://alice.mcpfs.xyz",
        fetchImpl: async () =>
          Response.json({ access_token: "fresh-token", refresh_token: "fresh-ref", expires_in: 3600 }),
      }),
    ).rejects.toThrow("transient storage failure");
    expect(executedSqlStorageErr.some((q) => q.includes("needs_sign_in"))).toBe(false);

    // 3. Explicit 400 invalid_grant from OAuth AS -> downgrades to needs_sign_in, reschedules, returns null
    const executedSql400: string[] = [];
    const reschedule400 = vi.fn(async () => {});
    const sql400 = {
      exec: vi.fn((query: string) => {
        executedSql400.push(query);
        return { toArray: () => [] };
      }),
    };
    const refused = await executeSingleOAuthRefresh({
      sql: sql400,
      rescheduleOAuthAlarm: reschedule400,
      env: {},
      userId: "alice",
      serverName: "demo",
      generation: 1,
      discovery,
      client,
      refreshToken: "revoked-ref",
      masterKey,
      selfOrigin: "https://alice.mcpfs.xyz",
      fetchImpl: async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    });
    expect(refused).toBeNull();
    expect(executedSql400.some((q) => q.includes("needs_sign_in"))).toBe(true);
    expect(reschedule400).toHaveBeenCalledTimes(1);
  });

  it("renders centered connected server logo from cdn.mcpfs.xyz and falls back safely for untrusted URLs", () => {
    const curatedHtml = renderOAuthResultHtml({
      ok: true,
      title: "Linear connected",
      message: "24 tools ready across your devices and agents.",
      serverLogo: {
        label: "Linear",
        logoUrl: "https://cdn.mcpfs.xyz/logos/linear.png",
        color: "#5E6AD2",
      },
    });
    expect(curatedHtml).toContain("body-centered");
    expect(curatedHtml).toContain('src="https://cdn.mcpfs.xyz/logos/linear.png"');
    expect(curatedHtml).toContain('aria-label="Linear"');

    const untrustedHtml = renderOAuthResultHtml({
      ok: true,
      title: "Custom connected",
      message: "Ready across your devices and agents.",
      serverLogo: {
        label: "Custom",
        logoUrl: "https://evil.example/tracker.png",
      },
    });
    expect(untrustedHtml).not.toContain("evil.example");
    expect(untrustedHtml).toContain("<span>CU</span>");
  });

  it("discovers and resolves OAuth Client ID Metadata Documents (CIMD) for servers without DCR (e.g. Wise)", async () => {
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      if (url === "https://mcp.wise.com/.well-known/oauth-protected-resource") {
        return Response.json({
          resource: "https://mcp.wise.com",
          authorization_servers: ["https://mcp.wise.com"],
          bearer_methods_supported: ["header"],
        });
      }
      if (url === "https://mcp.wise.com/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://mcp.wise.com",
          authorization_endpoint: "https://wise.com/v2/oauth/authorize?utm_source=mcp&utm_medium=agent",
          token_endpoint: "https://api.wise.com/oauth/token",
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          client_id_metadata_document_supported: true,
          authorization_response_iss_parameter_supported: true,
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const discovery = await discoverOAuthMetadata(
      "https://mcp.wise.com/mcp",
      'Bearer resource_metadata="https://mcp.wise.com/.well-known/oauth-protected-resource"',
      fetchMock,
    );
    expect(discovery).toEqual({
      resource: "https://mcp.wise.com",
      issuer: "https://mcp.wise.com",
      authorizationEndpoint: "https://wise.com/v2/oauth/authorize?utm_source=mcp&utm_medium=agent",
      tokenEndpoint: "https://api.wise.com/oauth/token",
      registrationEndpoint: null,
      clientIdMetadataDocumentSupported: true,
      scopes: [],
    });

    // Stored discovery round-trips clientIdMetadataDocumentSupported (and defaults legacy JSON to false)
    expect(parseStoredDiscovery(JSON.stringify(discovery))?.clientIdMetadataDocumentSupported).toBe(true);
    const legacy = { ...discovery };
    delete legacy.clientIdMetadataDocumentSupported;
    expect(parseStoredDiscovery(JSON.stringify(legacy))?.clientIdMetadataDocumentSupported).toBe(false);

    // CIMD URL & document generation
    expect(buildOAuthClientMetadataUrl("https://alice.mcpfs.xyz")).toBe(
      "https://alice.mcpfs.xyz/oauth/client.json",
    );
    expect(buildOAuthClientMetadataUrl("http://127.0.0.1:8787")).toBeNull();
    expect(buildOAuthClientMetadataUrl("https://localhost:8787")).toBeNull();
    expect(buildOAuthClientMetadataDocument("https://alice.mcpfs.xyz")).toEqual({
      client_id: "https://alice.mcpfs.xyz/oauth/client.json",
      client_name: "mcpfs",
      client_uri: "https://alice.mcpfs.xyz",
      redirect_uris: ["https://alice.mcpfs.xyz/auth/mcp/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });

    // Precedence: CIMD is preferred over DCR on public HTTPS origins without hitting DCR endpoint
    const dcrSpy = vi.fn(async () =>
      Response.json({ client_id: "dcr-fallback" }, { status: 201 }),
    );
    const cimdClient = await resolveOAuthClientForDiscovery(
      { ...discovery, registrationEndpoint: "https://mcp.wise.com/register" },
      "https://alice.mcpfs.xyz",
      dcrSpy,
    );
    expect(cimdClient).toEqual({
      clientId: "https://alice.mcpfs.xyz/oauth/client.json",
      clientSecret: null,
    });
    expect(dcrSpy).not.toHaveBeenCalled();

    // Local loopback HTTP origin cannot use CIMD; falls back to DCR when available, else null
    const dcrFallback = await resolveOAuthClientForDiscovery(
      { ...discovery, registrationEndpoint: "https://mcp.wise.com/register" },
      "http://127.0.0.1:8787",
      dcrSpy,
    );
    expect(dcrFallback).toEqual({ clientId: "dcr-fallback", clientSecret: null });
    expect(dcrSpy).toHaveBeenCalledTimes(1);

    const noClientOnLoopback = await resolveOAuthClientForDiscovery(
      discovery,
      "http://127.0.0.1:8787",
      dcrSpy,
    );
    expect(noClientOnLoopback).toBeNull();

    if (!cimdClient) {
      throw new Error("Expected CIMD client to resolve");
    }
    // Authorization URL preserves existing query params on Wise's authorization_endpoint
    const authUrl = buildOAuthAuthorizationUrl({
      discovery,
      client: cimdClient,
      callbackUrl: "https://alice.mcpfs.xyz/auth/mcp/callback",
      codeChallenge: "test-challenge",
      state: "test-state",
    });
    const parsedAuth = new URL(authUrl);
    expect(parsedAuth.origin + parsedAuth.pathname).toBe("https://wise.com/v2/oauth/authorize");
    expect(parsedAuth.searchParams.get("utm_source")).toBe("mcp");
    expect(parsedAuth.searchParams.get("utm_medium")).toBe("agent");
    expect(parsedAuth.searchParams.get("client_id")).toBe("https://alice.mcpfs.xyz/oauth/client.json");
    expect(parsedAuth.searchParams.get("redirect_uri")).toBe("https://alice.mcpfs.xyz/auth/mcp/callback");
    expect(parsedAuth.searchParams.get("resource")).toBe("https://mcp.wise.com");
  });
});
