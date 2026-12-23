import { z } from "zod";
import { GroceryError, GroceryProviderClient } from "./provider.ts";

export const COUNTRY_CODES = [
  "GB", "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU",
  "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
] as const;
export const CountrySchema = z.enum(COUNTRY_CODES);
const BarcodeSchema = z.string().regex(/^(?:\d{8}|\d{12,14})$/, "Use an 8, 12, 13 or 14 digit barcode; preserve leading zeros");
const IdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const DateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((date) => {
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}, "Use a real ISO calendar date");

export const ProductInputSchema = z.object({ barcode: BarcodeSchema }).strict();
export const PriceInputSchema = z.object({ country: CountrySchema, id: IdSchema }).strict();
export const SearchInputSchema = z.object({
  country: CountrySchema,
  barcode: BarcodeSchema.optional(),
  observedAfter: DateSchema.optional(),
  observedBefore: DateSchema.optional(),
  page: z.number().int().min(1).max(100).default(1),
  limit: z.number().int().min(1).max(20).default(10),
}).strict().refine((input) => !input.observedAfter || !input.observedBefore || input.observedAfter <= input.observedBefore,
  "observedAfter must not be later than observedBefore");

export const ATTRIBUTION = {
  facts: { name: "Open Food Facts", url: "https://world.openfoodfacts.org", databaseLicense: "ODbL-1.0", contentsLicense: "DbCL-1.0" },
  prices: { name: "Open Prices / Open Food Facts", url: "https://prices.openfoodfacts.org", databaseLicense: "ODbL-1.0" },
  licenseUrl: "https://opendatacommons.org/licenses/odbl/1-0/",
  reuse: "Attribute the sources. ODbL share-alike/database-combination obligations may apply; do not combine data you cannot legally release under the required terms.",
};
export const FACTS_CAVEAT = "Volunteer product data may be incomplete, inaccurate or outdated. Verify packaging; missing allergen information is not evidence of absence. Not medical advice or a safe basis for allergy decisions. Country tags are not store availability.";
export const PRICES_CAVEAT = "Crowd-observed historical prices, not live stock, current retailer quotes or checkout totals. Observation date, country, currency and unit can be unknown. Coverage and freshness vary; no comprehensive UK/EU coverage is claimed.";
export const PROOF_CAVEAT = "Only minimal public proof metadata is returned, never receipt images, owner identities, receipt totals or OCR. The source link is public upstream metadata and may contain additional personal data; do not automatically fetch or republish it.";

const text = z.string().max(16_384);
const optionalText = text.nullish();
const optionalDate = DateSchema.nullish();
const optionalAmount = z.number().finite().nonnegative().nullish();
const LocationSchema = z.object({
  id: IdSchema.optional(),
  osm_name: optionalText,
  osm_address_city: optionalText,
  osm_address_country_code: z.string().regex(/^[A-Za-z]{2}$/).nullish(),
});
const ProofSchema = z.object({
  id: IdSchema,
  type: z.string().max(64),
  date: optionalDate,
  source: optionalText,
});
const PriceSchema = z.object({
  id: IdSchema,
  product_code: optionalText,
  product_name: optionalText,
  category_tag: optionalText,
  product: z.object({ product_name: optionalText, quantity: optionalText }).nullish(),
  price: optionalAmount,
  currency: z.string().regex(/^(?:[A-Z]{3})?$/).nullish(),
  date: optionalDate,
  price_per: z.string().max(64).nullish(),
  price_is_discounted: z.boolean().nullish(),
  price_without_discount: optionalAmount,
  discount_type: z.string().max(64).nullish(),
  source: optionalText,
  location: LocationSchema.nullish(),
  proof_id: IdSchema.nullish(),
  proof: ProofSchema.nullish(),
});
const PriceListSchema = z.object({
  items: z.array(PriceSchema).max(20),
  page: z.number().int().min(1),
  pages: z.number().int().min(0),
  size: z.number().int().min(1).max(20),
  total: z.number().int().min(0),
});
const ProofDetailSchema = ProofSchema.extend({ location: LocationSchema.nullish() });
const ProductSchema = z.object({
  code: BarcodeSchema,
  product_name: optionalText,
  brands: optionalText,
  quantity: optionalText,
  ingredients_text: optionalText,
  allergens_tags: z.array(z.string().max(256)).max(256).nullish(),
  traces_tags: z.array(z.string().max(256)).max(256).nullish(),
  countries_tags: z.array(z.string().max(256)).max(256).nullish(),
  nutriments: z.record(z.string().max(128), z.union([z.number().finite(), z.string().max(256), z.null()])).nullish(),
  nutrition_data_per: optionalText,
  serving_size: optionalText,
  last_modified_t: z.number().int().min(0).max(253402300799).nullish(),
});
const ProductEnvelopeSchema = z.object({
  status: z.enum(["success", "success_with_warnings", "success_with_errors", "failure"]),
  product: ProductSchema.optional(),
  result: z.object({ id: z.string() }).optional(),
});

function parseUpstream<S extends z.ZodType>(schema: S, raw: unknown): z.infer<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new GroceryError("invalid_upstream", "Provider response did not match the documented schema");
  return parsed.data;
}

function countryOf(location: z.infer<typeof LocationSchema> | null | undefined): string | null {
  return location?.osm_address_country_code?.toUpperCase() ?? null;
}

function proofMetadata(proof: z.infer<typeof ProofSchema>) {
  return {
    id: proof.id, type: proof.type, observedOn: proof.date ?? null,
    source: proof.source ?? null,
    sourceUrl: `https://prices.openfoodfacts.org/api/v1/proofs/${proof.id}`,
  };
}

function sameBarcode(left: string, right: string): boolean {
  return left.replace(/^0+/, "") === right.replace(/^0+/, "");
}

function matchesRequestedFilters(price: z.infer<typeof PriceSchema>, input: z.infer<typeof SearchInputSchema>): boolean {
  if (input.barcode && (!price.product_code || !sameBarcode(price.product_code, input.barcode))) return false;
  if (input.observedAfter && (!price.date || price.date < input.observedAfter)) return false;
  if (input.observedBefore && (!price.date || price.date > input.observedBefore)) return false;
  return true;
}

function observation(price: z.infer<typeof PriceSchema>) {
  if (price.proof && price.proof_id && price.proof.id !== price.proof_id) {
    throw new GroceryError("invalid_upstream", "Provider returned inconsistent proof identifiers");
  }
  return {
    id: price.id, barcode: price.product_code ?? null,
    productName: price.product_name ?? price.product?.product_name ?? null,
    packageQuantity: price.product?.quantity ?? null, category: price.category_tag ?? null,
    amount: price.price ?? null, currency: price.currency || null,
    observedOn: price.date ?? null, unit: price.price_per || null,
    discount: { isDiscounted: price.price_is_discounted ?? null, type: price.discount_type || null, regularAmount: price.price_without_discount ?? null },
    location: { id: price.location?.id ?? null, name: price.location?.osm_name ?? null,
      city: price.location?.osm_address_city ?? null, country: countryOf(price.location) },
    source: price.source ?? null,
    sourceUrl: `https://prices.openfoodfacts.org/api/v1/prices/${price.id}`,
    proof: price.proof ? proofMetadata(price.proof) : price.proof_id ? {
      id: price.proof_id, sourceUrl: `https://prices.openfoodfacts.org/api/v1/proofs/${price.proof_id}`,
    } : null,
  };
}

export class GroceryService {
  private readonly provider: GroceryProviderClient;
  constructor(provider: GroceryProviderClient) { this.provider = provider; }

  async getProduct(raw: unknown) {
    const input = ProductInputSchema.parse(raw);
    const response = await this.provider.product(input.barcode);
    const base = { attribution: ATTRIBUTION, caveat: FACTS_CAVEAT };
    if (response === null) return { status: "not_found", ...base };
    const result = parseUpstream(ProductEnvelopeSchema, response);
    if (result.result?.id === "product_not_found") return { status: "not_found", ...base };
    if (result.status !== "success" || !result.product) {
      throw new GroceryError("upstream_error", "Product response was not an unambiguous success");
    }
    const product = result.product;
    // Providers may canonicalize UPCs to EAN-13 by padding zeros; never substitute a different code.
    if (!sameBarcode(product.code, input.barcode)) {
      throw new GroceryError("invalid_upstream", "Provider returned a different barcode");
    }
    return { status: "found", ...base, product: {
      barcode: product.code, name: product.product_name ?? null, brands: product.brands ?? null,
      quantity: product.quantity ?? null, ingredients: product.ingredients_text ?? null,
      allergens: product.allergens_tags ?? null, traces: product.traces_tags ?? null,
      countryTags: product.countries_tags ?? null, nutriments: product.nutriments ?? null,
      nutritionDataPer: product.nutrition_data_per ?? null, servingSize: product.serving_size ?? null,
      lastModified: product.last_modified_t == null ? null : new Date(product.last_modified_t * 1000).toISOString(),
      sourceUrl: `https://world.openfoodfacts.org/product/${product.code}`,
    } };
  }

  async searchObservedPrices(raw: unknown) {
    const input = SearchInputSchema.parse(raw);
    const response = await this.provider.prices({
      location__osm_address_country_code: input.country.toLowerCase(),
      ...(input.barcode ? { product_code: input.barcode } : {}),
      ...(input.observedAfter ? { date__gte: input.observedAfter } : {}),
      ...(input.observedBefore ? { date__lte: input.observedBefore } : {}),
      page: String(input.page), size: String(input.limit), kind: "COMMUNITY", order_by: "-date,-id",
    });
    if (response === null) throw new GroceryError("upstream_error", "Provider price search endpoint was not found");
    const result = parseUpstream(PriceListSchema, response);
    if (result.page !== input.page || result.size !== input.limit || result.items.length > input.limit) {
      throw new GroceryError("invalid_upstream", "Provider did not honor the requested pagination bounds");
    }
    const scoped = result.items.filter((item) => countryOf(item.location) === input.country);
    if (!scoped.every((item) => matchesRequestedFilters(item, input))) {
      throw new GroceryError("invalid_upstream", "Provider did not honor the requested barcode/date filters");
    }
    return {
      status: "ok", country: input.country, observations: scoped.map(observation),
      page: result.page, pages: result.pages, size: result.size, upstreamTotal: result.total,
      excludedUnknownOrOtherCountry: result.items.length - scoped.length,
      attribution: ATTRIBUTION, caveat: PRICES_CAVEAT,
      orderingCaveat: "The upstream sorts by observation date; undated observations may appear first. Use explicit date bounds for dated results. An empty page is not evidence of no product or store availability.",
    };
  }

  async getObservedPrice(raw: unknown) {
    const input = PriceInputSchema.parse(raw);
    const response = await this.provider.price(input.id);
    const base = { attribution: ATTRIBUTION, caveat: PRICES_CAVEAT };
    if (response === null) return { status: "not_found", ...base };
    const price = parseUpstream(PriceSchema, response);
    if (price.id !== input.id) throw new GroceryError("invalid_upstream", "Provider returned a different price ID");
    const country = countryOf(price.location);
    if (!country) return { status: "unknown_country", ...base };
    if (country !== input.country) return { status: "outside_requested_country", ...base };
    return { status: "found", observation: observation(price), ...base };
  }

  async getPriceProof(raw: unknown) {
    const input = PriceInputSchema.parse(raw);
    const response = await this.provider.proof(input.id);
    const base = { attribution: ATTRIBUTION, caveat: PROOF_CAVEAT };
    if (response === null) return { status: "not_found", ...base };
    const proof = parseUpstream(ProofDetailSchema, response);
    if (proof.id !== input.id) throw new GroceryError("invalid_upstream", "Provider returned a different proof ID");
    const country = countryOf(proof.location);
    if (!country) return { status: "unknown_country", ...base };
    if (country !== input.country) return { status: "outside_requested_country", ...base };
    return { status: "found", proof: { ...proofMetadata(proof), country }, ...base };
  }
}
