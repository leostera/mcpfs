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
import type { ControlPlaneAuthEnv } from "./auth";
import {
  deleteArtifactsRepo,
  ensureRepoWithSeed,
  mintRepoToken,
  pushProjectionToArtifacts,
} from "./artifacts-sync";
import { createUpstreamClient, discoverAllServers } from "./discover";
import { McpRpcError } from "./mcp-client";
import { projectCodeMode } from "./projector";
import {
  assertNoSecretsInProjectedFiles,
  collectRedactionPatterns,
  computeUserSlug,
  decryptHeaders,
  encryptHeaders,
  generateDeviceToken,
  redactError,
  redactToolCallResult,
  resolveMasterKeyMaterial,
  sha256Hex,
} from "./secrets";
import {
  AsyncMutex,
  computeEarliestPruneTarget,
  computeNextPruneAlarmTime,
  DEFAULT_SESSION_TTL_SECONDS,
  validateSessionTtlSeconds,
} from "./sync-lock";
import {
  HttpError,
  isRecord,
  parseValidName,
  parseWorkspaceName,
  type BootstrapPayload,
  type DeviceSessionLogin,
  type McpToolCallResult,
  type PublicServerInfo,
  type RpcCallInput,
  type ServerUpsertInput,
  type SyncRecord,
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
      readonly details?: unknown;
    };

interface SyncServersPayload {
  userId: string;
  selfOrigin: string;
  configVersion: number;
}

interface AccountMetaRow {
  [key: string]: SqlStorageValue;
  user_id: string;
  user_slug: string;
  config_version: number;
  servers_repo: string | null;
  servers_remote: string | null;
  skills_repo: string | null;
  skills_remote: string | null;
  created_at: string;
}

interface ServerRow {
  [key: string]: SqlStorageValue;
  name: string;
  url: string;
  headers_enc: string | null;
  has_headers: number;
  updated_at: string;
}

interface SessionLookupRow {
  [key: string]: SqlStorageValue;
  device_id: string;
  device_name: string;
}

interface WorkspaceRow {
  [key: string]: SqlStorageValue;
  name: string;
  repo: string;
  remote: string;
  created_at: string;
}

interface SyncStateRow {
  [key: string]: SqlStorageValue;
  repo: string;
  remote: string;
  commit_sha: string;
  config_version: number;
  changed: number;
  synced_at: string;
  summary_json: string;
}

interface CountRow {
  [key: string]: SqlStorageValue;
  count: number;
}

interface MinExpiryRow {
  [key: string]: SqlStorageValue;
  min_exp: number | null;
}

/**
 * SQLite-backed per-user Durable Object for mcpfs v2, built on `durability`:
 * - One `DurabilityScheduler` (alarmConcurrency: 1) owns the physical alarm.
 * - One `AsyncMutex` serializes all `u-<userSlug>-servers` syncs so concurrent
 *   pushes never race or regress the Artifacts repository.
 * - `Durability` runs idempotent, retryable `syncServers` operations.
 * - `DurabilityAlarms` runs named `pruneExpiredSessions` alarms scheduled at the
 *   earliest remaining device session expiry and rescheduled on each prune pass.
 * - Upstream MCP credentials are AES-256-GCM envelope encrypted at rest and never
 *   leave `AccountDO`; all RPC results and errors pass through Varlock redaction.
 */
export class AccountDO extends DurableObject<Env> {
  private readonly scheduler: DurabilityScheduler;
  private readonly syncLock = new AsyncMutex();
  private readonly repoInitLock = new AsyncMutex();
  private readonly sessionLock = new AsyncMutex();
  private readonly ops: InstanceType<
    typeof Durability<{
      syncServers: (call: DurableCall<SyncServersPayload>) => Promise<SyncRecord>;
    }>
  >;
  private readonly alarms: InstanceType<typeof DurabilityAlarms<"pruneExpiredSessions">>;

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
          await this.pruneExpiredSessionsNow();
        },
      },
    });

    ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
      const earliest = this.earliestSessionExpiry();
      if (earliest !== null && (await this.ctx.storage.getAlarm()) === null) {
        const alarmAt = computeNextPruneAlarmTime(earliest, Date.now());
        if (alarmAt !== null) {
          await this.alarms.pruneExpiredSessions(alarmAt);
        }
      }
    });
  }

  override async alarm(info?: AlarmInvocationInfo): Promise<void> {
    await this.scheduler.alarm(info);
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS account_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        user_id TEXT NOT NULL,
        user_slug TEXT NOT NULL,
        config_version INTEGER NOT NULL DEFAULT 0,
        servers_repo TEXT,
        servers_remote TEXT,
        skills_repo TEXT,
        skills_remote TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS servers (
        name TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        headers_enc TEXT,
        has_headers INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_sessions (
        device_id TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_device_sessions_expires
        ON device_sessions (expires_at_ms);
      CREATE TABLE IF NOT EXISTS workspaces (
        name TEXT PRIMARY KEY,
        repo TEXT NOT NULL UNIQUE,
        remote TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        repo TEXT NOT NULL,
        remote TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        config_version INTEGER NOT NULL,
        changed INTEGER NOT NULL,
        synced_at TEXT NOT NULL,
        summary_json TEXT NOT NULL
      );
    `);
  }

  async login(
    userId: string,
    deviceName: string,
    ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
  ): Promise<DoResult<DeviceSessionLogin>> {
    return captureDoResult(async () => {
      const validTtl = validateSessionTtlSeconds(ttlSeconds);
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
        const prevEarliest = this.earliestSessionExpiry();
        const targetExpiry = computeEarliestPruneTarget(prevEarliest, expiresAtMs);
        const alarmAt = computeNextPruneAlarmTime(targetExpiry, now);
        if (alarmAt !== null) {
          await this.alarms.pruneExpiredSessions(alarmAt);
        }

        this.ctx.storage.sql.exec(
          `INSERT INTO device_sessions (device_id, device_name, token_hash, created_at, expires_at_ms)
           VALUES (?, ?, ?, ?, ?)`,
          deviceId,
          deviceName,
          tokenHash,
          new Date(now).toISOString(),
          expiresAtMs,
        );

        return { userId, deviceId, deviceName, token, expiresAt };
      });
    });
  }

  async verifyDeviceToken(fullToken: string): Promise<VerifiedDeviceSession | null> {
    if (!fullToken) return null;
    const meta = this.readAccountMeta();
    if (!meta) return null;

    const hash = await sha256Hex(fullToken);
    const rows = this.ctx.storage.sql
      .exec<SessionLookupRow>(
        `SELECT device_id, device_name FROM device_sessions
         WHERE token_hash = ? AND expires_at_ms > ?`,
        hash,
        Date.now(),
      )
      .toArray();
    const row = rows[0];
    if (!row) return null;
    return {
      deviceId: row.device_id,
      deviceName: row.device_name,
      userId: meta.user_id,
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
        await this.reschedulePruneAlarm();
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
      const lastSync = this.readSyncState();
      const servers = this.readPublicServers();
      const workspaceRows = this.readWorkspaceRows();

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
      servers: this.readPublicServers(),
      lastSync: this.readSyncState(),
    };
  }

  async upsertServer(
    userId: string,
    input: ServerUpsertInput,
    selfOrigin: string,
  ): Promise<DoResult<{ server: PublicServerInfo; sync?: SyncRecord }>> {
    return captureDoResult(async () => {
      const name = parseValidName(input.name, "server name");
      await this.ensureAccountMeta(userId);

      const hasHeaders = Boolean(input.headers && Object.keys(input.headers).length > 0);
      let headersEnc: string | null = null;
      if (hasHeaders && input.headers) {
        const masterKey = this.resolveMasterKey(selfOrigin);
        headersEnc = await encryptHeaders({
          headers: input.headers,
          accountId: userId,
          serverName: name,
          masterKeyMaterial: masterKey,
        });
      }

      const updatedAt = new Date().toISOString();
      this.ctx.storage.sql.exec(
        `INSERT INTO servers (name, url, headers_enc, has_headers, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           url = excluded.url,
           headers_enc = excluded.headers_enc,
           has_headers = excluded.has_headers,
           updated_at = excluded.updated_at`,
        name,
        input.url,
        headersEnc,
        hasHeaders ? 1 : 0,
        updatedAt,
      );
      this.bumpConfigVersion();

      const server: PublicServerInfo = {
        name,
        url: input.url,
        hasHeaders,
        updatedAt,
      };

      if (!input.sync) {
        return { server };
      }
      const sync = await this.syncLock.runExclusive(() =>
        this.executeSyncSerialized(userId, selfOrigin),
      );
      return { server, sync };
    });
  }

  async deleteServer(
    userId: string,
    rawName: string,
    selfOrigin: string,
  ): Promise<DoResult<{ deleted: true; sync: SyncRecord }>> {
    return captureDoResult(async () => {
      const name = parseValidName(rawName, "server name");
      await this.ensureAccountMeta(userId);

      const rows = this.ctx.storage.sql
        .exec<{ [key: string]: SqlStorageValue; name: string }>(
          "DELETE FROM servers WHERE name = ? RETURNING name",
          name,
        )
        .toArray();
      if (rows.length === 0) {
        throw new HttpError(404, `Unknown MCP server "${name}"`);
      }
      this.bumpConfigVersion();

      const sync = await this.syncLock.runExclusive(() =>
        this.executeSyncSerialized(userId, selfOrigin),
      );
      return { deleted: true as const, sync };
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
      const meta = await this.ensureAccountMeta(userId);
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
      await this.ensureAccountMeta(userId);
      const rows = this.readWorkspaceRows();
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
      const meta = await this.ensureAccountMeta(userId);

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
        seedFiles: [
          {
            path: ".gitkeep",
            content: encoder.encode(""),
            executable: false,
          },
        ],
        commitMessage: `mcpfs: initialize workspace ${name}`,
      });

      const createdAt = new Date().toISOString();
      this.ctx.storage.sql.exec(
        `INSERT INTO workspaces (name, repo, remote, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET remote = excluded.remote`,
        name,
        repoName,
        seeded.remote,
        createdAt,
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
  ): Promise<DoResult<McpToolCallResult>> {
    return captureDoResult(async () => {
      const rows = this.readServerRows();
      const targetRow = rows.find((r) => r.name === input.server);
      if (!targetRow) {
        throw new HttpError(404, `Unknown MCP server "${input.server}"`);
      }

      const decryptedServers = await this.decryptServerRows(userId, rows, selfOrigin);
      const targetServer = decryptedServers.find((s) => s.name === input.server);
      if (!targetServer) {
        throw new HttpError(404, `Unknown MCP server "${input.server}"`);
      }

      const redactionPatterns = collectRedactionPatterns(decryptedServers.map((s) => s.headers));
      const client = createUpstreamClient(targetServer, selfOrigin, extractAuthEnv(this.env));

      try {
        const rawResult = await client.callTool(input.tool, input.arguments);
        return redactToolCallResult(rawResult, redactionPatterns);
      } catch (err) {
        throw redactError(err, redactionPatterns);
      }
    });
  }

  private async executeSyncSerialized(
    userId: string,
    selfOrigin: string,
    chase = 0,
  ): Promise<SyncRecord> {
    const repos = await this.ensureCoreRepos(userId);
    const metaBefore = this.readAccountMeta();
    const version = metaBefore?.config_version ?? 0;

    const serverRows = this.readServerRows();
    const decryptedServers = await this.decryptServerRows(userId, serverRows, selfOrigin);
    const redactionPatterns = collectRedactionPatterns(decryptedServers.map((s) => s.headers));

    let discovered;
    try {
      discovered = await discoverAllServers(
        decryptedServers,
        selfOrigin,
        extractAuthEnv(this.env),
      );
    } catch (err) {
      throw redactError(err, redactionPatterns);
    }

    // Pre-push staleness guard: if server config advanced while discovery was in flight,
    // never push a stale projection on top of a newer Artifacts commit.
    const prePushMeta = this.readAccountMeta();
    if (prePushMeta && prePushMeta.config_version > version) {
      if (chase + 1 < MAX_CONFIG_CHASE_ITERATIONS) {
        return this.executeSyncSerialized(userId, selfOrigin, chase + 1);
      }
      await this.scheduleFollowupSync(userId, prePushMeta.user_slug, prePushMeta.config_version, selfOrigin);
      throw new HttpError(
        409,
        "Account server configuration changed repeatedly during sync; follow-up sync scheduled",
      );
    }

    const projection = projectCodeMode({ servers: discovered });

    // Pre-commit / projection invariant check: zero stored secret patterns may reach Artifacts.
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

    const existingSync = this.readSyncState();
    if (!existingSync || version >= existingSync.configVersion) {
      this.writeSyncState(record);
    }

    const postPushMeta = this.readAccountMeta();
    if (postPushMeta && postPushMeta.config_version > version) {
      await this.scheduleFollowupSync(
        userId,
        postPushMeta.user_slug,
        postPushMeta.config_version,
        selfOrigin,
      );
    }

    return record;
  }

  private async ensureAccountMeta(userId: string): Promise<AccountMetaRow> {
    const existing = this.readAccountMeta();
    if (existing) return existing;

    const userSlug = await computeUserSlug(userId);
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO account_meta (id, user_id, user_slug, config_version, created_at)
       VALUES (1, ?, ?, 0, ?)
       ON CONFLICT(id) DO NOTHING`,
      userId,
      userSlug,
      now,
    );
    const created = this.readAccountMeta();
    if (!created) {
      throw new HttpError(500, "Failed to initialize account metadata");
    }
    return created;
  }

  private async ensureCoreRepos(userId: string): Promise<{
    serversRepo: string;
    serversRemote: string;
    skillsRepo: string;
    skillsRemote: string;
  }> {
    const existing = this.readAccountMeta();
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
      const meta = await this.ensureAccountMeta(userId);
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

      this.ctx.storage.sql.exec(
        `UPDATE account_meta
         SET servers_repo = ?, servers_remote = ?, skills_repo = ?, skills_remote = ?
         WHERE id = 1`,
        serversRepo,
        serversSeeded.remote,
        skillsRepo,
        skillsSeeded.remote,
      );

      if (!this.readSyncState()) {
        this.writeSyncState({
          repo: serversRepo,
          remote: serversSeeded.remote,
          commit: serversSeeded.commit,
          configVersion: meta.config_version,
          changed: serversSeeded.created,
          syncedAt: new Date().toISOString(),
          summary: emptyProjection.summary,
        });
      }

      return {
        serversRepo,
        serversRemote: serversSeeded.remote,
        skillsRepo,
        skillsRemote: skillsSeeded.remote,
      };
    });
  }

  private resolveMasterKey(selfOrigin: string): string {
    const hostname = new URL(selfOrigin).hostname;
    const authEnv = extractAuthEnv(this.env);
    return resolveMasterKeyMaterial(authEnv.MCPFS_MASTER_KEY, hostname);
  }

  private async decryptServerRows(
    userId: string,
    rows: readonly ServerRow[],
    selfOrigin: string,
  ): Promise<UpstreamServerConfig[]> {
    const needsDecrypt = rows.some((r) => Boolean(r.headers_enc));
    const masterKey = needsDecrypt ? this.resolveMasterKey(selfOrigin) : "";
    return Promise.all(
      rows.map(async (row): Promise<UpstreamServerConfig> => {
        if (!row.headers_enc) {
          return { name: row.name, url: row.url };
        }
        const headers = await decryptHeaders({
          envelopeJson: row.headers_enc,
          accountId: userId,
          serverName: row.name,
          masterKeyMaterial: masterKey,
        });
        return { name: row.name, url: row.url, headers };
      }),
    );
  }

  private async scheduleFollowupSync(
    userId: string,
    userSlug: string,
    configVersion: number,
    selfOrigin: string,
  ): Promise<void> {
    try {
      await this.ops.syncServers({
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

  private readAccountMeta(): AccountMetaRow | null {
    const rows = this.ctx.storage.sql
      .exec<AccountMetaRow>(
        `SELECT user_id, user_slug, config_version, servers_repo, servers_remote,
                skills_repo, skills_remote, created_at
         FROM account_meta WHERE id = 1`,
      )
      .toArray();
    return rows[0] ?? null;
  }

  private bumpConfigVersion(): number {
    this.ctx.storage.sql.exec(
      "UPDATE account_meta SET config_version = config_version + 1 WHERE id = 1",
    );
    return this.readAccountMeta()?.config_version ?? 0;
  }

  private readServerRows(): ServerRow[] {
    return this.ctx.storage.sql
      .exec<ServerRow>(
        "SELECT name, url, headers_enc, has_headers, updated_at FROM servers ORDER BY name ASC",
      )
      .toArray();
  }

  private readPublicServers(): PublicServerInfo[] {
    return this.readServerRows().map((row) => ({
      name: row.name,
      url: row.url,
      hasHeaders: row.has_headers === 1,
      updatedAt: row.updated_at,
    }));
  }

  private readWorkspaceRows(): WorkspaceRow[] {
    return this.ctx.storage.sql
      .exec<WorkspaceRow>(
        "SELECT name, repo, remote, created_at FROM workspaces ORDER BY created_at ASC",
      )
      .toArray();
  }

  private readSyncState(): SyncRecord | null {
    const rows = this.ctx.storage.sql
      .exec<SyncStateRow>(
        `SELECT repo, remote, commit_sha, config_version, changed, synced_at, summary_json
         FROM sync_state WHERE id = 1`,
      )
      .toArray();
    const row = rows[0];
    if (!row) return null;
    return {
      repo: row.repo,
      remote: row.remote,
      commit: row.commit_sha,
      configVersion: row.config_version,
      changed: row.changed === 1,
      syncedAt: row.synced_at,
      summary: JSON.parse(row.summary_json),
    };
  }

  private writeSyncState(record: SyncRecord): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO sync_state (id, repo, remote, commit_sha, config_version, changed, synced_at, summary_json)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         repo = excluded.repo,
         remote = excluded.remote,
         commit_sha = excluded.commit_sha,
         config_version = excluded.config_version,
         changed = excluded.changed,
         synced_at = excluded.synced_at,
         summary_json = excluded.summary_json`,
      record.repo,
      record.remote,
      record.commit,
      record.configVersion,
      record.changed ? 1 : 0,
      record.syncedAt,
      JSON.stringify(record.summary),
    );
  }

  private earliestSessionExpiry(): number | null {
    const rows = this.ctx.storage.sql
      .exec<MinExpiryRow>("SELECT MIN(expires_at_ms) AS min_exp FROM device_sessions")
      .toArray();
    const val = rows[0]?.min_exp;
    return typeof val === "number" ? val : null;
  }

  private async reschedulePruneAlarm(): Promise<void> {
    const nextEarliest = this.earliestSessionExpiry();
    const nextAlarmAt = computeNextPruneAlarmTime(nextEarliest, Date.now());
    if (nextAlarmAt !== null) {
      await this.alarms.pruneExpiredSessions(nextAlarmAt);
    } else {
      await this.alarms.pruneExpiredSessions.cancel();
    }
  }

  private async pruneExpiredSessionsNow(): Promise<void> {
    await this.sessionLock.runExclusive(async () => {
      const now = Date.now();
      this.ctx.storage.sql.exec("DELETE FROM device_sessions WHERE expires_at_ms <= ?", now);
      await this.reschedulePruneAlarm();
    });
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
    MCPFS_MASTER_KEY:
      typeof raw.MCPFS_MASTER_KEY === "string" ? raw.MCPFS_MASTER_KEY : undefined,
  };
}
