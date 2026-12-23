import { expect, it } from "vitest";
import { serializeCatalogForClient } from "../src/account/catalog/apps-catalog.js";

it("keeps Google Maps discoverable with OAuth and a leading preview readiness warning", () => {
  expect(serializeCatalogForClient().find((entry) => entry.id === "google-maps")).toMatchObject({
    auth: "oauth",
    url: "https://mapstools.googleapis.com/mcp",
    description: "Unverified preview: review OAuth setup, attribution preservation, and retention policy before connecting.",
  });
});
