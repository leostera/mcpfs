import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  apiRequest,
  type AuthenticatedMe,
  type ServerInfo,
  type ServersListResponse,
} from "./api";
import { serversSwrCache } from "./cache-slots";
import { Navbar } from "./components/Navbar";
import { startAccountEventStream } from "./events-client";
import { clearSwrCache } from "./swr-cache";

const McpServersPage = lazy(() =>
  import("./pages/McpServersPage").then((m) => ({ default: m.McpServersPage })),
);
const OAuthAppsPage = lazy(() =>
  import("./pages/OAuthAppsPage").then((m) => ({ default: m.OAuthAppsPage })),
);
const SkillsPage = lazy(() =>
  import("./pages/SkillsPage").then((m) => ({ default: m.SkillsPage })),
);
const WorkspacesPage = lazy(() =>
  import("./pages/WorkspacesPage").then((m) => ({ default: m.WorkspacesPage })),
);
const WorkspaceIdePage = lazy(() =>
  import("./pages/WorkspaceIdePage").then((m) => ({ default: m.WorkspaceIdePage })),
);
const GitImportPage = lazy(() =>
  import("./pages/GitImportPage").then((m) => ({ default: m.GitImportPage })),
);
const AccessPage = lazy(() =>
  import("./pages/AccessPage").then((m) => ({ default: m.AccessPage })),
);
const ActivityPage = lazy(() =>
  import("./pages/ActivityPage").then((m) => ({ default: m.ActivityPage })),
);
const ActivityDetailPage = lazy(() =>
  import("./pages/ActivityDetailPage").then((m) => ({ default: m.ActivityDetailPage })),
);

function extractActivityDetailId(pathname: string): string | null {
  if (!pathname.startsWith("/activity/")) return null;
  const raw = pathname.slice("/activity/".length).replace(/\/+$/, "");
  if (!raw || raw.includes("/")) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function extractWorkspaceIdeName(pathname: string): string | null {
  if (!pathname.startsWith("/w/")) return null;
  const raw = pathname.slice("/w/".length).replace(/\/+$/, "");
  const slash = raw.indexOf("/");
  const segment = slash === -1 ? raw : raw.slice(0, slash);
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
const SettingsPage = lazy(() =>
  import("./pages/SettingsPage").then((m) => ({ default: m.SettingsPage })),
);
const OnboardDialog = lazy(() =>
  import("./components/OnboardDialog").then((m) => ({ default: m.OnboardDialog })),
);
const AddCustomMcpDialog = lazy(() =>
  import("./components/AddCustomMcpDialog").then((m) => ({ default: m.AddCustomMcpDialog })),
);

interface AuthenticatedShellProps {
  readonly me: AuthenticatedMe;
  readonly pathname: string;
  readonly search: string;
  readonly onNavigate: (to: string, opts?: { replace?: boolean }) => void;
  readonly onSignedOut: (nextPath?: string) => void;
}

export function AuthenticatedShell({
  me,
  pathname,
  search,
  onNavigate,
  onSignedOut,
}: AuthenticatedShellProps) {
  const contentRef = useRef<HTMLElement>(null);
  useEffect(() => {
    contentRef.current?.focus({ preventScroll: true });
  }, [pathname]);

  const [servers, setServers] = useState<readonly ServerInfo[]>(
    () => serversSwrCache.get() ?? [],
  );
  const [serversLoading, setServersLoading] = useState(
    () => serversSwrCache.get() === undefined,
  );
  const [syncing, setSyncing] = useState(false);
  const [onboardOpen, setOnboardOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const loadServers = useCallback(
    async (toastMsg?: string) => {
      if (serversSwrCache.get() === undefined) {
        setServersLoading(true);
      }
      try {
        const res = await apiRequest<ServersListResponse>("GET", "/api/servers");
        serversSwrCache.set(res.servers);
        setServers(res.servers);
        if (toastMsg) showToast(toastMsg);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          clearSwrCache();
          onSignedOut(`${pathname}${search}`);
        }
      } finally {
        setServersLoading(false);
      }
    },
    [onSignedOut, pathname, search, showToast],
  );

  useEffect(() => {
    if (pathname === "/mcp_servers" || pathname.startsWith("/mcp_servers/") || pathname === "/") {
      void loadServers();
    }
  }, [pathname, loadServers]);

  useEffect(() => {
    return startAccountEventStream({
      onEvent: (event) => {
        if (event.topic === "servers" && (pathname === "/mcp_servers" || pathname.startsWith("/mcp_servers/") || pathname === "/")) {
          void loadServers();
        }
      },
      onSessionRevoked: () => {
        clearSwrCache();
        setServers([]);
        onSignedOut(`${pathname}${search}`);
      },
    });
  }, [loadServers, onSignedOut, pathname, search]);

  const handleSyncTools = useCallback(async () => {
    setSyncing(true);
    try {
      const res = await apiRequest<{ failedServers?: readonly { server: string }[] }>("POST", "/api/sync");
      const failed = res.failedServers ?? [];
      if (failed.length > 0) {
        const names = failed.map((f) => f.server).join(", ");
        await loadServers(`Synced tools (${failed.length} failed: ${names})`);
      } else {
        await loadServers("Synced all MCP tools");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Sync failed");
    } finally {
      setSyncing(false);
    }
  }, [loadServers, showToast]);

  const handleSignOut = useCallback(async () => {
    let logoutUrl: string | undefined;
    try {
      const res = await apiRequest<{ readonly ok?: boolean; readonly logoutUrl?: string }>(
        "POST",
        "/api/auth/logout",
      );
      if (typeof res?.logoutUrl === "string" && res.logoutUrl.startsWith("/")) {
        logoutUrl = res.logoutUrl;
      }
    } catch {
      // clear locally regardless
    }
    clearSwrCache();
    setServers([]);
    if (logoutUrl) {
      window.location.assign(logoutUrl);
      return;
    }
    onSignedOut();
  }, [onSignedOut]);

  const handleServersChanged = useCallback(() => {
    void loadServers();
  }, [loadServers]);

  const handleSignedOutCurrentPath = useCallback(() => {
    onSignedOut(`${pathname}${search}`);
  }, [onSignedOut, pathname, search]);

  const workspaceIdeName = extractWorkspaceIdeName(pathname);

  return (
    <div className="app-shell">
      <Navbar
        pathname={pathname}
        username={me.username}
        syncing={syncing}
        onNavigate={(to) => onNavigate(to)}
        onOpenOnboard={() => setOnboardOpen(true)}
        onOpenAddCustom={() => setCustomOpen(true)}
        onSyncTools={handleSyncTools}
        onSignOut={handleSignOut}
      />

      <main ref={contentRef} tabIndex={-1} className={workspaceIdeName ? "app-content app-content-ide" : "app-content"}>
        <Suspense fallback={<div className="boot-screen" aria-busy="true" />}>
          {workspaceIdeName !== null ? (
            <WorkspaceIdePage
              workspaceName={workspaceIdeName}
              search={search}
              onNavigate={(to) => onNavigate(to)}
              onSignedOut={handleSignedOutCurrentPath}
              onNotify={showToast}
            />
          ) : pathname === "/oauth_apps" || pathname.startsWith("/oauth_apps/") ? (
            <OAuthAppsPage
              pathname={pathname}
              search={search}
              onNavigate={onNavigate}
              onServersChanged={handleServersChanged}
              onSignedOut={handleSignedOutCurrentPath}
              onNotify={showToast}
            />
          ) : pathname === "/skills/import" ? (
            <GitImportPage
              mode="skill"
              onNavigate={(to) => onNavigate(to)}
              onSignedOut={() => onSignedOut(`${pathname}${search}`)}
              onNotify={showToast}
            />
          ) : pathname === "/skills" || pathname.startsWith("/skills/") ? (
            <SkillsPage
              pathname={pathname}
              search={search}
              onNavigate={(to) => onNavigate(to)}
              onSignedOut={() => onSignedOut(`${pathname}${search}`)}
              onNotify={showToast}
            />
          ) : pathname === "/workspaces/import" ? (
            <GitImportPage
              mode="workspace"
              onNavigate={(to) => onNavigate(to)}
              onSignedOut={() => onSignedOut(`${pathname}${search}`)}
              onNotify={showToast}
            />
          ) : pathname === "/workspaces" || pathname.startsWith("/workspaces/") ? (
            <WorkspacesPage
              onNavigate={(to) => onNavigate(to)}
              onSignedOut={() => onSignedOut(`${pathname}${search}`)}
              onNotify={showToast}
            />
          ) : pathname === "/access" || pathname === "/devices" ? (
            <AccessPage
              onSignedOut={() => onSignedOut()}
              onNotify={showToast}
              onNavigate={(to) => onNavigate(to)}
            />
          ) : pathname === "/activity" || pathname === "/activity/" ? (
            <ActivityPage
              search={search}
              onNavigate={(to, opts) => onNavigate(to, opts)}
            />
          ) : extractActivityDetailId(pathname) !== null ? (
            <ActivityDetailPage
              activityId={extractActivityDetailId(pathname) ?? ""}
              onNavigate={(to) => onNavigate(to)}
            />
          ) : pathname === "/settings" ? (
            <SettingsPage
              me={me}
              syncing={syncing}
              onNavigate={(to) => onNavigate(to)}
              onSyncTools={handleSyncTools}
              onSignedOut={handleSignedOutCurrentPath}
              onNotify={showToast}
            />
          ) : (
            <McpServersPage
              pathname={pathname}
              servers={servers}
              loading={serversLoading}
              search={search}
              onRefresh={loadServers}
              onOpenAddCustom={() => setCustomOpen(true)}
              onNavigate={(to) => onNavigate(to)}
              onClearQueryBanner={() => onNavigate(pathname.startsWith("/mcp_servers/") ? pathname : "/mcp_servers", { replace: true })}
              onSignedOut={handleSignedOutCurrentPath}
              onNotify={showToast}
            />
          )}
        </Suspense>
      </main>

      {onboardOpen ? (
        <Suspense fallback={null}>
          <OnboardDialog open={onboardOpen} onOpenChange={setOnboardOpen} mcpUrl={me.mcpUrl} />
        </Suspense>
      ) : null}

      {customOpen ? (
        <Suspense fallback={null}>
          <AddCustomMcpDialog
            open={customOpen}
            onOpenChange={setCustomOpen}
            onNavigate={(to) => onNavigate(to)}
            onAdded={async (msg) => {
              await loadServers(msg);
            }}
          />
        </Suspense>
      ) : null}

      {toast ? (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
