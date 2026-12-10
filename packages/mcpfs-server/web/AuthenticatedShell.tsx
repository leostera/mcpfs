import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import {
  ApiError,
  apiRequest,
  type AgentCreateResponse,
  type AgentMcpConnection,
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
const AgentsPage = lazy(() =>
  import("./pages/AgentsPage").then((m) => ({ default: m.AgentsPage })),
);
const NewAgentPage = lazy(() =>
  import("./pages/NewAgentPage").then((m) => ({ default: m.NewAgentPage })),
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
const DevicesPage = lazy(() =>
  import("./pages/DevicesPage").then((m) => ({ default: m.DevicesPage })),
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
  const [createdAgentConn, setCreatedAgentConn] = useState<{
    readonly agentName: string;
    readonly conn: AgentMcpConnection;
  } | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  const handleAgentCreated = useCallback(
    (res: AgentCreateResponse) => {
      setCreatedAgentConn({ agentName: res.agent.name, conn: res.mcpConnection });
      showToast(`Created agent ${res.agent.name}`);
      onNavigate("/agents");
    },
    [onNavigate, showToast],
  );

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
    if (pathname === "/mcp_servers" || pathname === "/") {
      void loadServers();
    }
  }, [pathname, loadServers]);

  useEffect(() => {
    return startAccountEventStream({
      onEvent: (event) => {
        if (event.topic === "servers" && (pathname === "/mcp_servers" || pathname === "/")) {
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
    try {
      await apiRequest("POST", "/api/auth/logout");
    } catch {
      // clear locally regardless
    }
    clearSwrCache();
    setServers([]);
    onSignedOut();
  }, [onSignedOut]);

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

      <main className={workspaceIdeName ? "app-content app-content-ide" : "app-content"}>
        <Suspense fallback={<div className="boot-screen" aria-busy="true" />}>
          {workspaceIdeName !== null ? (
            <WorkspaceIdePage
              workspaceName={workspaceIdeName}
              onNavigate={(to) => onNavigate(to)}
              onSignedOut={() => onSignedOut(`${pathname}${search}`)}
              onNotify={showToast}
            />
          ) : pathname === "/agents/new" || pathname === "/agents/new/" ? (
            <NewAgentPage
              onNavigate={(to, opts) => onNavigate(to, opts)}
              onSignedOut={() => onSignedOut(`${pathname}${search}`)}
              onCreated={handleAgentCreated}
            />
          ) : pathname === "/agents" || pathname.startsWith("/agents/") ? (
            <AgentsPage
              onNavigate={(to) => onNavigate(to)}
              onSignedOut={() => onSignedOut(`${pathname}${search}`)}
              onNotify={showToast}
              initialOneTimeConn={createdAgentConn}
              onClearInitialOneTimeConn={() => setCreatedAgentConn(null)}
            />
          ) : pathname === "/skills" || pathname.startsWith("/skills/") ? (
            <SkillsPage onSignedOut={() => onSignedOut(`${pathname}${search}`)} onNotify={showToast} />
          ) : pathname === "/workspaces" || pathname.startsWith("/workspaces/") ? (
            <WorkspacesPage
              onNavigate={(to) => onNavigate(to)}
              onSignedOut={() => onSignedOut(`${pathname}${search}`)}
              onNotify={showToast}
            />
          ) : pathname === "/devices" ? (
            <DevicesPage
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
              onSignedOut={() => onSignedOut()}
              onNotify={showToast}
            />
          ) : (
            <McpServersPage
              servers={servers}
              loading={serversLoading}
              search={search}
              onRefresh={loadServers}
              onOpenAddCustom={() => setCustomOpen(true)}
              onClearQueryBanner={() => onNavigate("/mcp_servers", { replace: true })}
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
