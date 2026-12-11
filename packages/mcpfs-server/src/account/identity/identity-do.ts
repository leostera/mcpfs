import { DurableObject } from "cloudflare:workers";
import { DurabilityAlarms, DurabilityScheduler } from "durability";
import type { DoResult } from "../repos.js";
import {
  AUTH_CODE_TTL_MS,
  AUTH_CODE_TTL_SECONDS,
  CLAIM_TOKEN_TTL_MS,
  deriveBaseUsername,
  generateClaimToken,
  generateSixDigitCode,
  hashAuthCode,
  hashClaimToken,
  MAX_VERIFY_ATTEMPTS,
  parseAuthCode,
  parseNormalizedEmail,
  parseUsername,
  SEND_COOLDOWN_MS,
  timingSafeEqualHex,
} from "../../email-auth.js";
import {
  AsyncMutex,
  computeEarliestPruneTarget,
  computeNextPruneAlarmTime,
} from "../../sync-lock.js";
import { HttpError, type McpfsDurableEnv } from "../../types.js";
import { eraseAllSqlRowsPreservingSchema } from "./privacy-data.js";

const ZERO_HASH_HEX = "0".repeat(64);

export interface StartChallengeResult {
  readonly email: string;
  readonly code: string;
  readonly expiresInSeconds: number;
}

export type VerifyChallengeResult =
  | {
      readonly status: "existing_user";
      readonly email: string;
      readonly username: string;
    }
  | {
      readonly status: "needs_username";
      readonly email: string;
      readonly claimToken: string;
      readonly suggestedUsername: string;
    };

export interface ClaimUsernameResult {
  readonly username: string;
  readonly email: string;
}

interface IdentityStateRow {
  [key: string]: SqlStorageValue;
  email: string;
  username: string | null;
  pending_username: string | null;
  created_at: string;
}

interface ChallengeRow {
  [key: string]: SqlStorageValue;
  code_hash: string;
  attempts: number;
  expires_at_ms: number;
  last_sent_ms: number;
}

interface ClaimRow {
  [key: string]: SqlStorageValue;
  token_hash: string;
  expires_at_ms: number;
}

export type BeginUsernameClaimResult =
  | {
      readonly status: "ready";
      readonly email: string;
      readonly candidate: string;
      readonly previousPending: string | null;
    }
  | {
      readonly status: "already_linked";
      readonly email: string;
      readonly username: string;
    };

/**
 * Per-email SQLite-backed Durable Object (`Identity.getByName(normalizedEmail)`).
 *
 * Shards email authentication, 6-digit OTP challenges, short-lived claim tokens,
 * and `email -> username` links by email with zero global singleton bottleneck.
 */
export class Identity extends DurableObject<McpfsDurableEnv> {
  private readonly scheduler: DurabilityScheduler;
  private readonly authLock = new AsyncMutex();
  private readonly alarms: InstanceType<typeof DurabilityAlarms<"pruneExpiredAuth">>;

  constructor(ctx: DurableObjectState, env: McpfsDurableEnv) {
    super(ctx, env);

    this.scheduler = new DurabilityScheduler({
      context: this.ctx,
      alarmConcurrency: 1,
    });

    this.alarms = new DurabilityAlarms({
      scheduler: this.scheduler,
      channel: "identity-maintenance",
      retries: { maxAttempts: 50 },
      handlers: {
        pruneExpiredAuth: async () => {
          await this.pruneExpiredAuthNow();
        },
      },
    });

    ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
      const now = Date.now();
      const physicalAlarm = await this.ctx.storage.getAlarm();
      if (physicalAlarm === null || physicalAlarm < now - 60_000) {
        this.ctx.storage.sql.exec("DELETE FROM auth_challenge WHERE expires_at_ms <= ?", now);
        this.ctx.storage.sql.exec("DELETE FROM username_claim WHERE expires_at_ms <= ?", now);
        if (physicalAlarm !== null && physicalAlarm < now - 60_000) {
          await this.ctx.storage.deleteAlarm();
        }
        const earliest = this.earliestPendingExpiry();
        if (earliest !== null) {
          const alarmAt = computeNextPruneAlarmTime(earliest, now);
          if (alarmAt !== null) {
            await this.alarms.pruneExpiredAuth(alarmAt);
          }
        }
      }
    });
  }

  override async alarm(info?: AlarmInvocationInfo): Promise<void> {
    await this.scheduler.alarm(info);
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS identity_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        email TEXT NOT NULL,
        username TEXT,
        pending_username TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_challenge (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        code_hash TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        last_sent_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS username_claim (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        token_hash TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
    `);
  }

  private readState(): IdentityStateRow | null {
    const rows = this.ctx.storage.sql
      .exec<IdentityStateRow>(
        "SELECT email, username, pending_username, created_at FROM identity_state WHERE id = 1",
      )
      .toArray();
    return rows[0] ?? null;
  }

  private ensureState(email: string, nowIso = new Date().toISOString()): IdentityStateRow {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO identity_state (id, email, username, pending_username, created_at) VALUES (1, ?, NULL, NULL, ?)",
      email,
      nowIso,
    );
    const row = this.readState();
    if (!row) {
      throw new HttpError(500, "Failed to initialize identity state");
    }
    return row;
  }

  async createChallenge(rawEmail: string): Promise<DoResult<StartChallengeResult>> {
    return this.authLock.runExclusive(async () => {
      try {
        const email = parseNormalizedEmail(rawEmail);
        const now = Date.now();
        this.ensureState(email, new Date(now).toISOString());

        const existing = this.ctx.storage.sql
          .exec<ChallengeRow>(
            "SELECT code_hash, attempts, expires_at_ms, last_sent_ms FROM auth_challenge WHERE id = 1",
          )
          .toArray()[0];

        if (existing && now - existing.last_sent_ms < SEND_COOLDOWN_MS) {
          const retryAfter = Math.max(
            1,
            Math.ceil((SEND_COOLDOWN_MS - (now - existing.last_sent_ms)) / 1000),
          );
          throw new HttpError(
            429,
            `Please wait ${retryAfter}s before requesting another sign-in code`,
            { retryAfterSeconds: retryAfter },
          );
        }

        const code = generateSixDigitCode();
        const codeHash = await hashAuthCode(email, code);
        const expiresAt = now + AUTH_CODE_TTL_MS;

        this.ctx.storage.sql.exec(
          `INSERT INTO auth_challenge (id, code_hash, attempts, expires_at_ms, last_sent_ms)
           VALUES (1, ?, 0, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             code_hash = excluded.code_hash,
             attempts = 0,
             expires_at_ms = excluded.expires_at_ms,
             last_sent_ms = excluded.last_sent_ms`,
          codeHash,
          expiresAt,
          now,
        );

        await this.armPruneAlarm(now);

        return {
          ok: true,
          value: {
            email,
            code,
            expiresInSeconds: AUTH_CODE_TTL_SECONDS,
          },
        };
      } catch (err) {
        return toDoError(err);
      }
    });
  }

  async verifyChallenge(
    rawEmail: string,
    rawCode: string,
  ): Promise<DoResult<VerifyChallengeResult>> {
    return this.authLock.runExclusive(async () => {
      try {
        const email = parseNormalizedEmail(rawEmail);
        const code = parseAuthCode(rawCode);
        const now = Date.now();

        const challenge = this.ctx.storage.sql
          .exec<ChallengeRow>(
            "SELECT code_hash, attempts, expires_at_ms, last_sent_ms FROM auth_challenge WHERE id = 1",
          )
          .toArray()[0];

        const expectedHash = await hashAuthCode(email, code);
        if (!challenge || challenge.expires_at_ms <= now) {
          timingSafeEqualHex(expectedHash, ZERO_HASH_HEX);
          if (challenge) {
            this.ctx.storage.sql.exec("DELETE FROM auth_challenge WHERE id = 1");
          }
          throw new HttpError(401, "Invalid or expired verification code");
        }

        if (challenge.attempts >= MAX_VERIFY_ATTEMPTS) {
          this.ctx.storage.sql.exec("DELETE FROM auth_challenge WHERE id = 1");
          throw new HttpError(
            401,
            "Verification code locked after too many attempts; request a new code",
          );
        }

        const matched = timingSafeEqualHex(expectedHash, challenge.code_hash);
        if (!matched) {
          const nextAttempts = challenge.attempts + 1;
          if (nextAttempts >= MAX_VERIFY_ATTEMPTS) {
            this.ctx.storage.sql.exec("DELETE FROM auth_challenge WHERE id = 1");
            throw new HttpError(
              401,
              "Verification code locked after too many attempts; request a new code",
            );
          }
          this.ctx.storage.sql.exec(
            "UPDATE auth_challenge SET attempts = ? WHERE id = 1",
            nextAttempts,
          );
          throw new HttpError(401, "Invalid verification code");
        }

        this.ctx.storage.sql.exec("DELETE FROM auth_challenge WHERE id = 1");

        const state = this.ensureState(email, new Date(now).toISOString());
        if (state.username) {
          return {
            ok: true,
            value: {
              status: "existing_user",
              email,
              username: state.username,
            },
          };
        }

        const claimToken = generateClaimToken(email);
        const tokenHash = await hashClaimToken(claimToken);
        const claimExpires = now + CLAIM_TOKEN_TTL_MS;

        this.ctx.storage.sql.exec(
          `INSERT INTO username_claim (id, token_hash, expires_at_ms)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             token_hash = excluded.token_hash,
             expires_at_ms = excluded.expires_at_ms`,
          tokenHash,
          claimExpires,
        );

        await this.armPruneAlarm(now);

        return {
          ok: true,
          value: {
            status: "needs_username",
            email,
            claimToken,
            suggestedUsername: deriveBaseUsername(email),
          },
        };
      } catch (err) {
        return toDoError(err);
      }
    });
  }

  private async verifyClaimRow(rawClaimToken: string, now: number): Promise<IdentityStateRow> {
    if (!rawClaimToken || rawClaimToken.length > 512) {
      throw new HttpError(401, "Invalid or expired username claim token");
    }
    const tokenHash = await hashClaimToken(rawClaimToken);
    const claim = this.ctx.storage.sql
      .exec<ClaimRow>("SELECT token_hash, expires_at_ms FROM username_claim WHERE id = 1")
      .toArray()[0];

    if (!claim || claim.expires_at_ms <= now) {
      timingSafeEqualHex(tokenHash, ZERO_HASH_HEX);
      if (claim) {
        this.ctx.storage.sql.exec("DELETE FROM username_claim WHERE id = 1");
      }
      throw new HttpError(401, "Invalid or expired username claim token");
    }
    if (!timingSafeEqualHex(tokenHash, claim.token_hash)) {
      throw new HttpError(401, "Invalid or expired username claim token");
    }
    const state = this.readState();
    if (!state) {
      throw new HttpError(401, "Invalid or expired username claim token");
    }
    return state;
  }

  async beginUsernameClaim(
    rawClaimToken: string,
    rawUsername: string,
  ): Promise<DoResult<BeginUsernameClaimResult>> {
    return this.authLock.runExclusive(async () => {
      try {
        const candidate = parseUsername(rawUsername);
        const now = Date.now();
        const state = await this.verifyClaimRow(rawClaimToken, now);

        if (state.username) {
          this.ctx.storage.sql.exec("DELETE FROM username_claim WHERE id = 1");
          return {
            ok: true,
            value: {
              status: "already_linked",
              email: state.email,
              username: state.username,
            },
          };
        }

        const previousPending =
          state.pending_username && state.pending_username !== candidate
            ? state.pending_username
            : null;

        this.ctx.storage.sql.exec(
          "UPDATE identity_state SET pending_username = ? WHERE id = 1",
          candidate,
        );

        return {
          ok: true,
          value: {
            status: "ready",
            email: state.email,
            candidate,
            previousPending,
          },
        };
      } catch (err) {
        return toDoError(err);
      }
    });
  }

  async finishUsernameClaim(
    rawClaimToken: string,
    claimedUsername: string,
  ): Promise<DoResult<ClaimUsernameResult>> {
    return this.authLock.runExclusive(async () => {
      try {
        const username = parseUsername(claimedUsername);
        const now = Date.now();
        const state = await this.verifyClaimRow(rawClaimToken, now);

        if (state.username) {
          this.ctx.storage.sql.exec("DELETE FROM username_claim WHERE id = 1");
          return {
            ok: true,
            value: {
              email: state.email,
              username: state.username,
            },
          };
        }

        if (state.pending_username !== username) {
          throw new HttpError(409, "Username claim was superseded by another request");
        }

        this.ctx.storage.sql.exec(
          "UPDATE identity_state SET username = ?, pending_username = NULL WHERE id = 1",
          username,
        );
        this.ctx.storage.sql.exec("DELETE FROM username_claim WHERE id = 1");

        return {
          ok: true,
          value: {
            email: state.email,
            username,
          },
        };
      } catch (err) {
        return toDoError(err);
      }
    });
  }

  /**
   * Unlink a stale `username` pointer when `Account(username)` no longer belongs
   * to this email (for example after a partial account deletion crash), and issue
   * a fresh `needs_username` claim token so the caller can pick an available handle.
   */
  async unlinkStaleUsername(staleUsername: string): Promise<DoResult<VerifyChallengeResult>> {
    return this.authLock.runExclusive(async () => {
      try {
        const expected = parseUsername(staleUsername);
        const now = Date.now();
        const state = this.readState();
        if (!state) {
          throw new HttpError(404, "Identity not found");
        }
        if (state.username && state.username !== expected) {
          return {
            ok: true,
            value: {
              status: "existing_user",
              email: state.email,
              username: state.username,
            },
          };
        }

        this.ctx.storage.sql.exec(
          "UPDATE identity_state SET username = NULL, pending_username = NULL WHERE id = 1 AND username = ?",
          expected,
        );

        const claimToken = generateClaimToken(state.email);
        const tokenHash = await hashClaimToken(claimToken);
        const claimExpires = now + CLAIM_TOKEN_TTL_MS;

        this.ctx.storage.sql.exec(
          `INSERT INTO username_claim (id, token_hash, expires_at_ms)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             token_hash = excluded.token_hash,
             expires_at_ms = excluded.expires_at_ms`,
          tokenHash,
          claimExpires,
        );

        await this.armPruneAlarm(now);

        return {
          ok: true,
          value: {
            status: "needs_username",
            email: state.email,
            claimToken,
            suggestedUsername: deriveBaseUsername(state.email),
          },
        };
      } catch (err) {
        return toDoError(err);
      }
    });
  }

  async clearPendingUsername(rawClaimToken: string, failedUsername: string): Promise<void> {
    await this.authLock.runExclusive(async () => {
      try {
        const now = Date.now();
        await this.verifyClaimRow(rawClaimToken, now);
        this.ctx.storage.sql.exec(
          "UPDATE identity_state SET pending_username = NULL WHERE id = 1 AND pending_username = ?",
          failedUsername,
        );
      } catch {
        // Best-effort cleanup only.
      }
    });
  }

  async getLinkedUsername(): Promise<string | null> {
    return this.readState()?.username ?? null;
  }

  /**
   * Issue a short-lived username-claim token for an email that was already
   * cryptographically verified by an upstream IdP (such as Cloudflare Access).
   * Returns `existing_user` if the email is already linked to a handle.
   */
  async issueVerifiedClaimToken(rawEmail: string): Promise<DoResult<VerifyChallengeResult>> {
    return this.authLock.runExclusive(async () => {
      try {
        const email = parseNormalizedEmail(rawEmail);
        const now = Date.now();
        let state = this.readState();
        if (!state) {
          this.ctx.storage.sql.exec(
            `INSERT INTO identity_state (id, email, username, pending_username, created_at)
             VALUES (1, ?, NULL, NULL, ?)`,
            email,
            new Date(now).toISOString(),
          );
          state = this.readState();
        }
        if (state && state.email !== email) {
          throw new HttpError(409, "Identity shard email mismatch");
        }
        if (state?.username) {
          return {
            ok: true,
            value: {
              status: "existing_user",
              email,
              username: state.username,
            },
          };
        }

        const claimToken = generateClaimToken(email);
        const tokenHash = await hashClaimToken(claimToken);
        const claimExpires = now + CLAIM_TOKEN_TTL_MS;

        this.ctx.storage.sql.exec(
          `INSERT INTO username_claim (id, token_hash, expires_at_ms)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             token_hash = excluded.token_hash,
             expires_at_ms = excluded.expires_at_ms`,
          tokenHash,
          claimExpires,
        );

        await this.armPruneAlarm(now);

        return {
          ok: true,
          value: {
            status: "needs_username",
            email,
            claimToken,
            suggestedUsername: deriveBaseUsername(email),
          },
        };
      } catch (err) {
        return toDoError(err);
      }
    });
  }

  async deleteIdentity(): Promise<DoResult<{ readonly deleted: true }>> {
    return this.authLock.runExclusive(async () => {
      try {
        await this.ctx.storage.deleteAlarm();
        this.ctx.storage.transactionSync(() => {
          eraseAllSqlRowsPreservingSchema(this.ctx.storage.sql);
        });
        return { ok: true, value: { deleted: true } };
      } catch (err) {
        return toDoError(err);
      }
    });
  }

  private earliestPendingExpiry(): number | null {
    const ch = this.ctx.storage.sql
      .exec<{ expires_at_ms: number }>("SELECT expires_at_ms FROM auth_challenge WHERE id = 1")
      .toArray()[0]?.expires_at_ms;
    const cl = this.ctx.storage.sql
      .exec<{ expires_at_ms: number }>("SELECT expires_at_ms FROM username_claim WHERE id = 1")
      .toArray()[0]?.expires_at_ms;
    let earliest: number | null = typeof ch === "number" ? ch : null;
    if (typeof cl === "number") {
      earliest = computeEarliestPruneTarget(earliest, cl);
    }
    return earliest;
  }

  private async armPruneAlarm(now: number): Promise<void> {
    const earliest = this.earliestPendingExpiry();
    const alarmAt = computeNextPruneAlarmTime(earliest, now);
    if (alarmAt === null) {
      return;
    }
    const existing = await this.ctx.storage.getAlarm();
    if (existing !== null && existing <= alarmAt) {
      return;
    }
    await this.alarms.pruneExpiredAuth(alarmAt);
  }

  private async pruneExpiredAuthNow(): Promise<void> {
    await this.authLock.runExclusive(async () => {
      const now = Date.now();
      this.ctx.storage.sql.exec("DELETE FROM auth_challenge WHERE expires_at_ms <= ?", now);
      this.ctx.storage.sql.exec("DELETE FROM username_claim WHERE expires_at_ms <= ?", now);
      await this.armPruneAlarm(now);
    });
  }
}

function toDoError(err: unknown): DoResult<never> {
  if (err instanceof HttpError) {
    return {
      ok: false,
      status: err.status,
      error: err.message,
      ...(err.details !== undefined ? { details: err.details } : {}),
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { ok: false, status: 500, error: message };
}
