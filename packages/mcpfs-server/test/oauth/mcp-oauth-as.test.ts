import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));
import {
  computePkceS256,
  OAUTH_CSRF_COOKIE_NAME,
  parseOAuthRegisterInput,
  validateOAuthRedirectUri,
} from "../../src/account/mcp-oauth-as";
import { SESSION_COOKIE_NAME } from "../../src/account/web-auth";
import { handleWorkerRequest, type AccountStub, type DirectoryStub } from "../../src/index";
import { generateDeviceToken } from "../../src/secrets";

function makeAccountStub(overrides: Partial<AccountStub>): AccountStub {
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
    providers: unimplemented,
    invokeTool: unimplemented,
    listAuditCalls: unimplemented,
    getAuditCall: unimplemented,
    queryToolCatalog: unimplemented,
    ...overrides,
  };
}

function makeDirectoryStub(overrides: Partial<DirectoryStub>): DirectoryStub {
  const unimplemented = () => {
    throw new Error("Unexpected DirectoryStub call");
  };
  return {
    createChallenge: unimplemented,
    verifyChallenge: unimplemented,
    claimUsername: unimplemented,
    registerOAuthClient: unimplemented,
    getOAuthClient: unimplemented,
    ...overrides,
  };
}

describe("MCP OAuth 2.1 Protected Resource & Authorization Server", () => {
  it("validates RFC 7591 redirect_uris strictly and rejects dangerous schemes", () => {
    expect(validateOAuthRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(
      "https://chatgpt.com/connector_platform_oauth_redirect",
    );
    expect(validateOAuthRedirectUri("http://127.0.0.1:4321/callback")).toBe(
      "http://127.0.0.1:4321/callback",
    );
    expect(validateOAuthRedirectUri("http://localhost:8080/oauth/cb")).toBe(
      "http://localhost:8080/oauth/cb",
    );

    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "http://evil.example.com/cb",
      "https://chatgpt.com/cb#frag",
      "ftp://example.com/cb",
    ]) {
      expect(() => validateOAuthRedirectUri(bad)).toThrow();
    }

    const parsed = parseOAuthRegisterInput({
      client_name: "ChatGPT",
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    });
    expect(parsed).toEqual({
      clientName: "ChatGPT",
      redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    });
  });

  it("returns 401 with RFC 9728 WWW-Authenticate + CORS on unauthenticated POST/GET /mcp and serves discovery metadata", async () => {
    const noop = () => makeAccountStub({});

    // Unauthenticated POST /mcp
    const postRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
      {},
      noop,
    );
    expect(postRes.status).toBe(401);
    expect(postRes.headers.get("WWW-Authenticate")).toBe(
      'Bearer realm="mcpfs", resource_metadata="https://alice.mcpfs.xyz/.well-known/oauth-protected-resource/mcp"',
    );
    expect(postRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(postRes.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");

    // Unauthenticated GET /mcp (non-browser MCP client) -> strict 401 + WWW-Authenticate + helpful JSON
    const getRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/mcp", { method: "GET" }),
      {},
      noop,
    );
    expect(getRes.status).toBe(401);
    expect(getRes.headers.get("WWW-Authenticate")).toContain("oauth-protected-resource/mcp");
    expect(await getRes.json()).toEqual({
      error: "authentication_required",
      error_description:
        "Authenticate via MCP OAuth 2.1 using resource_metadata, or sign in at https://alice.mcpfs.xyz/auth/login.",
      resource_metadata: "https://alice.mcpfs.xyz/.well-known/oauth-protected-resource/mcp",
      authorization_server: "https://alice.mcpfs.xyz/.well-known/oauth-authorization-server",
      login_url: "https://alice.mcpfs.xyz/auth/login",
    });

    // Browser GET /mcp (Accept: text/html) -> crisp HTML page with Copy URL + Open Apps
    const browserGet = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/mcp", {
        method: "GET",
        headers: { Accept: "text/html,application/xhtml+xml" },
      }),
      {},
      noop,
    );
    expect(browserGet.status).toBe(200);
    expect(browserGet.headers.get("Content-Type")).toContain("text/html");
    expect(browserGet.headers.get("Vary")).toBe("Accept");
    expect(browserGet.headers.get("Cache-Control")).toBe(
      "public, max-age=300, stale-while-revalidate=3600",
    );
    const browserHtml = await browserGet.text();
    expect(browserHtml).toContain("https://alice.mcpfs.xyz/mcp");
    expect(browserHtml).toContain("ChatGPT, Claude, Cursor, or Managed Agents");
    expect(browserHtml).toContain('href="/mcp_servers"');
    expect(browserHtml).toContain('rel="icon" type="image/svg+xml" href="/favicon.svg"');
    expect(browserHtml).toContain('src="/favicon.svg"');
    expect(browserHtml).not.toContain("brand-mark");

    // OPTIONS CORS preflight
    const optRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/mcp", { method: "OPTIONS" }),
      {},
      noop,
    );
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("Access-Control-Allow-Origin")).toBe("*");

    // RFC 9728 Protected Resource metadata
    const prmRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/.well-known/oauth-protected-resource/mcp"),
      {},
      noop,
    );
    expect(prmRes.status).toBe(200);
    expect(await prmRes.json()).toEqual({
      resource: "https://alice.mcpfs.xyz/mcp",
      authorization_servers: ["https://alice.mcpfs.xyz"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp"],
    });

    // RFC 8414 Authorization Server metadata
    const asRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/.well-known/oauth-authorization-server"),
      {},
      noop,
    );
    expect(asRes.status).toBe(200);
    expect(await asRes.json()).toEqual({
      issuer: "https://alice.mcpfs.xyz",
      authorization_endpoint: "https://alice.mcpfs.xyz/oauth/authorize",
      token_endpoint: "https://alice.mcpfs.xyz/oauth/token",
      registration_endpoint: "https://alice.mcpfs.xyz/oauth/register",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      scopes_supported: ["mcp"],
    });
  });

  it("enforces unregistered client/redirect_uri blocking, CSRF on consent POST, and Deny redirect", async () => {
    const webToken = generateDeviceToken("alice");
    const verifier = "verifier-1234567890-abcdefghijklmnopqrstuvwxyz-ABCDEF";
    const challenge = await computePkceS256(verifier);

    const dir = makeDirectoryStub({
      getOAuthClient: vi.fn(async (id) =>
        id === "mcpfs_client_test"
          ? {
              clientId: "mcpfs_client_test",
              clientName: "ChatGPT",
              redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
              createdAtMs: Date.now(),
              expiresAtMs: Date.now() + 60_000,
            }
          : null,
      ),
    });
    const acct = makeAccountStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === webToken ? { deviceId: "web-1", deviceName: "Web browser", userId: "alice" } : null,
      ),
      listServers: vi.fn(async () => ({
        servers: [
          { name: "linear", url: "https://mcp.linear.app/mcp", hasHeaders: false, updatedAt: "2026-06-01T00:00:00Z", status: "ready" as const },
        ],
        lastSync: null,
      })),
    });

    // Unregistered redirect_uri -> 400 (never redirects!)
    const badRedirectRes = await handleWorkerRequest(
      new Request(
        `https://alice.mcpfs.xyz/oauth/authorize?response_type=code&client_id=mcpfs_client_test&redirect_uri=${encodeURIComponent("https://evil.example.com/steal")}&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
      {},
      () => acct,
      { resolveDirectoryStub: () => dir },
    );
    expect(badRedirectRes.status).toBe(400);
    expect(badRedirectRes.headers.get("Location")).toBeNull();

    // Unauthenticated GET /oauth/authorize renders sign-in card preserving returnTo
    const unauthGet = await handleWorkerRequest(
      new Request(
        `https://alice.mcpfs.xyz/oauth/authorize?response_type=code&client_id=mcpfs_client_test&redirect_uri=${encodeURIComponent("https://chatgpt.com/connector_platform_oauth_redirect")}&code_challenge=${challenge}&code_challenge_method=S256&state=st-1`,
      ),
      {},
      () => acct,
      { resolveDirectoryStub: () => dir },
    );
    expect(unauthGet.status).toBe(200);
    const unauthHtml = await unauthGet.text();
    expect(unauthHtml).toContain("Sign in to authorize ChatGPT");
    expect(unauthHtml).toContain("/oauth/authorize?");

    // Authenticated GET /oauth/authorize renders Consent UI + CSRF cookie
    const authGet = await handleWorkerRequest(
      new Request(
        `https://alice.mcpfs.xyz/oauth/authorize?response_type=code&client_id=mcpfs_client_test&redirect_uri=${encodeURIComponent("https://chatgpt.com/connector_platform_oauth_redirect")}&code_challenge=${challenge}&code_challenge_method=S256&state=st-1`,
        { headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` } },
      ),
      {},
      () => acct,
      { resolveDirectoryStub: () => dir },
    );
    expect(authGet.status).toBe(200);
    const csrfSetCookie = authGet.headers.get("Set-Cookie") ?? "";
    expect(csrfSetCookie).toContain(`${OAUTH_CSRF_COOKIE_NAME}=`);
    const csrfVal = csrfSetCookie.split(";")[0]?.split("=")[1] ?? "";
    const consentHtml = await authGet.text();
    expect(consentHtml).toContain("Allow ChatGPT to connect?");
    expect(consentHtml).toContain("linear");

    // POST /oauth/authorize without matching CSRF -> 403
    const badCsrfPost = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/oauth/authorize", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://alice.mcpfs.xyz",
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}; ${OAUTH_CSRF_COOKIE_NAME}=${csrfVal}`,
        },
        body: new URLSearchParams({
          csrf: "wrong-csrf",
          decision: "approve",
          response_type: "code",
          client_id: "mcpfs_client_test",
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: "st-1",
        }).toString(),
      }),
      {},
      () => acct,
      { resolveDirectoryStub: () => dir },
    );
    expect(badCsrfPost.status).toBe(403);

    // POST /oauth/authorize with Deny -> 302 redirect with error=access_denied
    const denyPost = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/oauth/authorize", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://alice.mcpfs.xyz",
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}; ${OAUTH_CSRF_COOKIE_NAME}=${csrfVal}`,
        },
        body: new URLSearchParams({
          csrf: csrfVal,
          decision: "deny",
          response_type: "code",
          client_id: "mcpfs_client_test",
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: "st-1",
        }).toString(),
      }),
      {},
      () => acct,
      { resolveDirectoryStub: () => dir },
    );
    expect(denyPost.status).toBe(302);
    const denyLoc = new URL(denyPost.headers.get("Location") ?? "");
    expect(denyLoc.origin + denyLoc.pathname).toBe("https://chatgpt.com/connector_platform_oauth_redirect");
    expect(denyLoc.searchParams.get("error")).toBe("access_denied");
    expect(denyLoc.searchParams.get("state")).toBe("st-1");
  });

  it("serves public OAuth Client ID Metadata Document at GET/HEAD/OPTIONS /oauth/client.json", async () => {
    const stub = makeAccountStub({});

    const getRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/oauth/client.json"),
      {},
      () => stub,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Content-Type")).toContain("application/json");
    expect(getRes.headers.get("Cache-Control")).toContain("public");
    expect(getRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(getRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await getRes.json()).toEqual({
      client_id: "https://alice.mcpfs.xyz/oauth/client.json",
      client_name: "mcpfs",
      client_uri: "https://alice.mcpfs.xyz",
      redirect_uris: ["https://alice.mcpfs.xyz/auth/mcp/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });

    const headRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/oauth/client.json", { method: "HEAD" }),
      {},
      () => stub,
    );
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    const optRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/oauth/client.json", { method: "OPTIONS" }),
      {},
      () => stub,
    );
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});
