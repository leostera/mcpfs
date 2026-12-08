import {
  authenticateControlPlane,
  extractBearerToken,
  isFixtureEnabled,
  type ControlPlaneAuthEnv,
} from "./auth";
import { stripTokenExpiry } from "./artifacts-sync";
import { McpfsBundleDO } from "./bundle-do";
import { createUpstreamClient } from "./discover";
import { handleFixtureMcp } from "./fixture-mcp";
import { McpRpcError } from "./mcp-client";
import {
  HttpError,
  isRecord,
  parseBundleConfigInput,
  parseValidName,
  type BundleConfig,
} from "./types";

export { McpfsBundleDO };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      const authEnv = extractAuthEnv(env);

      if (url.pathname === "/_fixture/mcp") {
        if (!isFixtureEnabled(url, authEnv)) {
          throw new HttpError(404, "Not Found");
        }
        return handleFixtureMcp(request);
      }

      if (url.pathname === "/health") {
        return Response.json({ ok: true, service: "mcpfs-artifacts" });
      }

      if (url.pathname === "/api/whoami" && request.method === "GET") {
        const identity = await authenticateControlPlane(request, authEnv, url);
        return Response.json({
          ok: true,
          service: "mcpfs-artifacts",
          authMode: identity.authMode,
          user: identity.user,
        });
      }

      // Async durable sync operation status: GET /api/bundles/:bundle/sync/:opId
      const syncOpMatch = /^\/api\/bundles\/([^/]+)\/sync\/([^/]+)$/.exec(url.pathname);
      if (syncOpMatch && request.method === "GET") {
        await authenticateControlPlane(request, authEnv, url);
        const rawBundle = syncOpMatch[1];
        const rawOpId = syncOpMatch[2];
        if (!rawBundle || !rawOpId) throw new HttpError(400, "Invalid sync operation path");
        const bundle = parseValidName(decodePathParam(rawBundle, "bundle name"), "bundle name");
        const opId = decodePathParam(rawOpId, "operation id");
        const stub = getBundleStub(ctx, bundle);
        const result = await stub.getSyncOperation(opId);
        return Response.json(result);
      }

      // Control plane: /api/bundles/:bundle[/:action]
      const apiMatch = /^\/api\/bundles\/([^/]+)(?:\/(sync|tokens))?$/.exec(url.pathname);
      if (apiMatch) {
        await authenticateControlPlane(request, authEnv, url);
        return await handleControlPlaneBundle(request, env, ctx, url, apiMatch);
      }

      // Execution plane (Gateway): /gw/:bundle/(tools/call | resources/read)
      const gwMatch = /^\/gw\/([^/]+)\/(tools\/call|resources\/read)$/.exec(url.pathname);
      if (gwMatch && request.method === "POST") {
        return await handleGatewayRequest(request, ctx, authEnv, url, gwMatch);
      }

      return Response.json(
        {
          service: "mcpfs-artifacts",
          routes: {
            whoami: "GET /api/whoami",
            configure: "PUT /api/bundles/:bundle",
            inspect: "GET /api/bundles/:bundle",
            sync: "POST /api/bundles/:bundle/sync[?mode=async]",
            syncStatus: "GET /api/bundles/:bundle/sync/:opId",
            tokens: "POST /api/bundles/:bundle/tokens",
            revokeTokens: "DELETE /api/bundles/:bundle/tokens",
            callTool: "POST /gw/:bundle/tools/call",
            readResource: "POST /gw/:bundle/resources/read",
            ...(isFixtureEnabled(url, authEnv) ? { fixtureMcp: "POST /_fixture/mcp" } : {}),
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
      if (err instanceof McpRpcError) {
        return Response.json(
          { error: err.message, code: err.code },
          { status: 502 },
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return Response.json({ error: message }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

async function handleControlPlaneBundle(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  apiMatch: RegExpExecArray,
): Promise<Response> {
  const rawBundle = apiMatch[1];
  if (!rawBundle) throw new HttpError(400, "Missing bundle name");
  const bundle = parseValidName(decodePathParam(rawBundle, "bundle name"), "bundle name");
  const action = apiMatch[2];
  const stub = getBundleStub(ctx, bundle);

  if (!action && request.method === "PUT") {
    const body = await readJsonBody(request);
    const config = parseBundleConfigInput(bundle, body);
    const stored = await stub.setConfig(config);
    return Response.json({
      bundle: stored.config.bundle,
      version: stored.version,
      servers: redactServers(stored.config.servers),
      updatedAt: stored.config.updatedAt,
    });
  }

  if (!action && request.method === "GET") {
    const [stored, lastSync] = await Promise.all([stub.getStoredConfig(), stub.getLastSync()]);
    if (!stored) throw new HttpError(404, `Bundle "${bundle}" is not configured`);
    return Response.json({
      bundle: stored.config.bundle,
      version: stored.version,
      servers: redactServers(stored.config.servers),
      updatedAt: stored.config.updatedAt,
      lastSync,
    });
  }

  if (action === "sync" && request.method === "POST") {
    if (url.searchParams.get("mode") === "async") {
      const idempotencyKey = request.headers.get("Idempotency-Key") ?? undefined;
      const enqueued = await stub.enqueueSync(url.origin, idempotencyKey);
      return Response.json(enqueued, { status: 202 });
    }

    const syncRecord = await stub.syncNow(url.origin);
    using repoHandle = await env.ARTIFACTS.get(syncRecord.repo);
    const [cloneToken, gatewayToken] = await Promise.all([
      repoHandle.createToken("read", 3600),
      stub.mintGatewayToken(3600),
    ]);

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
    const [cloneToken, gatewayToken] = await Promise.all([
      repoHandle.createToken("read", 3600),
      stub.mintGatewayToken(3600),
    ]);
    return Response.json({
      repo: lastSync.repo,
      remote: lastSync.remote,
      cloneToken: stripTokenExpiry(cloneToken.plaintext),
      cloneTokenRaw: cloneToken.plaintext,
      gatewayToken: gatewayToken.token,
      gatewayTokenExpiresAt: gatewayToken.expiresAt,
    });
  }

  if (action === "tokens" && request.method === "DELETE") {
    const revoked = await stub.revokeAllGatewayTokens();
    return Response.json({ bundle, revoked });
  }

  throw new HttpError(405, `Unsupported method ${request.method} on ${url.pathname}`);
}

async function handleGatewayRequest(
  request: Request,
  ctx: ExecutionContext,
  authEnv: ControlPlaneAuthEnv,
  url: URL,
  gwMatch: RegExpExecArray,
): Promise<Response> {
  const rawBundle = gwMatch[1];
  const operation = gwMatch[2];
  if (!rawBundle || !operation) throw new HttpError(400, "Invalid gateway path");
  const bundle = parseValidName(decodePathParam(rawBundle, "bundle name"), "bundle name");
  const stub = getBundleStub(ctx, bundle);

  const token = extractBearerToken(request);
  if (!token || !(await stub.verifyGatewayToken(token))) {
    throw new HttpError(401, "Invalid or expired mcpfs gateway token");
  }

  const config = await stub.getConfig();
  if (!config) throw new HttpError(404, `Bundle "${bundle}" is not configured`);

  const body = await readJsonObject(request);
  const serverName = typeof body.server === "string" ? body.server : "";
  const server = config.servers.find((s) => s.name === serverName);
  if (!server) {
    throw new HttpError(404, `Unknown MCP server "${serverName}" in bundle "${bundle}"`);
  }

  const client = createUpstreamClient(server, url.origin, authEnv);

  if (operation === "tools/call") {
    const toolName = typeof body.tool === "string" ? body.tool : "";
    if (!toolName) throw new HttpError(400, "Missing 'tool' field");
    const args = isRecord(body.arguments) ? body.arguments : {};
    const result = await client.callTool(toolName, args);
    return Response.json(result);
  }

  const uri = typeof body.uri === "string" ? body.uri : "";
  if (!uri) throw new HttpError(400, "Missing 'uri' field");
  const contents = await client.readResource(uri);
  return Response.json({ contents });
}

function getBundleStub(ctx: ExecutionContext, bundle: string): DurableObjectStub<McpfsBundleDO> {
  return ctx.exports.McpfsBundleDO.getByName(bundle);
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
  };
}

function decodePathParam(raw: string, label: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, `Malformed percent-encoding in ${label}`);
  }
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

async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const body = await readJsonBody(request);
  if (!isRecord(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  return body;
}
