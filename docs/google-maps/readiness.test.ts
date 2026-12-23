import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { McpHttpClient, type FetchLike } from "../../packages/mcpfs-server/src/mcp-client.ts";
import { projectCodeMode } from "../../packages/mcpfs-server/src/projection/projector.ts";
import setup from "./setup.example.json";

const endpoint = "https://mapstools.googleapis.com/mcp";
const syntheticKey = "synthetic-offline-only";
// Fabricated content: no actual Google response, place identifier or credential.
const toolResult = {
  content: [{ type: "text", text: "Synthetic route. Source: Google Maps (synthetic fixture)." }],
  structuredContent: {
    routes: [{
      duration: "120s",
      attribution: { title: "Google Maps", url: "https://maps.google.com/" },
    }],
  },
};

type Request = { method: string; id?: number; params?: Record<string, unknown> };

function fakeUpstream(format: "json" | "sse", headers: Headers[]): FetchLike {
  return async (url, init) => {
    expect(String(url)).toBe(endpoint);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    headers.push(new Headers(init?.headers));
    const request = JSON.parse(String(init?.body)) as Request;
    if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
    expect(["initialize", "tools/call"]).toContain(request.method);
    const result = request.method === "initialize"
      ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "synthetic", version: "0" } }
      : toolResult;
    if (request.method === "tools/call") {
      expect(request.params).toEqual({
        name: setup.routeExample.tool,
        arguments: setup.routeExample.arguments,
      });
    }
    const payload = JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
    return new Response(format === "json" ? payload : `event: message\ndata: ${payload}\n\n`, {
      headers: {
        "Content-Type": format === "json" ? "application/json" : "text/event-stream",
        "Mcp-Session-Id": "synthetic-session",
      },
    });
  };
}

describe("inert Maps readiness contract", () => {
  test("cannot be mistaken for an enabled runtime/spending policy", () => {
    expect(setup.kind).toBe("documentation-only-not-importable");
    expect(setup.enabled).toBe(false);
    expect(setup.readiness).toStartWith("blocked-");
    expect(setup.catalogCandidate.published).toBe(false);
    expect(setup.connection.url).toBe(endpoint);
    expect(setup.connection.transport).toBe("streamable-http");
    expect(setup.connection.headers).toEqual({ "X-Goog-Api-Key": "${GOOGLE_MAPS_API_KEY}" });
    expect(setup.oauthAlternative.accessToken).toBe("${GOOGLE_MAPS_ACCESS_TOKEN}");
    expect(setup.oauthAlternative.scope).toBe("https://www.googleapis.com/auth/maps-platform.mapstools");
    expect(setup.oauthAlternative.automaticSignInVerified).toBe(false);
    expect(setup.policy).toEqual({
      automaticResultFileCaching: false,
      preserveContentAndStructuredContent: true,
      preserveAttributionAndSourceLinks: true,
      modelTrainingAllowed: false,
      liveTrafficProOptIn: false,
      enforcedByRuntime: false,
    });
  });

  test("default route is explicitly non-live; paid traffic option is disabled", () => {
    expect(setup.routeExample.arguments.routing_preference).toBe("ROUTING_PREFERENCE_TRAFFIC_UNAWARE");
    expect(setup.liveTrafficProOption).toEqual({
      enabled: false,
      requiresExplicitPaidConsent: true,
      routing_preference: "ROUTING_PREFERENCE_TRAFFIC_AWARE_OPTIMAL",
    });
  });

  test("shell expands the documented placeholder into stdin, not argv", () => {
    const result = Bun.spawnSync(["/bin/sh", "-c", `
      mcpfs() {
        [ "$*" = "add google-maps https://mapstools.googleapis.com/mcp --header-stdin" ] || exit 1
        IFS= read -r header
        [ "$header" = 'X-Goog-Api-Key=synthetic-offline-only' ] || exit 2
      }
      : "\${GOOGLE_MAPS_API_KEY:?Set privately outside this example}"
      printf 'X-Goog-Api-Key=%s\\n' "$GOOGLE_MAPS_API_KEY" |
        mcpfs add google-maps https://mapstools.googleapis.com/mcp --header-stdin
    `], { env: { GOOGLE_MAPS_API_KEY: syntheticKey }, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.byteLength).toBe(0);
    expect(result.stderr.byteLength).toBe(0);
  });
});

describe("native MCP transport (in-memory fetch only)", () => {
  for (const format of ["json", "sse"] as const) {
    test(`${format}: forwards API-key header and retains both attribution channels`, async () => {
      const headers: Headers[] = [];
      const client = new McpHttpClient(endpoint, { "X-Goog-Api-Key": syntheticKey }, fakeUpstream(format, headers));
      const result = await client.callTool(setup.routeExample.tool, setup.routeExample.arguments);
      expect(result).toEqual(toolResult);
      expect(headers).toHaveLength(3);
      for (const header of headers) {
        expect(header.get("X-Goog-Api-Key")).toBe(syntheticKey);
        expect(header.get("Accept")).toBe("application/json, text/event-stream");
      }
      expect(headers[2]?.get("Mcp-Session-Id")).toBe("synthetic-session");
    });
  }

  test("rejects a cross-origin redirect before forwarding headers", async () => {
    let requests = 0;
    const client = new McpHttpClient(endpoint, { "X-Goog-Api-Key": syntheticKey }, async (url) => {
      requests++;
      expect(String(url)).toBe(endpoint);
      return new Response(null, { status: 307, headers: { Location: "https://other.example/mcp" } });
    });
    await expect(client.callTool("compute_routes", {})).rejects.toThrow(/cross-origin redirect/i);
    expect(requests).toBe(1);
  });

  test("same-origin redirects retain the header without escaping origin", async () => {
    let requests = 0;
    const baseFetch = fakeUpstream("json", []);
    const client = new McpHttpClient(endpoint, { "X-Goog-Api-Key": syntheticKey }, async (url, init) => {
      requests++;
      expect(new URL(String(url)).origin).toBe(new URL(endpoint).origin);
      expect(new Headers(init?.headers).get("X-Goog-Api-Key")).toBe(syntheticKey);
      if (String(url) === endpoint) {
        return new Response(null, { status: 308, headers: { Location: "/redirected-mcp" } });
      }
      return baseFetch(endpoint, init);
    });
    expect(await client.callTool(setup.routeExample.tool, setup.routeExample.arguments)).toEqual(toolResult);
    expect(requests).toBe(6);
  });

  test("normalized raw result is not a byte-for-byte upstream envelope", async () => {
    const baseFetch = fakeUpstream("json", []);
    const client = new McpHttpClient(endpoint, {}, async (url, init) => {
      const response = await baseFetch(url, init);
      if (response.status === 202) return response;
      const payload = await response.json() as { result: Record<string, unknown> };
      payload.result._meta = { syntheticSource: "not-preserved-by-normalization" };
      return Response.json(payload);
    });
    const result = await client.callTool(setup.routeExample.tool, setup.routeExample.arguments);
    expect(result).toEqual(toolResult);
    expect(result).not.toHaveProperty("_meta");
  });
});

test("generated raw helper retains companion content; convenience wrapper does not", async () => {
  const projection = projectCodeMode({ servers: [] });
  const file = projection.files.find((file) => file.path === "client.ts");
  expect(file).toBeDefined();
  // Evaluate real generated code in memory, with lexical fake fetch/env. No files,
  // network, process environment lookup, user credentials or production socket.
  const source = new TextDecoder().decode(file!.content)
    .replaceAll("process.env.MCPFS_URL", '"https://mcpfs.example"')
    .replaceAll("process.env.MCPFS_TOKEN", '"synthetic-offline-only"');
  const injected = `const fetch = async () => Response.json(${JSON.stringify(toolResult)});\n${source}`;
  const javascript = new Bun.Transpiler({ loader: "ts" }).transformSync(injected);
  const client = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`);
  expect(await client.callMCPToolRaw("google-maps", "compute_routes", {})).toEqual(toolResult);
  expect(await client.callMCPTool("google-maps", "compute_routes", {})).toEqual(toolResult.structuredContent);
});

test("documentation keeps connection and retention claims blocked", () => {
  const readme = readFileSync(new URL("./README.md", import.meta.url), "utf8");
  expect(readme).toContain("**Blocked:");
  expect(readme).toContain("error_summary");
  expect(readme).toContain("not blanket");
  expect(readme).toContain("billing account address");
  expect(readme).toContain("not actions performed here");
});
