import { useCallback, useEffect, useState } from "react";

export interface RouteLocation {
  readonly pathname: string;
  readonly search: string;
}

function readLocation(): RouteLocation {
  return {
    pathname: window.location.pathname.replace(/\/+$/, "") || "/",
    search: window.location.search,
  };
}

export function useRoute() {
  const [loc, setLoc] = useState<RouteLocation>(readLocation);

  useEffect(() => {
    const onPop = () => setLoc(readLocation());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const navigate = useCallback((to: string, opts?: { replace?: boolean }) => {
    if (opts?.replace) {
      window.history.replaceState(null, "", to);
    } else {
      window.history.pushState(null, "", to);
    }
    setLoc(readLocation());
  }, []);

  return {
    pathname: loc.pathname,
    search: loc.search,
    navigate,
  };
}
