import { z } from "zod";
import type {
  AnalyticsDashboard,
  AnalyticsRow,
  SavedQuery,
  SignupGateStats,
  SignupLeadRecord,
  SignupLeadStatus,
  SqlQueryResult,
  TimeWindow,
} from "../shared/types.ts";

const AnalyticsCellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const AnalyticsRowSchema = z.record(z.string(), AnalyticsCellSchema);

const MeResponseSchema = z.discriminatedUnion("authenticated", [
  z.object({
    authenticated: z.literal(true),
    configured: z.boolean(),
    email: z.string(),
    expiresAt: z.string(),
  }),
  z.object({
    authenticated: z.literal(false),
    configured: z.boolean(),
  }),
]);

export type MeResponse = z.infer<typeof MeResponseSchema>;

const SignupGateStatsSchema = z.object({
  totalLeads: z.number(),
  admittedCount: z.number(),
  waitlistedCount: z.number(),
  blockedCount: z.number(),
  admittedToday: z.number(),
  dailyLimit: z.number(),
  remainingToday: z.number(),
  dayUtc: z.string(),
});

const TimeWindowSchema = z.enum(["1h", "24h", "7d", "30d", "90d"]);

const AnalyticsDashboardSchema = z.object({
  window: TimeWindowSchema,
  configured: z.boolean(),
  cached: z.boolean(),
  fetchedAt: z.string(),
  error: z.string().nullable(),
  summary: z.array(AnalyticsRowSchema),
  funnel: z.array(AnalyticsRowSchema),
  timeseries: z.array(AnalyticsRowSchema),
  topTools: z.array(AnalyticsRowSchema),
  pages: z.array(AnalyticsRowSchema),
  features: z.array(AnalyticsRowSchema),
  guards: z.array(AnalyticsRowSchema),
});

const OverviewResponseSchema = z.object({
  analytics: AnalyticsDashboardSchema,
  signupGate: SignupGateStatsSchema.nullable(),
  signupGateError: z.string().nullable(),
});

export interface OverviewResponse {
  readonly analytics: AnalyticsDashboard;
  readonly signupGate: SignupGateStats | null;
  readonly signupGateError: string | null;
}

const LeadSchema = z.object({
  email: z.string(),
  status: z.enum(["admitted", "waitlisted", "blocked"]),
  source: z.string(),
  desiredUsername: z.string().nullable(),
  attempts: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
  admittedAt: z.string().nullable(),
  admittedDayUtc: z.string().nullable(),
});

const LeadsResponseSchema = z.object({
  leads: z.array(LeadSchema),
});

const SavedQuerySchema = z.object({
  id: z.string(),
  name: z.string(),
  sql: z.string(),
  builtin: z.boolean(),
  createdAt: z.string(),
});

const QueriesResponseSchema = z.object({
  queries: z.array(SavedQuerySchema),
});

const SqlResultSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(AnalyticsRowSchema),
  rowCount: z.number(),
  durationMs: z.number(),
  sql: z.string(),
});

const ErrorBodySchema = z.object({
  error: z.string().optional(),
});

export class UnauthorizedError extends Error {
  constructor() {
    super("Unauthorized");
  }
}

async function requestJson<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("X-Requested-With", "fetch");
  const res = await fetch(path, { ...init, headers });
  if (res.status === 401) {
    throw new UnauthorizedError();
  }
  const raw: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errParsed = ErrorBodySchema.safeParse(raw);
    const msg =
      errParsed.success && errParsed.data.error ? errParsed.data.error : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return schema.parse(raw);
}

const OkSchema = z.object({ ok: z.boolean() });

export function fetchMe(): Promise<MeResponse> {
  return requestJson("/api/me", MeResponseSchema);
}

export function requestOtp(email: string): Promise<{ readonly ok: boolean }> {
  return requestJson("/api/auth/request", OkSchema, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
}

export function verifyOtp(email: string, code: string): Promise<{ readonly ok: boolean }> {
  return requestJson("/api/auth/verify", OkSchema, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, code }),
  });
}

export function logout(): Promise<{ readonly ok: boolean }> {
  return requestJson("/api/auth/logout", OkSchema, { method: "POST" });
}

export function fetchOverview(window: TimeWindow, refresh = false): Promise<OverviewResponse> {
  const qs = new URLSearchParams({ window });
  if (refresh) qs.set("refresh", "1");
  return requestJson(`/api/overview?${qs.toString()}`, OverviewResponseSchema);
}

export async function fetchLeads(
  status: SignupLeadStatus | "all",
): Promise<readonly SignupLeadRecord[]> {
  const qs = status === "all" ? "" : `?status=${encodeURIComponent(status)}`;
  const res = await requestJson(`/api/leads${qs}`, LeadsResponseSchema);
  return res.leads;
}

export function admitLeads(emails: readonly string[]): Promise<{ readonly admitted: number }> {
  return requestJson("/api/leads/admit", z.object({ admitted: z.number() }), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ emails }),
  });
}

export function deleteLead(email: string): Promise<{ readonly deleted: boolean }> {
  return requestJson(
    `/api/leads/${encodeURIComponent(email)}`,
    z.object({ deleted: z.boolean() }),
    { method: "DELETE" },
  );
}

export async function fetchSavedQueries(): Promise<readonly SavedQuery[]> {
  const res = await requestJson("/api/queries", QueriesResponseSchema);
  return res.queries;
}

export function saveSqlQuery(name: string, sql: string): Promise<{ readonly query: SavedQuery }> {
  return requestJson("/api/queries", z.object({ query: SavedQuerySchema }), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, sql }),
  });
}

export function deleteSavedQuery(id: string): Promise<{ readonly deleted: boolean }> {
  return requestJson(`/api/queries/${encodeURIComponent(id)}`, z.object({ deleted: z.boolean() }), {
    method: "DELETE",
  });
}

export function runSqlQuery(sql: string): Promise<SqlQueryResult> {
  return requestJson("/api/sql", SqlResultSchema, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql }),
  });
}

export function formatNum(val: string | number | boolean | null | undefined): string {
  const n = Number(val);
  if (!Number.isFinite(n)) return String(val ?? "");
  return Math.round(n) === n
    ? n.toLocaleString()
    : n.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

export function sumSummaryEvent(rows: readonly AnalyticsRow[], eventName: string): number {
  let total = 0;
  for (const row of rows) {
    if (row.event === eventName) {
      total += Number(row.total) || 0;
    }
  }
  return total;
}
