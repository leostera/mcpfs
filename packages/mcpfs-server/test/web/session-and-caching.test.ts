import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  ensureAccountSchema,
  renewWebSessionIfExpiringSoon,
  type SqlExecLike,
} from "../../src/account/store";
import {
  ACCOUNT_HINT_COOKIE_NAME,
  applyThemeCookieToHtml,
  parseAccountHintCookie,
  SESSION_COOKIE_NAME,
  THEME_COOKIE_NAME,
  WEB_SESSION_RENEW_THRESHOLD_MS,
  WEB_SESSION_TTL_SECONDS,
} from "../../src/account/web-auth";
import { handleWorkerRequest, type AccountStub } from "../../src/index";
import type { EdgeCache } from "../../src/routes/cdn";
import { generateDeviceToken } from "../../src/secrets";
import { isRecord } from "../../src/types";
import { decideMeNavigation, loadMeWithRetry } from "../../web/me-loader";
import { clearSwrCache, createSwrSlot } from "../../web/swr-cache";
import {
  buildThemeCookieString,
  parseThemePreference,
  resolveTheme,
} from "../../web/theme-core";

function createMemoryEdgeCache(): {
  readonly cache: EdgeCache;
  readonly keys: string[];
  readonly waitUntil: (p: Promise<unknown>) => void;
  readonly flush: () => Promise<void>;
} {
  const store = new Map<string, Response>();
  const keys: string[] = [];
  const pending: Promise<unknown>[] = [];
  return {
    cache: {
      async match(request: Request): Promise<Response | undefined> {
        const hit = store.get(request.url);
        return hit ? hit.clone() : undefined;
      },
      async put(request: Request, response: Response): Promise<void> {
        keys.push(request.url);
        store.set(request.url, response.clone());
      },
    },
    keys,
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    async flush() {
      await Promise.all(pending.splice(0));
    },
  };
}

function toSqliteParam(v: SqlStorageValue): string | number | Uint8Array | null {
  if (v === null) return null;
  if (typeof v === "string" || typeof v === "number") return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return String(v);
}

function isRecordOfSqlValues(value: unknown): value is Record<string, SqlStorageValue> {
  return isRecord(value);
}

function createRealSqliteSql(): SqlExecLike {
  const db = new DatabaseSync(":memory:");
  const sql: SqlExecLike = {
    exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): T[] } {
      const trimmed = query.trim();
      const upper = trimmed.toUpperCase();
      if (bindings.length === 0 && !upper.startsWith("SELECT") && !upper.includes("RETURNING")) {
        db.exec(trimmed);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(trimmed);
      const params = bindings.map((b) =>
        b === null || typeof b === "string" || typeof b === "number" || b instanceof ArrayBuffer
          ? toSqliteParam(b)
          : null,
      );
      const rawRows: unknown[] =
        upper.startsWith("SELECT") || upper.includes("RETURNING")
          ? stmt.all(...params)
          : (stmt.run(...params), []);
      const rows: T[] = [];
      for (const r of rawRows) {
        if (isRecordOfSqlValues(r)) {
          const plain: Record<string, SqlStorageValue> = {};
          for (const [k, v] of Object.entries(r)) {
            plain[k] = v;
          }
          rows.push(Object.assign(Object.create(null), plain));
        }
      }
      return { toArray: () => rows };
    },
  };
  ensureAccountSchema(sql);
  return sql;
}

function makeMinimalStub(overrides: Partial<AccountStub> = {}): AccountStub {
  const unimplemented = () => {
    throw new Error("Unexpected AccountStub call");
  };
  return {
    login: unimplemented,
    verifyDeviceToken: vi.fn(async () => null),
    listSessions: vi.fn(async () => ({ sessions: [] })),
    mcpOAuthCode: unimplemented,
    webHandoff: unimplemented,
    revokeSession: vi.fn(async (deviceId: string) => ({
      ok: true as const,
      value: { revoked: true as const, deviceId },
    })),
    revokeAllSessions: vi.fn(async () => ({ revoked: 0 })),
    bootstrap: unimplemented,
    listServers: vi.fn(async () => ({ servers: [], lastSync: null })),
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
    listWorkspaces: vi.fn(async () => ({ ok: true as const, value: [] })),
    ensureWorkspace: unimplemented,
    deleteWorkspace: unimplemented,
    repoFiles: unimplemented,
    agents: vi.fn(async () => ({ ok: true as const, value: { agents: [] } })),
    providers: vi.fn(async () => ({ ok: true as const, value: { providers: [] } })),
    invokeTool: unimplemented,
    listAuditCalls: vi.fn(async () => ({ calls: [] })),
    getAuditCall: unimplemented,
    queryToolCatalog: unimplemented,
    ...overrides,
  };
}

describe("session persistence, apex hint redirect, and edge caching", () => {
  it("caches GET /api/catalog with ETag, 304, page normalization, and caches.default HIT/MISS", async () => {
    const edge = createMemoryEdgeCache();
    const resolve = () => makeMinimalStub();

    const miss = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/catalog?category=developer&page=2&limit=10"),
      {},
      resolve,
      { cache: edge.cache, waitUntil: edge.waitUntil },
    );
    await edge.flush();
    expect(miss.status).toBe(200);
    expect(miss.headers.get("Cache-Control")).toBe(
      "public, max-age=300, s-maxage=86400, stale-while-revalidate=3600",
    );
    expect(miss.headers.get("X-Cache")).toBe("MISS");
    const etag = miss.headers.get("ETag") ?? "";
    expect(etag.length).toBeGreaterThan(0);
    const firstBody: unknown = await miss.json();
    expect(isRecord(firstBody) ? firstBody.offset : null).toBe(10);
    expect(isRecord(firstBody) ? firstBody.limit : null).toBe(10);

    // Equivalent offset=10 query hits the exact same normalized cache entry
    const hit = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/catalog?category=developer&offset=10&limit=10"),
      {},
      resolve,
      { cache: edge.cache, waitUntil: edge.waitUntil },
    );
    expect(hit.status).toBe(200);
    expect(hit.headers.get("X-Cache")).toBe("HIT");
    expect(hit.headers.get("ETag")).toBe(etag);

    // If-None-Match returns 304 without body
    const notModified = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/catalog?category=developer&offset=10&limit=10", {
        headers: { "If-None-Match": etag },
      }),
      {},
      resolve,
      { cache: edge.cache, waitUntil: edge.waitUntil },
    );
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe("");
  });

  it("caches public discovery endpoints, GET /mcp HTML info page, and /favicon.svg in caches.default", async () => {
    const edge = createMemoryEdgeCache();
    const resolve = () => makeMinimalStub();

    const endpoints: ReadonlyArray<readonly [string, Record<string, string>]> = [
      ["https://leostera.mcpfs.xyz/.well-known/oauth-protected-resource", {}],
      ["https://leostera.mcpfs.xyz/.well-known/oauth-authorization-server", {}],
      ["https://leostera.mcpfs.xyz/mcp", { Accept: "text/html" }],
      ["https://leostera.mcpfs.xyz/favicon.svg", {}],
    ];

    for (const [url, headers] of endpoints) {
      const r1 = await handleWorkerRequest(new Request(url, { headers }), {}, resolve, {
        cache: edge.cache,
        waitUntil: edge.waitUntil,
      });
      await edge.flush();
      expect(r1.status).toBe(200);
      expect(r1.headers.get("Cache-Control")).toContain("public,");
      expect(r1.headers.get("Cache-Control")).toContain("stale-while-revalidate=");
      expect(r1.headers.get("ETag")).toBeTruthy();
      expect(r1.headers.get("X-Cache")).toBe("MISS");

      const r2 = await handleWorkerRequest(new Request(url, { headers }), {}, resolve, {
        cache: edge.cache,
        waitUntil: edge.waitUntil,
      });
      expect(r2.status).toBe(200);
      expect(r2.headers.get("X-Cache")).toBe("HIT");
    }
  });

  it("never caches private authenticated endpoints in caches.default and enforces private, no-store", async () => {
    const edge = createMemoryEdgeCache();
    const token = generateDeviceToken("leostera");
    const stub = makeMinimalStub({
      verifyDeviceToken: vi.fn(async () => ({
        userId: "leostera",
        deviceId: "dev-web-1",
        deviceName: "Web browser",
      })),
    });

    const privatePaths = [
      "/api/me",
      "/api/servers",
      "/api/sessions",
      "/api/audit",
      "/api/workspaces",
      "/api/agents",
      "/api/providers",
    ];
    for (const path of privatePaths) {
      const res = await handleWorkerRequest(
        new Request(`https://leostera.mcpfs.xyz${path}`, {
          headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` },
        }),
        {},
        () => stub,
        { cache: edge.cache, waitUntil: edge.waitUntil },
      );
      await edge.flush();
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    }
    expect(edge.keys).toEqual([]);
  });

  it("redirects apex requests with a valid mcpfs_account hint cookie and rejects malformed/injected values", async () => {
    const resolve = () => makeMinimalStub();

    // Valid hint on apex / -> https://leostera.mcpfs.xyz/mcp_servers
    const rootRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/", {
        headers: {
          Accept: "text/html",
          Cookie: `${ACCOUNT_HINT_COOKIE_NAME}=leostera`,
        },
      }),
      {},
      resolve,
    );
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get("Location")).toBe("https://leostera.mcpfs.xyz/mcp_servers");

    // Valid hint on apex /workspaces -> preserves path
    const wsRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/workspaces", {
        headers: { Cookie: `${ACCOUNT_HINT_COOKIE_NAME}=leostera` },
      }),
      {},
      resolve,
    );
    expect(wsRes.status).toBe(302);
    expect(wsRes.headers.get("Location")).toBe("https://leostera.mcpfs.xyz/workspaces");

    // Valid hint on apex /auth/login?next=/activity -> redirects to subdomain /activity
    const loginRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/auth/login?next=%2Factivity", {
        headers: { Cookie: `${ACCOUNT_HINT_COOKIE_NAME}=leostera` },
      }),
      {},
      resolve,
    );
    expect(loginRes.status).toBe(302);
    expect(loginRes.headers.get("Location")).toBe("https://leostera.mcpfs.xyz/activity");

    // ?switch=1 opts out of redirect so user can sign into another account
    const switchRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/auth/login?switch=1", {
        headers: { Cookie: `${ACCOUNT_HINT_COOKIE_NAME}=leostera` },
      }),
      {},
      resolve,
    );
    expect(switchRes.status).toBe(200);

    // Malformed / open-redirect / reserved / CRLF values are rejected cleanly
    expect(parseAccountHintCookie("leostera\r\nX-Injected: 1")).toBeNull();
    for (const bad of [
      "evil.com",
      "leostera.evil.com",
      "../admin",
      "leostera%0d%0aX-Injected:1",
      "www",
      "cdn",
      "UPPERCASE",
      "a",
    ]) {
      expect(parseAccountHintCookie(bad)).toBeNull();
      const res = await handleWorkerRequest(
        new Request("https://mcpfs.xyz/", {
          headers: {
            Accept: "text/html",
            Cookie: `${ACCOUNT_HINT_COOKIE_NAME}=${bad}`,
          },
        }),
        {},
        resolve,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(res.headers.get("Location")).toBeNull();
    }

    // Explicit logout clears both mcpfs_session and mcpfs_account
    const logoutToken = generateDeviceToken("leostera");
    const logoutStub = makeMinimalStub({
      verifyDeviceToken: vi.fn(async () => ({
        userId: "leostera",
        deviceId: "dev-web-1",
        deviceName: "Web browser",
      })),
    });
    const logoutRes = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/auth/logout", {
        method: "POST",
        headers: {
          Origin: "https://leostera.mcpfs.xyz",
          Cookie: `${SESSION_COOKIE_NAME}=${logoutToken}`,
        },
      }),
      {},
      () => logoutStub,
    );
    expect(logoutRes.status).toBe(200);
    const setCookies = logoutRes.headers.getSetCookie();
    expect(setCookies.some((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`) && c.includes("Max-Age=0"))).toBe(true);
    expect(
      setCookies.some(
        (c) =>
          c.startsWith(`${ACCOUNT_HINT_COOKIE_NAME}=`) &&
          c.includes("Domain=.mcpfs.xyz") &&
          c.includes("Max-Age=0"),
      ),
    ).toBe(true);
  });

  it("renews expiring web sessions (<15d remaining) in SQLite and refreshes cookies on GET /api/me", async () => {
    const sql = createRealSqliteSql();
    const nowMs = 1_750_000_000_000;
    const expiringSoonMs = nowMs + WEB_SESSION_RENEW_THRESHOLD_MS - 60_000;
    const plentyLeftMs = nowMs + WEB_SESSION_RENEW_THRESHOLD_MS + 60_000;

    sql.exec(
      `INSERT INTO device_sessions (device_id, device_name, token_hash, created_at, expires_at_ms, kind)
       VALUES (?, ?, ?, ?, ?, ?)`,
      "dev-web-soon",
      "Web browser",
      "h1",
      new Date(nowMs).toISOString(),
      expiringSoonMs,
      "web",
    );
    sql.exec(
      `INSERT INTO device_sessions (device_id, device_name, token_hash, created_at, expires_at_ms, kind)
       VALUES (?, ?, ?, ?, ?, ?)`,
      "dev-web-fresh",
      "Web browser",
      "h2",
      new Date(nowMs).toISOString(),
      plentyLeftMs,
      "web",
    );
    sql.exec(
      `INSERT INTO device_sessions (device_id, device_name, token_hash, created_at, expires_at_ms, kind)
       VALUES (?, ?, ?, ?, ?, ?)`,
      "dev-cli-soon",
      "Laptop",
      "h3",
      new Date(nowMs).toISOString(),
      expiringSoonMs,
      "cli",
    );

    const renewed = renewWebSessionIfExpiringSoon(sql, "dev-web-soon", "web", expiringSoonMs, nowMs);
    expect(renewed).toBe(nowMs + WEB_SESSION_TTL_SECONDS * 1000);
    const updatedRow = sql
      .exec<{ expires_at_ms: number }>(
        `SELECT expires_at_ms FROM device_sessions WHERE device_id = ?`,
        "dev-web-soon",
      )
      .toArray()[0];
    expect(updatedRow?.expires_at_ms).toBe(nowMs + WEB_SESSION_TTL_SECONDS * 1000);

    expect(renewWebSessionIfExpiringSoon(sql, "dev-web-fresh", "web", plentyLeftMs, nowMs)).toBeNull();
    expect(renewWebSessionIfExpiringSoon(sql, "dev-cli-soon", "cli", expiringSoonMs, nowMs)).toBeNull();

    const token = generateDeviceToken("leostera");
    const stub = makeMinimalStub({
      verifyDeviceToken: vi.fn(async () => ({
        userId: "leostera",
        deviceId: "dev-web-soon",
        deviceName: "Web browser",
        renewedExpiresAtMs: nowMs + WEB_SESSION_TTL_SECONDS * 1000,
      })),
    });
    const meRes = await handleWorkerRequest(
      new Request("https://leostera.mcpfs.xyz/api/me", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` },
      }),
      {},
      () => stub,
    );
    expect(meRes.status).toBe(200);
    const setCookies = meRes.headers.getSetCookie();
    expect(setCookies.some((c) => c.startsWith(`${SESSION_COOKIE_NAME}=${token}`))).toBe(true);
    expect(
      setCookies.some(
        (c) =>
          c.startsWith(`${ACCOUNT_HINT_COOKIE_NAME}=leostera`) &&
          c.includes("Domain=.mcpfs.xyz"),
      ),
    ).toBe(true);
  });

  it("retries /api/me on transient network/5xx errors and never redirects to /auth/login when unreachable", async () => {
    const delays: number[] = [];
    const sleep = async (ms: number) => {
      delays.push(ms);
    };

    let attempts = 0;
    const unreachableOutcome = await loadMeWithRetry("/workspaces", {
      sleep,
      fetchMe: async () => {
        attempts += 1;
        throw new TypeError("Load failed");
      },
    });
    expect(attempts).toBe(3);
    expect(delays).toEqual([300, 900]);
    expect(unreachableOutcome.kind).toBe("unreachable");
    expect(
      decideMeNavigation(unreachableOutcome, {
        isLoginRoute: false,
        nextPath: "/workspaces",
        alreadyAuthenticated: false,
      }),
    ).toEqual({ action: "show-retry", message: "Load failed" });
    expect(
      decideMeNavigation(unreachableOutcome, {
        isLoginRoute: false,
        nextPath: "/workspaces",
        alreadyAuthenticated: true,
      }),
    ).toEqual({ action: "keep-session" });

    let flakyAttempts = 0;
    const recoveredOutcome = await loadMeWithRetry("/mcp_servers", {
      sleep: async () => {},
      fetchMe: async () => {
        flakyAttempts += 1;
        if (flakyAttempts === 1) {
          throw Object.assign(new Error("Service Unavailable"), { status: 503 });
        }
        return {
          authenticated: true,
          username: "leostera",
          deviceId: "dev-1",
          accountUrl: "https://leostera.mcpfs.xyz",
          mcpUrl: "https://leostera.mcpfs.xyz/mcp",
        };
      },
    });
    expect(flakyAttempts).toBe(2);
    expect(recoveredOutcome.kind).toBe("authenticated");

    let unauthAttempts = 0;
    const unauthOutcome = await loadMeWithRetry("/settings", {
      sleep: async () => {},
      fetchMe: async () => {
        unauthAttempts += 1;
        return { authenticated: false };
      },
    });
    expect(unauthAttempts).toBe(1);
    expect(unauthOutcome).toEqual({ kind: "unauthenticated" });
    expect(
      decideMeNavigation(unauthOutcome, {
        isLoginRoute: false,
        nextPath: "/settings",
        alreadyAuthenticated: true,
      }),
    ).toEqual({ action: "redirect-login", to: "/auth/login?next=%2Fsettings" });

    const testSlot = createSwrSlot<readonly { readonly name: string }[]>();
    testSlot.set([{ name: "linear" }]);
    expect(testSlot.get()).toEqual([{ name: "linear" }]);
    clearSwrCache();
    expect(testSlot.get()).toBeUndefined();
  });

  it("resolves theme preference, builds mcpfs_theme cookies, and applies cookie theme to server-rendered HTML", async () => {
    expect(parseThemePreference("dark")).toBe("dark");
    expect(parseThemePreference("light")).toBe("light");
    expect(parseThemePreference("system")).toBe("system");
    expect(parseThemePreference("bogus")).toBe("system");

    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");

    expect(buildThemeCookieString("dark", "leostera.mcpfs.xyz", true)).toContain(
      `${THEME_COOKIE_NAME}=dark; Path=/; Max-Age=31536000; SameSite=Lax; Domain=.mcpfs.xyz; Secure`,
    );
    expect(buildThemeCookieString("system", "leostera.mcpfs.xyz", true)).toContain(
      `${THEME_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax; Domain=.mcpfs.xyz; Secure`,
    );
    expect(buildThemeCookieString("light", "127.0.0.1", false)).toBe(
      `${THEME_COOKIE_NAME}=light; Path=/; Max-Age=31536000; SameSite=Lax`,
    );

    expect(applyThemeCookieToHtml('<!doctype html><html lang="en"></html>', "dark")).toContain(
      '<html lang="en" data-theme="dark">',
    );
    expect(applyThemeCookieToHtml('<!doctype html><html lang="en"></html>', "evil")).toBe(
      '<!doctype html><html lang="en"></html>',
    );

    const clickRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/auth/click?code=482913", {
        headers: { Cookie: `${THEME_COOKIE_NAME}=dark` },
      }),
      {},
      () => makeMinimalStub(),
    );
    expect(clickRes.status).toBe(200);
    expect(await clickRes.text()).toContain('<html lang="en" data-theme="dark">');
  });
});
