import {
  ArrowLeftIcon,
  FolderIcon,
  GitBranchIcon,
  LockIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  UnlinkIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ApiError,
  apiRequest,
  formatRelativeTime,
  type GitHubConnectionStatusResponse,
  type GitHubDiscoveredSkill,
  type GitHubRepoInspectResponse,
  type GitHubRepoSummary,
  type GitHubReposListResponse,
  type GitLabRepoInspectResponse,
  type GitLabReposListResponse,
} from "../../api";

export type GitRepoProvider = "github" | "gitlab";

export interface GitRepoSelection {
  readonly fullName: string;
  readonly importUrl: string;
  readonly branch: string;
  readonly subpath: string;
  readonly suggestedName: string;
}

export type GitHubSelection = GitRepoSelection;

interface GitProviderRepoPickerProps {
  readonly provider: GitRepoProvider;
  readonly mode: "workspace" | "skill";
  readonly returnPath: string;
  readonly onSignedOut: () => void;
  readonly onSelect: (selection: GitRepoSelection | null) => void;
}

interface GitHubRepoPickerProps {
  readonly mode: "workspace" | "skill";
  readonly returnPath: string;
  readonly onSignedOut: () => void;
  readonly onSelect: (selection: GitRepoSelection | null) => void;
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

type CombinedRepoInspect = GitHubRepoInspectResponse & {
  readonly baseUrl?: string;
  readonly cloneUrl?: string;
};

export function GitProviderRepoPicker({
  provider,
  mode,
  returnPath,
  onSignedOut,
  onSelect,
}: GitProviderRepoPickerProps) {
  const apiPrefix = provider === "gitlab" ? "/api/gitlab" : "/api/github";
  const providerLabel = provider === "gitlab" ? "GitLab" : "GitHub";
  const reauthCode = provider === "gitlab" ? "gitlab_reauth_required" : "github_reauth_required";

  const [status, setStatus] = useState<(GitHubConnectionStatusResponse & { readonly baseUrl?: string }) | null>(null);
  const [repos, setRepos] = useState<readonly GitHubRepoSummary[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [repoQuery, setRepoQuery] = useState("");
  const [directRepoInput, setDirectRepoInput] = useState("");

  const [inspected, setInspected] = useState<CombinedRepoInspect | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [selectedSubpath, setSelectedSubpath] = useState("");
  const [dirFilter, setDirFilter] = useState("");
  const [error, setError] = useState<string | null>(null);

  const loadRepos = useCallback(
    async (query?: string) => {
      setLoadingRepos(true);
      setError(null);
      try {
        const qs = query?.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
        const res = await apiRequest<GitHubReposListResponse | GitLabReposListResponse>(
          "GET",
          `${apiPrefix}/repos${qs}`,
        );
        const baseUrl = "baseUrl" in res ? res.baseUrl : undefined;
        setStatus({
          configured: res.configured,
          connected: res.connected,
          ...(res.login ? { login: res.login } : {}),
          ...(baseUrl ? { baseUrl } : {}),
        });
        setRepos(res.repos);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && err.code !== reauthCode) {
          onSignedOut();
          return;
        }
        setError(err instanceof Error ? err.message : `Failed to load ${providerLabel} repositories`);
      } finally {
        setLoadingRepos(false);
      }
    },
    [apiPrefix, onSignedOut, providerLabel, reauthCode],
  );

  useEffect(() => {
    setInspected(null);
    setSelectedSubpath("");
    setDirFilter("");
    setDirectRepoInput("");
    setRepoQuery("");
    void loadRepos();
  }, [loadRepos]);

  const toImportUrl = useCallback(
    (data: CombinedRepoInspect): string => {
      if (data.cloneUrl) return data.cloneUrl;
      if (provider === "gitlab") {
        const base = (data.baseUrl ?? status?.baseUrl ?? "https://gitlab.com").replace(/\/+$/, "");
        return `${base}/${data.fullName}.git`;
      }
      return data.fullName;
    },
    [provider, status?.baseUrl],
  );

  const inspectRepo = useCallback(
    async (repoSpec: string, branch?: string) => {
      const target = repoSpec.trim();
      if (!target) return;
      setInspecting(true);
      setError(null);
      try {
        const params = new URLSearchParams({ repo: target });
        if (branch?.trim()) params.set("branch", branch.trim());
        const data = await apiRequest<GitHubRepoInspectResponse | GitLabRepoInspectResponse>(
          "GET",
          `${apiPrefix}/inspect?${params.toString()}`,
        );
        const combined: CombinedRepoInspect = data;
        setInspected(combined);
        setDirFilter("");

        const importUrl = toImportUrl(combined);

        if (mode === "skill" && combined.skills.length > 0) {
          const first = combined.skills[0];
          if (first) {
            setSelectedSubpath(first.subpath);
            onSelect({
              fullName: combined.fullName,
              importUrl,
              branch: combined.branch,
              subpath: first.subpath,
              suggestedName: sanitizeSuggestedName(first.name, mode),
            });
            return;
          }
        }

        setSelectedSubpath("");
        onSelect({
          fullName: combined.fullName,
          importUrl,
          branch: combined.branch,
          subpath: "",
          suggestedName: sanitizeSuggestedName(combined.name, mode),
        });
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
    [apiPrefix, mode, onSelect, onSignedOut, reauthCode, toImportUrl],
  );

  const handleConnect = async () => {
    setConnecting(true);
    setError(null);
    try {
      const res = await apiRequest<{ authorizeUrl: string }>(
        "POST",
        `${apiPrefix}/oauth/start`,
        { returnTo: returnPath },
      );
      window.location.assign(res.authorizeUrl);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : `Could not start ${providerLabel} sign-in`);
      setConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    setError(null);
    try {
      await apiRequest("DELETE", `${apiPrefix}/connection`);
      setInspected(null);
      onSelect(null);
      await loadRepos();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : `Failed to disconnect ${providerLabel}`);
    } finally {
      setDisconnecting(false);
    }
  };

  const filteredRepos = useMemo(() => {
    const q = repoQuery.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter(
      (r) =>
        r.fullName.toLowerCase().includes(q) ||
        (r.description ?? "").toLowerCase().includes(q),
    );
  }, [repos, repoQuery]);

  const filteredDirs = useMemo(() => {
    if (!inspected) return [];
    const q = dirFilter.trim().toLowerCase();
    const list = q
      ? inspected.directories.filter((d) => d.toLowerCase().includes(q))
      : inspected.directories;
    return list.slice(0, 60);
  }, [inspected, dirFilter]);

  const chooseSubpath = (subpath: string, customName?: string) => {
    if (!inspected) return;
    setSelectedSubpath(subpath);
    onSelect({
      fullName: inspected.fullName,
      importUrl: toImportUrl(inspected),
      branch: inspected.branch,
      subpath,
      suggestedName: customName
        ? sanitizeSuggestedName(customName, mode)
        : inferNameFromPath(inspected.name, subpath, mode),
    });
  };

  const hostBadge = provider === "gitlab" ? formatHostLabel(status?.baseUrl) : null;
  const directPlaceholder =
    provider === "gitlab"
      ? hostBadge
        ? `group/project or ${hostBadge}/group/project`
        : "group/project or gitlab.com/group/project"
      : "owner/repo or github.com/owner/repo";

  return (
    <div className="form-stack" style={{ gap: 12 }}>
      {/* Provider connection bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: "8px 10px",
          borderRadius: 8,
          border: "1px solid var(--border)",
          background: "var(--surface-2, var(--bg-subtle))",
          fontSize: 13,
        }}
      >
        {status?.connected && status.login ? (
          <>
            <span className="mono" style={{ fontWeight: 600 }}>
              @{status.login}
              {hostBadge ? (
                <span style={{ color: "var(--muted)", fontWeight: 400 }}> · {hostBadge}</span>
              ) : null}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={disconnecting}
              onClick={() => void handleDisconnect()}
            >
              <UnlinkIcon size={12} aria-hidden="true" />
              <span>{disconnecting ? "Disconnecting…" : "Disconnect"}</span>
            </button>
          </>
        ) : (
          <>
            <span style={{ color: "var(--muted)" }}>
              {status?.configured
                ? `Connect ${hostBadge ?? providerLabel} for private repos`
                : `Public ${hostBadge ?? providerLabel} repos`}
            </span>
            {status?.configured ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={connecting}
                onClick={() => void handleConnect()}
              >
                {connecting ? "Redirecting…" : `Connect ${providerLabel}`}
              </button>
            ) : null}
          </>
        )}
      </div>

      {error ? (
        <div className="alert-banner alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {/* Step 2: Inspecting a selected repository */}
      {inspected ? (
        <div className="form-stack" style={{ gap: 10 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setInspected(null);
                onSelect(null);
              }}
            >
              <ArrowLeftIcon size={13} aria-hidden="true" />
              <span>Repos</span>
            </button>
            <span className="mono" style={{ fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis" }}>
              {inspected.fullName}
            </span>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
              <GitBranchIcon size={13} aria-hidden="true" />
              <select
                className="field-input mono"
                style={{ padding: "4px 8px", fontSize: 12, width: "auto" }}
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

          {mode === "skill" ? (
            <div className="field">
              <span className="field-label">
                {inspected.skills.length > 0
                  ? `Detected skills (${inspected.skills.length})`
                  : "No SKILL.md detected — choose folder"}
              </span>
              {inspected.skills.length > 0 ? (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    maxHeight: 190,
                    overflowY: "auto",
                  }}
                >
                  {inspected.skills.map((sk: GitHubDiscoveredSkill) => {
                    const active = selectedSubpath === sk.subpath;
                    return (
                      <button
                        key={sk.skillMdPath}
                        type="button"
                        className="btn"
                        style={{
                          justifyContent: "space-between",
                          textAlign: "left",
                          padding: "8px 10px",
                          borderColor: active ? "var(--accent)" : undefined,
                          background: active ? "var(--accent-subtle, rgba(18,107,94,0.1))" : undefined,
                        }}
                        onClick={() => chooseSubpath(sk.subpath, sk.name)}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                          <SparklesIcon size={13} aria-hidden="true" />
                          <span className="mono" style={{ fontWeight: 600 }}>
                            {sk.name}
                          </span>
                        </span>
                        <span className="mono" style={{ fontSize: 11.5, color: "var(--muted)" }}>
                          {sk.skillMdPath}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          {mode === "workspace" || inspected.skills.length === 0 ? (
            <div className="field">
              <span className="field-label">Folder</span>
              {inspected.directories.length > 8 ? (
                <input
                  type="text"
                  className="field-input mono"
                  style={{ marginBottom: 6, fontSize: 12 }}
                  value={dirFilter}
                  onChange={(e) => setDirFilter(e.target.value)}
                  placeholder="Filter folders…"
                />
              ) : null}
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                  maxHeight: 170,
                  overflowY: "auto",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  padding: 4,
                }}
              >
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{
                    justifyContent: "flex-start",
                    border: "none",
                    background:
                      selectedSubpath === ""
                        ? "var(--accent-subtle, rgba(18,107,94,0.12))"
                        : "transparent",
                  }}
                  onClick={() => chooseSubpath("")}
                >
                  <FolderIcon size={13} aria-hidden="true" />
                  <span className="mono">/ (repository root)</span>
                </button>
                {filteredDirs.map((dir) => (
                  <button
                    key={dir}
                    type="button"
                    className="btn btn-sm"
                    style={{
                      justifyContent: "flex-start",
                      border: "none",
                      background:
                        selectedSubpath === dir
                          ? "var(--accent-subtle, rgba(18,107,94,0.12))"
                          : "transparent",
                    }}
                    onClick={() => chooseSubpath(dir)}
                  >
                    <FolderIcon size={13} aria-hidden="true" />
                    <span className="mono">{dir}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        /* Step 1: Browse connected repos or open any public project */
        <div className="form-stack" style={{ gap: 10 }}>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              type="text"
              className="field-input mono"
              value={directRepoInput}
              onChange={(e) => setDirectRepoInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void inspectRepo(directRepoInput);
                }
              }}
              placeholder={directPlaceholder}
              spellCheck={false}
              autoComplete="off"
            />
            <button
              type="button"
              className="btn btn-secondary"
              disabled={inspecting || !directRepoInput.trim()}
              onClick={() => void inspectRepo(directRepoInput)}
            >
              {inspecting ? "Loading…" : "Browse"}
            </button>
          </div>

          {status?.connected ? (
            <>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <div style={{ position: "relative", flex: 1 }}>
                  <SearchIcon
                    size={13}
                    aria-hidden="true"
                    style={{
                      position: "absolute",
                      left: 10,
                      top: "50%",
                      transform: "translateY(-50%)",
                      color: "var(--muted)",
                    }}
                  />
                  <input
                    type="text"
                    className="field-input"
                    style={{ paddingLeft: 30 }}
                    value={repoQuery}
                    onChange={(e) => setRepoQuery(e.target.value)}
                    placeholder={`Filter your ${providerLabel} ${provider === "gitlab" ? "projects" : "repositories"}…`}
                  />
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={loadingRepos}
                  onClick={() => void loadRepos(repoQuery)}
                  title="Refresh repositories"
                >
                  <RefreshCwIcon size={13} aria-hidden="true" />
                </button>
              </div>

              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  maxHeight: 220,
                  overflowY: "auto",
                }}
              >
                {loadingRepos ? (
                  <div style={{ padding: 12, fontSize: 13, color: "var(--muted)" }}>
                    Loading {provider === "gitlab" ? "projects" : "repositories"}…
                  </div>
                ) : filteredRepos.length === 0 ? (
                  <div style={{ padding: 12, fontSize: 13, color: "var(--muted)" }}>
                    No matching {provider === "gitlab" ? "projects" : "repositories"}
                  </div>
                ) : (
                  filteredRepos.map((repo) => (
                    <button
                      key={repo.fullName}
                      type="button"
                      className="btn"
                      disabled={inspecting}
                      style={{
                        justifyContent: "space-between",
                        textAlign: "left",
                        padding: "8px 10px",
                        height: "auto",
                      }}
                      onClick={() => void inspectRepo(repo.fullName)}
                    >
                      <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                        <span
                          className="mono"
                          style={{
                            fontWeight: 600,
                            fontSize: 13,
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                          }}
                        >
                          {repo.isPrivate ? <LockIcon size={12} aria-hidden="true" /> : null}
                          <span>{repo.fullName}</span>
                        </span>
                        {repo.description ? (
                          <span
                            style={{
                              fontSize: 12,
                              color: "var(--muted)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              maxWidth: 320,
                            }}
                          >
                            {repo.description}
                          </span>
                        ) : null}
                      </span>
                      <span className="mono" style={{ fontSize: 11.5, color: "var(--muted)", flexShrink: 0 }}>
                        {formatRelativeTime(repo.updatedAt)}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function GitHubRepoPicker(props: GitHubRepoPickerProps) {
  return <GitProviderRepoPicker provider="github" {...props} />;
}

export function GitLabRepoPicker(props: GitHubRepoPickerProps) {
  return <GitProviderRepoPicker provider="gitlab" {...props} />;
}
