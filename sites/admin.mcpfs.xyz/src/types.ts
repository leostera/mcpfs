import type { KeystoneRouterDO, KeystoneShardDO } from "keystonedb/server";
import type {
  AdminApiTokenRecord,
  AdminMcpResourceInfo,
  AdminMcpToolInfo,
  AnalyticsDashboard,
  AnalyticsRow,
  SavedQuery,
  SqlQueryResult,
  TimeWindow,
  WaitlistKeystoneMetrics,
  WaitlistLeadRecord,
  WaitlistLeadStatus,
  WaitlistStats,
} from "../shared/types.ts";

export type {
  AdminApiTokenRecord,
  AdminMcpResourceInfo,
  AdminMcpToolInfo,
  AnalyticsDashboard,
  AnalyticsRow,
  SavedQuery,
  SqlQueryResult,
  TimeWindow,
  WaitlistKeystoneMetrics,
  WaitlistLeadRecord,
  WaitlistLeadStatus,
  WaitlistStats,
};

export type DoResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly error: string };

export interface WaitlistStub {
  getStats(nowMs?: number): Promise<DoResult<WaitlistStats>>;
  listLeads(opts?: {
    readonly status?: WaitlistLeadStatus;
    readonly limit?: number;
  }): Promise<DoResult<readonly WaitlistLeadRecord[]>>;
  admitEmails(emails: readonly string[]): Promise<DoResult<{ readonly admitted: number }>>;
  deleteLead(email: string): Promise<DoResult<{ readonly deleted: boolean }>>;
}

export interface AdminOtpIssueResult {
  readonly ok: true;
  readonly code: string;
  readonly expiresMinutes: number;
}

export interface AdminSessionInfo {
  readonly email: string;
  readonly expiresAt: string;
}

export interface AdminStub {
  issueOtp(email: string): Promise<DoResult<AdminOtpIssueResult>>;
  verifyOtp(
    email: string,
    code: string,
  ): Promise<
    DoResult<{ readonly token: string; readonly email: string; readonly expiresAt: string }>
  >;
  validateSession(token: string): Promise<AdminSessionInfo | null>;
  revokeSession(token: string): Promise<void>;
  getDashboard(
    window: TimeWindow,
    opts?: { readonly forceRefresh?: boolean },
  ): Promise<AnalyticsDashboard>;
  runSql(sql: string): Promise<DoResult<SqlQueryResult>>;
  listSavedQueries(): Promise<readonly SavedQuery[]>;
  saveQuery(name: string, sql: string): Promise<DoResult<SavedQuery>>;
  deleteSavedQuery(id: string): Promise<DoResult<{ readonly deleted: boolean }>>;
  createApiToken(
    name: string,
    createdBy: string,
  ): Promise<DoResult<{ readonly record: AdminApiTokenRecord; readonly token: string }>>;
  listApiTokens(): Promise<readonly AdminApiTokenRecord[]>;
  revokeApiToken(id: string): Promise<DoResult<{ readonly revoked: boolean }>>;
  validateApiToken(token: string): Promise<AdminSessionInfo | null>;
}

export interface NamedNamespace<TStub> {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): TStub;
}

export interface AnalyticsSqlBindingLike {
  query(request: {
    readonly query: string;
    readonly params?: Readonly<Record<string, string | number | boolean | null>>;
  }): Promise<{
    readonly data: readonly Record<string, unknown>[];
    readonly rows: number;
    readonly statistics: {
      readonly elapsed_ms: number;
      readonly rows_read: number;
      readonly bytes_read: number;
    };
  }>;
}

export interface SendEmailBinding {
  send(message: {
    readonly from: { readonly email: string; readonly name?: string };
    readonly to: string;
    readonly subject: string;
    readonly text: string;
    readonly html?: string;
  }): Promise<unknown>;
}

export interface AdminWorkerEnv {
  readonly ASSETS?: Fetcher;
  readonly ADMIN: NamedNamespace<AdminStub>;
  readonly KEYSTONE_SHARD?: DurableObjectNamespace<KeystoneShardDO>;
  readonly KEYSTONE_ROUTER?: DurableObjectNamespace<KeystoneRouterDO>;
  readonly WAITLIST_OVERRIDE?: WaitlistStub;
  readonly ANALYTICS_SQL?: AnalyticsSqlBindingLike;
  readonly EMAIL?: SendEmailBinding;
  readonly ADMIN_EMAILS?: string;
  readonly ADMIN_API_TOKEN?: string;
  readonly AUTH_FROM_EMAIL?: string;
}
