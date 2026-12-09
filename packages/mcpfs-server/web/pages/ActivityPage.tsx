import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { apiRequest, formatRelativeTime, type AuditEntry, type AuditResponse } from "../api";

export function ActivityPage() {
  const [calls, setCalls] = useState<readonly AuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [serverFilter, setServerFilter] = useState<string>("all");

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
    () => (serverFilter === "all" ? calls : calls.filter((c) => c.server === serverFilter)),
    [calls, serverFilter],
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
          <h2 className="empty-title">No tool calls recorded yet</h2>
          <p className="muted-sm">
            When an agent calls a connected MCP server, its server, tool, duration, and status will
            show here.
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
                <span className="mono audit-device" title={entry.deviceId}>
                  {entry.deviceId.slice(0, 12)}
                </span>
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
