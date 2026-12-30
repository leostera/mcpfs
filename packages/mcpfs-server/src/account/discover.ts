import { isFixtureEnabled, type ControlPlaneAuthEnv } from "../auth.js";
import { parseLocalMcpConfigJson } from "../connectors/local-mcp.js";
import { requiredGoogleScope } from "../connectors/google-consent.js";
import { listConnectorMcpTools } from "../connectors/registry.js";
import { parseConnectorConfigJson } from "../connectors/config.js";
import { handleFixtureMcp, handleFixtureOAuth } from "./mcp/fixture-mcp.js";
import {
  McpAuthRequiredError,
  McpCloudflareAccessError,
  McpHttpClient,
  McpTimeoutError,
  type FetchLike,
  type McpHttpClientOptions,
} from "../mcp-client.js";
import { redactError } from "../secrets.js";
import {
  googleConsentBlock,
  markServerNeedsSignInRow,
  parseCatalogRowToTool,
  parseServerStatus,
  queryToolCatalogRows,
  readServerRow,
  serverRowLacksApiKey,
  serverRowLacksRequiredOAuthGrant,
  updateServerSyncStatusRow,
  type ServerRow,
  type SqlExecLike,
} from "./store.js";
import type {
  DiscoveredServer,
  SyncServerFailure,
  UpstreamServerConfig,
} from "../types.js";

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
  options: McpHttpClientOptions = {},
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
  return new McpHttpClient(server.url, server.headers ?? {}, fetchImpl, options);
}

export async function discoverOneServer(
  srv: UpstreamServerConfig,
  selfOrigin: string,
  authEnv: ControlPlaneAuthEnv = {},
  sql?: SqlExecLike,
): Promise<DiscoveredServer> {
  if (srv.kind === "local") {
    const localConfig = parseLocalMcpConfigJson(srv.connectorConfigJson ?? null);
    const cachedTools = sql
      ? queryToolCatalogRows(sql, [srv.name]).map(parseCatalogRowToTool)
      : [];
    return {
      name: srv.name,
      url: srv.url,
      tools: cachedTools,
      ...(localConfig ? { localConfig } : {}),
    };
  }
  if (srv.kind === "oauth_api" || srv.kind === "apikey_api") {
    const config = parseConnectorConfigJson(srv.connectorConfigJson ?? null);
    const required = requiredGoogleScope(config);
    if (required && srv.verifiedGoogleScope !== required) {
      throw new McpAuthRequiredError(null, "insufficient_scope");
    }
    return {
      name: srv.name,
      url: srv.url,
      tools: config ? listConnectorMcpTools(config) : [],
    };
  }
  const client = createUpstreamClient(srv, selfOrigin, authEnv);
  const tools = await client.listTools();
  const hasResources = client.hasResourcesCapability();
  const hasEvents = client.hasEventsCapability();
  if (!hasResources && !hasEvents) {
    return {
      name: srv.name,
      url: srv.url,
      tools,
    };
  }
  const ignoreNonAuthError = <T>(err: unknown, fallback: T): T => {
    if (err instanceof McpAuthRequiredError || err instanceof McpCloudflareAccessError) {
      throw err;
    }
    return fallback;
  };
  const [resources, resourceTemplates, events] = await Promise.all([
    hasResources
      ? client.listResources().catch((err) => ignoreNonAuthError(err, []))
      : Promise.resolve(undefined),
    hasResources
      ? client.listResourceTemplates().catch((err) => ignoreNonAuthError(err, []))
      : Promise.resolve(undefined),
    hasEvents
      ? client.listEvents().catch((err) => ignoreNonAuthError(err, []))
      : Promise.resolve(undefined),
  ]);
  return {
    name: srv.name,
    url: srv.url,
    tools,
    ...(hasResources ? { hasResources: true, resources, resourceTemplates } : {}),
    ...(hasEvents ? { hasEvents: true, events } : {}),
  };
}

export async function discoverAllServers(
  servers: readonly UpstreamServerConfig[],
  selfOrigin: string,
  authEnv: ControlPlaneAuthEnv = {},
): Promise<DiscoveredServer[]> {
  return Promise.all(servers.map((srv) => discoverOneServer(srv, selfOrigin, authEnv)));
}

export type SettledServerDiscovery =
  | {
      readonly ok: true;
      readonly server: UpstreamServerConfig;
      readonly discovered: DiscoveredServer;
    }
  | {
      readonly ok: false;
      readonly server: UpstreamServerConfig;
      readonly error: unknown;
    };

export async function discoverServersSettled(
  servers: readonly UpstreamServerConfig[],
  selfOrigin: string,
  authEnv: ControlPlaneAuthEnv = {},
  sql?: SqlExecLike,
  onServerSettled?: (settled: SettledServerDiscovery, durationMs: number) => void,
): Promise<SettledServerDiscovery[]> {
  return Promise.all(
    servers.map(async (server): Promise<SettledServerDiscovery> => {
      const startedAt = Date.now();
      let settled: SettledServerDiscovery;
      try {
        const discovered = await discoverOneServer(server, selfOrigin, authEnv, sql);
        settled = { ok: true, server, discovered };
      } catch (error) {
        settled = { ok: false, server, error };
      }
      onServerSettled?.(settled, Math.max(0, Date.now() - startedAt));
      return settled;
    }),
  );
}

const MAX_SYNC_ERROR_CHARS = 240;

function sanitizeSyncErrorText(raw: string): string {
  const collapsed = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!collapsed) return "Failed to sync upstream MCP server";
  return collapsed.length > MAX_SYNC_ERROR_CHARS
    ? `${collapsed.slice(0, MAX_SYNC_ERROR_CHARS - 1)}…`
    : collapsed;
}

export interface ClassifiedServerSyncError {
  readonly status: "error" | "needs_sign_in";
  readonly error: string;
  readonly errorCode?: string;
}

function describeAuthRequiredReason(err: McpAuthRequiredError): string {
  if (err.reason === "oauth_required") {
    return "OAuth sign-in required to use tools on this server";
  }
  if (err.reason === "insufficient_scope") {
    return "OAuth token lacks required scope(s); re-authorize this server";
  }
  return "Sign-in required (upstream returned HTTP 401)";
}

export function classifyServerDiscoveryError(
  err: unknown,
  redactionPatterns: readonly string[],
): ClassifiedServerSyncError {
  if (err instanceof McpCloudflareAccessError) {
    return {
      status: "error",
      error: err.message,
      errorCode: err.errorCode,
    };
  }
  if (err instanceof McpAuthRequiredError) {
    return {
      status: "needs_sign_in",
      error: describeAuthRequiredReason(err),
      errorCode: "needs_sign_in",
    };
  }
  const redacted = redactError(err, redactionPatterns);
  return {
    status: "error",
    error: sanitizeSyncErrorText(redacted.message),
    ...(err instanceof McpTimeoutError ? { errorCode: "upstream_timeout" } : {}),
  };
}

export interface ReconciledSyncDiscovery {
  readonly discovered: DiscoveredServer[];
  readonly failedServers: SyncServerFailure[];
  readonly oauthAlarmDirty: boolean;
}

/**
 * Reconcile per-server settled discovery outcomes into SQLite server statuses,
 * preserving last-known tools for transiently errored servers so one broken
 * upstream never blocks healthy servers from syncing.
 */
export function reconcileSyncDiscoveryOutcomes(params: {
  readonly sql: SqlExecLike;
  readonly rowsByName: ReadonlyMap<string, ServerRow>;
  readonly outcomes: readonly SettledServerDiscovery[];
  readonly redactionPatterns: readonly string[];
}): ReconciledSyncDiscovery {
  const discovered: DiscoveredServer[] = [];
  const failedServers: SyncServerFailure[] = [];
  let oauthAlarmDirty = false;

  for (const outcome of params.outcomes) {
    // Re-read live SQLite row so post-renewal downgrades (e.g. expired/refused
    // grant cleared during decryptServerRowsWithOAuth) are never masked by a
    // stale pre-renewal snapshot.
    const row = readServerRow(params.sql, outcome.server.name) ?? params.rowsByName.get(outcome.server.name);
    const googleBlock = row ? googleConsentBlock(row) : null;
    if (row && googleBlock) {
      updateServerSyncStatusRow(params.sql, row.name, googleBlock.status, googleBlock.error);
      failedServers.push({ server: row.name, url: row.url, ...googleBlock });
      continue;
    }
    if (row && serverRowLacksApiKey(row)) {
      const status = "needs_sign_in";
      const error = "API key required";
      updateServerSyncStatusRow(params.sql, row.name, status, error);
      failedServers.push({ server: row.name, url: row.url, status, error, errorCode: status });
      continue;
    }
    if (outcome.ok) {
      const storedStatus = row ? parseServerStatus(row.status) : "ready";
      const missingGrantAuthState =
        row !== undefined &&
        (serverRowLacksRequiredOAuthGrant(row) ||
          ((storedStatus === "needs_sign_in" || storedStatus === "needs_client") &&
            !row.oauth_grant_enc));
      if (row && missingGrantAuthState) {
        const nextStatus = storedStatus === "needs_client" ? "needs_client" : "needs_sign_in";
        const reason = row.last_error ?? "Sign-in required (OAuth grant missing)";
        if (storedStatus !== nextStatus || row.last_error !== reason) {
          updateServerSyncStatusRow(params.sql, row.name, nextStatus, reason);
        }
        failedServers.push({
          server: outcome.server.name,
          url: outcome.server.url,
          error: reason,
          errorCode: nextStatus,
          status: nextStatus,
        });
        continue;
      }
      discovered.push(outcome.discovered);
      if (row && (storedStatus !== "ready" || row.last_error !== null)) {
        updateServerSyncStatusRow(params.sql, row.name, "ready", null);
      }
      continue;
    }

    const err = outcome.error;
    if (err instanceof McpCloudflareAccessError) {
      const reason = err.message;
      if (row) {
        updateServerSyncStatusRow(params.sql, row.name, "error", reason);
      }
      failedServers.push({
        server: outcome.server.name,
        url: outcome.server.url,
        error: reason,
        errorCode: err.errorCode,
        status: "error",
      });
      const cached = queryToolCatalogRows(params.sql, [outcome.server.name]).map(parseCatalogRowToTool);
      if (cached.length > 0) {
        discovered.push({ name: outcome.server.name, url: outcome.server.url, tools: cached });
      }
      continue;
    }

    if (err instanceof McpAuthRequiredError) {
      const reason = describeAuthRequiredReason(err);
      if (row) {
        if (row.oauth_grant_enc || row.oauth_discovery_json) {
          markServerNeedsSignInRow(params.sql, row.name, row.oauth_generation, reason);
          oauthAlarmDirty = true;
        } else {
          updateServerSyncStatusRow(params.sql, row.name, "needs_sign_in", reason);
        }
      }
      failedServers.push({
        server: outcome.server.name,
        url: outcome.server.url,
        error: reason,
        errorCode: "needs_sign_in",
        status: "needs_sign_in",
      });
      continue;
    }

    const redacted = redactError(err, params.redactionPatterns);
    const reason = sanitizeSyncErrorText(redacted.message);
    if (row) {
      updateServerSyncStatusRow(params.sql, row.name, "error", reason);
    }
    failedServers.push({
      server: outcome.server.name,
      url: outcome.server.url,
      error: reason,
      ...(err instanceof McpTimeoutError ? { errorCode: "upstream_timeout" } : {}),
      status: "error",
    });
    const cached = queryToolCatalogRows(params.sql, [outcome.server.name]).map(parseCatalogRowToTool);
    if (cached.length > 0) {
      discovered.push({ name: outcome.server.name, url: outcome.server.url, tools: cached });
    }
  }

  return { discovered, failedServers, oauthAlarmDirty };
}
