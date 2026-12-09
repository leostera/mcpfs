import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileCode2Icon,
  FilePlus2Icon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { RepoFileEntry } from "../api";

interface DirNode {
  readonly kind: "dir";
  readonly name: string;
  readonly path: string;
  readonly children: TreeNode[];
}

interface FileNode {
  readonly kind: "file";
  readonly name: string;
  readonly path: string;
  readonly size: number;
  readonly isBinary: boolean;
}

type TreeNode = DirNode | FileNode;

function sortTreeNodes(nodes: TreeNode[]): void {
  nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  for (const node of nodes) {
    if (node.kind === "dir") sortTreeNodes(node.children);
  }
}

function buildFileTree(files: readonly RepoFileEntry[]): TreeNode[] {
  const root: TreeNode[] = [];
  const dirMap = new Map<string, DirNode>();

  const ensureDir = (dirPath: string): DirNode => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const slash = dirPath.lastIndexOf("/");
    const name = slash === -1 ? dirPath : dirPath.slice(slash + 1);
    const node: DirNode = { kind: "dir", name, path: dirPath, children: [] };
    dirMap.set(dirPath, node);
    if (slash === -1) {
      root.push(node);
    } else {
      ensureDir(dirPath.slice(0, slash)).children.push(node);
    }
    return node;
  };

  for (const f of files) {
    if (f.path === ".gitkeep") continue;
    const slash = f.path.lastIndexOf("/");
    if (f.path.endsWith("/.gitkeep")) {
      ensureDir(f.path.slice(0, slash));
      continue;
    }
    const name = slash === -1 ? f.path : f.path.slice(slash + 1);
    const fileNode: FileNode = {
      kind: "file",
      name,
      path: f.path,
      size: f.size,
      isBinary: f.isBinary,
    };
    if (slash === -1) {
      root.push(fileNode);
    } else {
      ensureDir(f.path.slice(0, slash)).children.push(fileNode);
    }
  }

  sortTreeNodes(root);
  return root;
}

function isCodeFile(name: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs|json|rs|py|go|css|scss|html|yml|yaml|sh|sql|toml|rb|php|java|kt|swift|c|cpp|h|hpp|ex|exs|clj)$/i.test(
    name,
  );
}

interface WorkspaceTreeProps {
  readonly files: readonly RepoFileEntry[];
  readonly loading: boolean;
  readonly activePath: string | null;
  readonly dirtyPaths: ReadonlySet<string>;
  readonly deletingPath: string | null;
  readonly onSelectFile: (path: string) => void;
  readonly onNewFile: (dirPrefix?: string) => void;
  readonly onNewFolder: (dirPrefix?: string) => void;
  readonly onDeleteFile: (path: string) => Promise<void>;
}

interface TreeNodesListProps {
  readonly nodes: readonly TreeNode[];
  readonly depth: number;
  readonly filtering: boolean;
  readonly collapsedDirs: ReadonlySet<string>;
  readonly activePath: string | null;
  readonly dirtyPaths: ReadonlySet<string>;
  readonly confirmDeletePath: string | null;
  readonly deletingPath: string | null;
  readonly onToggleDir: (dirPath: string) => void;
  readonly onSelectFile: (path: string) => void;
  readonly onNewFile: (dirPrefix?: string) => void;
  readonly onAskDelete: (path: string | null) => void;
  readonly onConfirmDelete: (path: string) => void;
}

function TreeNodesList({
  nodes,
  depth,
  filtering,
  collapsedDirs,
  activePath,
  dirtyPaths,
  confirmDeletePath,
  deletingPath,
  onToggleDir,
  onSelectFile,
  onNewFile,
  onAskDelete,
  onConfirmDelete,
}: TreeNodesListProps) {
  return (
    <>
      {nodes.map((node) => {
        const padLeft = 10 + depth * 14;
        if (node.kind === "dir") {
          const expanded = filtering || !collapsedDirs.has(node.path);
          return (
            <div key={`dir:${node.path}`} className="ide-tree-branch">
              <div className="ide-tree-row ide-tree-dir-row" style={{ paddingLeft: padLeft }}>
                <button
                  type="button"
                  className="ide-tree-main-btn"
                  aria-expanded={expanded}
                  onClick={() => onToggleDir(node.path)}
                >
                  {expanded ? (
                    <ChevronDownIcon size={13} aria-hidden="true" className="ide-tree-chevron" />
                  ) : (
                    <ChevronRightIcon size={13} aria-hidden="true" className="ide-tree-chevron" />
                  )}
                  {expanded ? (
                    <FolderOpenIcon size={14} aria-hidden="true" className="ide-tree-folder-icon" />
                  ) : (
                    <FolderIcon size={14} aria-hidden="true" className="ide-tree-folder-icon" />
                  )}
                  <span className="ide-tree-label">{node.name}</span>
                </button>
                <button
                  type="button"
                  className="ide-tree-hover-btn"
                  title={`New file in ${node.path}`}
                  aria-label={`New file in ${node.path}`}
                  onClick={() => onNewFile(`${node.path}/`)}
                >
                  <FilePlus2Icon size={12} aria-hidden="true" />
                </button>
              </div>
              {expanded ? (
                <div role="group" className="ide-tree-children">
                  <TreeNodesList
                    nodes={node.children}
                    depth={depth + 1}
                    filtering={filtering}
                    collapsedDirs={collapsedDirs}
                    activePath={activePath}
                    dirtyPaths={dirtyPaths}
                    confirmDeletePath={confirmDeletePath}
                    deletingPath={deletingPath}
                    onToggleDir={onToggleDir}
                    onSelectFile={onSelectFile}
                    onNewFile={onNewFile}
                    onAskDelete={onAskDelete}
                    onConfirmDelete={onConfirmDelete}
                  />
                </div>
              ) : null}
            </div>
          );
        }

        const isActive = activePath === node.path;
        const isDirty = dirtyPaths.has(node.path);
        const confirming = confirmDeletePath === node.path;
        const busyDeleting = deletingPath === node.path;
        const Icon = isCodeFile(node.name) ? FileCode2Icon : FileTextIcon;

        return (
          <div
            key={`file:${node.path}`}
            className="ide-tree-row ide-tree-file-row"
            data-active={isActive ? "true" : undefined}
            style={{ paddingLeft: padLeft + 16 }}
          >
            <button
              type="button"
              className="ide-tree-main-btn"
              title={node.path}
              onClick={() => {
                onAskDelete(null);
                onSelectFile(node.path);
              }}
            >
              <Icon size={13} aria-hidden="true" className="ide-tree-file-icon" />
              <span className="ide-tree-label">{node.name}</span>
              {isDirty ? (
                <span className="ide-dirty-dot" aria-label="Unsaved changes" />
              ) : null}
            </button>

            {confirming ? (
              <div className="ide-tree-confirm">
                <button
                  type="button"
                  className="ide-tree-confirm-del"
                  disabled={busyDeleting}
                  onClick={() => onConfirmDelete(node.path)}
                >
                  {busyDeleting ? "…" : "Del"}
                </button>
                <button
                  type="button"
                  className="ide-tree-confirm-cancel"
                  aria-label="Cancel delete"
                  onClick={() => onAskDelete(null)}
                >
                  <XIcon size={11} aria-hidden="true" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="ide-tree-hover-btn ide-tree-del-btn"
                title={`Delete ${node.path}`}
                aria-label={`Delete ${node.path}`}
                onClick={() => onAskDelete(node.path)}
              >
                <Trash2Icon size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}

export function WorkspaceTree({
  files,
  loading,
  activePath,
  dirtyPaths,
  deletingPath,
  onSelectFile,
  onNewFile,
  onNewFolder,
  onDeleteFile,
}: WorkspaceTreeProps) {
  const [filter, setFilter] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);

  const visibleFiles = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return files;
    return files.filter((f) => f.path !== ".gitkeep" && f.path.toLowerCase().includes(q));
  }, [files, filter]);

  const treeNodes = useMemo(() => buildFileTree(visibleFiles), [visibleFiles]);
  const filtering = filter.trim().length > 0;

  function toggleDir(dirPath: string) {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }

  function handleConfirmDelete(path: string) {
    setConfirmDeletePath(null);
    void onDeleteFile(path);
  }

  return (
    <div className="ide-explorer">
      <div className="ide-explorer-head">
        <span className="ide-explorer-title">Explorer</span>
        <div className="ide-explorer-actions">
          <button
            type="button"
            className="ide-icon-btn"
            title="New file"
            aria-label="New file"
            onClick={() => onNewFile()}
          >
            <FilePlus2Icon size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="ide-icon-btn"
            title="New folder"
            aria-label="New folder"
            onClick={() => onNewFolder()}
          >
            <FolderPlusIcon size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="ide-explorer-filter">
        <SearchIcon size={13} aria-hidden="true" className="ide-filter-icon" />
        <input
          type="search"
          className="ide-filter-input"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter files…"
          aria-label="Filter files"
          spellCheck={false}
        />
        {filter ? (
          <button
            type="button"
            className="ide-filter-clear"
            aria-label="Clear filter"
            onClick={() => setFilter("")}
          >
            <XIcon size={12} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="ide-tree-scroll" role="tree" aria-label="Workspace files">
        {loading && files.length === 0 ? (
          <div className="ide-tree-empty">Loading…</div>
        ) : treeNodes.length === 0 ? (
          <div className="ide-tree-empty">{filtering ? "No matching files" : "No files yet"}</div>
        ) : (
          <TreeNodesList
            nodes={treeNodes}
            depth={0}
            filtering={filtering}
            collapsedDirs={collapsedDirs}
            activePath={activePath}
            dirtyPaths={dirtyPaths}
            confirmDeletePath={confirmDeletePath}
            deletingPath={deletingPath}
            onToggleDir={toggleDir}
            onSelectFile={onSelectFile}
            onNewFile={onNewFile}
            onAskDelete={setConfirmDeletePath}
            onConfirmDelete={handleConfirmDelete}
          />
        )}
      </div>
    </div>
  );
}
