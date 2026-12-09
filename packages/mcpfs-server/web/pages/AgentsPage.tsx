import {
  BotIcon,
  CheckIcon,
  CopyIcon,
  KeyRoundIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import {
  ApiError,
  apiRequest,
  type AgentCreateResponse,
  type AgentInfo,
  type AgentMcpConnection,
  type AgentProvider,
  type AgentsListResponse,
  type AgentUpdateResponse,
  type ServerInfo,
  type ServersListResponse,
  type SkillsListResponse,
  type SkillSummary,
  type WorkspacesListResponse,
  type WorkspaceSummary,
} from "../api";

const NewAgentDialog = lazy(() =>
  import("../components/NewAgentDialog").then((m) => ({ default: m.NewAgentDialog })),
);
const AgentDetailDrawer = lazy(() =>
  import("../components/AgentDetailDrawer").then((m) => ({ default: m.AgentDetailDrawer })),
);

interface AgentsPageProps {
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
}

type ProviderFilter = "all" | AgentProvider;

const PROVIDER_FILTERS: ReadonlyArray<{ readonly id: ProviderFilter; readonly label: string }> = [
  { id: "all", label: "All" },
  { id: "cloudflare", label: "Cloudflare" },
  { id: "claude", label: "Claude" },
  { id: "custom", label: "Custom" },
];

function providerLabel(provider: AgentProvider): string {
  if (provider === "cloudflare") return "Cloudflare";
  if (provider === "claude") return "Claude";
  return "Custom";
}

function matchesAgentFilter(agent: AgentInfo, filter: ProviderFilter, q: string): boolean {
  if (filter !== "all" && agent.provider !== filter) return false;
  if (!q) return true;
  return (
    agent.name.toLowerCase().includes(q) ||
    agent.model.toLowerCase().includes(q) ||
    agent.allowedServers.some((s) => s.toLowerCase().includes(q)) ||
    agent.skills.some((s) => s.toLowerCase().includes(q))
  );
}

async function fetchAgentCreateDeps(): Promise<{
  readonly skills: readonly SkillSummary[];
  readonly workspaces: readonly WorkspaceSummary[];
}> {
  const emptySkills: SkillsListResponse = {
    repo: "",
    commit: null,
    skills: [],
    files: [],
    commits: [],
  };
  const [skillsRes, workspacesRes] = await Promise.all([
    apiRequest<SkillsListResponse>("GET", "/api/skills").catch(() => emptySkills),
    apiRequest<WorkspacesListResponse>("GET", "/api/workspaces").catch(() => ({
      workspaces: [],
    })),
  ]);
  return { skills: skillsRes.skills, workspaces: workspacesRes.workspaces };
}

export function AgentsPage({ onSignedOut, onNotify }: AgentsPageProps) {
  const [agents, setAgents] = useState<readonly AgentInfo[]>([]);
  const [servers, setServers] = useState<readonly ServerInfo[]>([]);
  const [skills, setSkills] = useState<readonly SkillSummary[]>([]);
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceSummary[]>([]);
  const [createDepsLoaded, setCreateDepsLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ProviderFilter>("all");
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [oneTimeConn, setOneTimeConn] = useState<{
    readonly agentName: string;
    readonly conn: AgentMcpConnection;
  } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [agentsRes, serversRes] = await Promise.all([
        apiRequest<AgentsListResponse>("GET", "/api/agents"),
        apiRequest<ServersListResponse>("GET", "/api/servers").catch(() => ({ servers: [] })),
      ]);
      setAgents(agentsRes.agents);
      setServers(serversRes.servers);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      onNotify(err instanceof Error ? err.message : "Failed to load agents");
    } finally {
      setLoading(false);
    }
  }, [onNotify, onSignedOut]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!createOpen || createDepsLoaded) return;
    let active = true;
    const load = async (): Promise<void> => {
      const deps = await fetchAgentCreateDeps();
      if (!active) return;
      setSkills(deps.skills);
      setWorkspaces(deps.workspaces);
      setCreateDepsLoaded(true);
    };
    void load();
    return () => {
      active = false;
    };
  }, [createOpen, createDepsLoaded]);

  useEffect(() => {
    if (!copiedToken) return;
    const timer = window.setTimeout(() => setCopiedToken(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedToken]);

  const filteredAgents = useMemo(() => {
    const q = query.trim().toLowerCase();
    return agents.filter((a) => matchesAgentFilter(a, filter, q));
  }, [agents, filter, query]);

  const selectedAgent = useMemo(
    () => agents.find((a) => a.id === selectedAgentId) ?? null,
    [agents, selectedAgentId],
  );

  const handleCreated = async (res: AgentCreateResponse) => {
    setOneTimeConn({ agentName: res.agent.name, conn: res.mcpConnection });
    await loadAll();
    onNotify(`Created agent ${res.agent.name}`);
  };

  const handleUpdated = async (res: AgentUpdateResponse, notice: string) => {
    if (res.mcpConnection) {
      setOneTimeConn({ agentName: res.agent.name, conn: res.mcpConnection });
    }
    await loadAll();
    onNotify(notice);
  };

  const handleDeleted = async (_id: string, name: string) => {
    await loadAll();
    onNotify(`Revoked and removed ${name}`);
  };

  const handleQuickPauseToggle = async (agent: AgentInfo) => {
    setBusyId(agent.id);
    const nextStatus = agent.status === "active" ? "paused" : "active";
    try {
      const res = await apiRequest<AgentUpdateResponse>(
        "PATCH",
        `/api/agents/${encodeURIComponent(agent.id)}`,
        { status: nextStatus },
      );
      await handleUpdated(
        res,
        nextStatus === "paused" ? `Paused ${agent.name}` : `Resumed ${agent.name}`,
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to update agent");
    } finally {
      setBusyId(null);
    }
  };

  const handleQuickRevoke = async (agent: AgentInfo) => {
    if (!window.confirm(`Revoke scoped MCP access and remove agent "${agent.name}"?`)) return;
    setBusyId(agent.id);
    try {
      await apiRequest("DELETE", `/api/agents/${encodeURIComponent(agent.id)}`);
      await handleDeleted(agent.id, agent.name);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to revoke agent");
    } finally {
      setBusyId(null);
    }
  };

  const handleCopyOneTimeToken = async () => {
    if (!oneTimeConn) return;
    try {
      await navigator.clipboard.writeText(oneTimeConn.conn.token);
      setCopiedToken(true);
    } catch {
      onNotify("Copy failed — select and copy manually");
    }
  };

  return (
    <div className="page-container agents-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Agents</h1>
          <p className="page-sub">
            Connect Cloudflare Managed Agents, Claude Managed Agents, or custom remote runtimes
            with least-privilege, revocable MCP sessions.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setCreateOpen(true)}>
          <PlusIcon size={14} aria-hidden="true" />
          <span>New agent</span>
        </button>
      </div>

      {oneTimeConn ? (
        <div className="one-time-banner" role="status">
          <div className="one-time-banner-head">
            <span className="one-time-title">
              <KeyRoundIcon size={14} aria-hidden="true" /> Scoped MCP token for{" "}
              <strong>{oneTimeConn.agentName}</strong> (shown once)
            </span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss token banner"
              onClick={() => setOneTimeConn(null)}
            >
              <XIcon size={14} />
            </button>
          </div>
          <div className="code-copy-row">
            <code className="code-copy-value">{oneTimeConn.conn.token}</code>
            <button
              type="button"
              className="copy-btn"
              data-copied={copiedToken ? "true" : undefined}
              onClick={() => void handleCopyOneTimeToken()}
            >
              {copiedToken ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
              <span>{copiedToken ? "Copied" : "Copy token"}</span>
            </button>
          </div>
          <p className="field-hint">
            MCP endpoint: <code>{oneTimeConn.conn.url}</code>
          </p>
        </div>
      ) : null}

      <div className="agents-toolbar">
        <div className="search-wrap agents-search">
          <SearchIcon size={14} className="search-icon" aria-hidden="true" />
          <input
            type="search"
            className="search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search agents, models, servers…"
            aria-label="Search agents"
          />
        </div>
        <div className="filter-pills" role="group" aria-label="Filter by provider">
          {PROVIDER_FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="filter-pill"
              data-active={filter === item.id ? "true" : undefined}
              onClick={() => setFilter(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {loading && agents.length === 0 ? (
        <div className="agents-grid" aria-busy="true">
          <div className="agent-card">
            <div className="skeleton-line skeleton-title" />
            <div className="skeleton-line skeleton-desc" />
          </div>
        </div>
      ) : filteredAgents.length === 0 ? (
        <div className="repo-card repo-empty">
          <BotIcon size={24} aria-hidden="true" className="repo-empty-icon" />
          <p className="repo-empty-title">No cloud agents yet</p>
          <p className="repo-muted-note">
            Create an agent to mint a dedicated, revocable MCP token scoped only to the servers and
            skills it needs.
          </p>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreateOpen(true)}>
            <PlusIcon size={13} aria-hidden="true" />
            <span>New agent</span>
          </button>
        </div>
      ) : (
        <div className="agents-grid">
          {filteredAgents.map((agent) => {
            const busy = busyId === agent.id;
            return (
              <article key={agent.id} className="agent-card">
                <div className="agent-card-top">
                  <button
                    type="button"
                    className="agent-card-open"
                    onClick={() => setSelectedAgentId(agent.id)}
                  >
                    <span className="agent-title-row">
                      <span
                        className={`agent-status-dot status-${agent.status}`}
                        aria-label={`Status: ${agent.status}`}
                      />
                      <span className="agent-card-name">{agent.name}</span>
                      <span className={`provider-pill provider-${agent.provider}`}>
                        {providerLabel(agent.provider)}
                      </span>
                    </span>
                    <span className="agent-card-model mono">{agent.model}</span>
                  </button>
                </div>

                <div className="agent-chips">
                  {agent.allowedServers.length > 0 ? (
                    agent.allowedServers.map((srv) => (
                      <span key={srv} className="agent-chip">
                        {srv}
                      </span>
                    ))
                  ) : (
                    <span className="agent-chip agent-chip-muted">No MCP servers</span>
                  )}
                  {agent.skills.map((skill) => (
                    <span key={`skill-${skill}`} className="agent-chip agent-chip-skill">
                      skill:{skill}
                    </span>
                  ))}
                  {agent.workspace ? (
                    <span className="agent-chip agent-chip-ws">ws:{agent.workspace}</span>
                  ) : null}
                </div>

                <div className="agent-card-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setSelectedAgentId(agent.id)}
                  >
                    <PlayIcon size={12} aria-hidden="true" />
                    <span>Run</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => void handleQuickPauseToggle(agent)}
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
                  <button
                    type="button"
                    className="btn btn-sm agent-revoke-btn"
                    disabled={busy}
                    onClick={() => void handleQuickRevoke(agent)}
                  >
                    <Trash2Icon size={12} aria-hidden="true" />
                    <span>Revoke</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {createOpen ? (
        <Suspense fallback={null}>
          <NewAgentDialog
            open={createOpen}
            onOpenChange={setCreateOpen}
            servers={servers}
            skills={skills}
            workspaces={workspaces}
            onCreated={handleCreated}
          />
        </Suspense>
      ) : null}

      {selectedAgent ? (
        <Suspense fallback={null}>
          <AgentDetailDrawer
            agent={selectedAgent}
            servers={servers}
            onClose={() => setSelectedAgentId(null)}
            onUpdated={handleUpdated}
            onDeleted={handleDeleted}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
