import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import {
  FilePlus2Icon,
  FileTextIcon,
  FolderGit2Icon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  ApiError,
  apiRequest,
  formatBytes,
  type RepoFileDeleteResponse,
  type RepoFileReadResponse,
  type RepoFileWriteResponse,
  type WorkspacesListResponse,
  type WorkspaceSummary,
  type WorkspaceTreeResponse,
} from "../api";
import { RepoFileEditor } from "../components/RepoFileEditor";

interface WorkspacesPageProps {
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
}

function pickNextWorkspace(
  workspaces: readonly WorkspaceSummary[],
  current: string | null,
  preferWs?: string,
): string | null {
  if (preferWs && workspaces.some((w) => w.name === preferWs)) return preferWs;
  if (current && workspaces.some((w) => w.name === current)) return current;
  return workspaces[0]?.name ?? null;
}

function pickNextWorkspaceFile(
  res: WorkspaceTreeResponse,
  current: string | null,
  preferFile?: string,
): string | null {
  if (preferFile) return preferFile;
  if (current && res.files.some((f) => f.path === current)) return current;
  const firstReadable = res.files.find((f) => f.path !== ".gitkeep") ?? res.files[0];
  return firstReadable?.path ?? null;
}

export function WorkspacesPage({ onSignedOut, onNotify }: WorkspacesPageProps) {
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceSummary[]>([]);
  const [wsLoading, setWsLoading] = useState(true);
  const [selectedWs, setSelectedWs] = useState<string | null>(null);
  const [tree, setTree] = useState<WorkspaceTreeResponse | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [query, setQuery] = useState("");

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<RepoFileReadResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editorError, setEditorError] = useState<{ message: string; code?: string } | null>(null);

  const [newWsOpen, setNewWsOpen] = useState(false);
  const [newWsName, setNewWsName] = useState("");
  const [creatingWs, setCreatingWs] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFilePath, setNewFilePath] = useState("");
  const [creatingFile, setCreatingFile] = useState(false);

  const loadWorkspaces = useCallback(
    async (preferWs?: string) => {
      setWsLoading(true);
      try {
        const res = await apiRequest<WorkspacesListResponse>("GET", "/api/workspaces");
        setWorkspaces(res.workspaces);
        setSelectedWs((current) => pickNextWorkspace(res.workspaces, current, preferWs));
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
        setEditorError({
          message: err instanceof Error ? err.message : "Failed to load workspaces",
        });
      } finally {
        setWsLoading(false);
      }
    },
    [onSignedOut],
  );

  useEffect(() => {
    void loadWorkspaces();
  }, [loadWorkspaces]);

  const loadTree = useCallback(
    async (wsName: string, preferFile?: string) => {
      setTreeLoading(true);
      setEditorError(null);
      try {
        const res = await apiRequest<WorkspaceTreeResponse>(
          "GET",
          `/api/workspaces/${encodeURIComponent(wsName)}/tree`,
        );
        setTree(res);
        setSelectedPath((current) => pickNextWorkspaceFile(res, current, preferFile));
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
        setTree(null);
        setEditorError({
          message: err instanceof Error ? err.message : `Failed to load workspace "${wsName}"`,
        });
      } finally {
        setTreeLoading(false);
      }
    },
    [onSignedOut],
  );

  useEffect(() => {
    if (!selectedWs) {
      setTree(null);
      setSelectedPath(null);
      setActiveFile(null);
      return;
    }
    setSelectedPath(null);
    setActiveFile(null);
    void loadTree(selectedWs);
  }, [selectedWs, loadTree]);

  const loadFile = useCallback(
    async (wsName: string, relPath: string) => {
      setFileLoading(true);
      setEditorError(null);
      try {
        const res = await apiRequest<RepoFileReadResponse>(
          "GET",
          `/api/workspaces/${encodeURIComponent(wsName)}/file?path=${encodeURIComponent(relPath)}`,
        );
        setActiveFile(res);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
        setActiveFile(null);
        setEditorError({
          message: err instanceof Error ? err.message : `Failed to read ${relPath}`,
          code: err instanceof ApiError ? err.code : undefined,
        });
      } finally {
        setFileLoading(false);
      }
    },
    [onSignedOut],
  );

  useEffect(() => {
    if (!selectedWs || !selectedPath) {
      setActiveFile(null);
      return;
    }
    void loadFile(selectedWs, selectedPath);
  }, [selectedWs, selectedPath, loadFile]);

  const filteredFiles = useMemo(() => {
    const list = tree?.files ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter((f) => f.path.toLowerCase().includes(q));
  }, [tree, query]);

  const handleSaveFile = async (path: string, content: string, message?: string) => {
    if (!selectedWs) return;
    setSaving(true);
    setEditorError(null);
    try {
      const res = await apiRequest<RepoFileWriteResponse>(
        "PUT",
        `/api/workspaces/${encodeURIComponent(selectedWs)}/file`,
        {
          path,
          content,
          ...(message ? { message } : {}),
        },
      );
      await loadTree(selectedWs, path);
      await loadFile(selectedWs, path);
      onNotify(res.changed ? `Saved ${path}` : "No changes to commit");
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

  const handleDeleteFile = async (path: string) => {
    if (!selectedWs) return;
    setDeleting(true);
    setEditorError(null);
    try {
      await apiRequest<RepoFileDeleteResponse>(
        "DELETE",
        `/api/workspaces/${encodeURIComponent(selectedWs)}/file?path=${encodeURIComponent(path)}`,
      );
      if (selectedPath === path) {
        setSelectedPath(null);
      }
      await loadTree(selectedWs);
      onNotify(`Deleted ${path}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setEditorError({
        message: err instanceof Error ? err.message : "Failed to delete file",
        code: err instanceof ApiError ? err.code : undefined,
      });
    } finally {
      setDeleting(false);
    }
  };

  const handleCreateWorkspace = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = newWsName.trim().toLowerCase();
    if (!cleaned) {
      setModalError("Enter a workspace name (lowercase letters, numbers, hyphens).");
      return;
    }
    setCreatingWs(true);
    setModalError(null);
    try {
      await apiRequest("POST", `/api/workspaces/${encodeURIComponent(cleaned)}`);
      setNewWsOpen(false);
      setNewWsName("");
      await loadWorkspaces(cleaned);
      onNotify(`Created workspace ${cleaned}`);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : "Failed to create workspace");
    } finally {
      setCreatingWs(false);
    }
  };

  const handleDeleteWorkspace = async (wsName: string) => {
    if (!window.confirm(`Permanently delete workspace "${wsName}" and its Git repository?`)) {
      return;
    }
    setDeleting(true);
    setEditorError(null);
    try {
      await apiRequest("DELETE", `/api/workspaces/${encodeURIComponent(wsName)}`);
      if (selectedWs === wsName) {
        setSelectedWs(null);
      }
      await loadWorkspaces();
      onNotify(`Deleted workspace ${wsName}`);
    } catch (err) {
      setEditorError({
        message: err instanceof Error ? err.message : "Failed to delete workspace",
      });
    } finally {
      setDeleting(false);
    }
  };

  const handleCreateFile = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedWs) return;
    const cleaned = newFilePath.trim();
    if (!cleaned) {
      setModalError("Enter a relative file path (e.g. README.md or src/index.ts).");
      return;
    }
    setCreatingFile(true);
    setModalError(null);
    try {
      await apiRequest<RepoFileWriteResponse>(
        "PUT",
        `/api/workspaces/${encodeURIComponent(selectedWs)}/file`,
        {
          path: cleaned,
          content: cleaned.endsWith(".md") ? `# ${selectedWs}\n\n` : "",
          message: `Create ${cleaned}`,
        },
      );
      setNewFileOpen(false);
      setNewFilePath("");
      await loadTree(selectedWs, cleaned);
      onNotify(`Created ${cleaned}`);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : "Failed to create file");
    } finally {
      setCreatingFile(false);
    }
  };

  return (
    <div className="apps-layout">
      <aside className="apps-sidebar repo-sidebar" aria-label="Workspaces explorer">
        <div className="repo-rail-head">
          <div>
            <h1 className="repo-rail-title">Workspaces</h1>
            <p className="repo-rail-sub">
              {wsLoading ? "Loading…" : `${workspaces.length} workspace${workspaces.length === 1 ? "" : "s"}`}
            </p>
          </div>
          <div className="repo-rail-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setModalError(null);
                setNewWsOpen(true);
              }}
            >
              <PlusIcon size={13} aria-hidden="true" />
              <span>New</span>
            </button>
          </div>
        </div>

        <div className="repo-section">
          <div className="repo-section-label">REPOSITORIES</div>
          {wsLoading && workspaces.length === 0 ? (
            <div className="repo-tree-skeleton" aria-busy="true">
              <div className="skeleton-line skeleton-title" />
            </div>
          ) : workspaces.length === 0 ? (
            <div className="repo-tree-empty">
              <p>No workspaces yet.</p>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setModalError(null);
                  setNewWsOpen(true);
                }}
              >
                Create workspace
              </button>
            </div>
          ) : (
            <div className="repo-list">
              {workspaces.map((ws) => {
                const active = selectedWs === ws.name;
                return (
                  <div key={ws.name} className="repo-ws-row" data-active={active ? "true" : undefined}>
                    <button
                      type="button"
                      className="repo-ws-select"
                      onClick={() => setSelectedWs(ws.name)}
                    >
                      <FolderGit2Icon size={14} aria-hidden="true" />
                      <span className="repo-ws-name">{ws.name}</span>
                    </button>
                    <button
                      type="button"
                      className="repo-ws-delete"
                      aria-label={`Delete workspace ${ws.name}`}
                      disabled={deleting}
                      onClick={() => void handleDeleteWorkspace(ws.name)}
                    >
                      <Trash2Icon size={12} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {selectedWs ? (
          <>
            <div className="repo-section-head">
              <span className="repo-section-label">FILES IN {selectedWs.toUpperCase()}</span>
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

            <div className="search-wrap">
              <SearchIcon size={14} className="search-icon" aria-hidden="true" />
              <input
                type="search"
                className="search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter files…"
                aria-label="Filter workspace files"
              />
            </div>

            <div className="repo-tree-scroll">
              {treeLoading && !tree ? (
                <div className="repo-tree-skeleton" aria-busy="true">
                  <div className="skeleton-line skeleton-desc" />
                  <div className="skeleton-line skeleton-desc" />
                </div>
              ) : filteredFiles.length === 0 ? (
                <div className="repo-tree-empty">
                  <p>No files match.</p>
                </div>
              ) : (
                <div className="repo-list">
                  {filteredFiles.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      className="repo-file-btn"
                      data-active={selectedPath === f.path ? "true" : undefined}
                      onClick={() => setSelectedPath(f.path)}
                    >
                      <FileTextIcon size={12} aria-hidden="true" />
                      <span className="repo-file-label">{f.path}</span>
                      <span className="repo-file-bytes">{formatBytes(f.size)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : null}
      </aside>

      <section className="apps-main repo-main">
        <RepoFileEditor
          file={activeFile}
          loading={fileLoading}
          syncHint={
            selectedWs ? `/Volumes/mcpfs/workspaces/${selectedWs}/` : "/Volumes/mcpfs/workspaces/"
          }
          commits={tree?.commits ?? []}
          saving={saving}
          deleting={deleting}
          error={editorError}
          onClearError={() => setEditorError(null)}
          onSave={handleSaveFile}
          onDelete={handleDeleteFile}
        />
      </section>

      <Dialog open={newWsOpen} onOpenChange={setNewWsOpen}>
        <DialogBackdrop className="backdrop" />
        <DialogContent className="dialog-content">
          <div className="dialog-header">
            <div>
              <DialogTitle className="dialog-title">New workspace</DialogTitle>
              <DialogDescription className="dialog-desc">
                Provisions an isolated Git workspace synced under{" "}
                <code>/Volumes/mcpfs/workspaces/</code>.
              </DialogDescription>
            </div>
            <DialogClose className="icon-btn" aria-label="Close">
              <XIcon size={16} />
            </DialogClose>
          </div>
          <form className="form-stack" onSubmit={(e) => void handleCreateWorkspace(e)}>
            <label className="field">
              <span className="field-label">Workspace name</span>
              <input
                type="text"
                className="field-input mono"
                value={newWsName}
                onChange={(e) => setNewWsName(e.target.value)}
                placeholder="hello-world"
                required
                autoFocus
              />
            </label>
            {modalError ? <p className="field-error">{modalError}</p> : null}
            <div className="dialog-actions">
              <DialogClose className="btn">Cancel</DialogClose>
              <button type="submit" className="btn btn-primary" disabled={creatingWs}>
                {creatingWs ? "Creating…" : "Create workspace"}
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
              <DialogTitle className="dialog-title">New file in {selectedWs}</DialogTitle>
              <DialogDescription className="dialog-desc">
                Specify a relative path inside this workspace repository.
              </DialogDescription>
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
                placeholder="notes/plan.md"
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
    </div>
  );
}
