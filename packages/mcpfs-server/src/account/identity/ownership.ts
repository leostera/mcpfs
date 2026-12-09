import { parseNormalizedEmail } from "../../email-auth.js";

export interface AccountOwnerProfile {
  readonly username: string;
  readonly email: string;
  readonly createdAt: string;
}

export type ClaimOwnershipResult =
  | {
      readonly status: "claimed";
      readonly email: string;
      readonly createdAt: string;
    }
  | {
      readonly status: "already_owned_by_caller";
      readonly email: string;
      readonly createdAt: string;
    }
  | {
      readonly status: "conflict";
    };

export type AccountOwnershipAction =
  | { readonly type: "claim"; readonly email: string; readonly createdAt?: string }
  | { readonly type: "release_unlinked"; readonly email: string }
  | { readonly type: "get_profile"; readonly username: string };

export type AccountOwnershipActionResult =
  | { readonly type: "claim"; readonly result: ClaimOwnershipResult }
  | { readonly type: "release_unlinked"; readonly released: boolean }
  | { readonly type: "get_profile"; readonly profile: AccountOwnerProfile | null };

export interface OwnerSqlStorage {
  exec<T extends Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): T[] };
}

interface AccountOwnerRow {
  [key: string]: SqlStorageValue;
  owner_email: string;
  created_at: string;
}

interface CountRow {
  [key: string]: SqlStorageValue;
  cnt: number;
}

export function ensureAccountOwnerSchema(sql: OwnerSqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS account_owner (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      owner_email TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

function readAccountOwnerRow(sql: OwnerSqlStorage): AccountOwnerRow | null {
  const rows = sql
    .exec<AccountOwnerRow>("SELECT owner_email, created_at FROM account_owner WHERE id = 1")
    .toArray();
  return rows[0] ?? null;
}

/**
 * Atomic CAS / if-unclaimed ownership claim on an `Account(username)` Durable Object.
 *
 * - If unclaimed: atomically inserts `(id=1, owner_email=email, created_at)` and returns `"claimed"`.
 * - If already owned by the exact same `email`: returns `"already_owned_by_caller"` (idempotent retry).
 * - If owned by any other `email`: never overwrites; returns `"conflict"`.
 */
export function claimAccountOwnershipCas(
  sql: OwnerSqlStorage,
  rawEmail: string,
  createdAt?: string,
): ClaimOwnershipResult {
  const email = parseNormalizedEmail(rawEmail);
  const nowIso = createdAt?.trim() || new Date().toISOString();

  ensureAccountOwnerSchema(sql);
  const before = readAccountOwnerRow(sql);
  if (before) {
    if (before.owner_email === email) {
      return {
        status: "already_owned_by_caller",
        email: before.owner_email,
        createdAt: before.created_at,
      };
    }
    return { status: "conflict" };
  }

  sql.exec(
    "INSERT OR IGNORE INTO account_owner (id, owner_email, created_at) VALUES (1, ?, ?)",
    email,
    nowIso,
  );

  const after = readAccountOwnerRow(sql);
  if (after && after.owner_email === email) {
    return {
      status: "claimed",
      email: after.owner_email,
      createdAt: after.created_at,
    };
  }
  return { status: "conflict" };
}

function tableRowCount(sql: OwnerSqlStorage, tableName: string): number {
  const rows = sql
    .exec<CountRow>(`SELECT COUNT(*) AS cnt FROM ${tableName}`)
    .toArray();
  return Number(rows[0]?.cnt ?? 0);
}

/**
 * Guarded CAS release of an unlinked ownership reservation (used only when a
 * signup crashes mid-claim and the user subsequently chooses a different handle).
 */
export function releaseUnlinkedAccountOwnershipCas(
  sql: OwnerSqlStorage,
  rawEmail: string,
): boolean {
  const email = parseNormalizedEmail(rawEmail);
  ensureAccountOwnerSchema(sql);
  const owner = readAccountOwnerRow(sql);
  if (!owner || owner.owner_email !== email) {
    return false;
  }

  if (
    tableRowCount(sql, "device_sessions") > 0 ||
    tableRowCount(sql, "servers") > 0 ||
    tableRowCount(sql, "workspaces") > 0 ||
    tableRowCount(sql, "agents") > 0
  ) {
    return false;
  }

  sql.exec("DELETE FROM account_owner WHERE id = 1 AND owner_email = ?", email);
  return readAccountOwnerRow(sql) === null;
}

export function readAccountOwnerProfile(
  sql: OwnerSqlStorage,
  username: string,
): AccountOwnerProfile | null {
  ensureAccountOwnerSchema(sql);
  const row = readAccountOwnerRow(sql);
  if (!row) {
    return null;
  }
  return {
    username,
    email: row.owner_email,
    createdAt: row.created_at,
  };
}

export function executeAccountOwnershipAction(
  sql: OwnerSqlStorage,
  action: AccountOwnershipAction,
): AccountOwnershipActionResult {
  switch (action.type) {
    case "claim":
      return {
        type: "claim",
        result: claimAccountOwnershipCas(sql, action.email, action.createdAt),
      };
    case "release_unlinked":
      return {
        type: "release_unlinked",
        released: releaseUnlinkedAccountOwnershipCas(sql, action.email),
      };
    case "get_profile":
      return {
        type: "get_profile",
        profile: readAccountOwnerProfile(sql, action.username),
      };
  }
}
