import { afterEach, describe, expect, it, vi } from "vitest";
import { GroceryProviderClient, MAX_UPSTREAM_BYTES, UPSTREAM_TIMEOUT_MS } from "../src/provider.ts";
import { config, json, page, product } from "./fixtures.ts";

afterEach(() => vi.useRealTimers());

describe("bounded anonymous provider client", () => {
  it("requires an explicit safe identity before any network request", () => {
    const fetchImpl = vi.fn();
    for (const input of [{ appName: "", contact: "" }, { ...config, contact: "http://insecure.test" },
      { ...config, appName: "name\r\nCookie: secret" }, { ...config, contact: "https://name:pass@example.org" }]) {
      expect(() => new GroceryProviderClient(input, { fetchImpl })).toThrow();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses the real fixed GET routes and identifying UA without authorization/cookies", async () => {
    const fetchImpl = vi.fn(async () => json(product));
    const client = new GroceryProviderClient(config, { fetchImpl });
    await client.product("3017620422003");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(url).origin).toBe("https://world.openfoodfacts.org");
    expect(new URL(url).pathname).toBe("/api/v3/product/3017620422003");
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(init.body).toBeUndefined();
    const headers = new Headers(init.headers);
    expect(headers.get("User-Agent")).toContain(config.contact);
    expect(headers.has("Authorization")).toBe(false);
    expect(headers.has("Cookie")).toBe(false);
    expect(() => client.product("https://evil.test")).toThrow();
    expect(() => client.price(1.2)).toThrow();
    expect(() => client.proof(Number.MAX_SAFE_INTEGER + 1)).toThrow();
  });

  it("shares a rate gate across search, details and proof while keeping OFF separate", async () => {
    let now = 100_000;
    const fetchImpl = vi.fn(async () => json(page()));
    const client = new GroceryProviderClient(config, { fetchImpl, now: () => now });
    await client.prices({});
    await expect(client.proof(1)).rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: 1 });
    await client.product("3017620422003");
    now += 1000;
    await client.price(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("retains the full rolling OFF minute budget after gaps and across calls", async () => {
    let now = 0;
    const fetchImpl = vi.fn(async () => json(product));
    const client = new GroceryProviderClient(config, { fetchImpl, now: () => now });
    for (let i = 0; i < 15; i++) { await client.product("3017620422003"); now += 4100; }
    // Gap alone makes this legal: the first sample has now left the rolling minute.
    await client.product("3017620422003");
    await expect(client.product("3017620422003")).rejects.toMatchObject({ code: "rate_limited" });
    expect(fetchImpl).toHaveBeenCalledTimes(16);
  });

  it.each(["120", "Wed, 23 Dec 2026 12:02:00 GMT", "invalid", null])("honors Retry-After %s across all price tools without retrying", async (retry) => {
    let now = Date.parse("2026-12-23T12:00:00Z");
    const fetchImpl = vi.fn(async () => json({}, { status: 429, headers: retry ? { "Retry-After": retry } : {} }));
    const client = new GroceryProviderClient(config, { fetchImpl, now: () => now });
    await expect(client.price(1)).rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: retry === "120" || retry?.startsWith("Wed") ? 120 : 60 });
    now += 2000;
    await expect(client.prices({})).rejects.toMatchObject({ code: "rate_limited" });
    await expect(client.proof(1)).rejects.toMatchObject({ code: "rate_limited" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(["-1", "1.5", "+1", "-0", "1e2", "0x10", "2026-12-23", "12/23/2026", "Wed, 31 Feb 2026 12:02:00 GMT", "Thu, 23 Dec 2026 12:02:00 GMT", "9999999999999999999999999999999999999999", "1" + "0".repeat(308)])("reserves the conservative shared cooldown for malformed Retry-After %s", async (retry) => {
    let now = Date.parse("2026-12-23T12:00:00Z");
    const fetchImpl = vi.fn(async () => json({}, { status: 429, headers: { "Retry-After": retry } }));
    const client = new GroceryProviderClient(config, { fetchImpl, now: () => now });
    await expect(client.price(1)).rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: 60 });
    now += 59_000;
    await expect(client.proof(1)).rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(["0", "000", "2", "Wed, 23 Dec 2026 12:02:00 GMT", "Wednesday, 23-Dec-26 12:02:00 GMT", "Wed Dec 23 12:02:00 2026"])("keeps valid integer and HTTP-date Retry-After behavior: %s", async (retry) => {
    const now = Date.parse("2026-12-23T12:00:00Z");
    const client = new GroceryProviderClient(config, {
      fetchImpl: async () => json({}, { status: 429, headers: { "Retry-After": retry } }), now: () => now,
    });
    await expect(client.price(1)).rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: retry === "0" || retry === "000" ? 1 : retry === "2" ? 2 : 120 });
  });

  it("does not overlap provider requests", async () => {
    let resolve!: (value: Response) => void;
    let now = 1000;
    const client = new GroceryProviderClient(config, { fetchImpl: () => new Promise((r) => { resolve = r; }), now: () => now });
    const pending = client.price(1);
    now += 2000;
    await expect(client.proof(1)).rejects.toMatchObject({ code: "rate_limited" });
    resolve(json({})); await pending;
  });

  it("bounds both declared and streamed response bytes", async () => {
    for (const response of [
      new Response("{}", { headers: { "Content-Type": "application/json", "Content-Length": String(MAX_UPSTREAM_BYTES + 1) } }),
      new Response("x".repeat(MAX_UPSTREAM_BYTES + 1), { headers: { "Content-Type": "application/json" } }),
    ]) {
      const client = new GroceryProviderClient(config, { fetchImpl: async () => response });
      await expect(client.price(1)).rejects.toMatchObject({ code: "response_too_large" });
    }
  });

  it("bounds time including a stalled body, not just response headers", async () => {
    vi.useFakeTimers();
    const client = new GroceryProviderClient(config, {
      fetchImpl: async () => new Response(new ReadableStream({ start() {} }), { headers: { "Content-Type": "application/json" } }),
    });
    const result = expect(client.price(1)).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(UPSTREAM_TIMEOUT_MS);
    await result;
  });

  it("never follows redirects, retries HTTP failures, leaks error bodies or accepts HTML", async () => {
    for (const [response, code] of [
      [new Response("secret owner details", { status: 302, headers: { Location: "https://evil.test" } }), "upstream_error"],
      [new Response("secret owner details", { status: 500 }), "upstream_error"],
      [new Response("<html>oops</html>", { headers: { "Content-Type": "text/html" } }), "invalid_upstream"],
      [new Response("{", { headers: { "Content-Type": "application/json" } }), "invalid_upstream"],
    ] as const) {
      const fetchImpl = vi.fn(async () => response);
      const client = new GroceryProviderClient(config, { fetchImpl });
      await expect(client.price(1)).rejects.toMatchObject({ code });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
    const client = new GroceryProviderClient(config, { fetchImpl: async () => new Response(null, { status: 404 }) });
    expect(await client.price(1)).toBeNull();
  });
});
