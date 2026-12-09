import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@ui-sdk/react/collapsible";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from "@ui-sdk/react/drawer";
import {
  ChevronDownIcon,
  ExternalLinkIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  suggestNextConnectionAlias,
  type AppCategoryId,
  type CuratedAppEntry,
} from "../../src/account/apps-catalog";
import {
  apiRequest,
  type ServerInfo,
  type ServerToolsResponse,
  type ToolSummary,
  type UpsertServerResponse,
} from "../api";

export interface AppCardModel {
  readonly id: string;
  readonly baseName: string;
  readonly title: string;
  readonly description: string;
  readonly url: string;
  readonly normalizedUrl: string;
  readonly host: string;
  readonly category: AppCategoryId | "custom";
  readonly curated?: CuratedAppEntry;
  readonly connections: readonly ServerInfo[];
}

interface ServerDetailDrawerProps {
  readonly app: AppCardModel | null;
  readonly allServerNames: readonly string[];
  readonly onClose: () => void;
  readonly onRefresh: (toast?: string) => Promise<void>;
}

function ProfileToolsCollapsible({ server }: { readonly server: ServerInfo }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [tools, setTools] = useState<readonly ToolSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || tools !== null) return;
    let active = true;
    setLoading(true);
    setError(null);
    apiRequest<ServerToolsResponse>(
      "GET",
      `/api/servers/${encodeURIComponent(server.name)}/tools`,
    )
      .then((res) => {
        if (active) setTools(res.tools);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : "Failed to load tools");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, server.name, tools]);

  const count = tools?.length ?? server.toolsCount;

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => setOpen(next)}
      className="tools-collapsible"
    >
      <CollapsibleTrigger className="tools-trigger">
        <span className="tools-trigger-label">
          <WrenchIcon size={13} aria-hidden="true" />
          <span>Tools</span>
          {typeof count === "number" ? <span className="count-pill">{count}</span> : null}
        </span>
        <ChevronDownIcon size={14} aria-hidden="true" className="tools-chevron" />
      </CollapsibleTrigger>
      <CollapsiblePanel className="tools-panel">
        <div className="tools-panel-inner">
          {loading ? (
            <p className="muted-sm">Loading tools…</p>
          ) : error ? (
            <p className="error-sm">{error}</p>
          ) : tools && tools.length > 0 ? (
            <ul className="tools-list">
              {tools.map((t) => (
                <li key={t.name} className="tool-row">
                  <code className="mono tool-name">{t.name}</code>
                  {t.description ? <span className="tool-desc">{t.description}</span> : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted-sm">No tools yet</p>
          )}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function statusLabel(status: ServerInfo["status"]): { text: string; tone: string } {
  if (status === "needs_sign_in") return { text: "Sign in needed", tone: "warn" };
  if (status === "needs_client") return { text: "Needs OAuth client", tone: "warn" };
  if (status === "error") return { text: "Error", tone: "err" };
  return { text: "Connected", tone: "ok" };
}

export function ServerDetailDrawer({
  app,
  allServerNames,
  onClose,
  onRefresh,
}: ServerDetailDrawerProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [addingProfile, setAddingProfile] = useState(false);
  const [profileAlias, setProfileAlias] = useState("");
  const [clientCredServer, setClientCredServer] = useState<string | null>(null);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [bearerToken, setBearerToken] = useState("");

  useEffect(() => {
    setError(null);
    setConfirmDelete(null);
    setAddingProfile(false);
    setClientCredServer(null);
    setClientId("");
    setClientSecret("");
    setBearerToken("");
    if (app) {
      setProfileAlias(suggestNextConnectionAlias(app.baseName, allServerNames));
    }
  }, [app, allServerNames]);

  async function connectAlias(alias: string, targetUrl: string, apiKey?: string) {
    setError(null);
    setBusyAction(`connect:${alias}`);
    const trimmedKey = apiKey?.trim() ?? "";
    const authHeader =
      trimmedKey.length === 0
        ? undefined
        : /^Bearer\s+/i.test(trimmedKey)
          ? trimmedKey
          : `Bearer ${trimmedKey}`;
    try {
      const res = await apiRequest<UpsertServerResponse>(
        "POST",
        `/api/servers/${encodeURIComponent(alias)}`,
        {
          url: targetUrl,
          ...(authHeader ? { headers: { Authorization: authHeader } } : {}),
          sync: true,
          returnTo: "/mcp_servers",
        },
      );
      if (res.status === "pending_auth" && res.signInUrl) {
        window.location.assign(res.signInUrl);
        return;
      }
      if (res.status === "needs_client") {
        setClientCredServer(alias);
        setAddingProfile(false);
        return;
      }
      setAddingProfile(false);
      setBearerToken("");
      await onRefresh(`Connected ${alias}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to connect server");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSignIn(serverName: string) {
    setError(null);
    setBusyAction(`signin:${serverName}`);
    try {
      const res = await apiRequest<{ readonly signInUrl?: string | null }>(
        "POST",
        `/api/servers/${encodeURIComponent(serverName)}/sign-in`,
        { returnTo: "/mcp_servers" },
      );
      if (res.signInUrl) {
        window.location.assign(res.signInUrl);
        return;
      }
      await onRefresh(`Prepared sign-in for ${serverName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start sign-in");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveClient(e: FormEvent, serverName: string) {
    e.preventDefault();
    setError(null);
    setBusyAction(`client:${serverName}`);
    try {
      const res = await apiRequest<UpsertServerResponse>(
        "POST",
        `/api/servers/${encodeURIComponent(serverName)}/oauth-client`,
        {
          clientId: clientId.trim(),
          ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
          returnTo: "/mcp_servers",
        },
      );
      if (res.signInUrl) {
        window.location.assign(res.signInUrl);
        return;
      }
      setClientCredServer(null);
      await onRefresh(`Updated OAuth client for ${serverName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save OAuth client");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSync(serverName: string) {
    setError(null);
    setBusyAction(`sync:${serverName}`);
    try {
      await apiRequest("POST", "/api/sync");
      await onRefresh(`Synced tools for ${serverName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sync failed");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDisconnect(serverName: string) {
    setError(null);
    setBusyAction(`delete:${serverName}`);
    try {
      await apiRequest("DELETE", `/api/servers/${encodeURIComponent(serverName)}`);
      setConfirmDelete(null);
      await onRefresh(`Disconnected ${serverName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to disconnect");
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <Drawer
      side="right"
      open={app !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DrawerBackdrop className="drawer-backdrop" />
      <DrawerContent className="drawer-content">
        {app ? (
          <div className="drawer-inner">
            <div className="drawer-header">
              <div className="drawer-title-row">
                <span
                  className="app-icon-badge app-icon-lg"
                  style={
                    app.curated
                      ? { backgroundColor: app.curated.color, color: "#ffffff" }
                      : undefined
                  }
                  aria-hidden="true"
                  dangerouslySetInnerHTML={
                    app.curated ? { __html: app.curated.iconSvg } : undefined
                  }
                >
                  {app.curated ? undefined : app.title.slice(0, 2).toUpperCase()}
                </span>
                <div>
                  <DrawerTitle className="drawer-title">{app.title}</DrawerTitle>
                  <p className="drawer-url mono">{app.url}</p>
                </div>
              </div>
              <DrawerClose className="icon-btn" aria-label="Close">
                <XIcon size={16} aria-hidden="true" />
              </DrawerClose>
            </div>

            <div className="drawer-body">
              <DrawerDescription className="drawer-desc">{app.description}</DrawerDescription>

              {error ? (
                <div className="alert-banner alert-error" role="alert">
                  {error}
                </div>
              ) : null}

              {app.connections.length === 0 ? (
                <div className="drawer-empty-connect">
                  {app.curated?.auth === "bearer" ? (
                    <form
                      className="form-stack"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void connectAlias(
                          suggestNextConnectionAlias(app.baseName, allServerNames),
                          app.url,
                          bearerToken,
                        );
                      }}
                    >
                      <label className="field-group">
                        <span className="field-label">API key / Bearer token</span>
                        <input
                          className="field-input mono"
                          type="password"
                          required
                          placeholder="Bearer … or API token"
                          value={bearerToken}
                          onChange={(e) => setBearerToken(e.target.value)}
                          autoFocus
                        />
                      </label>
                      <button
                        type="submit"
                        className="btn-primary"
                        disabled={busyAction !== null}
                      >
                        {busyAction?.startsWith("connect:") ? "Connecting…" : `Connect ${app.title}`}
                      </button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={busyAction !== null}
                      onClick={() =>
                        connectAlias(
                          suggestNextConnectionAlias(app.baseName, allServerNames),
                          app.url,
                        )
                      }
                    >
                      {busyAction?.startsWith("connect:") ? "Connecting…" : `Connect ${app.title}`}
                    </button>
                  )}
                </div>
              ) : (
                <div className="profiles-section">
                  <div className="section-head-row">
                    <h3 className="section-label">
                      Connected {app.connections.length === 1 ? "profile" : "profiles"} (
                      {app.connections.length})
                    </h3>
                  </div>

                  <div className="profiles-list">
                    {app.connections.map((srv) => {
                      const badge = statusLabel(srv.status);
                      const isConfirming = confirmDelete === srv.name;
                      const showClientForm =
                        clientCredServer === srv.name || srv.status === "needs_client";
                      return (
                        <div key={srv.name} className="profile-card">
                          <div className="profile-head">
                            <div className="profile-title-wrap">
                              <code className="mono profile-alias">{srv.name}</code>
                              <span className={`status-pill status-${badge.tone}`}>
                                {badge.text}
                              </span>
                            </div>
                            <div className="profile-actions">
                              {srv.status === "needs_sign_in" ? (
                                <button
                                  type="button"
                                  className="btn-primary-sm"
                                  disabled={busyAction !== null}
                                  onClick={() => handleSignIn(srv.name)}
                                >
                                  <ExternalLinkIcon size={12} aria-hidden="true" />
                                  <span>Sign in</span>
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="btn-secondary-sm"
                                disabled={busyAction !== null}
                                onClick={() => handleSync(srv.name)}
                              >
                                <RefreshCwIcon
                                  size={12}
                                  aria-hidden="true"
                                  className={busyAction === `sync:${srv.name}` ? "spin" : undefined}
                                />
                                <span>Sync</span>
                              </button>
                              {isConfirming ? (
                                <button
                                  type="button"
                                  className="btn-danger-sm"
                                  disabled={busyAction !== null}
                                  onClick={() => handleDisconnect(srv.name)}
                                >
                                  {busyAction === `delete:${srv.name}`
                                    ? "Removing…"
                                    : "Confirm disconnect"}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn-ghost-danger-sm"
                                  disabled={busyAction !== null}
                                  onClick={() => setConfirmDelete(srv.name)}
                                >
                                  <Trash2Icon size={12} aria-hidden="true" />
                                  <span>Disconnect</span>
                                </button>
                              )}
                            </div>
                          </div>

                          {srv.lastError ? <p className="error-sm">{srv.lastError}</p> : null}

                          {showClientForm ? (
                            <form
                              className="inline-client-form"
                              onSubmit={(e) => handleSaveClient(e, srv.name)}
                            >
                              <input
                                className="field-input"
                                type="text"
                                required
                                placeholder="OAuth Client ID"
                                value={clientId}
                                onChange={(e) => setClientId(e.target.value)}
                              />
                              <input
                                className="field-input"
                                type="password"
                                placeholder="Client secret (optional)"
                                value={clientSecret}
                                onChange={(e) => setClientSecret(e.target.value)}
                              />
                              <button
                                type="submit"
                                className="btn-primary-sm"
                                disabled={busyAction !== null}
                              >
                                Save & sign in
                              </button>
                            </form>
                          ) : null}

                          <ProfileToolsCollapsible server={srv} />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {clientCredServer &&
              !app.connections.some((c) => c.name === clientCredServer) ? (
                <form
                  className="profile-card form-stack"
                  onSubmit={(e) => handleSaveClient(e, clientCredServer)}
                >
                  <p className="field-label">
                    OAuth client credentials for <code className="mono">{clientCredServer}</code>
                  </p>
                  <input
                    className="field-input"
                    type="text"
                    required
                    placeholder="OAuth Client ID"
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                  />
                  <input
                    className="field-input"
                    type="password"
                    placeholder="Client secret (optional)"
                    value={clientSecret}
                    onChange={(e) => setClientSecret(e.target.value)}
                  />
                  <button type="submit" className="btn-primary" disabled={busyAction !== null}>
                    Save & sign in
                  </button>
                </form>
              ) : null}

              {app.connections.length > 0 ? (
                <div className="add-profile-box">
                  {addingProfile ? (
                    <form
                      className="add-profile-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const alias = profileAlias.trim();
                        if (alias) void connectAlias(alias, app.url, bearerToken);
                      }}
                    >
                      <label className="field-group">
                        <span className="field-label">New profile alias</span>
                        <input
                          className="field-input mono"
                          type="text"
                          required
                          pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,62}"
                          value={profileAlias}
                          onChange={(e) => setProfileAlias(e.target.value)}
                          autoFocus
                        />
                      </label>
                      {app.curated?.auth === "bearer" ? (
                        <label className="field-group">
                          <span className="field-label">API key / Bearer token</span>
                          <input
                            className="field-input mono"
                            type="password"
                            required
                            placeholder="Bearer … or API token"
                            value={bearerToken}
                            onChange={(e) => setBearerToken(e.target.value)}
                          />
                        </label>
                      ) : null}
                      <div className="add-profile-actions">
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          onClick={() => setAddingProfile(false)}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="btn-primary-sm"
                          disabled={busyAction !== null}
                        >
                          {busyAction?.startsWith("connect:") ? "Connecting…" : "Connect profile"}
                        </button>
                      </div>
                    </form>
                  ) : (
                    <button
                      type="button"
                      className="add-profile-btn"
                      onClick={() => {
                        setProfileAlias(suggestNextConnectionAlias(app.baseName, allServerNames));
                        setAddingProfile(true);
                      }}
                    >
                      <PlusIcon size={14} aria-hidden="true" />
                      <span>Add profile</span>
                    </button>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </DrawerContent>
    </Drawer>
  );
}
