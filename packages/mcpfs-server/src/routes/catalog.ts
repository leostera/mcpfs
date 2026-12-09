import { Hono } from "hono";
import {
  CATALOG_VERSION,
  isAppCategoryId,
  queryCatalogPage,
  type AppCategoryId,
} from "../account/catalog/apps-catalog.js";
import { servePublicCachedResponse } from "./edge-cache.js";
import type { McpfsAppEnv } from "./context.js";

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 60;
const MAX_QUERY_LEN = 100;
const CATALOG_CACHE_CONTROL = "public, max-age=300, s-maxage=86400, stale-while-revalidate=3600";

function parseNonNegativeInt(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function parseCatalogQueryParams(url: URL): {
  readonly category: "all" | AppCategoryId;
  readonly q: string;
  readonly offset: number;
  readonly limit: number;
} {
  const rawCategory = (url.searchParams.get("category") ?? "all").trim().toLowerCase();
  const category: "all" | AppCategoryId = isAppCategoryId(rawCategory) ? rawCategory : "all";
  const q = (url.searchParams.get("q") ?? "").trim().toLowerCase().slice(0, MAX_QUERY_LEN);
  const rawLimit = parseNonNegativeInt(url.searchParams.get("limit"), DEFAULT_LIMIT);
  const limit = Math.min(MAX_LIMIT, Math.max(1, rawLimit || DEFAULT_LIMIT));
  const rawOffset = url.searchParams.get("offset");
  const rawPage = url.searchParams.get("page");
  const offset =
    rawOffset !== null
      ? parseNonNegativeInt(rawOffset, 0)
      : rawPage !== null
        ? Math.max(0, parseNonNegativeInt(rawPage, 1) - 1) * limit
        : 0;
  return { category, q, offset, limit };
}

async function handleCatalogGetOrHead(
  request: Request,
  url: URL,
  runtimeOptions: McpfsAppEnv["Variables"]["runtimeOptions"],
): Promise<Response> {
  const params = parseCatalogQueryParams(url);
  const canonicalSearch = new URLSearchParams({
    v: CATALOG_VERSION,
    category: params.category,
    q: params.q,
    offset: String(params.offset),
    limit: String(params.limit),
  }).toString();

  return servePublicCachedResponse({
    request,
    cacheKeyUrl: `${url.origin}/api/catalog?${canonicalSearch}`,
    cacheControl: CATALOG_CACHE_CONTROL,
    etagPrefix: `cat-${CATALOG_VERSION}`,
    options: runtimeOptions,
    build: () => ({
      body: JSON.stringify(queryCatalogPage(params)),
      contentType: "application/json; charset=utf-8",
    }),
  });
}

export function createCatalogRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.on(["GET", "HEAD"], "/api/catalog", async (c) => {
    const url = c.get("reqUrl");
    const runtimeOptions = c.get("runtimeOptions");
    return handleCatalogGetOrHead(c.req.raw, url, runtimeOptions);
  });

  return app;
}
