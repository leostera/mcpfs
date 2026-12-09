import { describe, expect, it } from "vitest";
import {
  AsyncMutex,
  computeEarliestPruneTarget,
  computeNextPruneAlarmTime,
  DEFAULT_SESSION_TTL_SECONDS,
  MAX_SESSION_TTL_SECONDS,
  shouldSchedulePruneOnMint,
  validateSessionTtlSeconds,
} from "../src/sync-lock";
import { HttpError } from "../src/types";

describe("AsyncMutex", () => {
  it("serializes concurrent operations in FIFO order and recovers from thrown errors", async () => {
    const mutex = new AsyncMutex();
    const events: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = mutex.runExclusive(async () => {
      events.push("start-1");
      await firstGate;
      events.push("end-1");
      return 1;
    });

    const p2 = mutex
      .runExclusive(async () => {
        events.push("start-2");
        throw new Error("boom");
      })
      .catch((err: unknown) => (err instanceof Error ? err.message : String(err)));

    const p3 = mutex.runExclusive(async () => {
      events.push("start-3");
      events.push("end-3");
      return 3;
    });

    await Promise.resolve();
    releaseFirst();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect([r1, r2, r3]).toEqual([1, "boom", 3]);
    expect(events).toEqual(["start-1", "end-1", "start-2", "start-3", "end-3"]);
  });
});

describe("session prune alarm planning & TTL validation", () => {
  it("never overwrites an earlier session expiry with a later session expiry", () => {
    const now = 10_000;
    expect(shouldSchedulePruneOnMint(null, 70_000, now)).toBe(true);
    expect(shouldSchedulePruneOnMint(70_000, 3_610_000, now)).toBe(false);
    expect(shouldSchedulePruneOnMint(70_000, 30_000, now)).toBe(true);
    expect(shouldSchedulePruneOnMint(9_000, 3_610_000, now)).toBe(true);
  });

  it("always selects the earliest session expiry so re-arming before insert never delays pruning", () => {
    expect(computeEarliestPruneTarget(null, 70_000)).toBe(70_000);
    expect(computeEarliestPruneTarget(30_000, 300_000)).toBe(30_000);
    expect(computeEarliestPruneTarget(300_000, 30_000)).toBe(30_000);
    expect(computeEarliestPruneTarget(30_000, 30_000)).toBe(30_000);
  });

  it("reschedules prune alarm for remaining earliest session after a prune pass", () => {
    expect(computeNextPruneAlarmTime(null, 50_000)).toBeNull();
    expect(computeNextPruneAlarmTime(70_000, 50_000)).toBe(75_000);
    expect(computeNextPruneAlarmTime(40_000, 50_000)).toBe(51_000);
  });

  it("validates device session TTL bounds", () => {
    expect(validateSessionTtlSeconds(DEFAULT_SESSION_TTL_SECONDS)).toBe(DEFAULT_SESSION_TTL_SECONDS);
    expect(validateSessionTtlSeconds(MAX_SESSION_TTL_SECONDS)).toBe(MAX_SESSION_TTL_SECONDS);
    expect(() => validateSessionTtlSeconds(0)).toThrow(HttpError);
    expect(() => validateSessionTtlSeconds(-5)).toThrow(HttpError);
    expect(() => validateSessionTtlSeconds(Number.NaN)).toThrow(HttpError);
    expect(() => validateSessionTtlSeconds(Number.POSITIVE_INFINITY)).toThrow(HttpError);
    expect(() => validateSessionTtlSeconds(MAX_SESSION_TTL_SECONDS + 1)).toThrow(HttpError);
  });
});
