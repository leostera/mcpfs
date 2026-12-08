import { DurableObject } from "cloudflare:workers";
import {
  Durability,
  DurabilityAlarms,
  DurabilityScheduler,
  type DurableCall,
  type DurableOperationResult,
} from "durability";
import { pushProjectionToArtifacts } from "./artifacts-sync";
import { discoverAllServers } from "./discover";
import { projectBundle } from "./projector";
import { HttpError, type BundleConfig, type StoredBundleConfig, type SyncRecord } from "./types";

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

/**
 * SQLite-backed Durable Object for one mcpfs bundle, built on the `durability`
 * library:
 * - One `DurabilityScheduler` (alarmConcurrency: 1) owns the physical alarm
 *   and serializes background syncs.
 * - `Durability` runs idempotent, retryable `syncBundle` operations.
 * - `DurabilityAlarms` runs named `pruneExpiredTokens` maintenance alarms.
 */
export class McpfsBundleDO extends DurableObject<Env> {
  private readonly scheduler: DurabilityScheduler;
  private readonly ops: InstanceType<
    typeof Durability<{
      syncBundle: (call: DurableCall<SyncOpPayload>) => Promise<SyncRecord>;
    }>
  >;
  private readonly alarms: InstanceType<
    typeof DurabilityAlarms<"pruneExpiredTokens">
  >;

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
          return this.executeSync(call.payload.gatewayOrigin);
        },
      },
    });

    this.alarms = new DurabilityAlarms({
      scheduler: this.scheduler,
      channel: "bundle-maintenance",
      handlers: {
        pruneExpiredTokens: async () => {
          this.pruneExpiredTokensNow();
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
   */
  async syncNow(gatewayOrigin: string): Promise<SyncRecord> {
    return this.executeSync(gatewayOrigin);
  }

  /**
   * Enqueue a durable, alarm-backed retryable sync operation via `durability`.
   */
  async enqueueSync(gatewayOrigin: string, idempotencyKey?: string): Promise<{ operationId: string; configVersion: number }> {
    const stored = await this.getStoredConfig();
    if (!stored) {
      throw new HttpError(404, "Bundle is not configured");
    }
    const opId = idempotencyKey ?? `sync:${stored.config.bundle}:v${stored.version}:${crypto.randomUUID()}`;
    await this.ops.syncBundle({
      id: opId,
      payload: { gatewayOrigin, configVersion: stored.version },
    });
    return { operationId: opId, configVersion: stored.version };
  }

  async getSyncOperation(opId: string): Promise<DurableOperationResult<SyncRecord>> {
    return this.ops.syncBundle.getResult(opId);
  }

  async mintGatewayToken(ttlSeconds: number): Promise<{ token: string; expiresAt: string }> {
    const rawBytes = new Uint8Array(24);
    crypto.getRandomValues(rawBytes);
    const token = `mcpfs_gw_${toBase64Url(rawBytes)}`;
    const hash = await sha256Hex(token);
    const now = Date.now();
    const expiresAtMs = now + ttlSeconds * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();

    this.ctx.storage.sql.exec(
      "INSERT INTO gateway_tokens (id, hash, created_at, expires_at_ms) VALUES (?, ?, ?, ?)",
      crypto.randomUUID(),
      hash,
      new Date(now).toISOString(),
      expiresAtMs,
    );

    // Schedule durable cleanup via DurabilityAlarms (idempotent named alarm).
    await this.alarms.pruneExpiredTokens(expiresAtMs + 5_000);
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

  private async executeSync(gatewayOrigin: string): Promise<SyncRecord> {
    const stored = await this.getStoredConfig();
    if (!stored) {
      throw new HttpError(404, "Bundle is not configured");
    }
    const { config, version } = stored;

    const discovered = await discoverAllServers(config.servers, gatewayOrigin);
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

    // Monotonic configVersion guard: never let an older in-flight sync overwrite a newer synced version.
    const existingSync = await this.getLastSync();
    if (!existingSync || version >= existingSync.configVersion) {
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

    // If config advanced while this sync was in flight, schedule a durable follow-up sync automatically!
    const latestConfig = this.readConfigRow();
    if (latestConfig && latestConfig.version > version) {
      await this.ops.syncBundle({
        id: `sync:${config.bundle}:v${latestConfig.version}:followup`,
        payload: { gatewayOrigin, configVersion: latestConfig.version },
      });
    }

    return record;
  }

  private pruneExpiredTokensNow(): void {
    this.ctx.storage.sql.exec("DELETE FROM gateway_tokens WHERE expires_at_ms <= ?", Date.now());
  }

  private readConfigRow(): BundleConfigRow | null {
    const rows = this.ctx.storage.sql
      .exec<BundleConfigRow>("SELECT bundle, version, config_json, updated_at FROM bundle_config WHERE id = 1")
      .toArray();
    return rows[0] ?? null;
  }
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
