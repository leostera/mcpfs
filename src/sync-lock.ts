import { HttpError } from "./types";

export const DEFAULT_SESSION_TTL_SECONDS = 30 * 86_400; // 30 days
export const MAX_SESSION_TTL_SECONDS = 90 * 86_400; // 90 days

/**
 * In-memory FIFO async mutex for serializing non-overlapping Durable Object
 * sync operations (synchronous syncs and alarm-driven durability syncs).
 */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export function validateSessionTtlSeconds(ttlSeconds: number): number {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_SESSION_TTL_SECONDS) {
    throw new HttpError(
      400,
      `Invalid session TTL ${String(ttlSeconds)}: must be between 1 and ${MAX_SESSION_TTL_SECONDS} seconds`,
    );
  }
  return Math.floor(ttlSeconds);
}

/**
 * Determine whether minting a session with `newExpiryMs` must arm/advance the
 * single named `pruneExpiredSessions` alarm. Never overwrites an earlier pending
 * session's prune deadline with a later one.
 */
export function shouldSchedulePruneOnMint(
  prevEarliestExpiryMs: number | null,
  newExpiryMs: number,
  nowMs: number,
): boolean {
  return prevEarliestExpiryMs === null || newExpiryMs < prevEarliestExpiryMs || prevEarliestExpiryMs <= nowMs;
}

/**
 * Choose the earliest expiry across existing sessions and a newly minted session
 * so arming `pruneExpiredSessions` before inserting the row never pushes an
 * earlier session's prune deadline later.
 */
export function computeEarliestPruneTarget(
  prevEarliestExpiryMs: number | null,
  newExpiryMs: number,
): number {
  return prevEarliestExpiryMs !== null && prevEarliestExpiryMs < newExpiryMs
    ? prevEarliestExpiryMs
    : newExpiryMs;
}

export function computeNextPruneAlarmTime(
  earliestExpiryMs: number | null,
  nowMs: number,
  graceMs = 5_000,
): number | null {
  if (earliestExpiryMs === null) return null;
  return Math.max(nowMs + 1_000, earliestExpiryMs + graceMs);
}
