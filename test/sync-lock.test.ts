import { describe, expect, it } from "vitest";
import {
  AsyncMutex,
  computeNextPruneAlarmTime,
  shouldSchedulePruneOnMint,
  validateTokenTtlSeconds,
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

describe("token prune alarm planning & TTL validation", () => {
  it("never overwrites an earlier token expiry with a later token expiry", () => {
    const now = 10_000;
    // First token (short TTL: expires at 70_000) -> must schedule
    expect(shouldSchedulePruneOnMint(null, 70_000, now)).toBe(true);
    // Second token (longer TTL: expires at 3_610_000) -> must NOT overwrite 70_000 alarm!
    expect(shouldSchedulePruneOnMint(70_000, 3_610_000, now)).toBe(false);
    // Third token (shorter TTL: expires at 30_000) -> MUST pull alarm earlier!
    expect(shouldSchedulePruneOnMint(70_000, 30_000, now)).toBe(true);
    // Stale past-due token still present -> MUST schedule immediately!
    expect(shouldSchedulePruneOnMint(9_000, 3_610_000, now)).toBe(true);
  });

  it("reschedules prune alarm for remaining earliest token after a prune pass", () => {
    expect(computeNextPruneAlarmTime(null, 50_000)).toBeNull();
    expect(computeNextPruneAlarmTime(70_000, 50_000)).toBe(75_000);
    // Past-due remaining expiry clamps to now + 1000ms
    expect(computeNextPruneAlarmTime(40_000, 50_000)).toBe(51_000);
  });

  it("validates gateway token TTL bounds", () => {
    expect(validateTokenTtlSeconds(3600)).toBe(3600);
    expect(() => validateTokenTtlSeconds(0)).toThrow(HttpError);
    expect(() => validateTokenTtlSeconds(-5)).toThrow(HttpError);
    expect(() => validateTokenTtlSeconds(Number.NaN)).toThrow(HttpError);
    expect(() => validateTokenTtlSeconds(Number.POSITIVE_INFINITY)).toThrow(HttpError);
    expect(() => validateTokenTtlSeconds(100_000)).toThrow(HttpError);
  });
});
