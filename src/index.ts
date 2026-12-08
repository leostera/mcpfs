import { pushProjectionToArtifacts, stripTokenExpiry } from "./artifacts-sync";
import { McpfsBundleDO } from "./bundle-do";
import { handleFixtureMcp } from "./fixture-mcp";
import { McpHttpClient, type FetchLike } from "./mcp-client";
import { projectBundle } from "./projector";
import {
  HttpError,
  parseBundleConfigInput,
  parseValidName,
  type BundleConfig,
  type DiscoveredServer,
  type MaterializedResource,
  type SyncRecord,
  type UpstreamServerConfig,
} from "./types";

export { McpfsBundleDO };

const encoder = new TextEncoder();

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);

      // Local test fixture MCP server
      if (url.pathname === "/_fixture/mcp") {
        return handleFixtureMcp(request);
      }

      if (url.pathname === "/health") {
        return Response.json({ ok: true, service: "mcpfs-artifacts" });
      }

      if (url.pathname === "/api/whoami" && request.method === "GET") {
        const cfEmail = request.headers.get("Cf-Access-Authenticated-User-Email");
        const hasAccessJwt = Boolean(request.headers.get("Cf-Access-Jwt-Assertion"));
        const isLocal = url.hostname === "127.0.0.1" || url.hostname === "localhost";
        return Response.json({
          ok: true,
          service: "mcpfs-artifacts",
          authMode: cfEmail || hasAccessJwt ? "cloudflare-access" : isLocal ? "local-dev" : "bearer",
          user: cfEmail ?? (isLocal ? "local-dev" : "authenticated"),
        });
      }

      // Control plane: /api/bundles/:bundle[/:action]
      const apiMatch = /^\/api\/bundles\/([^/]+)(?:\/(sync|tokens))?$/.exec(url.pathname);
      if (apiMatch) {
        const bundle = parseValidName(decodeURIComponent(apiMatch[1]!), "bundle name");
        const action = apiMatch[2];
        const stub = getBundleStub(env, bundle);

        if (!action && request.method === "PUT") {
          const body = await readJsonBody(request);
          const config = parseBundleConfigInput(bundle, body);
          await stub.setConfig(config);
          return Response.json({
            bundle: config.bundle,
            servers: redactServers(config.servers),
            updatedAt: config.updatedAt,
          });
        }

        if (!action && request.method === "GET") {
          const [config, lastSync] = await Promise.all([stub.getConfig(), stub.getLastSync()]);
          if (!config) throw new HttpError(404, `Bundle "${bundle}" is not configured`);
          return Response.json({
            bundle: config.bundle,
            servers: redactServers(config.servers),
            updatedAt: config.updatedAt,
            lastSync,
          });
        }

        if (action === "sync" && request.method === "POST") {
          const config = await stub.getConfig();
          if (!config) throw new HttpError(404, `Bundle "${bundle}" is not configured`);

          const gatewayOrigin = url.origin;
          const discovered = await discoverAllServers(config.servers, gatewayOrigin);
          const projection = projectBundle({
            bundle,
            gatewayUrl: gatewayOrigin,
            servers: discovered,
          });

          const repoName = `mcpfs-${bundle}`;
          const pushResult = await pushProjectionToArtifacts({
            artifacts: env.ARTIFACTS,
            repoName,
            description: `mcpfs bundle "${bundle}" (${discovered.map((s) => s.name).join(", ")})`,
            files: projection.files,
            commitMessage: `sync(${bundle}): ${projection.summary.tools} tools, ${projection.summary.staticResources + projection.summary.dynamicResources} resources, ${projection.summary.resourceTemplates} templates, ${projection.summary.skills} skills`,
          });

          const syncRecord: SyncRecord = {
            repo: pushResult.repo,
            remote: pushResult.remote,
            commit: pushResult.commit,
            changed: pushResult.changed,
            syncedAt: new Date().toISOString(),
            summary: projection.summary,
          };
          await stub.setLastSync(syncRecord);

          // Mint convenience read-only Git token + gateway token for quick local testing.
          using repoHandle = await env.ARTIFACTS.get(repoName);
          const cloneToken = await repoHandle.createToken("read", 3600);
          const gatewayToken = await stub.mintGatewayToken(3600);

          return Response.json({
            ...syncRecord,
            cloneToken: stripTokenExpiry(cloneToken.plaintext),
            cloneTokenRaw: cloneToken.plaintext,
            gatewayToken: gatewayToken.token,
            gatewayTokenExpiresAt: gatewayToken.expiresAt,
          });
        }

        if (action === "tokens" && request.method === "POST") {
          const lastSync = await stub.getLastSync();
          if (!lastSync) throw new HttpError(404, `Bundle "${bundle}" has not been synced yet`);
          using repoHandle = await env.ARTIFACTS.get(lastSync.repo);
          const cloneToken = await repoHandle.createToken("read", 3600);
          const gatewayToken = await stub.mintGatewayToken(3600);
          return Response.json({
            repo: lastSync.repo,
            remote: lastSync.remote,
            cloneToken: stripTokenExpiry(cloneToken.plaintext),
            cloneTokenRaw: cloneToken.plaintext,
            gatewayToken: gatewayToken.token,
            gatewayTokenExpiresAt: gatewayToken.expiresAt,
          });
        }

        throw new HttpError(405, `Unsupported method ${request.method} on ${url.pathname}`);
      }

      // Execution plane (Gateway): /gw/:bundle/(tools/call | resources/read)
      const gwMatch = /^\/gw\/([^/]+)\/(tools\/call|resources\/read)$/.exec(url.pathname);
      if (gwMatch && request.method === "POST") {
        const bundle = parseValidName(decodeURIComponent(gwMatch[1]!), "bundle name");
        const operation = gwMatch[2]!;
        const stub = getBundleStub(env, bundle);

        const token = extractBearerToken(request);
        if (!token || !(await stub.verifyGatewayToken(token))) {
          throw new HttpError(401, "Invalid or expired mcpfs gateway token");
        }

        const config = await stub.getConfig();
        if (!config) throw new HttpError(404, `Bundle "${bundle}" is not configured`);

        const body = (await readJsonBody(request)) as Record<string, unknown>;
        const serverName = typeof body.server === "string" ? body.server : "";
        const server = config.servers.find((s) => s.name === serverName);
        if (!server) {
          throw new HttpError(404, `Unknown MCP server "${serverName}" in bundle "${bundle}"`);
        }

        const client = createUpstreamClient(server, url.origin);

        if (operation === "tools/call") {
          const toolName = typeof body.tool === "string" ? body.tool : "";
          if (!toolName) throw new HttpError(400, "Missing 'tool' field");
          const args =
            typeof body.arguments === "object" && body.arguments !== null && !Array.isArray(body.arguments)
              ? (body.arguments as Record<string, unknown>)
              : {};
          const result = await client.callTool(toolName, args);
          return Response.json(result);
        }

        const uri = typeof body.uri === "string" ? body.uri : "";
        if (!uri) throw new HttpError(400, "Missing 'uri' field");
        const contents = await client.readResource(uri);
        return Response.json({ contents });
      }

      return Response.json(
        {
          service: "mcpfs-artifacts",
          routes: {
            configure: "PUT /api/bundles/:bundle",
            inspect: "GET /api/bundles/:bundle",
            sync: "POST /api/bundles/:bundle/sync",
            tokens: "POST /api/bundles/:bundle/tokens",
            callTool: "POST /gw/:bundle/tools/call",
            readResource: "POST /gw/:bundle/resources/read",
            fixtureMcp: "POST /_fixture/mcp",
          },
        },
        { status: 404 },
      );
    } catch (err) {
      if (err instanceof HttpError) {
        return Response.json(
          { error: err.message, ...(err.details !== undefined ? { details: err.details } : {}) },
          { status: err.status },
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return Response.json({ error: message }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

function getBundleStub(env: Env, bundle: string): DurableObjectStub<McpfsBundleDO> {
  const id = env.BUNDLES.idFromName(bundle);
  return env.BUNDLES.get(id) as DurableObjectStub<McpfsBundleDO>;
}

function createUpstreamClient(server: UpstreamServerConfig, selfOrigin: string): McpHttpClient {
  const targetUrl = new URL(server.url);
  const selfUrl = new URL(selfOrigin);
  // Route self-hosted /_fixture/mcp directly in-process to avoid loopback re-entry in workerd.
  const fetchImpl: FetchLike =
    targetUrl.origin === selfUrl.origin && targetUrl.pathname === "/_fixture/mcp"
      ? (input, init) => handleFixtureMcp(new Request(input, init))
      : (input, init) => fetch(input, init);
  return new McpHttpClient(server.url, server.headers ?? {}, fetchImpl);
}

async function discoverAllServers(
  servers: readonly UpstreamServerConfig[],
  selfOrigin: string,
): Promise<DiscoveredServer[]> {
  return Promise.all(
    servers.map(async (srv) => {
      const client = createUpstreamClient(srv, selfOrigin);
      const [tools, listedResources, resourceTemplates] = await Promise.all([
        client.listTools(),
        client.listResources(),
        client.listResourceTemplates(),
      ]);

      // Merge explicit registered resources if not already in resources/list
      const byUri = new Map(listedResources.map((r) => [r.uri, r]));
      for (const explicitUri of srv.resources) {
        if (!byUri.has(explicitUri)) {
          byUri.set(explicitUri, { uri: explicitUri, name: explicitUri });
        }
      }

      const staticSet = new Set(srv.staticResources);
      const materialized: MaterializedResource[] = [];

      for (const resource of byUri.values()) {
        const isSkill = resource.uri.startsWith("skill://");
        const shouldSnapshot = isSkill || srv.resourceMode === "static" || staticSet.has(resource.uri);

        if (shouldSnapshot) {
          const contents = await client.readResource(resource.uri);
          const bytes = encodeResourceContents(contents);
          materialized.push({
            resource,
            mode: "static",
            content: bytes,
            mimeType: contents[0]?.mimeType ?? resource.mimeType,
          });
        } else {
          materialized.push({
            resource,
            mode: "dynamic",
            mimeType: resource.mimeType,
          });
        }
      }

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
  if (contents.length === 1) {
    const first = contents[0]!;
    if (typeof first.text === "string") {
      return encoder.encode(first.text);
    }
    if (typeof first.blob === "string") {
      const bin = atob(first.blob);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
  }
  return encoder.encode(JSON.stringify(contents, null, 2) + "\n");
}

function redactServers(servers: BundleConfig["servers"]) {
  return servers.map((s) => ({
    name: s.name,
    url: s.url,
    hasHeaders: Boolean(s.headers && Object.keys(s.headers).length > 0),
    resourceMode: s.resourceMode,
    staticResources: s.staticResources,
    resources: s.resources,
  }));
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
}
