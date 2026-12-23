export const config = { appName: "mcpfs-groceries-test", contact: "https://github.com/leostera/mcpfs/issues" };
export const json = (data: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(data), {
  ...init, headers: { "Content-Type": "application/json", ...init.headers },
});
export const product = {
  status: "success", result: { id: "product_found" },
  product: { code: "3017620422003", product_name: "Example", allergens_tags: ["en:milk"],
    nutriments: { sugars_100g: 56.3, sugars_unit: "g" }, nutrition_data_per: "100g", last_modified_t: 1735689600 },
};
export const price = {
  id: 12, product_code: "3017620422003", price: 2.39, currency: "EUR", date: "2026-12-01",
  price_per: "UNIT", price_is_discounted: true, price_without_discount: 2.99, discount_type: "LOYALTY_PROGRAM",
  source: "API", owner: "never-return-this", owner_comment: "private-comment",
  location: { id: 4, osm_name: "Example market", osm_address_country_code: "FR", osm_address_city: "Paris", osm_lat: 1 },
  proof_id: 9, proof: { id: 9, type: "RECEIPT", date: "2026-12-01", source: "API", file_path: "private.jpg", owner: "person", receipt_price_total: 123 },
};
export const page = (items: unknown[] = [price]) => ({ items, page: 1, pages: 1, size: 10, total: items.length });
