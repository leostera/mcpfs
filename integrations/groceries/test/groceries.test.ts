import { describe, expect, it, vi } from "vitest";
import { COUNTRY_CODES, GroceryService } from "../src/groceries.ts";
import { GroceryProviderClient } from "../src/provider.ts";
import { config, json, page, price, product } from "./fixtures.ts";

function setup(data: unknown) {
  const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => json(data));
  const service = new GroceryService(new GroceryProviderClient(config, { fetchImpl }));
  return { service, fetchImpl };
}

describe("grocery domain boundaries", () => {
  it("returns facts, source, licensing, units and allergy caveats without invented availability", async () => {
    const { service } = setup(product);
    const result = await service.getProduct({ barcode: "3017620422003" });
    expect(result).toMatchObject({ status: "found", product: { name: "Example", allergens: ["en:milk"], nutritionDataPer: "100g", quantity: null }, attribution: { facts: { databaseLicense: "ODbL-1.0" } } });
    expect(result.caveat).toContain("not evidence of absence");
    expect(JSON.stringify(result)).not.toContain('"stock"');
  });

  it.each(["US", "NO", "CH", "IS", "UK", "EU", "", "gb"])("rejects non-GB/EU27 scope %s before fetch", async (country) => {
    const { service, fetchImpl } = setup(page());
    await expect(service.searchObservedPrices({ country })).rejects.toThrow();
    await expect(service.getObservedPrice({ country, id: 1 })).rejects.toThrow();
    await expect(service.getPriceProof({ country, id: 1 })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses the supported items pagination, exact country filter, bounded dates and no forwarded unknown fields", async () => {
    expect(COUNTRY_CODES).toHaveLength(28);
    const { service, fetchImpl } = setup(page());
    const result = await service.searchObservedPrices({ country: "FR", barcode: "3017620422003", observedAfter: "2026-01-01", observedBefore: "2026-12-23", limit: 10 });
    const url = new URL(fetchImpl.mock.calls[0]![0]);
    expect(url.pathname).toBe("/api/v1/prices");
    expect(Object.fromEntries(url.searchParams)).toEqual({ location__osm_address_country_code: "fr", product_code: "3017620422003", date__gte: "2026-01-01", date__lte: "2026-12-23", page: "1", size: "10", kind: "COMMUNITY", order_by: "-date,-id" });
    expect(result.observations[0]).toMatchObject({ observedOn: "2026-12-01", amount: 2.39, currency: "EUR", unit: "UNIT", discount: { isDiscounted: true, type: "LOYALTY_PROGRAM", regularAmount: 2.99 }, proof: { id: 9 }, location: { country: "FR" } });
    expect(result.caveat).toContain("not live stock");
  });

  it.each([
    { country: "FR", url: "https://evil.test" }, { country: "FR", method: "POST" },
    { country: "FR", observedAfter: "2026-02-30" }, { country: "FR", observedAfter: "2026-12-02", observedBefore: "2026-12-01" },
    { country: "FR", limit: 21 }, { country: "FR", page: 101 }, { country: "FR", barcode: "123" },
  ])("rejects malformed inputs without a provider call: %j", async (input) => {
    const { service, fetchImpl } = setup(page());
    await expect(service.searchObservedPrices(input)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("preserves missing dates/currency/units as unknown and zero as zero", async () => {
    const { service } = setup(page([{ ...price, price: 0, currency: null, date: null, price_per: null, price_is_discounted: null }]));
    const result = await service.searchObservedPrices({ country: "FR" });
    expect(result.observations[0]).toMatchObject({ amount: 0, currency: null, observedOn: null, unit: null, discount: { isDiscounted: null } });
  });

  it("does not leak owner/comments, images, receipt totals, OCR or raw upstream extras", async () => {
    const { service } = setup(price);
    const result = await service.getObservedPrice({ country: "FR", id: 12 });
    const text = JSON.stringify(result);
    for (const hidden of ["never-return-this", "private-comment", "private.jpg", "receipt_price_total", "osm_lat", "owner"]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("returns minimal proof metadata without fetching receipt images or owner data", async () => {
    const { service, fetchImpl } = setup({ ...price.proof, location: price.location, predictions: [{ text: "PII" }], receipt_price_total: 123 });
    const result = await service.getPriceProof({ country: "FR", id: 9 });
    expect(result).toMatchObject({ status: "found", proof: { id: 9, type: "RECEIPT", country: "FR", sourceUrl: "https://prices.openfoodfacts.org/api/v1/proofs/9" } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain("private.jpg");
    expect(JSON.stringify(result)).not.toContain('"predictions"');
  });

  it("checks country on details/proofs and suppresses unknown/out-of-scope observations", async () => {
    for (const [country, status] of [[null, "unknown_country"], ["US", "outside_requested_country"], ["GB", "outside_requested_country"]] as const) {
      const { service } = setup({ ...price, location: { osm_address_country_code: country } });
      const result = await service.getObservedPrice({ country: "FR", id: 12 });
      expect(result.status).toBe(status);
      expect(result).not.toHaveProperty("observation");
      const proof = setup({ ...price.proof, location: { osm_address_country_code: country } });
      expect((await proof.service.getPriceProof({ country: "FR", id: 9 })).status).toBe(status);
    }
  });

  it("independently filters missing or wrong upstream countries on search", async () => {
    const { service } = setup(page([price, { ...price, id: 13, location: null }, { ...price, id: 14, location: { osm_address_country_code: "US" } }]));
    const result = await service.searchObservedPrices({ country: "FR" });
    expect(result.observations).toHaveLength(1);
    expect(result.excludedUnknownOrOtherCountry).toBe(2);
  });

  it.each([
    { data: { ...page(), page: 2 }, input: { country: "FR" } },
    { data: { ...page(), size: 20 }, input: { country: "FR" } },
    { data: { ...page([price, price]), size: 1 }, input: { country: "FR", limit: 1 } },
    { data: page(), input: { country: "FR", barcode: "12345678" } },
    { data: page(), input: { country: "FR", observedAfter: "2026-12-02" } },
    { data: page(), input: { country: "FR", observedBefore: "2026-11-30" } },
    { data: page([{ ...price, date: null }]), input: { country: "FR", observedAfter: "2026-01-01" } },
  ])("rejects upstream responses that ignore explicit search constraints: %j", async ({ data, input }) => {
    const { service } = setup(data);
    await expect(service.searchObservedPrices(input)).rejects.toMatchObject({ code: "invalid_upstream" });
  });

  it("does not attach an inconsistent proof to an observation", async () => {
    await expect(setup({ ...price, proof_id: 10 }).service.getObservedPrice({ country: "FR", id: 12 }))
      .rejects.toMatchObject({ code: "invalid_upstream" });
  });

  it("honestly distinguishes product failure, not-found and schema mismatch", async () => {
    expect((await setup({ status: "failure", result: { id: "product_not_found" } }).service.getProduct({ barcode: "3017620422003" })).status).toBe("not_found");
    for (const data of [{ status: "failure" }, { ...product, product: undefined }, { ...product, product: { code: "12345678" } }]) {
      await expect(setup(data).service.getProduct({ barcode: "3017620422003" })).rejects.toThrow();
    }
    await expect(setup({ results: [], count: 0 }).service.searchObservedPrices({ country: "GB" })).rejects.toMatchObject({ code: "invalid_upstream" });
    await expect(setup({ ...price, id: 13 }).service.getObservedPrice({ country: "FR", id: 12 })).rejects.toMatchObject({ code: "invalid_upstream" });
  });
});
