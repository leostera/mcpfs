import { beforeEach, describe, expect, it, vi } from "vitest";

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

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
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

import type {
  ServerEventsSetupResponse,
  ServerEventsStatus,
} from "../../web/events-setup-model";
import {
  useServerEventsPanel,
  useSettingsWebhooks,
  type UseServerEventsPanelResult,
  type UseSettingsWebhooksResult,
} from "../../web/use-server-events";

function flushEffects(): void {
  const pending = hookRuntime.pendingEffects.splice(0);
  for (const item of pending) {
    const slot = hookRuntime.slots[item.slotIndex];
    if (slot?.cleanup) {
      slot.cleanup();
    }
    const nextCleanup = item.effect();
    if (slot) {
      slot.cleanup = nextCleanup;
    }
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeStatus(server: string): ServerEventsStatus {
  const origin = "https://alice.mcpfs.test";
  return {
    server,
    serverStatus: "ready",
    ready: true,
    kind: "oauth_api",
    mode: "unconfigured",
    upstreamSubscriptions: [],
    webhooks: [],
    eventSubscriptions: [],
    recentEvents: [],
    webhookHint: {
      signatureHeader: "X-Hub-Signature-256",
      signatureFormat: "sha256=<hmac-sha256-hex>",
    },
    mcpSubscribe: {
      mcpUrl: `${origin}/mcp`,
      eventName: "upstream.event",
      arguments: { server },
      pollRequest: {
        jsonrpc: "2.0",
        id: 1,
        method: "events/poll",
        params: {
          name: "upstream.event",
          arguments: { server },
          cursor: "seq:0",
        },
      },
      cliWatchCommand: `mcpfs events watch --server ${server}`,
    },
  };
}

class FakeUnauthorizedError extends Error {
  readonly status = 401;
}

describe("useServerEventsPanel state stability", () => {
  beforeEach(() => {
    hookRuntime.slots = [];
    hookRuntime.index = 0;
    hookRuntime.pendingEffects = [];
    hookRuntime.onStateUpdate = null;
  });

  it("preserves revealed one-time secrets across parent re-renders with new closures, and resets them when serverName changes", async () => {
    let currentServer = "github";
    let latest: UseServerEventsPanelResult | null = null;
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    const notifications: string[] = [];

    function renderPass(): UseServerEventsPanelResult {
      hookRuntime.index = 0;
      hookRuntime.pendingEffects = [];
      // Deliberately pass fresh inline closures every render to mirror AuthenticatedShell + ServerEventsDialog
      const result = useServerEventsPanel({
        serverName: currentServer,
        serverLabel: currentServer === "github" ? "GitHub" : "Gmail",
        onSignedOut: () => undefined,
        onNotify: (msg) => {
          notifications.push(msg);
          // Simulate parent setToast() causing an immediate re-render with fresh closures
          queueMicrotask(() => {
            renderPass();
          });
        },
        request: async <T,>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => {
          requests.push({ method, path, body });
          if (method === "GET") {
            return JSON.parse(JSON.stringify(makeStatus(currentServer))) as T;
          }
          if (method === "POST" && path.endsWith("/events/setup")) {
            const setupResp: ServerEventsSetupResponse = {
              ...makeStatus(currentServer),
              mode: "webhook",
              created: true,
              webhook: {
                id: "wh_one_time_1",
                server: currentServer,
                uri: "",
                webhookUrl: `https://alice.mcpfs.test/api/webhooks/upstream/${currentServer}/wh_one_time_1`,
                createdAt: "2026-12-25T00:00:00Z",
              },
              webhooks: [
                {
                  id: "wh_one_time_1",
                  server: currentServer,
                  uri: "",
                  webhookUrl: `https://alice.mcpfs.test/api/webhooks/upstream/${currentServer}/wh_one_time_1`,
                  createdAt: "2026-12-25T00:00:00Z",
                },
              ],
              webhookSecret: "whsec_secret_must_survive_toast_rerender",
              eventSubscription: {
                id: "esub_1",
                label: `${currentServer} events`,
                callbackUrl: "https://hooks.example.com/events",
                topics: ["upstream"],
                filters: { servers: [currentServer] },
                active: true,
                lastDeliveredSeq: 0,
                createdAt: "2026-12-25T00:00:00Z",
                updatedAt: "2026-12-25T00:00:00Z",
                secret: "whsec_outbound_secret_must_survive",
              },
              eventSubscriptions: [
                {
                  id: "esub_1",
                  label: `${currentServer} events`,
                  callbackUrl: "https://hooks.example.com/events",
                  topics: ["upstream"],
                  filters: { servers: [currentServer] },
                  active: true,
                  lastDeliveredSeq: 0,
                  createdAt: "2026-12-25T00:00:00Z",
                  updatedAt: "2026-12-25T00:00:00Z",
                },
              ],
            };
            return JSON.parse(JSON.stringify(setupResp)) as T;
          }
          throw new Error(`Unexpected request: ${method} ${path}`);
        },
        isUnauthorizedError: (err) => err instanceof FakeUnauthorizedError,
        subscribeEvents: () => () => {},
      });
      latest = result;
      flushEffects();
      return result;
    }

    renderPass();
    await flushMicrotasks();
    renderPass();

    expect(requests.filter((r) => r.method === "GET")).toHaveLength(1);

    // Run setup (which calls onNotify -> triggers parent re-render with brand-new inline closures)
    await latest!.handleSetup({ callbackUrl: "https://hooks.example.com/events" });
    await flushMicrotasks();

    // Simulate another parent re-render (e.g. toast auto-dismiss after 3.2s)
    renderPass();
    await flushMicrotasks();
    renderPass();

    expect(latest!.revealedWebhook?.secret).toBe("whsec_secret_must_survive_toast_rerender");
    expect(latest!.revealedSubSecret?.secret).toBe("whsec_outbound_secret_must_survive");
    expect(notifications).toHaveLength(1);
    // Still only the 1 initial GET — no redundant re-fetch triggered by parent re-renders
    expect(requests.filter((r) => r.method === "GET")).toHaveLength(1);

    // Switching serverName MUST reset revealed secrets and fetch the new server's status
    currentServer = "gmail";
    renderPass();
    await flushMicrotasks();
    renderPass();

    expect(latest!.revealedWebhook).toBeNull();
    expect(latest!.revealedSubSecret).toBeNull();
    expect(requests.filter((r) => r.method === "GET").map((r) => r.path)).toEqual([
      "/api/servers/github/events",
      "/api/servers/gmail/events",
    ]);
  });

  it("propagates 401 errors to onSignedOut", async () => {
    let signedOutCount = 0;

    function renderPass(): UseServerEventsPanelResult {
      hookRuntime.index = 0;
      hookRuntime.pendingEffects = [];
      const result = useServerEventsPanel({
        serverName: "github",
        onSignedOut: () => {
          signedOutCount += 1;
        },
        request: async () => {
          throw new FakeUnauthorizedError("Session expired");
        },
        isUnauthorizedError: (err) => err instanceof FakeUnauthorizedError,
        subscribeEvents: () => () => {},
      });
      flushEffects();
      return result;
    }

    renderPass();
    await flushMicrotasks();
    expect(signedOutCount).toBe(1);
  });
});

describe("useSettingsWebhooks fetch stability and error handling", () => {
  beforeEach(() => {
    hookRuntime.slots = [];
    hookRuntime.index = 0;
    hookRuntime.pendingEffects = [];
    hookRuntime.onStateUpdate = null;
  });

  it("fetches the 4 settings endpoints once despite parent re-renders with new inline closures", async () => {
    const requestedPaths: string[] = [];
    let latest: UseSettingsWebhooksResult | null = null;

    function renderPass(): UseSettingsWebhooksResult {
      hookRuntime.index = 0;
      hookRuntime.pendingEffects = [];
      const res = useSettingsWebhooks({
        onSignedOut: () => undefined,
        onNotify: () => undefined,
        request: async <T,>(_method: "GET" | "POST" | "DELETE", path: string) => {
          requestedPaths.push(path);
          if (path === "/api/events/sources") return JSON.parse('{"sources":[]}') as T;
          if (path === "/api/webhooks") return JSON.parse('{"webhooks":[]}') as T;
          return JSON.parse('{"subscriptions":[]}') as T;
        },
        isUnauthorizedError: (err) => err instanceof FakeUnauthorizedError,
      });
      latest = res;
      flushEffects();
      return res;
    }

    renderPass();
    await flushMicrotasks();
    // Simulate parent shell re-renders with fresh inline closures
    renderPass();
    renderPass();
    await flushMicrotasks();

    expect(requestedPaths).toEqual([
      "/api/events/sources",
      "/api/webhooks",
      "/api/events/upstream",
      "/api/events/subscriptions",
    ]);
    expect(latest!.error).toBeNull();
  });

  it("propagates 401 from any settings webhook endpoint to onSignedOut instead of swallowing it", async () => {
    let signedOutCount = 0;

    function renderPass(): UseSettingsWebhooksResult {
      hookRuntime.index = 0;
      hookRuntime.pendingEffects = [];
      const res = useSettingsWebhooks({
        onSignedOut: () => {
          signedOutCount += 1;
        },
        onNotify: () => undefined,
        request: async <T,>(_method: "GET" | "POST" | "DELETE", path: string) => {
          if (path === "/api/webhooks") {
            throw new FakeUnauthorizedError("Unauthorized");
          }
          if (path === "/api/events/sources") return JSON.parse('{"sources":[]}') as T;
          return JSON.parse('{"subscriptions":[]}') as T;
        },
        isUnauthorizedError: (err) => err instanceof FakeUnauthorizedError,
      });
      flushEffects();
      return res;
    }

    renderPass();
    await flushMicrotasks();
    expect(signedOutCount).toBe(1);
  });

  it("surfaces non-401 endpoint errors instead of silently showing empty lists", async () => {
    let latest: UseSettingsWebhooksResult | null = null;

    function renderPass(): UseSettingsWebhooksResult {
      hookRuntime.index = 0;
      hookRuntime.pendingEffects = [];
      const res = useSettingsWebhooks({
        onSignedOut: () => undefined,
        onNotify: () => undefined,
        request: async <T,>(_method: "GET" | "POST" | "DELETE", path: string) => {
          if (path === "/api/events/sources") {
            throw new Error("Backend unavailable");
          }
          if (path === "/api/webhooks") return JSON.parse('{"webhooks":[]}') as T;
          return JSON.parse('{"subscriptions":[]}') as T;
        },
        isUnauthorizedError: (err) => err instanceof FakeUnauthorizedError,
      });
      latest = res;
      flushEffects();
      return res;
    }

    renderPass();
    await flushMicrotasks();
    renderPass();
    expect(latest!.error).toBe("Backend unavailable");
  });
});
