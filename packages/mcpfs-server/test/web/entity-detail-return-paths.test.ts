import { describe, expect, it } from "vitest";
import { sanitizeWebReturnTo } from "../../src/account/web-auth";
import { sanitizeBatchReturnTo } from "../../src/account/oauth-app-connect";

describe("detail page authentication return paths", () => {
  it("preserves local entity deep links after sign-in or a batch connection", () => {
    for (const path of ["/mcp_servers/my%20server", "/oauth_apps/app%2Bid", "/skills/my-skill", "/workspaces/my-workspace", "/w/my-workspace"]) {
      expect(sanitizeWebReturnTo(path)).toBe(path);
      expect(sanitizeBatchReturnTo(`${path}?old=1`)).toBe(path);
    }
  });
  it("still rejects external and control-character return paths", () => {
    for (const path of ["//evil.test/mcp_servers", "https://evil.test/oauth_apps/x", "/mcp_servers\\evil", "/oauth_apps\nlocation:evil"]) {
      expect(sanitizeWebReturnTo(path)).toBeNull();
      expect(sanitizeBatchReturnTo(path)).toBe("/oauth_apps");
    }
  });
});
