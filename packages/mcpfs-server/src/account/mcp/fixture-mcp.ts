import { base64Encode } from "../../secrets.js";
import { isRecord, type McpTool } from "../../types.js";

const EXPECTED_SECRET = "fixture-upstream-secret-do-not-leak";
export const FIXTURE_OAUTH_ACCESS_TOKEN = "fixture-oauth-access-token-secret-v1";
export const FIXTURE_OAUTH_REFRESH_TOKEN = "fixture-oauth-refresh-token-secret-v1";
const encoder = new TextEncoder();

function getTools(version: string): McpTool[] {
  return [
    {
      name: "echo",
      description:
        version === "2"
          ? "Echo a message back with optional uppercase formatting (v2)."
          : "Echo a message back from the upstream MCP server.",
      inputSchema: {
        type: "object",
        properties: {
          message: { type: "string", description: "Message to echo back" },
          ...(version === "2"
            ? { uppercase: { type: "boolean", description: "Return message in UPPERCASE" } }
            : {}),
        },
        required: ["message"],
      },
    },
    {
      name: "add_numbers",
      description: "Add two numbers and return structured JSON output.",
      inputSchema: {
        type: "object",
        properties: {
          a: { type: "number", description: "First addend" },
          b: { type: "number", description: "Second addend" },
        },
        required: ["a", "b"],
      },
    },
    {
      name: "reflect_auth",
      description:
        "Reflect the Authorization header received by upstream (used to verify Varlock runtime secret redaction).",
      inputSchema: {
        type: "object",
        properties: {
          asError: {
            type: "boolean",
            description: "When true, fail with a JSON-RPC error containing the received secret.",
          },
        },
      },
    },
  ];
}

/**
 * Built-in Streamable HTTP MCP server for local testing of tool discovery,
 * upstream auth isolation, Varlock runtime secret redaction, and schema-diff
 * commits (?v=2).
 */
export async function handleFixtureMcp(request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const url = new URL(request.url);
  const version = url.searchParams.get("v") ?? "1";
  const authMode = url.searchParams.get("auth") ?? "";
  const authHeader = request.headers.get("Authorization") ?? "";

  if (authMode === "required" && authHeader !== `Bearer ${EXPECTED_SECRET}`) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized upstream call" } },
      { status: 401 },
    );
  }

  if (authMode === "oauth" && authHeader !== `Bearer ${FIXTURE_OAUTH_ACCESS_TOKEN}`) {
    const noDcr = url.searchParams.get("no_dcr") === "1";
    const metaUrl = `${url.origin}/_fixture/oauth/resource-metadata${noDcr ? "?no_dcr=1" : ""}`;
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32001, message: "OAuth sign-in required" } },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="${metaUrl}"`,
        },
      },
    );
  }

  const rawBody: unknown = await request.json();
  const body = isRecord(rawBody) ? rawBody : {};
  const id = typeof body.id === "string" || typeof body.id === "number" ? body.id : null;
  const method = typeof body.method === "string" ? body.method : "";
  const params = isRecord(body.params) ? body.params : {};

  if (method === "notifications/initialized") {
    return new Response(null, { status: 202 });
  }

  const ok = (result: unknown) =>
    Response.json(
      { jsonrpc: "2.0", id, result },
      { headers: { "Mcp-Session-Id": "fixture-session-1" } },
    );

  const err = (code: number, message: string) =>
    Response.json({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: "2025-03-26",
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: { name: "mcpfs-fixture", version },
      });

    case "tools/list":
      return ok({ tools: getTools(version) });

    case "tools/call": {
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = isRecord(params.arguments) ? params.arguments : {};
      if (toolName === "echo") {
        const msg = typeof args.message === "string" ? args.message : String(args.message ?? "");
        const formatted = args.uppercase === true ? msg.toUpperCase() : msg;
        return ok({
          content: [{ type: "text", text: `fixture(v${version}): ${formatted}` }],
        });
      }
      if (toolName === "add_numbers") {
        const a = Number(args.a);
        const b = Number(args.b);
        if (Number.isNaN(a) || Number.isNaN(b)) {
          return ok({
            isError: true,
            content: [{ type: "text", text: "a and b must be numbers" }],
          });
        }
        return ok({
          content: [{ type: "text", text: String(a + b) }],
          structuredContent: { a, b, sum: a + b },
        });
      }
      if (toolName === "reflect_auth") {
        const bareToken = authHeader.replace(/^Bearer\s+/i, "");
        const encoded = bareToken ? base64Encode(encoder.encode(bareToken)) : "";
        if (args.asError === true) {
          return err(-32050, `Upstream failed while using ${authHeader} (b64=${encoded})`);
        }
        return ok({
          content: [
            {
              type: "text",
              text: `received=${authHeader} bare=${bareToken} b64=${encoded}`,
            },
          ],
          structuredContent: {
            received: authHeader,
            bare: bareToken,
            base64: encoded,
            safeTag: "short-ok",
          },
        });
      }
      return err(-32602, `Unknown tool: ${toolName}`);
    }

    default:
      return err(-32601, `Method not found: ${method}`);
  }
}

/**
 * Built-in OAuth 2.1 fixture endpoints (only reachable when fixture mode is enabled)
 * for end-to-end testing of RFC 9728/8414 discovery, RFC 7591 DCR, PKCE S256,
 * sealed flow cookies, and token refresh against real `cf dev`.
 */
export async function handleFixtureOAuth(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const noDcr = url.searchParams.get("no_dcr") === "1";

  if (url.pathname === "/_fixture/oauth/resource-metadata" && request.method === "GET") {
    return Response.json({
      resource: `${url.origin}/_fixture/mcp?auth=oauth`,
      authorization_servers: [`${url.origin}/_fixture/oauth${noDcr ? "/no-dcr" : ""}`],
      scopes_supported: ["mcp:read", "mcp:write"],
    });
  }

  if (
    (url.pathname === "/.well-known/oauth-authorization-server/_fixture/oauth" ||
      url.pathname === "/.well-known/oauth-authorization-server/_fixture/oauth/no-dcr") &&
    request.method === "GET"
  ) {
    const disableDcr = url.pathname.endsWith("/no-dcr");
    return Response.json({
      issuer: `${url.origin}/_fixture/oauth`,
      authorization_endpoint: `${url.origin}/_fixture/oauth/authorize`,
      token_endpoint: `${url.origin}/_fixture/oauth/token`,
      ...(disableDcr ? {} : { registration_endpoint: `${url.origin}/_fixture/oauth/register` }),
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
    });
  }

  if (url.pathname === "/_fixture/oauth/register" && request.method === "POST") {
    const raw: unknown = await request.json().catch(() => ({}));
    const body = isRecord(raw) ? raw : {};
    return Response.json(
      {
        client_id: "fixture-dcr-client-1",
        client_name: typeof body.client_name === "string" ? body.client_name : "mcpfs",
      },
      { status: 201 },
    );
  }

  if (url.pathname === "/_fixture/oauth/token" && request.method === "POST") {
    const rawText = await request.text();
    const form = new URLSearchParams(rawText);
    const grantType = form.get("grant_type") ?? "";
    if (grantType === "authorization_code") {
      if (form.get("code") === "bad-code") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({
        access_token: FIXTURE_OAUTH_ACCESS_TOKEN,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: FIXTURE_OAUTH_REFRESH_TOKEN,
      });
    }
    if (grantType === "refresh_token") {
      if (form.get("refresh_token") !== FIXTURE_OAUTH_REFRESH_TOKEN) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({
        access_token: FIXTURE_OAUTH_ACCESS_TOKEN,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: FIXTURE_OAUTH_REFRESH_TOKEN,
      });
    }
    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }

  return new Response("Not Found", { status: 404 });
}

export const FIXTURE_EXPECTED_SECRET = EXPECTED_SECRET;
