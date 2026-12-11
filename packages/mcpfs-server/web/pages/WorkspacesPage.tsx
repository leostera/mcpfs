import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import {
  ArrowUpRightIcon,
  DownloadIcon,
  FolderGit2Icon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ApiError,
  apiRequest,
  formatRelativeTime,
  type WorkspacesListResponse,
  type WorkspaceSummary,
} from "../api";
import { workspacesSwrCache } from "../cache-slots";
import {
  WorkspaceExportDialog,
  WorkspaceImportDialog,
  type ImportSourceTab,
} from "../components/git/GitImportExportDialogs";
import { subscribeAccountEvents } from "../events-client";

interface WorkspacesPageProps {
  readonly onNavigate: (to: string) => void;
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
}

function isPlainLeftClick(e: React.MouseEvent): boolean {
  return !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0;
}

function workspaceHref(name: string): string {
  return `/w/${encodeURIComponent(name)}`;
}

function excludeWorkspaceByName(
  list: readonly WorkspaceSummary[],
  name: string,
): readonly WorkspaceSummary[] {
  return list.filter((ws) => ws.name !== name);
}

export function WorkspacesPage({
  onNavigate,
  onSignedOut,
  onNotify,
}: WorkspacesPageProps) {
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceSummary[]>(
    () => workspacesSwrCache.get() ?? [],
  );
  const [loading, setLoading] = useState(() => workspacesSwrCache.get() === undefined);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);

  const [newOpen, setNewOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importInitialTab, setImportInitialTab] = useState<ImportSourceTab | undefined>(undefined);
  const [exportWorkspace, setExportWorkspace] = useState<string | null>(null);

  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deletingName, setDeletingName] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  const loadWorkspaces = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (workspacesSwrCache.get() === undefined) {
      setLoading(true);
    }
    setError(null);
    try {
      const res = await apiRequest<WorkspacesListResponse>("GET", "/api/workspaces");
      if (seq !== loadSeqRef.current) return;
      workspacesSwrCache.set(res.workspaces);
      setWorkspaces(res.workspaces);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load workspaces");
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [onSignedOut]);

  useEffect(() => {
    void loadWorkspaces();
  }, [loadWorkspaces]);

  useEffect(() => {
    return subscribeAccountEvents((event) => {
      if (event.type !== "workspace.changed") return;
      if (event.effect === "deleted") {
        loadSeqRef.current += 1;
        setWorkspaces((prev) => {
          const next = excludeWorkspaceByName(prev, event.workspace);
          workspacesSwrCache.set(next);
          return next;
        });
      } else {
        void loadWorkspaces();
      }
    });
  }, [loadWorkspaces]);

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
      setImportInitialTab("github");
      setImportOpen(true);
      onNotify("GitHub connected");
    } else if (glStatus === "connected") {
      setImportInitialTab("gitlab");
      setImportOpen(true);
      onNotify("GitLab connected");
    } else if (ghError) {
      setError(ghError);
    } else if (glError) {
      setError(glError);
    }
  }, [onNotify]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      searchRef.current?.focus();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return workspaces;
    return workspaces.filter(
      (ws) =>
        ws.name.toLowerCase().includes(q) ||
        (ws.lastCommit?.message ?? "").toLowerCase().includes(q),
    );
  }, [workspaces, query]);

  async function handleCreateWorkspace(e: FormEvent) {
    e.preventDefault();
    const trimmed = newName.trim().toLowerCase();
    if (!trimmed) {
      setModalError("Workspace name is required.");
      return;
    }
    setCreating(true);
    setModalError(null);
    try {
      await apiRequest("POST", `/api/workspaces/${encodeURIComponent(trimmed)}`);
      setNewOpen(false);
      setNewName("");
      onNotify(`Created workspace ${trimmed}`);
      onNavigate(workspaceHref(trimmed));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setModalError(err instanceof Error ? err.message : "Failed to create workspace");
    } finally {
      setCreating(false);
    }
  }

  async function handleDeleteWorkspace(name: string) {
    setDeletingName(name);
    setError(null);
    try {
      await apiRequest("DELETE", `/api/workspaces/${encodeURIComponent(name)}`);
      // Invalidate any in-flight GET /api/workspaces started before this delete
      // so a stale snapshot cannot overwrite state and resurrect the row in UI.
      loadSeqRef.current += 1;
      setConfirmDelete(null);
      setWorkspaces((prev) => {
        const next = excludeWorkspaceByName(prev, name);
        workspacesSwrCache.set(next);
        return next;
      });
      onNotify(`Deleted ${name}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to delete workspace");
    } finally {
      setDeletingName(null);
    }
  }

  return (
    <section className="page-container" aria-label="Workspaces">
      <div className="page-head">
        <h1 className="page-title">Workspaces</h1>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setImportOpen(true)}
          >
            <DownloadIcon size={14} aria-hidden="true" />
            <span>Import from Git</span>
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => {
              setModalError(null);
              setNewName("");
              setNewOpen(true);
            }}
          >
            <PlusIcon size={14} aria-hidden="true" />
            <span>New workspace</span>
          </button>
        </div>
      </div>

      <div className="ws-toolbar">
        <div className="activity-search-wrap">
          <SearchIcon size={15} aria-hidden="true" className="activity-search-icon" />
          <input
            ref={searchRef}
            type="search"
            className="activity-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter workspaces…"
            aria-label="Filter workspaces"
            autoComplete="off"
            spellCheck={false}
          />
          {query ? (
            <button
              type="button"
              className="activity-search-clear"
              onClick={() => {
                setQuery("");
                searchRef.current?.focus();
              }}
              aria-label="Clear filter"
            >
              <XIcon size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="alert-banner alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {loading && workspaces.length === 0 ? (
        <div className="list-surface" aria-busy="true">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="list-row skeleton-row" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="empty-state">
          <h2 className="empty-title">
            {workspaces.length === 0 ? "No workspaces yet" : "No matching workspaces"}
          </h2>
          {workspaces.length === 0 ? (
            <div style={{ marginTop: 14 }}>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  setModalError(null);
                  setNewName("");
                  setNewOpen(true);
                }}
              >
                <PlusIcon size={14} aria-hidden="true" />
                <span>New workspace</span>
              </button>
            </div>
          ) : (
            <div style={{ marginTop: 12 }}>
              <button type="button" className="btn-secondary" onClick={() => setQuery("")}>
                Clear filter
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="list-surface ws-table-wrap">
          <table className="ws-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col" className="ws-col-commit">Last change</th>
                <th scope="col" className="ws-col-files">Files</th>
                <th scope="col" className="ws-col-actions">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((ws) => {
                const href = workspaceHref(ws.name);
                const confirming = confirmDelete === ws.name;
                const deleting = deletingName === ws.name;
                const commit = ws.lastCommit ?? null;
                const fileCount = ws.fileCount ?? 0;

                return (
                  <tr
                    key={ws.name}
                    className="ws-row"
                    onClick={() => onNavigate(href)}
                  >
                    <td className="ws-cell-name">
                      <a
                        href={href}
                        className="ws-name-link"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!isPlainLeftClick(e)) return;
                          e.preventDefault();
                          onNavigate(href);
                        }}
                      >
                        <FolderGit2Icon size={15} aria-hidden="true" className="ws-row-icon" />
                        <span className="ws-name-text">{ws.name}</span>
                      </a>
                      {commit ? (
                        <div className="ws-mobile-commit">
                          <code className="mono ws-commit-sha">{commit.oid.slice(0, 7)}</code>
                          <span aria-hidden="true">·</span>
                          <span className="ws-commit-msg">{commit.message}</span>
                          <span aria-hidden="true">·</span>
                          <span>{formatRelativeTime(new Date(commit.timestamp).toISOString())}</span>
                        </div>
                      ) : null}
                    </td>

                    <td className="ws-col-commit">
                      {commit ? (
                        <div className="ws-commit-line">
                          <code className="mono ws-commit-sha">{commit.oid.slice(0, 7)}</code>
                          <span aria-hidden="true" className="ws-dot">·</span>
                          <span className="ws-commit-msg">{commit.message}</span>
                          <span aria-hidden="true" className="ws-dot">·</span>
                          <span className="ws-commit-time">
                            {formatRelativeTime(new Date(commit.timestamp).toISOString())}
                          </span>
                        </div>
                      ) : (
                        <span className="muted-sm">—</span>
                      )}
                    </td>

                    <td className="ws-col-files mono">{fileCount}</td>

                    <td
                      className="ws-col-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {confirming ? (
                        <div className="repo-delete-confirm">
                          <button
                            type="button"
                            className="btn-danger-sm"
                            disabled={deleting}
                            onClick={() => void handleDeleteWorkspace(ws.name)}
                          >
                            {deleting ? "Deleting…" : "Confirm"}
                          </button>
                          <button
                            type="button"
                            className="btn-ghost-sm"
                            disabled={deleting}
                            onClick={() => setConfirmDelete(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="ws-row-actions">
                          <button
                            type="button"
                            className="btn-ghost-sm"
                            aria-label={`Export ${ws.name}`}
                            onClick={() => setExportWorkspace(ws.name)}
                          >
                            <UploadIcon size={12} aria-hidden="true" />
                            <span>Export</span>
                          </button>
                          <a
                            href={href}
                            className="btn-ghost-sm ws-open-btn"
                            onClick={(e) => {
                              if (!isPlainLeftClick(e)) return;
                              e.preventDefault();
                              onNavigate(href);
                            }}
                          >
                            <span>Open</span>
                            <ArrowUpRightIcon size={12} aria-hidden="true" />
                          </a>
                          <button
                            type="button"
                            className="btn-ghost-danger-sm"
                            aria-label={`Delete ${ws.name}`}
                            onClick={() => setConfirmDelete(ws.name)}
                          >
                            <Trash2Icon size={13} aria-hidden="true" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogBackdrop className="dialog-backdrop" />
        <DialogContent className="dialog-content">
          <div className="dialog-header">
            <div>
              <DialogTitle className="dialog-title">New workspace</DialogTitle>
              <DialogDescription className="sr-only">Create a new workspace</DialogDescription>
            </div>
            <DialogClose className="icon-btn" aria-label="Close">
              <XIcon size={16} aria-hidden="true" />
            </DialogClose>
          </div>
          <form className="form-stack" onSubmit={(e) => void handleCreateWorkspace(e)}>
            <label className="field">
              <span className="field-label">Name</span>
              <input
                type="text"
                className="field-input mono"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="notes"
                required
                autoFocus
                spellCheck={false}
              />
            </label>
            {modalError ? (
              <div className="alert-banner alert-error" role="alert">
                {modalError}
              </div>
            ) : null}
            <div className="dialog-actions">
              <DialogClose className="btn">Cancel</DialogClose>
              <button type="submit" className="btn btn-primary" disabled={creating}>
                {creating ? "Creating…" : "Create"}
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <WorkspaceImportDialog
        open={importOpen}
        {...(importInitialTab ? { initialTab: importInitialTab } : {})}
        onOpenChange={setImportOpen}
        onSignedOut={onSignedOut}
        onImported={(res) => {
          onNotify(`Imported ${res.workspace} (${res.fileCount} files)`);
          void loadWorkspaces();
          onNavigate(workspaceHref(res.workspace));
        }}
      />

      <WorkspaceExportDialog
        workspace={exportWorkspace}
        onClose={() => setExportWorkspace(null)}
        onSignedOut={onSignedOut}
        onNotify={onNotify}
      />
    </section>
  );
}
