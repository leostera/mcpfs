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
  formatExactTimestamp,
  formatRelativeTime,
  type AuditEntry,
  type AuditResponse,
  type SessionKind,
} from "../api";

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
  const legacyParts: string[] = [];
  const legacyDevice = params.get("device")?.trim();
  const legacyServer = params.get("server")?.trim();
  if (legacyDevice) legacyParts.push(`device:${legacyDevice}`);
  if (legacyServer) legacyParts.push(`server:${legacyServer}`);
  return legacyParts.join(" ");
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

function shortDeviceId(deviceId: string): string {
  return deviceId.length > 14 ? `${deviceId.slice(0, 12)}…` : deviceId;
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

export function ActivityPage({ search, onNavigate }: ActivityPageProps) {
  const [calls, setCalls] = useState<readonly AuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState<string>(() => readInitialQuery(search));
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const next = readInitialQuery(search);
    setQuery((prev) => (prev === next ? prev : next));
  }, [search]);

  const updateQuery = useCallback(
    (next: string) => {
      setQuery(next);
      const trimmed = next.trim();
      const target = trimmed ? `/activity?q=${encodeURIComponent(trimmed)}` : "/activity";
      if (`${window.location.pathname}${window.location.search}` !== target) {
        onNavigate(target, { replace: true });
      }
    },
    [onNavigate],
  );

  const loadCalls = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<AuditResponse>("GET", "/api/audit?limit=150");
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

  const parsedTerms = useMemo(() => parseSearchQuery(query), [query]);

  const filteredCalls = useMemo(() => {
    if (parsedTerms.length === 0) return calls;
    return calls.filter((entry) => matchesAllSearchTerms(entry, parsedTerms));
  }, [calls, parsedTerms]);

  const hasErrorFilter = useMemo(
    () => parsedTerms.some((t) => t.field === "status" && (t.value === "error" || t.value === "failed")),
    [parsedTerms],
  );

  function toggleErrorsFilter() {
    if (hasErrorFilter) {
      const next = query.replace(/\bstatus:(?:error|failed|err)\b/gi, "").replace(/\s+/g, " ").trim();
      updateQuery(next);
    } else {
      const next = query.trim() ? `${query.trim()} status:error` : "status:error";
      updateQuery(next);
    }
  }

  return (
    <section className="page-container" aria-label="Activity">
      <div className="page-head">
        <div>
          <h1 className="page-title">Activity</h1>
          <p className="page-sub">
            Recent tool calls across your MCP servers. Metadata only — arguments and outputs are
            never stored.
          </p>
        </div>
        <button
          type="button"
          className="btn-secondary"
          disabled={loading}
          onClick={() => void loadCalls()}
        >
          <RefreshCwIcon size={13} aria-hidden="true" className={loading ? "spin" : undefined} />
          <span>Refresh</span>
        </button>
      </div>

      <div className="activity-toolbar">
        <div className="activity-search-wrap">
          <SearchIcon size={15} aria-hidden="true" className="activity-search-icon" />
          <input
            ref={inputRef}
            type="search"
            className="activity-search-input"
            value={query}
            onChange={(e) => updateQuery(e.target.value)}
            placeholder="Search tool, device, server, agent, or status:error…"
            aria-label="Filter activity"
            autoComplete="off"
            spellCheck={false}
          />
          {query ? (
            <button
              type="button"
              className="activity-search-clear"
              onClick={() => {
                updateQuery("");
                inputRef.current?.focus();
              }}
              aria-label="Clear search"
            >
              <XIcon size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <div className="activity-quick-filters">
          <button
            type="button"
            className={`activity-filter-pill ${hasErrorFilter ? "active" : ""}`}
            aria-pressed={hasErrorFilter}
            onClick={toggleErrorsFilter}
          >
            Errors only
          </button>
          {query.trim() ? (
            <span className="activity-count-badge">
              {filteredCalls.length} of {calls.length}
            </span>
          ) : null}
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
            {calls.length === 0 ? "No tool calls recorded yet" : "No matching activity"}
          </h2>
          <p className="muted-sm">
            {calls.length === 0
              ? "Calls made through mcpfs CLI, agents, or OAuth clients will appear here."
              : "Try clearing or broadening your search filter (e.g. device:, server:, tool:, agent:, status:)."}
          </p>
          {query.trim() ? (
            <div style={{ marginTop: 12 }}>
              <button type="button" className="btn-secondary" onClick={() => updateQuery("")}>
                Clear filter
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="list-surface activity-list">
          {filteredCalls.map((entry) => {
            const detailHref = `/activity/${encodeURIComponent(entry.id)}`;
            const kind = sessionKindLabel(entry.sessionKind);
            const KindIcon = kind?.icon;
            const deviceLabel = entry.deviceName ?? shortDeviceId(entry.deviceId);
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
                  <span className="audit-chip audit-chip-device" title={entry.deviceId}>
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
      )}
    </section>
  );
}
