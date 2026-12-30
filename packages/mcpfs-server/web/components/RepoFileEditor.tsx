import { useEffect, useState, type ReactNode } from "react";
import {
  AlertTriangleIcon,
  CheckIcon,
  Code2Icon,
  EyeIcon,
  FileCode2Icon,
  GitCommitHorizontalIcon,
  RotateCcwIcon,
  SaveIcon,
  Trash2Icon,
} from "lucide-react";
import {
  formatBytes,
  type RepoCommitEntry,
  type RepoFileReadResponse,
} from "../api";

interface RepoFileEditorProps {
  readonly file: RepoFileReadResponse | null;
  readonly draft: string;
  readonly savedContent: string;
  readonly onDraftChange: (content: string) => void;
  readonly selectedPath?: string | null;
  readonly loading: boolean;
  readonly syncHint: string;
  readonly viewingCommit?: RepoCommitEntry | null;
  readonly notFoundAtCommit?: boolean;
  readonly saving: boolean;
  readonly restoring?: boolean;
  readonly deleting: boolean;
  readonly error: { readonly message: string; readonly code?: string } | null;
  readonly onClearError: () => void;
  readonly onSave: (path: string, content: string, message?: string) => Promise<void>;
  readonly onDelete: (path: string) => Promise<void>;
  readonly onBackToLatest?: () => void;
  readonly onRestoreCommit?: () => Promise<void>;
}

export function isMarkdownPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".mdx") || lower.endsWith(".markdown");
}

function classifyMarkdownHref(raw: string): "external" | "relative" | "mailto" | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return "relative";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return "external";
    if (parsed.protocol === "mailto:") return "mailto";
    return null;
  } catch {
    return null;
  }
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const tokenRegex =
    /(`[^`]+`|\[([^\]]+)\]\(([^)\s]+)\)|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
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
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2];
      const href = match[3].trim();
      const hrefKind = classifyMarkdownHref(href);
      if (hrefKind !== null) {
        parts.push(
          <a
            key={key++}
            className="md-link"
            href={href}
            {...(hrefKind === "external" ? { target: "_blank", rel: "noopener noreferrer" } : {})}
          >
            {renderInlineMarkdown(label)}
          </a>,
        );
      } else {
        parts.push(label);
      }
    } else if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      parts.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else {
      parts.push(token);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

type TableAlignment = "left" | "center" | "right";

function splitTableCells(line: string): string[] {
  let working = line.trim();
  if (working.startsWith("|")) working = working.slice(1);
  if (working.endsWith("|") && !working.endsWith("\\|")) working = working.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  for (let idx = 0; idx < working.length; idx++) {
    const ch = working[idx];
    if (ch === "\\" && working[idx + 1] === "|") {
      current += "|";
      idx++;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): TableAlignment[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return null;
  const cells = splitTableCells(trimmed);
  if (cells.length === 0) return null;
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) {
      alignments.push("center");
    } else if (right) {
      alignments.push("right");
    } else {
      alignments.push("left");
    }
  }
  return alignments;
}

function isTableStart(lines: readonly string[], index: number): TableAlignment[] | null {
  const header = (lines[index] ?? "").trim();
  const separator = (lines[index + 1] ?? "").trim();
  if (!header.includes("|") || !separator) return null;
  const alignments = parseTableAlignments(separator);
  if (!alignments) return null;
  const headerCells = splitTableCells(header);
  return headerCells.length === alignments.length ? alignments : null;
}

function isOrderedListItem(trimmed: string): boolean {
  return /^\d+\.\s+/.test(trimmed);
}

function isHorizontalRule(trimmed: string): boolean {
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed);
}

function isBlockBoundary(lines: readonly string[], index: number): boolean {
  const t = (lines[index] ?? "").trim();
  return (
    !t ||
    t.startsWith("#") ||
    t.startsWith("```") ||
    t.startsWith("- ") ||
    t.startsWith("* ") ||
    t.startsWith("> ") ||
    t === ">" ||
    isOrderedListItem(t) ||
    isHorizontalRule(t) ||
    isTableStart(lines, index) !== null
  );
}

function parseMarkdownFrontmatter(normalized: string): {
  readonly frontmatterLines: string[];
  readonly body: string;
} {
  if (!normalized.startsWith("---\n")) {
    return { frontmatterLines: [], body: normalized };
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { frontmatterLines: [], body: normalized };
  }
  const frontmatterLines = normalized
    .slice(4, endIdx)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  return {
    frontmatterLines,
    body: normalized.slice(endIdx + 4).replace(/^\n+/, ""),
  };
}

function renderHeadingBlock(level: number, text: string, key: number): ReactNode {
  if (level === 1) return <h1 key={key} className="md-h1">{renderInlineMarkdown(text)}</h1>;
  if (level === 2) return <h2 key={key} className="md-h2">{renderInlineMarkdown(text)}</h2>;
  if (level === 3) return <h3 key={key} className="md-h3">{renderInlineMarkdown(text)}</h3>;
  return <h4 key={key} className="md-h4">{renderInlineMarkdown(text)}</h4>;
}

function renderTableBlock(
  headers: readonly string[],
  alignments: readonly TableAlignment[],
  rows: readonly (readonly string[])[],
  key: number,
): ReactNode {
  return (
    <div key={key} className="md-table-wrap">
      <table className="md-table">
        <thead>
          <tr>
            {headers.map((cell, colIdx) => (
              <th key={colIdx} style={{ textAlign: alignments[colIdx] ?? "left" }}>
                {renderInlineMarkdown(cell)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIdx) => (
            <tr key={rowIdx}>
              {headers.map((_, colIdx) => (
                <td key={colIdx} style={{ textAlign: alignments[colIdx] ?? "left" }}>
                  {renderInlineMarkdown(row[colIdx] ?? "")}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function parseMarkdownBlocks(body: string): ReactNode[] {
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

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      blocks.push(renderHeadingBlock(headingMatch[1]?.length ?? 1, headingMatch[2] ?? "", key++));
      i++;
      continue;
    }

    if (isHorizontalRule(trimmed)) {
      blocks.push(<hr key={key++} className="md-hr" />);
      i++;
      continue;
    }

    const tableAlignments = isTableStart(lines, i);
    if (tableAlignments) {
      const headers = splitTableCells(trimmed);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length) {
        const rowLine = (lines[i] ?? "").trim();
        if (!rowLine || !rowLine.includes("|")) break;
        bodyRows.push(splitTableCells(rowLine));
        i++;
      }
      blocks.push(renderTableBlock(headers, tableAlignments, bodyRows, key++));
      continue;
    }

    if (trimmed.startsWith("> ") || trimmed === ">") {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const t = (lines[i] ?? "").trim();
        if (t.startsWith("> ")) {
          quoteLines.push(t.slice(2));
          i++;
        } else if (t === ">") {
          quoteLines.push("");
          i++;
        } else {
          break;
        }
      }
      blocks.push(
        <blockquote key={key++} className="md-blockquote">
          {renderInlineMarkdown(quoteLines.join(" "))}
        </blockquote>,
      );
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

    if (isOrderedListItem(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const t = (lines[i] ?? "").trim();
        const m = t.match(/^\d+\.\s+(.+)$/);
        if (m?.[1] !== undefined) {
          items.push(m[1]);
          i++;
        } else {
          break;
        }
      }
      blocks.push(
        <ol key={key++} className="md-list md-ordered-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length && !isBlockBoundary(lines, i)) {
      paraLines.push((lines[i] ?? "").trim());
      i++;
    }
    if (paraLines.length === 0) {
      paraLines.push(trimmed);
      i++;
    }
    blocks.push(
      <p key={key++} className="md-p">
        {renderInlineMarkdown(paraLines.join(" "))}
      </p>,
    );
  }

  return blocks;
}

export function MarkdownPreview({ content }: { readonly content: string }) {
  const normalized = content.replace(/\r\n/g, "\n");
  const { frontmatterLines, body } = parseMarkdownFrontmatter(normalized);
  const blocks = parseMarkdownBlocks(body);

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
        <p className="repo-muted-note">Empty file</p>
      )}
    </div>
  );
}

export function RepoFileEditor({
  file,
  draft,
  savedContent,
  onDraftChange,
  selectedPath,
  loading,
  syncHint,
  viewingCommit = null,
  notFoundAtCommit = false,
  saving,
  restoring = false,
  deleting,
  error,
  onClearError,
  onSave,
  onDelete,
  onBackToLatest,
  onRestoreCommit,
}: RepoFileEditorProps) {
  const [commitMessage, setCommitMessage] = useState("");
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [confirmDelete, setConfirmDelete] = useState(false);

  const isHistorical = viewingCommit !== null;
  const filePath = file?.path ?? selectedPath ?? null;
  const originalContent = savedContent;
  const isDirty = !isHistorical && file !== null && !file.isBinary && draft !== originalContent;
  const canPreview = file !== null && !file.isBinary && isMarkdownPath(file.path);

  useEffect(() => {
    setCommitMessage("");
    setConfirmDelete(false);
    if (file) {
      setMode(isMarkdownPath(file.path) ? "preview" : "edit");
    }
  }, [file?.path, file?.content, file?.commit]);

  const handleSave = async () => {
    if (isHistorical || !file || file.isBinary || saving) return;
    await onSave(file.path, draft, commitMessage.trim() || undefined);
    setCommitMessage("");
  };

  return (
    <div className="repo-pane">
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
              {error.code === "secret_detected" ? "Secret detected" : "Action failed"}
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
      ) : isHistorical && notFoundAtCommit ? (
        <div className="repo-card">
          <div className="repo-history-banner" role="status">
            <div className="repo-history-banner-info">
              <GitCommitHorizontalIcon size={14} aria-hidden="true" />
              <code className="repo-history-banner-sha">{viewingCommit.shortOid}</code>
              <span className="repo-history-banner-msg">{viewingCommit.message}</span>
            </div>
            {onBackToLatest ? (
              <div className="repo-history-banner-actions">
                <button type="button" className="btn btn-sm" onClick={onBackToLatest}>
                  Back to latest
                </button>
              </div>
            ) : null}
          </div>
          <div className="repo-empty">
            <FileCode2Icon size={24} aria-hidden="true" className="repo-empty-icon" />
            <p className="repo-empty-title">
              {filePath
                ? `${filePath} did not exist at ${viewingCommit.shortOid}`
                : `File did not exist at ${viewingCommit.shortOid}`}
            </p>
            {onBackToLatest ? (
              <button type="button" className="btn btn-sm" onClick={onBackToLatest}>
                Back to latest
              </button>
            ) : null}
          </div>
        </div>
      ) : !file ? (
        <div className="repo-card repo-empty">
          <FileCode2Icon size={24} aria-hidden="true" className="repo-empty-icon" />
          <p className="repo-empty-title">Select a file</p>
        </div>
      ) : (
        <div className="repo-card">
          {isHistorical ? (
            <div className="repo-history-banner" role="status">
              <div className="repo-history-banner-info">
                <GitCommitHorizontalIcon size={14} aria-hidden="true" />
                <code className="repo-history-banner-sha">{viewingCommit.shortOid}</code>
                <span className="repo-history-banner-msg">{viewingCommit.message}</span>
              </div>
              <div className="repo-history-banner-actions">
                {!file.isBinary && onRestoreCommit ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={restoring}
                    onClick={() => void onRestoreCommit()}
                  >
                    <RotateCcwIcon size={12} aria-hidden="true" />
                    <span>{restoring ? "Restoring…" : "Restore this version"}</span>
                  </button>
                ) : null}
                {onBackToLatest ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={restoring}
                    onClick={onBackToLatest}
                  >
                    Back to latest
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="repo-editor-head">
            <div className="repo-file-meta">
              <code className="repo-file-path">{filePath}</code>
              <span className="repo-file-size">{formatBytes(file.size)}</span>
              {isHistorical ? (
                <span className="repo-history-pill">Snapshot</span>
              ) : isDirty ? (
                <span className="repo-dirty-pill">Unsaved</span>
              ) : null}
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
                    <span>{isHistorical ? "Source" : "Edit"}</span>
                  </button>
                </div>
              ) : null}

              {!isHistorical && !file.isBinary ? (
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

              {!isHistorical ? (
                confirmDelete ? (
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
                )
              ) : null}
            </div>
          </div>

          {file.isBinary ? (
            <div className="repo-binary-notice">
              <p>
                Binary file ({formatBytes(file.size)}) · <code>{syncHint}</code>
              </p>
            </div>
          ) : mode === "preview" && canPreview ? (
            <MarkdownPreview content={draft} />
          ) : (
            <div className="repo-editor-body">
              <textarea
                className="repo-textarea"
                value={draft}
                readOnly={isHistorical}
                onChange={(e) => {
                  if (isHistorical) return;
                  onDraftChange(e.target.value);
                  if (error) onClearError();
                }}
                onKeyDown={(e) => {
                  if (!isHistorical && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    if (isDirty) void handleSave();
                  }
                }}
                spellCheck={false}
                aria-label={isHistorical ? `View ${file.path}` : `Edit ${file.path}`}
              />
              {!isHistorical ? (
                <div className="repo-commit-bar">
                  <input
                    type="text"
                    className="field-input repo-commit-input"
                    value={commitMessage}
                    onChange={(e) => setCommitMessage(e.target.value)}
                    placeholder="Change note (optional)"
                    aria-label="Change note"
                  />
                  <span className="repo-kbd-hint">⌘S to save</span>
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
