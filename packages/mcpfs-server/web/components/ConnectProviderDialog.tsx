import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  Loader2Icon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  apiRequest,
  type AccountProviderId,
  type ClaudePairCompleteResponse,
  type ClaudePairStartResponse,
  type OpenAiPairPollResponse,
  type OpenAiPairStartResponse,
  type ProviderInfo,
  type ProviderUpsertResponse,
} from "../api";

interface ConnectProviderDialogProps {
  readonly provider: ProviderInfo | null;
  readonly onClose: () => void;
  readonly onSaved: (provider: ProviderInfo) => void;
}

type ProviderAuthMode = "oauth" | "api_key";

function isOAuthPairingProvider(id: AccountProviderId): id is "openai" | "claude" {
  return id === "openai" || id === "claude";
}

function startOpenAiPairingLoop(callbacks: {
  readonly onStarted: (flow: OpenAiPairStartResponse) => void;
  readonly onConnected: (provider: ProviderInfo) => void;
  readonly onError: (message: string) => void;
}): () => void {
  let cancelled = false;
  let pollTimer: number | null = null;

  const scheduleNext = (flowId: string, intervalSeconds: number) => {
    if (cancelled) return;
    const delayMs = Math.max(1000, Math.floor(intervalSeconds * 1000));
    pollTimer = window.setTimeout(() => {
      void runPoll(flowId, intervalSeconds);
    }, delayMs);
  };

  const runPoll = async (flowId: string, intervalSeconds: number) => {
    if (cancelled) return;
    try {
      const res = await apiRequest<OpenAiPairPollResponse>(
        "POST",
        "/api/providers/openai/pair/poll",
        { flowId },
      );
      if (cancelled) return;
      if (res.status === "connected") {
        callbacks.onConnected(res.provider);
        return;
      }
      scheduleNext(flowId, res.status === "slow_down" ? res.intervalSeconds : intervalSeconds);
    } catch (err) {
      if (cancelled) return;
      callbacks.onError(err instanceof Error ? err.message : "Pairing failed");
    }
  };

  void apiRequest<OpenAiPairStartResponse>("POST", "/api/providers/openai/pair/start")
    .then((started) => {
      if (cancelled) return;
      callbacks.onStarted(started);
      scheduleNext(started.flowId, started.intervalSeconds);
    })
    .catch((err) => {
      if (cancelled) return;
      callbacks.onError(err instanceof Error ? err.message : "Failed to start OpenAI sign-in");
    });

  return () => {
    cancelled = true;
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
    }
  };
}

export function providerDisplayLabel(id: AccountProviderId): string {
  if (id === "cloudflare") return "Cloudflare";
  if (id === "claude") return "Claude";
  return "OpenAI / Codex";
}

export function replaceProviderInList(
  prev: readonly ProviderInfo[],
  saved: ProviderInfo,
): readonly ProviderInfo[] {
  return prev.map((item) => (item.id === saved.id ? saved : item));
}

function keyPlaceholderFor(provider: ProviderInfo): string {
  if (provider.connected && provider.keyHint && provider.id === "cloudflare") {
    return `Keep ${provider.keyHint}`;
  }
  if (provider.id === "claude") return "sk-ant-…";
  if (provider.id === "openai") return "sk-…";
  return "Bearer token";
}

function OpenAiPairingPanel({
  onSaved,
  onClose,
}: {
  readonly onSaved: (provider: ProviderInfo) => void;
  readonly onClose: () => void;
}) {
  const [flow, setFlow] = useState<OpenAiPairStartResponse | null>(null);
  const [starting, setStarting] = useState(true);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const onSavedRef = useRef(onSaved);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onSavedRef.current = onSaved;
    onCloseRef.current = onClose;
  }, [onSaved, onClose]);

  useEffect(() => {
    setStarting(true);
    setError(null);
    setFlow(null);
    setCopied(false);
    return startOpenAiPairingLoop({
      onStarted: (started) => {
        setFlow(started);
        setStarting(false);
      },
      onConnected: (provider) => {
        onSavedRef.current(provider);
        onCloseRef.current();
      },
      onError: (msg) => {
        setStarting(false);
        setError(msg);
      },
    });
  }, [attempt]);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(t);
  }, [copied]);

  const handleCopyCode = async () => {
    if (!flow) return;
    try {
      await navigator.clipboard.writeText(flow.userCode);
      setCopied(true);
    } catch {
      // Clipboard may be unavailable; user can select the code directly.
    }
  };

  return (
    <div className="pairing-panel">
      {starting ? (
        <div className="pairing-status" aria-live="polite">
          <Loader2Icon size={15} aria-hidden="true" className="spin" />
          <span>Starting pairing…</span>
        </div>
      ) : flow ? (
        <>
          <button
            type="button"
            className="pairing-code-btn"
            onClick={() => void handleCopyCode()}
            aria-label={`Copy pairing code ${flow.userCode}`}
          >
            <span className="pairing-code-value mono">{flow.userCode}</span>
            <span className="pairing-code-copy">
              {copied ? (
                <>
                  <CheckIcon size={13} aria-hidden="true" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <CopyIcon size={13} aria-hidden="true" />
                  <span>Copy</span>
                </>
              )}
            </span>
          </button>

          <div className="pairing-actions-row">
            <a
              href={flow.verificationUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-primary pairing-open-link"
            >
              <span>Open OpenAI</span>
              <ExternalLinkIcon size={14} aria-hidden="true" />
            </a>
          </div>

          {!error ? (
            <div className="pairing-status" aria-live="polite">
              <Loader2Icon size={14} aria-hidden="true" className="spin" />
              <span>Waiting for confirmation…</span>
            </div>
          ) : null}
        </>
      ) : null}

      {error ? (
        <div className="alert-banner alert-error pairing-error-row" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setAttempt((prev) => prev + 1)}
          >
            <RefreshCwIcon size={13} aria-hidden="true" />
            <span>Try again</span>
          </button>
        </div>
      ) : null}

      <div className="dialog-actions">
        <DialogClose className="btn">Cancel</DialogClose>
      </div>
    </div>
  );
}

function ClaudePairingPanel({
  onSaved,
  onClose,
}: {
  readonly onSaved: (provider: ProviderInfo) => void;
  readonly onClose: () => void;
}) {
  const [flow, setFlow] = useState<ClaudePairStartResponse | null>(null);
  const [starting, setStarting] = useState(true);
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const startFlow = async () => {
      setStarting(true);
      setError(null);
      setFlow(null);
      setCode("");
      try {
        const started = await apiRequest<ClaudePairStartResponse>(
          "POST",
          "/api/providers/claude/pair/start",
        );
        if (cancelled) return;
        setFlow(started);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Failed to start Claude sign-in");
      } finally {
        if (!cancelled) setStarting(false);
      }
    };
    void startFlow();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const handleComplete = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (!flow) return;
      const trimmed = code.trim();
      if (!trimmed) {
        setError("Paste the authorization code from Claude.");
        return;
      }
      setSubmitting(true);
      setError(null);
      try {
        const res = await apiRequest<ClaudePairCompleteResponse>(
          "POST",
          "/api/providers/claude/pair/complete",
          { flowId: flow.flowId, code: trimmed },
        );
        onSaved(res.provider);
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to complete Claude sign-in");
      } finally {
        setSubmitting(false);
      }
    },
    [code, flow, onClose, onSaved],
  );

  return (
    <form className="form-stack pairing-panel" onSubmit={(e) => void handleComplete(e)}>
      <div className="pairing-actions-row">
        {starting ? (
          <div className="pairing-status" aria-live="polite">
            <Loader2Icon size={14} aria-hidden="true" className="spin" />
            <span>Preparing sign-in…</span>
          </div>
        ) : flow ? (
          <a
            href={flow.authorizeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-primary pairing-open-link"
          >
            <span>Open Claude</span>
            <ExternalLinkIcon size={14} aria-hidden="true" />
          </a>
        ) : (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setAttempt((prev) => prev + 1)}
          >
            <RefreshCwIcon size={13} aria-hidden="true" />
            <span>Try again</span>
          </button>
        )}
      </div>

      <label className="field">
        <span className="field-label">Authorization code</span>
        <input
          type="text"
          className="field-input mono"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="code#state"
          autoComplete="off"
          spellCheck={false}
          disabled={!flow || submitting}
          required
        />
      </label>

      {error ? (
        <div className="alert-banner alert-error pairing-error-row" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setAttempt((prev) => prev + 1)}
          >
            <RefreshCwIcon size={13} aria-hidden="true" />
            <span>New link</span>
          </button>
        </div>
      ) : null}

      <div className="dialog-actions">
        <DialogClose className="btn">Cancel</DialogClose>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={!flow || submitting || !code.trim()}
        >
          {submitting ? "Connecting…" : "Connect"}
        </button>
      </div>
    </form>
  );
}

export function ConnectProviderDialog({
  provider,
  onClose,
  onSaved,
}: ConnectProviderDialogProps) {
  const [mode, setMode] = useState<ProviderAuthMode>("oauth");
  const [apiKey, setApiKey] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [accountId, setAccountId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setApiKey("");
    setEndpointUrl(provider?.endpointUrl ?? "");
    setAccountId(provider?.accountId ?? "");
    setError(null);
    setMode(provider && isOAuthPairingProvider(provider.id) ? "oauth" : "api_key");
  }, [provider?.id, provider?.endpointUrl, provider?.accountId, provider?.connected]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!provider) return;
    const trimmedKey = apiKey.trim();
    const trimmedEndpoint = endpointUrl.trim();
    const trimmedAccountId = accountId.trim();

    if (provider.id === "cloudflare" && !trimmedEndpoint) {
      setError("Endpoint URL is required.");
      return;
    }
    if (!trimmedKey && !(provider.connected && provider.id === "cloudflare")) {
      setError(provider.id === "cloudflare" ? "API token is required." : "API key is required.");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const payload: Record<string, string | null> = {};
      if (trimmedKey) payload.apiKey = trimmedKey;
      if (provider.id === "cloudflare") {
        payload.endpointUrl = trimmedEndpoint;
        payload.accountId = trimmedAccountId || null;
      }
      const res = await apiRequest<ProviderUpsertResponse>(
        "PUT",
        `/api/providers/${encodeURIComponent(provider.id)}`,
        payload,
      );
      onSaved(res.provider);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save provider");
    } finally {
      setBusy(false);
    }
  }

  const label = provider ? provider.label : "";
  const canPair = provider !== null && isOAuthPairingProvider(provider.id);

  return (
    <Dialog open={provider !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content">
        {provider ? (
          <>
            <div className="dialog-header">
              <div>
                <DialogTitle className="dialog-title">
                  {provider.connected ? `Update ${label}` : `Connect ${label}`}
                </DialogTitle>
                <DialogDescription className="sr-only">
                  Configure {label} credentials
                </DialogDescription>
              </div>
              <DialogClose className="icon-btn" aria-label="Close">
                <XIcon size={16} aria-hidden="true" />
              </DialogClose>
            </div>

            {canPair ? (
              <div
                className="segmented provider-mode-tabs"
                role="tablist"
                aria-label="Authentication method"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "oauth"}
                  className="segmented-btn"
                  data-active={mode === "oauth" ? "true" : undefined}
                  onClick={() => {
                    setMode("oauth");
                    setError(null);
                  }}
                >
                  Sign in (Pairing code)
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "api_key"}
                  className="segmented-btn"
                  data-active={mode === "api_key" ? "true" : undefined}
                  onClick={() => {
                    setMode("api_key");
                    setError(null);
                  }}
                >
                  API key
                </button>
              </div>
            ) : null}

            {canPair && mode === "oauth" ? (
              provider.id === "openai" ? (
                <OpenAiPairingPanel onSaved={onSaved} onClose={onClose} />
              ) : (
                <ClaudePairingPanel onSaved={onSaved} onClose={onClose} />
              )
            ) : (
              <form className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
                {provider.id === "cloudflare" ? (
                  <>
                    <label className="field">
                      <span className="field-label">Endpoint URL</span>
                      <input
                        type="url"
                        className="field-input mono"
                        value={endpointUrl}
                        onChange={(e) => setEndpointUrl(e.target.value)}
                        placeholder="my-agent.workers.dev/run"
                        required
                        autoFocus
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">API token</span>
                      <input
                        type="password"
                        className="field-input mono"
                        value={apiKey}
                        onChange={(e) => setApiKey(e.target.value)}
                        placeholder={keyPlaceholderFor(provider)}
                        required={!provider.connected}
                        autoComplete="new-password"
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">Account ID (optional)</span>
                      <input
                        type="text"
                        className="field-input mono"
                        value={accountId}
                        onChange={(e) => setAccountId(e.target.value)}
                        placeholder="Optional"
                      />
                    </label>
                  </>
                ) : (
                  <label className="field">
                    <span className="field-label">API key</span>
                    <input
                      type="password"
                      className="field-input mono"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder={keyPlaceholderFor(provider)}
                      required
                      autoFocus
                      autoComplete="new-password"
                    />
                  </label>
                )}

                {error ? (
                  <div className="alert-banner alert-error" role="alert">
                    {error}
                  </div>
                ) : null}

                <div className="dialog-actions">
                  <DialogClose className="btn">Cancel</DialogClose>
                  <button type="submit" className="btn btn-primary" disabled={busy}>
                    {busy ? "Saving…" : provider.connected ? "Save" : "Connect"}
                  </button>
                </div>
              </form>
            )}
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
