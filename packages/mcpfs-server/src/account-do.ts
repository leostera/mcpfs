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
  resolveMasterKeyForEnv,
  stagePendingOAuthServer,
} from "./account/oauth-flow";
import {
  allocateNextOAuthGeneration,
  bumpAccountConfigVersion,
  decryptStoredOAuthClient,
  decryptStoredOAuthGrant,
  deleteServerRowAtomic,
  ensureAccountSchema,
  markServerNeedsSignInRow,
  normalizeAllowedServers,
  parseCatalogRowToTool,
  parsePendingOAuthStatus,
  parseServerStatus,
  parseStoredAllowedServers,
  promotePendingOAuthServerAtomic,
  pruneExpiredPendingOAuthRows,
  queryAuditCalls,
  queryCatalogedServerNames,
  queryEarliestCallLogAt,
  queryEarliestOAuthExpiry,
  queryEarliestPendingOAuthExpiry,
  queryEarliestSessionExpiry,
  queryToolCatalogRows,
  readAccountMetaRow,
  readLatestPendingOAuthServerByName,
  readOAuthFlowRow,
  readPendingOAuthServerByFlowHash,
  readPendingOAuthServerByFlowId,
  readPublicServers,
  readServerRow,
  readServerRows,
  readSingleToolCatalogRow,
  readSyncStateRow,
  readWorkspaceRows,
  replaceToolCatalogAtomic,
  requirePublicServerInfo,
  searchToolCatalogRows,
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
  refreshOAuthToken,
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
  type AuditCallEntry,
  type AuditQueryOptions,
  type BootstrapPayload,
  type DeviceSessionLogin,
  type DiscoveredServer,
  type McpToolCallResult,
  type OAuthClientInput,
  type OAuthFlowStatusResponse,
  type PublicServerInfo,
  type RpcCallInput,
  type ServerConnectionStatus,
  type ServerUpsertInput,
  type ServerUpsertResult,
  type SetOAuthClientResult,
  type SyncRecord,
  type ToolCatalogQuery,
  type ToolCatalogResult,
  type UpstreamServerConfig,
  type VerifiedDeviceSession,
  type WorkspaceRepoInfo,
} from "./types";

const encoder = new TextEncoder();
const MAX_CONFIG_CHASE_ITERATIONS = 5;
const ARTIFACTS_TOKEN_TTL_SECONDS = 3600;

export type DoResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly code?: number;
      readonly errorCode?: string;
      readonly extra?: Record<string, unknown>;
      readonly details?: unknown;
    };

export interface RpcCallerContext {
  readonly deviceId: string;
  readonly allowedServers?: readonly string[];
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
  private readonly syncLock = new AsyncMutex();
  private readonly repoInitLock = new AsyncMutex();
  private readonly sessionLock = new AsyncMutex();
  private readonly auditLock = new AsyncMutex();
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
      retries: { maxAttempts: 3 },
      methods: {
        syncServers: { attemptTimeoutMs: 60_000 },
      },
      handlers: {
        syncServers: async (call: DurableCall<SyncServersPayload>): Promise<SyncRecord> => {
          return this.syncLock.runExclusive(() =>
            this.executeSyncSerialized(call.payload.userId, call.payload.selfOrigin),
          );
        },
      },
    });

    this.alarms = new DurabilityAlarms({
      scheduler: this.scheduler,
      channel: "account-maintenance",
      retries: { maxAttempts: 5 },
      handlers: {
        pruneExpiredSessions: async () => {
          await this.sessionLock.runExclusive(async () => {
            this.ctx.storage.sql.exec("DELETE FROM device_sessions WHERE expires_at_ms <= ?", Date.now());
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
      // Only reconcile maintenance alarms if the physical DO alarm is absent.
      // Calling setAlarm() during an alarm wakeup when an alarm is already active
      // cancels the in-flight alarm handler in workerd.
      if ((await this.ctx.storage.getAlarm()) === null) {
        await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "all");
      }
    });
  }

  override async alarm(info?: AlarmInvocationInfo): Promise<void> {
    await this.scheduler.alarm(info);
  }

  async login(
    userId: string,
    deviceName: string,
    ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
    allowedServers?: readonly string[],
  ): Promise<DoResult<DeviceSessionLogin>> {
    return captureDoResult(async () => {
      const validTtl = validateSessionTtlSeconds(ttlSeconds);
      const normalizedAllowed = normalizeAllowedServers(allowedServers);
      await this.ensureCoreRepos(userId);

      const deviceId = crypto.randomUUID();
      const token = generateDeviceToken(userId);
      const tokenHash = await sha256Hex(token);

      return this.sessionLock.runExclusive(async () => {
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

        this.ctx.storage.sql.exec(
          `INSERT INTO device_sessions (device_id, device_name, token_hash, created_at, expires_at_ms, allowed_servers_json)
           VALUES (?, ?, ?, ?, ?, ?)`,
          deviceId,
          deviceName,
          tokenHash,
          new Date(now).toISOString(),
          expiresAtMs,
          normalizedAllowed !== undefined ? JSON.stringify(normalizedAllowed) : null,
        );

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

  async verifyDeviceToken(fullToken: string): Promise<VerifiedDeviceSession | null> {
    if (!fullToken) return null;
    const meta = readAccountMetaRow(this.ctx.storage.sql);
    if (!meta) return null;

    const hash = await sha256Hex(fullToken);
    const rows = this.ctx.storage.sql
      .exec<SessionLookupRow>(
        `SELECT device_id, device_name, allowed_servers_json FROM device_sessions
         WHERE token_hash = ? AND expires_at_ms > ?`,
        hash,
        Date.now(),
      )
      .toArray();
    const row = rows[0];
    if (!row) return null;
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
      this.sessionLock.runExclusive(async () => {
        const rows = this.ctx.storage.sql
          .exec<{ [key: string]: SqlStorageValue; device_id: string }>(
            "DELETE FROM device_sessions WHERE device_id = ? RETURNING device_id",
            deviceId,
          )
          .toArray();
        if (rows.length === 0) {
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

  async revokeAllSessions(): Promise<{ revoked: number }> {
    return this.sessionLock.runExclusive(async () => {
      const countRows = this.ctx.storage.sql
        .exec<CountRow>("SELECT COUNT(*) AS count FROM device_sessions")
        .toArray();
      const count = countRows[0]?.count ?? 0;
      this.ctx.storage.sql.exec("DELETE FROM device_sessions");
      await this.alarms.pruneExpiredSessions.cancel();
      return { revoked: count };
    });
  }

  async bootstrap(userId: string): Promise<DoResult<BootstrapPayload>> {
    return captureDoResult(async () => {
      const repos = await this.ensureCoreRepos(userId);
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
        const sync = await this.syncLock.runExclusive(() =>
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

      const sync = await this.syncLock.runExclusive(() =>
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
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          `INSERT INTO oauth_flows (flow_hash, flow_id, server_name, code_verifier, cookie_nonce_hash, opened, redeemed, created_at_ms, expires_at_ms)
           VALUES (?, ?, ?, ?, NULL, 0, 0, ?, ?)`,
          flowHash,
          pending.flow_id,
          name,
          codeVerifier,
          now,
          expiresAtMs,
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
  ): Promise<DoResult<{ serverName: string; generation: number; toolsCount?: number }>> {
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

      if (params.oauthError) {
        const errMsg = `The MCP provider declined sign-in (${params.oauthError}).`;
        if (flowId) {
          await recordTerminalPendingStatus(
            this.ctx.storage.sql,
            (atMs) => this.alarms.prunePendingOAuth(atMs),
            { flowId, status: "failed", error: errMsg, nowMs: now },
          );
        }
        throw new HttpError(400, errMsg);
      }

      const existingRow = readServerRow(this.ctx.storage.sql, flow.server_name);
      const oauthConfig = pending ?? existingRow;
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

      const updatedAt = new Date(now).toISOString();
      const generation = pending
        ? promotePendingOAuthServerAtomic(this.ctx.storage, {
            pending,
            grantEnc,
            expiresAtMs: grant.expiresAtMs,
            updatedAt,
          })
        : this.ctx.storage.transactionSync(() => {
            const nextGen = allocateNextOAuthGeneration(this.ctx.storage.sql);
            this.ctx.storage.sql.exec(
              `UPDATE servers
               SET oauth_grant_enc = ?,
                   oauth_expires_at_ms = ?,
                   oauth_generation = ?,
                   status = 'ready',
                   last_error = NULL,
                   updated_at = ?
               WHERE name = ?`,
              grantEnc,
              grant.expiresAtMs,
              nextGen,
              updatedAt,
              flow.server_name,
            );
            bumpAccountConfigVersion(this.ctx.storage.sql);
            return nextGen;
          });

      let toolsCount: number | undefined;
      const captureToolCount = (discovered: readonly DiscoveredServer[]): void => {
        toolsCount = findServerToolCount(discovered, flow.server_name);
      };
      try {
        await this.syncLock.runExclusive(() =>
          this.executeSyncSerialized(userId, params.selfOrigin, 0, captureToolCount),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (flowId) {
          await recordTerminalPendingStatus(
            this.ctx.storage.sql,
            (atMs) => this.alarms.prunePendingOAuth(atMs),
            { flowId, status: "failed", error: msg, nowMs: Date.now() },
          );
        }
        throw err;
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
      };
    });
  }

  async syncNow(userId: string, selfOrigin: string): Promise<DoResult<SyncRecord>> {
    return captureDoResult(() =>
      this.syncLock.runExclusive(() => this.executeSyncSerialized(userId, selfOrigin)),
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

  async invokeTool(
    userId: string,
    input: RpcCallInput,
    selfOrigin: string,
    caller?: RpcCallerContext,
  ): Promise<DoResult<McpToolCallResult>> {
    return captureDoResult(async () => {
      const deviceId = caller?.deviceId ?? "unknown";
      return this.rpcLimiter.run(deviceId, () =>
        this.executeAuditedRpc(userId, input, selfOrigin, deviceId, caller?.allowedServers),
      );
    });
  }

  async listAuditCalls(
    query: AuditQueryOptions,
    allowedServers?: readonly string[],
  ): Promise<{ calls: AuditCallEntry[] }> {
    return { calls: queryAuditCalls(this.ctx.storage.sql, query, allowedServers) };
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

  private async executeAuditedRpc(
    userId: string,
    input: RpcCallInput,
    selfOrigin: string,
    deviceId: string,
    allowedServers?: readonly string[],
  ): Promise<McpToolCallResult> {
    const startMs = Date.now();
    let isError = false;
    try {
      if (allowedServers !== undefined && !allowedServers.includes(input.server)) {
        throw new HttpError(
          403,
          `Device session is not allowed to access server "${input.server}"`,
          undefined,
          "server_not_allowed",
          { server: input.server },
        );
      }
      const result = await this.executeUpstreamToolCall(userId, input, selfOrigin);
      isError = result.isError === true;
      return result;
    } catch (err) {
      isError = true;
      throw err;
    } finally {
      const durationMs = Math.max(0, Date.now() - startMs);
      await this.auditLock.runExclusive(async () => {
        const now = Date.now();
        // Arm the 30-day retention prune alarm BEFORE inserting the call_log row
        // so a storage fault cannot leave audit entries permanently unpruned.
        const prevEarliest = queryEarliestCallLogAt(this.ctx.storage.sql);
        const targetRetention = computeEarliestPruneTarget(
          prevEarliest !== null ? prevEarliest + CALL_LOG_RETENTION_MS : null,
          startMs + CALL_LOG_RETENTION_MS,
        );
        const alarmAt = computeNextPruneAlarmTime(targetRetention, now);
        if (alarmAt !== null) {
          await this.alarms.pruneCallLog(alarmAt);
        }
        this.ctx.storage.sql.exec(
          `INSERT INTO call_log (id, device_id, server, tool, at, at_ms, duration_ms, is_error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          crypto.randomUUID(),
          deviceId,
          input.server,
          input.tool,
          new Date(startMs).toISOString(),
          startMs,
          durationMs,
          isError ? 1 : 0,
        );
      });
    }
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
        return this.handleRpcAuthRequired(userId, targetRow, input, selfOrigin, err, redactionPatterns);
      }
      throw redactError(err, redactionPatterns);
    }
  }

  private async handleRpcAuthRequired(
    userId: string,
    targetRow: ServerRow,
    input: RpcCallInput,
    selfOrigin: string,
    authErr: McpAuthRequiredError,
    redactionPatterns: readonly string[],
  ): Promise<McpToolCallResult> {
    // Re-read current server state: if a newer OAuth sign-in or URL change already
    // advanced oauth_generation while this RPC was in flight, never downgrade it.
    const latestRow = readServerRow(this.ctx.storage.sql, targetRow.name);
    if (!latestRow) {
      throw new HttpError(404, `Unknown MCP server "${targetRow.name}"`);
    }
    if (latestRow.oauth_generation > targetRow.oauth_generation) {
      throw new HttpError(
        401,
        `MCP server "${targetRow.name}" credentials rotated during request; retry`,
        undefined,
        "credentials_rotated",
        { server: targetRow.name },
      );
    }

    if (latestRow.oauth_grant_enc) {
      const renewed = await this.renewOAuthGrant(userId, latestRow, selfOrigin, true);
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
        const retryClient = createUpstreamClient(retryServer, selfOrigin, extractAuthEnv(this.env));
        try {
          const retryResult = await retryClient.callTool(input.tool, input.arguments);
          return redactToolCallResult(retryResult, retryPatterns);
        } catch (retryErr) {
          if (!(retryErr instanceof McpAuthRequiredError)) {
            throw redactError(retryErr, retryPatterns);
          }
        }
      }
    }

    markServerNeedsSignInRow(
      this.ctx.storage.sql,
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
        this.ctx.storage,
        this.env,
        (atMs) => this.alarms.prunePendingOAuth(atMs),
        userId,
        latestRow.name,
        selfOrigin,
        authErr.wwwAuthenticate,
        latestRow.oauth_generation,
      );
    } catch (err) {
      if (!(err instanceof OAuthError)) {
        prep = { status: "needs_sign_in", signInUrl: null };
      }
    }
    const code = prep.status === "needs_client" ? "needs_client" : "needs_sign_in";
    throw new HttpError(401, `MCP server "${latestRow.name}" requires sign-in`, undefined, code, {
      server: latestRow.name,
      ...(prep.signInUrl ? { signInUrl: prep.signInUrl } : {}),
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

    const attempt = this.executeSingleOAuthRefresh({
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

  private async executeSingleOAuthRefresh(params: {
    readonly userId: string;
    readonly serverName: string;
    readonly generation: number;
    readonly discovery: OAuthDiscovery;
    readonly client: OAuthClient;
    readonly refreshToken: string;
    readonly masterKey: string;
    readonly selfOrigin: string;
  }): Promise<OAuthGrant | null> {
    try {
      const renewed = await refreshOAuthToken({
        discovery: params.discovery,
        client: params.client,
        refreshToken: params.refreshToken,
        fetchImpl: createOAuthFetch(params.selfOrigin, extractAuthEnv(this.env)),
      });
      const grantEnc = await encryptJsonEnvelope({
        payload: renewed,
        purpose: "oauth-grant",
        accountId: params.userId,
        serverName: params.serverName,
        masterKeyMaterial: params.masterKey,
      });
      // Monotonic generation guard: never overwrite a grant from a newer sign-in.
      const landed = this.ctx.storage.sql
        .exec<{ [key: string]: SqlStorageValue; name: string }>(
          `UPDATE servers
           SET oauth_grant_enc = ?, oauth_expires_at_ms = ?, status = 'ready', last_error = NULL, updated_at = ?
           WHERE name = ? AND oauth_generation = ?
           RETURNING name`,
          grantEnc,
          renewed.expiresAtMs,
          new Date().toISOString(),
          params.serverName,
          params.generation,
        )
        .toArray();
      await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "oauth");
      return landed.length > 0 ? renewed : null;
    } catch (err) {
      const reason = err instanceof Error ? err.message : "OAuth grant refresh failed";
      markServerNeedsSignInRow(
        this.ctx.storage.sql,
        params.serverName,
        params.generation,
        reason.slice(0, 256),
      );
      await rescheduleAccountAlarms(this.ctx.storage.sql, this.alarms, "oauth");
      return null;
    }
  }

  private async executeSyncSerialized(
    userId: string,
    selfOrigin: string,
    chase = 0,
    onDiscovered?: (servers: readonly DiscoveredServer[]) => void,
  ): Promise<SyncRecord> {
    const repos = await this.ensureCoreRepos(userId);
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

    replaceToolCatalogAtomic(this.ctx.storage, discovered, new Date().toISOString());
    onDiscovered?.(discovered);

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

  private async ensureCoreRepos(userId: string): Promise<{
    serversRepo: string;
    serversRemote: string;
    skillsRepo: string;
    skillsRemote: string;
  }> {
    const existing = readAccountMetaRow(this.ctx.storage.sql);
    if (
      existing?.servers_repo &&
      existing.servers_remote &&
      existing.skills_repo &&
      existing.skills_remote
    ) {
      return {
        serversRepo: existing.servers_repo,
        serversRemote: existing.servers_remote,
        skillsRepo: existing.skills_repo,
        skillsRemote: existing.skills_remote,
      };
    }

    return this.repoInitLock.runExclusive(async () => {
      const meta = await ensureAccountMetaRow(this.ctx.storage.sql, userId);
      if (meta.servers_repo && meta.servers_remote && meta.skills_repo && meta.skills_remote) {
        return {
          serversRepo: meta.servers_repo,
          serversRemote: meta.servers_remote,
          skillsRepo: meta.skills_repo,
          skillsRemote: meta.skills_remote,
        };
      }

      const serversRepo = `u-${meta.user_slug}-servers`;
      const skillsRepo = `u-${meta.user_slug}-skills`;
      const emptyProjection = projectCodeMode({ servers: [] });

      const [serversSeeded, skillsSeeded] = await Promise.all([
        ensureRepoWithSeed({
          artifacts: this.env.ARTIFACTS,
          repoName: serversRepo,
          description: `mcpfs code-mode servers for ${userId}`,
          seedFiles: emptyProjection.files,
          commitMessage: "mcpfs: initialize code-mode servers repo",
        }),
        ensureRepoWithSeed({
          artifacts: this.env.ARTIFACTS,
          repoName: skillsRepo,
          description: `mcpfs agent skills for ${userId}`,
          seedFiles: [
            {
              path: "README.md",
              content: encoder.encode(
                "# mcpfs skills\n\nAgent-authored reusable TypeScript scripts and `SKILL.md` modules.\n",
              ),
              executable: false,
            },
          ],
          commitMessage: "mcpfs: initialize skills repo",
        }),
      ]);

      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          `UPDATE account_meta
           SET servers_repo = ?, servers_remote = ?, skills_repo = ?, skills_remote = ?
           WHERE id = 1`,
          serversRepo,
          serversSeeded.remote,
          skillsRepo,
          skillsSeeded.remote,
        );

        if (!readSyncStateRow(this.ctx.storage.sql)) {
          // Empty seed projection only represents configVersion 0, never any already-saved servers.
          writeSyncStateRow(this.ctx.storage.sql, {
            repo: serversRepo,
            remote: serversSeeded.remote,
            commit: serversSeeded.commit,
            configVersion: 0,
            changed: serversSeeded.created,
            syncedAt: new Date().toISOString(),
            summary: emptyProjection.summary,
          });
        }
      });

      return {
        serversRepo,
        serversRemote: serversSeeded.remote,
        skillsRepo,
        skillsRemote: skillsSeeded.remote,
      };
    });
  }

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

async function ensureAccountMetaRow(
  sql: SqlStorage,
  userId: string,
  selfOrigin?: string,
): Promise<AccountMetaRow> {
  const existing = readAccountMetaRow(sql);
  if (existing) {
    if (selfOrigin && existing.self_origin !== selfOrigin) {
      sql.exec("UPDATE account_meta SET self_origin = ? WHERE id = 1", selfOrigin);
      return { ...existing, self_origin: selfOrigin };
    }
    return existing;
  }

  const userSlug = await computeUserSlug(userId);
  sql.exec(
    `INSERT INTO account_meta (id, user_id, user_slug, config_version, self_origin, created_at)
     VALUES (1, ?, ?, 0, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
    userId,
    userSlug,
    selfOrigin ?? null,
    new Date().toISOString(),
  );
  const created = readAccountMetaRow(sql);
  if (!created) {
    throw new HttpError(500, "Failed to initialize account metadata");
  }
  return created;
}

async function scheduleFollowupSyncOp(
  ops: InstanceType<
    typeof Durability<{
      syncServers: (call: DurableCall<SyncServersPayload>) => Promise<SyncRecord>;
    }>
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

async function captureDoResult<T>(fn: () => Promise<T>): Promise<DoResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof HttpError) {
      return {
        ok: false,
        status: err.status,
        error: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
        ...(err.errorCode !== undefined ? { errorCode: err.errorCode } : {}),
        ...(err.extra !== undefined ? { extra: err.extra } : {}),
      };
    }
    if (err instanceof McpCloudflareAccessError) {
      return {
        ok: false,
        status: err.status,
        error: err.message,
        errorCode: err.errorCode,
        extra: { url: err.url },
      };
    }
    if (err instanceof McpTimeoutError) {
      return {
        ok: false,
        status: err.status,
        error: err.message,
        errorCode: "upstream_timeout",
      };
    }
    if (err instanceof McpRpcError) {
      return {
        ok: false,
        status: 502,
        error: err.message,
        code: err.code,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 500, error: message };
  }
}


