import { Check, Copy, KeyRound, Plus, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { AdminApiTokenRecord } from "../../shared/types.ts";
import { createApiToken, revokeApiToken, type McpInfoResponse } from "../api.ts";

interface McpAccessPanelProps {
  readonly mcpInfo: McpInfoResponse | null;
  readonly tokens: readonly AdminApiTokenRecord[];
  readonly onTokensChanged: () => Promise<void>;
  readonly error: string | null;
}

function formatIso(iso: string | null): string {
  if (!iso) return "—";
  return iso.slice(0, 16).replace("T", " ");
}

export function McpAccessPanel({ mcpInfo, tokens, onTokensChanged, error }: McpAccessPanelProps) {
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [mintedToken, setMintedToken] = useState<{
    readonly name: string;
    readonly token: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const endpoint = mcpInfo?.endpoint ?? `${window.location.origin}/mcp`;
  const tokenPlaceholder = mintedToken?.token ?? "<ADMIN_MCP_TOKEN>";
  const cliCommand = `mcpfs servers add mcpfs-admin ${endpoint} --header "Authorization: Bearer ${tokenPlaceholder}"`;
  const jsonSnippet = JSON.stringify(
    {
      mcpServers: {
        "mcpfs-admin": {
          url: endpoint,
          headers: { Authorization: `Bearer ${tokenPlaceholder}` },
        },
      },
    },
    null,
    2,
  );

  function clearCopiedIfMatch(key: string) {
    setCopiedKey((prev) => (prev === key ? null : prev));
  }

  async function copyText(key: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    window.setTimeout(() => clearCopiedIfMatch(key), 1800);
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setCreating(true);
    setActionError(null);
    try {
      const res = await createApiToken(trimmed);
      setMintedToken({ name: res.record.name, token: res.token });
      setName("");
      await onTokensChanged();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to create token");
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(id: string, tokenName: string) {
    if (!window.confirm(`Revoke MCP token "${tokenName}"?`)) return;
    setBusyId(id);
    setActionError(null);
    try {
      await revokeApiToken(id);
      await onTokensChanged();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to revoke token");
    } finally {
      setBusyId(null);
    }
  }

  const displayError = actionError ?? error;

  return (
    <div className="stack">
      <section className="panel">
        <div className="panel-hd">
          <span className="panel-title">Admin MCP endpoint</span>
          <span className="pill ok">Streamable HTTP · 2025-03-26</span>
        </div>
        <div className="panel-body stack-sm">
          <div className="code-row">
            <code className="code-inline">{endpoint}</code>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void copyText("endpoint", endpoint)}
            >
              {copiedKey === "endpoint" ? <Check size={12} /> : <Copy size={12} />}
              <span>{copiedKey === "endpoint" ? "Copied" : "Copy URL"}</span>
            </button>
          </div>

          <div className="snippet-grid">
            <div className="snippet-card">
              <div className="snippet-hd">
                <span>mcpfs CLI</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void copyText("cli", cliCommand)}
                >
                  {copiedKey === "cli" ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedKey === "cli" ? "Copied" : "Copy"}</span>
                </button>
              </div>
              <pre className="code-block">{cliCommand}</pre>
            </div>

            <div className="snippet-card">
              <div className="snippet-hd">
                <span>MCP client config</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void copyText("json", jsonSnippet)}
                >
                  {copiedKey === "json" ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedKey === "json" ? "Copied" : "Copy"}</span>
                </button>
              </div>
              <pre className="code-block">{jsonSnippet}</pre>
            </div>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-hd">
          <span className="panel-title">Bearer tokens</span>
          <span className="panel-meta">{tokens.filter((t) => !t.revokedAt).length} active</span>
        </div>
        <div className="panel-body stack-sm">
          {displayError && <div className="banner-err">{displayError}</div>}

          <form className="inline-form" onSubmit={handleCreate}>
            <input
              type="text"
              className="text-input"
              placeholder="Token label (e.g. pi-macbook, claude-code)"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={80}
              required
            />
            <button type="submit" className="btn btn-primary" disabled={creating}>
              <Plus size={14} />
              <span>{creating ? "Minting..." : "Create token"}</span>
            </button>
          </form>

          {mintedToken && (
            <div className="token-reveal">
              <div className="token-reveal-hd">
                <span className="token-reveal-title">
                  <KeyRound size={14} />
                  <span>{mintedToken.name} — copy now (shown once)</span>
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void copyText("minted", mintedToken.token)}
                >
                  {copiedKey === "minted" ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedKey === "minted" ? "Copied" : "Copy token"}</span>
                </button>
              </div>
              <code className="token-value">{mintedToken.token}</code>
            </div>
          )}
        </div>

        <div className="table-scroll">
          {tokens.length === 0 ? (
            <div className="empty">No data</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Prefix</th>
                  <th>Status</th>
                  <th>Created by</th>
                  <th>Created</th>
                  <th>Last used</th>
                  <th className="num">Action</th>
                </tr>
              </thead>
              <tbody>
                {tokens.map((tok) => (
                  <tr key={tok.id}>
                    <td className="mono">{tok.name}</td>
                    <td className="mono muted">{tok.tokenPrefix}</td>
                    <td>
                      <span className={`pill ${tok.revokedAt ? "err" : "ok"}`}>
                        {tok.revokedAt ? "revoked" : "active"}
                      </span>
                    </td>
                    <td className="mono muted">{tok.createdBy}</td>
                    <td className="mono muted">{formatIso(tok.createdAt)}</td>
                    <td className="mono muted">{formatIso(tok.lastUsedAt)}</td>
                    <td className="num">
                      {!tok.revokedAt && (
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={busyId === tok.id}
                          onClick={() => void handleRevoke(tok.id, tok.name)}
                        >
                          <Trash2 size={12} />
                          <span>Revoke</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <div className="grid-2">
        <section className="panel">
          <div className="panel-hd">
            <span className="panel-title">Tools</span>
            <span className="panel-meta">{mcpInfo?.tools.length ?? 0}</span>
          </div>
          <div className="table-scroll">
            {!mcpInfo || mcpInfo.tools.length === 0 ? (
              <div className="empty">No data</div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Tool</th>
                    <th>Description</th>
                  </tr>
                </thead>
                <tbody>
                  {mcpInfo.tools.map((tool) => (
                    <tr key={tool.name}>
                      <td className="mono">{tool.name}</td>
                      <td className="muted">{tool.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-hd">
            <span className="panel-title">Resources</span>
            <span className="panel-meta">{mcpInfo?.resources.length ?? 0}</span>
          </div>
          <div className="table-scroll">
            {!mcpInfo || mcpInfo.resources.length === 0 ? (
              <div className="empty">No data</div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>URI</th>
                    <th>Description</th>
                  </tr>
                </thead>
                <tbody>
                  {mcpInfo.resources.map((res) => (
                    <tr key={res.uri}>
                      <td className="mono">{res.uri}</td>
                      <td className="muted">{res.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
