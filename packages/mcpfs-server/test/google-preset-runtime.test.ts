import { describe, expect, it, vi } from "vitest";
import { parseConnectorConfigJson } from "../src/connectors/config";
import { buildValidatedConnectorConfig, invokeConnectorTool, listConnectorMcpTools, serializeConnectorTemplatesForClient } from "../src/connectors/registry";
import { ConnectorUnauthorizedError } from "../src/connectors/types";

const preset = { kind: "oauth_api", templateId: "gmail" } as const;
const headers = { Authorization: "Bearer synthetic" };
const config = buildValidatedConnectorConfig(preset);
const fixedGrant = { accessToken: "resolved-grant", grantedScopes: config.scopes };
const legacy = {
  ...config, scopes: ["broader scope"], hosts: ["*.googleapis.com"], tokenUrl: "https://example.org/token",
  customTools: [{ name: "custom", description: "Legacy custom action", method: "POST" as const, path: "/foo" }],
};

describe("fixed Google REST presets", () => {
  it("publishes the same named operations it executes, even for pre-existing profiles", async () => {
    const tools = listConnectorMcpTools(legacy).map(t => t.name);
    expect(tools).toContain("get_profile");
    expect(tools).not.toContain("request");
    expect(tools).not.toContain("custom");
    expect(serializeConnectorTemplatesForClient().find(t => t.id === "gmail")).toMatchObject({ access: "read", toolNames: tools, toolsCount: tools.length });
    const fetchImpl = vi.fn();
    for (const toolName of ["request", "custom", "send_message"]) {
      await expect(invokeConnectorTool({ config: legacy, authHeaders: headers, toolName, args: {}, fetchImpl })).rejects.toMatchObject({ status: 404 });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses canonical endpoints and scopes when loading old configs without mutating stored data", () => {
    const stored = JSON.stringify(legacy);
    expect(parseConnectorConfigJson(stored)).toEqual(config);
    for (const overrides of [{ tokenUrl: legacy.tokenUrl }, { hosts: legacy.hosts }, { scopes: legacy.scopes }, { customTools: legacy.customTools }]) {
      expect(() => buildValidatedConnectorConfig({ ...preset, ...overrides })).toThrow(/fixed/);
    }
  });

  it("passes only the OAuth header and does not follow redirects", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const sent = new Headers(init?.headers);
      expect(sent.get("Authorization")).toBe("Bearer resolved-grant");
      expect(sent.has("Other")).toBe(false);
      return new Response(null, { status: 307, headers: { location: config.apiOrigin + "/another-operation" } });
    });
    const input = { config, toolName: "get_profile", args: {}, fetchImpl };
    await expect(invokeConnectorTool({ ...input, authHeaders: headers })).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await invokeConnectorTool({ ...input, fixedGrant, authHeaders: { ...headers, Other: "ignored" } })).toMatchObject({ isError: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, "insufficientPermissions", "denied access"], [403, "rateLimitExceeded", "rate limit"],
    [403, "accessNotConfigured", "not enabled"], [429, "", "rate limit"], [500, "", "HTTP 500"],
  ] as const)("handles HTTP %d %s without echoing provider payloads", async (status, reason, hint) => {
    const result = await invokeConnectorTool({ config, fixedGrant, authHeaders: headers, toolName: "get_profile", args: {},
      fetchImpl: async () => Response.json({ error: { message: "private input", errors: [{ reason }] } }, { status }),
    });
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(hint) }] });
    expect(JSON.stringify(result)).not.toContain("private input");
  });

  it("routes a Google 401 into the existing OAuth recovery path", async () => {
    await expect(invokeConnectorTool({ config, fixedGrant, authHeaders: headers, toolName: "get_profile", args: {},
      fetchImpl: async () => new Response(null, { status: 401 }),
    })).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
  });
});
