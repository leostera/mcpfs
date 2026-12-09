import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
}));

import {
  CURATED_MCP_APPS,
  findCuratedAppByUrl,
  normalizeMcpUrl,
  suggestNextConnectionAlias,
} from "../src/account/apps-catalog";
import {
  generateWebHandoffToken,
  parseWebHandoffToken,
  SESSION_COOKIE_NAME,
} from "../src/account/web-auth";
import type { AuthEmailMessage } from "../src/email-auth";
import { handleWorkerRequest, type AccountStub, type DirectoryStub } from "../src/index";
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
    invokeTool: unimplemented,
    listAuditCalls: unimplemented,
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

describe("Web handoff, HttpOnly cookie auth, CSRF guard, /api/sessions, and /apps UI", () => {
  it("mints a single-use web handoff token and redeems it into an HttpOnly Secure cookie", async () => {
    const deviceToken = generateDeviceToken("alice");
    const webToken = generateDeviceToken("alice");
    const handoffToken = generateWebHandoffToken("alice");
    expect(parseWebHandoffToken(handoffToken)?.userId).toBe("alice");

    let redeemedOnce = false;
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === deviceToken
          ? { deviceId: "dev-1", deviceName: "macbook", userId: "alice" }
          : tok === webToken
            ? { deviceId: "web-1", deviceName: "Web browser", userId: "alice" }
            : null,
      ),
      webHandoff: vi.fn(async (userId, action) => {
        if (action.mode === "create") {
          return {
            ok: true as const,
            value: {
              webLoginUrl: `https://${userId}.mcpfs.xyz/auth/session?t=${encodeURIComponent(handoffToken)}`,
              expiresAt: "2026-06-01T00:01:00.000Z",
            },
          };
        }
        if (redeemedOnce || action.handoffToken !== handoffToken) {
          return {
            ok: false as const,
            status: 401,
            error: "Web sign-in link is invalid, expired, or already used",
          };
        }
        redeemedOnce = true;
        return {
          ok: true as const,
          value: {
            userId: "alice",
            deviceId: "web-1",
            deviceName: "Web browser",
            token: webToken,
            expiresAt: "2026-07-01T00:00:00.000Z",
          },
        };
      }),
    });

    // 1. Create handoff URL via device token
    const createRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/auth/web-handoff", {
        method: "POST",
        headers: { Authorization: `Bearer ${deviceToken}` },
      }),
      {},
      () => stub,
    );
    expect(createRes.status).toBe(200);
    const created: unknown = await createRes.json();
    expect(isRecord(created) && typeof created.webLoginUrl === "string").toBe(true);
    const webLoginUrl = isRecord(created) && typeof created.webLoginUrl === "string" ? created.webLoginUrl : "";
    expect(webLoginUrl).toContain("https://alice.mcpfs.xyz/auth/session?t=");

    // 2. Cross-tenant subdomain redemption is blocked (403)
    const wrongSubRes = await handleWorkerRequest(
      new Request(`https://bob.mcpfs.xyz/auth/session?t=${encodeURIComponent(handoffToken)}`),
      {},
      () => stub,
    );
    expect(wrongSubRes.status).toBe(403);

    // 3. First redemption sets HttpOnly Secure SameSite=Lax cookie and redirects 302 -> /apps
    const redeemRes = await handleWorkerRequest(new Request(webLoginUrl), {}, () => stub);
    expect(redeemRes.status).toBe(302);
    expect(redeemRes.headers.get("Location")).toBe("/apps");
    const setCookie = redeemRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=${webToken}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");

    // 4. Replay of single-use handoff token fails with 401
    const replayRes = await handleWorkerRequest(new Request(webLoginUrl), {}, () => stub);
    expect(replayRes.status).toBe(401);
  });

  it("enforces cookie auth + same-origin CSRF guard + tenant subdomain isolation on /api/*", async () => {
    const webToken = generateDeviceToken("alice");
    const syncNow = vi.fn(async () => ({
      ok: true as const,
      value: {
        repo: "u-alice-servers",
        remote: "https://r/s",
        commit: "abc",
        configVersion: 1,
        changed: false,
        syncedAt: "2026-06-01T00:00:00.000Z",
        summary: { servers: 1, tools: 2, files: 3 },
      },
    }));
    const listSessions = vi.fn(async () => ({
      sessions: [
        {
          deviceId: "web-1",
          deviceName: "Web browser",
          kind: "web" as const,
          createdAt: "2026-06-01T00:00:00.000Z",
          expiresAt: "2026-07-01T00:00:00.000Z",
        },
      ],
    }));
    const revokeSession = vi.fn(async (deviceId: string) => ({
      ok: true as const,
      value: { revoked: true as const, deviceId },
    }));
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === webToken ? { deviceId: "web-1", deviceName: "Web browser", userId: "alice" } : null,
      ),
      syncNow,
      listSessions,
      revokeSession,
    });

    // GET /api/sessions with cookie succeeds and returns public session fields (never tokenHash)
    const sessRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(sessRes.status).toBe(200);
    const sessBody: unknown = await sessRes.json();
    expect(sessBody).toEqual({
      sessions: [
        {
          deviceId: "web-1",
          deviceName: "Web browser",
          kind: "web",
          createdAt: "2026-06-01T00:00:00.000Z",
          expiresAt: "2026-07-01T00:00:00.000Z",
        },
      ],
    });

    // Cross-subdomain cookie auth fails with 403
    const crossSubRes = await handleWorkerRequest(
      new Request("https://bob.mcpfs.xyz/api/sessions", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(crossSubRes.status).toBe(403);

    // Mutating cookie request WITHOUT X-Requested-With or Origin fails with 403
    const noCsrfRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sync", {
        method: "POST",
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(noCsrfRes.status).toBe(403);
    expect(syncNow).not.toHaveBeenCalled();

    // Mutating cookie request WITH cross-origin Origin fails with 403 even with X-Requested-With
    const evilOriginRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sync", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
          Origin: "https://evil.example",
          "X-Requested-With": "mcpfs-web",
        },
      }),
      {},
      () => stub,
    );
    expect(evilOriginRes.status).toBe(403);
    expect(syncNow).not.toHaveBeenCalled();

    // Mutating cookie request WITH X-Requested-With: mcpfs-web succeeds
    const okCsrfHeader = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sync", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
          "X-Requested-With": "mcpfs-web",
        },
      }),
      {},
      () => stub,
    );
    expect(okCsrfHeader.status).toBe(200);
    expect(syncNow).toHaveBeenCalledTimes(1);

    // Mutating cookie request WITH matching same-origin Origin succeeds
    const okOrigin = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sync", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
          Origin: "https://alice.mcpfs.xyz",
        },
      }),
      {},
      () => stub,
    );
    expect(okOrigin.status).toBe(200);
    expect(syncNow).toHaveBeenCalledTimes(2);

    // POST /api/auth/logout revokes session and clears cookie
    const logoutRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/auth/logout", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
          "X-Requested-With": "mcpfs-web",
        },
      }),
      {},
      () => stub,
    );
    expect(logoutRes.status).toBe(200);
    expect(revokeSession).toHaveBeenCalledWith("web-1");
    expect(logoutRes.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");
  });

  it("blocks scoped device tokens from web-handoff and /api/sessions", async () => {
    const scopedToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "scoped-1",
        deviceName: "sandbox",
        userId: "alice",
        allowedServers: ["linear"],
      })),
    });

    const handoffRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/auth/web-handoff", {
        method: "POST",
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(handoffRes.status).toBe(403);

    const sessionsRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(sessionsRes.status).toBe(403);
  });

  it("renders /apps sign-in view unauthenticated and dashboard view authenticated with curated catalog", async () => {
    const webToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === webToken ? { deviceId: "web-1", deviceName: "Web browser", userId: "alice" } : null,
      ),
    });

    // Unauthenticated /apps redirects 302 to /auth/login?next=/apps (preserving query string)
    const anonAppsRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/apps?tab=devices"),
      {},
      () => stub,
    );
    expect(anonAppsRes.status).toBe(302);
    expect(anonAppsRes.headers.get("Location")).toBe("/auth/login?next=%2Fapps%3Ftab%3Ddevices");
    expect(anonAppsRes.headers.get("Cache-Control")).toBe("no-store");

    // Unauthenticated /auth/login renders sign-in HTML and preserves safe ?next= (rejecting open redirects)
    const loginRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/auth/login?next=%2Foauth%2Fauthorize%3Fclient_id%3Dc1"),
      {},
      () => stub,
    );
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("Content-Type")).toContain("text/html");
    expect(loginRes.headers.get("Cache-Control")).toBe("no-store");
    const loginHtml = await loginRes.text();
    expect(loginHtml).toContain("Sign in / Get started");
    expect(loginHtml).toContain("/oauth/authorize?client_id=c1");

    // Brand-new user magic link /auth/login?claim=...&suggested=... opens inline username chooser
    const claimLoginRes = await handleWorkerRequest(
      new Request(
        "https://mcpfs.xyz/auth/login?claim=claim-tok-1&suggested=alice&next=%2Fapps%3Ftab%3Ddevices",
      ),
      {},
      () => stub,
    );
    expect(claimLoginRes.status).toBe(200);
    const claimHtml = await claimLoginRes.text();
    expect(claimHtml).toContain('"claimToken":"claim-tok-1"');
    expect(claimHtml).toContain('"suggestedUsername":"alice"');
    expect(claimHtml).toContain('"returnTo":"/apps?tab=devices"');
    expect(claimHtml).toContain("Choose your username");
    expect(claimHtml).toContain(".mcpfs.xyz");

    // Open redirect attempt on /auth/login?next=https://evil.com falls back to /apps
    const evilNextRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/auth/login?next=https://evil.com"),
      {},
      () => stub,
    );
    expect(evilNextRes.status).toBe(200);
    const evilHtml = await evilNextRes.text();
    expect(evilHtml).toContain('"returnTo":"/apps"');
    expect(evilHtml).not.toContain("evil.com");

    // Already signed in on /auth/login redirects 302 to next (default /apps)
    const authedLoginRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/auth/login?next=%2Foauth%2Fauthorize%3Fclient_id%3Dc1", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(authedLoginRes.status).toBe(302);
    expect(authedLoginRes.headers.get("Location")).toBe("/oauth/authorize?client_id=c1");
    expect(authedLoginRes.headers.get("Cache-Control")).toBe("no-store");

    const authedLoginDefault = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/auth/login", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(authedLoginDefault.status).toBe(302);
    expect(authedLoginDefault.headers.get("Location")).toBe("/apps");

    // Authenticated on <username>.mcpfs.xyz/apps renders dashboard + personal MCP URL + all curated apps
    const authedRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/apps", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(authedRes.status).toBe(200);
    const csp = authedRes.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("https://ui-sdk.dev");
    const authedHtml = await authedRes.text();
    expect(authedHtml).toContain('"authenticated":true');
    expect(authedHtml).toContain('"username":"alice"');
    expect(authedHtml).toContain('src="https://ui-sdk.dev/web@0.js"');
    expect(authedHtml).toContain("@layer ui-sdk;");
    expect(authedHtml).toContain("<ui-tabs");
    expect(authedHtml).toContain("<ui-tabs-indicator>");
    expect(authedHtml).toContain("<ui-drawer");
    expect(authedHtml).toContain("<ui-dialog");
    expect(authedHtml).toContain("<ui-collapsible");
    expect(authedHtml).toContain("<ui-menu");
    expect(authedHtml).toContain("<ui-menu-separator>");
    expect(authedHtml).toContain("Onboard your agent");
    expect(authedHtml).toContain("npx mcpfs-cli setup");
    expect(authedHtml).toContain("Add custom MCP");
    expect(authedHtml).toContain("Sync tools");
    expect(authedHtml).not.toContain('id="sync-all-btn"');
    expect(authedHtml).not.toContain('id="open-custom-btn"');
    expect(authedHtml).not.toContain('id="sign-out-btn"');
    expect(authedHtml).toContain("--ease-smooth-out");
    expect(authedHtml).toContain("prefers-reduced-motion");
    expect(authedHtml).toContain("https://alice.mcpfs.xyz/mcp");
    expect(authedHtml).toContain("apps-layout");
    expect(authedHtml).toContain("apps-sidebar");
    expect(authedHtml).toContain("apps-grid");
    expect(authedHtml).toContain("Add another account / profile");
    expect(authedHtml).toContain('"label":"Developer"');
    expect(authedHtml).toContain('"label":"Productivity"');
    expect(authedHtml).toContain('"label":"Design"');
    expect(authedHtml).toContain('"label":"AI \\u0026 Data"');
    for (const app of CURATED_MCP_APPS) {
      expect(authedHtml).toContain(`"name":"${app.name}"`);
    }
  });

  it("normalizes upstream MCP URLs for multi-connection grouping, suggests aliases, and serves /api/servers/:name/tools", async () => {
    expect(normalizeMcpUrl("https://MCP.CLOUDFLARE.COM:443/mcp/")).toBe("https://mcp.cloudflare.com/mcp");
    expect(findCuratedAppByUrl("https://api.githubcopilot.com/mcp")?.id).toBe("github");
    expect(findCuratedAppByUrl("https://api.githubcopilot.com/mcp/")?.id).toBe("github");
    expect(findCuratedAppByUrl("https://custom.example.com/mcp")).toBeNull();

    expect(suggestNextConnectionAlias("linear", [])).toBe("linear");
    expect(suggestNextConnectionAlias("linear", ["linear"])).toBe("linear-work");
    expect(suggestNextConnectionAlias("linear", ["linear", "linear-work"])).toBe("linear-2");
    expect(suggestNextConnectionAlias("linear", ["linear", "linear-work", "linear-2"])).toBe("linear-3");

    const webToken = generateDeviceToken("alice");
    const scopedToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === webToken
          ? { deviceId: "web-1", deviceName: "Web browser", userId: "alice" }
          : tok === scopedToken
            ? { deviceId: "scoped-1", deviceName: "sandbox", userId: "alice", allowedServers: ["cf"] }
            : null,
      ),
      queryToolCatalog: vi.fn(async (_userId, _query, _origin, scopedServers) => ({
        ok: true as const,
        value: {
          totalMatches: 1,
          tools: [
            {
              server: scopedServers?.[0] ?? "cf",
              tool: "list_zones",
              description: "List Cloudflare DNS zones",
            },
          ],
        },
      })),
    });

    const toolsRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/servers/cf-work/tools", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(toolsRes.status).toBe(200);
    expect(await toolsRes.json()).toEqual({
      server: "cf-work",
      total: 1,
      tools: [
        {
          name: "list_zones",
          description: "List Cloudflare DNS zones",
        },
      ],
    });

    // Scoped device cannot inspect tools of disallowed server
    const blockedRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/servers/cf-work/tools", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(blockedRes.status).toBe(403);
  });

  it("supports direct browser email sign-in via /api/auth/start (web: true) and /auth/click", async () => {
    const sentEmails: AuthEmailMessage[] = [];
    const webToken = generateDeviceToken("alice");
    const dirStub = makeDirectoryStub({
      createChallenge: vi.fn(async (email) => ({
        ok: true as const,
        value: { email, code: "654321", expiresInSeconds: 600 },
      })),
      verifyChallenge: vi.fn(async () => ({
        ok: true as const,
        value: { status: "existing_user" as const, email: "alice@example.com", username: "alice" },
      })),
    });
    const acctStub = makeStub({
      login: vi.fn(async (userId, deviceName, _ttl, _allowed, kind) => {
        expect(kind).toBe("web");
        return {
          ok: true as const,
          value: {
            userId,
            deviceId: "web-email-1",
            deviceName,
            token: webToken,
            expiresAt: "2026-07-01T00:00:00.000Z",
          },
        };
      }),
    });

    const startRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice@example.com", web: true }),
      }),
      {},
      () => acctStub,
      {
        resolveDirectoryStub: () => dirStub,
        emailSender: {
          send: async (msg) => {
            sentEmails.push(msg);
          },
        },
      },
    );
    expect(startRes.status).toBe(200);
    expect(sentEmails.length).toBe(1);
    const text = sentEmails[0]?.text ?? "";
    expect(text).toContain("/auth/click?email=alice%40example.com&code=654321");

    const clickRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/auth/click?email=alice%40example.com&code=654321"),
      {},
      () => acctStub,
      { resolveDirectoryStub: () => dirStub },
    );
    expect(clickRes.status).toBe(302);
    expect(clickRes.headers.get("Location")).toBe("/apps");
    expect(clickRes.headers.get("Set-Cookie") ?? "").toContain(`${SESSION_COOKIE_NAME}=${webToken}`);
  });

  it("handles brand-new user magic-link -> /auth/login inline username claim -> <username>.mcpfs.xyz/apps", async () => {
    const handoffToken = generateWebHandoffToken("newuser");
    const webToken = generateDeviceToken("newuser");
    const dirStub = makeDirectoryStub({
      verifyChallenge: vi.fn(async () => ({
        ok: true as const,
        value: {
          status: "needs_username" as const,
          email: "new@example.com",
          claimToken: "claim-new-123",
          suggestedUsername: "newuser",
        },
      })),
      claimUsername: vi.fn(async (claimToken, username) => {
        expect(claimToken).toBe("claim-new-123");
        expect(username).toBe("newuser");
        return { ok: true as const, value: { email: "new@example.com", username: "newuser" } };
      }),
    });
    const acctStub = makeStub({
      webHandoff: vi.fn(async (userId, action) => {
        if (action.mode === "create") {
          return {
            ok: true as const,
            value: {
              webLoginUrl: `https://${userId}.mcpfs.xyz/auth/session?t=${encodeURIComponent(handoffToken)}`,
              expiresAt: "2026-06-01T00:01:00.000Z",
            },
          };
        }
        return {
          ok: true as const,
          value: {
            userId,
            deviceId: "web-new-1",
            deviceName: "Web browser",
            token: webToken,
            expiresAt: "2026-07-01T00:00:00.000Z",
          },
        };
      }),
    });

    // 1. Clicking email link on apex redirects to /auth/login?claim=...&suggested=...
    const clickRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/auth/click?email=new%40example.com&code=112233"),
      {},
      () => acctStub,
      { resolveDirectoryStub: () => dirStub },
    );
    expect(clickRes.status).toBe(302);
    expect(clickRes.headers.get("Location")).toBe(
      "/auth/login?claim=claim-new-123&suggested=newuser",
    );

    // 2. Submitting username claim from /auth/login returns handoff redirect to https://newuser.mcpfs.xyz/auth/session?t=...
    const claimRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/auth/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          claimToken: "claim-new-123",
          username: "newuser",
          web: true,
          returnTo: "/apps",
        }),
      }),
      {},
      () => acctStub,
      { resolveDirectoryStub: () => dirStub },
    );
    expect(claimRes.status).toBe(200);
    const claimBody = await claimRes.json();
    expect(claimBody).toMatchObject({
      status: "authenticated",
      username: "newuser",
      redirectUrl: `https://newuser.mcpfs.xyz/auth/session?t=${encodeURIComponent(handoffToken)}`,
    });

    // 3. Redeeming handoff on newuser.mcpfs.xyz sets HttpOnly cookie and lands on /apps
    const redeemRes = await handleWorkerRequest(
      new Request(`https://newuser.mcpfs.xyz/auth/session?t=${encodeURIComponent(handoffToken)}`),
      {},
      () => acctStub,
    );
    expect(redeemRes.status).toBe(302);
    expect(redeemRes.headers.get("Location")).toBe("/apps");
    expect(redeemRes.headers.get("Set-Cookie") ?? "").toContain(`${SESSION_COOKIE_NAME}=${webToken}`);
  });

  it("redirects /auth/mcp/callback back to /apps?connected=<name> when returnTo is /apps", async () => {
    const flowToken = generateOAuthFlowToken("alice");
    const flowHash = await sha256Hex(flowToken);
    const cookieNonce = "nonce-apps-callback-test";
    const nonceHash = await sha256Hex(cookieNonce);
    const masterKey = resolveMasterKeyMaterial("test-master-key-apps", "alice.mcpfs.xyz");
    const sealedState = await sealFlowState(
      {
        v: 1,
        accountId: "alice",
        serverName: "linear",
        flowHash,
        nonceHash,
        exp: Date.now() + 60_000,
      },
      masterKey,
    );

    const stub = makeStub({
      completeOAuthFlow: vi.fn(async () => ({
        ok: true as const,
        value: {
          serverName: "linear",
          generation: 1,
          toolsCount: 7,
          returnTo: "/apps",
        },
      })),
    });

    const cbRes = await handleWorkerRequest(
      new Request(
        `https://alice.mcpfs.xyz/auth/mcp/callback?code=auth-code&state=${encodeURIComponent(sealedState)}`,
        { headers: { Cookie: `${OAUTH_FLOW_COOKIE_NAME}=${cookieNonce}` } },
      ),
      { MCPFS_MASTER_KEY: "test-master-key-apps" },
      () => stub,
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("Location")).toBe("/apps?connected=linear");
    expect(cbRes.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");
  });
});
