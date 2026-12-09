import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { apiRequest, type UpsertServerResponse } from "../api";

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

interface AddCustomMcpDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAdded: (message: string) => Promise<void>;
}

export function AddCustomMcpDialog({ open, onOpenChange, onAdded }: AddCustomMcpDialogProps) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [headers, setHeaders] = useState<HeaderPair[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsClientServer, setNeedsClientServer] = useState<string | null>(null);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");

  useEffect(() => {
    if (!open) {
      setError(null);
      setNeedsClientServer(null);
      setClientId("");
      setClientSecret("");
    }
  }, [open]);

  function handleChangeHeaderField(id: string, field: "key" | "value", val: string) {
    setHeaders((prev) => updateHeaderPair(prev, id, field, val));
  }

  function handleRemoveHeader(id: string) {
    setHeaders((prev) => removeHeaderPair(prev, id));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const cleanName = name.trim();
    const cleanUrl = url.trim();
    if (!cleanName || !cleanUrl) {
      setError("Server name and URL are required.");
      return;
    }

    const headerMap: Record<string, string> = {};
    for (const pair of headers) {
      const k = pair.key.trim();
      const v = pair.value.trim();
      if (k && v) headerMap[k] = v;
    }

    setBusy(true);
    try {
      const res = await apiRequest<UpsertServerResponse>(
        "POST",
        `/api/servers/${encodeURIComponent(cleanName)}`,
        {
          url: cleanUrl,
          ...(Object.keys(headerMap).length > 0 ? { headers: headerMap } : {}),
          sync: true,
          returnTo: "/mcp_servers",
        },
      );
      if (res.status === "pending_auth" && res.signInUrl) {
        window.location.assign(res.signInUrl);
        return;
      }
      if (res.status === "needs_client") {
        setNeedsClientServer(cleanName);
        setBusy(false);
        return;
      }
      setName("");
      setUrl("");
      setHeaders([]);
      onOpenChange(false);
      await onAdded(`Connected ${cleanName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add MCP server");
    } finally {
      setBusy(false);
    }
  }

  async function handleClientSubmit(e: FormEvent) {
    e.preventDefault();
    if (!needsClientServer) return;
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
        window.location.assign(res.signInUrl);
        return;
      }
      onOpenChange(false);
      await onAdded(`Saved OAuth client for ${needsClientServer}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save OAuth client");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content dialog-form">
        <div className="dialog-header">
          <div>
            <DialogTitle className="dialog-title">
              {needsClientServer ? `OAuth credentials for ${needsClientServer}` : "Add custom MCP"}
            </DialogTitle>
            <DialogDescription className="dialog-desc">
              {needsClientServer
                ? "This server requires a registered OAuth client ID before signing in."
                : "Connect any Streamable HTTP MCP server. OAuth discovery runs automatically."}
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
            <label className="field-group">
              <span className="field-label">Client ID</span>
              <input
                className="field-input"
                type="text"
                required
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="your-oauth-client-id"
                autoFocus
              />
            </label>
            <label className="field-group">
              <span className="field-label">Client secret (optional)</span>
              <input
                className="field-input"
                type="password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder="Leave blank for public PKCE clients"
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
            <label className="field-group">
              <span className="field-label">Alias</span>
              <input
                className="field-input mono"
                type="text"
                required
                pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,62}"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="my-server"
                autoFocus
              />
            </label>

            <label className="field-group">
              <span className="field-label">MCP endpoint URL</span>
              <input
                className="field-input mono"
                type="url"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://mcp.example.com/mcp"
              />
            </label>

            <div className="headers-section">
              <div className="headers-section-head">
                <span className="field-label">Custom headers (optional)</span>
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

            <div className="dialog-actions">
              <DialogClose className="btn-secondary">Cancel</DialogClose>
              <button type="submit" className="btn-primary" disabled={busy}>
                {busy ? "Connecting…" : "Connect server"}
              </button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
