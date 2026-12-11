import { Menu, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AdminApiTokenRecord,
  AdminSectionId,
  SavedQuery,
  TimeWindow,
  WaitlistLeadRecord,
  WaitlistLeadStatus,
} from "../shared/types.ts";
import {
  fetchApiTokens,
  fetchLeads,
  fetchMcpInfo,
  fetchMe,
  fetchOverview,
  fetchSavedQueries,
  formatNum,
  logout,
  sumSummaryEvent,
  type McpInfoResponse,
  type MeResponse,
  type OverviewResponse,
} from "./api.ts";
import { ActivityChart } from "./components/ActivityChart.tsx";
import { DataTable } from "./components/DataTable.tsx";
import { LoginView } from "./components/LoginView.tsx";
import { McpAccessPanel } from "./components/McpAccessPanel.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { SqlExplorer } from "./components/SqlExplorer.tsx";
import { UsersPanel } from "./components/UsersPanel.tsx";
import { WaitlistPanel } from "./components/WaitlistPanel.tsx";

const WINDOWS: readonly TimeWindow[] = ["1h", "24h", "7d", "30d", "90d"];

const SECTION_META: Readonly<
  Record<AdminSectionId, { readonly path: string; readonly title: string }>
> = {
  overview: { path: "/", title: "Overview" },
  activity: { path: "/activity", title: "Activity" },
  users: { path: "/users", title: "Users" },
  waitlist: { path: "/waitlist", title: "Waitlist" },
  sql: { path: "/sql", title: "SQL Explorer" },
  mcp: { path: "/mcp-access", title: "MCP & Access" },
};

function sectionFromPathname(pathname: string): AdminSectionId {
  const clean = pathname.replace(/\/+$/, "") || "/";
  switch (clean) {
    case "/activity":
      return "activity";
    case "/users":
      return "users";
    case "/waitlist":
      return "waitlist";
    case "/sql":
      return "sql";
    case "/mcp-access":
      return "mcp";
    default:
      return "overview";
  }
}

function KpiCard({
  label,
  value,
  sub,
  hasData,
}: {
  readonly label: string;
  readonly value: string;
  readonly sub: string;
  readonly hasData: boolean;
}) {
  return (
    <div className="kpi">
      <div className="kpi-label">{label}</div>
      {hasData ? <div className="kpi-val">{value}</div> : <div className="kpi-empty">No data</div>}
      <div className="kpi-sub">{sub}</div>
    </div>
  );
}

export function App() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [section, setSection] = useState<AdminSectionId>(() =>
    sectionFromPathname(window.location.pathname),
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [windowVal, setWindowVal] = useState<TimeWindow>("24h");
  const [leadStatus, setLeadStatus] = useState<WaitlistLeadStatus | "all">("all");
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [leads, setLeads] = useState<readonly WaitlistLeadRecord[]>([]);
  const [admittedUsers, setAdmittedUsers] = useState<readonly WaitlistLeadRecord[]>([]);
  const [queries, setQueries] = useState<readonly SavedQuery[]>([]);
  const [mcpInfo, setMcpInfo] = useState<McpInfoResponse | null>(null);
  const [tokens, setTokens] = useState<readonly AdminApiTokenRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [leadsError, setLeadsError] = useState<string | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const sqlInputRef = useRef<HTMLTextAreaElement | null>(null);

  const navigate = useCallback((next: AdminSectionId) => {
    setSection(next);
    const targetPath = SECTION_META[next].path;
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, "", targetPath);
    }
  }, []);

  useEffect(() => {
    function onPopState() {
      setSection(sectionFromPathname(window.location.pathname));
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const loadSession = useCallback(async () => {
    try {
      const next = await fetchMe();
      setMe(next);
    } catch {
      setMe({ authenticated: false, configured: true });
    }
  }, []);

  const loadOverviewData = useCallback(async (win: TimeWindow, refresh: boolean) => {
    setLoading(true);
    setOverviewError(null);
    try {
      const data = await fetchOverview(win, refresh);
      setOverview(data);
    } catch (err) {
      setOverviewError(err instanceof Error ? err.message : "Failed to load overview");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadLeadsData = useCallback(async (status: WaitlistLeadStatus | "all") => {
    setLeadsError(null);
    try {
      const [list, admitted] = await Promise.all([
        fetchLeads(status),
        status === "admitted" ? Promise.resolve(null) : fetchLeads("admitted"),
      ]);
      setLeads(list);
      setAdmittedUsers(admitted ?? list);
    } catch (err) {
      setLeadsError(err instanceof Error ? err.message : "Failed to load waitlist");
    }
  }, []);

  const loadQueriesData = useCallback(async () => {
    try {
      const list = await fetchSavedQueries();
      setQueries(list);
    } catch {
      setQueries([]);
    }
  }, []);

  const loadMcpData = useCallback(async () => {
    setMcpError(null);
    try {
      const [info, tokenList] = await Promise.all([fetchMcpInfo(), fetchApiTokens()]);
      setMcpInfo(info);
      setTokens(tokenList);
    } catch (err) {
      setMcpError(err instanceof Error ? err.message : "Failed to load MCP access");
    }
  }, []);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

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
    void loadMcpData();
  }, [me?.authenticated, loadQueriesData, loadMcpData]);

  const focusSqlInput = useCallback(() => {
    sqlInputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!me?.authenticated) return;
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target;
      const inInput =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement;
      if (e.key === "/" && !inInput) {
        e.preventDefault();
        navigate("sql");
        window.setTimeout(focusSqlInput, 0);
      } else if (e.key === "r" && !e.metaKey && !e.ctrlKey && !inInput) {
        void loadOverviewData(windowVal, true);
        void loadLeadsData(leadStatus);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    me?.authenticated,
    windowVal,
    leadStatus,
    loadOverviewData,
    loadLeadsData,
    navigate,
    focusSqlInput,
  ]);

  const wl = overview?.waitlist ?? null;
  const an = overview?.analytics ?? null;
  const summary = an?.summary ?? [];
  const hasAnalytics = Boolean(an && an.configured && summary.length > 0);
  const siteViews = sumSummaryEvent(summary, "site_view");
  const appViews = sumSummaryEvent(summary, "app_page_view");
  const toolCalls = sumSummaryEvent(summary, "tool_call");
  const codeRuns = sumSummaryEvent(summary, "run_code");
  const noticeText = overviewError ?? overview?.waitlistError ?? an?.error ?? null;

  const recentWaitlisted = useMemo(
    () => leads.filter((l) => l.status === "waitlisted").slice(0, 5),
    [leads],
  );

  if (!me) {
    return (
      <main className="login-shell">
        <div className="empty">Loading...</div>
      </main>
    );
  }

  if (!me.authenticated) {
    return <LoginView configured={me.configured} onAuthenticated={() => void loadSession()} />;
  }

  async function handleLogout() {
    await logout().catch(() => {});
    setMe({ authenticated: false, configured: true });
  }

  async function handleRefresh() {
    await Promise.all([
      loadOverviewData(windowVal, true),
      loadLeadsData(leadStatus),
      section === "mcp" ? loadMcpData() : Promise.resolve(),
      section === "sql" ? loadQueriesData() : Promise.resolve(),
    ]);
  }

  const showWindowPicker = section === "overview" || section === "activity";

  return (
    <div className="admin-shell">
      <Sidebar
        activeSection={section}
        onSelectSection={navigate}
        email={me.email ?? "admin"}
        waitlistedCount={wl ? wl.totalWaitlisted : null}
        admittedCount={wl ? wl.totalAdmitted : null}
        onLogout={() => void handleLogout()}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
      />

      <div className="admin-main">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="menu-btn"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation"
            >
              <Menu size={16} />
            </button>
            <h1 className="page-title">{SECTION_META[section].title}</h1>
            {an && showWindowPicker && (
              <span className="topbar-meta">
                {an.cached ? "cached" : "live"} · {an.fetchedAt.slice(11, 19)} UTC
              </span>
            )}
          </div>

          <div className="topbar-right">
            {showWindowPicker && (
              <div className="segmented" role="group" aria-label="Time window">
                {WINDOWS.map((win) => (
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
            )}
            <button
              type="button"
              className="btn"
              disabled={loading}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw size={13} className={loading ? "spin" : undefined} />
              <span>{loading ? "Refreshing..." : "Refresh"}</span>
            </button>
          </div>
        </header>

        <main className="page-content">
          {noticeText && <div className="notice">{noticeText}</div>}

          {section === "overview" && (
            <div className="stack">
              <section className="kpis">
                <KpiCard
                  label="Admitted users"
                  value={wl ? formatNum(wl.totalAdmitted) : ""}
                  sub={wl ? `${formatNum(wl.totalAdmitted + wl.totalWaitlisted)} total leads` : "—"}
                  hasData={wl !== null}
                />
                <KpiCard
                  label="Waitlisted"
                  value={wl ? formatNum(wl.totalWaitlisted) : ""}
                  sub={wl ? "awaiting admit" : "—"}
                  hasData={wl !== null}
                />
                <KpiCard
                  label="This hour"
                  value={wl ? formatNum(wl.currentHourAdmitted) : ""}
                  sub={wl ? wl.currentHourBucket : "—"}
                  hasData={wl !== null}
                />
                <KpiCard
                  label="Site views"
                  value={formatNum(siteViews)}
                  sub={`window ${windowVal}`}
                  hasData={hasAnalytics}
                />
                <KpiCard
                  label="App views"
                  value={formatNum(appViews)}
                  sub={`window ${windowVal}`}
                  hasData={hasAnalytics}
                />
                <KpiCard
                  label="Tool calls"
                  value={formatNum(toolCalls)}
                  sub={`${formatNum(codeRuns)} code runs`}
                  hasData={hasAnalytics}
                />
              </section>

              <section className="panel">
                <div className="panel-hd">
                  <span className="panel-title">Activity over time</span>
                  <span className="panel-meta">
                    {an ? `${an.window} · events.analyticsEngine.mcpfs_events` : "—"}
                  </span>
                </div>
                <div className="panel-body">
                  <ActivityChart rows={an?.timeseries ?? []} />
                </div>
              </section>

              <div className="grid-2">
                <section className="panel">
                  <div className="panel-hd">
                    <span className="panel-title">Waitlist queue</span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => navigate("waitlist")}
                    >
                      View all
                    </button>
                  </div>
                  <div className="table-scroll">
                    {recentWaitlisted.length === 0 ? (
                      <div className="empty">No data</div>
                    ) : (
                      <table>
                        <thead>
                          <tr>
                            <th>Email</th>
                            <th>Handle</th>
                            <th>Source</th>
                          </tr>
                        </thead>
                        <tbody>
                          {recentWaitlisted.map((lead) => (
                            <tr key={lead.email}>
                              <td className="mono">{lead.email}</td>
                              <td className="mono">
                                {lead.desiredUsername ? `@${lead.desiredUsername}` : "—"}
                              </td>
                              <td>
                                <span className="pill neutral">{lead.source}</span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </section>

                <section className="panel">
                  <div className="panel-hd">
                    <span className="panel-title">Top MCP tools</span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => navigate("activity")}
                    >
                      Details
                    </button>
                  </div>
                  <div className="table-scroll">
                    <DataTable rows={an?.topTools ?? []} />
                  </div>
                </section>
              </div>
            </div>
          )}

          {section === "activity" && (
            <div className="stack">
              <section className="panel">
                <div className="panel-hd">
                  <span className="panel-title">Activity over time</span>
                  <span className="panel-meta">
                    {an ? `${an.window} · ${an.cached ? "cached" : "live"}` : "—"}
                  </span>
                </div>
                <div className="panel-body">
                  <ActivityChart rows={an?.timeseries ?? []} />
                </div>
              </section>

              <div className="grid-2">
                <section className="panel">
                  <div className="panel-hd">
                    <span className="panel-title">Signup funnel</span>
                    <span className="panel-meta">username → attempt → created</span>
                  </div>
                  <div className="table-scroll">
                    <DataTable rows={an?.funnel ?? []} />
                  </div>
                </section>
                <section className="panel">
                  <div className="panel-hd">
                    <span className="panel-title">Top MCP tools</span>
                    <span className="panel-meta">tool_call</span>
                  </div>
                  <div className="table-scroll">
                    <DataTable rows={an?.topTools ?? []} />
                  </div>
                </section>
              </div>

              <div className="grid-2">
                <section className="panel">
                  <div className="panel-hd">
                    <span className="panel-title">Pages &amp; site views</span>
                    <span className="panel-meta">site_view · app_page_view</span>
                  </div>
                  <div className="table-scroll">
                    <DataTable rows={an?.pages ?? []} />
                  </div>
                </section>
                <section className="panel">
                  <div className="panel-hd">
                    <span className="panel-title">Feature usage</span>
                    <span className="panel-meta">run_code · workspace · skills</span>
                  </div>
                  <div className="table-scroll">
                    <DataTable rows={an?.features ?? []} />
                  </div>
                </section>
              </div>

              <section className="panel">
                <div className="panel-hd">
                  <span className="panel-title">Security &amp; guard events</span>
                  <span className="panel-meta">rate limits · secret blocks · auth</span>
                </div>
                <div className="table-scroll">
                  <DataTable rows={an?.guards ?? []} />
                </div>
              </section>
            </div>
          )}

          {section === "users" && (
            <UsersPanel
              users={admittedUsers}
              error={leadsError}
              onMutated={async () => {
                await Promise.all([loadLeadsData(leadStatus), loadOverviewData(windowVal, false)]);
              }}
            />
          )}

          {section === "waitlist" && (
            <WaitlistPanel
              leads={leads}
              statusFilter={leadStatus}
              onChangeFilter={setLeadStatus}
              keystone={wl?.keystone}
              error={leadsError}
              onMutated={async () => {
                await Promise.all([loadLeadsData(leadStatus), loadOverviewData(windowVal, false)]);
              }}
            />
          )}

          {section === "sql" && (
            <SqlExplorer
              queries={queries}
              onQueriesChanged={loadQueriesData}
              inputRef={sqlInputRef}
            />
          )}

          {section === "mcp" && (
            <McpAccessPanel
              mcpInfo={mcpInfo}
              tokens={tokens}
              onTokensChanged={loadMcpData}
              error={mcpError}
            />
          )}
        </main>
      </div>
    </div>
  );
}
