import { HttpError } from "./types";

const MAX_TOKEN_TTL_SECONDS = 86_400;

/**
 * In-memory FIFO async mutex for serializing non-overlapping Durable Object
 * sync operations (both synchronous `syncNow` and alarm-driven `enqueueSync`).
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

export function validateTokenTtlSeconds(ttlSeconds: number): number {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TOKEN_TTL_SECONDS) {
    throw new HttpError(
      400,
      `Invalid token TTL ${String(ttlSeconds)}: must be between 1 and ${MAX_TOKEN_TTL_SECONDS} seconds`,
    );
  }
  return Math.floor(ttlSeconds);
}

/**
 * Determine whether minting a token with `newExpiryMs` must arm/advance the
 * single named `pruneExpiredTokens` alarm. Never overwrites an earlier pending
 * token's prune deadline with a later one.
 */
export function shouldSchedulePruneOnMint(
  prevEarliestExpiryMs: number | null,
  newExpiryMs: number,
  nowMs: number,
): boolean {
  return prevEarliestExpiryMs === null || newExpiryMs < prevEarliestExpiryMs || prevEarliestExpiryMs <= nowMs;
}

export function computeNextPruneAlarmTime(
  earliestExpiryMs: number | null,
  nowMs: number,
  graceMs = 5_000,
): number | null {
  if (earliestExpiryMs === null) return null;
  return Math.max(nowMs + 1_000, earliestExpiryMs + graceMs);
}
