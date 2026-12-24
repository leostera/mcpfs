import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createOAuthAppsRefreshTracker,
  parseOAuthAppConnectSummary,
  type OAuthAppConnectSummary,
} from "./oauth-apps-model";
import type {
  OAuthAppProvidersResponse,
  OAuthAppsListResponse,
  OAuthAppView,
} from "./oauth-apps-types";

export interface OAuthAppsSwrSlot<T> {
  readonly get: () => T | undefined;
  readonly set: (value: T) => void;
  readonly clear: () => void;
}

export interface UseOAuthAppsPageSyncParams {
  readonly search: string;
  readonly onSignedOut: () => void;
  readonly onServersChanged?: () => void;
  readonly request: <T>(method: "GET", path: string) => Promise<T>;
  readonly isUnauthorizedError: (err: unknown) => boolean;
  readonly appsCache: OAuthAppsSwrSlot<readonly OAuthAppView[]>;
  readonly providersCache: OAuthAppsSwrSlot<OAuthAppProvidersResponse>;
  readonly onClearConnectorCache?: () => void;
}

export interface UseOAuthAppsPageSyncResult {
  readonly apps: readonly OAuthAppView[];
  readonly setApps: (
    next:
      | readonly OAuthAppView[]
      | ((prev: readonly OAuthAppView[]) => readonly OAuthAppView[]),
  ) => void;
  readonly providersResponse: OAuthAppProvidersResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly setError: (next: string | null) => void;
  readonly connectSummary: OAuthAppConnectSummary | null;
  readonly loadData: () => Promise<void>;
}

/**
 * Loads OAuth apps & provider metadata and coordinates post-connect refreshes.
 * Holds parent callbacks in refs so unstable parent closures cannot trigger
 * repeated `/api/oauth-apps` or `/api/servers` fetch loops.
 */
export function useOAuthAppsPageSync({
  search,
  onSignedOut,
  onServersChanged,
  request,
  isUnauthorizedError,
  appsCache,
  providersCache,
  onClearConnectorCache,
}: UseOAuthAppsPageSyncParams): UseOAuthAppsPageSyncResult {
  const [apps, setApps] = useState<readonly OAuthAppView[]>(
    () => appsCache.get() ?? [],
  );
  const [providersResponse, setProvidersResponse] = useState<OAuthAppProvidersResponse | null>(
    () => providersCache.get() ?? null,
  );
  const [loading, setLoading] = useState(() => appsCache.get() === undefined);
  const [error, setError] = useState<string | null>(null);

  const refreshTrackerRef = useRef(createOAuthAppsRefreshTracker());
  const onSignedOutRef = useRef(onSignedOut);
  onSignedOutRef.current = onSignedOut;
  const onServersChangedRef = useRef(onServersChanged);
  onServersChangedRef.current = onServersChanged;
  const requestRef = useRef(request);
  requestRef.current = request;
  const isUnauthorizedRef = useRef(isUnauthorizedError);
  isUnauthorizedRef.current = isUnauthorizedError;
  const appsCacheRef = useRef(appsCache);
  appsCacheRef.current = appsCache;
  const providersCacheRef = useRef(providersCache);
  providersCacheRef.current = providersCache;
  const clearConnectorCacheRef = useRef(onClearConnectorCache);
  clearConnectorCacheRef.current = onClearConnectorCache;

  const connectSummary = useMemo(
    () => parseOAuthAppConnectSummary(search),
    [search],
  );
  const connectSummaryKey = connectSummary ? search : null;

  const loadData = useCallback(async () => {
    if (appsCacheRef.current.get() === undefined) {
      setLoading(true);
    }
    setError(null);
    try {
      const [appsResult, providersResult] = await Promise.allSettled([
        requestRef.current<OAuthAppsListResponse>("GET", "/api/oauth-apps"),
        requestRef.current<OAuthAppProvidersResponse>("GET", "/api/oauth-apps/providers"),
      ]);

      if (
        (appsResult.status === "rejected" && isUnauthorizedRef.current(appsResult.reason)) ||
        (providersResult.status === "rejected" &&
          isUnauthorizedRef.current(providersResult.reason))
      ) {
        onSignedOutRef.current();
        return;
      }

      if (providersResult.status === "fulfilled" && providersResult.value) {
        providersCacheRef.current.set(providersResult.value);
        setProvidersResponse(providersResult.value);
      }

      if (appsResult.status === "fulfilled") {
        const nextApps = appsResult.value.apps ?? [];
        appsCacheRef.current.set(nextApps);
        setApps(nextApps);
      } else {
        const err = appsResult.reason;
        setError(err instanceof Error ? err.message : "Failed to load OAuth apps");
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const decision = refreshTrackerRef.current.evaluate(connectSummaryKey);
    if (decision.shouldClearConnectorCache) {
      clearConnectorCacheRef.current?.();
    }
    if (decision.shouldLoadApps) {
      void loadData();
    }
    if (decision.shouldRefreshServers) {
      onServersChangedRef.current?.();
    }
  }, [connectSummaryKey, loadData]);

  return {
    apps,
    setApps,
    providersResponse,
    loading,
    error,
    setError,
    connectSummary,
    loadData,
  };
}
