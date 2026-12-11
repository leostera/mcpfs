export type TimeWindow = "1h" | "24h" | "7d" | "30d" | "90d";

export type WaitlistLeadStatus = "admitted" | "waitlisted";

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

export type AdminSectionId = "overview" | "activity" | "users" | "waitlist" | "sql" | "mcp";

export interface AdminApiTokenRecord {
  readonly id: string;
  readonly name: string;
  readonly tokenPrefix: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

export interface AdminMcpToolInfo {
  readonly name: string;
  readonly description: string;
}

export interface AdminMcpResourceInfo {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: string;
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
