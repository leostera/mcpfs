import { isFixtureEnabled, type ControlPlaneAuthEnv } from "./auth";
import { handleFixtureMcp } from "./fixture-mcp";
import { McpHttpClient, type FetchLike } from "./mcp-client";
import type { DiscoveredServer, MaterializedResource, UpstreamServerConfig } from "./types";

const encoder = new TextEncoder();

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
      const [tools, listedResources, resourceTemplates] = await Promise.all([
        client.listTools(),
        client.listResources(),
        client.listResourceTemplates(),
      ]);

      const byUri = new Map(listedResources.map((r) => [r.uri, r]));
      for (const explicitUri of srv.resources) {
        if (!byUri.has(explicitUri)) {
          byUri.set(explicitUri, { uri: explicitUri, name: explicitUri });
        }
      }

      const staticSet = new Set(srv.staticResources);
      const resources = [...byUri.values()];

      const materialized: MaterializedResource[] = await Promise.all(
        resources.map(async (resource): Promise<MaterializedResource> => {
          const isSkill = resource.uri.startsWith("skill://");
          const shouldSnapshot = isSkill || srv.resourceMode === "static" || staticSet.has(resource.uri);

          if (!shouldSnapshot) {
            return {
              resource,
              mode: "dynamic",
              mimeType: resource.mimeType,
            };
          }

          const contents = await client.readResource(resource.uri);
          return {
            resource,
            mode: "static",
            content: encodeResourceContents(contents),
            mimeType: contents[0]?.mimeType ?? resource.mimeType,
          };
        }),
      );

      return {
        name: srv.name,
        url: srv.url,
        tools,
        resources: materialized,
        resourceTemplates,
      };
    }),
  );
}

function encodeResourceContents(
  contents: readonly { text?: string; blob?: string; mimeType?: string; uri: string }[],
): Uint8Array {
  const first = contents[0];
  if (contents.length === 1 && first !== undefined) {
    if (typeof first.text === "string") {
      return encoder.encode(first.text);
    }
    if (typeof first.blob === "string") {
      const cleaned = first.blob.replace(/\s+/g, "");
      let bin: string;
      try {
        bin = atob(cleaned);
      } catch {
        throw new Error(`Invalid base64 blob in MCP resource "${first.uri}"`);
      }
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
  }
  return encoder.encode(JSON.stringify(contents, null, 2) + "\n");
}
