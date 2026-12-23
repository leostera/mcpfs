import { GroceryService } from "../src/groceries.ts";
import { GroceryProviderClient } from "../src/provider.ts";

// Opt-in, three anonymous GETs, no automatic retries or writes. Uses the actual adapter.
const service = new GroceryService(new GroceryProviderClient({
  appName: process.env.GROCERY_APP_NAME ?? "",
  contact: process.env.GROCERY_CONTACT ?? "",
}));
const product = await service.getProduct({ barcode: "3017620422003" });
console.info(JSON.stringify({ provider: "Open Food Facts", status: product.status }));
for (const country of ["GB", "FR"] as const) {
  const result = await service.searchObservedPrices({ country, limit: 1, observedAfter: "2026-11-01", observedBefore: "2026-12-23" });
  console.info(JSON.stringify({ provider: "Open Prices", country, upstreamTotal: result.upstreamTotal,
    sample: result.observations.map(({ id, observedOn, currency, location, sourceUrl }) => ({ id, observedOn, currency, country: location.country, sourceUrl })),
    caveat: "One bounded observation query is not a measurement of comprehensive country/chain coverage." }));
  if (country === "GB") await new Promise((resolve) => setTimeout(resolve, 1100));
}
