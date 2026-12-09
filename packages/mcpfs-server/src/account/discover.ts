import { isFixtureEnabled, type ControlPlaneAuthEnv } from "../auth.js";
import { listConnectorMcpTools } from "../connectors/registry.js";
import { parseConnectorConfigJson } from "../connectors/types.js";
import { handleFixtureMcp, handleFixtureOAuth } from "./mcp/fixture-mcp.js";
import { McpHttpClient, type FetchLike } from "../mcp-client.js";
import type { DiscoveredServer, UpstreamServerConfig } from "../types.js";

export function createOAuthFetch(
  selfOrigin: string,
  authEnv: ControlPlaneAuthEnv = {},
): FetchLike {
  const selfUrl = new URL(selfOrigin);
  const fixtureOn = isFixtureEnabled(selfUrl, authEnv);
  return (input, init) => {
    const reqUrl = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    if (
      fixtureOn &&
      reqUrl.origin === selfUrl.origin &&
      (reqUrl.pathname.startsWith("/_fixture/oauth/") ||
        reqUrl.pathname.startsWith("/.well-known/oauth-authorization-server/_fixture/oauth"))
    ) {
      return handleFixtureOAuth(new Request(input, init));
    }
    return fetch(input, init);
  };
}

export function createUpstreamClient(
  server: UpstreamServerConfig,
  selfOrigin: string,
  authEnv: ControlPlaneAuthEnv = {},
): McpHttpClient {
  const targetUrl = new URL(server.url);
  const selfUrl = new URL(selfOrigin);
  // Route self-hosted /_fixture/mcp in-process only when the fixture is enabled.
  const useInProcessFixture =
    isFixtureEnabled(selfUrl, authEnv) &&
    targetUrl.origin === selfUrl.origin &&
    targetUrl.pathname === "/_fixture/mcp";
  const fetchImpl: FetchLike = useInProcessFixture
    ? (input, init) => handleFixtureMcp(new Request(input, init))
    : (input, init) => fetch(input, init);
  return new McpHttpClient(server.url, server.headers ?? {}, fetchImpl);
}

export async function discoverAllServers(
  servers: readonly UpstreamServerConfig[],
  selfOrigin: string,
  authEnv: ControlPlaneAuthEnv = {},
): Promise<DiscoveredServer[]> {
  return Promise.all(
    servers.map(async (srv) => {
      if (srv.kind === "oauth_api" || srv.kind === "apikey_api") {
        const config = parseConnectorConfigJson(srv.connectorConfigJson ?? null);
        return {
          name: srv.name,
          url: srv.url,
          tools: config ? listConnectorMcpTools(config) : [],
        };
      }
      const client = createUpstreamClient(srv, selfOrigin, authEnv);
      const tools = await client.listTools();
      return {
        name: srv.name,
        url: srv.url,
        tools,
      };
    }),
  );
}
