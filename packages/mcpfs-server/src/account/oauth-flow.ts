import type { ControlPlaneAuthEnv } from "../auth.js";
import {
  buildConnectorOAuthStartUrl,
  refreshConnectorOAuthToken,
  resolveEnvOAuthClient,
} from "../connectors/oauth.js";
import { requiredGoogleScope, missingGoogleScopeMessage } from "../connectors/google-consent.js";
import { findConnectorTemplate } from "../connectors/templates.js";
import { parseConnectorConfigJson } from "../connectors/config.js";
import {
  parseServerKind,
  serializeConnectorConfig,
  type StoredConnectorConfig,
} from "../connectors/types.js";
import {
  buildOAuthStartUrl,
  discoverOAuthMetadata,
  generateOAuthFlowToken,
  generatePkceVerifier,
  OAUTH_FLOW_TTL_MS,
  OAuthGrantRefusedError,
  parseStoredDiscovery,
  refreshOAuthToken,
  resolveOAuthClientForDiscovery,
  type OAuthClient,
  type OAuthDiscovery,
  type OAuthGrant,
} from "../mcp-oauth.js";
import {
  collectRedactionPatterns,
  decryptHeaders,
  decryptJsonEnvelope,
  encryptJsonEnvelope,
  resolveMasterKeyMaterial,
  sha256Hex,
} from "../secrets.js";
import { computeEarliestPruneTarget, computeNextPruneAlarmTime } from "../sync-lock.js";
import {
  HttpError,
  isRecord,
  type DiscoveredServer,
  type ServerConnectionStatus,
  type UpstreamServerConfig,
} from "../types.js";
import { createOAuthFetch, discoverAllServers } from "./discover.js";
import {
  collectStoredOAuthAppSecretPatterns,
  resolveAccountOAuthAppForConnectorWithId,
  resolveAccountOAuthAppForDiscoveryWithId,
} from "./oauth-apps.js";
import {
  decryptStoredOAuthGrant,
  insertPendingOAuthServerRow,
  isSearchApiKeyMcp,
  markPendingOAuthServerTerminal,
  googleConsentBlock,
  markServerNeedsSignInRow,
  pruneExpiredPendingOAuthRows,
  queryEarliestPendingOAuthExpiry,
  readServerRow,
  readServerRows,
  readBoundServerRow,
  readBoundPendingOAuthServer,
  updatePendingOAuthServerClient,
  type PendingOAuthServerRow,
  resolveEffectiveServerStatus,
  upsertServerToolCatalogAtomic,
  type ServerRow,
  type SqlExecLike,
} from "./store.js";

export const TERMINAL_PENDING_TTL_MS = 5 * 60 * 1000;

/**
 * Decrypt all stored server headers and OAuth tokens for an account without
 * making upstream network calls, returning redaction/secret-scan patterns.
 */
async function collectStoredProviderSecretPatterns(
  sql: SqlExecLike,
  userId: string,
  masterKey: string,
): Promise<readonly string[]> {
  let rows: Array<{ id: string; secret_enc: string }> = [];
  try {
    rows = sql
      .exec<{ [key: string]: SqlStorageValue; id: string; secret_enc: string }>(
        "SELECT id, secret_enc FROM providers WHERE secret_enc IS NOT NULL",
      )
      .toArray();
  } catch {
    return [];
  }
  const decrypted = await Promise.all(
    rows.map(async (row): Promise<readonly string[]> => {
      if (!row.secret_enc) return [];
      try {
        const dec = await decryptJsonEnvelope({
          envelopeJson: row.secret_enc,
          purpose: "account-provider-secret",
          accountId: userId,
          serverName: `provider:${row.id}`,
          masterKeyMaterial: masterKey,
        });
        if (!isRecord(dec)) return [];
        const secrets: string[] = [];
        for (const field of ["secret", "apiKey", "accessToken", "refreshToken"] as const) {
          const val = dec[field];
          if (typeof val === "string" && val.length > 0) {
            secrets.push(val);
          }
        }
        return secrets;
      } catch {
        return [];
      }
    }),
  );
  return decrypted.flat();
}

async function collectStoredAgentSecretPatterns(
  sql: SqlExecLike,
  userId: string,
  masterKey: string,
): Promise<readonly string[]> {
  let agentRows: Array<{ id: string; provider_secret_enc: string | null }> = [];
  try {
    agentRows = sql
      .exec<{ [key: string]: SqlStorageValue; id: string; provider_secret_enc: string | null }>(
        "SELECT id, provider_secret_enc FROM agents WHERE provider_secret_enc IS NOT NULL",
      )
      .toArray();
  } catch {
    return [];
  }
  if (agentRows.length === 0) return [];
  const decrypted = await Promise.all(
    agentRows.map(async (row) => {
      if (!row.provider_secret_enc) return null;
      try {
        const raw = await decryptJsonEnvelope({
          envelopeJson: row.provider_secret_enc,
          purpose: "agent-provider-secret",
          accountId: userId,
          serverName: `agent:${row.id}`,
          masterKeyMaterial: masterKey,
        });
        return isRecord(raw) && typeof raw.secret === "string" && raw.secret.length > 0
          ? raw.secret
          : null;
      } catch {
        return null;
      }
    }),
  );
  return decrypted.filter((s): s is string => s !== null);
}

export async function collectStoredAccountSecretPatterns(
  sql: SqlExecLike,
  env: unknown,
  userId: string,
  selfOrigin: string,
): Promise<readonly string[]> {
  const rows = readServerRows(sql);
  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);

  const [perRow, agentSecrets, providerSecrets, oauthAppSecrets] = await Promise.all([
    Promise.all(
      rows.map(async (row) => {
        let headers: Readonly<Record<string, string>> | undefined;
        const extras: string[] = [];
        if (row.headers_enc) {
          try {
            headers = await decryptHeaders({
              envelopeJson: row.headers_enc,
              accountId: userId,
              serverName: row.name,
              masterKeyMaterial: masterKey,
            });
          } catch {
            // Ignore undecryptable legacy rows rather than failing unrelated repo writes.
          }
        }
        if (row.oauth_grant_enc) {
          try {
            const grant = await decryptStoredOAuthGrant(
              userId,
              row.name,
              row.oauth_grant_enc,
              masterKey,
            );
            if (grant?.accessToken) extras.push(grant.accessToken);
            if (grant?.refreshToken) extras.push(grant.refreshToken);
          } catch {
            // Ignore undecryptable legacy rows.
          }
        }
        return { headers, extras };
      }),
    ),
    collectStoredAgentSecretPatterns(sql, userId, masterKey),
    collectStoredProviderSecretPatterns(sql, userId, masterKey),
    collectStoredOAuthAppSecretPatterns(sql, userId, masterKey),
  ]);

  return collectRedactionPatterns(
    perRow.map((r) => r.headers),
    [...perRow.flatMap((r) => r.extras), ...agentSecrets, ...providerSecrets, ...oauthAppSecrets],
  );
}

export function extractAuthEnv(env: unknown): ControlPlaneAuthEnv {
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
    MCPFS_MASTER_KEY:
      typeof raw.MCPFS_MASTER_KEY === "string" ? raw.MCPFS_MASTER_KEY : undefined,
  };
}

export function resolveMasterKeyForEnv(env: unknown, selfOrigin: string): string {
  const hostname = new URL(selfOrigin).hostname;
  return resolveMasterKeyMaterial(extractAuthEnv(env).MCPFS_MASTER_KEY, hostname);
}

export function findServerToolCount(
  servers: readonly DiscoveredServer[],
  serverName: string,
): number | undefined {
  for (const srv of servers) {
    if (srv.name === serverName) return srv.tools.length;
  }
  return undefined;
}

export async function armPendingOAuthPruneAlarm(
  sql: SqlStorage,
  armPruneAlarm: (atMs: number) => Promise<unknown>,
  candidateExpiryMs: number,
  nowMs: number,
): Promise<void> {
  const prevEarliest = queryEarliestPendingOAuthExpiry(sql);
  const target = computeEarliestPruneTarget(prevEarliest, candidateExpiryMs);
  const alarmAt = computeNextPruneAlarmTime(target, nowMs);
  if (alarmAt !== null) {
    await armPruneAlarm(alarmAt);
  }
}

export async function recordTerminalPendingStatus(
  sql: SqlStorage,
  armPruneAlarm: (atMs: number) => Promise<unknown>,
  params: {
    readonly flowId: string;
    readonly status: "ready" | "failed";
    readonly toolsCount?: number;
    readonly error?: string;
    readonly nowMs: number;
  },
): Promise<void> {
  const expiresAtMs = params.nowMs + TERMINAL_PENDING_TTL_MS;
  await armPendingOAuthPruneAlarm(sql, armPruneAlarm, expiresAtMs, params.nowMs);
  markPendingOAuthServerTerminal(sql, {
    flowId: params.flowId,
    status: params.status,
    ...(params.toolsCount !== undefined ? { toolsCount: params.toolsCount } : {}),
    ...(params.error !== undefined ? { error: params.error } : {}),
    expiresAtMs,
  });
}

export async function createOAuthFlowLinkRow(
  sql: SqlStorage,
  armPruneAlarm: (atMs: number) => Promise<unknown>,
  userId: string,
  serverName: string,
  selfOrigin: string,
  kind?: string,
): Promise<string> {
  const now = Date.now();
  const expiresAtMs = now + OAUTH_FLOW_TTL_MS;
  const flowToken = generateOAuthFlowToken(userId);
  const flowHash = await sha256Hex(flowToken);
  const codeVerifier = generatePkceVerifier();
  await armPendingOAuthPruneAlarm(sql, armPruneAlarm, expiresAtMs, now);
  sql.exec("DELETE FROM oauth_flows WHERE expires_at_ms <= ?", now);
  sql.exec(
    `INSERT INTO oauth_flows (flow_hash, flow_id, server_name, code_verifier, cookie_nonce_hash, opened, redeemed, created_at_ms, expires_at_ms)
     VALUES (?, NULL, ?, ?, NULL, 0, 0, ?, ?)`,
    flowHash,
    serverName,
    codeVerifier,
    now,
    expiresAtMs,
  );
  return kind === "oauth_api"
    ? buildConnectorOAuthStartUrl(selfOrigin, flowToken)
    : buildOAuthStartUrl(selfOrigin, flowToken);
}

export async function stagePendingConnectorOAuthServer(params: {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPruneAlarm: (atMs: number) => Promise<unknown>;
  readonly userId: string;
  readonly serverName: string;
  readonly connectorConfig: StoredConnectorConfig;
  readonly client: OAuthClient | null;
  readonly oauthAppId?: string | null;
  readonly headersEnc: string | null;
  readonly hasHeaders: boolean;
  readonly selfOrigin: string;
  readonly returnTo?: string | null;
}): Promise<{
  readonly status: "pending_auth" | "needs_client";
  readonly server: string;
  readonly signInUrl: string | null;
  readonly flowId: string;
}> {
  const masterKey = resolveMasterKeyForEnv(params.env, params.selfOrigin);
  let effectiveClient: OAuthClient | null = params.client;
  let resolvedOAuthAppId: string | null = null;
  if (!effectiveClient) {
    const resolvedApp = await resolveAccountOAuthAppForConnectorWithId({
      sql: params.storage.sql,
      userId: params.userId,
      connectorConfig: params.connectorConfig,
      masterKey,
      ...(params.oauthAppId ? { oauthAppId: params.oauthAppId } : {}),
    });
    if (resolvedApp) {
      effectiveClient = resolvedApp.client;
      resolvedOAuthAppId = resolvedApp.oauthAppId;
    }
  }
  if (!effectiveClient) {
    const tpl = findConnectorTemplate(params.connectorConfig.templateId);
    effectiveClient = tpl?.oauth ? resolveEnvOAuthClient(params.env, tpl.oauth) : null;
  }

  let clientEnc: string | null = null;
  if (effectiveClient) {
    clientEnc = await encryptJsonEnvelope({
      payload: effectiveClient,
      purpose: "oauth-client",
      accountId: params.userId,
      serverName: params.serverName,
      masterKeyMaterial: masterKey,
    });
  }

  const now = Date.now();
  const expiresAtMs = now + OAUTH_FLOW_TTL_MS;
  const flowId = crypto.randomUUID();
  let flowHash: string | null = null;
  let codeVerifier: string | null = null;
  let signInUrl: string | null = null;

  if (clientEnc) {
    const flowToken = generateOAuthFlowToken(params.userId);
    flowHash = await sha256Hex(flowToken);
    codeVerifier = generatePkceVerifier();
    signInUrl = buildConnectorOAuthStartUrl(params.selfOrigin, flowToken);
  }

  await armPendingOAuthPruneAlarm(params.storage.sql, params.armPruneAlarm, expiresAtMs, now);
  const configJson = serializeConnectorConfig(params.connectorConfig);

  params.storage.transactionSync(() => {
    pruneExpiredPendingOAuthRows(params.storage.sql, now);
    params.storage.sql.exec("DELETE FROM oauth_flows WHERE server_name = ?", params.serverName);
    params.storage.sql.exec(
      "DELETE FROM pending_oauth_servers WHERE server_name = ? AND status = 'pending'",
      params.serverName,
    );
    insertPendingOAuthServerRow(params.storage.sql, {
      flowId,
      flowHash,
      serverName: params.serverName,
      url: params.connectorConfig.apiOrigin,
      kind: "oauth_api",
      connectorConfigJson: configJson,
      headersEnc: params.headersEnc,
      hasHeaders: params.hasHeaders,
      discoveryJson: null,
      clientEnc,
      oauthAppId: resolvedOAuthAppId,
      createdAtMs: now,
      expiresAtMs,
      returnTo: params.returnTo ?? null,
    });
    if (flowHash && codeVerifier) {
      params.storage.sql.exec(
        `INSERT INTO oauth_flows (flow_hash, flow_id, server_name, code_verifier, cookie_nonce_hash, opened, redeemed, created_at_ms, expires_at_ms, return_to)
         VALUES (?, ?, ?, ?, NULL, 0, 0, ?, ?, ?)`,
        flowHash,
        flowId,
        params.serverName,
        codeVerifier,
        now,
        expiresAtMs,
        params.returnTo ?? null,
      );
    }
  });

  return {
    status: signInUrl ? "pending_auth" : "needs_client",
    server: params.serverName,
    signInUrl,
    flowId,
  };
}

export async function stagePendingOAuthServer(params: {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPruneAlarm: (atMs: number) => Promise<unknown>;
  readonly userId: string;
  readonly serverName: string;
  readonly url: string;
  readonly headersEnc: string | null;
  readonly hasHeaders: boolean;
  readonly selfOrigin: string;
  readonly wwwAuthenticate: string | null;
  readonly returnTo?: string | null;
  readonly oauthAppId?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly expectedExisting?: ServerRow | null;
}): Promise<{
  readonly status: "pending_auth" | "needs_client";
  readonly server: string;
  readonly signInUrl: string | null;
  readonly flowId: string;
}> {
  const expectedExisting = params.expectedExisting === undefined
    ? readServerRow(params.storage.sql, params.serverName) : params.expectedExisting;
  const oauthFetch = params.fetchImpl ?? createOAuthFetch(params.selfOrigin, extractAuthEnv(params.env));
  const discovery = await discoverOAuthMetadata(params.url, params.wwwAuthenticate, oauthFetch);
  const masterKey = resolveMasterKeyForEnv(params.env, params.selfOrigin);

  let clientEnc: string | null = null;
  const accountAppMatch = await resolveAccountOAuthAppForDiscoveryWithId({
    sql: params.storage.sql,
    userId: params.userId,
    discovery,
    masterKey,
    ...(params.oauthAppId ? { oauthAppId: params.oauthAppId } : {}),
  });
  const resolvedOAuthAppId = accountAppMatch?.oauthAppId ?? null;
  const resolvedClient =
    accountAppMatch?.client ??
    (await resolveOAuthClientForDiscovery(discovery, params.selfOrigin, oauthFetch));
  if (resolvedClient) {
    clientEnc = await encryptJsonEnvelope({
      payload: resolvedClient,
      purpose: "oauth-client",
      accountId: params.userId,
      serverName: params.serverName,
      masterKeyMaterial: masterKey,
    });
  }

  const now = Date.now();
  const expiresAtMs = now + OAUTH_FLOW_TTL_MS;
  const flowId = crypto.randomUUID();
  let flowHash: string | null = null;
  let codeVerifier: string | null = null;
  let signInUrl: string | null = null;

  if (clientEnc) {
    const flowToken = generateOAuthFlowToken(params.userId);
    flowHash = await sha256Hex(flowToken);
    codeVerifier = generatePkceVerifier();
    signInUrl = buildOAuthStartUrl(params.selfOrigin, flowToken);
  }

  // Arm prunePendingOAuth BEFORE inserting rows so expired pending registrations
  // are always cleaned up even under storage faults.
  await armPendingOAuthPruneAlarm(params.storage.sql, params.armPruneAlarm, expiresAtMs, now);

  params.storage.transactionSync(() => {
    if (expectedExisting) readBoundServerRow(params.storage.sql, expectedExisting);
    else if (readServerRow(params.storage.sql, params.serverName)) {
      throw new HttpError(409, "Server changed while preparing OAuth; retry");
    }
    pruneExpiredPendingOAuthRows(params.storage.sql, now);
    params.storage.sql.exec("DELETE FROM oauth_flows WHERE server_name = ?", params.serverName);
    params.storage.sql.exec(
      "DELETE FROM pending_oauth_servers WHERE server_name = ? AND status = 'pending'",
      params.serverName,
    );
    insertPendingOAuthServerRow(params.storage.sql, {
      flowId,
      flowHash,
      serverName: params.serverName,
      url: params.url,
      headersEnc: params.headersEnc,
      hasHeaders: params.hasHeaders,
      discoveryJson: JSON.stringify(discovery),
      clientEnc,
      oauthAppId: resolvedOAuthAppId,
      createdAtMs: now,
      expiresAtMs,
      returnTo: params.returnTo ?? null,
    });
    if (flowHash && codeVerifier) {
      params.storage.sql.exec(
        `INSERT INTO oauth_flows (flow_hash, flow_id, server_name, code_verifier, cookie_nonce_hash, opened, redeemed, created_at_ms, expires_at_ms, return_to)
         VALUES (?, ?, ?, ?, NULL, 0, 0, ?, ?, ?)`,
        flowHash,
        flowId,
        params.serverName,
        codeVerifier,
        now,
        expiresAtMs,
        params.returnTo ?? null,
      );
    }
  });

  return {
    status: signInUrl ? "pending_auth" : "needs_client",
    server: params.serverName,
    signInUrl,
    flowId,
  };
}

/** Prepare only the staged replacement, never the active same-name profile. */
export async function preparePendingOAuthSignIn(params: {
  readonly storage: DurableObjectStorage;
  readonly pending: PendingOAuthServerRow;
  readonly userId: string;
  readonly selfOrigin: string;
  readonly armPruneAlarm: (atMs: number) => Promise<unknown>;
  readonly returnTo?: string | null;
  readonly client?: { readonly encrypted: string; readonly oauthAppId: string | null };
}): Promise<{ status: "needs_sign_in" | "needs_client"; signInUrl: string | null; flowId: string }> {
  const { storage, pending } = params;
  const clientEnc = params.client?.encrypted ?? pending.oauth_client_enc;
  if (!clientEnc) return { status: "needs_client", signInUrl: null, flowId: pending.flow_id };
  const now = Date.now();
  const expiresAtMs = now + OAUTH_FLOW_TTL_MS;
  const flowToken = generateOAuthFlowToken(params.userId);
  const flowHash = await sha256Hex(flowToken);
  const codeVerifier = generatePkceVerifier();
  const returnTo = params.returnTo ?? pending.return_to ?? null;
  await armPendingOAuthPruneAlarm(storage.sql, params.armPruneAlarm, expiresAtMs, now);
  storage.transactionSync(() => {
    readBoundPendingOAuthServer(storage.sql, pending);
    // A new client/link supersedes old links for this candidate. They must not
    // fall back to the active profile's client or credentials.
    storage.sql.exec("DELETE FROM oauth_flows WHERE flow_id = ?", pending.flow_id);
    storage.sql.exec(
      `INSERT INTO oauth_flows (flow_hash, flow_id, server_name, code_verifier, cookie_nonce_hash, opened, redeemed, created_at_ms, expires_at_ms, return_to)
       VALUES (?, ?, ?, ?, NULL, 0, 0, ?, ?, ?)`,
      flowHash, pending.flow_id, pending.server_name, codeVerifier, now, expiresAtMs, returnTo,
    );
    updatePendingOAuthServerClient(storage.sql, {
      flowId: pending.flow_id, flowHash, clientEnc, expiresAtMs, returnTo,
      oauthAppId: params.client ? params.client.oauthAppId : pending.oauth_app_id,
    });
  });
  return {
    status: "needs_sign_in", flowId: pending.flow_id,
    signInUrl: parseServerKind(pending.kind) === "oauth_api"
      ? buildConnectorOAuthStartUrl(params.selfOrigin, flowToken)
      : buildOAuthStartUrl(params.selfOrigin, flowToken),
  };
}

export async function prepareOAuthForServerRow(
  storage: DurableObjectStorage,
  env: unknown,
  armPruneAlarm: (atMs: number) => Promise<unknown>,
  userId: string,
  serverName: string,
  selfOrigin: string,
  wwwAuthenticate: string | null,
  expectedGeneration?: number,
  returnTo?: string | null,
  oauthAppId?: string | null,
  fetchImpl?: typeof fetch,
  reason?: string | null,
): Promise<{ status: ServerConnectionStatus; signInUrl: string | null; flowId: string }> {
  const sql = storage.sql;
  const row = readServerRow(sql, serverName);
  if (!row) {
    throw new HttpError(404, `Unknown MCP server "${serverName}"`);
  }
  // Automatic auth-error recovery must not start OAuth for API-key profiles.
  // Explicit/manual sign-in (no generation guard) remains available on dual-mode servers.
  if (expectedGeneration !== undefined && isSearchApiKeyMcp(row) &&
      !row.oauth_grant_enc && !row.oauth_client_enc && !row.oauth_discovery_json) {
    throw new HttpError(401, `Server "${serverName}" requires an API key`, undefined, "needs_sign_in", { server: serverName });
  }
  const guardGen = expectedGeneration ?? row.oauth_generation;
  const isConnector = parseServerKind(row.kind) === "oauth_api";
  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);

  const oauthFetch = fetchImpl ?? createOAuthFetch(selfOrigin, extractAuthEnv(env));
  let discovery = isConnector ? null : parseStoredDiscovery(row.oauth_discovery_json);
  let preMatchedAccountApp: { readonly client: OAuthClient; readonly oauthAppId: string } | null =
    null;
  if (!isConnector && !row.oauth_client_enc && discovery) {
    preMatchedAccountApp = await resolveAccountOAuthAppForDiscoveryWithId({
      sql,
      userId,
      discovery,
      masterKey,
      ...(oauthAppId ? { oauthAppId } : {}),
    });
  }
  const hasChallengeScope = Boolean(wwwAuthenticate && /\bscope="[^"]+"/i.test(wwwAuthenticate));
  const needsDiscoveryRefresh =
    !isConnector &&
    (!discovery ||
      hasChallengeScope ||
      (!row.oauth_client_enc &&
        !preMatchedAccountApp &&
        !discovery.clientIdMetadataDocumentSupported &&
        !discovery.registrationEndpoint));
  if (needsDiscoveryRefresh) {
    try {
      discovery = await discoverOAuthMetadata(row.url, wwwAuthenticate, oauthFetch);
      sql.exec(
        "UPDATE servers SET oauth_discovery_json = ?, updated_at = ? WHERE name = ? AND oauth_generation = ?",
        JSON.stringify(discovery),
        new Date().toISOString(),
        serverName,
        guardGen,
      );
    } catch (err) {
      if (!discovery) {
        throw err;
      }
    }
  }

  let clientEnc = row.oauth_client_enc;
  let resolvedOAuthAppId: string | null = row.oauth_app_id ?? null;
  if (isConnector && !clientEnc) {
    const connectorCfg = parseConnectorConfigJson(row.connector_config_json);
    const accountAppMatch = connectorCfg
      ? await resolveAccountOAuthAppForConnectorWithId({
          sql,
          userId,
          connectorConfig: connectorCfg,
          masterKey,
          ...(oauthAppId ? { oauthAppId } : {}),
        })
      : null;
    const tpl = findConnectorTemplate(connectorCfg?.templateId);
    const resolvedClient =
      accountAppMatch?.client ?? (tpl?.oauth ? resolveEnvOAuthClient(env, tpl.oauth) : null);
    resolvedOAuthAppId = accountAppMatch?.oauthAppId ?? null;
    if (resolvedClient) {
      clientEnc = await encryptJsonEnvelope({
        payload: resolvedClient,
        purpose: "oauth-client",
        accountId: userId,
        serverName,
        masterKeyMaterial: masterKey,
      });
      sql.exec(
        "UPDATE servers SET oauth_client_enc = ?, oauth_app_id = ?, updated_at = ? WHERE name = ? AND oauth_generation = ?",
        clientEnc,
        resolvedOAuthAppId,
        new Date().toISOString(),
        serverName,
        guardGen,
      );
    }
  } else if (!isConnector && !clientEnc && discovery) {
    const accountAppMatch =
      preMatchedAccountApp ??
      (await resolveAccountOAuthAppForDiscoveryWithId({
        sql,
        userId,
        discovery,
        masterKey,
        ...(oauthAppId ? { oauthAppId } : {}),
      }));
    const resolvedClient =
      accountAppMatch?.client ??
      (await resolveOAuthClientForDiscovery(discovery, selfOrigin, oauthFetch));
    resolvedOAuthAppId = accountAppMatch?.oauthAppId ?? null;
    if (resolvedClient) {
      clientEnc = await encryptJsonEnvelope({
        payload: resolvedClient,
        purpose: "oauth-client",
        accountId: userId,
        serverName,
        masterKeyMaterial: masterKey,
      });
      sql.exec(
        "UPDATE servers SET oauth_client_enc = ?, oauth_app_id = ?, updated_at = ? WHERE name = ? AND oauth_generation = ?",
        clientEnc,
        resolvedOAuthAppId,
        new Date().toISOString(),
        serverName,
        guardGen,
      );
    }
  }

  const now = Date.now();
  const expiresAtMs = now + OAUTH_FLOW_TTL_MS;
  const flowId = crypto.randomUUID();

  if (!clientEnc) {
    sql.exec(
      `UPDATE servers SET status = 'needs_client', last_error = ?, updated_at = ?
       WHERE name = ? AND oauth_generation = ?`,
      isConnector
        ? "Connector requires an OAuth client ID before signing in"
        : "Server does not support OAuth Client ID Metadata Documents or Dynamic Client Registration; register an OAuth client ID",
      new Date().toISOString(),
      serverName,
      guardGen,
    );
    return { status: "needs_client", signInUrl: null, flowId };
  }

  const nextLastError = typeof reason === "string" && reason.trim().length > 0 ? reason.trim() : null;
  sql.exec(
    `UPDATE servers SET status = 'needs_sign_in', last_error = ?, updated_at = ?
     WHERE name = ? AND oauth_generation = ?`,
    nextLastError,
    new Date().toISOString(),
    serverName,
    guardGen,
  );

  const flowToken = generateOAuthFlowToken(userId);
  const flowHash = await sha256Hex(flowToken);
  const codeVerifier = generatePkceVerifier();
  await armPendingOAuthPruneAlarm(sql, armPruneAlarm, expiresAtMs, now);
  storage.transactionSync(() => {
    pruneExpiredPendingOAuthRows(sql, now);
    insertPendingOAuthServerRow(sql, {
      flowId,
      flowHash,
      serverName,
      url: row.url,
      kind: row.kind,
      connectorConfigJson: row.connector_config_json,
      headersEnc: row.headers_enc,
      hasHeaders: row.has_headers === 1,
      discoveryJson: discovery ? JSON.stringify(discovery) : null,
      clientEnc,
      oauthAppId: resolvedOAuthAppId,
      createdAtMs: now,
      expiresAtMs,
      returnTo: returnTo ?? null,
    });
    sql.exec(
      `INSERT INTO oauth_flows (flow_hash, flow_id, server_name, code_verifier, cookie_nonce_hash, opened, redeemed, created_at_ms, expires_at_ms, return_to)
       VALUES (?, ?, ?, ?, NULL, 0, 0, ?, ?, ?)`,
      flowHash,
      flowId,
      serverName,
      codeVerifier,
      now,
      expiresAtMs,
      returnTo ?? null,
    );
  });
  return {
    status: "needs_sign_in",
    signInUrl: isConnector
      ? buildConnectorOAuthStartUrl(selfOrigin, flowToken)
      : buildOAuthStartUrl(selfOrigin, flowToken),
    flowId,
  };
}

export async function decryptServerRowsWithOAuth(params: {
  readonly sql: SqlStorage;
  readonly env: unknown;
  readonly userId: string;
  readonly rows: readonly ServerRow[];
  readonly selfOrigin: string;
  readonly targetServerName?: string;
  readonly renewGrant: (row: ServerRow, force: boolean) => Promise<OAuthGrant | null>;
}): Promise<{
  servers: UpstreamServerConfig[];
  extraSecrets: string[];
  missingOAuthServers: ReadonlySet<string>;
  fixedGrants: ReadonlyMap<string, Pick<OAuthGrant, "accessToken" | "grantedScopes">>;
}> {
  const { env, userId, rows, selfOrigin, targetServerName, renewGrant } = params;
  const needsDecrypt = rows.some((r) => Boolean(r.headers_enc || r.oauth_grant_enc));
  const masterKey = needsDecrypt ? resolveMasterKeyForEnv(env, selfOrigin) : "";
  const extraSecrets: string[] = [];
  const missingOAuthServers = new Set<string>();
  const fixedGrants = new Map<string, Pick<OAuthGrant, "accessToken" | "grantedScopes">>();

  const servers = await Promise.all(
    rows.map(async (row): Promise<UpstreamServerConfig> => {
      const mergedHeaders: Record<string, string> = {};
      let verifiedScope: string | undefined;
      const required = row.kind === "oauth_api" ? requiredGoogleScope(parseConnectorConfigJson(row.connector_config_json)) : null;
      if (row.headers_enc) {
        const decrypted = await decryptHeaders({
          envelopeJson: row.headers_enc,
          accountId: userId,
          serverName: row.name,
          masterKeyMaterial: masterKey,
        });
        if (required) extraSecrets.push(...Object.values(decrypted));
        else Object.assign(mergedHeaders, decrypted);
      }
      if (row.oauth_grant_enc) {
        const isTargeted = targetServerName === undefined || targetServerName === row.name;
        const grant = isTargeted
          ? await renewGrant(row, false)
          : await decryptStoredOAuthGrant(userId, row.name, row.oauth_grant_enc, masterKey);
        if (grant && (!required || (row.oauth_client_enc && grant.grantedScopes?.includes(required)))) {
          if (required) {
            verifiedScope = required;
            fixedGrants.set(row.name, { accessToken: grant.accessToken, grantedScopes: grant.grantedScopes });
          } else {
            mergedHeaders.Authorization = `Bearer ${grant.accessToken}`;
          }
          extraSecrets.push(grant.accessToken);
          if (grant.refreshToken) {
            extraSecrets.push(grant.refreshToken);
          }
        } else if (isTargeted) {
          missingOAuthServers.add(row.name);
        }
      }
      const kind = parseServerKind(row.kind);
      return {
        name: row.name,
        url: row.url,
        kind,
        ...(row.connector_config_json ? { connectorConfigJson: row.connector_config_json } : {}),
        ...(verifiedScope ? { verifiedGoogleScope: verifiedScope } : {}),
        ...(Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
      };
    }),
  );

  return { servers, extraSecrets, missingOAuthServers, fixedGrants };
}

export async function executeSingleOAuthRefresh(params: {
  readonly sql: SqlExecLike;
  readonly rescheduleOAuthAlarm: () => Promise<void>;
  readonly env: unknown;
  readonly userId: string;
  readonly serverName: string;
  readonly generation: number;
  readonly discovery: OAuthDiscovery | null;
  readonly connectorConfig?: StoredConnectorConfig | null;
  readonly previousScopes?: readonly string[];
  readonly checkRefreshTarget?: () => void;
  readonly adaptTokenResponse?: (response: Response) => Promise<Response>;
  readonly client: OAuthClient;
  readonly refreshToken: string;
  readonly masterKey: string;
  readonly selfOrigin: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<OAuthGrant | null> {
  let renewed: OAuthGrant;
  params.checkRefreshTarget?.();
  try {
    const fetchImpl = params.fetchImpl ?? createOAuthFetch(params.selfOrigin, extractAuthEnv(params.env));
    if (params.connectorConfig) {
      renewed = await refreshConnectorOAuthToken({
        config: params.connectorConfig,
        client: params.client,
        refreshToken: params.refreshToken,
        ...(params.previousScopes ? { previousScopes: params.previousScopes } : {}),
        ...(params.adaptTokenResponse ? { adaptTokenResponse: params.adaptTokenResponse } : {}),
        fetchImpl,
      });
    } else if (params.discovery) {
      renewed = await refreshOAuthToken({
        discovery: params.discovery,
        client: params.client,
        refreshToken: params.refreshToken,
        fetchImpl,
      });
    } else {
      throw new OAuthGrantRefusedError("Missing OAuth discovery or connector config for refresh");
    }
  } catch (err) {
    // Only permanently downgrade to `needs_sign_in` when the upstream OAuth AS
    // explicitly refuses the refresh token (HTTP 4xx -> OAuthGrantRefusedError).
    // Transient 5xx, network timeouts, or local storage/alarm faults must NOT
    // revoke a valid connection; rethrow so alarms retry or on-demand RPC recovers.
    if (err instanceof OAuthGrantRefusedError) {
      params.checkRefreshTarget?.();
      markServerNeedsSignInRow(
        params.sql,
        params.serverName,
        params.generation,
        err.message.slice(0, 256),
      );
      await params.rescheduleOAuthAlarm();
      return null;
    }
    throw err;
  }

  const requiredScope = requiredGoogleScope(params.connectorConfig ?? null);
  if (requiredScope && !renewed.grantedScopes?.includes(requiredScope)) {
    params.checkRefreshTarget?.();
    markServerNeedsSignInRow(params.sql, params.serverName, params.generation, missingGoogleScopeMessage(requiredScope));
    await params.rescheduleOAuthAlarm();
    return null;
  }

  const grantEnc = await encryptJsonEnvelope({
    payload: renewed,
    purpose: "oauth-grant",
    accountId: params.userId,
    serverName: params.serverName,
    masterKeyMaterial: params.masterKey,
  });
  params.checkRefreshTarget?.();
  // Monotonic generation guard: never overwrite a grant from a newer sign-in.
  const landed = params.sql
    .exec<{ [key: string]: SqlStorageValue; name: string }>(
      `UPDATE servers
       SET oauth_grant_enc = ?, oauth_verified_scope = ?, oauth_expires_at_ms = ?, status = 'ready', last_error = NULL, updated_at = ?
       WHERE name = ? AND oauth_generation = ?
       RETURNING name`,
      grantEnc,
      requiredScope,
      renewed.expiresAtMs,
      new Date().toISOString(),
      params.serverName,
      params.generation,
    )
    .toArray();
  await params.rescheduleOAuthAlarm();
  return landed.length > 0 ? renewed : null;
}

export async function assertServerAuthReady(params: {
  readonly sql: SqlStorage;
  readonly armPrunePendingOAuth: (atMs: number) => Promise<unknown>;
  readonly userId: string;
  readonly targetRow: ServerRow;
  readonly selfOrigin: string;
  readonly missingOAuthGrant?: boolean;
  readonly previousGeneration?: number;
}): Promise<void> {
  const { sql, armPrunePendingOAuth, userId, targetRow, selfOrigin } = params;
  const googleBlock = googleConsentBlock(targetRow);
  const status = googleBlock?.status ?? resolveEffectiveServerStatus(targetRow);
  if (status === "needs_sign_in" || status === "needs_client") {
    if (isSearchApiKeyMcp(targetRow) && !targetRow.oauth_grant_enc &&
        !targetRow.oauth_discovery_json && !targetRow.oauth_client_enc) {
      throw new HttpError(401, `Server "${targetRow.name}" requires an API key`, undefined, "needs_sign_in", { server: targetRow.name });
    }
    const serverKind = parseServerKind(targetRow.kind);
    const canBuildLink =
      status === "needs_sign_in" &&
      targetRow.oauth_client_enc &&
      (serverKind === "oauth_api" || targetRow.oauth_discovery_json);
    const signInUrl = canBuildLink
      ? await createOAuthFlowLinkRow(
          sql,
          armPrunePendingOAuth,
          userId,
          targetRow.name,
          selfOrigin,
          serverKind,
        )
      : null;
    throw new HttpError(
      401,
      googleBlock?.error ?? (status === "needs_client"
        ? `Server "${targetRow.name}" requires an OAuth client ID before signing in`
        : `Server "${targetRow.name}" requires sign-in`),
      undefined,
      googleBlock?.errorCode ?? status,
      { server: targetRow.name, ...(signInUrl ? { signInUrl } : {}) },
    );
  }
  if (params.missingOAuthGrant) {
    if (
      params.previousGeneration !== undefined &&
      targetRow.oauth_generation > params.previousGeneration
    ) {
      throw new HttpError(
        401,
        `Server "${targetRow.name}" credentials rotated during request; retry`,
        undefined,
        "credentials_rotated",
        { server: targetRow.name },
      );
    }
    throw new HttpError(
      401,
      `Server "${targetRow.name}" requires sign-in`,
      undefined,
      "needs_sign_in",
      { server: targetRow.name },
    );
  }
}

export async function backfillMissingToolCatalog(params: {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly userId: string;
  readonly rows: readonly ServerRow[];
  readonly selfOrigin: string;
  readonly renewGrant: (row: ServerRow, force: boolean) => Promise<OAuthGrant | null>;
}): Promise<void> {
  const { servers, missingOAuthServers } = await decryptServerRowsWithOAuth({
    sql: params.storage.sql,
    env: params.env,
    userId: params.userId,
    rows: params.rows,
    selfOrigin: params.selfOrigin,
    renewGrant: params.renewGrant,
  });
  const remoteServers = servers.filter((srv) => {
    if (srv.kind === "local") return false;
    if (missingOAuthServers.has(srv.name)) return false;
    const liveRow = readServerRow(params.storage.sql, srv.name);
    if (!liveRow) return false;
    return resolveEffectiveServerStatus(liveRow) === "ready";
  });
  if (remoteServers.length === 0) return;
  const results = await Promise.allSettled(
    remoteServers.map((srv) => discoverAllServers([srv], params.selfOrigin, extractAuthEnv(params.env))),
  );
  const discovered: DiscoveredServer[] = [];
  for (const res of results) {
    if (res.status === "fulfilled") {
      for (const srv of res.value) {
        const liveRow = readServerRow(params.storage.sql, srv.name);
        if (liveRow && resolveEffectiveServerStatus(liveRow) === "ready") {
          discovered.push(srv);
        }
      }
    }
  }
  if (discovered.length === 0) return;
  upsertServerToolCatalogAtomic(params.storage, discovered, new Date().toISOString());
}
