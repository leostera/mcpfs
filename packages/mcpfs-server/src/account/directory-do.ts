import { DurableObject } from "cloudflare:workers";
import { DurabilityAlarms, DurabilityScheduler } from "durability";
import type { DoResult } from "./repos";
import {
  generateOAuthClientId,
  OAUTH_CLIENT_TTL_MS,
  parseOAuthRegisterInput,
  type RegisteredOAuthClient,
} from "./mcp-oauth-as";
import {
  AUTH_CODE_TTL_MS,
  AUTH_CODE_TTL_SECONDS,
  CLAIM_TOKEN_TTL_MS,
  deriveBaseUsername,
  generateClaimToken,
  generateSixDigitCode,
  hashAuthCode,
  hashClaimToken,
  isReservedUsername,
  MAX_VERIFY_ATTEMPTS,
  parseAuthCode,
  parseNormalizedEmail,
  parseUsername,
  SEND_COOLDOWN_MS,
  timingSafeEqualHex,
} from "../email-auth";
import {
  AsyncMutex,
  computeEarliestPruneTarget,
  computeNextPruneAlarmTime,
} from "../sync-lock";
import { HttpError } from "../types";

const ZERO_HASH_HEX = "0".repeat(64);

interface UserRow {
  [key: string]: SqlStorageValue;
  username: string;
  email: string;
  created_at: string;
}

interface ChallengeRow {
  [key: string]: SqlStorageValue;
  email: string;
  code_hash: string;
  attempts: number;
  expires_at_ms: number;
  last_sent_ms: number;
}

interface ClaimRow {
  [key: string]: SqlStorageValue;
  claim_hash: string;
  email: string;
  expires_at_ms: number;
}

interface OAuthClientRow {
  [key: string]: SqlStorageValue;
  client_id: string;
  client_name: string;
  redirect_uris_json: string;
  created_at_ms: number;
  expires_at_ms: number;
}

interface MinExpiryRow {
  [key: string]: SqlStorageValue;
  min_exp: number | null;
}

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

/**
 * Global SQLite-backed Durable Object for mcpfs email authentication and unique
 * username registration, built on `durability`:
 * - `users`: unique `(username, email)` mapping.
 * - `auth_challenges`: single-use hashed 6-digit codes with 10-min TTL,
 *   5-attempt lockout, and per-email send cooldown.
 * - `username_claims`: short-lived hashed claim tokens for first-time signup.
 * - `DurabilityScheduler` + `DurabilityAlarms` prune expired challenges/claims.
 */
export class McpfsDirectory extends DurableObject<Env> {
  private readonly scheduler: DurabilityScheduler;
  private readonly authLock = new AsyncMutex();
  private readonly alarms: InstanceType<typeof DurabilityAlarms<"pruneExpiredAuth">>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    this.scheduler = new DurabilityScheduler({
      context: this.ctx,
      alarmConcurrency: 1,
    });

    this.alarms = new DurabilityAlarms({
      scheduler: this.scheduler,
      channel: "directory-maintenance",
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
        this.ctx.storage.sql.exec("DELETE FROM auth_challenges WHERE expires_at_ms <= ?", now);
        this.ctx.storage.sql.exec("DELETE FROM username_claims WHERE expires_at_ms <= ?", now);
        this.ctx.storage.sql.exec("DELETE FROM oauth_clients WHERE expires_at_ms <= ?", now);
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
      CREATE TABLE IF NOT EXISTS users (
        username TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_challenges (
        email TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        last_sent_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires
        ON auth_challenges (expires_at_ms);
      CREATE TABLE IF NOT EXISTS username_claims (
        claim_hash TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_username_claims_expires
        ON username_claims (expires_at_ms);
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_name TEXT NOT NULL,
        redirect_uris_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_oauth_clients_expires
        ON oauth_clients (expires_at_ms);
    `);
  }

  async createChallenge(rawEmail: string): Promise<DoResult<StartChallengeResult>> {
    return captureDoResult(() =>
      this.authLock.runExclusive(async () => {
        const email = parseNormalizedEmail(rawEmail);
        const now = Date.now();

        const existing = this.readChallenge(email);
        if (existing && now - existing.last_sent_ms < SEND_COOLDOWN_MS) {
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((SEND_COOLDOWN_MS - (now - existing.last_sent_ms)) / 1000),
          );
          throw new HttpError(
            429,
            `Please wait ${retryAfterSeconds}s before requesting another sign-in code`,
            { retryAfterSeconds },
          );
        }

        const code = generateSixDigitCode();
        const codeHash = await hashAuthCode(email, code);
        const expiresAtMs = now + AUTH_CODE_TTL_MS;

        // Arm the prune alarm BEFORE inserting/updating the challenge row so a
        // storage fault cannot leave an orphaned challenge behind.
        await this.armPruneAlarmFor(expiresAtMs, now);

        this.ctx.storage.sql.exec(
          `INSERT INTO auth_challenges (email, code_hash, attempts, expires_at_ms, last_sent_ms)
           VALUES (?, ?, 0, ?, ?)
           ON CONFLICT(email) DO UPDATE SET
             code_hash = excluded.code_hash,
             attempts = 0,
             expires_at_ms = excluded.expires_at_ms,
             last_sent_ms = excluded.last_sent_ms`,
          email,
          codeHash,
          expiresAtMs,
          now,
        );

        return {
          email,
          code,
          expiresInSeconds: AUTH_CODE_TTL_SECONDS,
        };
      }),
    );
  }

  async verifyChallenge(
    rawEmail: string,
    rawCode: string,
  ): Promise<DoResult<VerifyChallengeResult>> {
    return captureDoResult(() =>
      this.authLock.runExclusive(async () => {
        const email = parseNormalizedEmail(rawEmail);
        const code = parseAuthCode(rawCode);
        const now = Date.now();

        const expectedHash = await hashAuthCode(email, code);
        const row = this.readChallenge(email);

        if (!row || row.expires_at_ms <= now || row.attempts >= MAX_VERIFY_ATTEMPTS || !row.code_hash) {
          timingSafeEqualHex(expectedHash, ZERO_HASH_HEX);
          if (row && row.expires_at_ms <= now) {
            this.ctx.storage.sql.exec("DELETE FROM auth_challenges WHERE email = ?", email);
            await this.reschedulePruneAlarm();
          }
          throw new HttpError(401, "Invalid or expired sign-in code");
        }

        const matched = timingSafeEqualHex(row.code_hash, expectedHash);
        if (!matched) {
          const nextAttempts = row.attempts + 1;
          if (nextAttempts >= MAX_VERIFY_ATTEMPTS) {
            // Invalidate the challenge immediately on the 5th failed attempt while
            // preserving last_sent_ms so the send cooldown stays enforced.
            this.ctx.storage.sql.exec(
              `UPDATE auth_challenges SET attempts = ?, code_hash = '' WHERE email = ?`,
              nextAttempts,
              email,
            );
            throw new HttpError(
              401,
              "Too many failed verification attempts; please request a new sign-in code",
            );
          }

          this.ctx.storage.sql.exec(
            `UPDATE auth_challenges SET attempts = ? WHERE email = ?`,
            nextAttempts,
            email,
          );
          throw new HttpError(401, "Invalid or expired sign-in code");
        }

        const existingUser = this.readUserByEmail(email);
        if (existingUser) {
          // Single-use code: consume immediately on match.
          this.ctx.storage.sql.exec("DELETE FROM auth_challenges WHERE email = ?", email);
          await this.reschedulePruneAlarmBestEffort();
          return {
            status: "existing_user" as const,
            email,
            username: existingUser.username,
          };
        }

        const claimToken = generateClaimToken();
        const claimHash = await hashClaimToken(claimToken);
        const claimExpiresAtMs = now + CLAIM_TOKEN_TTL_MS;

        // Arm prune alarm BEFORE modifying SQLite so a storage fault cannot burn
        // the challenge without persisting the claim or leave an orphaned claim row.
        await this.armPruneAlarmFor(claimExpiresAtMs, now);
        this.burnChallengeAndInsertClaim(email, claimHash, claimExpiresAtMs);

        const suggestedUsername = this.suggestAvailableUsername(email);
        return {
          status: "needs_username" as const,
          email,
          claimToken,
          suggestedUsername,
        };
      }),
    );
  }

  async claimUsername(
    rawClaimToken: string,
    rawUsername: string,
  ): Promise<DoResult<ClaimUsernameResult>> {
    return captureDoResult(() =>
      this.authLock.runExclusive(async () => {
        const username = parseUsername(rawUsername);
        const claimToken = rawClaimToken.trim();
        if (!claimToken) {
          throw new HttpError(400, "Field 'claimToken' must be a non-empty string");
        }

        const now = Date.now();
        const claimHash = await hashClaimToken(claimToken);
        const claimRow = this.readClaim(claimHash);

        const hashMatches = claimRow
          ? timingSafeEqualHex(claimRow.claim_hash, claimHash)
          : timingSafeEqualHex(claimHash, ZERO_HASH_HEX);

        if (!claimRow || !hashMatches || claimRow.expires_at_ms <= now) {
          if (claimRow && claimRow.expires_at_ms <= now) {
            this.ctx.storage.sql.exec("DELETE FROM username_claims WHERE claim_hash = ?", claimHash);
            await this.reschedulePruneAlarm();
          }
          throw new HttpError(401, "Invalid or expired username claim token");
        }

        const createdAt = new Date(now).toISOString();
        const outcome = this.executeClaimTransaction(claimHash, claimRow.email, username, createdAt);

        if (outcome === "username_taken") {
          throw new HttpError(409, `Username "${username}" is already taken`);
        }
        if (outcome === "email_taken") {
          await this.reschedulePruneAlarmBestEffort();
          throw new HttpError(409, "An account with this email already has a username");
        }

        await this.reschedulePruneAlarmBestEffort();
        return { username, email: claimRow.email };
      }),
    );
  }

  private burnChallengeAndInsertClaim(
    email: string,
    claimHash: string,
    claimExpiresAtMs: number,
  ): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM auth_challenges WHERE email = ?", email);
      this.ctx.storage.sql.exec(
        `INSERT INTO username_claims (claim_hash, email, expires_at_ms)
         VALUES (?, ?, ?)`,
        claimHash,
        email,
        claimExpiresAtMs,
      );
    });
  }

  private executeClaimTransaction(
    claimHash: string,
    email: string,
    username: string,
    createdAt: string,
  ): "ok" | "username_taken" | "email_taken" {
    return this.ctx.storage.transactionSync<"ok" | "username_taken" | "email_taken">(() => {
      const byEmail = this.readUserByEmail(email);
      if (byEmail) {
        this.ctx.storage.sql.exec("DELETE FROM username_claims WHERE claim_hash = ?", claimHash);
        return "email_taken";
      }

      const byUsername = this.readUserByUsername(username);
      if (byUsername) {
        // Keep the claim token valid so the user can pick a different username.
        return "username_taken";
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO users (username, email, created_at) VALUES (?, ?, ?)`,
        username,
        email,
        createdAt,
      );
      this.ctx.storage.sql.exec("DELETE FROM username_claims WHERE claim_hash = ?", claimHash);
      return "ok";
    });
  }

  private readChallenge(email: string): ChallengeRow | null {
    const rows = this.ctx.storage.sql
      .exec<ChallengeRow>(
        `SELECT email, code_hash, attempts, expires_at_ms, last_sent_ms
         FROM auth_challenges WHERE email = ?`,
        email,
      )
      .toArray();
    return rows[0] ?? null;
  }

  private readClaim(claimHash: string): ClaimRow | null {
    const rows = this.ctx.storage.sql
      .exec<ClaimRow>(
        `SELECT claim_hash, email, expires_at_ms
         FROM username_claims WHERE claim_hash = ?`,
        claimHash,
      )
      .toArray();
    return rows[0] ?? null;
  }

  private readUserByEmail(email: string): UserRow | null {
    const rows = this.ctx.storage.sql
      .exec<UserRow>(
        `SELECT username, email, created_at FROM users WHERE email = ?`,
        email,
      )
      .toArray();
    return rows[0] ?? null;
  }

  private readUserByUsername(username: string): UserRow | null {
    const rows = this.ctx.storage.sql
      .exec<UserRow>(
        `SELECT username, email, created_at FROM users WHERE username = ?`,
        username,
      )
      .toArray();
    return rows[0] ?? null;
  }

  private suggestAvailableUsername(email: string): string {
    const base = deriveBaseUsername(email);
    if (!isReservedUsername(base) && !this.readUserByUsername(base)) {
      return base;
    }
    const prefix = base.slice(0, 26).replace(/-+$/, "") || "user";
    for (let suffix = 2; suffix <= 20; suffix++) {
      const candidate = `${prefix}-${suffix}`;
      if (!isReservedUsername(candidate) && !this.readUserByUsername(candidate)) {
        return candidate;
      }
    }
    const rand = new Uint16Array(1);
    crypto.getRandomValues(rand);
    const digits = String(((rand[0] ?? 0) % 9000) + 1000);
    return `${prefix.slice(0, 27)}-${digits}`;
  }

  async registerOAuthClient(rawInput: unknown): Promise<DoResult<RegisteredOAuthClient>> {
    return captureDoResult(() =>
      this.authLock.runExclusive(async () => {
        const parsed = parseOAuthRegisterInput(rawInput);
        const now = Date.now();
        const expiresAtMs = now + OAUTH_CLIENT_TTL_MS;
        const clientId = generateOAuthClientId();

        await this.armPruneAlarmFor(expiresAtMs, now);

        this.ctx.storage.sql.exec(
          `INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at_ms, expires_at_ms)
           VALUES (?, ?, ?, ?, ?)`,
          clientId,
          parsed.clientName,
          JSON.stringify(parsed.redirectUris),
          now,
          expiresAtMs,
        );

        return {
          clientId,
          clientName: parsed.clientName,
          redirectUris: parsed.redirectUris,
          createdAtMs: now,
          expiresAtMs,
        };
      }),
    );
  }

  async getOAuthClient(clientId: string): Promise<RegisteredOAuthClient | null> {
    const trimmed = clientId.trim();
    if (!trimmed) return null;
    const now = Date.now();
    const rows = this.ctx.storage.sql
      .exec<OAuthClientRow>(
        `SELECT client_id, client_name, redirect_uris_json, created_at_ms, expires_at_ms
         FROM oauth_clients
         WHERE client_id = ? AND expires_at_ms > ?`,
        trimmed,
        now,
      )
      .toArray();
    const row = rows[0];
    if (!row) return null;
    let redirectUris: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.redirect_uris_json);
      if (Array.isArray(parsed)) {
        redirectUris = parsed.filter((u): u is string => typeof u === "string");
      }
    } catch {
      return null;
    }
    return {
      clientId: row.client_id,
      clientName: row.client_name,
      redirectUris,
      createdAtMs: row.created_at_ms,
      expiresAtMs: row.expires_at_ms,
    };
  }

  private earliestPendingExpiry(): number | null {
    const candidates = [
      this.ctx.storage.sql
        .exec<MinExpiryRow>("SELECT MIN(expires_at_ms) AS min_exp FROM auth_challenges")
        .toArray()[0]?.min_exp,
      this.ctx.storage.sql
        .exec<MinExpiryRow>("SELECT MIN(expires_at_ms) AS min_exp FROM username_claims")
        .toArray()[0]?.min_exp,
      this.ctx.storage.sql
        .exec<MinExpiryRow>("SELECT MIN(expires_at_ms) AS min_exp FROM oauth_clients")
        .toArray()[0]?.min_exp,
    ].filter((v): v is number => typeof v === "number");
    if (candidates.length === 0) return null;
    return Math.min(...candidates);
  }

  private async armPruneAlarmFor(newExpiryMs: number, nowMs: number): Promise<void> {
    const prevEarliest = this.earliestPendingExpiry();
    const targetExpiry = computeEarliestPruneTarget(prevEarliest, newExpiryMs);
    const alarmAt = computeNextPruneAlarmTime(targetExpiry, nowMs);
    if (alarmAt !== null) {
      await this.alarms.pruneExpiredAuth(alarmAt);
    }
  }

  private async reschedulePruneAlarm(): Promise<void> {
    const nextEarliest = this.earliestPendingExpiry();
    const nextAlarmAt = computeNextPruneAlarmTime(nextEarliest, Date.now());
    if (nextAlarmAt !== null) {
      await this.alarms.pruneExpiredAuth(nextAlarmAt);
    } else {
      await this.alarms.pruneExpiredAuth.cancel();
    }
  }

  private async reschedulePruneAlarmBestEffort(): Promise<void> {
    try {
      await this.reschedulePruneAlarm();
    } catch {
      // Previously armed alarm still fires and self-cleans safely.
    }
  }

  async getAccountProfile(
    username: string,
  ): Promise<{ readonly username: string; readonly email: string; readonly createdAt: string } | null> {
    const row = this.ctx.storage.sql
      .exec<UserRow>("SELECT username, email, created_at FROM users WHERE username = ?", username)
      .toArray()[0];
    if (!row) return null;
    return {
      username: row.username,
      email: row.email,
      createdAt: row.created_at,
    };
  }

  async findUserByEmail(
    rawEmail: string,
  ): Promise<{ readonly username: string; readonly email: string; readonly createdAt: string } | null> {
    const email = parseNormalizedEmail(rawEmail);
    const row = this.ctx.storage.sql
      .exec<UserRow>("SELECT username, email, created_at FROM users WHERE email = ?", email)
      .toArray()[0];
    if (!row) return null;
    return {
      username: row.username,
      email: row.email,
      createdAt: row.created_at,
    };
  }

  async listAllUsersForMigration(): Promise<
    readonly { readonly username: string; readonly email: string; readonly createdAt: string }[]
  > {
    return this.ctx.storage.sql
      .exec<UserRow>("SELECT username, email, created_at FROM users ORDER BY created_at ASC")
      .toArray()
      .map((row) => ({
        username: row.username,
        email: row.email,
        createdAt: row.created_at,
      }));
  }

  private async pruneExpiredAuthNow(): Promise<void> {
    await this.authLock.runExclusive(async () => {
      const now = Date.now();
      this.ctx.storage.sql.exec("DELETE FROM auth_challenges WHERE expires_at_ms <= ?", now);
      this.ctx.storage.sql.exec("DELETE FROM username_claims WHERE expires_at_ms <= ?", now);
      this.ctx.storage.sql.exec("DELETE FROM oauth_clients WHERE expires_at_ms <= ?", now);
      await this.reschedulePruneAlarm();
    });
  }
}

async function captureDoResult<T>(fn: () => Promise<T>): Promise<DoResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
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
}
