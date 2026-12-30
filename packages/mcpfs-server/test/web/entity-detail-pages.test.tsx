import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { sanitizeNextPath } from "../../web/api";
import { entityDetailPath, readEntityDetailId } from "../../web/entity-routes";
import { countOAuthAppConnections } from "../../web/oauth-apps-model";
import type { OAuthAppConnectionTarget, OAuthAppView } from "../../web/oauth-apps-types";

const target = (id: string, patch: Partial<OAuthAppConnectionTarget> = {}): OAuthAppConnectionTarget => ({
  id, serverName: id, label: `Service ${id}`, kind: "connector", templateId: id,
  access: "read", status: "not_connected", connected: false, pending: false,
  connectable: true, matchSource: "provider", ...patch,
});
const app: OAuthAppView = {
  id: "app google+one", provider: "google", name: "Google Workspace", clientId: "public-client-id.apps.example.test",
  hasClientSecret: true, authorizationEndpoint: "https://accounts.example.test/authorize",
  tokenEndpoint: "https://accounts.example.test/token", createdAt: "2026-12-30T00:00:00Z", updatedAt: "2026-12-30T00:00:00Z",
  connections: [
    target("mail", { connected: true, status: "connected", connectable: false }),
    target("calendar", { status: "needs_sign_in" }),
    target("drive", { pending: true, status: "pending" }),
    ...Array.from({ length: 10 }, (_, index) => target(`read-${index}`)),
    target("send", { access: "write" }),
    target("edit", { access: "write" }),
  ],
};
vi.mock("../../web/use-oauth-apps-sync", () => ({
  useOAuthAppsPageSync: () => ({
    apps: [app, { ...app, id: "second", name: "Another app" }], setApps: vi.fn(), providersResponse: null,
    loading: false, error: null, setError: vi.fn(), connectSummary: null, loadData: vi.fn(),
  }),
}));
// Dialogs are not opened in these SSR page tests; browser acceptance covers their interaction.
vi.mock("../../web/components/ServerEventsSection", () => ({ ServerEventsDialog: () => null }));
import { OAuthAppListSummary, OAuthAppsPage } from "../../web/pages/OAuthAppsPage";

function renderPage(pathname: string) {
  return renderToStaticMarkup(createElement(OAuthAppsPage, { pathname, onSignedOut: vi.fn(), onNotify: vi.fn() }));
}

describe("entity detail routing", () => {
  it("round-trips encoded identities, rejects malformed and multi-segment paths", () => {
    for (const id of ["server name", "google+work", "app/encoded", "日本語", "a?b#c"]) {
      expect(readEntityDetailId(entityDetailPath("/oauth_apps", id), "/oauth_apps")).toBe(id);
    }
    for (const path of ["/oauth_apps", "/oauth_apps/", "/oauth_apps/a/b", "/oauth_apps/%zz", "/oauth_apps/%00", "/other/a"]) {
      expect(readEntityDetailId(path, "/oauth_apps")).toBeNull();
    }
  });

  it("preserves deep links through login and OAuth return paths without admitting external URLs", () => {
    for (const path of ["/mcp_servers/my%20server", "/oauth_apps/app%2Bid", "/skills/my-skill", "/workspaces/my-workspace", "/w/my-workspace"]) {
      expect(sanitizeNextPath(path)).toBe(path);
    }
    for (const path of ["//evil.test/mcp_servers", "https://evil.test/oauth_apps/x", "/mcp_servers\\evil", "/oauth_apps\nlocation:evil"]) {
      expect(sanitizeNextPath(path)).toBe("/mcp_servers");
    }
  });
});

describe("bounded OAuth app lists and full details", () => {
  it("counts all statuses in disjoint buckets, including pending and opt-in write services", () => {
    expect(countOAuthAppConnections(app)).toEqual({ connected: 1, needsAttention: 2, notConnected: 12 });
    expect(countOAuthAppConnections({})).toEqual({ connected: 0, needsAttention: 0, notConnected: 0 });
    expect(countOAuthAppConnections({ connections: [target("inconsistent", { connected: true, pending: true })] }))
      .toEqual({ connected: 1, needsAttention: 0, notConnected: 0 });
  });

  it("renders one native link and bounded aggregate counts, never the 15 service chips or actions", () => {
    const html = renderToStaticMarkup(createElement(OAuthAppListSummary, { app }));
    expect(html).toContain('href="/oauth_apps/app%20google%2Bone"');
    expect(html).toContain("1 connected");
    expect(html).toContain("2 need attention");
    expect(html).toContain("12 not connected");
    expect(html).toContain(app.clientId);
    expect(html).not.toContain("Service mail");
    expect(html).not.toContain("oauth-target-chip");
    expect(html).not.toContain("<button");
  });

  it("renders compact list summaries and only the selected app in detail with grouped services and all actions", () => {
    const list = renderPage("/oauth_apps");
    expect(list).toContain("Google Workspace");
    expect(list).toContain("Another app");
    expect(list).not.toContain("Service calendar");
    const detail = renderPage(entityDetailPath("/oauth_apps", app.id));
    expect(detail).toContain('href="/oauth_apps"');
    expect(detail).not.toContain("Another app");
    expect(detail).toContain('aria-label="Read services"');
    expect(detail).toContain('aria-label="Write services · opt-in"');
    for (const connection of app.connections ?? []) expect(detail).toContain(connection.label);
    for (const action of ["Reconnect", "Continue", "Connect all read services", "Events", "Endpoints", "Edit", "Delete"]) expect(detail).toContain(action);
    expect(detail).toContain("Needs sign-in");
    expect(detail).toContain("Connected");
  });

  it("shows a recoverable not-found state rather than silently falling back to the list", () => {
    const html = renderPage("/oauth_apps/no-such-app");
    expect(html).toContain("OAuth app not found");
    expect(html).not.toContain("Another app");
    expect(html).not.toContain("Service mail");
  });
});
