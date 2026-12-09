import {
  AlertCircleIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  BotIcon,
  CheckCircle2Icon,
  CheckIcon,
  CopyIcon,
  GlobeIcon,
  LaptopIcon,
  LockIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  ApiError,
  apiRequest,
  formatExactTimestamp,
  formatRelativeTime,
  summarizeUserAgent,
  type AuditDetailResponse,
  type AuditEntry,
  type SessionKind,
} from "../api";

interface ActivityDetailPageProps {
  readonly activityId: string;
  readonly onNavigate: (to: string) => void;
  readonly onNotify: (msg: string) => void;
}

function sessionKindMeta(kind: SessionKind | undefined): {
  label: string;
  icon: typeof LaptopIcon;
} | null {
  if (!kind) return null;
  if (kind === "web") return { label: "Web", icon: GlobeIcon };
  if (kind === "oauth") return { label: "OAuth", icon: ShieldCheckIcon };
  if (kind === "agent") return { label: "Agent", icon: BotIcon };
  return { label: "CLI", icon: LaptopIcon };
}

function isPlainLeftClick(e: React.MouseEvent): boolean {
  return !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0;
}

function quoteFilterValue(raw: string): string {
  return /\s/.test(raw) ? `"${raw.replace(/"/g, "")}"` : raw;
}

export function ActivityDetailPage({
  activityId,
  onNavigate,
  onNotify,
}: ActivityDetailPageProps) {
  const [entry, setEntry] = useState<AuditEntry | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState(false);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setError(null);
    setNotFound(false);
    try {
      const res = await apiRequest<AuditDetailResponse>(
        "GET",
        `/api/audit/${encodeURIComponent(activityId)}`,
      );
      setEntry(res.call);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setNotFound(true);
        setEntry(null);
      } else {
        setError(err instanceof Error ? err.message : "Failed to load activity details");
      }
    } finally {
      setLoading(false);
    }
  }, [activityId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  async function handleCopyId() {
    if (!entry) return;
    try {
      await navigator.clipboard.writeText(entry.id);
      setCopiedId(true);
      onNotify("Copied activity ID");
      window.setTimeout(() => setCopiedId(false), 1800);
    } catch {
      onNotify("Could not copy to clipboard");
    }
  }

  function handleNavClick(e: React.MouseEvent, to: string) {
    if (!isPlainLeftClick(e)) return;
    e.preventDefault();
    onNavigate(to);
  }

  const kindMeta = sessionKindMeta(entry?.sessionKind);
  const KindIcon = kindMeta?.icon;
  const deviceFilterQuery = entry
    ? `device:${quoteFilterValue(entry.deviceName ?? entry.deviceId)}`
    : "";
  const deviceFilterHref = `/activity?q=${encodeURIComponent(deviceFilterQuery)}`;
  const agentHref = entry?.agentId ? `/agents/${encodeURIComponent(entry.agentId)}` : "/agents";
  const uaSummary = summarizeUserAgent(entry?.userAgent);

  return (
    <section className="page-container activity-detail-page" aria-label="Activity detail">
      <div className="activity-detail-nav">
        <a
          href="/activity"
          className="activity-back-link"
          onClick={(e) => handleNavClick(e, "/activity")}
        >
          <ArrowLeftIcon size={15} aria-hidden="true" />
          <span>Back to Activity</span>
        </a>
      </div>

      {loading ? (
        <div className="settings-card" aria-busy="true">
          <div className="list-row skeleton-row" />
          <div className="list-row skeleton-row" />
          <div className="list-row skeleton-row" />
        </div>
      ) : notFound ? (
        <div className="empty-state">
          <h1 className="empty-title">Activity record not found</h1>
          <p className="muted-sm">
            No call log entry matched <code className="mono">{activityId}</code>. Activity records
            are retained for 30 days.
          </p>
          <div style={{ marginTop: 14 }}>
            <a
              href="/activity"
              className="btn-secondary"
              onClick={(e) => handleNavClick(e, "/activity")}
            >
              Return to Activity
            </a>
          </div>
        </div>
      ) : error ? (
        <div className="alert-banner alert-error" role="alert">
          {error}
        </div>
      ) : entry ? (
        <>
          <header className="activity-detail-header">
            <div className="activity-detail-title-row">
              <span
                className={`status-pill ${entry.isError ? "status-err" : "status-ok"} activity-status-badge`}
              >
                {entry.isError ? (
                  <AlertCircleIcon size={13} aria-hidden="true" />
                ) : (
                  <CheckCircle2Icon size={13} aria-hidden="true" />
                )}
                <span>{entry.isError ? "Failed" : "Succeeded"}</span>
              </span>
              <span className="activity-detail-duration mono">{entry.durationMs} ms</span>
            </div>

            <h1 className="activity-detail-heading mono">
              {entry.server}.{entry.tool}
            </h1>

            <p className="activity-detail-time">
              <span>{formatRelativeTime(entry.at)}</span>
              <span aria-hidden="true">·</span>
              <time dateTime={entry.at}>{formatExactTimestamp(entry.at)}</time>
            </p>
          </header>

          {entry.isError ? (
            <div className="alert-banner alert-error activity-detail-error-card" role="status">
              <div className="activity-detail-error-label">Error summary (redacted)</div>
              <div className="activity-detail-error-msg">
                {entry.errorSummary ?? "Tool call returned an error."}
              </div>
            </div>
          ) : null}

          <div className="settings-card">
            <div className="settings-card-head">
              <h2 className="settings-card-title">Call metadata</h2>
            </div>

            <dl className="activity-meta-list">
              <div className="activity-meta-row">
                <dt className="activity-meta-label">Activity ID</dt>
                <dd className="activity-meta-value activity-id-value">
                  <code className="mono activity-code-break">{entry.id}</code>
                  <button
                    type="button"
                    className="btn-ghost-sm activity-copy-btn"
                    onClick={() => void handleCopyId()}
                    aria-label="Copy activity ID"
                  >
                    {copiedId ? (
                      <>
                        <CheckIcon size={13} aria-hidden="true" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <CopyIcon size={13} aria-hidden="true" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </dd>
              </div>

              <div className="activity-meta-row">
                <dt className="activity-meta-label">Server</dt>
                <dd className="activity-meta-value">
                  <a
                    href="/mcp_servers"
                    className="activity-inline-link mono"
                    onClick={(e) => handleNavClick(e, "/mcp_servers")}
                  >
                    <span>{entry.server}</span>
                    <ArrowUpRightIcon size={13} aria-hidden="true" />
                  </a>
                </dd>
              </div>

              <div className="activity-meta-row">
                <dt className="activity-meta-label">Tool</dt>
                <dd className="activity-meta-value">
                  <code className="mono activity-code-break">{entry.tool}</code>
                </dd>
              </div>

              <div className="activity-meta-row">
                <dt className="activity-meta-label">Machine / Device</dt>
                <dd className="activity-meta-value activity-device-value">
                  <div className="activity-device-lines">
                    {entry.deviceName ? (
                      <span className="activity-device-primary">{entry.deviceName}</span>
                    ) : null}
                    <code className="mono activity-device-id">{entry.deviceId}</code>
                  </div>
                  <a
                    href={deviceFilterHref}
                    className="activity-inline-link"
                    onClick={(e) => handleNavClick(e, deviceFilterHref)}
                  >
                    <span>Filter activity</span>
                    <ArrowUpRightIcon size={13} aria-hidden="true" />
                  </a>
                </dd>
              </div>

              {entry.agentName || entry.agentId ? (
                <div className="activity-meta-row">
                  <dt className="activity-meta-label">Agent</dt>
                  <dd className="activity-meta-value">
                    <a
                      href={agentHref}
                      className="activity-inline-link"
                      onClick={(e) => handleNavClick(e, agentHref)}
                    >
                      <BotIcon size={14} aria-hidden="true" />
                      <span>{entry.agentName ?? entry.agentId}</span>
                      <ArrowUpRightIcon size={13} aria-hidden="true" />
                    </a>
                  </dd>
                </div>
              ) : null}

              <div className="activity-meta-row">
                <dt className="activity-meta-label">Session type</dt>
                <dd className="activity-meta-value">
                  {kindMeta && KindIcon ? (
                    <span className={`kind-badge kind-${entry.sessionKind}`}>
                      <KindIcon size={12} aria-hidden="true" style={{ marginRight: 4 }} />
                      {kindMeta.label}
                    </span>
                  ) : (
                    <span className="muted-sm">Unknown</span>
                  )}
                </dd>
              </div>

              <div className="activity-meta-row">
                <dt className="activity-meta-label">Location &amp; IP</dt>
                <dd className="activity-meta-value activity-location-value">
                  {entry.location ? <span>{entry.location}</span> : null}
                  {entry.ip ? <code className="mono">{entry.ip}</code> : null}
                  {!entry.location && !entry.ip ? <span className="muted-sm">—</span> : null}
                </dd>
              </div>

              <div className="activity-meta-row">
                <dt className="activity-meta-label">Client / User-Agent</dt>
                <dd className="activity-meta-value">
                  {uaSummary ? (
                    <span title={entry.userAgent}>{uaSummary}</span>
                  ) : entry.userAgent ? (
                    <span className="activity-code-break">{entry.userAgent}</span>
                  ) : (
                    <span className="muted-sm">—</span>
                  )}
                </dd>
              </div>

              <div className="activity-meta-row">
                <dt className="activity-meta-label">Recorded at</dt>
                <dd className="activity-meta-value activity-timestamp-value">
                  <span>{formatExactTimestamp(entry.at)}</span>
                  <code className="mono activity-iso">{entry.at}</code>
                </dd>
              </div>
            </dl>
          </div>

          <p className="activity-privacy-note">
            <LockIcon size={13} aria-hidden="true" />
            <span>
              Metadata only — mcpfs never stores tool arguments, outputs, payloads, or secrets.
            </span>
          </p>
        </>
      ) : null}
    </section>
  );
}
