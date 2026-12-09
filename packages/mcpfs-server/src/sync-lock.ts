import { HttpError } from "./types.js";

export const DEFAULT_SESSION_TTL_SECONDS = 30 * 86_400; // 30 days
export const MAX_SESSION_TTL_SECONDS = 90 * 86_400; // 90 days
export const CALL_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const OAUTH_REFRESH_LEAD_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_CONCURRENT_RPC_PER_DEVICE = 8;

/**
 * Per-device concurrent in-flight RPC limiter.
 * Rejects calls exceeding `maxConcurrent` with HTTP 429 and always releases
 * the slot in `finally`.
 */
export class DeviceConcurrencyLimiter {
  private readonly inflight = new Map<string, number>();

  constructor(private readonly maxConcurrent = MAX_CONCURRENT_RPC_PER_DEVICE) {}

  current(deviceId: string): number {
    return this.inflight.get(deviceId) ?? 0;
  }

  async run<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
    const active = this.inflight.get(deviceId) ?? 0;
    if (active >= this.maxConcurrent) {
      throw new HttpError(
        429,
        `Too many concurrent RPC calls for device (limit: ${this.maxConcurrent})`,
      );
    }
    this.inflight.set(deviceId, active + 1);
    try {
      return await fn();
    } finally {
      const remaining = (this.inflight.get(deviceId) ?? 1) - 1;
      if (remaining <= 0) {
        this.inflight.delete(deviceId);
      } else {
        this.inflight.set(deviceId, remaining);
      }
    }
  }
}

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

/**
 * Compute when to proactively refresh the earliest expiring OAuth grant
 * (5 minutes before expiry, clamped to at least 1s from now).
 */
export function computeNextOAuthRefreshAlarmTime(
  earliestExpiresAtMs: number | null,
  nowMs: number,
  leadMs = OAUTH_REFRESH_LEAD_MS,
): number | null {
  if (earliestExpiresAtMs === null) return null;
  return Math.max(nowMs + 1_000, earliestExpiresAtMs - leadMs);
}
