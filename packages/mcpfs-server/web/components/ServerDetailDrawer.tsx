import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@ui-sdk/react/collapsible";
import {
  BellIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  ExternalLinkIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  suggestNextConnectionAlias,
  type AppCategoryId,
  type CuratedAppEntry,
} from "../../src/account/catalog/types";
import {
  apiRequest,
  type ConnectorTemplateInfo,
  type ServerInfo,
  type ServerToolsResponse,
  type ToolSummary,
  type UpsertServerResponse,
} from "../api";
import { createOAuthNavigationGuard } from "../oauth-navigation";
import { effectiveServerStatus, formatServerStatusBadge } from "../server-status";
import { displayServerEndpoint, serverDetailPath } from "../server-navigation";
import { AppLogo } from "./AppLogo";
import { OAuthAppsHint } from "./OAuthAppsHint";
import { ServerEventsPanel } from "./ServerEventsSection";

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
  readonly connectorTemplate?: ConnectorTemplateInfo;
  readonly connections: readonly ServerInfo[];
}

interface ServerDetailPageProps {
  readonly app: AppCardModel;
  readonly allServerNames: readonly string[];
  readonly callbackUrl: string;
  readonly onClose: () => void;
  readonly onRefresh: (toast?: string) => Promise<void>;
  readonly onNavigate?: (path: string) => void;
  readonly onSignedOut?: () => void;
  readonly onNotify?: (message: string) => void;
}

function ApiKeyField({ autoFocus = false }: { readonly autoFocus?: boolean }) {
  return (
    <label className="field-group">
      <span className="field-label">API key / Bearer token</span>
      <input className="field-input mono" name="apiKey" type="password" required
        placeholder="Bearer … or API token" autoFocus={autoFocus} />
    </label>
  );
}

function ProfileEventsCollapsible({
  server,
  onSignedOut,
  onNotify,
}: {
  readonly server: ServerInfo;
  readonly onSignedOut?: () => void;
  readonly onNotify?: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => setOpen(next)}
      className="tools-collapsible"
    >
      <CollapsibleTrigger className="tools-trigger">
        <span className="tools-trigger-label">
          <BellIcon size={13} aria-hidden="true" />
          <span>Events &amp; webhooks</span>
        </span>
        <ChevronDownIcon size={14} aria-hidden="true" className="tools-chevron" />
      </CollapsibleTrigger>
      <CollapsiblePanel className="tools-panel">
        <div className="tools-panel-inner">
          {open ? (
            <ServerEventsPanel
              serverName={server.name}
              {...(onSignedOut !== undefined ? { onSignedOut } : {})}
              {...(onNotify !== undefined ? { onNotify } : {})}
            />
          ) : null}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function ProfileToolsCollapsible({ server, refreshKey }: {
  readonly server: ServerInfo;
  readonly refreshKey: string;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [tools, setTools] = useState<readonly ToolSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    setTools(null);
  }, [refreshKey]);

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
  }, [open, server.name, tools, retry, refreshKey]);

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
            <div role="alert">
              <p className="error-sm">{error}</p>
              <button type="button" className="btn-secondary-sm" onClick={() => setRetry((value) => value + 1)}>Retry tools</button>
            </div>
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

function ConnectorCallbackRow({ callbackUrl }: { readonly callbackUrl: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable.
    }
  }

  return (
    <div className="field-group">
      <span className="field-label">Redirect URI</span>
      <div className="callback-copy-row">
        <code className="callback-uri mono">{callbackUrl}</code>
        <button type="button" className="btn-secondary-sm" onClick={() => void handleCopy()}>
          {copied ? <CheckIcon size={12} aria-hidden="true" /> : <CopyIcon size={12} aria-hidden="true" />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
    </div>
  );
}

function ConnectorTemplateConnectForm({
  template,
  alias,
  callbackUrl,
  busy,
  onAliasChange,
  onSubmit,
  onCancel,
  onNavigate,
  returnTo,
}: {
  readonly template: ConnectorTemplateInfo;
  readonly returnTo: string;
  readonly alias: string;
  readonly callbackUrl: string;
  readonly busy: boolean;
  readonly onAliasChange: (val: string) => void;
  readonly onSubmit: (payload: Record<string, unknown>) => Promise<void>;
  readonly onCancel?: () => void;
  readonly onNavigate?: (path: string) => void;
}) {
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [apiKey, setApiKey] = useState("");

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (template.kind === "apikey_api") {
      await onSubmit({
        kind: "apikey_api",
        templateId: template.id,
        apiKey: apiKey.trim(),
        sync: true,
        returnTo,
      });
      return;
    }
    await onSubmit({
      kind: "oauth_api",
      templateId: template.id,
      ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
      ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
      sync: true,
      returnTo,
    });
  }

  const needsManualOAuthClient =
    template.kind === "oauth_api" && !template.oauth?.hasBuiltInClient;

  return (
    <form className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
      <label className="field-group">
        <span className="field-label">Alias</span>
        <input
          className="field-input mono"
          type="text"
          required
          pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,62}"
          value={alias}
          onChange={(e) => onAliasChange(e.target.value)}
        />
      </label>

      {template.kind === "apikey_api" ? (
        <label className="field-group">
          <div className="headers-section-head">
            <span className="field-label">API key</span>
            {template.apiKey?.helpUrl ? (
              <a
                href={template.apiKey.helpUrl}
                target="_blank"
                rel="noreferrer"
                className="btn-ghost-sm"
              >
                <span>Get key</span>
                <ExternalLinkIcon size={11} aria-hidden="true" />
              </a>
            ) : null}
          </div>
          <input
            className="field-input mono"
            type="password"
            required
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={template.apiKey?.placeholder ?? "API token"}
            autoFocus
          />
        </label>
      ) : null}

      {template.access && template.oauth ? (
        <p className="field-hint">
          {template.access === "read" ? "Read-only access" : "Optional write access"}
          {": "}<code>{template.oauth.scopes.join(" ")}</code>
        </p>
      ) : null}

      {needsManualOAuthClient ? (
        <>
          <OAuthAppsHint onNavigate={onNavigate} />
          <label className="field-group">
            <div className="headers-section-head">
              <span className="field-label">OAuth Client ID</span>
              {template.oauth?.consoleUrl ? (
                <a
                  href={template.oauth.consoleUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="btn-ghost-sm"
                >
                  <span>Developer console</span>
                  <ExternalLinkIcon size={11} aria-hidden="true" />
                </a>
              ) : null}
            </div>
            <input
              className="field-input mono"
              type="text"
              required
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder="oauth-client-id"
              autoFocus
            />
          </label>
          <label className="field-group">
            <span className="field-label">Client secret (optional)</span>
            <input
              className="field-input mono"
              type="password"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder="Blank for public PKCE"
            />
          </label>
          <ConnectorCallbackRow callbackUrl={callbackUrl} />
        </>
      ) : null}

      <div className="add-profile-actions">
        {onCancel ? (
          <button type="button" className="btn-secondary-sm" onClick={onCancel}>
            Cancel
          </button>
        ) : null}
        <button type="submit" className="btn-primary" disabled={busy}>
          {busy
            ? "Connecting…"
            : template.kind === "oauth_api"
              ? `Sign in to ${template.title}`
              : `Connect ${template.title}`}
        </button>
      </div>
    </form>
  );
}

export function ServerDetailPage({
  app,
  allServerNames,
  callbackUrl,
  onClose,
  onRefresh,
  onNavigate,
  onSignedOut,
  onNotify,
}: ServerDetailPageProps) {
  const returnTo = serverDetailPath(app.id);
  const [toolsRevision, setToolsRevision] = useState(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [addingProfile, setAddingProfile] = useState(false);
  const [profileAlias, setProfileAlias] = useState("");
  const [clientCredServer, setClientCredServer] = useState<string | null>(null);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const navGuardRef = useRef(createOAuthNavigationGuard());
  const actionScopeRef = useRef(0);

  const appId = app.id;

  useEffect(() => {
    actionScopeRef.current += 1;
    navGuardRef.current.reset();
    setBusyAction(null);
    // A fresh instance of the same detail must not revive an abandoned action.
    return () => { actionScopeRef.current += 1; };
  }, [appId]);

  useEffect(() => {
    setError(null);
    setConfirmDelete(null);
    setAddingProfile(false);
    setClientCredServer(null);
    setClientId("");
    setClientSecret("");
    if (app) {
      setProfileAlias(suggestNextConnectionAlias(app.baseName, allServerNames));
    }
  }, [appId]);

  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) {
        navGuardRef.current.reset();
        setBusyAction(null);
      }
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  function finishOAuthAction(scope: number) {
    if (scope !== actionScopeRef.current) return;
    navGuardRef.current.finish();
    if (!navGuardRef.current.isLocked()) setBusyAction(null);
  }

  async function submitConnect(alias: string, payload: Record<string, unknown>) {
    if (!navGuardRef.current.tryBegin()) return;
    const scope = actionScopeRef.current;
    setError(null);
    setBusyAction(`connect:${alias}`);
    try {
      const res = await apiRequest<UpsertServerResponse>(
        "POST",
        `/api/servers/${encodeURIComponent(alias)}`,
        { ...payload, returnTo },
      );
      if (scope !== actionScopeRef.current) {
        await onRefresh();
        return;
      }
      if (res.status === "pending_auth" && res.signInUrl) {
        navGuardRef.current.markNavigating();
        window.location.assign(res.signInUrl);
        return;
      }
      if (res.status === "needs_client") {
        setClientCredServer(alias);
        setAddingProfile(false);
        return;
      }
      setAddingProfile(false);
      const nextToast =
        typeof res.server === "object" &&
        res.server !== null &&
        effectiveServerStatus(res.server, app?.curated) !== "ready"
          ? effectiveServerStatus(res.server, app?.curated) === "needs_api_key"
            ? `Added ${alias} — add an API key to finish connecting`
            : `Added ${alias} — sign in to finish connecting`
          : `Connected ${alias}`;
      await onRefresh(nextToast);
    } catch (err) {
      if (scope === actionScopeRef.current) setError(err instanceof Error ? err.message : "Failed to connect");
    } finally {
      finishOAuthAction(scope);
    }
  }

  function submitMcpProfile(e: FormEvent<HTMLFormElement>, alias: string, url: string) {
    e.preventDefault();
    if (!alias) return;
    const value = new FormData(e.currentTarget).get("apiKey");
    let authorization: string | undefined;
    if (typeof value === "string") {
      const key = value.trim().replace(/^Bearer(?:\s+|$)/i, "");
      if (!key || /\s/.test(key)) {
        setError("Enter a non-empty API key without spaces.");
        return;
      }
      authorization = `Bearer ${key}`;
    }
    void submitConnect(alias, {
      url, sync: true, returnTo,
      ...(authorization ? { headers: { Authorization: authorization } } : {}),
    });
  }

  async function handleSignIn(serverName: string) {
    if (!navGuardRef.current.tryBegin()) return;
    const scope = actionScopeRef.current;
    setError(null);
    setBusyAction(`signin:${serverName}`);
    try {
      const res = await apiRequest<{
        readonly status?: ServerInfo["status"];
        readonly signInUrl?: string | null;
      }>(
        "POST",
        `/api/servers/${encodeURIComponent(serverName)}/sign-in`,
        { returnTo },
      );
      if (scope !== actionScopeRef.current) {
        await onRefresh();
        return;
      }
      if (res.signInUrl) {
        navGuardRef.current.markNavigating();
        window.location.assign(res.signInUrl);
        return;
      }
      if (res.status === "needs_client") {
        setClientCredServer(serverName);
        await onRefresh();
        return;
      }
      await onRefresh(`Prepared sign-in for ${serverName}`);
    } catch (err) {
      if (scope === actionScopeRef.current) setError(err instanceof Error ? err.message : "Failed to start sign-in");
    } finally {
      finishOAuthAction(scope);
    }
  }

  async function handleSaveClient(e: FormEvent, serverName: string) {
    e.preventDefault();
    if (!navGuardRef.current.tryBegin()) return;
    const scope = actionScopeRef.current;
    setError(null);
    setBusyAction(`client:${serverName}`);
    try {
      const res = await apiRequest<UpsertServerResponse>(
        "POST",
        `/api/servers/${encodeURIComponent(serverName)}/oauth-client`,
        {
          clientId: clientId.trim(),
          ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
          returnTo,
        },
      );
      if (scope !== actionScopeRef.current) {
        await onRefresh();
        return;
      }
      if (res.signInUrl) {
        navGuardRef.current.markNavigating();
        window.location.assign(res.signInUrl);
        return;
      }
      setClientCredServer(null);
      await onRefresh(`Updated OAuth client for ${serverName}`);
    } catch (err) {
      if (scope === actionScopeRef.current) setError(err instanceof Error ? err.message : "Failed to save OAuth client");
    } finally {
      finishOAuthAction(scope);
    }
  }

  async function handleSync(serverName: string) {
    const scope = actionScopeRef.current;
    setError(null);
    setBusyAction(`sync:${serverName}`);
    try {
      const res = await apiRequest<{ failedServers?: readonly { server: string; error: string }[] }>("POST", "/api/sync");
      if (scope !== actionScopeRef.current) {
        await onRefresh();
        return;
      }
      setToolsRevision((value) => value + 1);
      const failures = res.failedServers ?? [];
      const targetFailure = failures.find((f) => f.server === serverName);
      if (failures.length > 0) {
        setError(targetFailure?.error ?? `Sync failed for ${failures.length} connection(s): ${failures.map((f) => f.server).join(", ")}`);
        await onRefresh();
      } else {
        await onRefresh("Synced all MCP tools");
      }
    } catch (err) {
      if (scope === actionScopeRef.current) setError(err instanceof Error ? err.message : "Sync failed");
    } finally {
      if (scope === actionScopeRef.current) setBusyAction(null);
    }
  }

  async function handleDisconnect(serverName: string) {
    const scope = actionScopeRef.current;
    setError(null);
    setBusyAction(`delete:${serverName}`);
    try {
      await apiRequest("DELETE", `/api/servers/${encodeURIComponent(serverName)}`);
      const isCurrent = scope === actionScopeRef.current;
      if (isCurrent) {
        setConfirmDelete(null);
        // Leave the removed detail before refreshing can unmount it. Never
        // postpone navigation until a refresh belonging to another page ends.
        if (app.connections.length === 1) onClose();
      }
      await onRefresh(isCurrent ? `Removed ${serverName}` : undefined);
    } catch (err) {
      if (scope === actionScopeRef.current) setError(err instanceof Error ? err.message : "Failed to disconnect");
    } finally {
      if (scope === actionScopeRef.current) setBusyAction(null);
    }
  }

  const iconColor = app.curated?.color ?? app.connectorTemplate?.color;
  const logoUrl = app.curated?.logoUrl ?? app.connectorTemplate?.logoUrl;

  return (
    <article className="server-detail-body">
            <header className="server-detail-header">
              <div className="server-detail-title-row">
                <AppLogo
                  curated={app.curated}
                  logoUrl={logoUrl}
                  fallbackColor={iconColor}
                  title={app.title}
                  size="lg"
                />
                <div>
                  <h1 className="server-detail-title">{app.title}</h1>
                  <p className="server-detail-url mono">{displayServerEndpoint(app.url)}</p>
                </div>
              </div>
            </header>
            <p className="server-detail-description">{app.description}</p>
            <div className="server-detail-sections">
              {error ? (
                <div className="alert-banner alert-error" role="alert">
                  {error}
                </div>
              ) : null}

              {app.connections.length === 0 ? (
                app.connectorTemplate ? (
                  <ConnectorTemplateConnectForm
                    template={app.connectorTemplate}
                    returnTo={returnTo}
                    alias={profileAlias}
                    callbackUrl={callbackUrl}
                    busy={busyAction !== null}
                    onAliasChange={setProfileAlias}
                    onNavigate={onNavigate}
                    onSubmit={(payload) =>
                      submitConnect(profileAlias.trim() || app.baseName, payload)
                    }
                  />
                ) : (
                  <div className="drawer-empty-connect">
                    {app.curated?.auth === "bearer" ? (
                      <form
                        className="form-stack"
                        onSubmit={(e) => submitMcpProfile(e, suggestNextConnectionAlias(app.baseName, allServerNames), app.url)}
                      >
                        <ApiKeyField autoFocus />
                        <button
                          type="submit"
                          className="btn-primary"
                          disabled={busyAction !== null}
                        >
                          {busyAction?.startsWith("connect:")
                            ? "Connecting…"
                            : `Connect ${app.title}`}
                        </button>
                      </form>
                    ) : (
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={busyAction !== null}
                        onClick={() =>
                          void submitConnect(
                            suggestNextConnectionAlias(app.baseName, allServerNames),
                            { url: app.url, sync: true, returnTo },
                          )
                        }
                      >
                        {busyAction?.startsWith("connect:")
                          ? "Connecting…"
                          : `Connect ${app.title}`}
                      </button>
                    )}
                  </div>
                )
              ) : (
                <div className="profiles-section">
                  <div className="section-head-row">
                    <h3 className="section-label">
                      {app.connections.every((srv) => effectiveServerStatus(srv, app.curated) === "ready")
                        ? `Connected (${app.connections.length})`
                        : `Connections (${app.connections.length})`}
                    </h3>
                  </div>

                  <div className="profiles-list">
                    {app.connections.map((srv) => {
                      const status = effectiveServerStatus(srv, app.curated);
                      const badge = formatServerStatusBadge(status);
                      const isConfirming = confirmDelete === srv.name;
                      const showClientForm =
                        clientCredServer === srv.name || status === "needs_client";
                      const canReconnect =
                        status !== "needs_api_key" &&
                        (Boolean(srv.hasOAuth) ||
                          srv.hasOAuthConfig ||
                          srv.curated?.auth === "oauth" ||
                          app.curated?.auth === "oauth" ||
                          srv.kind === "oauth_api");
                      const visibleError =
                        srv.lastError ??
                        (status === "needs_sign_in" && (srv.status === undefined || srv.status === "ready")
                          ? "OAuth sign-in is required before tools on this server can be used."
                          : null);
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
                              {status === "needs_sign_in" || canReconnect ? (
                                <button
                                  type="button"
                                  className="btn-primary-sm"
                                  disabled={busyAction !== null}
                                  onClick={() => void handleSignIn(srv.name)}
                                >
                                  <ExternalLinkIcon size={12} aria-hidden="true" />
                                  <span>
                                    {status === "needs_sign_in" ? "Sign in" : "Reconnect"}
                                  </span>
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="btn-secondary-sm"
                                disabled={busyAction !== null}
                                onClick={() => void handleSync(srv.name)}
                              >
                                <RefreshCwIcon
                                  size={12}
                                  aria-hidden="true"
                                  className={busyAction === `sync:${srv.name}` ? "spin" : undefined}
                                />
                                <span>{status === "error" && !canReconnect ? "Retry connection" : "Sync all tools"}</span>
                              </button>
                              {isConfirming ? (
                                <button
                                  type="button"
                                  className="btn-danger-sm"
                                  disabled={busyAction !== null}
                                  onClick={() => void handleDisconnect(srv.name)}
                                >
                                  {busyAction === `delete:${srv.name}` ? "Removing…" : "Confirm"}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn-ghost-danger-sm"
                                  disabled={busyAction !== null}
                                  onClick={() => setConfirmDelete(srv.name)}
                                >
                                  <Trash2Icon size={12} aria-hidden="true" />
                                  <span>Remove connection</span>
                                </button>
                              )}
                            </div>
                          </div>

                          {isConfirming ? (
                            <div className="alert-banner alert-error" role="alert">
                              <span>Remove {srv.name}? Its saved credentials and tools will be removed from mcpfs. Your upstream account is not deleted.</span>
                              <button type="button" className="btn-secondary-sm" disabled={busyAction !== null}
                                onClick={() => setConfirmDelete(null)}>Cancel</button>
                            </div>
                          ) : null}
                          <dl className="server-detail-facts">
                            <div><dt>Endpoint</dt><dd className="mono">{displayServerEndpoint(srv.url)}</dd></div>
                            <div><dt>Authentication</dt><dd>{srv.hasOAuth ? "OAuth connected" : srv.hasHeaders
                              ? "API key / headers configured" : srv.hasOAuthConfig ? "OAuth configured"
                              : app.curated?.auth === "instant" || srv.kind === "local" ? "Not required" : "Not configured"}</dd></div>
                            <div><dt>Transport</dt><dd>{srv.localConfig?.type ?? (srv.kind === "oauth_api" || srv.kind === "apikey_api" ? "HTTP API" : "MCP")}</dd></div>
                            {(srv.hosts ?? app.connectorTemplate?.hosts)?.length ? <div><dt>Allowed hosts</dt><dd>{(srv.hosts ?? app.connectorTemplate?.hosts)?.join(", ")}</dd></div> : null}
                            <div><dt>Updated</dt><dd>{srv.updatedAt}</dd></div>
                          </dl>
                          {visibleError ? <p className="error-sm" role="alert">{visibleError}</p> : null}

                          {status === "needs_api_key" ? (
                            <form className="form-stack" onSubmit={(e) => submitMcpProfile(e, srv.name, srv.url)}>
                              <ApiKeyField />
                              <button type="submit" className="btn-primary-sm" disabled={busyAction !== null}>
                                Save API key
                              </button>
                            </form>
                          ) : showClientForm ? (
                            <form
                              className="inline-client-form"
                              onSubmit={(e) => void handleSaveClient(e, srv.name)}
                            >
                              <OAuthAppsHint onNavigate={onNavigate} />
                              <input
                                className="field-input mono"
                                type="text"
                                required
                                placeholder="OAuth Client ID"
                                value={clientId}
                                onChange={(e) => setClientId(e.target.value)}
                              />
                              <input
                                className="field-input mono"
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

                          <ProfileToolsCollapsible refreshKey={`${srv.updatedAt}:${toolsRevision}`} server={srv} />
                          {status === "ready" ? (
                            <ProfileEventsCollapsible
                              server={srv}
                              onSignedOut={onSignedOut}
                              onNotify={onNotify}
                            />
                          ) : null}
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
                  onSubmit={(e) => void handleSaveClient(e, clientCredServer)}
                >
                  <p className="field-label">
                    OAuth client · <code className="mono">{clientCredServer}</code>
                  </p>
                  <OAuthAppsHint onNavigate={onNavigate} />
                  <input
                    className="field-input mono"
                    type="text"
                    required
                    placeholder="OAuth Client ID"
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                  />
                  <input
                    className="field-input mono"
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
                    app.connectorTemplate ? (
                      <ConnectorTemplateConnectForm
                        template={app.connectorTemplate}
                        returnTo={returnTo}
                        alias={profileAlias}
                        callbackUrl={callbackUrl}
                        busy={busyAction !== null}
                        onAliasChange={setProfileAlias}
                        onCancel={() => setAddingProfile(false)}
                        onNavigate={onNavigate}
                        onSubmit={(payload) =>
                          submitConnect(profileAlias.trim() || app.baseName, payload)
                        }
                      />
                    ) : (
                      <form
                        className="add-profile-form"
                        onSubmit={(e) => submitMcpProfile(e, profileAlias.trim(), app.url)}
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
                        {app.curated?.auth === "bearer" ? <ApiKeyField /> : null}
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
                    )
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
    </article>
  );
}
