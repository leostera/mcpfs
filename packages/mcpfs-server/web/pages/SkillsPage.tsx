import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import {
  ArrowLeftIcon,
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
import { completeSkillWrite, receiveSkillHead, type SkillEditorBuffers } from "../skill-editor-buffers";
import { isPlainLeftClick, parseSkillLocation, skillHref } from "../skill-workspace-navigation";

interface SkillsPageProps {
  readonly pathname?: string;
  readonly search?: string;
  readonly onNavigate: (to: string) => void;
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

function skillMatchesQuery(skill: SkillSummary, q: string): boolean {
  return (
    skill.name.toLowerCase().includes(q) ||
    skill.description.toLowerCase().includes(q) ||
    skill.dir.toLowerCase().includes(q) ||
    skill.files.some((f) => f.path.toLowerCase().includes(q))
  );
}

export function SkillsListRows({ skills, onNavigate }: {
  readonly skills: readonly SkillSummary[];
  readonly onNavigate: (to: string) => void;
}) {
  return (
    <div className="list-surface entity-list">
      {skills.map((skill) => {
        const href = skillHref(skill.entryPath);
        return (
          <a key={skill.id} href={href} className="entity-row" onClick={(event) => {
            if (!isPlainLeftClick(event)) return;
            event.preventDefault();
            onNavigate(href);
          }}>
            <BookOpenIcon size={16} aria-hidden="true" />
            <span className="entity-row-main">
              <span className="entity-row-name">{skill.name}</span>
              <span className="entity-row-description">{skill.description || skill.entryPath}</span>
            </span>
            <span className="entity-row-meta">{skill.files.length} {skill.files.length === 1 ? "file" : "files"}</span>
            <ChevronRightIcon size={14} aria-hidden="true" />
          </a>
        );
      })}
    </div>
  );
}

export function SkillsPage({ pathname = "/skills", search = "", onNavigate, onSignedOut, onNotify }: SkillsPageProps) {
  const location = useMemo(() => parseSkillLocation(pathname, search), [pathname, search]);
  const detailOpen = pathname !== "/skills" && pathname !== "/skills/";
  const selectedPath = location?.filePath ?? null;
  const selectedCommitOid = location?.commitOid ?? null;
  const [filesOpen, setFilesOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [data, setData] = useState<SkillsListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [activeFile, setActiveFile] = useState<RepoFileReadResponse | null>(null);
  const [buffers, setBuffers] = useState<SkillEditorBuffers>({});
  const mutationScopeRef = useRef(0);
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
  const [newSkillName, setNewSkillName] = useState("");
  const [newSkillDesc, setNewSkillDesc] = useState("");
  const [creatingSkill, setCreatingSkill] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFilePath, setNewFilePath] = useState("");
  const [creatingFile, setCreatingFile] = useState(false);
  const skillsLoadSeqRef = useRef(0);

  const loadSkills = useCallback(
    async (mutationScope?: number) => {
      const seq = ++skillsLoadSeqRef.current;
      const isCurrent = () => seq === skillsLoadSeqRef.current &&
        (mutationScope === undefined || mutationScope === mutationScopeRef.current);
      setLoading(true);
      try {
        const res = await apiRequest<SkillsListResponse>("GET", "/api/skills");
        if (!isCurrent()) return;
        skillsCommitRef.current = res.commit;
        setData(res);
      } catch (err) {
        if (!isCurrent()) return;
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
        setEditorError({
          message: err instanceof Error ? err.message : "Failed to load skills",
        });
      } finally {
        if (seq === skillsLoadSeqRef.current) setLoading(false);
      }
    },
    [onSignedOut],
  );

  useEffect(() => {
    void loadSkills();
    return () => { skillsLoadSeqRef.current += 1; };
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
      onNotify("GitHub connected");
      onNavigate("/skills/import?source=github");
    } else if (glStatus === "connected") {
      onNotify("GitLab connected");
      onNavigate("/skills/import?source=gitlab");
    } else if (ghError) {
      setEditorError({ message: ghError });
    } else if (glError) {
      setEditorError({ message: glError });
    }
  }, [onNavigate, onNotify]);

  const latestFileCommitOid = commits[0]?.oid ?? null;
  const viewingCommit = useMemo<RepoCommitEntry | null>(() => {
    if (!selectedCommitOid) return null;
    if (latestFileCommitOid && selectedCommitOid === latestFileCommitOid) return null;
    return commits.find((c) => c.oid === selectedCommitOid) ?? {
      oid: selectedCommitOid,
      shortOid: selectedCommitOid.slice(0, 7),
      message: "Historical version",
      author: "",
      timestamp: 0,
    };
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
        // A historical deep link must still capture HEAD for conditional restores.
        const latestQuery = `path=${encodeURIComponent(path)}${
          skillsCommitRef.current ? `&commit=${encodeURIComponent(skillsCommitRef.current)}` : ""
        }`;
        const [res, latest] = await Promise.all([
          apiRequest<RepoFileReadResponse>("GET", `/api/skills/file?${query}`),
          atCommitOid ? apiRequest<RepoFileReadResponse>("GET", `/api/skills/file?${latestQuery}`) : Promise.resolve(null),
        ]);
        if (seq !== loadSeqRef.current) return;
        setActiveFile(res);
        setLatestFile(latest ?? res);
        setBuffers((current) => receiveSkillHead(current, latest ?? res));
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

  const setSelectedCommitOid = (oid: string | null) => {
    if (location && selectedPath && oid !== selectedCommitOid) {
      onNavigate(skillHref(location.entryPath, selectedPath, oid));
    }
  };

  const selectFile = (path: string) => {
    const owner = data?.skills.find((skill) => skill.entryPath === location?.entryPath &&
      (skill.files.some((file) => file.path === path) || (skill.dir && path.startsWith(`${skill.dir}/`)))) ??
      data?.skills.find((skill) => skill.files.some((file) => file.path === path));
    onNavigate(skillHref(owner?.entryPath ?? path, path));
    setFilesOpen(false);
  };

  const currentSkill = data?.skills.find((skill) => skill.entryPath === location?.entryPath);
  const detailFiles = currentSkill?.files ?? data?.files.filter((file) => file.path === location?.entryPath) ?? [];
  const validSelection = detailFiles.some((file) => file.path === selectedPath);
  const missingDetail = detailOpen && !loading && (!location || !validSelection);

  useEffect(() => {
    setFilesOpen(false);
    setHistoryOpen(false);
  }, [pathname]);

  useEffect(() => {
    setSaving(false);
    setRestoring(false);
    setDeleting(false);
    setCreatingSkill(false);
    setCreatingFile(false);
    setNewSkillOpen(false);
    setNewFileOpen(false);
    setModalError(null);
    return () => { mutationScopeRef.current += 1; };
  }, [pathname, search]);

  useEffect(() => () => {
    loadSeqRef.current += 1;
    historySeqRef.current += 1;
  }, [selectedPath]);

  useEffect(() => {
    if (!selectedPath || !validSelection) {
      historySeqRef.current += 1;
      setFileCommits([]);
      setHistoryLoading(false);
      return;
    }
    void loadFileHistory(selectedPath, data?.commit ?? null);
  }, [selectedPath, validSelection, data?.commit, loadFileHistory]);

  useEffect(() => {
    if (!selectedPath || !validSelection) {
      loadSeqRef.current += 1;
      setActiveFile(null);
      setLatestFile(null);
      setNotFoundAtCommit(false);
      return;
    }
    void loadFile(selectedPath, viewingCommit?.oid ?? null);
  }, [selectedPath, validSelection, viewingCommit?.oid, loadFile]);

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
    const scope = mutationScopeRef.current;
    setSaving(true);
    setEditorError(null);
    try {
      const expectedSha = buffers[path]?.sha256 ??
        (latestFile?.path === path ? latestFile.sha256 : activeFile?.path === path ? activeFile.sha256 : undefined);
      const res = await apiRequest<RepoFileWriteResponse>("PUT", "/api/skills/file", {
        path,
        content,
        ...(message ? { message } : {}),
        ...(expectedSha ? { ifMatch: `sha256:${expectedSha}` } : {}),
      });
      if (scope !== mutationScopeRef.current) return;
      setBuffers((current) => completeSkillWrite(current, path, content, res.sha256));
      await loadSkills(scope);
      if (scope !== mutationScopeRef.current) return;
      await loadFile(path, null);
      if (scope !== mutationScopeRef.current) return;
      setSelectedCommitOid(null);
      onNotify(res.changed ? `Saved ${path}` : "No changes");
    } catch (err) {
      if (scope !== mutationScopeRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setEditorError({
        message: err instanceof Error ? err.message : "Failed to save file",
        code: err instanceof ApiError ? err.code : undefined,
      });
    } finally {
      if (scope === mutationScopeRef.current) setSaving(false);
    }
  };

  const handleDeletePath = async (path: string) => {
    const scope = mutationScopeRef.current;
    setDeleting(true);
    setEditorError(null);
    try {
      const res = await apiRequest<RepoFileDeleteResponse>(
        "DELETE",
        `/api/skills/file?path=${encodeURIComponent(path)}`,
      );
      if (scope !== mutationScopeRef.current) return;
      await loadSkills(scope);
      if (scope !== mutationScopeRef.current) return;
      setBuffers((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== path && !key.startsWith(`${path}/`))));
      if (selectedPath === path || selectedPath?.startsWith(`${path}/`)) {
        onNavigate("/skills");
      }
      onNotify(
        res.deletedFiles.length > 1
          ? `Deleted ${path} (${res.deletedFiles.length} files)`
          : `Deleted ${path}`,
      );
    } catch (err) {
      if (scope !== mutationScopeRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setEditorError({
        message: err instanceof Error ? err.message : "Failed to delete",
        code: err instanceof ApiError ? err.code : undefined,
      });
    } finally {
      if (scope === mutationScopeRef.current) setDeleting(false);
    }
  };

  const handleCreateSkill = async (e: FormEvent) => {
    e.preventDefault();
    const slug = slugifySkillName(newSkillName);
    if (!slug) {
      setModalError("Enter a valid skill name (letters, numbers, hyphens).");
      return;
    }
    const scope = mutationScopeRef.current;
    setCreatingSkill(true);
    setModalError(null);
    const entryPath = `${slug}/SKILL.md`;
    try {
      await apiRequest<RepoFileWriteResponse>("PUT", "/api/skills/file", {
        path: entryPath,
        content: buildSkillTemplate(slug, newSkillDesc),
        message: `Add skill ${slug}`,
      });
      if (scope !== mutationScopeRef.current) return;
      setNewSkillOpen(false);
      setNewSkillName("");
      setNewSkillDesc("");
      await loadSkills(scope);
      if (scope !== mutationScopeRef.current) return;
      onNavigate(skillHref(entryPath));
      onNotify(`Created skill ${slug}`);
    } catch (err) {
      if (scope !== mutationScopeRef.current) return;
      setModalError(err instanceof Error ? err.message : "Failed to create skill");
    } finally {
      if (scope === mutationScopeRef.current) setCreatingSkill(false);
    }
  };

  const handleCreateFile = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = newFilePath.trim();
    if (!cleaned) {
      setModalError("Enter a relative file path (e.g. my-skill/notes.md).");
      return;
    }
    const scope = mutationScopeRef.current;
    setCreatingFile(true);
    setModalError(null);
    try {
      await apiRequest<RepoFileWriteResponse>("PUT", "/api/skills/file", {
        path: cleaned,
        content: cleaned.endsWith(".md") ? `# ${cleaned.split("/").pop()?.replace(/\.md$/i, "") ?? "Note"}\n\n` : "",
        message: `Create ${cleaned}`,
      });
      if (scope !== mutationScopeRef.current) return;
      setNewFileOpen(false);
      setNewFilePath("");
      await loadSkills(scope);
      if (scope !== mutationScopeRef.current) return;
      selectFile(cleaned);
      onNotify(`Created ${cleaned}`);
    } catch (err) {
      if (scope !== mutationScopeRef.current) return;
      setModalError(err instanceof Error ? err.message : "Failed to create file");
    } finally {
      if (scope === mutationScopeRef.current) setCreatingFile(false);
    }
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
    setSelectedCommitOid(selectedCommitOid === commit.oid ? null : commit.oid);
    setHistoryOpen(false);
  };

  const handleRestoreCommit = async () => {
    if (!viewingCommit || !activeFile || activeFile.isBinary || activeFile.content === null || restoring) {
      return;
    }
    const scope = mutationScopeRef.current;
    const targetPath = activeFile.path;
    const content = activeFile.content;
    const shortOid = viewingCommit.shortOid;
    setRestoring(true);
    setEditorError(null);
    try {
      const expectedSha = latestFile?.path === targetPath ? latestFile.sha256 : undefined;
      const res = await apiRequest<RepoFileWriteResponse>("PUT", "/api/skills/file", {
        path: targetPath,
        content,
        message: `Restore ${targetPath} from ${shortOid}`,
        ...(expectedSha ? { ifMatch: `sha256:${expectedSha}` } : {}),
      });
      if (scope !== mutationScopeRef.current) return;
      setBuffers((current) => completeSkillWrite(current, targetPath, content, res.sha256));
      await loadSkills(scope);
      if (scope !== mutationScopeRef.current) return;
      // Returning to latest intentionally changes the route; do it only after refreshing HEAD.
      setSelectedCommitOid(null);
      onNotify(`Restored ${targetPath} from ${shortOid}`);
    } catch (err) {
      if (scope !== mutationScopeRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setEditorError({
        message: err instanceof Error ? err.message : "Failed to restore version",
        code: err instanceof ApiError ? err.code : undefined,
      });
    } finally {
      if (scope === mutationScopeRef.current) setRestoring(false);
    }
  };

  return (
    <>
      {!detailOpen ? (
        <section className="page-container skills-index" aria-label="Skills">
          <div className="page-head">
            <h1 className="page-title">Skills</h1>
            <div className="repo-rail-actions">
              <a href="/skills/import" className="btn-secondary" onClick={(event) => {
                if (!isPlainLeftClick(event)) return;
                event.preventDefault();
                onNavigate("/skills/import");
              }}><DownloadIcon size={14} aria-hidden="true" />Import</a>
              <button type="button" className="btn-primary" onClick={() => {
                setModalError(null);
                setNewSkillOpen(true);
              }}><PlusIcon size={14} aria-hidden="true" />New skill</button>
              <button type="button" className="btn-secondary" onClick={() => handleOpenAddFileInDir("")}>
                <FilePlus2Icon size={14} aria-hidden="true" />New file
              </button>
            </div>
          </div>
          <div className="search-wrap">
            <SearchIcon size={14} className="search-icon" aria-hidden="true" />
            <input type="search" className="search-input" value={query}
              onChange={(event) => setQuery(event.target.value)} placeholder="Filter skills & files…"
              aria-label="Filter skills and files" />
          </div>
          {editorError ? <div className="alert-banner alert-error" role="alert">{editorError.message}</div> : null}
          {loading && !data ? (
            <div className="list-surface" aria-busy="true" aria-label="Loading skills">
              {Array.from({ length: 4 }, (_, index) => <div key={index} className="list-row skeleton-row" />)}
            </div>
          ) : filteredSkills.length === 0 && otherFiles.length === 0 ? (
            <div className="empty-state">
              <h2 className="empty-title">{query.trim() ? "No matching skills or files" : "No skills yet"}</h2>
              {query.trim() ? <button type="button" className="btn-secondary" onClick={() => setQuery("")}>Clear filter</button> : null}
            </div>
          ) : (
            <>
              {filteredSkills.length > 0 ? <SkillsListRows skills={filteredSkills} onNavigate={onNavigate} /> : null}
              {otherFiles.length > 0 ? (
                <section aria-label="Other files">
                  <h2 className="repo-section-label">Other files</h2>
                  <div className="list-surface entity-list">
                    {otherFiles.map((file) => (
                      <a key={file.path} href={skillHref(file.path)} className="entity-row" onClick={(event) => {
                        if (!isPlainLeftClick(event)) return;
                        event.preventDefault();
                        selectFile(file.path);
                      }}>
                        <FileTextIcon size={14} aria-hidden="true" />
                        <span className="entity-row-main entity-row-name">{file.path}</span>
                        <ChevronRightIcon size={14} aria-hidden="true" />
                      </a>
                    ))}
                  </div>
                </section>
              ) : null}
            </>
          )}
        </section>
      ) : (
        <section className="skill-detail" aria-label={currentSkill?.name ?? location?.entryPath ?? "Skill"}>
          <header className="skill-detail-head">
            <a href="/skills" className="btn-secondary" onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              onNavigate("/skills");
            }}><ArrowLeftIcon size={14} aria-hidden="true" />Skills</a>
            <h1 className="page-title">{currentSkill?.name ?? location?.entryPath ?? "Skill not found"}</h1>
            <div className="repo-rail-actions">
              <button type="button" className="btn-secondary" aria-expanded={filesOpen} onClick={() => {
                setFilesOpen((open) => !open);
                setHistoryOpen(false);
              }}>Files</button>
              <button type="button" className="btn-secondary" aria-expanded={historyOpen} onClick={() => {
                setHistoryOpen((open) => !open);
                setFilesOpen(false);
              }}><GitCommitHorizontalIcon size={14} aria-hidden="true" />History</button>
              <button type="button" className="btn-secondary" onClick={() => handleOpenAddFileInDir(currentSkill?.dir ?? "")}>
                <FilePlus2Icon size={14} aria-hidden="true" />Add file
              </button>
              {currentSkill?.dir ? <button type="button" className="btn-ghost-danger-sm" disabled={deleting}
                onClick={() => handleConfirmDeleteSkill(currentSkill)}><Trash2Icon size={14} aria-hidden="true" />Delete skill</button> : null}
            </div>
          </header>
          {missingDetail && editorError ? <div className="alert-banner alert-error" role="alert">{editorError.message}</div> : null}
          {missingDetail ? (
            <div className="empty-state" role="status">
              <h2 className="empty-title">Skill or file not found</h2>
              <p className="muted-sm">It may have been moved or deleted. Choose a skill from the list.</p>
            </div>
          ) : (
            <div className="skill-detail-body apps-layout repo-layout-with-history"
              data-files-open={filesOpen ? "true" : undefined} data-history-open={historyOpen ? "true" : undefined}>
              <aside className="apps-sidebar repo-sidebar" aria-label="Skill files">
                <div className="repo-rail-head"><h2 className="repo-rail-title">Files</h2>
                  <button type="button" className="icon-btn" aria-label="Close files" onClick={() => setFilesOpen(false)}>
                    <XIcon size={14} aria-hidden="true" />
                  </button>
                </div>
                <div className="repo-tree-scroll">
                  {detailFiles.map((file) => (
                    <a key={file.path} href={skillHref(location?.entryPath ?? file.path, file.path)} className="repo-file-btn"
                      aria-current={selectedPath === file.path ? "page" : undefined}
                      data-active={selectedPath === file.path ? "true" : undefined}
                      onClick={(event) => {
                        if (!isPlainLeftClick(event)) return;
                        event.preventDefault();
                        selectFile(file.path);
                      }}>
                      <FileTextIcon size={12} aria-hidden="true" />
                      <span className="repo-file-label">{currentSkill?.dir ? file.path.slice(currentSkill.dir.length + 1) : file.path}</span>
                    </a>
                  ))}
                </div>
              </aside>
              <section className="apps-main repo-main">
        <RepoFileEditor
          key={`${selectedPath ?? ""}@${viewingCommit?.oid ?? "HEAD"}`}
          file={activeFile?.path === selectedPath ? activeFile : null}
          draft={viewingCommit ? activeFile?.content ?? "" : (selectedPath ? buffers[selectedPath]?.draft : undefined) ?? activeFile?.content ?? ""}
          savedContent={(selectedPath ? buffers[selectedPath]?.saved : undefined) ?? activeFile?.content ?? ""}
          onDraftChange={(draft) => {
            if (!selectedPath || viewingCommit) return;
            setBuffers((current) => {
              const buffer = current[selectedPath];
              return buffer ? { ...current, [selectedPath]: { ...buffer, draft } } : current;
            });
          }}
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
            </div>
          )}
        </section>
      )}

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
    </>
  );
}
