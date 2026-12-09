import { matchesIfNoneMatch, scheduleCacheWrite, type EdgeCache, type WaitUntilFn } from "./cdn.js";

export interface PublicEdgeCacheOptions {
  readonly cache?: EdgeCache;
  readonly waitUntil?: WaitUntilFn;
}

export function fnv1aHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Serves a strictly public, user-independent response backed by Workers Cache API
 * (`caches.default`) with strong ETag + If-None-Match (304) support.
 *
 * NEVER call this helper for authenticated or user-private endpoints.
 */
export async function servePublicCachedResponse(params: {
  readonly request: Request;
  readonly cacheKeyUrl: string;
  readonly cacheControl: string;
  readonly etagPrefix: string;
  readonly options?: PublicEdgeCacheOptions;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly build: () => { readonly body: string; readonly contentType: string };
}): Promise<Response> {
  const method = params.request.method.toUpperCase();
  const cache = params.options?.cache;
  const cacheKey = new Request(params.cacheKeyUrl, { method: "GET" });

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const hitHeaders = new Headers(cached.headers);
      hitHeaders.set("X-Cache", "HIT");
      const cachedEtag = hitHeaders.get("ETag") ?? undefined;
      if (matchesIfNoneMatch(params.request.headers.get("If-None-Match"), cachedEtag)) {
        return new Response(null, { status: 304, headers: hitHeaders });
      }
      return new Response(method === "HEAD" ? null : cached.body, {
        status: cached.status,
        headers: hitHeaders,
      });
    }
  }

  const built = params.build();
  const etag = `"${params.etagPrefix}-${fnv1aHash(built.body)}"`;
  const headers = new Headers({
    "Content-Type": built.contentType,
    "Cache-Control": params.cacheControl,
    ETag: etag,
    ...(params.extraHeaders ?? {}),
  });

  if (cache) {
    const cacheable = new Response(built.body, { status: 200, headers });
    scheduleCacheWrite(cache, params.options?.waitUntil, cacheKey, cacheable);
  }

  const clientHeaders = new Headers(headers);
  clientHeaders.set("X-Cache", "MISS");
  if (matchesIfNoneMatch(params.request.headers.get("If-None-Match"), etag)) {
    return new Response(null, { status: 304, headers: clientHeaders });
  }
  return new Response(method === "HEAD" ? null : built.body, {
    status: 200,
    headers: clientHeaders,
  });
}
