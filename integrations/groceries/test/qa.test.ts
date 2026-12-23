import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createGroceryApp } from "../src/app.ts";
import { COUNTRY_CODES, CountrySchema } from "../src/groceries.ts";
import { GroceryProviderClient, MAX_UPSTREAM_BYTES, UPSTREAM_TIMEOUT_MS, type FetchLike } from "../src/provider.ts";

// Independent synthetic fixtures only. No listeners or live upstream fetches.
const config = { appName: "IndependentQA", contact: "https://example.test/support" };
const endpoint = "http://127.0.0.1:8796/mcp";
const barcode = "0123456789012";
const personalMarker = "SYNTHETIC_PRIVATE_RECEIPT_OWNER";
const price = (overrides: Record<string, unknown> = {}) => ({
  id: 17, price: 0, currency: "GBP", date: "2024-02-29", price_per: "UNIT",
  product_code: barcode, source: "COMMUNITY", location: { osm_address_country_code: "gb" },
  ...overrides,
});
const json = (value: unknown, init?: ResponseInit) => Response.json(value, init);

type App = ReturnType<typeof createGroceryApp>;
type Envelope = {
  result?: { isError?: boolean; structuredContent?: Record<string, unknown>; tools?: { name: string; annotations?: Record<string, unknown> }[] };
  error?: { code: number; message: string };
};
async function rpc(app: App, method: string, params: Record<string, unknown> = {}): Promise<Envelope> {
  const response = await app.request(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 17, method, params }),
  });
  expect(response.status).toBe(200);
  return response.json();
}
async function tool(app: App, name: string, args: Record<string, unknown>) {
  return rpc(app, "tools/call", { name, arguments: args });
}
function data(envelope: Envelope) {
  expect(envelope.error).toBeUndefined();
  expect(envelope.result?.structuredContent).toBeDefined();
  return envelope.result!.structuredContent!;
}
function appWith(payload: unknown, now = () => 1_800_000_000_000) {
  const fetchImpl = vi.fn<FetchLike>(async () => json(payload));
  return { app: createGroceryApp(config, { fetchImpl, now }), fetchImpl };
}

afterEach(() => vi.useRealTimers());

describe("independent groceries protocol QA", () => {
  it("interoperates with the SDK over real Streamable HTTP Request/Response messages", async () => {
    const { app, fetchImpl } = appWith({ status: "success", product: { code: barcode } });
    const client = new Client({ name: "independent-qa", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      fetch: async (input, init) => app.fetch(new Request(input, init)),
    });
    try {
      await client.connect(transport);
      expect(client.getServerVersion()?.name).toBe("mcpfs-groceries");
      const listed = await client.listTools();
      expect(listed.tools.map((item) => item.name).sort()).toEqual([
        "get_observed_price", "get_price_proof", "get_product", "search_observed_prices",
      ]);
      for (const item of listed.tools) {
        expect(item.annotations?.readOnlyHint).toBe(true);
        expect(item.annotations?.destructiveHint).toBe(false);
      }
      const result = await client.callTool({ name: "get_product", arguments: { barcode } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ status: "found", product: { barcode, allergens: null } });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally { await client.close(); }
  });

  it("exposes neither write tools nor a generic request tool", async () => {
    const { app, fetchImpl } = appWith({});
    const result = await tool(app, "request", { url: "https://example.test/private", method: "POST" });
    expect(result.error ?? result.result?.isError).toBeTruthy();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["get_product", { barcode: 12345678 }],
    ["get_product", { barcode: "123456789" }],
    ["get_product", { barcode: "../12345678" }],
    ["get_product", { barcode, headers: { Authorization: personalMarker } }],
    ["get_product", { barcode, url: "https://example.test/" }],
    ["search_observed_prices", { country: "UK" }],
    ["search_observed_prices", { country: "US" }],
    ["search_observed_prices", { country: "NO" }],
    ["search_observed_prices", { country: "CH" }],
    ["search_observed_prices", { country: "gb" }],
    ["search_observed_prices", { country: "GB", observedAfter: "2023-02-29" }],
    ["search_observed_prices", { country: "GB", observedBefore: "2024-04-31" }],
    ["search_observed_prices", { country: "GB", observedAfter: "2024-05-02", observedBefore: "2024-05-01" }],
    ["search_observed_prices", { country: "GB", limit: 21 }],
    ["search_observed_prices", { country: "GB", page: 101 }],
    ["search_observed_prices", { country: "GB", source: personalMarker }],
    ["get_observed_price", { country: "GB", id: 0 }],
    ["get_price_proof", { country: "GB", id: Number.MAX_SAFE_INTEGER + 1 }],
  ])("rejects invalid/unknown fields without upstream work: %s %j", async (name, args) => {
    const { app, fetchImpl } = appWith({});
    const result = await tool(app, String(name), args as Record<string, unknown>);
    expect(result.error ?? result.result?.isError).toBeTruthy();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts exactly GB plus the EU27, not EEA/Europe aliases", () => {
    const expected = "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE GB".split(" ").sort();
    expect([...COUNTRY_CODES].sort()).toEqual(expected);
    for (const country of expected) expect(CountrySchema.safeParse(country).success).toBe(true);
    for (const country of ["UK", "EU", "EEA", "NO", "IS", "LI", "CH", "US"]) {
      expect(CountrySchema.safeParse(country).success).toBe(false);
    }
  });

  it("uses documented items pagination, fixed GET route and bounded caller filters", async () => {
    const { app, fetchImpl } = appWith({ items: [price(), price({ id: 18, location: null }), price({ id: 19, location: { osm_address_country_code: "FR" } })], page: 2, pages: 4, size: 3, total: 10 });
    const output = data(await tool(app, "search_observed_prices", { country: "GB", barcode, observedAfter: "2024-02-29", observedBefore: "2024-03-01", page: 2, limit: 3 }));
    expect(output).toMatchObject({ status: "ok", country: "GB", page: 2, pages: 4, size: 3, upstreamTotal: 10, excludedUnknownOrOtherCountry: 2 });
    expect(output.observations).toHaveLength(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    const target = new URL(url);
    expect(target.origin).toBe("https://prices.openfoodfacts.org");
    expect(target.pathname).toBe("/api/v1/prices");
    expect(Object.fromEntries(target.searchParams)).toEqual({ location__osm_address_country_code: "gb", product_code: barcode, date__gte: "2024-02-29", date__lte: "2024-03-01", page: "2", size: "3", kind: "COMMUNITY", order_by: "-date,-id" });
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("user-agent")).toContain("IndependentQA/0.1.0");
    expect(new Headers(init.headers).get("authorization")).toBeNull();
    expect(output.caveat).toMatch(/not live stock/i);
    expect(JSON.stringify(output.attribution)).toContain("ODbL-1.0");
  });

  it("preserves zero, false and null without inventing price/date/unit/discount semantics", async () => {
    const { app } = appWith(price({ date: null, currency: "", price_per: null, price_is_discounted: false, price_without_discount: 0, discount_type: null }));
    const output = data(await tool(app, "get_observed_price", { country: "GB", id: 17 }));
    expect(output.observation).toMatchObject({ amount: 0, currency: null, observedOn: null, unit: null, discount: { isDiscounted: false, type: null, regularAmount: 0 } });
  });

  it.each([
    ["get_observed_price", price({ location: null }), "unknown_country"],
    ["get_observed_price", price({ location: { osm_address_country_code: "FR" } }), "outside_requested_country"],
    ["get_price_proof", { id: 17, type: "RECEIPT" }, "unknown_country"],
    ["get_price_proof", { id: 17, type: "RECEIPT", location: { osm_address_country_code: "FR" } }, "outside_requested_country"],
  ])("does not expose details outside the requested country: %s %j", async (name, payload, status) => {
    const { app } = appWith(payload);
    const output = data(await tool(app, name, { country: "GB", id: 17 }));
    expect(output.status).toBe(status);
    expect(output.observation).toBeUndefined();
    expect(output.proof).toBeUndefined();
  });

  it("strips receipt/owner/image/OCR fields and never performs image subrequests", async () => {
    const { app, fetchImpl } = appWith({ id: 17, type: "RECEIPT", location: { osm_address_country_code: "GB" }, owner: personalMarker, image_path: `https://example.test/${personalMarker}`, receipt_total: 91, ocr: personalMarker });
    const output = data(await tool(app, "get_price_proof", { country: "GB", id: 17 }));
    expect(output).toMatchObject({ status: "found", proof: { id: 17, type: "RECEIPT", country: "GB" } });
    expect(JSON.stringify(output)).not.toContain(personalMarker);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(output.caveat).toMatch(/never receipt images/i);
  });

  it.each([
    ["get_product", { barcode }, { status: "success", product: { code: "9876543210123" } }],
    ["get_product", { barcode }, { status: "success", product: { code: barcode, allergens_tags: "none" } }],
    ["get_observed_price", { country: "GB", id: 17 }, price({ id: 18 })],
    ["get_price_proof", { country: "GB", id: 17 }, { id: 18, type: "RECEIPT" }],
    ["search_observed_prices", { country: "GB" }, { results: [], count: 0 }],
    ["get_observed_price", { country: "GB", id: 17 }, price({ price: -1 })],
    ["get_observed_price", { country: "GB", id: 17 }, price({ date: "2025-02-29" })],
  ])("fails closed on malformed/mismatched upstream data: %s", async (name, args, payload) => {
    const { app } = appWith(payload);
    const result = await tool(app, String(name), args as Record<string, unknown>);
    expect(result.result?.isError).toBe(true);
    expect(data(result)).toMatchObject({ status: "error", error: { code: "invalid_upstream" } });
  });

  it("represents a missing barcode truthfully with allergy caveat and source attribution", async () => {
    const { app } = appWith({ status: "failure", result: { id: "product_not_found" } });
    const output = data(await tool(app, "get_product", { barcode }));
    expect(output.status).toBe("not_found");
    expect(output.caveat).toMatch(/missing allergen information is not evidence of absence/i);
    expect(JSON.stringify(output.attribution)).toContain("ODbL-1.0");
  });
});

describe("independent groceries resource and provider QA", () => {
  it.each(["120", "Wed, 15 Jan 2031 00:02:00 GMT", "not-a-date", "-1", "1.5"])("shares Retry-After %s across HTTP requests and all price/proof tools", async (retryAfter) => {
    let now = Date.parse("2031-01-15T00:00:00Z");
    const fetchImpl = vi.fn<FetchLike>(async () => new Response(null, { status: 429, headers: { "Retry-After": retryAfter } }));
    const app = createGroceryApp(config, { fetchImpl, now: () => now });
    const first = data(await tool(app, "get_observed_price", { country: "GB", id: 17 }));
    expect(first.error).toMatchObject({ code: "rate_limited", retryAfterSeconds: ["not-a-date", "-1", "1.5"].includes(retryAfter) ? 60 : 120 });
    now += 2_000;
    const second = await tool(app, "get_price_proof", { country: "FR", id: 18 });
    expect(data(second).error).toMatchObject({ code: "rate_limited" });
    const third = await tool(app, "search_observed_prices", { country: "DE" });
    expect(data(third).error).toMatchObject({ code: "rate_limited" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps Retry-After numeric output finite for an unrepresentable upstream delay", async () => {
    const app = createGroceryApp(config, { fetchImpl: async () => new Response(null, {
      status: 429, headers: { "Retry-After": "1" + "0".repeat(308) },
    }) });
    const output = data(await tool(app, "get_observed_price", { country: "GB", id: 17 }));
    const error = output.error as Record<string, unknown>;
    expect(error.code).toBe("rate_limited");
    expect(typeof error.retryAfterSeconds).toBe("number");
    expect(Number.isFinite(error.retryAfterSeconds)).toBe(true);
    expect(Number(error.retryAfterSeconds)).toBeGreaterThan(0);
  });

  it("does not reset budgets on fresh HTTP/MCP transports, while facts remain a separate provider budget", async () => {
    const fetchImpl = vi.fn<FetchLike>(async (url) => json(url.includes("/product/") ? { status: "success", product: { code: barcode } } : price()));
    const app = createGroceryApp(config, { fetchImpl, now: () => 5_000 });
    expect(data(await tool(app, "get_observed_price", { country: "GB", id: 17 })).status).toBe("found");
    expect(data(await tool(app, "get_price_proof", { country: "GB", id: 17 })).error).toMatchObject({ code: "rate_limited" });
    expect(data(await tool(app, "get_product", { barcode })).status).toBe("found");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("rejects concurrent requests even when the minimum spacing has elapsed", async () => {
    let now = 5_000;
    let release!: (response: Response) => void;
    const fetchImpl = vi.fn<FetchLike>(() => new Promise((resolve) => { release = resolve; }));
    const provider = new GroceryProviderClient(config, { fetchImpl, now: () => now });
    const first = provider.price(17);
    now += 10_000;
    await expect(provider.proof(18)).rejects.toMatchObject({ code: "rate_limited" });
    release(json(price()));
    await first;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(["declared", "streamed"])("limits %s body bytes and cancels upstream", async (mode) => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(MAX_UPSTREAM_BYTES + 1)); },
      cancel() { cancelled = true; },
    });
    const provider = new GroceryProviderClient(config, { fetchImpl: async () => new Response(body, { headers: { "Content-Type": "application/json", ...(mode === "declared" ? { "Content-Length": String(MAX_UPSTREAM_BYTES + 1) } : {}) } }) });
    await expect(provider.product(barcode)).rejects.toMatchObject({ code: "response_too_large" });
    expect(cancelled).toBe(true);
  });

  it.each(["headers", "body"])("times out stalled %s within the hard deadline", async (phase) => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const provider = new GroceryProviderClient(config, { fetchImpl: async (_url, init) => {
      signal = init.signal ?? undefined;
      if (phase === "headers") return new Promise<Response>(() => {});
      return new Response(new ReadableStream(), { headers: { "Content-Type": "application/json" } });
    } });
    const checked = expect(provider.product(barcode)).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(UPSTREAM_TIMEOUT_MS + 1);
    await checked;
    expect(signal?.aborted).toBe(true);
  });

  it.each([
    new Response(null, { status: 302, headers: { Location: "https://example.test/private" } }),
    new Response(personalMarker, { status: 502 }),
    new Response("{broken", { headers: { "Content-Type": "application/json" } }),
    new Response("<html>not json</html>", { headers: { "Content-Type": "text/html" } }),
  ])("does not follow redirects, retry automatically or echo upstream bodies", async (response) => {
    const fetchImpl = vi.fn<FetchLike>(async () => response);
    const app = createGroceryApp(config, { fetchImpl });
    const result = await tool(app, "get_product", { barcode });
    expect(result.result?.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(personalMarker);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![1].redirect).toBe("error");
  });

  it("rejects browser cross-origin and forged Host before upstream work", async () => {
    const { app, fetchImpl } = appWith({});
    const request = { method: "POST", body: "{}", headers: { "Content-Type": "application/json", Origin: "https://evil.example.test" } };
    expect((await app.request(endpoint, request)).status).toBe(403);
    expect((await app.request(endpoint, { ...request, headers: { Host: "evil.example.test" } })).status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns bounded 404 not_found instead of pretending unavailable data exists", async () => {
    const app = createGroceryApp(config, { fetchImpl: async () => new Response(null, { status: 404 }) });
    const output = data(await tool(app, "get_observed_price", { country: "GB", id: 17 }));
    expect(output.status).toBe("not_found");
    expect(output.observation).toBeUndefined();
    expect(JSON.stringify(output.attribution)).toContain("ODbL-1.0");
  });

  it("applies 503 Retry-After backoff without an automatic retry", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => new Response(null, { status: 503, headers: { "Retry-After": "30" } }));
    const app = createGroceryApp(config, { fetchImpl });
    expect(data(await tool(app, "get_product", { barcode })).error).toMatchObject({ code: "rate_limited", retryAfterSeconds: 30 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("caps incoming Streamable HTTP bodies before provider work", async () => {
    const { app, fetchImpl } = appWith({});
    const response = await app.request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_product", arguments: { barcode, extra: "x".repeat(17_000) } } }),
    });
    expect(response.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("checks invalid config before networking", () => {
    const fetchImpl = vi.fn<FetchLike>();
    expect(() => new GroceryProviderClient({ ...config, contact: "mailto:missing" }, { fetchImpl })).toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("independent upstream-filter hardening protocol QA", () => {
  const page = (items: unknown[] = [price()], overrides: Record<string, unknown> = {}) => ({
    items, page: 1, pages: 1, size: 10, total: items.length, ...overrides,
  });
  const ignoredFilters: { name: string; args: Record<string, unknown>; payload: unknown }[] = [
    { name: "page", args: { country: "GB", page: 2 }, payload: page() },
    { name: "size", args: { country: "GB", limit: 1 }, payload: page() },
    { name: "item limit", args: { country: "GB", limit: 1 }, payload: page([price(), price({ id: 18 })], { size: 1 }) },
    { name: "barcode", args: { country: "GB", barcode: "87654321" }, payload: page() },
    { name: "missing barcode", args: { country: "GB", barcode }, payload: page([price({ product_code: null })]) },
    { name: "lower date bound", args: { country: "GB", observedAfter: "2024-03-01" }, payload: page() },
    { name: "upper date bound", args: { country: "GB", observedBefore: "2024-02-28" }, payload: page() },
    { name: "undated lower bound", args: { country: "GB", observedAfter: "2024-01-01" }, payload: page([price({ date: null })]) },
    { name: "undated upper bound", args: { country: "GB", observedBefore: "2024-03-01" }, payload: page([price({ date: null })]) },
  ];

  it.each(ignoredFilters)("rejects ignored $name through actual tools/call", async ({ args, payload }) => {
    const { app, fetchImpl } = appWith(payload);
    const result = await tool(app, "search_observed_prices", args);
    expect(result.result?.isError).toBe(true);
    expect(data(result)).toMatchObject({ status: "error", error: { code: "invalid_upstream" } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(["get_observed_price", "search_observed_prices"])("rejects mismatched embedded proof ID on %s", async (name) => {
    const inconsistent = price({ proof_id: 21, proof: { id: 22, type: "RECEIPT" } });
    const { app } = appWith(name === "get_observed_price" ? inconsistent : page([inconsistent]));
    const result = await tool(app, name, name === "get_observed_price" ? { country: "GB", id: 17 } : { country: "GB" });
    expect(result.result?.isError).toBe(true);
    expect(data(result)).toMatchObject({ error: { code: "invalid_upstream" } });
  });

  it("still preserves an unknown observation date when no date bounds were requested", async () => {
    const { app } = appWith(page([price({ date: null })]));
    const output = data(await tool(app, "search_observed_prices", { country: "GB" }));
    expect(output.status).toBe("ok");
    expect(output.observations).toEqual([expect.objectContaining({ observedOn: null })]);
  });

  it("accepts canonical zero-padded barcode equivalence and inclusive date endpoints", async () => {
    const { app } = appWith(page());
    const output = data(await tool(app, "search_observed_prices", {
      country: "GB", barcode: `0${barcode}`, observedAfter: "2024-02-29", observedBefore: "2024-02-29",
    }));
    expect(output.status).toBe("ok");
    expect(output.observations).toHaveLength(1);
  });
});
