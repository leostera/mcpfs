import { DurableObject } from "cloudflare:workers";
import {
  Durability,
  DurabilityAlarms,
  DurabilityScheduler,
  DuplicateDurableCallError,
  DuplicateDurablePayloadError,
  type DurableCall,
  type DurableOperationResult,
} from "durability";
import {
  healFailedMaintenanceAlarms,
  reconcileAccountDurability,
  rescheduleAccountAlarms,
  scheduleFollowupSyncOp,
  type MaintenanceAlarmChannel,
  type SyncServersPayload,
} from "./account/alarms.js";
import {
  classifyServerDiscoveryError,
  createOAuthFetch,
  createUpstreamClient,
  discoverAllServers,
  discoverServersSettled,
  reconcileSyncDiscoveryOutcomes,
} from "./account/discover.js";
import { executeConnectorRpc, handleUpstreamRpcAuthRequired } from "./account/connector-rpc.js";
import { executeUpstreamResourceRequest } from "./account/upstream-resources.js";
import { executeUpstreamUploadRequest } from "./account/upstream-uploads.js";
import {
  handleInternalElicitationRequest,
  INTERNAL_ELICITATIONS_PREFIX,
  registerPendingElicitation,
  type RegisteredElicitationHandle,
} from "./account/mcp/elicitations.js";
import {
  EVENT_SUB_ORIGIN_HEADER,
  EVENT_SUB_USER_ID_HEADER,
  INTERNAL_EVENT_SUBS_PREFIX,
  INTERNAL_EVENTS_HISTORY_PATH,
  ensureEventSubscriptionsSchema,
  handleInternalEventSubscriptionsRequest,
  processDueEventDeliveries,
  queryEarliestEventDeliveryAttempt,
  recordAndFanoutAccountEvent,
} from "./account/event-subscriptions.js";
import {
  INTERNAL_MCP_EVENTS_PATH,
  MCP_EVENTS_ORIGIN_HEADER,
  MCP_EVENTS_USER_ID_HEADER,
  ensureSep3415EventsSchema,
  allowsLoopbackEventCallbackHttp,
  fanoutSep3415Event,
  handleInternalSep3415Request,
  processDueSep3415Deliveries,
  queryEarliestSep3415AlarmMs,
} from "./account/sep3415-events.js";
import {
  handleInternalIncomingWebhookRequest,
  INTERNAL_INCOMING_WEBHOOKS_PREFIX,
  INCOMING_WEBHOOK_ORIGIN_HEADER,
  INCOMING_WEBHOOK_USER_ID_HEADER,
} from "./account/incoming-webhooks.js";
import {
  handleInternalWebhookRequest,
  INTERNAL_WEBHOOKS_PREFIX,
  WEBHOOK_INTERNAL_ORIGIN_HEADER,
  WEBHOOK_INTERNAL_USER_ID_HEADER,
} from "./account/upstream-webhooks.js";
import {
  INTERNAL_SEP3415_UPSTREAM_PREFIX,
  SEP3415_UPSTREAM_ORIGIN_HEADER,
  SEP3415_UPSTREAM_USER_ID_HEADER,
  buildUpstreamSep3415CallbackUrl,
  deleteUpstreamSep3415ForServer,
  handleInternalSep3415UpstreamRequest,
  reconcileUpstreamSep3415ForDiscoveredServers,
  refreshDueUpstreamSep3415Subscriptions,
  resolveSep3415ReceiverOrigin,
} from "./account/sep3415-upstream.js";
import {
  INTERNAL_SERVER_EVENTS_PREFIX,
  SERVER_EVENTS_ORIGIN_HEADER,
  SERVER_EVENTS_USER_ID_HEADER,
  handleInternalServerEventsRequest,
} from "./account/server-events-setup.js";
import { requiredGoogleScope, missingGoogleScopeMessage } from "./connectors/google-consent.js";
import {
  buildConnectorAuthorizationUrl,
  buildConnectorOAuthCallbackUrl,
  buildConnectorOAuthStartUrl,
  exchangeConnectorOAuthCode,
  resolveEnvOAuthClient,
} from "./connectors/oauth.js";
import {
  formatLocalMcpDisplayUrl,
  parseLocalMcpConfig,
  parseLocalToolsList,
  serializeLocalMcpConfig,
} from "./connectors/local-mcp.js";
import { buildValidatedConnectorConfig } from "./connectors/registry.js";
import { findConnectorTemplate } from "./connectors/templates.js";
import { parseConnectorConfigJson } from "./connectors/config.js";
import {
  parseServerKind,
  serializeConnectorConfig,
  type StoredConnectorConfig,
} from "./connectors/types.js";
import {
  ensureOAuthAppsSchema,
  resolveAccountOAuthAppForConnector,
  resolveAccountOAuthAppForDiscovery,
  type OAuthAppAction,
  type OAuthAppActionResult,
} from "./account/oauth-apps.js";
import { reconcilePresetCatalog } from "./account/preset-catalog.js";
import { executeAccountOAuthAppsOrConnectAction } from "./account/oauth-app-connect.js";
import {
  armPendingOAuthPruneAlarm,
  assertServerAuthReady,
  backfillMissingToolCatalog,
  decryptServerRowsWithOAuth,
  extractAuthEnv,
  findServerToolCount,
  prepareOAuthForServerRow,
  recordTerminalPendingStatus,
  executeSingleOAuthRefresh,
  resolveMasterKeyForEnv,
  stagePendingConnectorOAuthServer,
  stagePendingOAuthServer,
} from "./account/oauth-flow.js";
import { executeAccountAgentAction } from "./account/agents.js";
import {
  acceptAccountEventWebSocket,
  closeExpiredDeviceSockets,
  closeRevokedDeviceWebSockets,
  emitAccountEventNow,
  emitAgentMutationEvent,
  emitResourceFileEvents,
  handleAccountEventWebSocketMessage,
  registerAccountEventSink,
  updateDeviceWebSocketScopes,
  WS_PING_TEXT,
  WS_PONG_TEXT,
} from "./account/mcp/ws-events-hub.js";
import {
  computeToolDiff,
  createSyncNdjsonResponse,
  INTERNAL_SYNC_STREAM_PATH,
  parseInternalSyncStreamRequest,
} from "./account/mcp/sync-stream.js";
import { parseStoredScopeList } from "./auth.js";
import { ensureAccountOwnerSchema } from "./account/identity/ownership.js";
import { executeAccountProviderAction } from "./account/providers.js";
import { enrichWorkspacesWithSummaries, executeAccountRepoFileAction } from "./account/repo-files.js";
import { generateOAuthAuthCode, hashOAuthAuthCode, OAUTH_CODE_TTL_MS } from "./account/mcp-oauth-as.js";
import {
  allocateNextOAuthGeneration,
  backfillCallLogForExpiredSessions,
  bumpAccountConfigVersion,
  consumeAndExchangeOAuthCodeAtomic,
  consumeWebHandoffRow,
  decryptStoredOAuthClient,
  decryptStoredOAuthGrant,
  deleteServerRowAtomic,
  ensureAccountMetaRow,
  ensureAccountSchema,
  insertDeviceSessionAtomic,
  insertOAuthAuthCodeRow,
  insertWebHandoffRow,
  markServerNeedsSignInRow,
  hasSearchApiKeyHeader,
  isSearchApiKeyMcp,
  isCuratedBearerMcp,
  mcpServerRequiresOAuth,
  normalizeAllowedServers,
  parseCatalogRowToTool,
  parseCompletedOAuthFlowError,
  parseCompletedOAuthFlowResult,
  parsePendingOAuthStatus,
  parseServerStatus,
  parseStoredAllowedServers,
  promotePendingOAuthServerAtomic,
  pruneExpiredPendingOAuthRows,
  pruneExpiredSessionsAndPauseAgentsAtomic,
  queryAuditCalls,
  queryCatalogedServerNames,
  queryEarliestOAuthExpiry,
  queryEarliestSessionExpiry,
  queryToolCatalogRows,
  readAccountMetaRow,
  getAuditCallOrThrow,
  readLatestPendingOAuthServerByName,
  readOAuthFlowRow,
  readPendingOAuthServerByFlowHash,
  readPendingOAuthServerByFlowId,
  readPublicServers,
  readPublicSessions,
  readBoundServerRow,
  readServerRow,
  readServerRows,
  readSingleToolCatalogRow,
  readSyncStateRow,
  readWorkspaceRows,
  recordOAuthFlowTerminalError,
  recordOAuthFlowTerminalResult,
  renewWebSessionIfExpiringSoon,
  replaceToolCatalogAtomic,
  requirePublicServerInfo,
  resolveEffectiveServerStatus,
  revokeAllSessionsAndPauseAgentsAtomic,
  revokeSessionAndPauseAgentAtomic,
  searchToolCatalogFts,
  googleConsentBlock,
  serverRowLacksApiKey,
  serverRowLacksRequiredOAuthGrant,
  touchDeviceSessionLastSeen,
  updatePendingOAuthServerClient,
  updateServerSyncStatusRow,
  upsertServerRowAtomic,
  upsertServerToolCatalogAtomic,
  writeSyncStateRow,
  type AccountMetaRow,
  type CompletedOAuthFlowError,
  type CompletedOAuthFlowResult,
  type OAuthFlowRow,
  type ServerRow,
  type SessionLookupRow,
} from "./account/store.js";
import {
  captureDoResult,
  deleteWorkspaceRepo,
  ensureAccountCoreRepos,
  ensureAccountHomeRepo,
  ensureWorkspaceRepo,
  runAuditedRpcCall,
  toDoFailure,
  type DoFailure,
  type DoResult,
} from "./account/repos.js";
import {
  buildWebHandoffUrl,
  generateWebHandoffToken,
  WEB_HANDOFF_TTL_MS,
  WEB_SESSION_TTL_SECONDS,
} from "./account/web-auth.js";
import {
  dispatchAccountLifecycleAction,
  type AccountLifecycleAction,
  type AccountLifecycleActionResult,
} from "./account/identity/privacy-data.js";
import {
  mintRepoToken,
  pushProjectionToArtifacts,
} from "./artifacts-sync.js";
import { resolvePublicDomain, timingSafeEqualHex } from "./email-auth.js";
import {
  isInsufficientScopeText,
  McpAuthRequiredError,
  McpCloudflareAccessError,
  McpRpcError,
  McpTimeoutError,
} from "./mcp-client.js";
import {
  buildOAuthAuthorizationUrl,
  buildOAuthCallbackUrl,
  buildOAuthStartUrl,
  computePkceChallenge,
  discoverOAuthMetadata,
  exchangeOAuthCode,
  findMissingOAuthScopesForDiscovery,
  formatMissingScopeError,
  generateFlowCookieNonce,
  generateOAuthFlowToken,
  generatePkceVerifier,
  OAUTH_FLOW_TTL_MS,
  OAuthError,
  parseStoredDiscovery,
  probeProtectedResourceMetadata,
  sealFlowState,
  type OAuthClient,
  type OAuthDiscovery,
  type OAuthGrant,
} from "./mcp-oauth.js";
import { formatToolSignature, projectCodeMode } from "./projection/projector.js";
import {
  buildDoArtifactsCacheContext,
  deleteRepoSummaryFromSql,
  getDoReadTokenCache,
} from "./projection/artifacts-cache.js";
import {
  assertNoSecretsInProjectedFiles,
  collectRedactionPatterns,
  computeUserSlug,
  encryptHeaders,
  encryptJsonEnvelope,
  generateDeviceToken,
  redactError,
  redactString,
  redactToolCallResult,
  sha256Hex,
} from "./secrets.js";
import {
  AsyncMutex,
  CALL_LOG_RETENTION_MS,
  computeEarliestPruneTarget,
  computeNextOAuthRefreshAlarmTime,
  computeNextPruneAlarmTime,
  DEFAULT_SESSION_TTL_SECONDS,
  DeviceConcurrencyLimiter,
  MAX_CONCURRENT_RPC_PER_DEVICE,
  OAUTH_REFRESH_LEAD_MS,
  validateSessionTtlSeconds,
} from "./sync-lock.js";
import {
  HttpError,
  parseValidName,
  type McpfsDurableEnv,
  type AgentAction,
  type AgentActionResult,
  type AuditCallEntry,
  type AuditQueryOptions,
  type ProviderAction,
  type ProviderActionResult,
  type BootstrapPayload,
  type DeviceSessionLogin,
  type DiscoveredServer,
  type ListWorkspacesOptions,
  type McpToolCallResult,
  type OAuthClientInput,
  type OAuthFlowStatusResponse,
  type PublicServerInfo,
  type PublicSessionInfo,
  type RepoFileAction,
  type RepoFileActionResult,
  type RpcCallInput,
  type ServerConnectionStatus,
  type ServerUpsertInput,
  type ServerUpsertResult,
  type SessionKind,
  type SessionRequestMeta,
  type SetOAuthClientResult,
  type SyncRecord,
  type SyncServerFailure,
  type SyncServerOutcome,
  type SyncStreamEvent,
  type ToolCatalogQuery,
  type ToolCatalogResult,
  type UpstreamResourceRequest,
  type UpstreamResourceResult,
  isRecord,
  type UpstreamUploadRequest,
  type UpstreamUploadResult,
  type UpstreamServerConfig,
  type VerifiedDeviceSession,
  type WebHandoffResult,
  type WorkspaceRepoInfo,
} from "./types.js";

const MAX_CONFIG_CHASE_ITERATIONS = 5;
const ARTIFACTS_TOKEN_TTL_SECONDS = 3600;

export type { DoResult };

export interface RpcCallerContext {
  readonly deviceId: string;
  readonly allowedServers?: readonly string[];
  readonly requestMeta?: SessionRequestMeta;
}

export interface OpenedOAuthFlow {
  readonly authorizeUrl: string;
  readonly cookieNonce: string;
  readonly serverName: string;
}

interface CountRow {
  [key: string]: SqlStorageValue;
  count: number;
}

function buildInsufficientScopeReason(row: ServerRow): string {
  const discovery = parseStoredDiscovery(row.oauth_discovery_json);
  const scopes =
    discovery?.requiredScopes && discovery.requiredScopes.length > 0
      ? discovery.requiredScopes
      : (discovery?.scopes ?? []);
  if (scopes.length > 0) {
    return formatMissingScopeError(row.url, scopes);
  }
  return "OAuth token lacks required scope(s); re-authorize this server";
}

function formatPostConnectSyncError(rawMessage: string): string {
  const collapsed = rawMessage.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  const detail = collapsed.length > 0 ? collapsed : "Failed to load tools from upstream MCP server";
  const prefix = "Connected, but tools could not be loaded: ";
  const full = detail.startsWith(prefix) ? detail : `${prefix}${detail}`;
  return full.length > 280 ? `${full.slice(0, 279)}…` : full;
}

/** SQLite-backed per-user Durable Object (`Account.getByName(username)`). */
function getOrCreateMutex(map: Map<string, AsyncMutex>, key: string): AsyncMutex {
  let lock = map.get(key);
  if (!lock) {
    lock = new AsyncMutex();
    map.set(key, lock);
  }
  return lock;
}

async function runUpstreamToolCall(params: {
  readonly ctx: DurableObjectState;
  readonly storage: DurableObjectStorage;
  readonly env: McpfsDurableEnv;
  readonly armPrunePendingOAuth: (atMs: number) => Promise<unknown>;
  readonly renewGrant: (row: ServerRow, force: boolean) => Promise<OAuthGrant | null>;
  readonly userId: string;
  readonly input: RpcCallInput;
  readonly selfOrigin: string;
}): Promise<McpToolCallResult> {
  const { ctx, storage, env, armPrunePendingOAuth, renewGrant, userId, input, selfOrigin } = params;
  const rows = readServerRows(storage.sql);
  const targetRow = rows.find((r) => r.name === input.server);
  if (!targetRow) {
    throw new HttpError(404, `Unknown MCP server "${input.server}"`);
  }

  const serverKind = parseServerKind(targetRow.kind);
  if (serverKind === "local") {
    throw new HttpError(
      400,
      `Server "${targetRow.name}" is a local MCP server and must be called directly on your machine`,
    );
  }
  await assertServerAuthReady({
    sql: storage.sql,
    armPrunePendingOAuth,
    userId,
    targetRow,
    selfOrigin,
  });

  const { servers: decryptedServers, extraSecrets, missingOAuthServers, fixedGrants } = await decryptServerRowsWithOAuth({
    sql: storage.sql,
    env,
    userId,
    rows,
    selfOrigin,
    targetServerName: targetRow.name,
    renewGrant,
  });
  const liveTargetRow = readBoundServerRow(storage.sql, targetRow);
  await assertServerAuthReady({
    sql: storage.sql,
    armPrunePendingOAuth,
    userId,
    targetRow: liveTargetRow,
    selfOrigin,
    missingOAuthGrant: missingOAuthServers.has(targetRow.name),
    previousGeneration: targetRow.oauth_generation,
  });
  readBoundServerRow(storage.sql, targetRow);
  const targetServer = decryptedServers.find((s) => s.name === input.server);
  if (!targetServer) {
    throw new HttpError(404, `Unknown MCP server "${input.server}"`);
  }

  const redactionPatterns = collectRedactionPatterns(
    decryptedServers.map((s) => s.headers),
    extraSecrets,
  );

  if (serverKind === "oauth_api" || serverKind === "apikey_api") {
    return executeConnectorRpc({
      storage,
      env,
      armPrunePendingOAuth,
      userId,
      targetRow,
      targetServer,
      fixedGrant: fixedGrants.get(targetRow.name),
      input,
      selfOrigin,
      redactionPatterns,
      renewGrant,
    });
  }

  const activeElicitations: RegisteredElicitationHandle[] = [];
  const onElicitationRequest = (
    event: Parameters<typeof registerPendingElicitation>[0]["event"],
  ): void => {
    activeElicitations.push(
      registerPendingElicitation({
        ctx,
        sql: storage.sql,
        server: targetRow.name,
        tool: input.tool,
        event,
      }),
    );
  };

  const client = createUpstreamClient(
    targetServer,
    selfOrigin,
    extractAuthEnv(env),
    {
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      onElicitationRequest,
      onNotification: (notification) => {
        if (notification.method === "notifications/resources/updated") {
          emitAccountEventNow(ctx, {
            type: "resource.changed",
            topic: "resources",
            at: new Date().toISOString(),
            scope: "upstream",
            server: targetRow.name,
            path: notification.uri,
            uri: notification.uri,
            effect: "updated",
          });
        } else if (notification.method === "notifications/tools/list_changed") {
          emitAccountEventNow(ctx, {
            type: "server.changed",
            topic: "servers",
            at: new Date().toISOString(),
            server: targetRow.name,
            effect: "synced",
          });
        }
      },
    },
  );

  try {
    const rawResult = await client.callTool(input.tool, input.arguments);
    return redactToolCallResult(rawResult, redactionPatterns);
  } catch (err) {
    if (err instanceof McpCloudflareAccessError) {
      throw err;
    }
    if (err instanceof McpAuthRequiredError) {
      const reason =
        err.reason === "insufficient_scope"
          ? buildInsufficientScopeReason(liveTargetRow)
          : undefined;
      return handleUpstreamRpcAuthRequired({
        storage,
        env,
        armPrunePendingOAuth,
        renewGrant,
        targetRow: liveTargetRow,
        input,
        selfOrigin,
        authErr: err,
        redactionPatterns,
        userId,
        onElicitationRequest,
        ...(reason ? { reason } : {}),
      });
    }
    if (err instanceof McpRpcError && err.httpStatus === 403) {
      if (!liveTargetRow.headers_enc && !liveTargetRow.oauth_grant_enc) {
        const oauthFetch = createOAuthFetch(selfOrigin, extractAuthEnv(env));
        const prm = await probeProtectedResourceMetadata(liveTargetRow.url, oauthFetch);
        if (prm !== null) {
          return handleUpstreamRpcAuthRequired({
            storage,
            env,
            armPrunePendingOAuth,
            renewGrant,
            targetRow: liveTargetRow,
            input,
            selfOrigin,
            authErr: new McpAuthRequiredError(err.wwwAuthenticate ?? null, "oauth_required"),
            redactionPatterns,
            userId,
            onElicitationRequest,
            reason: "OAuth sign-in required to use tools on this server",
          });
        }
      } else if (
        liveTargetRow.oauth_grant_enc &&
        (err.insufficientScope || isInsufficientScopeText(err.message))
      ) {
        return handleUpstreamRpcAuthRequired({
          storage,
          env,
          armPrunePendingOAuth,
          renewGrant,
          targetRow: liveTargetRow,
          input,
          selfOrigin,
          authErr: new McpAuthRequiredError(err.wwwAuthenticate ?? null, "insufficient_scope"),
          redactionPatterns,
          userId,
          onElicitationRequest,
          reason: buildInsufficientScopeReason(liveTargetRow),
        });
      }
    }
    throw redactError(err, redactionPatterns);
  } finally {
    for (const handle of activeElicitations) {
      handle.finalizeIfPending("timeout");
    }
  }
}

const OAUTH_FLOW_INFLIGHT_WAIT_MS = 25_000;
const OAUTH_FLOW_SQL_POLL_INTERVAL_MS = 40;
const OAUTH_FLOW_SQL_POLL_MAX_MS = 400;
const MAX_OAUTH_CALLBACK_ERROR_LENGTH = 256;
const MAX_OAUTH_PROVIDER_ERROR_CODE_LENGTH = 64;
const OAUTH_FLOW_IN_PROGRESS_MESSAGE =
  "Sign-in is still completing. Please wait a moment and refresh, or check your connected servers.";

function buildOAuthFlowErrorRedactionPatterns(
  explicitSecrets: readonly (string | null | undefined)[],
  contextSecrets: readonly (string | null | undefined)[],
): string[] {
  const patterns = new Set<string>(
    collectRedactionPatterns([], [...explicitSecrets, ...contextSecrets]),
  );
  for (const secret of explicitSecrets) {
    if (typeof secret === "string") {
      const trimmed = secret.trim();
      if (trimmed.length > 0) {
        patterns.add(trimmed);
      }
    }
  }
  return [...patterns].sort((a, b) => b.length - a.length);
}

function sanitizeOAuthFlowErrorMessage(
  message: string,
  explicitSecrets: readonly (string | null | undefined)[],
  contextSecrets: readonly (string | null | undefined)[] = [],
): string {
  const patterns = buildOAuthFlowErrorRedactionPatterns(explicitSecrets, contextSecrets);
  const redacted = patterns.length > 0 ? redactString(message, patterns) : message;
  return redacted.length > MAX_OAUTH_CALLBACK_ERROR_LENGTH
    ? redacted.slice(0, MAX_OAUTH_CALLBACK_ERROR_LENGTH)
    : redacted;
}

function toCompletedOAuthFlowError(
  failure: DoFailure,
  explicitSecrets: readonly (string | null | undefined)[] = [],
  contextSecrets: readonly (string | null | undefined)[] = [],
): CompletedOAuthFlowError {
  const safeReturnTo =
    failure.extra && typeof failure.extra.returnTo === "string"
      ? failure.extra.returnTo
      : undefined;
  return {
    status: failure.status,
    error: sanitizeOAuthFlowErrorMessage(failure.error, explicitSecrets, contextSecrets),
    ...(failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {}),
    ...(safeReturnTo !== undefined ? { extra: { returnTo: safeReturnTo } } : {}),
  };
}

function rethrowRecordedOAuthFlowError(recorded: CompletedOAuthFlowError): never {
  throw new HttpError(
    recorded.status,
    recorded.error,
    undefined,
    recorded.errorCode,
    recorded.extra,
  );
}

function resolveRecordedOAuthFlowOutcome(
  flow: OAuthFlowRow,
): DoResult<CompletedOAuthFlowResult> | null {
  const completed = parseCompletedOAuthFlowResult(flow.completed_result_json);
  if (completed) {
    return { ok: true, value: completed };
  }
  const failed = parseCompletedOAuthFlowError(flow.completed_error_json);
  if (failed) {
    return {
      ok: false,
      status: failed.status,
      error: failed.error,
      ...(failed.errorCode !== undefined ? { errorCode: failed.errorCode } : {}),
      ...(failed.extra !== undefined ? { extra: failed.extra } : {}),
    };
  }
  return null;
}

export class Account extends DurableObject<McpfsDurableEnv> {
  private readonly runtime: {
    readonly locks: {
      readonly sync: AsyncMutex;
      readonly repoInit: AsyncMutex;
      readonly workspace: AsyncMutex;
      readonly repoWrites: Map<string, AsyncMutex>;
      readonly session: AsyncMutex;
      readonly audit: AsyncMutex;
    };
    readonly scheduler: DurabilityScheduler;
    readonly ops: InstanceType<
      typeof Durability<{
        syncServers: (call: DurableCall<SyncServersPayload>) => Promise<SyncRecord>;
      }>
    >;
    readonly alarms: InstanceType<typeof DurabilityAlarms<MaintenanceAlarmChannel>>;
    readonly rpcLimiter: DeviceConcurrencyLimiter;
    readonly refreshing: Map<string, Promise<OAuthGrant | null>>;
    readonly completingOAuthFlows: Map<string, Promise<void>>;
  };
  private fallbackCompletingOAuthFlows?: Map<string, Promise<void>>;
  private lastKnownAccountId = "";
  private lastKnownOrigin = "";

  constructor(ctx: DurableObjectState, env: McpfsDurableEnv) {
    super(ctx, env);

    const scheduler = new DurabilityScheduler({
      context: this.ctx,
      alarmConcurrency: 1,
    });

    const ops = new Durability({
      scheduler,
      channel: "account-sync",
      retries: { maxAttempts: 10 },
      methods: {
        syncServers: { attemptTimeoutMs: 60_000 },
      },
      handlers: {
        syncServers: async (call: DurableCall<SyncServersPayload>): Promise<SyncRecord> => {
          return this.runtime.locks.sync.runExclusive(() =>
            this.executeSyncSerialized(call.payload.userId, call.payload.selfOrigin),
          );
        },
      },
    });

    const alarms = new DurabilityAlarms({
      scheduler,
      channel: "account-maintenance",
      retries: { maxAttempts: 50 },
      handlers: {
        pruneExpiredSessions: async () => {
          await this.runtime.locks.session.runExclusive(async () => {
            const nowMs = Date.now();
            const expiredRows = this.ctx.storage.sql
              .exec<{ device_id: string }>(
                "SELECT device_id FROM device_sessions WHERE expires_at_ms <= ?",
                nowMs,
              )
              .toArray();
            pruneExpiredSessionsAndPauseAgentsAtomic(this.ctx.storage, nowMs);
            closeExpiredDeviceSockets(this.ctx, expiredRows);
            await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "sessions");
          });
        },
        refreshOAuthGrants: async () => {
          const meta = readAccountMetaRow(this.ctx.storage.sql);
          if (!meta || !meta.self_origin) {
            await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "oauth");
            return;
          }
          const selfOrigin = meta.self_origin;
          const dueRows = this.ctx.storage.sql
            .exec<ServerRow>(
              `SELECT name, url, kind, connector_config_json, headers_enc, has_headers, updated_at, status, last_error,
                      oauth_discovery_json, oauth_client_enc, oauth_grant_enc,
                      oauth_generation, oauth_expires_at_ms, oauth_app_id, oauth_verified_scope
               FROM servers
               WHERE status = 'ready'
                 AND oauth_grant_enc IS NOT NULL
                 AND oauth_expires_at_ms IS NOT NULL
                 AND oauth_expires_at_ms <= ?`,
              Date.now() + OAUTH_REFRESH_LEAD_MS,
            )
            .toArray();
          await Promise.all(
            dueRows.map((row) => this.renewOAuthGrant(meta.user_id, row, selfOrigin, false)),
          );
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "oauth");
        },
        pruneCallLog: async () => {
          this.ctx.storage.sql.exec(
            "DELETE FROM call_log WHERE at_ms <= ?",
            Date.now() - CALL_LOG_RETENTION_MS,
          );
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "audit");
        },
        prunePendingOAuth: async () => {
          pruneExpiredPendingOAuthRows(this.ctx.storage.sql, Date.now());
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "pendingOAuth");
        },
        deliverEventWebhooks: async () => {
          const meta = readAccountMetaRow(this.ctx.storage.sql);
          const accountId = meta?.user_id || this.lastKnownAccountId || "account";
          const origin = meta?.self_origin || this.lastKnownOrigin || "https://mcpfs.xyz";
          await processDueEventDeliveries({
            sql: this.ctx.storage.sql,
            env: this.env,
            accountId,
            origin,
          });
          await processDueSep3415Deliveries({
            sql: this.ctx.storage.sql,
            env: this.env,
            origin,
            allowLoopbackHttp: allowsLoopbackEventCallbackHttp(origin),
          });
          await refreshDueUpstreamSep3415Subscriptions({
            sql: this.ctx.storage.sql,
            env: this.env,
            userId: accountId,
            selfOrigin: origin,
            authEnv: extractAuthEnv(this.env),
            resolveServerConfig: async (serverName) => {
              const row = readServerRow(this.ctx.storage.sql, serverName);
              if (!row || resolveEffectiveServerStatus(row) !== "ready") return null;
              const decrypted = await decryptServerRowsWithOAuth({
                sql: this.ctx.storage.sql,
                env: this.env,
                userId: accountId,
                rows: [row],
                selfOrigin: origin,
                renewGrant: (r, force) => this.renewOAuthGrant(accountId, r, origin, force),
              });
              if (decrypted.missingOAuthServers.has(serverName)) return null;
              const liveRow = readServerRow(this.ctx.storage.sql, serverName);
              if (!liveRow || resolveEffectiveServerStatus(liveRow) !== "ready") return null;
              return decrypted.servers[0] ?? null;
            },
          });
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "events");
        },
      },
    });

    this.runtime = {
      locks: {
        sync: new AsyncMutex(),
        repoInit: new AsyncMutex(),
        workspace: new AsyncMutex(),
        repoWrites: new Map<string, AsyncMutex>(),
        session: new AsyncMutex(),
        audit: new AsyncMutex(),
      },
      scheduler,
      ops,
      alarms,
      rpcLimiter: new DeviceConcurrencyLimiter(MAX_CONCURRENT_RPC_PER_DEVICE),
      refreshing: new Map<string, Promise<OAuthGrant | null>>(),
      completingOAuthFlows: new Map<string, Promise<void>>(),
    };

    if (typeof this.ctx.setWebSocketAutoResponse === "function") {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(WS_PING_TEXT, WS_PONG_TEXT),
      );
    }

    const scheduleCombinedEventsAlarm = async (): Promise<void> => {
      const candidates = [
        queryEarliestEventDeliveryAttempt(this.ctx.storage.sql),
        queryEarliestSep3415AlarmMs(this.ctx.storage.sql),
      ].filter((v): v is number => v !== null);
      const nextAtMs = candidates.length > 0 ? Math.min(...candidates) : null;
      if (nextAtMs !== null) {
        await this.runtime.alarms.deliverEventWebhooks(Math.max(nextAtMs, Date.now() + 500));
      } else {
        await this.runtime.alarms.deliverEventWebhooks.cancel();
      }
    };

    registerAccountEventSink(this.ctx, (event) => {
      const meta = readAccountMetaRow(this.ctx.storage.sql);
      const accountId = meta?.user_id || this.lastKnownAccountId || "account";
      const origin = meta?.self_origin || this.lastKnownOrigin || "https://mcpfs.xyz";
      const recorded = recordAndFanoutAccountEvent({
        sql: this.ctx.storage.sql,
        env: this.env,
        accountId,
        origin,
        event,
        waitUntil: (promise) => this.ctx.waitUntil(promise),
        scheduleNextAlarm: () => scheduleCombinedEventsAlarm(),
      });
      fanoutSep3415Event({
        sql: this.ctx.storage.sql,
        env: this.env,
        eventSeq: recorded.seq,
        eventId: recorded.id,
        event,
        origin,
        allowLoopbackHttp: allowsLoopbackEventCallbackHttp(origin),
        waitUntil: (promise) => this.ctx.waitUntil(promise),
        scheduleNextAlarm: () => scheduleCombinedEventsAlarm(),
      });
    });

    ctx.blockConcurrencyWhile(async () => {
      ensureAccountSchema(this.ctx.storage.sql);
      ensureAccountOwnerSchema(this.ctx.storage.sql);
      ensureOAuthAppsSchema(this.ctx.storage.sql);
      ensureEventSubscriptionsSchema(this.ctx.storage.sql);
      ensureSep3415EventsSchema(this.ctx.storage.sql);
      await reconcileAccountDurability(this.ctx.storage, this.runtime.alarms, this.runtime.ops);
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const reqPathname = new URL(request.url).pathname;
    if (
      reqPathname === INTERNAL_ELICITATIONS_PREFIX ||
      reqPathname.startsWith(`${INTERNAL_ELICITATIONS_PREFIX}/`)
    ) {
      return handleInternalElicitationRequest({
        ctx: this.ctx,
        sql: this.ctx.storage.sql,
        request,
      });
    }
    if (reqPathname === INTERNAL_MCP_EVENTS_PATH) {
      const hdrUser = request.headers.get(MCP_EVENTS_USER_ID_HEADER)?.trim();
      const hdrOrigin = request.headers.get(MCP_EVENTS_ORIGIN_HEADER)?.trim();
      if (hdrUser) this.lastKnownAccountId = hdrUser;
      if (hdrOrigin) this.lastKnownOrigin = hdrOrigin;
      return handleInternalSep3415Request({
        sql: this.ctx.storage.sql,
        env: this.env,
        request,
        allowLoopbackHttp: allowsLoopbackEventCallbackHttp(hdrOrigin ?? ""),
        waitUntil: (promise) => this.ctx.waitUntil(promise),
        scheduleNextAlarm: async () => {
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "events");
        },
      });
    }
    if (
      reqPathname === INTERNAL_EVENT_SUBS_PREFIX ||
      reqPathname.startsWith(`${INTERNAL_EVENT_SUBS_PREFIX}/`) ||
      reqPathname === INTERNAL_EVENTS_HISTORY_PATH
    ) {
      const hdrUser = request.headers.get(EVENT_SUB_USER_ID_HEADER)?.trim();
      const hdrOrigin = request.headers.get(EVENT_SUB_ORIGIN_HEADER)?.trim();
      if (hdrUser) this.lastKnownAccountId = hdrUser;
      if (hdrOrigin) this.lastKnownOrigin = hdrOrigin;
      return handleInternalEventSubscriptionsRequest({
        sql: this.ctx.storage.sql,
        env: this.env,
        request,
      });
    }
    if (reqPathname === INTERNAL_INCOMING_WEBHOOKS_PREFIX || reqPathname.startsWith(`${INTERNAL_INCOMING_WEBHOOKS_PREFIX}/`)) {
      const hdrUser = request.headers.get(INCOMING_WEBHOOK_USER_ID_HEADER)?.trim();
      const hdrOrigin = request.headers.get(INCOMING_WEBHOOK_ORIGIN_HEADER)?.trim();
      if (hdrUser) this.lastKnownAccountId = hdrUser;
      if (hdrOrigin) this.lastKnownOrigin = hdrOrigin;
      return handleInternalIncomingWebhookRequest({
        ctx: this.ctx,
        storage: this.ctx.storage,
        env: this.env,
        request,
        scheduleNextAlarm: async () => {
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "events");
        },
      });
    }
    if (reqPathname === INTERNAL_WEBHOOKS_PREFIX || reqPathname.startsWith(`${INTERNAL_WEBHOOKS_PREFIX}/`)) {
      const hdrUser = request.headers.get(WEBHOOK_INTERNAL_USER_ID_HEADER)?.trim();
      const hdrOrigin = request.headers.get(WEBHOOK_INTERNAL_ORIGIN_HEADER)?.trim();
      if (hdrUser) this.lastKnownAccountId = hdrUser;
      if (hdrOrigin) this.lastKnownOrigin = hdrOrigin;
      return handleInternalWebhookRequest({
        ctx: this.ctx,
        sql: this.ctx.storage.sql,
        env: this.env,
        request,
      });
    }
    if (
      reqPathname === INTERNAL_SERVER_EVENTS_PREFIX ||
      reqPathname.startsWith(`${INTERNAL_SERVER_EVENTS_PREFIX}/`)
    ) {
      const hdrUser = request.headers.get(SERVER_EVENTS_USER_ID_HEADER)?.trim();
      const hdrOrigin = request.headers.get(SERVER_EVENTS_ORIGIN_HEADER)?.trim();
      if (hdrUser) this.lastKnownAccountId = hdrUser;
      if (hdrOrigin) this.lastKnownOrigin = hdrOrigin;
      const effectiveUserId = hdrUser || this.lastKnownAccountId || "account";
      const effectiveOrigin = hdrOrigin || this.lastKnownOrigin || new URL(request.url).origin;
      return handleInternalServerEventsRequest({
        ctx: this.ctx,
        sql: this.ctx.storage.sql,
        env: this.env,
        authEnv: extractAuthEnv(this.env),
        request,
        allowLoopbackHttp: allowsLoopbackEventCallbackHttp(effectiveOrigin),
        waitUntil: (promise) => this.ctx.waitUntil(promise),
        scheduleEventsAlarm: async () => {
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "events");
        },
        resolveReadyServerConfig: async (serverName) => {
          const row = readServerRow(this.ctx.storage.sql, serverName);
          if (!row || resolveEffectiveServerStatus(row) !== "ready") return null;
          const decrypted = await decryptServerRowsWithOAuth({
            sql: this.ctx.storage.sql,
            env: this.env,
            userId: effectiveUserId,
            rows: [row],
            selfOrigin: effectiveOrigin,
            renewGrant: (r, force) => this.renewOAuthGrant(effectiveUserId, r, effectiveOrigin, force),
          });
          if (decrypted.missingOAuthServers.has(serverName)) return null;
          const liveRow = readServerRow(this.ctx.storage.sql, serverName);
          if (!liveRow || resolveEffectiveServerStatus(liveRow) !== "ready") return null;
          return decrypted.servers[0] ?? null;
        },
      });
    }
    if (
      reqPathname === INTERNAL_SEP3415_UPSTREAM_PREFIX ||
      reqPathname.startsWith(`${INTERNAL_SEP3415_UPSTREAM_PREFIX}/`)
    ) {
      const hdrUser = request.headers.get(SEP3415_UPSTREAM_USER_ID_HEADER)?.trim();
      const hdrOrigin = request.headers.get(SEP3415_UPSTREAM_ORIGIN_HEADER)?.trim();
      if (hdrUser) this.lastKnownAccountId = hdrUser;
      if (hdrOrigin) this.lastKnownOrigin = hdrOrigin;
      return handleInternalSep3415UpstreamRequest({
        ctx: this.ctx,
        sql: this.ctx.storage.sql,
        env: this.env,
        request,
      });
    }
    if (request.method === "POST" && reqPathname === INTERNAL_SYNC_STREAM_PATH) {
      const { userId, selfOrigin } = await parseInternalSyncStreamRequest(request);
      return createSyncNdjsonResponse(
        (emit) =>
          this.runtime.locks.sync.runExclusive(() =>
            this.executeSyncSerialized(userId, selfOrigin, 0, undefined, emit),
          ),
        (p) => this.ctx.waitUntil(p),
      );
    }
    return acceptAccountEventWebSocket({
      ctx: this.ctx,
      request,
      isDeviceSessionActive: (deviceId) => {
        const count = this.ctx.storage.sql
          .exec<CountRow>("SELECT COUNT(*) AS count FROM device_sessions WHERE device_id = ? AND expires_at_ms > ?", deviceId, Date.now())
          .toArray()[0]?.count;
        return (count ?? 0) > 0;
      },
    });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    handleAccountEventWebSocketMessage(ws, message);
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try { ws.close(code, reason); } catch { /* already closed */ }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    try { ws.close(1011, "WebSocket error"); } catch { /* already closed */ }
  }

  override async alarm(info?: AlarmInvocationInfo): Promise<void> {
    await this.runtime.scheduler.alarm(info);
    await healFailedMaintenanceAlarms(this.ctx.storage.sql, this.runtime.alarms);
  }

  async login(
    userId: string,
    deviceName: string,
    ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
    allowedServers?: readonly string[],
    kind: SessionKind = "cli",
    meta?: SessionRequestMeta,
  ): Promise<DoResult<DeviceSessionLogin>> {
    return captureDoResult(async () => {
      const validTtl = validateSessionTtlSeconds(ttlSeconds);
      const normalizedAllowed = normalizeAllowedServers(allowedServers);
      await ensureAccountCoreRepos(this.ctx.storage, this.env, this.runtime.locks.repoInit, userId, ensureAccountMetaRow);

      const deviceId = crypto.randomUUID();
      const token = generateDeviceToken(userId);
      const tokenHash = await sha256Hex(token);

      return this.runtime.locks.session.runExclusive(async () => {
        const now = Date.now();
        const expiresAtMs = now + validTtl * 1000;
        const expiresAt = new Date(expiresAtMs).toISOString();

        // Arm the prune alarm BEFORE inserting the session row so a storage fault
        // while scheduling can never leave an orphaned session in SQLite.
        const prevEarliest = queryEarliestSessionExpiry(this.ctx.storage.sql);
        const targetExpiry = computeEarliestPruneTarget(prevEarliest, expiresAtMs);
        const alarmAt = computeNextPruneAlarmTime(targetExpiry, now);
        if (alarmAt !== null) {
          await this.runtime.alarms.pruneExpiredSessions(alarmAt);
        }

        insertDeviceSessionAtomic(this.ctx.storage, {
          deviceId,
          deviceName,
          kind,
          tokenHash,
          createdAt: new Date(now).toISOString(),
          expiresAtMs,
          allowedServersJson: normalizedAllowed !== undefined ? JSON.stringify(normalizedAllowed) : null,
          ...(meta ? { meta } : {}),
        });
        emitAccountEventNow(this.ctx, { type: "session.changed", topic: "sessions", at: new Date(now).toISOString(), deviceId, effect: "created" });

        return {
          userId,
          deviceId,
          deviceName,
          token,
          expiresAt,
          ...(normalizedAllowed !== undefined ? { allowedServers: normalizedAllowed } : {}),
        };
      });
    });
  }

  async listSessions(): Promise<{ sessions: PublicSessionInfo[] }> {
    return { sessions: readPublicSessions(this.ctx.storage.sql, Date.now()) };
  }

  async mcpOAuthCode(
    userId: string,
    action:
      | {
          readonly mode: "create";
          readonly clientId: string;
          readonly clientName: string;
          readonly redirectUri: string;
          readonly codeChallenge: string;
          readonly allowedServers?: readonly string[];
        }
      | {
          readonly mode: "exchange";
          readonly codeHash: string;
          readonly clientId: string;
          readonly redirectUri: string;
          readonly computedChallenge: string;
          readonly meta?: SessionRequestMeta;
        },
  ): Promise<
    DoResult<
      | { readonly code: string; readonly expiresAt: string }
      | { readonly accessToken: string; readonly expiresIn: number; readonly deviceId: string }
    >
  > {
    const armPending = (atMs: number) => this.runtime.alarms.prunePendingOAuth(atMs);
    return captureDoResult(async () => {
      await ensureAccountCoreRepos(this.ctx.storage, this.env, this.runtime.locks.repoInit, userId, ensureAccountMetaRow);
      if (action.mode === "create") {
        const normalizedAllowed = normalizeAllowedServers(action.allowedServers);
        const rawCode = generateOAuthAuthCode(userId);
        const codeHash = await hashOAuthAuthCode(rawCode);
        return this.runtime.locks.session.runExclusive(async () => {
          const now = Date.now();
          const expiresAtMs = now + OAUTH_CODE_TTL_MS;
          await armPendingOAuthPruneAlarm(this.ctx.storage.sql, armPending, expiresAtMs, now);
          insertOAuthAuthCodeRow(this.ctx.storage.sql, {
            codeHash,
            clientId: action.clientId,
            clientName: action.clientName,
            redirectUri: action.redirectUri,
            codeChallenge: action.codeChallenge,
            allowedServersJson: normalizedAllowed !== undefined ? JSON.stringify(normalizedAllowed) : null,
            createdAtMs: now,
            expiresAtMs,
          });
          return { code: rawCode, expiresAt: new Date(expiresAtMs).toISOString() };
        });
      }

      const newDeviceId = crypto.randomUUID();
      const accessToken = generateDeviceToken(userId);
      const newTokenHash = await sha256Hex(accessToken);
      return this.runtime.locks.session.runExclusive(async () => {
        const now = Date.now();
        const expiresIn = DEFAULT_SESSION_TTL_SECONDS;
        const newExpiresAtMs = now + expiresIn * 1000;
        const prevEarliest = queryEarliestSessionExpiry(this.ctx.storage.sql);
        const alarmAt = computeNextPruneAlarmTime(computeEarliestPruneTarget(prevEarliest, newExpiresAtMs), now);
        if (alarmAt !== null) {
          await this.runtime.alarms.pruneExpiredSessions(alarmAt);
        }
        const exchanged = consumeAndExchangeOAuthCodeAtomic(this.ctx.storage, {
          codeHash: action.codeHash,
          clientId: action.clientId,
          redirectUri: action.redirectUri,
          computedChallenge: action.computedChallenge,
          nowMs: now,
          newDeviceId,
          newTokenHash,
          newCreatedAt: new Date(now).toISOString(),
          newExpiresAtMs,
          ...(action.meta ? { meta: action.meta } : {}),
        });
        if (!exchanged.ok) {
          throw new HttpError(400, exchanged.reason, undefined, "invalid_grant");
        }
        return { accessToken, expiresIn, deviceId: newDeviceId };
      });
    });
  }

  async webHandoff(
    userId: string,
    action:
      | { readonly mode: "create"; readonly selfOrigin: string; readonly hostname: string }
      | {
          readonly mode: "redeem";
          readonly handoffToken: string;
          readonly deviceName?: string;
          readonly meta?: SessionRequestMeta;
        },
  ): Promise<DoResult<WebHandoffResult | DeviceSessionLogin>> {
    if (action.mode === "create") {
      return captureDoResult(async () => {
        await ensureAccountMetaRow(this.ctx.storage.sql, userId, action.selfOrigin);
        const now = Date.now();
        const expiresAtMs = now + WEB_HANDOFF_TTL_MS;
        const handoffToken = generateWebHandoffToken(userId);
        const tokenHash = await sha256Hex(handoffToken);
        await armPendingOAuthPruneAlarm(
          this.ctx.storage.sql,
          (atMs) => this.runtime.alarms.prunePendingOAuth(atMs),
          expiresAtMs,
          now,
        );
        this.ctx.storage.transactionSync(() => {
          pruneExpiredPendingOAuthRows(this.ctx.storage.sql, now);
          insertWebHandoffRow(this.ctx.storage.sql, tokenHash, now, expiresAtMs);
        });
        return {
          webLoginUrl: buildWebHandoffUrl(
            action.selfOrigin,
            action.hostname,
            userId,
            handoffToken,
            resolvePublicDomain(this.env.MCPFS_PUBLIC_DOMAIN),
          ),
          expiresAt: new Date(expiresAtMs).toISOString(),
        };
      });
    }

    const tokenHash = await sha256Hex(action.handoffToken);
    const consumed = consumeWebHandoffRow(this.ctx.storage.sql, tokenHash, Date.now());
    if (!consumed) {
      return { ok: false, status: 401, error: "Web sign-in link is invalid, expired, or already used" };
    }
    return this.login(
      userId,
      action.deviceName ?? "Web browser",
      WEB_SESSION_TTL_SECONDS,
      undefined,
      "web",
      action.meta,
    );
  }

  async verifyDeviceToken(
    fullToken: string,
    requestMeta?: SessionRequestMeta,
  ): Promise<VerifiedDeviceSession | null> {
    if (!fullToken) return null;
    const meta = readAccountMetaRow(this.ctx.storage.sql);
    if (!meta) return null;

    const hash = await sha256Hex(fullToken);
    const nowMs = Date.now();
    const rows = this.ctx.storage.sql
      .exec<
        SessionLookupRow & {
          kind: string | null;
          expires_at_ms: number;
          last_active_at: string | null;
          client_ip: string | null;
          location: string | null;
        }
      >(
        `SELECT device_id, device_name, allowed_servers_json, allowed_skills_json, allowed_workspaces_json, kind, expires_at_ms, last_active_at, client_ip, location
         FROM device_sessions
         WHERE token_hash = ? AND expires_at_ms > ?`,
        hash,
        nowMs,
      )
      .toArray();
    const row = rows[0];
    if (!row) return null;
    touchDeviceSessionLastSeen(
      this.ctx.storage.sql,
      row.device_id,
      {
        lastSeenAt: row.last_active_at,
        ip: row.client_ip,
        location: row.location,
      },
      nowMs,
      requestMeta,
    );
    const renewedExpiresAtMs = renewWebSessionIfExpiringSoon(
      this.ctx.storage.sql,
      row.device_id,
      row.kind,
      row.expires_at_ms,
      nowMs,
    );
    if (renewedExpiresAtMs !== null) {
      const nextEarliest = queryEarliestSessionExpiry(this.ctx.storage.sql);
      if (nextEarliest !== null) {
        await this.runtime.alarms.pruneExpiredSessions(nextEarliest);
      }
    }
    const allowedServers = parseStoredAllowedServers(row.allowed_servers_json);
    const allowedSkills = parseStoredScopeList(row.allowed_skills_json);
    const allowedWorkspaces = parseStoredScopeList(row.allowed_workspaces_json);
    return {
      deviceId: row.device_id,
      deviceName: row.device_name,
      userId: meta.user_id,
      ...(allowedServers !== undefined ? { allowedServers } : {}),
      ...(allowedSkills !== undefined ? { allowedSkills } : {}),
      ...(allowedWorkspaces !== undefined ? { allowedWorkspaces } : {}),
      ...(renewedExpiresAtMs !== null ? { renewedExpiresAtMs } : {}),
    };
  }

  async revokeSession(deviceId: string): Promise<DoResult<{ revoked: true; deviceId: string }>> {
    return captureDoResult(() =>
      this.runtime.locks.session.runExclusive(async () => {
        const deleted = revokeSessionAndPauseAgentAtomic(
          this.ctx.storage,
          deviceId,
          new Date().toISOString(),
        );
        if (!deleted) {
          throw new HttpError(404, `Unknown device session "${deviceId}"`);
        }
        closeRevokedDeviceWebSockets(this.ctx, { kind: "device", deviceId });
        emitAccountEventNow(this.ctx, { type: "session.changed", topic: "sessions", at: new Date().toISOString(), deviceId, effect: "revoked" });
        try {
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "sessions");
        } catch {
          // Previously armed earlier alarm still fires and self-cleans safely.
        }
        return { revoked: true as const, deviceId };
      }),
    );
  }

  async revokeAllSessions(exceptDeviceId?: string): Promise<{ revoked: number }> {
    return this.runtime.locks.session.runExclusive(async () => {
      const revoked = revokeAllSessionsAndPauseAgentsAtomic(
        this.ctx.storage,
        new Date().toISOString(),
        exceptDeviceId,
      );
      closeRevokedDeviceWebSockets(this.ctx, { kind: "all", exceptDeviceId });
      if (revoked > 0) {
        emitAccountEventNow(this.ctx, { type: "session.changed", topic: "sessions", at: new Date().toISOString(), effect: "revoked_all" });
      }
      try {
        if (exceptDeviceId) {
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "sessions");
        } else {
          await this.runtime.alarms.pruneExpiredSessions.cancel();
        }
      } catch {
        // Previously armed alarm still fires and self-cleans safely.
      }
      return { revoked };
    });
  }

  async bootstrap(userId: string): Promise<DoResult<BootstrapPayload>> {
    return captureDoResult(async () => {
      const repos = await ensureAccountCoreRepos(this.ctx.storage, this.env, this.runtime.locks.repoInit, userId, ensureAccountMetaRow);
      const home = await ensureAccountHomeRepo(this.ctx.storage, this.env, this.runtime.locks.repoInit, userId, ensureAccountMetaRow);
      const lastSync = readSyncStateRow(this.ctx.storage.sql);
      const servers = readPublicServers(this.ctx.storage.sql);
      const workspaceRows = readWorkspaceRows(this.ctx.storage.sql);

      const [serversToken, skillsToken, homeToken, workspaces] = await Promise.all([
        mintRepoToken(this.env.ARTIFACTS, repos.serversRepo, "read", ARTIFACTS_TOKEN_TTL_SECONDS),
        mintRepoToken(this.env.ARTIFACTS, repos.skillsRepo, "write", ARTIFACTS_TOKEN_TTL_SECONDS),
        mintRepoToken(this.env.ARTIFACTS, home.homeRepo, "write", ARTIFACTS_TOKEN_TTL_SECONDS),
        Promise.all(
          workspaceRows.map(async (ws): Promise<WorkspaceRepoInfo> => {
            const minted = await mintRepoToken(
              this.env.ARTIFACTS,
              ws.repo,
              "write",
              ARTIFACTS_TOKEN_TTL_SECONDS,
            );
            return {
              name: ws.name,
              repo: ws.repo,
              remote: minted.remote,
              token: minted.token,
              expiresAt: minted.expiresAt,
            };
          }),
        ),
      ]);

      return {
        userId,
        serversRepo: {
          name: repos.serversRepo,
          remote: serversToken.remote,
          token: serversToken.token,
          expiresAt: serversToken.expiresAt,
          commit: lastSync?.commit ?? "",
        },
        skillsRepo: {
          name: repos.skillsRepo,
          remote: skillsToken.remote,
          token: skillsToken.token,
          expiresAt: skillsToken.expiresAt,
        },
        homeRepo: {
          name: home.homeRepo,
          remote: homeToken.remote,
          token: homeToken.token,
          expiresAt: homeToken.expiresAt,
        },
        workspaces,
        servers,
      };
    });
  }

  async listServers(): Promise<{ servers: PublicServerInfo[]; lastSync: SyncRecord | null }> {
    return {
      servers: readPublicServers(this.ctx.storage.sql),
      lastSync: readSyncStateRow(this.ctx.storage.sql),
    };
  }

  async upsertServer(
    userId: string,
    input: ServerUpsertInput,
    selfOrigin: string,
  ): Promise<DoResult<ServerUpsertResult>> {
    return captureDoResult(async () => {
      const name = parseValidName(input.name, "server name");
      await ensureAccountMetaRow(this.ctx.storage.sql, userId, selfOrigin);

      const requestedKind = parseServerKind(input.kind);
      let effectiveUrl = input.url;
      let connectorConfig: StoredConnectorConfig | null = null;
      let localConfigJson: string | null = null;
      let localTools: ReturnType<typeof parseLocalToolsList> | null = null;
      let effectiveHeaders: Record<string, string> | undefined = input.headers;

      if (requestedKind === "local") {
        const parsedLocal = parseLocalMcpConfig(input.localConfig);
        localTools = parseLocalToolsList(input.localTools);
        localConfigJson = serializeLocalMcpConfig(parsedLocal);
        effectiveUrl = formatLocalMcpDisplayUrl(parsedLocal);
        effectiveHeaders = undefined;
      } else if (requestedKind !== "mcp") {
        if (!input.connector) {
          throw new HttpError(400, "Missing connector configuration payload");
        }
        connectorConfig = buildValidatedConnectorConfig(input.connector);
        effectiveUrl = connectorConfig.apiOrigin;

        if (requestedKind === "apikey_api") {
          const apiKey = input.connector.apiKey?.trim();
          const headerName = connectorConfig.authHeaderName ?? "Authorization";
          const prefix = connectorConfig.authHeaderPrefix ?? "";
          if (apiKey) {
            effectiveHeaders = {
              ...(input.headers ?? {}),
              [headerName]: `${prefix}${apiKey}`,
            };
          } else if (!input.headers || Object.keys(input.headers).length === 0) {
            throw new HttpError(400, "Field 'apiKey' is required for API-key connectors");
          }
        }
      }

      const existing = readServerRow(this.ctx.storage.sql, name);
      const urlChanged =
        existing !== null && (existing.url !== effectiveUrl || parseServerKind(existing.kind) !== requestedKind);
      const target = { kind: requestedKind, url: effectiveUrl };
      const searchApiKey = isSearchApiKeyMcp(target);
      const preserveHeaders = isCuratedBearerMcp(target) && !urlChanged && input.headers === undefined && existing !== null;
      let hasHeaders = searchApiKey
        ? hasSearchApiKeyHeader(effectiveHeaders)
        : Boolean(effectiveHeaders && Object.keys(effectiveHeaders).length > 0);
      let headersEnc: string | null = null;
      if (preserveHeaders) {
        hasHeaders = existing.has_headers === 1;
        headersEnc = existing.headers_enc;
      }
      if (!preserveHeaders && hasHeaders && effectiveHeaders) {
        headersEnc = await encryptHeaders({
          headers: effectiveHeaders,
          accountId: userId,
          serverName: name,
          masterKeyMaterial: resolveMasterKeyForEnv(this.env, selfOrigin),
        });
      }

      if (requestedKind === "oauth_api" && connectorConfig) {
        const userClient = input.connector?.clientId
          ? {
              clientId: input.connector.clientId,
              clientSecret: input.connector.clientSecret ?? null,
            }
          : null;
        return stagePendingConnectorOAuthServer({
          storage: this.ctx.storage,
          env: this.env,
          armPruneAlarm: (atMs) => this.runtime.alarms.prunePendingOAuth(atMs),
          userId,
          serverName: name,
          connectorConfig,
          client: userClient,
          ...(input.oauthAppId ? { oauthAppId: input.oauthAppId } : {}),
          headersEnc,
          hasHeaders,
          selfOrigin,
          returnTo: input.returnTo ?? null,
        });
      }

      const updatedAt = new Date().toISOString();
      const sameTargetHasOAuth = !urlChanged &&
        Boolean(existing?.oauth_grant_enc || existing?.oauth_discovery_json || existing?.oauth_client_enc);
      const lacksApiKey = searchApiKey && !hasHeaders && !sameTargetHasOAuth;
      const existingDiscoveryJson = !urlChanged ? (existing?.oauth_discovery_json ?? null) : null;
      const targetRequiresOAuth = mcpServerRequiresOAuth({
        kind: requestedKind,
        url: effectiveUrl,
        hasHeaders,
        oauthDiscoveryJson: existingDiscoveryJson,
      });
      const lacksRequiredOAuthGrant =
        targetRequiresOAuth &&
        (existing === null || urlChanged || existing.oauth_grant_enc === null);

      const armPrunePendingOAuth = (atMs: number) => this.runtime.alarms.prunePendingOAuth(atMs);
      const initiateMcpOAuth = async (wwwAuthenticate: string | null): Promise<ServerUpsertResult> => {
        if (existing === null || urlChanged) {
          return stagePendingOAuthServer({
            storage: this.ctx.storage,
            env: this.env,
            armPruneAlarm: armPrunePendingOAuth,
            userId,
            serverName: name,
            url: effectiveUrl,
            headersEnc,
            hasHeaders,
            selfOrigin,
            wwwAuthenticate,
            returnTo: input.returnTo ?? null,
            ...(input.oauthAppId ? { oauthAppId: input.oauthAppId } : {}),
          });
        }
        if (existing.has_headers === 1 && !hasHeaders) {
          // User explicitly switched an existing static-header server back to OAuth:
          // drop stale static headers before preparing the OAuth flow so old API keys/PATs
          // do not leak into pending OAuth rows or subsequent OAuth-authenticated requests.
          this.ctx.storage.sql.exec(
            `UPDATE servers
             SET headers_enc = NULL, has_headers = 0, updated_at = ?
             WHERE name = ? AND oauth_generation = ?`,
            updatedAt,
            name,
            existing.oauth_generation,
          );
        }
        const prep = await prepareOAuthForServerRow(
          this.ctx.storage,
          this.env,
          armPrunePendingOAuth,
          userId,
          name,
          selfOrigin,
          wwwAuthenticate,
          undefined,
          input.returnTo ?? null,
          input.oauthAppId ?? null,
        );
        return {
          status: prep.signInUrl ? "pending_auth" : "needs_client",
          server: name,
          signInUrl: prep.signInUrl,
          flowId: prep.flowId,
        };
      };

      // Probe the target MCP server BEFORE committing so an unauthorized OAuth or
      // Cloudflare Access server never pollutes GET /api/servers, and errors are
      // always attributed to the target server rather than an unrelated sibling.
      const shouldProbeTarget =
        requestedKind === "mcp" &&
        input.sync &&
        !lacksApiKey &&
        !(preserveHeaders && hasHeaders) &&
        (existing === null || urlChanged || hasHeaders || existing.oauth_grant_enc === null);
      if (shouldProbeTarget) {
        const probeConfig: UpstreamServerConfig =
          hasHeaders && effectiveHeaders
            ? { name, url: effectiveUrl, headers: effectiveHeaders }
            : { name, url: effectiveUrl };
        const probePatterns = collectRedactionPatterns([effectiveHeaders]);
        try {
          await discoverAllServers([probeConfig], selfOrigin, extractAuthEnv(this.env));
        } catch (err) {
          if (err instanceof McpCloudflareAccessError) throw err;
          if (err instanceof McpAuthRequiredError) {
            if (searchApiKey && !sameTargetHasOAuth) {
              throw new HttpError(401, "The server rejected the API key");
            }
            return initiateMcpOAuth(err.wwwAuthenticate);
          }
          throw redactError(err, probePatterns);
        }
        // Some OAuth-required MCP servers (e.g. Google Maps) allow unauthenticated
        // tools/list and only reject unauthenticated tools/call. Never mark them ready
        // without an OAuth grant — initiate OAuth using the same contract as the 401 path.
        if (lacksRequiredOAuthGrant) {
          return initiateMcpOAuth(null);
        }
        // Also check RFC 9728 Protected Resource Metadata for non-curated OAuth MCP
        // servers whose initialize/tools/list return HTTP 200 unauthenticated.
        if (!hasHeaders && (existing === null || urlChanged || existing.oauth_grant_enc === null)) {
          const oauthFetch = createOAuthFetch(selfOrigin, extractAuthEnv(this.env));
          const prm = await probeProtectedResourceMetadata(effectiveUrl, oauthFetch);
          if (prm !== null) {
            return initiateMcpOAuth(null);
          }
        }
      }

      const nextStatus: ServerConnectionStatus = lacksApiKey ? "needs_sign_in" : lacksRequiredOAuthGrant
        ? existing !== null && !urlChanged && parseServerStatus(existing.status) === "needs_client"
          ? "needs_client"
          : "needs_sign_in"
        : existing !== null && !urlChanged && !input.sync && !hasHeaders
          ? parseServerStatus(existing.status)
          : "ready";

      const switchingToStaticHeaders =
        requestedKind === "mcp" &&
        hasHeaders &&
        !preserveHeaders &&
        existing !== null &&
        !urlChanged &&
        existing.oauth_grant_enc === null &&
        (existing.oauth_discovery_json !== null || existing.oauth_client_enc !== null);

      // Atomically persist server config (wiping OAuth credentials & advancing
      // oauth_generation when URL changes or when switching an unauthenticated OAuth
      // server to static-header mode) and bump config_version.
      upsertServerRowAtomic(this.ctx.storage, {
        name,
        url: effectiveUrl,
        kind: requestedKind,
        connectorConfigJson: localConfigJson ?? (connectorConfig ? serializeConnectorConfig(connectorConfig) : null),
        headersEnc,
        hasHeaders,
        updatedAt,
        nextStatus,
        urlChanged,
        clearOAuthConfig: switchingToStaticHeaders,
      });
      if (requestedKind === "local" && localTools !== null) {
        upsertServerToolCatalogAtomic(
          this.ctx.storage,
          [{ name, url: effectiveUrl, tools: localTools }],
          updatedAt,
        );
      }
      if (urlChanged || switchingToStaticHeaders) {
        try {
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "oauth");
        } catch {
          // Existing alarm will self-clean safely.
        }
      }

      if (!input.sync) {
        emitAccountEventNow(this.ctx, { type: "server.changed", topic: "servers", at: new Date().toISOString(), server: name, effect: "upserted" });
        return { server: requirePublicServerInfo(this.ctx.storage.sql, name) };
      }

      const sync = await this.runtime.locks.sync.runExclusive(() =>
        this.executeSyncSerialized(userId, selfOrigin),
      );
      emitAccountEventNow(this.ctx, { type: "server.changed", topic: "servers", at: new Date().toISOString(), server: name, effect: "upserted" });
      return { server: requirePublicServerInfo(this.ctx.storage.sql, name), sync };
    });
  }

  async deleteServer(
    userId: string,
    rawName: string,
    selfOrigin: string,
  ): Promise<DoResult<{ deleted: true; sync: SyncRecord }>> {
    return captureDoResult(async () => {
      const name = parseValidName(rawName, "server name");
      await ensureAccountMetaRow(this.ctx.storage.sql, userId, selfOrigin);

      const existingRowBeforeDelete = readServerRow(this.ctx.storage.sql, name);
      const removedSep3415Subs = deleteUpstreamSep3415ForServer(this.ctx.storage.sql, name);

      // Atomically delete server + pending OAuth flows and bump config_version so a
      // storage fault can never leave a deleted server lingering in Artifacts HEAD.
      if (!deleteServerRowAtomic(this.ctx.storage, name)) {
        throw new HttpError(404, `Unknown MCP server "${name}"`);
      }
      if (
        existingRowBeforeDelete &&
        removedSep3415Subs.length > 0 &&
        resolveEffectiveServerStatus(existingRowBeforeDelete) === "ready"
      ) {
        const authEnv = extractAuthEnv(this.env);
        const receiverOrigin = resolveSep3415ReceiverOrigin(
          selfOrigin,
          userId,
          authEnv.MCPFS_PUBLIC_DOMAIN,
        );
        this.ctx.waitUntil(
          (async () => {
            try {
              const decrypted = await decryptServerRowsWithOAuth({
                sql: this.ctx.storage.sql,
                env: this.env,
                userId,
                rows: [existingRowBeforeDelete],
                selfOrigin,
                renewGrant: (r, force) => this.renewOAuthGrant(userId, r, selfOrigin, force),
              });
              if (decrypted.missingOAuthServers.has(name)) return;
              const cfg = decrypted.servers[0];
              if (!cfg) return;
              const client = createUpstreamClient(cfg, selfOrigin, authEnv, { timeoutMs: 8_000 });
              await Promise.allSettled(
                removedSep3415Subs.map((sub) => {
                  let argsObj: Record<string, unknown> = {};
                  try {
                    const parsed: unknown = JSON.parse(sub.argumentsJson);
                    if (isRecord(parsed)) argsObj = parsed;
                  } catch {
                    argsObj = {};
                  }
                  return client.unsubscribeEvent({
                    name: sub.eventName,
                    arguments: argsObj,
                    delivery: {
                      url: buildUpstreamSep3415CallbackUrl(receiverOrigin, name, sub.localId),
                    },
                  });
                }),
              );
            } catch {
              // Best-effort upstream unsubscribe; deleted local row also returns 410 Gone.
            }
          })(),
        );
      }
      try {
        await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "oauth");
      } catch {
        // Previously armed earlier alarm still fires and self-cleans safely.
      }

      const sync = await this.runtime.locks.sync.runExclusive(() =>
        this.executeSyncSerialized(userId, selfOrigin),
      );
      emitAccountEventNow(this.ctx, { type: "server.changed", topic: "servers", at: new Date().toISOString(), server: name, effect: "deleted" });
      return { deleted: true as const, sync };
    });
  }

  async setServerOAuthClient(
    userId: string,
    rawName: string,
    clientInput: OAuthClientInput,
    selfOrigin: string,
    returnTo?: string | null,
  ): Promise<DoResult<SetOAuthClientResult>> {
    return captureDoResult(async () => {
      const name = parseValidName(rawName, "server name");
      await ensureAccountMetaRow(this.ctx.storage.sql, userId, selfOrigin);
      const clientEnc = await encryptJsonEnvelope({
        payload: { clientId: clientInput.clientId, clientSecret: clientInput.clientSecret ?? null },
        purpose: "oauth-client",
        accountId: userId,
        serverName: name,
        masterKeyMaterial: resolveMasterKeyForEnv(this.env, selfOrigin),
      });

      const row = readServerRow(this.ctx.storage.sql, name);
      if (row) {
        const nextStatus: ServerConnectionStatus = row.oauth_grant_enc ? "ready" : "needs_sign_in";
        this.ctx.storage.sql.exec(
          `UPDATE servers
           SET oauth_client_enc = ?, oauth_app_id = NULL, status = ?, last_error = NULL, updated_at = ?
           WHERE name = ?`,
          clientEnc,
          nextStatus,
          new Date().toISOString(),
          name,
        );

        const prep = await prepareOAuthForServerRow(
          this.ctx.storage,
          this.env,
          (atMs) => this.runtime.alarms.prunePendingOAuth(atMs),
          userId,
          name,
          selfOrigin,
          null,
          undefined,
          returnTo ?? null,
        );
        if (!prep.signInUrl) {
          throw new HttpError(502, `Failed to prepare OAuth sign-in URL for server "${name}"`);
        }
        return {
          server: requirePublicServerInfo(this.ctx.storage.sql, name),
          signInUrl: prep.signInUrl,
          flowId: prep.flowId,
        };
      }

      // Attach manual client to a pending OAuth registration without committing to servers yet.
      const now = Date.now();
      const pending = readLatestPendingOAuthServerByName(this.ctx.storage.sql, name, now);
      if (!pending) {
        throw new HttpError(404, `Unknown MCP server "${name}"`);
      }

      const expiresAtMs = now + OAUTH_FLOW_TTL_MS;
      const flowToken = generateOAuthFlowToken(userId);
      const flowHash = await sha256Hex(flowToken);
      const codeVerifier = generatePkceVerifier();
      await armPendingOAuthPruneAlarm(
        this.ctx.storage.sql,
        (atMs) => this.runtime.alarms.prunePendingOAuth(atMs),
        expiresAtMs,
        now,
      );
      const effectiveReturnTo = returnTo ?? pending.return_to ?? null;
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          `INSERT INTO oauth_flows (flow_hash, flow_id, server_name, code_verifier, cookie_nonce_hash, opened, redeemed, created_at_ms, expires_at_ms, return_to)
           VALUES (?, ?, ?, ?, NULL, 0, 0, ?, ?, ?)`,
          flowHash,
          pending.flow_id,
          name,
          codeVerifier,
          now,
          expiresAtMs,
          effectiveReturnTo,
        );
        updatePendingOAuthServerClient(this.ctx.storage.sql, {
          flowId: pending.flow_id,
          flowHash,
          clientEnc,
          expiresAtMs,
        });
      });

      return {
        status: "pending_auth" as const,
        server: name,
        signInUrl:
          parseServerKind(pending.kind) === "oauth_api"
            ? buildConnectorOAuthStartUrl(selfOrigin, flowToken)
            : buildOAuthStartUrl(selfOrigin, flowToken),
        flowId: pending.flow_id,
      };
    });
  }

  async prepareServerSignIn(
    userId: string,
    rawName: string,
    selfOrigin: string,
    returnTo?: string | null,
    oauthAppId?: string | null,
  ): Promise<DoResult<{ status: ServerConnectionStatus; signInUrl: string | null; flowId: string }>> {
    return captureDoResult(async () => {
      const name = parseValidName(rawName, "server name");
      await ensureAccountMetaRow(this.ctx.storage.sql, userId, selfOrigin);
      if (!readServerRow(this.ctx.storage.sql, name)) {
        throw new HttpError(404, `Unknown MCP server "${name}"`);
      }
      return prepareOAuthForServerRow(
        this.ctx.storage,
        this.env,
        (atMs) => this.runtime.alarms.prunePendingOAuth(atMs),
        userId,
        name,
        selfOrigin,
        null,
        undefined,
        returnTo ?? null,
        oauthAppId ?? null,
      );
    });
  }

  async getOAuthFlowStatus(
    flowId: string,
    allowedServers?: readonly string[],
  ): Promise<DoResult<OAuthFlowStatusResponse>> {
    return captureDoResult(async () => {
      const now = Date.now();
      const pending = readPendingOAuthServerByFlowId(this.ctx.storage.sql, flowId);
      if (!pending || pending.expires_at_ms <= now) {
        throw new HttpError(404, "Unknown or expired OAuth flow");
      }
      if (allowedServers !== undefined && !allowedServers.includes(pending.server_name)) {
        throw new HttpError(
          403,
          `Device session is not allowed to inspect OAuth flow for server "${pending.server_name}"`,
        );
      }
      const status = parsePendingOAuthStatus(pending.status);
      return {
        status,
        server: pending.server_name,
        ...(status === "ready" && pending.tools_count !== null
          ? { toolsCount: pending.tools_count }
          : {}),
        ...(status === "failed" && pending.error ? { error: pending.error } : {}),
      };
    });
  }

  async openOAuthFlow(
    userId: string,
    fullFlowToken: string,
    selfOrigin: string,
  ): Promise<DoResult<OpenedOAuthFlow>> {
    return captureDoResult(async () => {
      await ensureAccountMetaRow(this.ctx.storage.sql, userId, selfOrigin);
      const flowHash = await sha256Hex(fullFlowToken);
      const now = Date.now();
      const flow = readOAuthFlowRow(this.ctx.storage.sql, flowHash);
      if (!flow || flow.expires_at_ms <= now || flow.redeemed === 1) {
        throw new HttpError(400, "OAuth sign-in link is invalid, expired, or already used");
      }

      const pending = readPendingOAuthServerByFlowHash(this.ctx.storage.sql, flowHash);
      const existingRow = readServerRow(this.ctx.storage.sql, flow.server_name);
      const oauthConfig =
        pending && pending.expires_at_ms > now ? pending : existingRow;
      const isConnector = parseServerKind(oauthConfig?.kind) === "oauth_api";
      const connectorConfig = isConnector
        ? parseConnectorConfigJson(oauthConfig?.connector_config_json ?? null)
        : null;
      const discovery = isConnector ? null : parseStoredDiscovery(oauthConfig?.oauth_discovery_json ?? null);
      if (!oauthConfig || (!isConnector && !discovery) || (isConnector && !connectorConfig) || !oauthConfig.oauth_client_enc) {
        throw new HttpError(400, "Server OAuth client configuration is missing");
      }

      const masterKey = resolveMasterKeyForEnv(this.env, selfOrigin);
      const client = await decryptStoredOAuthClient(
        userId,
        flow.server_name,
        oauthConfig.oauth_client_enc,
        masterKey,
      );
      if (!client) {
        throw new HttpError(500, "Stored OAuth client configuration could not be decrypted");
      }

      // Rotate the CSRF cookie nonce on every open before redemption so opening the link
      // in the wrong browser (or a link previewer) never burns it — pasting the same URL
      // into the right browser rebinds the flow and invalidates the earlier browser's cookie.
      const cookieNonce = generateFlowCookieNonce();
      const nonceHash = await sha256Hex(cookieNonce);
      const updated = this.ctx.storage.sql
        .exec<{ [key: string]: SqlStorageValue; flow_hash: string }>(
          `UPDATE oauth_flows
           SET opened = 1, cookie_nonce_hash = ?, requested_google_scope = ?
           WHERE flow_hash = ? AND redeemed = 0 AND expires_at_ms > ?
           RETURNING flow_hash`,
          nonceHash,
          requiredGoogleScope(connectorConfig),
          flowHash,
          now,
        )
        .toArray();
      if (updated.length === 0) {
        throw new HttpError(400, "OAuth sign-in link was already used or expired");
      }

      const codeChallenge = await computePkceChallenge(flow.code_verifier);
      const state = await sealFlowState(
        {
          v: 1,
          accountId: userId,
          serverName: flow.server_name,
          flowHash,
          nonceHash,
          exp: flow.expires_at_ms,
        },
        masterKey,
      );
      let authorizeUrl: string;
      if (isConnector && connectorConfig) {
        authorizeUrl = buildConnectorAuthorizationUrl({
          config: connectorConfig,
          client,
          callbackUrl: buildConnectorOAuthCallbackUrl(selfOrigin),
          codeChallenge,
          state,
        });
      } else if (discovery) {
        authorizeUrl = buildOAuthAuthorizationUrl({
          discovery,
          client,
          callbackUrl: buildOAuthCallbackUrl(selfOrigin),
          codeChallenge,
          state,
        });
      } else {
        throw new HttpError(400, "Server OAuth discovery configuration is missing");
      }
      return { authorizeUrl, cookieNonce, serverName: flow.server_name };
    });
  }

  private getCompletingOAuthFlowsMap(): Map<string, Promise<void>> {
    if (this.runtime?.completingOAuthFlows) {
      return this.runtime.completingOAuthFlows;
    }
    if (!this.fallbackCompletingOAuthFlows) {
      this.fallbackCompletingOAuthFlows = new Map();
    }
    return this.fallbackCompletingOAuthFlows;
  }

  private async pollOAuthFlowTerminal(
    flowHash: string,
    deadline: number,
  ): Promise<OAuthFlowRow | null> {
    const latest = readOAuthFlowRow(this.ctx.storage.sql, flowHash);
    if (
      !latest ||
      latest.redeemed !== 1 ||
      resolveRecordedOAuthFlowOutcome(latest) ||
      Date.now() >= deadline
    ) {
      return latest;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, OAUTH_FLOW_SQL_POLL_INTERVAL_MS));
    return this.pollOAuthFlowTerminal(flowHash, deadline);
  }

  private async waitForOAuthFlowTerminal(flowHash: string): Promise<OAuthFlowRow | null> {
    const inflight = this.getCompletingOAuthFlowsMap().get(flowHash);
    if (inflight) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          inflight,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, OAUTH_FLOW_INFLIGHT_WAIT_MS);
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
      const afterInflight = readOAuthFlowRow(this.ctx.storage.sql, flowHash);
      if (!afterInflight || resolveRecordedOAuthFlowOutcome(afterInflight)) {
        return afterInflight;
      }
    }

    // Bounded fallback poll in case another handle or test harness updates SQLite
    // while a redeemed flow is finishing.
    return this.pollOAuthFlowTerminal(flowHash, Date.now() + OAUTH_FLOW_SQL_POLL_MAX_MS);
  }

  private async awaitCompletedOAuthFlowResult(flowHash: string): Promise<CompletedOAuthFlowResult> {
    const latest = await this.waitForOAuthFlowTerminal(flowHash);
    if (latest) {
      const recorded = resolveRecordedOAuthFlowOutcome(latest);
      if (recorded) {
        if (recorded.ok) {
          return recorded.value;
        }
        rethrowRecordedOAuthFlowError(toCompletedOAuthFlowError(recorded));
      }
      if (latest.redeemed === 1 && latest.expires_at_ms > Date.now()) {
        throw new HttpError(
          503,
          OAUTH_FLOW_IN_PROGRESS_MESSAGE,
          undefined,
          "oauth_in_progress",
        );
      }
    }
    throw new HttpError(400, "OAuth flow is invalid, expired, or already completed");
  }

  /**
   * Strictly read-only lookup for an already-redeemed OAuth flow's terminal outcome.
   *
   * Used by the callback route when the browser flow cookie is absent (e.g., user reloads
   * the callback URL after the first response cleared the cookie via `Set-Cookie: Max-Age=0`).
   * Because this method never mutates `oauth_flows`, never exchanges an authorization code,
   * never sets a session cookie, and returns `null` unless the flow was already redeemed with
   * a matching `cookie_nonce_hash` (from the AEAD-sealed state) and is still unexpired, an
   * attacker cannot use it to commit a login-CSRF grant or read another account's data.
   */
  async getCompletedOAuthFlowOutcome(params: {
    readonly flowHash: string;
    readonly expectedNonceHash: string;
  }): Promise<DoResult<DoResult<CompletedOAuthFlowResult> | null>> {
    return captureDoResult(async () => {
      const now = Date.now();
      const flow = readOAuthFlowRow(this.ctx.storage.sql, params.flowHash);
      if (
        !flow ||
        flow.expires_at_ms <= now ||
        flow.opened !== 1 ||
        flow.redeemed !== 1 ||
        !flow.cookie_nonce_hash ||
        !timingSafeEqualHex(flow.cookie_nonce_hash, params.expectedNonceHash)
      ) {
        return null;
      }
      if (!this.getCompletingOAuthFlowsMap().has(params.flowHash)) {
        const immediate = resolveRecordedOAuthFlowOutcome(flow);
        if (immediate) {
          return immediate;
        }
      }
      const latest = await this.waitForOAuthFlowTerminal(params.flowHash);
      if (!latest || latest.expires_at_ms <= Date.now()) {
        return null;
      }
      const recorded = resolveRecordedOAuthFlowOutcome(latest);
      if (recorded) {
        return recorded;
      }
      if (latest.redeemed === 1) {
        return {
          ok: false,
          status: 503,
          error: OAUTH_FLOW_IN_PROGRESS_MESSAGE,
          errorCode: "oauth_in_progress",
        };
      }
      return null;
    });
  }

  async completeOAuthFlow(
    userId: string,
    params: {
      readonly flowHash: string;
      readonly cookieNonceHash: string;
      readonly code: string;
      readonly selfOrigin: string;
      readonly oauthError?: string;
    },
  ): Promise<DoResult<CompletedOAuthFlowResult>> {
    return captureDoResult(async () => {
      await ensureAccountMetaRow(this.ctx.storage.sql, userId, params.selfOrigin);
      const now = Date.now();
      const flow = readOAuthFlowRow(this.ctx.storage.sql, params.flowHash);
      if (!flow || flow.expires_at_ms <= now || flow.opened !== 1) {
        throw new HttpError(400, "OAuth flow is invalid, expired, or already completed");
      }
      if (!flow.cookie_nonce_hash || !timingSafeEqualHex(flow.cookie_nonce_hash, params.cookieNonceHash)) {
        throw new HttpError(403, "OAuth flow cookie mismatch (CSRF protection)");
      }

      if (flow.redeemed !== 0) {
        if (!this.getCompletingOAuthFlowsMap().has(params.flowHash)) {
          const immediate = resolveRecordedOAuthFlowOutcome(flow);
          if (immediate) {
            if (immediate.ok) {
              return immediate.value;
            }
            rethrowRecordedOAuthFlowError(toCompletedOAuthFlowError(immediate));
          }
        }
        return this.awaitCompletedOAuthFlowResult(params.flowHash);
      }

      const burned = this.ctx.storage.sql
        .exec<{ [key: string]: SqlStorageValue; flow_hash: string }>(
          `UPDATE oauth_flows SET redeemed = 1
           WHERE flow_hash = ? AND opened = 1 AND redeemed = 0
           RETURNING flow_hash`,
          params.flowHash,
        )
        .toArray();
      if (burned.length === 0) {
        return this.awaitCompletedOAuthFlowResult(params.flowHash);
      }

      // Register the in-flight completion handle synchronously before yielding to any
      // `await` so concurrent duplicate callbacks inside this DO wait for this attempt's
      // terminal outcome instead of failing with "already completed".
      let resolveInflight!: () => void;
      const inflightPromise = new Promise<void>((resolve) => {
        resolveInflight = resolve;
      });
      const inflightMap = this.getCompletingOAuthFlowsMap();
      inflightMap.set(params.flowHash, inflightPromise);

      let grantCommitted = false;
      let resolvedClient: OAuthClient | null = null;
      let resolvedGrant: OAuthGrant | null = null;
      const getExplicitFlowSecrets = (): readonly (string | null | undefined)[] => [
        resolvedClient?.clientSecret,
        resolvedGrant?.accessToken,
        resolvedGrant?.refreshToken,
      ];
      const getContextFlowSecrets = (): readonly (string | null | undefined)[] => [
        flow.code_verifier,
        params.code,
      ];
      try {
        const pending = readPendingOAuthServerByFlowHash(this.ctx.storage.sql, params.flowHash);
        const flowId = pending?.flow_id ?? flow.flow_id;
        const returnTo = flow.return_to ?? pending?.return_to ?? null;

        if (params.oauthError) {
          const safeOAuthError = params.oauthError
            .trim()
            .slice(0, MAX_OAUTH_PROVIDER_ERROR_CODE_LENGTH);
          const errMsg = `The MCP provider declined sign-in (${safeOAuthError}).`;
          if (flowId) {
            await recordTerminalPendingStatus(
              this.ctx.storage.sql,
              (atMs) => this.runtime.alarms.prunePendingOAuth(atMs),
              { flowId, status: "failed", error: errMsg, nowMs: now },
            );
          }
          throw new HttpError(
            400,
            errMsg,
            undefined,
            "oauth_declined",
            returnTo ? { returnTo } : undefined,
          );
        }

        const existingRow = readServerRow(this.ctx.storage.sql, flow.server_name);
        const activePending = pending && pending.expires_at_ms > now ? pending : null;
        if (existingRow && activePending && activePending.url !== existingRow.url) {
          throw new HttpError(
            409,
            `Server "${flow.server_name}" URL changed while sign-in was in progress; start sign-in again`,
          );
        }
        const oauthConfig = activePending ?? existingRow;
        const isConnector = parseServerKind(oauthConfig?.kind) === "oauth_api";
        const connectorConfig = isConnector
          ? parseConnectorConfigJson(oauthConfig?.connector_config_json ?? null)
          : null;
        const discovery = isConnector ? null : parseStoredDiscovery(oauthConfig?.oauth_discovery_json ?? null);
        if (!oauthConfig || (!isConnector && !discovery) || (isConnector && !connectorConfig) || !oauthConfig.oauth_client_enc) {
          throw new HttpError(404, `Unknown or unconfigured MCP server "${flow.server_name}"`);
        }

        const masterKey = resolveMasterKeyForEnv(this.env, params.selfOrigin);
        const client = await decryptStoredOAuthClient(
          userId,
          flow.server_name,
          oauthConfig.oauth_client_enc,
          masterKey,
        );
        if (!client) {
          throw new HttpError(500, "Stored OAuth client configuration could not be decrypted");
        }
        resolvedClient = client;

        let grant: OAuthGrant;
        try {
          const fetchImpl = createOAuthFetch(params.selfOrigin, extractAuthEnv(this.env));
          if (isConnector && connectorConfig) {
            const tpl = findConnectorTemplate(connectorConfig.templateId);
            grant = await exchangeConnectorOAuthCode({
              requestedScope: flow.requested_google_scope,
              config: connectorConfig,
              client,
              code: params.code,
              codeVerifier: flow.code_verifier,
              callbackUrl: buildConnectorOAuthCallbackUrl(params.selfOrigin),
              ...(tpl?.oauth?.adaptTokenResponse ? { adaptTokenResponse: tpl.oauth.adaptTokenResponse } : {}),
              fetchImpl,
              nowMs: now,
            });
          } else if (discovery) {
            grant = await exchangeOAuthCode({
              discovery,
              client,
              code: params.code,
              codeVerifier: flow.code_verifier,
              callbackUrl: buildOAuthCallbackUrl(params.selfOrigin),
              fetchImpl,
              nowMs: now,
            });
          } else {
            throw new HttpError(400, "Server OAuth discovery configuration is missing");
          }
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = sanitizeOAuthFlowErrorMessage(
            rawMsg,
            getExplicitFlowSecrets(),
            getContextFlowSecrets(),
          );
          if (flowId) {
            await recordTerminalPendingStatus(
              this.ctx.storage.sql,
              (atMs) => this.runtime.alarms.prunePendingOAuth(atMs),
              { flowId, status: "failed", error: safeMsg, nowMs: now },
            );
          }
          throw err;
        }
        resolvedGrant = grant;

        const requiredScope = requiredGoogleScope(connectorConfig);
        const missingScopes = discovery?.scopes.length
          ? findMissingOAuthScopesForDiscovery(discovery, grant.grantedScopes) : [];
        const scopeError = requiredScope && !grant.grantedScopes?.includes(requiredScope)
          ? missingGoogleScopeMessage(requiredScope)
          : missingScopes.length ? formatMissingScopeError(oauthConfig.url, missingScopes) : null;
        if (scopeError) {
          if (existingRow) {
            markServerNeedsSignInRow(
              this.ctx.storage.sql,
              flow.server_name,
              existingRow.oauth_generation,
              scopeError,
            );
          }
          if (flowId) {
            await recordTerminalPendingStatus(
              this.ctx.storage.sql,
              (atMs) => this.runtime.alarms.prunePendingOAuth(atMs),
              { flowId, status: "failed", error: scopeError, nowMs: now },
            );
          }
          throw new HttpError(
            400,
            scopeError,
            undefined,
            "oauth_missing_scope",
            returnTo ? { returnTo } : undefined,
          );
        }

        const grantEnc = await encryptJsonEnvelope({
          payload: grant,
          purpose: "oauth-grant",
          accountId: userId,
          serverName: flow.server_name,
          masterKeyMaterial: masterKey,
        });

        // Arm the proactive refresh alarm BEFORE persisting the grant so a storage
        // fault cannot leave an expiring OAuth grant without a scheduled refresh.
        if (grant.expiresAtMs !== null) {
          const prevEarliest = queryEarliestOAuthExpiry(this.ctx.storage.sql);
          const targetExpiry = computeEarliestPruneTarget(prevEarliest, grant.expiresAtMs);
          const alarmAt = computeNextOAuthRefreshAlarmTime(targetExpiry, now);
          if (alarmAt !== null) {
            await this.runtime.alarms.refreshOAuthGrants(alarmAt);
          }
        }

        // Write-ahead durable sync: enqueue follow-up sync BEFORE committing the server
        // row so even an abrupt DO eviction / output-gate break right after commit still
        // converges Artifacts + tool_catalog automatically on the next alarm tick.
        const preCommitMeta = readAccountMetaRow(this.ctx.storage.sql);
        if (preCommitMeta) {
          await scheduleFollowupSyncOp(
            this.runtime.ops,
            userId,
            preCommitMeta.user_slug,
            preCommitMeta.config_version + 1,
            params.selfOrigin,
          );
        }

        const buildCompletedResult = (
          gen: number,
          discoveredToolsCount?: number,
          postSyncStatus?: ServerConnectionStatus,
          postSyncError?: string,
        ): CompletedOAuthFlowResult => ({
          serverName: flow.server_name,
          serverUrl: oauthConfig.url,
          ...(connectorConfig?.templateId ? { templateId: connectorConfig.templateId } : {}),
          generation: gen,
          ...(discoveredToolsCount !== undefined ? { toolsCount: discoveredToolsCount } : {}),
          ...(postSyncStatus && postSyncStatus !== "ready" ? { serverStatus: postSyncStatus } : {}),
          ...(postSyncError !== undefined ? { syncError: postSyncError } : {}),
          ...(returnTo ? { returnTo } : {}),
        });

        const updatedAt = new Date(now).toISOString();
        let generation: number;
        if (existingRow) {
          const nextOAuthAppId = activePending
            ? (activePending.oauth_app_id ?? null)
            : (existingRow.oauth_app_id ?? null);
          generation = this.ctx.storage.transactionSync(() => {
            const nextGen = allocateNextOAuthGeneration(this.ctx.storage.sql);
            this.ctx.storage.sql.exec(
              `UPDATE servers
               SET connector_config_json = COALESCE(?, connector_config_json),
                   oauth_discovery_json = COALESCE(?, oauth_discovery_json),
                   oauth_client_enc = COALESCE(?, oauth_client_enc),
                   oauth_app_id = ?,
                   oauth_grant_enc = ?,
                   oauth_verified_scope = ?,
                   oauth_expires_at_ms = ?,
                   oauth_generation = ?,
                   status = 'ready',
                   last_error = NULL,
                   updated_at = ?
               WHERE name = ?`,
              oauthConfig.connector_config_json,
              oauthConfig.oauth_discovery_json,
              oauthConfig.oauth_client_enc,
              nextOAuthAppId,
              grantEnc,
              requiredScope,
              grant.expiresAtMs,
              nextGen,
              updatedAt,
              flow.server_name,
            );
            bumpAccountConfigVersion(this.ctx.storage.sql);
            recordOAuthFlowTerminalResult(
              this.ctx.storage.sql,
              params.flowHash,
              buildCompletedResult(nextGen),
              Date.now(),
            );
            return nextGen;
          });
        } else if (pending) {
          generation = promotePendingOAuthServerAtomic(this.ctx.storage, {
            pending,
            grantEnc,
            verifiedScope: requiredScope,
            expiresAtMs: grant.expiresAtMs,
            updatedAt,
            onCommitted: (nextGen) => {
              recordOAuthFlowTerminalResult(
                this.ctx.storage.sql,
                params.flowHash,
                buildCompletedResult(nextGen),
                Date.now(),
              );
            },
          });
        } else {
          throw new HttpError(404, `Unknown or unconfigured MCP server "${flow.server_name}"`);
        }
        grantCommitted = true;

        let toolsCount: number | undefined;
        let syncThrownError: string | undefined;
        const captureToolCount = (discovered: readonly DiscoveredServer[]): void => {
          toolsCount = findServerToolCount(discovered, flow.server_name);
        };
        try {
          await this.runtime.locks.sync.runExclusive(() =>
            this.executeSyncSerialized(userId, params.selfOrigin, 0, captureToolCount),
          );
        } catch (syncErr) {
          // Server & OAuth grant stay durably committed; record truthful error status
          // and enqueue follow-up sync so Artifacts + tool_catalog converge on retry.
          const redacted = redactError(
            syncErr,
            buildOAuthFlowErrorRedactionPatterns(
              getExplicitFlowSecrets(),
              getContextFlowSecrets(),
            ),
          );
          syncThrownError = formatPostConnectSyncError(redacted.message);
          this.ctx.storage.sql.exec(
            `UPDATE servers
             SET status = 'error',
                 last_error = ?,
                 updated_at = ?
             WHERE name = ? AND oauth_generation = ? AND status = 'ready'`,
            syncThrownError,
            new Date().toISOString(),
            flow.server_name,
            generation,
          );
          const postCommitMeta = readAccountMetaRow(this.ctx.storage.sql);
          if (postCommitMeta) {
            await scheduleFollowupSyncOp(
              this.runtime.ops,
              userId,
              postCommitMeta.user_slug,
              postCommitMeta.config_version,
              params.selfOrigin,
            );
          }
        }

        const postSyncRow = readServerRow(this.ctx.storage.sql, flow.server_name);
        const postSyncStatus: ServerConnectionStatus = postSyncRow
          ? resolveEffectiveServerStatus(postSyncRow)
          : "ready";
        let syncError: string | undefined;
        if (postSyncStatus !== "ready") {
          const rawErr =
            postSyncStatus === "error"
              ? (syncThrownError ?? postSyncRow?.last_error ?? "")
              : (postSyncRow?.last_error ?? syncThrownError ?? "");
          if (postSyncStatus === "error") {
            syncError = rawErr
              ? formatPostConnectSyncError(rawErr)
              : "Connected, but tools could not be loaded. Click Sync to retry.";
            if (
              postSyncRow &&
              postSyncRow.last_error !== syncError &&
              postSyncRow.oauth_generation === generation
            ) {
              this.ctx.storage.sql.exec(
                `UPDATE servers SET last_error = ?, updated_at = ? WHERE name = ? AND oauth_generation = ?`,
                syncError,
                new Date().toISOString(),
                flow.server_name,
                generation,
              );
            }
          } else {
            syncError =
              rawErr || "Sign-in completed, but this server still requires authentication.";
          }
        }

        const finalResult = buildCompletedResult(
          generation,
          toolsCount,
          postSyncStatus,
          syncError,
        );
        if (toolsCount !== undefined || syncError !== undefined) {
          recordOAuthFlowTerminalResult(
            this.ctx.storage.sql,
            params.flowHash,
            finalResult,
            Date.now(),
          );
        }

        if (flowId) {
          await recordTerminalPendingStatus(
            this.ctx.storage.sql,
            (atMs) => this.runtime.alarms.prunePendingOAuth(atMs),
            syncError !== undefined
              ? {
                  flowId,
                  status: "failed",
                  error: syncError,
                  nowMs: Date.now(),
                }
              : {
                  flowId,
                  status: "ready",
                  ...(toolsCount !== undefined ? { toolsCount } : {}),
                  nowMs: Date.now(),
                },
          );
        }

        emitAccountEventNow(this.ctx, { type: "server.changed", topic: "servers", at: new Date().toISOString(), server: flow.server_name, effect: "oauth_updated" });
        return finalResult;
      } catch (err) {
        if (!grantCommitted) {
          const sanitized = toCompletedOAuthFlowError(
            toDoFailure(err),
            getExplicitFlowSecrets(),
            getContextFlowSecrets(),
          );
          recordOAuthFlowTerminalError(
            this.ctx.storage.sql,
            params.flowHash,
            sanitized,
            Date.now(),
          );
          rethrowRecordedOAuthFlowError(sanitized);
        }
        throw err;
      } finally {
        if (inflightMap.get(params.flowHash) === inflightPromise) {
          inflightMap.delete(params.flowHash);
        }
        resolveInflight();
      }
    });
  }

  async syncNow(userId: string, selfOrigin: string): Promise<DoResult<SyncRecord>> {
    return captureDoResult(() =>
      this.runtime.locks.sync.runExclusive(() => this.executeSyncSerialized(userId, selfOrigin)),
    );
  }

  async enqueueSync(
    userId: string,
    selfOrigin: string,
    idempotencyKey?: string,
  ): Promise<DoResult<{ operationId: string; configVersion: number }>> {
    return captureDoResult(async () => {
      const meta = await ensureAccountMetaRow(this.ctx.storage.sql, userId, selfOrigin);
      const opId =
        idempotencyKey ?? `sync:${meta.user_slug}:v${meta.config_version}:${crypto.randomUUID()}`;
      try {
        await this.runtime.ops.syncServers({
          id: opId,
          payload: { userId, selfOrigin, configVersion: meta.config_version },
        });
      } catch (err) {
        if (
          err instanceof DuplicateDurableCallError ||
          err instanceof DuplicateDurablePayloadError
        ) {
          throw new HttpError(409, err.message);
        }
        throw err;
      }
      return { operationId: opId, configVersion: meta.config_version };
    });
  }

  async getSyncOperation(opId: string): Promise<DurableOperationResult<SyncRecord>> {
    return this.runtime.ops.syncServers.getResult(opId);
  }

  async listWorkspaces(
    userId: string,
    options?: ListWorkspacesOptions,
  ): Promise<DoResult<WorkspaceRepoInfo[]>> {
    return captureDoResult(async () => {
      await ensureAccountMetaRow(this.ctx.storage.sql, userId);
      const rows = readWorkspaceRows(this.ctx.storage.sql);
      const includeTokens = options?.includeTokens ?? true;
      const includeSummaries = options?.includeSummaries ?? true;
      const wsRows: WorkspaceRepoInfo[] = includeTokens
        ? await Promise.all(
            rows.map(async (row): Promise<WorkspaceRepoInfo> => {
              const minted = await mintRepoToken(this.env.ARTIFACTS, row.repo, "write", ARTIFACTS_TOKEN_TTL_SECONDS);
              return { name: row.name, repo: row.repo, remote: minted.remote, token: minted.token, expiresAt: minted.expiresAt, createdAt: row.created_at };
            }),
          )
        : rows.map((row): WorkspaceRepoInfo => ({ name: row.name, repo: row.repo, remote: row.remote, token: "", expiresAt: "", createdAt: row.created_at }));
      if (!includeSummaries) return wsRows;
      return enrichWorkspacesWithSummaries(wsRows, {
        artifacts: this.env.ARTIFACTS,
        cache: buildDoArtifactsCacheContext(this.ctx),
      });
    });
  }



  async ensureWorkspace(
    userId: string,
    rawName: string,
    options?: { readonly allowRecreateDeleted?: boolean },
  ): Promise<DoResult<WorkspaceRepoInfo & { created: boolean }>> {
    return captureDoResult(async () => {
      const result = await ensureWorkspaceRepo({
        sql: this.ctx.storage.sql,
        artifacts: this.env.ARTIFACTS,
        userId,
        rawName,
        tokenTtlSeconds: ARTIFACTS_TOKEN_TTL_SECONDS,
        ensureMeta: ensureAccountMetaRow,
        workspaceLock: this.runtime.locks.workspace,
        ...(options?.allowRecreateDeleted !== undefined
          ? { allowRecreateDeleted: options.allowRecreateDeleted }
          : {}),
      });
      if (result.created) {
        emitAccountEventNow(this.ctx, { type: "workspace.changed", topic: "workspaces", at: new Date().toISOString(), workspace: result.name, effect: "created" });
      }
      return result;
    });
  }

  async deleteWorkspace(rawName: string): Promise<DoResult<{ deleted: true }>> {
    return captureDoResult(async () => {
      const { name, repo } = await deleteWorkspaceRepo({
        sql: this.ctx.storage.sql,
        artifacts: this.env.ARTIFACTS,
        rawName,
        workspaceLock: this.runtime.locks.workspace,
      });
      this.runtime.locks.repoWrites.delete(`ws:${name}`);
      getDoReadTokenCache(this.ctx).invalidate(repo);
      deleteRepoSummaryFromSql(this.ctx.storage.sql, repo);
      emitAccountEventNow(this.ctx, { type: "workspace.changed", topic: "workspaces", at: new Date().toISOString(), workspace: name, effect: "deleted" });
      return { deleted: true as const };
    });
  }

  async repoFiles(
    userId: string,
    action: RepoFileAction,
    selfOrigin: string,
  ): Promise<DoResult<RepoFileActionResult>> {
    const repoLockKey =
      action.scope === "skills"
        ? "skills"
        : action.scope === "github" || action.scope === "gitlab"
          ? action.scope
          : `ws:${action.workspace}`;
    const res = await captureDoResult(() =>
      executeAccountRepoFileAction({
        storage: this.ctx.storage,
        env: this.env,
        repoInitLock: this.runtime.locks.repoInit,
        repoWriteLock: getOrCreateMutex(this.runtime.locks.repoWrites, repoLockKey),
        userId,
        action,
        selfOrigin,
        cache: buildDoArtifactsCacheContext(this.ctx, selfOrigin),
      }),
    );
    if (res.ok) {
      if (action.scope === "workspace" && action.op === "import" && "workspace" in res.value) {
        emitAccountEventNow(this.ctx, {
          type: "workspace.changed",
          topic: "workspaces",
          at: new Date().toISOString(),
          workspace: res.value.workspace,
          effect: "created",
        });
      }
      emitResourceFileEvents(this.ctx, action, res.value);
    }
    return res;
  }

  async agents(userId: string, action: AgentAction, selfOrigin: string): Promise<DoResult<AgentActionResult>> {
    const reschedule = () => rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "sessions").catch(ignoreError);
    const res = await captureDoResult(() => executeAccountAgentAction({
      storage: this.ctx.storage, env: this.env, sessionLock: this.runtime.locks.session,
      armPruneSessions: (atMs) => this.runtime.alarms.pruneExpiredSessions(atMs),
      rescheduleSessionsAlarm: reschedule, userId, action, selfOrigin,
    }));
    if (res.ok) {
      emitAgentMutationEvent(this.ctx, action);
    }
    return res;
  }

  async providers(userId: string, action: ProviderAction, selfOrigin: string): Promise<DoResult<ProviderActionResult>> {
    return captureDoResult(() => executeAccountProviderAction({
      storage: this.ctx.storage, env: this.env, userId, action, selfOrigin,
    }));
  }

  async oauthApps(userId: string, action: OAuthAppAction, selfOrigin: string): Promise<DoResult<OAuthAppActionResult>> {
    return captureDoResult(() => executeAccountOAuthAppsOrConnectAction({
      storage: this.ctx.storage,
      env: this.env,
      armPruneAlarm: (atMs) => this.runtime.alarms.prunePendingOAuth(atMs),
      userId,
      action,
      selfOrigin,
    }));
  }

  async invokeTool(
    userId: string,
    input: RpcCallInput,
    selfOrigin: string,
    caller?: RpcCallerContext,
  ): Promise<DoResult<McpToolCallResult>> {
    const deviceId = caller?.deviceId ?? "unknown";
    const executeUpstream = () =>
      runUpstreamToolCall({
        ctx: this.ctx,
        storage: this.ctx.storage,
        env: this.env,
        armPrunePendingOAuth: (atMs) => this.runtime.alarms.prunePendingOAuth(atMs),
        renewGrant: (row, force) => this.renewOAuthGrant(userId, row, selfOrigin, force),
        userId,
        input,
        selfOrigin,
      });
    const armPruneCallLog = (atMs: number) => this.runtime.alarms.pruneCallLog(atMs);
    const res = await captureDoResult(() =>
      this.runtime.rpcLimiter.run(deviceId, () =>
        runAuditedRpcCall({
          sql: this.ctx.storage.sql,
          auditLock: this.runtime.locks.audit,
          armPruneCallLog,
          input,
          deviceId,
          allowedServers: caller?.allowedServers,
          ...(caller?.requestMeta ? { requestMeta: caller.requestMeta } : {}),
          executeUpstream,
        }),
      ),
    );
    emitAccountEventNow(this.ctx, { type: "activity.recorded", topic: "activity", at: new Date().toISOString(), server: input.server, tool: input.tool, status: res.ok ? "ok" : "error" });
    return res;
  }

  async invokeResource(
    userId: string,
    input: UpstreamResourceRequest,
    selfOrigin: string,
    caller?: RpcCallerContext,
  ): Promise<DoResult<UpstreamResourceResult>> {
    const deviceId = caller?.deviceId ?? "unknown";
    const armPrunePendingOAuth = (atMs: number) => this.runtime.alarms.prunePendingOAuth(atMs);
    return captureDoResult(() =>
      this.runtime.rpcLimiter.run(deviceId, () =>
        executeUpstreamResourceRequest({
          storage: this.ctx.storage,
          env: this.env,
          armPrunePendingOAuth,
          userId,
          input,
          selfOrigin,
          allowedServers: caller?.allowedServers,
          renewGrant: (row, force) => this.renewOAuthGrant(userId, row, selfOrigin, force),
        }),
      ),
    );
  }

  async invokeUpload(
    userId: string,
    input: UpstreamUploadRequest,
    selfOrigin: string,
    caller?: RpcCallerContext,
  ): Promise<DoResult<UpstreamUploadResult>> {
    const deviceId = caller?.deviceId ?? "unknown";
    const armPrunePendingOAuth = (atMs: number) => this.runtime.alarms.prunePendingOAuth(atMs);
    return captureDoResult(() =>
      this.runtime.rpcLimiter.run(deviceId, () =>
        executeUpstreamUploadRequest({
          storage: this.ctx.storage,
          env: this.env,
          armPrunePendingOAuth,
          userId,
          input,
          selfOrigin,
          allowedServers: caller?.allowedServers,
          renewGrant: (row, force) => this.renewOAuthGrant(userId, row, selfOrigin, force),
        }),
      ),
    );
  }

  async listAuditCalls(
    query: AuditQueryOptions,
    allowedServers?: readonly string[],
  ): Promise<{ calls: AuditCallEntry[] }> {
    return { calls: queryAuditCalls(this.ctx.storage.sql, query, allowedServers) };
  }

  async getAuditCall(
    id: string,
    allowedServers?: readonly string[],
  ): Promise<DoResult<{ call: AuditCallEntry }>> {
    return captureDoResult(async () =>
      getAuditCallOrThrow(this.ctx.storage.sql, id, allowedServers),
    );
  }

  async queryToolCatalog(
    userId: string,
    query: ToolCatalogQuery,
    selfOrigin: string,
    allowedServers?: readonly string[],
  ): Promise<DoResult<ToolCatalogResult>> {
    return captureDoResult(async () => {
      await ensureAccountMetaRow(this.ctx.storage.sql, userId, selfOrigin);

      reconcilePresetCatalog(this.ctx.storage);
      if (query.mode === "describe") {
        if (allowedServers !== undefined && !allowedServers.includes(query.server)) {
          throw new HttpError(
            403,
            `Device session is not allowed to inspect server "${query.server}"`,
            undefined,
            "server_not_allowed",
            { server: query.server },
          );
        }
        const serverRow = readServerRow(this.ctx.storage.sql, query.server);
        if (!serverRow) {
          throw new HttpError(404, `Unknown MCP server "${query.server}"`);
        }
        const serverStatus = resolveEffectiveServerStatus(serverRow);
        if (serverStatus === "needs_sign_in" || serverStatus === "needs_client") {
          throw new HttpError(404, `Unknown tool "${query.tool}" on server "${query.server}"`);
        }
        let row = readSingleToolCatalogRow(this.ctx.storage.sql, query.server, query.tool);
        if (!row && serverStatus === "ready") {
          await backfillMissingToolCatalog({
            storage: this.ctx.storage,
            env: this.env,
            userId,
            rows: [serverRow],
            selfOrigin,
            renewGrant: (r, force) => this.renewOAuthGrant(userId, r, selfOrigin, force),
          });
          row = readSingleToolCatalogRow(this.ctx.storage.sql, query.server, query.tool);
        }
        if (!row) {
          throw new HttpError(404, `Unknown tool "${query.tool}" on server "${query.server}"`);
        }
        const tool = parseCatalogRowToTool(row);
        return {
          server: row.server_name,
          tool: row.tool_name,
          description: row.description,
          inputSchema: tool.inputSchema,
          ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
          typescriptSignature: formatToolSignature(tool),
        };
      }

      const readyRows = readServerRows(this.ctx.storage.sql).filter((r) => {
        if (resolveEffectiveServerStatus(r) !== "ready") return false;
        return allowedServers === undefined || allowedServers.includes(r.name);
      });
      const cataloged = queryCatalogedServerNames(this.ctx.storage.sql);
      const missing = readyRows.filter((r) => !cataloged.has(r.name));
      if (missing.length > 0) {
        await backfillMissingToolCatalog({
          storage: this.ctx.storage,
          env: this.env,
          userId,
          rows: missing,
          selfOrigin,
          renewGrant: (r, force) => this.renewOAuthGrant(userId, r, selfOrigin, force),
        });
      }

      const eligibleServers = readServerRows(this.ctx.storage.sql)
        .filter((r) => {
          const st = resolveEffectiveServerStatus(r);
          if (st === "needs_sign_in" || st === "needs_client") return false;
          return allowedServers === undefined || allowedServers.includes(r.name);
        })
        .map((r) => r.name);
      return searchToolCatalogFts(this.ctx.storage.sql, query.query, query.limit, eligibleServers);
    });
  }

  private async renewOAuthGrant(
    userId: string,
    row: ServerRow,
    selfOrigin: string,
    force: boolean,
  ): Promise<OAuthGrant | null> {
    if (!row.oauth_grant_enc) return null;
    const masterKey = resolveMasterKeyForEnv(this.env, selfOrigin);
    const isConnector = parseServerKind(row.kind) === "oauth_api";
    const connectorConfig = isConnector ? parseConnectorConfigJson(row.connector_config_json) : null;
    const tpl = connectorConfig ? findConnectorTemplate(connectorConfig.templateId) : null;
    const checkRefreshTarget = tpl?.access ? () => {
      const live = readBoundServerRow(this.ctx.storage.sql, row);
      if (live.oauth_grant_enc !== row.oauth_grant_enc) {
        throw new HttpError(401, "OAuth grant changed during refresh; retry", undefined, "credentials_rotated");
      }
    } : undefined;
    const currentGrant = await decryptStoredOAuthGrant(
      userId,
      row.name,
      row.oauth_grant_enc,
      masterKey,
    );
    checkRefreshTarget?.();
    if (!currentGrant) {
      markServerNeedsSignInRow(
        this.ctx.storage.sql,
        row.name,
        row.oauth_generation,
        "Stored OAuth grant is invalid",
      );
      await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "oauth");
      return null;
    }

    const due =
      force ||
      (currentGrant.expiresAtMs !== null &&
        currentGrant.expiresAtMs - Date.now() <= OAUTH_REFRESH_LEAD_MS);
    if (!due) return currentGrant;

    const discovery = isConnector ? null : parseStoredDiscovery(row.oauth_discovery_json);
    let client = row.oauth_client_enc
      ? await decryptStoredOAuthClient(userId, row.name, row.oauth_client_enc, masterKey)
      : null;
    if (!client && isConnector && connectorConfig) {
      client = await resolveAccountOAuthAppForConnector({
        sql: this.ctx.storage.sql,
        userId,
        connectorConfig,
        masterKey,
      });
    } else if (!client && !isConnector && discovery) {
      client = await resolveAccountOAuthAppForDiscovery({
        sql: this.ctx.storage.sql,
        userId,
        discovery,
        masterKey,
      });
    }
    if (!client && tpl?.oauth) {
      client = resolveEnvOAuthClient(this.env, tpl.oauth);
    }

    checkRefreshTarget?.();
    if (!currentGrant.refreshToken || (!isConnector && !discovery) || (isConnector && !connectorConfig) || !client) {
      markServerNeedsSignInRow(
        this.ctx.storage.sql,
        row.name,
        row.oauth_generation,
        "OAuth grant expired without refresh token",
      );
      await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "oauth");
      return null;
    }

    const generation = row.oauth_generation;
    const dedupeKey = `${row.name}#${generation}`;
    const inFlight = this.runtime.refreshing.get(dedupeKey);
    if (inFlight) return inFlight;

    const attempt = executeSingleOAuthRefresh({
      sql: this.ctx.storage.sql,
      rescheduleOAuthAlarm: () => rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "oauth"),
      env: this.env,
      userId,
      serverName: row.name,
      generation,
      checkRefreshTarget,
      discovery,
      ...(connectorConfig ? { connectorConfig } : {}),
      ...(tpl?.oauth?.adaptTokenResponse ? { adaptTokenResponse: tpl.oauth.adaptTokenResponse } : {}),
      client,
      refreshToken: currentGrant.refreshToken,
      ...(currentGrant.grantedScopes ? { previousScopes: currentGrant.grantedScopes } : {}),
      masterKey,
      selfOrigin,
    });
    this.runtime.refreshing.set(dedupeKey, attempt);
    try {
      return await attempt;
    } finally {
      this.runtime.refreshing.delete(dedupeKey);
    }
  }

  private async executeSyncSerialized(
    userId: string,
    selfOrigin: string,
    chase = 0,
    onDiscovered?: (servers: readonly DiscoveredServer[]) => void,
    onProgress?: (event: SyncStreamEvent) => void,
  ): Promise<SyncRecord> {
    const repos = await ensureAccountCoreRepos(this.ctx.storage, this.env, this.runtime.locks.repoInit, userId, ensureAccountMetaRow);
    const metaBefore = readAccountMetaRow(this.ctx.storage.sql);
    const version = metaBefore?.config_version ?? 0;

    const allRows = readServerRows(this.ctx.storage.sql);
    const staleAuthFailures: SyncServerFailure[] = [];
    const rowsNeedingDiscoveryBackfill: ServerRow[] = [];
    const syncableRows: ServerRow[] = [];
    for (const row of allRows) {
      const status = parseServerStatus(row.status);
      const googleBlock = googleConsentBlock(row);
      if (googleBlock) {
        if (status !== googleBlock.status || row.last_error !== googleBlock.error) {
          updateServerSyncStatusRow(this.ctx.storage.sql, row.name, googleBlock.status, googleBlock.error);
        }
        staleAuthFailures.push({ server: row.name, url: row.url, ...googleBlock });
        continue;
      }
      const missingKey = serverRowLacksApiKey(row);
      if (missingKey || serverRowLacksRequiredOAuthGrant(row)) {
        if (status === "ready" || missingKey) {
          const reason = missingKey ? "API key required" : row.last_error ?? "Sign-in required (OAuth grant missing)";
          updateServerSyncStatusRow(this.ctx.storage.sql, row.name, "needs_sign_in", reason);
          staleAuthFailures.push({
            server: row.name,
            url: row.url,
            error: reason,
            errorCode: "needs_sign_in",
            status: "needs_sign_in",
          });
          if (
            !missingKey &&
            parseServerKind(row.kind) === "mcp" &&
            row.has_headers === 0 &&
            row.oauth_discovery_json === null
          ) {
            rowsNeedingDiscoveryBackfill.push(row);
          }
        }
        continue;
      }
      if (status === "ready" || status === "error") {
        syncableRows.push(row);
      }
    }
    if (rowsNeedingDiscoveryBackfill.length > 0) {
      const oauthFetch = createOAuthFetch(selfOrigin, extractAuthEnv(this.env));
      await Promise.all(
        rowsNeedingDiscoveryBackfill.map(async (row) => {
          try {
            const discovery = await discoverOAuthMetadata(row.url, null, oauthFetch);
            this.ctx.storage.sql.exec(
              "UPDATE servers SET oauth_discovery_json = ?, updated_at = ? WHERE name = ? AND oauth_generation = ? AND oauth_discovery_json IS NULL",
              JSON.stringify(discovery),
              new Date().toISOString(),
              row.name,
              row.oauth_generation,
            );
          } catch {
            // Discovery metadata backfill is best-effort; server is already marked needs_sign_in.
          }
        }),
      );
    }
    const preRenewalGenByName = new Map(syncableRows.map((row) => [row.name, row.oauth_generation]));
    const {
      servers: decryptedServersRaw,
      extraSecrets,
      missingOAuthServers,
    } = await decryptServerRowsWithOAuth({
      sql: this.ctx.storage.sql,
      env: this.env,
      userId,
      rows: syncableRows,
      selfOrigin,
      renewGrant: (row, force) => this.renewOAuthGrant(userId, row, selfOrigin, force),
    });
    // Re-read live SQLite rows after OAuth grant renewal: if renewal cleared an
    // expired/refused grant (markServerNeedsSignInRow) or failed to produce a grant
    // (corrupt grant / concurrent generation rotation), drop the server BEFORE
    // discovery so unauthenticated tools/list or static connector tools are never
    // published and status can never flip back to ready.
    const liveRowsByName = new Map(readServerRows(this.ctx.storage.sql).map((row) => [row.name, row]));
    const readyToProbeServers: UpstreamServerConfig[] = [];
    for (const srv of decryptedServersRaw) {
      const liveRow = liveRowsByName.get(srv.name);
      if (!liveRow) continue;
      const liveStatus = resolveEffectiveServerStatus(liveRow);
      const missingGrant = missingOAuthServers.has(srv.name);
      if (
        missingGrant &&
        liveRow.oauth_generation > (preRenewalGenByName.get(srv.name) ?? 0) &&
        liveStatus === "ready"
      ) {
        // Concurrent sign-in rotated oauth_generation; skip unauthenticated probe
        // and let config_version chase re-sync with the new generation.
        continue;
      }
      if (
        missingGrant ||
        serverRowLacksRequiredOAuthGrant(liveRow) ||
        liveStatus === "needs_sign_in" ||
        liveStatus === "needs_client"
      ) {
        const failureStatus = liveStatus === "needs_client" ? "needs_client" : "needs_sign_in";
        const googleBlock = googleConsentBlock(liveRow);
        const reason = googleBlock?.error ?? (serverRowLacksApiKey(liveRow) ? "API key required" : liveRow.last_error ?? "Sign-in required (OAuth grant missing)");
        if (parseServerStatus(liveRow.status) === "ready") {
          updateServerSyncStatusRow(this.ctx.storage.sql, liveRow.name, failureStatus, reason);
        }
        staleAuthFailures.push({
          server: liveRow.name,
          url: liveRow.url,
          error: reason,
          errorCode: googleBlock?.errorCode ?? failureStatus,
          status: failureStatus,
        });
        continue;
      }
      readyToProbeServers.push(srv);
    }
    const rowsByName = liveRowsByName;
    const decryptedServers = readyToProbeServers.sort((a, b) => a.name.localeCompare(b.name));
    const redactionPatterns = collectRedactionPatterns(
      decryptedServers.map((s) => s.headers),
      extraSecrets,
    );

    const prevToolsByServer = new Map<string, Set<string>>();
    for (const row of queryToolCatalogRows(this.ctx.storage.sql)) {
      let names = prevToolsByServer.get(row.server_name);
      if (!names) {
        names = new Set<string>();
        prevToolsByServer.set(row.server_name, names);
      }
      names.add(row.tool_name);
    }

    onProgress?.({
      type: "start",
      servers: decryptedServers.map((s) => ({
        name: s.name,
        url: s.url,
        kind: s.kind ?? "mcp",
      })),
    });

    const outcomeByName = new Map<string, SyncServerOutcome>();
    const outcomes = await discoverServersSettled(
      decryptedServers,
      selfOrigin,
      extractAuthEnv(this.env),
      this.ctx.storage.sql,
      (settled, durationMs) => {
        if (settled.ok) {
          const diff = computeToolDiff(
            prevToolsByServer.get(settled.server.name),
            settled.discovered.tools,
          );
          const outcome: SyncServerOutcome = {
            server: settled.server.name,
            url: settled.server.url,
            status: "ok",
            tools: diff.tools,
            added: diff.added,
            removed: diff.removed,
            durationMs,
          };
          outcomeByName.set(settled.server.name, outcome);
          onProgress?.({ type: "server", outcome });
          return;
        }
        const classified = classifyServerDiscoveryError(settled.error, redactionPatterns);
        const outcome: SyncServerOutcome = {
          server: settled.server.name,
          url: settled.server.url,
          status: classified.status,
          error: classified.error,
          ...(classified.errorCode ? { errorCode: classified.errorCode } : {}),
          durationMs,
        };
        outcomeByName.set(settled.server.name, outcome);
        onProgress?.({ type: "server", outcome });
      },
    );

    const prePushMeta = readAccountMetaRow(this.ctx.storage.sql);
    if (prePushMeta && prePushMeta.config_version > version) {
      if (chase + 1 < MAX_CONFIG_CHASE_ITERATIONS) {
        return this.executeSyncSerialized(userId, selfOrigin, chase + 1, onDiscovered, onProgress);
      }
      await scheduleFollowupSyncOp(this.runtime.ops, userId, prePushMeta.user_slug, prePushMeta.config_version, selfOrigin);
      throw new HttpError(
        409,
        "Account server configuration changed repeatedly during sync; follow-up sync scheduled",
      );
    }

    onProgress?.({ type: "projecting" });

    const { discovered, failedServers, oauthAlarmDirty } = reconcileSyncDiscoveryOutcomes({
      sql: this.ctx.storage.sql,
      rowsByName,
      outcomes,
      redactionPatterns,
    });
    if (oauthAlarmDirty) {
      try {
        await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "oauth");
      } catch {
        // Existing alarm will self-clean safely.
      }
    }

    replaceToolCatalogAtomic(this.ctx.storage, discovered, new Date().toISOString(), version);
    onDiscovered?.(discovered);

    const projection = projectCodeMode({ servers: discovered });
    assertNoSecretsInProjectedFiles(projection.files, redactionPatterns);

    const pushResult = await pushProjectionToArtifacts({
      artifacts: this.env.ARTIFACTS,
      repoName: repos.serversRepo,
      description: `mcpfs code-mode servers for ${userId}`,
      files: projection.files,
      commitMessage: `mcpfs: sync ${projection.summary.servers} server(s), ${projection.summary.tools} tool(s) [v${version}]`,
    });

    const serverOutcomes: SyncServerOutcome[] = decryptedServers
      .map((s) => outcomeByName.get(s.name))
      .filter((o): o is SyncServerOutcome => o !== undefined);

    const allFailedServers = [...staleAuthFailures, ...failedServers];
    const record: SyncRecord = {
      repo: pushResult.repo,
      remote: pushResult.remote,
      commit: pushResult.commit,
      configVersion: version,
      changed: pushResult.changed,
      syncedAt: new Date().toISOString(),
      summary: projection.summary,
      servers: serverOutcomes,
      ...(allFailedServers.length > 0 ? { failedServers: allFailedServers } : {}),
    };

    const existingSync = readSyncStateRow(this.ctx.storage.sql);
    if (!existingSync || version >= existingSync.configVersion) {
      writeSyncStateRow(this.ctx.storage.sql, record);
    }

    const postPushMeta = readAccountMetaRow(this.ctx.storage.sql);
    if (postPushMeta && postPushMeta.config_version > version) {
      await scheduleFollowupSyncOp(
        this.runtime.ops,
        userId,
        postPushMeta.user_slug,
        postPushMeta.config_version,
        selfOrigin,
      );
    }

    const reconciledSep3415 = await reconcileUpstreamSep3415ForDiscoveredServers({
      sql: this.ctx.storage.sql,
      env: this.env,
      userId,
      selfOrigin,
      authEnv: extractAuthEnv(this.env),
      discovered,
      decryptedServers,
      redactionPatterns,
    });
    if (reconciledSep3415) {
      try {
        await rescheduleAccountAlarms(this.ctx.storage.sql, this.runtime.alarms, "events");
      } catch {
        // Best-effort alarm scheduling
      }
    }

    emitAccountEventNow(this.ctx, { type: "server.changed", topic: "servers", at: record.syncedAt, effect: "synced" });
    return record;
  }

  async ownership(action: AccountLifecycleAction): Promise<DoResult<AccountLifecycleActionResult>> {
    const res = await dispatchAccountLifecycleAction({ ctx: this.ctx, artifacts: this.env.ARTIFACTS, syncLock: this.runtime.locks.sync, action });
    if (res.ok && res.value.type === "update_session_scope") {
      const updatedSession = res.value.session;
      updateDeviceWebSocketScopes(this.ctx, updatedSession.deviceId, {
        ...(updatedSession.allowedServers !== undefined
          ? { allowedServers: updatedSession.allowedServers }
          : {}),
        ...(updatedSession.allowedSkills !== undefined
          ? { allowedSkills: updatedSession.allowedSkills }
          : {}),
        ...(updatedSession.allowedWorkspaces !== undefined
          ? { allowedWorkspaces: updatedSession.allowedWorkspaces }
          : {}),
      });
      emitAccountEventNow(this.ctx, { type: "session.changed", topic: "sessions", at: new Date().toISOString(), deviceId: updatedSession.deviceId, effect: "created" });
    } else if (res.ok && res.value.type === "delete_account") {
      this.runtime.locks.repoWrites.clear();
      this.runtime.refreshing.clear();
    }
    return res;
  }
}

function ignoreError(): void {}
