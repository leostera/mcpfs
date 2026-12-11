import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  buildSignInEmail,
  DEFAULT_EMAIL_FROM,
  deriveBaseUsername,
  extractTenantSubdomain,
  generateSixDigitCode,
  parseAuthCode,
  parseAuthCompleteInput,
  parseAuthStartInput,
  parseLoopbackCallbackUrl,
  parseNormalizedEmail,
  parseUsername,
  resolveAccountUrl,
  timingSafeEqualHex,
  type AuthEmailMessage,
} from "../../src/email-auth";
import { handleWorkerRequest, type AccountStub, type DirectoryStub } from "../../src/index";
import { generateDeviceToken } from "../../src/secrets";
import { HttpError, isRecord } from "../../src/types";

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

describe("email auth parsing, validation, and open-redirect defense", () => {
  it("normalizes and validates email addresses", () => {
    expect(parseNormalizedEmail("  Alice.Example+1@Example.COM  ")).toBe(
      "alice.example+1@example.com",
    );
    for (const bad of [
      "",
      "not-an-email",
      "@example.com",
      "alice@",
      "alice@localhost",
      "alice..bob@example.com",
      "alice@example.com\r\nBcc: evil@example.com",
      123,
    ]) {
      expect(() => parseNormalizedEmail(bad)).toThrow(HttpError);
    }
  });

  it("validates usernames against /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/", () => {
    expect(parseUsername("alice")).toBe("alice");
    expect(parseUsername("a-1")).toBe("a-1");
    expect(parseUsername("a".repeat(32))).toBe("a".repeat(32));

    for (const bad of [
      "",
      "ab",
      "a".repeat(33),
      "-alice",
      "alice-",
      "Alice",
      "alice_1",
      "alice.1",
      "alice/bob",
      "../etc",
    ]) {
      expect(() => parseUsername(bad)).toThrow(HttpError);
    }
  });

  it("derives valid suggested usernames from arbitrary emails", () => {
    expect(deriveBaseUsername("alice.smith+dev@example.com")).toBe("alice-smith-dev");
    expect(deriveBaseUsername("a@example.com")).toBe("a-user");
    expect(deriveBaseUsername("___@example.com")).toBe("user");
  });

  it("enforces strict loopback-only callback URLs and blocks open-redirect tricks", () => {
    expect(
      parseLoopbackCallbackUrl("http://127.0.0.1:43210/callback", { requireCallbackPath: true }),
    ).toBe("http://127.0.0.1:43210/callback");
    expect(
      parseLoopbackCallbackUrl("http://localhost:8080/callback", { requireCallbackPath: true }),
    ).toBe("http://localhost:8080/callback");
    expect(
      parseLoopbackCallbackUrl("http://localhost:8080/auth/done", { requireCallbackPath: false }),
    ).toBe("http://localhost:8080/auth/done");

    // Non-/callback path rejected when requireCallbackPath is true (POST /api/auth/start)
    expect(() =>
      parseLoopbackCallbackUrl("http://127.0.0.1:8080/other", { requireCallbackPath: true }),
    ).toThrow(HttpError);

    // Every open-redirect / parser-differential vector MUST fail with 400
    for (const evil of [
      "https://evil.com/callback",
      "http://evil.com:8080/callback",
      "https://127.0.0.1:8080/callback",
      "https://localhost:8080/callback",
      "http://127.0.0.1/callback",
      "http://localhost/callback",
      "http://127.0.0.1:0/callback",
      "http://127.0.0.1:65536/callback",
      "http://127.0.0.2:8080/callback",
      "http://0.0.0.0:8080/callback",
      "http://[::1]:8080/callback",
      "http://localhost.evil.com:8080/callback",
      "http://127.0.0.1.nip.io:8080/callback",
      "http://127.0.0.1@evil.com:8080/callback",
      "http://user:pass@127.0.0.1:8080/callback",
      "http://127.0.0.1:8080//evil.com",
      "http://127.0.0.1:8080/callback/../evil",
      "http://127.0.0.1:8080/%2e%2e/evil",
      "http://127.0.0.1:8080\\evil.com",
      "http://127.0.0.1:8080/%5cevil.com",
      "http://127.0.0.1:8080/callback?next=https://evil.com",
      "http://127.0.0.1:8080/callback#frag",
      "javascript:alert(1)",
      "data:text/html,<h1>hi</h1>",
      "//evil.com/callback",
    ]) {
      expect(() => parseLoopbackCallbackUrl(evil, { requireCallbackPath: false })).toThrow(
        HttpError,
      );
    }
  });

  it("parses auth start and complete payloads strictly", () => {
    expect(
      parseAuthStartInput({
        email: "Leo@Example.com",
        callbackUrl: "http://127.0.0.1:51234/callback",
        state: "csrf-123",
      }),
    ).toEqual({
      email: "leo@example.com",
      callbackUrl: "http://127.0.0.1:51234/callback",
      state: "csrf-123",
    });

    expect(
      parseAuthCompleteInput({ email: "leo@example.com", code: "042199", deviceName: "laptop" }),
    ).toEqual({
      step: "verify_code",
      email: "leo@example.com",
      code: "042199",
      deviceName: "laptop",
    });

    expect(
      parseAuthCompleteInput({ claimToken: "mcpfs_claim_abc", username: "leo-dev" }),
    ).toEqual({
      step: "claim_username",
      claimToken: "mcpfs_claim_abc",
      username: "leo-dev",
      deviceName: "default",
    });

    expect(() =>
      parseAuthCompleteInput({
        email: "leo@example.com",
        code: "123456",
        claimToken: "mcpfs_claim_abc",
        username: "leo-dev",
      }),
    ).toThrow(HttpError);

    expect(() => parseAuthCode("12345")).toThrow(HttpError);
    expect(() => parseAuthCode("abcdef")).toThrow(HttpError);
  });

  it("generates 6-digit codes and compares hex digests in constant time", () => {
    for (let i = 0; i < 25; i++) {
      expect(generateSixDigitCode()).toMatch(/^\d{6}$/);
    }
    const h = "a".repeat(64);
    expect(timingSafeEqualHex(h, h)).toBe(true);
    expect(timingSafeEqualHex(h, `${"a".repeat(63)}b`)).toBe(false);
    expect(timingSafeEqualHex(h, "short")).toBe(false);
    expect(timingSafeEqualHex("", "")).toBe(false);
  });

  it("builds clean user-focused sign-in emails with zero internal architecture branding", () => {
    const email = buildSignInEmail({
      to: "alice@example.com",
      from: "noreply@mcpfs.dev",
      code: "482910",
      magicLink:
        "https://mcpfs.dev/auth/click?code=482910&callback=http%3A%2F%2F127.0.0.1%3A9999%2Fcallback&state=s1",
    });

    expect(email.to).toBe("alice@example.com");
    expect(email.from).toEqual({ email: "noreply@mcpfs.dev", name: "mcpfs" });
    expect(email.text).toContain("482910");
    expect(email.text).toContain("https://mcpfs.dev/auth/click?");
    expect(email.html).toContain("482910");
    expect(email.html).toContain("Sign in to mcpfs");

    const combined = `${email.subject}\n${email.text}\n${email.html}`.toLowerCase();
    for (const forbidden of ["cloudflare", "durable object", "artifacts", "wrangler", "worker"]) {
      expect(combined).not.toContain(forbidden);
    }
  });
});

describe("Worker email auth endpoints and /api/* O(1) device-token routing", () => {
  it("POST /api/auth/start returns devCode ONLY on loopback and omits it on remote hosts", async () => {
    const sent: AuthEmailMessage[] = [];
    const dir = makeDirectoryStub({
      createChallenge: vi.fn(async (email: string) => ({
        ok: true as const,
        value: { email, code: "123456", expiresInSeconds: 600 },
      })),
    });

    // Loopback host: returns devCode
    const localRes = await handleWorkerRequest(
      new Request("http://127.0.0.1:8787/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "alice@example.com",
          callbackUrl: "http://127.0.0.1:54321/callback",
          state: "st-1",
        }),
      }),
      {},
      () => makeAccountStub({}),
      {
        resolveDirectoryStub: () => dir,
        emailSender: { send: async (m) => { sent.push(m); } },
      },
    );
    expect(localRes.status).toBe(200);
    expect(await localRes.json()).toEqual({
      ok: true,
      expiresInSeconds: 600,
      devCode: "123456",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain(
      "http://127.0.0.1:8787/auth/click?code=123456&callback=http%3A%2F%2F127.0.0.1%3A54321%2Fcallback&state=st-1",
    );

    // Remote host: omits devCode
    const remoteRes = await handleWorkerRequest(
      new Request("https://mcpfs.example.com/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice@example.com" }),
      }),
      {},
      () => makeAccountStub({}),
      {
        resolveDirectoryStub: () => dir,
        emailSender: { send: async (m) => { sent.push(m); } },
      },
    );
    expect(remoteRes.status).toBe(200);
    const remoteBody = await remoteRes.json();
    expect(remoteBody).toEqual({ ok: true, expiresInSeconds: 600 });
    expect(isRecord(remoteBody) && "devCode" in remoteBody).toBe(false);

    // Remote host without emailSender: fails closed with 503
    const noEmailRes = await handleWorkerRequest(
      new Request("https://mcpfs.example.com/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice@example.com" }),
      }),
      {},
      () => makeAccountStub({}),
      { resolveDirectoryStub: () => dir },
    );
    expect(noEmailRes.status).toBe(503);
  });

  it("GET /auth/click redirects 302 to loopback callback, renders HTML without callback, and rejects non-loopback with 400", async () => {
    const noopResolve = () => makeAccountStub({});

    const redirectRes = await handleWorkerRequest(
      new Request(
        "https://mcpfs.example.com/auth/click?code=654321&callback=http%3A%2F%2F127.0.0.1%3A44444%2Fcallback&state=xyz",
      ),
      {},
      noopResolve,
    );
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get("Location")).toBe(
      "http://127.0.0.1:44444/callback?code=654321&state=xyz",
    );

    const htmlRes = await handleWorkerRequest(
      new Request("https://mcpfs.example.com/auth/click?code=654321"),
      {},
      noopResolve,
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("Content-Type")).toContain("text/html");
    expect(await htmlRes.text()).toContain("654321");

    const evilRes = await handleWorkerRequest(
      new Request(
        "https://mcpfs.example.com/auth/click?code=654321&callback=https%3A%2F%2Fevil.example.com%2Fsteal",
      ),
      {},
      noopResolve,
    );
    expect(evilRes.status).toBe(400);
    expect(evilRes.headers.get("Location")).toBeNull();
  });

  it("routes /api/* strictly by device token, returns apiBase=/api on auth complete, and rejects /u/:username/api/* with 404", async () => {
    const aliceToken = generateDeviceToken("alice");
    const bobToken = generateDeviceToken("bob");

    const aliceStub = makeAccountStub({
      login: vi.fn(async (uid: string, deviceName: string) => ({
        ok: true as const,
        value: {
          userId: uid,
          deviceId: "d-alice",
          deviceName,
          token: aliceToken,
          expiresAt: "2030-01-01T00:00:00Z",
        },
      })),
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === aliceToken ? { deviceId: "d-alice", deviceName: "mac", userId: "alice" } : null,
      ),
      bootstrap: vi.fn(async () => ({
        ok: true as const,
        value: {
          userId: "alice",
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
      listServers: vi.fn(async () => ({ servers: [], lastSync: null })),
    });

    const bobStub = makeAccountStub({
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === bobToken ? { deviceId: "d-bob", deviceName: "linux", userId: "bob" } : null,
      ),
      listServers: vi.fn(async () => ({ servers: [], lastSync: null })),
    });

    const dir = makeDirectoryStub({
      verifyChallenge: vi.fn(async () => ({
        ok: true as const,
        value: { status: "existing_user" as const, email: "alice@example.com", username: "alice" },
      })),
      claimUsername: vi.fn(async () => ({
        ok: true as const,
        value: { email: "alice@example.com", username: "alice" },
      })),
    });

    const routed: string[] = [];
    const stubs = new Map<string, AccountStub>([
      ["alice", aliceStub],
      ["bob", bobStub],
    ]);
    const resolve = (uid: string) => {
      routed.push(uid);
      const s = stubs.get(uid);
      if (!s) throw new Error(`Unexpected McpfsAccount: ${uid}`);
      return s;
    };

    // Auth complete returns accountUrl=/u/:username and apiBase=/api
    const completeExisting = await handleWorkerRequest(
      new Request("https://mcpfs.example.com/api/auth/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice@example.com", code: "123456" }),
      }),
      {},
      resolve,
      { resolveDirectoryStub: () => dir },
    );
    expect(completeExisting.status).toBe(200);
    expect(await completeExisting.json()).toMatchObject({
      status: "authenticated",
      username: "alice",
      accountUrl: "https://mcpfs.example.com/u/alice",
      apiBase: "https://mcpfs.example.com/api",
    });

    const completeClaim = await handleWorkerRequest(
      new Request("https://mcpfs.example.com/api/auth/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claimToken: "claim-tok-1234567890", username: "alice" }),
      }),
      {},
      resolve,
      { resolveDirectoryStub: () => dir },
    );
    expect(completeClaim.status).toBe(200);
    expect(await completeClaim.json()).toMatchObject({
      status: "authenticated",
      username: "alice",
      accountUrl: "https://mcpfs.example.com/u/alice",
      apiBase: "https://mcpfs.example.com/api",
    });

    // Device token routes O(1) to the owning McpfsAccount on /api/*
    const okWhoami = await handleWorkerRequest(
      new Request("https://mcpfs.example.com/api/whoami", {
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      {},
      resolve,
    );
    expect(okWhoami.status).toBe(200);
    expect(await okWhoami.json()).toEqual({
      ok: true,
      userId: "alice",
      authMode: "device-token",
      deviceId: "d-alice",
    });

    const bobWhoami = await handleWorkerRequest(
      new Request("https://mcpfs.example.com/api/whoami", {
        headers: { Authorization: `Bearer ${bobToken}` },
      }),
      {},
      resolve,
    );
    expect(bobWhoami.status).toBe(200);
    expect(await bobWhoami.json()).toEqual({
      ok: true,
      userId: "bob",
      authMode: "device-token",
      deviceId: "d-bob",
    });

    // Removed /u/:username/api/* prefix returns 404
    for (const [method, path] of [
      ["GET", "/u/alice/api/whoami"],
      ["GET", "/u/alice/api/bootstrap"],
      ["GET", "/u/alice/api/servers"],
      ["POST", "/u/alice/api/sync"],
      ["GET", "/u/alice/api/workspaces"],
      ["POST", "/u/alice/api/rpc"],
      ["DELETE", "/u/alice/api/sessions"],
    ] as const) {
      const res = await handleWorkerRequest(
        new Request(`https://mcpfs.example.com${path}`, {
          method,
          headers: { Authorization: `Bearer ${aliceToken}` },
        }),
        {},
        resolve,
      );
      expect(res.status, `${method} ${path} must be 404`).toBe(404);
    }

    expect(routed).toEqual(["alice", "alice", "alice", "bob"]);
  });

  it("uses login@mcpfs.xyz default sender and returns https://<username>.mcpfs.xyz accountUrl on mcpfs.xyz hosts", async () => {
    expect(DEFAULT_EMAIL_FROM).toBe("login@mcpfs.xyz");
    expect(resolveAccountUrl(new URL("https://mcpfs.xyz/api/auth/complete"), "alice")).toBe(
      "https://alice.mcpfs.xyz",
    );
    expect(resolveAccountUrl(new URL("https://api.mcpfs.xyz/api/auth/complete"), "alice")).toBe(
      "https://alice.mcpfs.xyz",
    );
    expect(resolveAccountUrl(new URL("http://127.0.0.1:8787/api/auth/complete"), "alice")).toBe(
      "http://127.0.0.1:8787/u/alice",
    );
    expect(extractTenantSubdomain("alice.mcpfs.xyz")).toBe("alice");
    expect(extractTenantSubdomain("api.mcpfs.xyz")).toBeNull();
    expect(extractTenantSubdomain("mcpfs.xyz")).toBeNull();
    expect(extractTenantSubdomain("127.0.0.1")).toBeNull();
    expect(() => parseUsername("api")).toThrow(HttpError);
    expect(() => parseUsername("www")).toThrow(HttpError);
    // Derived username suggestions must never return reserved subdomains
    expect(parseUsername(deriveBaseUsername("api@example.com"))).toBe("api-user");
    expect(parseUsername(deriveBaseUsername("www@example.com"))).toBe("www-user");
    expect(parseUsername(deriveBaseUsername("admin@example.com"))).toBe("admin-user");

    const aliceToken = generateDeviceToken("alice");
    const aliceStub = makeAccountStub({
      login: vi.fn(async (uid: string, deviceName: string) => ({
        ok: true as const,
        value: {
          userId: uid,
          deviceId: "d-alice",
          deviceName,
          token: aliceToken,
          expiresAt: "2030-01-01T00:00:00Z",
        },
      })),
      listServers: vi.fn(async () => ({ servers: [], lastSync: null })),
    });
    const dir = makeDirectoryStub({
      verifyChallenge: vi.fn(async () => ({
        ok: true as const,
        value: { status: "existing_user" as const, email: "alice@example.com", username: "alice" },
      })),
    });

    const res = await handleWorkerRequest(
      new Request("https://api.mcpfs.xyz/api/auth/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice@example.com", code: "123456" }),
      }),
      {},
      () => aliceStub,
      { resolveDirectoryStub: () => dir },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: "authenticated",
      username: "alice",
      accountUrl: "https://alice.mcpfs.xyz",
      apiBase: "https://api.mcpfs.xyz/api",
    });
  });
});
