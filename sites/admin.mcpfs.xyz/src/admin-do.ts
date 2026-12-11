import { DurableObject } from "cloudflare:workers";
import {
  emptyAnalyticsDashboard,
  fetchAnalyticsDashboard,
  runAnalyticsSqlBinding,
} from "./analytics.ts";
import {
  createApiTokenInSql,
  deleteSavedQueryInSql,
  ensureAdminSchema,
  issueAdminOtpInSql,
  listApiTokensInSql,
  listSavedQueriesInSql,
  readCachedDashboardInSql,
  revokeAdminSessionInSql,
  revokeApiTokenInSql,
  saveQueryInSql,
  validateAdminSessionInSql,
  validateApiTokenInSql,
  verifyAdminOtpInSql,
  writeCachedDashboardInSql,
} from "./admin-store.ts";
import type {
  AdminApiTokenRecord,
  AdminOtpIssueResult,
  AdminSessionInfo,
  AdminWorkerEnv,
  AnalyticsDashboard,
  DoResult,
  SavedQuery,
  SqlQueryResult,
  TimeWindow,
} from "./types.ts";

/**
 * SQLite-backed Admin Durable Object for admin.mcpfs.xyz.
 * Holds admin OTP + sessions, caches Analytics SQL query batches, and persists saved SQL queries.
 */
export class Admin extends DurableObject<AdminWorkerEnv> {
  constructor(ctx: DurableObjectState, env: AdminWorkerEnv) {
    super(ctx, env);
    ensureAdminSchema(this.ctx.storage.sql);
  }

  async issueOtp(email: string): Promise<DoResult<AdminOtpIssueResult>> {
    return issueAdminOtpInSql(this.ctx.storage.sql, email);
  }

  async verifyOtp(
    email: string,
    code: string,
  ): Promise<
    DoResult<{ readonly token: string; readonly email: string; readonly expiresAt: string }>
  > {
    return verifyAdminOtpInSql(this.ctx.storage.sql, email, code);
  }

  async validateSession(token: string): Promise<AdminSessionInfo | null> {
    return validateAdminSessionInSql(this.ctx.storage.sql, token);
  }

  async revokeSession(token: string): Promise<void> {
    await revokeAdminSessionInSql(this.ctx.storage.sql, token);
  }

  async getDashboard(
    window: TimeWindow,
    opts?: { readonly forceRefresh?: boolean },
  ): Promise<AnalyticsDashboard> {
    if (!this.env.ANALYTICS_SQL) {
      return emptyAnalyticsDashboard(
        window,
        false,
        "ANALYTICS_SQL binding is not attached to this worker.",
      );
    }

    if (!opts?.forceRefresh) {
      const cached = readCachedDashboardInSql(this.ctx.storage.sql, window);
      if (cached) return cached;
    }

    try {
      const fresh = await fetchAnalyticsDashboard({
        window,
        binding: this.env.ANALYTICS_SQL,
      });
      if (!fresh.error) {
        writeCachedDashboardInSql(this.ctx.storage.sql, fresh);
      }
      return fresh;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to query Analytics SQL";
      return emptyAnalyticsDashboard(window, true, message);
    }
  }

  async runSql(sql: string): Promise<DoResult<SqlQueryResult>> {
    if (!this.env.ANALYTICS_SQL) {
      return {
        ok: false,
        status: 503,
        error: "ANALYTICS_SQL binding is not attached to this worker",
      };
    }
    try {
      const result = await runAnalyticsSqlBinding({
        binding: this.env.ANALYTICS_SQL,
        sql,
      });
      return { ok: true, value: result };
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: err instanceof Error ? err.message : "SQL query failed",
      };
    }
  }

  async listSavedQueries(): Promise<readonly SavedQuery[]> {
    return listSavedQueriesInSql(this.ctx.storage.sql);
  }

  async saveQuery(name: string, sql: string): Promise<DoResult<SavedQuery>> {
    return saveQueryInSql(this.ctx.storage.sql, name, sql);
  }

  async deleteSavedQuery(id: string): Promise<DoResult<{ readonly deleted: boolean }>> {
    return deleteSavedQueryInSql(this.ctx.storage.sql, id);
  }

  async createApiToken(
    name: string,
    createdBy: string,
  ): Promise<DoResult<{ readonly record: AdminApiTokenRecord; readonly token: string }>> {
    return createApiTokenInSql(this.ctx.storage.sql, name, createdBy);
  }

  async listApiTokens(): Promise<readonly AdminApiTokenRecord[]> {
    return listApiTokensInSql(this.ctx.storage.sql);
  }

  async revokeApiToken(id: string): Promise<DoResult<{ readonly revoked: boolean }>> {
    return revokeApiTokenInSql(this.ctx.storage.sql, id);
  }

  async validateApiToken(token: string): Promise<AdminSessionInfo | null> {
    return validateApiTokenInSql(this.ctx.storage.sql, token);
  }
}
