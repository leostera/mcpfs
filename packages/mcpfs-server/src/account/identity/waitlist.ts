/**
 * Waitlist & signup-admission policy backed by KeystoneDB (self-splitting B-link SQLite DO shards).
 *
 * Key layout in the `"waitlist"` KeystoneDB table:
 * - `["lead", email]`                          -> WaitlistLeadRecord (primary record, CAS-safe)
 * - `["by_status", status, createdAt, email]`  -> `{ email }` (FIFO scan + exact prefix count)
 * - `["by_created", createdAt, email]`         -> `{ email }` (newest-first global scan)
 * - `["hour", hourBucket, email]`              -> `{ admittedAt }` (exact per-hour admission count)
 */

import type { JsonValue, TupleKey } from "keystonedb/shared";
import { parseNormalizedEmail, parseUsername } from "../../email-auth.js";
import type { DoResult } from "../repos.js";

export const WAITLIST_TABLE = "waitlist";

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

export type WaitlistLeadStatus = "admitted" | "waitlisted";

export interface WaitlistLeadRecord {
  readonly email: string;
  readonly desiredUsername: string | null;
  readonly status: WaitlistLeadStatus;
  readonly source: "cli" | "web";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly admittedAt: number | null;
  readonly waitlistEmailSentAt: number | null;
  readonly attempts: number;
}

export interface WaitlistKeystoneMetrics {
  readonly shardCount: number;
  readonly totalRows: number;
  readonly totalLiveBytes: number;
  readonly totalRps: number;
}

export interface WaitlistStats {
  readonly totalAdmitted: number;
  readonly totalWaitlisted: number;
  readonly currentHourAdmitted: number;
  readonly currentHourBucket: string;
  readonly keystone?: WaitlistKeystoneMetrics;
}

export interface WaitlistStub {
  evaluateSignup(input: EvaluateSignupInput): Promise<DoResult<EvaluateSignupResult>>;
  getStats(nowMs?: number): Promise<DoResult<WaitlistStats>>;
  listLeads(opts?: {
    readonly status?: WaitlistLeadStatus;
    readonly limit?: number;
  }): Promise<DoResult<readonly WaitlistLeadRecord[]>>;
  admitEmails(
    emails: readonly string[],
    nowMs?: number,
  ): Promise<DoResult<{ readonly admitted: number }>>;
  deleteLead(email: string): Promise<DoResult<{ readonly deleted: boolean }>>;
}

export interface KeystoneTableLike {
  get(key: TupleKey): Promise<{ readonly found: boolean; readonly value?: JsonValue }>;
  put(
    key: TupleKey,
    value: JsonValue,
    condition?: { readonly ifAbsent: true } | { readonly expected: JsonValue },
  ): Promise<unknown>;
  rm(
    key: TupleKey,
    condition?: { readonly ifExists: true } | { readonly expected: JsonValue },
  ): Promise<unknown>;
  count(prefix: TupleKey): Promise<{ readonly count: number }>;
  scan(
    prefix: TupleKey,
    options?: { readonly limit?: number; readonly direction?: "asc" | "desc" },
  ): Promise<{
    readonly entries: ReadonlyArray<{ readonly key: TupleKey; readonly value: JsonValue }>;
    readonly cursor: string | null;
  }>;
  stats?(): Promise<{
    readonly routeCount: number;
    readonly totalRows: number;
    readonly totalLiveBytes: number;
    readonly totalRps: number;
  }>;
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

function parseOptionalDesiredUsername(raw: string | undefined): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return parseUsername(raw);
  } catch {
    return null;
  }
}

function isJsonObject(value: JsonValue | undefined): value is { readonly [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function leadKey(email: string): TupleKey {
  return ["lead", email];
}

function statusIndexKey(status: WaitlistLeadStatus, createdAt: number, email: string): TupleKey {
  return ["by_status", status, createdAt, email];
}

function createdIndexKey(createdAt: number, email: string): TupleKey {
  return ["by_created", createdAt, email];
}

function hourKey(hourBucket: string, email: string): TupleKey {
  return ["hour", hourBucket, email];
}

function toJsonLead(record: WaitlistLeadRecord): JsonValue {
  return {
    email: record.email,
    desiredUsername: record.desiredUsername,
    status: record.status,
    source: record.source,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    admittedAt: record.admittedAt,
    waitlistEmailSentAt: record.waitlistEmailSentAt,
    attempts: record.attempts,
  };
}

function decodeLead(value: JsonValue | undefined): WaitlistLeadRecord | null {
  if (!isJsonObject(value)) return null;
  if (typeof value.email !== "string") return null;
  const status: WaitlistLeadStatus = value.status === "admitted" ? "admitted" : "waitlisted";
  const source: "cli" | "web" = value.source === "web" ? "web" : "cli";
  return {
    email: value.email,
    desiredUsername: typeof value.desiredUsername === "string" ? value.desiredUsername : null,
    status,
    source,
    createdAt: typeof value.createdAt === "number" ? value.createdAt : 0,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    admittedAt: typeof value.admittedAt === "number" ? value.admittedAt : null,
    waitlistEmailSentAt:
      typeof value.waitlistEmailSentAt === "number" ? value.waitlistEmailSentAt : null,
    attempts: typeof value.attempts === "number" ? value.attempts : 1,
  };
}

function decodeIndexEmail(value: JsonValue): string | null {
  if (!isJsonObject(value)) return null;
  return typeof value.email === "string" ? value.email : null;
}

async function readLead(
  table: KeystoneTableLike,
  email: string,
): Promise<WaitlistLeadRecord | null> {
  const res = await table.get(leadKey(email));
  if (!res.found) return null;
  return decodeLead(res.value);
}

async function evaluateSignupInKeystone(
  table: KeystoneTableLike,
  input: EvaluateSignupInput,
): Promise<EvaluateSignupResult> {
  const email = parseNormalizedEmail(input.email);
  const desired = parseOptionalDesiredUsername(input.desiredUsername);
  const nowMs = input.nowMs ?? Date.now();
  const hourBucket = hourBucketForMs(nowMs);
  const source: "cli" | "web" = input.source === "web" ? "web" : "cli";

  const existing = await readLead(table, email);
  const effectiveDesired = desired ?? existing?.desiredUsername ?? undefined;

  if (existing && existing.status === "admitted") {
    const updated: WaitlistLeadRecord = {
      ...existing,
      desiredUsername: desired ?? existing.desiredUsername,
      updatedAt: nowMs,
      attempts: existing.attempts + 1,
    };
    await table.put(leadKey(email), toJsonLead(updated));
    return {
      admitted: true,
      waitlisted: false,
      sendWaitlistEmail: false,
      alreadyAdmitted: true,
      ...(effectiveDesired ? { desiredUsername: effectiveDesired } : {}),
    };
  }

  const [admittedCountRes, hourCountRes] = await Promise.all([
    table.count(["by_status", "admitted"]),
    table.count(["hour", hourBucket]),
  ]);

  let denyReason: "closed" | "total_cap" | "hourly_cap" | null = null;
  if (!input.limits.signupsEnabled) {
    denyReason = "closed";
  } else if (input.limits.totalCap >= 0 && admittedCountRes.count >= input.limits.totalCap) {
    denyReason = "total_cap";
  } else if (input.limits.hourlyCap >= 0 && hourCountRes.count >= input.limits.hourlyCap) {
    denyReason = "hourly_cap";
  }

  const createdAt = existing?.createdAt ?? nowMs;

  if (denyReason !== null) {
    const alreadySent = existing !== null && existing.waitlistEmailSentAt !== null;
    const sendWaitlistEmail = !alreadySent;
    const sentAt = alreadySent ? existing.waitlistEmailSentAt : nowMs;
    const nextRecord: WaitlistLeadRecord = existing
      ? {
          ...existing,
          desiredUsername: desired ?? existing.desiredUsername,
          status: "waitlisted",
          updatedAt: nowMs,
          waitlistEmailSentAt: sentAt,
          attempts: existing.attempts + 1,
        }
      : {
          email,
          desiredUsername: desired,
          status: "waitlisted",
          source,
          createdAt,
          updatedAt: nowMs,
          admittedAt: null,
          waitlistEmailSentAt: sentAt,
          attempts: 1,
        };

    await Promise.all([
      table.put(leadKey(email), toJsonLead(nextRecord)),
      table.put(statusIndexKey("waitlisted", createdAt, email), { email }),
      table.put(createdIndexKey(createdAt, email), { email }),
    ]);

    return {
      admitted: false,
      waitlisted: true,
      sendWaitlistEmail,
      reason: denyReason,
      ...(effectiveDesired ? { desiredUsername: effectiveDesired } : {}),
    };
  }

  const nextAdmitted: WaitlistLeadRecord = existing
    ? {
        ...existing,
        desiredUsername: desired ?? existing.desiredUsername,
        status: "admitted",
        updatedAt: nowMs,
        admittedAt: existing.admittedAt ?? nowMs,
        attempts: existing.attempts + 1,
      }
    : {
        email,
        desiredUsername: desired,
        status: "admitted",
        source,
        createdAt,
        updatedAt: nowMs,
        admittedAt: nowMs,
        waitlistEmailSentAt: null,
        attempts: 1,
      };

  const writes: Promise<unknown>[] = [
    table.put(leadKey(email), toJsonLead(nextAdmitted)),
    table.put(statusIndexKey("admitted", createdAt, email), { email }),
    table.put(createdIndexKey(createdAt, email), { email }),
    table.put(hourKey(hourBucket, email), { admittedAt: nowMs }),
  ];
  if (existing && existing.status === "waitlisted") {
    writes.push(table.rm(statusIndexKey("waitlisted", createdAt, email)));
  }
  await Promise.all(writes);

  return {
    admitted: true,
    waitlisted: false,
    sendWaitlistEmail: false,
    alreadyAdmitted: false,
    ...(effectiveDesired ? { desiredUsername: effectiveDesired } : {}),
  };
}

async function readStatsInKeystone(
  table: KeystoneTableLike,
  nowMs = Date.now(),
): Promise<WaitlistStats> {
  const currentHourBucket = hourBucketForMs(nowMs);
  const [admittedRes, waitlistedRes, hourRes, tableStats] = await Promise.all([
    table.count(["by_status", "admitted"]),
    table.count(["by_status", "waitlisted"]),
    table.count(["hour", currentHourBucket]),
    table.stats ? table.stats().catch(() => undefined) : Promise.resolve(undefined),
  ]);
  return {
    totalAdmitted: admittedRes.count,
    totalWaitlisted: waitlistedRes.count,
    currentHourAdmitted: hourRes.count,
    currentHourBucket,
    ...(tableStats
      ? {
          keystone: {
            shardCount: tableStats.routeCount,
            totalRows: tableStats.totalRows,
            totalLiveBytes: tableStats.totalLiveBytes,
            totalRps: tableStats.totalRps,
          },
        }
      : {}),
  };
}

async function listLeadsInKeystone(
  table: KeystoneTableLike,
  opts?: { readonly status?: WaitlistLeadStatus; readonly limit?: number },
): Promise<readonly WaitlistLeadRecord[]> {
  const rawLimit = opts?.limit ?? 200;
  const limit = Math.max(1, Math.min(1000, Math.floor(rawLimit)));

  const page = opts?.status
    ? await table.scan(["by_status", opts.status], { limit, direction: "asc" })
    : await table.scan(["by_created"], { limit, direction: "desc" });

  const emails: string[] = [];
  for (const entry of page.entries) {
    const email = decodeIndexEmail(entry.value);
    if (email) emails.push(email);
  }

  const fetched = await Promise.all(emails.map((email) => readLead(table, email)));
  const out: WaitlistLeadRecord[] = [];
  for (const record of fetched) {
    if (!record) continue;
    if (opts?.status && record.status !== opts.status) continue;
    out.push(record);
  }
  return out;
}

async function admitSingleEmailInKeystone(
  table: KeystoneTableLike,
  rawEmail: string,
  nowMs: number,
): Promise<boolean> {
  let email: string;
  try {
    email = parseNormalizedEmail(rawEmail);
  } catch {
    return false;
  }

  const existing = await readLead(table, email);
  if (existing) {
    if (existing.status === "admitted") return false;
    const updated: WaitlistLeadRecord = {
      ...existing,
      status: "admitted",
      admittedAt: nowMs,
      updatedAt: nowMs,
    };
    await Promise.all([
      table.put(leadKey(email), toJsonLead(updated)),
      table.put(statusIndexKey("admitted", existing.createdAt, email), { email }),
      table.rm(statusIndexKey("waitlisted", existing.createdAt, email)),
    ]);
    return true;
  }

  const created: WaitlistLeadRecord = {
    email,
    desiredUsername: null,
    status: "admitted",
    source: "web",
    createdAt: nowMs,
    updatedAt: nowMs,
    admittedAt: nowMs,
    waitlistEmailSentAt: null,
    attempts: 0,
  };
  await Promise.all([
    table.put(leadKey(email), toJsonLead(created)),
    table.put(statusIndexKey("admitted", nowMs, email), { email }),
    table.put(createdIndexKey(nowMs, email), { email }),
  ]);
  return true;
}

async function admitEmailsInKeystone(
  table: KeystoneTableLike,
  rawEmails: readonly string[],
  nowMs = Date.now(),
): Promise<number> {
  const uniqueEmails = Array.from(new Set(rawEmails));
  const results = await Promise.all(
    uniqueEmails.map((email) => admitSingleEmailInKeystone(table, email, nowMs)),
  );
  return results.filter(Boolean).length;
}

async function deleteLeadInKeystone(table: KeystoneTableLike, rawEmail: string): Promise<boolean> {
  const email = parseNormalizedEmail(rawEmail);
  const existing = await readLead(table, email);
  if (!existing) return false;

  const deletes: Promise<unknown>[] = [
    table.rm(leadKey(email)),
    table.rm(statusIndexKey(existing.status, existing.createdAt, email)),
    table.rm(createdIndexKey(existing.createdAt, email)),
  ];
  if (existing.admittedAt !== null) {
    deletes.push(table.rm(hourKey(hourBucketForMs(existing.admittedAt), email)));
  }
  await Promise.all(deletes);
  return true;
}

export function createKeystoneWaitlist(table: KeystoneTableLike): WaitlistStub {
  return {
    async evaluateSignup(input) {
      try {
        const value = await evaluateSignupInKeystone(table, input);
        return { ok: true, value };
      } catch (err) {
        return {
          ok: false,
          status: 400,
          error: err instanceof Error ? err.message : "Failed to evaluate signup",
        };
      }
    },
    async getStats(nowMs) {
      try {
        const value = await readStatsInKeystone(table, nowMs);
        return { ok: true, value };
      } catch (err) {
        return {
          ok: false,
          status: 500,
          error: err instanceof Error ? err.message : "Failed to read waitlist stats",
        };
      }
    },
    async listLeads(opts) {
      try {
        const value = await listLeadsInKeystone(table, opts);
        return { ok: true, value };
      } catch (err) {
        return {
          ok: false,
          status: 500,
          error: err instanceof Error ? err.message : "Failed to list waitlist leads",
        };
      }
    },
    async admitEmails(emails, nowMs) {
      try {
        const admitted = await admitEmailsInKeystone(table, emails, nowMs);
        return { ok: true, value: { admitted } };
      } catch (err) {
        return {
          ok: false,
          status: 400,
          error: err instanceof Error ? err.message : "Failed to admit emails",
        };
      }
    },
    async deleteLead(email) {
      try {
        const deleted = await deleteLeadInKeystone(table, email);
        return { ok: true, value: { deleted } };
      } catch (err) {
        return {
          ok: false,
          status: 400,
          error: err instanceof Error ? err.message : "Invalid email",
        };
      }
    },
  };
}
