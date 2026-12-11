import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  createApiTokenInSql,
  deleteSavedQueryInSql,
  ensureAdminSchema,
  issueAdminOtpInSql,
  listApiTokensInSql,
  listSavedQueriesInSql,
  readCachedDashboardInSql,
  revokeAdminSessionInSql,
  revokeApiTokenInSql,
  saveQueryInSql,
  validateAdminSessionInSql,
  validateApiTokenInSql,
  verifyAdminOtpInSql,
  writeCachedDashboardInSql,
  type SqlStorageLike,
} from "../src/admin-store.ts";
import {
  emptyAnalyticsDashboard,
  fetchAnalyticsDashboard,
  runAnalyticsSqlBinding,
  validateReadOnlyAnalyticsSql,
} from "../src/analytics.ts";
import { createAdminApp } from "../src/app.ts";
import type {
  AdminStub,
  AdminWorkerEnv,
  NamedNamespace,
  WaitlistLeadRecord,
  WaitlistStub,
} from "../src/types.ts";

function toSqliteBindings(values: readonly unknown[]): Array<string | number | boolean | null> {
  return values.map((val) => {
    if (
      typeof val === "string" ||
      typeof val === "number" ||
      typeof val === "boolean" ||
      val === null
    ) {
      return val;
    }
    return String(val);
  });
}

function makeTestSql(): SqlStorageLike {
  const db = new Database(":memory:");
  return {
    exec(query: string, ...bindings: unknown[]) {
      const normalized = query.trim();
      if (normalized.includes(";") && normalized.toUpperCase().startsWith("CREATE TABLE")) {
        db.exec(normalized);
        return { toArray: () => [] };
      }
      const stmt = db.query(normalized);
      const upper = normalized.toUpperCase();
      const params = toSqliteBindings(bindings);
      if (upper.startsWith("SELECT")) {
        const rows = stmt.all(...params);
        const mapped = rows.map((row) =>
          typeof row === "object" && row !== null ? Object.fromEntries(Object.entries(row)) : {},
        );
        return { toArray: () => mapped };
      }
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };
}

function makeNamespace<T>(stub: T): NamedNamespace<T> {
  const fakeId: DurableObjectId = {
    name: "global",
    toString: () => "global",
    equals: () => true,
  };
  return {
    idFromName(_name: string) {
      return fakeId;
    },
    get() {
      return stub;
    },
  };
}

function makeTestEnv(opts?: { readonly apiToken?: string; readonly adminEmails?: string }): {
  readonly env: AdminWorkerEnv;
  readonly sentEmails: Array<{
    readonly to: string;
    readonly subject: string;
    readonly text: string;
  }>;
  readonly leads: WaitlistLeadRecord[];
} {
  const sql = makeTestSql();
  ensureAdminSchema(sql);

  const sentEmails: Array<{
    readonly to: string;
    readonly subject: string;
    readonly text: string;
  }> = [];
  const leads: WaitlistLeadRecord[] = [
    {
      email: "alice@example.com",
      status: "waitlisted",
      source: "web",
      desiredUsername: "alice",
      attempts: 1,
      createdAt: 1765414800000,
      updatedAt: 1765414800000,
      admittedAt: null,
      waitlistEmailSentAt: null,
    },
  ];

  const adminStub: AdminStub = {
    issueOtp: (email) => issueAdminOtpInSql(sql, email),
    verifyOtp: (email, code) => verifyAdminOtpInSql(sql, email, code),
    validateSession: (token) => validateAdminSessionInSql(sql, token),
    revokeSession: (token) => revokeAdminSessionInSql(sql, token),
    getDashboard: async (window) => {
      const cached = readCachedDashboardInSql(sql, window);
      if (cached) return cached;
      const fresh = {
        ...emptyAnalyticsDashboard(window, true, null),
        summary: [{ event: "account_created", total: 4 }],
      };
      writeCachedDashboardInSql(sql, fresh);
      return fresh;
    },
    runSql: async (query) => {
      const checked = validateReadOnlyAnalyticsSql(query);
      if (!checked.ok) return { ok: false, status: 400, error: checked.error };
      return {
        ok: true,
        value: {
          columns: ["event", "total"],
          rows: [{ event: "account_created", total: 4 }],
          rowCount: 1,
          durationMs: 12,
          sql: checked.sql,
        },
      };
    },
    listSavedQueries: async () => listSavedQueriesInSql(sql),
    saveQuery: async (name, query) => saveQueryInSql(sql, name, query),
    deleteSavedQuery: async (id) => deleteSavedQueryInSql(sql, id),
    createApiToken: (name, createdBy) => createApiTokenInSql(sql, name, createdBy),
    listApiTokens: async () => listApiTokensInSql(sql),
    revokeApiToken: async (id) => revokeApiTokenInSql(sql, id),
    validateApiToken: (token) => validateApiTokenInSql(sql, token),
  };

  const waitlistStub: WaitlistStub = {
    getStats: async () => ({
      ok: true,
      value: {
        totalAdmitted: leads.filter((l) => l.status === "admitted").length,
        totalWaitlisted: leads.filter((l) => l.status === "waitlisted").length,
        currentHourAdmitted: 2,
        currentHourBucket: "2026-12-11T04",
        keystone: { shardCount: 1, totalRows: 3, totalLiveBytes: 256, totalRps: 0 },
      },
    }),
    listLeads: async (filter) => ({
      ok: true,
      value: filter?.status ? leads.filter((l) => l.status === filter.status) : leads,
    }),
    admitEmails: async (emails) => {
      let count = 0;
      for (const email of emails) {
        const idx = leads.findIndex((l) => l.email === email);
        if (idx >= 0) {
          const prev = leads[idx];
          if (prev) {
            leads[idx] = { ...prev, status: "admitted" };
            count += 1;
          }
        }
      }
      return { ok: true, value: { admitted: count } };
    },
    deleteLead: async (email) => {
      const idx = leads.findIndex((l) => l.email === email);
      if (idx < 0) return { ok: true, value: { deleted: false } };
      leads.splice(idx, 1);
      return { ok: true, value: { deleted: true } };
    },
  };

  const env: AdminWorkerEnv = {
    ADMIN: makeNamespace(adminStub),
    WAITLIST_OVERRIDE: waitlistStub,
    EMAIL: {
      async send(msg) {
        sentEmails.push({ to: msg.to, subject: msg.subject, text: msg.text });
      },
    },
    ADMIN_EMAILS: opts?.adminEmails ?? "leo@example.com",
    ...(opts?.apiToken ? { ADMIN_API_TOKEN: opts.apiToken } : {}),
  };

  return { env, sentEmails, leads };
}

describe("validateReadOnlyAnalyticsSql", () => {
  test("accepts mcpfs_events or FQN, rewrites to events.analyticsEngine.mcpfs_events, and strips FORMAT", () => {
    const res = validateReadOnlyAnalyticsSql(
      "SELECT blob1 FROM mcpfs_events WHERE timestamp >= NOW() - INTERVAL '1' DAY FORMAT JSON;",
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.sql).toContain("FROM events.analyticsEngine.mcpfs_events");
      expect(res.sql).toContain("LIMIT 200");
      expect(res.sql).not.toContain("FORMAT JSON");
    }
  });

  test("rejects writes, comments, multi-statement, tenancy predicates, and foreign datasets", () => {
    expect(validateReadOnlyAnalyticsSql("DELETE FROM mcpfs_events").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT * FROM other_dataset").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT 1 FROM mcpfs_events; DROP TABLE x").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT blob1 FROM mcpfs_events -- comment").ok).toBe(
      false,
    );
    expect(
      validateReadOnlyAnalyticsSql("SELECT blob1 FROM mcpfs_events WHERE accountTag = 'abc'").ok,
    ).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT 1").ok).toBe(false);
  });
});

describe("Analytics SQL binding runner", () => {
  test("executes validated SQL via ANALYTICS_SQL binding without API tokens", async () => {
    const seenQueries: string[] = [];
    const mockBinding = {
      async query(req: { readonly query: string }) {
        seenQueries.push(req.query);
        return {
          data: [{ event: "account_created", total: 7 }],
          rows: 1,
          statistics: { elapsed_ms: 9, rows_read: 42, bytes_read: 1024 },
        };
      },
    };
    const res = await runAnalyticsSqlBinding({
      binding: mockBinding,
      sql: "SELECT blob1 AS event, SUM(double1) AS total FROM mcpfs_events WHERE timestamp >= NOW() - INTERVAL '1' DAY GROUP BY event",
    });
    expect(seenQueries[0]).toContain("FROM events.analyticsEngine.mcpfs_events");
    expect(res.columns).toEqual(["event", "total"]);
    expect(res.rows).toEqual([{ event: "account_created", total: 7 }]);
    expect(res.durationMs).toBe(9);

    const dash = await fetchAnalyticsDashboard({
      window: "7d",
      binding: mockBinding,
    });
    expect(dash.configured).toBe(true);
    expect(dash.summary.length).toBe(1);
    expect(seenQueries.length).toBe(8);
  });
});

describe("Admin SQLite store", () => {
  test("OTP issuance, lockout after 5 bad tries, session lifecycle, and saved queries", async () => {
    const sql = makeTestSql();
    ensureAdminSchema(sql);

    const issued = await issueAdminOtpInSql(sql, "leo@example.com", 1000);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    // Resend cooldown enforced
    const tooSoon = await issueAdminOtpInSql(sql, "leo@example.com", 5000);
    expect(tooSoon.ok).toBe(false);

    // 5 bad attempts invalidate the OTP
    for (let i = 0; i < 5; i += 1) {
      const bad = await verifyAdminOtpInSql(sql, "leo@example.com", "000000", 6000 + i);
      expect(bad.ok).toBe(false);
    }
    const afterLockout = await verifyAdminOtpInSql(sql, "leo@example.com", issued.value.code, 7000);
    expect(afterLockout.ok).toBe(false);

    // Re-issue after cooldown and verify cleanly
    const reissued = await issueAdminOtpInSql(sql, "leo@example.com", 60_000);
    expect(reissued.ok).toBe(true);
    if (!reissued.ok) return;
    const ok = await verifyAdminOtpInSql(sql, "leo@example.com", reissued.value.code, 65_000);
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;

    const valid = await validateAdminSessionInSql(sql, ok.value.token, 70_000);
    expect(valid?.email).toBe("leo@example.com");

    await revokeAdminSessionInSql(sql, ok.value.token);
    expect(await validateAdminSessionInSql(sql, ok.value.token, 71_000)).toBeNull();

    // Saved queries CRUD + builtin protection
    const saved = saveQueryInSql(sql, "My signups", "SELECT blob1 FROM mcpfs_events LIMIT 10");
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(listSavedQueriesInSql(sql).some((q) => q.id === saved.value.id)).toBe(true);
    expect(deleteSavedQueryInSql(sql, "preset-events-24h").ok).toBe(false);
    expect(deleteSavedQueryInSql(sql, saved.value.id)).toEqual({
      ok: true,
      value: { deleted: true },
    });
  });
});

describe("Admin Worker HTTP routes", () => {
  test("fails closed on unauthenticated API calls and completes OTP login + overview + waitlist admit", async () => {
    const app = createAdminApp();
    const { env, sentEmails, leads } = makeTestEnv({ apiToken: "secret-admin-tok" });

    // Unauthenticated overview returns 401
    const unauth = await app.fetch(new Request("https://admin.mcpfs.xyz/api/overview"), env);
    expect(unauth.status).toBe(401);

    // Unauthenticated /api/me reports unauthenticated + configured with security headers
    const meRes = await app.fetch(new Request("https://admin.mcpfs.xyz/api/me"), env);
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(await meRes.json()).toEqual({ authenticated: false, configured: true });

    // Non-allowlisted email returns generic ok without sending email
    const nonAllow = await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/auth/request", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
          Origin: "https://admin.mcpfs.xyz",
        },
        body: JSON.stringify({ email: "intruder@evil.test" }),
      }),
      env,
    );
    expect(nonAllow.status).toBe(200);
    expect(sentEmails.length).toBe(0);

    // Allowlisted email sends OTP
    const reqOtp = await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/auth/request", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
          Origin: "https://admin.mcpfs.xyz",
        },
        body: JSON.stringify({ email: "leo@example.com" }),
      }),
      env,
    );
    expect(reqOtp.status).toBe(200);
    expect(sentEmails.length).toBe(1);
    const codeMatch = /\b(\d{6})\b/.exec(sentEmails[0]?.text ?? "");
    expect(codeMatch).not.toBeNull();
    const code = codeMatch?.[1] ?? "";

    // Verify OTP sets session cookie
    const verifyRes = await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/auth/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
          Origin: "https://admin.mcpfs.xyz",
        },
        body: JSON.stringify({ email: "leo@example.com", code }),
      }),
      env,
    );
    expect(verifyRes.status).toBe(200);
    const setCookie = verifyRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    const cookiePair = setCookie.split(";")[0] ?? "";

    // Authenticated overview returns SignupGate + Analytics
    const overviewRes = await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/overview?window=7d", {
        headers: { Cookie: cookiePair },
      }),
      env,
    );
    expect(overviewRes.status).toBe(200);
    const overviewRaw: unknown = await overviewRes.json();
    expect(typeof overviewRaw === "object" && overviewRaw !== null).toBe(true);
    const overviewObj =
      typeof overviewRaw === "object" && overviewRaw !== null
        ? Object.fromEntries(Object.entries(overviewRaw))
        : {};
    expect(overviewObj.waitlist).toMatchObject({ totalWaitlisted: 1 });
    expect(overviewObj.analytics).toMatchObject({ window: "7d" });

    // CSRF guard rejects cross-origin mutation
    const badCsrf = await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/leads/admit", {
        method: "POST",
        headers: {
          Cookie: cookiePair,
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ emails: ["alice@example.com"] }),
      }),
      env,
    );
    expect(badCsrf.status).toBe(403);

    // Valid admit mutates SignupGate lead
    const admitRes = await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/leads/admit", {
        method: "POST",
        headers: {
          Cookie: cookiePair,
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
          Origin: "https://admin.mcpfs.xyz",
        },
        body: JSON.stringify({ emails: ["alice@example.com"] }),
      }),
      env,
    );
    expect(admitRes.status).toBe(200);
    expect(leads[0]?.status).toBe("admitted");

    // Bearer API token works for CLI/script access
    const bearerRes = await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/sql", {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-admin-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ sql: "SELECT blob1 FROM mcpfs_events LIMIT 5" }),
      }),
      env,
    );
    expect(bearerRes.status).toBe(200);

    // Authenticated /api/me returns active session info
    const authedMe = await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/me", {
        headers: { Cookie: cookiePair },
      }),
      env,
    );
    expect(authedMe.status).toBe(200);
    expect(await authedMe.json()).toMatchObject({
      authenticated: true,
      email: "leo@example.com",
    });

    // Unknown /api/* returns clean 404 JSON
    const missingApi = await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/does-not-exist", {
        headers: { Cookie: cookiePair },
      }),
      env,
    );
    expect(missingApi.status).toBe(404);
  });
});

describe("Admin MCP server & Bearer tokens", () => {
  test("fails closed on unauthenticated /mcp, mints token via API, runs MCP tools/resources, and revokes cleanly", async () => {
    const app = createAdminApp();
    const { env, sentEmails, leads } = makeTestEnv();

    // 1. Unauthenticated /mcp is rejected with 401
    const unauth = await app.fetch(
      new Request("https://admin.mcpfs.xyz/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
      env,
    );
    expect(unauth.status).toBe(401);

    // 2. Log in via OTP to mint a personal Admin MCP Bearer token
    await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/auth/request", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
          Origin: "https://admin.mcpfs.xyz",
        },
        body: JSON.stringify({ email: "leo@example.com" }),
      }),
      env,
    );
    const code = /(\d{6})/.exec(sentEmails[0]?.text ?? "")?.[1] ?? "";
    const verifyRes = await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/auth/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
          Origin: "https://admin.mcpfs.xyz",
        },
        body: JSON.stringify({ email: "leo@example.com", code }),
      }),
      env,
    );
    const cookiePair = (verifyRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const mintRes = await app.fetch(
      new Request("https://admin.mcpfs.xyz/api/tokens", {
        method: "POST",
        headers: {
          Cookie: cookiePair,
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
          Origin: "https://admin.mcpfs.xyz",
        },
        body: JSON.stringify({ name: "pi-macbook" }),
      }),
      env,
    );
    expect(mintRes.status).toBe(201);
    const mintedRaw: unknown = await mintRes.json();
    const minted =
      typeof mintedRaw === "object" && mintedRaw !== null
        ? Object.fromEntries(Object.entries(mintedRaw))
        : {};
    const token = typeof minted.token === "string" ? minted.token : "";
    const record =
      typeof minted.record === "object" && minted.record !== null
        ? Object.fromEntries(Object.entries(minted.record))
        : {};
    const tokenId = typeof record.id === "string" ? record.id : "";
    expect(token.startsWith("mcpfs_adm_")).toBe(true);

    async function callMcp(body: Record<string, unknown>, bearer = token) {
      return app.fetch(
        new Request("https://admin.mcpfs.xyz/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${bearer}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", ...body }),
        }),
        env,
      );
    }

    // 3. initialize + notifications/initialized + tools/list + resources/list
    const initRes = await callMcp({ id: 1, method: "initialize" });
    expect(initRes.status).toBe(200);
    expect(await initRes.json()).toMatchObject({
      result: {
        protocolVersion: "2025-03-26",
        serverInfo: { name: "mcpfs-admin" },
      },
    });

    const notifRes = await callMcp({ method: "notifications/initialized" });
    expect(notifRes.status).toBe(202);

    const listToolsRes = await callMcp({ id: 2, method: "tools/list" });
    expect(listToolsRes.status).toBe(200);
    const toolsPayload: unknown = await listToolsRes.json();
    expect(JSON.stringify(toolsPayload)).toContain("waitlist_admit");
    expect(JSON.stringify(toolsPayload)).toContain("analytics_query");

    // 4. Call waitlist_list, waitlist_admit, analytics_query, and read analytics/schema resource
    const listRes = await callMcp({
      id: 3,
      method: "tools/call",
      params: { name: "waitlist_list", arguments: { query: "alice" } },
    });
    expect(listRes.status).toBe(200);
    expect(JSON.stringify(await listRes.json())).toContain("alice@example.com");

    const admitRes = await callMcp({
      id: 4,
      method: "tools/call",
      params: { name: "waitlist_admit", arguments: { emails: ["alice@example.com"] } },
    });
    expect(admitRes.status).toBe(200);
    expect(leads[0]?.status).toBe("admitted");

    const sqlRes = await callMcp({
      id: 5,
      method: "tools/call",
      params: {
        name: "analytics_query",
        arguments: { sql: "SELECT blob1 FROM mcpfs_events LIMIT 5" },
      },
    });
    expect(sqlRes.status).toBe(200);
    expect(JSON.stringify(await sqlRes.json())).toContain("account_created");

    const schemaRes = await callMcp({
      id: 6,
      method: "resources/read",
      params: { uri: "mcpfs-admin://analytics/schema" },
    });
    expect(schemaRes.status).toBe(200);
    expect(JSON.stringify(await schemaRes.json())).toContain("events.analyticsEngine.mcpfs_events");

    // 5. Revoke token -> immediate 401 on /mcp
    const revokeRes = await app.fetch(
      new Request(`https://admin.mcpfs.xyz/api/tokens/${encodeURIComponent(tokenId)}`, {
        method: "DELETE",
        headers: {
          Cookie: cookiePair,
          "X-Requested-With": "fetch",
          Origin: "https://admin.mcpfs.xyz",
        },
      }),
      env,
    );
    expect(revokeRes.status).toBe(200);

    const revokedCall = await callMcp({ id: 7, method: "ping" });
    expect(revokedCall.status).toBe(401);
  });
});
