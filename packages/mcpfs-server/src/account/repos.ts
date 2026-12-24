import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { deleteArtifactsRepo, ensureRepoWithSeed, mintRepoToken } from "../artifacts-sync.js";
import { MemoryFS } from "../projection/memory-fs.js";
import { projectCodeMode } from "../projection/projector.js";
import { generateActivityId } from "../secrets.js";
import {
  AsyncMutex,
  computeEarliestPruneTarget,
  computeNextPruneAlarmTime,
} from "../sync-lock.js";
import { McpCloudflareAccessError, McpRpcError, McpTimeoutError } from "../mcp-client.js";
import {
  HttpError,
  parseWorkspaceName,
  type McpToolCallResult,
  type ProjectedFile,
  type RpcCallInput,
  type SessionRequestMeta,
  type WorkspaceRepoInfo,
} from "../types.js";
import {
  queryEarliestCallLogAt,
  readAccountMetaRow,
  readCallLogCallerMetadata,
  readSyncStateRow,
  writeSyncStateRow,
  type AccountMetaRow,
  type SqlExecLike,
  type WorkspaceRow,
} from "./store.js";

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

export type DoFailure = Extract<DoResult<never>, { readonly ok: false }>;

export function toDoFailure(err: unknown): DoFailure {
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

export async function captureDoResult<T>(fn: () => Promise<T>): Promise<DoResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    return toDoFailure(err);
  }
}

const CALL_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();

function summarizeAuditError(err: unknown): string {
  // Persistent audit summaries are a finite vocabulary, not redacted excerpts:
  // messages, errorCode, data, and even unknown throws can contain user/provider payloads.
  if (err instanceof McpTimeoutError) return "Upstream MCP tool call timed out";
  if (err instanceof McpCloudflareAccessError) return "Upstream server requires Cloudflare Access";
  if (err instanceof HttpError) {
    switch (err.status) {
      case 400: return "Tool call failed (HTTP 400)";
      case 401: return "Tool call failed (HTTP 401)";
      case 403: return "Tool call failed (HTTP 403)";
      case 404: return "Tool call failed (HTTP 404)";
      case 408: return "Tool call failed (HTTP 408)";
      case 409: return "Tool call failed (HTTP 409)";
      case 413: return "Tool call failed (HTTP 413)";
      case 422: return "Tool call failed (HTTP 422)";
      case 429: return "Tool call failed (HTTP 429)";
      case 500: return "Tool call failed (HTTP 500)";
      case 502: return "Tool call failed (HTTP 502)";
      case 503: return "Tool call failed (HTTP 503)";
      case 504: return "Tool call failed (HTTP 504)";
      default: return "Tool call failed (HTTP error)";
    }
  }
  if (err instanceof McpRpcError) {
    switch (err.code) {
      case -32700: return "Upstream MCP parse error (-32700)";
      case -32600: return "Upstream MCP invalid request (-32600)";
      case -32601: return "Upstream MCP method not found (-32601)";
      case -32602: return "Upstream MCP invalid parameters (-32602)";
      case -32603: return "Upstream MCP internal error (-32603)";
      case -32000: return "Upstream MCP server error (-32000)";
      default: return "Upstream MCP error";
    }
  }
  return "Tool call failed";
}

export async function runAuditedRpcCall(params: {
  readonly sql: SqlExecLike;
  readonly auditLock: AsyncMutex;
  readonly armPruneCallLog: (atMs: number) => Promise<unknown>;
  readonly input: RpcCallInput;
  readonly deviceId: string;
  readonly allowedServers?: readonly string[];
  readonly requestMeta?: SessionRequestMeta;
  readonly executeUpstream: () => Promise<McpToolCallResult>;
}): Promise<McpToolCallResult> {
  const startMs = Date.now();
  let isError = false;
  let errorSummary: string | null = null;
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
    if (isError) {
      // Strictly metadata-only: never persist raw tool output blocks.
      errorSummary = "Tool returned an error response";
    }
    return result;
  } catch (err) {
    isError = true;
    errorSummary = summarizeAuditError(err);
    throw err;
  } finally {
    const durationMs = Math.max(0, Date.now() - startMs);
    const callerMeta = readCallLogCallerMetadata(params.sql, params.deviceId);
    const location = params.requestMeta?.location ?? callerMeta.location;
    const ip = params.requestMeta?.ip ?? callerMeta.ip;
    const userAgent = params.requestMeta?.userAgent ?? callerMeta.userAgent;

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
        `INSERT INTO call_log (
           id, device_id, device_name, session_kind, agent_id, agent_name,
           location, ip, user_agent, server, tool, at, at_ms, duration_ms, is_error, error_summary
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        generateActivityId(),
        params.deviceId,
        callerMeta.deviceName,
        callerMeta.sessionKind,
        callerMeta.agentId,
        callerMeta.agentName,
        location,
        ip,
        userAgent,
        params.input.server,
        params.input.tool,
        new Date(startMs).toISOString(),
        startMs,
        durationMs,
        isError ? 1 : 0,
        errorSummary,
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

async function readExistingSkillsSeedFiles(
  artifacts: Artifacts,
  skillsRepo: string,
): Promise<ProjectedFile[]> {
  try {
    const minted = await mintRepoToken(artifacts, skillsRepo, "read", 300);
    const fs = new MemoryFS();
    const dir = "/skills-migrate";
    await git.clone({
      fs,
      http,
      dir,
      url: minted.remote,
      ref: "main",
      singleBranch: true,
      depth: 1,
      onAuth: () => ({ username: "x", password: minted.token }),
    });
    const relPaths = await git.listFiles({ fs, dir });
    const entries = await Promise.all(
      relPaths.map(async (relPath): Promise<ProjectedFile | null> => {
        if (!relPath || relPath.startsWith(".git/") || relPath === ".git") return null;
        const fullPath = `${dir}/${relPath}`;
        const [raw, stat] = await Promise.all([fs.readFile(fullPath), fs.stat(fullPath)]);
        const content = typeof raw === "string" ? encoder.encode(raw) : raw;
        const executable = (stat.mode & 0o111) !== 0;
        return {
          path: `skills/${relPath}`,
          content,
          executable,
        };
      }),
    );
    return entries.filter((entry): entry is ProjectedFile => entry !== null);
  } catch {
    return [];
  }
}

export async function ensureAccountHomeRepo(
  storage: CoreReposStorageLike,
  env: { readonly ARTIFACTS: Artifacts },
  repoInitLock: AsyncMutex,
  userId: string,
  ensureMeta: (sql: SqlExecLike, userId: string) => Promise<AccountMetaRow>,
): Promise<{ readonly homeRepo: string; readonly homeRemote: string }> {
  const existing = readAccountMetaRow(storage.sql);
  if (existing?.home_repo && existing.home_remote) {
    return {
      homeRepo: existing.home_repo,
      homeRemote: existing.home_remote,
    };
  }

  return repoInitLock.runExclusive(async () => {
    const meta = await ensureMeta(storage.sql, userId);
    if (meta.home_repo && meta.home_remote) {
      return {
        homeRepo: meta.home_repo,
        homeRemote: meta.home_remote,
      };
    }

    const homeRepo = `u-${meta.user_slug}-home`;
    const migratedSkills = meta.skills_repo
      ? await readExistingSkillsSeedFiles(env.ARTIFACTS, meta.skills_repo)
      : [];

    const seedFiles: ProjectedFile[] = [
      {
        path: "README.md",
        content: encoder.encode(
          "# mcpfs home\n\nYour personal Git-backed mcpfs workspace: keep skills under `skills/`, plus notes, memory, and agent instructions.\n",
        ),
        executable: false,
      },
      ...(migratedSkills.length > 0
        ? migratedSkills
        : [
            {
              path: "skills/README.md",
              content: encoder.encode(
                "# mcpfs skills\n\nAgent-authored reusable TypeScript scripts and `SKILL.md` modules.\n",
              ),
              executable: false,
            },
          ]),
    ];

    const homeSeeded = await ensureRepoWithSeed({
      artifacts: env.ARTIFACTS,
      repoName: homeRepo,
      description: `mcpfs personal home repo for ${userId}`,
      seedFiles,
      commitMessage:
        migratedSkills.length > 0
          ? "mcpfs: initialize home repo from existing skills"
          : "mcpfs: initialize home repo",
    });

    storage.transactionSync(() => {
      storage.sql.exec(
        `UPDATE account_meta
         SET home_repo = ?, home_remote = ?
         WHERE id = 1`,
        homeRepo,
        homeSeeded.remote,
      );
    });

    return {
      homeRepo,
      homeRemote: homeSeeded.remote,
    };
  });
}

const workspaceLocksBySql = new WeakMap<SqlStorage, AsyncMutex>();

function resolveWorkspaceLock(sql: SqlStorage, explicit?: AsyncMutex): AsyncMutex {
  if (explicit) return explicit;
  let lock = workspaceLocksBySql.get(sql);
  if (!lock) {
    lock = new AsyncMutex();
    workspaceLocksBySql.set(sql, lock);
  }
  return lock;
}

function ensureDeletedWorkspacesSchema(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS deleted_workspaces (
      name TEXT PRIMARY KEY,
      deleted_at_ms INTEGER NOT NULL
    );
  `);
}

export async function ensureWorkspaceRepo(params: {
  readonly sql: SqlStorage;
  readonly artifacts: Artifacts;
  readonly userId: string;
  readonly rawName: string;
  readonly tokenTtlSeconds: number;
  readonly ensureMeta: (sql: SqlExecLike, userId: string) => Promise<AccountMetaRow>;
  readonly workspaceLock?: AsyncMutex;
  readonly allowRecreateDeleted?: boolean;
}): Promise<WorkspaceRepoInfo & { created: boolean }> {
  const name = parseWorkspaceName(params.rawName);
  const lock = resolveWorkspaceLock(params.sql, params.workspaceLock);
  return lock.runExclusive(async () => {
    const meta = await params.ensureMeta(params.sql, params.userId);
    const existing = params.sql
      .exec<WorkspaceRow>(
        "SELECT name, repo, remote, created_at FROM workspaces WHERE name = ?",
        name,
      )
      .toArray()[0];
    if (existing) {
      const minted = await mintRepoToken(
        params.artifacts,
        existing.repo,
        "write",
        params.tokenTtlSeconds,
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

    ensureDeletedWorkspacesSchema(params.sql);
    if (params.allowRecreateDeleted === false) {
      const tombstone = params.sql
        .exec<{ name: string }>(
          "SELECT name FROM deleted_workspaces WHERE name = ?",
          name,
        )
        .toArray()[0];
      if (tombstone) {
        throw new HttpError(
          410,
          `Workspace "${name}" was deleted; upgrade mcpfs CLI or recreate it explicitly`,
          undefined,
          "workspace_deleted",
        );
      }
    }

    const repoName = `u-${meta.user_slug}-ws-${name}`;
    const seeded = await ensureRepoWithSeed({
      artifacts: params.artifacts,
      repoName,
      description: `mcpfs workspace "${name}" for ${params.userId}`,
      seedFiles: [{ path: ".gitkeep", content: encoder.encode(""), executable: false }],
      commitMessage: `mcpfs: initialize workspace ${name}`,
    });
    params.sql.exec("DELETE FROM deleted_workspaces WHERE name = ?", name);
    params.sql.exec(
      `INSERT INTO workspaces (name, repo, remote, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET remote = excluded.remote`,
      name,
      repoName,
      seeded.remote,
      new Date().toISOString(),
    );
    const minted = await mintRepoToken(
      params.artifacts,
      repoName,
      "write",
      params.tokenTtlSeconds,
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

export async function deleteWorkspaceRepo(params: {
  readonly sql: SqlStorage;
  readonly artifacts: Artifacts;
  readonly rawName: string;
  readonly workspaceLock?: AsyncMutex;
}): Promise<{ readonly name: string; readonly repo: string }> {
  const name = parseWorkspaceName(params.rawName);
  const lock = resolveWorkspaceLock(params.sql, params.workspaceLock);
  return lock.runExclusive(async () => {
    const existing = params.sql
      .exec<WorkspaceRow>(
        "SELECT name, repo, remote, created_at FROM workspaces WHERE name = ?",
        name,
      )
      .toArray()[0];
    if (!existing) {
      throw new HttpError(404, `Unknown workspace "${name}"`);
    }
    await deleteArtifactsRepo(params.artifacts, existing.repo);
    ensureDeletedWorkspacesSchema(params.sql);
    params.sql.exec("DELETE FROM workspaces WHERE name = ?", name);
    params.sql.exec(
      `INSERT INTO deleted_workspaces (name, deleted_at_ms)
       VALUES (?, ?)
       ON CONFLICT(name) DO UPDATE SET deleted_at_ms = excluded.deleted_at_ms`,
      name,
      Date.now(),
    );
    return { name, repo: existing.repo };
  });
}
