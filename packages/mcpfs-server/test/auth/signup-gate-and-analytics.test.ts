import { vi } from "vitest";
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  RpcTarget: class {},
}));
import { encodeTuple, type JsonValue, type TupleKey } from "keystonedb/shared";
import { describe, expect, it } from "vitest";
import {
  createKeystoneWaitlist,
  resolveSignupPolicyLimits,
  type FlagshipEvaluator,
  type KeystoneTableLike,
} from "../../src/account/identity/waitlist.js";
import type { IdentityStub } from "../../src/account/identity/sharded-auth.js";
import type { AccountOwnerProfile } from "../../src/account/identity/ownership.js";
import { generateClaimToken, type AuthEmailMessage } from "../../src/email-auth.js";
import { handleWorkerRequest } from "../../src/index.js";
import type { AnalyticsDataPoint, AnalyticsDatasetLike } from "../../src/account/identity/analytics.js";
import type { AccountStub } from "../../src/routes/context.js";
import { generateDeviceToken } from "../../src/secrets.js";

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function createInMemoryKeystoneTable(): KeystoneTableLike {
  const rows = new Map<string, { readonly key: TupleKey; readonly value: JsonValue }>();

  const matchingPrefix = (prefix: TupleKey) => {
    const prefixHex = toHex(encodeTuple(prefix));
    return Array.from(rows.entries())
      .filter(([hex]) => hex.startsWith(prefixHex))
      .sort(([a], [b]) => a.localeCompare(b));
  };

  return {
    async get(key) {
      const hex = toHex(encodeTuple(key));
      const hit = rows.get(hex);
      return hit ? { found: true, value: hit.value } : { found: false };
    },
    async put(key, value) {
      const hex = toHex(encodeTuple(key));
      rows.set(hex, { key, value });
      return { ok: true };
    },
    async rm(key) {
      const hex = toHex(encodeTuple(key));
      rows.delete(hex);
      return { ok: true };
    },
    async count(prefix) {
      return { count: matchingPrefix(prefix).length };
    },
    async scan(prefix, options) {
      const matched = matchingPrefix(prefix);
      if (options?.direction === "desc") {
        matched.reverse();
      }
      const limit = options?.limit ?? 100;
      const sliced = matched.slice(0, limit).map(([, entry]) => entry);
      return { entries: sliced, cursor: null };
    },
    async stats() {
      return {
        routeCount: 1,
        totalRows: rows.size,
        totalLiveBytes: JSON.stringify(Array.from(rows.values())).length,
        totalRps: 0,
      };
    },
  };
}

function makeFakeIdentityRegistry() {
  const linked = new Map<string, string>();
  const codes = new Map<string, string>();
  const pending = new Map<string, string>();

  const resolveIdentityStub = (email: string): IdentityStub => ({
    getLinkedUsername: async () => linked.get(email) ?? null,
    createChallenge: async () => {
      const code = "424242";
      codes.set(email, code);
      return {
        ok: true,
        value: { email, code, expiresInSeconds: 600 },
      };
    },
    verifyChallenge: async (_rawEmail, rawCode) => {
      if (codes.get(email) !== rawCode) {
        return { ok: false, status: 401, error: "Invalid code" };
      }
      const existing = linked.get(email);
      if (existing) {
        return { ok: true, value: { status: "existing_user", email, username: existing } };
      }
      const claimToken = generateClaimToken(email);
      return {
        ok: true,
        value: {
          status: "needs_username",
          email,
          claimToken,
          suggestedUsername: email.split("@")[0] ?? "user1",
        },
      };
    },
    beginUsernameClaim: async (_token, candidate) => {
      const existing = linked.get(email);
      if (existing) {
        return { ok: true, value: { status: "already_linked", email, username: existing } };
      }
      const prev = pending.get(email);
      pending.set(email, candidate);
      return {
        ok: true,
        value: {
          status: "ready",
          email,
          candidate,
          previousPending: prev && prev !== candidate ? prev : null,
        },
      };
    },
    finishUsernameClaim: async (_token, candidate) => {
      linked.set(email, candidate);
      pending.delete(email);
      return { ok: true, value: { email, username: candidate } };
    },
    clearPendingUsername: async () => {
      pending.delete(email);
    },
  });

  return { linked, resolveIdentityStub };
}

function makeAccountStubForOwnership(
  owners: Map<string, AccountOwnerProfile>,
  username: string,
  validToken?: string,
): AccountStub {
  return {
    ownership: async (action) => {
      if (action.type === "get_profile") {
        return {
          ok: true,
          value: { type: "get_profile", profile: owners.get(username) ?? null },
        };
      }
      if (action.type === "claim") {
        const cur = owners.get(username);
        if (cur && cur.email !== action.email) {
          return {
            ok: true,
            value: { type: "claim", result: { status: "conflict", existingEmail: cur.email } },
          };
        }
        const createdAt = new Date().toISOString();
        owners.set(username, {
          username,
          email: action.email,
          createdAt,
        });
        return {
          ok: true,
          value: { type: "claim", result: { status: "claimed", email: action.email, createdAt } },
        };
      }
      return { ok: true, value: { type: "release_unlinked", released: true } };
    },
    login: vi.fn(async (userId) => ({
      ok: true as const,
      value: {
        userId,
        token: generateDeviceToken(userId),
        deviceId: "dev-1",
        deviceName: "Web browser",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    })),
    verifyDeviceToken: vi.fn(async (token) =>
      validToken && token === validToken
        ? { userId: username, deviceId: "dev-1", deviceName: "cli", clientKind: "cli" as const }
        : null,
    ),
    listSessions: vi.fn(),
    mcpOAuthCode: vi.fn(),
    webHandoff: vi.fn(async (userId) => ({
      ok: true as const,
      value: {
        webLoginUrl: `https://${userId}.mcpfs.xyz/auth/session?t=tok_1`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    })),
    revokeSession: vi.fn(),
    revokeAllSessions: vi.fn(),
    bootstrap: vi.fn(),
    listServers: vi.fn(async () => ({ servers: [], lastSync: null })),
    upsertServer: vi.fn(),
    deleteServer: vi.fn(),
    setServerOAuthClient: vi.fn(),
    prepareServerSignIn: vi.fn(),
    getOAuthFlowStatus: vi.fn(),
    openOAuthFlow: vi.fn(),
    completeOAuthFlow: vi.fn(),
    syncNow: vi.fn(),
    enqueueSync: vi.fn(),
    getSyncOperation: vi.fn(),
    listWorkspaces: vi.fn(),
    ensureWorkspace: vi.fn(),
    deleteWorkspace: vi.fn(),
    repoFiles: vi.fn(),
    agents: vi.fn(),
    providers: vi.fn(),
    invokeTool: vi.fn(async () => ({
      ok: true as const,
      value: { content: [{ type: "text", text: "secret-tool-output-xyz" }] },
    })),
    listAuditCalls: vi.fn(),
    getAuditCall: vi.fn(),
    queryToolCatalog: vi.fn(),
  };
}

describe("KeystoneDB Waitlist, Flagship caps, Claim-Username flow, and GDPR Analytics", () => {
  it("enforces total & hourly Flagship caps, records every email in KeystoneDB, dedupes waitlist mail, lets returning users bypass, and supports GDPR deletion", async () => {
    const table = createInMemoryKeystoneTable();
    const waitlist = createKeystoneWaitlist(table);
    const { linked, resolveIdentityStub } = makeFakeIdentityRegistry();
    const owners = new Map<string, AccountOwnerProfile>();
    linked.set("returning@example.com", "alice");
    owners.set("alice", {
      username: "alice",
      email: "returning@example.com",
      createdAt: "2026-12-01T00:00:00Z",
    });

    let totalCap = 2;
    let hourlyCap = 300;
    let signupsEnabled = true;
    const flags: FlagshipEvaluator = {
      getBooleanValue: async () => signupsEnabled,
      getNumberValue: async (key, fallback) => {
        if (key === "signup-total-cap") return totalCap;
        if (key === "signup-hourly-cap") return hourlyCap;
        return fallback;
      },
    };

    const sentEmails: AuthEmailMessage[] = [];
    const dataPoints: AnalyticsDataPoint[] = [];
    const analytics: AnalyticsDatasetLike = {
      writeDataPoint: (dp) => {
        if (dp) dataPoints.push(dp);
      },
    };

    const handle = (req: Request) =>
      handleWorkerRequest(
        req,
        { MCPFS_ADMIN_TOKEN: "admin-secret-token" },
        (u) => makeAccountStubForOwnership(owners, u),
        {
          resolveIdentityStub,
          resolveWaitlistStub: () => waitlist,
          flags,
          analytics,
          emailSender: { send: async (m) => { sentEmails.push(m); } },
        },
      );

    // 1. First two new signups admitted (with desired username embedded in magic link)
    const r1 = await handle(
      new Request("https://mcpfs.xyz/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "first@example.com", username: "bob", web: true }),
      }),
    );
    expect(r1.status).toBe(200);
    expect(sentEmails[0]?.to).toBe("first@example.com");
    expect(sentEmails[0]?.text).toContain("username=bob");

    const r2 = await handle(
      new Request("https://mcpfs.xyz/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "second@example.com", username: "carol", web: true }),
      }),
    );
    expect(r2.status).toBe(200);

    // 2. Third new signup hits totalCap=2 -> waitlisted (429), saved in SQLite, sent ONE waitlist email
    const r3 = await handle(
      new Request("https://mcpfs.xyz/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "third@example.com", username: "dave", web: true }),
      }),
    );
    expect(r3.status).toBe(429);
    const body3: { waitlisted?: boolean; code?: string; desiredUsername?: string } = await r3.json();
    expect(body3.waitlisted).toBe(true);
    expect(body3.code).toBe("signup_waitlisted");
    expect(body3.desiredUsername).toBe("dave");
    expect(sentEmails).toHaveLength(3);
    expect(sentEmails[2]?.subject).toContain("waitlist");
    expect(sentEmails[2]?.text).toContain("dave.mcpfs.xyz");

    // 3. Repeat attempt by waitlisted user does NOT spam another waitlist email
    const r3Retry = await handle(
      new Request("https://mcpfs.xyz/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "third@example.com", username: "dave", web: true }),
      }),
    );
    expect(r3Retry.status).toBe(429);
    expect(sentEmails).toHaveLength(3);

    // 4. Returning user ALWAYS bypasses SignupGate even when signupsEnabled=false
    signupsEnabled = false;
    const rReturning = await handle(
      new Request("https://mcpfs.xyz/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "returning@example.com", web: true }),
      }),
    );
    expect(rReturning.status).toBe(200);
    expect(sentEmails).toHaveLength(4);
    expect(sentEmails[3]?.to).toBe("returning@example.com");

    // 5. Admin endpoint lists leads, promotes waitlisted email, and supports GDPR deletion
    const adminList = await handle(
      new Request("https://mcpfs.xyz/api/admin/signups", {
        headers: { Authorization: "Bearer admin-secret-token" },
      }),
    );
    expect(adminList.status).toBe(200);
    const adminBody: {
      stats: { totalAdmitted: number; totalWaitlisted: number };
      leads: Array<{ email: string; desiredUsername: string | null; status: string }>;
    } = await adminList.json();
    expect(adminBody.stats.totalAdmitted).toBe(2);
    expect(adminBody.stats.totalWaitlisted).toBe(1);
    expect(adminBody.leads.find((l) => l.email === "third@example.com")?.desiredUsername).toBe("dave");

    const admitRes = await handle(
      new Request("https://mcpfs.xyz/api/admin/signups/admit", {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-secret-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ emails: ["third@example.com"] }),
      }),
    );
    expect(admitRes.status).toBe(200);

    // Promoted user can now sign in even while global signups remain closed
    const r3Promoted = await handle(
      new Request("https://mcpfs.xyz/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "third@example.com", web: true }),
      }),
    );
    expect(r3Promoted.status).toBe(200);

    // GDPR erasure deletes email completely across all KeystoneDB tuple prefixes
    const delRes = await handle(
      new Request("https://mcpfs.xyz/api/admin/signups/third%40example.com", {
        method: "DELETE",
        headers: { Authorization: "Bearer admin-secret-token" },
      }),
    );
    expect(delRes.status).toBe(200);
    const remaining = await waitlist.listLeads();
    expect(remaining.ok).toBe(true);
    if (remaining.ok) {
      expect(remaining.value.some((l) => l.email === "third@example.com")).toBe(false);
    }

    // 6. Verify ZERO PII leaked into Analytics Engine data points
    const serializedAnalytics = JSON.stringify(dataPoints);
    expect(serializedAnalytics).not.toContain("example.com");
    expect(serializedAnalytics).not.toContain("first");
    expect(serializedAnalytics).not.toContain("dave");
    expect(serializedAnalytics).not.toContain("alice");

    // 7. Hourly cap rolls over cleanly into next hour
    totalCap = 1000;
    hourlyCap = 1;
    const h1 = Date.UTC(2026, 11, 10, 15, 10, 0);
    const h2 = Date.UTC(2026, 11, 10, 16, 10, 0);
    const hourlyWaitlist = createKeystoneWaitlist(createInMemoryKeystoneTable());
    const limits = await resolveSignupPolicyLimits({
      getBooleanValue: async () => true,
      getNumberValue: async (k) => (k === "signup-hourly-cap" ? 1 : 1000),
    });
    const evalA = await hourlyWaitlist.evaluateSignup({ email: "a@x.dev", source: "web", limits, nowMs: h1 });
    const evalB1 = await hourlyWaitlist.evaluateSignup({ email: "b@x.dev", source: "web", limits, nowMs: h1 });
    const evalB2 = await hourlyWaitlist.evaluateSignup({ email: "b@x.dev", source: "web", limits, nowMs: h2 });
    expect(evalA.ok && evalA.value.admitted).toBe(true);
    expect(evalB1.ok && evalB1.value.admitted).toBe(false);
    expect(evalB2.ok && evalB2.value.admitted).toBe(true);
  });

  it("checks username availability with CORS, auto-claims username on /auth/click, and records GDPR-safe tool_call analytics without args or outputs", async () => {
    const owners = new Map<string, AccountOwnerProfile>();
    owners.set("zara", {
      username: "zara",
      email: "owner@example.com",
      createdAt: "2026-12-01T00:00:00Z",
    });
    const { resolveIdentityStub } = makeFakeIdentityRegistry();
    const dataPoints: AnalyticsDataPoint[] = [];
    const analytics: AnalyticsDatasetLike = {
      writeDataPoint: (dp) => {
        if (dp) dataPoints.push(dp);
      },
    };
    const token = generateDeviceToken("zara");

    const handle = (req: Request) =>
      handleWorkerRequest(
        req,
        {},
        (u) => makeAccountStubForOwnership(owners, u, u === "zara" ? token : undefined),
        {
          resolveIdentityStub,
          analytics,
          emailSender: { send: async () => undefined },
        },
      );

    // Username check: available vs taken vs invalid + CORS for mcpfs.leostera.dev
    const availRes = await handle(
      new Request("https://mcpfs.xyz/api/usernames/check?username=freshname", {
        headers: { Origin: "https://mcpfs.leostera.dev" },
      }),
    );
    expect(availRes.status).toBe(200);
    expect(availRes.headers.get("Access-Control-Allow-Origin")).toBe("https://mcpfs.leostera.dev");
    expect(await availRes.json()).toEqual({ available: true, normalized: "freshname" });

    const takenRes = await handle(
      new Request("https://mcpfs.xyz/api/usernames/check?username=zara"),
    );
    expect(takenRes.status).toBe(200);
    const takenJson: { available: boolean } = await takenRes.json();
    expect(takenJson.available).toBe(false);

    // 1-click email link auto-claims desired username and redirects straight to <username>.mcpfs.xyz
    const startNew = await handle(
      new Request("https://mcpfs.xyz/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "fresh@example.com", username: "freshname", web: true }),
      }),
    );
    expect(startNew.status).toBe(200);

    const clickClaim = await handle(
      new Request("https://mcpfs.xyz/auth/click?email=fresh%40example.com&code=424242&username=freshname"),
    );
    expect(clickClaim.status).toBe(302);
    expect(clickClaim.headers.get("Location")).toContain("https://freshname.mcpfs.xyz/auth/session");
    expect(owners.get("freshname")?.email).toBe("fresh@example.com");

    // Tool call records ONLY server + tool + transport + status + duration (ZERO args/output/username)
    const rpcRes = await handle(
      new Request("https://zara.mcpfs.xyz/api/rpc", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          server: "linear",
          tool: "list_issues",
          arguments: { team: "TOP_SECRET_TEAM", filter: "private-input-123" },
        }),
      }),
    );
    expect(rpcRes.status).toBe(200);
    const toolDp = dataPoints.find((dp) => dp.blobs?.[0] === "tool_call");
    expect(toolDp?.blobs).toEqual(["tool_call", "linear", "list_issues", "cli", "ok"]);
    const allAnalyticsJson = JSON.stringify(dataPoints);
    expect(allAnalyticsJson).not.toContain("TOP_SECRET_TEAM");
    expect(allAnalyticsJson).not.toContain("private-input-123");
    expect(allAnalyticsJson).not.toContain("secret-tool-output-xyz");
    expect(allAnalyticsJson).not.toContain("owner@example.com");
    expect(allAnalyticsJson).not.toContain("fresh@example.com");
    expect(allAnalyticsJson).not.toContain("freshname");
    expect(allAnalyticsJson).not.toContain("zara");
  });
});
