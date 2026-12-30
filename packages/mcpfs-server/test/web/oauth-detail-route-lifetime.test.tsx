// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OAuthAppView } from "../../web/oauth-apps-types";
const request = vi.hoisted(() => vi.fn());
vi.mock("../../web/api", async (original) => ({ ...await original<typeof import("../../web/api")>(), apiRequest: request }));
vi.mock("../../web/use-oauth-apps-sync", async () => {
  const React = await import("react");
  return { useOAuthAppsPageSync: () => {
    const [apps, setApps] = React.useState([appA, appB]);
    return { apps, setApps, providersResponse: null, loading: false, error: null,
      setError: vi.fn(), connectSummary: null, loadData: vi.fn() };
  } };
});
vi.mock("../../web/components/ServerEventsSection", () => ({ ServerEventsDialog: () => null }));
import { OAuthAppsPage } from "../../web/pages/OAuthAppsPage";
import { useRoute } from "../../web/router";

const fixture = (id: string): OAuthAppView => ({
  id, provider: "google", name: `App ${id}`, clientId: "public-fixture", hasClientSecret: false,
  authorizationEndpoint: "https://fixture.invalid/auth", tokenEndpoint: "https://fixture.invalid/token",
  createdAt: "2026-12-30", updatedAt: "2026-12-30", connections: [{ id: `${id}-mail`, serverName: `${id}-mail`, label: "Mail",
    kind: "connector", templateId: null, access: "read", status: "not_connected", connected: false, pending: false,
    connectable: true, matchSource: "provider" }],
});
const appA = fixture("a"), appB = fixture("b"), newApp = fixture("new");
let root: Root, host: HTMLDivElement;
function Harness() {
  const route = useRoute();
  return createElement("div", null,
    createElement("a", { href: "/skills", onClick: (event) => { event.preventDefault(); route.navigate("/skills"); } }, "Skills"),
    route.pathname === "/skills" ? createElement("h1", null, "Skills") : createElement(OAuthAppsPage, {
      pathname: route.pathname, search: route.search, onNavigate: route.navigate, onSignedOut: vi.fn(), onNotify: vi.fn(),
    }));
}
function button(label: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
  if (!found) throw new Error(`Missing ${label}`);
  return found;
}
async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
}
async function mount(path: string) {
  window.history.replaceState(null, "", path);
  await act(async () => root.render(createElement(Harness)));
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); request.mockReset();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each(["/oauth_apps/b", "/skills"])("does not redirect away from %s when an older deletion completes", async (destination) => {
  let finish!: (value: unknown) => void;
  request.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  await mount("/oauth_apps/a"); await click(button("Delete")); await click(button("Confirm delete"));
  if (destination === "/skills") await click(document.querySelector('a[href="/skills"]')!);
  else {
    await click(document.querySelector("a.detail-back")!);
    await click(document.querySelector('a[href="/oauth_apps/b"]')!);
  }
  await act(async () => finish({ ok: true }));
  expect(window.location.pathname).toBe(destination);
});

it("shows the saved-app connect banner only on the list or that same app detail", async () => {
  request.mockImplementation(async (_method, path) => path === "/api/oauth-apps" ? { app: newApp }
    : { status: "already_connected", appName: newApp.name });
  await mount("/oauth_apps"); await click(button("Add OAuth app"));
  const input = document.querySelector<HTMLInputElement>('input[placeholder="oauth-client-id"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "public-fixture-new");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(document.querySelector(".oauth-just-added-banner")).not.toBeNull();
  await click(document.querySelector('a[href="/oauth_apps/b"]')!);
  expect(document.querySelector(".oauth-just-added-banner")).toBeNull();
  await click(document.querySelector("a.detail-back")!);
  await click(document.querySelector('a[href="/oauth_apps/new"]')!);
  await click(document.querySelector(".oauth-just-added-banner button.btn-primary-sm")!);
  expect(request).toHaveBeenLastCalledWith("POST", "/api/oauth-apps/new/connect", expect.objectContaining({ returnTo: "/oauth_apps/new" }));
});

it.each([false, true])("does not revive an old OAuth handoff after leaving (revisit=%s)", async (revisit) => {
  let finish!: (value: unknown) => void;
  request.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  await mount("/oauth_apps/a"); await click(button("Connect all read services"));
  await click(document.querySelector("a.detail-back")!);
  await click(document.querySelector('a[href="/oauth_apps/b"]')!);
  if (revisit) {
    await click(document.querySelector("a.detail-back")!);
    await click(document.querySelector('a[href="/oauth_apps/a"]')!);
  }
  await act(async () => finish({ status: "pending_auth", signInUrl: "https://fixture.invalid/sign-in" }));
  expect(assign).not.toHaveBeenCalled();
  expect(window.location.pathname).toBe(revisit ? "/oauth_apps/a" : "/oauth_apps/b");
});

it.each(["connect", "delete"])("does not show a stale %s error on another app", async (operation) => {
  let fail!: (reason: unknown) => void;
  request.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
  await mount("/oauth_apps/a");
  if (operation === "connect") await click(button("Connect all read services"));
  else { await click(button("Delete")); await click(button("Confirm delete")); }
  await click(document.querySelector("a.detail-back")!);
  await click(document.querySelector('a[href="/oauth_apps/b"]')!);
  await act(async () => fail(new Error("Old app A operation failed")));
  expect(document.body.textContent).not.toContain("Old app A operation failed");
  expect(window.location.pathname).toBe("/oauth_apps/b");
});
