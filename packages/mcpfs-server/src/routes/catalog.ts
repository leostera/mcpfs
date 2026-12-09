import { Hono } from "hono";
import {
  CATALOG_VERSION,
  isAppCategoryId,
  queryCatalogPage,
  type AppCategoryId,
} from "../account/catalog/apps-catalog";
import { matchesIfNoneMatch, scheduleCacheWrite } from "./cdn";
import type { McpfsAppEnv } from "./context";

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 60;
const MAX_QUERY_LEN = 100;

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
  const offset = parseNonNegativeInt(url.searchParams.get("offset"), 0);
  const rawLimit = parseNonNegativeInt(url.searchParams.get("limit"), DEFAULT_LIMIT);
  const limit = Math.min(MAX_LIMIT, Math.max(1, rawLimit || DEFAULT_LIMIT));
  return { category, q, offset, limit };
}

function hashKey(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

async function handleCatalogGetOrHead(
  request: Request,
  url: URL,
  runtimeOptions: McpfsAppEnv["Variables"]["runtimeOptions"],
): Promise<Response> {
  const method = request.method.toUpperCase();
  const params = parseCatalogQueryParams(url);
  const canonicalSearch = new URLSearchParams({
    v: CATALOG_VERSION,
    category: params.category,
    q: params.q,
    offset: String(params.offset),
    limit: String(params.limit),
  }).toString();

  const cache = runtimeOptions?.cache;
  const cacheKey = new Request(`${url.origin}/api/catalog?${canonicalSearch}`, {
    method: "GET",
  });

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const hitHeaders = new Headers(cached.headers);
      hitHeaders.set("X-Cache", "HIT");
      const cachedEtag = hitHeaders.get("ETag") ?? undefined;
      if (matchesIfNoneMatch(request.headers.get("If-None-Match"), cachedEtag)) {
        return new Response(null, { status: 304, headers: hitHeaders });
      }
      return new Response(method === "HEAD" ? null : cached.body, {
        status: cached.status,
        headers: hitHeaders,
      });
    }
  }

  const page = queryCatalogPage(params);
  const body = JSON.stringify(page);
  const etag = `"cat-${CATALOG_VERSION}-${hashKey(canonicalSearch)}"`;
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=86400, stale-while-revalidate=86400",
    ETag: etag,
  });

  if (cache) {
    const cacheable = new Response(body, { status: 200, headers });
    scheduleCacheWrite(cache, runtimeOptions?.waitUntil, cacheKey, cacheable);
  }

  const clientHeaders = new Headers(headers);
  clientHeaders.set("X-Cache", "MISS");
  if (matchesIfNoneMatch(request.headers.get("If-None-Match"), etag)) {
    return new Response(null, { status: 304, headers: clientHeaders });
  }

  return new Response(method === "HEAD" ? null : body, {
    status: 200,
    headers: clientHeaders,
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
