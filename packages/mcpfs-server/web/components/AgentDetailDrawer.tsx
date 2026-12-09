import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from "@ui-sdk/react/drawer";
import {
  ActivityIcon,
  CheckIcon,
  CopyIcon,
  KeyRoundIcon,
  PauseIcon,
  PlayIcon,
  SendIcon,
  ShieldIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  ApiError,
  apiRequest,
  formatRelativeTime,
  type AccountProviderId,
  type AgentInfo,
  type AgentMcpConnection,
  type AgentRunResponse,
  type AgentUpdateResponse,
  type AuditEntry,
  type AuditResponse,
  type ProviderInfo,
  type ServerInfo,
} from "../api";
import { ConnectProviderDialog, providerDisplayLabel } from "./ConnectProviderDialog";

interface AgentDetailDrawerProps {
  readonly agent: AgentInfo | null;
  readonly servers: readonly ServerInfo[];
  readonly onClose: () => void;
  readonly onUpdated: (res: AgentUpdateResponse, notice: string) => Promise<void>;
  readonly onDeleted: (id: string, name: string) => Promise<void>;
}

function toggleServer(list: readonly string[], name: string): string[] {
  return list.includes(name) ? list.filter((s) => s !== name) : [...list, name];
}

function sameSorted(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort((x, y) => x.localeCompare(y));
  const sb = [...b].sort((x, y) => x.localeCompare(y));
  return sa.every((val, idx) => val === sb[idx]);
}

export function AgentDetailDrawer({
  agent,
  servers,
  onClose,
  onUpdated,
  onDeleted,
}: AgentDetailDrawerProps) {
  const [prompt, setPrompt] = useState("");
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [missingProvider, setMissingProvider] = useState<AccountProviderId | null>(null);
  const [connectDialogProvider, setConnectDialogProvider] = useState<ProviderInfo | null>(null);
  const [runs, setRuns] = useState<readonly AgentRunResponse[]>([]);
  const [auditCalls, setAuditCalls] = useState<readonly AuditEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);

  const [draftAllowed, setDraftAllowed] = useState<readonly string[]>([]);
  const [savingAccess, setSavingAccess] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [rotatedConn, setRotatedConn] = useState<AgentMcpConnection | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [revoking, setRevoking] = useState(false);

  const handleToggleServer = (name: string) => {
    setDraftAllowed((prev) => toggleServer(prev, name));
  };

  useEffect(() => {
    setDraftAllowed(agent?.allowedServers ?? []);
    setRotatedConn(null);
    setRunError(null);
    setMissingProvider(null);
    setConfirmRevoke(false);
    setRuns([]);
  }, [agent?.id, agent?.updatedAt]);

  useEffect(() => {
    if (!copiedKey) return;
    const timer = window.setTimeout(() => setCopiedKey(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedKey]);

  useEffect(() => {
    const deviceId = agent?.sessionDeviceId;
    if (!deviceId) {
      setAuditCalls([]);
      return;
    }
    let active = true;
    setAuditLoading(true);
    apiRequest<AuditResponse>(
      "GET",
      `/api/audit?deviceId=${encodeURIComponent(deviceId)}&limit=15`,
    )
      .then((res) => {
        if (active) setAuditCalls(res.calls);
      })
      .catch(() => {
        if (active) setAuditCalls([]);
      })
      .finally(() => {
        if (active) setAuditLoading(false);
      });
    return () => {
      active = false;
    };
  }, [agent?.sessionDeviceId]);

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
    } catch {
      // Clipboard blocked in non-secure context.
    }
  };

  const handleRun = async (e: FormEvent) => {
    e.preventDefault();
    if (!agent || !prompt.trim() || running) return;
    setRunning(true);
    setRunError(null);
    setMissingProvider(null);
    try {
      const res = await apiRequest<AgentRunResponse>(
        "POST",
        `/api/agents/${encodeURIComponent(agent.id)}/run`,
        { prompt: prompt.trim() },
      );
      setRuns((prev) => [res, ...prev]);
      setPrompt("");
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.code === "provider_not_connected" &&
        (agent.provider === "cloudflare" ||
          agent.provider === "claude" ||
          agent.provider === "openai")
      ) {
        setMissingProvider(agent.provider);
      }
      setRunError(err instanceof Error ? err.message : "Run failed");
    } finally {
      setRunning(false);
    }
  };

  const handleTogglePause = async () => {
    if (!agent) return;
    setSavingAccess(true);
    setRunError(null);
    const nextStatus = agent.status === "active" ? "paused" : "active";
    try {
      const res = await apiRequest<AgentUpdateResponse>(
        "PATCH",
        `/api/agents/${encodeURIComponent(agent.id)}`,
        { status: nextStatus },
      );
      if (res.mcpConnection) setRotatedConn(res.mcpConnection);
      await onUpdated(
        res,
        nextStatus === "paused" ? `Paused ${agent.name} and revoked token` : `Resumed ${agent.name}`,
      );
    } catch (err) {
      setRunError(err instanceof Error ? err.message : "Failed to update agent");
    } finally {
      setSavingAccess(false);
    }
  };

  const handleSaveServers = async () => {
    if (!agent) return;
    setSavingAccess(true);
    setRunError(null);
    try {
      const res = await apiRequest<AgentUpdateResponse>(
        "PATCH",
        `/api/agents/${encodeURIComponent(agent.id)}`,
        { allowedServers: draftAllowed },
      );
      if (res.mcpConnection) setRotatedConn(res.mcpConnection);
      await onUpdated(res, `Updated allowed MCP servers for ${agent.name}`);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : "Failed to update access");
    } finally {
      setSavingAccess(false);
    }
  };

  const handleRotateToken = async () => {
    if (!agent) return;
    setRotating(true);
    setRunError(null);
    try {
      const res = await apiRequest<AgentUpdateResponse>(
        "PATCH",
        `/api/agents/${encodeURIComponent(agent.id)}`,
        { rotateToken: true },
      );
      if (res.mcpConnection) setRotatedConn(res.mcpConnection);
      await onUpdated(res, `Rotated scoped MCP token for ${agent.name}`);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : "Failed to rotate token");
    } finally {
      setRotating(false);
    }
  };

  const handleDelete = async () => {
    if (!agent) return;
    setRevoking(true);
    try {
      await apiRequest("DELETE", `/api/agents/${encodeURIComponent(agent.id)}`);
      await onDeleted(agent.id, agent.name);
      onClose();
    } catch (err) {
      setRunError(err instanceof Error ? err.message : "Failed to revoke agent");
      setRevoking(false);
    }
  };

  const accessDirty = agent !== null && !sameSorted(draftAllowed, agent.allowedServers);

  return (
    <Drawer open={agent !== null} onOpenChange={(next) => !next && onClose()} side="right">
      <DrawerBackdrop className="backdrop" />
      <DrawerContent className="drawer-content">
        {agent ? (
          <div className="drawer-inner">
            <div className="drawer-header">
              <div className="drawer-head-info">
                <div className="agent-title-row">
                  <DrawerTitle className="drawer-title">{agent.name}</DrawerTitle>
                  <span className={`provider-pill provider-${agent.provider}`}>
                    {agent.provider === "cloudflare"
                      ? "Cloudflare"
                      : agent.provider === "claude"
                        ? "Claude"
                        : agent.provider === "openai"
                          ? "OpenAI"
                          : "Custom"}
                  </span>
                </div>
                <DrawerDescription className="drawer-desc mono">
                  {agent.model} · {agent.status}
                </DrawerDescription>
              </div>
              <DrawerClose className="icon-btn" aria-label="Close">
                <XIcon size={16} />
              </DrawerClose>
            </div>

            <div className="drawer-body">
              <section className="drawer-section">
                <div className="drawer-section-head">
                  <h3 className="drawer-section-title">Run task</h3>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={savingAccess}
                    onClick={() => void handleTogglePause()}
                  >
                    {agent.status === "active" ? (
                      <>
                        <PauseIcon size={12} aria-hidden="true" />
                        <span>Pause</span>
                      </>
                    ) : (
                      <>
                        <PlayIcon size={12} aria-hidden="true" />
                        <span>Resume</span>
                      </>
                    )}
                  </button>
                </div>

                <form className="form-stack" onSubmit={(e) => void handleRun(e)}>
                  <textarea
                    className="field-input agent-prompt-input"
                    rows={3}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder={`Dispatch a task to ${agent.name}…`}
                    disabled={agent.status !== "active" || running}
                    aria-label="Task prompt"
                  />
                  <div className="agent-run-bar">
                    <span />
                    <button
                      type="submit"
                      className="btn btn-primary btn-sm"
                      disabled={agent.status !== "active" || running || !prompt.trim()}
                    >
                      <SendIcon size={12} aria-hidden="true" />
                      <span>{running ? "Running…" : "Run"}</span>
                    </button>
                  </div>
                </form>

                {runError ? (
                  <div className="agent-run-error-box">
                    <p className="field-error">{runError}</p>
                    {missingProvider ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() =>
                          setConnectDialogProvider({
                            id: missingProvider,
                            label: providerDisplayLabel(missingProvider),
                            connected: false,
                          })
                        }
                      >
                        Connect {providerDisplayLabel(missingProvider)}
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {runs.length > 0 ? (
                  <div className="run-history">
                    {runs.map((r) => (
                      <div key={r.runId} className="run-card">
                        <div className="run-card-meta">
                          <span className="run-status">{r.status}</span>
                          <span className="mono">{r.durationMs}ms</span>
                          <span>{formatRelativeTime(r.at)}</span>
                        </div>
                        <pre className="run-output">{r.output}</pre>
                      </div>
                    ))}
                  </div>
                ) : null}
              </section>

              <section className="drawer-section">
                <div className="drawer-section-head">
                  <h3 className="drawer-section-title">
                    <KeyRoundIcon size={13} aria-hidden="true" /> MCP connection
                  </h3>
                  {agent.status === "active" ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={rotating}
                      onClick={() => void handleRotateToken()}
                    >
                      {rotating ? "Rotating…" : "Rotate token"}
                    </button>
                  ) : null}
                </div>

                <div className="code-copy-row">
                  <code className="code-copy-value">{agent.mcpUrl}</code>
                  <button
                    type="button"
                    className="copy-btn"
                    data-copied={copiedKey === "url" ? "true" : undefined}
                    onClick={() => void handleCopy("url", agent.mcpUrl)}
                  >
                    {copiedKey === "url" ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                    <span>{copiedKey === "url" ? "Copied" : "Copy"}</span>
                  </button>
                </div>

                {rotatedConn ? (
                  <div className="one-time-box">
                    <p className="one-time-label">New token (shown once):</p>
                    <div className="code-copy-row">
                      <code className="code-copy-value">{rotatedConn.token}</code>
                      <button
                        type="button"
                        className="copy-btn"
                        data-copied={copiedKey === "tok" ? "true" : undefined}
                        onClick={() => void handleCopy("tok", rotatedConn.token)}
                      >
                        {copiedKey === "tok" ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                        <span>{copiedKey === "tok" ? "Copied" : "Copy"}</span>
                      </button>
                    </div>
                  </div>
                ) : null}
              </section>

              <section className="drawer-section">
                <div className="drawer-section-head">
                  <h3 className="drawer-section-title">
                    <ShieldIcon size={13} aria-hidden="true" /> Allowed MCP servers
                  </h3>
                  {accessDirty ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={savingAccess}
                      onClick={() => void handleSaveServers()}
                    >
                      {savingAccess ? "Saving…" : "Save scope"}
                    </button>
                  ) : null}
                </div>

                {servers.length === 0 ? (
                  <p className="field-hint">No servers connected</p>
                ) : (
                  <div className="check-grid">
                    {servers.map((srv) => {
                      const checked = draftAllowed.includes(srv.name);
                      return (
                        <label
                          key={srv.name}
                          className="check-pill"
                          data-checked={checked ? "true" : undefined}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleServer(srv.name)}
                          />
                          <span>{srv.name}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="drawer-section">
                <h3 className="drawer-section-title">
                  <ActivityIcon size={13} aria-hidden="true" /> Recent tool calls
                </h3>
                {auditLoading ? (
                  <p className="field-hint">Loading…</p>
                ) : auditCalls.length === 0 ? (
                  <p className="field-hint">No tool calls yet</p>
                ) : (
                  <ul className="repo-commits-list">
                    {auditCalls.map((call) => (
                      <li key={call.id} className="repo-commit-row">
                        <code className="repo-commit-sha">
                          {call.server}.{call.tool}
                        </code>
                        <span className="repo-commit-msg">
                          {call.isError ? "error" : "ok"} · {call.durationMs}ms
                        </span>
                        <span className="repo-commit-time">{formatRelativeTime(call.at)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="drawer-section drawer-danger">
                {confirmRevoke ? (
                  <div className="repo-delete-confirm">
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={revoking}
                      onClick={() => void handleDelete()}
                    >
                      {revoking ? "Revoking…" : "Confirm revoke & delete"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={revoking}
                      onClick={() => setConfirmRevoke(false)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => setConfirmRevoke(true)}
                  >
                    <Trash2Icon size={13} aria-hidden="true" />
                    <span>Revoke access &amp; delete agent</span>
                  </button>
                )}
              </section>
            </div>
          </div>
        ) : null}
      </DrawerContent>
      <ConnectProviderDialog
        provider={connectDialogProvider}
        onClose={() => setConnectDialogProvider(null)}
        onSaved={() => {
          setMissingProvider(null);
          setRunError(null);
        }}
      />
    </Drawer>
  );
}
