import { Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { ATTRIBUTION, FACTS_CAVEAT, GroceryService, PriceInputSchema, PRICES_CAVEAT, ProductInputSchema, SearchInputSchema } from "./groceries.ts";
import { GroceryError, GroceryProviderClient, type FetchLike, type GroceryConfig } from "./provider.ts";

export interface AppOptions {
  fetchImpl?: FetchLike;
  now?: () => number;
  allowedHosts?: readonly string[];
}

/** Instantiate ONCE per local process/isolate so the upstream budgets span all MCP requests. */
export function createGroceryApp(config: GroceryConfig, options: AppOptions = {}) {
  const provider = new GroceryProviderClient(config, options);
  const service = new GroceryService(provider);
  const app = new Hono();
  const allowedHosts = new Set(options.allowedHosts ?? ["127.0.0.1:8796", "localhost:8796", "[::1]:8796"]);

  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    const host = c.req.header("Host") ?? url.host;
    // No permissive CORS. Local unauthenticated service must resist browser/DNS rebinding access.
    if (!allowedHosts.has(url.host) || !allowedHosts.has(host) || host !== url.host) {
      return c.json({ error: "Host not allowed" }, 403);
    }
    const origin = c.req.header("Origin");
    if (origin && origin !== url.origin) return c.json({ error: "Origin not allowed" }, 403);
    await next();
  });

  app.get("/health", (c) => c.json({ status: "ok", scope: "local read-only groceries; no stock/checkout" }));
  app.all("/mcp", async (c) => {
    // This stateless adapter has no server-initiated SSE stream or session to delete.
    if (c.req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const server = createMcpServer(service);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: 16_384,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close();
    }
  });
  app.onError((_error, c) => c.json({ error: "Internal integration error" }, 500));
  return app;
}

function createMcpServer(service: GroceryService): McpServer {
  const server = new McpServer({ name: "mcpfs-groceries", version: "0.1.0" }, { maxToolInputElements: 64 });
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

  function register(name: string, description: string, schema: z.ZodObject, run: (raw: unknown) => Promise<unknown>) {
    server.registerTool(name, { description, inputSchema: schema, annotations }, async (input) => {
      try {
        const data = await run(input);
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data as Record<string, unknown> };
      } catch (error) {
        const detail = error instanceof GroceryError
          ? { code: error.code, message: error.message, ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}) }
          : { code: "integration_error", message: "Integration could not complete the request" };
        const result = { status: "error", error: detail, attribution: ATTRIBUTION, caveat: `${FACTS_CAVEAT} ${PRICES_CAVEAT}` };
        return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
      }
    });
  }

  register("get_product", `Get volunteer barcode/product/nutrition facts. ${FACTS_CAVEAT}`, ProductInputSchema, (input) => service.getProduct(input));
  register("search_observed_prices", `Search one page of crowd-observed prices in GB or an EU27 country, optionally by barcode and observation dates. ${PRICES_CAVEAT}`, SearchInputSchema, (input) => service.searchObservedPrices(input));
  register("get_observed_price", `Get one observed price by ID, only if its documented country matches the requested GB/EU27 country. ${PRICES_CAVEAT}`, PriceInputSchema, (input) => service.getObservedPrice(input));
  register("get_price_proof", "Get minimal public proof metadata by ID and GB/EU27 country. Does not fetch images, receipts, OCR or owner details. Public source metadata may contain personal data; do not automatically fetch or republish.", PriceInputSchema, (input) => service.getPriceProof(input));
  return server;
}
