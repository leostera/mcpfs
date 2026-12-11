import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { CheckIcon, CopyIcon, DownloadIcon, UploadIcon, XIcon } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  ApiError,
  apiRequest,
  type SkillImportResponse,
  type WorkspaceExportResponse,
  type WorkspaceImportResponse,
} from "../../api";
import { GitProviderRepoPicker, type GitRepoSelection } from "./GitHubRepoPicker";

export type ImportSourceTab = "github" | "gitlab" | "url";

interface WorkspaceImportDialogProps {
  readonly open: boolean;
  readonly initialTab?: ImportSourceTab;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSignedOut: () => void;
  readonly onImported: (result: WorkspaceImportResponse) => void;
}

export function WorkspaceImportDialog({
  open,
  initialTab,
  onOpenChange,
  onSignedOut,
  onImported,
}: WorkspaceImportDialogProps) {
  const [tab, setTab] = useState<ImportSourceTab>(initialTab ?? "github");
  const [providerSelection, setProviderSelection] = useState<GitRepoSelection | null>(null);
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [branch, setBranch] = useState("");
  const [subpath, setSubpath] = useState("");
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setError(null);
      setSubmitting(false);
      setToken("");
      return;
    }
    if (initialTab) {
      setTab(initialTab);
      setProviderSelection(null);
    }
    setError(null);
  }, [open, initialTab]);

  const handleProviderSelect = (sel: GitRepoSelection | null) => {
    setProviderSelection(sel);
    if (sel) {
      setName(sel.suggestedName);
    }
  };

  const isProviderTab = tab === "github" || tab === "gitlab";

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const targetUrl = isProviderTab ? (providerSelection?.importUrl ?? "") : url.trim();
    if (!targetUrl) {
      setError(
        tab === "github"
          ? "Select a GitHub repository first"
          : tab === "gitlab"
            ? "Select a GitLab project first"
            : "Enter a repository URL",
      );
      return;
    }
    const targetBranch = isProviderTab ? providerSelection?.branch : branch.trim() || undefined;
    const targetSubpath = isProviderTab
      ? providerSelection?.subpath || undefined
      : subpath.trim() || undefined;

    setSubmitting(true);
    setError(null);
    try {
      const payload: Record<string, string> = { url: targetUrl };
      if (name.trim()) payload.name = name.trim();
      if (targetBranch) payload.branch = targetBranch;
      if (targetSubpath) payload.subpath = targetSubpath;
      if (tab === "url" && token.trim()) payload.token = token.trim();

      const res = await apiRequest<WorkspaceImportResponse>(
        "POST",
        "/api/workspaces/import",
        payload,
      );
      setUrl("");
      setName("");
      setBranch("");
      setSubpath("");
      setToken("");
      setProviderSelection(null);
      onOpenChange(false);
      onImported(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to import workspace");
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit = isProviderTab ? Boolean(providerSelection) : Boolean(url.trim());

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content" style={{ maxWidth: 540 }}>
        <div className="dialog-header">
          <DialogTitle className="dialog-title">
            <DownloadIcon size={16} aria-hidden="true" style={{ marginRight: 8, verticalAlign: -2 }} />
            Import workspace
          </DialogTitle>
          <DialogClose className="icon-btn" aria-label="Close">
            <XIcon size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        <form className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className={tab === "github" ? "btn btn-primary btn-sm" : "btn btn-sm"}
              onClick={() => {
                setTab("github");
                setProviderSelection(null);
              }}
            >
              GitHub
            </button>
            <button
              type="button"
              className={tab === "gitlab" ? "btn btn-primary btn-sm" : "btn btn-sm"}
              onClick={() => {
                setTab("gitlab");
                setProviderSelection(null);
              }}
            >
              GitLab
            </button>
            <button
              type="button"
              className={tab === "url" ? "btn btn-primary btn-sm" : "btn btn-sm"}
              onClick={() => {
                setTab("url");
                setProviderSelection(null);
              }}
            >
              Any Git URL
            </button>
          </div>

          {tab === "github" || tab === "gitlab" ? (
            <GitProviderRepoPicker
              provider={tab}
              mode="workspace"
              returnPath="/workspaces"
              onSignedOut={onSignedOut}
              onSelect={handleProviderSelect}
            />
          ) : (
            <>
              <label className="field">
                <span className="field-label">Repository URL</span>
                <input
                  id="ws-import-url"
                  type="text"
                  className="field-input mono"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://gitlab.com/org/repo.git"
                  autoFocus
                  required
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <label className="field">
                  <span className="field-label">Branch</span>
                  <input
                    id="ws-import-branch"
                    type="text"
                    className="field-input mono"
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                    placeholder="Default branch"
                    spellCheck={false}
                    autoComplete="off"
                  />
                </label>

                <label className="field">
                  <span className="field-label">Subpath</span>
                  <input
                    id="ws-import-subpath"
                    type="text"
                    className="field-input mono"
                    value={subpath}
                    onChange={(e) => setSubpath(e.target.value)}
                    placeholder="Optional subdir"
                    spellCheck={false}
                    autoComplete="off"
                  />
                </label>
              </div>

              <label className="field">
                <span className="field-label">Access token (private repos)</span>
                <input
                  id="ws-import-token"
                  type="password"
                  className="field-input mono"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="Used once, never stored"
                  autoComplete="off"
                />
              </label>
            </>
          )}

          {tab === "url" || providerSelection ? (
            <label className="field">
              <span className="field-label">Workspace name</span>
              <input
                id="ws-import-name"
                type="text"
                className="field-input mono"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="auth-migration"
                spellCheck={false}
                autoComplete="off"
              />
            </label>
          ) : null}

          {error ? (
            <div className="alert-banner alert-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="dialog-actions">
            <DialogClose className="btn" disabled={submitting}>
              Cancel
            </DialogClose>
            <button type="submit" className="btn btn-primary" disabled={submitting || !canSubmit}>
              {submitting ? "Importing…" : "Import workspace"}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface WorkspaceExportDialogProps {
  readonly workspace: string | null;
  readonly onClose: () => void;
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
}

export function WorkspaceExportDialog({
  workspace,
  onClose,
  onSignedOut,
  onNotify,
}: WorkspaceExportDialogProps) {
  const [canRead, setCanRead] = useState(true);
  const [canWrite, setCanWrite] = useState(false);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<WorkspaceExportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCanRead(true);
    setCanWrite(false);
    setLoading(false);
    setData(null);
    setError(null);
    setCopied(false);
  }, [workspace]);

  const toggleRead = () => {
    const nextRead = !canRead;
    setCanRead(nextRead);
    if (!nextRead) setCanWrite(false);
    setData(null);
    setCopied(false);
    setError(null);
  };

  const toggleWrite = () => {
    const nextWrite = !canWrite;
    setCanWrite(nextWrite);
    if (nextWrite) setCanRead(true);
    setData(null);
    setCopied(false);
    setError(null);
  };

  const handleCopyClone = async () => {
    if (!workspace || (!canRead && !canWrite)) return;
    setLoading(true);
    setError(null);
    setCopied(false);
    try {
      const access: "read" | "write" = canWrite ? "write" : "read";
      const res =
        data ??
        (await apiRequest<WorkspaceExportResponse>(
          "POST",
          `/api/workspaces/${encodeURIComponent(workspace)}/export`,
          { access, ttlSeconds: 3600 },
        ));
      setData(res);
      try {
        await navigator.clipboard.writeText(res.cloneCommand);
        setCopied(true);
        onNotify("Clone command copied");
        window.setTimeout(() => setCopied(false), 1800);
      } catch {
        setError("Clipboard unavailable — select and copy the command below");
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to mint clone token");
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open={workspace !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content" style={{ maxWidth: 520 }}>
        <div className="dialog-header">
          <DialogTitle className="dialog-title">
            <UploadIcon size={16} aria-hidden="true" style={{ marginRight: 8, verticalAlign: -2 }} />
            Export {workspace ?? ""}
          </DialogTitle>
          <DialogClose className="icon-btn" aria-label="Close">
            <XIcon size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        <div className="form-stack">
          <div className="field">
            <span className="field-label">Token scopes (valid 1 hour)</span>
            <div className="access-checklist" style={{ marginTop: 4 }}>
              <button
                type="button"
                role="checkbox"
                aria-checked={canRead}
                disabled={loading}
                className={`access-check-item${canRead ? " is-checked" : ""}`}
                onClick={toggleRead}
              >
                <span className="access-check-box" aria-hidden="true">
                  {canRead ? <CheckIcon size={11} /> : null}
                </span>
                <span>Read</span>
              </button>
              <button
                type="button"
                role="checkbox"
                aria-checked={canWrite}
                disabled={loading}
                className={`access-check-item${canWrite ? " is-checked" : ""}`}
                onClick={toggleWrite}
              >
                <span className="access-check-box" aria-hidden="true">
                  {canWrite ? <CheckIcon size={11} /> : null}
                </span>
                <span>Write</span>
              </button>
            </div>
          </div>

          {error ? (
            <div className="alert-banner alert-error" role="alert">
              {error}
            </div>
          ) : null}

          {data ? (
            <label className="field">
              <span className="field-label">Git clone command</span>
              <textarea
                id="ws-export-cmd"
                className="field-input mono"
                rows={4}
                readOnly
                value={data.cloneCommand}
                onFocus={(e) => e.currentTarget.select()}
                style={{
                  resize: "none",
                  fontSize: 12,
                  lineHeight: 1.5,
                  height: "auto",
                  padding: "10px 12px",
                  wordBreak: "break-all",
                }}
              />
            </label>
          ) : null}

          <div className="dialog-actions">
            <DialogClose className="btn">Close</DialogClose>
            <button
              type="button"
              className="btn btn-primary"
              disabled={loading || (!canRead && !canWrite)}
              onClick={() => void handleCopyClone()}
            >
              {copied ? <CheckIcon size={14} aria-hidden="true" /> : <CopyIcon size={14} aria-hidden="true" />}
              <span>{loading ? "Generating…" : copied ? "Copied" : "Copy git clone"}</span>
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

interface SkillImportDialogProps {
  readonly open: boolean;
  readonly initialTab?: ImportSourceTab;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSignedOut: () => void;
  readonly onImported: (result: SkillImportResponse) => void;
}

export function SkillImportDialog({
  open,
  initialTab,
  onOpenChange,
  onSignedOut,
  onImported,
}: SkillImportDialogProps) {
  const [tab, setTab] = useState<ImportSourceTab>(initialTab ?? "github");
  const [providerSelection, setProviderSelection] = useState<GitRepoSelection | null>(null);
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [branch, setBranch] = useState("");
  const [subpath, setSubpath] = useState("");
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setError(null);
      setSubmitting(false);
      setToken("");
      return;
    }
    if (initialTab) {
      setTab(initialTab);
      setProviderSelection(null);
    }
    setError(null);
  }, [open, initialTab]);

  const handleProviderSelect = (sel: GitRepoSelection | null) => {
    setProviderSelection(sel);
    if (sel) {
      setName(sel.suggestedName);
    }
  };

  const isProviderTab = tab === "github" || tab === "gitlab";

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const targetUrl = isProviderTab ? (providerSelection?.importUrl ?? "") : url.trim();
    if (!targetUrl) {
      setError(
        tab === "github"
          ? "Select a GitHub repository first"
          : tab === "gitlab"
            ? "Select a GitLab project first"
            : "Enter a Git or SKILL.md URL",
      );
      return;
    }
    const targetBranch = isProviderTab ? providerSelection?.branch : branch.trim() || undefined;
    const targetSubpath = isProviderTab
      ? providerSelection?.subpath || undefined
      : subpath.trim() || undefined;

    setSubmitting(true);
    setError(null);
    try {
      const payload: Record<string, string> = { url: targetUrl };
      if (name.trim()) payload.name = name.trim();
      if (targetBranch) payload.branch = targetBranch;
      if (targetSubpath) payload.subpath = targetSubpath;
      if (tab === "url" && token.trim()) payload.token = token.trim();

      const res = await apiRequest<SkillImportResponse>("POST", "/api/skills/import", payload);
      setUrl("");
      setName("");
      setBranch("");
      setSubpath("");
      setToken("");
      setProviderSelection(null);
      onOpenChange(false);
      onImported(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to import skill");
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit = isProviderTab ? Boolean(providerSelection) : Boolean(url.trim());

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content" style={{ maxWidth: 540 }}>
        <div className="dialog-header">
          <DialogTitle className="dialog-title">
            <DownloadIcon size={16} aria-hidden="true" style={{ marginRight: 8, verticalAlign: -2 }} />
            Import skill
          </DialogTitle>
          <DialogClose className="icon-btn" aria-label="Close">
            <XIcon size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        <form className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className={tab === "github" ? "btn btn-primary btn-sm" : "btn btn-sm"}
              onClick={() => {
                setTab("github");
                setProviderSelection(null);
              }}
            >
              GitHub
            </button>
            <button
              type="button"
              className={tab === "gitlab" ? "btn btn-primary btn-sm" : "btn btn-sm"}
              onClick={() => {
                setTab("gitlab");
                setProviderSelection(null);
              }}
            >
              GitLab
            </button>
            <button
              type="button"
              className={tab === "url" ? "btn btn-primary btn-sm" : "btn btn-sm"}
              onClick={() => {
                setTab("url");
                setProviderSelection(null);
              }}
            >
              Any Git / SKILL.md URL
            </button>
          </div>

          {tab === "github" || tab === "gitlab" ? (
            <GitProviderRepoPicker
              provider={tab}
              mode="skill"
              returnPath="/skills"
              onSignedOut={onSignedOut}
              onSelect={handleProviderSelect}
            />
          ) : (
            <>
              <label className="field">
                <span className="field-label">Git URL or raw SKILL.md URL</span>
                <input
                  id="skill-import-url"
                  type="text"
                  className="field-input mono"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://raw.githubusercontent.com/owner/repo/main/SKILL.md"
                  autoFocus
                  required
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <label className="field">
                  <span className="field-label">Branch</span>
                  <input
                    id="skill-import-branch"
                    type="text"
                    className="field-input mono"
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                    placeholder="Default branch"
                    spellCheck={false}
                    autoComplete="off"
                  />
                </label>

                <label className="field">
                  <span className="field-label">Subpath</span>
                  <input
                    id="skill-import-subpath"
                    type="text"
                    className="field-input mono"
                    value={subpath}
                    onChange={(e) => setSubpath(e.target.value)}
                    placeholder="Optional subdir"
                    spellCheck={false}
                    autoComplete="off"
                  />
                </label>
              </div>

              <label className="field">
                <span className="field-label">Access token (private repos)</span>
                <input
                  id="skill-import-token"
                  type="password"
                  className="field-input mono"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="Used once, never stored"
                  autoComplete="off"
                />
              </label>
            </>
          )}

          {tab === "url" || providerSelection ? (
            <label className="field">
              <span className="field-label">Skill name</span>
              <input
                id="skill-import-name"
                type="text"
                className="field-input mono"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="release-checklist"
                spellCheck={false}
                autoComplete="off"
              />
            </label>
          ) : null}

          {error ? (
            <div className="alert-banner alert-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="dialog-actions">
            <DialogClose className="btn" disabled={submitting}>
              Cancel
            </DialogClose>
            <button type="submit" className="btn btn-primary" disabled={submitting || !canSubmit}>
              {submitting ? "Importing…" : "Import skill"}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
