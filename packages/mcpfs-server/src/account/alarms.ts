import {
  type Durability,
  type DurabilityAlarms,
  DuplicateDurableCallError,
  DuplicateDurablePayloadError,
  type DurableCall,
} from "durability";
import {
  CALL_LOG_RETENTION_MS,
  computeNextOAuthRefreshAlarmTime,
  OAUTH_REFRESH_LEAD_MS,
  computeNextPruneAlarmTime,
} from "../sync-lock.js";
import type { SyncRecord } from "../types.js";
import { queryEarliestEventDeliveryAttempt } from "./event-subscriptions.js";
import { queryEarliestSep3415AlarmMs } from "./sep3415-events.js";
import { queryEarliestUpstreamSep3415RefreshMs } from "./sep3415-upstream.js";
import {
  backfillCallLogForExpiredSessions,
  pruneExpiredPendingOAuthRows,
  queryEarliestCallLogAt,
  queryEarliestOAuthExpiry,
  queryOAuthRefreshCandidates,
  type ServerRow,
  queryEarliestPendingOAuthExpiry,
  queryEarliestSessionExpiry,
  readAccountMetaRow,
  readFailedMaintenanceAlarmNames,
  readSyncStateRow,
} from "./store.js";

export interface SyncServersPayload {
  userId: string;
  selfOrigin: string;
  configVersion: number;
}

export type MaintenanceAlarmChannel =
  | "pruneExpiredSessions"
  | "refreshOAuthGrants"
  | "pruneCallLog"
  | "prunePendingOAuth"
  | "deliverEventWebhooks";

export async function refreshDueOAuthGrants(
  sql: SqlStorage,
  alarms: InstanceType<typeof DurabilityAlarms<MaintenanceAlarmChannel>>,
  renew: (userId: string, row: ServerRow, selfOrigin: string) => Promise<unknown>,
): Promise<void> {
  const meta = readAccountMetaRow(sql);
  if (meta?.self_origin) {
    const origin = meta.self_origin;
    await Promise.all(queryOAuthRefreshCandidates(sql, Date.now() + OAUTH_REFRESH_LEAD_MS)
      .map(row => renew(meta.user_id, row, origin)));
  }
  await rescheduleAccountAlarms(sql, alarms, "oauth");
}

export async function healFailedMaintenanceAlarms(
  sql: SqlStorage,
  alarms: InstanceType<typeof DurabilityAlarms<MaintenanceAlarmChannel>>,
): Promise<void> {
  const failed = readFailedMaintenanceAlarmNames(sql);
  if (failed.length === 0) return;
  const scopeByName: Record<string, "sessions" | "oauth" | "audit" | "pendingOAuth" | "events"> = {
    pruneExpiredSessions: "sessions",
    refreshOAuthGrants: "oauth",
    pruneCallLog: "audit",
    prunePendingOAuth: "pendingOAuth",
    deliverEventWebhooks: "events",
  };
  const scopes = new Set<"sessions" | "oauth" | "audit" | "pendingOAuth" | "events">();
  for (const name of failed) {
    const scope = scopeByName[name];
    if (scope) scopes.add(scope);
  }
  await Promise.all([...scopes].map((scope) => rescheduleAccountAlarms(sql, alarms, scope)));
}

export async function reconcileAccountDurability(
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
  const isImminentWakeup = alarmAt !== null && alarmAt >= now - 60_000 && alarmAt <= now + 5_000;
  if (alarmAt === null || alarmAt < now - 60_000) {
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

export async function rescheduleAccountAlarms(
  sql: SqlStorage,
  alarms: InstanceType<typeof DurabilityAlarms<MaintenanceAlarmChannel>>,
  scope: "all" | "sessions" | "oauth" | "audit" | "pendingOAuth" | "events",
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
  if (scope === "all" || scope === "events") {
    const candidates = [
      queryEarliestEventDeliveryAttempt(sql),
      queryEarliestSep3415AlarmMs(sql),
      queryEarliestUpstreamSep3415RefreshMs(sql),
    ].filter((v): v is number => v !== null);
    const nextDeliveryAt = candidates.length > 0 ? Math.min(...candidates) : null;
    if (nextDeliveryAt !== null) {
      await alarms.deliverEventWebhooks(Math.max(nextDeliveryAt, now + 500));
    } else if (scope === "events") {
      await alarms.deliverEventWebhooks.cancel();
    }
  }
}

export async function scheduleFollowupSyncOp(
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
