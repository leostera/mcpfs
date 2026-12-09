import { useCallback, useEffect, useState } from "react";
import {
  ApiError,
  apiRequest,
  sanitizeNextPath,
  type MeResponse,
  type ServerInfo,
  type ServersListResponse,
} from "./api";
import { AddCustomMcpDialog } from "./components/AddCustomMcpDialog";
import { Navbar } from "./components/Navbar";
import { OnboardDialog } from "./components/OnboardDialog";
import { ActivityPage } from "./pages/ActivityPage";
import { DevicesPage } from "./pages/DevicesPage";
import { LoginPage } from "./pages/LoginPage";
import { McpServersPage } from "./pages/McpServersPage";
import { useRoute } from "./router";

export function App() {
  const { pathname, search, navigate } = useRoute();
  const [me, setMe] = useState<MeResponse | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [servers, setServers] = useState<readonly ServerInfo[]>([]);
  const [serversLoading, setServersLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [onboardOpen, setOnboardOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const isLoginRoute = pathname === "/auth/login";

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const loadServers = useCallback(async (toastMsg?: string) => {
    setServersLoading(true);
    try {
      const res = await apiRequest<ServersListResponse>("GET", "/api/servers");
      setServers(res.servers);
      if (toastMsg) showToast(toastMsg);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setMe(null);
        navigate(`/auth/login?next=${encodeURIComponent(pathname + search)}`, { replace: true });
      }
    } finally {
      setServersLoading(false);
    }
  }, [navigate, pathname, search, showToast]);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams(search);
    const nextPath = isLoginRoute
      ? sanitizeNextPath(params.get("next"))
      : sanitizeNextPath(`${pathname}${search}`);

    apiRequest<MeResponse>("GET", `/api/me?next=${encodeURIComponent(nextPath)}`)
      .then((res) => {
        if (!active) return;
        if (res.handoffUrl) {
          window.location.assign(res.handoffUrl);
          return;
        }
        setMe(res);
        setAuthChecked(true);
        if (isLoginRoute) {
          if (nextPath.startsWith("/oauth/authorize?")) {
            window.location.assign(nextPath);
          } else {
            navigate(nextPath, { replace: true });
          }
        }
      })
      .catch((err) => {
        if (!active) return;
        setMe(null);
        setAuthChecked(true);
        if (!isLoginRoute && err instanceof ApiError && err.status === 401) {
          navigate(`/auth/login?next=${encodeURIComponent(nextPath)}`, { replace: true });
        }
      });

    return () => {
      active = false;
    };
  }, [isLoginRoute, navigate, pathname, search]);

  useEffect(() => {
    if (me && !isLoginRoute) {
      void loadServers();
    }
  }, [me, isLoginRoute, loadServers]);

  const handleSyncTools = useCallback(async () => {
    setSyncing(true);
    try {
      await apiRequest("POST", "/api/sync");
      await loadServers("Synced all MCP tools");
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
    setMe(null);
    setServers([]);
    navigate("/auth/login", { replace: true });
  }, [navigate]);

  if (!authChecked) {
    return <div className="boot-screen" aria-busy="true" />;
  }

  if (isLoginRoute || !me) {
    return <LoginPage search={search} />;
  }

  return (
    <div className="app-shell">
      <Navbar
        pathname={pathname}
        username={me.username}
        syncing={syncing}
        onNavigate={(to) => navigate(to)}
        onOpenOnboard={() => setOnboardOpen(true)}
        onOpenAddCustom={() => setCustomOpen(true)}
        onSyncTools={handleSyncTools}
        onSignOut={handleSignOut}
      />

      <main className="app-content">
        {pathname === "/devices" ? (
          <DevicesPage
            onSignedOut={() => {
              setMe(null);
              navigate("/auth/login", { replace: true });
            }}
            onNotify={showToast}
          />
        ) : pathname === "/activity" ? (
          <ActivityPage />
        ) : (
          <McpServersPage
            servers={servers}
            loading={serversLoading}
            search={search}
            onRefresh={loadServers}
            onOpenAddCustom={() => setCustomOpen(true)}
            onClearQueryBanner={() => navigate("/mcp_servers", { replace: true })}
          />
        )}
      </main>

      <OnboardDialog open={onboardOpen} onOpenChange={setOnboardOpen} mcpUrl={me.mcpUrl} />

      <AddCustomMcpDialog
        open={customOpen}
        onOpenChange={setCustomOpen}
        onAdded={async (msg) => {
          await loadServers(msg);
        }}
      />

      {toast ? (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
