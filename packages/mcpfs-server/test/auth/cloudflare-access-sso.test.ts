import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../../src/auth";
import {
  executeAccountOwnershipAction,
  type AccountOwnershipAction,
  type OwnerSqlStorage,
} from "../../src/account/identity/ownership";
import {
  ensureAccessUserSharded,
  type IdentityStub,
  type ShardedAuthDeps,
} from "../../src/account/identity/sharded-auth";
import { deriveBaseUsername, generateClaimToken, hashClaimToken, parseNormalizedEmail, parseUsername } from "../../src/email-auth";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  RpcTarget: class {},
}));

import { handleWorkerRequest } from "../../src/index";
import type { AccountStub } from "../../src/routes/context";

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signRs256Jwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const enc = new TextEncoder();
  const h = base64UrlEncode(enc.encode(JSON.stringify(header)));
  const p = base64UrlEncode(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, enc.encode(`${h}.${p}`));
  return `${h}.${p}.${base64UrlEncode(new Uint8Array(sig))}`;
}

function makeFakeAccountOwnershipSql(): OwnerSqlStorage {
  let ownerRow: { owner_email: string; created_at: string } | null = null;
  return {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): { toArray(): T[] } {
      const q = query.trim();
      if (q.startsWith("CREATE TABLE")) {
        return { toArray: () => [] };
      }
      if (q.startsWith("SELECT owner_email")) {
        return { toArray: () => (ownerRow ? ([{ ...ownerRow }] as unknown as T[]) : []) };
      }
      if (q.startsWith("INSERT OR IGNORE INTO account_owner")) {
        if (!ownerRow) {
          ownerRow = {
            owner_email: String(bindings[0]),
            created_at: String(bindings[1]),
          };
        }
        return { toArray: () => [] };
      }
      if (q.startsWith("SELECT COUNT(*) AS cnt FROM ")) {
        return { toArray: () => ([{ cnt: 0 }] as unknown as T[]) };
      }
      if (q.startsWith("DELETE FROM account_owner")) {
        if (ownerRow && ownerRow.owner_email === String(bindings[0])) {
          ownerRow = null;
        }
        return { toArray: () => [] };
      }
      return { toArray: () => [] };
    },
  };
}

class FakeIdentityStub implements IdentityStub {
  public username: string | null = null;
  public pendingUsername: string | null = null;
  private claimHash: string | null = null;
  constructor(public readonly email: string) {}

  async createChallenge(): Promise<{ ok: false; status: number; error: string }> {
    throw new Error("unused");
  }
  async verifyChallenge(): Promise<{ ok: false; status: number; error: string }> {
    throw new Error("unused");
  }
  async getLinkedUsername(): Promise<string | null> {
    return this.username;
  }
  async issueVerifiedClaimToken(rawEmail: string) {
    const email = parseNormalizedEmail(rawEmail);
    if (this.username) {
      return {
        ok: true as const,
        value: { status: "existing_user" as const, email, username: this.username },
      };
    }
    const claimToken = generateClaimToken(email);
    this.claimHash = await hashClaimToken(claimToken);
    return {
      ok: true as const,
      value: {
        status: "needs_username" as const,
        email,
        claimToken,
        suggestedUsername: deriveBaseUsername(email),
      },
    };
  }
  async unlinkStaleUsername(staleUsername: string) {
    if (this.username === staleUsername) {
      this.username = null;
      this.pendingUsername = null;
    }
    return this.issueVerifiedClaimToken(this.email);
  }
  async beginUsernameClaim(rawClaimToken: string, rawUsername: string) {
    const candidate = parseUsername(rawUsername);
    const h = await hashClaimToken(rawClaimToken);
    if (!this.claimHash || h !== this.claimHash) {
      return { ok: false as const, status: 401, error: "Invalid claim token" };
    }
    if (this.username) {
      return {
        ok: true as const,
        value: { status: "already_linked" as const, email: this.email, username: this.username },
      };
    }
    const previousPending =
      this.pendingUsername && this.pendingUsername !== candidate ? this.pendingUsername : null;
    this.pendingUsername = candidate;
    return {
      ok: true as const,
      value: { status: "ready" as const, email: this.email, candidate, previousPending },
    };
  }
  async finishUsernameClaim(rawClaimToken: string, claimedUsername: string) {
    const username = parseUsername(claimedUsername);
    const h = await hashClaimToken(rawClaimToken);
    if (!this.claimHash || h !== this.claimHash) {
      return { ok: false as const, status: 401, error: "Invalid claim token" };
    }
    if (this.username) {
      return { ok: true as const, value: { email: this.email, username: this.username } };
    }
    if (this.pendingUsername !== username) {
      return { ok: false as const, status: 409, error: "Superseded" };
    }
    this.username = username;
    this.pendingUsername = null;
    this.claimHash = null;
    return { ok: true as const, value: { email: this.email, username } };
  }
  async clearPendingUsername(_rawClaimToken: string, failedUsername: string) {
    if (this.pendingUsername === failedUsername) {
      this.pendingUsername = null;
    }
  }
}

describe("Cloudflare Access zero-OTP SSO", () => {
  const TEAM = "cf-lostera-individual-account.cloudflareaccess.com";
  const AUD = "be1de71d1209b5e546996d09ff02c9b01bd948e1606afa4640a856fa5e96fa2b";
  const origFetch = globalThis.fetch;

  let privateKey: CryptoKey;
  let publicJwk: JsonWebKey;

  beforeEach(async () => {
    clearJwksCache();
    const pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    privateKey = pair.privateKey;
    publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `https://${TEAM}/cdn-cgi/access/certs`) {
        return Response.json({ keys: [{ ...publicJwk, kid: "k1", alg: "RS256", use: "sig" }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    clearJwksCache();
  });

  function makeCluster() {
    const identities = new Map<string, FakeIdentityStub>();
    const accountSqls = new Map<string, OwnerSqlStorage>();
    const resolveIdentity = (email: string): FakeIdentityStub => {
      const key = parseNormalizedEmail(email);
      let stub = identities.get(key);
      if (!stub) {
        stub = new FakeIdentityStub(key);
        identities.set(key, stub);
      }
      return stub;
    };
    const resolveAccountStub = (username: string): AccountStub => {
      let sql = accountSqls.get(username);
      if (!sql) {
        sql = makeFakeAccountOwnershipSql();
        accountSqls.set(username, sql);
      }
      const capturedSql = sql;
      return {
        ownership: async (action: AccountOwnershipAction | { readonly type: "delete_account"; readonly username: string }) => {
          if (action.type === "delete_account") {
            return {
              ok: true as const,
              value: {
                type: "delete_account" as const,
                result: { username: action.username, email: "lostera@cloudflare.com", reposDeleted: 2 },
              },
            };
          }
          return {
            ok: true as const,
            value: executeAccountOwnershipAction(capturedSql, action),
          };
        },
        revokeAllSessions: async (_keepDeviceId?: string) => ({ revoked: 2 }),
        listServers: async () => ({ servers: [] }),
        listWorkspaces: async (_userId: string, opts?: { includeTokens?: boolean }) => ({
          ok: true as const,
          value: [
            {
              name: "demo",
              repo: "u-lostera-ws-demo",
              remote: "https://artifacts.example.com/u-lostera-ws-demo.git",
              token: opts?.includeTokens ? "tok_should_be_redacted" : "",
              createdAt: "2026-12-11T00:00:00.000Z",
              lastCommit: null,
              fileCount: 1,
            },
          ],
        }),
        ensureWorkspace: async (
          _userId: string,
          wsName: string,
          opts?: { allowRecreateDeleted?: boolean },
        ) => {
          if (!opts?.allowRecreateDeleted) {
            return {
              ok: false as const,
              status: 410,
              error: `Workspace "${wsName}" was deleted`,
              errorCode: "workspace_deleted",
            };
          }
          return {
            ok: true as const,
            value: {
              name: wsName,
              repo: `u-lostera-ws-${wsName}`,
              remote: `https://artifacts.example.com/u-lostera-ws-${wsName}.git`,
              token: "tok_should_be_redacted",
              createdAt: "2026-12-11T00:00:00.000Z",
              created: true,
            },
          };
        },
        repoFiles: async () => ({ ok: true, value: { files: [], commitOid: null } }),
        login: async (userId: string, deviceName: string) => ({
          ok: true,
          value: {
            userId,
            deviceId: "dev-1",
            deviceName,
            token: `mcpfs_tok_${btoa(userId)}.secret123456789012345678901234567890`,
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          },
        }),
      } as unknown as AccountStub;
    };
    const deps: ShardedAuthDeps = {
      resolveIdentity,
      resolveAccount: (username) => ({
        ownership: (action) => resolveAccountStub(username).ownership!(action),
      }),
    };
    return { identities, accountSqls, resolveIdentity, resolveAccountStub, deps };
  }

  it("auto-provisions handle via 2PC, avoids collisions, and recovers stale links", async () => {
    const { deps, identities, accountSqls } = makeCluster();

    const first = await ensureAccessUserSharded("lostera@cloudflare.com", deps);
    expect(first).toEqual({ email: "lostera@cloudflare.com", username: "lostera" });

    // Second call uses fast path and returns identical handle
    const second = await ensureAccessUserSharded("lostera@cloudflare.com", deps);
    expect(second).toEqual({ email: "lostera@cloudflare.com", username: "lostera" });

    // Different email with same local-part gets numeric suffix without overwriting
    const collision = await ensureAccessUserSharded("lostera@other.example", deps);
    expect(collision).toEqual({ email: "lostera@other.example", username: "lostera-2" });

    // Stale link recovery: wipe lostera's account and assign it to someone else
    accountSqls.delete("lostera");
    const hijacker = await ensureAccessUserSharded("newowner@example.com", deps);
    expect(hijacker.username).toBe("newowner");
    // Manually point lostera@cloudflare.com's stale identity at "newowner"
    identities.get("lostera@cloudflare.com")!.username = "newowner";
    const recovered = await ensureAccessUserSharded("lostera@cloudflare.com", deps);
    expect(recovered.username).toBe("lostera");
  });

  it("logs browsers straight into /mcp_servers via Cf-Access-Jwt-Assertion, enforces CSRF, and disables email signup", async () => {
    const { resolveIdentity, resolveAccountStub } = makeCluster();
    const now = Math.floor(Date.now() / 1000);
    const jwt = await signRs256Jwt(
      privateKey,
      { alg: "RS256", kid: "k1" },
      {
        iss: `https://${TEAM}`,
        aud: [AUD],
        email: "lostera@cloudflare.com",
        exp: now + 300,
        nbf: now - 10,
      },
    );
    const authEnv = { CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD };
    const origin = "https://mcpfs.lostera.me.cloudflare.dev";

    // 1. GET / with Accept: text/html redirects straight to /mcp_servers (not /auth/login!)
    const rootRes = await handleWorkerRequest(
      new Request(`${origin}/`, {
        headers: { Accept: "text/html", "Cf-Access-Jwt-Assertion": jwt },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get("Location")).toBe("/mcp_servers");

    // 2. GET /auth/login while authenticated via Access also redirects straight to /mcp_servers
    const loginRes = await handleWorkerRequest(
      new Request(`${origin}/auth/login?next=%2Fworkspaces`, {
        headers: { "Cf-Access-Jwt-Assertion": jwt },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(loginRes.status).toBe(302);
    expect(loginRes.headers.get("Location")).toBe("/workspaces");

    // 3. GET /api/me returns authenticated Access session with auto-claimed handle "lostera"
    const meRes = await handleWorkerRequest(
      new Request(`${origin}/api/me`, {
        headers: { "Cf-Access-Jwt-Assertion": jwt },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({
      authenticated: true,
      authMode: "cloudflare-access",
      username: "lostera",
      email: "lostera@cloudflare.com",
      mcpUrl: `${origin}/mcp`,
    });

    // 4. GET /api/skills (which uses authenticateContextDeviceOrWebCookie) works via Access JWT
    const skillsRes = await handleWorkerRequest(
      new Request(`${origin}/api/skills`, {
        headers: { "Cf-Access-Jwt-Assertion": jwt },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(skillsRes.status).toBe(200);

    // 5. Cross-origin mutation with Access JWT is blocked by CSRF check (403)
    const csrfRes = await handleWorkerRequest(
      new Request(`${origin}/api/auth/logout`, {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": jwt,
          Origin: "https://evil.example",
        },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(csrfRes.status).toBe(403);

    // 6. Same-origin POST /api/auth/logout returns Cloudflare Access logout URL
    const logoutRes = await handleWorkerRequest(
      new Request(`${origin}/api/auth/logout`, {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": jwt,
          Origin: origin,
        },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(logoutRes.status).toBe(200);
    expect(await logoutRes.json()).toEqual({ ok: true, logoutUrl: "/cdn-cgi/access/logout" });

    // 7. Public email OTP signup is disabled (403) in Access-only mode without EMAIL binding
    const startRes = await handleWorkerRequest(
      new Request(`${origin}/api/auth/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "stranger@example.com", web: true }),
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(startRes.status).toBe(403);

    // 8. CLI `POST /api/login` with Access JWT mints a device token for the SAME handle "lostera"
    const cliLoginRes = await handleWorkerRequest(
      new Request(`${origin}/api/login`, {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": jwt,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ deviceName: "macbook" }),
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(cliLoginRes.status).toBe(200);
    expect(await cliLoginRes.json()).toMatchObject({ userId: "lostera", deviceName: "macbook" });

    // 9. Cloudflare Access browser sessions redact workspace tokens and allow recreating tombstoned workspaces
    const wsListRes = await handleWorkerRequest(
      new Request(`${origin}/api/workspaces`, {
        headers: { "Cf-Access-Jwt-Assertion": jwt },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(wsListRes.status).toBe(200);
    const wsListJson = (await wsListRes.json()) as { workspaces: Array<Record<string, unknown>> };
    expect(wsListJson.workspaces).toHaveLength(1);
    expect(wsListJson.workspaces[0]).not.toHaveProperty("token");

    const wsCreateRes = await handleWorkerRequest(
      new Request(`${origin}/api/workspaces/demo`, {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": jwt,
          Origin: origin,
        },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(wsCreateRes.status).toBe(200);
    const wsCreateJson = (await wsCreateRes.json()) as Record<string, unknown>;
    expect(wsCreateJson.name).toBe("demo");
    expect(wsCreateJson).not.toHaveProperty("token");

    // 10. Stripped-header browser Access cookie mutation & cross-origin Referer are blocked (CSRF)
    const strippedCookieCsrf = await handleWorkerRequest(
      new Request(`${origin}/api/sessions/revoke-others`, {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": jwt,
          Cookie: `CF_Authorization=${jwt}`,
        },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(strippedCookieCsrf.status).toBe(403);

    const badRefererCsrf = await handleWorkerRequest(
      new Request(`${origin}/api/sessions/revoke-others`, {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": jwt,
          Referer: "https://evil.example/form",
        },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(badRefererCsrf.status).toBe(403);

    // 11. /api/auth/complete and /auth/click are also disabled (403) in Access-only mode
    const completeRes = await handleWorkerRequest(
      new Request(`${origin}/api/auth/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ step: "verify_code", email: "a@b.com", code: "123456" }),
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(completeRes.status).toBe(403);

    const clickRes = await handleWorkerRequest(
      new Request(`${origin}/auth/click?code=123456`),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(clickRes.status).toBe(403);

    // 12. Settings actions under Access: revoke-others works, and delete sessions / delete account return logoutUrl
    const revokeOthersRes = await handleWorkerRequest(
      new Request(`${origin}/api/sessions/revoke-others`, {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": jwt,
          Origin: origin,
        },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(revokeOthersRes.status).toBe(200);
    expect(await revokeOthersRes.json()).toEqual({ revoked: 2, keptDeviceId: null });

    const revokeAllRes = await handleWorkerRequest(
      new Request(`${origin}/api/sessions`, {
        method: "DELETE",
        headers: {
          "Cf-Access-Jwt-Assertion": jwt,
          Origin: origin,
        },
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(revokeAllRes.status).toBe(200);
    expect(await revokeAllRes.json()).toMatchObject({
      revoked: 2,
      logoutUrl: "/cdn-cgi/access/logout",
    });

    const deleteAcctRes = await handleWorkerRequest(
      new Request(`${origin}/api/account`, {
        method: "DELETE",
        headers: {
          "Cf-Access-Jwt-Assertion": jwt,
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ confirmUsername: "lostera" }),
      }),
      authEnv,
      resolveAccountStub,
      { resolveIdentityStub: resolveIdentity },
    );
    expect(deleteAcctRes.status).toBe(200);
    expect(await deleteAcctRes.json()).toMatchObject({
      deleted: true,
      username: "lostera",
      logoutUrl: "/cdn-cgi/access/logout",
    });
  });
});
