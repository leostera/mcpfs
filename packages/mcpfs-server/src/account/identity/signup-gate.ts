/**
 * Pure SQL & Flagship policy logic for SignupGate (runtime-agnostic, testable without workerd).
 */

import { parseNormalizedEmail, parseUsername } from "../../email-auth.js";
import type { DoResult } from "../repos.js";

export const SIGNUP_GATE_KEY = "global";

export const FLAG_SIGNUPS_ENABLED = "signups-enabled";
export const FLAG_SIGNUP_TOTAL_CAP = "signup-total-cap";
export const FLAG_SIGNUP_HOURLY_CAP = "signup-hourly-cap";

export const DEFAULT_SIGNUPS_ENABLED = true;
export const DEFAULT_SIGNUP_TOTAL_CAP = 1000;
export const DEFAULT_SIGNUP_HOURLY_CAP = 300;

export interface FlagshipEvaluator {
  getBooleanValue(flagKey: string, defaultValue: boolean): Promise<boolean>;
  getNumberValue(flagKey: string, defaultValue: number): Promise<number>;
}

export interface SignupPolicyLimits {
  readonly signupsEnabled: boolean;
  readonly totalCap: number;
  readonly hourlyCap: number;
}

export interface EvaluateSignupInput {
  readonly email: string;
  readonly desiredUsername?: string;
  readonly source: "cli" | "web";
  readonly limits: SignupPolicyLimits;
  readonly nowMs?: number;
}

export type EvaluateSignupResult =
  | {
      readonly admitted: true;
      readonly waitlisted: false;
      readonly sendWaitlistEmail: false;
      readonly alreadyAdmitted: boolean;
      readonly desiredUsername?: string;
    }
  | {
      readonly admitted: false;
      readonly waitlisted: true;
      readonly sendWaitlistEmail: boolean;
      readonly reason: "closed" | "total_cap" | "hourly_cap";
      readonly desiredUsername?: string;
    };

export type SignupLeadStatus = "admitted" | "waitlisted";

export interface SignupLeadRecord {
  readonly email: string;
  readonly desiredUsername: string | null;
  readonly status: SignupLeadStatus;
  readonly source: "cli" | "web";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly admittedAt: number | null;
  readonly waitlistEmailSentAt: number | null;
  readonly attempts: number;
}

export interface SignupGateStats {
  readonly totalAdmitted: number;
  readonly totalWaitlisted: number;
  readonly currentHourAdmitted: number;
  readonly currentHourBucket: string;
}

export interface SignupGateStub {
  evaluateSignup(input: EvaluateSignupInput): Promise<DoResult<EvaluateSignupResult>>;
  getStats(nowMs?: number): Promise<DoResult<SignupGateStats>>;
  listLeads(opts?: {
    readonly status?: SignupLeadStatus;
    readonly limit?: number;
  }): Promise<DoResult<readonly SignupLeadRecord[]>>;
  admitEmails(emails: readonly string[]): Promise<DoResult<{ readonly admitted: number }>>;
  deleteLead(email: string): Promise<DoResult<{ readonly deleted: boolean }>>;
}

export interface SignupGateSqlLike {
  exec(query: string, ...bindings: unknown[]): {
    toArray(): ReadonlyArray<Record<string, unknown>>;
  };
}

export function hourBucketForMs(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 13);
}

export async function resolveSignupPolicyLimits(
  flags: FlagshipEvaluator | undefined,
): Promise<SignupPolicyLimits> {
  if (!flags) {
    return {
      signupsEnabled: DEFAULT_SIGNUPS_ENABLED,
      totalCap: DEFAULT_SIGNUP_TOTAL_CAP,
      hourlyCap: DEFAULT_SIGNUP_HOURLY_CAP,
    };
  }
  const [signupsEnabled, totalCap, hourlyCap] = await Promise.all([
    flags
      .getBooleanValue(FLAG_SIGNUPS_ENABLED, DEFAULT_SIGNUPS_ENABLED)
      .catch(() => DEFAULT_SIGNUPS_ENABLED),
    flags
      .getNumberValue(FLAG_SIGNUP_TOTAL_CAP, DEFAULT_SIGNUP_TOTAL_CAP)
      .catch(() => DEFAULT_SIGNUP_TOTAL_CAP),
    flags
      .getNumberValue(FLAG_SIGNUP_HOURLY_CAP, DEFAULT_SIGNUP_HOURLY_CAP)
      .catch(() => DEFAULT_SIGNUP_HOURLY_CAP),
  ]);
  return {
    signupsEnabled: Boolean(signupsEnabled),
    totalCap: Number.isFinite(totalCap) ? Math.floor(totalCap) : DEFAULT_SIGNUP_TOTAL_CAP,
    hourlyCap: Number.isFinite(hourlyCap) ? Math.floor(hourlyCap) : DEFAULT_SIGNUP_HOURLY_CAP,
  };
}

export function ensureSignupGateSchema(sql: SignupGateSqlLike): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS signup_leads (
      email TEXT PRIMARY KEY,
      desired_username TEXT,
      status TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      admitted_at INTEGER,
      waitlist_email_sent_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 1
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS signup_hourly_counts (
      hour_bucket TEXT PRIMARY KEY,
      admitted_count INTEGER NOT NULL DEFAULT 0
    )
  `);
}

function readSingleCount(sql: SignupGateSqlLike, query: string, ...bindings: unknown[]): number {
  const row = sql.exec(query, ...bindings).toArray()[0];
  if (!row) return 0;
  const val = row.c;
  return typeof val === "number" ? val : 0;
}

function parseOptionalDesiredUsername(raw: string | undefined): string | null {
  if (!raw || raw.trim() === "") return null;
  try {
    return parseUsername(raw.trim().toLowerCase());
  } catch {
    return null;
  }
}

export function evaluateSignupInSql(
  sql: SignupGateSqlLike,
  input: EvaluateSignupInput,
): EvaluateSignupResult {
  ensureSignupGateSchema(sql);
  const email = parseNormalizedEmail(input.email);
  const desired = parseOptionalDesiredUsername(input.desiredUsername);
  const nowMs = input.nowMs ?? Date.now();
  const hourBucket = hourBucketForMs(nowMs);
  const source: "cli" | "web" = input.source === "web" ? "web" : "cli";

  const existing = sql
    .exec(
      `SELECT email, desired_username, status, waitlist_email_sent_at, attempts
       FROM signup_leads WHERE email = ?`,
      email,
    )
    .toArray()[0];

  const existingStatus = typeof existing?.status === "string" ? existing.status : null;
  const existingDesired =
    typeof existing?.desired_username === "string" ? existing.desired_username : null;
  const effectiveDesired = desired ?? existingDesired ?? undefined;

  if (existingStatus === "admitted") {
    sql.exec(
      `UPDATE signup_leads
       SET desired_username = COALESCE(?, desired_username),
           updated_at = ?,
           attempts = attempts + 1
       WHERE email = ?`,
      desired,
      nowMs,
      email,
    );
    return {
      admitted: true,
      waitlisted: false,
      sendWaitlistEmail: false,
      alreadyAdmitted: true,
      ...(effectiveDesired ? { desiredUsername: effectiveDesired } : {}),
    };
  }

  const totalAdmitted = readSingleCount(
    sql,
    `SELECT COUNT(*) AS c FROM signup_leads WHERE status = 'admitted'`,
  );
  const hourAdmitted = readSingleCount(
    sql,
    `SELECT COALESCE(admitted_count, 0) AS c FROM signup_hourly_counts WHERE hour_bucket = ?`,
    hourBucket,
  );

  let denyReason: "closed" | "total_cap" | "hourly_cap" | null = null;
  if (!input.limits.signupsEnabled) {
    denyReason = "closed";
  } else if (input.limits.totalCap >= 0 && totalAdmitted >= input.limits.totalCap) {
    denyReason = "total_cap";
  } else if (input.limits.hourlyCap >= 0 && hourAdmitted >= input.limits.hourlyCap) {
    denyReason = "hourly_cap";
  }

  if (denyReason !== null) {
    const alreadySentWaitlistEmail = typeof existing?.waitlist_email_sent_at === "number";
    const sendWaitlistEmail = !alreadySentWaitlistEmail;
    const sentAt = alreadySentWaitlistEmail ? existing.waitlist_email_sent_at : nowMs;

    if (existing) {
      sql.exec(
        `UPDATE signup_leads
         SET desired_username = COALESCE(?, desired_username),
             status = 'waitlisted',
             updated_at = ?,
             waitlist_email_sent_at = COALESCE(waitlist_email_sent_at, ?),
             attempts = attempts + 1
         WHERE email = ?`,
        desired,
        nowMs,
        sentAt,
        email,
      );
    } else {
      sql.exec(
        `INSERT INTO signup_leads (
           email, desired_username, status, source, created_at, updated_at,
           admitted_at, waitlist_email_sent_at, attempts
         ) VALUES (?, ?, 'waitlisted', ?, ?, ?, NULL, ?, 1)`,
        email,
        desired,
        source,
        nowMs,
        nowMs,
        sentAt,
      );
    }

    return {
      admitted: false,
      waitlisted: true,
      sendWaitlistEmail,
      reason: denyReason,
      ...(effectiveDesired ? { desiredUsername: effectiveDesired } : {}),
    };
  }

  if (existing) {
    sql.exec(
      `UPDATE signup_leads
       SET desired_username = COALESCE(?, desired_username),
           status = 'admitted',
           updated_at = ?,
           admitted_at = COALESCE(admitted_at, ?),
           attempts = attempts + 1
       WHERE email = ?`,
      desired,
      nowMs,
      nowMs,
      email,
    );
  } else {
    sql.exec(
      `INSERT INTO signup_leads (
         email, desired_username, status, source, created_at, updated_at,
         admitted_at, waitlist_email_sent_at, attempts
       ) VALUES (?, ?, 'admitted', ?, ?, ?, ?, NULL, 1)`,
      email,
      desired,
      source,
      nowMs,
      nowMs,
      nowMs,
    );
  }

  sql.exec(
    `INSERT INTO signup_hourly_counts (hour_bucket, admitted_count)
     VALUES (?, 1)
     ON CONFLICT(hour_bucket) DO UPDATE SET admitted_count = admitted_count + 1`,
    hourBucket,
  );

  return {
    admitted: true,
    waitlisted: false,
    sendWaitlistEmail: false,
    alreadyAdmitted: false,
    ...(effectiveDesired ? { desiredUsername: effectiveDesired } : {}),
  };
}

export function readSignupGateStats(sql: SignupGateSqlLike, nowMs = Date.now()): SignupGateStats {
  ensureSignupGateSchema(sql);
  const currentHourBucket = hourBucketForMs(nowMs);
  return {
    totalAdmitted: readSingleCount(
      sql,
      `SELECT COUNT(*) AS c FROM signup_leads WHERE status = 'admitted'`,
    ),
    totalWaitlisted: readSingleCount(
      sql,
      `SELECT COUNT(*) AS c FROM signup_leads WHERE status = 'waitlisted'`,
    ),
    currentHourAdmitted: readSingleCount(
      sql,
      `SELECT COALESCE(admitted_count, 0) AS c FROM signup_hourly_counts WHERE hour_bucket = ?`,
      currentHourBucket,
    ),
    currentHourBucket,
  };
}

export function listSignupLeadsInSql(
  sql: SignupGateSqlLike,
  opts?: { readonly status?: SignupLeadStatus; readonly limit?: number },
): readonly SignupLeadRecord[] {
  ensureSignupGateSchema(sql);
  const rawLimit = opts?.limit ?? 200;
  const limit = Math.max(1, Math.min(1000, Math.floor(rawLimit)));
  const rows = opts?.status
    ? sql
        .exec(
          `SELECT email, desired_username, status, source, created_at, updated_at,
                  admitted_at, waitlist_email_sent_at, attempts
           FROM signup_leads
           WHERE status = ?
           ORDER BY created_at ASC
           LIMIT ?`,
          opts.status,
          limit,
        )
        .toArray()
    : sql
        .exec(
          `SELECT email, desired_username, status, source, created_at, updated_at,
                  admitted_at, waitlist_email_sent_at, attempts
           FROM signup_leads
           ORDER BY created_at DESC
           LIMIT ?`,
          limit,
        )
        .toArray();

  const out: SignupLeadRecord[] = [];
  for (const row of rows) {
    if (typeof row.email !== "string") continue;
    const status: SignupLeadStatus = row.status === "admitted" ? "admitted" : "waitlisted";
    const source: "cli" | "web" = row.source === "web" ? "web" : "cli";
    out.push({
      email: row.email,
      desiredUsername: typeof row.desired_username === "string" ? row.desired_username : null,
      status,
      source,
      createdAt: typeof row.created_at === "number" ? row.created_at : 0,
      updatedAt: typeof row.updated_at === "number" ? row.updated_at : 0,
      admittedAt: typeof row.admitted_at === "number" ? row.admitted_at : null,
      waitlistEmailSentAt:
        typeof row.waitlist_email_sent_at === "number" ? row.waitlist_email_sent_at : null,
      attempts: typeof row.attempts === "number" ? row.attempts : 1,
    });
  }
  return out;
}

export function admitEmailsInSql(
  sql: SignupGateSqlLike,
  rawEmails: readonly string[],
  nowMs = Date.now(),
): number {
  ensureSignupGateSchema(sql);
  let admitted = 0;
  for (const raw of rawEmails) {
    let email: string;
    try {
      email = parseNormalizedEmail(raw);
    } catch {
      continue;
    }
    const existing = sql
      .exec(`SELECT status FROM signup_leads WHERE email = ?`, email)
      .toArray()[0];
    if (existing) {
      if (existing.status !== "admitted") {
        sql.exec(
          `UPDATE signup_leads SET status = 'admitted', admitted_at = ?, updated_at = ? WHERE email = ?`,
          nowMs,
          nowMs,
          email,
        );
        admitted++;
      }
    } else {
      sql.exec(
        `INSERT INTO signup_leads (
           email, desired_username, status, source, created_at, updated_at,
           admitted_at, waitlist_email_sent_at, attempts
         ) VALUES (?, NULL, 'admitted', 'web', ?, ?, ?, NULL, 0)`,
        email,
        nowMs,
        nowMs,
        nowMs,
      );
      admitted++;
    }
  }
  return admitted;
}

export function deleteLeadInSql(sql: SignupGateSqlLike, rawEmail: string): boolean {
  ensureSignupGateSchema(sql);
  const email = parseNormalizedEmail(rawEmail);
  const existing = sql
    .exec(`SELECT email FROM signup_leads WHERE email = ?`, email)
    .toArray()[0];
  if (!existing) return false;
  sql.exec(`DELETE FROM signup_leads WHERE email = ?`, email);
  return true;
}
