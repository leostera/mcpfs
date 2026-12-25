import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileTextIcon,
  GitBranchIcon,
  KeyRoundIcon,
  LogOutIcon,
  UnlinkIcon,
  PaletteIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UserIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  ApiError,
  apiRequest,
  type AuthenticatedMe,
  type GitHubConnectionStatusResponse,
  type GitLabConnectionStatusResponse,
} from "../api";
import { SettingsWebhooksCard } from "../components/SettingsWebhooksCard";
import { ThemeSegmentedControl } from "../components/ThemeToggle";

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
  const [exportingData, setExportingData] = useState(false);
  const [confirmDeleteAccount, setConfirmDeleteAccount] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [githubStatus, setGithubStatus] = useState<GitHubConnectionStatusResponse | null>(null);
  const [gitlabStatus, setGitlabStatus] = useState<GitLabConnectionStatusResponse | null>(null);
  const [gitBusy, setGitBusy] = useState<"github" | "gitlab" | null>(null);

  useEffect(() => {
    if (!copiedField) return;
    const timer = window.setTimeout(() => setCopiedField(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedField]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      apiRequest<GitHubConnectionStatusResponse>("GET", "/api/github/status").catch(() => null),
      apiRequest<GitLabConnectionStatusResponse>("GET", "/api/gitlab/status").catch(() => null),
    ]).then(([gh, gl]) => {
      if (!active) return;
      if (gh) setGithubStatus(gh);
      if (gl) setGitlabStatus(gl);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ghStatus = params.get("github");
    const ghError = params.get("github_error");
    const glStatus = params.get("gitlab");
    const glError = params.get("gitlab_error");
    if (!ghStatus && !ghError && !glStatus && !glError) return;
    params.delete("github");
    params.delete("github_error");
    params.delete("gitlab");
    params.delete("gitlab_error");
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
    window.history.replaceState({}, "", nextUrl);
    if (ghStatus === "connected") {
      onNotify("GitHub connected");
    } else if (glStatus === "connected") {
      onNotify("GitLab connected");
    } else if (ghError) {
      setError(ghError);
    } else if (glError) {
      setError(glError);
    }
  }, [onNotify]);

  const handleConnectGit = async (provider: "github" | "gitlab") => {
    setGitBusy(provider);
    setError(null);
    try {
      const res = await apiRequest<{ authorizeUrl: string }>(
        "POST",
        `/api/${provider}/oauth/start`,
        { returnTo: "/settings" },
      );
      window.location.assign(res.authorizeUrl);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : `Failed to connect ${provider}`);
      setGitBusy(null);
    }
  };

  const handleDisconnectGit = async (provider: "github" | "gitlab") => {
    setGitBusy(provider);
    setError(null);
    try {
      await apiRequest("DELETE", `/api/${provider}/connection`);
      if (provider === "github") {
        const next = await apiRequest<GitHubConnectionStatusResponse>("GET", "/api/github/status");
        setGithubStatus(next);
        onNotify("GitHub disconnected");
      } else {
        const next = await apiRequest<GitLabConnectionStatusResponse>("GET", "/api/gitlab/status");
        setGitlabStatus(next);
        onNotify("GitLab disconnected");
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : `Failed to disconnect ${provider}`);
    } finally {
      setGitBusy(null);
    }
  };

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
      const res = await apiRequest<{ readonly revoked?: number; readonly logoutUrl?: string }>(
        "DELETE",
        "/api/sessions",
      );
      if (typeof res?.logoutUrl === "string" && res.logoutUrl.startsWith("/")) {
        window.location.assign(res.logoutUrl);
        return;
      }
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

  const handleExportData = async () => {
    setExportingData(true);
    setError(null);
    try {
      const data = await apiRequest<unknown>("GET", "/api/account/export");
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = `mcpfs-account-${me.username}-export.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(href), 1000);
      onNotify("Account data exported");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to export account data");
    } finally {
      setExportingData(false);
    }
  };

  const deleteMatchesUsername =
    deleteConfirmText.trim().replace(/^@/, "").toLowerCase() === me.username.toLowerCase();

  const handleDeleteAccount = async () => {
    if (!deleteMatchesUsername) return;
    setDeletingAccount(true);
    setError(null);
    try {
      const res = await apiRequest<{ readonly deleted?: boolean; readonly logoutUrl?: string }>(
        "DELETE",
        "/api/account",
        { confirmUsername: me.username },
      );
      if (typeof res?.logoutUrl === "string" && res.logoutUrl.startsWith("/")) {
        window.location.assign(res.logoutUrl);
        return;
      }
      onSignedOut();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to delete account");
      setDeletingAccount(false);
    }
  };

  return (
    <div className="page-container settings-page">
      <div className="page-head">
        <h1 className="page-title">Settings</h1>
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
            Account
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

      <section className="settings-card" aria-labelledby="settings-oauth-heading">
        <div className="settings-card-head">
          <KeyRoundIcon size={15} aria-hidden="true" />
          <h2 id="settings-oauth-heading" className="settings-card-title">
            OAuth apps
          </h2>
        </div>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Reusable provider OAuth credentials</span>
              <span className="settings-desc">
                Save one OAuth app per provider (such as Google or GitHub) and reuse it across MCP
                servers and REST connectors.
              </span>
            </div>
            <a
              href="/oauth_apps"
              className="btn btn-sm"
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                onNavigate("/oauth_apps");
              }}
            >
              <span>Manage OAuth apps</span>
              <ArrowRightIcon size={13} aria-hidden="true" />
            </a>
          </div>
        </div>
      </section>

      <SettingsWebhooksCard onSignedOut={onSignedOut} onNotify={onNotify} />

      <section className="settings-card" aria-labelledby="settings-git-heading">
        <div className="settings-card-head">
          <GitBranchIcon size={15} aria-hidden="true" />
          <h2 id="settings-git-heading" className="settings-card-title">
            Git accounts
          </h2>
        </div>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">GitHub</span>
              <span className="settings-desc">
                {githubStatus === null
                  ? "Checking connection…"
                  : githubStatus.connected && githubStatus.source === "oauth"
                    ? `Connected as @${githubStatus.login ?? "github"}`
                    : githubStatus.connected && githubStatus.source === "mcp_server"
                      ? `Connected via "${githubStatus.mcpServerName ?? "github"}" MCP server`
                      : "Not connected — connect OAuth or add the GitHub MCP server for private repo imports."}
              </span>
            </div>
            <div className="settings-row-actions">
              {githubStatus?.connected && githubStatus.source === "oauth" ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={gitBusy === "github"}
                  onClick={() => void handleDisconnectGit("github")}
                >
                  <UnlinkIcon size={13} aria-hidden="true" />
                  <span>{gitBusy === "github" ? "Disconnecting…" : "Disconnect"}</span>
                </button>
              ) : (
                <>
                  {githubStatus?.source === "mcp_server" ? (
                    <a
                      href="/mcp_servers"
                      className="btn btn-sm"
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                        e.preventDefault();
                        onNavigate("/mcp_servers");
                      }}
                    >
                      <span>MCP server</span>
                      <ArrowRightIcon size={13} aria-hidden="true" />
                    </a>
                  ) : null}
                  {githubStatus?.configured ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={gitBusy === "github"}
                      onClick={() => void handleConnectGit("github")}
                    >
                      <span>
                        {gitBusy === "github"
                          ? "Redirecting…"
                          : githubStatus.source === "mcp_server"
                            ? "Connect OAuth"
                            : "Connect GitHub"}
                      </span>
                    </button>
                  ) : !githubStatus?.connected ? (
                    <a
                      href="/mcp_servers"
                      className="btn btn-sm"
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                        e.preventDefault();
                        onNavigate("/mcp_servers");
                      }}
                    >
                      <span>Add MCP server</span>
                      <ArrowRightIcon size={13} aria-hidden="true" />
                    </a>
                  ) : null}
                </>
              )}
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">
                GitLab
                {gitlabStatus?.baseUrl && gitlabStatus.baseUrl !== "https://gitlab.com" ? (
                  <span className="mono" style={{ fontWeight: 400, color: "var(--ink-3)", marginLeft: 6 }}>
                    {new URL(gitlabStatus.baseUrl).hostname}
                  </span>
                ) : null}
              </span>
              <span className="settings-desc">
                {gitlabStatus === null
                  ? "Checking connection…"
                  : gitlabStatus.connected && gitlabStatus.source === "oauth"
                    ? `Connected as @${gitlabStatus.login ?? "gitlab"}`
                    : gitlabStatus.connected && gitlabStatus.source === "mcp_server"
                      ? `Connected via "${gitlabStatus.mcpServerName ?? "gitlab"}" MCP server`
                      : "Not connected — connect OAuth or add a GitLab MCP server for private repo imports."}
              </span>
            </div>
            <div className="settings-row-actions">
              {gitlabStatus?.connected && gitlabStatus.source === "oauth" ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={gitBusy === "gitlab"}
                  onClick={() => void handleDisconnectGit("gitlab")}
                >
                  <UnlinkIcon size={13} aria-hidden="true" />
                  <span>{gitBusy === "gitlab" ? "Disconnecting…" : "Disconnect"}</span>
                </button>
              ) : (
                <>
                  {gitlabStatus?.source === "mcp_server" ? (
                    <a
                      href="/mcp_servers"
                      className="btn btn-sm"
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                        e.preventDefault();
                        onNavigate("/mcp_servers");
                      }}
                    >
                      <span>MCP server</span>
                      <ArrowRightIcon size={13} aria-hidden="true" />
                    </a>
                  ) : null}
                  {gitlabStatus?.configured ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={gitBusy === "gitlab"}
                      onClick={() => void handleConnectGit("gitlab")}
                    >
                      <span>
                        {gitBusy === "gitlab"
                          ? "Redirecting…"
                          : gitlabStatus.source === "mcp_server"
                            ? "Connect OAuth"
                            : "Connect GitLab"}
                      </span>
                    </button>
                  ) : !gitlabStatus?.connected ? (
                    <a
                      href="/mcp_servers"
                      className="btn btn-sm"
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                        e.preventDefault();
                        onNavigate("/mcp_servers");
                      }}
                    >
                      <span>Add MCP server</span>
                      <ArrowRightIcon size={13} aria-hidden="true" />
                    </a>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </div>
      </section>

      <section className="settings-card" aria-labelledby="settings-appearance-heading">
        <div className="settings-card-head">
          <PaletteIcon size={15} aria-hidden="true" />
          <h2 id="settings-appearance-heading" className="settings-card-title">
            Appearance
          </h2>
        </div>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Theme</span>
            </div>
            <ThemeSegmentedControl />
          </div>
        </div>
      </section>

      <section className="settings-card" aria-labelledby="settings-security-heading">
        <div className="settings-card-head">
          <ShieldCheckIcon size={15} aria-hidden="true" />
          <h2 id="settings-security-heading" className="settings-card-title">
            Security
          </h2>
        </div>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Devices, OAuth clients &amp; agent access</span>
            </div>
            <a
              href="/access"
              className="btn btn-sm"
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                onNavigate("/access");
              }}
            >
              <span>Manage access</span>
              <ArrowRightIcon size={13} aria-hidden="true" />
            </a>
          </div>

          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Sign out all other sessions</span>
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

      <section className="settings-card" aria-labelledby="settings-privacy-heading">
        <div className="settings-card-head">
          <FileTextIcon size={15} aria-hidden="true" />
          <h2 id="settings-privacy-heading" className="settings-card-title">
            Data &amp; privacy
          </h2>
        </div>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Export my data</span>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={exportingData}
              onClick={() => void handleExportData()}
            >
              <DownloadIcon size={13} aria-hidden="true" />
              <span>{exportingData ? "Exporting…" : "Download JSON"}</span>
            </button>
          </div>

          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">Privacy policy</span>
            </div>
            <a href="/privacy" className="btn btn-sm">
              <span>View /privacy</span>
              <ExternalLinkIcon size={13} aria-hidden="true" />
            </a>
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

          <div className="settings-row settings-row-delete">
            <div className="settings-row-info">
              <span className="settings-label">Delete my account</span>
            </div>
            {confirmDeleteAccount ? (
              <div className="settings-delete-confirm">
                <input
                  type="text"
                  className="field-input mono settings-delete-input"
                  aria-label={`Type ${me.username} to confirm account deletion`}
                  placeholder={`Type ${me.username}`}
                  value={deleteConfirmText}
                  disabled={deletingAccount}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                />
                <div className="repo-delete-confirm">
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={!deleteMatchesUsername || deletingAccount}
                    onClick={() => void handleDeleteAccount()}
                  >
                    {deletingAccount ? "Deleting…" : "Confirm delete"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={deletingAccount}
                    onClick={() => {
                      setConfirmDeleteAccount(false);
                      setDeleteConfirmText("");
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => setConfirmDeleteAccount(true)}
              >
                <Trash2Icon size={13} aria-hidden="true" />
                <span>Delete my account</span>
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
