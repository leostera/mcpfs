import { LogOut, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SavedQuery,
  SignupLeadRecord,
  SignupLeadStatus,
  TimeWindow,
} from "../shared/types.ts";
import {
  fetchLeads,
  fetchMe,
  fetchOverview,
  fetchSavedQueries,
  formatNum,
  logout,
  sumSummaryEvent,
  UnauthorizedError,
  type MeResponse,
  type OverviewResponse,
} from "./api.ts";
import { ActivityChart } from "./components/ActivityChart.tsx";
import { DataTable } from "./components/DataTable.tsx";
import { LoginView } from "./components/LoginView.tsx";
import { SqlExplorer } from "./components/SqlExplorer.tsx";
import { WaitlistPanel } from "./components/WaitlistPanel.tsx";

const TIME_WINDOWS: readonly TimeWindow[] = ["1h", "24h", "7d", "30d", "90d"];

interface KpiCardProps {
  readonly label: string;
  readonly value: string;
  readonly sub: string;
  readonly hasData: boolean;
}

function KpiCard({ label, value, sub, hasData }: KpiCardProps) {
  return (
    <div className="kpi">
      <div className="kpi-label">{label}</div>
      <div className={hasData ? "kpi-val" : "kpi-val is-empty"}>{hasData ? value : "No data"}</div>
      <div className="kpi-sub">{sub}</div>
    </div>
  );
}

export function App() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [windowVal, setWindowVal] = useState<TimeWindow>("24h");
  const [leadStatus, setLeadStatus] = useState<SignupLeadStatus | "all">("all");
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [leads, setLeads] = useState<readonly SignupLeadRecord[]>([]);
  const [queries, setQueries] = useState<readonly SavedQuery[]>([]);
  const [loading, setLoading] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [leadsError, setLeadsError] = useState<string | null>(null);
  const sqlInputRef = useRef<HTMLTextAreaElement | null>(null);

  const loadMe = useCallback(async () => {
    try {
      const next = await fetchMe();
      setMe(next);
    } catch {
      setMe({ authenticated: false, configured: false });
    }
  }, []);

  const handleAuthError = useCallback((err: unknown): boolean => {
    if (err instanceof UnauthorizedError) {
      setMe({ authenticated: false, configured: true });
      return true;
    }
    return false;
  }, []);

  const loadOverviewData = useCallback(
    async (win: TimeWindow, forceRefresh = false) => {
      setLoading(true);
      setOverviewError(null);
      try {
        const res = await fetchOverview(win, forceRefresh);
        setOverview(res);
      } catch (err) {
        if (!handleAuthError(err)) {
          setOverviewError(err instanceof Error ? err.message : "Failed to load overview");
        }
      } finally {
        setLoading(false);
      }
    },
    [handleAuthError],
  );

  const loadLeadsData = useCallback(
    async (status: SignupLeadStatus | "all") => {
      setLeadsError(null);
      try {
        const next = await fetchLeads(status);
        setLeads(next);
      } catch (err) {
        if (!handleAuthError(err)) {
          setLeadsError(err instanceof Error ? err.message : "Failed to load leads");
        }
      }
    },
    [handleAuthError],
  );

  const loadQueriesData = useCallback(async () => {
    try {
      const next = await fetchSavedQueries();
      setQueries(next);
    } catch (err) {
      handleAuthError(err);
    }
  }, [handleAuthError]);

  useEffect(() => {
    void loadMe();
  }, [loadMe]);

  useEffect(() => {
    if (!me?.authenticated) return;
    void loadOverviewData(windowVal, false);
  }, [me?.authenticated, windowVal, loadOverviewData]);

  useEffect(() => {
    if (!me?.authenticated) return;
    void loadLeadsData(leadStatus);
  }, [me?.authenticated, leadStatus, loadLeadsData]);

  useEffect(() => {
    if (!me?.authenticated) return;
    void loadQueriesData();
  }, [me?.authenticated, loadQueriesData]);

  useEffect(() => {
    if (!me?.authenticated) return;
    function onKeyDown(e: KeyboardEvent) {
      const tag = document.activeElement?.tagName ?? "";
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "r") {
        e.preventDefault();
        void loadOverviewData(windowVal, true);
        void loadLeadsData(leadStatus);
      } else if (e.key === "/") {
        e.preventDefault();
        sqlInputRef.current?.focus();
      } else {
        const idx = Number(e.key) - 1;
        const nextWin = TIME_WINDOWS[idx];
        if (nextWin) {
          setWindowVal(nextWin);
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [me?.authenticated, windowVal, leadStatus, loadOverviewData, loadLeadsData]);

  if (me === null) {
    return <main className="login-shell" />;
  }

  if (!me.authenticated) {
    return <LoginView configured={me.configured} onAuthenticated={() => void loadMe()} />;
  }

  const sg = overview?.signupGate ?? null;
  const an = overview?.analytics ?? null;
  const summary = an?.summary ?? [];
  const hasAnalytics = Boolean(an && an.configured && summary.length > 0);
  const siteViews = sumSummaryEvent(summary, "site_view");
  const appViews = sumSummaryEvent(summary, "app_page_view");
  const toolCalls = sumSummaryEvent(summary, "tool_call");
  const codeRuns = sumSummaryEvent(summary, "run_code");
  const noticeText = overviewError ?? overview?.signupGateError ?? an?.error ?? null;
  const cacheLabel = an?.fetchedAt
    ? `${an.cached ? "cached" : "fresh"} ${an.fetchedAt.slice(11, 19)} UTC`
    : "";

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <span className="dot" />
          <span>mcpfs admin</span>
          <span className="badge badge-muted">{me.email}</span>
        </div>
        <div className="controls">
          <div className="seg" role="group" aria-label="Time window">
            {TIME_WINDOWS.map((win) => (
              <button
                key={win}
                type="button"
                className={windowVal === win ? "active" : undefined}
                onClick={() => setWindowVal(win)}
              >
                {win}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn"
            disabled={loading}
            onClick={() => {
              void loadOverviewData(windowVal, true);
              void loadLeadsData(leadStatus);
            }}
          >
            <RefreshCw size={12} className={loading ? "spin" : undefined} />
            Refresh <span className="kbd">r</span>
          </button>
          {cacheLabel && <span className="panel-meta">{cacheLabel}</span>}
          <button
            type="button"
            className="btn"
            onClick={async () => {
              await logout();
              await loadMe();
            }}
          >
            <LogOut size={12} />
            Sign out
          </button>
        </div>
      </header>

      <main className="wrap">
        {noticeText && <div className="notice">{noticeText}</div>}

        <section className="kpis">
          <KpiCard
            label="Admitted accounts"
            value={sg ? formatNum(sg.admittedCount) : ""}
            sub={sg ? `${formatNum(sg.totalLeads)} total leads` : "—"}
            hasData={sg !== null}
          />
          <KpiCard
            label="Today's cap"
            value={sg ? `${formatNum(sg.admittedToday)} / ${formatNum(sg.dailyLimit)}` : ""}
            sub={sg ? `${formatNum(sg.remainingToday)} left (${sg.dayUtc})` : "—"}
            hasData={sg !== null}
          />
          <KpiCard
            label="Waitlisted"
            value={sg ? formatNum(sg.waitlistedCount) : ""}
            sub={sg ? `${formatNum(sg.blockedCount)} blocked` : "—"}
            hasData={sg !== null}
          />
          <KpiCard
            label="Accounts created"
            value={formatNum(sumSummaryEvent(summary, "account_created"))}
            sub={
              hasAnalytics
                ? `${formatNum(sumSummaryEvent(summary, "signup_attempt"))} attempts (${windowVal})`
                : windowVal
            }
            hasData={hasAnalytics}
          />
          <KpiCard
            label="Site + app views"
            value={formatNum(siteViews + appViews)}
            sub={
              hasAnalytics ? `${formatNum(siteViews)} site · ${formatNum(appViews)} app` : windowVal
            }
            hasData={hasAnalytics}
          />
          <KpiCard
            label="Tool & code runs"
            value={formatNum(toolCalls + codeRuns)}
            sub={
              hasAnalytics
                ? `${formatNum(toolCalls)} tools · ${formatNum(codeRuns)} run_code`
                : windowVal
            }
            hasData={hasAnalytics}
          />
        </section>

        <section className="panel">
          <div className="panel-hd">
            <span className="panel-title">Activity over time</span>
            <span className="panel-meta">events.analyticsEngine.mcpfs_events</span>
          </div>
          <div className="panel-body">
            <ActivityChart rows={an?.timeseries ?? []} />
          </div>
        </section>

        <WaitlistPanel
          leads={leads}
          statusFilter={leadStatus}
          onChangeFilter={setLeadStatus}
          error={leadsError}
          onMutated={async () => {
            await Promise.all([loadLeadsData(leadStatus), loadOverviewData(windowVal, false)]);
          }}
        />

        <section className="grid-2">
          <div className="panel">
            <div className="panel-hd">
              <span className="panel-title">Signup funnel</span>
              <span className="panel-meta">username_check · signup_attempt · account_created</span>
            </div>
            <div className="panel-body tight">
              <DataTable rows={an?.funnel ?? []} />
            </div>
          </div>

          <div className="panel">
            <div className="panel-hd">
              <span className="panel-title">Event summary</span>
              <span className="panel-meta">mcpfs_events</span>
            </div>
            <div className="panel-body tight">
              <DataTable rows={summary} />
            </div>
          </div>

          <div className="panel">
            <div className="panel-hd">
              <span className="panel-title">Top MCP tools</span>
              <span className="panel-meta">tool_call</span>
            </div>
            <div className="panel-body tight">
              <DataTable rows={an?.topTools ?? []} />
            </div>
          </div>

          <div className="panel">
            <div className="panel-hd">
              <span className="panel-title">Pages &amp; routes</span>
              <span className="panel-meta">site_view · app_page_view</span>
            </div>
            <div className="panel-body tight">
              <DataTable rows={an?.pages ?? []} />
            </div>
          </div>

          <div className="panel">
            <div className="panel-hd">
              <span className="panel-title">Feature &amp; sync activity</span>
              <span className="panel-meta">feature_use · server_lifecycle · sync_run</span>
            </div>
            <div className="panel-body tight">
              <DataTable rows={an?.features ?? []} />
            </div>
          </div>

          <div className="panel">
            <div className="panel-hd">
              <span className="panel-title">Guards &amp; rate limits</span>
              <span className="panel-meta">guard_event</span>
            </div>
            <div className="panel-body tight">
              <DataTable rows={an?.guards ?? []} />
            </div>
          </div>
        </section>

        <SqlExplorer queries={queries} onQueriesChanged={loadQueriesData} inputRef={sqlInputRef} />
      </main>
    </>
  );
}
