import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileTextIcon,
  KeyRoundIcon,
  LogOutIcon,
  PaletteIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UserIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  ApiError,
  apiRequest,
  type AuthenticatedMe,
  type ProviderInfo,
  type ProvidersListResponse,
} from "../api";
import { ConnectProviderDialog, replaceProviderInList } from "../components/ConnectProviderDialog";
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
  const [providers, setProviders] = useState<readonly ProviderInfo[]>([]);
  const [providersLoading, setProvidersLoading] = useState(true);
  const [editingProvider, setEditingProvider] = useState<ProviderInfo | null>(null);
  const [confirmDisconnectId, setConfirmDisconnectId] = useState<string | null>(null);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [revokingOthers, setRevokingOthers] = useState(false);
  const [confirmSignOutAll, setConfirmSignOutAll] = useState(false);
  const [signingOutAll, setSigningOutAll] = useState(false);
  const [exportingData, setExportingData] = useState(false);
  const [confirmDeleteAccount, setConfirmDeleteAccount] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadProviders = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const res = await apiRequest<ProvidersListResponse>("GET", "/api/providers");
      setProviders(res.providers);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load providers");
    } finally {
      setProvidersLoading(false);
    }
  }, [onSignedOut]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  useEffect(() => {
    if (window.location.hash === "#providers") {
      document.getElementById("providers")?.scrollIntoView({ behavior: "smooth" });
    }
  }, []);

  const handleDisconnectProvider = async (provider: ProviderInfo) => {
    setDisconnectingId(provider.id);
    setError(null);
    try {
      await apiRequest("DELETE", `/api/providers/${encodeURIComponent(provider.id)}`);
      setConfirmDisconnectId(null);
      await loadProviders();
      onNotify(`Disconnected ${provider.label}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to disconnect provider");
    } finally {
      setDisconnectingId(null);
    }
  };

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
      await apiRequest("DELETE", "/api/account", { confirmUsername: me.username });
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

      <section id="providers" className="settings-card" aria-labelledby="settings-providers-heading">
        <div className="settings-card-head">
          <KeyRoundIcon size={15} aria-hidden="true" />
          <h2 id="settings-providers-heading" className="settings-card-title">
            Providers
          </h2>
        </div>

        <div className="settings-rows">
          {providersLoading && providers.length === 0 ? (
            <div className="list-row skeleton-row" aria-busy="true" />
          ) : (
            providers.map((p) => {
              const confirming = confirmDisconnectId === p.id;
              const disconnecting = disconnectingId === p.id;
              return (
                <div key={p.id} className="settings-row provider-settings-row">
                  <div className="settings-row-info">
                    <div className="provider-settings-head">
                      <span className="settings-label">{p.label}</span>
                      <span className={`status-pill ${p.connected ? "status-ok" : "status-neutral"}`}>
                        {p.connected ? "Connected" : "Not connected"}
                      </span>
                    </div>
                    {p.connected && (p.keyHint || p.endpointUrl) ? (
                      <div className="provider-settings-meta">
                        {p.keyHint ? <code className="mono">{p.keyHint}</code> : null}
                        {p.endpointUrl ? (
                          <code className="mono provider-endpoint-hint">{p.endpointUrl}</code>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  <div className="provider-settings-actions">
                    {p.connected ? (
                      confirming ? (
                        <div className="repo-delete-confirm">
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={disconnecting}
                            onClick={() => void handleDisconnectProvider(p)}
                          >
                            {disconnecting ? "Disconnecting…" : "Confirm"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={disconnecting}
                            onClick={() => setConfirmDisconnectId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setEditingProvider(p)}
                          >
                            Update
                          </button>
                          <button
                            type="button"
                            className="btn-ghost-danger-sm"
                            onClick={() => setConfirmDisconnectId(p.id)}
                          >
                            Disconnect
                          </button>
                        </>
                      )
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => setEditingProvider(p)}
                      >
                        Connect
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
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
              <span className="settings-label">Active devices &amp; OAuth clients</span>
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
      <ConnectProviderDialog
        provider={editingProvider}
        onClose={() => setEditingProvider(null)}
        onSaved={(saved) => {
          setProviders((prev) => replaceProviderInList(prev, saved));
          onNotify(`Connected ${saved.label}`);
        }}
      />
    </div>
  );
}
