import { useEffect, useState, type ReactNode } from "react";
import {
  AlertTriangleIcon,
  CheckIcon,
  Code2Icon,
  EyeIcon,
  FileCode2Icon,
  GitCommitHorizontalIcon,
  SaveIcon,
  Trash2Icon,
} from "lucide-react";
import {
  formatBytes,
  formatRelativeTime,
  type RepoCommitEntry,
  type RepoFileReadResponse,
} from "../api";

interface RepoFileEditorProps {
  readonly file: RepoFileReadResponse | null;
  readonly loading: boolean;
  readonly syncHint: string;
  readonly commits: readonly RepoCommitEntry[];
  readonly saving: boolean;
  readonly deleting: boolean;
  readonly error: { readonly message: string; readonly code?: string } | null;
  readonly onClearError: () => void;
  readonly onSave: (path: string, content: string, message?: string) => Promise<void>;
  readonly onDelete: (path: string) => Promise<void>;
}

function isMarkdownPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".mdx") || lower.endsWith(".markdown");
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code key={key++} className="md-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

function MarkdownPreview({ content }: { readonly content: string }) {
  const normalized = content.replace(/\r\n/g, "\n");
  let frontmatterLines: string[] = [];
  let body = normalized;

  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---", 4);
    if (endIdx !== -1) {
      frontmatterLines = normalized
        .slice(4, endIdx)
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("#"));
      body = normalized.slice(endIdx + 4).replace(/^\n+/, "");
    }
  }

  const blocks: ReactNode[] = [];
  const lines = body.split("\n");
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <pre key={key++} className="md-code-block" data-lang={lang || undefined}>
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]?.length ?? 1;
      const text = headingMatch[2] ?? "";
      if (level === 1) {
        blocks.push(
          <h1 key={key++} className="md-h1">
            {renderInlineMarkdown(text)}
          </h1>,
        );
      } else if (level === 2) {
        blocks.push(
          <h2 key={key++} className="md-h2">
            {renderInlineMarkdown(text)}
          </h2>,
        );
      } else {
        blocks.push(
          <h3 key={key++} className="md-h3">
            {renderInlineMarkdown(text)}
          </h3>,
        );
      }
      i++;
      continue;
    }

    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      const items: string[] = [];
      while (i < lines.length) {
        const t = (lines[i] ?? "").trim();
        if (t.startsWith("- ") || t.startsWith("* ")) {
          items.push(t.slice(2));
          i++;
        } else {
          break;
        }
      }
      blocks.push(
        <ul key={key++} className="md-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const t = (lines[i] ?? "").trim();
      if (
        !t ||
        t.startsWith("#") ||
        t.startsWith("```") ||
        t.startsWith("- ") ||
        t.startsWith("* ")
      ) {
        break;
      }
      paraLines.push(t);
      i++;
    }
    blocks.push(
      <p key={key++} className="md-p">
        {renderInlineMarkdown(paraLines.join(" "))}
      </p>,
    );
  }

  return (
    <div className="md-preview">
      {frontmatterLines.length > 0 ? (
        <div className="md-frontmatter" aria-label="Skill metadata">
          {frontmatterLines.map((line, idx) => {
            const colon = line.indexOf(":");
            if (colon === -1) {
              return (
                <span key={idx} className="md-fm-chip">
                  {line}
                </span>
              );
            }
            const k = line.slice(0, colon).trim();
            const v = line.slice(colon + 1).trim();
            return (
              <span key={idx} className="md-fm-chip">
                <span className="md-fm-key">{k}</span>
                {v ? <span className="md-fm-val">{v}</span> : null}
              </span>
            );
          })}
        </div>
      ) : null}
      {blocks.length > 0 ? (
        blocks
      ) : (
        <p className="repo-muted-note">Empty file — switch to Edit to write content.</p>
      )}
    </div>
  );
}

export function RepoFileEditor({
  file,
  loading,
  syncHint,
  commits,
  saving,
  deleting,
  error,
  onClearError,
  onSave,
  onDelete,
}: RepoFileEditorProps) {
  const [draft, setDraft] = useState("");
  const [commitMessage, setCommitMessage] = useState("");
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [confirmDelete, setConfirmDelete] = useState(false);

  const filePath = file?.path ?? null;
  const originalContent = file?.content ?? "";
  const isDirty = file !== null && !file.isBinary && draft !== originalContent;
  const canPreview = file !== null && !file.isBinary && isMarkdownPath(file.path);

  useEffect(() => {
    setDraft(file?.content ?? "");
    setCommitMessage("");
    setConfirmDelete(false);
    if (file) {
      setMode(isMarkdownPath(file.path) ? "preview" : "edit");
    }
  }, [file?.path, file?.content, file?.commit]);

  const handleSave = async () => {
    if (!file || file.isBinary || saving) return;
    await onSave(file.path, draft, commitMessage.trim() || undefined);
    setCommitMessage("");
  };

  return (
    <div className="repo-pane">
      <div className="repo-sync-banner">
        <span className="repo-sync-dot" aria-hidden="true" />
        <span>
          Commits push directly to Artifacts — <code>{syncHint}</code> syncs to connected Macs.
        </span>
      </div>

      {error ? (
        <div
          className={
            error.code === "secret_detected"
              ? "repo-alert repo-alert-secret"
              : "repo-alert repo-alert-error"
          }
          role="alert"
        >
          <AlertTriangleIcon size={15} aria-hidden="true" className="repo-alert-icon" />
          <div className="repo-alert-body">
            <strong>
              {error.code === "secret_detected" ? "Secret scan blocked commit" : "Action failed"}
            </strong>
            <p>{error.message}</p>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onClearError}
            aria-label="Dismiss error"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="repo-card repo-loading" aria-busy="true">
          <div className="skeleton-line skeleton-title" />
          <div className="skeleton-line skeleton-desc" />
          <div className="skeleton-line skeleton-desc" />
        </div>
      ) : !file ? (
        <div className="repo-card repo-empty">
          <FileCode2Icon size={24} aria-hidden="true" className="repo-empty-icon" />
          <p className="repo-empty-title">Select a file to view or edit</p>
          <p className="repo-muted-note">
            Choose any file from the left rail, or create a new one. Every save runs pre-commit
            secret scanning before pushing to Git.
          </p>
        </div>
      ) : (
        <div className="repo-card">
          <div className="repo-editor-head">
            <div className="repo-file-meta">
              <code className="repo-file-path">{filePath}</code>
              <span className="repo-file-size">{formatBytes(file.size)}</span>
              {isDirty ? <span className="repo-dirty-pill">Unsaved</span> : null}
            </div>

            <div className="repo-editor-actions">
              {canPreview ? (
                <div className="segmented" role="group" aria-label="View mode">
                  <button
                    type="button"
                    className="segmented-btn"
                    data-active={mode === "preview" ? "true" : undefined}
                    onClick={() => setMode("preview")}
                  >
                    <EyeIcon size={13} aria-hidden="true" />
                    <span>Preview</span>
                  </button>
                  <button
                    type="button"
                    className="segmented-btn"
                    data-active={mode === "edit" ? "true" : undefined}
                    onClick={() => setMode("edit")}
                  >
                    <Code2Icon size={13} aria-hidden="true" />
                    <span>Edit</span>
                  </button>
                </div>
              ) : null}

              {!file.isBinary ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={saving || !isDirty}
                  onClick={() => void handleSave()}
                >
                  {saving ? (
                    <CheckIcon size={13} aria-hidden="true" />
                  ) : (
                    <SaveIcon size={13} aria-hidden="true" />
                  )}
                  <span>{saving ? "Saving…" : "Save"}</span>
                </button>
              ) : null}

              {confirmDelete ? (
                <div className="repo-delete-confirm">
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={deleting}
                    onClick={() => void onDelete(file.path)}
                  >
                    {deleting ? "Deleting…" : "Confirm delete"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={deleting}
                    onClick={() => setConfirmDelete(false)}
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={deleting}
                  onClick={() => setConfirmDelete(true)}
                  aria-label={`Delete ${file.path}`}
                >
                  <Trash2Icon size={13} aria-hidden="true" />
                  <span>Delete</span>
                </button>
              )}
            </div>
          </div>

          {file.isBinary ? (
            <div className="repo-binary-notice">
              <p>
                Binary file ({formatBytes(file.size)}). Inline editing is disabled for binary
                assets; manage binary files via your local mount at <code>{syncHint}</code>.
              </p>
            </div>
          ) : mode === "preview" && canPreview ? (
            <MarkdownPreview content={draft} />
          ) : (
            <div className="repo-editor-body">
              <textarea
                className="repo-textarea"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  if (error) onClearError();
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    if (isDirty) void handleSave();
                  }
                }}
                spellCheck={false}
                aria-label={`Edit ${file.path}`}
              />
              <div className="repo-commit-bar">
                <input
                  type="text"
                  className="field-input repo-commit-input"
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  placeholder={`Commit message (default: Update ${file.path})`}
                  aria-label="Commit message"
                />
                <span className="repo-kbd-hint">⌘S to commit</span>
              </div>
            </div>
          )}
        </div>
      )}

      {commits.length > 0 ? (
        <section className="repo-commits-strip" aria-label="Recent commits">
          <div className="repo-commits-head">
            <GitCommitHorizontalIcon size={14} aria-hidden="true" />
            <span>Recent commits</span>
          </div>
          <ul className="repo-commits-list">
            {commits.slice(0, 6).map((c) => (
              <li key={c.oid} className="repo-commit-row">
                <code className="repo-commit-sha">{c.shortOid}</code>
                <span className="repo-commit-msg">{c.message}</span>
                <span className="repo-commit-time">
                  {formatRelativeTime(new Date(c.timestamp).toISOString())}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
