import { Hono } from "hono";
import {
  buildAuthorizationServerMetadataPayload,
  buildAuthorizeRedirectUrl,
  buildMcpCorsHeaders,
  buildOAuthCsrfCookie,
  buildProtectedResourceMetadataPayload,
  clearOAuthCsrfCookie,
  computePkceS256,
  constantTimeEqualStrings,
  generateOAuthCsrfToken,
  handleMcpCorsPreflight,
  hashOAuthAuthCode,
  OAUTH_CSRF_COOKIE_NAME,
  oauthJsonError,
  parseAuthorizeParams,
  parseOAuthAuthCode,
  parseTokenRequestBody,
  renderOAuthConsentHtml,
  renderOAuthErrorHtml,
  renderOAuthSignInHtml,
  sealOAuthClient,
  unsealOAuthClient,
  type RegisteredOAuthClient,
} from "../account/mcp-oauth-as.js";
import { extractSessionRequestMeta } from "../account/web-auth.js";
import { isLoopbackHost } from "../auth.js";
import { extractTenantSubdomain, isPublicDomainHost, resolvePublicDomain } from "../email-auth.js";
import {
  buildOAuthClientMetadataDocument,
  OAUTH_CLIENT_METADATA_PATH,
  readCookieValue,
} from "../mcp-oauth.js";
import { resolveMasterKeyMaterial } from "../secrets.js";
import { HttpError } from "../types.js";
import {
  readAuthenticatedWebCookie,
  readJsonBody,
  renderOAuthPage,
  unwrapDoResult,
  type McpfsAppEnv,
  type WorkerRuntimeOptions,
} from "./context.js";
import { servePublicCachedResponse } from "./edge-cache.js";

const WELL_KNOWN_CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=3600";

export function createOAuthRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.options("/mcp", () => handleMcpCorsPreflight());
  app.options("/.well-known/*", () => handleMcpCorsPreflight());
  app.options("/oauth/*", () => handleMcpCorsPreflight());

  const serveProtectedResource = (c: { req: { raw: Request }; get: (k: "reqUrl") => URL } & { get: (k: "runtimeOptions") => McpfsAppEnv["Variables"]["runtimeOptions"] }) => {
    const url = c.get("reqUrl");
    return servePublicCachedResponse({
      request: c.req.raw,
      cacheKeyUrl: `${url.origin}/.well-known/oauth-protected-resource`,
      cacheControl: WELL_KNOWN_CACHE_CONTROL,
      etagPrefix: "wk-prm",
      options: c.get("runtimeOptions"),
      extraHeaders: buildMcpCorsHeaders(),
      build: () => ({
        body: JSON.stringify(buildProtectedResourceMetadataPayload(url)),
        contentType: "application/json; charset=utf-8",
      }),
    });
  };

  const serveAuthServer = (c: { req: { raw: Request }; get: (k: "reqUrl") => URL } & { get: (k: "runtimeOptions") => McpfsAppEnv["Variables"]["runtimeOptions"] }) => {
    const url = c.get("reqUrl");
    return servePublicCachedResponse({
      request: c.req.raw,
      cacheKeyUrl: `${url.origin}/.well-known/oauth-authorization-server`,
      cacheControl: WELL_KNOWN_CACHE_CONTROL,
      etagPrefix: "wk-as",
      options: c.get("runtimeOptions"),
      extraHeaders: buildMcpCorsHeaders(),
      build: () => ({
        body: JSON.stringify(buildAuthorizationServerMetadataPayload(url)),
        contentType: "application/json; charset=utf-8",
      }),
    });
  };

  app.get("/.well-known/oauth-protected-resource", (c) => serveProtectedResource(c));
  app.get("/.well-known/oauth-protected-resource/mcp", (c) => serveProtectedResource(c));
  app.get("/.well-known/oauth-authorization-server", (c) => serveAuthServer(c));
  app.get("/.well-known/oauth-authorization-server/mcp", (c) => serveAuthServer(c));
  app.get("/.well-known/openid-configuration", (c) => serveAuthServer(c));

  app.on(["GET", "HEAD"], OAUTH_CLIENT_METADATA_PATH, (c) => {
    const url = c.get("reqUrl");
    return servePublicCachedResponse({
      request: c.req.raw,
      cacheKeyUrl: `${url.origin}${OAUTH_CLIENT_METADATA_PATH}`,
      cacheControl: WELL_KNOWN_CACHE_CONTROL,
      etagPrefix: "oauth-cimd",
      options: c.get("runtimeOptions"),
      extraHeaders: {
        ...buildMcpCorsHeaders(),
        "X-Content-Type-Options": "nosniff",
      },
      build: () => ({
        body: JSON.stringify(buildOAuthClientMetadataDocument(url.origin)),
        contentType: "application/json; charset=utf-8",
      }),
    });
  });

  const lookupOAuthClient = async (
    clientId: string,
    url: URL,
    options: WorkerRuntimeOptions | undefined,
  ): Promise<RegisteredOAuthClient | null> => {
    if (clientId.startsWith("mcpfs_c1_")) {
      const masterKey = resolveMasterKeyMaterial(options?.masterKey, url.hostname);
      const sealed = await unsealOAuthClient(clientId, masterKey);
      if (sealed) {
        return sealed;
      }
    }
    if (options?.resolveDirectoryStub) {
      return options.resolveDirectoryStub().getOAuthClient(clientId);
    }
    return null;
  };

  app.post("/oauth/register", async (c) => {
    try {
      const url = c.get("reqUrl");
      const options = c.get("runtimeOptions");
      const body = await readJsonBody(c.req.raw);
      const canSealStateless = Boolean(options?.masterKey) || isLoopbackHost(url.hostname);
      const registered = canSealStateless
        ? await sealOAuthClient(body, resolveMasterKeyMaterial(options?.masterKey, url.hostname))
        : options?.resolveDirectoryStub
          ? unwrapDoResult(await options.resolveDirectoryStub().registerOAuthClient(body))
          : await sealOAuthClient(body, resolveMasterKeyMaterial(options?.masterKey, url.hostname));
      return Response.json(
        {
          client_id: registered.clientId,
          client_name: registered.clientName,
          redirect_uris: registered.redirectUris,
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code"],
          response_types: ["code"],
        },
        {
          status: 201,
          headers: {
            "Cache-Control": "no-store",
            ...buildMcpCorsHeaders(),
          },
        },
      );
    } catch (err) {
      if (err instanceof HttpError) {
        return oauthJsonError(err.status, err.errorCode ?? "invalid_client_metadata", err.message);
      }
      throw err;
    }
  });

  app.get("/oauth/authorize", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");

    let params;
    try {
      params = parseAuthorizeParams(url.searchParams);
    } catch (err) {
      const msg = err instanceof HttpError ? err.message : "Invalid authorization request";
      return renderOAuthPage(
        400,
        renderOAuthErrorHtml("Invalid authorization request", msg),
        undefined,
        c.req.raw,
      );
    }

    const client = await lookupOAuthClient(params.clientId, url, options);
    if (!client || !client.redirectUris.includes(params.redirectUri)) {
      return renderOAuthPage(
        400,
        renderOAuthErrorHtml(
          "Unregistered MCP client",
          "The client_id or redirect_uri is not registered. Please retry from your MCP client.",
        ),
        undefined,
        c.req.raw,
      );
    }

    const authEnv = c.get("authEnv");
    const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);
    const auth = await readAuthenticatedWebCookie(
      c.req.raw,
      url,
      resolveAccountStub,
      publicDomain,
      authEnv,
      c.get("runtimeOptions"),
    );
    if (!auth) {
      const html = renderOAuthSignInHtml({
        client,
        returnTo: `${url.pathname}${url.search}`,
        tenantSubdomain: extractTenantSubdomain(url.hostname, publicDomain),
        publicDomain: isPublicDomainHost(url.hostname, publicDomain) ? publicDomain : null,
      });
      return renderOAuthPage(200, html, undefined, c.req.raw);
    }

    const { servers } = await auth.stub.listServers();
    const csrfToken = generateOAuthCsrfToken();
    const isHttps = url.protocol === "https:";
    const html = renderOAuthConsentHtml({
      username: auth.userId,
      client,
      params,
      servers,
      csrfToken,
    });
    return renderOAuthPage(
      200,
      html,
      { "Set-Cookie": buildOAuthCsrfCookie(csrfToken, isHttps) },
      c.req.raw,
    );
  });

  app.post("/oauth/authorize", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");

    const origin = c.req.raw.headers.get("Origin")?.trim();
    if (origin && origin !== url.origin) {
      return renderOAuthPage(
        403,
        renderOAuthErrorHtml("Forbidden", "Cross-origin consent submission blocked."),
      );
    }

    const form = new URLSearchParams(await c.req.raw.text());
    const formCsrf = form.get("csrf")?.trim() ?? "";
    const cookieCsrf =
      readCookieValue(c.req.raw.headers.get("Cookie"), OAUTH_CSRF_COOKIE_NAME) ?? "";
    if (!formCsrf || !cookieCsrf || !constantTimeEqualStrings(formCsrf, cookieCsrf)) {
      return renderOAuthPage(
        403,
        renderOAuthErrorHtml("Session expired", "Consent CSRF check failed. Go back and retry."),
      );
    }

    let params;
    try {
      params = parseAuthorizeParams(form);
    } catch (err) {
      const msg = err instanceof HttpError ? err.message : "Invalid authorization parameters";
      return renderOAuthPage(400, renderOAuthErrorHtml("Invalid request", msg));
    }

    const client = await lookupOAuthClient(params.clientId, url, options);
    if (!client || !client.redirectUris.includes(params.redirectUri)) {
      return renderOAuthPage(
        400,
        renderOAuthErrorHtml(
          "Unregistered client",
          "The client_id or redirect_uri is not registered.",
        ),
      );
    }

    const authEnv = c.get("authEnv");
    const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);
    const auth = await readAuthenticatedWebCookie(
      c.req.raw,
      url,
      resolveAccountStub,
      publicDomain,
      authEnv,
      c.get("runtimeOptions"),
    );
    if (!auth) {
      return renderOAuthPage(
        401,
        renderOAuthErrorHtml(
          "Sign in required",
          "Your browser session expired. Please sign in again.",
        ),
      );
    }

    const isHttps = url.protocol === "https:";
    const clearCsrf = clearOAuthCsrfCookie(isHttps);
    const decision = form.get("decision")?.trim() ?? "deny";

    if (decision !== "approve") {
      const target = buildAuthorizeRedirectUrl(params.redirectUri, {
        error: "access_denied",
        error_description: "User denied access",
        state: params.state,
      });
      return new Response(null, {
        status: 302,
        headers: {
          Location: target,
          "Set-Cookie": clearCsrf,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      });
    }

    const scopeMode = form.get("scope_mode")?.trim() ?? "all";
    let allowedServers: readonly string[] | undefined;
    if (scopeMode === "selected") {
      const chosen = form
        .getAll("server")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (chosen.length === 0) {
        return renderOAuthPage(
          400,
          renderOAuthErrorHtml(
            "Select at least one server",
            "Pick at least one server or choose All servers.",
          ),
        );
      }
      allowedServers = chosen;
    }

    const minted = unwrapDoResult(
      await auth.stub.mcpOAuthCode(auth.userId, {
        mode: "create",
        clientId: client.clientId,
        clientName: client.clientName,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        ...(allowedServers !== undefined ? { allowedServers } : {}),
      }),
    );
    if (!("code" in minted)) {
      throw new HttpError(500, "Unexpected OAuth authorization code result");
    }

    const target = buildAuthorizeRedirectUrl(params.redirectUri, {
      code: minted.code,
      state: params.state,
    });
    return new Response(null, {
      status: 302,
      headers: {
        Location: target,
        "Set-Cookie": clearCsrf,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  });

  app.post("/oauth/token", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    try {
      const input = await parseTokenRequestBody(c.req.raw);
      const parsedCode = parseOAuthAuthCode(input.code);
      if (!parsedCode) {
        return oauthJsonError(
          400,
          "invalid_grant",
          "Authorization code is invalid, expired, or already used",
        );
      }
      const authEnv = c.get("authEnv");
      const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);
      const tenant = extractTenantSubdomain(url.hostname, publicDomain);
      if (tenant !== null && tenant !== parsedCode.userId) {
        return oauthJsonError(
          400,
          "invalid_grant",
          "Authorization code does not belong to this account",
        );
      }
      const [codeHash, computedChallenge] = await Promise.all([
        hashOAuthAuthCode(parsedCode.fullCode),
        computePkceS256(input.codeVerifier),
      ]);
      const stub = resolveAccountStub(parsedCode.userId);
      const meta = extractSessionRequestMeta(c.req.raw);
      const exchanged = unwrapDoResult(
        await stub.mcpOAuthCode(parsedCode.userId, {
          mode: "exchange",
          codeHash,
          clientId: input.clientId,
          redirectUri: input.redirectUri,
          computedChallenge,
          meta,
        }),
      );
      if (!("accessToken" in exchanged)) {
        return oauthJsonError(500, "server_error", "Unexpected OAuth token exchange result");
      }
      return Response.json(
        {
          access_token: exchanged.accessToken,
          token_type: "Bearer",
          expires_in: exchanged.expiresIn,
          scope: "mcp",
        },
        {
          status: 200,
          headers: {
            "Cache-Control": "no-store",
            Pragma: "no-cache",
            ...buildMcpCorsHeaders(),
          },
        },
      );
    } catch (err) {
      if (err instanceof HttpError) {
        return oauthJsonError(err.status, err.errorCode ?? "invalid_grant", err.message);
      }
      throw err;
    }
  });

  return app;
}
