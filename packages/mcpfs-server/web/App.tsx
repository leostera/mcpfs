import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { apiRequest, sanitizeNextPath, type AuthenticatedMe, type MeResponse } from "./api";
import { useRoute } from "./router";

const LoginPage = lazy(() =>
  import("./pages/LoginPage").then((m) => ({ default: m.LoginPage })),
);
const AuthenticatedShell = lazy(() =>
  import("./AuthenticatedShell").then((m) => ({ default: m.AuthenticatedShell })),
);

export function App() {
  const { pathname, search, navigate } = useRoute();
  const [me, setMe] = useState<AuthenticatedMe | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  const isLoginRoute = pathname === "/auth/login";

  useEffect(() => {
    // Already verified authenticated on an app route — skip redundant /api/me on in-app navigation.
    if (authChecked && me && !isLoginRoute) return;
    // Already verified unauthenticated and now on /auth/login — skip duplicate /api/me after redirect.
    if (authChecked && !me && isLoginRoute) return;

    let active = true;
    const params = new URLSearchParams(search);
    const nextPath = isLoginRoute
      ? sanitizeNextPath(params.get("next"))
      : sanitizeNextPath(`${pathname}${search}`);

    apiRequest<MeResponse>("GET", `/api/me?next=${encodeURIComponent(nextPath)}`)
      .then((res) => {
        if (!active) return;
        if (!res.authenticated) {
          setMe(null);
          setAuthChecked(true);
          if (!isLoginRoute) {
            navigate(`/auth/login?next=${encodeURIComponent(nextPath)}`, { replace: true });
          }
          return;
        }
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
      .catch(() => {
        if (!active) return;
        setMe(null);
        setAuthChecked(true);
        if (!isLoginRoute) {
          navigate(`/auth/login?next=${encodeURIComponent(nextPath)}`, { replace: true });
        }
      });

    return () => {
      active = false;
    };
  }, [authChecked, isLoginRoute, me, navigate, pathname, search]);

  const handleSignedOut = useCallback(
    (nextPath?: string) => {
      setMe(null);
      setAuthChecked(true);
      if (nextPath) {
        navigate(`/auth/login?next=${encodeURIComponent(nextPath)}`, { replace: true });
      } else {
        navigate("/auth/login", { replace: true });
      }
    },
    [navigate],
  );

  if (!authChecked) {
    return <div className="boot-screen" aria-busy="true" />;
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
