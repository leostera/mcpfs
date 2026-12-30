import { PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  APP_CATEGORIES,
  normalizeMcpUrl,
  type AppCategoryId,
  type CatalogCategoryCounts,
  type CatalogPageResponse,
  type SerializedCatalogEntry,
} from "../../src/account/catalog/types";
import {
  apiRequest,
  type ConnectorTemplateInfo,
  type ConnectorTemplatesResponse,
  type ServerInfo,
} from "../api";
import { catalogPagesSwrCache, connectorTemplatesSwrCache } from "../cache-slots";
import { AppLogo } from "../components/AppLogo";
import type { AppCardModel } from "../components/ServerDetailDrawer";
import { formatCardConnectionsBadge } from "../server-status";

const ServerDetailDrawer = lazy(() =>
  import("../components/ServerDetailDrawer").then((m) => ({ default: m.ServerDetailDrawer })),
);

type CategoryFilter = "all" | "connected" | "connectors" | AppCategoryId | "custom";

interface McpServersPageProps {
  readonly servers: readonly ServerInfo[];
  readonly loading: boolean;
  readonly search: string;
  readonly onRefresh: (toast?: string) => Promise<void>;
  readonly onOpenAddCustom: () => void;
  readonly onNavigate?: (path: string) => void;
  readonly onClearQueryBanner: () => void;
  readonly onSignedOut?: () => void;
  readonly onNotify?: (message: string) => void;
}

const CATALOG_PAGE_SIZE = 24;
const SEARCH_DEBOUNCE_MS = 120;

const CATEGORY_LABEL_BY_ID: Readonly<Record<string, string>> = Object.fromEntries(
  APP_CATEGORIES.map((c) => [c.id, c.label.toLowerCase()]),
);

const EMPTY_CATALOG_COUNTS: CatalogCategoryCounts = {
  all: 0,
  cloud: 0,
  observability: 0,
  developer: 0,
  "ai-data": 0,
  productivity: 0,
  design: 0,
  comms: 0,
  finance: 0,
  security: 0,
};

function authModeLabel(auth: "oauth" | "instant" | "bearer" | undefined): string {
  if (auth === "instant") return "Instant";
  if (auth === "bearer") return "API Key";
  return "OAuth";
}

function hostFromUrl(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}

function isNativeMcpServer(s: ServerInfo): boolean {
  return !s.kind || s.kind === "mcp";
}

function isApiConnectorServer(s: ServerInfo): boolean {
  return s.kind === "oauth_api" || s.kind === "apikey_api";
}

function isCatalogCategory(cat: CategoryFilter): cat is "all" | AppCategoryId {
  return cat !== "connected" && cat !== "connectors" && cat !== "custom";
}

function authBadgeLabel(model: AppCardModel): string {
  if (model.connectorTemplate) {
    return model.connectorTemplate.kind === "apikey_api" ? "API Key" : "OAuth API";
  }
  if (model.curated) {
    return authModeLabel(model.curated.auth);
  }
  const firstKind = model.connections[0]?.kind;
  if (firstKind === "local") return "Local";
  if (firstKind === "oauth_api") return "OAuth API";
  if (firstKind === "apikey_api") return "API Key";
  return "MCP";
}

function matchesLocalModelQuery(model: AppCardModel, q: string): boolean {
  const categoryLabel = CATEGORY_LABEL_BY_ID[model.category] ?? model.category;
  const authLabel = authBadgeLabel(model).toLowerCase();
  if (
    model.title.toLowerCase().includes(q) ||
    model.baseName.toLowerCase().includes(q) ||
    model.description.toLowerCase().includes(q) ||
    model.host.toLowerCase().includes(q) ||
    model.connectorTemplate?.tags?.some(tag => tag.includes(q)) ||
    model.connectorTemplate?.toolNames.some(name => name.includes(q)) ||
    categoryLabel.includes(q) ||
    authLabel.includes(q)
  ) {
    return true;
  }
  return model.connections.some((c) => c.name.toLowerCase().includes(q));
}

function toCatalogModel(
  entry: SerializedCatalogEntry,
  connections: readonly ServerInfo[],
): AppCardModel {
  return {
    id: entry.id,
    baseName: entry.name,
    title: entry.title,
    description: entry.description,
    url: entry.url,
    normalizedUrl: entry.normalizedUrl,
    host: entry.host,
    category: entry.category,
    curated: entry,
    connections,
  };
}

function buildCatalogCacheKey(category: "all" | AppCategoryId, q: string, offset: number): string {
  return `${category}|${q}|${offset}|${CATALOG_PAGE_SIZE}`;
}

function appendUniqueCatalogItems(
  prev: readonly SerializedCatalogEntry[],
  incoming: readonly SerializedCatalogEntry[],
): readonly SerializedCatalogEntry[] {
  const seen = new Set(prev.map((item) => item.id));
  const next = incoming.filter((item) => !seen.has(item.id));
  return [...prev, ...next];
}

function hasIntersectingEntry(entries: readonly IntersectionObserverEntry[]): boolean {
  return entries.some((entry) => entry.isIntersecting);
}

function isCatalogPageResponse(value: unknown): value is CatalogPageResponse {
  if (typeof value !== "object" || value === null) return false;
  return (
    "items" in value &&
    Array.isArray(value.items) &&
    "total" in value &&
    typeof value.total === "number" &&
    "hasMore" in value &&
    typeof value.hasMore === "boolean" &&
    "counts" in value &&
    typeof value.counts === "object" &&
    value.counts !== null
  );
}

async function fetchCatalogPage(
  category: "all" | AppCategoryId,
  q: string,
  offset: number,
  signal?: AbortSignal,
): Promise<CatalogPageResponse> {
  const cacheKey = buildCatalogCacheKey(category, q, offset);
  const hit = catalogPagesSwrCache.get(cacheKey);
  if (hit) return hit;

  const params = new URLSearchParams({
    category,
    offset: String(offset),
    limit: String(CATALOG_PAGE_SIZE),
  });
  if (q) params.set("q", q);

  const res = await fetch(`/api/catalog?${params.toString()}`, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!res.ok) {
    throw new Error(`Failed to load catalog (${res.status})`);
  }
  const parsed: unknown = await res.json();
  if (!isCatalogPageResponse(parsed)) {
    throw new Error("Invalid catalog response");
  }
  catalogPagesSwrCache.set(cacheKey, parsed);
  return parsed;
}

async function fetchConnectorTemplates(): Promise<ConnectorTemplatesResponse | null> {
  const cached = connectorTemplatesSwrCache.get();
  if (cached) return cached;
  try {
    const res = await apiRequest<ConnectorTemplatesResponse>("GET", "/api/connectors/templates");
    connectorTemplatesSwrCache.set(res);
    return res;
  } catch {
    return null;
  }
}

export function McpServersPage({
  servers,
  loading,
  search,
  onRefresh,
  onOpenAddCustom,
  onNavigate,
  onClearQueryBanner,
  onSignedOut,
  onNotify,
}: McpServersPageProps) {
  const initialCatalog = catalogPagesSwrCache.get(buildCatalogCacheKey("all", "", 0));
  const initialTemplates = connectorTemplatesSwrCache.get();
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [templates, setTemplates] = useState<readonly ConnectorTemplateInfo[]>(
    () => initialTemplates?.templates ?? [],
  );
  const [callbackUrl, setCallbackUrl] = useState<string>(
    () =>
      initialTemplates?.callbackUrl ??
      (typeof window !== "undefined"
        ? `${window.location.origin}/api/auth/connector/callback`
        : "/api/auth/connector/callback"),
  );

  const [catalogItems, setCatalogItems] = useState<readonly SerializedCatalogEntry[]>(
    () => initialCatalog?.items ?? [],
  );
  const [catalogTotal, setCatalogTotal] = useState<number>(() => initialCatalog?.total ?? 0);
  const [catalogHasMore, setCatalogHasMore] = useState<boolean>(
    () => initialCatalog?.hasMore ?? false,
  );
  const [catalogCounts, setCatalogCounts] = useState<CatalogCategoryCounts>(
    () => initialCatalog?.counts ?? EMPTY_CATALOG_COUNTS,
  );
  const [catalogLoading, setCatalogLoading] = useState<boolean>(() => !initialCatalog);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);

  const queryParams = useMemo(() => new URLSearchParams(search), [search]);
  const connectedBanner = queryParams.get("connected");
  const errorBanner = queryParams.get("error");

  useEffect(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let active = true;
    void fetchConnectorTemplates().then((res) => {
      if (!active || !res) return;
      setTemplates(res.templates);
      if (res.callbackUrl) setCallbackUrl(res.callbackUrl);
    });
    return () => {
      active = false;
    };
  }, []);

  const activeCatalogCategory: "all" | AppCategoryId = isCatalogCategory(category)
    ? category
    : "all";

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const isCached =
      catalogPagesSwrCache.get(
        buildCatalogCacheKey(activeCatalogCategory, debouncedQuery, 0),
      ) !== undefined;
    if (!isCached && catalogItems.length === 0) {
      setCatalogLoading(true);
    }

    void fetchCatalogPage(activeCatalogCategory, debouncedQuery, 0, controller.signal)
      .then((page) => {
        if (!active) return;
        setCatalogItems(page.items);
        setCatalogTotal(page.total);
        setCatalogHasMore(page.hasMore);
        setCatalogCounts(page.counts);
        setCatalogLoading(false);
      })
      .catch((err) => {
        if (!active || (err instanceof Error && err.name === "AbortError")) return;
        setCatalogLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [activeCatalogCategory, debouncedQuery]);

  const handleLoadMore = useCallback(async () => {
    if (!isCatalogCategory(category) || loadingMore || !catalogHasMore) return;
    setLoadingMore(true);
    try {
      const page = await fetchCatalogPage(activeCatalogCategory, debouncedQuery, catalogItems.length);
      setCatalogItems((prev) => appendUniqueCatalogItems(prev, page.items));
      setCatalogTotal(page.total);
      setCatalogHasMore(page.hasMore);
      setCatalogCounts(page.counts);
    } catch {
      // Keep already-loaded cards visible; user can retry via the Load more button.
    } finally {
      setLoadingMore(false);
    }
  }, [activeCatalogCategory, catalogHasMore, catalogItems.length, category, debouncedQuery, loadingMore]);

  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    if (!sentinel || !isCatalogCategory(category) || !catalogHasMore || loadingMore) return;
    if (typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (hasIntersectingEntry(entries)) {
          void handleLoadMore();
        }
      },
      { rootMargin: "320px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [category, catalogHasMore, loadingMore, handleLoadMore]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (
        e.key === "/" &&
        document.activeElement?.tagName !== "INPUT" &&
        document.activeElement?.tagName !== "TEXTAREA"
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const serverIndex = useMemo(() => {
    const byTemplateId = new Map<string, ServerInfo[]>();
    const byNormalizedUrl = new Map<string, ServerInfo[]>();
    const connectedCuratedByUrl = new Map<string, SerializedCatalogEntry>();

    for (const srv of servers) {
      if (srv.templateId) {
        const bucket = byTemplateId.get(srv.templateId);
        if (bucket) bucket.push(srv);
        else byTemplateId.set(srv.templateId, [srv]);
      } else {
        const key = normalizeMcpUrl(srv.url);
        const bucket = byNormalizedUrl.get(key);
        if (bucket) bucket.push(srv);
        else byNormalizedUrl.set(key, [srv]);
        if (srv.curated && !connectedCuratedByUrl.has(key)) {
          connectedCuratedByUrl.set(key, srv.curated);
        }
      }
    }

    return { byTemplateId, byNormalizedUrl, connectedCuratedByUrl };
  }, [servers]);

  const connectorModels = useMemo<readonly AppCardModel[]>(() => {
    return templates.map((tpl) => ({
      id: `connector:${tpl.id}`,
      baseName: tpl.name,
      title: tpl.title,
      description: tpl.description,
      url: tpl.apiOrigin,
      normalizedUrl: normalizeMcpUrl(tpl.apiOrigin),
      host: hostFromUrl(tpl.apiOrigin),
      category: tpl.category,
      connectorTemplate: tpl,
      connections: serverIndex.byTemplateId.get(tpl.id) ?? [],
    }));
  }, [templates, serverIndex.byTemplateId]);

  const customModels = useMemo<readonly AppCardModel[]>(() => {
    const claimedTemplateIds = new Set(templates.map((t) => t.id));
    const customGroups = new Map<string, ServerInfo[]>();
    for (const srv of servers) {
      if (srv.templateId && claimedTemplateIds.has(srv.templateId)) continue;
      if (isNativeMcpServer(srv) && srv.curated) continue;
      const key = `${srv.kind ?? "mcp"}:${normalizeMcpUrl(srv.url)}`;
      const bucket = customGroups.get(key);
      if (bucket) bucket.push(srv);
      else customGroups.set(key, [srv]);
    }

    const out: AppCardModel[] = [];
    for (const [key, connections] of customGroups.entries()) {
      const first = connections[0];
      if (!first) continue;
      const host = hostFromUrl(first.url);
      out.push({
        id: `custom:${key}`,
        baseName: first.name,
        title: connections.length === 1 ? first.name : host,
        description: host,
        url: first.url,
        normalizedUrl: normalizeMcpUrl(first.url),
        host,
        category: "custom",
        connections,
      });
    }
    return out;
  }, [servers, templates]);

  const connectedCuratedModels = useMemo<readonly AppCardModel[]>(() => {
    const out: AppCardModel[] = [];
    for (const [normalizedUrl, entry] of serverIndex.connectedCuratedByUrl.entries()) {
      const connections = (serverIndex.byNormalizedUrl.get(normalizedUrl) ?? []).filter(
        isNativeMcpServer,
      );
      if (connections.length > 0) {
        out.push(toCatalogModel(entry, connections));
      }
    }
    return out;
  }, [serverIndex]);

  const loadedCatalogModels = useMemo<readonly AppCardModel[]>(() => {
    return catalogItems.map((entry) => {
      const connections = (serverIndex.byNormalizedUrl.get(entry.normalizedUrl) ?? []).filter(
        isNativeMcpServer,
      );
      return toCatalogModel(entry, connections);
    });
  }, [catalogItems, serverIndex.byNormalizedUrl]);

  const counts = useMemo<Record<CategoryFilter, number>>(() => {
    const connectorCount =
      connectorModels.length +
      customModels.filter((m) => m.connections.some(isApiConnectorServer)).length;
    const connectedCount =
      connectedCuratedModels.length +
      connectorModels.filter((m) => m.connections.length > 0).length +
      customModels.length;

    const categoryTotals: Record<AppCategoryId, number> = {
      cloud: catalogCounts.cloud,
      observability: catalogCounts.observability,
      developer: catalogCounts.developer,
      "ai-data": catalogCounts["ai-data"],
      productivity: catalogCounts.productivity,
      design: catalogCounts.design,
      comms: catalogCounts.comms,
      finance: catalogCounts.finance,
      security: catalogCounts.security,
    };
    for (const m of connectorModels) {
      if (m.category !== "custom") {
        categoryTotals[m.category] += 1;
      }
    }

    return {
      all: catalogCounts.all + connectorModels.length + customModels.length,
      connected: connectedCount,
      connectors: connectorCount,
      ...categoryTotals,
      custom: customModels.length,
    };
  }, [catalogCounts, connectedCuratedModels.length, connectorModels, customModels]);

  const visibleModels = useMemo<readonly AppCardModel[]>(() => {
    const q = query.trim().toLowerCase();

    if (category === "connected") {
      const allConnected = [
        ...connectedCuratedModels,
        ...connectorModels.filter((m) => m.connections.length > 0),
        ...customModels,
      ];
      return q ? allConnected.filter((m) => matchesLocalModelQuery(m, q)) : allConnected;
    }

    if (category === "connectors") {
      const allConnectors = [
        ...connectorModels,
        ...customModels.filter((m) => m.connections.some(isApiConnectorServer)),
      ];
      return q ? allConnectors.filter((m) => matchesLocalModelQuery(m, q)) : allConnectors;
    }

    if (category === "custom") {
      return q ? customModels.filter((m) => matchesLocalModelQuery(m, q)) : customModels;
    }

    const matchingConnectors = connectorModels.filter((m) => {
      if (category !== "all" && m.category !== category) return false;
      return q ? matchesLocalModelQuery(m, q) : !catalogHasMore;
    });

    const matchingCustom =
      category === "all" && (q.length > 0 || !catalogHasMore)
        ? customModels.filter((m) => (!q ? true : matchesLocalModelQuery(m, q)))
        : [];

    return [...loadedCatalogModels, ...matchingConnectors, ...matchingCustom];
  }, [
    category,
    catalogHasMore,
    connectedCuratedModels,
    connectorModels,
    customModels,
    loadedCatalogModels,
    query,
  ]);

  const knownModelsById = useMemo(() => {
    const map = new Map<string, AppCardModel>();
    for (const m of loadedCatalogModels) map.set(m.id, m);
    for (const m of connectedCuratedModels) map.set(m.id, m);
    for (const m of connectorModels) map.set(m.id, m);
    for (const m of customModels) map.set(m.id, m);
    return map;
  }, [loadedCatalogModels, connectedCuratedModels, connectorModels, customModels]);

  const selectedModel = selectedId ? (knownModelsById.get(selectedId) ?? null) : null;
  const allServerNames = useMemo(() => servers.map((s) => s.name), [servers]);

  const sidebarCategories: ReadonlyArray<{ readonly id: CategoryFilter; readonly label: string }> = [
    { id: "all", label: "All" },
    { id: "connected", label: "Connected" },
    { id: "connectors", label: "API Connectors" },
    ...APP_CATEGORIES,
    { id: "custom", label: "Custom" },
  ];

  const isInitialLoading =
    (loading && servers.length === 0 && catalogItems.length === 0) ||
    (isCatalogCategory(category) && catalogLoading && visibleModels.length === 0);

  return (
    <div className="apps-layout">
      <aside className="apps-sidebar" aria-label="Filter MCP servers">
        <div className="search-wrap">
          <SearchIcon size={14} className="search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="search"
            className="search-input"
            placeholder="Search servers…"
            aria-label="Search MCP servers"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setQuery("");
                searchInputRef.current?.blur();
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="search-clear"
              aria-label="Clear search"
              onClick={() => setQuery("")}
            >
              <XIcon size={12} aria-hidden="true" />
            </button>
          ) : (
            <kbd className="kbd-hint" aria-hidden="true">
              ⌘K
            </kbd>
          )}
        </div>

        <ul className="cat-list" role="list">
          {sidebarCategories.map((cat) => {
            const active = category === cat.id;
            return (
              <li key={cat.id}>
                <button
                  type="button"
                  className="cat-btn"
                  data-active={active ? "true" : undefined}
                  aria-pressed={active}
                  onClick={() => setCategory(cat.id)}
                >
                  <span>{cat.label}</span>
                  <span className="cat-count">{counts[cat.id]}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>

      <section className="apps-main" aria-label="MCP Servers">
        {connectedBanner ? (
          <div className="alert-banner alert-ok" role="status">
            <span>
              Connected <code className="mono">{connectedBanner}</code>.
            </span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss"
              onClick={onClearQueryBanner}
            >
              <XIcon size={14} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        {errorBanner ? (
          <div className="alert-banner alert-error" role="alert">
            <span>{errorBanner}</span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss"
              onClick={onClearQueryBanner}
            >
              <XIcon size={14} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        {isInitialLoading ? (
          <div className="apps-grid" aria-busy="true">
            {Array.from({ length: 12 }, (_, i) => (
              <div key={i} className="app-card skeleton-card" />
            ))}
          </div>
        ) : visibleModels.length === 0 ? (
          <div className="empty-state">
            <h2 className="empty-title">No matching servers</h2>
            <div className="empty-actions">
              {query || category !== "all" ? (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    setQuery("");
                    setCategory("all");
                  }}
                >
                  Show all
                </button>
              ) : null}
              <button type="button" className="btn-primary" onClick={onOpenAddCustom}>
                <PlusIcon size={14} aria-hidden="true" />
                <span>Add connection</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="apps-grid">
              {visibleModels.map((model) => {
                const totalTools = model.connections.reduce(
                  (sum, c) => sum + (typeof c.toolsCount === "number" ? c.toolsCount : 0),
                  0,
                );
                const connCount = model.connections.length;
                const cardStatus =
                  connCount > 0 ? formatCardConnectionsBadge(model.connections, model.curated) : null;
                const iconColor = model.curated?.color ?? model.connectorTemplate?.color;
                const logoUrl = model.curated?.logoUrl ?? model.connectorTemplate?.logoUrl;

                return (
                  <button
                    key={model.id}
                    type="button"
                    className="app-card"
                    data-connected={cardStatus?.allReady ? "true" : undefined}
                    onClick={() => setSelectedId(model.id)}
                  >
                    <div className="app-card-head">
                      <AppLogo
                        curated={model.curated}
                        logoUrl={logoUrl}
                        fallbackColor={iconColor}
                        title={model.title}
                      />

                      {cardStatus ? (
                        <span className={`status-pill status-${cardStatus.badge.tone}`}>
                          {cardStatus.badge.text}
                        </span>
                      ) : null}
                    </div>

                    <div className="app-card-body">
                      <div className="app-card-title">{model.title}</div>
                      <p className="app-card-desc">{model.description}</p>
                    </div>

                    <div className="app-card-foot">
                      <span className="app-card-host mono">{model.host}</span>
                      {connCount > 0 ? (
                        <span className="app-card-tools">
                          {totalTools} {totalTools === 1 ? "tool" : "tools"}
                        </span>
                      ) : (
                        <span className="app-card-auth">{authBadgeLabel(model)}</span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            {isCatalogCategory(category) && catalogTotal > 0 ? (
              <div className="catalog-footer">
                <div ref={loadMoreSentinelRef} className="catalog-sentinel" aria-hidden="true" />
                <span className="catalog-footer-meta">
                  Showing {loadedCatalogModels.length} of {catalogTotal} servers
                </span>
                {catalogHasMore ? (
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMore()}
                  >
                    {loadingMore
                      ? "Loading…"
                      : `Load more (${catalogTotal - loadedCatalogModels.length} remaining)`}
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </section>

      {selectedModel ? (
        <Suspense fallback={null}>
          <ServerDetailDrawer
            app={selectedModel}
            allServerNames={allServerNames}
            callbackUrl={callbackUrl}
            onClose={() => setSelectedId(null)}
            onRefresh={onRefresh}
            onNavigate={onNavigate}
            onSignedOut={onSignedOut}
            onNotify={onNotify}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
