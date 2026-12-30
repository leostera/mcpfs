import { describe, expect, it } from "vitest";
import { sanitizeWebReturnTo } from "../../src/account/web-auth";
import { sanitizeBatchReturnTo } from "../../src/account/oauth-app-connect";
import { normalizeServerReturnTo, parseServerUpsertInput } from "../../src/types";

describe("detail page authentication return paths", () => {
  it("preserves local entity deep links after sign-in or a batch connection", () => {
    for (const path of ["/mcp_servers/my%20server", "/oauth_apps/app%2Bid", "/skills/my-skill", "/workspaces/my-workspace", "/w/my-workspace"]) {
      expect(sanitizeWebReturnTo(path)).toBe(path);
      expect(sanitizeBatchReturnTo(`${path}?old=1`)).toBe(path);
    }
  });
  it("retains opaque MCP detail identities when parsing connection requests", () => {
    for (const returnTo of ["/mcp_servers", "/mcp_servers/server%3Awork", "/mcp_servers/connector%3Agmail"]) {
      expect(normalizeServerReturnTo(returnTo)).toBe(returnTo);
      expect(parseServerUpsertInput("fixture", { url: "https://fixture.invalid/mcp", returnTo }).returnTo).toBe(returnTo);
    }
    expect(normalizeServerReturnTo("/apps")).toBe("/mcp_servers");
    for (const value of [null, "/skills/my-skill", "/mcp_servers/a/b", "/mcp_servers/a?next=1", "/mcp_servers/a#fragment", "/mcp_servers/has space", "/mcp_servers/has\\backslash"]) {
      expect(normalizeServerReturnTo(value)).toBeUndefined();
    }
  });

  it("still rejects external and control-character return paths", () => {
    for (const path of ["//evil.test/mcp_servers", "https://evil.test/oauth_apps/x", "/mcp_servers\\evil", "/oauth_apps\nlocation:evil"]) {
      expect(sanitizeWebReturnTo(path)).toBeNull();
      expect(sanitizeBatchReturnTo(path)).toBe("/oauth_apps");
    }
  });
});
