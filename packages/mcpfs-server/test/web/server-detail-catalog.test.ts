import { describe, expect, it } from "vitest";
import { CURATED_MCP_APPS, queryCatalogPage } from "../../src/account/catalog/apps-catalog";

describe("catalog queries for cold server detail links", () => {
  it("can find every real catalog ID through the existing catalog API search", () => {
    for (const entry of CURATED_MCP_APPS) {
      let offset = 0;
      let found = false;
      for (;;) {
        const page = queryCatalogPage({ category: "all", q: entry.id, offset, limit: 24 });
        found = page.items.some((item) => item.id === entry.id);
        if (found || !page.hasMore || page.items.length === 0) break;
        offset += page.items.length;
      }
      expect(found, entry.id).toBe(true);
    }
  });
});
