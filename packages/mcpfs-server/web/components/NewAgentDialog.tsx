import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { BotIcon, CloudIcon, CpuIcon, LockIcon, XIcon } from "lucide-react";
import { useState, type FormEvent } from "react";
import {
  apiRequest,
  type AgentCreateResponse,
  type AgentProvider,
  type ServerInfo,
  type SkillSummary,
  type WorkspaceSummary,
} from "../api";

interface NewAgentDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly servers: readonly ServerInfo[];
  readonly skills: readonly SkillSummary[];
  readonly workspaces: readonly WorkspaceSummary[];
  readonly onCreated: (result: AgentCreateResponse) => Promise<void>;
}

const PROVIDERS: ReadonlyArray<{
  readonly id: AgentProvider;
  readonly title: string;
  readonly desc: string;
  readonly defaultModel: string;
  readonly endpointPlaceholder: string;
  readonly secretPlaceholder: string;
}> = [
  {
    id: "cloudflare",
    title: "Cloudflare Managed Agents",
    desc: "Workers & Agents SDK runtime with scoped mcpfs MCP access.",
    defaultModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    endpointPlaceholder: "my-agent.workers.dev/run (HTTPS)",
    secretPlaceholder: "Bearer token (encrypted at rest)",
  },
  {
    id: "claude",
    title: "Claude Managed Agents",
    desc: "Anthropic Messages & Managed Agents with remote MCP connector.",
    defaultModel: "claude-sonnet-4-5",
    endpointPlaceholder: "Optional override (defaults to api.anthropic.com)",
    secretPlaceholder: "sk-ant-… (encrypted at rest)",
  },
  {
    id: "custom",
    title: "Custom Remote Agent",
    desc: "Any remote runtime or webhook connecting via scoped MCP token.",
    defaultModel: "custom",
    endpointPlaceholder: "Optional HTTPS run webhook URL",
    secretPlaceholder: "Optional bearer token (encrypted at rest)",
  },
];

function toggleItem(list: readonly string[], item: string): string[] {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}

export function NewAgentDialog({
  open,
  onOpenChange,
  servers,
  skills,
  workspaces,
  onCreated,
}: NewAgentDialogProps) {
  const [provider, setProvider] = useState<AgentProvider>("claude");
  const [name, setName] = useState("");
  const [model, setModel] = useState("claude-sonnet-4-5");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [allowedServers, setAllowedServers] = useState<readonly string[]>([]);
  const [selectedSkills, setSelectedSkills] = useState<readonly string[]>([]);
  const [workspace, setWorkspace] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [providerCredential, setProviderCredential] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleToggleServer = (name: string) => {
    setAllowedServers((prev) => toggleItem(prev, name));
  };

  const handleToggleSkill = (id: string) => {
    setSelectedSkills((prev) => toggleItem(prev, id));
  };

  const activeProvider = PROVIDERS.find((p) => p.id === provider) ?? PROVIDERS[0];

  const handleSelectProvider = (next: AgentProvider) => {
    setProvider(next);
    const meta = PROVIDERS.find((p) => p.id === next);
    if (meta) setModel(meta.defaultModel);
    setError(null);
  };

  const resetForm = () => {
    setName("");
    setSystemPrompt("");
    setAllowedServers([]);
    setSelectedSkills([]);
    setWorkspace("");
    setEndpointUrl("");
    setProviderCredential("");
    setError(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError("Enter a name for this agent.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiRequest<AgentCreateResponse>("POST", "/api/agents", {
        name: name.trim(),
        provider,
        model: model.trim() || activeProvider?.defaultModel,
        systemPrompt,
        allowedServers,
        skills: selectedSkills,
        workspace: workspace || null,
        endpointUrl: endpointUrl.trim() || null,
        ...(providerCredential.trim() ? { providerCredential: providerCredential.trim() } : {}),
      });
      resetForm();
      onOpenChange(false);
      await onCreated(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create agent");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="backdrop" />
      <DialogContent className="dialog-content dialog-wide">
        <div className="dialog-header">
          <div>
            <DialogTitle className="dialog-title">New cloud agent</DialogTitle>
            <DialogDescription className="dialog-desc">
              Mints a dedicated, least-privilege <code>mcpfs</code> session scoped strictly to the
              servers you allow.
            </DialogDescription>
          </div>
          <DialogClose className="icon-btn" aria-label="Close">
            <XIcon size={16} />
          </DialogClose>
        </div>

        <form className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
          <div className="provider-picker" role="radiogroup" aria-label="Agent provider">
            {PROVIDERS.map((p) => {
              const Icon =
                p.id === "cloudflare" ? CloudIcon : p.id === "claude" ? BotIcon : CpuIcon;
              const selected = provider === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className="provider-option"
                  data-selected={selected ? "true" : undefined}
                  onClick={() => handleSelectProvider(p.id)}
                >
                  <span className="provider-option-head">
                    <Icon size={14} aria-hidden="true" />
                    <span>{p.title}</span>
                  </span>
                  <span className="provider-option-desc">{p.desc}</span>
                </button>
              );
            })}
          </div>

          <div className="form-row-2">
            <label className="field">
              <span className="field-label">Agent name</span>
              <input
                type="text"
                className="field-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="triage-bot"
                required
                autoFocus
              />
            </label>

            <label className="field">
              <span className="field-label">Model</span>
              <input
                type="text"
                className="field-input mono"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={activeProvider?.defaultModel}
              />
            </label>
          </div>

          <label className="field">
            <span className="field-label">System prompt</span>
            <textarea
              className="field-input agent-prompt-input"
              rows={3}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder="You triage incoming issues and summarize blockers concisely."
            />
          </label>

          <div className="field">
            <span className="field-label">Allowed MCP servers (least privilege)</span>
            {servers.length === 0 ? (
              <p className="field-hint">
                No connected MCP servers yet — this agent will start with zero server access.
              </p>
            ) : (
              <div className="check-grid">
                {servers.map((srv) => {
                  const checked = allowedServers.includes(srv.name);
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
          </div>

          {skills.length > 0 ? (
            <div className="field">
              <span className="field-label">Attach skills (optional)</span>
              <div className="check-grid">
                {skills.map((skill) => {
                  const checked = selectedSkills.includes(skill.id);
                  return (
                    <label
                      key={skill.id}
                      className="check-pill"
                      data-checked={checked ? "true" : undefined}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => handleToggleSkill(skill.id)}
                      />
                      <span>{skill.name}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          ) : null}

          {workspaces.length > 0 ? (
            <label className="field">
              <span className="field-label">Workspace (optional)</span>
              <select
                className="field-input"
                value={workspace}
                onChange={(e) => setWorkspace(e.target.value)}
              >
                <option value="">None</option>
                {workspaces.map((ws) => (
                  <option key={ws.name} value={ws.name}>
                    {ws.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <div className="form-row-2">
            <label className="field">
              <span className="field-label">
                {provider === "cloudflare" ? "Managed Agent Endpoint URL" : "Endpoint URL (optional)"}
              </span>
              <input
                type="url"
                className="field-input mono"
                value={endpointUrl}
                onChange={(e) => setEndpointUrl(e.target.value)}
                placeholder={activeProvider?.endpointPlaceholder}
              />
            </label>

            <label className="field">
              <span className="field-label">
                <LockIcon size={11} aria-hidden="true" /> Provider credential (encrypted)
              </span>
              <input
                type="password"
                className="field-input mono"
                value={providerCredential}
                onChange={(e) => setProviderCredential(e.target.value)}
                placeholder={activeProvider?.secretPlaceholder}
                autoComplete="new-password"
              />
            </label>
          </div>

          {error ? <p className="field-error">{error}</p> : null}

          <div className="dialog-actions">
            <DialogClose className="btn">Cancel</DialogClose>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? "Creating agent…" : "Create agent"}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
