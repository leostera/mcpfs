import {
  ActivityIcon,
  BotIcon,
  GlobeIcon,
  LaptopIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  ApiError,
  apiRequest,
  formatRelativeTime,
  summarizeUserAgent,
  type SessionInfo,
  type SessionKind,
  type SessionsResponse,
} from "../api";
import { devicesSwrCache } from "../cache-slots";

interface DevicesPageProps {
  readonly onSignedOut: () => void;
  readonly onNotify: (msg: string) => void;
  readonly onNavigate: (to: string) => void;
}

function removeSessionById(
  list: readonly SessionInfo[],
  deviceId: string,
): readonly SessionInfo[] {
  return list.filter((s) => s.deviceId !== deviceId);
}

function kindMeta(kind: SessionKind): { label: string; icon: typeof LaptopIcon } {
  if (kind === "web") return { label: "Web", icon: GlobeIcon };
  if (kind === "oauth") return { label: "OAuth", icon: ShieldCheckIcon };
  if (kind === "agent") return { label: "Agent", icon: BotIcon };
  return { label: "CLI", icon: LaptopIcon };
}

export function DevicesPage({ onSignedOut, onNotify, onNavigate }: DevicesPageProps) {
  const [sessions, setSessions] = useState<readonly SessionInfo[]>(
    () => devicesSwrCache.get() ?? [],
  );
  const [loading, setLoading] = useState(() => devicesSwrCache.get() === undefined);
  const [error, setError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmCurrentId, setConfirmCurrentId] = useState<string | null>(null);

  const loadSessions = useCallback(async () => {
    if (devicesSwrCache.get() === undefined) {
      setLoading(true);
    }
    setError(null);
    try {
      const res = await apiRequest<SessionsResponse>("GET", "/api/sessions");
      devicesSwrCache.set(res.sessions);
      setSessions(res.sessions);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load devices");
    } finally {
      setLoading(false);
    }
  }, [onSignedOut]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  async function handleRevoke(session: SessionInfo) {
    if (session.isCurrent && confirmCurrentId !== session.deviceId) {
      setConfirmCurrentId(session.deviceId);
      return;
    }
    setRevokingId(session.deviceId);
    setError(null);
    try {
      await apiRequest("DELETE", `/api/sessions/${encodeURIComponent(session.deviceId)}`);
      if (session.isCurrent) {
        onSignedOut();
        return;
      }
      setSessions((prev) => {
        const next = removeSessionById(prev, session.deviceId);
        devicesSwrCache.set(next);
        return next;
      });
      onNotify(`Revoked ${session.deviceName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to revoke session");
    } finally {
      setRevokingId(null);
      setConfirmCurrentId(null);
    }
  }

  return (
    <section className="page-container" aria-label="Devices">
      <div className="page-head">
        <h1 className="page-title">Devices</h1>
        <button
          type="button"
          className="btn-secondary"
          disabled={loading}
          onClick={() => void loadSessions()}
        >
          <RefreshCwIcon size={13} aria-hidden="true" className={loading ? "spin" : undefined} />
          <span>Refresh</span>
        </button>
      </div>

      {error ? (
        <div className="alert-banner alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {loading && sessions.length === 0 ? (
        <div className="list-surface" aria-busy="true">
          {Array.from({ length: 3 }, (_, i) => (
            <div key={i} className="list-row skeleton-row" />
          ))}
        </div>
      ) : sessions.length === 0 ? (
        <div className="empty-state">
          <h2 className="empty-title">No devices</h2>
        </div>
      ) : (
        <div className="list-surface">
          {sessions.map((session) => {
            const meta = kindMeta(session.kind);
            const Icon = meta.icon;
            const uaSummary = summarizeUserAgent(session.userAgent);
            const isConfirming = confirmCurrentId === session.deviceId;
            return (
              <div key={session.deviceId} className="device-row">
                <div className="device-main">
                  <div className="device-title-row">
                    <span className="device-icon" aria-hidden="true">
                      <Icon size={15} />
                    </span>
                    <a
                      href={`/activity?q=${encodeURIComponent(`device:${session.deviceId}`)}`}
                      className="device-name"
                      style={{ textDecoration: "none", color: "inherit" }}
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
                          return;
                        }
                        e.preventDefault();
                        onNavigate(`/activity?q=${encodeURIComponent(`device:${session.deviceId}`)}`);
                      }}
                    >
                      {session.deviceName}
                    </a>
                    <span className={`kind-badge kind-${session.kind}`}>{meta.label}</span>
                    {session.isCurrent ? (
                      <span className="status-pill status-ok">This session</span>
                    ) : null}
                  </div>

                  <div className="device-meta">
                    {session.location ? <span>{session.location}</span> : null}
                    {session.ip ? <span className="mono">{session.ip}</span> : null}
                    {uaSummary ? <span title={session.userAgent}>{uaSummary}</span> : null}
                    <span title={session.lastSeenAt ?? session.createdAt}>
                      Active {formatRelativeTime(session.lastSeenAt ?? session.createdAt)}
                    </span>
                    <span title={session.createdAt}>
                      Signed in {formatRelativeTime(session.createdAt)}
                    </span>
                  </div>

                  {session.allowedServers && session.allowedServers.length > 0 ? (
                    <div className="scope-pills">
                      <span className="scope-label">Scoped to:</span>
                      {session.allowedServers.map((srv) => (
                        <code key={srv} className="mono scope-pill">
                          {srv}
                        </code>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="device-actions" style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <a
                    href={`/activity?q=${encodeURIComponent(`device:${session.deviceId}`)}`}
                    className="btn btn-sm"
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
                        return;
                      }
                      e.preventDefault();
                      onNavigate(`/activity?q=${encodeURIComponent(`device:${session.deviceId}`)}`);
                    }}
                  >
                    <ActivityIcon size={13} aria-hidden="true" />
                    <span>Activity</span>
                  </a>
                  <button
                    type="button"
                    className={isConfirming ? "btn-danger-sm" : "btn-ghost-danger-sm"}
                    disabled={revokingId !== null}
                    onClick={() => void handleRevoke(session)}
                  >
                    <Trash2Icon size={13} aria-hidden="true" />
                    <span>
                      {revokingId === session.deviceId
                        ? "Revoking…"
                        : isConfirming
                          ? "Sign out this browser?"
                          : "Revoke"}
                    </span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
