import { describe, expect, it } from "vitest";
import {
  effectiveServerStatus,
  formatCardConnectionsBadge,
  formatServerStatusBadge,
} from "../../web/server-status";

describe("web server-status derivation and badges", () => {
  it("offers API-key repair instead of OAuth for a keyless profile or a rejected key", () => {
    const curated = { id: "kagi", auth: "bearer" } as const;
    const keyless = { status: "ready", kind: "mcp", hasHeaders: false } as const;
    const rejected = { ...keyless, status: "needs_sign_in", hasHeaders: true } as const;
    expect(effectiveServerStatus(keyless, curated)).toBe("needs_api_key");
    expect(effectiveServerStatus({ ...rejected, curated })).toBe("needs_api_key");
    expect(formatCardConnectionsBadge([keyless, rejected], curated)).toEqual({
      badge: { text: "API key needed", tone: "warn" }, allReady: false,
    });
    expect(effectiveServerStatus({ ...keyless, hasHeaders: true }, curated)).toBe("ready");
    expect(effectiveServerStatus({ ...keyless, hasOAuth: true }, curated)).toBe("ready");
    expect(effectiveServerStatus({ ...rejected, hasOAuthConfig: true }, curated)).toBe("needs_sign_in");
  });

  it("never shows Connected for a curated OAuth MCP server without a grant", () => {
    const staleGoogleMaps = {
      status: "ready" as const,
      kind: "mcp" as const,
      hasHeaders: false,
      hasOAuth: false,
    };

    const status = effectiveServerStatus(staleGoogleMaps, { auth: "oauth" });
    expect(status).toBe("needs_sign_in");
    expect(formatServerStatusBadge(status)).toEqual({
      text: "Sign in needed",
      tone: "warn",
    });
    expect(formatCardConnectionsBadge([staleGoogleMaps], { auth: "oauth" })).toEqual({
      badge: { text: "Sign in needed", tone: "warn" },
      allReady: false,
    });
  });

  it("shows Connected for an OAuth server once it has a stored grant", () => {
    const signedInGoogleMaps = {
      status: "ready" as const,
      kind: "mcp" as const,
      hasHeaders: false,
      hasOAuth: true,
    };

    const status = effectiveServerStatus(signedInGoogleMaps, { auth: "oauth" });
    expect(status).toBe("ready");
    expect(formatServerStatusBadge(status)).toEqual({
      text: "Connected",
      tone: "ok",
    });
    expect(formatCardConnectionsBadge([signedInGoogleMaps], { auth: "oauth" })).toEqual({
      badge: { text: "Connected", tone: "ok" },
      allReady: true,
    });
  });

  it("preserves needs_client and error states and keeps non-OAuth / static-header servers Connected", () => {
    expect(
      effectiveServerStatus(
        { status: "needs_client", kind: "mcp", hasHeaders: false, hasOAuth: false },
        { auth: "oauth" },
      ),
    ).toBe("needs_client");
    expect(formatServerStatusBadge("needs_client")).toEqual({
      text: "Needs OAuth client",
      tone: "warn",
    });

    expect(
      effectiveServerStatus(
        { status: "ready", kind: "mcp", hasHeaders: false, hasOAuth: false },
        { auth: "instant" },
      ),
    ).toBe("ready");
    expect(
      effectiveServerStatus(
        { status: "ready", kind: "mcp", hasHeaders: true, hasOAuth: false },
        { auth: "oauth" },
      ),
    ).toBe("ready");
    expect(
      effectiveServerStatus({
        status: "ready",
        kind: "oauth_api",
        hasHeaders: false,
        hasOAuth: false,
      }),
    ).toBe("needs_sign_in");
  });
});
