import { isFixtureEnabled, type ControlPlaneAuthEnv } from "./auth";
import { handleFixtureMcp } from "./fixture-mcp";
import { McpHttpClient, type FetchLike } from "./mcp-client";
import type { DiscoveredServer, UpstreamServerConfig } from "./types";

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
