import { PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  APP_CATEGORIES,
  buildCatalogServerUrl,
  CURATED_MCP_APPS,
  normalizeMcpUrl,
  type AppCategoryId,
} from "../../src/account/apps-catalog";
import type { ServerInfo } from "../api";
import type { AppCardModel } from "../components/ServerDetailDrawer";

const ServerDetailDrawer = lazy(() =>
  import("../components/ServerDetailDrawer").then((m) => ({ default: m.ServerDetailDrawer })),
);

type CategoryFilter = "all" | "connected" | AppCategoryId | "custom";

interface McpServersPageProps {
  readonly servers: readonly ServerInfo[];
  readonly loading: boolean;
  readonly search: string;
  readonly onRefresh: (toast?: string) => Promise<void>;
  readonly onOpenAddCustom: () => void;
  readonly onClearQueryBanner: () => void;
}

const CATEGORY_LABEL_BY_ID: Readonly<Record<string, string>> = Object.fromEntries(
  APP_CATEGORIES.map((c) => [c.id, c.label.toLowerCase()]),
);

function authModeLabel(auth: "oauth" | "instant" | "bearer" | undefined): string {
  if (auth === "instant") return "Instant";
  if (auth === "bearer") return "API Key";
  return "OAuth";
}

function matchesModelQuery(model: AppCardModel, q: string): boolean {
  const categoryLabel = CATEGORY_LABEL_BY_ID[model.category] ?? model.category;
  const authLabel = authModeLabel(model.curated?.auth).toLowerCase();
  if (
    model.title.toLowerCase().includes(q) ||
    model.baseName.toLowerCase().includes(q) ||
    model.description.toLowerCase().includes(q) ||
    model.host.toLowerCase().includes(q) ||
    categoryLabel.includes(q) ||
    authLabel.includes(q)
  ) {
    return true;
  }
  return model.connections.some((c) => c.name.toLowerCase().includes(q));
}

function hostFromUrl(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}

export function McpServersPage({
  servers,
  loading,
  search,
  onRefresh,
  onOpenAddCustom,
  onClearQueryBanner,
}: McpServersPageProps) {
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const queryParams = useMemo(() => new URLSearchParams(search), [search]);
  const connectedBanner = queryParams.get("connected");
  const errorBanner = queryParams.get("error");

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

  const allModels = useMemo<readonly AppCardModel[]>(() => {
    const byNormalizedUrl = new Map<string, ServerInfo[]>();
    for (const srv of servers) {
      const key = normalizeMcpUrl(srv.url);
      const bucket = byNormalizedUrl.get(key);
      if (bucket) {
        bucket.push(srv);
      } else {
        byNormalizedUrl.set(key, [srv]);
      }
    }

    const matchedUrls = new Set<string>();
    const models: AppCardModel[] = CURATED_MCP_APPS.map((entry) => {
      const url = buildCatalogServerUrl(entry);
      const normalizedUrl = normalizeMcpUrl(url);
      matchedUrls.add(normalizedUrl);
      const connections = byNormalizedUrl.get(normalizedUrl) ?? [];
      return {
        id: entry.id,
        baseName: entry.name,
        title: entry.title,
        description: entry.description,
        url,
        normalizedUrl,
        host: entry.host,
        category: entry.category,
        curated: entry,
        connections,
      };
    });

    for (const [normalizedUrl, connections] of byNormalizedUrl.entries()) {
      if (matchedUrls.has(normalizedUrl)) continue;
      const first = connections[0];
      if (!first) continue;
      const host = hostFromUrl(first.url);
      models.push({
        id: `custom:${normalizedUrl}`,
        baseName: first.name,
        title: connections.length === 1 ? first.name : host,
        description: host,
        url: first.url,
        normalizedUrl,
        host,
        category: "custom",
        connections,
      });
    }

    return models;
  }, [servers]);

  const counts = useMemo(() => {
    const map: Record<CategoryFilter, number> = {
      all: allModels.length,
      connected: 0,
      cloud: 0,
      observability: 0,
      developer: 0,
      "ai-data": 0,
      productivity: 0,
      design: 0,
      comms: 0,
      finance: 0,
      security: 0,
      custom: 0,
    };
    for (const model of allModels) {
      if (model.connections.length > 0) map.connected += 1;
      map[model.category] += 1;
    }
    return map;
  }, [allModels]);

  const visibleModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allModels.filter((model) => {
      if (category === "connected" && model.connections.length === 0) return false;
      if (category !== "all" && category !== "connected" && model.category !== category) {
        return false;
      }
      if (!q) return true;
      return matchesModelQuery(model, q);
    });
  }, [allModels, category, query]);

  const selectedModel = useMemo(
    () => (selectedId ? allModels.find((m) => m.id === selectedId) ?? null : null),
    [allModels, selectedId],
  );

  const allServerNames = useMemo(() => servers.map((s) => s.name), [servers]);

  const sidebarCategories: ReadonlyArray<{ readonly id: CategoryFilter; readonly label: string }> = [
    { id: "all", label: "All" },
    { id: "connected", label: "Connected" },
    ...APP_CATEGORIES,
    { id: "custom", label: "Custom" },
  ];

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
              Connected <code className="mono">{connectedBanner}</code> and synced its tools.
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

        {loading && servers.length === 0 ? (
          <div className="apps-grid" aria-busy="true">
            {Array.from({ length: 6 }, (_, i) => (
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
                  Show all servers
                </button>
              ) : null}
              <button type="button" className="btn-primary" onClick={onOpenAddCustom}>
                <PlusIcon size={14} aria-hidden="true" />
                <span>Add custom MCP</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="apps-grid">
            {visibleModels.map((model) => {
              const totalTools = model.connections.reduce(
                (sum, c) => sum + (typeof c.toolsCount === "number" ? c.toolsCount : 0),
                0,
              );
              const needsAction = model.connections.some(
                (c) => c.status === "needs_sign_in" || c.status === "needs_client" || c.status === "error",
              );
              const connCount = model.connections.length;

              return (
                <button
                  key={model.id}
                  type="button"
                  className="app-card"
                  data-connected={connCount > 0 ? "true" : undefined}
                  onClick={() => setSelectedId(model.id)}
                >
                  <div className="app-card-head">
                    <span
                      className="app-icon-badge"
                      style={
                        model.curated
                          ? { backgroundColor: model.curated.color, color: "#ffffff" }
                          : undefined
                      }
                      aria-hidden="true"
                      dangerouslySetInnerHTML={
                        model.curated ? { __html: model.curated.iconSvg } : undefined
                      }
                    >
                      {model.curated ? undefined : model.title.slice(0, 2).toUpperCase()}
                    </span>

                    {connCount > 0 ? (
                      <span
                        className={`status-pill ${needsAction ? "status-warn" : "status-ok"}`}
                      >
                        {needsAction
                          ? "Action needed"
                          : connCount === 1
                            ? "Connected"
                            : `${connCount} profiles`}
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
                      <span className="app-card-auth">{authModeLabel(model.curated?.auth)}</span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {selectedModel ? (
        <Suspense fallback={null}>
          <ServerDetailDrawer
            app={selectedModel}
            allServerNames={allServerNames}
            onClose={() => setSelectedId(null)}
            onRefresh={onRefresh}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
