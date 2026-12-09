import {
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { FileTextIcon, SearchIcon } from "lucide-react";
import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import type { RepoFileEntry } from "../api";

interface WorkspaceQuickOpenProps {
  readonly open: boolean;
  readonly files: readonly RepoFileEntry[];
  readonly onClose: () => void;
  readonly onSelect: (path: string) => void;
}

function splitPathParts(path: string): { readonly name: string; readonly dir: string } {
  const idx = path.lastIndexOf("/");
  if (idx === -1) return { name: path, dir: "" };
  return { name: path.slice(idx + 1), dir: path.slice(0, idx) };
}

export function WorkspaceQuickOpen({
  open,
  files,
  onClose,
  onSelect,
}: WorkspaceQuickOpenProps) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
    }
  }, [open]);

  const matches = useMemo(() => {
    const clean = files.filter((f) => f.path !== ".gitkeep" && !f.path.endsWith("/.gitkeep"));
    const q = query.trim().toLowerCase();
    if (!q) return clean.slice(0, 60);
    const scored = clean
      .map((f) => {
        const lower = f.path.toLowerCase();
        const idx = lower.indexOf(q);
        if (idx === -1) return null;
        const nameLower = splitPathParts(f.path).name.toLowerCase();
        const score = nameLower.startsWith(q) ? 0 : nameLower.includes(q) ? 1 : 2;
        return { file: f, score, idx };
      })
      .filter((x): x is { file: RepoFileEntry; score: number; idx: number } => x !== null);
    scored.sort((a, b) => a.score - b.score || a.idx - b.idx || a.file.path.localeCompare(b.file.path));
    return scored.slice(0, 60).map((s) => s.file);
  }, [files, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => (matches.length === 0 ? 0 : (i + 1) % matches.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => (matches.length === 0 ? 0 : (i - 1 + matches.length) % matches.length));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = matches[activeIdx];
      if (target) {
        onSelect(target.path);
        onClose();
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content quick-open-dialog">
        <DialogTitle className="sr-only">Quick Open</DialogTitle>
        <DialogDescription className="sr-only">Jump to a file in this workspace</DialogDescription>

        <div className="quick-open-input-row">
          <SearchIcon size={15} aria-hidden="true" className="quick-open-icon" />
          <input
            type="text"
            className="quick-open-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Go to file…"
            aria-label="Go to file"
            autoFocus
            spellCheck={false}
          />
        </div>

        <div className="quick-open-list" role="listbox" aria-label="Matching files">
          {matches.length === 0 ? (
            <div className="quick-open-empty">No matching files</div>
          ) : (
            matches.map((f, idx) => {
              const { name, dir } = splitPathParts(f.path);
              const selected = idx === activeIdx;
              return (
                <button
                  key={f.path}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="quick-open-item"
                  data-selected={selected ? "true" : undefined}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => {
                    onSelect(f.path);
                    onClose();
                  }}
                >
                  <FileTextIcon size={14} aria-hidden="true" className="quick-open-file-icon" />
                  <span className="quick-open-name">{name}</span>
                  {dir ? <span className="quick-open-dir mono">{dir}</span> : null}
                </button>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
