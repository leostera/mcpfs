import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { CheckIcon, CopyIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { apiRequest, type UpsertServerResponse } from "../api";
import { createOAuthNavigationGuard } from "../oauth-navigation";
import { effectiveServerStatus } from "../server-status";
import { OAuthAppsHint } from "./OAuthAppsHint";

type AddMode = "mcp" | "oauth_api" | "apikey_api";

interface HeaderPair {
  readonly id: string;
  readonly key: string;
  readonly value: string;
}

function updateHeaderPair(
  list: readonly HeaderPair[],
  id: string,
  field: "key" | "value",
  val: string,
): HeaderPair[] {
  return list.map((h) => (h.id === id ? { ...h, [field]: val } : h));
}

function removeHeaderPair(list: readonly HeaderPair[], id: string): HeaderPair[] {
  return list.filter((h) => h.id !== id);
}

function parseExtraHosts(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((h) => h.trim())
    .filter(Boolean);
}

function HeaderPairRow({
  pair,
  onChangeField,
  onRemove,
}: {
  readonly pair: HeaderPair;
  readonly onChangeField: (id: string, field: "key" | "value", value: string) => void;
  readonly onRemove: (id: string) => void;
}) {
  return (
    <div className="header-row">
      <input
        className="field-input mono"
        type="text"
        placeholder="Authorization"
        aria-label="Header name"
        value={pair.key}
        onChange={(e) => onChangeField(pair.id, "key", e.target.value)}
      />
      <input
        className="field-input mono"
        type="password"
        placeholder="Bearer …"
        aria-label="Header value"
        value={pair.value}
        onChange={(e) => onChangeField(pair.id, "value", e.target.value)}
      />
      <button
        type="button"
        className="icon-btn"
        aria-label="Remove header"
        onClick={() => onRemove(pair.id)}
      >
        <Trash2Icon size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

function CallbackUriField({ callbackUrl }: { readonly callbackUrl: string }) {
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
        <button
          type="button"
          className="btn-secondary-sm"
          onClick={() => void handleCopy()}
        >
          {copied ? <CheckIcon size={12} aria-hidden="true" /> : <CopyIcon size={12} aria-hidden="true" />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
    </div>
  );
}

interface AddCustomMcpDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAdded: (message: string) => Promise<void>;
  readonly onNavigate?: (path: string) => void;
}

export function AddCustomMcpDialog({
  open,
  onOpenChange,
  onAdded,
  onNavigate,
}: AddCustomMcpDialogProps) {
  const [mode, setMode] = useState<AddMode>("mcp");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [headers, setHeaders] = useState<HeaderPair[]>([]);

  // OAuth API fields
  const [authorizeUrl, setAuthorizeUrl] = useState("");
  const [tokenUrl, setTokenUrl] = useState("");
  const [scopes, setScopes] = useState("");
  const [extraHosts, setExtraHosts] = useState("");
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");

  // API Key fields
  const [authHeaderName, setAuthHeaderName] = useState("Authorization");
  const [authHeaderPrefix, setAuthHeaderPrefix] = useState("Bearer ");
  const [apiKey, setApiKey] = useState("");

  // Shared dialog state
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsClientServer, setNeedsClientServer] = useState<string | null>(null);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const navGuardRef = useRef(createOAuthNavigationGuard());

  const callbackUrl =
    typeof window !== "undefined" ? `${window.location.origin}/api/auth/connector/callback` : "/api/auth/connector/callback";

  useEffect(() => {
    if (!open) {
      navGuardRef.current.reset();
      setBusy(false);
      setError(null);
      setNeedsClientServer(null);
      setClientId("");
      setClientSecret("");
    }
  }, [open]);

  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) {
        navGuardRef.current.reset();
        setBusy(false);
      }
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  function handleChangeHeaderField(id: string, field: "key" | "value", val: string) {
    setHeaders((prev) => updateHeaderPair(prev, id, field, val));
  }

  function handleRemoveHeader(id: string) {
    setHeaders((prev) => removeHeaderPair(prev, id));
  }

  function resetFields() {
    setName("");
    setUrl("");
    setHeaders([]);
    setAuthorizeUrl("");
    setTokenUrl("");
    setScopes("");
    setExtraHosts("");
    setOauthClientId("");
    setOauthClientSecret("");
    setAuthHeaderName("Authorization");
    setAuthHeaderPrefix("Bearer ");
    setApiKey("");
  }

  function buildPayload(): Record<string, unknown> {
    if (mode === "mcp") {
      const headerMap: Record<string, string> = {};
      for (const pair of headers) {
        const k = pair.key.trim();
        const v = pair.value.trim();
        if (k && v) headerMap[k] = v;
      }
      return {
        kind: "mcp",
        url: url.trim(),
        ...(Object.keys(headerMap).length > 0 ? { headers: headerMap } : {}),
        sync: true,
        returnTo: "/mcp_servers",
      };
    }

    const hosts = parseExtraHosts(extraHosts);
    if (mode === "oauth_api") {
      return {
        kind: "oauth_api",
        apiOrigin: url.trim(),
        authorizeUrl: authorizeUrl.trim(),
        tokenUrl: tokenUrl.trim(),
        ...(oauthClientId.trim() ? { clientId: oauthClientId.trim() } : {}),
        ...(oauthClientSecret.trim() ? { clientSecret: oauthClientSecret.trim() } : {}),
        ...(scopes.trim() ? { scopes: scopes.trim() } : {}),
        ...(hosts.length > 0 ? { hosts } : {}),
        sync: true,
        returnTo: "/mcp_servers",
      };
    }

    return {
      kind: "apikey_api",
      apiOrigin: url.trim(),
      authHeaderName: authHeaderName.trim() || "Authorization",
      authHeaderPrefix,
      apiKey: apiKey.trim(),
      ...(hosts.length > 0 ? { hosts } : {}),
      sync: true,
      returnTo: "/mcp_servers",
    };
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!navGuardRef.current.tryBegin()) return;
    setError(null);
    const cleanName = name.trim();
    if (!cleanName || !url.trim()) {
      navGuardRef.current.finish();
      setError("Alias and URL are required.");
      return;
    }

    setBusy(true);
    try {
      const res = await apiRequest<UpsertServerResponse>(
        "POST",
        `/api/servers/${encodeURIComponent(cleanName)}`,
        buildPayload(),
      );
      if (res.status === "pending_auth" && res.signInUrl) {
        navGuardRef.current.markNavigating();
        window.location.assign(res.signInUrl);
        return;
      }
      if (res.status === "needs_client") {
        setNeedsClientServer(cleanName);
        return;
      }
      resetFields();
      onOpenChange(false);
      const nextToast =
        typeof res.server === "object" &&
        res.server !== null &&
        effectiveServerStatus(res.server) !== "ready"
          ? `Added ${cleanName} — sign in to finish connecting`
          : `Connected ${cleanName}`;
      await onAdded(nextToast);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to connect");
    } finally {
      navGuardRef.current.finish();
      if (!navGuardRef.current.isLocked()) {
        setBusy(false);
      }
    }
  }

  async function handleClientSubmit(e: FormEvent) {
    e.preventDefault();
    if (!needsClientServer) return;
    if (!navGuardRef.current.tryBegin()) return;
    setError(null);
    setBusy(true);
    try {
      const res = await apiRequest<UpsertServerResponse>(
        "POST",
        `/api/servers/${encodeURIComponent(needsClientServer)}/oauth-client`,
        {
          clientId: clientId.trim(),
          ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
          returnTo: "/mcp_servers",
        },
      );
      if (res.signInUrl) {
        navGuardRef.current.markNavigating();
        window.location.assign(res.signInUrl);
        return;
      }
      onOpenChange(false);
      await onAdded(`Saved OAuth client for ${needsClientServer}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save OAuth client");
    } finally {
      navGuardRef.current.finish();
      if (!navGuardRef.current.isLocked()) {
        setBusy(false);
      }
    }
  }

  const modeTabs: ReadonlyArray<{ readonly id: AddMode; readonly label: string }> = [
    { id: "mcp", label: "Remote MCP" },
    { id: "oauth_api", label: "OAuth API" },
    { id: "apikey_api", label: "API Key" },
  ];

  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content dialog-form">
        <div className="dialog-header">
          <div>
            <DialogTitle className="dialog-title">
              {needsClientServer ? `OAuth client · ${needsClientServer}` : "Add connection"}
            </DialogTitle>
            <DialogDescription className="sr-only">
              {needsClientServer
                ? "Enter OAuth client credentials"
                : "Connect a remote MCP server, OAuth REST API, or API-key service"}
            </DialogDescription>
          </div>
          <DialogClose className="icon-btn" aria-label="Close">
            <XIcon size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        {error ? (
          <div className="alert-banner alert-error" role="alert">
            {error}
          </div>
        ) : null}

        {needsClientServer ? (
          <form className="form-stack" onSubmit={handleClientSubmit}>
            <OAuthAppsHint
              onNavigate={onNavigate}
              onBeforeNavigate={() => onOpenChange(false)}
            />
            <label className="field-group">
              <span className="field-label">Client ID</span>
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
              <span className="field-label">Client secret</span>
              <input
                className="field-input mono"
                type="password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder="Public PKCE client if blank"
              />
            </label>
            <div className="dialog-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setNeedsClientServer(null)}
              >
                Back
              </button>
              <button type="submit" className="btn-primary" disabled={busy}>
                {busy ? "Continuing…" : "Save & sign in"}
              </button>
            </div>
          </form>
        ) : (
          <form className="form-stack" onSubmit={handleSubmit}>
            <div className="segmented dialog-mode-tabs" role="tablist" aria-label="Connection type">
              {modeTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={mode === tab.id}
                  data-active={mode === tab.id ? "true" : undefined}
                  className="segmented-btn"
                  onClick={() => {
                    setMode(tab.id);
                    setError(null);
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <label className="field-group">
              <span className="field-label">Alias</span>
              <input
                className="field-input mono"
                type="text"
                required
                pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,62}"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={mode === "mcp" ? "my-server" : "my-api"}
                autoFocus
              />
            </label>

            <label className="field-group">
              <span className="field-label">
                {mode === "mcp" ? "MCP endpoint URL" : "API origin"}
              </span>
              {mode === "mcp" ? (
                <input
                  className="field-input mono"
                  type="url"
                  required
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://mcp.example.com/mcp"
                />
              ) : (
                <input
                  className="field-input mono"
                  type="url"
                  required
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://api.example.com"
                />
              )}
            </label>

            {mode === "mcp" ? (
              <div className="headers-section">
                <div className="headers-section-head">
                  <span className="field-label">Headers</span>
                  <button
                    type="button"
                    className="btn-ghost-sm"
                    onClick={() =>
                      setHeaders((prev) => [
                        ...prev,
                        { id: crypto.randomUUID(), key: "", value: "" },
                      ])
                    }
                  >
                    <PlusIcon size={13} aria-hidden="true" />
                    <span>Add header</span>
                  </button>
                </div>
                {headers.length > 0 ? (
                  <div className="headers-list">
                    {headers.map((pair) => (
                      <HeaderPairRow
                        key={pair.id}
                        pair={pair}
                        onChangeField={handleChangeHeaderField}
                        onRemove={handleRemoveHeader}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {mode === "oauth_api" ? (
              <>
                <OAuthAppsHint
                  onNavigate={onNavigate}
                  onBeforeNavigate={() => onOpenChange(false)}
                />
                <label className="field-group">
                  <span className="field-label">Authorize URL</span>
                  <input
                    className="field-input mono"
                    type="url"
                    required
                    value={authorizeUrl}
                    onChange={(e) => setAuthorizeUrl(e.target.value)}
                    placeholder="https://auth.example.com/oauth/authorize"
                  />
                </label>
                <label className="field-group">
                  <span className="field-label">Token URL</span>
                  <input
                    className="field-input mono"
                    type="url"
                    required
                    value={tokenUrl}
                    onChange={(e) => setTokenUrl(e.target.value)}
                    placeholder="https://auth.example.com/oauth/token"
                  />
                </label>
                <label className="field-group">
                  <span className="field-label">Client ID</span>
                  <input
                    className="field-input mono"
                    type="text"
                    required
                    value={oauthClientId}
                    onChange={(e) => setOauthClientId(e.target.value)}
                    placeholder="oauth-client-id"
                  />
                </label>
                <label className="field-group">
                  <span className="field-label">Client secret (optional)</span>
                  <input
                    className="field-input mono"
                    type="password"
                    value={oauthClientSecret}
                    onChange={(e) => setOauthClientSecret(e.target.value)}
                    placeholder="Blank for public PKCE"
                  />
                </label>
                <label className="field-group">
                  <span className="field-label">Scopes</span>
                  <input
                    className="field-input mono"
                    type="text"
                    value={scopes}
                    onChange={(e) => setScopes(e.target.value)}
                    placeholder="read write"
                  />
                </label>
                <label className="field-group">
                  <span className="field-label">Extra allowlisted hosts (optional)</span>
                  <input
                    className="field-input mono"
                    type="text"
                    value={extraHosts}
                    onChange={(e) => setExtraHosts(e.target.value)}
                    placeholder="uploads.example.com"
                  />
                </label>
                <CallbackUriField callbackUrl={callbackUrl} />
              </>
            ) : null}

            {mode === "apikey_api" ? (
              <>
                <div className="field-row-2">
                  <label className="field-group">
                    <span className="field-label">Auth header</span>
                    <input
                      className="field-input mono"
                      type="text"
                      required
                      value={authHeaderName}
                      onChange={(e) => setAuthHeaderName(e.target.value)}
                      placeholder="Authorization"
                    />
                  </label>
                  <label className="field-group">
                    <span className="field-label">Prefix</span>
                    <input
                      className="field-input mono"
                      type="text"
                      value={authHeaderPrefix}
                      onChange={(e) => setAuthHeaderPrefix(e.target.value)}
                      placeholder="Bearer "
                    />
                  </label>
                </div>
                <label className="field-group">
                  <span className="field-label">API key</span>
                  <input
                    className="field-input mono"
                    type="password"
                    required
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="sk_…"
                  />
                </label>
                <label className="field-group">
                  <span className="field-label">Extra allowlisted hosts (optional)</span>
                  <input
                    className="field-input mono"
                    type="text"
                    value={extraHosts}
                    onChange={(e) => setExtraHosts(e.target.value)}
                    placeholder="uploads.example.com"
                  />
                </label>
              </>
            ) : null}

            <div className="dialog-actions">
              <DialogClose className="btn-secondary">Cancel</DialogClose>
              <button type="submit" className="btn-primary" disabled={busy}>
                {busy
                  ? "Connecting…"
                  : mode === "oauth_api"
                    ? "Sign in"
                    : "Connect"}
              </button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
