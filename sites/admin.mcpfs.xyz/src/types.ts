export type TimeWindow = "1h" | "24h" | "7d" | "30d" | "90d";

export type SignupLeadStatus = "admitted" | "waitlisted" | "blocked";

export interface SignupGateStats {
  readonly totalLeads: number;
  readonly admittedCount: number;
  readonly waitlistedCount: number;
  readonly blockedCount: number;
  readonly admittedToday: number;
  readonly dailyLimit: number;
  readonly remainingToday: number;
  readonly dayUtc: string;
}

export interface SignupLeadRecord {
  readonly email: string;
  readonly status: SignupLeadStatus;
  readonly source: string;
  readonly desiredUsername: string | null;
  readonly attempts: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly admittedAt: string | null;
  readonly admittedDayUtc: string | null;
}

export type DoResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly error: string };

export interface SignupGateStub {
  getStats(nowMs?: number): Promise<DoResult<SignupGateStats>>;
  listLeads(opts?: {
    readonly status?: SignupLeadStatus;
    readonly limit?: number;
  }): Promise<DoResult<readonly SignupLeadRecord[]>>;
  admitEmails(emails: readonly string[]): Promise<DoResult<{ readonly admitted: number }>>;
  deleteLead(email: string): Promise<DoResult<{ readonly deleted: boolean }>>;
}

export interface SavedQuery {
  readonly id: string;
  readonly name: string;
  readonly sql: string;
  readonly builtin: boolean;
  readonly createdAt: string;
}

export interface AnalyticsRow {
  readonly [key: string]: string | number | boolean | null;
}

export interface SqlQueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly AnalyticsRow[];
  readonly rowCount: number;
  readonly durationMs: number;
  readonly sql: string;
}

export interface AnalyticsDashboard {
  readonly window: TimeWindow;
  readonly configured: boolean;
  readonly cached: boolean;
  readonly fetchedAt: string;
  readonly error: string | null;
  readonly summary: readonly AnalyticsRow[];
  readonly funnel: readonly AnalyticsRow[];
  readonly timeseries: readonly AnalyticsRow[];
  readonly topTools: readonly AnalyticsRow[];
  readonly pages: readonly AnalyticsRow[];
  readonly features: readonly AnalyticsRow[];
  readonly guards: readonly AnalyticsRow[];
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
  verifyOtp(email: string, code: string): Promise<DoResult<{ readonly token: string; readonly email: string; readonly expiresAt: string }>>;
  validateSession(token: string): Promise<AdminSessionInfo | null>;
  revokeSession(token: string): Promise<void>;
  getDashboard(window: TimeWindow, opts?: { readonly forceRefresh?: boolean }): Promise<AnalyticsDashboard>;
  runSql(sql: string): Promise<DoResult<SqlQueryResult>>;
  listSavedQueries(): Promise<readonly SavedQuery[]>;
  saveQuery(name: string, sql: string): Promise<DoResult<SavedQuery>>;
  deleteSavedQuery(id: string): Promise<DoResult<{ readonly deleted: boolean }>>;
}

export interface NamedNamespace<TStub> {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): TStub;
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

export interface AdminWorkerEnv {
  readonly ADMIN: NamedNamespace<AdminStub>;
  readonly SIGNUP_GATE: NamedNamespace<SignupGateStub>;
  readonly ANALYTICS_SQL?: AnalyticsSqlBindingLike;
  readonly EMAIL?: SendEmailBinding;
  readonly ADMIN_EMAILS?: string;
  readonly ADMIN_API_TOKEN?: string;
  readonly AUTH_FROM_EMAIL?: string;
}
