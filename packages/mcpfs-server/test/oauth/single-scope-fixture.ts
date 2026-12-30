import { vi } from "vitest";
import * as templates from "../../src/connectors/templates";

export const readScope = "https://www.googleapis.com/auth/gmail.readonly";

/** Exercise single-scope consent independently of the production preset catalog. */
export function useSingleScopeFixture() {
  const find = templates.findConnectorTemplate;
  const gmail = find("gmail");
  if (!gmail?.oauth) throw new Error("Missing Gmail fixture base");
  const fixture = { ...gmail, access: "read" as const, id: "fixture-mail", oauth: { ...gmail.oauth, scopes: [readScope] } };
  vi.spyOn(templates, "findConnectorTemplate").mockImplementation(id => id === fixture.id ? fixture : find(id));
  return fixture;
}
