import {
  deriveBaseUsername,
  extractEmailFromClaimToken,
  parseNormalizedEmail,
  parseUsername,
} from "../../email-auth.js";
import { HttpError } from "../../types.js";
import type { DoResult } from "../repos.js";
import type {
  ClaimUsernameResult,
  Identity,
  StartChallengeResult,
  VerifyChallengeResult,
} from "./identity-do.js";
import type {
  AccountOwnerProfile,
  AccountOwnershipAction,
} from "./ownership.js";
import type { AccountLifecycleActionResult } from "./privacy-data.js";

export type IdentityStub = Pick<
  Identity,
  | "createChallenge"
  | "verifyChallenge"
  | "beginUsernameClaim"
  | "finishUsernameClaim"
  | "clearPendingUsername"
  | "getLinkedUsername"
> & {
  readonly deleteIdentity?: Identity["deleteIdentity"];
  readonly unlinkStaleUsername?: Identity["unlinkStaleUsername"];
  readonly issueVerifiedClaimToken?: Identity["issueVerifiedClaimToken"];
};

export interface AccountOwnershipStub {
  ownership(action: AccountOwnershipAction): Promise<DoResult<AccountLifecycleActionResult>>;
}

export const IDENTITY_EMAIL_KEY_PREFIX = "mcpfs:email:";

export function identityKeyForEmail(normalizedEmail: string): string {
  return `${IDENTITY_EMAIL_KEY_PREFIX}${parseNormalizedEmail(normalizedEmail)}`;
}

export interface ShardedAuthDeps {
  readonly resolveIdentity: (normalizedEmail: string) => IdentityStub;
  readonly resolveAccount: (username: string) => AccountOwnershipStub;
}

function unwrapDoResult<T>(res: DoResult<T>): T {
  if (res.ok) {
    return res.value;
  }
  throw new HttpError(res.status, res.error, res.details);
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
    // Zero-trust ownership verification: never log an email into Account(username)
    // unless that Account DO's `account_owner` still matches this exact email.
    // Prevents account takeover if a previous deletion crashed leaving a stale
    // Identity link while another user later reclaimed the handle.
    const profile = await resolveAccountProfileSharded(
      verified.username,
      deps.resolveAccount(verified.username),
    );
    if (!profile || profile.email !== verified.email) {
      if (identity.unlinkStaleUsername) {
        return unwrapDoResult(await identity.unlinkStaleUsername(verified.username));
      }
      throw new HttpError(403, "Account ownership could not be verified; please sign up again");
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

  if (began.previousPending) {
    const prevAccount = deps.resolveAccount(began.previousPending);
    await prevAccount.ownership({ type: "release_unlinked", email: began.email });
  }

  const account = deps.resolveAccount(candidate);
  const claimOut = unwrapDoResult(
    await account.ownership({ type: "claim", email: began.email }),
  );
  if (claimOut.type !== "claim" || claimOut.result.status === "conflict") {
    await identity.clearPendingUsername(rawClaimToken, candidate);
    throw new HttpError(409, `Username "${candidate}" is already taken`);
  }

  try {
    const finished = unwrapDoResult(
      await identity.finishUsernameClaim(rawClaimToken, candidate),
    );
    if (finished.username !== candidate) {
      // Another concurrent request already linked this email to a different handle;
      // release the unlinked reservation we just created on `candidate`.
      await account
        .ownership({ type: "release_unlinked", email: began.email })
        .catch(() => undefined);
    }
    return finished;
  } catch (err) {
    // If finishUsernameClaim definitively rejected (expired/consumed token or
    // superseded by another concurrent claim), release our unlinked Account claim
    // so `candidate` is never permanently squatted.
    if (err instanceof HttpError && (err.status === 401 || err.status === 409)) {
      await account
        .ownership({ type: "release_unlinked", email: began.email })
        .catch(() => undefined);
    }
    throw err;
  }
}

export async function resolveAccountProfileSharded(
  username: string,
  account: AccountOwnershipStub,
): Promise<AccountOwnerProfile | null> {
  const out = unwrapDoResult(
    await account.ownership({ type: "get_profile", username }),
  );
  return out.type === "get_profile" ? out.profile : null;
}

const MAX_ACCESS_HANDLE_ATTEMPTS = 24;

function buildAccessCandidateUsername(base: string, attempt: number): string {
  if (attempt === 0) return base;
  const suffix = `-${attempt + 1}`;
  const trimmedBase = base.slice(0, Math.max(2, 32 - suffix.length)).replace(/-+$/, "");
  return parseUsername(`${trimmedBase || "user"}${suffix}`);
}

/**
 * Resolve or idempotently provision a sharded `Identity <-> Account` handle for
 * an email cryptographically verified by Cloudflare Access.
 *
 * Fast path (already linked): 2 O(1) DO reads (`Identity` + `Account`), 0 writes.
 * First visit: atomically claims `deriveBaseUsername(email)` (with numeric suffix
 * fallback on collision) using the standard 2PC claim flow.
 */
export async function ensureAccessUserSharded(
  rawEmail: string,
  deps: ShardedAuthDeps,
): Promise<ClaimUsernameResult> {
  const email = parseNormalizedEmail(rawEmail);
  const identity = deps.resolveIdentity(email);

  const linked = await identity.getLinkedUsername();
  if (linked !== null) {
    const profile = await resolveAccountProfileSharded(linked, deps.resolveAccount(linked));
    if (profile && profile.email === email) {
      return { email, username: linked };
    }
    if (identity.unlinkStaleUsername) {
      await identity.unlinkStaleUsername(linked);
    } else {
      throw new HttpError(403, "Account ownership could not be verified");
    }
  }

  if (!identity.issueVerifiedClaimToken) {
    throw new HttpError(501, "Cloudflare Access account provisioning is unavailable");
  }

  const issued = unwrapDoResult(await identity.issueVerifiedClaimToken(email));
  if (issued.status === "existing_user") {
    const profile = await resolveAccountProfileSharded(
      issued.username,
      deps.resolveAccount(issued.username),
    );
    if (profile && profile.email === email) {
      return { email, username: issued.username };
    }
    throw new HttpError(403, "Account ownership could not be verified");
  }

  const base = deriveBaseUsername(email);
  let claimToken = issued.claimToken;
  for (let attempt = 0; attempt < MAX_ACCESS_HANDLE_ATTEMPTS; attempt++) {
    const candidate = buildAccessCandidateUsername(base, attempt);
    try {
      return await claimUsernameSharded(claimToken, candidate, deps);
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) {
        const nowLinked = await identity.getLinkedUsername();
        if (nowLinked !== null) {
          const profile = await resolveAccountProfileSharded(
            nowLinked,
            deps.resolveAccount(nowLinked),
          );
          if (profile && profile.email === email) {
            return { email, username: nowLinked };
          }
        }
        const reissued = unwrapDoResult(await identity.issueVerifiedClaimToken(email));
        if (reissued.status === "existing_user") {
          return { email, username: reissued.username };
        }
        claimToken = reissued.claimToken;
        continue;
      }
      throw err;
    }
  }

  throw new HttpError(409, "Could not allocate an available username for this Cloudflare Access email");
}
