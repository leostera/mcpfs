import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@ui-sdk/react/collapsible";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BellIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  Link2Icon,
  LockIcon,
  PencilIcon,
  PlugZapIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  ApiError,
  apiRequest,
  formatRelativeTime,
  type OAuthAppConnectionTarget,
  type OAuthAppConnectPayload,
  type OAuthAppConnectStartResponse,
  type OAuthAppDeleteResponse,
  type OAuthAppMutationResponse,
  type OAuthAppProviderKey,
  type OAuthAppProviderPreset,
  type OAuthAppRedirectUris,
  type OAuthAppView,
} from "../api";
import {
  connectorTemplatesSwrCache,
  oauthAppProvidersSwrCache,
  oauthAppsSwrCache,
} from "../cache-slots";
import { AppLogo } from "../components/AppLogo";
import { ServerEventsDialog } from "../components/ServerEventsSection";
import type { EventTargetOption } from "../events-setup-model";
import { createOAuthNavigationGuard } from "../oauth-navigation";
import {
  applyProviderPresetSelection,
  buildCreateOAuthAppPayload,
  buildUpdateOAuthAppPayload,
  createInitialOAuthAppForm,
  countOAuthAppConnections,
  findProviderPreset,
  formatOAuthAppConnectSummary,
  formatOAuthAppUsage,
  getOAuthAppDialogSessionKey,
  getOAuthProviderBrand,
  mergeProviderPresets,
  removeOAuthAppFromList,
  resolveOAuthRedirectUris,
  summarizeOAuthAppConnections,
  upsertOAuthAppInList,
  validateOAuthAppForm,
  type OAuthAppFormState,
} from "../oauth-apps-model";
import { useOAuthAppsPageSync } from "../use-oauth-apps-sync";
import { entityDetailPath, readEntityDetailId } from "../entity-routes";

interface OAuthAppsPageProps {
  readonly pathname?: string;
  readonly search?: string;
  readonly onNavigate?: (path: string, opts?: { readonly replace?: boolean }) => void;
  readonly onServersChanged?: () => void;
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
}

function ProviderBadgeIcon({
  provider,
  size = "md",
}: {
  readonly provider: string;
  readonly size?: "sm" | "md";
}) {
  const brand = getOAuthProviderBrand(provider);
  if (brand.key === "custom") {
    return (
      <span
        className={`app-icon-badge${size === "sm" ? " oauth-icon-sm" : ""}`}
        style={{ backgroundColor: brand.color, color: "#ffffff" }}
        aria-hidden="true"
      >
        <KeyRoundIcon size={size === "sm" ? 13 : 16} />
      </span>
    );
  }
  return (
    <span className={size === "sm" ? "oauth-icon-wrap-sm" : undefined}>
      <AppLogo
        logoUrl={brand.logoUrl}
        fallbackColor={brand.color}
        title={brand.label}
        size="md"
      />
    </span>
  );
}

export function OAuthAppListSummary({
  app,
  onNavigate,
}: {
  readonly app: OAuthAppView;
  readonly onNavigate?: OAuthAppsPageProps["onNavigate"];
}) {
  const counts = countOAuthAppConnections(app);
  const href = entityDetailPath("/oauth_apps", app.id);
  return (
    <a
      className="oauth-app-row entity-summary"
      href={href}
      onClick={(event) => {
        if (!onNavigate || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        onNavigate(href);
      }}
    >
      <div className="oauth-app-identity">
        <ProviderBadgeIcon provider={app.provider} />
        <div className="device-main">
          <div className="device-title-row">
            <span className="device-name">{app.name}</span>
            <span className="kind-badge">{getOAuthProviderBrand(app.provider).label}</span>
          </div>
          <div className="device-meta oauth-app-meta">
            <span className="oauth-client-id-wrap">
              <span>Client ID:</span>
              <code className="mono oauth-client-id" title={app.clientId}>{app.clientId}</code>
            </span>
          </div>
          <div className="entity-counts" aria-label="Connection summary">
            <span className="status-pill status-ok">{counts.connected} connected</span>
            <span className={counts.needsAttention ? "status-pill status-warn" : "muted-sm"}>{counts.needsAttention} need attention</span>
            <span className="muted-sm">{counts.notConnected} not connected</span>
          </div>
        </div>
        <ArrowRightIcon size={16} aria-hidden="true" />
      </div>
    </a>
  );
}

function CopyableCodeRow({
  label,
  value,
  onCopyError,
}: {
  readonly label: string;
  readonly value: string;
  readonly onCopyError?: () => void;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      onCopyError?.();
    }
  }

  return (
    <div className="oauth-uri-row">
      <span className="oauth-uri-label">{label}</span>
      <div className="callback-copy-row">
        <code className="callback-uri mono" title={value}>
          {value}
        </code>
        <button
          type="button"
          className="btn-secondary-sm"
          onClick={() => void handleCopy()}
        >
          {copied ? (
            <CheckIcon size={12} aria-hidden="true" />
          ) : (
            <CopyIcon size={12} aria-hidden="true" />
          )}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
    </div>
  );
}

function EndpointsCollapsible({
  authorizationEndpoint,
  tokenEndpoint,
  discoveryUrl,
  defaultOpen,
  label = "Endpoints",
}: {
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly discoveryUrl?: string | null;
  readonly defaultOpen: boolean;
  readonly label?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);

  if (!authorizationEndpoint && !tokenEndpoint && !discoveryUrl) return null;

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => setOpen(next)}
      className="oauth-endpoints-collapsible"
    >
      <CollapsibleTrigger className="oauth-endpoints-trigger">
        <span className="tools-trigger-label">
          <Link2Icon size={12} aria-hidden="true" />
          <span>{label}</span>
        </span>
        <ChevronDownIcon size={13} aria-hidden="true" className="tools-chevron" />
      </CollapsibleTrigger>
      <CollapsiblePanel className="tools-panel">
        <dl className="oauth-endpoints-list">
          {authorizationEndpoint ? (
            <div className="oauth-endpoint-item">
              <dt>Authorize</dt>
              <dd>
                <code className="mono">{authorizationEndpoint}</code>
              </dd>
            </div>
          ) : null}
          {tokenEndpoint ? (
            <div className="oauth-endpoint-item">
              <dt>Token</dt>
              <dd>
                <code className="mono">{tokenEndpoint}</code>
              </dd>
            </div>
          ) : null}
          {discoveryUrl ? (
            <div className="oauth-endpoint-item">
              <dt>Discovery</dt>
              <dd>
                <code className="mono">{discoveryUrl}</code>
              </dd>
            </div>
          ) : null}
        </dl>
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function OAuthAppTargetsList({
  appId,
  targets,
  label,
  connectingKey,
  disabled,
  onConnectTarget,
}: {
  readonly appId: string;
  readonly targets: readonly OAuthAppConnectionTarget[];
  readonly label: string;
  readonly connectingKey: string | null;
  readonly disabled: boolean;
  readonly onConnectTarget: (appId: string, serverName: string, targetKey: string) => void;
}) {
  return (
    <section className="oauth-targets-section detail-section" aria-label={label}>
      <h2 className="oauth-usage-label">{label}</h2>
      <div className="oauth-targets-list oauth-connection-rows">
        {targets.map((target) => {
          const targetKey = `${appId}:${target.serverName}`;
          const isConnectingTarget = connectingKey === targetKey;
          return (
            <div key={target.id} className="oauth-target-chip oauth-connection-row" data-status={target.status}>
              <span
                className={`oauth-target-dot oauth-target-dot-${target.status}`}
                aria-hidden="true"
              />
              <span className="oauth-target-label">{target.label}</span>
              {target.access === "write" ? <span className="oauth-target-kind">Write · opt-in</span> : null}
              {target.kind === "mcp" ? <span className="oauth-target-kind">MCP</span> : null}
              {!target.connected ? (
                <span className="oauth-target-state">
                  {target.pending ? "Pending" : target.status === "needs_sign_in" ? "Needs sign-in" : "Not connected"}
                </span>
              ) : null}
              {target.connected ? (
                <span className="oauth-target-state oauth-target-state-connected">
                  <CheckIcon size={11} aria-hidden="true" />
                  <span>Connected</span>
                </span>
              ) : target.connectable ? (
                <button
                  type="button"
                  className="oauth-target-connect-btn"
                  disabled={disabled}
                  onClick={() => onConnectTarget(appId, target.serverName, targetKey)}
                >
                  {isConnectingTarget
                    ? "Connecting…"
                    : target.pending
                      ? "Continue"
                      : target.status === "needs_sign_in"
                        ? "Reconnect"
                        : "Connect"}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function OAuthAppConnectionGroups({
  app,
  connectingKey,
  disabled,
  onConnectTarget,
}: {
  readonly app: OAuthAppView;
  readonly connectingKey: string | null;
  readonly disabled: boolean;
  readonly onConnectTarget: (appId: string, serverName: string, targetKey: string) => void;
}) {
  const connections = app.connections ?? [];
  if (connections.length === 0) {
    const usage = formatOAuthAppUsage(app.usage);
    return <p className="muted-sm">{usage ? `Used by: ${usage.summary}` : "No connectors or MCP servers using this app yet."}</p>;
  }
  const groups = [
    { label: "Read services", targets: connections.filter((target) => target.access === "read") },
    // Missing classification does not establish read-only access for remote MCP/custom services.
    { label: "Other services", targets: connections.filter((target) => target.access !== "read" && target.access !== "write") },
    { label: "Write services · opt-in", targets: connections.filter((target) => target.access === "write") },
  ];
  return (
    <div className="oauth-connection-groups">
      {groups.filter((group) => group.targets.length > 0).map((group) => (
        <OAuthAppTargetsList key={group.label} appId={app.id} label={group.label} targets={group.targets}
          connectingKey={connectingKey} disabled={disabled} onConnectTarget={onConnectTarget} />
      ))}
    </div>
  );
}

interface OAuthAppDialogProps {
  readonly open: boolean;
  readonly editingApp: OAuthAppView | null;
  readonly initialProvider: OAuthAppProviderKey;
  readonly presets: readonly OAuthAppProviderPreset[];
  readonly redirectUris: OAuthAppRedirectUris;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSaved: (app: OAuthAppView, isEdit: boolean) => void;
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
}

function OAuthAppDialog({
  open,
  editingApp,
  initialProvider,
  presets,
  redirectUris,
  onOpenChange,
  onSaved,
  onSignedOut,
  onNotify,
}: OAuthAppDialogProps) {
  const isEdit = editingApp !== null;
  const presetsRef = useRef(presets);
  presetsRef.current = presets;
  const providerBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [form, setForm] = useState<OAuthAppFormState>(() =>
    createInitialOAuthAppForm(editingApp, presets, initialProvider),
  );
  const [nameTouched, setNameTouched] = useState(isEdit);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Key initialization to (open, editingApp?.id, initialProvider) rather than
  // `presets` so background /api/oauth-apps/providers refreshes never wipe in-progress edits.
  const dialogSessionKey = getOAuthAppDialogSessionKey(open, editingApp, initialProvider);
  const lastSessionKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!dialogSessionKey) {
      lastSessionKeyRef.current = null;
      return;
    }
    if (lastSessionKeyRef.current === dialogSessionKey) return;
    lastSessionKeyRef.current = dialogSessionKey;
    setForm(createInitialOAuthAppForm(editingApp, presetsRef.current, initialProvider));
    setNameTouched(editingApp !== null);
    setFormError(null);
    setSaving(false);
  }, [dialogSessionKey, editingApp, initialProvider]);

  const selectedPreset = useMemo(
    () => findProviderPreset(presets, form.provider),
    [presets, form.provider],
  );
  const selectedBrand = getOAuthProviderBrand(form.provider);
  const isCustom = form.provider === "custom";
  const hasDiscovery = form.discoveryUrl.trim().length > 0;
  const hasAuth = form.authorizationEndpoint.trim().length > 0;
  const hasToken = form.tokenEndpoint.trim().length > 0;

  function handleSelectProvider(key: OAuthAppProviderKey) {
    if (isEdit) return;
    setForm((prev) => applyProviderPresetSelection(prev, key, presets, nameTouched));
    setFormError(null);
  }

  function handleProviderKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (isEdit || saving || presets.length === 0) return;
    let nextIndex: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIndex = (index + 1) % presets.length;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIndex = (index - 1 + presets.length) % presets.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = presets.length - 1;
    }
    if (nextIndex === null) return;
    const nextPreset = presets[nextIndex];
    if (!nextPreset) return;
    e.preventDefault();
    handleSelectProvider(nextPreset.key);
    providerBtnRefs.current[nextIndex]?.focus();
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const validationError = validateOAuthAppForm(form);
    if (validationError) {
      setFormError(validationError);
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      if (editingApp) {
        const payload = buildUpdateOAuthAppPayload(form);
        const res = await apiRequest<OAuthAppMutationResponse>(
          "PATCH",
          `/api/oauth-apps/${encodeURIComponent(editingApp.id)}`,
          payload,
        );
        onSaved(res.app, true);
        onOpenChange(false);
      } else {
        const payload = buildCreateOAuthAppPayload(form);
        const res = await apiRequest<OAuthAppMutationResponse>(
          "POST",
          "/api/oauth-apps",
          payload,
        );
        onSaved(res.app, false);
        onOpenChange(false);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onOpenChange(false);
        onSignedOut();
        return;
      }
      setFormError(err instanceof Error ? err.message : "Failed to save OAuth app");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content dialog-form dialog-wide">
        <div className="dialog-header">
          <div>
            <DialogTitle className="dialog-title">
              {isEdit ? `Edit ${editingApp.name}` : "Add OAuth app"}
            </DialogTitle>
            <DialogDescription className="dialog-desc">
              {isEdit
                ? "Update OAuth credentials. Leave the secret blank to keep the stored value."
                : "Register OAuth credentials once and reuse them across MCP servers and REST connectors."}
            </DialogDescription>
          </div>
          <DialogClose className="icon-btn" aria-label="Close" disabled={saving}>
            <XIcon size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        {formError ? (
          <div className="alert-banner alert-error" role="alert">
            <span>{formError}</span>
          </div>
        ) : null}

        <form className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
          <div className="field-group">
            <div className="headers-section-head">
              <span className="oauth-field-label-row">
                <span className="field-label">Provider</span>
                {isEdit ? <span className="kind-badge">Read-only</span> : null}
              </span>
              {selectedBrand.consoleUrl ? (
                <a
                  href={selectedBrand.consoleUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="btn-ghost-sm"
                >
                  <span>{selectedBrand.label} console</span>
                  <ExternalLinkIcon size={11} aria-hidden="true" />
                </a>
              ) : null}
            </div>
            <div
              className="oauth-provider-grid"
              role="radiogroup"
              aria-label="OAuth provider"
              aria-disabled={isEdit ? "true" : undefined}
            >
              {presets.map((preset, index) => {
                const selected = form.provider === preset.key;
                return (
                  <button
                    key={preset.key}
                    ref={(el) => {
                      providerBtnRefs.current[index] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-selected={selected ? "true" : undefined}
                    className="provider-option oauth-provider-option"
                    tabIndex={isEdit ? -1 : selected ? 0 : -1}
                    disabled={saving || isEdit}
                    onClick={() => handleSelectProvider(preset.key)}
                    onKeyDown={(e) => handleProviderKeyDown(e, index)}
                  >
                    <div className="oauth-provider-option-head">
                      <ProviderBadgeIcon provider={preset.key} size="sm" />
                      <span className="oauth-provider-option-label">{preset.label}</span>
                    </div>
                    {preset.envConfigured ? (
                      <span className="oauth-env-tag">Server default active</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
            <p className="field-hint">
              {isEdit
                ? "Provider cannot be changed after creation. Create a new OAuth app to use a different provider."
                : selectedBrand.hint}
            </p>
          </div>

          <div className="oauth-redirect-box">
            <div className="oauth-redirect-head">
              <span className="field-label">Redirect URIs</span>
              <span className="muted-sm">
                Add these callback URLs in your provider&apos;s OAuth app settings.
              </span>
            </div>
            <CopyableCodeRow
              label="REST connectors"
              value={redirectUris.connector}
              onCopyError={() => onNotify("Copy failed — select and copy manually")}
            />
            <CopyableCodeRow
              label="MCP servers"
              value={redirectUris.mcp}
              onCopyError={() => onNotify("Copy failed — select and copy manually")}
            />
          </div>

          <label className="field-group">
            <span className="field-label">Display name</span>
            <input
              className="field-input"
              type="text"
              required
              disabled={saving}
              value={form.name}
              onChange={(e) => {
                setNameTouched(true);
                setForm((prev) => ({ ...prev, name: e.target.value }));
              }}
              placeholder={isCustom ? "My OAuth App" : `${selectedBrand.label} Workspace`}
              autoFocus={!isEdit}
            />
          </label>

          <label className="field-group">
            <span className="field-label">Client ID</span>
            <input
              className="field-input mono"
              type="text"
              required
              disabled={saving}
              value={form.clientId}
              onChange={(e) => setForm((prev) => ({ ...prev, clientId: e.target.value }))}
              placeholder="oauth-client-id"
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <div className="field-group">
            <label className="field-group">
              <span className="field-label">Client secret (optional)</span>
              <input
                className="field-input mono"
                type="password"
                disabled={saving || form.clearClientSecret}
                value={form.clientSecret}
                onChange={(e) =>
                  setForm((prev) => ({
                    ...prev,
                    clientSecret: e.target.value,
                    clearClientSecret: false,
                  }))
                }
                placeholder={
                  form.clearClientSecret
                    ? "Stored secret will be removed on save"
                    : isEdit
                      ? "Leave blank to keep current"
                      : "Leave blank for public PKCE clients"
                }
                autoComplete="new-password"
              />
            </label>
            {isEdit && editingApp.hasClientSecret ? (
              <label className="oauth-clear-secret-toggle">
                <input
                  type="checkbox"
                  checked={form.clearClientSecret}
                  disabled={saving}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setForm((prev) => ({
                      ...prev,
                      clearClientSecret: checked,
                      clientSecret: checked ? "" : prev.clientSecret,
                    }));
                  }}
                />
                <span>Clear stored secret (switch to public PKCE client)</span>
              </label>
            ) : null}
            {isEdit ? (
              <span className="field-hint">
                {editingApp.hasClientSecret
                  ? form.clearClientSecret
                    ? "The stored client secret will be removed when you save."
                    : "A secret is currently stored. Leave blank to keep it unchanged."
                  : "No secret is stored. Enter one to switch to a confidential client."}
              </span>
            ) : null}
          </div>

          {isCustom ? (
            <>
              <label className="field-group">
                <span className="field-label">
                  Authorization endpoint{hasDiscovery && !hasToken ? " (optional)" : ""}
                </span>
                <input
                  className="field-input mono"
                  type="url"
                  required={!hasDiscovery || hasToken}
                  disabled={saving}
                  value={form.authorizationEndpoint}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, authorizationEndpoint: e.target.value }))
                  }
                  placeholder="https://auth.example.com/oauth/authorize"
                  spellCheck={false}
                />
              </label>

              <label className="field-group">
                <span className="field-label">
                  Token endpoint{hasDiscovery && !hasAuth ? " (optional)" : ""}
                </span>
                <input
                  className="field-input mono"
                  type="url"
                  required={!hasDiscovery || hasAuth}
                  disabled={saving}
                  value={form.tokenEndpoint}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, tokenEndpoint: e.target.value }))
                  }
                  placeholder="https://auth.example.com/oauth/token"
                  spellCheck={false}
                />
              </label>

              <label className="field-group">
                <span className="field-label">Discovery URL (optional)</span>
                <input
                  className="field-input mono"
                  type="url"
                  disabled={saving}
                  value={form.discoveryUrl}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, discoveryUrl: e.target.value }))
                  }
                  placeholder="https://auth.example.com/.well-known/openid-configuration"
                  spellCheck={false}
                />
                <span className="field-hint">
                  OpenID Connect or OAuth 2.0 metadata URL to resolve endpoints automatically.
                </span>
              </label>
            </>
          ) : selectedPreset ? (
            <EndpointsCollapsible
              key={selectedPreset.key}
              authorizationEndpoint={selectedPreset.authorizationEndpoint}
              tokenEndpoint={selectedPreset.tokenEndpoint}
              defaultOpen={false}
              label={`Prefilled ${selectedPreset.label} endpoints`}
            />
          ) : null}

          <div className="dialog-actions">
            <DialogClose className="btn-secondary" disabled={saving}>
              Cancel
            </DialogClose>
            <button type="submit" className="btn-primary" disabled={saving}>
              {saving ? "Saving…" : isEdit ? "Save changes" : "Add OAuth app"}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function OAuthAppsPage({
  pathname = "/oauth_apps",
  search = "",
  onNavigate,
  onServersChanged,
  onSignedOut,
  onNotify,
}: OAuthAppsPageProps) {
  const pathnameRef = useRef(pathname);
  const routeGenerationRef = useRef(0);
  if (pathnameRef.current !== pathname) {
    pathnameRef.current = pathname;
    routeGenerationRef.current += 1;
  }
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => { activeRef.current = false; };
  }, []);
  const detailId = readEntityDetailId(pathname, "/oauth_apps");
  const isDetail = pathname.replace(/\/+$/, "") !== "/oauth_apps";
  const {
    apps,
    setApps,
    providersResponse,
    loading,
    error,
    setError,
    connectSummary,
    loadData,
  } = useOAuthAppsPageSync({
    search,
    onSignedOut,
    ...(onServersChanged ? { onServersChanged } : {}),
    request: apiRequest,
    isUnauthorizedError: (err) => err instanceof ApiError && err.status === 401,
    appsCache: oauthAppsSwrCache,
    providersCache: oauthAppProvidersSwrCache,
    onClearConnectorCache: () => connectorTemplatesSwrCache.clear(),
  });
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingApp, setEditingApp] = useState<OAuthAppView | null>(null);
  const [initialProvider, setInitialProvider] = useState<OAuthAppProviderKey>("google");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [copiedClientId, setCopiedClientId] = useState<string | null>(null);
  const [recentlyAddedAppId, setRecentlyAddedAppId] = useState<string | null>(null);
  const [connectingKey, setConnectingKey] = useState<string | null>(null);
  const [eventsDialog, setEventsDialog] = useState<{
    readonly title: string;
    readonly targets: readonly EventTargetOption[];
    readonly initialServer?: string | null;
  } | null>(null);
  const navGuardRef = useRef(createOAuthNavigationGuard());

  const connectBanner = useMemo(
    () => (connectSummary ? formatOAuthAppConnectSummary(connectSummary, apps) : null),
    [connectSummary, apps],
  );
  const recentlyAddedApp = useMemo(
    () => (recentlyAddedAppId ? apps.find((item) => item.id === recentlyAddedAppId) ?? null : null),
    [apps, recentlyAddedAppId],
  );
  const recentlyAddedSummary = useMemo(
    () => (recentlyAddedApp ? summarizeOAuthAppConnections(recentlyAddedApp) : null),
    [recentlyAddedApp],
  );

  const presets = useMemo(
    () => mergeProviderPresets(providersResponse?.providers),
    [providersResponse],
  );

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const redirectUris = useMemo(
    () => resolveOAuthRedirectUris(providersResponse?.redirectUris, origin),
    [providersResponse, origin],
  );

  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) {
        navGuardRef.current.reset();
        setConnectingKey(null);
      }
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  useEffect(() => {
    if (!copiedClientId) return;
    const timer = window.setTimeout(() => setCopiedClientId(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedClientId]);

  function openAddDialog(provider: OAuthAppProviderKey = "google") {
    setEditingApp(null);
    setInitialProvider(provider);
    setDialogOpen(true);
  }

  function openEditDialog(app: OAuthAppView) {
    setEditingApp(app);
    setDialogOpen(true);
  }

  function handleSaved(savedApp: OAuthAppView, isEdit: boolean) {
    setApps((prev) => {
      const next = upsertOAuthAppInList(prev, savedApp);
      oauthAppsSwrCache.set(next);
      return next;
    });
    connectorTemplatesSwrCache.clear();
    if (!isEdit) {
      setRecentlyAddedAppId(savedApp.id);
    }
    onNotify(isEdit ? `Updated ${savedApp.name}` : `Saved ${savedApp.name}`);
    void loadData();
  }

  async function startConnect(
    appId: string,
    targets?: readonly string[],
    keyOverride?: string,
  ) {
    if (!navGuardRef.current.tryBegin()) return;
    const activeKey = keyOverride ?? (targets && targets.length === 1 ? `${appId}:${targets[0]}` : appId);
    setConnectingKey(activeKey);
    setError(null);
    const generation = routeGenerationRef.current;
    const isCurrentRoute = () => activeRef.current && routeGenerationRef.current === generation;
    try {
      const payload: OAuthAppConnectPayload = {
        ...(targets && targets.length > 0 ? { targets } : {}),
        returnTo: isDetail ? entityDetailPath("/oauth_apps", appId) : "/oauth_apps",
      };
      const res = await apiRequest<OAuthAppConnectStartResponse>(
        "POST",
        `/api/oauth-apps/${encodeURIComponent(appId)}/connect`,
        payload,
      );
      // Navigating away cancels the UI handoff, not the pending server-side flow.
      if (!isCurrentRoute()) return;
      if (res.status === "already_connected") {
        onNotify(`No new connections needed for ${res.appName}`);
        void loadData();
        onServersChanged?.();
        return;
      }
      if (res.signInUrl) {
        navGuardRef.current.markNavigating();
        window.location.assign(res.signInUrl);
        return;
      }
      setError("Could not start OAuth sign-in flow for this app.");
    } catch (err) {
      if (!isCurrentRoute()) return;
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to start OAuth connection flow");
    } finally {
      navGuardRef.current.finish();
      if (!navGuardRef.current.isLocked()) {
        setConnectingKey(null);
      }
    }
  }

  async function handleDelete(app: OAuthAppView) {
    setDeletingId(app.id);
    setError(null);
    const generation = routeGenerationRef.current;
    try {
      await apiRequest<OAuthAppDeleteResponse>(
        "DELETE",
        `/api/oauth-apps/${encodeURIComponent(app.id)}`,
      );
      setApps((prev) => {
        const next = removeOAuthAppFromList(prev, app.id);
        oauthAppsSwrCache.set(next);
        return next;
      });
      if (recentlyAddedAppId === app.id) {
        setRecentlyAddedAppId(null);
      }
      connectorTemplatesSwrCache.clear();
      setConfirmDeleteId(null);
      if (activeRef.current && readEntityDetailId(pathnameRef.current, "/oauth_apps") === app.id) {
        onNavigate?.("/oauth_apps", { replace: true });
      }
      onNotify(`Deleted ${app.name}`);
      void loadData();
    } catch (err) {
      if (!activeRef.current || routeGenerationRef.current !== generation) return;
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to delete OAuth app");
    } finally {
      setDeletingId(null);
    }
  }

  function openEventsForApp(app: OAuthAppView, initialServer?: string) {
    const conn = summarizeOAuthAppConnections(app);
    const connectedTargets: EventTargetOption[] = conn.connected.map((t) => ({
      serverName: t.serverName,
      label: t.label,
    }));
    if (connectedTargets.length === 0) return;
    setEventsDialog({
      title: `Events · ${app.name}`,
      targets: connectedTargets,
      initialServer: initialServer ?? connectedTargets[0]?.serverName ?? null,
    });
  }

  function openEventsForConnectSummary() {
    if (!connectSummary || connectSummary.done.length === 0) return;
    const matchedApp = apps.find((item) => item.id === connectSummary.appId);
    const labelByServer = new Map(
      (matchedApp?.connections ?? []).map((c) => [c.serverName, c.label]),
    );
    const targets: EventTargetOption[] = connectSummary.done.map((serverName) => ({
      serverName,
      label: labelByServer.get(serverName) ?? serverName,
    }));
    setEventsDialog({
      title: matchedApp ? `Set up events · ${matchedApp.name}` : "Set up events",
      targets,
      initialServer: targets[0]?.serverName ?? null,
    });
  }

  async function handleCopyClientId(app: OAuthAppView) {
    try {
      await navigator.clipboard.writeText(app.clientId);
      setCopiedClientId(app.id);
    } catch {
      onNotify("Copy failed — select and copy manually");
    }
  }

  const quickStartProviders: readonly OAuthAppProviderKey[] = [
    "google",
    "github",
    "slack",
    "custom",
  ];
  const isAnyConnecting = connectingKey !== null;
  const detailApp = detailId ? apps.find((app) => app.id === detailId) : undefined;

  return (
    <section className={`page-container${isDetail ? " detail-page" : ""}`} aria-label="OAuth Apps">
      {isDetail ? (
        <a href="/oauth_apps" className="detail-back" onClick={(event) => {
          if (!onNavigate || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          onNavigate("/oauth_apps");
        }}><ArrowLeftIcon size={16} aria-hidden="true" /> OAuth Apps</a>
      ) : null}
      <div className="page-head detail-header">
        <div>
          <h1 className="page-title">{isDetail ? detailApp?.name ?? "OAuth app" : "OAuth Apps"}</h1>
          <p className="page-sub">
            {isDetail ? "Manage connections, credentials, and events for this app." : "Register once per provider. Open an app to manage its connections."}
          </p>
        </div>
        <div className="page-head-actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={loading || isAnyConnecting}
            onClick={() => void loadData()}
          >
            <RefreshCwIcon
              size={13}
              aria-hidden="true"
              className={loading ? "spin" : undefined}
            />
            <span>Refresh</span>
          </button>
          {!isDetail ? <button
            type="button"
            className="btn-primary"
            disabled={isAnyConnecting}
            onClick={() => openAddDialog("google")}
          >
            <PlusIcon size={14} aria-hidden="true" />
            <span>Add OAuth app</span>
          </button> : null}
        </div>
      </div>

      {connectBanner && connectSummary ? (
        <div
          className={`alert-banner ${connectBanner.tone === "ok" ? "alert-ok" : "alert-error"} oauth-connect-banner`}
          role={connectBanner.tone === "error" ? "alert" : "status"}
        >
          <div className="oauth-connect-banner-copy">
            <span>{connectBanner.headline}</span>
            {connectBanner.detail ? (
              <span className="oauth-connect-banner-detail">{connectBanner.detail}</span>
            ) : null}
          </div>
          <div className="oauth-alert-actions">
            {connectSummary.done.length > 0 ? (
              <button
                type="button"
                className="btn-secondary-sm"
                disabled={isAnyConnecting}
                onClick={openEventsForConnectSummary}
              >
                <BellIcon size={12} aria-hidden="true" />
                <span>Set up events</span>
              </button>
            ) : null}
            {connectBanner.retryLabel && connectSummary.retryTargets.length > 0 ? (
              <button
                type="button"
                className="btn-primary-sm"
                disabled={isAnyConnecting}
                onClick={() =>
                  void startConnect(
                    connectSummary.appId,
                    connectSummary.retryTargets,
                    `retry:${connectSummary.appId}`,
                  )
                }
              >
                <PlugZapIcon size={12} aria-hidden="true" />
                <span>
                  {connectingKey === `retry:${connectSummary.appId}`
                    ? "Connecting…"
                    : connectBanner.retryLabel}
                </span>
              </button>
            ) : null}
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss connect summary"
              onClick={() => onNavigate?.(detailId ? entityDetailPath("/oauth_apps", detailId) : "/oauth_apps", { replace: true })}
            >
              <XIcon size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}

      {recentlyAddedApp && (!isDetail || detailId === recentlyAddedApp.id) &&
      recentlyAddedSummary &&
      recentlyAddedSummary.defaultTargets.length > 0 &&
      recentlyAddedSummary.primaryActionLabel ? (
        <div className="alert-banner alert-ok oauth-just-added-banner" role="status">
          <div className="oauth-connect-banner-copy">
            <span>
              Saved <strong>{recentlyAddedApp.name}</strong> — ready to connect{" "}
              {recentlyAddedSummary.defaultTargets.map((t) => t.label).join(", ")}.
            </span>
          </div>
          <div className="oauth-alert-actions">
            <button
              type="button"
              className="btn-primary-sm"
              disabled={isAnyConnecting}
              onClick={() =>
                void startConnect(
                  recentlyAddedApp.id,
                  undefined,
                  `just-added:${recentlyAddedApp.id}`,
                )
              }
            >
              <PlugZapIcon size={12} aria-hidden="true" />
              <span>
                {connectingKey === `just-added:${recentlyAddedApp.id}`
                  ? "Connecting…"
                  : recentlyAddedSummary.primaryActionLabel}
              </span>
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss"
              onClick={() => setRecentlyAddedAppId(null)}
            >
              <XIcon size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="alert-banner alert-error" role="alert">
          <span>{error}</span>
          <div className="oauth-alert-actions">
            <button
              type="button"
              className="btn-secondary-sm"
              disabled={loading}
              onClick={() => void loadData()}
            >
              Retry
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss error"
              onClick={() => setError(null)}
            >
              <XIcon size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}

      {isDetail && !loading && !detailApp && !error ? (
        <div className="empty-state list-surface" role="status">
          <h2 className="empty-title">OAuth app not found</h2>
          <p className="muted-sm">It may have been deleted. Return to OAuth Apps to choose another app.</p>
        </div>
      ) : loading && apps.length === 0 ? (
        <div className="list-surface" aria-busy="true">
          {Array.from({ length: 3 }, (_, i) => (
            <div key={i} className="list-row skeleton-row" />
          ))}
        </div>
      ) : apps.length === 0 && !error ? (
        <div className="list-surface">
          <div className="empty-state oauth-empty-state">
            <span className="oauth-empty-icon" aria-hidden="true">
              <KeyRoundIcon size={20} />
            </span>
            <h2 className="empty-title">No OAuth apps yet</h2>
            <p className="oauth-empty-desc">
              Register one OAuth app per provider (for example, Google) once and reuse it across
              all your MCP servers and REST connectors instead of entering a client ID and secret
              for each service.
            </p>
            <div className="empty-actions">
              <button
                type="button"
                className="btn-primary"
                onClick={() => openAddDialog("google")}
              >
                <PlusIcon size={14} aria-hidden="true" />
                <span>Add OAuth app</span>
              </button>
            </div>
            <div className="oauth-quickstart-row" aria-label="Quick start providers">
              {quickStartProviders.map((providerKey) => {
                const brand = getOAuthProviderBrand(providerKey);
                return (
                  <button
                    key={providerKey}
                    type="button"
                    className="btn-secondary-sm oauth-quickstart-btn"
                    onClick={() => openAddDialog(providerKey)}
                  >
                    <ProviderBadgeIcon provider={providerKey} size="sm" />
                    <span>Add {brand.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : apps.length > 0 ? (
        <div className={isDetail ? "list-surface" : "list-surface entity-list"}>
          {(isDetail ? (detailApp ? [detailApp] : []) : apps).map((app) => {
            if (!isDetail) return <OAuthAppListSummary key={app.id} app={app} onNavigate={onNavigate} />;
            const brand = getOAuthProviderBrand(app.provider);
            const connSummary = summarizeOAuthAppConnections(app);
            const batchActionLabel = connSummary.defaultTargets.every((target) => target.access === "read")
              ? "Connect all read services"
              : "Connect available services";
            const isConfirmingDelete = confirmDeleteId === app.id;
            const isDeleting = deletingId === app.id;
            const isConnectingApp = connectingKey === app.id;
            const isJustAdded = recentlyAddedAppId === app.id;

            return (
              <article
                key={app.id}
                className="oauth-app-row"
                data-just-added={isJustAdded ? "true" : undefined}
              >
                <div className="oauth-app-top">
                  <div className="oauth-app-identity">
                    <ProviderBadgeIcon provider={app.provider} />
                    <div className="device-main">
                      <div className="device-title-row">
                        <span className="kind-badge">{brand.label}</span>
                        {app.hasClientSecret ? (
                          <span className="status-pill status-ok oauth-secret-pill">
                            <LockIcon size={11} aria-hidden="true" />
                            <span>Secret stored</span>
                          </span>
                        ) : (
                          <span className="kind-badge">Public client</span>
                        )}
                      </div>

                      <div className="device-meta oauth-app-meta">
                        <span className="oauth-client-id-wrap">
                          <span>Client ID:</span>
                          <code className="mono oauth-client-id" title={app.clientId}>
                            {app.clientId}
                          </code>
                          <button
                            type="button"
                            className="icon-btn oauth-copy-inline"
                            aria-label={`Copy client ID for ${app.name}`}
                            onClick={() => void handleCopyClientId(app)}
                          >
                            {copiedClientId === app.id ? (
                              <CheckIcon size={12} aria-hidden="true" />
                            ) : (
                              <CopyIcon size={12} aria-hidden="true" />
                            )}
                          </button>
                        </span>
                        <span title={app.updatedAt}>
                          Updated {formatRelativeTime(app.updatedAt)}
                        </span>
                      </div>

                    </div>
                  </div>

                  <div className="oauth-app-actions">
                    {isConfirmingDelete ? (
                      <div className="repo-delete-confirm">
                        <p className="muted-sm">Delete {app.name} and its stored OAuth credentials?</p>
                        <button
                          type="button"
                          className="btn-danger-sm"
                          disabled={isDeleting}
                          onClick={() => void handleDelete(app)}
                        >
                          {isDeleting ? "Deleting…" : "Confirm delete"}
                        </button>
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <>
                        {connSummary.primaryActionLabel ? (
                          <button
                            type="button"
                            className="btn-primary-sm"
                            disabled={deletingId !== null || isAnyConnecting}
                            onClick={() => void startConnect(app.id, connSummary.defaultTargets.map((target) => target.serverName), app.id)}
                          >
                            <PlugZapIcon size={12} aria-hidden="true" />
                            <span>
                              {isConnectingApp ? "Connecting…" : batchActionLabel}
                            </span>
                          </button>
                        ) : connSummary.allConnected ? (
                          <span className="status-pill status-ok oauth-all-connected-pill">
                            <CheckCircle2Icon size={12} aria-hidden="true" />
                            <span>All connected</span>
                          </span>
                        ) : null}
                        {connSummary.connected.length > 0 ? (
                          <button
                            type="button"
                            className="btn-secondary-sm"
                            disabled={deletingId !== null || isAnyConnecting}
                            onClick={() => openEventsForApp(app)}
                          >
                            <BellIcon size={12} aria-hidden="true" />
                            <span>Events</span>
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          disabled={deletingId !== null || isAnyConnecting}
                          onClick={() => openEditDialog(app)}
                        >
                          <PencilIcon size={12} aria-hidden="true" />
                          <span>Edit</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost-danger-sm"
                          disabled={deletingId !== null || isAnyConnecting}
                          onClick={() => setConfirmDeleteId(app.id)}
                        >
                          <Trash2Icon size={12} aria-hidden="true" />
                          <span>Delete</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <OAuthAppConnectionGroups app={app} connectingKey={connectingKey}
                  disabled={isAnyConnecting || deletingId !== null}
                  onConnectTarget={(id, serverName, targetKey) => void startConnect(id, [serverName], targetKey)} />

                <EndpointsCollapsible
                  authorizationEndpoint={app.authorizationEndpoint}
                  tokenEndpoint={app.tokenEndpoint}
                  discoveryUrl={app.discoveryUrl}
                  defaultOpen={app.provider === "custom"}
                />
              </article>
            );
          })}
        </div>
      ) : null}

      <OAuthAppDialog
        open={dialogOpen}
        editingApp={editingApp}
        initialProvider={initialProvider}
        presets={presets}
        redirectUris={redirectUris}
        onOpenChange={setDialogOpen}
        onSaved={handleSaved}
        onSignedOut={onSignedOut}
        onNotify={onNotify}
      />

      <ServerEventsDialog
        open={eventsDialog !== null}
        title={eventsDialog?.title ?? "Set up events"}
        targets={eventsDialog?.targets ?? []}
        initialServer={eventsDialog?.initialServer ?? null}
        onOpenChange={(next) => {
          if (!next) setEventsDialog(null);
        }}
        onSignedOut={onSignedOut}
        onNotify={onNotify}
      />
    </section>
  );
}
