import { RefreshCwIcon, SearchIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { apiRequest, formatRelativeTime, type AuditEntry, type AuditResponse } from "../api";

interface ActivityPageProps {
  readonly search: string;
  readonly onNavigate: (to: string, options?: { replace?: boolean }) => void;
}

function readInitialQuery(search: string): string {
  const params = new URLSearchParams(search);
  const direct = params.get("q") ?? params.get("search");
  if (direct && direct.trim()) return direct.trim();
  const device = params.get("device")?.trim();
  if (device) return `device:${device}`;
  const server = params.get("server")?.trim();
  if (server) return `server:${server}`;
  return "";
}

function matchesActivityQuery(entry: AuditEntry, rawQuery: string): boolean {
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  for (const token of tokens) {
    if (token.startsWith("device:")) {
      const val = token.slice("device:".length);
      if (val && !entry.deviceId.toLowerCase().includes(val)) return false;
      continue;
    }
    if (token.startsWith("server:")) {
      const val = token.slice("server:".length);
      if (val && !entry.server.toLowerCase().includes(val)) return false;
      continue;
    }
    if (token.startsWith("tool:")) {
      const val = token.slice("tool:".length);
      if (val && !entry.tool.toLowerCase().includes(val)) return false;
      continue;
    }
    if (token.startsWith("status:")) {
      const val = token.slice("status:".length);
      if (val === "error" || val === "failed") {
        if (!entry.isError) return false;
      } else if (val === "ok" || val === "success") {
        if (entry.isError) return false;
      }
      continue;
    }
    const haystack = `${entry.server} ${entry.tool} ${entry.deviceId}`.toLowerCase();
    if (!haystack.includes(token)) return false;
  }
  return true;
}

export function ActivityPage({ search, onNavigate }: ActivityPageProps) {
  const [calls, setCalls] = useState<readonly AuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [serverFilter, setServerFilter] = useState<string>("all");
  const [query, setQuery] = useState<string>(() => readInitialQuery(search));

  useEffect(() => {
    setQuery(readInitialQuery(search));
  }, [search]);

  const updateQuery = useCallback(
    (next: string) => {
      setQuery(next);
      const trimmed = next.trim();
      onNavigate(trimmed ? `/activity?q=${encodeURIComponent(trimmed)}` : "/activity", {
        replace: true,
      });
    },
    [onNavigate],
  );

  const loadAudit = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<AuditResponse>("GET", "/api/audit?limit=100");
      setCalls(res.calls);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load activity");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  const servers = useMemo(() => {
    const names = new Set<string>();
    for (const c of calls) names.add(c.server);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [calls]);

  const visible = useMemo(
    () =>
      calls.filter(
        (c) =>
          (serverFilter === "all" || c.server === serverFilter) && matchesActivityQuery(c, query),
      ),
    [calls, serverFilter, query],
  );

  return (
    <section className="page-container" aria-label="Activity">
      <div className="page-head">
        <div>
          <h1 className="page-title">Activity</h1>
          <p className="page-sub">
            Metadata-only tool call log. Request arguments and tool outputs are never persisted.
          </p>
        </div>
        <div className="page-head-actions">
          {servers.length > 1 ? (
            <select
              className="filter-select"
              aria-label="Filter by server"
              value={serverFilter}
              onChange={(e) => setServerFilter(e.target.value)}
            >
              <option value="all">All servers</option>
              {servers.map((srv) => (
                <option key={srv} value={srv}>
                  {srv}
                </option>
              ))}
            </select>
          ) : null}
          <button
            type="button"
            className="btn-secondary"
            disabled={loading}
            onClick={() => void loadAudit()}
          >
            <RefreshCwIcon size={13} aria-hidden="true" className={loading ? "spin" : undefined} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      <div className="search-wrap" style={{ marginBottom: "14px", maxWidth: "460px" }}>
        <SearchIcon size={14} className="search-icon" aria-hidden="true" />
        <input
          type="search"
          className="search-input"
          placeholder="Filter by device:…, server:…, tool:…, or status:error"
          aria-label="Filter activity"
          value={query}
          onChange={(e) => updateQuery(e.target.value)}
        />
        {query ? (
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Clear activity filter"
            style={{ position: "absolute", right: "4px", top: "50%", transform: "translateY(-50%)" }}
            onClick={() => updateQuery("")}
          >
            <XIcon size={12} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {error ? (
        <div className="alert-banner alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {loading && calls.length === 0 ? (
        <div className="list-surface" aria-busy="true">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="list-row skeleton-row" />
          ))}
        </div>
      ) : visible.length === 0 ? (
        <div className="empty-state">
          <h2 className="empty-title">
            {query || serverFilter !== "all"
              ? "No matching tool calls"
              : "No tool calls recorded yet"}
          </h2>
          <p className="muted-sm">
            {query || serverFilter !== "all"
              ? "Try clearing your filter or selecting a different device."
              : "When an agent calls a connected MCP server, its server, tool, duration, and status will show here."}
          </p>
        </div>
      ) : (
        <div className="list-surface">
          {visible.map((entry) => (
            <div key={entry.id} className="audit-row">
              <span
                className={`audit-dot ${entry.isError ? "audit-dot-err" : "audit-dot-ok"}`}
                aria-label={entry.isError ? "Failed" : "Succeeded"}
              />
              <div className="audit-primary">
                <code className="mono audit-tool">{entry.tool}</code>
                <span className="audit-server mono">{entry.server}</span>
              </div>
              <div className="audit-meta">
                <button
                  type="button"
                  className="btn btn-sm mono audit-device"
                  title={`Filter by device ${entry.deviceId}`}
                  onClick={() => updateQuery(`device:${entry.deviceId}`)}
                >
                  {entry.deviceId.slice(0, 12)}
                </button>
                <span className="audit-duration">{entry.durationMs}ms</span>
                <span className="audit-time" title={entry.at}>
                  {formatRelativeTime(entry.at)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
