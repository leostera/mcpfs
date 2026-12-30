import * as React from "react";
import { createElement, type MouseEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CatalogPageResponse, SerializedCatalogEntry } from "../../src/account/catalog/types";
import { CURATED_MCP_APPS, queryCatalogPage } from "../../src/account/catalog/apps-catalog";
import type { ServerInfo } from "../../web/api";
import { ServerDetailPage, type AppCardModel } from "../../web/components/ServerDetailDrawer";
import { McpServersPage } from "../../web/pages/McpServersPage";
import { displayServerEndpoint, findCatalogDetail, navigateServerLink, serverDetailId, serverDetailPath } from "../../web/server-navigation";

// The backend Vitest config uses classic JSX; production Vite uses automatic JSX.
vi.stubGlobal("React", React);

const connection: ServerInfo = {
  name: "example-work", url: "https://example.com/mcp", status: "ready", hasOAuth: true,
  hasHeaders: false, toolsCount: 3, updatedAt: "2026-12-30T20:00:00Z",
};
const app: AppCardModel = {
  id: "server:example-work", baseName: "example", title: "Example", description: "Example tools",
  url: connection.url, normalizedUrl: connection.url, host: "example.com", category: "custom",
  connections: [connection],
};
function renderDetail(server: ServerInfo = connection) {
  return renderToStaticMarkup(createElement(ServerDetailPage, {
    app: { ...app, connections: [server] }, allServerNames: [server.name],
    callbackUrl: "/callback", onClose: vi.fn(), onRefresh: vi.fn(async () => {}),
  }));
}

describe("server detail navigation", () => {
  it("round-trips opaque IDs in one real path segment without leaking endpoint URLs", () => {
    for (const id of ["github", "connector:google-maps-read", "server:work name", "server:a/b?c#d%"])
      expect(serverDetailId(serverDetailPath(id))).toBe(id);
    expect(serverDetailId("/mcp_servers")).toBeNull();
    expect(serverDetailId("/mcp_servers/")).toBe("");
    expect(serverDetailId("/mcp_servers/%E0%A4%A")).toBe("");
    expect(serverDetailId("/mcp_servers/foo/bar")).toBe("");
  });

  it("uses SPA navigation only for unmodified primary clicks", () => {
    const navigate = vi.fn();
    const preventDefault = vi.fn();
    const event = { button: 0, defaultPrevented: false, preventDefault } as unknown as MouseEvent<HTMLAnchorElement>;
    navigateServerLink(event, "/mcp_servers/github", navigate);
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/mcp_servers/github");
    expect(preventDefault).toHaveBeenCalledTimes(1);
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { defaultPrevented: true }])
      navigateServerLink({ ...event, ...modifier }, "/mcp_servers/github", navigate);
    navigateServerLink(event, "/mcp_servers/github");
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it("finds a cold deep link beyond the first matching catalog page, not the first partial match", async () => {
    const entry = { id: "target" } as SerializedCatalogEntry;
    const fetchPage = vi.fn(async (_q: string, offset: number) => ({
      items: offset === 0 ? [{ id: "target-other" }] : [entry], hasMore: offset === 0,
    } as CatalogPageResponse));
    expect(await findCatalogDetail("target", fetchPage)).toBe(entry);
    expect(fetchPage.mock.calls).toEqual([["target", 0], ["target", 1]]);
    expect(await findCatalogDetail("missing", async () => ({ items: [], hasMore: true } as unknown as CatalogPageResponse))).toBeNull();
    await expect(findCatalogDetail("target", async () => { throw new Error("offline"); })).rejects.toThrow("offline");
  });

  it("can cold-resolve every real catalog ID through the existing catalog API search", async () => {
    for (const entry of CURATED_MCP_APPS) {
      const found = await findCatalogDetail(entry.id, async (q, offset) =>
        queryCatalogPage({ category: "all", q, offset, limit: 24 }));
      expect(found?.id, entry.id).toBe(entry.id);
    }
  });

  it("redacts URL credentials, query values, and fragments in endpoint display", () => {
    expect(displayServerEndpoint("https://user:private@example.com/mcp?token=private#private"))
      .toBe("https://example.com/mcp?…");
    expect(displayServerEndpoint("stdio example")).toBe("Local endpoint");
  });
});

describe("full-page server UI", () => {
  it("renders a normal page with status, authentication, endpoint and useful actions, not a modal", () => {
    const html = renderDetail();
    for (const text of ["<article", "<h1", "Example", "Connected", "Authentication", "OAuth connected", "https://example.com/mcp", "Reconnect", "Sync all tools", "Remove connection", "Tools", "3"])
      expect(html).toContain(text);
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain("drawer-backdrop");
  });

  it("offers API-key repair instead of OAuth and never renders credential values", () => {
    const html = renderDetail({ ...connection, hasOAuth: false, status: "needs_sign_in",
      curated: { id: "kagi", auth: "bearer" } as SerializedCatalogEntry });
    expect(html).toContain("API key needed");
    expect(html).toContain("Save API key");
    expect(html).toContain('type="password"');
    expect(html).not.toContain(">Reconnect<");
  });

  it("renders actual link rows with stable alias paths, not endpoint-bearing IDs", () => {
    const html = renderToStaticMarkup(createElement(McpServersPage, {
      servers: [{ ...connection, hasOAuth: false }, { ...connection, name: "example-home" }], loading: false, search: "",
      onRefresh: vi.fn(async () => {}), onOpenAddCustom: vi.fn(), onClearQueryBanner: vi.fn(),
    }));
    expect(html).toContain('href="/mcp_servers/server%3Aexample-work"');
    expect(html).toContain('href="/mcp_servers/server%3Aexample-home"');
    expect(html).toContain('class="server-list-row"');
    expect(html).not.toContain("https%3A");
  });

  it("resolves a direct connected-server link without requiring a list click", () => {
    const html = renderToStaticMarkup(createElement(McpServersPage, {
      pathname: "/mcp_servers/server%3Aexample-work", servers: [connection], loading: false, search: "",
      onRefresh: vi.fn(async () => {}), onOpenAddCustom: vi.fn(), onClearQueryBanner: vi.fn(),
    }));
    expect(html).toContain('class="server-detail-page"');
    expect(html).toContain('href="/mcp_servers"');
    expect(html).not.toContain("Server not found");
    expect(html).not.toContain('class="server-list"');
  });
});
