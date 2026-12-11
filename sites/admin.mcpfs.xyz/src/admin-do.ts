import { DurableObject } from "cloudflare:workers";
import {
  DEFAULT_ACCOUNT_ID,
  emptyAnalyticsDashboard,
  fetchAnalyticsDashboard,
  runAnalyticsEngineSql,
} from "./analytics.ts";
import {
  deleteSavedQueryInSql,
  ensureAdminSchema,
  issueAdminOtpInSql,
  listSavedQueriesInSql,
  readCachedDashboardInSql,
  revokeAdminSessionInSql,
  saveQueryInSql,
  validateAdminSessionInSql,
  verifyAdminOtpInSql,
  writeCachedDashboardInSql,
} from "./admin-store.ts";
import type {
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
 * Holds admin OTP + sessions, caches Analytics Engine query batches, and persists saved SQL queries.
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
  ): Promise<DoResult<{ readonly token: string; readonly email: string; readonly expiresAt: string }>> {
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
    const apiToken = this.env.CF_ANALYTICS_API_TOKEN?.trim() ?? "";
    if (!apiToken) {
      return emptyAnalyticsDashboard(
        window,
        false,
        "CF_ANALYTICS_API_TOKEN is not configured (set a read-only Account Analytics token).",
      );
    }

    if (!opts?.forceRefresh) {
      const cached = readCachedDashboardInSql(this.ctx.storage.sql, window);
      if (cached) return cached;
    }

    const accountId = this.env.CF_ACCOUNT_ID?.trim() || DEFAULT_ACCOUNT_ID;
    try {
      const fresh = await fetchAnalyticsDashboard({
        window,
        accountId,
        apiToken,
        ...(this.env.CF_API_BASE ? { apiBase: this.env.CF_API_BASE } : {}),
      });
      writeCachedDashboardInSql(this.ctx.storage.sql, fresh);
      return fresh;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to query Analytics Engine";
      return emptyAnalyticsDashboard(window, true, message);
    }
  }

  async runSql(sql: string): Promise<DoResult<SqlQueryResult>> {
    const apiToken = this.env.CF_ANALYTICS_API_TOKEN?.trim() ?? "";
    if (!apiToken) {
      return {
        ok: false,
        status: 503,
        error: "CF_ANALYTICS_API_TOKEN is not configured",
      };
    }
    const accountId = this.env.CF_ACCOUNT_ID?.trim() || DEFAULT_ACCOUNT_ID;
    try {
      const result = await runAnalyticsEngineSql({
        accountId,
        apiToken,
        sql,
        ...(this.env.CF_API_BASE ? { apiBase: this.env.CF_API_BASE } : {}),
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
}
