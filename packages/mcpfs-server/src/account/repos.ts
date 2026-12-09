import { ensureRepoWithSeed } from "../artifacts-sync";
import { projectCodeMode } from "../projector";
import {
  computeEarliestPruneTarget,
  computeNextPruneAlarmTime,
  type AsyncMutex,
} from "../sync-lock";
import { McpCloudflareAccessError, McpRpcError, McpTimeoutError } from "../mcp-client";
import { HttpError, type McpToolCallResult, type RpcCallInput } from "../types";
import {
  queryEarliestCallLogAt,
  readAccountMetaRow,
  readSyncStateRow,
  writeSyncStateRow,
  type AccountMetaRow,
  type SqlExecLike,
} from "./store";

export type DoResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly code?: number;
      readonly errorCode?: string;
      readonly details?: unknown;
      readonly extra?: Record<string, unknown>;
    };

export async function captureDoResult<T>(fn: () => Promise<T>): Promise<DoResult<T>> {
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

const CALL_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();

export async function runAuditedRpcCall(params: {
  readonly sql: SqlStorage;
  readonly auditLock: AsyncMutex;
  readonly armPruneCallLog: (atMs: number) => Promise<unknown>;
  readonly input: RpcCallInput;
  readonly deviceId: string;
  readonly allowedServers?: readonly string[];
  readonly executeUpstream: () => Promise<McpToolCallResult>;
}): Promise<McpToolCallResult> {
  const startMs = Date.now();
  let isError = false;
  try {
    if (params.allowedServers !== undefined && !params.allowedServers.includes(params.input.server)) {
      throw new HttpError(
        403,
        `Device session is not allowed to access server "${params.input.server}"`,
        undefined,
        "server_not_allowed",
        { server: params.input.server },
      );
    }
    const result = await params.executeUpstream();
    isError = result.isError === true;
    return result;
  } catch (err) {
    isError = true;
    throw err;
  } finally {
    const durationMs = Math.max(0, Date.now() - startMs);
    await params.auditLock.runExclusive(async () => {
      const now = Date.now();
      const prevEarliest = queryEarliestCallLogAt(params.sql);
      const targetRetention = computeEarliestPruneTarget(
        prevEarliest !== null ? prevEarliest + CALL_LOG_RETENTION_MS : null,
        startMs + CALL_LOG_RETENTION_MS,
      );
      const alarmAt = computeNextPruneAlarmTime(targetRetention, now);
      if (alarmAt !== null) {
        await params.armPruneCallLog(alarmAt);
      }
      params.sql.exec(
        `INSERT INTO call_log (id, device_id, server, tool, at, at_ms, duration_ms, is_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        params.deviceId,
        params.input.server,
        params.input.tool,
        new Date(startMs).toISOString(),
        startMs,
        durationMs,
        isError ? 1 : 0,
      );
    });
  }
}

export interface CoreReposStorageLike {
  readonly sql: SqlExecLike;
  transactionSync<T>(fn: () => T): T;
}

export async function ensureAccountCoreRepos(
  storage: CoreReposStorageLike,
  env: { readonly ARTIFACTS: Artifacts },
  repoInitLock: AsyncMutex,
  userId: string,
  ensureMeta: (sql: SqlExecLike, userId: string) => Promise<AccountMetaRow>,
): Promise<{
  serversRepo: string;
  serversRemote: string;
  skillsRepo: string;
  skillsRemote: string;
}> {
  const existing = readAccountMetaRow(storage.sql);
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

  return repoInitLock.runExclusive(async () => {
    const meta = await ensureMeta(storage.sql, userId);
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
        artifacts: env.ARTIFACTS,
        repoName: serversRepo,
        description: `mcpfs code-mode servers for ${userId}`,
        seedFiles: emptyProjection.files,
        commitMessage: "mcpfs: initialize code-mode servers repo",
      }),
      ensureRepoWithSeed({
        artifacts: env.ARTIFACTS,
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

    storage.transactionSync(() => {
      storage.sql.exec(
        `UPDATE account_meta
         SET servers_repo = ?, servers_remote = ?, skills_repo = ?, skills_remote = ?
         WHERE id = 1`,
        serversRepo,
        serversSeeded.remote,
        skillsRepo,
        skillsSeeded.remote,
      );

      if (!readSyncStateRow(storage.sql)) {
        // Empty seed projection only represents configVersion 0, never any already-saved servers.
        writeSyncStateRow(storage.sql, {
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
