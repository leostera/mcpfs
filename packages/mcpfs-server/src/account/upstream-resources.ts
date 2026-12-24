import { parseServerKind } from "../connectors/types.js";
import { McpAuthRequiredError, McpCloudflareAccessError } from "../mcp-client.js";
import { OAuthError, type OAuthGrant } from "../mcp-oauth.js";
import {
  collectRedactionPatterns,
  redactError,
  redactUpstreamResourceResult,
} from "../secrets.js";
import {
  HttpError,
  type ServerConnectionStatus,
  type UpstreamResourceRequest,
  type UpstreamResourceResult,
} from "../types.js";
import { createUpstreamClient } from "./discover.js";
import {
  createOAuthFlowLinkRow,
  decryptServerRowsWithOAuth,
  extractAuthEnv,
  prepareOAuthForServerRow,
} from "./oauth-flow.js";
import {
  markServerNeedsSignInRow,
  readServerRow,
  readServerRows,
  resolveEffectiveServerStatus,
  type ServerRow,
} from "./store.js";

export interface ExecuteUpstreamResourceParams {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPrunePendingOAuth: (atMs: number) => Promise<unknown>;
  readonly userId: string;
  readonly input: UpstreamResourceRequest;
  readonly selfOrigin: string;
  readonly allowedServers?: readonly string[];
  readonly renewGrant: (row: ServerRow, force: boolean) => Promise<OAuthGrant | null>;
}

async function runResourceOp(
  client: ReturnType<typeof createUpstreamClient>,
  input: UpstreamResourceRequest,
): Promise<UpstreamResourceResult> {
  if (input.op === "list") {
    return { resources: await client.listResources() };
  }
  if (input.op === "templates") {
    return { resourceTemplates: await client.listResourceTemplates() };
  }
  return { contents: await client.readResource(input.uri) };
}

async function handleResourceAuthRequired(
  params: ExecuteUpstreamResourceParams,
  targetRow: ServerRow,
  authErr: McpAuthRequiredError,
  redactionPatterns: readonly string[],
): Promise<UpstreamResourceResult> {
  const { storage, env, armPrunePendingOAuth, renewGrant, input, selfOrigin, userId } = params;
  const latestRow = readServerRow(storage.sql, targetRow.name);
  if (!latestRow) {
    throw new HttpError(404, `Unknown MCP server "${targetRow.name}"`);
  }

  if (latestRow.oauth_generation > targetRow.oauth_generation) {
    throw new HttpError(
      409,
      `Server "${targetRow.name}" was re-authenticated concurrently; please retry`,
    );
  }

  if (latestRow.oauth_grant_enc) {
    const renewed = await renewGrant(latestRow, true);
    if (renewed) {
      const retryHeaders = { Authorization: `Bearer ${renewed.accessToken}` };
      const retryClient = createUpstreamClient(
        { name: latestRow.name, url: latestRow.url, headers: retryHeaders },
        selfOrigin,
        extractAuthEnv(env),
      );
      const retryPatterns = collectRedactionPatterns(
        [retryHeaders],
        [...redactionPatterns, renewed.accessToken, renewed.refreshToken],
      );
      try {
        return redactUpstreamResourceResult(await runResourceOp(retryClient, input), retryPatterns);
      } catch (retryErr) {
        if (!(retryErr instanceof McpAuthRequiredError)) {
          throw redactError(retryErr, retryPatterns);
        }
      }
    }
  }
  markServerNeedsSignInRow(
    storage.sql,
    latestRow.name,
    latestRow.oauth_generation,
    "Upstream MCP server returned HTTP 401 Unauthorized",
  );
  let prep: { status: ServerConnectionStatus; signInUrl: string | null } = {
    status: "needs_sign_in",
    signInUrl: null,
  };
  try {
    prep = await prepareOAuthForServerRow(
      storage,
      env,
      armPrunePendingOAuth,
      userId,
      latestRow.name,
      selfOrigin,
      authErr.wwwAuthenticate,
      latestRow.oauth_generation,
    );
  } catch (err) {
    if (!(err instanceof OAuthError)) prep = { status: "needs_sign_in", signInUrl: null };
  }
  const errorCode: ServerConnectionStatus =
    prep.status === "needs_client" ? "needs_client" : "needs_sign_in";
  throw new HttpError(
    401,
    prep.signInUrl
      ? `Server "${latestRow.name}" requires sign-in`
      : `Server "${latestRow.name}" requires an OAuth client ID before signing in`,
    undefined,
    errorCode,
    { server: latestRow.name, ...(prep.signInUrl ? { signInUrl: prep.signInUrl } : {}) },
  );
}

/**
 * Execute an upstream MCP resource request (`resources/list`,
 * `resources/templates/list`, or `resources/read`) with allowlist enforcement,
 * OAuth grant refresh-and-retry, and Varlock secret redaction.
 */
export async function executeUpstreamResourceRequest(
  params: ExecuteUpstreamResourceParams,
): Promise<UpstreamResourceResult> {
  const { storage, env, armPrunePendingOAuth, userId, input, selfOrigin, allowedServers } = params;
  if (allowedServers !== undefined && !allowedServers.includes(input.server)) {
    throw new HttpError(
      403,
      `Device session is not allowed to access server "${input.server}"`,
      undefined,
      "server_not_allowed",
      { server: input.server },
    );
  }

  const rows = readServerRows(storage.sql);
  const targetRow = rows.find((r) => r.name === input.server);
  if (!targetRow) {
    throw new HttpError(404, `Unknown MCP server "${input.server}"`);
  }

  const status = resolveEffectiveServerStatus(targetRow);
  const serverKind = parseServerKind(targetRow.kind);
  if (serverKind === "local") {
    throw new HttpError(
      400,
      `Server "${targetRow.name}" is a local MCP server and must be accessed directly on your machine`,
    );
  }
  if (serverKind === "oauth_api" || serverKind === "apikey_api") {
    throw new HttpError(
      400,
      `Connector "${targetRow.name}" does not expose MCP resources`,
    );
  }
  if (status === "needs_sign_in" || status === "needs_client") {
    const canBuildLink =
      status === "needs_sign_in" &&
      targetRow.oauth_client_enc &&
      targetRow.oauth_discovery_json;
    const signInUrl = canBuildLink
      ? await createOAuthFlowLinkRow(
          storage.sql,
          armPrunePendingOAuth,
          userId,
          targetRow.name,
          selfOrigin,
          serverKind,
        )
      : null;
    throw new HttpError(
      401,
      status === "needs_client"
        ? `Server "${targetRow.name}" requires an OAuth client ID before signing in`
        : `Server "${targetRow.name}" requires sign-in`,
      undefined,
      status,
      { server: targetRow.name, ...(signInUrl ? { signInUrl } : {}) },
    );
  }

  const { servers: decryptedServers, extraSecrets } = await decryptServerRowsWithOAuth({
    sql: storage.sql,
    env,
    userId,
    rows,
    selfOrigin,
    targetServerName: targetRow.name,
    renewGrant: params.renewGrant,
  });
  const targetServer = decryptedServers.find((s) => s.name === input.server);
  if (!targetServer) {
    throw new HttpError(404, `Unknown MCP server "${input.server}"`);
  }

  const redactionPatterns = collectRedactionPatterns(
    decryptedServers.map((s) => s.headers),
    extraSecrets,
  );
  const client = createUpstreamClient(targetServer, selfOrigin, extractAuthEnv(env));

  try {
    const rawResult = await runResourceOp(client, input);
    return redactUpstreamResourceResult(rawResult, redactionPatterns);
  } catch (err) {
    if (err instanceof McpCloudflareAccessError) {
      throw err;
    }
    if (err instanceof McpAuthRequiredError) {
      return handleResourceAuthRequired(params, targetRow, err, redactionPatterns);
    }
    throw redactError(err, redactionPatterns);
  }
}
