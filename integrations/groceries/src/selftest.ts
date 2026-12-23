import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createGroceryApp } from "./app.ts";
import { LOCAL_ENDPOINT } from "./local-config.ts";
import type { FetchLike } from "./provider.ts";

// Synthetic data only. No images/receipts are fetched, and no real identity is needed or inferred.
const barcode = "3017620422003";
const location = { osm_address_country_code: "GB" };
const proof = { id: 9, type: "RECEIPT", location, owner: "excluded-owner", file_path: "excluded-image" };
const price = { id: 12, product_code: barcode, price: 0, location, proof_id: 9,
  proof, owner: "excluded-owner", receipt_price_total: 123 };
const config = { appName: "groceries-offline-selftest", contact: "https://groceries.invalid/support" };

/** Actual SDK HTTP lifecycle through Hono, but no socket, process.env or external fetch. */
export async function runSelfTest(log: (line: string) => void = console.info): Promise<void> {
  let now = Date.UTC(2026, 11, 23);
  let providerCalls = 0;
  let paused = false;
  const fetchImpl: FetchLike = async (input, init) => {
    providerCalls++;
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("User-Agent"), `${config.appName}/0.1.0 (${config.contact})`);
    const url = new URL(input);
    if (paused) {
      assert.equal(url.origin, "https://prices.openfoodfacts.org");
      return new Response(null, { status: 429, headers: { "Retry-After": "30" } });
    }
    let data: unknown;
    if (url.origin === "https://world.openfoodfacts.org" && url.pathname === `/api/v3/product/${barcode}`) {
      data = { status: "success", product: { code: barcode, product_name: "Synthetic offline example" } };
    } else {
      assert.equal(url.origin, "https://prices.openfoodfacts.org");
      switch (url.pathname) {
        case "/api/v1/prices": data = { items: [price], page: 1, pages: 1, size: 1, total: 1 }; break;
        case "/api/v1/prices/12": data = price; break;
        case "/api/v1/proofs/9": data = proof; break;
        default: throw new Error("Unexpected fixture route; no network fallback exists");
      }
    }
    return Response.json(data);
  };
  const app = createGroceryApp(config, { fetchImpl, now: () => now });
  const client = new Client({ name: "groceries-offline-selftest", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(LOCAL_ENDPOINT), {
    fetch: async (input, init) => app.request(new Request(input, init)),
  });
  async function check(name: string, run: () => Promise<void>) {
    log(`CHECK ${name}`);
    await run();
    log(`OK ${name}`);
  }
  try {
    await check("local health and Host/Origin boundaries", async () => {
      assert.equal((await app.request("http://127.0.0.1:8796/health")).status, 200);
      assert.equal((await app.request("http://outside.invalid/health")).status, 403);
      assert.equal((await app.request(LOCAL_ENDPOINT, { headers: { Origin: "https://outside.invalid" } })).status, 403);
      assert.equal(providerCalls, 0);
    });
    await check("SDK initialize and four read-only tools", async () => {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name), ["get_product", "search_observed_prices", "get_observed_price", "get_price_proof"]);
      assert.ok(tools.every((tool) => tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint === false));
      assert.equal(providerCalls, 0);
    });
    await check("all four tools, attribution, unknowns and privacy projection", async () => {
      const cases = [
        { name: "get_product", arguments: { barcode }, expected: { status: "found", product: { barcode, allergens: null } } },
        { name: "search_observed_prices", arguments: { country: "GB", limit: 1 }, expected: { status: "ok", observations: [{ amount: 0, currency: null, observedOn: null, unit: null }] } },
        { name: "get_observed_price", arguments: { country: "GB", id: 12 }, expected: { status: "found", observation: { amount: 0, currency: null } } },
        { name: "get_price_proof", arguments: { country: "GB", id: 9 }, expected: { status: "found", proof: { id: 9, observedOn: null } } },
      ];
      for (const { name, arguments: args, expected } of cases) {
        now += 5000; // Advance injected time, never wait or weaken the real provider budgets.
        const result = await client.callTool({ name, arguments: args });
        assert.notEqual(result.isError, true);
        assert.partialDeepStrictEqual(result.structuredContent, expected);
        assert.partialDeepStrictEqual(result.structuredContent, { attribution: { facts: { databaseLicense: "ODbL-1.0" }, prices: { databaseLicense: "ODbL-1.0" } } });
        assert.ok(result.structuredContent && typeof result.structuredContent === "object" && "caveat" in result.structuredContent && typeof result.structuredContent.caveat === "string");
        assert.doesNotMatch(JSON.stringify(result), /excluded-owner|excluded-image|receipt_price_total/);
      }
      assert.equal(providerCalls, 4);
    });
    await check("input rejection and shared provider spacing without extra calls", async () => {
      const bad = await client.callTool({ name: "get_product", arguments: { barcode, url: "https://outside.invalid" } });
      assert.equal(bad.isError, true);
      const limited = await client.callTool({ name: "search_observed_prices", arguments: { country: "GB", limit: 1 } });
      assert.equal(limited.isError, true);
      assert.partialDeepStrictEqual(limited.structuredContent, { error: { code: "rate_limited" } });
      assert.equal(providerCalls, 4);
    });
    await check("Retry-After blocks all price tools without retries", async () => {
      now += 5000;
      paused = true;
      const limited = await client.callTool({ name: "get_price_proof", arguments: { country: "GB", id: 9 } });
      assert.equal(limited.isError, true);
      assert.partialDeepStrictEqual(limited.structuredContent, { error: { code: "rate_limited", retryAfterSeconds: 30 } });
      now += 1001;
      const blocked = await client.callTool({ name: "get_observed_price", arguments: { country: "GB", id: 12 } });
      assert.equal(blocked.isError, true);
      assert.partialDeepStrictEqual(blocked.structuredContent, { error: { code: "rate_limited", retryAfterSeconds: 29 } });
      assert.equal(providerCalls, 5);
    });
  } finally {
    await client.close();
  }
  log("PASS offline self-test: 5 fixture GETs; no listener or public requests. Real identity, port availability and provider health were not checked.");
}
