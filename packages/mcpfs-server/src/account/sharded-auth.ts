import {
  extractEmailFromClaimToken,
  parseNormalizedEmail,
  parseUsername,
} from "../email-auth";
import { HttpError } from "../types";
import type {
  ClaimUsernameResult,
  StartChallengeResult,
  VerifyChallengeResult,
} from "./directory-do";
import type { Identity } from "./identity-do";
import type { AccountOwnerProfile, ClaimOwnershipResult } from "./ownership";
import { type DoResult } from "./repos";

function unwrapDoResult<T>(res: DoResult<T>): T {
  if (res.ok) {
    return res.value;
  }
  throw new HttpError(res.status, res.error, res.details);
}

export type IdentityStub = Pick<
  Identity,
  | "createChallenge"
  | "verifyChallenge"
  | "beginUsernameClaim"
  | "finishUsernameClaim"
  | "clearPendingUsername"
  | "seedLegacyLink"
  | "getLinkedUsername"
>;

export interface AccountOwnershipStub {
  claimOwnership(rawEmail: string, createdAt?: string): Promise<DoResult<ClaimOwnershipResult>>;
  releaseUnlinkedOwnership(rawEmail: string): Promise<boolean>;
  getOwnerProfile(username: string): Promise<AccountOwnerProfile | null>;
}

export interface LegacyDirectoryMigrationStub {
  getAccountProfile?(username: string): Promise<AccountOwnerProfile | null>;
  findUserByEmail?(email: string): Promise<AccountOwnerProfile | null>;
  listAllUsersForMigration?(): Promise<readonly AccountOwnerProfile[]>;
}

export interface ShardedAuthDeps {
  readonly resolveIdentity: (normalizedEmail: string) => IdentityStub;
  readonly resolveAccount: (username: string) => AccountOwnershipStub;
  readonly resolveLegacyDirectory?: () => LegacyDirectoryMigrationStub;
}

export async function startChallengeSharded(
  rawEmail: string,
  deps: ShardedAuthDeps,
): Promise<StartChallengeResult> {
  const email = parseNormalizedEmail(rawEmail);
  const identity = deps.resolveIdentity(email);
  return unwrapDoResult(await identity.createChallenge(email));
}

export async function verifyChallengeSharded(
  rawEmail: string,
  rawCode: string,
  deps: ShardedAuthDeps,
): Promise<VerifyChallengeResult> {
  const email = parseNormalizedEmail(rawEmail);
  const identity = deps.resolveIdentity(email);
  const verified = unwrapDoResult(await identity.verifyChallenge(email, rawCode));
  if (verified.status === "existing_user") {
    return verified;
  }

  // Deploy-1 transition fallback: if this email already existed in the legacy
  // singleton directory, backfill BOTH Account(username) and Identity(email)
  // atomically so existing users sign straight in with zero disruption.
  const legacyDir = deps.resolveLegacyDirectory?.();
  if (legacyDir?.findUserByEmail) {
    const legacy = await legacyDir.findUserByEmail(email);
    if (legacy) {
      const account = deps.resolveAccount(legacy.username);
      const cas = unwrapDoResult(
        await account.claimOwnership(legacy.email, legacy.createdAt),
      );
      if (cas.status !== "conflict") {
        unwrapDoResult(
          await identity.seedLegacyLink(legacy.email, legacy.username, legacy.createdAt),
        );
        return {
          status: "existing_user",
          email: legacy.email,
          username: legacy.username,
        };
      }
    }
  }

  return verified;
}

export async function claimUsernameSharded(
  rawClaimToken: string,
  rawUsername: string,
  deps: ShardedAuthDeps,
): Promise<ClaimUsernameResult> {
  const candidate = parseUsername(rawUsername);
  const emailFromToken = extractEmailFromClaimToken(rawClaimToken);
  if (!emailFromToken) {
    throw new HttpError(401, "Invalid or expired username claim token");
  }

  const identity = deps.resolveIdentity(emailFromToken);
  const began = unwrapDoResult(await identity.beginUsernameClaim(rawClaimToken, candidate));
  if (began.status === "already_linked") {
    return { email: began.email, username: began.username };
  }

  // If the user crashed after claiming a different unlinked handle and is now
  // switching handles, release that previous unlinked reservation via guarded CAS.
  if (began.previousPending) {
    const prevAccount = deps.resolveAccount(began.previousPending);
    await prevAccount.releaseUnlinkedOwnership(began.email);
  }

  // Deploy-1 transition guard: never let a new signup claim a username owned by
  // someone else in the legacy singleton directory before backfill finishes.
  const legacyDir = deps.resolveLegacyDirectory?.();
  if (legacyDir?.getAccountProfile) {
    const legacyOwner = await legacyDir.getAccountProfile(candidate);
    if (legacyOwner && legacyOwner.email !== began.email) {
      await identity.clearPendingUsername(rawClaimToken, candidate);
      throw new HttpError(409, `Username "${candidate}" is already taken`);
    }
  }

  // Strict CAS / if-unclaimed lock on Account(candidate).
  const account = deps.resolveAccount(candidate);
  const claimRes = unwrapDoResult(await account.claimOwnership(began.email));
  if (claimRes.status === "conflict") {
    await identity.clearPendingUsername(rawClaimToken, candidate);
    throw new HttpError(409, `Username "${candidate}" is already taken`);
  }

  return unwrapDoResult(await identity.finishUsernameClaim(rawClaimToken, candidate));
}

export async function resolveAccountProfileSharded(
  username: string,
  account: AccountOwnershipStub,
  deps?: Partial<Pick<ShardedAuthDeps, "resolveIdentity" | "resolveLegacyDirectory">>,
): Promise<AccountOwnerProfile | null> {
  const direct = await account.getOwnerProfile(username);
  if (direct) {
    return direct;
  }

  const legacyDir = deps?.resolveLegacyDirectory?.();
  if (!legacyDir?.getAccountProfile) {
    return null;
  }
  const legacy = await legacyDir.getAccountProfile(username);
  if (!legacy) {
    return null;
  }

  // Lazy self-healing backfill into Account + Identity during Deploy 1.
  const cas = unwrapDoResult(await account.claimOwnership(legacy.email, legacy.createdAt));
  if (cas.status !== "conflict" && deps?.resolveIdentity) {
    await deps.resolveIdentity(legacy.email).seedLegacyLink(
      legacy.email,
      legacy.username,
      legacy.createdAt,
    );
  }
  return legacy;
}

export async function backfillLegacyDirectoryUsers(
  deps: ShardedAuthDeps,
): Promise<{ migrated: number; skipped: number }> {
  const legacyDir = deps.resolveLegacyDirectory?.();
  if (!legacyDir?.listAllUsersForMigration) {
    return { migrated: 0, skipped: 0 };
  }
  const users = await legacyDir.listAllUsersForMigration();
  let migrated = 0;
  let skipped = 0;
  for (const user of users) {
    const cas = unwrapDoResult(
      await deps.resolveAccount(user.username).claimOwnership(user.email, user.createdAt),
    );
    if (cas.status === "conflict") {
      skipped += 1;
      continue;
    }
    unwrapDoResult(
      await deps
        .resolveIdentity(user.email)
        .seedLegacyLink(user.email, user.username, user.createdAt),
    );
    migrated += 1;
  }
  return { migrated, skipped };
}
