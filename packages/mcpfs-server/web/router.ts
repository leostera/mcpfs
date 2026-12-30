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
    const previousPath = window.location.pathname;
    if (opts?.replace) {
      window.history.replaceState(null, "", to);
    } else {
      window.history.pushState(null, "", to);
    }
    setLoc(readLocation());
    // pushState does not scroll like a native page navigation. Query-only updates keep their place.
    if (window.location.pathname !== previousPath) window.scrollTo(0, 0);
  }, []);

  return {
    pathname: loc.pathname,
    search: loc.search,
    navigate,
  };
}
