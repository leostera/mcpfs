import { Hono } from "hono";
import { Account } from "./account-do";
import { isFixtureEnabled, type ControlPlaneAuthEnv } from "./auth";
import {
  McpfsToolBridge,
  executeCodemode,
  runAccountCodemode,
  type CodemodeLoader,
} from "./codemode-runner";
import { McpfsDirectory } from "./account/directory-do";
import { Identity } from "./account/identity-do";
import { backfillLegacyDirectoryUsers } from "./account/sharded-auth";
import {
  ACCOUNT_HINT_COOKIE_NAME,
  parseAccountHintCookie,
  resolveAccountWebOrigin,
} from "./account/web-auth";
import {
  extractTenantSubdomain,
  isPublicDomainHost,
  type AuthEmailMessage,
  type EmailSender,
} from "./email-auth";
import { FAVICON_SVG } from "./routes/favicon";
import { handleFixtureMcp, handleFixtureOAuth } from "./account/mcp/fixture-mcp";
import { McpRpcError } from "./mcp-client";
import { readCookieValue } from "./mcp-oauth";
import { createAgentsRoutes } from "./routes/agents";
import { createCatalogRoutes } from "./routes/catalog";
import {
  CDN_HOSTNAME,
  handleCdnRequest,
  resolveDefaultEdgeCache,
  type CdnBucket,
  type CdnObject,
} from "./routes/cdn";
import { servePublicCachedResponse } from "./routes/edge-cache";
import { createApiRoutes } from "./routes/api";
import { createAuthRoutes } from "./routes/auth";
import { createEventsRoutes } from "./routes/events";
import { createFilesRoutes } from "./routes/files";
import { createProvidersRoutes } from "./routes/providers";
import {
  buildLoginRedirectUrl,
  DEFAULT_APP_PATH,
  normalizeAppReturnTo,
  resolveWebSessionForPage,
  type AccountStub,
  type AccountStubResolver,
  type AssetsFetcher,
  type AuthenticatedContext,
  type DirectoryStub,
  type DirectoryStubResolver,
  type IdentityStubResolver,
  type McpfsAppEnv,
  type WorkerRuntimeOptions,
} from "./routes/context";
import { createMcpRoutes } from "./routes/mcp";
import { createOAuthRoutes } from "./routes/oauth";
import { HttpError, isRecord } from "./types";

export { Account, Identity, McpfsDirectory, McpfsToolBridge, executeCodemode, runAccountCodemode };
export type {
  AccountStub,
  AccountStubResolver,
  AssetsFetcher,
  AuthenticatedContext,
  CodemodeLoader,
  DirectoryStub,
  DirectoryStubResolver,
  IdentityStubResolver,
  WorkerRuntimeOptions,
};

const DEFAULT_DOCS_DOMAIN = "mcpfs.leostera.dev";
const EXAMPLE_MCP_DOMAIN = "mcp.linear.app";

const EXACT_ROUTE_METHODS: Readonly<Record<string, readonly string[]>> = {
  "/": ["GET"],
  "/health": ["GET"],
  "/favicon.svg": ["GET"],
  "/mcp": ["GET", "POST", "DELETE", "OPTIONS"],
  "/.well-known/oauth-protected-resource": ["GET", "OPTIONS"],
  "/.well-known/oauth-protected-resource/mcp": ["GET", "OPTIONS"],
  "/.well-known/oauth-authorization-server": ["GET", "OPTIONS"],
  "/.well-known/oauth-authorization-server/mcp": ["GET", "OPTIONS"],
  "/.well-known/openid-configuration": ["GET", "OPTIONS"],
  "/oauth/register": ["POST", "OPTIONS"],
  "/oauth/authorize": ["GET", "POST", "OPTIONS"],
  "/oauth/token": ["POST", "OPTIONS"],
  "/apps": ["GET"],
  "/apps/": ["GET"],
  "/mcp_servers": ["GET"],
  "/mcp_servers/": ["GET"],
  "/agents": ["GET"],
  "/agents/": ["GET"],
  "/skills": ["GET"],
  "/skills/": ["GET"],
  "/workspaces": ["GET"],
  "/workspaces/": ["GET"],
  "/devices": ["GET"],
  "/devices/": ["GET"],
  "/activity": ["GET"],
  "/activity/": ["GET"],
  "/settings": ["GET"],
  "/settings/": ["GET"],
  "/auth/login": ["GET"],
  "/auth/login/": ["GET"],
  "/api/me": ["GET"],
  "/api/auth/start": ["POST"],
  "/auth/click": ["GET"],
  "/auth/session": ["GET"],
  "/api/auth/web-handoff": ["POST"],
  "/api/auth/logout": ["POST"],
  "/api/auth/complete": ["POST"],
  "/auth/mcp/start": ["GET"],
  "/auth/mcp/callback": ["GET"],
  "/api/auth/mcp/status": ["GET"],
  "/api/auth/connector/start": ["GET"],
  "/api/auth/connector/callback": ["GET"],
  "/api/catalog": ["GET", "HEAD"],
  "/api/connectors/templates": ["GET"],
  "/api/login": ["POST"],
  "/api/events": ["GET"],
  "/api/whoami": ["GET"],
  "/api/bootstrap": ["GET"],
  "/api/audit": ["GET"],
  "/api/rpc": ["POST"],
  "/api/run": ["POST"],
  "/api/servers": ["GET"],
  "/api/sync": ["POST"],
  "/api/agents": ["GET", "POST"],
  "/api/providers": ["GET"],
  "/api/providers/openai/pair/start": ["POST"],
  "/api/providers/openai/pair/poll": ["POST"],
  "/api/providers/claude/pair/start": ["POST"],
  "/api/providers/claude/pair/complete": ["POST"],
  "/api/skills": ["GET"],
  "/api/skills/file": ["GET", "PUT", "DELETE"],
  "/api/workspaces": ["GET"],
  "/api/sessions": ["GET", "DELETE"],
  "/api/sessions/revoke-others": ["POST"],
};

const PATTERN_ROUTE_METHODS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^\/agents\/.+$/, ["GET"]],
  [/^\/skills\/.+$/, ["GET"]],
  [/^\/workspaces\/.+$/, ["GET"]],
  [/^\/w\/[^/]+(?:\/.*)?$/, ["GET"]],
  [/^\/activity\/.+$/, ["GET"]],
  [/^\/api\/audit\/[^/]+$/, ["GET"]],
  [/^\/api\/agents\/[^/]+\/run$/, ["POST"]],
  [/^\/api\/agents\/[^/]+$/, ["PATCH", "DELETE"]],
  [/^\/api\/providers\/[^/]+$/, ["PUT", "DELETE"]],
  [/^\/api\/servers\/[^/]+\/tools$/, ["GET"]],
  [/^\/api\/servers\/[^/]+\/oauth-client$/, ["POST"]],
  [/^\/api\/servers\/[^/]+\/sign-in$/, ["POST"]],
  [/^\/api\/servers\/[^/]+$/, ["POST", "DELETE"]],
  [/^\/api\/sync\/[^/]+$/, ["GET"]],
  [/^\/api\/workspaces\/[^/]+\/tree$/, ["GET"]],
  [/^\/api\/workspaces\/[^/]+\/file$/, ["GET", "PUT", "DELETE"]],
  [/^\/api\/workspaces\/[^/]+$/, ["POST", "DELETE"]],
  [/^\/api\/sessions\/[^/]+$/, ["DELETE"]],
];

function resolveAllowedMethodsForPath(pathname: string): readonly string[] | null {
  const exact = EXACT_ROUTE_METHODS[pathname];
  if (exact) return exact;
  for (const [pattern, methods] of PATTERN_ROUTE_METHODS) {
    if (pattern.test(pathname)) return methods;
  }
  return null;
}

function formatErrorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    return Response.json(
      {
        error: err.message,
        ...(err.errorCode !== undefined ? { code: err.errorCode } : {}),
        ...(err.extra ?? {}),
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
      { status: err.status },
    );
  }
  if (err instanceof McpRpcError) {
    return Response.json({ error: err.message, code: err.code }, { status: 502 });
  }
  const message = err instanceof Error ? err.message : String(err);
  return Response.json({ error: message }, { status: 500 });
}

async function serveSpaIndex(
  request: Request,
  url: URL,
  assets: AssetsFetcher | undefined,
  cacheControl: "no-store" | "private, no-cache",
): Promise<Response> {
  if (assets) {
    const assetReq = new Request(new URL("/index.html", url.origin), {
      method: "GET",
      headers: request.headers,
    });
    const res = await assets.fetch(assetReq);
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", cacheControl);
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>mcpfs</title><link rel="icon" href="/favicon.svg" type="image/svg+xml" /></head><body><div id="root"></div></body></html>',
    {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": cacheControl,
      },
    },
  );
}

const PUBLIC_API_CACHEABLE_PATHS = new Set(["/api/catalog", "/api/connectors/templates"]);

function isPrivateNoStorePath(pathname: string): boolean {
  if (PUBLIC_API_CACHEABLE_PATHS.has(pathname)) return false;
  return (
    pathname.startsWith("/api/") ||
    pathname.startsWith("/auth/") ||
    pathname.startsWith("/oauth/")
  );
}

function resolveApexAccountRedirectUrl(
  request: Request,
  url: URL,
  targetPath: string,
): string | null {
  if (!isPublicDomainHost(url.hostname)) return null;
  if (extractTenantSubdomain(url.hostname) !== null) return null;
  if (url.searchParams.get("switch") === "1") return null;
  if (url.pathname.startsWith("/auth/login") && url.searchParams.has("claim")) return null;
  const rawHint = readCookieValue(request.headers.get("Cookie"), ACCOUNT_HINT_COOKIE_NAME);
  const username = parseAccountHintCookie(rawHint);
  if (!username) return null;
  const safePath = normalizeAppReturnTo(targetPath) ?? DEFAULT_APP_PATH;
  const targetOrigin = resolveAccountWebOrigin(url.origin, url.hostname, username);
  return `${targetOrigin}${safePath}`;
}

function buildApexHintRedirectResponse(location: string, varyAccept = false): Response {
  const headers: Record<string, string> = {
    Location: location,
    "Cache-Control": "private, no-store",
    Vary: varyAccept ? "Accept" : "Cookie",
  };
  return new Response(null, { status: 302, headers });
}

function buildHonoApp(
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
  options?: WorkerRuntimeOptions,
): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.use("*", async (c, next) => {
    const url = new URL(c.req.raw.url);
    c.set("authEnv", authEnv);
    c.set("resolveAccountStub", resolveAccountStub);
    c.set("runtimeOptions", options);
    c.set("reqUrl", url);

    if (url.pathname === "/_fixture/mcp") {
      if (!isFixtureEnabled(url, authEnv)) {
        throw new HttpError(404, "Not Found");
      }
      return handleFixtureMcp(c.req.raw);
    }
    if (
      url.pathname.startsWith("/_fixture/oauth/") ||
      url.pathname.startsWith("/.well-known/oauth-authorization-server/_fixture/oauth")
    ) {
      if (!isFixtureEnabled(url, authEnv)) {
        throw new HttpError(404, "Not Found");
      }
      return handleFixtureOAuth(c.req.raw);
    }

    await next();

    if (
      c.res.status !== 101 &&
      isPrivateNoStorePath(url.pathname) &&
      !c.res.headers.has("Cache-Control")
    ) {
      c.res.headers.set("Cache-Control", "private, no-store");
    }
  });

  app.get("/health", () => Response.json({ ok: true, service: "mcpfs" }));

  app.get("/favicon.svg", (c) => {
    const url = c.get("reqUrl");
    return servePublicCachedResponse({
      request: c.req.raw,
      cacheKeyUrl: `${url.origin}/favicon.svg`,
      cacheControl: "public, max-age=86400, stale-while-revalidate=604800",
      etagPrefix: "fav",
      options,
      build: () => ({
        body: FAVICON_SVG,
        contentType: "image/svg+xml; charset=utf-8",
      }),
    });
  });

  app.get("/", async (c) => {
    const url = c.get("reqUrl");
    const account = extractTenantSubdomain(url.hostname);
    const accept = c.req.raw.headers.get("Accept")?.toLowerCase() ?? "";
    if (accept.includes("text/html")) {
      const session = await resolveWebSessionForPage(
        c.req.raw,
        url,
        resolveAccountStub,
        DEFAULT_APP_PATH,
      );
      if (session.authenticated) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: session.handoffRedirectUrl ?? DEFAULT_APP_PATH,
            Vary: "Accept",
            "Cache-Control": "private, no-store",
          },
        });
      }
      const apexRedirect = resolveApexAccountRedirectUrl(c.req.raw, url, DEFAULT_APP_PATH);
      if (apexRedirect) {
        return buildApexHintRedirectResponse(apexRedirect, true);
      }
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildLoginRedirectUrl(DEFAULT_APP_PATH),
          Vary: "Accept",
          "Cache-Control": "private, no-store",
        },
      });
    }
    const docsOrigin = `https://${DEFAULT_DOCS_DOMAIN}`;
    return Response.json(
      {
        service: "mcpfs",
        ...(account ? { account } : {}),
        tagline: "self-hostable mcpfs for all your agents",
        description:
          "Use mcpfs-cli to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.",
        docs: docsOrigin,
        llmsTxt: `${docsOrigin}/llms.txt`,
        setupGuide: `${docsOrigin}/setup.md`,
        getStarted: ["npx mcpfs-cli setup", `mcpfs add linear https://${EXAMPLE_MCP_DOMAIN}/mcp`],
        usage: 'import linear from "/Volumes/mcpfs/servers/linear"; await linear.listIssues();',
      },
      { headers: { Vary: "Accept" } },
    );
  });

  const redirectLegacyApps = (c: { get: (k: "reqUrl") => URL }) => {
    const url = c.get("reqUrl");
    const target = normalizeAppReturnTo(`/apps${url.search}`) ?? DEFAULT_APP_PATH;
    return new Response(null, {
      status: 302,
      headers: {
        Location: target,
        "Cache-Control": "no-store",
      },
    });
  };
  app.get("/apps", redirectLegacyApps);
  app.get("/apps/", redirectLegacyApps);

  for (const spaPath of [
    "/mcp_servers",
    "/mcp_servers/",
    "/agents",
    "/agents/",
    "/agents/*",
    "/skills",
    "/skills/",
    "/skills/*",
    "/workspaces",
    "/workspaces/",
    "/workspaces/*",
    "/w/*",
    "/devices",
    "/devices/",
    "/activity",
    "/activity/",
    "/activity/*",
    "/settings",
    "/settings/",
  ]) {
    app.get(spaPath, async (c) => {
      const url = c.get("reqUrl");
      extractTenantSubdomain(url.hostname);
      const apexRedirect = resolveApexAccountRedirectUrl(
        c.req.raw,
        url,
        `${url.pathname}${url.search}`,
      );
      if (apexRedirect) {
        return buildApexHintRedirectResponse(apexRedirect);
      }
      return serveSpaIndex(c.req.raw, url, options?.assets, "private, no-cache");
    });
  }

  for (const authSpaPath of ["/auth/login", "/auth/login/"]) {
    app.get(authSpaPath, async (c) => {
      const url = c.get("reqUrl");
      extractTenantSubdomain(url.hostname);
      const nextTarget =
        normalizeAppReturnTo(url.searchParams.get("next")) ?? DEFAULT_APP_PATH;
      const apexRedirect = resolveApexAccountRedirectUrl(c.req.raw, url, nextTarget);
      if (apexRedirect) {
        return buildApexHintRedirectResponse(apexRedirect);
      }
      return serveSpaIndex(c.req.raw, url, options?.assets, "no-store");
    });
  }

  app.route("/", createOAuthRoutes());
  app.route("/", createMcpRoutes());
  app.route("/", createAuthRoutes());
  app.route("/", createCatalogRoutes());
  app.route("/", createApiRoutes());
  app.route("/", createEventsRoutes());
  app.route("/", createFilesRoutes());
  app.route("/", createAgentsRoutes());
  app.route("/", createProvidersRoutes());

  app.notFound((c) => {
    const url = c.get("reqUrl") ?? new URL(c.req.raw.url);
    const allow = resolveAllowedMethodsForPath(url.pathname);
    if (allow) {
      return Response.json(
        {
          error: "Method Not Allowed",
          method: c.req.raw.method,
          path: url.pathname,
          allow,
        },
        {
          status: 405,
          headers: { Allow: allow.join(", ") },
        },
      );
    }
    return Response.json(
      {
        error: "Not Found",
        path: url.pathname,
      },
      { status: 404 },
    );
  });

  app.onError((err) => formatErrorResponse(err));

  return app;
}

export async function handleWorkerRequest(
  request: Request,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
  options?: WorkerRuntimeOptions,
): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.hostname.toLowerCase() === CDN_HOSTNAME) {
      return await handleCdnRequest(request, options?.cdn, {
        cache: options?.cache,
        waitUntil: options?.waitUntil,
      });
    }
    const app = buildHonoApp(authEnv, resolveAccountStub, options);
    return await app.fetch(request);
  } catch (err) {
    return formatErrorResponse(err);
  }
}

export interface CreateMcpfsWorkerOptions {
  readonly emailSender?: EmailSender;
}

let legacyBackfillTriggered = false;

export function createMcpfsWorker(
  workerOptions?: CreateMcpfsWorkerOptions,
): ExportedHandler<Env> {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const assets = extractAssetsFetcher(env);
      const cdn = extractCdnBucket(env);
      const loader = extractWorkerLoader(env);
      const cache = resolveDefaultEdgeCache();
      const masterKey = extractMasterKey(env);
      const resolveAccount = (userId: string) => ctx.exports.Account.getByName(userId);
      const resolveIdentity = (email: string) =>
        ctx.exports.Identity.getByName(`mcpfs:email:${email}`);
      const resolveLegacyDirectory = () => ctx.exports.McpfsDirectory.getByName("global");

      if (!legacyBackfillTriggered) {
        legacyBackfillTriggered = true;
        ctx.waitUntil(
          backfillLegacyDirectoryUsers({
            resolveIdentity,
            resolveAccount,
            resolveLegacyDirectory,
          }).catch(() => {
            legacyBackfillTriggered = false;
          }),
        );
      }

      return handleWorkerRequest(
        request,
        extractAuthEnv(env),
        resolveAccount,
        {
          resolveIdentityStub: resolveIdentity,
          resolveDirectoryStub: resolveLegacyDirectory,
          ...(masterKey ? { masterKey } : {}),
          emailSender: workerOptions?.emailSender ?? extractEmailSender(env),
          connectorEnv: extractConnectorEnv(env),
          waitUntil: (promise) => ctx.waitUntil(promise),
          ...(cache ? { cache } : {}),
          ...(assets ? { assets } : {}),
          ...(cdn ? { cdn } : {}),
          ...(loader ? { loader } : {}),
        },
      );
    },
  };
}

export default createMcpfsWorker();

function extractMasterKey(env: Env): string | undefined {
  const raw: unknown = env;
  if (!isRecord(raw)) return undefined;
  return typeof raw.MCPFS_MASTER_KEY === "string" && raw.MCPFS_MASTER_KEY.trim() !== ""
    ? raw.MCPFS_MASTER_KEY.trim()
    : undefined;
}

function extractAssetsFetcher(env: Env): AssetsFetcher | undefined {
  const raw: unknown = env;
  if (!isRecord(raw)) return undefined;
  const candidate = raw.ASSETS;
  if (
    isRecord(candidate) &&
    typeof candidate.fetch === "function"
  ) {
    const fetchFn = candidate.fetch;
    return {
      fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        return Reflect.apply(fetchFn, candidate, [input, init]);
      },
    };
  }
  return undefined;
}

function extractCdnBucket(env: Env): CdnBucket | undefined {
  const raw: unknown = env;
  if (!isRecord(raw)) return undefined;
  const candidate = raw.CDN;
  if (isRecord(candidate) && typeof candidate.get === "function") {
    const getFn = candidate.get;
    return {
      get(key: string): Promise<CdnObject | null> {
        return Reflect.apply(getFn, candidate, [key]);
      },
    };
  }
  return undefined;
}

function extractWorkerLoader(env: Env): CodemodeLoader | undefined {
  const loaderBinding: WorkerLoader | undefined = env.LOADER;
  if (!loaderBinding || typeof loaderBinding.get !== "function") {
    return undefined;
  }
  return {
    get: (name, getCode) => loaderBinding.get(name, getCode),
  };
}

function extractEmailSender(env: Env): EmailSender | undefined {
  const emailBinding: SendEmail | undefined = env.EMAIL;
  if (!emailBinding || typeof emailBinding.send !== "function") {
    return undefined;
  }
  return {
    send: (msg: AuthEmailMessage) => emailBinding.send(msg),
  };
}

function extractConnectorEnv(env: Env): Readonly<Record<string, string | undefined>> {
  const raw: unknown = env;
  if (!isRecord(raw)) return {};
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith("OAUTH_") && typeof v === "string" && v.trim().length > 0) {
      out[k] = v.trim();
    }
  }
  return out;
}

function extractAuthEnv(env: Env): ControlPlaneAuthEnv {
  const raw: unknown = env;
  if (!isRecord(raw)) return {};
  return {
    CF_ACCESS_TEAM_DOMAIN:
      typeof raw.CF_ACCESS_TEAM_DOMAIN === "string" ? raw.CF_ACCESS_TEAM_DOMAIN : undefined,
    CF_ACCESS_AUD: typeof raw.CF_ACCESS_AUD === "string" ? raw.CF_ACCESS_AUD : undefined,
    MCPFS_ADMIN_TOKEN:
      typeof raw.MCPFS_ADMIN_TOKEN === "string" ? raw.MCPFS_ADMIN_TOKEN : undefined,
    MCPFS_ENABLE_FIXTURE:
      typeof raw.MCPFS_ENABLE_FIXTURE === "string" ? raw.MCPFS_ENABLE_FIXTURE : undefined,
    MCPFS_MASTER_KEY:
      typeof raw.MCPFS_MASTER_KEY === "string" ? raw.MCPFS_MASTER_KEY : undefined,
    MCPFS_EMAIL_FROM:
      typeof raw.MCPFS_EMAIL_FROM === "string" ? raw.MCPFS_EMAIL_FROM : undefined,
  };
}
