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
import { createOAuthFetch, createUpstreamClient, discoverAllServers } from "./account/discover";
import {
  armPendingOAuthPruneAlarm,
  createOAuthFlowLinkRow,
  decryptServerRowsWithOAuth,
  extractAuthEnv,
  findServerToolCount,
  prepareOAuthForServerRow,
  recordTerminalPendingStatus,
  executeSingleOAuthRefresh,
  resolveMasterKeyForEnv,
  stagePendingOAuthServer,
} from "./account/oauth-flow";
import { executeAccountAgentAction } from "./account/agents";
import { executeAccountProviderAction } from "./account/providers";
import { executeAccountRepoFileAction } from "./account/repo-files";
import {
  generateOAuthAuthCode,
  hashOAuthAuthCode,
  OAUTH_CODE_TTL_MS,
} from "./account/mcp-oauth-as";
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
  normalizeAllowedServers,
  parseCatalogRowToTool,
  parsePendingOAuthStatus,
  parseServerStatus,
  parseStoredAllowedServers,
  promotePendingOAuthServerAtomic,
  pruneExpiredPendingOAuthRows,
  pruneExpiredSessionsAndPauseAgentsAtomic,
  queryAuditCalls,
  queryCatalogedServerNames,
  queryEarliestCallLogAt,
  queryEarliestOAuthExpiry,
  queryEarliestPendingOAuthExpiry,
  queryEarliestSessionExpiry,
  queryToolCatalogRows,
  readAccountMetaRow,
  getAuditCallOrThrow,
  readFailedMaintenanceAlarmNames,
  readLatestPendingOAuthServerByName,
  readOAuthFlowRow,
  readPendingOAuthServerByFlowHash,
  readPendingOAuthServerByFlowId,
  readPublicServers,
  readPublicSessions,
  readServerRow,
  readServerRows,
  readSingleToolCatalogRow,
  readSyncStateRow,
  readWorkspaceRows,
  replaceToolCatalogAtomic,
  requirePublicServerInfo,
  revokeAllSessionsAndPauseAgentsAtomic,
  revokeSessionAndPauseAgentAtomic,
  searchToolCatalogRows,
  touchDeviceSessionLastSeen,
  updatePendingOAuthServerClient,
  upsertServerRowAtomic,
  upsertServerToolCatalogAtomic,
  writeSyncStateRow,
  type AccountMetaRow,
  type ServerRow,
  type SessionLookupRow,
  type WorkspaceRow,
} from "./account/store";
import {
  captureDoResult,
  ensureAccountCoreRepos,
  runAuditedRpcCall,
  type DoResult,
} from "./account/repos";
import {
  buildWebHandoffUrl,
  generateWebHandoffToken,
  WEB_HANDOFF_TTL_MS,
  WEB_SESSION_TTL_SECONDS,
} from "./account/web-auth";
import {
  deleteArtifactsRepo,
  ensureRepoWithSeed,
  mintRepoToken,
  pushProjectionToArtifacts,
} from "./artifacts-sync";
import { timingSafeEqualHex } from "./email-auth";
import {
  McpAuthRequiredError,
  McpCloudflareAccessError,
  McpRpcError,
  McpTimeoutError,
} from "./mcp-client";
import {
  buildOAuthAuthorizationUrl,
  buildOAuthCallbackUrl,
  buildOAuthStartUrl,
  computePkceChallenge,
  exchangeOAuthCode,
  generateFlowCookieNonce,
  generateOAuthFlowToken,
  generatePkceVerifier,
  OAUTH_FLOW_TTL_MS,
  OAuthError,
  parseStoredDiscovery,
  sealFlowState,
  type OAuthClient,
  type OAuthDiscovery,
  type OAuthGrant,
} from "./mcp-oauth";
import { formatToolSignature, projectCodeMode } from "./projector";
import {
  assertNoSecretsInProjectedFiles,
  collectRedactionPatterns,
  computeUserSlug,
  encryptHeaders,
  encryptJsonEnvelope,
  generateDeviceToken,
  redactError,
  redactToolCallResult,
  sha256Hex,
} from "./secrets";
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
} from "./sync-lock";
import {
  HttpError,
  parseValidName,
  parseWorkspaceName,
  type AgentAction,
  type AgentActionResult,
  type AuditCallEntry,
  type AuditQueryOptions,
  type ProviderAction,
  type ProviderActionResult,
  type BootstrapPayload,
  type DeviceSessionLogin,
  type DiscoveredServer,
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
  type ToolCatalogQuery,
  type ToolCatalogResult,
  type UpstreamServerConfig,
  type VerifiedDeviceSession,
  type WebHandoffResult,
  type WorkspaceRepoInfo,
} from "./types";

const encoder = new TextEncoder();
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

interface SyncServersPayload {
  userId: string;
  selfOrigin: string;
  configVersion: number;
}

interface CountRow {
  [key: string]: SqlStorageValue;
  count: number;
}

type MaintenanceAlarmChannel =
  | "pruneExpiredSessions"
  | "refreshOAuthGrants"
  | "pruneCallLog"
  | "prunePendingOAuth";

/**
 * SQLite-backed per-user Durable Object for mcpfs v2, built on `durability`:
 * - One `DurabilityScheduler` (alarmConcurrency: 1) owns the physical alarm.
 * - `AsyncMutex` serializes Artifacts syncs and session mutations.
 * - `DurabilityAlarms` runs session expiry pruning, proactive OAuth token refresh
 *   (5 min before expiry, guarded by monotonic `oauth_generation`), and 30-day
 *   metadata-only audit log retention pruning.
 * - Upstream MCP credentials and OAuth tokens are AES-256-GCM envelope encrypted
 *   at rest; all RPC results and errors pass through Varlock redaction.
 * - Per-device server allowlists and concurrent RPC caps protect upstream calls.
 */
export class AccountDO extends DurableObject<Env> {
  private readonly scheduler: DurabilityScheduler;
  private readonly locks = {
    sync: new AsyncMutex(),
    repoInit: new AsyncMutex(),
    session: new AsyncMutex(),
    audit: new AsyncMutex(),
  };
  private readonly rpcLimiter = new DeviceConcurrencyLimiter(MAX_CONCURRENT_RPC_PER_DEVICE);
  private readonly refreshing = new Map<string, Promise<OAuthGrant | null>>();
  private readonly ops: InstanceType<
    typeof Durability<{
      syncServers: (call: DurableCall<SyncServersPayload>) => Promise<SyncRecord>;
    }>
  >;
  private readonly alarms: InstanceType<typeof DurabilityAlarms<MaintenanceAlarmChannel>>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    this.scheduler = new DurabilityScheduler({
      context: this.ctx,
      alarmConcurrency: 1,
    });

    this.ops = new Durability({
      scheduler: this.scheduler,
      channel: "account-sync",
      retries: { maxAttempts: 10 },
      methods: {
        syncServers: { attemptTimeoutMs: 60_000 },
      },
      handlers: {
        syncServers: async (call: DurableCall<SyncServersPayload>): Promise<SyncRecord> => {
          return this.locks.sync.runExclusive(() =>
            this.executeSyncSerialized(call.payload.userId, call.payload.selfOrigin),
          );
        },
      },
    });

    this.alarms = new DurabilityAlarms({
      scheduler: this.scheduler,
      channel: "account-maintenance",
      retries: { maxAttempts: 50 },
      handlers: {
        pruneExpiredSessions: async () => {
          await this.locks.session.runExclusive(async () => {
            pruneExpiredSessionsAndPauseAgentsAtomic(this.ctx.storage, Date.now());
            await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "sessions");
          });
        },
        refreshOAuthGrants: async () => {
          const meta = readAccountMetaRow(this.ctx.storage.sql);
          if (!meta || !meta.self_origin) {
            await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "oauth");
            return;
          }
          const selfOrigin = meta.self_origin;
          const dueRows = this.ctx.storage.sql
            .exec<ServerRow>(
              `SELECT name, url, headers_enc, has_headers, updated_at, status, last_error,
                      oauth_discovery_json, oauth_client_enc, oauth_grant_enc,
                      oauth_generation, oauth_expires_at_ms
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
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "oauth");
        },
        pruneCallLog: async () => {
          this.ctx.storage.sql.exec(
            "DELETE FROM call_log WHERE at_ms <= ?",
            Date.now() - CALL_LOG_RETENTION_MS,
          );
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "audit");
        },
        prunePendingOAuth: async () => {
          pruneExpiredPendingOAuthRows(this.ctx.storage.sql, Date.now());
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "pendingOAuth");
        },
      },
    });

    ctx.blockConcurrencyWhile(async () => {
      ensureAccountSchema(this.ctx.storage.sql);
      await reconcileAccountDurability(this.ctx.storage, this.alarms, this.ops);
    });
  }

  override async alarm(info?: AlarmInvocationInfo): Promise<void> {
    await this.scheduler.alarm(info);
    await healFailedMaintenanceAlarms(this.ctx.storage.sql, this.alarms);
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
      await ensureAccountCoreRepos(this.ctx.storage, this.env, this.locks.repoInit, userId, ensureAccountMetaRow);

      const deviceId = crypto.randomUUID();
      const token = generateDeviceToken(userId);
      const tokenHash = await sha256Hex(token);

      return this.locks.session.runExclusive(async () => {
        const now = Date.now();
        const expiresAtMs = now + validTtl * 1000;
        const expiresAt = new Date(expiresAtMs).toISOString();

        // Arm the prune alarm BEFORE inserting the session row so a storage fault
        // while scheduling can never leave an orphaned session in SQLite.
        const prevEarliest = queryEarliestSessionExpiry(this.ctx.storage.sql);
        const targetExpiry = computeEarliestPruneTarget(prevEarliest, expiresAtMs);
        const alarmAt = computeNextPruneAlarmTime(targetExpiry, now);
        if (alarmAt !== null) {
          await this.alarms.pruneExpiredSessions(alarmAt);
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
    const armPending = (atMs: number) => this.alarms.prunePendingOAuth(atMs);
    return captureDoResult(async () => {
      await ensureAccountCoreRepos(this.ctx.storage, this.env, this.locks.repoInit, userId, ensureAccountMetaRow);
      if (action.mode === "create") {
        const normalizedAllowed = normalizeAllowedServers(action.allowedServers);
        const rawCode = generateOAuthAuthCode(userId);
        const codeHash = await hashOAuthAuthCode(rawCode);
        return this.locks.session.runExclusive(async () => {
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
      return this.locks.session.runExclusive(async () => {
        const now = Date.now();
        const expiresIn = DEFAULT_SESSION_TTL_SECONDS;
        const newExpiresAtMs = now + expiresIn * 1000;
        const prevEarliest = queryEarliestSessionExpiry(this.ctx.storage.sql);
        const alarmAt = computeNextPruneAlarmTime(computeEarliestPruneTarget(prevEarliest, newExpiresAtMs), now);
        if (alarmAt !== null) {
          await this.alarms.pruneExpiredSessions(alarmAt);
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
          (atMs) => this.alarms.prunePendingOAuth(atMs),
          expiresAtMs,
          now,
        );
        this.ctx.storage.transactionSync(() => {
          pruneExpiredPendingOAuthRows(this.ctx.storage.sql, now);
          insertWebHandoffRow(this.ctx.storage.sql, tokenHash, now, expiresAtMs);
        });
        return {
          webLoginUrl: buildWebHandoffUrl(action.selfOrigin, action.hostname, userId, handoffToken),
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
          last_active_at: string | null;
          client_ip: string | null;
          location: string | null;
        }
      >(
        `SELECT device_id, device_name, allowed_servers_json, last_active_at, client_ip, location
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
    const allowedServers = parseStoredAllowedServers(row.allowed_servers_json);
    return {
      deviceId: row.device_id,
      deviceName: row.device_name,
      userId: meta.user_id,
      ...(allowedServers !== undefined ? { allowedServers } : {}),
    };
  }

  async revokeSession(deviceId: string): Promise<DoResult<{ revoked: true; deviceId: string }>> {
    return captureDoResult(() =>
      this.locks.session.runExclusive(async () => {
        const deleted = revokeSessionAndPauseAgentAtomic(
          this.ctx.storage,
          deviceId,
          new Date().toISOString(),
        );
        if (!deleted) {
          throw new HttpError(404, `Unknown device session "${deviceId}"`);
        }
        try {
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "sessions");
        } catch {
          // Previously armed earlier alarm still fires and self-cleans safely.
        }
        return { revoked: true as const, deviceId };
      }),
    );
  }

  async revokeAllSessions(exceptDeviceId?: string): Promise<{ revoked: number }> {
    return this.locks.session.runExclusive(async () => {
      const revoked = revokeAllSessionsAndPauseAgentsAtomic(
        this.ctx.storage,
        new Date().toISOString(),
        exceptDeviceId,
      );
      try {
        if (exceptDeviceId) {
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "sessions");
        } else {
          await this.alarms.pruneExpiredSessions.cancel();
        }
      } catch {
        // Previously armed alarm still fires and self-cleans safely.
      }
      return { revoked };
    });
  }

  async bootstrap(userId: string): Promise<DoResult<BootstrapPayload>> {
    return captureDoResult(async () => {
      const repos = await ensureAccountCoreRepos(this.ctx.storage, this.env, this.locks.repoInit, userId, ensureAccountMetaRow);
      const lastSync = readSyncStateRow(this.ctx.storage.sql);
      const servers = readPublicServers(this.ctx.storage.sql);
      const workspaceRows = readWorkspaceRows(this.ctx.storage.sql);

      const [serversToken, skillsToken, workspaces] = await Promise.all([
        mintRepoToken(this.env.ARTIFACTS, repos.serversRepo, "read", ARTIFACTS_TOKEN_TTL_SECONDS),
        mintRepoToken(this.env.ARTIFACTS, repos.skillsRepo, "write", ARTIFACTS_TOKEN_TTL_SECONDS),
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

      const hasHeaders = Boolean(input.headers && Object.keys(input.headers).length > 0);
      let headersEnc: string | null = null;
      if (hasHeaders && input.headers) {
        headersEnc = await encryptHeaders({
          headers: input.headers,
          accountId: userId,
          serverName: name,
          masterKeyMaterial: resolveMasterKeyForEnv(this.env, selfOrigin),
        });
      }

      const existing = readServerRow(this.ctx.storage.sql, name);
      const urlChanged = existing !== null && existing.url !== input.url;
      const updatedAt = new Date().toISOString();

      // When adding a brand-new server (or switching to a new URL) with sync enabled,
      // probe upstream BEFORE committing to the active servers table so an unauthorized
      // OAuth server never pollutes GET /api/servers or /Volumes/mcpfs/servers/.
      if (input.sync && (existing === null || urlChanged)) {
        const probeConfig: UpstreamServerConfig =
          hasHeaders && input.headers
            ? { name, url: input.url, headers: input.headers }
            : { name, url: input.url };
        const probePatterns = collectRedactionPatterns([input.headers]);
        try {
          await discoverAllServers([probeConfig], selfOrigin, extractAuthEnv(this.env));
        } catch (err) {
          if (err instanceof McpCloudflareAccessError) {
            throw err;
          }
          if (err instanceof McpAuthRequiredError) {
            return stagePendingOAuthServer({
              storage: this.ctx.storage,
              env: this.env,
              armPruneAlarm: (atMs) => this.alarms.prunePendingOAuth(atMs),
              userId,
              serverName: name,
              url: input.url,
              headersEnc,
              hasHeaders,
              selfOrigin,
              wwwAuthenticate: err.wwwAuthenticate,
              returnTo: input.returnTo ?? null,
            });
          }
          throw redactError(err, probePatterns);
        }
      }

      const nextStatus: ServerConnectionStatus =
        existing !== null && !urlChanged && !input.sync && !hasHeaders
          ? parseServerStatus(existing.status)
          : "ready";

      // Atomically persist server config (wiping OAuth credentials & advancing
      // oauth_generation when URL changes) and bump config_version.
      upsertServerRowAtomic(this.ctx.storage, {
        name,
        url: input.url,
        headersEnc,
        hasHeaders,
        updatedAt,
        nextStatus,
        urlChanged,
      });
      if (urlChanged) {
        try {
          await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "oauth");
        } catch {
          // Existing alarm will self-clean safely.
        }
      }

      if (!input.sync) {
        return { server: requirePublicServerInfo(this.ctx.storage.sql, name) };
      }

      try {
        const sync = await this.locks.sync.runExclusive(() =>
          this.executeSyncSerialized(userId, selfOrigin),
        );
        return { server: requirePublicServerInfo(this.ctx.storage.sql, name), sync };
      } catch (err) {
        if (err instanceof McpAuthRequiredError) {
          const prep = await prepareOAuthForServerRow(
            this.ctx.storage,
            this.env,
            (atMs) => this.alarms.prunePendingOAuth(atMs),
            userId,
            name,
            selfOrigin,
            err.wwwAuthenticate,
            undefined,
            input.returnTo ?? null,
          );
          return {
            status: prep.signInUrl ? "pending_auth" : "needs_client",
            server: name,
            signInUrl: prep.signInUrl,
            flowId: prep.flowId,
          };
        }
        throw err;
      }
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

      // Atomically delete server + pending OAuth flows and bump config_version so a
      // storage fault can never leave a deleted server lingering in Artifacts HEAD.
      if (!deleteServerRowAtomic(this.ctx.storage, name)) {
        throw new HttpError(404, `Unknown MCP server "${name}"`);
      }
      try {
        await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "oauth");
      } catch {
        // Previously armed earlier alarm still fires and self-cleans safely.
      }

      const sync = await this.locks.sync.runExclusive(() =>
        this.executeSyncSerialized(userId, selfOrigin),
      );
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
           SET oauth_client_enc = ?, status = ?, last_error = NULL, updated_at = ?
           WHERE name = ?`,
          clientEnc,
          nextStatus,
          new Date().toISOString(),
          name,
        );

        const prep = await prepareOAuthForServerRow(
          this.ctx.storage,
          this.env,
          (atMs) => this.alarms.prunePendingOAuth(atMs),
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
        (atMs) => this.alarms.prunePendingOAuth(atMs),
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
        signInUrl: buildOAuthStartUrl(selfOrigin, flowToken),
        flowId: pending.flow_id,
      };
    });
  }

  async prepareServerSignIn(
    userId: string,
    rawName: string,
    selfOrigin: string,
    returnTo?: string | null,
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
        (atMs) => this.alarms.prunePendingOAuth(atMs),
        userId,
        name,
        selfOrigin,
        null,
        undefined,
        returnTo ?? null,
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
      if (!flow || flow.expires_at_ms <= now || flow.opened === 1 || flow.redeemed === 1) {
        throw new HttpError(400, "OAuth sign-in link is invalid, expired, or already used");
      }

      const pending = readPendingOAuthServerByFlowHash(this.ctx.storage.sql, flowHash);
      const existingRow = readServerRow(this.ctx.storage.sql, flow.server_name);
      const oauthConfig =
        pending && pending.expires_at_ms > now ? pending : existingRow;
      const discovery = parseStoredDiscovery(oauthConfig?.oauth_discovery_json ?? null);
      if (!oauthConfig || !discovery || !oauthConfig.oauth_client_enc) {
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

      const cookieNonce = generateFlowCookieNonce();
      const nonceHash = await sha256Hex(cookieNonce);
      const updated = this.ctx.storage.sql
        .exec<{ [key: string]: SqlStorageValue; flow_hash: string }>(
          `UPDATE oauth_flows
           SET opened = 1, cookie_nonce_hash = ?
           WHERE flow_hash = ? AND opened = 0 AND redeemed = 0 AND expires_at_ms > ?
           RETURNING flow_hash`,
          nonceHash,
          flowHash,
          now,
        )
        .toArray();
      if (updated.length === 0) {
        throw new HttpError(400, "OAuth sign-in link was already opened or expired");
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
      const authorizeUrl = buildOAuthAuthorizationUrl({
        discovery,
        client,
        callbackUrl: buildOAuthCallbackUrl(selfOrigin),
        codeChallenge,
        state,
      });
      return { authorizeUrl, cookieNonce, serverName: flow.server_name };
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
  ): Promise<DoResult<{ serverName: string; generation: number; toolsCount?: number; returnTo?: string }>> {
    return captureDoResult(async () => {
      await ensureAccountMetaRow(this.ctx.storage.sql, userId, params.selfOrigin);
      const now = Date.now();
      const flow = readOAuthFlowRow(this.ctx.storage.sql, params.flowHash);
      if (!flow || flow.expires_at_ms <= now || flow.opened !== 1 || flow.redeemed !== 0) {
        throw new HttpError(400, "OAuth flow is invalid, expired, or already completed");
      }
      if (!flow.cookie_nonce_hash || !timingSafeEqualHex(flow.cookie_nonce_hash, params.cookieNonceHash)) {
        throw new HttpError(403, "OAuth flow cookie mismatch (CSRF protection)");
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
        throw new HttpError(400, "OAuth flow was already redeemed");
      }

      const pending = readPendingOAuthServerByFlowHash(this.ctx.storage.sql, params.flowHash);
      const flowId = pending?.flow_id ?? flow.flow_id;
      const returnTo = flow.return_to ?? pending?.return_to ?? null;

      if (params.oauthError) {
        const errMsg = `The MCP provider declined sign-in (${params.oauthError}).`;
        if (flowId) {
          await recordTerminalPendingStatus(
            this.ctx.storage.sql,
            (atMs) => this.alarms.prunePendingOAuth(atMs),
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
      if (existingRow && pending && pending.url !== existingRow.url) {
        throw new HttpError(
          409,
          `Server "${flow.server_name}" URL changed while sign-in was in progress; start sign-in again`,
        );
      }
      const oauthConfig = existingRow ?? pending;
      const discovery = parseStoredDiscovery(oauthConfig?.oauth_discovery_json ?? null);
      if (!oauthConfig || !discovery || !oauthConfig.oauth_client_enc) {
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

      let grant: OAuthGrant;
      try {
        grant = await exchangeOAuthCode({
          discovery,
          client,
          code: params.code,
          codeVerifier: flow.code_verifier,
          callbackUrl: buildOAuthCallbackUrl(params.selfOrigin),
          fetchImpl: createOAuthFetch(params.selfOrigin, extractAuthEnv(this.env)),
          nowMs: now,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (flowId) {
          await recordTerminalPendingStatus(
            this.ctx.storage.sql,
            (atMs) => this.alarms.prunePendingOAuth(atMs),
            { flowId, status: "failed", error: msg, nowMs: now },
          );
        }
        throw err;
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
          await this.alarms.refreshOAuthGrants(alarmAt);
        }
      }

      // Write-ahead durable sync: enqueue follow-up sync BEFORE committing the server
      // row so even an abrupt DO eviction / output-gate break right after commit still
      // converges Artifacts + tool_catalog automatically on the next alarm tick.
      const preCommitMeta = readAccountMetaRow(this.ctx.storage.sql);
      if (preCommitMeta) {
        await scheduleFollowupSyncOp(
          this.ops,
          userId,
          preCommitMeta.user_slug,
          preCommitMeta.config_version + 1,
          params.selfOrigin,
        );
      }

      const updatedAt = new Date(now).toISOString();
      let generation: number;
      if (existingRow) {
        generation = this.ctx.storage.transactionSync(() => {
          const nextGen = allocateNextOAuthGeneration(this.ctx.storage.sql);
          this.ctx.storage.sql.exec(
            `UPDATE servers
             SET oauth_discovery_json = COALESCE(oauth_discovery_json, ?),
                 oauth_client_enc = COALESCE(oauth_client_enc, ?),
                 oauth_grant_enc = ?,
                 oauth_expires_at_ms = ?,
                 oauth_generation = ?,
                 status = 'ready',
                 last_error = NULL,
                 updated_at = ?
             WHERE name = ?`,
            oauthConfig.oauth_discovery_json,
            oauthConfig.oauth_client_enc,
            grantEnc,
            grant.expiresAtMs,
            nextGen,
            updatedAt,
            flow.server_name,
          );
          bumpAccountConfigVersion(this.ctx.storage.sql);
          return nextGen;
        });
      } else if (pending) {
        generation = promotePendingOAuthServerAtomic(this.ctx.storage, {
          pending,
          grantEnc,
          expiresAtMs: grant.expiresAtMs,
          updatedAt,
        });
      } else {
        throw new HttpError(404, `Unknown or unconfigured MCP server "${flow.server_name}"`);
      }

      let toolsCount: number | undefined;
      const captureToolCount = (discovered: readonly DiscoveredServer[]): void => {
        toolsCount = findServerToolCount(discovered, flow.server_name);
      };
      try {
        await this.locks.sync.runExclusive(() =>
          this.executeSyncSerialized(userId, params.selfOrigin, 0, captureToolCount),
        );
      } catch {
        // Server & OAuth grant are already durably committed; enqueue follow-up sync so
        // Artifacts + tool_catalog converge automatically even if the immediate sync failed.
        const postCommitMeta = readAccountMetaRow(this.ctx.storage.sql);
        if (postCommitMeta) {
          await scheduleFollowupSyncOp(
            this.ops,
            userId,
            postCommitMeta.user_slug,
            postCommitMeta.config_version,
            params.selfOrigin,
          );
        }
      }

      if (flowId) {
        await recordTerminalPendingStatus(
          this.ctx.storage.sql,
          (atMs) => this.alarms.prunePendingOAuth(atMs),
          {
            flowId,
            status: "ready",
            ...(toolsCount !== undefined ? { toolsCount } : {}),
            nowMs: Date.now(),
          },
        );
      }

      return {
        serverName: flow.server_name,
        generation,
        ...(toolsCount !== undefined ? { toolsCount } : {}),
        ...(returnTo ? { returnTo } : {}),
      };
    });
  }

  async syncNow(userId: string, selfOrigin: string): Promise<DoResult<SyncRecord>> {
    return captureDoResult(() =>
      this.locks.sync.runExclusive(() => this.executeSyncSerialized(userId, selfOrigin)),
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
        await this.ops.syncServers({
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
    return this.ops.syncServers.getResult(opId);
  }

  async listWorkspaces(userId: string): Promise<DoResult<WorkspaceRepoInfo[]>> {
    return captureDoResult(async () => {
      await ensureAccountMetaRow(this.ctx.storage.sql, userId);
      const rows = readWorkspaceRows(this.ctx.storage.sql);
      return Promise.all(
        rows.map(async (row): Promise<WorkspaceRepoInfo> => {
          const minted = await mintRepoToken(
            this.env.ARTIFACTS,
            row.repo,
            "write",
            ARTIFACTS_TOKEN_TTL_SECONDS,
          );
          return {
            name: row.name,
            repo: row.repo,
            remote: minted.remote,
            token: minted.token,
            expiresAt: minted.expiresAt,
            createdAt: row.created_at,
          };
        }),
      );
    });
  }

  async ensureWorkspace(
    userId: string,
    rawName: string,
  ): Promise<DoResult<WorkspaceRepoInfo & { created: boolean }>> {
    return captureDoResult(async () => {
      const name = parseWorkspaceName(rawName);
      const meta = await ensureAccountMetaRow(this.ctx.storage.sql, userId);

      const existingRows = this.ctx.storage.sql
        .exec<WorkspaceRow>(
          "SELECT name, repo, remote, created_at FROM workspaces WHERE name = ?",
          name,
        )
        .toArray();
      const existing = existingRows[0];
      if (existing) {
        const minted = await mintRepoToken(
          this.env.ARTIFACTS,
          existing.repo,
          "write",
          ARTIFACTS_TOKEN_TTL_SECONDS,
        );
        return {
          name: existing.name,
          repo: existing.repo,
          remote: minted.remote,
          token: minted.token,
          expiresAt: minted.expiresAt,
          created: false,
        };
      }

      const repoName = `u-${meta.user_slug}-ws-${name}`;
      const seeded = await ensureRepoWithSeed({
        artifacts: this.env.ARTIFACTS,
        repoName,
        description: `mcpfs workspace "${name}" for ${userId}`,
        seedFiles: [{ path: ".gitkeep", content: encoder.encode(""), executable: false }],
        commitMessage: `mcpfs: initialize workspace ${name}`,
      });

      this.ctx.storage.sql.exec(
        `INSERT INTO workspaces (name, repo, remote, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET remote = excluded.remote`,
        name,
        repoName,
        seeded.remote,
        new Date().toISOString(),
      );

      const minted = await mintRepoToken(
        this.env.ARTIFACTS,
        repoName,
        "write",
        ARTIFACTS_TOKEN_TTL_SECONDS,
      );

      return {
        name,
        repo: repoName,
        remote: minted.remote,
        token: minted.token,
        expiresAt: minted.expiresAt,
        created: seeded.created,
      };
    });
  }

  async deleteWorkspace(rawName: string): Promise<DoResult<{ deleted: true }>> {
    return captureDoResult(async () => {
      const name = parseWorkspaceName(rawName);
      const rows = this.ctx.storage.sql
        .exec<WorkspaceRow>(
          "SELECT name, repo, remote, created_at FROM workspaces WHERE name = ?",
          name,
        )
        .toArray();
      const existing = rows[0];
      if (!existing) {
        throw new HttpError(404, `Unknown workspace "${name}"`);
      }

      await deleteArtifactsRepo(this.env.ARTIFACTS, existing.repo);
      this.ctx.storage.sql.exec("DELETE FROM workspaces WHERE name = ?", name);
      return { deleted: true as const };
    });
  }

  async repoFiles(
    userId: string,
    action: RepoFileAction,
    selfOrigin: string,
  ): Promise<DoResult<RepoFileActionResult>> {
    return captureDoResult(() =>
      executeAccountRepoFileAction({
        storage: this.ctx.storage,
        env: this.env,
        repoInitLock: this.locks.repoInit,
        repoWriteLock: this.locks.sync,
        userId,
        action,
        selfOrigin,
      }),
    );
  }

  async agents(userId: string, action: AgentAction, selfOrigin: string): Promise<DoResult<AgentActionResult>> {
    const reschedule = () => rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "sessions").catch(ignoreError);
    return captureDoResult(() => executeAccountAgentAction({
      storage: this.ctx.storage, env: this.env, sessionLock: this.locks.session,
      armPruneSessions: (atMs) => this.alarms.pruneExpiredSessions(atMs),
      rescheduleSessionsAlarm: reschedule, userId, action, selfOrigin,
    }));
  }

  async providers(userId: string, action: ProviderAction, selfOrigin: string): Promise<DoResult<ProviderActionResult>> {
    return captureDoResult(() => executeAccountProviderAction({
      storage: this.ctx.storage, env: this.env, userId, action, selfOrigin,
    }));
  }

  async invokeTool(
    userId: string,
    input: RpcCallInput,
    selfOrigin: string,
    caller?: RpcCallerContext,
  ): Promise<DoResult<McpToolCallResult>> {
    const deviceId = caller?.deviceId ?? "unknown";
    const executeUpstream = () => this.executeUpstreamToolCall(userId, input, selfOrigin);
    const armPruneCallLog = (atMs: number) => this.alarms.pruneCallLog(atMs);
    return captureDoResult(() =>
      this.rpcLimiter.run(deviceId, () =>
        runAuditedRpcCall({
          sql: this.ctx.storage.sql,
          auditLock: this.locks.audit,
          armPruneCallLog,
          input,
          deviceId,
          allowedServers: caller?.allowedServers,
          ...(caller?.requestMeta ? { requestMeta: caller.requestMeta } : {}),
          executeUpstream,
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
        let row = readSingleToolCatalogRow(this.ctx.storage.sql, query.server, query.tool);
        if (!row && parseServerStatus(serverRow.status) === "ready") {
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
        if (parseServerStatus(r.status) !== "ready") return false;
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

      const catalogRows = queryToolCatalogRows(this.ctx.storage.sql, allowedServers);
      return searchToolCatalogRows(catalogRows, query.query, query.limit);
    });
  }

  private async executeUpstreamToolCall(
    userId: string,
    input: RpcCallInput,
    selfOrigin: string,
  ): Promise<McpToolCallResult> {
    const rows = readServerRows(this.ctx.storage.sql);
    const targetRow = rows.find((r) => r.name === input.server);
    if (!targetRow) {
      throw new HttpError(404, `Unknown MCP server "${input.server}"`);
    }

    const status = parseServerStatus(targetRow.status);
    if (status === "needs_sign_in" || status === "needs_client") {
      const signInUrl =
        status === "needs_sign_in" && targetRow.oauth_client_enc && targetRow.oauth_discovery_json
          ? await createOAuthFlowLinkRow(
              this.ctx.storage.sql,
              (atMs) => this.alarms.prunePendingOAuth(atMs),
              userId,
              targetRow.name,
              selfOrigin,
            )
          : null;
      throw new HttpError(
        401,
        status === "needs_client"
          ? `MCP server "${targetRow.name}" requires an OAuth client ID before signing in`
          : `MCP server "${targetRow.name}" requires sign-in`,
        undefined,
        status,
        { server: targetRow.name, ...(signInUrl ? { signInUrl } : {}) },
      );
    }

    const { servers: decryptedServers, extraSecrets } = await decryptServerRowsWithOAuth({
      sql: this.ctx.storage.sql,
      env: this.env,
      userId,
      rows,
      selfOrigin,
      targetServerName: targetRow.name,
      renewGrant: (row, force) => this.renewOAuthGrant(userId, row, selfOrigin, force),
    });
    const targetServer = decryptedServers.find((s) => s.name === input.server);
    if (!targetServer) {
      throw new HttpError(404, `Unknown MCP server "${input.server}"`);
    }

    const redactionPatterns = collectRedactionPatterns(
      decryptedServers.map((s) => s.headers),
      extraSecrets,
    );
    const client = createUpstreamClient(targetServer, selfOrigin, extractAuthEnv(this.env));

    try {
      const rawResult = await client.callTool(input.tool, input.arguments);
      return redactToolCallResult(rawResult, redactionPatterns);
    } catch (err) {
      if (err instanceof McpCloudflareAccessError) {
        throw err;
      }
      if (err instanceof McpAuthRequiredError) {
        return handleUpstreamRpcAuthRequired({
          storage: this.ctx.storage,
          env: this.env,
          armPrunePendingOAuth: (atMs) => this.alarms.prunePendingOAuth(atMs),
          renewGrant: (row, force) => this.renewOAuthGrant(userId, row, selfOrigin, force),
          targetRow,
          input,
          selfOrigin,
          authErr: err,
          redactionPatterns,
          userId,
        });
      }
      throw redactError(err, redactionPatterns);
    }
  }

  private async renewOAuthGrant(
    userId: string,
    row: ServerRow,
    selfOrigin: string,
    force: boolean,
  ): Promise<OAuthGrant | null> {
    if (!row.oauth_grant_enc) return null;
    const masterKey = resolveMasterKeyForEnv(this.env, selfOrigin);
    const currentGrant = await decryptStoredOAuthGrant(
      userId,
      row.name,
      row.oauth_grant_enc,
      masterKey,
    );
    if (!currentGrant) return null;

    const due =
      force ||
      (currentGrant.expiresAtMs !== null &&
        currentGrant.expiresAtMs - Date.now() <= OAUTH_REFRESH_LEAD_MS);
    if (!due) return currentGrant;

    const discovery = parseStoredDiscovery(row.oauth_discovery_json);
    const client = row.oauth_client_enc
      ? await decryptStoredOAuthClient(userId, row.name, row.oauth_client_enc, masterKey)
      : null;

    if (!currentGrant.refreshToken || !discovery || !client) {
      markServerNeedsSignInRow(
        this.ctx.storage.sql,
        row.name,
        row.oauth_generation,
        "OAuth grant expired without refresh token",
      );
      await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "oauth");
      return null;
    }

    const generation = row.oauth_generation;
    const dedupeKey = `${row.name}#${generation}`;
    const inFlight = this.refreshing.get(dedupeKey);
    if (inFlight) return inFlight;

    const attempt = executeSingleOAuthRefresh({
      sql: this.ctx.storage.sql,
      rescheduleOAuthAlarm: () => rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "oauth"),
      env: this.env,
      userId,
      serverName: row.name,
      generation,
      discovery,
      client,
      refreshToken: currentGrant.refreshToken,
      masterKey,
      selfOrigin,
    });
    this.refreshing.set(dedupeKey, attempt);
    try {
      return await attempt;
    } finally {
      this.refreshing.delete(dedupeKey);
    }
  }

  private async executeSyncSerialized(
    userId: string,
    selfOrigin: string,
    chase = 0,
    onDiscovered?: (servers: readonly DiscoveredServer[]) => void,
  ): Promise<SyncRecord> {
    const repos = await ensureAccountCoreRepos(this.ctx.storage, this.env, this.locks.repoInit, userId, ensureAccountMetaRow);
    const metaBefore = readAccountMetaRow(this.ctx.storage.sql);
    const version = metaBefore?.config_version ?? 0;

    const readyRows = readServerRows(this.ctx.storage.sql).filter(
      (row) => parseServerStatus(row.status) === "ready",
    );
    const { servers: decryptedServers, extraSecrets } = await decryptServerRowsWithOAuth({
      sql: this.ctx.storage.sql,
      env: this.env,
      userId,
      rows: readyRows,
      selfOrigin,
      renewGrant: (row, force) => this.renewOAuthGrant(userId, row, selfOrigin, force),
    });
    const redactionPatterns = collectRedactionPatterns(
      decryptedServers.map((s) => s.headers),
      extraSecrets,
    );

    let discovered;
    try {
      discovered = await discoverAllServers(
        decryptedServers,
        selfOrigin,
        extractAuthEnv(this.env),
      );
    } catch (err) {
      if (err instanceof McpAuthRequiredError || err instanceof McpCloudflareAccessError) {
        throw err;
      }
      throw redactError(err, redactionPatterns);
    }

    const prePushMeta = readAccountMetaRow(this.ctx.storage.sql);
    if (prePushMeta && prePushMeta.config_version > version) {
      if (chase + 1 < MAX_CONFIG_CHASE_ITERATIONS) {
        return this.executeSyncSerialized(userId, selfOrigin, chase + 1, onDiscovered);
      }
      await scheduleFollowupSyncOp(this.ops, userId, prePushMeta.user_slug, prePushMeta.config_version, selfOrigin);
      throw new HttpError(
        409,
        "Account server configuration changed repeatedly during sync; follow-up sync scheduled",
      );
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

    const record: SyncRecord = {
      repo: pushResult.repo,
      remote: pushResult.remote,
      commit: pushResult.commit,
      configVersion: version,
      changed: pushResult.changed,
      syncedAt: new Date().toISOString(),
      summary: projection.summary,
    };

    const existingSync = readSyncStateRow(this.ctx.storage.sql);
    if (!existingSync || version >= existingSync.configVersion) {
      writeSyncStateRow(this.ctx.storage.sql, record);
    }

    const postPushMeta = readAccountMetaRow(this.ctx.storage.sql);
    if (postPushMeta && postPushMeta.config_version > version) {
      await scheduleFollowupSyncOp(
        this.ops,
        userId,
        postPushMeta.user_slug,
        postPushMeta.config_version,
        selfOrigin,
      );
    }

    return record;
  }

}

async function handleUpstreamRpcAuthRequired(params: {
  readonly storage: DurableObjectStorage;
  readonly env: Env;
  readonly armPrunePendingOAuth: (atMs: number) => Promise<unknown>;
  readonly renewGrant: (row: ServerRow, force: boolean) => Promise<OAuthGrant | null>;
  readonly userId: string;
  readonly targetRow: ServerRow;
  readonly input: RpcCallInput;
  readonly selfOrigin: string;
  readonly authErr: McpAuthRequiredError;
  readonly redactionPatterns: readonly string[];
}): Promise<McpToolCallResult> {
  const { storage, env, armPrunePendingOAuth, renewGrant, userId, targetRow, input, selfOrigin, authErr, redactionPatterns } = params;
  const latestRow = readServerRow(storage.sql, targetRow.name);
  if (!latestRow) throw new HttpError(404, `Unknown MCP server "${targetRow.name}"`);
  if (latestRow.oauth_generation > targetRow.oauth_generation) {
    throw new HttpError(401, `MCP server "${targetRow.name}" credentials rotated during request; retry`, undefined, "credentials_rotated", { server: targetRow.name });
  }
  if (latestRow.oauth_grant_enc) {
    const renewed = await renewGrant(latestRow, true);
    if (renewed) {
      const retryServer: UpstreamServerConfig = { name: latestRow.name, url: latestRow.url, headers: { Authorization: `Bearer ${renewed.accessToken}` } };
      const retryPatterns = collectRedactionPatterns([retryServer.headers], [...redactionPatterns, renewed.accessToken, renewed.refreshToken]);
      const retryClient = createUpstreamClient(retryServer, selfOrigin, extractAuthEnv(env));
      try {
        return redactToolCallResult(await retryClient.callTool(input.tool, input.arguments), retryPatterns);
      } catch (retryErr) {
        if (!(retryErr instanceof McpAuthRequiredError)) throw redactError(retryErr, retryPatterns);
      }
    }
  }
  markServerNeedsSignInRow(storage.sql, latestRow.name, latestRow.oauth_generation, "Upstream MCP server returned HTTP 401 Unauthorized");
  let prep: { status: ServerConnectionStatus; signInUrl: string | null } = { status: "needs_sign_in", signInUrl: null };
  try {
    prep = await prepareOAuthForServerRow(storage, env, armPrunePendingOAuth, userId, latestRow.name, selfOrigin, authErr.wwwAuthenticate, latestRow.oauth_generation);
  } catch (err) {
    if (!(err instanceof OAuthError)) prep = { status: "needs_sign_in", signInUrl: null };
  }
  const code = prep.status === "needs_client" ? "needs_client" : "needs_sign_in";
  throw new HttpError(401, `MCP server "${latestRow.name}" requires sign-in`, undefined, code, {
    server: latestRow.name,
    ...(prep.signInUrl ? { signInUrl: prep.signInUrl } : {}),
  });
}

async function backfillMissingToolCatalog(params: {
  readonly storage: DurableObjectStorage;
  readonly env: Env;
  readonly userId: string;
  readonly rows: readonly ServerRow[];
  readonly selfOrigin: string;
  readonly renewGrant: (row: ServerRow, force: boolean) => Promise<OAuthGrant | null>;
}): Promise<void> {
  const { servers } = await decryptServerRowsWithOAuth({
    sql: params.storage.sql,
    env: params.env,
    userId: params.userId,
    rows: params.rows,
    selfOrigin: params.selfOrigin,
    renewGrant: params.renewGrant,
  });
  const results = await Promise.allSettled(
    servers.map((srv) => discoverAllServers([srv], params.selfOrigin, extractAuthEnv(params.env))),
  );
  const discovered: DiscoveredServer[] = [];
  for (const res of results) {
    if (res.status === "fulfilled") {
      discovered.push(...res.value);
    }
  }
  upsertServerToolCatalogAtomic(params.storage, discovered, new Date().toISOString());
}

async function healFailedMaintenanceAlarms(
  sql: SqlStorage,
  alarms: InstanceType<typeof DurabilityAlarms<MaintenanceAlarmChannel>>,
): Promise<void> {
  const failed = readFailedMaintenanceAlarmNames(sql);
  if (failed.length === 0) return;
  const scopeByName: Record<string, "sessions" | "oauth" | "audit" | "pendingOAuth"> = {
    pruneExpiredSessions: "sessions",
    refreshOAuthGrants: "oauth",
    pruneCallLog: "audit",
    prunePendingOAuth: "pendingOAuth",
  };
  const scopes = new Set<"sessions" | "oauth" | "audit" | "pendingOAuth">();
  for (const name of failed) {
    const scope = scopeByName[name];
    if (scope) scopes.add(scope);
  }
  await Promise.all([...scopes].map((scope) => rescheduleAccountAlarms(sql, alarms, scope)));
}

async function reconcileAccountDurability(
  storage: DurableObjectStorage,
  alarms: InstanceType<typeof DurabilityAlarms<MaintenanceAlarmChannel>>,
  ops: InstanceType<
    typeof Durability<{
      syncServers: (call: DurableCall<SyncServersPayload>) => Promise<SyncRecord>;
    }>
  >,
): Promise<void> {
  const now = Date.now();
  const alarmAt = await storage.getAlarm();
  // Avoid calling setAlarm() during an active alarm wakeup (when alarmAt is imminent),
  // as that cancels the in-flight alarm handler in workerd. Reconcile if the alarm is
  // absent or wedged >60s in the past (e.g. after an output-gate break).
  const isImminentWakeup = alarmAt !== null && alarmAt >= now - 60_000 && alarmAt <= now + 5_000;
  if (alarmAt === null || alarmAt < now - 60_000) {
    // Immediately purge already-expired rows that missed their alarm during an outage/eviction,
    // preserving human device names in historical call_log rows before deleting sessions,
    // and clear any wedged past physical alarm so DurabilityScheduler re-arms a fresh future alarm.
    backfillCallLogForExpiredSessions(storage.sql, now);
    storage.sql.exec("DELETE FROM device_sessions WHERE expires_at_ms <= ?", now);
    storage.sql.exec("DELETE FROM call_log WHERE at_ms <= ?", now - CALL_LOG_RETENTION_MS);
    pruneExpiredPendingOAuthRows(storage.sql, now);
    if (alarmAt !== null && alarmAt < now - 60_000) {
      await storage.deleteAlarm();
    }
    await rescheduleAccountAlarms(storage.sql, alarms, "all");
  } else if (!isImminentWakeup) {
    await healFailedMaintenanceAlarms(storage.sql, alarms);
  }

  if (!isImminentWakeup) {
    const meta = readAccountMetaRow(storage.sql);
    const syncState = readSyncStateRow(storage.sql);
    if (meta && meta.self_origin && meta.config_version > (syncState?.configVersion ?? 0)) {
      await scheduleFollowupSyncOp(
        ops,
        meta.user_id,
        meta.user_slug,
        meta.config_version,
        meta.self_origin,
      );
    }
  }
}

async function rescheduleAccountAlarms(
  sql: SqlStorage,
  alarms: InstanceType<typeof DurabilityAlarms<MaintenanceAlarmChannel>>,
  scope: "all" | "sessions" | "oauth" | "audit" | "pendingOAuth",
): Promise<void> {
  const now = Date.now();
  if (scope === "all" || scope === "sessions") {
    const nextAt = computeNextPruneAlarmTime(queryEarliestSessionExpiry(sql), now);
    if (nextAt !== null) {
      await alarms.pruneExpiredSessions(nextAt);
    } else if (scope === "sessions") {
      await alarms.pruneExpiredSessions.cancel();
    }
  }
  if (scope === "all" || scope === "oauth") {
    const nextAt = computeNextOAuthRefreshAlarmTime(queryEarliestOAuthExpiry(sql), now);
    if (nextAt !== null) {
      await alarms.refreshOAuthGrants(nextAt);
    } else if (scope === "oauth") {
      await alarms.refreshOAuthGrants.cancel();
    }
  }
  if (scope === "all" || scope === "audit") {
    const earliestLog = queryEarliestCallLogAt(sql);
    const nextAt =
      earliestLog !== null
        ? computeNextPruneAlarmTime(earliestLog + CALL_LOG_RETENTION_MS, now)
        : null;
    if (nextAt !== null) {
      await alarms.pruneCallLog(nextAt);
    } else if (scope === "audit") {
      await alarms.pruneCallLog.cancel();
    }
  }
  if (scope === "all" || scope === "pendingOAuth") {
    const nextAt = computeNextPruneAlarmTime(queryEarliestPendingOAuthExpiry(sql), now);
    if (nextAt !== null) {
      await alarms.prunePendingOAuth(nextAt);
    } else if (scope === "pendingOAuth") {
      await alarms.prunePendingOAuth.cancel();
    }
  }
}

function ignoreError(): void {}

async function scheduleFollowupSyncOp(
  ops: InstanceType<
    typeof Durability<{ syncServers: (call: DurableCall<SyncServersPayload>) => Promise<SyncRecord> }>
  >,
  userId: string,
  userSlug: string,
  configVersion: number,
  selfOrigin: string,
): Promise<void> {
  try {
    await ops.syncServers({
      id: `followup:${userSlug}:v${configVersion}`,
      payload: { userId, selfOrigin, configVersion },
    });
  } catch (err) {
    if (
      !(err instanceof DuplicateDurableCallError) &&
      !(err instanceof DuplicateDurablePayloadError)
    ) {
      throw err;
    }
  }
}




