import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { XIcon } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  apiRequest,
  type AccountProviderId,
  type ProviderInfo,
  type ProviderUpsertResponse,
} from "../api";

interface ConnectProviderDialogProps {
  readonly provider: ProviderInfo | null;
  readonly onClose: () => void;
  readonly onSaved: (provider: ProviderInfo) => void;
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

export function ConnectProviderDialog({
  provider,
  onClose,
  onSaved,
}: ConnectProviderDialogProps) {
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
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
