import {
  ActivityIcon,
  BotIcon,
  ChevronRightIcon,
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
import { AccessDetailDrawer } from "../components/AccessDetailDrawer";

interface AccessPageProps {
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

function replaceSessionById(
  list: readonly SessionInfo[],
  updated: SessionInfo,
): readonly SessionInfo[] {
  return list.map((s) => (s.deviceId === updated.deviceId ? updated : s));
}

function kindMeta(kind: SessionKind): { label: string; icon: typeof LaptopIcon } {
  if (kind === "web") return { label: "Web", icon: GlobeIcon };
  if (kind === "oauth") return { label: "OAuth", icon: ShieldCheckIcon };
  if (kind === "agent") return { label: "Agent", icon: BotIcon };
  return { label: "CLI", icon: LaptopIcon };
}

function buildScopeSummary(session: SessionInfo): readonly { label: string; restricted: boolean }[] {
  const chips: { label: string; restricted: boolean }[] = [];
  if (session.allowedServers !== undefined) {
    const n = session.allowedServers.length;
    chips.push({
      label: n === 0 ? "No servers" : n === 1 ? "1 server" : `${n} servers`,
      restricted: true,
    });
  }
  if (session.allowedSkills !== undefined) {
    const n = session.allowedSkills.length;
    chips.push({
      label: n === 0 ? "No skills" : n === 1 ? "1 skill" : `${n} skills`,
      restricted: true,
    });
  }
  if (session.allowedWorkspaces !== undefined) {
    const n = session.allowedWorkspaces.length;
    chips.push({
      label: n === 0 ? "No workspaces" : n === 1 ? "1 workspace" : `${n} workspaces`,
      restricted: true,
    });
  }
  if (chips.length === 0) {
    chips.push({ label: "Full access", restricted: false });
  }
  return chips;
}

export function AccessPage({ onSignedOut, onNotify, onNavigate }: AccessPageProps) {
  const [sessions, setSessions] = useState<readonly SessionInfo[]>(
    () => devicesSwrCache.get() ?? [],
  );
  const [loading, setLoading] = useState(() => devicesSwrCache.get() === undefined);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmCurrentId, setConfirmCurrentId] = useState<string | null>(null);

  const selectedSession =
    selectedId !== null ? (sessions.find((s) => s.deviceId === selectedId) ?? null) : null;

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
      setError(err instanceof Error ? err.message : "Failed to load access sessions");
    } finally {
      setLoading(false);
    }
  }, [onSignedOut]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  function handleUpdated(updated: SessionInfo) {
    setSessions((prev) => {
      const next = replaceSessionById(prev, updated);
      devicesSwrCache.set(next);
      return next;
    });
    onNotify(`Updated access for ${updated.deviceName}`);
  }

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
      if (selectedId === session.deviceId) {
        setSelectedId(null);
      }
      onNotify(`Revoked ${session.deviceName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to revoke access");
    } finally {
      setRevokingId(null);
      setConfirmCurrentId(null);
    }
  }

  return (
    <section className="page-container" aria-label="Access">
      <div className="page-head">
        <h1 className="page-title">Access</h1>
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
          <h2 className="empty-title">No active access</h2>
        </div>
      ) : (
        <div className="list-surface">
          {sessions.map((session) => {
            const meta = kindMeta(session.kind);
            const Icon = meta.icon;
            const uaSummary = summarizeUserAgent(session.userAgent);
            const isConfirming = confirmCurrentId === session.deviceId;
            const scopeChips = buildScopeSummary(session);
            return (
              <div
                key={session.deviceId}
                className="device-row access-row"
                role="button"
                tabIndex={0}
                onClick={() => setSelectedId(session.deviceId)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setSelectedId(session.deviceId);
                  }
                }}
              >
                <div className="device-main">
                  <div className="device-title-row">
                    <span className="device-icon" aria-hidden="true">
                      <Icon size={15} />
                    </span>
                    <span className="device-name">{session.deviceName}</span>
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

                  <div className="scope-pills">
                    {scopeChips.map((chip) => (
                      <span
                        key={chip.label}
                        className={`scope-pill${chip.restricted ? " is-restricted" : " is-full"}`}
                      >
                        {chip.label}
                      </span>
                    ))}
                  </div>
                </div>

                <div
                  className="device-actions"
                  style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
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
                  <ChevronRightIcon size={14} className="access-row-chevron" aria-hidden="true" />
                </div>
              </div>
            );
          })}
        </div>
      )}

      <AccessDetailDrawer
        session={selectedSession}
        revoking={selectedSession !== null && revokingId === selectedSession.deviceId}
        confirmingRevoke={
          selectedSession !== null && confirmCurrentId === selectedSession.deviceId
        }
        onClose={() => setSelectedId(null)}
        onUpdated={handleUpdated}
        onRevoke={(s) => void handleRevoke(s)}
        onNavigate={onNavigate}
        onSignedOut={onSignedOut}
      />
    </section>
  );
}
