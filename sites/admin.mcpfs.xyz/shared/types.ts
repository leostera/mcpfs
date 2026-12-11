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
