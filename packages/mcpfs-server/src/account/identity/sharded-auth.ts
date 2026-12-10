import {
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
  return unwrapDoResult(await identity.verifyChallenge(email, rawCode));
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

  return unwrapDoResult(await identity.finishUsernameClaim(rawClaimToken, candidate));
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
