import { describe, expect, it } from "vitest";
import {
  sealOAuthClient,
  unsealOAuthClient,
} from "../src/account/mcp-oauth-as";
import {
  claimAccountOwnershipCas,
  readAccountOwnerProfile,
  releaseUnlinkedAccountOwnershipCas,
} from "../src/account/ownership";
import {
  backfillLegacyDirectoryUsers,
  claimUsernameSharded,
  resolveAccountProfileSharded,
  startChallengeSharded,
  verifyChallengeSharded,
  type AccountOwnershipStub,
  type IdentityStub,
  type LegacyDirectoryMigrationStub,
} from "../src/account/sharded-auth";
import {
  extractEmailFromClaimToken,
  generateClaimToken,
  hashAuthCode,
  hashClaimToken,
  parseNormalizedEmail,
  parseUsername,
  timingSafeEqualHex,
} from "../src/email-auth";
import { HttpError } from "../src/types";

class FakeAccountOwnership implements AccountOwnershipStub {
  ownerEmail: string | null = null;
  createdAt: string | null = null;
  sessions = 0;

  async claimOwnership(rawEmail: string, createdAt?: string) {
    const email = parseNormalizedEmail(rawEmail);
    if (this.ownerEmail === null) {
      this.ownerEmail = email;
      this.createdAt = createdAt ?? new Date().toISOString();
      return {
        ok: true as const,
        value: { status: "claimed" as const, email, createdAt: this.createdAt },
      };
    }
    if (this.ownerEmail === email) {
      return {
        ok: true as const,
        value: {
          status: "already_owned_by_caller" as const,
          email,
          createdAt: this.createdAt ?? new Date().toISOString(),
        },
      };
    }
    return { ok: true as const, value: { status: "conflict" as const } };
  }

  async releaseUnlinkedOwnership(rawEmail: string): Promise<boolean> {
    const email = parseNormalizedEmail(rawEmail);
    if (this.ownerEmail !== email || this.sessions > 0) {
      return false;
    }
    this.ownerEmail = null;
    this.createdAt = null;
    return true;
  }

  async getOwnerProfile(username: string) {
    if (!this.ownerEmail || !this.createdAt) return null;
    return { username, email: this.ownerEmail, createdAt: this.createdAt };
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
    this.username = claimedUsername;
    this.pending = null;
    this.claimHash = null;
    return { ok: true as const, value: { email: this.email, username: claimedUsername } };
  }

  async clearPendingUsername(rawClaimToken: string, failedUsername: string) {
    if ((await this.checkClaim(rawClaimToken)) && this.pending === failedUsername) {
      this.pending = null;
    }
  }

  async seedLegacyLink(rawEmail: string, rawUsername: string) {
    this.email = parseNormalizedEmail(rawEmail);
    if (!this.username) {
      this.username = parseUsername(rawUsername);
      this.pending = null;
      this.claimHash = null;
    }
    return { ok: true as const, value: { email: this.email, username: this.username } };
  }

  async getLinkedUsername() {
    return this.username;
  }
}

function makeFakeSql(counts: { sessions?: number; servers?: number; workspaces?: number; agents?: number } = {}) {
  let ownerRow: { owner_email: string; created_at: string } | null = null;
  const sql = {
    exec<T>(query: string, ...bindings: unknown[]) {
      const q = query.trim();
      if (q.startsWith("CREATE TABLE")) {
        return { toArray: () => [] as T[] };
      }
      if (q.startsWith("SELECT owner_email")) {
        return { toArray: () => (ownerRow ? [ownerRow] : []) as T[] };
      }
      if (q.startsWith("INSERT OR IGNORE INTO account_owner")) {
        if (!ownerRow) {
          ownerRow = {
            owner_email: String(bindings[0]),
            created_at: String(bindings[1]),
          };
        }
        return { toArray: () => [] as T[] };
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
        return { toArray: () => [{ cnt }] as T[] };
      }
      if (q.startsWith("DELETE FROM account_owner")) {
        if (ownerRow && ownerRow.owner_email === String(bindings[0])) {
          ownerRow = null;
        }
        return { toArray: () => [] as T[] };
      }
      throw new Error(`Unexpected SQL: ${q}`);
    },
  };
  return sql as unknown as SqlStorage;
}

describe("CAS ownership primitives (Account)", () => {
  it("enforces strict CAS/if-unclaimed claimOwnership and guarded release", () => {
    const counts = { sessions: 0 };
    const sql = makeFakeSql(counts);

    // 1. Unclaimed -> claimed by Alice
    const c1 = claimAccountOwnershipCas(sql, "Alice@Example.com", "2026-12-09T00:00:00Z");
    expect(c1).toEqual({
      status: "claimed",
      email: "alice@example.com",
      createdAt: "2026-12-09T00:00:00Z",
    });

    // 2. Same email retries -> idempotent OK
    const c2 = claimAccountOwnershipCas(sql, "alice@example.com");
    expect(c2.status).toBe("already_owned_by_caller");

    // 3. Different email -> 409 conflict, never overwrites
    const c3 = claimAccountOwnershipCas(sql, "bob@example.com");
    expect(c3).toEqual({ status: "conflict" });
    expect(readAccountOwnerProfile(sql, "alice")?.email).toBe("alice@example.com");

    // 4. Wrong email cannot release
    expect(releaseUnlinkedAccountOwnershipCas(sql, "bob@example.com")).toBe(false);

    // 5. Once active (sessions > 0), even Alice cannot release
    counts.sessions = 1;
    expect(releaseUnlinkedAccountOwnershipCas(sql, "alice@example.com")).toBe(false);
    expect(readAccountOwnerProfile(sql, "alice")?.email).toBe("alice@example.com");

    // 6. Unlinked empty reservation releases cleanly for owner
    counts.sessions = 0;
    expect(releaseUnlinkedAccountOwnershipCas(sql, "alice@example.com")).toBe(true);
    expect(readAccountOwnerProfile(sql, "alice")).toBeNull();
  });
});

describe("Sharded Identity <-> Account signup, races, crash recovery & legacy backfill", () => {
  function createCluster(legacyUsers: { username: string; email: string; createdAt: string }[] = []) {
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
    const legacyDir: LegacyDirectoryMigrationStub = {
      async getAccountProfile(username) {
        return legacyUsers.find((u) => u.username === username) ?? null;
      },
      async findUserByEmail(email) {
        return legacyUsers.find((u) => u.email === email) ?? null;
      },
      async listAllUsersForMigration() {
        return legacyUsers;
      },
    };
    return {
      identities,
      accounts,
      deps: {
        resolveIdentity,
        resolveAccount,
        resolveLegacyDirectory: () => legacyDir,
      },
    };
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

    // Alice claims "cool"
    const aliceClaim = await claimUsernameSharded(aliceVer.claimToken, "cool", deps);
    expect(aliceClaim).toEqual({ email: "alice@example.com", username: "cool" });

    // Bob racing for "cool" gets 409 Conflict — and keeps his claimToken to claim "cool2"!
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

    // Simulate crash right after Identity.beginUsernameClaim("handle1") + Account("handle1").claimOwnership!
    const idAlice = deps.resolveIdentity("alice@example.com");
    await idAlice.beginUsernameClaim(ver.claimToken, "handle1");
    await deps.resolveAccount("handle1").claimOwnership("alice@example.com");
    expect(accounts.get("handle1")?.ownerEmail).toBe("alice@example.com");

    // Alice switches to "handle2": handle1 is cleanly released via guarded CAS!
    const claimed = await claimUsernameSharded(ver.claimToken, "handle2", deps);
    expect(claimed).toEqual({ email: "alice@example.com", username: "handle2" });
    expect(accounts.get("handle1")?.ownerEmail).toBeNull();
    expect(accounts.get("handle2")?.ownerEmail).toBe("alice@example.com");

    // Bob can now claim "handle1" — zero stranded username!
    const bobStart = await startChallengeSharded("bob@example.com", deps);
    const bobVer = await verifyChallengeSharded("bob@example.com", bobStart.code, deps);
    if (bobVer.status !== "needs_username") throw new Error("expected needs_username");
    const bobClaim = await claimUsernameSharded(bobVer.claimToken, "handle1", deps);
    expect(bobClaim.username).toBe("handle1");
  });

  it("lazily migrates and bulk-backfills legacy McpfsDirectory users with zero conflict", async () => {
    const legacy = [
      { username: "leostera", email: "leandro@ostera.io", createdAt: "2026-12-01T00:00:00Z" },
    ];
    const { deps } = createCluster(legacy);

    // Existing legacy user signing in is auto-backfilled and recognized as existing_user
    const start = await startChallengeSharded("leandro@ostera.io", deps);
    const ver = await verifyChallengeSharded("leandro@ostera.io", start.code, deps);
    expect(ver).toEqual({
      status: "existing_user",
      email: "leandro@ostera.io",
      username: "leostera",
    });

    // Profile resolves directly from Account("leostera")
    const profile = await resolveAccountProfileSharded(
      "leostera",
      deps.resolveAccount("leostera"),
      deps,
    );
    expect(profile?.email).toBe("leandro@ostera.io");

    // Bulk backfill is idempotent
    const res = await backfillLegacyDirectoryUsers(deps);
    expect(res).toEqual({ migrated: 1, skipped: 0 });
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

    // Wrong key rejected
    expect(await unsealOAuthClient(reg.clientId, "wrong-key", now + 1000)).toBeNull();

    // Tampered token rejected
    const tampered = `${reg.clientId.slice(0, -2)}AA`;
    expect(await unsealOAuthClient(tampered, KEY, now + 1000)).toBeNull();

    // Expired token rejected
    expect(await unsealOAuthClient(reg.clientId, KEY, reg.expiresAtMs + 1)).toBeNull();

    // Invalid redirect_uri rejected upfront
    await expect(
      sealOAuthClient({ redirect_uris: ["javascript:alert(1)"] }, KEY, now),
    ).rejects.toBeInstanceOf(HttpError);
  });
});
