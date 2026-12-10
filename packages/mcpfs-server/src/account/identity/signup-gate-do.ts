/**
 * SignupGate Durable Object wrapper backed by SQLite.
 */

import { DurableObject } from "cloudflare:workers";
import type { DoResult } from "../repos.js";
import {
  admitEmailsInSql,
  deleteLeadInSql,
  ensureSignupGateSchema,
  evaluateSignupInSql,
  listSignupLeadsInSql,
  readSignupGateStats,
  type EvaluateSignupInput,
  type EvaluateSignupResult,
  type SignupGateStats,
  type SignupLeadRecord,
  type SignupLeadStatus,
} from "./signup-gate.js";

export class SignupGate extends DurableObject<Record<string, unknown>> {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    ensureSignupGateSchema(this.ctx.storage.sql);
  }

  async evaluateSignup(input: EvaluateSignupInput): Promise<DoResult<EvaluateSignupResult>> {
    try {
      const value = evaluateSignupInSql(this.ctx.storage.sql, input);
      return { ok: true, value };
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: err instanceof Error ? err.message : "Failed to evaluate signup",
      };
    }
  }

  async getStats(nowMs?: number): Promise<DoResult<SignupGateStats>> {
    return { ok: true, value: readSignupGateStats(this.ctx.storage.sql, nowMs) };
  }

  async listLeads(opts?: {
    readonly status?: SignupLeadStatus;
    readonly limit?: number;
  }): Promise<DoResult<readonly SignupLeadRecord[]>> {
    return { ok: true, value: listSignupLeadsInSql(this.ctx.storage.sql, opts) };
  }

  async admitEmails(emails: readonly string[]): Promise<DoResult<{ readonly admitted: number }>> {
    return { ok: true, value: { admitted: admitEmailsInSql(this.ctx.storage.sql, emails) } };
  }

  async deleteLead(email: string): Promise<DoResult<{ readonly deleted: boolean }>> {
    try {
      return { ok: true, value: { deleted: deleteLeadInSql(this.ctx.storage.sql, email) } };
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: err instanceof Error ? err.message : "Invalid email",
      };
    }
  }
}
