import type { MouseEvent } from "react";
import type { CatalogPageResponse, SerializedCatalogEntry } from "../src/account/catalog/types";

export const SERVER_LIST_PATH = "/mcp_servers";

export function serverDetailPath(id: string): string {
  return `${SERVER_LIST_PATH}/${encodeURIComponent(id)}`;
}

/** Decode exactly one path segment; malformed links must not silently open the list. */
export function serverDetailId(pathname: string): string | null {
  if (pathname === SERVER_LIST_PATH || pathname === "/") return null;
  if (!pathname.startsWith(`${SERVER_LIST_PATH}/`)) return null;
  const segment = pathname.slice(SERVER_LIST_PATH.length + 1).replace(/\/+$/, "");
  if (!segment || segment.includes("/")) return "";
  try {
    return decodeURIComponent(segment);
  } catch {
    return "";
  }
}

/** Preserve native new-tab, copy-link, and modified-click behavior. */
export function navigateServerLink(
  event: MouseEvent<HTMLAnchorElement>,
  path: string,
  onNavigate?: (path: string) => void,
): void {
  if (!onNavigate || event.defaultPrevented || event.button !== 0 ||
      event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  onNavigate(path);
}

/** Endpoints are useful context, but credentials and query values are not display data. */
export function displayServerEndpoint(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname}${url.search ? "?…" : ""}`;
  } catch {
    return "Local endpoint";
  }
}

export async function findCatalogDetail(
  id: string,
  fetchPage: (query: string, offset: number) => Promise<CatalogPageResponse>,
): Promise<SerializedCatalogEntry | null> {
  let offset = 0;
  // A shared link can target an entry outside the list's currently loaded page.
  for (;;) {
    const page = await fetchPage(id, offset);
    const entry = page.items.find((item) => item.id === id);
    if (entry) return entry;
    if (!page.hasMore || page.items.length === 0) return null;
    offset += page.items.length;
  }
}
