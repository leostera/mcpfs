import { describe, expect, it } from "vitest";
import {
  extractTenantSubdomain,
  isPublicDomainHost,
  resolveAccountUrl,
  resolvePublicDomain,
} from "../../src/email-auth";
import { resolveAccountWebOrigin } from "../../src/account/web-auth";
import {
  sealOAuthClient,
  unsealOAuthClient,
} from "../../src/account/mcp-oauth-as";
import {
  claimAccountOwnershipCas,
  executeAccountOwnershipAction,
  readAccountOwnerProfile,
  releaseUnlinkedAccountOwnershipCas,
  type AccountOwnershipAction,
  type OwnerSqlStorage,
} from "../../src/account/identity/ownership";
import {
  claimUsernameSharded,
  resolveAccountProfileSharded,
  startChallengeSharded,
  verifyChallengeSharded,
  type AccountOwnershipStub,
  type IdentityStub,
} from "../../src/account/identity/sharded-auth";
import {
  extractEmailFromClaimToken,
  generateClaimToken,
  hashAuthCode,
  hashClaimToken,
  parseNormalizedEmail,
  parseUsername,
  timingSafeEqualHex,
} from "../../src/email-auth";
import { HttpError } from "../../src/types";

function makeFakeSql(
  counts: { sessions?: number; servers?: number; workspaces?: number; agents?: number } = {},
): OwnerSqlStorage {
  let ownerRow: { owner_email: string; created_at: string } | null = null;
  return {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
      const q = query.trim();
      const empty: T[] = [];
      if (q.startsWith("CREATE TABLE")) {
        return { toArray: () => empty };
      }
      if (q.startsWith("SELECT owner_email")) {
        const rows: Record<string, SqlStorageValue>[] = ownerRow ? [{ ...ownerRow }] : [];
        return { toArray: () => rows.filter((r): r is T => typeof r.owner_email === "string") };
      }
      if (q.startsWith("INSERT OR IGNORE INTO account_owner")) {
        if (!ownerRow) {
          ownerRow = {
            owner_email: String(bindings[0]),
            created_at: String(bindings[1]),
          };
        }
        return { toArray: () => empty };
      }
      if (q.startsWith("SELECT COUNT(*) AS cnt FROM ")) {
        const tbl = q.slice("SELECT COUNT(*) AS cnt FROM ".length).trim();
        const cnt =
          tbl === "device_sessions"
            ? (counts.sessions ?? 0)
            : tbl === "servers"
              ? (counts.servers ?? 0)
              : tbl === "workspaces"
                ? (counts.workspaces ?? 0)
                : (counts.agents ?? 0);
        const rows: Record<string, SqlStorageValue>[] = [{ cnt }];
        return { toArray: () => rows.filter((r): r is T => typeof r.cnt === "number") };
      }
      if (q.startsWith("DELETE FROM account_owner")) {
        if (ownerRow && ownerRow.owner_email === String(bindings[0])) {
          ownerRow = null;
        }
        return { toArray: () => empty };
      }
      throw new Error(`Unexpected SQL: ${q}`);
    },
  };
}

class FakeAccountOwnership implements AccountOwnershipStub {
  readonly counts = { sessions: 0 };
  readonly sql = makeFakeSql(this.counts);

  async ownership(action: AccountOwnershipAction) {
    return {
      ok: true as const,
      value: executeAccountOwnershipAction(this.sql, action),
    };
  }
}

class FakeIdentity implements IdentityStub {
  email = "";
  username: string | null = null;
  pending: string | null = null;
  codeHash: string | null = null;
  claimHash: string | null = null;

  async createChallenge(rawEmail: string) {
    const email = parseNormalizedEmail(rawEmail);
    this.email = email;
    const code = "424242";
    this.codeHash = await hashAuthCode(email, code);
    return {
      ok: true as const,
      value: { email, code, expiresInSeconds: 600 },
    };
  }

  async verifyChallenge(rawEmail: string, rawCode: string) {
    const email = parseNormalizedEmail(rawEmail);
    const expected = await hashAuthCode(email, rawCode);
    if (!this.codeHash || !timingSafeEqualHex(expected, this.codeHash)) {
      return { ok: false as const, status: 401, error: "Invalid verification code" };
    }
    this.codeHash = null;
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
        suggestedUsername: email.split("@")[0] ?? "user",
      },
    };
  }

  private async checkClaim(rawClaimToken: string): Promise<boolean> {
    if (!this.claimHash) return false;
    const h = await hashClaimToken(rawClaimToken);
    return timingSafeEqualHex(h, this.claimHash);
  }

  async beginUsernameClaim(rawClaimToken: string, rawUsername: string) {
    const candidate = parseUsername(rawUsername);
    if (!(await this.checkClaim(rawClaimToken))) {
      return { ok: false as const, status: 401, error: "Invalid claim token" };
    }
    if (this.username) {
      this.claimHash = null;
      return {
        ok: true as const,
        value: { status: "already_linked" as const, email: this.email, username: this.username },
      };
    }
    const previousPending = this.pending && this.pending !== candidate ? this.pending : null;
    this.pending = candidate;
    return {
      ok: true as const,
      value: { status: "ready" as const, email: this.email, candidate, previousPending },
    };
  }

  async finishUsernameClaim(rawClaimToken: string, claimedUsername: string) {
    if (!(await this.checkClaim(rawClaimToken))) {
      return { ok: false as const, status: 401, error: "Invalid claim token" };
    }
    if (this.username) {
      this.claimHash = null;
      return { ok: true as const, value: { email: this.email, username: this.username } };
    }
    if (this.pending !== claimedUsername) {
      return {
        ok: false as const,
        status: 409,
        error: "Username claim was superseded by another request",
      };
    }
    this.username = claimedUsername;
    this.pending = null;
    this.claimHash = null;
    return { ok: true as const, value: { email: this.email, username: claimedUsername } };
  }

  async unlinkStaleUsername(staleUsername: string) {
    if (this.username === staleUsername) {
      this.username = null;
      this.pending = null;
    }
    const claimToken = generateClaimToken(this.email);
    this.claimHash = await hashClaimToken(claimToken);
    return {
      ok: true as const,
      value: {
        status: "needs_username" as const,
        email: this.email,
        claimToken,
        suggestedUsername: this.email.split("@")[0] ?? "user1",
      },
    };
  }

  async clearPendingUsername(rawClaimToken: string, failedUsername: string) {
    if ((await this.checkClaim(rawClaimToken)) && this.pending === failedUsername) {
      this.pending = null;
    }
  }

  async getLinkedUsername() {
    return this.username;
  }
}

describe("CAS ownership primitives (Account)", () => {
  it("enforces strict CAS/if-unclaimed claimOwnership and guarded release", () => {
    const counts = { sessions: 0 };
    const sql = makeFakeSql(counts);

    const c1 = claimAccountOwnershipCas(sql, "Alice@Example.com", "2026-12-09T00:00:00Z");
    expect(c1).toEqual({
      status: "claimed",
      email: "alice@example.com",
      createdAt: "2026-12-09T00:00:00Z",
    });

    const c2 = claimAccountOwnershipCas(sql, "alice@example.com");
    expect(c2.status).toBe("already_owned_by_caller");

    const c3 = claimAccountOwnershipCas(sql, "bob@example.com");
    expect(c3).toEqual({ status: "conflict" });
    expect(readAccountOwnerProfile(sql, "alice")?.email).toBe("alice@example.com");

    expect(releaseUnlinkedAccountOwnershipCas(sql, "bob@example.com")).toBe(false);

    counts.sessions = 1;
    expect(releaseUnlinkedAccountOwnershipCas(sql, "alice@example.com")).toBe(false);
    expect(readAccountOwnerProfile(sql, "alice")?.email).toBe("alice@example.com");

    counts.sessions = 0;
    expect(releaseUnlinkedAccountOwnershipCas(sql, "alice@example.com")).toBe(true);
    expect(readAccountOwnerProfile(sql, "alice")).toBeNull();
  });
});

describe("Sharded Identity <-> Account signup, races & crash recovery", () => {
  function createCluster() {
    const identities = new Map<string, FakeIdentity>();
    const accounts = new Map<string, FakeAccountOwnership>();
    const resolveIdentity = (email: string) => {
      let id = identities.get(email);
      if (!id) {
        id = new FakeIdentity();
        identities.set(email, id);
      }
      return id;
    };
    const resolveAccount = (username: string) => {
      let acc = accounts.get(username);
      if (!acc) {
        acc = new FakeAccountOwnership();
        accounts.set(username, acc);
      }
      return acc;
    };
    return { identities, accounts, deps: { resolveIdentity, resolveAccount } };
  }

  it("embeds email in claimToken for O(1) routing and enforces 409 race exclusion", async () => {
    const { deps } = createCluster();

    const aliceStart = await startChallengeSharded("alice@example.com", deps);
    const bobStart = await startChallengeSharded("bob@example.com", deps);
    const aliceVer = await verifyChallengeSharded("alice@example.com", aliceStart.code, deps);
    const bobVer = await verifyChallengeSharded("bob@example.com", bobStart.code, deps);
    expect(aliceVer.status).toBe("needs_username");
    expect(bobVer.status).toBe("needs_username");
    if (aliceVer.status !== "needs_username" || bobVer.status !== "needs_username") return;

    expect(extractEmailFromClaimToken(aliceVer.claimToken)).toBe("alice@example.com");

    const aliceClaim = await claimUsernameSharded(aliceVer.claimToken, "cool", deps);
    expect(aliceClaim).toEqual({ email: "alice@example.com", username: "cool" });

    const profile = await resolveAccountProfileSharded("cool", deps.resolveAccount("cool"));
    expect(profile?.email).toBe("alice@example.com");

    await expect(claimUsernameSharded(bobVer.claimToken, "cool", deps)).rejects.toMatchObject({
      status: 409,
    });
    const bobClaim = await claimUsernameSharded(bobVer.claimToken, "cool2", deps);
    expect(bobClaim).toEqual({ email: "bob@example.com", username: "cool2" });
  });

  it("recovers from mid-claim crash on retry AND releases handle if user switches", async () => {
    const { deps, accounts } = createCluster();

    const start = await startChallengeSharded("alice@example.com", deps);
    const ver = await verifyChallengeSharded("alice@example.com", start.code, deps);
    if (ver.status !== "needs_username") throw new Error("expected needs_username");

    const idAlice = deps.resolveIdentity("alice@example.com");
    await idAlice.beginUsernameClaim(ver.claimToken, "handle1");
    await deps.resolveAccount("handle1").ownership({ type: "claim", email: "alice@example.com" });
    const h1 = accounts.get("handle1");
    expect(h1 ? readAccountOwnerProfile(h1.sql, "handle1")?.email : null).toBe("alice@example.com");

    const claimed = await claimUsernameSharded(ver.claimToken, "handle2", deps);
    expect(claimed).toEqual({ email: "alice@example.com", username: "handle2" });
    expect(h1 ? readAccountOwnerProfile(h1.sql, "handle1") : "missing").toBeNull();
    const h2 = accounts.get("handle2");
    expect(h2 ? readAccountOwnerProfile(h2.sql, "handle2")?.email : null).toBe("alice@example.com");

    const bobStart = await startChallengeSharded("bob@example.com", deps);
    const bobVer = await verifyChallengeSharded("bob@example.com", bobStart.code, deps);
    if (bobVer.status !== "needs_username") throw new Error("expected needs_username");
    const bobClaim = await claimUsernameSharded(bobVer.claimToken, "handle1", deps);
    expect(bobClaim.username).toBe("handle1");
  });

  it("releases orphaned Account claim when concurrent same-email claims race for two handles", async () => {
    const { deps, accounts } = createCluster();

    const start = await startChallengeSharded("alice@example.com", deps);
    const ver = await verifyChallengeSharded("alice@example.com", start.code, deps);
    if (ver.status !== "needs_username") throw new Error("expected needs_username");

    // Simulate the exact concurrent interleaving:
    // Req 1 begins handleA -> Req 2 begins handleB (overwriting pending) ->
    // Req 1 claims Account(handleA) -> Req 2 claims Account(handleB) and finishes ->
    // Req 1 reaches finishUsernameClaim and gets 401/409 -> MUST release Account(handleA)!
    const origResolveAccount = deps.resolveAccount;
    let releaseReq1AccountClaim!: () => void;
    const req1Begun = new Promise<void>((resolve) => {
      releaseReq1AccountClaim = resolve;
    });
    let req2Finished!: () => void;
    const waitReq2Done = new Promise<void>((resolve) => {
      req2Finished = resolve;
    });

    const racingDeps = {
      resolveIdentity: deps.resolveIdentity,
      resolveAccount: (username: string) => {
        const inner = origResolveAccount(username);
        if (username !== "handlea") return inner;
        return {
          ownership: async (action: Parameters<typeof inner.ownership>[0]) => {
            if (action.type === "claim") {
              // Let Req 2 run begin + claim + finish while Req 1 is between begin and claim!
              releaseReq1AccountClaim();
              await waitReq2Done;
            }
            return inner.ownership(action);
          },
        };
      },
    };

    const req1 = claimUsernameSharded(ver.claimToken, "handlea", racingDeps).catch((e) => e);
    await req1Begun;
    const req2 = await claimUsernameSharded(ver.claimToken, "handleb", deps);
    expect(req2).toEqual({ email: "alice@example.com", username: "handleb" });
    req2Finished();

    const req1Outcome = await req1;
    expect(req1Outcome).toBeInstanceOf(HttpError);

    // Crucial invariant: handlea MUST NOT be permanently squatted by alice!
    const handleA = accounts.get("handlea");
    expect(handleA ? readAccountOwnerProfile(handleA.sql, "handlea") : null).toBeNull();

    // Another user (bob) can cleanly claim handlea!
    const bobStart = await startChallengeSharded("bob@example.com", deps);
    const bobVer = await verifyChallengeSharded("bob@example.com", bobStart.code, deps);
    if (bobVer.status !== "needs_username") throw new Error("expected needs_username");
    const bobClaim = await claimUsernameSharded(bobVer.claimToken, "handlea", deps);
    expect(bobClaim).toEqual({ email: "bob@example.com", username: "handlea" });
  });

  it("blocks account takeover when a stale Identity still points to a deleted & reclaimed handle", async () => {
    const { deps, identities, accounts } = createCluster();

    // 1. Alice registers and claims "sharedname".
    const aStart = await startChallengeSharded("alice@example.com", deps);
    const aVer = await verifyChallengeSharded("alice@example.com", aStart.code, deps);
    if (aVer.status !== "needs_username") throw new Error("expected needs_username");
    await claimUsernameSharded(aVer.claimToken, "sharedname", deps);

    // 2. Simulate a catastrophic partial delete where Account("sharedname") was wiped
    //    and reclaimed by Bob, while Identity("alice@example.com") STILL points to "sharedname"!
    accounts.delete("sharedname");
    const bStart = await startChallengeSharded("bob@example.com", deps);
    const bVer = await verifyChallengeSharded("bob@example.com", bStart.code, deps);
    if (bVer.status !== "needs_username") throw new Error("expected needs_username");
    await claimUsernameSharded(bVer.claimToken, "sharedname", deps);
    expect(identities.get("alice@example.com")?.username).toBe("sharedname");

    // 3. Alice signs in via OTP: verifyChallengeSharded MUST detect the ownership mismatch,
    //    NEVER return existing_user("sharedname"), unlink the stale handle, and require a new handle!
    const aRetryStart = await startChallengeSharded("alice@example.com", deps);
    const aRetryVer = await verifyChallengeSharded("alice@example.com", aRetryStart.code, deps);
    expect(aRetryVer.status).toBe("needs_username");
    expect(identities.get("alice@example.com")?.username).toBeNull();
    // Bob still exclusively owns "sharedname".
    const bobProfile = await resolveAccountProfileSharded("sharedname", deps.resolveAccount("sharedname"));
    expect(bobProfile?.email).toBe("bob@example.com");
  });
});

describe("Stateless sealed OAuth 2.1 DCR client_id", () => {
  const KEY = "test-master-key-material-for-stateless-oauth-dcr-v1";

  it("seals and unseals registered clients with zero storage and rejects tampering/expiry", async () => {
    const now = 1_765_000_000_000;
    const reg = await sealOAuthClient(
      {
        client_name: "Claude Desktop",
        redirect_uris: ["http://127.0.0.1:43210/callback"],
      },
      KEY,
      now,
    );
    expect(reg.clientId.startsWith("mcpfs_c1_")).toBe(true);

    const unsealed = await unsealOAuthClient(reg.clientId, KEY, now + 1000);
    expect(unsealed).toEqual(reg);

    expect(await unsealOAuthClient(reg.clientId, "wrong-key", now + 1000)).toBeNull();

    const tampered = `${reg.clientId.slice(0, -2)}AA`;
    expect(await unsealOAuthClient(tampered, KEY, now + 1000)).toBeNull();

    expect(await unsealOAuthClient(reg.clientId, KEY, reg.expiresAtMs + 1)).toBeNull();

    await expect(
      sealOAuthClient({ redirect_uris: ["javascript:alert(1)"] }, KEY, now),
    ).rejects.toBeInstanceOf(HttpError);
  });
});

describe("Self-hosted MCPFS_PUBLIC_DOMAIN routing and SPA metadata", () => {
  it("supports single-origin custom domains by default and subdomain tenancy when MCPFS_PUBLIC_DOMAIN is set", async () => {
    // 1. Single-origin custom domain (no MCPFS_PUBLIC_DOMAIN): no subdomain redirection
    const defaultDomain = resolvePublicDomain(undefined);
    expect(defaultDomain).toBe("mcpfs.xyz");
    expect(isPublicDomainHost("mcpfs.lostera.me.cloudflare.dev", defaultDomain)).toBe(false);
    expect(extractTenantSubdomain("mcpfs.lostera.me.cloudflare.dev", defaultDomain)).toBeNull();
    expect(
      resolveAccountWebOrigin(
        "https://mcpfs.lostera.me.cloudflare.dev",
        "mcpfs.lostera.me.cloudflare.dev",
        "alice",
        defaultDomain,
      ),
    ).toBe("https://mcpfs.lostera.me.cloudflare.dev");

    // 2. Explicit MCPFS_PUBLIC_DOMAIN enables custom wildcard tenant subdomains
    const customDomain = resolvePublicDomain("MCPFS.Acme.Dev.");
    expect(customDomain).toBe("mcpfs.acme.dev");
    expect(isPublicDomainHost("mcpfs.acme.dev", customDomain)).toBe(true);
    expect(extractTenantSubdomain("alice.mcpfs.acme.dev", customDomain)).toBe("alice");
    expect(
      resolveAccountWebOrigin("https://mcpfs.acme.dev", "mcpfs.acme.dev", "alice", customDomain),
    ).toBe("https://alice.mcpfs.acme.dev");
    expect(resolveAccountUrl(new URL("https://mcpfs.acme.dev/api"), "alice", customDomain)).toBe(
      "https://alice.mcpfs.acme.dev",
    );
  });
});
