import {
  CheckIcon,
  CopyIcon,
  PlusIcon,
  SendIcon,
  Trash2Icon,
  WebhookIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, apiRequest, formatRelativeTime } from "../api";
import {
  buildIncomingSourcePollSnippet,
  validateIncomingSourceName,
  type EventSubscriptionView,
  type IncomingWebhookSourcesResponse,
  type IncomingWebhookSourceView,
  type PublicWebhookView,
  type UpstreamSep3415View,
} from "../events-setup-model";

interface SettingsWebhooksCardProps {
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
}

function CopyMiniButton({
  value,
  label = "Copy",
  onCopyError,
}: {
  readonly value: string;
  readonly label?: string;
  readonly onCopyError: () => void;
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
      onCopyError();
    }
  }

  return (
    <button type="button" className="btn-secondary-sm" onClick={() => void handleCopy()}>
      {copied ? (
        <CheckIcon size={12} aria-hidden="true" />
      ) : (
        <CopyIcon size={12} aria-hidden="true" />
      )}
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
}

export function SettingsWebhooksCard({ onSignedOut, onNotify }: SettingsWebhooksCardProps) {
  const [sources, setSources] = useState<readonly IncomingWebhookSourceView[]>([]);
  const [serverWebhooks, setServerWebhooks] = useState<readonly PublicWebhookView[]>([]);
  const [upstreamSubs, setUpstreamSubs] = useState<readonly UpstreamSep3415View[]>([]);
  const [outboundSubs, setOutboundSubs] = useState<readonly EventSubscriptionView[]>([]);
  const [loading, setLoading] = useState(true);
  const [sourceName, setSourceName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealedSource, setRevealedSource] = useState<IncomingWebhookSourceView | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [sourcesRes, webhooksRes, upstreamRes, subsRes] = await Promise.all([
        apiRequest<IncomingWebhookSourcesResponse>("GET", "/api/events/sources").catch(() => ({
          sources: [],
        })),
        apiRequest<{ readonly webhooks: readonly PublicWebhookView[] }>("GET", "/api/webhooks").catch(
          () => ({ webhooks: [] }),
        ),
        apiRequest<{ readonly subscriptions: readonly UpstreamSep3415View[] }>(
          "GET",
          "/api/events/upstream",
        ).catch(() => ({ subscriptions: [] })),
        apiRequest<{ readonly subscriptions: readonly EventSubscriptionView[] }>(
          "GET",
          "/api/events/subscriptions",
        ).catch(() => ({ subscriptions: [] })),
      ]);
      setSources(sourcesRes.sources);
      setServerWebhooks(webhooksRes.webhooks);
      setUpstreamSubs(upstreamRes.subscriptions);
      setOutboundSubs(subsRes.subscriptions);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
      }
    } finally {
      setLoading(false);
    }
  }, [onSignedOut]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const copyError = () => onNotify("Copy failed — select and copy manually");

  async function handleCreateSource(e: FormEvent) {
    e.preventDefault();
    const validationError = validateIncomingSourceName(sourceName);
    if (validationError) {
      setError(validationError);
      return;
    }
    setBusy("create-source");
    setError(null);
    try {
      const created = await apiRequest<IncomingWebhookSourceView>("POST", "/api/events/sources", {
        name: sourceName.trim(),
      });
      setRevealedSource(created);
      setSourceName("");
      onNotify(`Created incoming webhook source "${created.name}"`);
      await loadAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to create incoming webhook source");
    } finally {
      setBusy(null);
    }
  }

  async function handleTestSource(source: IncomingWebhookSourceView) {
    setBusy(`test-source:${source.id}`);
    setError(null);
    try {
      await apiRequest("POST", `/api/events/sources/${encodeURIComponent(source.id)}/test`);
      onNotify(`Sent test event to ${source.server}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to send test event");
    } finally {
      setBusy(null);
    }
  }

  async function handleRevokeSource(source: IncomingWebhookSourceView) {
    setBusy(`revoke-source:${source.id}`);
    setError(null);
    try {
      await apiRequest("DELETE", `/api/events/sources/${encodeURIComponent(source.id)}`);
      if (revealedSource?.id === source.id) {
        setRevealedSource(null);
      }
      onNotify(`Revoked incoming source "${source.name}"`);
      await loadAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to revoke incoming source");
    } finally {
      setBusy(null);
    }
  }

  async function handleDeleteServerWebhook(id: string) {
    setBusy(`del-wh:${id}`);
    setError(null);
    try {
      await apiRequest("DELETE", `/api/webhooks/${encodeURIComponent(id)}`);
      onNotify("Removed server webhook");
      await loadAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to remove webhook");
    } finally {
      setBusy(null);
    }
  }

  async function handleDeleteOutboundSub(id: string) {
    setBusy(`del-sub:${id}`);
    setError(null);
    try {
      await apiRequest("DELETE", `/api/events/subscriptions/${encodeURIComponent(id)}`);
      onNotify("Removed outbound subscription");
      await loadAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to remove subscription");
    } finally {
      setBusy(null);
    }
  }

  const activeSources = sources.filter((s) => s.active);

  return (
    <section className="settings-card" aria-labelledby="settings-webhooks-heading">
      <div className="settings-card-head">
        <WebhookIcon size={15} aria-hidden="true" />
        <h2 id="settings-webhooks-heading" className="settings-card-title">
          Webhooks &amp; MCP events
        </h2>
      </div>

      <div className="settings-rows">
        {error ? (
          <div className="alert-banner alert-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss error"
              onClick={() => setError(null)}
            >
              <XIcon size={13} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        <div className="settings-row settings-row-stack">
          <div className="settings-row-info">
            <span className="settings-label">Incoming webhook sources</span>
            <span className="settings-desc">
              Create a signed Standard Webhooks endpoint for any external service and subscribe to
              its events via MCP (<code className="mono">upstream.event</code>).
            </span>
          </div>

          <form className="events-source-form" onSubmit={(e) => void handleCreateSource(e)}>
            <input
              className="field-input mono"
              type="text"
              placeholder="Source name (e.g. orders, stripe)"
              value={sourceName}
              disabled={busy !== null}
              onChange={(e) => setSourceName(e.target.value)}
            />
            <button type="submit" className="btn-primary-sm" disabled={busy !== null}>
              <PlusIcon size={12} aria-hidden="true" />
              <span>{busy === "create-source" ? "Creating…" : "Create source"}</span>
            </button>
          </form>

          {revealedSource && revealedSource.webhookSecret ? (
            <div className="events-secret-box" role="status">
              <strong>
                Save signing secret for <code className="mono">{revealedSource.server}</code> —
                shown once
              </strong>
              <div className="oauth-uri-row">
                <span className="oauth-uri-label">Webhook URL</span>
                <div className="callback-copy-row">
                  <code className="callback-uri mono">{revealedSource.webhookUrl}</code>
                  <CopyMiniButton value={revealedSource.webhookUrl} onCopyError={copyError} />
                </div>
              </div>
              <div className="oauth-uri-row">
                <span className="oauth-uri-label">Signing secret (Standard Webhooks v1)</span>
                <div className="callback-copy-row">
                  <code className="callback-uri mono">{revealedSource.webhookSecret}</code>
                  <CopyMiniButton value={revealedSource.webhookSecret} onCopyError={copyError} />
                </div>
              </div>
              <div className="events-snippet-block">
                <div className="headers-section-head">
                  <span className="oauth-uri-label">MCP events/poll</span>
                  <CopyMiniButton
                    value={buildIncomingSourcePollSnippet(revealedSource.name)}
                    label="Copy JSON"
                    onCopyError={copyError}
                  />
                </div>
                <pre className="events-code-pre mono">
                  {buildIncomingSourcePollSnippet(revealedSource.name)}
                </pre>
              </div>
            </div>
          ) : null}

          {loading ? (
            <span className="muted-sm">Loading webhook configuration…</span>
          ) : activeSources.length > 0 ? (
            <ul className="events-list">
              {activeSources.map((src) => (
                <li key={src.id} className="events-item">
                  <div className="events-item-main">
                    <div className="events-item-title-row">
                      <code className="mono">{src.server}</code>
                      <span className="status-pill status-ok">Active</span>
                      <button
                        type="button"
                        className="btn-secondary-sm"
                        disabled={busy !== null}
                        onClick={() => void handleTestSource(src)}
                      >
                        <SendIcon size={12} aria-hidden="true" />
                        <span>{busy === `test-source:${src.id}` ? "Sending…" : "Test"}</span>
                      </button>
                      <button
                        type="button"
                        className="btn-ghost-danger-sm"
                        disabled={busy !== null}
                        onClick={() => void handleRevokeSource(src)}
                      >
                        <Trash2Icon size={12} aria-hidden="true" />
                        <span>Revoke</span>
                      </button>
                    </div>
                    <div className="callback-copy-row">
                      <code className="callback-uri mono" title={src.webhookUrl}>
                        {src.webhookUrl}
                      </code>
                      <CopyMiniButton value={src.webhookUrl} onCopyError={copyError} />
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <span className="muted-sm">No incoming webhook sources configured yet.</span>
          )}
        </div>

        {upstreamSubs.length > 0 || serverWebhooks.length > 0 ? (
          <div className="settings-row settings-row-stack">
            <div className="settings-row-info">
              <span className="settings-label">Connected app webhooks &amp; MCP streams</span>
              <span className="settings-desc">
                Manage per-app event subscriptions from any connected app in MCP Servers or OAuth
                Apps.
              </span>
            </div>
            <ul className="events-list">
              {upstreamSubs.map((sub) => (
                <li key={sub.id} className="events-item">
                  <div className="events-item-main">
                    <div className="events-item-title-row">
                      <code className="mono">
                        {sub.server} · {sub.eventName}
                      </code>
                      <span
                        className={`status-pill status-${sub.status === "active" ? "ok" : "warn"}`}
                      >
                        {sub.status}
                      </span>
                    </div>
                    <code className="callback-uri mono">{sub.callbackUrl}</code>
                  </div>
                </li>
              ))}
              {serverWebhooks.map((wh) => (
                <li key={wh.id} className="events-item">
                  <div className="events-item-main">
                    <div className="events-item-title-row">
                      <code className="mono">{wh.server}</code>
                      <span className="muted-sm">{formatRelativeTime(wh.createdAt)}</span>
                      <button
                        type="button"
                        className="btn-ghost-danger-sm"
                        disabled={busy !== null}
                        onClick={() => void handleDeleteServerWebhook(wh.id)}
                      >
                        <Trash2Icon size={12} aria-hidden="true" />
                        <span>Remove</span>
                      </button>
                    </div>
                    <div className="callback-copy-row">
                      <code className="callback-uri mono">{wh.webhookUrl}</code>
                      <CopyMiniButton value={wh.webhookUrl} onCopyError={copyError} />
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {outboundSubs.length > 0 ? (
          <div className="settings-row settings-row-stack">
            <div className="settings-row-info">
              <span className="settings-label">Outbound webhook subscriptions</span>
              <span className="settings-desc">
                Signed HTTP callbacks receiving account and app events with automatic retries.
              </span>
            </div>
            <ul className="events-list">
              {outboundSubs.map((sub) => (
                <li key={sub.id} className="events-item">
                  <div className="events-item-main">
                    <div className="events-item-title-row">
                      <span>{sub.label || sub.id}</span>
                      <span className={`status-pill status-${sub.active ? "ok" : "neutral"}`}>
                        {sub.active ? "Active" : "Paused"}
                      </span>
                      <button
                        type="button"
                        className="btn-ghost-danger-sm"
                        disabled={busy !== null}
                        onClick={() => void handleDeleteOutboundSub(sub.id)}
                      >
                        <Trash2Icon size={12} aria-hidden="true" />
                        <span>Remove</span>
                      </button>
                    </div>
                    <code className="callback-uri mono">{sub.callbackUrl}</code>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}
