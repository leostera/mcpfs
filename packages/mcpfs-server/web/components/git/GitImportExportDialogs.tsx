import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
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

interface WorkspaceImportDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onImported: (result: WorkspaceImportResponse) => void;
  readonly onSignedOut: () => void;
}

export function WorkspaceImportDialog({
  open,
  onOpenChange,
  onImported,
  onSignedOut,
}: WorkspaceImportDialogProps) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [branch, setBranch] = useState("");
  const [subpath, setSubpath] = useState("");
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setToken("");
      return;
    }
    setError(null);
  }, [open]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!url.trim()) {
      setError("Repository URL is required");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiRequest<WorkspaceImportResponse>("POST", "/api/workspaces/import", {
        url: url.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(branch.trim() ? { branch: branch.trim() } : {}),
        ...(subpath.trim() ? { subpath: subpath.trim() } : {}),
        ...(token.trim() ? { token: token.trim() } : {}),
      });
      setUrl("");
      setName("");
      setBranch("");
      setSubpath("");
      setToken("");
      onOpenChange(false);
      onImported(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to import repository");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content">
        <div className="dialog-header">
          <div>
            <DialogTitle className="dialog-title">Import workspace from Git</DialogTitle>
            <DialogDescription className="sr-only">
              Import a public or private Git repository into a new workspace
            </DialogDescription>
          </div>
          <DialogClose className="icon-btn" aria-label="Close">
            <XIcon size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        <form className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
          <label className="field">
            <span className="field-label">Repository URL</span>
            <input
              id="ws-import-url"
              type="text"
              className="field-input mono"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="owner/repo or https://github.com/owner/repo"
              autoFocus
              required
              spellCheck={false}
              autoComplete="off"
            />
          </label>

          <label className="field">
            <span className="field-label">Workspace name</span>
            <input
              id="ws-import-name"
              type="text"
              className="field-input mono"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Optional (defaults to repo name)"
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

          {error ? (
            <div className="alert-banner alert-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="dialog-actions">
            <DialogClose className="btn-secondary">Cancel</DialogClose>
            <button type="submit" className="btn-primary" disabled={submitting}>
              <DownloadIcon size={14} aria-hidden="true" />
              <span>{submitting ? "Importing…" : "Import workspace"}</span>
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
  const [access, setAccess] = useState<"read" | "write">("read");
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<WorkspaceExportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setAccess("read");
  }, [workspace]);

  useEffect(() => {
    if (!workspace) {
      setData(null);
      setError(null);
      setCopied(false);
      return;
    }
    let cancelled = false;
    async function mint() {
      setLoading(true);
      setError(null);
      setCopied(false);
      try {
        const res = await apiRequest<WorkspaceExportResponse>(
          "POST",
          `/api/workspaces/${encodeURIComponent(workspace ?? "")}/export`,
          { access, ttlSeconds: 3600 },
        );
        if (!cancelled) setData(res);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to mint clone token");
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void mint();
    return () => {
      cancelled = true;
    };
  }, [workspace, access, onSignedOut]);

  async function handleCopyCommand() {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(data.cloneCommand);
      setCopied(true);
      onNotify("Copied git clone command");
    } catch {
      onNotify("Copy failed");
    }
  }

  return (
    <Dialog open={workspace !== null} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content">
        <div className="dialog-header">
          <div>
            <DialogTitle className="dialog-title">Export {workspace ?? "workspace"}</DialogTitle>
            <DialogDescription className="sr-only">
              Mint a temporary Git clone command for this workspace
            </DialogDescription>
          </div>
          <DialogClose className="icon-btn" aria-label="Close">
            <XIcon size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        <div className="form-stack">
          <div className="field">
            <span className="field-label">Token scope</span>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className={access === "read" ? "btn-primary" : "btn-secondary"}
                disabled={loading}
                onClick={() => setAccess("read")}
              >
                Read-only
              </button>
              <button
                type="button"
                className={access === "write" ? "btn-primary" : "btn-secondary"}
                disabled={loading}
                onClick={() => setAccess("write")}
              >
                Read &amp; write
              </button>
            </div>
          </div>

          {error ? (
            <div className="alert-banner alert-error" role="alert">
              {error}
            </div>
          ) : null}

          <label className="field">
            <span className="field-label">Git clone command (valid 1 hour)</span>
            <textarea
              id="ws-export-cmd"
              className="field-input mono"
              rows={3}
              readOnly
              value={loading ? "Minting temporary token…" : (data?.cloneCommand ?? "")}
              onFocus={(e) => e.currentTarget.select()}
              style={{ resize: "none", fontSize: 12 }}
            />
          </label>

          {data ? (
            <div className="muted-sm mono">
              Expires {new Date(data.expiresAt).toLocaleTimeString()} · {data.access}
            </div>
          ) : null}

          <div className="dialog-actions">
            <DialogClose className="btn-secondary">Close</DialogClose>
            <button
              type="button"
              className="btn-primary"
              disabled={loading || !data}
              onClick={() => void handleCopyCommand()}
            >
              {copied ? <CheckIcon size={14} aria-hidden="true" /> : <CopyIcon size={14} aria-hidden="true" />}
              <span>{copied ? "Copied" : "Copy clone command"}</span>
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

interface SkillImportDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onImported: (result: SkillImportResponse) => void;
  readonly onSignedOut: () => void;
}

export function SkillImportDialog({
  open,
  onOpenChange,
  onImported,
  onSignedOut,
}: SkillImportDialogProps) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [branch, setBranch] = useState("");
  const [subpath, setSubpath] = useState("");
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setToken("");
      return;
    }
    setError(null);
  }, [open]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!url.trim()) {
      setError("Git URL or SKILL.md URL is required");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiRequest<SkillImportResponse>("POST", "/api/skills/import", {
        url: url.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(branch.trim() ? { branch: branch.trim() } : {}),
        ...(subpath.trim() ? { subpath: subpath.trim() } : {}),
        ...(token.trim() ? { token: token.trim() } : {}),
      });
      setUrl("");
      setName("");
      setBranch("");
      setSubpath("");
      setToken("");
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
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content">
        <div className="dialog-header">
          <div>
            <DialogTitle className="dialog-title">Import skill from Git</DialogTitle>
            <DialogDescription className="sr-only">
              Import a SKILL.md folder from GitHub or a Git URL
            </DialogDescription>
          </div>
          <DialogClose className="icon-btn" aria-label="Close">
            <XIcon size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        <form className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
          <label className="field">
            <span className="field-label">GitHub URL or SKILL.md URL</span>
            <input
              id="skill-import-url"
              type="text"
              className="field-input mono"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="github.com/owner/repo/tree/main/skills/my-skill"
              autoFocus
              required
              spellCheck={false}
              autoComplete="off"
            />
          </label>

          <label className="field">
            <span className="field-label">Skill name</span>
            <input
              id="skill-import-name"
              type="text"
              className="field-input mono"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Optional (defaults to folder name)"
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

          {error ? (
            <div className="alert-banner alert-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="dialog-actions">
            <DialogClose className="btn-secondary">Cancel</DialogClose>
            <button type="submit" className="btn-primary" disabled={submitting}>
              <UploadIcon size={14} aria-hidden="true" />
              <span>{submitting ? "Importing…" : "Import skill"}</span>
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
