export const CDN_HOSTNAME = "cdn.mcpfs.xyz";

const SAFE_LOGO_PATH_RE = /^\/logos\/([a-z0-9][a-z0-9._-]{0,127}\.(?:png|svg|webp|jpg|ico))$/;

export interface CdnObject {
  readonly body: ReadableStream | ArrayBuffer | Uint8Array | string | null;
  readonly httpEtag?: string;
  readonly etag?: string;
  readonly size?: number;
  readonly httpMetadata?: {
    readonly contentType?: string;
  };
}

export interface CdnBucket {
  get(key: string): Promise<CdnObject | null>;
}

function contentTypeForKey(key: string, metaType?: string): string {
  if (metaType && metaType.trim().length > 0) return metaType;
  if (key.endsWith(".png")) return "image/png";
  if (key.endsWith(".svg")) return "image/svg+xml";
  if (key.endsWith(".webp")) return "image/webp";
  if (key.endsWith(".jpg")) return "image/jpeg";
  if (key.endsWith(".ico")) return "image/x-icon";
  return "application/octet-stream";
}

function normalizeEtag(raw: string): string {
  return raw.trim().replace(/^W\//i, "").replace(/^"+|"+$/g, "");
}

function matchesIfNoneMatch(header: string | null, etag: string | undefined): boolean {
  if (!header || !etag) return false;
  const target = normalizeEtag(etag);
  return header
    .split(",")
    .map((part) => normalizeEtag(part))
    .some((candidate) => candidate === "*" || candidate === target);
}

function buildCdnHeaders(key: string, object: CdnObject): Headers {
  const headers = new Headers();
  const contentType = contentTypeForKey(key, object.httpMetadata?.contentType);
  headers.set("Content-Type", contentType);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("X-Content-Type-Options", "nosniff");
  if (contentType.startsWith("image/svg+xml")) {
    headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
  }
  const etag = object.httpEtag ?? (object.etag ? `"${object.etag}"` : undefined);
  if (etag) headers.set("ETag", etag);
  if (typeof object.size === "number") headers.set("Content-Length", String(object.size));
  return headers;
}

export async function handleCdnRequest(
  request: Request,
  cdn: CdnBucket | undefined,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  if (method !== "GET" && method !== "HEAD") {
    return Response.json(
      { error: "Method Not Allowed" },
      { status: 405, headers: { Allow: "GET, HEAD, OPTIONS" } },
    );
  }

  const url = new URL(request.url);
  const match = SAFE_LOGO_PATH_RE.exec(url.pathname);
  if (!match) {
    return Response.json({ error: "Not Found" }, { status: 404 });
  }
  if (!cdn) {
    return Response.json({ error: "CDN unavailable" }, { status: 503 });
  }

  const key = `logos/${match[1]}`;
  const object = await cdn.get(key);
  if (!object) {
    return Response.json({ error: "Not Found" }, { status: 404 });
  }

  const headers = buildCdnHeaders(key, object);
  const etag = headers.get("ETag") ?? undefined;
  if (matchesIfNoneMatch(request.headers.get("If-None-Match"), etag)) {
    return new Response(null, { status: 304, headers });
  }

  return new Response(method === "HEAD" ? null : object.body, {
    status: 200,
    headers,
  });
}
