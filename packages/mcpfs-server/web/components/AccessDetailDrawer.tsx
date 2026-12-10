import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
} from "@ui-sdk/react/drawer";
import {
  ActivityIcon,
  BotIcon,
  CheckIcon,
  GlobeIcon,
  LaptopIcon,
  ShieldCheckIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  ApiError,
  apiRequest,
  formatRelativeTime,
  summarizeUserAgent,
  type ServersListResponse,
  type SessionInfo,
  type SessionKind,
  type SkillsListResponse,
  type UpdateSessionScopePayload,
  type UpdateSessionScopeResponse,
  type WorkspacesListResponse,
} from "../api";
import { serversSwrCache, workspacesSwrCache } from "../cache-slots";

interface AccessDetailDrawerProps {
  readonly session: SessionInfo | null;
  readonly revoking: boolean;
  readonly confirmingRevoke: boolean;
  readonly onClose: () => void;
  readonly onUpdated: (updated: SessionInfo) => void;
  readonly onRevoke: (session: SessionInfo) => void;
  readonly onNavigate: (to: string) => void;
  readonly onSignedOut: () => void;
}

type ScopeDraft =
  | { readonly mode: "all" }
  | { readonly mode: "selected"; readonly items: readonly string[] };

function extractItemName(item: { readonly name: string }): string {
  return item.name;
}

function toDraft(allowed: readonly string[] | undefined): ScopeDraft {
  if (allowed === undefined) return { mode: "all" };
  return { mode: "selected", items: [...allowed] };
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  for (const item of b) {
    if (!setA.has(item)) return false;
  }
  return true;
}

function sameDraft(a: ScopeDraft, b: ScopeDraft): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === "all" && b.mode === "all") return true;
  if (a.mode === "selected" && b.mode === "selected") {
    return sameStringSet(a.items, b.items);
  }
  return false;
}

function kindMeta(kind: SessionKind): { label: string; icon: typeof LaptopIcon } {
  if (kind === "web") return { label: "Web", icon: GlobeIcon };
  if (kind === "oauth") return { label: "OAuth", icon: ShieldCheckIcon };
  if (kind === "agent") return { label: "Agent", icon: BotIcon };
  return { label: "CLI", icon: LaptopIcon };
}

interface ScopeSectionProps {
  readonly title: string;
  readonly allLabel: string;
  readonly emptyLabel: string;
  readonly available: readonly string[];
  readonly draft: ScopeDraft;
  readonly disabled: boolean;
  readonly onChange: (next: ScopeDraft) => void;
}

function ScopeSection({
  title,
  allLabel,
  emptyLabel,
  available,
  draft,
  disabled,
  onChange,
}: ScopeSectionProps) {
  const options = useMemo(() => {
    const merged = new Set<string>(available);
    if (draft.mode === "selected") {
      for (const item of draft.items) merged.add(item);
    }
    return [...merged].sort((a, b) => a.localeCompare(b));
  }, [available, draft]);

  const selectedSet = useMemo(
    () => (draft.mode === "selected" ? new Set(draft.items) : new Set<string>()),
    [draft],
  );

  function toggleItem(name: string) {
    if (disabled || draft.mode !== "selected") return;
    const next = selectedSet.has(name)
      ? draft.items.filter((v) => v !== name)
      : [...draft.items, name];
    onChange({ mode: "selected", items: next });
  }

  return (
    <div className="access-scope-section">
      <div className="access-scope-head">
        <span className="access-scope-title">{title}</span>
        <div className="access-mode-tabs" role="tablist" aria-label={`${title} access mode`}>
          <button
            type="button"
            role="tab"
            aria-selected={draft.mode === "all"}
            disabled={disabled}
            className={`access-mode-tab${draft.mode === "all" ? " is-active" : ""}`}
            onClick={() => onChange({ mode: "all" })}
          >
            {allLabel}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={draft.mode === "selected"}
            disabled={disabled}
            className={`access-mode-tab${draft.mode === "selected" ? " is-active" : ""}`}
            onClick={() =>
              onChange({
                mode: "selected",
                items: draft.mode === "selected" ? draft.items : [...available],
              })
            }
          >
            Selected{draft.mode === "selected" ? ` (${draft.items.length})` : ""}
          </button>
        </div>
      </div>

      {draft.mode === "selected" ? (
        options.length === 0 ? (
          <div className="access-scope-empty">{emptyLabel}</div>
        ) : (
          <div className="access-checklist">
            {options.map((name) => {
              const checked = selectedSet.has(name);
              return (
                <button
                  key={name}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  disabled={disabled}
                  className={`access-check-item${checked ? " is-checked" : ""}`}
                  onClick={() => toggleItem(name)}
                >
                  <span className="access-check-box" aria-hidden="true">
                    {checked ? <CheckIcon size={11} /> : null}
                  </span>
                  <span className="mono access-check-name">{name}</span>
                </button>
              );
            })}
          </div>
        )
      ) : null}
    </div>
  );
}

export function AccessDetailDrawer({
  session,
  revoking,
  confirmingRevoke,
  onClose,
  onUpdated,
  onRevoke,
  onNavigate,
  onSignedOut,
}: AccessDetailDrawerProps) {
  const [serverNames, setServerNames] = useState<readonly string[]>(() =>
    (serversSwrCache.get() ?? []).map(extractItemName),
  );
  const [skillNames, setSkillNames] = useState<readonly string[]>([]);
  const [workspaceNames, setWorkspaceNames] = useState<readonly string[]>(() =>
    (workspacesSwrCache.get() ?? []).map(extractItemName),
  );
  const [catalogLoading, setCatalogLoading] = useState(false);

  const [serversDraft, setServersDraft] = useState<ScopeDraft>({ mode: "all" });
  const [skillsDraft, setSkillsDraft] = useState<ScopeDraft>({ mode: "all" });
  const [workspacesDraft, setWorkspacesDraft] = useState<ScopeDraft>({ mode: "all" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!session) return;
    setServersDraft(toDraft(session.allowedServers));
    setSkillsDraft(toDraft(session.allowedSkills));
    setWorkspacesDraft(toDraft(session.allowedWorkspaces));
    setSaveError(null);
  }, [session]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    setCatalogLoading(true);
    Promise.allSettled([
      apiRequest<ServersListResponse>("GET", "/api/servers"),
      apiRequest<SkillsListResponse>("GET", "/api/skills"),
      apiRequest<WorkspacesListResponse>("GET", "/api/workspaces"),
    ])
      .then(([serversRes, skillsRes, wsRes]) => {
        if (!active) return;
        if (serversRes.status === "fulfilled") {
          serversSwrCache.set(serversRes.value.servers);
          setServerNames(serversRes.value.servers.map(extractItemName));
        }
        if (skillsRes.status === "fulfilled") {
          setSkillNames(skillsRes.value.skills.map(extractItemName));
        }
        if (wsRes.status === "fulfilled") {
          workspacesSwrCache.set(wsRes.value.workspaces);
          setWorkspaceNames(wsRes.value.workspaces.map(extractItemName));
        }
      })
      .finally(() => {
        if (active) setCatalogLoading(false);
      });
    return () => {
      active = false;
    };
  }, [session?.deviceId]);

  const isLockedCurrentWeb = Boolean(session?.isCurrent && session.kind === "web");

  const isDirty = useMemo(() => {
    if (!session || isLockedCurrentWeb) return false;
    return (
      !sameDraft(serversDraft, toDraft(session.allowedServers)) ||
      !sameDraft(skillsDraft, toDraft(session.allowedSkills)) ||
      !sameDraft(workspacesDraft, toDraft(session.allowedWorkspaces))
    );
  }, [session, isLockedCurrentWeb, serversDraft, skillsDraft, workspacesDraft]);

  function handleReset() {
    if (!session) return;
    setServersDraft(toDraft(session.allowedServers));
    setSkillsDraft(toDraft(session.allowedSkills));
    setWorkspacesDraft(toDraft(session.allowedWorkspaces));
    setSaveError(null);
  }

  async function handleSave() {
    if (!session || !isDirty || saving) return;
    setSaving(true);
    setSaveError(null);
    const payload: UpdateSessionScopePayload = {
      allowedServers: serversDraft.mode === "all" ? null : [...serversDraft.items],
      allowedSkills: skillsDraft.mode === "all" ? null : [...skillsDraft.items],
      allowedWorkspaces: workspacesDraft.mode === "all" ? null : [...workspacesDraft.items],
    };
    try {
      const res = await apiRequest<UpdateSessionScopeResponse>(
        "PATCH",
        `/api/sessions/${encodeURIComponent(session.deviceId)}`,
        payload,
      );
      onUpdated(res.session);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setSaveError(err instanceof Error ? err.message : "Failed to save access");
    } finally {
      setSaving(false);
    }
  }

  const meta = session ? kindMeta(session.kind) : null;
  const Icon = meta?.icon ?? LaptopIcon;
  const uaSummary = session ? summarizeUserAgent(session.userAgent) : null;

  return (
    <Drawer
      open={session !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      side="right"
    >
      <DrawerBackdrop className="drawer-backdrop" />
      <DrawerContent className="drawer-content">
        {session ? (
          <div className="drawer-inner">
            <div className="drawer-header">
              <div className="drawer-title-row">
                <span className="device-icon" aria-hidden="true">
                  <Icon size={16} />
                </span>
                <div>
                  <DrawerTitle className="drawer-title">{session.deviceName}</DrawerTitle>
                  <div className="access-drawer-badges">
                    <span className={`kind-badge kind-${session.kind}`}>{meta?.label}</span>
                    {session.isCurrent ? (
                      <span className="status-pill status-ok">This session</span>
                    ) : null}
                  </div>
                </div>
              </div>
              <DrawerClose className="icon-btn" aria-label="Close">
                <XIcon size={16} />
              </DrawerClose>
            </div>

            <div className="drawer-body">
              {saveError ? (
                <div className="alert-banner alert-error" role="alert">
                  {saveError}
                </div>
              ) : null}

              {isLockedCurrentWeb ? (
                <div className="access-locked-note">
                  Current web session keeps full access so you can manage settings and access.
                </div>
              ) : (
                <div className="access-scopes-stack" aria-busy={catalogLoading}>
                  <ScopeSection
                    title="MCP Servers"
                    allLabel="All"
                    emptyLabel="No connected servers"
                    available={serverNames}
                    draft={serversDraft}
                    disabled={saving}
                    onChange={setServersDraft}
                  />
                  <ScopeSection
                    title="Skills"
                    allLabel="All"
                    emptyLabel="No skills"
                    available={skillNames}
                    draft={skillsDraft}
                    disabled={saving}
                    onChange={setSkillsDraft}
                  />
                  <ScopeSection
                    title="Workspaces"
                    allLabel="All"
                    emptyLabel="No workspaces"
                    available={workspaceNames}
                    draft={workspacesDraft}
                    disabled={saving}
                    onChange={setWorkspacesDraft}
                  />
                </div>
              )}

              <div className="access-meta-card">
                <div className="access-meta-row">
                  <span className="access-meta-key">Active</span>
                  <span className="access-meta-val" title={session.lastSeenAt ?? session.createdAt}>
                    {formatRelativeTime(session.lastSeenAt ?? session.createdAt)}
                  </span>
                </div>
                <div className="access-meta-row">
                  <span className="access-meta-key">Signed in</span>
                  <span className="access-meta-val" title={session.createdAt}>
                    {formatRelativeTime(session.createdAt)}
                  </span>
                </div>
                <div className="access-meta-row">
                  <span className="access-meta-key">Expires</span>
                  <span className="access-meta-val" title={session.expiresAt}>
                    {new Date(session.expiresAt).toLocaleDateString()}
                  </span>
                </div>
                {session.location ? (
                  <div className="access-meta-row">
                    <span className="access-meta-key">Location</span>
                    <span className="access-meta-val">{session.location}</span>
                  </div>
                ) : null}
                {session.ip ? (
                  <div className="access-meta-row">
                    <span className="access-meta-key">IP</span>
                    <span className="access-meta-val mono">{session.ip}</span>
                  </div>
                ) : null}
                {uaSummary ? (
                  <div className="access-meta-row">
                    <span className="access-meta-key">Client</span>
                    <span className="access-meta-val" title={session.userAgent}>
                      {uaSummary}
                    </span>
                  </div>
                ) : null}
              </div>
            </div>

            <div className="drawer-footer access-drawer-footer">
              {isDirty ? (
                <div className="access-save-bar">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={saving}
                    onClick={handleReset}
                  >
                    Reset
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={saving}
                    onClick={() => void handleSave()}
                  >
                    {saving ? "Saving…" : "Save access"}
                  </button>
                </div>
              ) : null}

              <div className="access-footer-actions">
                <a
                  href={`/activity?q=${encodeURIComponent(`device:${session.deviceId}`)}`}
                  className="btn btn-sm"
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
                      return;
                    }
                    e.preventDefault();
                    onClose();
                    onNavigate(`/activity?q=${encodeURIComponent(`device:${session.deviceId}`)}`);
                  }}
                >
                  <ActivityIcon size={13} aria-hidden="true" />
                  <span>Activity</span>
                </a>
                <button
                  type="button"
                  className={confirmingRevoke ? "btn-danger-sm" : "btn-ghost-danger-sm"}
                  disabled={revoking || saving}
                  onClick={() => onRevoke(session)}
                >
                  <Trash2Icon size={13} aria-hidden="true" />
                  <span>
                    {revoking
                      ? "Revoking…"
                      : confirmingRevoke
                        ? "Sign out this browser?"
                        : "Revoke"}
                  </span>
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </DrawerContent>
    </Drawer>
  );
}
