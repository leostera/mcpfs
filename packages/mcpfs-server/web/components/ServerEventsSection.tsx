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
  BellIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  ExternalLinkIcon,
  PlusIcon,
  RadioIcon,
  RefreshCwIcon,
  SendIcon,
  Trash2Icon,
  WebhookIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, apiRequest, formatRelativeTime } from "../api";
import { subscribeAccountEvents } from "../events-client";
import {
  formatMcpPollSnippet,
  formatMcpSubscribeSnippet,
  pickInitialEventTarget,
  summarizeServerEventsBadge,
  validateOptionalCallbackUrl,
  type EventSubscriptionView,
  type EventTargetOption,
  type PublicWebhookView,
  type ServerEventsSetupResponse,
  type ServerEventsStatus,
  type ServerEventsTestResponse,
} from "../events-setup-model";

function CopyInlineButton({
  value,
  label = "Copy",
  ariaLabel,
  onCopyError,
}: {
  readonly value: string;
  readonly label?: string;
  readonly ariaLabel?: string;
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
    <button
      type="button"
      className="btn-secondary-sm"
      aria-label={ariaLabel}
      onClick={() => void handleCopy()}
    >
      {copied ? (
        <CheckIcon size={12} aria-hidden="true" />
      ) : (
        <CopyIcon size={12} aria-hidden="true" />
      )}
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
}

interface ServerEventsPanelProps {
  readonly serverName: string;
  readonly serverLabel?: string;
  readonly onSignedOut?: () => void;
  readonly onNotify?: (message: string) => void;
}

export function ServerEventsPanel({
  serverName,
  serverLabel,
  onSignedOut,
  onNotify,
}: ServerEventsPanelProps) {
  const [status, setStatus] = useState<ServerEventsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"setup" | "test" | "forward" | string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealedWebhook, setRevealedWebhook] = useState<{
    readonly webhook: PublicWebhookView;
    readonly secret: string;
  } | null>(null);
  const [revealedSubSecret, setRevealedSubSecret] = useState<{
    readonly subscription: EventSubscriptionView;
    readonly secret: string;
  } | null>(null);
  const [forwardOpen, setForwardOpen] = useState(false);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [callbackLabel, setCallbackLabel] = useState("");
  const [mcpOpen, setMcpOpen] = useState(false);
  const [confirmDeleteWebhookId, setConfirmDeleteWebhookId] = useState<string | null>(null);
  const [lastTestBanner, setLastTestBanner] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<ServerEventsStatus>(
        "GET",
        `/api/servers/${encodeURIComponent(serverName)}/events`,
      );
      setStatus(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut?.();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load event status");
    } finally {
      setLoading(false);
    }
  }, [serverName, onSignedOut]);

  useEffect(() => {
    setStatus(null);
    setRevealedWebhook(null);
    setRevealedSubSecret(null);
    setConfirmDeleteWebhookId(null);
    setLastTestBanner(null);
    setCallbackUrl("");
    setCallbackLabel("");
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    return subscribeAccountEvents((event) => {
      if (event.type === "upstream.event" && event.server === serverName) {
        void loadStatus();
      }
    });
  }, [serverName, loadStatus]);

  async function handleSetup(opts?: {
    readonly createNewWebhook?: boolean;
    readonly callbackUrl?: string;
    readonly callbackLabel?: string;
  }) {
    const actionKey = opts?.callbackUrl ? "forward" : "setup";
    setBusy(actionKey);
    setError(null);
    setLastTestBanner(null);
    try {
      const payload: Record<string, unknown> = {
        mode: "auto",
        ...(opts?.createNewWebhook ? { createNewWebhook: true } : {}),
        ...(opts?.callbackUrl ? { callbackUrl: opts.callbackUrl } : {}),
        ...(opts?.callbackLabel ? { callbackLabel: opts.callbackLabel } : {}),
      };
      const res = await apiRequest<ServerEventsSetupResponse>(
        "POST",
        `/api/servers/${encodeURIComponent(serverName)}/events/setup`,
        payload,
      );
      setStatus(res);
      if (res.webhook && res.webhookSecret) {
        setRevealedWebhook({ webhook: res.webhook, secret: res.webhookSecret });
      }
      if (res.eventSubscription?.secret) {
        setRevealedSubSecret({
          subscription: res.eventSubscription,
          secret: res.eventSubscription.secret,
        });
      }
      if (opts?.callbackUrl) {
        setCallbackUrl("");
        setCallbackLabel("");
        onNotify?.(`Subscribed ${opts.callbackUrl} to ${serverLabel ?? serverName} events`);
      } else if (res.mode === "sep3415_upstream") {
        onNotify?.(`MCP events active for ${serverLabel ?? serverName}`);
      } else if (res.created) {
        onNotify?.(`Created signed webhook for ${serverLabel ?? serverName}`);
      } else {
        onNotify?.(`Events already configured for ${serverLabel ?? serverName}`);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut?.();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to set up events");
    } finally {
      setBusy(null);
    }
  }

  async function handleSendTest() {
    setBusy("test");
    setError(null);
    setLastTestBanner(null);
    try {
      const res = await apiRequest<ServerEventsTestResponse>(
        "POST",
        `/api/servers/${encodeURIComponent(serverName)}/events/test`,
      );
      setLastTestBanner(`Sent test event #${res.seq} (${res.eventType})`);
      onNotify?.(`Sent test event for ${serverLabel ?? serverName}`);
      await loadStatus();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut?.();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to send test event");
    } finally {
      setBusy(null);
    }
  }

  async function handleDeleteWebhook(id: string) {
    setBusy(`del-wh:${id}`);
    setError(null);
    try {
      await apiRequest("DELETE", `/api/webhooks/${encodeURIComponent(id)}`);
      if (revealedWebhook?.webhook.id === id) {
        setRevealedWebhook(null);
      }
      setConfirmDeleteWebhookId(null);
      onNotify?.("Removed webhook");
      await loadStatus();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut?.();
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
      if (revealedSubSecret?.subscription.id === id) {
        setRevealedSubSecret(null);
      }
      onNotify?.("Removed outbound subscription");
      await loadStatus();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut?.();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to remove subscription");
    } finally {
      setBusy(null);
    }
  }

  function handleForwardSubmit(e: FormEvent) {
    e.preventDefault();
    const validationErr = validateOptionalCallbackUrl(callbackUrl);
    if (validationErr || !callbackUrl.trim()) {
      setError(validationErr ?? "Enter an https:// webhook callback URL.");
      return;
    }
    void handleSetup({
      callbackUrl: callbackUrl.trim(),
      ...(callbackLabel.trim() ? { callbackLabel: callbackLabel.trim() } : {}),
    });
  }

  if (loading && !status) {
    return <p className="muted-sm">Loading event status…</p>;
  }

  if (!status) {
    return (
      <div className="events-panel-empty">
        {error ? <p className="error-sm">{error}</p> : null}
        <button type="button" className="btn-secondary-sm" onClick={() => void loadStatus()}>
          Retry
        </button>
      </div>
    );
  }

  const badge = summarizeServerEventsBadge(status);
  const copyError = () => onNotify?.("Copy failed — select and copy manually");

  return (
    <div className="events-panel">
      <div className="events-panel-head">
        <div className="events-panel-status-row">
          <span className={`status-pill status-${badge.tone}`}>{badge.label}</span>
          {status.recentEvents.length > 0 ? (
            <span className="muted-sm">
              Last event {formatRelativeTime(status.recentEvents[0]?.occurredAt ?? "")}
            </span>
          ) : null}
        </div>
        <div className="events-panel-actions">
          {status.mode === "unconfigured" ? (
            <button
              type="button"
              className="btn-primary-sm"
              disabled={busy !== null || !status.ready}
              onClick={() => void handleSetup()}
            >
              <BellIcon size={12} aria-hidden="true" />
              <span>{busy === "setup" ? "Setting up…" : "Set up events"}</span>
            </button>
          ) : status.mode === "sep3415_upstream" ? (
            <button
              type="button"
              className="btn-secondary-sm"
              disabled={busy !== null || !status.ready}
              onClick={() => void handleSetup()}
            >
              <RefreshCwIcon
                size={12}
                aria-hidden="true"
                className={busy === "setup" ? "spin" : undefined}
              />
              <span>{busy === "setup" ? "Refreshing…" : "Refresh events"}</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn-secondary-sm"
              disabled={busy !== null || !status.ready}
              onClick={() => void handleSetup({ createNewWebhook: true })}
            >
              <PlusIcon size={12} aria-hidden="true" />
              <span>{busy === "setup" ? "Creating…" : "New webhook"}</span>
            </button>
          )}
          <button
            type="button"
            className="btn-secondary-sm"
            disabled={busy !== null || !status.ready}
            onClick={() => void handleSendTest()}
          >
            <SendIcon size={12} aria-hidden="true" />
            <span>{busy === "test" ? "Sending…" : "Test event"}</span>
          </button>
        </div>
      </div>

      {!status.ready ? (
        <p className="muted-sm">
          Finish signing in to <code className="mono">{status.server}</code> before setting up
          events.
        </p>
      ) : null}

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

      {lastTestBanner ? (
        <div className="alert-banner alert-ok" role="status">
          <span>{lastTestBanner}</span>
        </div>
      ) : null}

      {revealedWebhook ? (
        <div className="events-secret-box" role="status">
          <div className="events-secret-head">
            <strong>Save your signing secret — shown once</strong>
            {status.webhookHint.consoleUrl ? (
              <a
                href={status.webhookHint.consoleUrl}
                target="_blank"
                rel="noreferrer"
                className="btn-ghost-sm"
              >
                <span>Provider console</span>
                <ExternalLinkIcon size={11} aria-hidden="true" />
              </a>
            ) : null}
          </div>
          <p className="muted-sm">
            Configure this endpoint and secret in your provider&apos;s webhook settings. Sign
            deliveries with <code className="mono">{status.webhookHint.signatureHeader}</code> (
            <code className="mono">{status.webhookHint.signatureFormat}</code>).
          </p>
          <div className="oauth-uri-row">
            <span className="oauth-uri-label">Webhook URL</span>
            <div className="callback-copy-row">
              <code className="callback-uri mono" title={revealedWebhook.webhook.webhookUrl}>
                {revealedWebhook.webhook.webhookUrl}
              </code>
              <CopyInlineButton
                value={revealedWebhook.webhook.webhookUrl}
                onCopyError={copyError}
              />
            </div>
          </div>
          <div className="oauth-uri-row">
            <span className="oauth-uri-label">Signing secret</span>
            <div className="callback-copy-row">
              <code className="callback-uri mono" title={revealedWebhook.secret}>
                {revealedWebhook.secret}
              </code>
              <CopyInlineButton value={revealedWebhook.secret} onCopyError={copyError} />
            </div>
          </div>
        </div>
      ) : null}

      {status.upstreamSubscriptions.length > 0 ? (
        <div className="events-subsection">
          <span className="events-subsection-label">MCP upstream subscriptions</span>
          <ul className="events-list">
            {status.upstreamSubscriptions.map((sub) => (
              <li key={sub.id} className="events-item">
                <div className="events-item-main">
                  <div className="events-item-title-row">
                    <code className="mono">{sub.eventName}</code>
                    <span
                      className={`status-pill status-${sub.status === "active" ? "ok" : sub.status === "verifying" ? "warn" : "err"}`}
                    >
                      {sub.status}
                    </span>
                  </div>
                  <div className="callback-copy-row">
                    <code className="callback-uri mono" title={sub.callbackUrl}>
                      {sub.callbackUrl}
                    </code>
                    <CopyInlineButton value={sub.callbackUrl} onCopyError={copyError} />
                  </div>
                  {sub.lastError ? <span className="error-sm">{sub.lastError}</span> : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {status.webhooks.length > 0 ? (
        <div className="events-subsection">
          <div className="headers-section-head">
            <span className="events-subsection-label">Webhook endpoints</span>
            {status.webhookHint.consoleUrl ? (
              <a
                href={status.webhookHint.consoleUrl}
                target="_blank"
                rel="noreferrer"
                className="btn-ghost-sm"
              >
                <span>Provider console</span>
                <ExternalLinkIcon size={11} aria-hidden="true" />
              </a>
            ) : null}
          </div>
          <ul className="events-list">
            {status.webhooks.map((wh) => {
              const isConfirming = confirmDeleteWebhookId === wh.id;
              return (
                <li key={wh.id} className="events-item">
                  <div className="events-item-main">
                    <div className="callback-copy-row">
                      <code className="callback-uri mono" title={wh.webhookUrl}>
                        {wh.webhookUrl}
                      </code>
                      <CopyInlineButton value={wh.webhookUrl} onCopyError={copyError} />
                      {isConfirming ? (
                        <button
                          type="button"
                          className="btn-danger-sm"
                          disabled={busy !== null}
                          onClick={() => void handleDeleteWebhook(wh.id)}
                        >
                          {busy === `del-wh:${wh.id}` ? "Removing…" : "Confirm"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn-ghost-danger-sm"
                          aria-label={`Remove webhook ${wh.id}`}
                          disabled={busy !== null}
                          onClick={() => setConfirmDeleteWebhookId(wh.id)}
                        >
                          <Trash2Icon size={12} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    <span className="muted-sm">
                      Header: <code className="mono">{status.webhookHint.signatureHeader}</code> ·
                      Created {formatRelativeTime(wh.createdAt)}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {status.mode === "unconfigured" && status.ready ? (
        <p className="muted-sm">
          Click <strong>Set up events</strong> to subscribe automatically if{" "}
          <code className="mono">{status.server}</code> supports MCP events, or generate a signed
          webhook endpoint with an encrypted signing secret.
        </p>
      ) : null}

      {revealedSubSecret ? (
        <div className="events-secret-box" role="status">
          <strong>Outbound subscription secret — shown once</strong>
          <p className="muted-sm">
            Verify <code className="mono">X-Mcpfs-Signature</code> on deliveries sent to{" "}
            <code className="mono">{revealedSubSecret.subscription.callbackUrl}</code>.
          </p>
          <div className="callback-copy-row">
            <code className="callback-uri mono">{revealedSubSecret.secret}</code>
            <CopyInlineButton value={revealedSubSecret.secret} onCopyError={copyError} />
          </div>
        </div>
      ) : null}

      {status.eventSubscriptions.length > 0 ? (
        <div className="events-subsection">
          <span className="events-subsection-label">Outbound webhook subscriptions</span>
          <ul className="events-list">
            {status.eventSubscriptions.map((sub) => (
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
                  <code className="callback-uri mono" title={sub.callbackUrl}>
                    {sub.callbackUrl}
                  </code>
                  {sub.lastError ? <span className="error-sm">{sub.lastError}</span> : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <Collapsible
        open={forwardOpen}
        onOpenChange={(next) => setForwardOpen(next)}
        className="events-sub-collapsible"
      >
        <CollapsibleTrigger className="oauth-endpoints-trigger">
          <span className="tools-trigger-label">
            <WebhookIcon size={12} aria-hidden="true" />
            <span>Forward events to a webhook URL (optional)</span>
          </span>
          <ChevronDownIcon size={13} aria-hidden="true" className="tools-chevron" />
        </CollapsibleTrigger>
        <CollapsiblePanel className="tools-panel">
          <form className="events-forward-form" onSubmit={handleForwardSubmit}>
            <p className="muted-sm">
              Deliver signed events for <code className="mono">{status.server}</code> to your own
              HTTPS receiver with automatic retries.
            </p>
            <input
              className="field-input mono"
              type="url"
              required
              disabled={busy !== null || !status.ready}
              placeholder="https://your-service.example/webhooks/mcpfs"
              value={callbackUrl}
              onChange={(e) => setCallbackUrl(e.target.value)}
            />
            <div className="events-forward-row">
              <input
                className="field-input"
                type="text"
                disabled={busy !== null || !status.ready}
                placeholder={`Label (default: ${status.server} events)`}
                value={callbackLabel}
                onChange={(e) => setCallbackLabel(e.target.value)}
              />
              <button
                type="submit"
                className="btn-primary-sm"
                disabled={busy !== null || !status.ready}
              >
                {busy === "forward" ? "Saving…" : "Subscribe URL"}
              </button>
            </div>
          </form>
        </CollapsiblePanel>
      </Collapsible>

      <Collapsible
        open={mcpOpen}
        onOpenChange={(next) => setMcpOpen(next)}
        className="events-sub-collapsible"
      >
        <CollapsibleTrigger className="oauth-endpoints-trigger">
          <span className="tools-trigger-label">
            <RadioIcon size={12} aria-hidden="true" />
            <span>Subscribe via MCP events</span>
          </span>
          <ChevronDownIcon size={13} aria-hidden="true" className="tools-chevron" />
        </CollapsibleTrigger>
        <CollapsiblePanel className="tools-panel">
          <div className="events-mcp-snippets">
            <div className="oauth-uri-row">
              <span className="oauth-uri-label">CLI live watch</span>
              <div className="callback-copy-row">
                <code className="callback-uri mono">{status.mcpSubscribe.cliWatchCommand}</code>
                <CopyInlineButton
                  value={status.mcpSubscribe.cliWatchCommand}
                  onCopyError={copyError}
                />
              </div>
            </div>
            <div className="oauth-uri-row">
              <span className="oauth-uri-label">MCP endpoint</span>
              <div className="callback-copy-row">
                <code className="callback-uri mono">{status.mcpSubscribe.mcpUrl}</code>
                <CopyInlineButton value={status.mcpSubscribe.mcpUrl} onCopyError={copyError} />
              </div>
            </div>
            <div className="events-snippet-block">
              <div className="headers-section-head">
                <span className="oauth-uri-label">MCP events/poll</span>
                <CopyInlineButton
                  value={formatMcpPollSnippet(status)}
                  label="Copy JSON"
                  onCopyError={copyError}
                />
              </div>
              <pre className="events-code-pre mono">{formatMcpPollSnippet(status)}</pre>
            </div>
            <div className="events-snippet-block">
              <div className="headers-section-head">
                <span className="oauth-uri-label">MCP events/subscribe</span>
                <CopyInlineButton
                  value={formatMcpSubscribeSnippet(status.server)}
                  label="Copy JSON"
                  onCopyError={copyError}
                />
              </div>
              <pre className="events-code-pre mono">{formatMcpSubscribeSnippet(status.server)}</pre>
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>

      <div className="events-subsection">
        <span className="events-subsection-label">
          Recent events ({status.recentEvents.length})
        </span>
        {status.recentEvents.length === 0 ? (
          <p className="muted-sm">
            No events received yet. Click <strong>Test event</strong> to verify your event stream.
          </p>
        ) : (
          <ul className="events-recent-list">
            {status.recentEvents.slice(0, 6).map((ev) => (
              <li key={ev.id} className="events-recent-row">
                <code className="mono">{ev.eventType}</code>
                <span className="muted-sm">
                  #{ev.seq} · {formatRelativeTime(ev.occurredAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

interface ServerEventsDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly targets: readonly EventTargetOption[];
  readonly initialServer?: string | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSignedOut?: () => void;
  readonly onNotify?: (message: string) => void;
}

export function ServerEventsDialog({
  open,
  title,
  targets,
  initialServer,
  onOpenChange,
  onSignedOut,
  onNotify,
}: ServerEventsDialogProps) {
  const [selectedServer, setSelectedServer] = useState<string | null>(() =>
    pickInitialEventTarget(targets, initialServer),
  );

  useEffect(() => {
    if (!open) return;
    setSelectedServer(pickInitialEventTarget(targets, initialServer));
  }, [open, targets, initialServer]);

  const activeTarget = targets.find((t) => t.serverName === selectedServer) ?? targets[0] ?? null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content dialog-form dialog-wide">
        <div className="dialog-header">
          <div>
            <DialogTitle className="dialog-title">{title}</DialogTitle>
            <DialogDescription className="dialog-desc">
              Configure webhooks or MCP event subscriptions so connected apps stream live events.
            </DialogDescription>
          </div>
          <DialogClose className="icon-btn" aria-label="Close">
            <XIcon size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        {targets.length > 1 ? (
          <div className="events-target-tabs" role="tablist" aria-label="Connected services">
            {targets.map((target) => {
              const selected = activeTarget?.serverName === target.serverName;
              return (
                <button
                  key={target.serverName}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={selected ? "btn-primary-sm" : "btn-secondary-sm"}
                  onClick={() => setSelectedServer(target.serverName)}
                >
                  {target.label}
                </button>
              );
            })}
          </div>
        ) : null}

        {activeTarget ? (
          <ServerEventsPanel
            key={activeTarget.serverName}
            serverName={activeTarget.serverName}
            serverLabel={activeTarget.label}
            onSignedOut={() => {
              onOpenChange(false);
              onSignedOut?.();
            }}
            onNotify={onNotify}
          />
        ) : (
          <p className="muted-sm">Connect a service first to configure events.</p>
        )}
      </DialogContent>
    </Dialog>
  );
}
