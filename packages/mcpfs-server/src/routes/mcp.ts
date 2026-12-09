import { Hono } from "hono";
import {
  buildMcpCorsHeaders,
  buildMcpWwwAuthenticateHeader,
  renderMcpEndpointHtml,
  withMcpCors,
} from "../account/mcp-oauth-as";
import { handleSelfMcpRequest } from "../account/mcp-self";
import { extractTenantSubdomain } from "../email-auth";
import { HttpError } from "../types";
import {
  authenticateDeviceToken,
  renderOAuthPage,
  type McpfsAppEnv,
} from "./context";

async function handleMcpEndpoint(
  request: Request,
  url: URL,
  resolveAccountStub: McpfsAppEnv["Variables"]["resolveAccountStub"],
  runtimeOptions: McpfsAppEnv["Variables"]["runtimeOptions"],
): Promise<Response> {
  if (request.method === "GET") {
    const accept = request.headers.get("Accept")?.toLowerCase() ?? "";
    const hasAuth = Boolean(request.headers.get("Authorization")?.trim());
    if (!hasAuth && accept.includes("text/html")) {
      const account = extractTenantSubdomain(url.hostname);
      const html = renderMcpEndpointHtml({
        endpointUrl: `${url.origin}/mcp`,
        account,
      });
      return renderOAuthPage(200, html, {
        Vary: "Accept",
        "Cache-Control": "private, no-cache",
      });
    }
  }
  try {
    const auth = await authenticateDeviceToken(request, url, resolveAccountStub);
    if (request.method !== "POST") {
      return Response.json(
        { error: "Method Not Allowed", allow: ["POST"] },
        {
          status: 405,
          headers: { Allow: "POST", ...buildMcpCorsHeaders() },
        },
      );
    }
    return withMcpCors(await handleSelfMcpRequest(request, url, auth, runtimeOptions?.loader));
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
    ),
  );

  return app;
}
