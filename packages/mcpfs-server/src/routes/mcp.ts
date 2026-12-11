import { Hono } from "hono";
import {
  buildMcpCorsHeaders,
  buildMcpWwwAuthenticateHeader,
  renderMcpEndpointHtml,
  withMcpCors,
} from "../account/mcp-oauth-as.js";
import { handleSelfMcpRequest } from "../account/mcp-self.js";
import { extractTenantSubdomain, resolvePublicDomain } from "../email-auth.js";
import { HttpError } from "../types.js";
import {
  authenticateDeviceToken,
  type McpfsAppEnv,
} from "./context.js";
import { servePublicCachedResponse } from "./edge-cache.js";

const MCP_HTML_CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=3600";
const MCP_HTML_CSP =
  "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'";

async function handleMcpEndpoint(
  request: Request,
  url: URL,
  resolveAccountStub: McpfsAppEnv["Variables"]["resolveAccountStub"],
  runtimeOptions: McpfsAppEnv["Variables"]["runtimeOptions"],
  publicDomain: string,
): Promise<Response> {
  if (request.method === "GET") {
    const accept = request.headers.get("Accept")?.toLowerCase() ?? "";
    const hasAuth = Boolean(request.headers.get("Authorization")?.trim());
    if (!hasAuth && accept.includes("text/html")) {
      const account = extractTenantSubdomain(url.hostname, publicDomain);
      return servePublicCachedResponse({
        request,
        cacheKeyUrl: `${url.origin}/mcp?accept=html`,
        cacheControl: MCP_HTML_CACHE_CONTROL,
        etagPrefix: "mcp-html",
        options: runtimeOptions,
        extraHeaders: {
          Vary: "Accept",
          "Content-Security-Policy": MCP_HTML_CSP,
        },
        build: () => ({
          body: renderMcpEndpointHtml({
            endpointUrl: `${url.origin}/mcp`,
            account,
          }),
          contentType: "text/html; charset=utf-8",
        }),
      });
    }
  }
  try {
    const auth = await authenticateDeviceToken(request, url, resolveAccountStub, publicDomain);
    if (request.method !== "POST") {
      return Response.json(
        { error: "Method Not Allowed", allow: ["POST"] },
        {
          status: 405,
          headers: { Allow: "POST", ...buildMcpCorsHeaders() },
        },
      );
    }
    return withMcpCors(
      await handleSelfMcpRequest(
        request,
        url,
        auth,
        runtimeOptions?.loader,
        runtimeOptions?.analytics,
      ),
    );
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) {
      return Response.json(
        {
          error: "authentication_required",
          error_description: `Authenticate via MCP OAuth 2.1 using resource_metadata, or sign in at ${url.origin}/auth/login.`,
          resource_metadata: `${url.origin}/.well-known/oauth-protected-resource/mcp`,
          authorization_server: `${url.origin}/.well-known/oauth-authorization-server`,
          login_url: `${url.origin}/auth/login`,
        },
        {
          status: 401,
          headers: {
            "WWW-Authenticate": buildMcpWwwAuthenticateHeader(url.origin),
            Vary: "Accept",
            ...buildMcpCorsHeaders(),
          },
        },
      );
    }
    throw err;
  }
}

export function createMcpRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.on(["GET", "POST", "DELETE"], "/mcp", (c) =>
    handleMcpEndpoint(
      c.req.raw,
      c.get("reqUrl"),
      c.get("resolveAccountStub"),
      c.get("runtimeOptions"),
      resolvePublicDomain(c.get("authEnv").MCPFS_PUBLIC_DOMAIN),
    ),
  );

  return app;
}
