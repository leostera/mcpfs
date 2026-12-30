// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiRequest, type ServerInfo } from "../../web/api";
import { ServerDetailPage, type AppCardModel } from "../../web/components/ServerDetailDrawer";
import { useRoute } from "../../web/router";
import { serverDetailId, serverDetailPath } from "../../web/server-navigation";

vi.mock("../../web/api", async (original) => ({
  ...await original<typeof import("../../web/api")>(), apiRequest: vi.fn(),
}));

function connection(name: string): ServerInfo {
  return { name, url: `https://${name}.example/mcp`, hasHeaders: false,
    hasOAuth: true, status: "ready", updatedAt: "2026-12-30", toolsCount: 2 };
}
function app(name: string, connections: readonly ServerInfo[] = [connection(name)]): AppCardModel {
  return { id: `server:${name}`, baseName: name, title: name, description: `${name} tools`,
    url: `https://${name}.example/mcp`, normalizedUrl: `https://${name}.example/mcp`,
    host: `${name}.example`, category: "custom", connections };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

let alpha: AppCardModel;
let reuseDetailInstance: boolean;
let root: Root;
let host: HTMLDivElement;
const refresh = vi.fn(async (_message?: string) => {});
function Harness() {
  const route = useRoute();
  const id = serverDetailId(route.pathname);
  const selected = id === "server:alpha" ? alpha : id === "server:beta" ? app("beta") : null;
  return h("div", null,
    h("a", { href: "/mcp_servers", onClick: (event) => { event.preventDefault(); route.navigate("/mcp_servers"); } }, "Server list"),
    h("a", { href: serverDetailPath("server:beta"), onClick: (event) => { event.preventDefault(); route.navigate(serverDetailPath("server:beta")); } }, "Open beta"),
    selected ? h(ServerDetailPage, {
      key: reuseDetailInstance ? "shared" : selected.id, app: selected,
      allServerNames: selected.connections.map((server) => server.name), callbackUrl: "/callback",
      onClose: () => route.navigate("/mcp_servers"), onNavigate: route.navigate, onRefresh: refresh,
    }) : h("h1", null, "Servers"));
}
async function flush() { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
async function mount() {
  window.history.replaceState(null, "", serverDetailPath("server:alpha"));
  await act(async () => root.render(h(Harness)));
  await flush();
}
async function popTo(id: string | null) {
  window.history.replaceState(null, "", id ? serverDetailPath(id) : "/mcp_servers");
  await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
  await flush();
}
function button(label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
  if (!found) throw new Error(`Button not found: ${label}`);
  return found;
}
async function click(element: HTMLElement) { await act(async () => { element.click(); }); await flush(); }
async function confirmRemove() { await click(button("Remove connection")); await click(button("Confirm")); }
function expectBeta() {
  expect(window.location.pathname).toBe(serverDetailPath("server:beta"));
  expect(host.querySelector("h1")?.textContent).toBe("beta");
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(apiRequest).mockReset().mockResolvedValue({});
  refresh.mockReset().mockResolvedValue();
  alpha = app("alpha");
  reuseDetailInstance = false;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("server detail action lifetimes", () => {
  it("refreshes a delayed removal without navigating away from a newer detail", async () => {
    const removal = deferred<unknown>(); vi.mocked(apiRequest).mockReturnValue(removal.promise);
    await mount(); await confirmRemove();
    await popTo(null); await popTo("server:beta");
    await act(async () => removal.resolve({})); await flush();
    expectBeta(); expect(refresh).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("never postpones removal navigation until a refresh from an abandoned detail finishes", async () => {
    const reload = deferred<void>(); refresh.mockReturnValue(reload.promise);
    await mount(); await confirmRemove();
    await popTo("server:beta");
    await act(async () => reload.resolve()); await flush();
    expectBeta(); expect(refresh).toHaveBeenCalledExactlyOnceWith("Removed alpha");
  });

  it("returns to the list on a normal last-connection removal and refreshes the account", async () => {
    await mount(); await confirmRemove();
    expect(window.location.pathname).toBe("/mcp_servers");
    expect(refresh).toHaveBeenCalledExactlyOnceWith("Removed alpha");
    expect(apiRequest).toHaveBeenCalledExactlyOnceWith("DELETE", "/api/servers/alpha");
  });

  it.each(["sign-in", "connect", "client"])("cancels a delayed %s OAuth handoff after leaving the detail", async (operation) => {
    const pending = deferred<unknown>(); vi.mocked(apiRequest).mockReturnValue(pending.promise);
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    if (operation === "connect") alpha = app("alpha", []);
    if (operation === "client") alpha = app("alpha", [{ ...connection("alpha"), status: "needs_client" }]);
    await mount();
    if (operation === "client") {
      const input = host.querySelector<HTMLInputElement>('input[placeholder="OAuth Client ID"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "public-fixture-client");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    } else await click(button(operation === "connect" ? "Connect alpha" : "Reconnect"));
    expect(apiRequest).toHaveBeenCalledTimes(1);
    await popTo(null); await popTo("server:beta");
    await act(async () => pending.resolve({ status: "pending_auth", signInUrl: "https://fixture.invalid/old-flow" }));
    await flush();
    expectBeta(); expect(assign).not.toHaveBeenCalled(); expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does not revive an old handoff after leaving and reopening the same server", async () => {
    const pending = deferred<unknown>(); vi.mocked(apiRequest).mockReturnValue(pending.promise);
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    await mount(); await click(button("Reconnect"));
    await popTo("server:beta"); await popTo("server:alpha");
    await act(async () => pending.resolve({ signInUrl: "https://fixture.invalid/old-flow" })); await flush();
    expect(assign).not.toHaveBeenCalled(); expect(button("Reconnect").disabled).toBe(false);
  });

  it("keeps normal OAuth redirects and exact detail return paths", async () => {
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    vi.mocked(apiRequest).mockResolvedValue({ signInUrl: "https://fixture.invalid/current-flow" });
    await mount(); await click(button("Reconnect"));
    expect(assign).toHaveBeenCalledExactlyOnceWith("https://fixture.invalid/current-flow");
    expect(apiRequest).toHaveBeenCalledExactlyOnceWith("POST", "/api/servers/alpha/sign-in", {
      returnTo: serverDetailPath("server:alpha"),
    });
  });

  it("preserves successful connection refresh feedback", async () => {
    alpha = app("alpha", []); await mount(); await click(button("Connect alpha"));
    expect(refresh).toHaveBeenCalledExactlyOnceWith("Connected alpha");
  });

  it("ignores stale errors and finally handlers when an instance is reused for another server", async () => {
    reuseDetailInstance = true;
    const old = deferred<unknown>(), current = deferred<unknown>();
    vi.mocked(apiRequest).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    await mount(); await click(button("Reconnect"));
    await popTo("server:beta"); await click(button("Reconnect"));
    await act(async () => old.reject(new Error("Abandoned alpha failure"))); await flush();
    expectBeta(); expect(host.textContent).not.toContain("Abandoned alpha failure");
    expect(button("Reconnect").disabled).toBe(true);
    await act(async () => current.resolve({ status: "ready" })); await flush();
    expect(button("Reconnect").disabled).toBe(false);
  });

  it("still refreshes completed sync operations after the detail is abandoned", async () => {
    const sync = deferred<unknown>(); vi.mocked(apiRequest).mockReturnValue(sync.promise);
    await mount(); await click(button("Sync all tools")); await popTo("server:beta");
    await act(async () => sync.resolve({})); await flush();
    expectBeta(); expect(refresh).toHaveBeenCalledExactlyOnceWith();
  });
});
