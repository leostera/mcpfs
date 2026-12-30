import { createUpstreamClient } from "./discover.js";
import { assertServerAuthReady, extractAuthEnv, prepareOAuthForServerRow } from "./oauth-flow.js";
import {
  googleConsentBlock,
  markServerNeedsSignInRow,
  readBoundServerRow,
  readServerRow,
  type ServerRow,
} from "./store.js";
import { McpAuthRequiredError, type McpElicitationRequestEvent } from "../mcp-client.js";
import { OAuthError, type OAuthGrant } from "../mcp-oauth.js";
import {
  collectRedactionPatterns,
  redactError,
  redactToolCallResult,
} from "../secrets.js";
import {
  HttpError,
  type McpToolCallResult,
  type RpcCallInput,
  type ServerConnectionStatus,
  type UpstreamServerConfig,
} from "../types.js";
import { requiredGoogleScope, missingGoogleScopeMessage } from "../connectors/google-consent.js";
import { findConnectorTemplate } from "../connectors/templates.js";
import { invokeConnectorTool } from "../connectors/registry.js";
import { parseConnectorConfigJson } from "../connectors/config.js";
import {
  ConnectorUnauthorizedError,
  type StoredConnectorConfig,
} from "../connectors/types.js";

export interface ExecuteConnectorRpcParams {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPrunePendingOAuth: (atMs: number) => Promise<unknown>;
  readonly userId: string;
  readonly targetRow: ServerRow;
  readonly targetServer: UpstreamServerConfig;
  readonly fixedGrant?: Pick<OAuthGrant, "accessToken" | "grantedScopes">;
  readonly input: RpcCallInput;
  readonly selfOrigin: string;
  readonly redactionPatterns: readonly string[];
  readonly renewGrant: (row: ServerRow, force: boolean) => Promise<OAuthGrant | null>;
}

/**
 * Execute a REST API connector tool call through McpfsAccount:
 * - Always applies Varlock redaction (`redactToolCallResult` / `redactError`)
 * - For `oauth_api` connectors on 401, verifies monotonic `oauth_generation`,
 *   refreshes the grant AT MOST ONCE, and retries once; otherwise downgrades
 *   to `needs_sign_in` with a fresh sign-in link.
 */
export async function executeConnectorRpc(
  params: ExecuteConnectorRpcParams,
): Promise<McpToolCallResult> {
  const { targetRow, targetServer, input, redactionPatterns } = params;
  const connectorConfig = parseConnectorConfigJson(targetRow.connector_config_json);
  if (!connectorConfig) {
    throw new HttpError(500, `Connector "${targetRow.name}" has malformed configuration`);
  }

  const required = requiredGoogleScope(connectorConfig);
  if (required && (targetServer.verifiedGoogleScope !== required || !params.fixedGrant?.grantedScopes?.includes(required))) {
    throw new HttpError(401, missingGoogleScopeMessage(required), undefined, "oauth_missing_scope", { server: targetRow.name });
  }

  try {
    const rawResult = await invokeConnectorTool({
      config: connectorConfig,
      authHeaders: targetServer.headers ?? {},
      fixedGrant: params.fixedGrant,
      fetchImpl: boundConnectorFetch(params),
      toolName: input.tool,
      args: input.arguments,
    });
    return redactToolCallResult(rawResult, redactionPatterns);
  } catch (err) {
    if (err instanceof ConnectorUnauthorizedError && connectorConfig.kind === "oauth_api") {
      return retryConnectorAfterUnauthorized(params, connectorConfig);
    }
    if (err instanceof ConnectorUnauthorizedError) {
      throw new HttpError(
        401,
        `Connector "${targetRow.name}" API key was rejected (HTTP 401 Unauthorized)`,
      );
    }
    throw redactError(err, redactionPatterns);
  }
}

/** Re-check at the actual fetch boundary (including multi-request tools and redirects). */
function boundConnectorFetch({ storage, targetRow }: ExecuteConnectorRpcParams): typeof fetch {
  return (input, init) => {
    const live = readBoundServerRow(storage.sql, targetRow);
    const blocked = googleConsentBlock(live);
    if (blocked || live.status === "needs_sign_in" || live.status === "needs_client") {
      throw new HttpError(401, blocked?.error ?? "Server authorization changed; retry", undefined, blocked?.errorCode ?? live.status);
    }
    return fetch(input, init);
  };
}

async function retryConnectorAfterUnauthorized(
  params: ExecuteConnectorRpcParams,
  connectorConfig: StoredConnectorConfig,
): Promise<McpToolCallResult> {
  const { storage, env, armPrunePendingOAuth, userId, targetRow, input, selfOrigin, redactionPatterns } =
    params;
  const latestRow = readBoundServerRow(storage.sql, targetRow);

  if (latestRow.oauth_grant_enc) {
    const renewed = await params.renewGrant(latestRow, true);
    const afterRefresh = readBoundServerRow(storage.sql, targetRow);
    if (!renewed && requiredGoogleScope(connectorConfig)) {
      // A refresh can narrow consent. Preserve its recovery reason instead of replacing it with a generic 401.
      await assertServerAuthReady({ sql: storage.sql, armPrunePendingOAuth, userId, targetRow: afterRefresh, selfOrigin,
        missingOAuthGrant: true, previousGeneration: latestRow.oauth_generation });
    }
    if (renewed) {
      const required = requiredGoogleScope(connectorConfig);
      if (required && !renewed.grantedScopes?.includes(required)) {
        throw new HttpError(401, missingGoogleScopeMessage(required), undefined, "oauth_missing_scope");
      }
      if (findConnectorTemplate(connectorConfig.templateId)?.access === "write") {
        throw new HttpError(401, "Authorization refreshed. The write was not retried; check its outcome before submitting again.",
          undefined, "write_not_replayed", { server: targetRow.name });
      }
      const retryHeaders = { Authorization: `Bearer ${renewed.accessToken}` };
      const retryPatterns = collectRedactionPatterns(
        [retryHeaders],
        [...redactionPatterns, renewed.accessToken, renewed.refreshToken],
      );
      try {
        const retryResult = await invokeConnectorTool({
          config: connectorConfig,
          authHeaders: retryHeaders,
          fixedGrant: renewed,
          fetchImpl: boundConnectorFetch(params),
          toolName: input.tool,
          args: input.arguments,
        });
        return redactToolCallResult(retryResult, retryPatterns);
      } catch (retryErr) {
        if (!(retryErr instanceof ConnectorUnauthorizedError)) {
          throw redactError(retryErr, retryPatterns);
        }
      }
    }
  }

  readBoundServerRow(storage.sql, targetRow);
  markServerNeedsSignInRow(
    storage.sql,
    latestRow.name,
    latestRow.oauth_generation,
    "Upstream API returned HTTP 401 Unauthorized",
  );
  const fallbackPrep: { status: ServerConnectionStatus; signInUrl: string | null } = {
    status: "needs_sign_in",
    signInUrl: null,
  };
  const prep = await prepareOAuthForServerRow(
    storage,
    env,
    armPrunePendingOAuth,
    userId,
    latestRow.name,
    selfOrigin,
    null,
    latestRow.oauth_generation,
  ).catch(() => fallbackPrep);
  const code = prep.status === "needs_client" ? "needs_client" : "needs_sign_in";
  throw new HttpError(401, `Connector "${latestRow.name}" requires sign-in`, undefined, code, {
    server: latestRow.name,
    ...(prep.signInUrl ? { signInUrl: prep.signInUrl } : {}),
  });
}

export async function handleUpstreamRpcAuthRequired(params: {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPrunePendingOAuth: (atMs: number) => Promise<unknown>;
  readonly renewGrant: (row: ServerRow, force: boolean) => Promise<OAuthGrant | null>;
  readonly userId: string;
  readonly targetRow: ServerRow;
  readonly input: RpcCallInput;
  readonly selfOrigin: string;
  readonly authErr: McpAuthRequiredError;
  readonly redactionPatterns: readonly string[];
  readonly onElicitationRequest?: (event: McpElicitationRequestEvent) => void | Promise<void>;
  readonly reason?: string;
}): Promise<McpToolCallResult> {
  const {
    storage,
    env,
    armPrunePendingOAuth,
    renewGrant,
    userId,
    targetRow,
    input,
    selfOrigin,
    authErr,
    redactionPatterns,
    onElicitationRequest,
    reason,
  } = params;
  const latestRow = readServerRow(storage.sql, targetRow.name);
  if (!latestRow) throw new HttpError(404, `Unknown MCP server "${targetRow.name}"`);
  if (latestRow.oauth_generation > targetRow.oauth_generation) {
    throw new HttpError(
      401,
      `MCP server "${targetRow.name}" credentials rotated during request; retry`,
      undefined,
      "credentials_rotated",
      { server: targetRow.name },
    );
  }
  const isInsufficientScope = authErr.reason === "insufficient_scope";
  if (!isInsufficientScope && latestRow.oauth_grant_enc) {
    const renewed = await renewGrant(latestRow, true);
    if (renewed) {
      const retryServer: UpstreamServerConfig = {
        name: latestRow.name,
        url: latestRow.url,
        headers: { Authorization: `Bearer ${renewed.accessToken}` },
      };
      const retryPatterns = collectRedactionPatterns(
        [retryServer.headers],
        [...redactionPatterns, renewed.accessToken, renewed.refreshToken],
      );
      const retryClient = createUpstreamClient(
        retryServer,
        selfOrigin,
        extractAuthEnv(env),
        {
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(onElicitationRequest ? { onElicitationRequest } : {}),
        },
      );
      try {
        return redactToolCallResult(
          await retryClient.callTool(input.tool, input.arguments),
          retryPatterns,
        );
      } catch (retryErr) {
        if (!(retryErr instanceof McpAuthRequiredError)) throw redactError(retryErr, retryPatterns);
      }
    }
  }
  const failureReason =
    reason ??
    (isInsufficientScope
      ? "OAuth token lacks required scope(s); re-authorize this server"
      : "Upstream MCP server returned HTTP 401 Unauthorized");
  markServerNeedsSignInRow(
    storage.sql,
    latestRow.name,
    latestRow.oauth_generation,
    failureReason,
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
      null,
      null,
      undefined,
      failureReason,
    );
  } catch (err) {
    if (!(err instanceof OAuthError)) prep = { status: "needs_sign_in", signInUrl: null };
  }
  const code = prep.status === "needs_client" ? "needs_client" : "needs_sign_in";
  const errorMessage =
    reason || isInsufficientScope
      ? `MCP server "${latestRow.name}" requires sign-in: ${failureReason}`
      : `MCP server "${latestRow.name}" requires sign-in`;
  throw new HttpError(401, errorMessage, undefined, code, {
    server: latestRow.name,
    ...(prep.signInUrl ? { signInUrl: prep.signInUrl } : {}),
  });
}
