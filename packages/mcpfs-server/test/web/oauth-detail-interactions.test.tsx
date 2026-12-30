// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OAuthAppConnectionTarget, OAuthAppView } from "../../web/oauth-apps-types";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../web/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../web/api")>(), apiRequest: request,
}));
vi.mock("../../web/use-oauth-apps-sync", () => ({
  useOAuthAppsPageSync: () => ({ apps: [pageApp], setApps: vi.fn(), providersResponse: null,
    loading: false, error: null, setError: vi.fn(), connectSummary: null, loadData: vi.fn() }),
}));
vi.mock("../../web/components/ServerEventsSection", () => ({ ServerEventsDialog: () => null }));
import { OAuthAppsPage } from "../../web/pages/OAuthAppsPage";

const connection = (id: string, patch: Partial<OAuthAppConnectionTarget> = {}): OAuthAppConnectionTarget => ({
  id, serverName: id, label: id, kind: "connector", templateId: id, access: "read", status: "not_connected",
  connected: false, pending: false, connectable: true, matchSource: "provider", ...patch,
});
const app: OAuthAppView = {
  id: "google-work", provider: "google", name: "Work Google", clientId: "public-fixture-client",
  hasClientSecret: true, authorizationEndpoint: "https://fixture.invalid/authorize", tokenEndpoint: "https://fixture.invalid/token",
  createdAt: "2026-12-30T00:00:00Z", updatedAt: "2026-12-30T00:00:00Z",
  connections: [connection("mail"), connection("calendar", { status: "needs_sign_in" }),
    connection("drive", { status: "pending", pending: true }), connection("send-mail", { access: "write" })],
};

let pageApp: OAuthAppView = app;
let root: Root;
let container: HTMLDivElement;
const navigate = vi.fn();
function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
  if (!found) throw new Error(`Button not found: ${label}`);
  return found;
}
async function click(node: HTMLElement) { await act(async () => node.click()); }

beforeEach(async () => {
  pageApp = app;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  request.mockReset().mockResolvedValue({ status: "already_connected", appName: app.name });
  navigate.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(OAuthAppsPage, {
    pathname: "/oauth_apps/google-work", onNavigate: navigate, onSignedOut: vi.fn(), onNotify: vi.fn(),
  })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("OAuth detail actions", () => {
  it("connects only read targets in the batch and returns to the current detail URL", async () => {
    await click(button("Connect all read services"));
    expect(request).toHaveBeenCalledExactlyOnceWith("POST", "/api/oauth-apps/google-work/connect", {
      targets: ["mail", "calendar", "drive"], returnTo: "/oauth_apps/google-work",
    });
  });

  it("does not classify remote MCP/custom services with undefined access as read-only, while preserving batch targets", async () => {
    pageApp = {
      ...app,
      connections: [...app.connections!,
        connection("unclassified-remote", { kind: "mcp", templateId: null, access: undefined }),
        connection("unclassified-custom", { templateId: null, access: undefined }),
      ],
    };
    await act(async () => root.render(createElement(OAuthAppsPage, {
      pathname: "/oauth_apps/google-work", onNavigate: navigate, onSignedOut: vi.fn(), onNotify: vi.fn(),
    })));
    const read = container.querySelector('section[aria-label="Read services"]')!;
    const other = container.querySelector('section[aria-label="Other services"]')!;
    expect(read.querySelectorAll(".oauth-connection-row")).toHaveLength(3);
    expect(read.textContent).not.toContain("unclassified-remote");
    expect(read.textContent).not.toContain("unclassified-custom");
    expect(other.querySelectorAll(".oauth-connection-row")).toHaveLength(2);
    expect(other.textContent).toContain("unclassified-remote");
    expect(other.textContent).toContain("unclassified-custom");
    expect(container.textContent).not.toContain("Connect all read services");
    await click(button("Connect available services"));
    expect(request).toHaveBeenCalledExactlyOnceWith("POST", "/api/oauth-apps/google-work/connect", {
      targets: ["mail", "calendar", "drive", "unclassified-remote", "unclassified-custom"],
      returnTo: "/oauth_apps/google-work",
    });
  });

  it("uses only a neutral heading and action when every service lacks an access classification", async () => {
    pageApp = { ...app, connections: [connection("remote-tools", { kind: "mcp", templateId: null, access: undefined })] };
    await act(async () => root.render(createElement(OAuthAppsPage, {
      pathname: "/oauth_apps/google-work", onNavigate: navigate, onSignedOut: vi.fn(), onNotify: vi.fn(),
    })));
    expect(container.querySelector('section[aria-label="Read services"]')).toBeNull();
    expect(container.querySelector('section[aria-label="Write services · opt-in"]')).toBeNull();
    expect(container.querySelector('section[aria-label="Other services"]')?.textContent).toContain("remote-tools");
    await click(button("Connect available services"));
    expect(request).toHaveBeenCalledExactlyOnceWith("POST", "/api/oauth-apps/google-work/connect", {
      targets: ["remote-tools"], returnTo: "/oauth_apps/google-work",
    });
  });

  it("keeps write access an explicit per-service opt-in, with reconnect and continue still available", async () => {
    const writeSection = document.querySelector('section[aria-label="Write services · opt-in"]');
    const writeButton = writeSection?.querySelector<HTMLButtonElement>("button");
    expect(writeButton?.textContent?.trim()).toBe("Connect");
    await click(writeButton!);
    expect(request).toHaveBeenLastCalledWith("POST", "/api/oauth-apps/google-work/connect", {
      targets: ["send-mail"], returnTo: "/oauth_apps/google-work",
    });
    await click(button("Reconnect"));
    expect(request).toHaveBeenLastCalledWith("POST", "/api/oauth-apps/google-work/connect", {
      targets: ["calendar"], returnTo: "/oauth_apps/google-work",
    });
    await click(button("Continue"));
    expect(request).toHaveBeenLastCalledWith("POST", "/api/oauth-apps/google-work/connect", {
      targets: ["drive"], returnTo: "/oauth_apps/google-work",
    });
  });

  it("requires confirmation before deleting credentials, permits cancellation, then returns to the list", async () => {
    await click(button("Delete"));
    expect(document.body.textContent).toContain("Delete Work Google and its stored OAuth credentials?");
    expect(request).not.toHaveBeenCalled();
    await click(button("Cancel"));
    expect(request).not.toHaveBeenCalled();
    await click(button("Delete"));
    await click(button("Confirm delete"));
    expect(request).toHaveBeenCalledExactlyOnceWith("DELETE", "/api/oauth-apps/google-work");
    expect(navigate).toHaveBeenCalledWith("/oauth_apps", { replace: true });
  });

  it("opens editing without ever hydrating the stored client secret into the form", async () => {
    await click(button("Edit"));
    const input = document.querySelector<HTMLInputElement>('input[type="password"]');
    expect(input).not.toBeNull();
    expect(input?.value).toBe("");
    expect(document.body.textContent).toContain("Leave blank to keep it unchanged.");
    expect(request).not.toHaveBeenCalled();
  });
});
