import {
  ArrowLeftIcon,
  BookOpenIcon,
  BotIcon,
  CheckIcon,
  CloudIcon,
  CpuIcon,
  FolderIcon,
  PlusIcon,
  ServerIcon,
  SparklesIcon,
} from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  ApiError,
  apiRequest,
  type AccountProviderId,
  type AgentCreateResponse,
  type AgentProvider,
  type ProviderInfo,
  type ProvidersListResponse,
  type ServerInfo,
  type ServersListResponse,
  type SkillsListResponse,
  type SkillSummary,
  type WorkspacesListResponse,
  type WorkspaceSummary,
} from "../api";
import { ConnectProviderDialog, replaceProviderInList } from "../components/ConnectProviderDialog";

interface NewAgentPageProps {
  readonly onNavigate: (to: string, opts?: { replace?: boolean }) => void;
  readonly onSignedOut: () => void;
  readonly onCreated: (result: AgentCreateResponse) => void;
}

type WizardStep = 1 | 2 | 3 | 4;

const STEPS: ReadonlyArray<{ readonly num: WizardStep; readonly label: string }> = [
  { num: 1, label: "Platform" },
  { num: 2, label: "Identity" },
  { num: 3, label: "Tools & Skills" },
  { num: 4, label: "Workspace" },
];

const PLATFORMS: ReadonlyArray<{
  readonly id: AgentProvider;
  readonly title: string;
  readonly defaultModel: string;
}> = [
  {
    id: "cloudflare",
    title: "Cloudflare Managed Agents",
    defaultModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  },
  {
    id: "claude",
    title: "Claude Managed Agents",
    defaultModel: "claude-sonnet-4-5",
  },
  {
    id: "openai",
    title: "OpenAI / Codex",
    defaultModel: "gpt-5",
  },
  {
    id: "custom",
    title: "Custom Remote Agent",
    defaultModel: "custom",
  },
];

function isAccountProvider(id: AgentProvider): id is AccountProviderId {
  return id === "cloudflare" || id === "claude" || id === "openai";
}

function toggleStringItem(list: readonly string[], item: string): string[] {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}

function defaultModelFor(provider: AgentProvider): string {
  return PLATFORMS.find((p) => p.id === provider)?.defaultModel ?? "claude-sonnet-4-5";
}

function isPlainClick(e: React.MouseEvent): boolean {
  return !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0;
}

const EMPTY_SKILLS_RESPONSE: SkillsListResponse = {
  repo: "",
  commit: null,
  skills: [],
  files: [],
  commits: [],
};

async function fetchToolsAndSkills(): Promise<{
  readonly servers: readonly ServerInfo[];
  readonly skills: readonly SkillSummary[];
}> {
  const [srvRes, skillsRes] = await Promise.all([
    apiRequest<ServersListResponse>("GET", "/api/servers"),
    apiRequest<SkillsListResponse>("GET", "/api/skills").catch(() => EMPTY_SKILLS_RESPONSE),
  ]);
  return { servers: srvRes.servers, skills: skillsRes.skills };
}

function StepPlatform({
  provider,
  providers,
  providersLoaded,
  onSelectProvider,
  onConnectProvider,
}: {
  readonly provider: AgentProvider;
  readonly providers: readonly ProviderInfo[];
  readonly providersLoaded: boolean;
  readonly onSelectProvider: (next: AgentProvider) => void;
  readonly onConnectProvider: (info: ProviderInfo) => void;
}) {
  const byId = new Map<AccountProviderId, ProviderInfo>();
  for (const p of providers) byId.set(p.id, p);
  const selectedInfo = isAccountProvider(provider) ? byId.get(provider) ?? null : null;

  return (
    <div className="wizard-step-panel">
      <div className="wizard-platform-grid" role="radiogroup" aria-label="Platform">
        {PLATFORMS.map((p) => {
          const Icon =
            p.id === "cloudflare"
              ? CloudIcon
              : p.id === "claude"
                ? BotIcon
                : p.id === "openai"
                  ? SparklesIcon
                  : CpuIcon;
          const selected = provider === p.id;
          const info = isAccountProvider(p.id) ? byId.get(p.id) : undefined;
          return (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={selected}
              className="wizard-choice-card"
              data-selected={selected ? "true" : undefined}
              onClick={() => onSelectProvider(p.id)}
            >
              <span className="wizard-choice-icon" aria-hidden="true">
                <Icon size={17} />
              </span>
              <span className="wizard-choice-title">{p.title}</span>
              {providersLoaded && info ? (
                <span className={`status-pill ${info.connected ? "status-ok" : "status-neutral"}`}>
                  {info.connected ? "Connected" : "Not connected"}
                </span>
              ) : null}
              <span className="wizard-choice-check" aria-hidden="true">
                {selected ? <CheckIcon size={14} /> : null}
              </span>
            </button>
          );
        })}
      </div>

      {providersLoaded && selectedInfo && !selectedInfo.connected ? (
        <div className="wizard-connect-bar">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => onConnectProvider(selectedInfo)}
          >
            Connect {selectedInfo.label}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function StepIdentity({
  name,
  model,
  systemPrompt,
  defaultModel,
  onChangeName,
  onChangeModel,
  onChangeSystemPrompt,
}: {
  readonly name: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly defaultModel: string;
  readonly onChangeName: (val: string) => void;
  readonly onChangeModel: (val: string) => void;
  readonly onChangeSystemPrompt: (val: string) => void;
}) {
  return (
    <div className="wizard-step-panel wizard-fields">
      <label className="wizard-field">
        <span className="wizard-label">Name</span>
        <input
          type="text"
          className="wizard-input"
          value={name}
          onChange={(e) => onChangeName(e.target.value)}
          placeholder="triage-bot"
          required
          autoFocus
        />
      </label>

      <label className="wizard-field">
        <span className="wizard-label">Model</span>
        <input
          type="text"
          className="wizard-input mono"
          value={model}
          onChange={(e) => onChangeModel(e.target.value)}
          placeholder={defaultModel}
        />
      </label>

      <label className="wizard-field">
        <span className="wizard-label">System prompt</span>
        <textarea
          className="wizard-input wizard-textarea"
          rows={6}
          value={systemPrompt}
          onChange={(e) => onChangeSystemPrompt(e.target.value)}
          placeholder="You triage incoming issues and summarize blockers concisely."
        />
      </label>
    </div>
  );
}

function StepToolsAndSkills({
  loading,
  servers,
  skills,
  allowedServers,
  selectedSkills,
  onToggleServer,
  onToggleSkill,
}: {
  readonly loading: boolean;
  readonly servers: readonly ServerInfo[];
  readonly skills: readonly SkillSummary[];
  readonly allowedServers: readonly string[];
  readonly selectedSkills: readonly string[];
  readonly onToggleServer: (name: string) => void;
  readonly onToggleSkill: (id: string) => void;
}) {
  if (loading) {
    return (
      <div className="wizard-step-panel wizard-fields" aria-busy="true">
        <div className="list-row skeleton-row" />
        <div className="list-row skeleton-row" />
      </div>
    );
  }

  return (
    <div className="wizard-step-panel wizard-sections">
      <div className="wizard-section">
        <h2 className="wizard-section-title">MCP Servers</h2>
        {servers.length === 0 ? (
          <p className="muted-sm">No servers connected</p>
        ) : (
          <div className="wizard-select-grid">
            {servers.map((srv) => {
              const selected = allowedServers.includes(srv.name);
              return (
                <button
                  key={srv.name}
                  type="button"
                  aria-pressed={selected}
                  className="wizard-select-card"
                  data-selected={selected ? "true" : undefined}
                  onClick={() => onToggleServer(srv.name)}
                >
                  <ServerIcon size={15} aria-hidden="true" className="wizard-select-icon" />
                  <span className="wizard-select-text mono">{srv.name}</span>
                  <span className="wizard-choice-check" aria-hidden="true">
                    {selected ? <CheckIcon size={14} /> : null}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="wizard-section">
        <h2 className="wizard-section-title">Skills</h2>
        {skills.length === 0 ? (
          <p className="muted-sm">No skills yet</p>
        ) : (
          <div className="wizard-select-grid">
            {skills.map((skill) => {
              const selected = selectedSkills.includes(skill.id);
              return (
                <button
                  key={skill.id}
                  type="button"
                  aria-pressed={selected}
                  className="wizard-select-card"
                  data-selected={selected ? "true" : undefined}
                  onClick={() => onToggleSkill(skill.id)}
                >
                  <BookOpenIcon size={15} aria-hidden="true" className="wizard-select-icon" />
                  <span className="wizard-select-text">{skill.name}</span>
                  <span className="wizard-choice-check" aria-hidden="true">
                    {selected ? <CheckIcon size={14} /> : null}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function StepWorkspace({
  loading,
  workspaces,
  selectedWorkspace,
  onSelectWorkspace,
  onCreatedWorkspace,
}: {
  readonly loading: boolean;
  readonly workspaces: readonly WorkspaceSummary[];
  readonly selectedWorkspace: string;
  readonly onSelectWorkspace: (ws: string) => void;
  readonly onCreatedWorkspace: (name: string) => Promise<void>;
}) {
  const [creatingOpen, setCreatingOpen] = useState(false);
  const [newWsName, setNewWsName] = useState("");
  const [creating, setCreating] = useState(false);
  const [wsError, setWsError] = useState<string | null>(null);

  async function handleCreateInline() {
    const cleaned = newWsName.trim().toLowerCase();
    if (!cleaned) {
      setWsError("Enter a workspace name.");
      return;
    }
    setCreating(true);
    setWsError(null);
    try {
      await onCreatedWorkspace(cleaned);
      setNewWsName("");
      setCreatingOpen(false);
    } catch (err) {
      setWsError(err instanceof Error ? err.message : "Failed to create workspace");
    } finally {
      setCreating(false);
    }
  }

  if (loading) {
    return (
      <div className="wizard-step-panel wizard-fields" aria-busy="true">
        <div className="list-row skeleton-row" />
        <div className="list-row skeleton-row" />
      </div>
    );
  }

  return (
    <div className="wizard-step-panel wizard-sections">
      <div className="wizard-platform-grid" role="radiogroup" aria-label="Workspace">
        <button
          type="button"
          role="radio"
          aria-checked={selectedWorkspace === ""}
          className="wizard-choice-card"
          data-selected={selectedWorkspace === "" ? "true" : undefined}
          onClick={() => onSelectWorkspace("")}
        >
          <span className="wizard-choice-title">None</span>
          <span className="wizard-choice-check" aria-hidden="true">
            {selectedWorkspace === "" ? <CheckIcon size={14} /> : null}
          </span>
        </button>

        {workspaces.map((ws) => {
          const selected = selectedWorkspace === ws.name;
          return (
            <button
              key={ws.name}
              type="button"
              role="radio"
              aria-checked={selected}
              className="wizard-choice-card"
              data-selected={selected ? "true" : undefined}
              onClick={() => onSelectWorkspace(ws.name)}
            >
              <span className="wizard-choice-icon" aria-hidden="true">
                <FolderIcon size={16} />
              </span>
              <span className="wizard-choice-title mono">{ws.name}</span>
              <span className="wizard-choice-check" aria-hidden="true">
                {selected ? <CheckIcon size={14} /> : null}
              </span>
            </button>
          );
        })}
      </div>

      {creatingOpen ? (
        <div className="wizard-inline-ws">
          <label className="wizard-field">
            <span className="wizard-label">New workspace name</span>
            <input
              type="text"
              className="wizard-input mono"
              value={newWsName}
              onChange={(e) => setNewWsName(e.target.value)}
              placeholder="my-workspace"
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleCreateInline();
                }
              }}
            />
          </label>
          {wsError ? <p className="field-error">{wsError}</p> : null}
          <div className="wizard-inline-ws-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={creating}
              onClick={() => {
                setCreatingOpen(false);
                setWsError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={creating}
              onClick={() => void handleCreateInline()}
            >
              {creating ? "Creating…" : "Create workspace"}
            </button>
          </div>
        </div>
      ) : (
        <div>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setWsError(null);
              setCreatingOpen(true);
            }}
          >
            <PlusIcon size={14} aria-hidden="true" />
            <span>New workspace</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function NewAgentPage({ onNavigate, onSignedOut, onCreated }: NewAgentPageProps) {
  const [step, setStep] = useState<WizardStep>(1);
  const [provider, setProvider] = useState<AgentProvider>("claude");
  const [providers, setProviders] = useState<readonly ProviderInfo[]>([]);
  const [providersLoaded, setProvidersLoaded] = useState(false);
  const [connectingProvider, setConnectingProvider] = useState<ProviderInfo | null>(null);

  const [name, setName] = useState("");
  const [model, setModel] = useState(defaultModelFor("claude"));
  const [systemPrompt, setSystemPrompt] = useState("");

  const [servers, setServers] = useState<readonly ServerInfo[]>([]);
  const [skills, setSkills] = useState<readonly SkillSummary[]>([]);
  const [toolsLoaded, setToolsLoaded] = useState(false);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [allowedServers, setAllowedServers] = useState<readonly string[]>([]);
  const [selectedSkills, setSelectedSkills] = useState<readonly string[]>([]);

  const [workspaces, setWorkspaces] = useState<readonly WorkspaceSummary[]>([]);
  const [wsLoaded, setWsLoaded] = useState(false);
  const [wsLoading, setWsLoading] = useState(false);
  const [workspace, setWorkspace] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await apiRequest<ProvidersListResponse>("GET", "/api/providers");
        if (!active) return;
        setProviders(res.providers);
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
      } finally {
        if (active) setProvidersLoaded(true);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [onSignedOut]);

  useEffect(() => {
    if (step !== 3 || toolsLoaded) return;
    let active = true;
    setToolsLoading(true);
    const load = async () => {
      try {
        const res = await fetchToolsAndSkills();
        if (!active) return;
        setServers(res.servers);
        setSkills(res.skills);
        setToolsLoaded(true);
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
        setToolsLoaded(true);
      } finally {
        if (active) setToolsLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [step, toolsLoaded, onSignedOut]);

  useEffect(() => {
    if (step !== 4 || wsLoaded) return;
    let active = true;
    setWsLoading(true);
    const load = async () => {
      try {
        const res = await apiRequest<WorkspacesListResponse>("GET", "/api/workspaces");
        if (!active) return;
        setWorkspaces(res.workspaces);
        setWsLoaded(true);
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
        setWsLoaded(true);
      } finally {
        if (active) setWsLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [step, wsLoaded, onSignedOut]);

  function handleSelectProvider(next: AgentProvider) {
    setProvider(next);
    setModel(defaultModelFor(next));
    setError(null);
  }

  function handleJumpStep(target: WizardStep) {
    if (target > 2 && !name.trim()) {
      setStep(2);
      setError("Enter a name for this agent.");
      return;
    }
    setError(null);
    setStep(target);
  }

  function handleNext() {
    setError(null);
    if (step === 1) {
      setStep(2);
      return;
    }
    if (step === 2) {
      if (!name.trim()) {
        setError("Enter a name for this agent.");
        return;
      }
      setStep(3);
      return;
    }
    if (step === 3) {
      setStep(4);
    }
  }

  function handleBack() {
    setError(null);
    if (step === 2) setStep(1);
    else if (step === 3) setStep(2);
    else if (step === 4) setStep(3);
  }

  async function handleCreateWorkspaceInline(wsName: string) {
    await apiRequest("POST", `/api/workspaces/${encodeURIComponent(wsName)}`);
    const res = await apiRequest<WorkspacesListResponse>("GET", "/api/workspaces").catch(() => ({
      workspaces: [
        ...workspaces,
        { name: wsName, repo: wsName, remote: "", createdAt: new Date().toISOString() },
      ],
    }));
    setWorkspaces(res.workspaces);
    setWorkspace(wsName);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (step < 4) {
      handleNext();
      return;
    }
    if (!name.trim()) {
      setStep(2);
      setError("Enter a name for this agent.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiRequest<AgentCreateResponse>("POST", "/api/agents", {
        name: name.trim(),
        provider,
        model: model.trim() || defaultModelFor(provider),
        systemPrompt,
        allowedServers,
        skills: selectedSkills,
        workspace: workspace || null,
      });
      onCreated(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to create agent");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="page-container new-agent-page" aria-label="New agent">
      <div className="activity-detail-nav">
        <a
          href="/agents"
          className="activity-back-link"
          onClick={(e) => {
            if (!isPlainClick(e)) return;
            e.preventDefault();
            onNavigate("/agents");
          }}
        >
          <ArrowLeftIcon size={15} aria-hidden="true" />
          <span>Agents</span>
        </a>
      </div>

      <div className="page-head">
        <h1 className="page-title">New agent</h1>
      </div>

      <nav className="wizard-steps" aria-label="Setup steps">
        {STEPS.map((s) => {
          const active = step === s.num;
          const done = step > s.num;
          return (
            <button
              key={s.num}
              type="button"
              className="wizard-step-tab"
              data-active={active ? "true" : undefined}
              data-done={done ? "true" : undefined}
              aria-current={active ? "step" : undefined}
              onClick={() => handleJumpStep(s.num)}
            >
              <span className="wizard-step-num" aria-hidden="true">
                {done ? <CheckIcon size={12} /> : s.num}
              </span>
              <span className="wizard-step-label">{s.label}</span>
            </button>
          );
        })}
      </nav>

      <form className="wizard-card" onSubmit={(e) => void handleSubmit(e)}>
        <div key={step} className="wizard-card-body">
          {step === 1 ? (
            <StepPlatform
              provider={provider}
              providers={providers}
              providersLoaded={providersLoaded}
              onSelectProvider={handleSelectProvider}
              onConnectProvider={setConnectingProvider}
            />
          ) : step === 2 ? (
            <StepIdentity
              name={name}
              model={model}
              systemPrompt={systemPrompt}
              defaultModel={defaultModelFor(provider)}
              onChangeName={setName}
              onChangeModel={setModel}
              onChangeSystemPrompt={setSystemPrompt}
            />
          ) : step === 3 ? (
            <StepToolsAndSkills
              loading={toolsLoading}
              servers={servers}
              skills={skills}
              allowedServers={allowedServers}
              selectedSkills={selectedSkills}
              onToggleServer={(srv) => setAllowedServers((prev) => toggleStringItem(prev, srv))}
              onToggleSkill={(id) => setSelectedSkills((prev) => toggleStringItem(prev, id))}
            />
          ) : (
            <StepWorkspace
              loading={wsLoading}
              workspaces={workspaces}
              selectedWorkspace={workspace}
              onSelectWorkspace={setWorkspace}
              onCreatedWorkspace={handleCreateWorkspaceInline}
            />
          )}

          {error ? (
            <div className="alert-banner alert-error" role="alert" style={{ marginTop: 14 }}>
              {error}
            </div>
          ) : null}
        </div>

        <div className="wizard-footer">
          {step === 1 ? (
            <a
              href="/agents"
              className="btn-secondary"
              onClick={(e) => {
                if (!isPlainClick(e)) return;
                e.preventDefault();
                onNavigate("/agents");
              }}
            >
              Cancel
            </a>
          ) : (
            <button type="button" className="btn-secondary" onClick={handleBack}>
              Back
            </button>
          )}

          {step < 4 ? (
            <button type="button" className="btn btn-primary" onClick={handleNext}>
              Continue
            </button>
          ) : (
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? "Creating…" : "Create agent"}
            </button>
          )}
        </div>
      </form>

      <ConnectProviderDialog
        provider={connectingProvider}
        onClose={() => setConnectingProvider(null)}
        onSaved={(saved) => {
          setProviders((prev) => replaceProviderInList(prev, saved));
        }}
      />
    </section>
  );
}
