import { PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  APP_CATEGORIES,
  buildCatalogServerUrl,
  CURATED_MCP_APPS,
  normalizeMcpUrl,
  type AppCategoryId,
} from "../../src/account/apps-catalog";
import {
  apiRequest,
  type ConnectorTemplateInfo,
  type ConnectorTemplatesResponse,
  type ServerInfo,
} from "../api";
import type { AppCardModel } from "../components/ServerDetailDrawer";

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
  const authLabel = authBadgeLabel(model).toLowerCase();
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

function isNativeMcpServer(s: ServerInfo): boolean {
  return !s.kind || s.kind === "mcp";
}

function isApiConnectorServer(s: ServerInfo): boolean {
  return s.kind === "oauth_api" || s.kind === "apikey_api";
}

function authBadgeLabel(model: AppCardModel): string {
  if (model.connectorTemplate) {
    return model.connectorTemplate.kind === "apikey_api" ? "API Key" : "OAuth API";
  }
  if (model.curated) {
    return authModeLabel(model.curated.auth);
  }
  const firstKind = model.connections[0]?.kind;
  if (firstKind === "oauth_api") return "OAuth API";
  if (firstKind === "apikey_api") return "API Key";
  return "MCP";
}

async function fetchConnectorTemplates(): Promise<ConnectorTemplatesResponse | null> {
  try {
    return await apiRequest<ConnectorTemplatesResponse>("GET", "/api/connectors/templates");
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
  onClearQueryBanner,
}: McpServersPageProps) {
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [templates, setTemplates] = useState<readonly ConnectorTemplateInfo[]>([]);
  const [callbackUrl, setCallbackUrl] = useState<string>(
    typeof window !== "undefined" ? `${window.location.origin}/api/auth/connector/callback` : "/api/auth/connector/callback",
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const queryParams = useMemo(() => new URLSearchParams(search), [search]);
  const connectedBanner = queryParams.get("connected");
  const errorBanner = queryParams.get("error");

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
    const claimedServers = new Set<string>();
    const byTemplateId = new Map<string, ServerInfo[]>();
    const byNormalizedUrl = new Map<string, ServerInfo[]>();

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
      }
    }

    const models: AppCardModel[] = CURATED_MCP_APPS.map((entry) => {
      const url = buildCatalogServerUrl(entry);
      const normalizedUrl = normalizeMcpUrl(url);
      const connections = (byNormalizedUrl.get(normalizedUrl) ?? []).filter(isNativeMcpServer);
      for (const c of connections) claimedServers.add(c.name);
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

    for (const tpl of templates) {
      const connections = byTemplateId.get(tpl.id) ?? [];
      for (const c of connections) claimedServers.add(c.name);
      models.push({
        id: `connector:${tpl.id}`,
        baseName: tpl.name,
        title: tpl.title,
        description: tpl.description,
        url: tpl.apiOrigin,
        normalizedUrl: normalizeMcpUrl(tpl.apiOrigin),
        host: hostFromUrl(tpl.apiOrigin),
        category: tpl.category,
        connectorTemplate: tpl,
        connections,
      });
    }

    const customGroups = new Map<string, ServerInfo[]>();
    for (const srv of servers) {
      if (claimedServers.has(srv.name)) continue;
      const key = `${srv.kind ?? "mcp"}:${normalizeMcpUrl(srv.url)}`;
      const bucket = customGroups.get(key);
      if (bucket) bucket.push(srv);
      else customGroups.set(key, [srv]);
    }

    for (const [key, connections] of customGroups.entries()) {
      const first = connections[0];
      if (!first) continue;
      const host = hostFromUrl(first.url);
      models.push({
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

    return models;
  }, [servers, templates]);

  const counts = useMemo(() => {
    const map: Record<CategoryFilter, number> = {
      all: allModels.length,
      connected: 0,
      connectors: 0,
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
      if (
        model.connectorTemplate ||
        model.connections.some((c) => c.kind === "oauth_api" || c.kind === "apikey_api")
      ) {
        map.connectors += 1;
      }
      map[model.category] += 1;
    }
    return map;
  }, [allModels]);

  const visibleModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allModels.filter((model) => {
      if (category === "connected" && model.connections.length === 0) return false;
      if (
        category === "connectors" &&
        !model.connectorTemplate &&
        !model.connections.some(isApiConnectorServer)
      ) {
        return false;
      }
      if (
        category !== "all" &&
        category !== "connected" &&
        category !== "connectors" &&
        model.category !== category
      ) {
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
    { id: "connectors", label: "API Connectors" },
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
              const iconColor = model.curated?.color ?? model.connectorTemplate?.color;
              const iconSvg = model.curated?.iconSvg ?? model.connectorTemplate?.iconSvg;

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
                      style={iconColor ? { backgroundColor: iconColor, color: "#ffffff" } : undefined}
                      aria-hidden="true"
                      dangerouslySetInnerHTML={iconSvg ? { __html: iconSvg } : undefined}
                    >
                      {iconSvg ? undefined : model.title.slice(0, 2).toUpperCase()}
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
                      <span className="app-card-auth">{authBadgeLabel(model)}</span>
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
            callbackUrl={callbackUrl}
            onClose={() => setSelectedId(null)}
            onRefresh={onRefresh}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
