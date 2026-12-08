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
import { pushProjectionToArtifacts } from "./artifacts-sync";
import { discoverAllServers } from "./discover";
import { projectBundle } from "./projector";
import {
  AsyncMutex,
  computeNextPruneAlarmTime,
  shouldSchedulePruneOnMint,
  validateTokenTtlSeconds,
} from "./sync-lock";
import {
  HttpError,
  isRecord,
  type BundleConfig,
  type StoredBundleConfig,
  type SyncRecord,
} from "./types";

interface SyncOpPayload {
  gatewayOrigin: string;
  configVersion: number;
}

interface BundleConfigRow {
  [key: string]: SqlStorageValue;
  bundle: string;
  version: number;
  config_json: string;
  updated_at: string;
}

interface BundleSyncRow {
  [key: string]: SqlStorageValue;
  repo: string;
  remote: string;
  commit_sha: string;
  config_version: number;
  changed: number;
  synced_at: string;
  summary_json: string;
}

interface TokenCountRow {
  [key: string]: SqlStorageValue;
  count: number;
}

interface MinExpiryRow {
  [key: string]: SqlStorageValue;
  min_exp: number | null;
}

const MAX_CONFIG_CHASE_ITERATIONS = 5;

/**
 * SQLite-backed Durable Object for one mcpfs bundle, built on `durability`:
 * - One `DurabilityScheduler` (alarmConcurrency: 1) owns the physical alarm.
 * - One `AsyncMutex` serializes ALL sync executions (`syncNow` and alarm-driven
 *   `enqueueSync`) so concurrent pushes never race or regress the Artifacts repo.
 * - `Durability` runs idempotent, retryable `syncBundle` operations.
 * - `DurabilityAlarms` runs named `pruneExpiredTokens` alarms scheduled at the
 *   earliest remaining token expiry and rescheduled on each prune pass.
 */
export class McpfsBundleDO extends DurableObject<Env> {
  private readonly scheduler: DurabilityScheduler;
  private readonly syncLock = new AsyncMutex();
  private readonly ops: InstanceType<
    typeof Durability<{
      syncBundle: (call: DurableCall<SyncOpPayload>) => Promise<SyncRecord>;
    }>
  >;
  private readonly alarms: InstanceType<typeof DurabilityAlarms<"pruneExpiredTokens">>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    this.scheduler = new DurabilityScheduler({
      context: this.ctx,
      alarmConcurrency: 1,
    });

    this.ops = new Durability({
      scheduler: this.scheduler,
      channel: "bundle-sync",
      retries: { maxAttempts: 3 },
      methods: {
        syncBundle: { attemptTimeoutMs: 60_000 },
      },
      handlers: {
        syncBundle: async (call: DurableCall<SyncOpPayload>): Promise<SyncRecord> => {
          return this.syncLock.runExclusive(() =>
            this.executeSyncSerialized(call.payload.gatewayOrigin),
          );
        },
      },
    });

    this.alarms = new DurabilityAlarms({
      scheduler: this.scheduler,
      channel: "bundle-maintenance",
      handlers: {
        pruneExpiredTokens: async () => {
          await this.pruneExpiredTokensNow();
        },
      },
    });

    ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  override async alarm(info?: AlarmInvocationInfo): Promise<void> {
    await this.scheduler.alarm(info);
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS bundle_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        bundle TEXT NOT NULL,
        version INTEGER NOT NULL,
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bundle_sync (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        repo TEXT NOT NULL,
        remote TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        config_version INTEGER NOT NULL,
        changed INTEGER NOT NULL,
        synced_at TEXT NOT NULL,
        summary_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS gateway_tokens (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gateway_tokens_expires
        ON gateway_tokens (expires_at_ms);
    `);
  }

  async setConfig(config: BundleConfig): Promise<StoredBundleConfig> {
    const existing = this.readConfigRow();
    const nextVersion = (existing?.version ?? 0) + 1;
    this.ctx.storage.sql.exec(
      `INSERT INTO bundle_config (id, bundle, version, config_json, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         bundle = excluded.bundle,
         version = excluded.version,
         config_json = excluded.config_json,
         updated_at = excluded.updated_at`,
      config.bundle,
      nextVersion,
      JSON.stringify(config),
      config.updatedAt,
    );
    return { config, version: nextVersion };
  }

  async getStoredConfig(): Promise<StoredBundleConfig | null> {
    const row = this.readConfigRow();
    if (!row) return null;
    return {
      config: JSON.parse(row.config_json),
      version: row.version,
    };
  }

  async getConfig(): Promise<BundleConfig | null> {
    const stored = await this.getStoredConfig();
    return stored ? stored.config : null;
  }

  async getLastSync(): Promise<SyncRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<BundleSyncRow>(
        "SELECT repo, remote, commit_sha, config_version, changed, synced_at, summary_json FROM bundle_sync WHERE id = 1",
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

  /**
   * Synchronously discover upstream MCP servers, project into mcpfs layout,
   * push to Cloudflare Artifacts, and record monotonic sync state.
   * Serialized with alarm-backed syncs via `syncLock`.
   */
  async syncNow(gatewayOrigin: string): Promise<SyncRecord> {
    return this.syncLock.runExclusive(() => this.executeSyncSerialized(gatewayOrigin));
  }

  /**
   * Enqueue a durable, alarm-backed retryable sync operation via `durability`.
   */
  async enqueueSync(
    gatewayOrigin: string,
    idempotencyKey?: string,
  ): Promise<{ operationId: string; configVersion: number }> {
    const stored = await this.getStoredConfig();
    if (!stored) {
      throw new HttpError(404, "Bundle is not configured");
    }
    const opId =
      idempotencyKey ?? `sync:${stored.config.bundle}:v${stored.version}:${crypto.randomUUID()}`;
    try {
      await this.ops.syncBundle({
        id: opId,
        payload: { gatewayOrigin, configVersion: stored.version },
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
    return { operationId: opId, configVersion: stored.version };
  }

  async getSyncOperation(opId: string): Promise<DurableOperationResult<SyncRecord>> {
    return this.ops.syncBundle.getResult(opId);
  }

  async mintGatewayToken(ttlSeconds: number): Promise<{ token: string; expiresAt: string }> {
    const validTtl = validateTokenTtlSeconds(ttlSeconds);
    const rawBytes = new Uint8Array(24);
    crypto.getRandomValues(rawBytes);
    const token = `mcpfs_gw_${toBase64Url(rawBytes)}`;
    const hash = await sha256Hex(token);
    const now = Date.now();
    const expiresAtMs = now + validTtl * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();

    const prevEarliest = this.earliestTokenExpiry();
    this.ctx.storage.sql.exec(
      "INSERT INTO gateway_tokens (id, hash, created_at, expires_at_ms) VALUES (?, ?, ?, ?)",
      crypto.randomUUID(),
      hash,
      new Date(now).toISOString(),
      expiresAtMs,
    );

    // Schedule prune alarm ONLY if there is no earlier pending token expiry.
    if (shouldSchedulePruneOnMint(prevEarliest, expiresAtMs, now)) {
      const targetExpiry =
        prevEarliest !== null && prevEarliest < expiresAtMs ? prevEarliest : expiresAtMs;
      const alarmAt = computeNextPruneAlarmTime(targetExpiry, now);
      if (alarmAt !== null) {
        await this.alarms.pruneExpiredTokens(alarmAt);
      }
    }
    return { token, expiresAt };
  }

  async verifyGatewayToken(token: string): Promise<boolean> {
    if (!token) return false;
    const hash = await sha256Hex(token);
    const rows = this.ctx.storage.sql
      .exec<TokenCountRow>(
        "SELECT COUNT(*) AS count FROM gateway_tokens WHERE hash = ? AND expires_at_ms > ?",
        hash,
        Date.now(),
      )
      .toArray();
    return (rows[0]?.count ?? 0) > 0;
  }

  async revokeGatewayToken(token: string): Promise<boolean> {
    if (!token) return false;
    const hash = await sha256Hex(token);
    const rows = this.ctx.storage.sql
      .exec<{ [key: string]: SqlStorageValue; id: string }>(
        "DELETE FROM gateway_tokens WHERE hash = ? RETURNING id",
        hash,
      )
      .toArray();
    return rows.length > 0;
  }

  async revokeAllGatewayTokens(): Promise<number> {
    const countRows = this.ctx.storage.sql
      .exec<TokenCountRow>("SELECT COUNT(*) AS count FROM gateway_tokens")
      .toArray();
    const count = countRows[0]?.count ?? 0;
    this.ctx.storage.sql.exec("DELETE FROM gateway_tokens");
    await this.alarms.pruneExpiredTokens.cancel();
    return count;
  }

  private async executeSyncSerialized(gatewayOrigin: string, chase = 0): Promise<SyncRecord> {
    const stored = await this.getStoredConfig();
    if (!stored) {
      throw new HttpError(404, "Bundle is not configured");
    }
    const { config, version } = stored;

    const discovered = await discoverAllServers(
      config.servers,
      gatewayOrigin,
      extractAuthEnv(this.env),
    );

    // Pre-push staleness guard: if config advanced while discovery was in flight,
    // never push a stale projection on top of a newer Artifacts commit.
    const prePushConfig = this.readConfigRow();
    if (prePushConfig && prePushConfig.version > version) {
      if (chase + 1 < MAX_CONFIG_CHASE_ITERATIONS) {
        return this.executeSyncSerialized(gatewayOrigin, chase + 1);
      }
      await this.scheduleFollowupSync(config.bundle, prePushConfig.version, gatewayOrigin);
      throw new HttpError(409, "Bundle configuration changed repeatedly during sync; follow-up scheduled");
    }

    const projection = projectBundle({
      bundle: config.bundle,
      gatewayUrl: gatewayOrigin,
      servers: discovered,
    });

    const repoName = `mcpfs-${config.bundle}`;
    const pushResult = await pushProjectionToArtifacts({
      artifacts: this.env.ARTIFACTS,
      repoName,
      description: `mcpfs bundle "${config.bundle}" (${discovered.map((s) => s.name).join(", ")})`,
      files: projection.files,
      commitMessage: `sync(${config.bundle}@v${version}): ${projection.summary.tools} tools, ${projection.summary.staticResources + projection.summary.dynamicResources} resources, ${projection.summary.resourceTemplates} templates, ${projection.summary.skills} skills`,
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

    this.recordSyncMonotonic(record);

    // If config advanced during pushProjectionToArtifacts, schedule a durable follow-up sync.
    const postPushConfig = this.readConfigRow();
    if (postPushConfig && postPushConfig.version > version) {
      await this.scheduleFollowupSync(config.bundle, postPushConfig.version, gatewayOrigin);
    }

    return record;
  }

  private recordSyncMonotonic(record: SyncRecord): void {
    const existingRows = this.ctx.storage.sql
      .exec<{ [key: string]: SqlStorageValue; config_version: number }>(
        "SELECT config_version FROM bundle_sync WHERE id = 1",
      )
      .toArray();
    const existingVersion = existingRows[0]?.config_version ?? 0;
    if (record.configVersion < existingVersion) {
      return;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO bundle_sync (id, repo, remote, commit_sha, config_version, changed, synced_at, summary_json)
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

  private async scheduleFollowupSync(
    bundle: string,
    configVersion: number,
    gatewayOrigin: string,
  ): Promise<void> {
    const originKey = await sha256Hex(gatewayOrigin);
    await this.ops.syncBundle({
      id: `sync:${bundle}:v${configVersion}:${originKey.slice(0, 12)}:followup`,
      payload: { gatewayOrigin, configVersion },
    });
  }

  private async pruneExpiredTokensNow(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM gateway_tokens WHERE expires_at_ms <= ?", now);
    const nextEarliest = this.earliestTokenExpiry();
    const nextAlarm = computeNextPruneAlarmTime(nextEarliest, now);
    if (nextAlarm !== null) {
      await this.alarms.pruneExpiredTokens(nextAlarm);
    }
  }

  private earliestTokenExpiry(): number | null {
    const rows = this.ctx.storage.sql
      .exec<MinExpiryRow>("SELECT MIN(expires_at_ms) AS min_exp FROM gateway_tokens")
      .toArray();
    const val = rows[0]?.min_exp;
    return typeof val === "number" ? val : null;
  }

  private readConfigRow(): BundleConfigRow | null {
    const rows = this.ctx.storage.sql
      .exec<BundleConfigRow>(
        "SELECT bundle, version, config_json, updated_at FROM bundle_config WHERE id = 1",
      )
      .toArray();
    return rows[0] ?? null;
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
  };
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
