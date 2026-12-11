import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckIcon,
  DownloadIcon,
  FolderIcon,
  GitBranchIcon,
  GlobeIcon,
  LockIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  SparklesIcon,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  ApiError,
  apiRequest,
  formatRelativeTime,
  type GitConnectionSource,
  type GitHubDiscoveredSkill,
  type GitHubRepoInspectResponse,
  type GitHubRepoSummary,
  type GitHubReposListResponse,
  type GitLabRepoInspectResponse,
  type GitLabReposListResponse,
  type SkillImportResponse,
  type WorkspaceImportResponse,
} from "../api";
function workspaceHref(name: string): string {
  return `/w/${encodeURIComponent(name)}`;
}

type SourceTab = "github" | "gitlab" | "url";

type ProviderStatusMeta = {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly source?: GitConnectionSource;
  readonly mcpServerName?: string;
  readonly login?: string;
  readonly baseUrl?: string;
};

type CombinedInspect = GitHubRepoInspectResponse & {
  readonly baseUrl?: string;
  readonly cloneUrl?: string;
};

interface GitImportPageProps {
  readonly mode: "workspace" | "skill";
  readonly onNavigate: (to: string) => void;
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
}

function sanitizeSuggestedName(raw: string, mode: "workspace" | "skill"): string {
  const maxLen = mode === "workspace" ? 32 : 64;
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, maxLen)
    .replace(/[^a-z0-9]+$/g, "");
  return cleaned || (mode === "workspace" ? "workspace" : "skill");
}

function inferNameFromPath(repoName: string, subpath: string, mode: "workspace" | "skill"): string {
  if (!subpath) return sanitizeSuggestedName(repoName, mode);
  const parts = subpath.split("/").filter(Boolean);
  return sanitizeSuggestedName(parts[parts.length - 1] ?? repoName, mode);
}

function formatHostLabel(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "gitlab.com" ? null : host;
  } catch {
    return null;
  }
}

function looksLikeRepoSpec(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(trimmed)) return true;
  return false;
}

export function GitImportPage({
  mode,
  onNavigate,
  onSignedOut,
  onNotify,
}: GitImportPageProps) {
  const backPath = mode === "workspace" ? "/workspaces" : "/skills";
  const backLabel = mode === "workspace" ? "Workspaces" : "Skills";
  const pageTitle = mode === "workspace" ? "Import workspace" : "Import skill";

  const [tab, setTab] = useState<SourceTab>(() => {
    const params = new URLSearchParams(window.location.search);
    const source = params.get("source");
    if (source === "gitlab" || params.get("gitlab") === "connected") return "gitlab";
    if (source === "url") return "url";
    return "github";
  });

  // Provider repository list state
  const [status, setStatus] = useState<ProviderStatusMeta | null>(null);
  const [repos, setRepos] = useState<readonly GitHubRepoSummary[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [searchInput, setSearchInput] = useState("");

  // Selected repository inspection state
  const [inspected, setInspected] = useState<CombinedInspect | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [selectedSubpath, setSelectedSubpath] = useState("");
  const [dirFilter, setDirFilter] = useState("");

  // Direct URL mode state
  const [rawUrl, setRawUrl] = useState("");
  const [rawBranch, setRawBranch] = useState("");
  const [rawSubpath, setRawSubpath] = useState("");
  const [rawToken, setRawToken] = useState("");

  // Shared submission state
  const [targetName, setTargetName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Consume OAuth callback toast params if redirected back here
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ghStatus = params.get("github");
    const ghError = params.get("github_error");
    const glStatus = params.get("gitlab");
    const glError = params.get("gitlab_error");
    if (!ghStatus && !ghError && !glStatus && !glError) return;
    params.delete("github");
    params.delete("github_error");
    params.delete("gitlab");
    params.delete("gitlab_error");
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
    window.history.replaceState({}, "", nextUrl);
    if (ghStatus === "connected") {
      setTab("github");
      onNotify("GitHub connected");
    } else if (glStatus === "connected") {
      setTab("gitlab");
      onNotify("GitLab connected");
    } else if (ghError) {
      setError(ghError);
    } else if (glError) {
      setError(glError);
    }
  }, [onNotify]);

  const apiPrefix = tab === "gitlab" ? "/api/gitlab" : "/api/github";
  const providerLabel = tab === "gitlab" ? "GitLab" : "GitHub";
  const reauthCode = tab === "gitlab" ? "gitlab_reauth_required" : "github_reauth_required";

  const loadRepos = useCallback(
    async (provider: "github" | "gitlab", query?: string) => {
      const prefix = provider === "gitlab" ? "/api/gitlab" : "/api/github";
      const code = provider === "gitlab" ? "gitlab_reauth_required" : "github_reauth_required";
      setLoadingRepos(true);
      setError(null);
      try {
        const qs = query?.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
        const res = await apiRequest<GitHubReposListResponse | GitLabReposListResponse>(
          "GET",
          `${prefix}/repos${qs}`,
        );
        const baseUrl = "baseUrl" in res ? res.baseUrl : undefined;
        setStatus({
          configured: res.configured,
          connected: res.connected,
          ...(res.source ? { source: res.source } : {}),
          ...(res.mcpServerName ? { mcpServerName: res.mcpServerName } : {}),
          ...(res.login ? { login: res.login } : {}),
          ...(baseUrl ? { baseUrl } : {}),
        });
        setRepos(res.repos);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && err.code !== code) {
          onSignedOut();
          return;
        }
        setError(err instanceof Error ? err.message : `Failed to load ${provider === "gitlab" ? "GitLab" : "GitHub"} repositories`);
      } finally {
        setLoadingRepos(false);
      }
    },
    [onSignedOut],
  );

  useEffect(() => {
    setError(null);
    setInspected(null);
    setSelectedSubpath("");
    setDirFilter("");
    setSearchInput("");
    setTargetName("");
    if (tab === "github" || tab === "gitlab") {
      void loadRepos(tab);
    }
  }, [tab, loadRepos]);

  const toImportUrl = useCallback(
    (data: CombinedInspect): string => {
      if (data.cloneUrl) return data.cloneUrl;
      if (tab === "gitlab") {
        const base = (data.baseUrl ?? status?.baseUrl ?? "https://gitlab.com").replace(/\/+$/, "");
        return `${base}/${data.fullName}.git`;
      }
      return data.fullName;
    },
    [tab, status?.baseUrl],
  );

  const inspectRepo = useCallback(
    async (repoSpec: string, branch?: string) => {
      const target = repoSpec.trim();
      if (!target || tab === "url") return;
      setInspecting(true);
      setError(null);
      try {
        const params = new URLSearchParams({ repo: target });
        if (branch?.trim()) params.set("branch", branch.trim());
        const data = await apiRequest<GitHubRepoInspectResponse | GitLabRepoInspectResponse>(
          "GET",
          `${apiPrefix}/inspect?${params.toString()}`,
        );
        const combined: CombinedInspect = data;
        setInspected(combined);
        setDirFilter("");

        if (mode === "skill" && combined.skills.length > 0) {
          const first = combined.skills[0];
          if (first) {
            setSelectedSubpath(first.subpath);
            setTargetName(sanitizeSuggestedName(first.name, mode));
            return;
          }
        }

        setSelectedSubpath("");
        setTargetName(sanitizeSuggestedName(combined.name, mode));
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && err.code !== reauthCode) {
          onSignedOut();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to inspect repository");
      } finally {
        setInspecting(false);
      }
    },
    [apiPrefix, mode, onSignedOut, reauthCode, tab],
  );

  const chooseSubpath = (subpath: string, customName?: string) => {
    if (!inspected) return;
    setSelectedSubpath(subpath);
    setTargetName(
      customName
        ? sanitizeSuggestedName(customName, mode)
        : inferNameFromPath(inspected.name, subpath, mode),
    );
  };

  const filteredRepos = useMemo(() => {
    const q = searchInput.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter(
      (r) =>
        r.fullName.toLowerCase().includes(q) ||
        (r.description ?? "").toLowerCase().includes(q),
    );
  }, [repos, searchInput]);

  const filteredDirs = useMemo(() => {
    if (!inspected) return [];
    const q = dirFilter.trim().toLowerCase();
    const list = q
      ? inspected.directories.filter((d) => d.toLowerCase().includes(q))
      : inspected.directories;
    return list.slice(0, 120);
  }, [inspected, dirFilter]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const isProvider = tab === "github" || tab === "gitlab";
    const importUrl = isProvider ? (inspected ? toImportUrl(inspected) : "") : rawUrl.trim();
    if (!importUrl) {
      setError(
        isProvider
          ? `Select a ${providerLabel} repository first`
          : mode === "skill"
            ? "Enter a Git or SKILL.md URL"
            : "Enter a Git repository URL",
      );
      return;
    }

    const branch = isProvider ? inspected?.branch : rawBranch.trim() || undefined;
    const subpath = isProvider ? selectedSubpath || undefined : rawSubpath.trim() || undefined;

    setSubmitting(true);
    setError(null);
    try {
      const payload: Record<string, string> = { url: importUrl };
      if (targetName.trim()) payload.name = targetName.trim();
      if (branch) payload.branch = branch;
      if (subpath) payload.subpath = subpath;
      if (tab === "url" && rawToken.trim()) payload.token = rawToken.trim();

      if (mode === "workspace") {
        const res = await apiRequest<WorkspaceImportResponse>(
          "POST",
          "/api/workspaces/import",
          payload,
        );
        onNotify(`Imported ${res.workspace} (${res.fileCount} files)`);
        onNavigate(workspaceHref(res.workspace));
      } else {
        const res = await apiRequest<SkillImportResponse>(
          "POST",
          "/api/skills/import",
          payload,
        );
        onNotify(`Imported skill ${res.skill} (${res.fileCount} files)`);
        onNavigate("/skills");
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : `Failed to import ${mode}`);
    } finally {
      setSubmitting(false);
    }
  };

  const hostBadge = tab === "gitlab" ? formatHostLabel(status?.baseUrl) : null;
  const canOpenDirect = looksLikeRepoSpec(searchInput);
  const canSubmit = tab === "url" ? Boolean(rawUrl.trim()) : Boolean(inspected);

  const connectionBadgeText =
    status?.connected
      ? status.source === "mcp_server" && status.mcpServerName
        ? `via ${status.mcpServerName} MCP`
        : status.login
          ? `@${status.login}${hostBadge ? ` · ${hostBadge}` : ""}`
          : "Connected"
      : null;

  return (
    <div className="page-container git-import-page">
      <div className="git-import-header">
        <div className="git-import-header-left">
          <a
            href={backPath}
            className="git-import-back"
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              onNavigate(backPath);
            }}
          >
            <ArrowLeftIcon size={14} aria-hidden="true" />
            <span>{backLabel}</span>
          </a>
          <h1 className="page-title">{pageTitle}</h1>
        </div>

        <div className="git-import-header-right">
          <div className="segmented" role="tablist" aria-label="Import source">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "github"}
              data-active={tab === "github" ? "true" : undefined}
              className="segmented-btn"
              onClick={() => setTab("github")}
            >
              GitHub
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "gitlab"}
              data-active={tab === "gitlab" ? "true" : undefined}
              className="segmented-btn"
              onClick={() => setTab("gitlab")}
            >
              GitLab
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "url"}
              data-active={tab === "url" ? "true" : undefined}
              className="segmented-btn"
              onClick={() => setTab("url")}
            >
              <GlobeIcon size={12} aria-hidden="true" />
              <span>Git URL</span>
            </button>
          </div>

          <a
            href="/settings"
            className="btn btn-sm"
            title="Manage GitHub and GitLab connections in Settings"
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              onNavigate("/settings");
            }}
          >
            <SettingsIcon size={13} aria-hidden="true" />
            <span>{connectionBadgeText ?? "Git accounts"}</span>
          </a>
        </div>
      </div>

      {error ? (
        <div className="repo-alert" role="alert">
          <AlertTriangleIcon size={15} aria-hidden="true" className="repo-alert-icon" />
          <div className="repo-alert-body">
            <strong>Import error</strong>
            <p>{error}</p>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      {tab === "url" ? (
        <form className="git-import-card git-import-url-card" onSubmit={(e) => void handleSubmit(e)}>
          <div className="git-import-pane-head">
            <span className="git-import-pane-title">Import from any HTTPS Git repository</span>
            <span className="git-import-pane-meta">
              {mode === "skill" ? "Supports Git repos or raw SKILL.md URLs" : "GitHub, GitLab, Codeberg, or self-hosted Git"}
            </span>
          </div>
          <div className="git-import-url-body">
            <label className="field">
              <span className="field-label">
                {mode === "skill" ? "Git repository or raw SKILL.md URL" : "Repository URL"}
              </span>
              <input
                type="text"
                className="field-input mono"
                value={rawUrl}
                onChange={(e) => setRawUrl(e.target.value)}
                placeholder={
                  mode === "skill"
                    ? "https://github.com/owner/repo/tree/main/skills/my-skill"
                    : "https://github.com/owner/repo or https://gitlab.com/group/project"
                }
                autoFocus
                required
                spellCheck={false}
                autoComplete="off"
              />
            </label>

            <div className="field-row-2">
              <label className="field">
                <span className="field-label">Branch (optional)</span>
                <input
                  type="text"
                  className="field-input mono"
                  value={rawBranch}
                  onChange={(e) => setRawBranch(e.target.value)}
                  placeholder="Default branch"
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>

              <label className="field">
                <span className="field-label">Subfolder (optional)</span>
                <input
                  type="text"
                  className="field-input mono"
                  value={rawSubpath}
                  onChange={(e) => setRawSubpath(e.target.value)}
                  placeholder="e.g. packages/app"
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
            </div>

            <div className="field-row-2">
              <label className="field">
                <span className="field-label">
                  {mode === "workspace" ? "Workspace name (optional)" : "Skill name (optional)"}
                </span>
                <input
                  type="text"
                  className="field-input mono"
                  value={targetName}
                  onChange={(e) => setTargetName(e.target.value)}
                  placeholder="Inferred from repo or folder"
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>

              <label className="field">
                <span className="field-label">Access token (private repos)</span>
                <input
                  type="password"
                  className="field-input mono"
                  value={rawToken}
                  onChange={(e) => setRawToken(e.target.value)}
                  placeholder="Used once, never stored"
                  autoComplete="off"
                />
              </label>
            </div>

            <div className="git-import-submit-bar">
              <button
                type="button"
                className="btn"
                disabled={submitting}
                onClick={() => onNavigate(backPath)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={submitting || !canSubmit}
              >
                <DownloadIcon size={14} aria-hidden="true" />
                <span>{submitting ? "Importing…" : pageTitle}</span>
              </button>
            </div>
          </div>
        </form>
      ) : (
        <div className="git-import-split">
          {/* Left pane: Repository selector */}
          <section className="git-import-card git-import-pane" aria-label={`${providerLabel} repositories`}>
            <div className="git-import-pane-head">
              <span className="git-import-pane-title">
                {hostBadge ? `${providerLabel} (${hostBadge})` : providerLabel}
              </span>
              {status?.connected ? (
                <button
                  type="button"
                  className="icon-btn"
                  disabled={loadingRepos}
                  onClick={() => void loadRepos(tab, searchInput)}
                  title="Refresh repositories"
                  aria-label="Refresh repositories"
                >
                  <RefreshCwIcon size={13} aria-hidden="true" className={loadingRepos ? "spin" : undefined} />
                </button>
              ) : null}
            </div>

            {!status?.connected && !loadingRepos ? (
              <div className="git-import-connect-hint">
                <span>
                  Showing public repos. Connect {providerLabel} in{" "}
                  <a
                    href="/settings"
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                      e.preventDefault();
                      onNavigate("/settings");
                    }}
                  >
                    Settings
                  </a>{" "}
                  or add the{" "}
                  <a
                    href="/mcp_servers"
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                      e.preventDefault();
                      onNavigate("/mcp_servers");
                    }}
                  >
                    {providerLabel} MCP server
                  </a>{" "}
                  for private repos.
                </span>
              </div>
            ) : null}

            <div className="git-import-search-row">
              <div className="git-import-search-wrap">
                <SearchIcon size={13} aria-hidden="true" className="git-import-search-icon" />
                <input
                  type="text"
                  className="field-input git-import-search-input"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && canOpenDirect) {
                      e.preventDefault();
                      void inspectRepo(searchInput);
                    }
                  }}
                  placeholder={
                    status?.connected
                      ? tab === "gitlab"
                        ? "Filter projects or enter group/project…"
                        : "Filter repositories or enter owner/repo…"
                      : tab === "gitlab"
                        ? "Enter group/project or GitLab URL…"
                        : "Enter owner/repo or GitHub URL…"
                  }
                  spellCheck={false}
                  autoComplete="off"
                />
              </div>
              {canOpenDirect ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={inspecting}
                  onClick={() => void inspectRepo(searchInput)}
                >
                  Open
                </button>
              ) : null}
            </div>

            <div className="git-import-list" role="listbox" aria-label="Repositories">
              {loadingRepos ? (
                <div className="git-import-empty">Loading repositories…</div>
              ) : !status?.connected ? (
                <div className="git-import-empty">
                  Type any public {tab === "gitlab" ? "group/project" : "owner/repo"} above and press Enter.
                </div>
              ) : filteredRepos.length === 0 ? (
                <div className="git-import-empty">
                  No matching repositories{canOpenDirect ? " — press Enter to open directly." : "."}
                </div>
              ) : (
                filteredRepos.map((repo) => {
                  const active = inspected?.fullName === repo.fullName;
                  return (
                    <button
                      key={repo.fullName}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className="git-import-repo-row"
                      data-active={active ? "true" : undefined}
                      disabled={inspecting}
                      onClick={() => void inspectRepo(repo.fullName)}
                    >
                      <div className="git-import-repo-top">
                        <span className="git-import-repo-name mono">
                          {repo.isPrivate ? <LockIcon size={11} aria-hidden="true" /> : null}
                          <span>{repo.fullName}</span>
                        </span>
                        <span className="git-import-repo-time mono">
                          {formatRelativeTime(repo.updatedAt)}
                        </span>
                      </div>
                      {repo.description ? (
                        <span className="git-import-repo-desc">{repo.description}</span>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>
          </section>

          {/* Right pane: Inspect branch, folder/skills, name & import */}
          <form
            className="git-import-card git-import-pane"
            onSubmit={(e) => void handleSubmit(e)}
          >
            {inspecting && !inspected ? (
              <div className="git-import-placeholder">Loading repository tree…</div>
            ) : !inspected ? (
              <div className="git-import-placeholder">
                Select a repository on the left to choose a branch, subfolder, and{" "}
                {mode === "workspace" ? "workspace" : "skill"} name.
              </div>
            ) : (
              <>
                <div className="git-import-pane-head">
                  <span className="git-import-pane-title mono">{inspected.fullName}</span>
                  <label className="git-import-branch-wrap">
                    <GitBranchIcon size={13} aria-hidden="true" />
                    <select
                      className="git-import-select mono"
                      value={inspected.branch}
                      disabled={inspecting}
                      onChange={(e) => void inspectRepo(inspected.fullName, e.target.value)}
                    >
                      {inspected.branches.map((b) => (
                        <option key={b} value={b}>
                          {b}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className="git-import-config-body">
                  {mode === "skill" && inspected.skills.length > 0 ? (
                    <div className="git-import-section">
                      <span className="field-label">
                        Detected skills ({inspected.skills.length})
                      </span>
                      <div className="git-import-tree-list">
                        {inspected.skills.map((sk: GitHubDiscoveredSkill) => {
                          const active = selectedSubpath === sk.subpath;
                          return (
                            <button
                              key={sk.skillMdPath}
                              type="button"
                              className="git-import-tree-row"
                              data-active={active ? "true" : undefined}
                              onClick={() => chooseSubpath(sk.subpath, sk.name)}
                            >
                              <span className="git-import-tree-main">
                                <SparklesIcon size={13} aria-hidden="true" />
                                <span className="mono">{sk.name}</span>
                              </span>
                              <span className="git-import-tree-meta mono">
                                {active ? <CheckIcon size={13} aria-hidden="true" /> : sk.skillMdPath}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  {mode === "workspace" || inspected.skills.length === 0 ? (
                    <div className="git-import-section">
                      <div className="git-import-section-head">
                        <span className="field-label">
                          {mode === "skill" ? "Folder (no SKILL.md detected)" : "Folder"}
                        </span>
                        {inspected.directories.length > 6 ? (
                          <input
                            type="text"
                            className="field-input mono git-import-dir-filter"
                            value={dirFilter}
                            onChange={(e) => setDirFilter(e.target.value)}
                            placeholder="Filter folders…"
                          />
                        ) : null}
                      </div>

                      <div className="git-import-tree-list">
                        <button
                          type="button"
                          className="git-import-tree-row"
                          data-active={selectedSubpath === "" ? "true" : undefined}
                          onClick={() => chooseSubpath("")}
                        >
                          <span className="git-import-tree-main">
                            <FolderIcon size={13} aria-hidden="true" />
                            <span className="mono">/ (repository root)</span>
                          </span>
                          {selectedSubpath === "" ? (
                            <CheckIcon size={13} aria-hidden="true" className="git-import-check" />
                          ) : null}
                        </button>
                        {filteredDirs.map((dir) => {
                          const active = selectedSubpath === dir;
                          return (
                            <button
                              key={dir}
                              type="button"
                              className="git-import-tree-row"
                              data-active={active ? "true" : undefined}
                              onClick={() => chooseSubpath(dir)}
                            >
                              <span className="git-import-tree-main">
                                <FolderIcon size={13} aria-hidden="true" />
                                <span className="mono">{dir}</span>
                              </span>
                              {active ? (
                                <CheckIcon size={13} aria-hidden="true" className="git-import-check" />
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  <label className="field">
                    <span className="field-label">
                      {mode === "workspace" ? "Workspace name" : "Skill name"}
                    </span>
                    <input
                      type="text"
                      className="field-input mono"
                      value={targetName}
                      onChange={(e) => setTargetName(e.target.value)}
                      placeholder={mode === "workspace" ? "my-workspace" : "my-skill"}
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </label>
                </div>

                <div className="git-import-submit-bar">
                  <button
                    type="button"
                    className="btn"
                    disabled={submitting}
                    onClick={() => onNavigate(backPath)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={submitting || inspecting || !canSubmit}
                  >
                    <DownloadIcon size={14} aria-hidden="true" />
                    <span>{submitting ? "Importing…" : pageTitle}</span>
                  </button>
                </div>
              </>
            )}
          </form>
        </div>
      )}
    </div>
  );
}
