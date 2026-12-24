import { describe, expect, it } from "vitest";
import { createOAuthNavigationGuard } from "../../web/oauth-navigation";

describe("createOAuthNavigationGuard", () => {
  it("blocks synchronous double-submit before async completion", () => {
    const guard = createOAuthNavigationGuard();
    expect(guard.isLocked()).toBe(false);
    expect(guard.tryBegin()).toBe(true);
    expect(guard.isLocked()).toBe(true);
    expect(guard.tryBegin()).toBe(false);

    guard.finish();
    expect(guard.isLocked()).toBe(false);
    expect(guard.tryBegin()).toBe(true);
  });

  it("keeps lock held after finish() once external OAuth navigation starts", () => {
    const guard = createOAuthNavigationGuard();
    expect(guard.tryBegin()).toBe(true);
    guard.markNavigating();
    guard.finish();

    expect(guard.isLocked()).toBe(true);
    expect(guard.tryBegin()).toBe(false);
  });

  it("releases navigating lock on explicit reset (bfcache pageshow or close)", () => {
    const guard = createOAuthNavigationGuard();
    expect(guard.tryBegin()).toBe(true);
    guard.markNavigating();
    guard.finish();
    expect(guard.isLocked()).toBe(true);

    guard.reset();
    expect(guard.isLocked()).toBe(false);
    expect(guard.tryBegin()).toBe(true);
  });
});
