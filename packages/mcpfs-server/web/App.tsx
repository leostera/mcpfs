import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { apiRequest, sanitizeNextPath, type AuthenticatedMe, type MeResponse } from "./api";
import { McpfsLogo } from "./components/Logo";
import { decideMeNavigation, loadMeWithRetry, type MeLoadOutcome } from "./me-loader";
import { useRoute } from "./router";
import { clearSwrCache } from "./swr-cache";

const LoginPage = lazy(() =>
  import("./pages/LoginPage").then((m) => ({ default: m.LoginPage })),
);
const AuthenticatedShell = lazy(() =>
  import("./AuthenticatedShell").then((m) => ({ default: m.AuthenticatedShell })),
);

const REVALIDATE_MIN_INTERVAL_MS = 30_000;

function fetchMeEndpoint(path: string): Promise<MeResponse> {
  return apiRequest<MeResponse>("GET", path);
}

export function App() {
  const { pathname, search, navigate } = useRoute();
  const [me, setMe] = useState<AuthenticatedMe | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const lastRevalidateRef = useRef(0);
  const meRef = useRef<AuthenticatedMe | null>(null);
  meRef.current = me;

  const isLoginRoute = pathname === "/auth/login";
  const params = new URLSearchParams(search);
  const nextPath = isLoginRoute
    ? sanitizeNextPath(params.get("next"))
    : sanitizeNextPath(`${pathname}${search}`);

  const applyMeOutcome = useCallback(
    (
      outcome: MeLoadOutcome<AuthenticatedMe>,
      routeIsLogin: boolean,
      targetNext: string,
    ) => {
      const decision = decideMeNavigation(outcome, {
        isLoginRoute: routeIsLogin,
        nextPath: targetNext,
        alreadyAuthenticated: meRef.current !== null,
      });
      if (decision.action === "handoff") {
        window.location.assign(decision.url);
        return;
      }
      if (decision.action === "enter-app") {
        setMe(decision.me);
        setUnreachable(false);
        setAuthChecked(true);
        if (decision.redirectTo) {
          if (decision.redirectTo.startsWith("/oauth/authorize?")) {
            window.location.assign(decision.redirectTo);
          } else {
            navigate(decision.redirectTo, { replace: true });
          }
        }
        return;
      }
      if (decision.action === "redirect-login") {
        clearSwrCache();
        setMe(null);
        setUnreachable(false);
        setAuthChecked(true);
        navigate(decision.to, { replace: true });
        return;
      }
      if (decision.action === "stay-login") {
        clearSwrCache();
        setMe(null);
        setUnreachable(false);
        setAuthChecked(true);
        return;
      }
      if (decision.action === "keep-session") {
        setAuthChecked(true);
        return;
      }
      setUnreachable(true);
      setAuthChecked(true);
    },
    [navigate],
  );

  useEffect(() => {
    // Already verified authenticated on an app route — skip redundant /api/me on in-app navigation.
    if (authChecked && me && !isLoginRoute) return;
    // Already verified unauthenticated and now on /auth/login — skip duplicate /api/me after redirect.
    if (authChecked && !me && !unreachable && isLoginRoute) return;

    let active = true;
    async function runCheck() {
      const outcome = await loadMeWithRetry(nextPath, { fetchMe: fetchMeEndpoint });
      if (!active) return;
      lastRevalidateRef.current = Date.now();
      setRetrying(false);
      applyMeOutcome(outcome, isLoginRoute, nextPath);
    }
    void runCheck();

    return () => {
      active = false;
    };
  }, [applyMeOutcome, authChecked, isLoginRoute, me, nextPath, retrySeq, unreachable]);

  // Silently revalidate when waking a backgrounded tab or coming back online.
  // Transient network/5xx errors never clear the session or bounce to /auth/login.
  const revalidateSilently = useCallback(
    async (force: boolean) => {
      const now = Date.now();
      if (!force && now - lastRevalidateRef.current < REVALIDATE_MIN_INTERVAL_MS) return;
      if (isLoginRoute && new URLSearchParams(search).get("switch") === "1") return;
      lastRevalidateRef.current = now;
      const outcome = await loadMeWithRetry(nextPath, {
        fetchMe: fetchMeEndpoint,
        maxRetries: 1,
      });
      applyMeOutcome(outcome, isLoginRoute, nextPath);
    },
    [applyMeOutcome, isLoginRoute, nextPath, search],
  );

  useEffect(() => {
    function onVisibilityChange() {
      if (document.visibilityState === "visible" && (meRef.current || unreachable)) {
        void revalidateSilently(false);
      }
    }

    function onOnline() {
      void revalidateSilently(true);
    }

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
    };
  }, [revalidateSilently, unreachable]);

  const handleSignedOut = useCallback(
    (targetNext?: string) => {
      clearSwrCache();
      setMe(null);
      setUnreachable(false);
      setAuthChecked(true);
      if (targetNext) {
        navigate(`/auth/login?next=${encodeURIComponent(targetNext)}`, { replace: true });
      } else {
        navigate("/auth/login", { replace: true });
      }
    },
    [navigate],
  );

  const handleRetryBoot = useCallback(() => {
    setRetrying(true);
    setRetrySeq((n) => n + 1);
  }, []);

  if (!authChecked) {
    return <div className="boot-screen" aria-busy="true" />;
  }

  if (unreachable && !me && !isLoginRoute) {
    return (
      <div className="login-page">
        <div className="login-card" role="alert">
          <div className="login-brand">
            <McpfsLogo size={24} />
            <span className="brand-wordmark">mcpfs</span>
          </div>
          <h1 className="login-title">Unable to reach mcpfs</h1>
          <p className="login-sub">Check your connection and try again.</p>
          <button
            type="button"
            className="btn-primary btn-block"
            disabled={retrying}
            onClick={handleRetryBoot}
          >
            {retrying ? "Retrying…" : "Retry"}
          </button>
        </div>
      </div>
    );
  }

  if (isLoginRoute || !me) {
    return (
      <Suspense fallback={<div className="boot-screen" aria-busy="true" />}>
        <LoginPage search={search} />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<div className="boot-screen" aria-busy="true" />}>
      <AuthenticatedShell
        me={me}
        pathname={pathname}
        search={search}
        onNavigate={navigate}
        onSignedOut={handleSignedOut}
      />
    </Suspense>
  );
}
