import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  Code2Icon,
  EyeIcon,
  FilePlus2Icon,
  FolderGit2Icon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  InfoIcon,
  PanelLeftIcon,
  SaveIcon,
  SearchIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ApiError,
  apiRequest,
  formatBytes,
  formatRelativeTime,
  type RepoFileDeleteResponse,
  type RepoFileReadResponse,
  type RepoFileWriteResponse,
  type WorkspaceTreeResponse,
} from "../api";
import { MonacoCodeEditor } from "../components/MonacoCodeEditor";
import { isMarkdownPath, MarkdownPreview } from "../components/RepoFileEditor";
import { WorkspaceQuickOpen } from "../components/WorkspaceQuickOpen";
import { WorkspaceExportDialog } from "../components/git/GitImportExportDialogs";
import { WorkspaceTree } from "../components/WorkspaceTree";
import { isPlainLeftClick, parseWorkspaceSearch, workspaceHref } from "../skill-workspace-navigation";

interface WorkspaceIdePageProps {
  readonly workspaceName: string;
  readonly search?: string;
  readonly onNavigate: (to: string) => void;
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
}

interface EditorBuffer {
  readonly saved: string;
  readonly draft: string;
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly isBinary: boolean;
  readonly size: number;
  readonly sha256?: string;
}

interface BranchEditorSnapshot {
  readonly buffers: Readonly<Record<string, EditorBuffer>>;
  readonly openTabs: readonly string[];
  readonly commitMessage: string;
}

function branchEditorKey(workspace: string, branch: string): string {
  return JSON.stringify({ workspace, branch });
}

type CreateModalKind = "file" | "folder";

function fileBasename(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1);
}

function removeTabPath(tabs: readonly string[], targetPath: string): readonly string[] {
  return tabs.filter((p) => p !== targetPath);
}

export function WorkspaceIdePage({
  workspaceName,
  search = "",
  onNavigate,
  onSignedOut,
  onNotify,
}: WorkspaceIdePageProps) {
  const { branch: selectedBranch, filePath: requestedFile } = parseWorkspaceSearch(search);
  const callbacksRef = useRef({ onNavigate, onSignedOut });
  callbacksRef.current = { onNavigate, onSignedOut };
  const requestedFileRef = useRef(requestedFile);
  requestedFileRef.current = requestedFile;
  // Responses from a previous workspace/branch must never update this editor.
  const scopeRef = useRef(0);
  const selectionScopeRef = useRef(0);
  const treeSeqRef = useRef(0);
  const [tree, setTree] = useState<WorkspaceTreeResponse | null>(null);
  const treeCommitRef = useRef<string | null>(null);
  treeCommitRef.current = tree?.commit ?? null;
  const activeBranch = selectedBranch ?? tree?.branch ?? "main";
  const branches = useMemo(() => {
    const list = tree?.branches && tree.branches.length > 0 ? [...tree.branches] : [activeBranch];
    if (!list.includes(activeBranch)) list.push(activeBranch);
    return list;
  }, [tree?.branches, activeBranch]);
  const [treeLoading, setTreeLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);

  const [openTabs, setOpenTabs] = useState<readonly string[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [buffers, setBuffers] = useState<Readonly<Record<string, EditorBuffer>>>({});
  const buffersRef = useRef(buffers);
  buffersRef.current = buffers;
  const loadingPathsRef = useRef(new Set<string>());
  const [commitMessage, setCommitMessage] = useState("");
  // Keep unsaved work in this editor instance; never persist it or mix branch baselines.
  const branchDraftsRef = useRef(new Map<string, BranchEditorSnapshot>());
  const activeBranchKeyRef = useRef<string | null>(null);
  const branchSnapshotRef = useRef({ buffers, openTabs, commitMessage });
  branchSnapshotRef.current = { buffers, openTabs, commitMessage };
  const [saving, setSaving] = useState(false);
  const [deletingPath, setDeletingPath] = useState<string | null>(null);
  const [editorError, setEditorError] = useState<{ message: string; code?: string } | null>(null);

  const [explorerOpen, setExplorerOpen] = useState(true);
  const [mobileExplorerOpen, setMobileExplorerOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);

  const [createModal, setCreateModal] = useState<{
    readonly kind: CreateModalKind;
    readonly value: string;
  } | null>(null);
  const [creatingItem, setCreatingItem] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const fetchFileIntoBuffer = useCallback(
    async (relPath: string, forceReload = false) => {
      const scope = scopeRef.current;
      if (!forceReload && (buffersRef.current[relPath]?.loaded || loadingPathsRef.current.has(relPath))) return;
      // React may defer state updaters: dedupe before scheduling, not inside an updater.
      loadingPathsRef.current.add(relPath);
      setBuffers((prev) => {
        const cur = prev[relPath];
        return {
          ...prev,
          [relPath]: {
            saved: cur?.saved ?? "",
            draft: cur?.draft ?? "",
            loaded: false,
            loading: true,
            isBinary: cur?.isBinary ?? false,
            size: cur?.size ?? 0,
          },
        };
      });

      try {
        const latestCommit = treeCommitRef.current;
        const commitQuery =
          !forceReload && latestCommit ? `&commit=${encodeURIComponent(latestCommit)}` : "";
        const branchQuery = selectedBranch ? `&branch=${encodeURIComponent(selectedBranch)}` : "";
        const res = await apiRequest<RepoFileReadResponse>(
          "GET",
          `/api/workspaces/${encodeURIComponent(workspaceName)}/file?path=${encodeURIComponent(relPath)}${branchQuery}${commitQuery}`,
        );
        if (scope !== scopeRef.current) return;
        const text = res.content ?? "";
        setBuffers((prev) => ({
          ...prev,
          [relPath]: {
            saved: text,
            draft: text,
            loaded: true,
            loading: false,
            isBinary: res.isBinary,
            size: res.size,
            ...(res.sha256 ? { sha256: res.sha256 } : {}),
          },
        }));
      } catch (err) {
        if (scope !== scopeRef.current) return;
        if (err instanceof ApiError && err.status === 401) {
          callbacksRef.current.onSignedOut();
          return;
        }
        setBuffers((prev) => {
          const next = { ...prev };
          delete next[relPath];
          return next;
        });
        setEditorError({
          message: err instanceof Error ? err.message : `Failed to load ${relPath}`,
          code: err instanceof ApiError ? err.code : undefined,
        });
      } finally {
        if (scope === scopeRef.current) loadingPathsRef.current.delete(relPath);
      }
    },
    [workspaceName, selectedBranch],
  );

  const openFile = useCallback(
    (relPath: string, updateUrl = true) => {
      setEditorError(null);
      setOpenTabs((prev) => (prev.includes(relPath) ? prev : [...prev, relPath]));
      setActivePath(relPath);
      setMobileExplorerOpen(false);
      if (!isMarkdownPath(relPath)) setPreviewMode(false);
      void fetchFileIntoBuffer(relPath);
      if (updateUrl && requestedFileRef.current !== relPath) {
        callbacksRef.current.onNavigate(workspaceHref(workspaceName, relPath, selectedBranch));
      }
    },
    [fetchFileIntoBuffer, workspaceName, selectedBranch],
  );

  const loadTree = useCallback(
    async (restoreSelection = false) => {
      const seq = ++treeSeqRef.current;
      setTreeLoading(true);
      setNotFound(false);
      try {
        const branchQuery = selectedBranch ? `?branch=${encodeURIComponent(selectedBranch)}` : "";
        const res = await apiRequest<WorkspaceTreeResponse>(
          "GET",
          `/api/workspaces/${encodeURIComponent(workspaceName)}/tree${branchQuery}`,
        );
        if (seq !== treeSeqRef.current) return;
        setTree(res);
        treeCommitRef.current = res.commit;
        if (restoreSelection) {
          // Resolve the actual branch before restoring: a workspace's default can change.
          const key = branchEditorKey(workspaceName, res.branch ?? selectedBranch ?? "main");
          const cached = branchDraftsRef.current.get(key);
          activeBranchKeyRef.current = key;
          buffersRef.current = cached?.buffers ?? {};
          setBuffers(buffersRef.current);
          setOpenTabs(cached?.openTabs ?? []);
          setCommitMessage(cached?.commitMessage ?? "");
          if (requestedFileRef.current) openFile(requestedFileRef.current, false);
        }
      } catch (err) {
        if (seq !== treeSeqRef.current) return;
        if (err instanceof ApiError && err.status === 401) {
          callbacksRef.current.onSignedOut();
          return;
        }
        if (err instanceof ApiError && err.status === 404) {
          if (selectedBranch && err.code === "branch_not_found") {
            callbacksRef.current.onNavigate(workspaceHref(workspaceName, requestedFileRef.current));
            setEditorError({
              message: `Branch "${selectedBranch}" was not found; switched to default branch`,
              code: err.code,
            });
            return;
          }
          setNotFound(true);
          return;
        }
        setEditorError({
          message: err instanceof Error ? err.message : `Failed to load ${workspaceName}`,
        });
      } finally {
        if (seq === treeSeqRef.current) setTreeLoading(false);
      }
    },
    [workspaceName, selectedBranch, openFile],
  );

  useEffect(() => {
    scopeRef.current += 1;
    treeCommitRef.current = null;
    activeBranchKeyRef.current = null;
    buffersRef.current = {};
    loadingPathsRef.current.clear();
    setTree(null);
    setOpenTabs([]);
    setActivePath(null);
    setBuffers({});
    setCommitMessage("");
    setEditorError(null);
    setPreviewMode(false);
    void loadTree(true);
    return () => {
      const snapshot = branchSnapshotRef.current;
      // Only dirty, fully loaded buffers survive a branch change. Clean files revalidate,
      // and abandoned in-flight reads must never be restored as permanently loading.
      const dirtyBuffers = Object.fromEntries(Object.entries(snapshot.buffers).filter(
        ([, buffer]) => buffer.loaded && !buffer.isBinary && buffer.draft !== buffer.saved,
      ));
      const key = activeBranchKeyRef.current;
      if (key !== null) branchDraftsRef.current.set(key, { ...snapshot, buffers: dirtyBuffers });
      scopeRef.current += 1;
      treeSeqRef.current += 1;
    };
  }, [workspaceName, selectedBranch, loadTree]);

  useEffect(() => {
    if (tree && !treeLoading) {
      const path = requestedFile;
      if (path && path !== activePath) openFile(path, false);
      else if (!path) setActivePath(null);
    }
  }, [requestedFile, tree, treeLoading, openFile]);

  // Mutations belong to the file selection that launched them, not just its branch.
  useEffect(() => {
    setSaving(false);
    setDeletingPath(null);
    setCreatingItem(false);
    setCreateModal(null);
    setCreateError(null);
    return () => { selectionScopeRef.current += 1; };
  }, [workspaceName, selectedBranch, requestedFile]);

  const dirtyPaths = useMemo(() => {
    const dirty = new Set<string>();
    for (const [p, buf] of Object.entries(buffers)) {
      if (buf.loaded && !buf.isBinary && buf.draft !== buf.saved) {
        dirty.add(p);
      }
    }
    return dirty;
  }, [buffers]);

  const activeBuffer = activePath ? buffers[activePath] ?? null : null;
  const activeDirty = activePath ? dirtyPaths.has(activePath) : false;
  const canPreview = activePath !== null && isMarkdownPath(activePath) && !activeBuffer?.isBinary;

  const handleSaveActive = useCallback(async () => {
    if (!activePath || !activeBuffer || !activeBuffer.loaded || activeBuffer.isBinary || saving) {
      return;
    }
    if (activeBuffer.draft === activeBuffer.saved) {
      onNotify("No changes");
      return;
    }
    setSaving(true);
    setEditorError(null);
    const scope = selectionScopeRef.current;
    const savedContent = activeBuffer.draft;
    const msg = commitMessage.trim();
    try {
      const branchQuery = selectedBranch ? `?branch=${encodeURIComponent(selectedBranch)}` : "";
      const res = await apiRequest<RepoFileWriteResponse>(
        "PUT",
        `/api/workspaces/${encodeURIComponent(workspaceName)}/file${branchQuery}`,
        {
          path: activePath,
          content: savedContent,
          ...(msg ? { message: msg } : {}),
          ...(activeBuffer.sha256 ? { ifMatch: `sha256:${activeBuffer.sha256}` } : {}),
        },
      );
      if (scope !== selectionScopeRef.current) return;
      setBuffers((prev) => {
        const cur = prev[activePath];
        if (!cur) return prev;
        return {
          ...prev,
          [activePath]: {
            ...cur,
            saved: savedContent,
            ...(res.sha256 ? { sha256: res.sha256 } : {}),
          },
        };
      });
      setCommitMessage("");
      void loadTree(false);
      onNotify(res.changed ? `Saved ${activePath}` : "No changes");
    } catch (err) {
      if (scope !== selectionScopeRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setEditorError({
        message: err instanceof Error ? err.message : "Failed to save file",
        code: err instanceof ApiError ? err.code : undefined,
      });
    } finally {
      if (scope === selectionScopeRef.current) setSaving(false);
    }
  }, [
    activePath,
    activeBuffer,
    saving,
    commitMessage,
    workspaceName,
    selectedBranch,
    loadTree,
    onNotify,
    onSignedOut,
  ]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      if (key === "p") {
        e.preventDefault();
        setQuickOpen(true);
      } else if (key === "s") {
        e.preventDefault();
        void handleSaveActive();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSaveActive]);

  function closeTab(targetPath: string) {
    const index = openTabs.indexOf(targetPath);
    if (index === -1) return;
    const next = removeTabPath(openTabs, targetPath);
    setOpenTabs(next);
    if (activePath === targetPath) {
      const fallback = next[Math.max(0, index - 1)] ?? null;
      setActivePath(fallback);
      if (!fallback || !isMarkdownPath(fallback)) setPreviewMode(false);
      onNavigate(workspaceHref(workspaceName, fallback, selectedBranch));
    }
  }

  async function handleDeleteFile(relPath: string) {
    const scope = selectionScopeRef.current;
    setDeletingPath(relPath);
    setEditorError(null);
    try {
      const branchQuery = selectedBranch ? `&branch=${encodeURIComponent(selectedBranch)}` : "";
      await apiRequest<RepoFileDeleteResponse>(
        "DELETE",
        `/api/workspaces/${encodeURIComponent(workspaceName)}/file?path=${encodeURIComponent(relPath)}${branchQuery}`,
      );
      if (scope !== selectionScopeRef.current) return;
      setBuffers((prev) => {
        const next = { ...prev };
        delete next[relPath];
        return next;
      });
      closeTab(relPath);
      await loadTree(false);
      if (scope !== selectionScopeRef.current) return;
      onNotify(`Deleted ${relPath}`);
    } catch (err) {
      if (scope !== selectionScopeRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setEditorError({
        message: err instanceof Error ? err.message : "Failed to delete file",
        code: err instanceof ApiError ? err.code : undefined,
      });
    } finally {
      if (scope === selectionScopeRef.current) setDeletingPath(null);
    }
  }

  async function handleCreateSubmit(e: FormEvent) {
    e.preventDefault();
    if (!createModal) return;
    const raw = createModal.value.trim().replace(/^\/+/, "").replace(/\/+$/, "");
    if (!raw) {
      setCreateError("Path is required.");
      return;
    }
    const targetPath = createModal.kind === "folder" ? `${raw}/.gitkeep` : raw;
    const scope = selectionScopeRef.current;
    setCreatingItem(true);
    setCreateError(null);
    try {
      const branchQuery = selectedBranch ? `?branch=${encodeURIComponent(selectedBranch)}` : "";
      await apiRequest<RepoFileWriteResponse>(
        "PUT",
        `/api/workspaces/${encodeURIComponent(workspaceName)}/file${branchQuery}`,
        {
          path: targetPath,
          content: "",
          message:
            createModal.kind === "folder"
              ? `Create folder ${raw}`
              : `Create ${targetPath}`,
        },
      );
      if (scope !== selectionScopeRef.current) return;
      setCreateModal(null);
      await loadTree(false);
      if (scope !== selectionScopeRef.current) return;
      if (createModal.kind === "file") {
        setBuffers((prev) => ({
          ...prev,
          [targetPath]: {
            saved: "",
            draft: "",
            loaded: true,
            loading: false,
            isBinary: false,
            size: 0,
          },
        }));
        openFile(targetPath);
        onNotify(`Created ${targetPath}`);
      } else {
        onNotify(`Created folder ${raw}`);
      }
    } catch (err) {
      if (scope !== selectionScopeRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setCreateError(err instanceof Error ? err.message : "Failed to create");
    } finally {
      if (scope === selectionScopeRef.current) setCreatingItem(false);
    }
  }

  if (notFound) {
    return (
      <section className="page-container">
        <div className="empty-state">
          <h1 className="empty-title">Workspace not found</h1>
          <div style={{ marginTop: 14 }}>
            <a
              href="/workspaces"
              className="btn-secondary"
              onClick={(e) => {
                if (!isPlainLeftClick(e)) return;
                e.preventDefault();
                onNavigate("/workspaces");
              }}
            >
              Back to Workspaces
            </a>
          </div>
        </div>
      </section>
    );
  }

  const breadcrumbs = activePath ? activePath.split("/") : [];

  return (
    <div className="ide-workbench" aria-label={`Workspace ${workspaceName}`}>
      <header className="ide-toolbar">
        <div className="ide-toolbar-left">
          <button
            type="button"
            className="ide-icon-btn ide-mobile-files-btn"
            aria-label="Toggle files"
            onClick={() => setMobileExplorerOpen((v) => !v)}
          >
            <PanelLeftIcon size={15} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="ide-icon-btn ide-desktop-sidebar-btn"
            title={explorerOpen ? "Hide Explorer" : "Show Explorer"}
            aria-label={explorerOpen ? "Hide Explorer" : "Show Explorer"}
            onClick={() => setExplorerOpen((v) => !v)}
          >
            <PanelLeftIcon size={15} aria-hidden="true" />
          </button>

          <a
            href="/workspaces"
            className="ide-back-link"
            onClick={(e) => {
              if (!isPlainLeftClick(e)) return;
              e.preventDefault();
              onNavigate("/workspaces");
            }}
          >
            <ArrowLeftIcon size={14} aria-hidden="true" />
            <span>Workspaces</span>
          </a>

          <span className="ide-sep" aria-hidden="true">/</span>

          <span className="ide-ws-badge">
            <FolderGit2Icon size={14} aria-hidden="true" />
            <span>{workspaceName}</span>
          </span>

          <label className="ide-branch-picker" aria-label="Workspace branch">
            <GitBranchIcon size={13} aria-hidden="true" />
            <select
              className="ide-branch-select mono"
              aria-label="Select branch"
              value={activeBranch}
              disabled={treeLoading}
              onChange={(e) => {
                const nextBranch = e.target.value;
                if (nextBranch === activeBranch) return;
                onNavigate(workspaceHref(workspaceName, null, nextBranch));
              }}
            >
              {branches.map((br) => (
                <option key={br} value={br}>
                  {br}
                </option>
              ))}
            </select>
          </label>

          {breadcrumbs.length > 0 ? (
            <div className="ide-breadcrumbs mono" aria-label="Current file path">
              {breadcrumbs.map((seg, i) => (
                <span key={`${seg}-${i}`} className="ide-crumb-item">
                  <span className="ide-sep" aria-hidden="true">/</span>
                  <span className={i === breadcrumbs.length - 1 ? "ide-crumb-leaf" : undefined}>
                    {seg}
                  </span>
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <div className="ide-toolbar-right">
          <button type="button" className="ide-tool-btn" aria-label="Workspace info"
            onClick={() => setInfoOpen(true)}>
            <InfoIcon size={14} aria-hidden="true" />
            <span className="ide-tool-label">Info</span>
          </button>
          <button
            type="button"
            className="ide-tool-btn"
            onClick={() => setQuickOpen(true)}
            title="Quick Open (⌘P)"
          >
            <SearchIcon size={13} aria-hidden="true" />
            <span className="ide-tool-label">Quick Open</span>
            <kbd className="ide-kbd">⌘P</kbd>
          </button>

          {canPreview ? (
            <button
              type="button"
              className="ide-tool-btn"
              data-active={previewMode ? "true" : undefined}
              onClick={() => setPreviewMode((v) => !v)}
            >
              {previewMode ? (
                <>
                  <Code2Icon size={13} aria-hidden="true" />
                  <span>Edit</span>
                </>
              ) : (
                <>
                  <EyeIcon size={13} aria-hidden="true" />
                  <span>Preview</span>
                </>
              )}
            </button>
          ) : null}

          <button
            type="button"
            className="ide-tool-btn"
            data-active={historyOpen ? "true" : undefined}
            onClick={() => setHistoryOpen((v) => !v)}
            title="Commit history"
            aria-label="Commit history"
            aria-expanded={historyOpen}
          >
            <GitCommitHorizontalIcon size={14} aria-hidden="true" />
            <span className="ide-tool-label">History</span>
          </button>

          <button
            type="button"
            className="ide-tool-btn"
            onClick={() => setExportOpen(true)}
            title="Export to Git"
            aria-label="Export to Git"
          >
            <UploadIcon size={13} aria-hidden="true" />
            <span className="ide-tool-label">Export</span>
          </button>

          {activePath && activeBuffer && !activeBuffer.isBinary ? (
            <div className="ide-save-group">
              <input
                type="text"
                className="ide-commit-input"
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                placeholder="Commit note…"
                aria-label="Commit note"
                disabled={saving}
              />
              <button
                type="button"
                className="btn-primary ide-save-btn"
                disabled={saving || !activeDirty}
                onClick={() => void handleSaveActive()}
              >
                <SaveIcon size={13} aria-hidden="true" />
                <span>{saving ? "Saving…" : "Save"}</span>
                {activeDirty ? <span className="ide-save-dot" aria-hidden="true" /> : null}
              </button>
            </div>
          ) : null}
        </div>
      </header>

      <div className="ide-body">
        {explorerOpen ? (
          <aside className="ide-sidebar ide-sidebar-desktop">
            <WorkspaceTree
              files={tree?.files ?? []}
              loading={treeLoading}
              activePath={activePath}
              dirtyPaths={dirtyPaths}
              deletingPath={deletingPath}
              onSelectFile={(path) => openFile(path)}
              onNewFile={(prefix) => {
                setCreateError(null);
                setCreateModal({ kind: "file", value: prefix ?? "" });
              }}
              onNewFolder={(prefix) => {
                setCreateError(null);
                setCreateModal({ kind: "folder", value: prefix ?? "" });
              }}
              onDeleteFile={handleDeleteFile}
            />
          </aside>
        ) : null}

        {mobileExplorerOpen ? (
          <div className="ide-mobile-drawer-wrap">
            <div
              className="ide-mobile-drawer-scrim"
              onClick={() => setMobileExplorerOpen(false)}
              aria-hidden="true"
            />
            <aside className="ide-sidebar ide-sidebar-mobile">
              <WorkspaceTree
                files={tree?.files ?? []}
                loading={treeLoading}
                activePath={activePath}
                dirtyPaths={dirtyPaths}
                deletingPath={deletingPath}
                onSelectFile={(path) => openFile(path)}
                onNewFile={(prefix) => {
                  setMobileExplorerOpen(false);
                  setCreateError(null);
                  setCreateModal({ kind: "file", value: prefix ?? "" });
                }}
                onNewFolder={(prefix) => {
                  setMobileExplorerOpen(false);
                  setCreateError(null);
                  setCreateModal({ kind: "folder", value: prefix ?? "" });
                }}
                onDeleteFile={handleDeleteFile}
              />
            </aside>
          </div>
        ) : null}

        <div className="ide-editor-col">
          {openTabs.length > 0 ? (
            <div className="ide-tabs-bar" role="tablist" aria-label="Open files">
              {openTabs.map((tabPath) => {
                const isActive = tabPath === activePath;
                const isDirty = dirtyPaths.has(tabPath);
                return (
                  <div
                    key={tabPath}
                    role="tab"
                    aria-selected={isActive}
                    className="ide-tab"
                    data-active={isActive ? "true" : undefined}
                  >
                    <button
                      type="button"
                      className="ide-tab-select"
                      title={tabPath}
                      onClick={() => openFile(tabPath)}
                    >
                      <span className="ide-tab-name">{fileBasename(tabPath)}</span>
                      {isDirty ? (
                        <span className="ide-dirty-dot" aria-label="Unsaved changes" />
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className="ide-tab-close"
                      aria-label={`Close ${tabPath}`}
                      onClick={() => closeTab(tabPath)}
                    >
                      <XIcon size={12} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}

          {editorError ? (
            <div
              className={`ide-error-banner ${editorError.code === "secret_detected" ? "ide-error-secret" : ""}`}
              role="alert"
            >
              <AlertTriangleIcon size={14} aria-hidden="true" />
              <span>{editorError.message}</span>
              <button
                type="button"
                className="ide-icon-btn"
                aria-label="Dismiss error"
                onClick={() => setEditorError(null)}
              >
                <XIcon size={13} aria-hidden="true" />
              </button>
            </div>
          ) : null}

          <div className="ide-editor-stage">
            {!activePath ? (
              <div className="ide-empty-stage">
                <p className="empty-title">
                  {treeLoading ? "Loading workspace…" : "No file open"}
                </p>
                {!treeLoading ? (
                  <div className="ide-empty-actions">
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => {
                        setCreateError(null);
                        setCreateModal({ kind: "file", value: "" });
                      }}
                    >
                      <FilePlus2Icon size={14} aria-hidden="true" />
                      <span>New file</span>
                    </button>
                    {(tree?.files.length ?? 0) > 0 ? (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setQuickOpen(true)}
                      >
                        <SearchIcon size={14} aria-hidden="true" />
                        <span>Quick Open</span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : !activeBuffer || activeBuffer.loading ? (
              <div className="ide-editor-loading">Loading {activePath}…</div>
            ) : activeBuffer.isBinary ? (
              <div className="ide-empty-stage">
                <p className="empty-title">Binary file</p>
                <p className="muted-sm mono">
                  {activePath} · {formatBytes(activeBuffer.size)}
                </p>
              </div>
            ) : previewMode && canPreview ? (
              <div className="ide-markdown-scroll">
                <MarkdownPreview content={activeBuffer.draft} />
              </div>
            ) : (
              <MonacoCodeEditor
                path={`${workspaceName}/${activePath}`}
                value={activeBuffer.draft}
                onChange={(nextValue) => {
                  setBuffers((prev) => {
                    const cur = prev[activePath];
                    if (!cur) return prev;
                    return {
                      ...prev,
                      [activePath]: { ...cur, draft: nextValue },
                    };
                  });
                }}
                onSave={() => void handleSaveActive()}
                onQuickOpen={() => setQuickOpen(true)}
              />
            )}
          </div>
        </div>

        {historyOpen ? (
          <aside className="ide-history-panel" aria-label="Commit history">
            <div className="ide-explorer-head">
              <span className="ide-explorer-title">History</span>
              <button
                type="button"
                className="ide-icon-btn"
                aria-label="Close history"
                onClick={() => setHistoryOpen(false)}
              >
                <XIcon size={14} aria-hidden="true" />
              </button>
            </div>
            <div className="ide-history-list">
              {(tree?.commits.length ?? 0) === 0 ? (
                <div className="ide-tree-empty">No commits yet</div>
              ) : (
                tree?.commits.map((c) => (
                  <div key={c.oid} className="ide-commit-item">
                    <div className="ide-commit-head">
                      <code className="mono ws-commit-sha">{c.shortOid}</code>
                      <span className="ide-commit-rel">
                        {formatRelativeTime(new Date(c.timestamp).toISOString())}
                      </span>
                    </div>
                    <div className="ide-commit-text">{c.message}</div>
                  </div>
                ))
              )}
            </div>
          </aside>
        ) : null}
      </div>

      <WorkspaceQuickOpen
        open={quickOpen}
        files={tree?.files ?? []}
        onClose={() => setQuickOpen(false)}
        onSelect={(path) => openFile(path)}
      />

      <Dialog open={createModal !== null} onOpenChange={(next) => !next && setCreateModal(null)}>
        <DialogBackdrop className="dialog-backdrop" />
        <DialogContent className="dialog-content">
          {createModal ? (
            <>
              <div className="dialog-header">
                <div>
                  <DialogTitle className="dialog-title">
                    {createModal.kind === "folder" ? "New folder" : "New file"}
                  </DialogTitle>
                  <DialogDescription className="sr-only">
                    Create a new {createModal.kind} in {workspaceName}
                  </DialogDescription>
                </div>
                <DialogClose className="icon-btn" aria-label="Close">
                  <XIcon size={16} aria-hidden="true" />
                </DialogClose>
              </div>
              <form className="form-stack" onSubmit={(e) => void handleCreateSubmit(e)}>
                <label className="field">
                  <span className="field-label">Path</span>
                  <input
                    type="text"
                    className="field-input mono"
                    value={createModal.value}
                    onChange={(e) =>
                      setCreateModal({ kind: createModal.kind, value: e.target.value })
                    }
                    placeholder={
                      createModal.kind === "folder" ? "src/components" : "src/index.ts"
                    }
                    required
                    autoFocus
                    spellCheck={false}
                  />
                </label>
                {createError ? (
                  <div className="alert-banner alert-error" role="alert">
                    {createError}
                  </div>
                ) : null}
                <div className="dialog-actions">
                  <DialogClose className="btn">Cancel</DialogClose>
                  <button type="submit" className="btn btn-primary" disabled={creatingItem}>
                    {creatingItem ? "Creating…" : "Create"}
                  </button>
                </div>
              </form>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={infoOpen} onOpenChange={setInfoOpen}>
        <DialogBackdrop className="dialog-backdrop" />
        <DialogContent className="dialog-content">
          <div className="dialog-header">
            <div>
              <DialogTitle className="dialog-title">Workspace info</DialogTitle>
              <DialogDescription className="sr-only">Details for {workspaceName}</DialogDescription>
            </div>
            <DialogClose className="icon-btn" aria-label="Close workspace info">
              <XIcon size={16} aria-hidden="true" />
            </DialogClose>
          </div>
          <dl className="form-stack">
            {[
              { label: "Name", value: workspaceName },
              { label: "Repository", value: tree?.repo ?? "Loading…" },
              { label: "Branch", value: tree ? activeBranch : selectedBranch ?? "Loading…" },
              { label: "Files", value: tree ? String(tree.files.length) : "Loading…" },
              { label: "HEAD commit", value: tree ? tree.commit ?? "No commits yet" : "Loading…" },
            ].map(({ label, value }) => (
              <div key={label} className="field">
                <dt className="field-label">{label}</dt>
                <dd className="mono" style={{ margin: 0, overflowWrap: "anywhere", whiteSpace: "normal" }}>{value}</dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>

      <WorkspaceExportDialog
        workspace={exportOpen ? workspaceName : null}
        onClose={() => setExportOpen(false)}
        onSignedOut={onSignedOut}
        onNotify={onNotify}
      />
    </div>
  );
}
