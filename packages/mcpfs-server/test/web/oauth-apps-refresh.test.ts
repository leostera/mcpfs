import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface HookSlot {
  value: unknown;
  deps?: readonly unknown[];
  cleanup?: (() => void) | void;
}

interface PendingEffect {
  slotIndex: number;
  effect: () => (() => void) | void;
}

const hookRuntime: {
  slots: HookSlot[];
  index: number;
  pendingEffects: PendingEffect[];
  onStateUpdate: (() => void) | null;
} = {
  slots: [],
  index: 0,
  pendingEffects: [],
  onStateUpdate: null,
};

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function isCallable(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}

vi.mock("react", () => ({
  useState: (initial: unknown) => {
    const idx = hookRuntime.index++;
    if (!(idx in hookRuntime.slots)) {
      const value = isCallable(initial) ? initial() : initial;
      hookRuntime.slots[idx] = { value };
    }
    const setState = (next: unknown) => {
      const slot = hookRuntime.slots[idx];
      if (!slot) return;
      const prevVal = slot.value;
      const resolved = isCallable(next) ? next(prevVal) : next;
      if (!Object.is(prevVal, resolved)) {
        slot.value = resolved;
        hookRuntime.onStateUpdate?.();
      }
    };
    return [hookRuntime.slots[idx]?.value, setState] as const;
  },
  useRef: (initial: unknown) => {
    const idx = hookRuntime.index++;
    if (!(idx in hookRuntime.slots)) {
      hookRuntime.slots[idx] = { value: { current: initial } };
    }
    return hookRuntime.slots[idx]?.value;
  },
  useMemo: (factory: () => unknown, deps: readonly unknown[]) => {
    const idx = hookRuntime.index++;
    const prev = hookRuntime.slots[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookRuntime.slots[idx] = { value: factory(), deps };
    }
    return hookRuntime.slots[idx]?.value;
  },
  useCallback: (fn: unknown, deps: readonly unknown[]) => {
    const idx = hookRuntime.index++;
    const prev = hookRuntime.slots[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookRuntime.slots[idx] = { value: fn, deps };
    }
    return hookRuntime.slots[idx]?.value;
  },
  useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]) => {
    const idx = hookRuntime.index++;
    const prev = hookRuntime.slots[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookRuntime.slots[idx] = { value: undefined, deps, cleanup: prev?.cleanup };
      hookRuntime.pendingEffects.push({ slotIndex: idx, effect });
    }
  },
}));

import { clearSwrCache, createSwrSlot } from "../../web/swr-cache";
import type { OAuthAppProvidersResponse, OAuthAppView } from "../../web/oauth-apps-types";
import { useOAuthAppsPageSync } from "../../web/use-oauth-apps-sync";

describe("useOAuthAppsPageSync post-connect refresh stability", () => {
  beforeEach(() => {
    hookRuntime.slots = [];
    hookRuntime.index = 0;
    hookRuntime.pendingEffects = [];
    hookRuntime.onStateUpdate = null;
    clearSwrCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearSwrCache();
  });

  it("fetches oauth-apps, providers, and triggers onServersChanged exactly once even when parent re-renders with new callback closures", async () => {
    const requestedUrls: string[] = [];
    const mockRequest = async <T,>(_method: "GET", path: string): Promise<T> => {
      requestedUrls.push(path);
      if (path === "/api/oauth-apps") {
        return JSON.parse('{"apps":[]}');
      }
      if (path === "/api/oauth-apps/providers") {
        return JSON.parse(
          JSON.stringify({
            providers: [],
            redirectUris: {
              mcpCallback: "https://alice.mcpfs.xyz/auth/mcp/callback",
              connectorCallback: "https://alice.mcpfs.xyz/api/auth/connector/callback",
            },
          }),
        );
      }
      throw new Error(`Unexpected request path: ${path}`);
    };

    const appsCache = createSwrSlot<readonly OAuthAppView[]>();
    const providersCache = createSwrSlot<OAuthAppProvidersResponse>();
    let connectorCacheClears = 0;

    let serversRefreshCount = 0;
    let renderCount = 0;
    let currentSearch = "?connect_app=app_google_1&connect_total=1&connect_done=gmail";

    function renderPass(): void {
      renderCount += 1;
      if (renderCount > 25) {
        throw new Error("Detected infinite render/fetch loop in useOAuthAppsPageSync");
      }
      hookRuntime.index = 0;
      hookRuntime.pendingEffects = [];

      // Deliberately pass brand-new inline closures on every render to mirror a parent
      // re-rendering after loadServers() updates server state.
      useOAuthAppsPageSync({
        search: currentSearch,
        onServersChanged: () => {
          serversRefreshCount += 1;
          // Simulate parent AuthenticatedShell calling setServers([...]) and re-rendering OAuthAppsPage
          queueMicrotask(() => renderPass());
        },
        onSignedOut: () => undefined,
        request: (method, path) => mockRequest(method, path),
        isUnauthorizedError: () => false,
        appsCache,
        providersCache,
        onClearConnectorCache: () => {
          connectorCacheClears += 1;
        },
      });

      const effects = hookRuntime.pendingEffects.splice(0);
      for (const item of effects) {
        const slot = hookRuntime.slots[item.slotIndex];
        if (typeof slot?.cleanup === "function") {
          slot.cleanup();
        }
        const nextCleanup = item.effect();
        if (slot) {
          slot.cleanup = nextCleanup;
        }
      }
    }

    hookRuntime.onStateUpdate = () => {
      queueMicrotask(() => renderPass());
    };

    // Initial mount with ?connect_app=...
    renderPass();
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Trigger 5 additional parent re-renders with brand-new inline closures
    for (let i = 0; i < 5; i += 1) {
      renderPass();
    }
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(serversRefreshCount).toBe(1);
    expect(connectorCacheClears).toBe(1);
    expect(requestedUrls.filter((u) => u === "/api/oauth-apps")).toHaveLength(1);
    expect(requestedUrls.filter((u) => u === "/api/oauth-apps/providers")).toHaveLength(1);

    // Dismissing the connect summary banner should not re-fetch
    currentSearch = "";
    renderPass();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(serversRefreshCount).toBe(1);
    expect(connectorCacheClears).toBe(1);
    expect(requestedUrls.filter((u) => u === "/api/oauth-apps")).toHaveLength(1);

    // Returning from a second connect flow triggers one fresh apps + servers refresh
    currentSearch = "?connect_app=app_google_1&connect_total=1&connect_done=google-calendar";
    renderPass();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(serversRefreshCount).toBe(2);
    expect(connectorCacheClears).toBe(2);
    expect(requestedUrls.filter((u) => u === "/api/oauth-apps")).toHaveLength(2);
    expect(requestedUrls.filter((u) => u === "/api/oauth-apps/providers")).toHaveLength(2);
  });
});
