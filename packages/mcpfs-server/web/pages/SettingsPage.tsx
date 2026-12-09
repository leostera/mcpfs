import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  LogOutIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  UserIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError, apiRequest, type AuthenticatedMe } from "../api";

interface SettingsPageProps {
  readonly me: AuthenticatedMe;
  readonly syncing: boolean;
  readonly onNavigate: (path: string) => void;
  readonly onSyncTools: () => Promise<void>;
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
}

export function SettingsPage({
  me,
  syncing,
  onNavigate,
  onSyncTools,
  onSignedOut,
  onNotify,
}: SettingsPageProps) {
  const [copiedField, setCopiedField] = useState<"account" | "mcp" | null>(null);
  const [revokingOthers, setRevokingOthers] = useState(false);
  const [confirmSignOutAll, setConfirmSignOutAll] = useState(false);
  const [signingOutAll, setSigningOutAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!copiedField) return;
    const timer = window.setTimeout(() => setCopiedField(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedField]);

  const handleCopy = async (field: "account" | "mcp", value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
    } catch {
      onNotify("Copy failed — select and copy manually");
    }
  };

  const handleRevokeOthers = async () => {
    setRevokingOthers(true);
    setError(null);
    try {
      const res = await apiRequest<{ revoked: number }>("POST", "/api/sessions/revoke-others");
      onNotify(
        res.revoked === 0
          ? "No other active sessions to sign out"
          : `Signed out ${res.revoked} other session${res.revoked === 1 ? "" : "s"}`,
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to sign out other sessions");
    } finally {
      setRevokingOthers(false);
    }
  };

  const handleSignOutEverywhere = async () => {
    setSigningOutAll(true);
    setError(null);
    try {
      await apiRequest("DELETE", "/api/sessions");
      onSignedOut();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to revoke all sessions");
      setSigningOutAll(false);
    }
  };

  return (
    <div className="page-container settings-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Settings</h1>
          <p className="page-sub">Account details, personal MCP endpoints, and session security.</p>
        </div>
      </div>

      {error ? (
        <div className="repo-alert" role="alert">
          <AlertTriangleIcon size={15} aria-hidden="true" className="repo-alert-icon" />
          <div className="repo-alert-body">
            <strong>Action failed</strong>
            <p>{error}</p>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      <section className="settings-card" aria-labelledby="settings-account-heading">
        <div className="settings-card-head">
          <UserIcon size={15} aria-hidden="true" />
          <h2 id="settings-account-heading" className="settings-card-title">
            Account &amp; Endpoints
          </h2>
        </div>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Username</span>
              <span className="settings-value mono">@{me.username}</span>
            </div>
          </div>

          {me.email ? (
            <div className="settings-row">
              <div className="settings-row-info">
                <span className="settings-label">Account email</span>
                <span className="settings-value">{me.email}</span>
              </div>
            </div>
          ) : null}

          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Account URL</span>
              <code className="settings-code">{me.accountUrl}</code>
            </div>
            <button
              type="button"
              className="copy-btn"
              data-copied={copiedField === "account" ? "true" : undefined}
              onClick={() => void handleCopy("account", me.accountUrl)}
            >
              {copiedField === "account" ? (
                <CheckIcon size={13} aria-hidden="true" />
              ) : (
                <CopyIcon size={13} aria-hidden="true" />
              )}
              <span>{copiedField === "account" ? "Copied" : "Copy"}</span>
            </button>
          </div>

          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Personal MCP URL</span>
              <code className="settings-code">{me.mcpUrl}</code>
            </div>
            <button
              type="button"
              className="copy-btn"
              data-copied={copiedField === "mcp" ? "true" : undefined}
              onClick={() => void handleCopy("mcp", me.mcpUrl)}
            >
              {copiedField === "mcp" ? (
                <CheckIcon size={13} aria-hidden="true" />
              ) : (
                <CopyIcon size={13} aria-hidden="true" />
              )}
              <span>{copiedField === "mcp" ? "Copied" : "Copy"}</span>
            </button>
          </div>
        </div>
      </section>

      <section className="settings-card" aria-labelledby="settings-security-heading">
        <div className="settings-card-head">
          <ShieldCheckIcon size={15} aria-hidden="true" />
          <h2 id="settings-security-heading" className="settings-card-title">
            Security &amp; Access
          </h2>
        </div>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Active devices &amp; OAuth clients</span>
              <span className="settings-desc">
                Inspect connected Macs, browser sessions, and per-server OAuth tokens.
              </span>
            </div>
            <a
              href="/devices"
              className="btn btn-sm"
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                onNavigate("/devices");
              }}
            >
              <span>Manage devices</span>
              <ArrowRightIcon size={13} aria-hidden="true" />
            </a>
          </div>

          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Sign out all other sessions</span>
              <span className="settings-desc">
                Immediately revokes every CLI, OAuth, and browser session except this one.
              </span>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={revokingOthers}
              onClick={() => void handleRevokeOthers()}
            >
              <LogOutIcon size={13} aria-hidden="true" />
              <span>{revokingOthers ? "Signing out…" : "Sign out all other sessions"}</span>
            </button>
          </div>

          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Sync all MCP tools</span>
              <span className="settings-desc">
                Re-discovers upstream schemas and pushes fresh TypeScript modules to Artifacts.
              </span>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={syncing}
              onClick={() => void onSyncTools()}
            >
              <RefreshCwIcon size={13} aria-hidden="true" className={syncing ? "spin" : undefined} />
              <span>{syncing ? "Syncing…" : "Sync all MCP tools"}</span>
            </button>
          </div>
        </div>
      </section>

      <section
        className="settings-card settings-danger-card"
        aria-labelledby="settings-danger-heading"
      >
        <div className="settings-card-head settings-danger-head">
          <AlertTriangleIcon size={15} aria-hidden="true" />
          <h2 id="settings-danger-heading" className="settings-card-title">
            Danger zone
          </h2>
        </div>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Sign out everywhere</span>
              <span className="settings-desc">
                Revokes all active sessions across every device, including this browser, and
                redirects to sign-in.
              </span>
            </div>
            {confirmSignOutAll ? (
              <div className="repo-delete-confirm">
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={signingOutAll}
                  onClick={() => void handleSignOutEverywhere()}
                >
                  {signingOutAll ? "Signing out…" : "Confirm sign out everywhere"}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={signingOutAll}
                  onClick={() => setConfirmSignOutAll(false)}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => setConfirmSignOutAll(true)}
              >
                <LogOutIcon size={13} aria-hidden="true" />
                <span>Sign out everywhere</span>
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
