import type { SqlExecLike } from "./store.js";

export interface StoredDeliveryEvent extends Record<string, SqlStorageValue> {
  readonly seq: number;
  readonly id: string;
  readonly occurred_at: string;
  readonly event_json: string;
}

const DELIVERY_TABLES = ["event_deliveries", "mcp_event_deliveries"] as const;

function ensurePayloadSchema(sql: SqlExecLike): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS account_event_delivery_payloads (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    event_json TEXT NOT NULL
  )`);
}

function existingDeliveryTables(sql: SqlExecLike): (typeof DELIVERY_TABLES)[number][] {
  // Either delivery engine can be used alone, including during an account upgrade.
  const names = sql.exec<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('event_deliveries', 'mcp_event_deliveries')",
  ).toArray().map((row) => row.name);
  return DELIVERY_TABLES.filter((table) => names.includes(table));
}

/** Preserve queued payloads BEFORE pruning public replay, including pre-upgrade queues. */
export function retainQueuedEventPayloads(
  sql: SqlExecLike,
  replay: { readonly beforeMs: number; readonly newestRows: number },
): void {
  ensurePayloadSchema(sql);
  for (const table of existingDeliveryTables(sql)) {
    // Only about-to-be-pruned history needs a snapshot. Probe indexed queue
    // references, rather than scanning an arbitrarily large delivery backlog.
    sql.exec(`INSERT OR IGNORE INTO account_event_delivery_payloads (seq, id, occurred_at, event_json)
      SELECT e.seq, e.id, e.occurred_at, e.event_json FROM account_events AS e
      WHERE (e.occurred_at_ms < ? OR e.seq NOT IN (
        SELECT seq FROM account_events WHERE occurred_at_ms >= ? ORDER BY seq DESC LIMIT ?
      )) AND EXISTS (SELECT 1 FROM ${table} WHERE event_seq = e.seq)`,
      replay.beforeMs, replay.beforeMs, replay.newestRows);
  }
}

/** A payload belongs to the union of both queues, not to the capped replay log. */
export function cleanupQueuedEventPayloads(sql: SqlExecLike): void {
  ensurePayloadSchema(sql);
  const unreferenced = existingDeliveryTables(sql).map((table) =>
    `NOT EXISTS (SELECT 1 FROM ${table} WHERE event_seq = account_event_delivery_payloads.seq)`);
  // Keep terminal rows' payloads too, until their normal diagnostic retention ends.
  // Sweeps happen after queue removal, never on the publish hot path.
  sql.exec(`DELETE FROM account_event_delivery_payloads${
    unreferenced.length ? ` WHERE ${unreferenced.join(" AND ")}` : ""
  }`);
}

export function readQueuedEventPayload(sql: SqlExecLike, seq: number): StoredDeliveryEvent | undefined {
  ensurePayloadSchema(sql);
  const retained = sql.exec<StoredDeliveryEvent>(
    "SELECT seq, id, occurred_at, event_json FROM account_event_delivery_payloads WHERE seq = ?", seq,
  ).toArray()[0];
  if (retained) return retained;
  return sql.exec<StoredDeliveryEvent>(
    "SELECT seq, id, occurred_at, event_json FROM account_events WHERE seq = ?", seq,
  ).toArray()[0];
}
