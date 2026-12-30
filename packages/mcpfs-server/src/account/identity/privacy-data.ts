/**
 * GDPR data portability export (Art. 20) and erasure (Art. 17)
 * for an individual user's Account Durable Object.
 *
 * Security invariant: exportAccountDataFromSql NEVER reads or emits encrypted
 * credential columns, session token hashes, OAuth secrets, or raw API keys.
 */

import { updateDeviceSessionScopeInSql } from "../../auth.js";
import { deleteArtifactsRepo } from "../../artifacts-sync.js";
import { getDoReadTokenCache } from "../../projection/artifacts-cache.js";
import type { AsyncMutex } from "../../sync-lock.js";
import {
  HttpError,
  type McpfsDurableEnv,
  type PublicSessionInfo,
  type UpdateSessionScopeInput,
} from "../../types.js";
import { captureDoResult, type DoResult } from "../repos.js";
import {
  queryAuditCalls,
  readAccountMetaRow,
  resolveEffectiveServerStatus,
  type SqlExecLike,
} from "../store.js";
import {
  executeAccountOwnershipAction,
  type AccountOwnershipAction,
  type AccountOwnershipActionResult,
  type OwnerSqlStorage,
} from "./ownership.js";

export interface ExportedAccountProfile {
  readonly username: string;
  readonly email: string | null;
  readonly createdAt: string | null;
  readonly serversRepo: string | null;
  readonly skillsRepo: string | null;
  readonly homeRepo: string | null;
}

export interface ExportedServer {
  readonly name: string;
  readonly url: string;
  readonly kind: string;
  readonly status: string;
  readonly hasHeaders: boolean;
  readonly updatedAt: string;
}

export interface ExportedSession {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly kind: string;
  readonly createdAt: string;
  readonly lastActiveAt: string | null;
  readonly expiresAt: string;
  readonly location: string | null;
}

export interface ExportedWorkspace {
  readonly name: string;
  readonly repo: string;
  readonly createdAt: string;
}

export interface ExportedProvider {
  readonly id: string;
  readonly label: string;
  readonly connectedAt: string;
  readonly updatedAt: string;
}

export interface ExportedOAuthApp {
  readonly id: string;
  readonly provider: string;
  readonly name: string;
  readonly clientId: string;
  readonly hasClientSecret: boolean;
  readonly authorizationEndpoint: string | null;
  readonly tokenEndpoint: string | null;
  readonly discoveryUrl: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ExportedAgent {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly workspace: string | null;
  readonly allowedServers: readonly string[];
  readonly skills: readonly string[];
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AccountDataExport {
  readonly schemaVersion: 1;
  readonly exportedAt: string;
  readonly notice: string;
  readonly account: ExportedAccountProfile;
  readonly servers: readonly ExportedServer[];
  readonly providers: readonly ExportedProvider[];
  readonly oauthApps: readonly ExportedOAuthApp[];
  readonly sessions: readonly ExportedSession[];
  readonly workspaces: readonly ExportedWorkspace[];
  readonly agents: readonly ExportedAgent[];
  readonly activityLog: ReturnType<typeof queryAuditCalls>;
}

export interface DeleteAccountResult {
  readonly deleted: true;
  readonly username: string;
  readonly email: string | null;
  readonly reposDeleted: number;
}

export interface AccountCleanupTargets {
  readonly email: string | null;
  readonly repoNames: readonly string[];
}

interface ServerExportRow {
  [key: string]: SqlStorageValue;
  name: string;
  url: string;
  kind: string;
  status: string;
  has_headers: number;
  updated_at: string;
  oauth_discovery_json: string | null;
  connector_config_json: string | null;
  oauth_verified_scope: string | null;
  last_error: string | null;
  oauth_client_enc: string | null;
  oauth_grant_enc: string | null;
}

interface SessionExportRow {
  [key: string]: SqlStorageValue;
  device_id: string;
  device_name: string;
  kind: string;
  created_at: string;
  last_active_at: string | null;
  expires_at_ms: number;
  location: string | null;
}

interface WorkspaceExportRow {
  [key: string]: SqlStorageValue;
  name: string;
  repo: string;
  created_at: string;
}

interface ProviderExportRow {
  [key: string]: SqlStorageValue;
  id: string;
  label: string;
  connected_at: number;
  updated_at: number;
}

interface OAuthAppExportRow {
  [key: string]: SqlStorageValue;
  id: string;
  provider: string;
  name: string;
  client_id: string;
  has_client_secret: number;
  authorization_endpoint: string | null;
  token_endpoint: string | null;
  discovery_url: string | null;
  created_at: string;
  updated_at: string;
}

interface AgentExportRow {
  [key: string]: SqlStorageValue;
  id: string;
  name: string;
  provider: string;
  model: string;
  system_prompt: string;
  workspace: string | null;
  allowed_servers_json: string;
  skills_json: string;
  status: string;
  created_at: string;
  updated_at: string;
}

function parseJsonStringArray(raw: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export function exportAccountDataFromSql(
  sql: SqlExecLike & OwnerSqlStorage,
  username: string,
  exportedAt = new Date().toISOString(),
): AccountDataExport {
  const ownership = executeAccountOwnershipAction(sql, { type: "get_profile", username });
  const profile = ownership.type === "get_profile" ? ownership.profile : null;
  const meta = readAccountMetaRow(sql);
  const activityLog = queryAuditCalls(sql, { limit: 5000 });

  const serverRows = sql
    .exec<ServerExportRow>(
      `SELECT name, url, kind, status, has_headers, updated_at, oauth_discovery_json,
              connector_config_json, oauth_verified_scope, last_error,
              CASE WHEN oauth_client_enc IS NOT NULL THEN '1' ELSE NULL END AS oauth_client_enc,
              CASE WHEN oauth_grant_enc IS NOT NULL THEN '1' ELSE NULL END AS oauth_grant_enc
       FROM servers ORDER BY name ASC`,
    )
    .toArray();

  const sessionRows = sql
    .exec<SessionExportRow>(
      `SELECT device_id, device_name, kind, created_at, last_active_at, expires_at_ms, location
       FROM device_sessions
       ORDER BY created_at DESC`,
    )
    .toArray();

  const workspaceRows = sql
    .exec<WorkspaceExportRow>(
      "SELECT name, repo, created_at FROM workspaces ORDER BY created_at ASC",
    )
    .toArray();

  const providerRows = sql
    .exec<ProviderExportRow>(
      "SELECT id, label, connected_at, updated_at FROM providers ORDER BY id ASC",
    )
    .toArray();

  let oauthAppRows: OAuthAppExportRow[] = [];
  try {
    oauthAppRows = sql
      .exec<OAuthAppExportRow>(
        `SELECT id, provider, name, client_id,
                CASE WHEN client_secret_enc IS NOT NULL AND client_secret_enc != '' THEN 1 ELSE 0 END AS has_client_secret,
                authorization_endpoint, token_endpoint, discovery_url, created_at, updated_at
         FROM oauth_apps
         ORDER BY created_at ASC, id ASC`,
      )
      .toArray();
  } catch {
    oauthAppRows = [];
  }

  const agentRows = sql
    .exec<AgentExportRow>(
      `SELECT id, name, provider, model, system_prompt, workspace,
              allowed_servers_json, skills_json, status, created_at, updated_at
       FROM agents ORDER BY created_at ASC`,
    )
    .toArray();

  return {
    schemaVersion: 1,
    exportedAt,
    notice:
      "Encrypted upstream API keys, OAuth tokens, and session secrets are excluded from this export for security.",
    account: {
      username,
      email: profile?.email ?? null,
      createdAt: profile?.createdAt ?? null,
      serversRepo: meta?.servers_repo ?? null,
      skillsRepo: meta?.skills_repo ?? null,
      homeRepo: meta?.home_repo ?? null,
    },
    servers: serverRows.map((row) => ({
      name: row.name,
      url: row.url,
      kind: row.kind,
      status: resolveEffectiveServerStatus(row),
      hasHeaders: row.has_headers === 1,
      updatedAt: row.updated_at,
    })),
    providers: providerRows.map((row) => ({
      id: row.id,
      label: row.label,
      connectedAt: new Date(row.connected_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    })),
    oauthApps: oauthAppRows.map((row) => ({
      id: row.id,
      provider: row.provider,
      name: row.name,
      clientId: row.client_id,
      hasClientSecret: row.has_client_secret === 1,
      authorizationEndpoint: row.authorization_endpoint,
      tokenEndpoint: row.token_endpoint,
      discoveryUrl: row.discovery_url,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
    sessions: sessionRows.map((row) => ({
      deviceId: row.device_id,
      deviceName: row.device_name,
      kind: row.kind,
      createdAt: row.created_at,
      lastActiveAt: row.last_active_at,
      expiresAt: new Date(row.expires_at_ms).toISOString(),
      location: row.location,
    })),
    workspaces: workspaceRows.map((row) => ({
      name: row.name,
      repo: row.repo,
      createdAt: row.created_at,
    })),
    agents: agentRows.map((row) => ({
      id: row.id,
      name: row.name,
      provider: row.provider,
      model: row.model,
      systemPrompt: row.system_prompt,
      workspace: row.workspace,
      allowedServers: parseJsonStringArray(row.allowed_servers_json),
      skills: parseJsonStringArray(row.skills_json),
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
    activityLog,
  };
}

export function collectAccountCleanupTargetsFromSql(
  sql: SqlExecLike & OwnerSqlStorage,
  username: string,
): AccountCleanupTargets {
  const ownership = executeAccountOwnershipAction(sql, { type: "get_profile", username });
  const email =
    ownership.type === "get_profile" && ownership.profile ? ownership.profile.email : null;
  const meta = readAccountMetaRow(sql);
  const repos = new Set<string>();
  if (meta?.servers_repo) repos.add(meta.servers_repo);
  if (meta?.skills_repo) repos.add(meta.skills_repo);
  if (meta?.home_repo) repos.add(meta.home_repo);

  const workspaceRows = sql
    .exec<{ [key: string]: SqlStorageValue; repo: string }>("SELECT repo FROM workspaces")
    .toArray();
  for (const row of workspaceRows) {
    if (typeof row.repo === "string" && row.repo.length > 0) {
      repos.add(row.repo);
    }
  }

  return {
    email,
    repoNames: [...repos],
  };
}

async function deleteReposBestEffort(
  artifacts: McpfsDurableEnv["ARTIFACTS"],
  repoNames: readonly string[],
): Promise<number> {
  if (!artifacts || repoNames.length === 0) return 0;
  let deleted = 0;
  const settled = await Promise.allSettled(
    repoNames.map((repoName) => deleteArtifactsRepo(artifacts, repoName)),
  );
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      deleted++;
    }
  }
  return deleted;
}

export type AccountLifecycleAction =
  | AccountOwnershipAction
  | { readonly type: "export_data"; readonly username: string }
  | { readonly type: "delete_account"; readonly username: string }
  | {
      readonly type: "update_session_scope";
      readonly deviceId: string;
      readonly input: UpdateSessionScopeInput;
    };

export type AccountLifecycleActionResult =
  | AccountOwnershipActionResult
  | { readonly type: "export_data"; readonly data: AccountDataExport }
  | { readonly type: "delete_account"; readonly result: DeleteAccountResult }
  | { readonly type: "update_session_scope"; readonly session: PublicSessionInfo };

/**
 * Erases every row from all user and operational SQLite tables while preserving
 * table schemas and migration history (`durability_migrations`), so a warm
 * Durable Object never crashes with `SQLITE_ERROR: no such table` on subsequent
 * requests after deletion (e.g., stale bearer tokens cleanly get 401 and a
 * re-registered email/username starts cleanly).
 */
const FTS_SHADOW_SUFFIXES = ["_data", "_idx", "_content", "_docsize", "_config"] as const;

export function eraseAllSqlRowsPreservingSchema(sql: SqlStorage): void {
  const tables = sql
    .exec<{ [key: string]: SqlStorageValue; name: string; sql: string | null }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    )
    .toArray();
  const shadowTables = new Set<string>();
  for (const row of tables) {
    if (typeof row.sql === "string" && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(row.sql)) {
      for (const suffix of FTS_SHADOW_SUFFIXES) {
        shadowTables.add(`${row.name}${suffix}`);
      }
    }
  }
  for (const { name } of tables) {
    if (
      name === "durability_migrations" ||
      name.endsWith("_migrations") ||
      shadowTables.has(name)
    ) {
      continue;
    }
    sql.exec(`DELETE FROM "${name.replaceAll('"', '""')}"`);
  }
}

export async function deleteAccountFromDurableObject(params: {
  readonly ctx: DurableObjectState;
  readonly artifacts: McpfsDurableEnv["ARTIFACTS"];
  readonly username: string;
}): Promise<DeleteAccountResult> {
  const targets = collectAccountCleanupTargetsFromSql(params.ctx.storage.sql, params.username);
  for (const ws of params.ctx.getWebSockets()) {
    try {
      ws.close(1000, "Account deleted");
    } catch {
      // Best-effort socket shutdown.
    }
  }
  getDoReadTokenCache(params.ctx).clear();
  const reposDeleted = await deleteReposBestEffort(params.artifacts, targets.repoNames);
  await params.ctx.storage.deleteAlarm();
  params.ctx.storage.transactionSync(() => {
    eraseAllSqlRowsPreservingSchema(params.ctx.storage.sql);
  });
  return {
    deleted: true,
    username: params.username,
    email: targets.email,
    reposDeleted,
  };
}

export async function dispatchAccountLifecycleAction(params: {
  readonly ctx: DurableObjectState;
  readonly artifacts: McpfsDurableEnv["ARTIFACTS"];
  readonly syncLock: AsyncMutex;
  readonly action: AccountLifecycleAction;
}): Promise<DoResult<AccountLifecycleActionResult>> {
  const { ctx, artifacts, syncLock, action } = params;
  if (action.type === "export_data") {
    return captureDoResult(async () => ({
      type: "export_data" as const,
      data: exportAccountDataFromSql(ctx.storage.sql, action.username),
    }));
  }
  if (action.type === "delete_account") {
    return syncLock.runExclusive(() =>
      captureDoResult(async () => ({
        type: "delete_account" as const,
        result: await deleteAccountFromDurableObject({
          ctx,
          artifacts,
          username: action.username,
        }),
      })),
    );
  }
  if (action.type === "update_session_scope") {
    return captureDoResult(async () => {
      const updated = updateDeviceSessionScopeInSql(
        ctx.storage.sql,
        action.deviceId,
        action.input,
        Date.now(),
      );
      if (!updated) {
        throw new HttpError(404, `Unknown or expired device session "${action.deviceId}"`);
      }
      return { type: "update_session_scope" as const, session: updated };
    });
  }
  return captureDoResult(async () => executeAccountOwnershipAction(ctx.storage.sql, action));
}
