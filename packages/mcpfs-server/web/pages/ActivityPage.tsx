import {
  BotIcon,
  ChevronRightIcon,
  GlobeIcon,
  LaptopIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  apiRequest,
  formatAuditDeviceLabel,
  formatExactTimestamp,
  formatRelativeTime,
  type AuditEntry,
  type AuditResponse,
  type SessionKind,
} from "../api";
import { activitySwrCache } from "../cache-slots";

interface ActivityPageProps {
  readonly search: string;
  readonly onNavigate: (to: string, opts?: { replace?: boolean }) => void;
}

interface ParsedSearchTerm {
  readonly field: string | null;
  readonly value: string;
}

const KNOWN_FILTER_FIELDS = new Set([
  "device",
  "server",
  "tool",
  "agent",
  "location",
  "status",
  "kind",
]);

function readInitialQuery(search: string): string {
  const params = new URLSearchParams(search);
  const direct = params.get("q");
  if (direct !== null) return direct;
  const legacyDevice = params.get("device")?.trim();
  return legacyDevice ? `device:${legacyDevice}` : "";
}

function readInitialServer(search: string): string {
  return new URLSearchParams(search).get("server")?.trim() ?? "";
}

function buildActivityUrl(query: string, server: string): string {
  const params = new URLSearchParams();
  const trimmedQ = query.trim();
  const trimmedSrv = server.trim();
  if (trimmedQ) params.set("q", trimmedQ);
  if (trimmedSrv) params.set("server", trimmedSrv);
  const qs = params.toString();
  return qs ? `/activity?${qs}` : "/activity";
}

function parseSearchQuery(raw: string): ParsedSearchTerm[] {
  const terms: ParsedSearchTerm[] = [];
  const tokenRe = /(?:([a-zA-Z]+):)?(?:"([^"]*)"|'([^']*)'|(\S+))/g;
  let match: RegExpExecArray | null = tokenRe.exec(raw);
  while (match !== null) {
    const rawField = match[1]?.toLowerCase() ?? null;
    const rawValue = (match[2] ?? match[3] ?? match[4] ?? "").trim().toLowerCase();
    if (rawValue) {
      if (rawField && KNOWN_FILTER_FIELDS.has(rawField)) {
        terms.push({ field: rawField, value: rawValue });
      } else if (rawField) {
        terms.push({ field: null, value: `${rawField}:${rawValue}` });
      } else {
        terms.push({ field: null, value: rawValue });
      }
    }
    match = tokenRe.exec(raw);
  }
  return terms;
}

function matchesSearchTerm(entry: AuditEntry, term: ParsedSearchTerm): boolean {
  const q = term.value;
  const fullTool = `${entry.server}.${entry.tool}`.toLowerCase();
  const deviceName = (entry.deviceName ?? "").toLowerCase();
  const deviceId = entry.deviceId.toLowerCase();
  const agentName = (entry.agentName ?? "").toLowerCase();
  const agentId = (entry.agentId ?? "").toLowerCase();
  const location = (entry.location ?? "").toLowerCase();
  const kind = (entry.sessionKind ?? "").toLowerCase();
  const statusText = entry.isError ? "error failed err" : "ok success succeeded";

  switch (term.field) {
    case "device":
      return deviceName.includes(q) || deviceId.includes(q);
    case "server":
      return entry.server.toLowerCase().includes(q);
    case "tool":
      return entry.tool.toLowerCase().includes(q) || fullTool.includes(q);
    case "agent":
      return agentName.includes(q) || agentId.includes(q);
    case "location":
      return location.includes(q);
    case "kind":
      return kind.includes(q);
    case "status":
      if (q === "ok" || q === "success" || q === "succeeded") return !entry.isError;
      if (q === "err" || q === "error" || q === "fail" || q === "failed") return entry.isError;
      return statusText.includes(q);
    default:
      return (
        fullTool.includes(q) ||
        deviceName.includes(q) ||
        deviceId.includes(q) ||
        agentName.includes(q) ||
        agentId.includes(q) ||
        location.includes(q) ||
        kind.includes(q) ||
        entry.id.toLowerCase().includes(q) ||
        (entry.errorSummary ?? "").toLowerCase().includes(q) ||
        statusText.includes(q)
      );
  }
}

function matchesAllSearchTerms(
  entry: AuditEntry,
  terms: readonly ParsedSearchTerm[],
): boolean {
  for (const term of terms) {
    if (!matchesSearchTerm(entry, term)) return false;
  }
  return true;
}

function sessionKindLabel(kind: SessionKind | undefined): {
  label: string;
  icon: typeof LaptopIcon;
} | null {
  if (!kind) return null;
  if (kind === "web") return { label: "Web", icon: GlobeIcon };
  if (kind === "oauth") return { label: "OAuth", icon: ShieldCheckIcon };
  if (kind === "agent") return { label: "Agent", icon: BotIcon };
  return { label: "CLI", icon: LaptopIcon };
}

function ActivityDesktopTable({
  calls,
  onNavigate,
}: {
  readonly calls: readonly AuditEntry[];
  readonly onNavigate: (to: string, opts?: { replace?: boolean }) => void;
}) {
  return (
    <div className="list-surface activity-table-wrap">
      <table className="activity-table">
        <thead>
          <tr>
            <th scope="col" className="activity-col-status">Status</th>
            <th scope="col" className="activity-col-tool">Tool</th>
            <th scope="col" className="activity-col-server">Server</th>
            <th scope="col" className="activity-col-device">Device</th>
            <th scope="col" className="activity-col-source">Source</th>
            <th scope="col" className="activity-col-location">Location</th>
            <th scope="col" className="activity-col-num">Duration</th>
            <th scope="col" className="activity-col-time">Time</th>
          </tr>
        </thead>
        <tbody>
          {calls.map((entry) => {
            const detailHref = `/activity/${encodeURIComponent(entry.id)}`;
            const kind = sessionKindLabel(entry.sessionKind);
            const KindIcon = kind?.icon;
            const deviceLabel = formatAuditDeviceLabel(entry.deviceName);
            const sourceLabel = entry.agentName ?? entry.agentId ?? kind?.label ?? "—";
            return (
              <tr
                key={entry.id}
                className="activity-tr"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
                    return;
                  }
                  onNavigate(detailHref);
                }}
              >
                <td className="activity-col-status">
                  <span
                    className={`activity-status-pill ${entry.isError ? "activity-status-err" : "activity-status-ok"}`}
                    title={entry.isError ? "Failed" : "Succeeded"}
                  >
                    <span
                      className={`audit-dot ${entry.isError ? "audit-dot-err" : "audit-dot-ok"}`}
                      aria-hidden="true"
                    />
                    <span>{entry.isError ? "ERR" : "OK"}</span>
                  </span>
                </td>
                <td className="activity-col-tool">
                  <a
                    href={detailHref}
                    className="activity-cell-link mono"
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
                        return;
                      }
                      e.preventDefault();
                      e.stopPropagation();
                      onNavigate(detailHref);
                    }}
                  >
                    {entry.tool}
                  </a>
                </td>
                <td className="activity-col-server">
                  <span className="audit-chip audit-chip-server mono">{entry.server}</span>
                </td>
                <td className="activity-col-device" title={deviceLabel}>
                  <span className="activity-cell-ellipsis">{deviceLabel}</span>
                </td>
                <td className="activity-col-source" title={sourceLabel}>
                  {entry.agentName || entry.agentId ? (
                    <span className="audit-chip audit-chip-agent">
                      <BotIcon size={11} aria-hidden="true" />
                      <span>{entry.agentName ?? entry.agentId}</span>
                    </span>
                  ) : kind && KindIcon ? (
                    <span className={`kind-badge kind-${entry.sessionKind} audit-kind-chip`}>
                      <KindIcon size={11} aria-hidden="true" />
                      <span>{kind.label}</span>
                    </span>
                  ) : (
                    <span className="activity-cell-muted">—</span>
                  )}
                </td>
                <td className="activity-col-location" title={entry.location ?? undefined}>
                  {entry.location ? (
                    <span className="activity-cell-ellipsis">{entry.location}</span>
                  ) : (
                    <span className="activity-cell-muted">—</span>
                  )}
                </td>
                <td className="activity-col-num mono">{entry.durationMs}ms</td>
                <td className="activity-col-time">
                  <time
                    dateTime={entry.at}
                    title={formatExactTimestamp(entry.at)}
                    className="audit-rel-time"
                  >
                    {formatRelativeTime(entry.at)}
                  </time>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function ActivityPage({ search, onNavigate }: ActivityPageProps) {
  const [calls, setCalls] = useState<readonly AuditEntry[]>(() => activitySwrCache.get() ?? []);
  const [loading, setLoading] = useState(() => activitySwrCache.get() === undefined);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState<string>(() => readInitialQuery(search));
  const [serverFilter, setServerFilter] = useState<string>(() => readInitialServer(search));
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const nextQ = readInitialQuery(search);
    const nextSrv = readInitialServer(search);
    setQuery((prev) => (prev === nextQ ? prev : nextQ));
    setServerFilter((prev) => (prev === nextSrv ? prev : nextSrv));
  }, [search]);

  const updateFilters = useCallback(
    (nextQuery: string, nextServer: string) => {
      setQuery(nextQuery);
      setServerFilter(nextServer);
      const target = buildActivityUrl(nextQuery, nextServer);
      if (`${window.location.pathname}${window.location.search}` !== target) {
        onNavigate(target, { replace: true });
      }
    },
    [onNavigate],
  );

  const loadCalls = useCallback(async () => {
    if (activitySwrCache.get() === undefined) {
      setLoading(true);
    }
    setError(null);
    try {
      const res = await apiRequest<AuditResponse>("GET", "/api/audit?limit=150");
      activitySwrCache.set(res.calls);
      setCalls(res.calls);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load activity");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCalls();
  }, [loadCalls]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      inputRef.current?.focus();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const serverOptions = useMemo(() => {
    const names = new Set<string>();
    for (const c of calls) names.add(c.server);
    if (serverFilter) names.add(serverFilter);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [calls, serverFilter]);

  const parsedTerms = useMemo(() => parseSearchQuery(query), [query]);

  const filteredCalls = useMemo(() => {
    return calls.filter((entry) => {
      if (serverFilter && entry.server !== serverFilter) return false;
      if (parsedTerms.length === 0) return true;
      return matchesAllSearchTerms(entry, parsedTerms);
    });
  }, [calls, serverFilter, parsedTerms]);

  const hasActiveFilter = query.trim().length > 0 || serverFilter.length > 0;

  return (
    <section className="page-container activity-page" aria-label="Activity">
      <div className="page-head">
        <h1 className="page-title">Activity</h1>
      </div>

      <div className="activity-toolbar">
        <div className="activity-search-wrap">
          <SearchIcon size={15} aria-hidden="true" className="activity-search-icon" />
          <input
            ref={inputRef}
            type="search"
            className="activity-search-input"
            value={query}
            onChange={(e) => updateFilters(e.target.value, serverFilter)}
            placeholder="Search…"
            aria-label="Filter activity"
            autoComplete="off"
            spellCheck={false}
          />
          {query ? (
            <button
              type="button"
              className="activity-search-clear"
              onClick={() => {
                updateFilters("", serverFilter);
                inputRef.current?.focus();
              }}
              aria-label="Clear search"
            >
              <XIcon size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <div className="activity-toolbar-controls">
          <select
            className="activity-server-select"
            aria-label="Filter by server"
            value={serverFilter}
            onChange={(e) => updateFilters(query, e.target.value)}
          >
            <option value="">All servers</option>
            {serverOptions.map((srv) => (
              <option key={srv} value={srv}>
                {srv}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="btn-secondary activity-refresh-btn"
            disabled={loading}
            onClick={() => void loadCalls()}
          >
            <RefreshCwIcon size={13} aria-hidden="true" className={loading ? "spin" : undefined} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {error ? (
        <div className="alert-banner alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {loading && calls.length === 0 ? (
        <div className="list-surface" aria-busy="true">
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="list-row skeleton-row" />
          ))}
        </div>
      ) : filteredCalls.length === 0 ? (
        <div className="empty-state">
          <h2 className="empty-title">
            {calls.length === 0 ? "No activity yet" : "No matching activity"}
          </h2>
          {hasActiveFilter ? (
            <div style={{ marginTop: 12 }}>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => updateFilters("", "")}
              >
                Clear filter
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <>
          <ActivityDesktopTable calls={filteredCalls} onNavigate={onNavigate} />

          <div className="list-surface activity-list activity-mobile-list">
            {filteredCalls.map((entry) => {
              const detailHref = `/activity/${encodeURIComponent(entry.id)}`;
              const kind = sessionKindLabel(entry.sessionKind);
              const KindIcon = kind?.icon;
              const deviceLabel = formatAuditDeviceLabel(entry.deviceName);
              return (
                <a
                  key={entry.id}
                  href={detailHref}
                  className="audit-row audit-row-link"
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    e.preventDefault();
                    onNavigate(detailHref);
                  }}
                >
                  <div className="audit-row-top">
                    <div className="audit-row-title-wrap">
                      <span
                        className={`audit-dot ${entry.isError ? "audit-dot-err" : "audit-dot-ok"}`}
                        title={entry.isError ? "Failed" : "Succeeded"}
                        aria-label={entry.isError ? "Failed" : "Succeeded"}
                      />
                      <span className="audit-tool mono">
                        {entry.server}.{entry.tool}
                      </span>
                    </div>
                    <div className="audit-row-timing">
                      <span className="mono">{entry.durationMs}ms</span>
                      <time
                        dateTime={entry.at}
                        title={formatExactTimestamp(entry.at)}
                        className="audit-rel-time"
                      >
                        {formatRelativeTime(entry.at)}
                      </time>
                      <ChevronRightIcon size={14} aria-hidden="true" className="audit-chevron" />
                    </div>
                  </div>

                  <div className="audit-row-chips">
                    <span className="audit-chip audit-chip-server mono">
                      <ServerIcon size={11} aria-hidden="true" />
                      <span>{entry.server}</span>
                    </span>
                    <span className="audit-chip audit-chip-device" title={deviceLabel}>
                      <LaptopIcon size={11} aria-hidden="true" />
                      <span>{deviceLabel}</span>
                    </span>
                    {entry.agentName || entry.agentId ? (
                      <span className="audit-chip audit-chip-agent">
                        <BotIcon size={11} aria-hidden="true" />
                        <span>{entry.agentName ?? entry.agentId}</span>
                      </span>
                    ) : null}
                    {kind && KindIcon ? (
                      <span className={`kind-badge kind-${entry.sessionKind} audit-kind-chip`}>
                        <KindIcon size={11} aria-hidden="true" />
                        <span>{kind.label}</span>
                      </span>
                    ) : null}
                    {entry.isError ? (
                      <span className="audit-chip audit-chip-err">Failed</span>
                    ) : null}
                  </div>
                </a>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
