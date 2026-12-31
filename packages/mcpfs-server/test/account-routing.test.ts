import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import { handleWorkerRequest, type AccountStub } from "../src/index";
import { generateOAuthFlowToken, OAUTH_FLOW_COOKIE_NAME, sealFlowState } from "../src/mcp-oauth";
import { generateDeviceToken, resolveMasterKeyMaterial, sha256Hex } from "../src/secrets";
import { isRecord } from "../src/types";

function makeStub(overrides: Partial<AccountStub>): AccountStub {
  const unimplemented = () => {
    throw new Error("Unexpected stub method call");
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

function makeResolver(stubsByName: Map<string, AccountStub>) {
  const routedNames: string[] = [];
  const resolve = (userId: string): AccountStub => {
    routedNames.push(userId);
    const stub = stubsByName.get(userId);
    if (!stub) {
      throw new Error(`Unexpected McpfsAccount name: ${userId}`);
    }
    return stub;
  };
  return { resolve, routedNames };
}

describe("Worker O(1) McpfsAccount routing and v2 wire contract", () => {
  it("routes device tokens directly to McpfsAccount(userId) without any central DB", async () => {
    const userId = "alice@example.com";
    const token = generateDeviceToken(userId);
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === token ? { deviceId: "dev-1", deviceName: "macbook", userId } : null,
      ),
      bootstrap: vi.fn(async () => ({
        ok: true as const,
        value: {
          userId,
          serversRepo: {
            name: "u-alice-servers",
            remote: "https://r/s",
            token: "t1",
            expiresAt: "2030-01-01T00:00:00Z",
            commit: "abc",
          },
          skillsRepo: {
            name: "u-alice-skills",
            remote: "https://r/k",
            token: "t2",
            expiresAt: "2030-01-01T00:00:00Z",
          },
          workspaces: [],
          servers: [],
        },
      })),
    });
    const { resolve, routedNames } = makeResolver(new Map([[userId, stub]]));

    const whoamiRes = await handleWorkerRequest(
      new Request("https://mcpfs.example.com/api/whoami", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      {},
      resolve,
    );
    expect(whoamiRes.status).toBe(200);
    expect(await whoamiRes.json()).toEqual({
      ok: true,
      userId,
      authMode: "device-token",
      deviceId: "dev-1",
    });

    const bootRes = await handleWorkerRequest(
      new Request("https://mcpfs.example.com/api/bootstrap", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      {},
      resolve,
    );
    expect(bootRes.status).toBe(200);
    const bootJson: unknown = await bootRes.json();
    expect(isRecord(bootJson) && bootJson.userId).toBe(userId);
    expect(routedNames).toEqual([userId, userId]);
  });

  it("rejects invalid/revoked mcpfs_dev_ tokens with 401 even on loopback without falling through to local-dev", async () => {
    const userId = "local-dev";
    const revokedToken = generateDeviceToken(userId);
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => null),
    });
    const { resolve } = makeResolver(new Map([[userId, stub]]));

    const res = await handleWorkerRequest(
      new Request("http://127.0.0.1:8787/api/whoami", {
        headers: { Authorization: `Bearer ${revokedToken}` },
      }),
      {},
      resolve,
    );
    expect(res.status).toBe(401);
  });

  it("enforces device-token-only auth on /api/bootstrap, /api/workspaces, and /api/rpc", async () => {
    const { resolve } = makeResolver(new Map());
    for (const [method, path] of [
      ["GET", "/api/bootstrap"],
      ["GET", "/api/workspaces"],
      ["POST", "/api/workspaces/demo"],
      ["DELETE", "/api/workspaces/demo"],
      ["POST", "/api/rpc"],
    ] as const) {
      const res = await handleWorkerRequest(
        new Request(`http://127.0.0.1:8787${path}`, { method }),
        {},
        resolve,
      );
      expect(res.status).toBe(401);
    }
  });

  it("handles POST /api/login, POST /api/sync?async=1, and DELETE /api/sessions", async () => {
    const stub = makeStub({
      login: vi.fn(async (uid: string, deviceName: string) => ({
        ok: true as const,
        value: {
          userId: uid,
          deviceId: "dev-99",
          deviceName,
          token: generateDeviceToken(uid),
          expiresAt: "2030-01-01T00:00:00Z",
        },
      })),
      enqueueSync: vi.fn(async () => ({
        ok: true as const,
        value: { operationId: "op-1", configVersion: 2 },
      })),
      revokeAllSessions: vi.fn(async () => ({ revoked: 3 })),
    });
    const { resolve } = makeResolver(new Map([["local-dev", stub]]));

    const loginRes = await handleWorkerRequest(
      new Request("http://127.0.0.1:8787/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceName: "studio" }),
      }),
      {},
      resolve,
    );
    expect(loginRes.status).toBe(200);
    const loginBody: unknown = await loginRes.json();
    expect(isRecord(loginBody)).toBe(true);
    if (isRecord(loginBody)) {
      expect(loginBody.userId).toBe("local-dev");
      expect(loginBody.deviceId).toBe("dev-99");
      expect(loginBody.deviceName).toBe("studio");
      expect(loginBody.apiUrl).toBe("http://127.0.0.1:8787");
    }

    const asyncSyncRes = await handleWorkerRequest(
      new Request("http://127.0.0.1:8787/api/sync?async=1", { method: "POST" }),
      {},
      resolve,
    );
    expect(asyncSyncRes.status).toBe(202);
    expect(await asyncSyncRes.json()).toEqual({ operationId: "op-1", configVersion: 2 });

    const revokeRes = await handleWorkerRequest(
      new Request("http://127.0.0.1:8787/api/sessions", { method: "DELETE" }),
      {},
      resolve,
    );
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toEqual({ revoked: 3 });
  });

  it("enforces subdomain tenant guard on <sub>.mcpfs.xyz (403 mismatch, 200 match, 200 on api.mcpfs.xyz)", async () => {
    const aliceToken = generateDeviceToken("alice");
    const bobToken = generateDeviceToken("bob");
    const aliceStub = makeStub({
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === aliceToken ? { deviceId: "d-a", deviceName: "mac", userId: "alice" } : null,
      ),
      listAuditCalls: vi.fn(async () => ({ calls: [] })),
    });
    const bobStub = makeStub({
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === bobToken ? { deviceId: "d-b", deviceName: "linux", userId: "bob" } : null,
      ),
    });
    const { resolve } = makeResolver(
      new Map([
        ["alice", aliceStub],
        ["bob", bobStub],
      ]),
    );

    const sameSub = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/whoami", {
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      {},
      resolve,
    );
    expect(sameSub.status).toBe(200);

    const mismatchSub = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/whoami", {
        headers: { Authorization: `Bearer ${bobToken}` },
      }),
      {},
      resolve,
    );
    expect(mismatchSub.status).toBe(403);

    const nestedSub = await handleWorkerRequest(
      new Request("https://foo.alice.mcpfs.xyz/api/whoami", {
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      {},
      resolve,
    );
    expect(nestedSub.status).toBe(403);

    const sharedApiHost = await handleWorkerRequest(
      new Request("https://api.mcpfs.xyz/api/audit?limit=10", {
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      {},
      resolve,
    );
    expect(sharedApiHost.status).toBe(200);
    expect(await sharedApiHost.json()).toEqual({ calls: [] });
  });

  it("blocks OAuth callback CSRF on cookie mismatch (403) and returns structured 401 needs_sign_in on RPC", async () => {
    const aliceToken = generateDeviceToken("alice");
    const flowToken = generateOAuthFlowToken("alice");
    const masterKey = resolveMasterKeyMaterial("test-master-key-1234567890", "alice.mcpfs.xyz");
    const goodNonce = "good-browser-cookie-nonce-1234567890";
    const state = await sealFlowState(
      {
        v: 1,
        accountId: "alice",
        serverName: "github",
        flowHash: await sha256Hex(flowToken),
        nonceHash: await sha256Hex(goodNonce),
        exp: Date.now() + 60_000,
      },
      masterKey,
    );

    const aliceStub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({ deviceId: "d-a", deviceName: "mac", userId: "alice" })),
      openOAuthFlow: vi.fn(async () => ({
        ok: true as const,
        value: {
          authorizeUrl: "https://provider.example/authorize?state=sealed",
          cookieNonce: goodNonce,
          serverName: "github",
        },
      })),
      completeOAuthFlow: vi.fn(async () => ({
        ok: true as const,
        value: { serverName: "github", generation: 1 },
      })),
      invokeTool: vi.fn(async () => ({
        ok: false as const,
        status: 401,
        error: 'MCP server "github" requires sign-in',
        errorCode: "needs_sign_in",
        extra: { server: "github", signInUrl: "https://alice.mcpfs.xyz/auth/mcp/start?flow=tok" },
      })),
    });
    const { resolve } = makeResolver(new Map([["alice", aliceStub]]));

    // 1. /auth/mcp/start sets HttpOnly flow cookie and redirects 302
    const startRes = await handleWorkerRequest(
      new Request(`https://alice.mcpfs.xyz/auth/mcp/start?flow=${encodeURIComponent(flowToken)}`),
      { MCPFS_MASTER_KEY: masterKey },
      resolve,
    );
    expect(startRes.status).toBe(302);
    expect(startRes.headers.get("Set-Cookie")).toContain(`${OAUTH_FLOW_COOKIE_NAME}=${goodNonce}`);
    expect(startRes.headers.get("Set-Cookie")).toContain("HttpOnly");

    // 2. Callback without cookie -> 403 CSRF blocked
    const noCookieCb = await handleWorkerRequest(
      new Request(`https://alice.mcpfs.xyz/auth/mcp/callback?code=abc&state=${encodeURIComponent(state)}`),
      { MCPFS_MASTER_KEY: masterKey },
      resolve,
    );
    expect(noCookieCb.status).toBe(403);

    // 3. Callback with wrong cookie -> 403 CSRF blocked
    const wrongCookieCb = await handleWorkerRequest(
      new Request(`https://alice.mcpfs.xyz/auth/mcp/callback?code=abc&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: `${OAUTH_FLOW_COOKIE_NAME}=attacker-nonce` },
      }),
      { MCPFS_MASTER_KEY: masterKey },
      resolve,
    );
    expect(wrongCookieCb.status).toBe(403);

    // 4. Callback with matching cookie -> 200 and clears cookie
    const okCb = await handleWorkerRequest(
      new Request(`https://alice.mcpfs.xyz/auth/mcp/callback?code=abc&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: `${OAUTH_FLOW_COOKIE_NAME}=${goodNonce}` },
      }),
      { MCPFS_MASTER_KEY: masterKey },
      resolve,
    );
    expect(okCb.status).toBe(200);
    expect(okCb.headers.get("Set-Cookie")).toContain("Max-Age=0");

    // 5. Structured 401 needs_sign_in on /api/rpc
    const rpcRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/rpc", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ server: "github", tool: "list_issues", arguments: {} }),
      }),
      {},
      resolve,
    );
    expect(rpcRes.status).toBe(401);
    expect(await rpcRes.json()).toEqual({
      error: 'MCP server "github" requires sign-in',
      code: "needs_sign_in",
      server: "github",
      signInUrl: "https://alice.mcpfs.xyz/auth/mcp/start?flow=tok",
    });
  });

  it("confines scoped device sessions (403 on admin mutations, filtered server/audit views)", async () => {
    const scopedToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "dev-sandbox",
        deviceName: "sandbox",
        userId: "alice",
        allowedServers: ["github"],
      })),
      listServers: vi.fn(async () => ({
        servers: [
          { name: "github", url: "https://gh.example", hasHeaders: true, updatedAt: "2030-01-01T00:00:00Z" },
          { name: "stripe", url: "https://st.example", hasHeaders: true, updatedAt: "2030-01-01T00:00:00Z" },
        ],
        lastSync: null,
      })),
      listAuditCalls: vi.fn(async (_q, allowed) => ({
        calls: allowed?.includes("github")
          ? [{ id: "1", deviceId: "dev-sandbox", server: "github", tool: "list", at: "2030-01-01T00:00:00Z", durationMs: 5, isError: false }]
          : [],
      })),
    });
    const { resolve } = makeResolver(new Map([["alice", stub]]));

    // Filtered GET /api/servers only exposes allowed servers
    const listRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/servers", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      resolve,
    );
    expect(listRes.status).toBe(200);
    const listBody: unknown = await listRes.json();
    expect(isRecord(listBody) && Array.isArray(listBody.servers) && listBody.servers.length).toBe(1);

    // Admin mutations and disallowed audit queries must return 403
    for (const [method, path, body] of [
      ["POST", "/api/servers/stripe", { url: "https://evil.example/mcp" }],
      ["DELETE", "/api/servers/github", undefined],
      ["POST", "/api/servers/github/oauth-client", { clientId: "x" }],
      ["POST", "/api/servers/github/sign-in", undefined],
      ["POST", "/api/sync", undefined],
      ["DELETE", "/api/sessions", undefined],
      ["DELETE", "/api/sessions/dev-other", undefined],
      ["GET", "/api/audit?server=stripe", undefined],
    ] as const) {
      const res = await handleWorkerRequest(
        new Request(`https://alice.mcpfs.xyz${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${scopedToken}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        {},
        resolve,
      );
      expect(res.status, `scoped token ${method} ${path} must be 403`).toBe(403);
    }
  });

  it("serves agent-friendly welcome JSON on GET / (with account on <username>.mcpfs.xyz) and 404/405 elsewhere", async () => {
    const { resolve } = makeResolver(new Map());
    const expectedBase = {
      service: "mcpfs",
      tagline: "self-hostable mcpfs for all your agents",
      description:
        "Use mcpfs-cli to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.",
      docs: "https://mcpfs.xyz",
      llmsTxt: "https://mcpfs.xyz/llms.txt",
      setupGuide: "https://mcpfs.xyz/setup.md",
      getStarted: ["npx mcpfs-cli setup", "mcpfs add linear https://mcp.linear.app/mcp"],
      usage: 'import linear from "/Users/Shared/mcpfs/servers/linear"; await linear.listIssues();',
    };

    // Apex host: welcome payload without account
    const apexRes = await handleWorkerRequest(new Request("https://mcpfs.xyz/"), {}, resolve);
    expect(apexRes.status).toBe(200);
    expect(await apexRes.json()).toEqual(expectedBase);

    // Canonical setup guide served at /setup.md on GET & HEAD, 405 on POST
    const setupRes = await handleWorkerRequest(new Request("https://mcpfs.xyz/setup.md"), {}, resolve);
    expect(setupRes.status).toBe(200);
    expect(setupRes.headers.get("Content-Type")).toContain("text/markdown");
    expect(setupRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const setupText = await setupRes.text();
    expect(setupText).toContain("# Set up mcpfs");
    expect(setupText).toContain("mcpfs setup --email <email> --username <username>");
    expect(setupText).toContain("mcpfs migrate");

    const setupHead = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/setup.md", { method: "HEAD" }),
      {},
      resolve,
    );
    expect(setupHead.status).toBe(200);
    expect(await setupHead.text()).toBe("");

    const setupPost = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/setup.md", { method: "POST" }),
      {},
      resolve,
    );
    expect(setupPost.status).toBe(405);

    // Shared host (api.mcpfs.xyz): welcome payload without account
    const sharedRes = await handleWorkerRequest(new Request("https://api.mcpfs.xyz/"), {}, resolve);
    expect(sharedRes.status).toBe(200);
    expect(await sharedRes.json()).toEqual(expectedBase);

    // Tenant subdomain (<username>.mcpfs.xyz): includes account
    const tenantRes = await handleWorkerRequest(new Request("https://leo.mcpfs.xyz/"), {}, resolve);
    expect(tenantRes.status).toBe(200);
    expect(await tenantRes.json()).toEqual({
      ...expectedBase,
      account: "leo",
    });

    // Unauthenticated browser Accept: text/html on apex GET / -> 200 landing page
    const browserApex = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/", {
        headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
      }),
      {},
      resolve,
    );
    expect(browserApex.status).toBe(200);
    expect(browserApex.headers.get("Content-Type")).toContain("text/html");
    expect(browserApex.headers.get("Vary")).toBe("Accept");
    const landingHtml = await browserApex.text();
    expect(landingHtml).toContain("Onboard your agent");
    expect(landingHtml).toContain("SEP-3415");

    // Migrated docs pages served directly from mcpfs.xyz
    const changelogRes = await handleWorkerRequest(new Request("https://mcpfs.xyz/changelog"), {}, resolve);
    expect(changelogRes.status).toBe(200);
    expect(await changelogRes.text()).toContain("v0.18.0");

    const changelogPostRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/changelog/v0.18"),
      {},
      resolve,
    );
    expect(changelogPostRes.status).toBe(200);
    expect(await changelogPostRes.text()).toContain("482 new verified MCP servers");

    const priorPostRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/changelog/v0.17"),
      {},
      resolve,
    );
    expect(priorPostRes.status).toBe(200);
    expect(await priorPostRes.text()).toContain("SEP-3415");

    const llmsRes = await handleWorkerRequest(new Request("https://mcpfs.xyz/llms.txt"), {}, resolve);
    expect(llmsRes.status).toBe(200);
    expect(await llmsRes.text()).toContain("https://mcpfs.xyz/install.sh");

    const installRes = await handleWorkerRequest(new Request("https://mcpfs.xyz/install.sh"), {}, resolve);
    expect(installRes.status).toBe(200);
    expect(await installRes.text()).toContain("install.sh");

    // Unauthenticated browser Accept: text/html on tenant GET / -> 302 /auth/login?next=%2Fmcp_servers
    const browserTenant = await handleWorkerRequest(
      new Request("https://leo.mcpfs.xyz/", {
        headers: { Accept: "text/html" },
      }),
      {},
      resolve,
    );
    expect(browserTenant.status).toBe(302);
    expect(browserTenant.headers.get("Location")).toBe("/auth/login?next=%2Fmcp_servers");

    // Authenticated browser Accept: text/html on GET / -> 302 /mcp_servers
    const webToken = generateDeviceToken("leo");
    const authedStub = makeStub({
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === webToken ? { deviceId: "web-1", deviceName: "Web browser", userId: "leo" } : null,
      ),
    });
    const browserAuthed = await handleWorkerRequest(
      new Request("https://leo.mcpfs.xyz/", {
        headers: {
          Accept: "text/html",
          Cookie: `mcpfs_session=${webToken}`,
        },
      }),
      {},
      () => authedStub,
    );
    expect(browserAuthed.status).toBe(302);
    expect(browserAuthed.headers.get("Location")).toBe("/mcp_servers");
    expect(browserAuthed.headers.get("Vary")).toBe("Accept");

    // Nested invalid subdomain on GET /: rejected with 403 even with Accept: text/html
    const nestedRes = await handleWorkerRequest(
      new Request("https://a.b.mcpfs.xyz/", { headers: { Accept: "text/html" } }),
      {},
      resolve,
    );
    expect(nestedRes.status).toBe(403);

    // Wrong HTTP methods on known routes -> 405 Method Not Allowed with Allow header
    const wrongAuthStart = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/auth/start", { method: "GET" }),
      {},
      resolve,
    );
    expect(wrongAuthStart.status).toBe(405);
    expect(wrongAuthStart.headers.get("Allow")).toBe("POST");
    expect(await wrongAuthStart.json()).toEqual({
      error: "Method Not Allowed",
      method: "GET",
      path: "/api/auth/start",
      allow: ["POST"],
    });

    const wrongRoot = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/", { method: "POST" }),
      {},
      resolve,
    );
    expect(wrongRoot.status).toBe(405);
    expect(wrongRoot.headers.get("Allow")).toBe("GET, HEAD");

    const wrongServer = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/servers/linear", { method: "PUT" }),
      {},
      resolve,
    );
    expect(wrongServer.status).toBe(405);
    expect(wrongServer.headers.get("Allow")).toBe("POST, DELETE");

    // Truly unknown routes -> 404 Not Found without route map dump
    const notFound = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/does-not-exist"),
      {},
      resolve,
    );
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({
      error: "Not Found",
      path: "/api/does-not-exist",
    });

    // GET /api/auth/mcp/status?flow=... requires flow query param and supports device token auth
    const aliceToken = generateDeviceToken("alice");
    const statusStub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "dev-1",
        deviceName: "laptop",
        userId: "alice",
      })),
      getOAuthFlowStatus: vi.fn(async (flowId) =>
        flowId === "flow-ready"
          ? { ok: true as const, value: { status: "ready" as const, server: "cf", toolsCount: 7 } }
          : { ok: false as const, status: 404, error: "Unknown or expired OAuth flow" },
      ),
    });
    const { resolve: resolveStatus } = makeResolver(new Map([["alice", statusStub]]));

    const missingFlow = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/auth/mcp/status", {
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      {},
      resolveStatus,
    );
    expect(missingFlow.status).toBe(400);

    const wrongStatusMethod = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/auth/mcp/status?flow=flow-ready", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      {},
      resolveStatus,
    );
    expect(wrongStatusMethod.status).toBe(405);
    expect(wrongStatusMethod.headers.get("Allow")).toBe("GET");

    const okStatus = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/auth/mcp/status?flow=flow-ready", {
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      {},
      resolveStatus,
    );
    expect(okStatus.status).toBe(200);
    expect(await okStatus.json()).toEqual({ status: "ready", server: "cf", toolsCount: 7 });

    const crossSubStatus = await handleWorkerRequest(
      new Request("https://bob.mcpfs.xyz/api/auth/mcp/status?flow=flow-ready", {
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      {},
      resolveStatus,
    );
    expect(crossSubStatus.status).toBe(403);

    // Structured Cloudflare Access error response from McpfsAccount surfaces cleanly as JSON
    const accessStub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "dev-1",
        deviceName: "laptop",
        userId: "alice",
      })),
      upsertServer: vi.fn(async () => ({
        ok: false as const,
        status: 401,
        error: "This MCP server is protected by Cloudflare Access",
        errorCode: "cloudflare_access_required",
        extra: { url: "https://internal.example.com/mcp" },
      })),
    });
    const { resolve: resolveAccess } = makeResolver(new Map([["alice", accessStub]]));
    const accessRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/servers/internal", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url: "https://internal.example.com/mcp" }),
      }),
      {},
      resolveAccess,
    );
    expect(accessRes.status).toBe(401);
    expect(await accessRes.json()).toEqual({
      error: "This MCP server is protected by Cloudflare Access",
      code: "cloudflare_access_required",
      url: "https://internal.example.com/mcp",
    });
  });

  it("injects mcpfs-public-domain meta tag only when MCPFS_PUBLIC_DOMAIN is configured", async () => {
    const fakeAssets = {
      fetch: async () =>
        new Response("<!doctype html><html><head><title>mcpfs</title></head><body></body></html>", {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    };
    const { resolve } = makeResolver(new Map());

    const singleOriginRes = await handleWorkerRequest(
      new Request("https://mcpfs.lostera.me.cloudflare.dev/auth/login"),
      {},
      resolve,
      { assets: fakeAssets },
    );
    expect(singleOriginRes.status).toBe(200);
    expect(await singleOriginRes.text()).not.toContain('name="mcpfs-public-domain"');

    const customDomainRes = await handleWorkerRequest(
      new Request("https://mcpfs.acme.dev/auth/login"),
      { MCPFS_PUBLIC_DOMAIN: "mcpfs.acme.dev" },
      resolve,
      { assets: fakeAssets },
    );
    expect(customDomainRes.status).toBe(200);
    expect(await customDomainRes.text()).toContain(
      '<meta name="mcpfs-public-domain" content="mcpfs.acme.dev" />',
    );
  });
});
