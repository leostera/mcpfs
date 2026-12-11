import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import {
  BookOpenIcon,
  ChevronRightIcon,
  DownloadIcon,
  FilePlus2Icon,
  FileTextIcon,
  GitCommitHorizontalIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ApiError,
  apiRequest,
  formatRelativeTime,
  type RepoCommitEntry,
  type RepoFileDeleteResponse,
  type RepoFileHistoryResponse,
  type RepoFileReadResponse,
  type RepoFileWriteResponse,
  type SkillsListResponse,
  type SkillSummary,
} from "../api";
import { RepoFileEditor } from "../components/RepoFileEditor";
import { SkillImportDialog, type ImportSourceTab } from "../components/git/GitImportExportDialogs";

interface SkillsPageProps {
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
}

function buildSkillTemplate(slug: string, description: string): string {
  const safeDesc = description.trim() || `Instructions and reusable workflows for ${slug}.`;
  return [
    "---",
    `name: ${slug}`,
    `description: ${safeDesc}`,
    "---",
    "",
    `# ${slug}`,
    "",
    safeDesc,
    "",
    "## When to use",
    "",
    "- Describe when an agent should load this skill.",
    "",
    "## Instructions",
    "",
    "1. Add step-by-step conventions or commands here.",
    "",
  ].join("\n");
}

function slugifySkillName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function resolveInitialSkillPath(
  res: SkillsListResponse,
  current: string | null,
  selectIfEmpty?: string,
): string | null {
  if (selectIfEmpty) return selectIfEmpty;
  if (current && res.files.some((f) => f.path === current)) return current;
  return res.skills[0]?.entryPath ?? res.files[0]?.path ?? null;
}

function skillMatchesQuery(skill: SkillSummary, q: string): boolean {
  return (
    skill.name.toLowerCase().includes(q) ||
    skill.description.toLowerCase().includes(q) ||
    skill.dir.toLowerCase().includes(q) ||
    skill.files.some((f) => f.path.toLowerCase().includes(q))
  );
}

interface SkillTreeGroupProps {
  readonly skill: SkillSummary;
  readonly isExpanded: boolean;
  readonly selectedPath: string | null;
  readonly deleting: boolean;
  readonly onToggle: (skill: SkillSummary) => void;
  readonly onSelectSkill: (skill: SkillSummary) => void;
  readonly onSelectFile: (path: string) => void;
  readonly onAddFile: (dir: string) => void;
  readonly onDeleteSkill: (skill: SkillSummary) => void;
}

function SkillTreeGroup({
  skill,
  isExpanded,
  selectedPath,
  deleting,
  onToggle,
  onSelectSkill,
  onSelectFile,
  onAddFile,
  onDeleteSkill,
}: SkillTreeGroupProps) {
  const isSkillActive = !isExpanded && selectedPath === skill.entryPath;
  return (
    <div className="repo-skill-group">
      <div className="repo-skill-row" data-active={isSkillActive ? "true" : undefined}>
        <button
          type="button"
          className="repo-chevron-btn"
          aria-label={isExpanded ? `Collapse ${skill.name}` : `Expand ${skill.name}`}
          aria-expanded={isExpanded}
          onClick={() => onToggle(skill)}
        >
          <ChevronRightIcon
            size={13}
            aria-hidden="true"
            className={isExpanded ? "repo-chevron-open" : undefined}
          />
        </button>
        <button
          type="button"
          className="repo-skill-select"
          onClick={() => onSelectSkill(skill)}
        >
          <span className="repo-skill-name">
            <BookOpenIcon size={13} aria-hidden="true" />
            <span>{skill.name}</span>
          </span>
          {skill.description ? <span className="repo-skill-desc">{skill.description}</span> : null}
        </button>
      </div>

      {isExpanded ? (
        <div className="repo-skill-files">
          {skill.files.map((f) => {
            const relLabel = skill.dir ? f.path.slice(skill.dir.length + 1) : f.path;
            return (
              <button
                key={f.path}
                type="button"
                className="repo-file-btn"
                data-active={selectedPath === f.path ? "true" : undefined}
                onClick={() => onSelectFile(f.path)}
              >
                <FileTextIcon size={12} aria-hidden="true" />
                <span className="repo-file-label">{relLabel}</span>
              </button>
            );
          })}
          <div className="repo-skill-footer-actions">
            <button
              type="button"
              className="repo-inline-action"
              onClick={() => onAddFile(skill.dir)}
            >
              <FilePlus2Icon size={12} aria-hidden="true" />
              <span>Add file</span>
            </button>
            {skill.dir ? (
              <button
                type="button"
                className="repo-inline-action repo-inline-danger"
                disabled={deleting}
                onClick={() => onDeleteSkill(skill)}
              >
                <Trash2Icon size={12} aria-hidden="true" />
                <span>Delete skill</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function SkillsPage({ onSignedOut, onNotify }: SkillsPageProps) {
  const [data, setData] = useState<SkillsListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [expandedSkills, setExpandedSkills] = useState<Readonly<Record<string, boolean>>>({});
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedCommitOid, setSelectedCommitOid] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<RepoFileReadResponse | null>(null);
  const [latestFile, setLatestFile] = useState<RepoFileReadResponse | null>(null);
  const [fileCommits, setFileCommits] = useState<readonly RepoCommitEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [notFoundAtCommit, setNotFoundAtCommit] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editorError, setEditorError] = useState<{ message: string; code?: string } | null>(null);

  const [newSkillOpen, setNewSkillOpen] = useState(false);
  const [importSkillOpen, setImportSkillOpen] = useState(false);
  const [importSkillInitialTab, setImportSkillInitialTab] = useState<ImportSourceTab | undefined>(undefined);
  const [newSkillName, setNewSkillName] = useState("");
  const [newSkillDesc, setNewSkillDesc] = useState("");
  const [creatingSkill, setCreatingSkill] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFilePath, setNewFilePath] = useState("");
  const [creatingFile, setCreatingFile] = useState(false);

  const loadSkills = useCallback(
    async (selectIfEmpty?: string) => {
      setLoading(true);
      try {
        const res = await apiRequest<SkillsListResponse>("GET", "/api/skills");
        setData(res);
        setSelectedPath((current) => resolveInitialSkillPath(res, current, selectIfEmpty));
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
        setEditorError({
          message: err instanceof Error ? err.message : "Failed to load skills",
        });
      } finally {
        setLoading(false);
      }
    },
    [onSignedOut],
  );

  useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  const skillsCommitRef = useRef<string | null>(null);
  skillsCommitRef.current = data?.commit ?? null;
  const loadSeqRef = useRef(0);
  const historySeqRef = useRef(0);

  const commits = fileCommits;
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
      setImportSkillInitialTab("github");
      setImportSkillOpen(true);
      onNotify("GitHub connected");
    } else if (glStatus === "connected") {
      setImportSkillInitialTab("gitlab");
      setImportSkillOpen(true);
      onNotify("GitLab connected");
    } else if (ghError) {
      setEditorError({ message: ghError });
    } else if (glError) {
      setEditorError({ message: glError });
    }
  }, [onNotify]);

  const latestFileCommitOid = commits[0]?.oid ?? null;
  const viewingCommit = useMemo<RepoCommitEntry | null>(() => {
    if (!selectedCommitOid) return null;
    if (latestFileCommitOid && selectedCommitOid === latestFileCommitOid) return null;
    return commits.find((c) => c.oid === selectedCommitOid) ?? null;
  }, [commits, latestFileCommitOid, selectedCommitOid]);

  const loadFile = useCallback(
    async (path: string, atCommitOid: string | null) => {
      const seq = ++loadSeqRef.current;
      setFileLoading(true);
      setEditorError(null);
      setNotFoundAtCommit(false);
      try {
        const query = atCommitOid
          ? `path=${encodeURIComponent(path)}&at=${encodeURIComponent(atCommitOid)}`
          : `path=${encodeURIComponent(path)}${
              skillsCommitRef.current ? `&commit=${encodeURIComponent(skillsCommitRef.current)}` : ""
            }`;
        const res = await apiRequest<RepoFileReadResponse>("GET", `/api/skills/file?${query}`);
        if (seq !== loadSeqRef.current) return;
        setActiveFile(res);
        if (!atCommitOid) {
          setLatestFile(res);
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
        setActiveFile(null);
        if (atCommitOid && err instanceof ApiError && err.code === "file_not_found_at_commit") {
          setNotFoundAtCommit(true);
          return;
        }
        setEditorError({
          message: err instanceof Error ? err.message : `Failed to load ${path}`,
          code: err instanceof ApiError ? err.code : undefined,
        });
      } finally {
        if (seq === loadSeqRef.current) {
          setFileLoading(false);
        }
      }
    },
    [onSignedOut],
  );

  const loadFileHistory = useCallback(
    async (path: string, headCommit: string | null) => {
      const seq = ++historySeqRef.current;
      setHistoryLoading(true);
      try {
        const commitQuery = headCommit ? `&commit=${encodeURIComponent(headCommit)}` : "";
        const res = await apiRequest<RepoFileHistoryResponse>(
          "GET",
          `/api/skills/history?path=${encodeURIComponent(path)}${commitQuery}`,
        );
        if (seq !== historySeqRef.current) return;
        setFileCommits(res.commits);
      } catch (err) {
        if (seq !== historySeqRef.current) return;
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
        setFileCommits([]);
      } finally {
        if (seq === historySeqRef.current) {
          setHistoryLoading(false);
        }
      }
    },
    [onSignedOut],
  );

  useEffect(() => {
    setSelectedCommitOid(null);
  }, [selectedPath]);

  useEffect(() => {
    if (!selectedPath) {
      setFileCommits([]);
      setHistoryLoading(false);
      return;
    }
    void loadFileHistory(selectedPath, data?.commit ?? null);
  }, [selectedPath, data?.commit, loadFileHistory]);

  useEffect(() => {
    if (!selectedPath) {
      setActiveFile(null);
      setLatestFile(null);
      setNotFoundAtCommit(false);
      return;
    }
    void loadFile(selectedPath, viewingCommit?.oid ?? null);
  }, [selectedPath, viewingCommit?.oid, loadFile]);

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = data?.skills ?? [];
    if (!q) return list;
    return list.filter((s) => skillMatchesQuery(s, q));
  }, [data, query]);

  const otherFiles = useMemo(() => {
    if (!data) return [];
    const skillFileSet = new Set<string>();
    for (const s of data.skills) {
      for (const f of s.files) skillFileSet.add(f.path);
    }
    const q = query.trim().toLowerCase();
    return data.files.filter(
      (f) => !skillFileSet.has(f.path) && (!q || f.path.toLowerCase().includes(q)),
    );
  }, [data, query]);

  const handleSaveFile = async (path: string, content: string, message?: string) => {
    setSaving(true);
    setEditorError(null);
    try {
      const expectedSha = latestFile?.path === path ? latestFile.sha256 : activeFile?.path === path ? activeFile.sha256 : undefined;
      const res = await apiRequest<RepoFileWriteResponse>("PUT", "/api/skills/file", {
        path,
        content,
        ...(message ? { message } : {}),
        ...(expectedSha ? { ifMatch: `sha256:${expectedSha}` } : {}),
      });
      setSelectedCommitOid(null);
      await loadSkills(path);
      await loadFile(path, null);
      onNotify(res.changed ? `Saved ${path}` : "No changes");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setEditorError({
        message: err instanceof Error ? err.message : "Failed to save file",
        code: err instanceof ApiError ? err.code : undefined,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleDeletePath = async (path: string) => {
    setDeleting(true);
    setEditorError(null);
    try {
      const res = await apiRequest<RepoFileDeleteResponse>(
        "DELETE",
        `/api/skills/file?path=${encodeURIComponent(path)}`,
      );
      if (selectedPath === path || selectedPath?.startsWith(`${path}/`)) {
        setSelectedPath(null);
      }
      await loadSkills();
      onNotify(
        res.deletedFiles.length > 1
          ? `Deleted ${path} (${res.deletedFiles.length} files)`
          : `Deleted ${path}`,
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setEditorError({
        message: err instanceof Error ? err.message : "Failed to delete",
        code: err instanceof ApiError ? err.code : undefined,
      });
    } finally {
      setDeleting(false);
    }
  };

  const handleCreateSkill = async (e: FormEvent) => {
    e.preventDefault();
    const slug = slugifySkillName(newSkillName);
    if (!slug) {
      setModalError("Enter a valid skill name (letters, numbers, hyphens).");
      return;
    }
    setCreatingSkill(true);
    setModalError(null);
    const entryPath = `${slug}/SKILL.md`;
    try {
      await apiRequest<RepoFileWriteResponse>("PUT", "/api/skills/file", {
        path: entryPath,
        content: buildSkillTemplate(slug, newSkillDesc),
        message: `Add skill ${slug}`,
      });
      setNewSkillOpen(false);
      setNewSkillName("");
      setNewSkillDesc("");
      setExpandedSkills((prev) => ({ ...prev, [slug]: true }));
      await loadSkills(entryPath);
      onNotify(`Created skill ${slug}`);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : "Failed to create skill");
    } finally {
      setCreatingSkill(false);
    }
  };

  const handleCreateFile = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = newFilePath.trim();
    if (!cleaned) {
      setModalError("Enter a relative file path (e.g. my-skill/notes.md).");
      return;
    }
    setCreatingFile(true);
    setModalError(null);
    try {
      await apiRequest<RepoFileWriteResponse>("PUT", "/api/skills/file", {
        path: cleaned,
        content: cleaned.endsWith(".md") ? `# ${cleaned.split("/").pop()?.replace(/\.md$/i, "") ?? "Note"}\n\n` : "",
        message: `Create ${cleaned}`,
      });
      setNewFileOpen(false);
      setNewFilePath("");
      await loadSkills(cleaned);
      onNotify(`Created ${cleaned}`);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : "Failed to create file");
    } finally {
      setCreatingFile(false);
    }
  };

  const toggleSkillExpanded = (skill: SkillSummary) => {
    setExpandedSkills((prev) => ({ ...prev, [skill.id]: !prev[skill.id] }));
  };

  const handleSelectSkill = (skill: SkillSummary) => {
    setSelectedPath(skill.entryPath);
    setExpandedSkills((prev) => ({ ...prev, [skill.id]: true }));
  };

  const handleOpenAddFileInDir = (dir: string) => {
    setModalError(null);
    setNewFilePath(dir ? `${dir}/` : "");
    setNewFileOpen(true);
  };

  const handleConfirmDeleteSkill = (skill: SkillSummary) => {
    if (window.confirm(`Delete skill "${skill.name}" and all ${skill.files.length} file(s)?`)) {
      void handleDeletePath(skill.dir);
    }
  };

  const handleSelectCommit = (commit: RepoCommitEntry) => {
    if (latestFileCommitOid && commit.oid === latestFileCommitOid) {
      setSelectedCommitOid(null);
      return;
    }
    setSelectedCommitOid((prev) => (prev === commit.oid ? null : commit.oid));
  };

  const handleRestoreCommit = async () => {
    if (!viewingCommit || !activeFile || activeFile.isBinary || activeFile.content === null || restoring) {
      return;
    }
    setRestoring(true);
    setEditorError(null);
    try {
      const targetPath = activeFile.path;
      const expectedSha = latestFile?.path === targetPath ? latestFile.sha256 : undefined;
      await apiRequest<RepoFileWriteResponse>("PUT", "/api/skills/file", {
        path: targetPath,
        content: activeFile.content,
        message: `Restore ${targetPath} from ${viewingCommit.shortOid}`,
        ...(expectedSha ? { ifMatch: `sha256:${expectedSha}` } : {}),
      });
      setSelectedCommitOid(null);
      await loadSkills(targetPath);
      await loadFile(targetPath, null);
      onNotify(`Restored ${targetPath} from ${viewingCommit.shortOid}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setEditorError({
        message: err instanceof Error ? err.message : "Failed to restore version",
        code: err instanceof ApiError ? err.code : undefined,
      });
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="apps-layout repo-layout-with-history">
      <aside className="apps-sidebar repo-sidebar" aria-label="Skills explorer">
        <div className="repo-rail-head">
          <div>
            <h1 className="repo-rail-title">Skills</h1>
            <p className="repo-rail-sub">
              {data
                ? `${data.skills.length} ${data.skills.length === 1 ? "skill" : "skills"} · ${data.files.length} ${data.files.length === 1 ? "file" : "files"}`
                : "Loading…"}
            </p>
          </div>
          <div className="repo-rail-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setImportSkillOpen(true)}
            >
              <DownloadIcon size={13} aria-hidden="true" />
              <span>Import</span>
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setModalError(null);
                setNewSkillOpen(true);
              }}
            >
              <PlusIcon size={13} aria-hidden="true" />
              <span>New skill</span>
            </button>
          </div>
        </div>

        <div className="search-wrap">
          <SearchIcon size={14} className="search-icon" aria-hidden="true" />
          <input
            type="search"
            className="search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter skills & files…"
            aria-label="Filter skills and files"
          />
        </div>

        <div className="repo-tree-scroll">
          {loading && !data ? (
            <div className="repo-tree-skeleton" aria-busy="true">
              <div className="skeleton-line skeleton-title" />
              <div className="skeleton-line skeleton-desc" />
              <div className="skeleton-line skeleton-title" />
            </div>
          ) : filteredSkills.length === 0 && otherFiles.length === 0 ? (
            <div className="repo-tree-empty">
              <p>No skills yet</p>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setModalError(null);
                  setNewSkillOpen(true);
                }}
              >
                New skill
              </button>
            </div>
          ) : (
            <>
              {filteredSkills.length > 0 ? (
                <div className="repo-section">
                  <div className="repo-section-label">SKILLS</div>
                  <div className="repo-list">
                    {filteredSkills.map((skill) => (
                      <SkillTreeGroup
                        key={skill.id}
                        skill={skill}
                        isExpanded={Boolean(expandedSkills[skill.id])}
                        selectedPath={selectedPath}
                        deleting={deleting}
                        onToggle={toggleSkillExpanded}
                        onSelectSkill={handleSelectSkill}
                        onSelectFile={setSelectedPath}
                        onAddFile={handleOpenAddFileInDir}
                        onDeleteSkill={handleConfirmDeleteSkill}
                      />
                    ))}
                  </div>
                </div>
              ) : null}

              {otherFiles.length > 0 ? (
                <div className="repo-section">
                  <div className="repo-section-head">
                    <span className="repo-section-label">OTHER FILES</span>
                    <button
                      type="button"
                      className="repo-inline-action"
                      onClick={() => {
                        setModalError(null);
                        setNewFilePath("");
                        setNewFileOpen(true);
                      }}
                    >
                      <FilePlus2Icon size={12} aria-hidden="true" />
                      <span>New file</span>
                    </button>
                  </div>
                  <div className="repo-list">
                    {otherFiles.map((f) => (
                      <button
                        key={f.path}
                        type="button"
                        className="repo-file-btn"
                        data-active={selectedPath === f.path ? "true" : undefined}
                        onClick={() => setSelectedPath(f.path)}
                      >
                        <FileTextIcon size={12} aria-hidden="true" />
                        <span className="repo-file-label">{f.path}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      </aside>

      <section className="apps-main repo-main">
        <RepoFileEditor
          file={activeFile}
          selectedPath={selectedPath}
          loading={fileLoading}
          syncHint="/Users/Shared/mcpfs/skills/"
          viewingCommit={viewingCommit}
          notFoundAtCommit={notFoundAtCommit}
          saving={saving}
          restoring={restoring}
          deleting={deleting}
          error={editorError}
          onClearError={() => setEditorError(null)}
          onSave={handleSaveFile}
          onDelete={handleDeletePath}
          onBackToLatest={() => setSelectedCommitOid(null)}
          onRestoreCommit={handleRestoreCommit}
        />
      </section>

      <aside className="repo-history-rail" aria-label="History">
        <div className="repo-history-rail-head">
          <div className="repo-history-rail-title">
            <GitCommitHorizontalIcon size={14} aria-hidden="true" />
            <span>History</span>
          </div>
          {commits.length > 0 ? (
            <span className="repo-history-count">{commits.length}</span>
          ) : null}
        </div>

        <div className="repo-history-rail-scroll">
          {(loading && !data) || (historyLoading && commits.length === 0) ? (
            <div className="repo-tree-skeleton" aria-busy="true">
              <div className="skeleton-line skeleton-title" />
              <div className="skeleton-line skeleton-desc" />
              <div className="skeleton-line skeleton-title" />
            </div>
          ) : !selectedPath ? (
            <p className="repo-history-empty">Select a file</p>
          ) : commits.length === 0 ? (
            <p className="repo-history-empty">No history for this file</p>
          ) : (
            <ul className="repo-history-list">
              {commits.map((c, idx) => {
                const isLatest = idx === 0;
                const isActive = viewingCommit ? viewingCommit.oid === c.oid : isLatest;
                return (
                  <li key={c.oid}>
                    <button
                      type="button"
                      className="repo-history-item"
                      data-active={isActive ? "true" : undefined}
                      aria-current={isActive ? "true" : undefined}
                      onClick={() => handleSelectCommit(c)}
                    >
                      <span className="repo-history-item-top">
                        <code className="repo-commit-sha">{c.shortOid}</code>
                        {isLatest ? <span className="repo-latest-pill">Latest</span> : null}
                        <span className="repo-commit-time">
                          {formatRelativeTime(new Date(c.timestamp).toISOString())}
                        </span>
                      </span>
                      <span className="repo-history-msg">{c.message}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      <Dialog open={newSkillOpen} onOpenChange={setNewSkillOpen}>
        <DialogBackdrop className="backdrop" />
        <DialogContent className="dialog-content">
          <div className="dialog-header">
            <div>
              <DialogTitle className="dialog-title">New skill</DialogTitle>
              <DialogDescription className="sr-only">Create a new skill</DialogDescription>
            </div>
            <DialogClose className="icon-btn" aria-label="Close">
              <XIcon size={16} />
            </DialogClose>
          </div>
          <form className="form-stack" onSubmit={(e) => void handleCreateSkill(e)}>
            <label className="field">
              <span className="field-label">Skill name</span>
              <input
                type="text"
                className="field-input"
                value={newSkillName}
                onChange={(e) => setNewSkillName(e.target.value)}
                placeholder="code-review"
                required
                autoFocus
              />
            </label>
            <label className="field">
              <span className="field-label">Description</span>
              <input
                type="text"
                className="field-input"
                value={newSkillDesc}
                onChange={(e) => setNewSkillDesc(e.target.value)}
                placeholder="Checklist for reviewing pull requests"
              />
            </label>
            {modalError ? <p className="field-error">{modalError}</p> : null}
            <div className="dialog-actions">
              <DialogClose className="btn">Cancel</DialogClose>
              <button type="submit" className="btn btn-primary" disabled={creatingSkill}>
                {creatingSkill ? "Creating…" : "Create skill"}
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={newFileOpen} onOpenChange={setNewFileOpen}>
        <DialogBackdrop className="backdrop" />
        <DialogContent className="dialog-content">
          <div className="dialog-header">
            <div>
              <DialogTitle className="dialog-title">New file</DialogTitle>
              <DialogDescription className="sr-only">Create a new skill file</DialogDescription>
            </div>
            <DialogClose className="icon-btn" aria-label="Close">
              <XIcon size={16} />
            </DialogClose>
          </div>
          <form className="form-stack" onSubmit={(e) => void handleCreateFile(e)}>
            <label className="field">
              <span className="field-label">Relative path</span>
              <input
                type="text"
                className="field-input mono"
                value={newFilePath}
                onChange={(e) => setNewFilePath(e.target.value)}
                placeholder="my-skill/reference.md"
                required
                autoFocus
              />
            </label>
            {modalError ? <p className="field-error">{modalError}</p> : null}
            <div className="dialog-actions">
              <DialogClose className="btn">Cancel</DialogClose>
              <button type="submit" className="btn btn-primary" disabled={creatingFile}>
                {creatingFile ? "Creating…" : "Create file"}
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <SkillImportDialog
        open={importSkillOpen}
        {...(importSkillInitialTab ? { initialTab: importSkillInitialTab } : {})}
        onOpenChange={setImportSkillOpen}
        onSignedOut={onSignedOut}
        onImported={(res) => {
          const targetPath = `${res.skill}/SKILL.md`;
          setExpandedSkills((prev) => ({ ...prev, [res.skill]: true }));
          setSelectedCommitOid(null);
          void loadSkills(targetPath);
          void loadFile(targetPath, null);
          onNotify(`Imported skill ${res.skill} (${res.fileCount} files)`);
        }}
      />
    </div>
  );
}
