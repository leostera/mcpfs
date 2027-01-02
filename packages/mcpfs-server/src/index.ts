import { Hono } from "hono";
import {
  Keystone,
  KeystoneRouterDO,
  KeystoneShardDO,
  KeystoneTable,
  type KeystoneServiceEnv,
} from "keystonedb/server";
import { Account } from "./account-do.js";
import { isFixtureEnabled, type ControlPlaneAuthEnv } from "./auth.js";
import {
  McpfsToolBridge,
  executeCodemode,
  runAccountCodemode,
  type CodemodeLoader,
} from "./codemode-runner.js";
import { Identity } from "./account/identity/identity-do.js";
import { identityKeyForEmail } from "./account/identity/sharded-auth.js";
import {
  WAITLIST_TABLE,
  createKeystoneWaitlist,
  type FlagshipEvaluator,
  type WaitlistStub,
} from "./account/identity/waitlist.js";
import { trackEvent, type AnalyticsDatasetLike } from "./account/identity/analytics.js";
import {
  ACCOUNT_HINT_COOKIE_NAME,
  applyThemeCookieToHtml,
  parseAccountHintCookie,
  resolveAccountWebOrigin,
  THEME_COOKIE_NAME,
} from "./account/web-auth.js";
import {
  DEFAULT_PUBLIC_DOMAIN,
  escapeHtml,
  extractTenantSubdomain,
  isPublicDomainHost,
  resolvePublicDomain,
  type AuthEmailMessage,
  type EmailSender,
} from "./email-auth.js";
import { FAVICON_SVG } from "./routes/favicon.js";
import { renderPrivacyHtml } from "./routes/privacy.js";
import { SETUP_GUIDE_MD } from "./routes/setup-guide.js";
import { handleFixtureMcp, handleFixtureOAuth } from "./account/mcp/fixture-mcp.js";
import { McpRpcError } from "./mcp-client.js";
import { readCookieValue } from "./mcp-oauth.js";
import { createAgentsRoutes } from "./routes/agents.js";
import { createCatalogRoutes } from "./routes/catalog.js";
import {
  CDN_HOSTNAME,
  handleCdnRequest,
  resolveDefaultEdgeCache,
  type CdnBucket,
  type CdnObject,
} from "./routes/cdn.js";
import { servePublicCachedResponse } from "./routes/edge-cache.js";
import { createApiRoutes } from "./routes/api.js";
import { createAuthRoutes } from "./routes/auth.js";
import { createEventsRoutes } from "./routes/events.js";
import { createIncomingWebhookRoutes } from "./routes/incoming-webhooks.js";
import { createFilesRoutes } from "./routes/files.js";
import { createOAuthAppsRoutes } from "./routes/oauth-apps.js";
import { createProvidersRoutes } from "./routes/providers.js";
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
} from "./routes/context.js";
import { createMcpRoutes } from "./routes/mcp.js";
import { createOAuthRoutes } from "./routes/oauth.js";
import { createSiteRoutes, renderLandingResponse } from "./routes/site.js";
import { HttpError, isRecord, type McpfsDurableEnv } from "./types.js";

/**
 * Runtime bindings expected by `@mcpfs/worker`.
 *
 * Self-hosted Cloudflare Workers satisfy this interface directly via
 * `cloudflare.config.ts` bindings (`ARTIFACTS`, `ACCOUNTS`, `IDENTITIES`,
 * and optional `ASSETS`, `EMAIL`, `CDN`, `LOADER`, and `MCPFS_*` vars).
 */
export interface McpfsEnv extends McpfsDurableEnv {
  readonly ACCOUNTS: DurableObjectNamespace<Account>;
  readonly IDENTITIES: DurableObjectNamespace<Identity>;
  readonly KEYSTONE_SHARD?: DurableObjectNamespace<KeystoneShardDO>;
  readonly KEYSTONE_ROUTER?: DurableObjectNamespace<KeystoneRouterDO>;
  readonly FLAGS?: FlagshipEvaluator;
  readonly ANALYTICS?: AnalyticsDatasetLike;
}

export {
  Account,
  Identity,
  Keystone,
  KeystoneRouterDO,
  KeystoneShardDO,
  KeystoneTable,
  McpfsToolBridge,
  createKeystoneWaitlist,
  executeCodemode,
  runAccountCodemode,
};
export type {
  AccountStub,
  AccountStubResolver,
  AssetsFetcher,
  AuthenticatedContext,
  CodemodeLoader,
  DirectoryStub,
  DirectoryStubResolver,
  IdentityStubResolver,
  McpfsDurableEnv,
  WorkerRuntimeOptions,
};

const DEFAULT_DOCS_DOMAIN = "mcpfs.xyz";
const EXAMPLE_MCP_DOMAIN = "mcp.linear.app";

const EXACT_ROUTE_METHODS: Readonly<Record<string, readonly string[]>> = {
  "/": ["GET", "HEAD"],
  "/health": ["GET"],
  "/favicon.svg": ["GET"],
  "/setup.md": ["GET", "HEAD"],
  "/privacy": ["GET", "HEAD"],
  "/privacy/": ["GET", "HEAD"],
  "/changelog": ["GET", "HEAD"],
  "/changelog/": ["GET", "HEAD"],
  "/llms.txt": ["GET", "HEAD"],
  "/install.sh": ["GET", "HEAD"],
  "/mcp": ["GET", "POST", "DELETE", "OPTIONS"],
  "/.well-known/oauth-protected-resource": ["GET", "OPTIONS"],
  "/.well-known/oauth-protected-resource/mcp": ["GET", "OPTIONS"],
  "/.well-known/oauth-authorization-server": ["GET", "OPTIONS"],
  "/.well-known/oauth-authorization-server/mcp": ["GET", "OPTIONS"],
  "/.well-known/openid-configuration": ["GET", "OPTIONS"],
  "/.well-known/mcp-webhook-receiver.json": ["GET", "OPTIONS"],
  "/oauth/client.json": ["GET", "HEAD", "OPTIONS"],
  "/oauth/register": ["POST", "OPTIONS"],
  "/oauth/authorize": ["GET", "POST", "OPTIONS"],
  "/oauth/token": ["POST", "OPTIONS"],
  "/apps": ["GET"],
  "/apps/": ["GET"],
  "/mcp_servers": ["GET"],
  "/mcp_servers/": ["GET"],
  "/oauth_apps": ["GET"],
  "/oauth_apps/": ["GET"],
  "/agents": ["GET"],
  "/agents/": ["GET"],
  "/skills": ["GET"],
  "/skills/": ["GET"],
  "/workspaces": ["GET"],
  "/workspaces/": ["GET"],
  "/access": ["GET"],
  "/access/": ["GET"],
  "/devices": ["GET"],
  "/devices/": ["GET"],
  "/activity": ["GET"],
  "/activity/": ["GET"],
  "/settings": ["GET"],
  "/settings/": ["GET"],
  "/auth/login": ["GET"],
  "/auth/login/": ["GET"],
  "/api/me": ["GET"],
  "/api/usernames/check": ["GET", "OPTIONS"],
  "/api/admin/signups": ["GET"],
  "/api/admin/signups/admit": ["POST"],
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
  "/api/events/subscriptions": ["GET", "POST"],
  "/api/events/history": ["GET"],
  "/api/webhooks": ["GET", "POST"],
  "/api/elicitations": ["GET"],
  "/api/whoami": ["GET"],
  "/api/bootstrap": ["GET"],
  "/api/audit": ["GET"],
  "/api/rpc": ["POST"],
  "/api/resources": ["POST"],
  "/api/uploads": ["POST"],
  "/api/run": ["POST"],
  "/api/servers": ["GET"],
  "/api/sync": ["POST"],
  "/api/events/upstream": ["GET"],
  "/api/events/sources": ["GET", "POST"],
  "/api/agents": ["GET", "POST"],
  "/api/providers": ["GET"],
  "/api/oauth-apps": ["GET", "POST"],
  "/api/oauth-apps/providers": ["GET"],
  "/api/providers/openai/pair/start": ["POST"],
  "/api/providers/openai/pair/poll": ["POST"],
  "/api/providers/claude/pair/start": ["POST"],
  "/api/providers/claude/pair/complete": ["POST"],
  "/api/skills": ["GET"],
  "/api/skills/file": ["GET", "PUT", "DELETE"],
  "/api/skills/history": ["GET"],
  "/api/skills/import": ["POST"],
  "/api/workspaces": ["GET"],
  "/api/workspaces/import": ["POST"],
  "/api/github/status": ["GET"],
  "/api/github/oauth/start": ["POST"],
  "/api/github/callback": ["GET"],
  "/api/github/connection": ["DELETE"],
  "/api/github/repos": ["GET"],
  "/api/github/inspect": ["GET"],
  "/api/gitlab/status": ["GET"],
  "/api/gitlab/oauth/start": ["POST"],
  "/api/gitlab/callback": ["GET"],
  "/api/gitlab/connection": ["DELETE"],
  "/api/gitlab/repos": ["GET"],
  "/api/gitlab/inspect": ["GET"],
  "/api/sessions": ["GET", "DELETE"],
  "/api/sessions/revoke-others": ["POST"],
  "/api/account": ["DELETE"],
  "/api/account/export": ["GET"],
};

const PATTERN_ROUTE_METHODS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^\/changelog\/.+$/, ["GET", "HEAD"]],
  [/^\/oauth_apps\/.+$/, ["GET"]],
  [/^\/mcp_servers\/.+$/, ["GET"]],
  [/^\/agents\/.+$/, ["GET"]],
  [/^\/skills\/.+$/, ["GET"]],
  [/^\/workspaces\/.+$/, ["GET"]],
  [/^\/w\/[^/]+(?:\/.*)?$/, ["GET"]],
  [/^\/activity\/.+$/, ["GET"]],
  [/^\/api\/audit\/[^/]+$/, ["GET"]],
  [/^\/api\/agents\/[^/]+\/run$/, ["POST"]],
  [/^\/api\/agents\/[^/]+$/, ["PATCH", "DELETE"]],
  [/^\/api\/providers\/[^/]+$/, ["PUT", "DELETE"]],
  [/^\/api\/oauth-apps\/[^/]+\/connections$/, ["GET"]],
  [/^\/api\/oauth-apps\/[^/]+\/connect$/, ["POST"]],
  [/^\/api\/oauth-apps\/[^/]+$/, ["PATCH", "DELETE"]],
  [/^\/api\/servers\/[^/]+\/tools$/, ["GET"]],
  [/^\/api\/servers\/[^/]+\/events$/, ["GET"]],
  [/^\/api\/servers\/[^/]+\/events\/setup$/, ["POST"]],
  [/^\/api\/servers\/[^/]+\/events\/test$/, ["POST"]],
  [/^\/api\/servers\/[^/]+\/oauth-client$/, ["POST"]],
  [/^\/api\/servers\/[^/]+\/sign-in$/, ["POST"]],
  [/^\/api\/servers\/[^/]+$/, ["POST", "DELETE"]],
  [/^\/api\/sync\/[^/]+$/, ["GET"]],
  [/^\/api\/events\/subscriptions\/[^/]+$/, ["PATCH", "DELETE"]],
  [/^\/api\/webhooks\/upstream\/[^/]+\/[^/]+$/, ["POST"]],
  [/^\/api\/webhooks\/sep3415\/[^/]+\/[^/]+$/, ["POST"]],
  [/^\/api\/webhooks\/incoming\/[^/]+$/, ["POST"]],
  [/^\/api\/events\/sources\/[^/]+\/test$/, ["POST"]],
  [/^\/api\/events\/sources\/[^/]+$/, ["DELETE"]],
  [/^\/api\/webhooks\/[^/]+\/secret$/, ["POST"]],
  [/^\/api\/webhooks\/[^/]+$/, ["DELETE"]],
  [/^\/api\/workspaces\/[^/]+\/tree$/, ["GET"]],
  [/^\/api\/workspaces\/[^/]+\/history$/, ["GET"]],
  [/^\/api\/workspaces\/[^/]+\/file$/, ["GET", "PUT", "DELETE"]],
  [/^\/api\/workspaces\/[^/]+$/, ["POST", "DELETE"]],
  [/^\/api\/sessions\/[^/]+$/, ["PATCH", "DELETE"]],
  [/^\/api\/admin\/signups\/[^/]+$/, ["DELETE"]],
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
  configuredPublicDomain?: string,
): Promise<Response> {
  const publicDomainMeta =
    configuredPublicDomain && configuredPublicDomain.trim().length > 0
      ? `<meta name="mcpfs-public-domain" content="${escapeHtml(resolvePublicDomain(configuredPublicDomain))}" />`
      : "";
  const injectMeta = (html: string): string =>
    publicDomainMeta && html.includes("</head>")
      ? html.replace("</head>", `  ${publicDomainMeta}\n  </head>`)
      : html;

  if (assets) {
    const assetReq = new Request(new URL("/index.html", url.origin), {
      method: "GET",
      headers: request.headers,
    });
    const res = await assets.fetch(assetReq);
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", cacheControl);
    if (publicDomainMeta && res.ok) {
      const html = injectMeta(await res.text());
      headers.delete("Content-Length");
      return new Response(html, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
  return new Response(
    injectMeta(
      '<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>mcpfs</title><link rel="icon" href="/favicon.svg" type="image/svg+xml" /></head><body><div id="root"></div></body></html>',
    ),
    {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": cacheControl,
      },
    },
  );
}

const PUBLIC_API_CACHEABLE_PATHS = new Set([
  "/api/catalog",
  "/oauth/client.json",
]);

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
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): string | null {
  if (!isPublicDomainHost(url.hostname, publicDomain)) return null;
  if (extractTenantSubdomain(url.hostname, publicDomain) !== null) return null;
  if (url.searchParams.get("switch") === "1") return null;
  if (url.pathname.startsWith("/auth/login") && url.searchParams.has("claim")) return null;
  const rawHint = readCookieValue(request.headers.get("Cookie"), ACCOUNT_HINT_COOKIE_NAME);
  const username = parseAccountHintCookie(rawHint);
  if (!username) return null;
  const safePath = normalizeAppReturnTo(targetPath) ?? DEFAULT_APP_PATH;
  const targetOrigin = resolveAccountWebOrigin(url.origin, url.hostname, username, publicDomain);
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
  const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);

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

  app.on(["GET", "HEAD"], "/setup.md", (c) => {
    const url = c.get("reqUrl");
    if (c.req.method === "GET") {
      trackEvent(options?.analytics, { event: "site_view", route: "/setup.md" });
    }
    return servePublicCachedResponse({
      request: c.req.raw,
      cacheKeyUrl: `${url.origin}/setup.md`,
      cacheControl: "public, max-age=300",
      etagPrefix: "setup",
      options,
      extraHeaders: { "X-Content-Type-Options": "nosniff" },
      build: () => ({
        body: SETUP_GUIDE_MD,
        contentType: "text/markdown; charset=utf-8",
      }),
    });
  });

  const handlePrivacyPage = (c: { req: { method: string; raw: Request } }) => {
    if (c.req.method === "GET") {
      trackEvent(options?.analytics, { event: "site_view", route: "/privacy" });
    }
    const html = applyThemeCookieToHtml(
      renderPrivacyHtml(),
      readCookieValue(c.req.raw.headers.get("Cookie"), THEME_COOKIE_NAME),
    );
    return new Response(c.req.method === "HEAD" ? null : html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
      },
    });
  };
  app.on(["GET", "HEAD"], "/privacy", handlePrivacyPage);
  app.on(["GET", "HEAD"], "/privacy/", handlePrivacyPage);
  app.route("/", createSiteRoutes());

  app.on(["GET", "HEAD"], "/", async (c) => {
    const url = c.get("reqUrl");
    const account = extractTenantSubdomain(url.hostname, publicDomain);
    const accept = c.req.raw.headers.get("Accept")?.toLowerCase() ?? "";
    if (accept.includes("text/html")) {
      if (url.searchParams.get("landing") === "1") {
        return renderLandingResponse(c.req.raw);
      }
      const session = await resolveWebSessionForPage(
        c.req.raw,
        url,
        resolveAccountStub,
        DEFAULT_APP_PATH,
        publicDomain,
        authEnv,
        options,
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
      const apexRedirect = resolveApexAccountRedirectUrl(
        c.req.raw,
        url,
        DEFAULT_APP_PATH,
        publicDomain,
      );
      if (apexRedirect) {
        return buildApexHintRedirectResponse(apexRedirect, true);
      }
      if (account) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: buildLoginRedirectUrl(DEFAULT_APP_PATH),
            Vary: "Accept",
            "Cache-Control": "private, no-store",
          },
        });
      }
      return renderLandingResponse(c.req.raw);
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
        setupGuide: isPublicDomainHost(url.hostname, publicDomain)
          ? `https://${publicDomain}/setup.md`
          : `${url.origin}/setup.md`,
        getStarted: ["npx mcpfs-cli setup", `mcpfs add linear https://${EXAMPLE_MCP_DOMAIN}/mcp`],
        usage: 'import linear from "/Users/Shared/mcpfs/servers/linear"; await linear.listIssues();',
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
  const redirectLegacyAgents = () =>
    new Response(null, {
      status: 302,
      headers: {
        Location: DEFAULT_APP_PATH,
        "Cache-Control": "no-store",
      },
    });
  app.get("/agents", redirectLegacyAgents);
  app.get("/agents/", redirectLegacyAgents);
  app.get("/agents/*", redirectLegacyAgents);

  const redirectLegacyDevices = () =>
    new Response(null, {
      status: 302,
      headers: { Location: "/access", "Cache-Control": "no-store" },
    });
  app.get("/devices", redirectLegacyDevices);
  app.get("/devices/", redirectLegacyDevices);

  for (const spaPath of [
    "/mcp_servers",
    "/mcp_servers/",
    "/mcp_servers/*",
    "/oauth_apps",
    "/oauth_apps/",
    "/oauth_apps/*",
    "/skills",
    "/skills/",
    "/skills/*",
    "/workspaces",
    "/workspaces/",
    "/workspaces/*",
    "/w/*",
    "/access",
    "/access/",
    "/activity",
    "/activity/",
    "/activity/*",
    "/settings",
    "/settings/",
  ]) {
    app.get(spaPath, async (c) => {
      const url = c.get("reqUrl");
      extractTenantSubdomain(url.hostname, publicDomain);
      const apexRedirect = resolveApexAccountRedirectUrl(
        c.req.raw,
        url,
        `${url.pathname}${url.search}`,
        publicDomain,
      );
      if (apexRedirect) {
        return buildApexHintRedirectResponse(apexRedirect);
      }
      trackEvent(options?.analytics, { event: "app_page_view", routeTemplate: url.pathname });
      return serveSpaIndex(
        c.req.raw,
        url,
        options?.assets,
        "private, no-cache",
        authEnv.MCPFS_PUBLIC_DOMAIN,
      );
    });
  }

  for (const authSpaPath of ["/auth/login", "/auth/login/"]) {
    app.get(authSpaPath, async (c) => {
      const url = c.get("reqUrl");
      extractTenantSubdomain(url.hostname, publicDomain);
      trackEvent(options?.analytics, { event: "app_page_view", routeTemplate: "/auth/login" });
      const nextTarget =
        normalizeAppReturnTo(url.searchParams.get("next")) ?? DEFAULT_APP_PATH;
      const session = await resolveWebSessionForPage(
        c.req.raw,
        url,
        resolveAccountStub,
        nextTarget,
        publicDomain,
        authEnv,
        options,
      );
      if (session.authenticated) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: session.handoffRedirectUrl ?? nextTarget,
            "Cache-Control": "private, no-store",
          },
        });
      }
      const apexRedirect = resolveApexAccountRedirectUrl(
        c.req.raw,
        url,
        nextTarget,
        publicDomain,
      );
      if (apexRedirect) {
        return buildApexHintRedirectResponse(apexRedirect);
      }
      return serveSpaIndex(
        c.req.raw,
        url,
        options?.assets,
        "no-store",
        authEnv.MCPFS_PUBLIC_DOMAIN,
      );
    });
  }

  app.route("/", createOAuthRoutes());
  app.route("/", createMcpRoutes());
  app.route("/", createAuthRoutes());
  app.route("/", createCatalogRoutes());
  app.route("/", createApiRoutes());
  app.route("/", createEventsRoutes());
  app.route("/", createIncomingWebhookRoutes());
  app.route("/", createFilesRoutes());
  app.route("/", createAgentsRoutes());
  app.route("/", createProvidersRoutes());
  app.route("/", createOAuthAppsRoutes());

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

export function createMcpfsWorker<TEnv extends McpfsEnv = McpfsEnv>(
  workerOptions?: CreateMcpfsWorkerOptions,
): ExportedHandler<TEnv> {
  return {
    async fetch(request: Request, env: TEnv, ctx: ExecutionContext): Promise<Response> {
      const assets = extractAssetsFetcher(env);
      const cdn = extractCdnBucket(env);
      const loader = extractWorkerLoader(env);
      const flags = extractFlagship(env);
      const analytics = extractAnalytics(env);
      const waitlistEnv = extractKeystoneServiceEnv(env);
      const cache = resolveDefaultEdgeCache();
      const masterKey = extractMasterKey(env);

      return handleWorkerRequest(
        request,
        extractAuthEnv(env),
        (userId) => env.ACCOUNTS.getByName(userId),
        {
          resolveIdentityStub: (email) =>
            env.IDENTITIES.getByName(identityKeyForEmail(email)),
          ...(waitlistEnv
            ? {
                resolveWaitlistStub: () =>
                  createKeystoneWaitlist(new KeystoneTable(waitlistEnv, WAITLIST_TABLE)),
              }
            : {}),
          ...(flags ? { flags } : {}),
          ...(analytics ? { analytics } : {}),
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

function extractMasterKey(env: McpfsEnv): string | undefined {
  const raw: unknown = env;
  if (!isRecord(raw)) return undefined;
  return typeof raw.MCPFS_MASTER_KEY === "string" && raw.MCPFS_MASTER_KEY.trim() !== ""
    ? raw.MCPFS_MASTER_KEY.trim()
    : undefined;
}

function extractAssetsFetcher(env: McpfsEnv): AssetsFetcher | undefined {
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

function extractCdnBucket(env: McpfsEnv): CdnBucket | undefined {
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

function extractWorkerLoader(env: McpfsEnv): CodemodeLoader | undefined {
  const loaderBinding: WorkerLoader | undefined = env.LOADER;
  if (!loaderBinding || typeof loaderBinding.get !== "function") {
    return undefined;
  }
  return {
    get: (name, getCode) => loaderBinding.get(name, getCode),
  };
}

function extractKeystoneServiceEnv(env: McpfsEnv): KeystoneServiceEnv | undefined {
  const shard = env.KEYSTONE_SHARD;
  if (!shard || typeof shard.idFromName !== "function" || typeof shard.get !== "function") {
    return undefined;
  }
  const router = env.KEYSTONE_ROUTER;
  return {
    KEYSTONE_SHARD: shard,
    ...(router && typeof router.getByName === "function" ? { KEYSTONE_ROUTER: router } : {}),
  };
}

export type { WaitlistStub };

function extractFlagship(env: McpfsEnv): FlagshipEvaluator | undefined {
  const binding = env.FLAGS;
  if (
    !binding ||
    typeof binding.getBooleanValue !== "function" ||
    typeof binding.getNumberValue !== "function"
  ) {
    return undefined;
  }
  return {
    getBooleanValue: (key, fallback) => binding.getBooleanValue(key, fallback),
    getNumberValue: (key, fallback) => binding.getNumberValue(key, fallback),
  };
}

function extractAnalytics(env: McpfsEnv): AnalyticsDatasetLike | undefined {
  const binding = env.ANALYTICS;
  if (!binding || typeof binding.writeDataPoint !== "function") {
    return undefined;
  }
  return binding;
}

function extractEmailSender(env: McpfsEnv): EmailSender | undefined {
  const emailBinding: SendEmail | undefined = env.EMAIL;
  if (!emailBinding || typeof emailBinding.send !== "function") {
    return undefined;
  }
  return {
    send: (msg: AuthEmailMessage) => emailBinding.send(msg),
  };
}

function extractConnectorEnv(env: McpfsEnv): Readonly<Record<string, string | undefined>> {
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

function extractAuthEnv(env: McpfsEnv): ControlPlaneAuthEnv {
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
    MCPFS_PUBLIC_DOMAIN:
      typeof raw.MCPFS_PUBLIC_DOMAIN === "string" ? raw.MCPFS_PUBLIC_DOMAIN : undefined,
  };
}
