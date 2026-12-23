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
export function retainQueuedEventPayloads(sql: SqlExecLike): void {
  ensurePayloadSchema(sql);
  for (const table of existingDeliveryTables(sql)) {
    sql.exec(`INSERT OR IGNORE INTO account_event_delivery_payloads (seq, id, occurred_at, event_json)
      SELECT seq, id, occurred_at, event_json FROM account_events
      WHERE seq IN (SELECT event_seq FROM ${table})`);
  }
  cleanupQueuedEventPayloads(sql);
}

/** A payload belongs to the union of both queues, not to the capped replay log. */
export function cleanupQueuedEventPayloads(sql: SqlExecLike): void {
  ensurePayloadSchema(sql);
  const references = existingDeliveryTables(sql).map((table) => `SELECT event_seq FROM ${table}`);
  if (references.length === 0) {
    sql.exec("DELETE FROM account_event_delivery_payloads");
    return;
  }
  // Keep terminal rows' payloads too, until their normal diagnostic retention ends.
  sql.exec(`DELETE FROM account_event_delivery_payloads WHERE seq NOT IN (${references.join(" UNION ")})`);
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
