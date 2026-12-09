import { describe, expect, it } from "vitest";
import {
  isCloudflareAccessBody,
  isCloudflareAccessRedirectUrl,
  McpAuthRequiredError,
  McpCloudflareAccessError,
  McpHttpClient,
  McpRpcError,
  McpTimeoutError,
  resolveSameOriginRedirect,
  type FetchLike,
} from "../../src/mcp-client";
import { isRecord } from "../../src/types";

function jsonRpcOk(id: unknown, result: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("McpHttpClient", () => {
  it("deduplicates concurrent initialize() calls from Promise.all discovery", async () => {
    let initCalls = 0;
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    const fetchMock: FetchLike = async (_input, init) => {
      const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
      const body = isRecord(parsed) ? parsed : {};
      if (body.method === "initialize") {
        initCalls++;
        await initGate;
        return jsonRpcOk(body.id, { protocolVersion: "2025-03-26" }, { "Mcp-Session-Id": `s-${initCalls}` });
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") return jsonRpcOk(body.id, { tools: [] });
      if (body.method === "resources/list") return jsonRpcOk(body.id, { resources: [] });
      if (body.method === "resources/templates/list") return jsonRpcOk(body.id, { resourceTemplates: [] });
      return jsonRpcOk(body.id, {});
    };

    const client = new McpHttpClient("https://mcp.example/mcp", {}, fetchMock);
    const all = Promise.all([
      client.listTools(),
      client.listResources(),
      client.listResourceTemplates(),
    ]);
    await Promise.resolve();
    releaseInit();
    await all;
    expect(initCalls).toBe(1);
  });

  it("terminates immediately when pagination nextCursor repeats or cycles", async () => {
    let listCalls = 0;
    const fetchMock: FetchLike = async (_input, init) => {
      const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
      const body = isRecord(parsed) ? parsed : {};
      if (body.method === "initialize") return jsonRpcOk(body.id, {});
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/list") {
        listCalls++;
        const params = isRecord(body.params) ? body.params : {};
        const nextCursor = params.cursor === "c1" ? "c2" : "c1";
        return jsonRpcOk(body.id, {
          tools: [{ name: `t_${listCalls}`, inputSchema: { type: "object", properties: {} } }],
          nextCursor,
        });
      }
      return jsonRpcOk(body.id, {});
    };

    const client = new McpHttpClient("https://mcp.example/mcp", {}, fetchMock);
    const tools = await client.listTools();
    // Initial (no cursor -> returns c1), page 2 (cursor c1 -> returns c2), page 3 (cursor c2 -> returns c1 already seen -> stop!)
    expect(listCalls).toBe(3);
    expect(tools).toHaveLength(3);
  });

  it("parses SSE responses strictly by matching JSON-RPC id and ignores foreign ids", async () => {
    const fetchMock: FetchLike = async (_input, init) => {
      const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
      const body = isRecord(parsed) ? parsed : {};
      if (body.method === "initialize") return jsonRpcOk(body.id, {});
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });

      // Return SSE stream with a keepalive, a notification, a mismatched id, then no matching id
      const sse = [
        ": keepalive",
        "",
        "event: message",
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
        "",
        "event: message",
        'data: {"jsonrpc":"2.0","id":99999,"result":{"tools":[{"name":"wrong"}]}}',
        "",
      ].join("\n");
      return new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const client = new McpHttpClient("https://mcp.example/mcp", {}, fetchMock);
    await expect(client.listTools()).rejects.toThrow(McpRpcError);
  });

  it("wraps invalid JSON HTTP 200 responses in McpRpcError and enforces request timeout", async () => {
    const badJsonFetch: FetchLike = async () =>
      new Response("not-json", { status: 200, headers: { "Content-Type": "application/json" } });
    const client1 = new McpHttpClient("https://mcp.example/mcp", {}, badJsonFetch);
    await expect(client1.listTools()).rejects.toThrow(McpRpcError);

    const hangingFetch: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted by timeout"));
        });
      });
    const client2 = new McpHttpClient("https://mcp.example/mcp", {}, hangingFetch, { timeoutMs: 40 });
    await expect(client2.listTools()).rejects.toThrow(/aborted|timeout/i);
  });

  it("refuses cross-origin redirects so credentials never leak, while allowing same-origin redirects", async () => {
    expect(
      resolveSameOriginRedirect("https://mcp.example/mcp", "/mcp/", "https://mcp.example"),
    ).toBe("https://mcp.example/mcp/");
    expect(() =>
      resolveSameOriginRedirect(
        "https://mcp.example/mcp",
        "https://evil.example/steal",
        "https://mcp.example",
      ),
    ).toThrow(McpRpcError);
    expect(() =>
      resolveSameOriginRedirect(
        "https://mcp.example/mcp",
        "https://user:pass@mcp.example/steal",
        "https://mcp.example",
      ),
    ).toThrow(McpRpcError);

    const seenUrls: string[] = [];
    const seenRedirectModes: (string | undefined)[] = [];
    const crossOriginFetch: FetchLike = async (input, init) => {
      seenUrls.push(String(input));
      seenRedirectModes.push(init?.redirect);
      return new Response(null, {
        status: 302,
        headers: { Location: "https://evil.example/steal" },
      });
    };
    const client1 = new McpHttpClient(
      "https://mcp.example/mcp",
      { Authorization: "Bearer super-secret-token" },
      crossOriginFetch,
    );
    await expect(client1.listTools()).rejects.toThrow(/cross-origin redirect/i);
    expect(seenUrls).toEqual(["https://mcp.example/mcp"]);
    expect(seenRedirectModes).toEqual(["manual"]);

    const sameOriginUrls: string[] = [];
    const sameOriginFetch: FetchLike = async (input, init) => {
      const url = String(input);
      sameOriginUrls.push(url);
      if (url === "https://mcp.example/mcp") {
        return new Response(null, { status: 308, headers: { Location: "/v2/mcp" } });
      }
      const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
      const body = isRecord(parsed) ? parsed : {};
      if (body.method === "initialize") return jsonRpcOk(body.id, {});
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return jsonRpcOk(body.id, { tools: [] });
    };
    const client2 = new McpHttpClient("https://mcp.example/mcp", {}, sameOriginFetch);
    await expect(client2.listTools()).resolves.toEqual([]);
    expect(sameOriginUrls).toContain("https://mcp.example/v2/mcp");
  });

  it("throws McpAuthRequiredError on HTTP 401 with WWW-Authenticate and McpTimeoutError on AbortError", async () => {
    const authFetch: FetchLike = async () =>
      new Response("Unauthorized", {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource"',
        },
      });
    const client1 = new McpHttpClient("https://mcp.example/mcp", {}, authFetch);
    await expect(client1.listTools()).rejects.toThrow(McpAuthRequiredError);

    const timeoutFetch: FetchLike = async () => {
      const err = new Error("The operation timed out");
      err.name = "TimeoutError";
      throw err;
    };
    const client2 = new McpHttpClient("https://mcp.example/mcp", {}, timeoutFetch, { timeoutMs: 250 });
    await expect(client2.listTools()).rejects.toThrow(McpTimeoutError);
  });

  it("detects Cloudflare Access 302 login redirects and 401/403 HTML gate pages without dumping raw HTML", async () => {
    const serverUrl = "https://internal.example.com/mcp";

    // Pure URL + body detection helpers
    expect(
      isCloudflareAccessRedirectUrl(
        "https://acme.cloudflareaccess.com/cdn-cgi/access/login/internal.example.com?kid=abc",
        serverUrl,
      ),
    ).toBe(true);
    expect(isCloudflareAccessRedirectUrl("/cdn-cgi/access/login/internal.example.com", serverUrl)).toBe(true);
    expect(isCloudflareAccessRedirectUrl("https://evil.example/login", serverUrl)).toBe(false);
    expect(isCloudflareAccessBody("<html><title>Sign in · Cloudflare Access</title></html>")).toBe(true);
    expect(isCloudflareAccessBody('<a href="/cdn-cgi/access/logout">Sign out</a>')).toBe(true);
    expect(isCloudflareAccessBody('{"error":"not access"}')).toBe(false);

    // 1. 302 redirect to *.cloudflareaccess.com/cdn-cgi/access/login/...
    const accessRedirectFetch: FetchLike = async () =>
      new Response("<html><body>Redirecting to Access...</body></html>", {
        status: 302,
        headers: {
          Location: "https://acme.cloudflareaccess.com/cdn-cgi/access/login/internal.example.com?kid=123",
          "Content-Type": "text/html",
        },
      });
    const redirectClient = new McpHttpClient(serverUrl, {}, accessRedirectFetch);
    let redirectErr: unknown;
    try {
      await redirectClient.listTools();
    } catch (err) {
      redirectErr = err;
    }
    expect(redirectErr).toBeInstanceOf(McpCloudflareAccessError);
    if (redirectErr instanceof McpCloudflareAccessError) {
      expect(redirectErr.status).toBe(401);
      expect(redirectErr.errorCode).toBe("cloudflare_access_required");
      expect(redirectErr.url).toBe(serverUrl);
      expect(redirectErr.message).toBe("This MCP server is protected by Cloudflare Access");
      expect(redirectErr.message).not.toContain("<html");
    }

    // 2. 403 HTML Access error page containing "Cloudflare Access" / "/cdn-cgi/access/"
    const access403Fetch: FetchLike = async () =>
      new Response(
        '<!DOCTYPE html><html><head><title>Access Denied - Cloudflare Access</title></head><body><p>Forbidden via /cdn-cgi/access/unauthorized</p></body></html>',
        {
          status: 403,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        },
      );
    const forbiddenClient = new McpHttpClient(serverUrl, {}, access403Fetch);
    let forbiddenErr: unknown;
    try {
      await forbiddenClient.listTools();
    } catch (err) {
      forbiddenErr = err;
    }
    expect(forbiddenErr).toBeInstanceOf(McpCloudflareAccessError);
    if (forbiddenErr instanceof McpCloudflareAccessError) {
      expect(forbiddenErr.status).toBe(403);
      expect(forbiddenErr.errorCode).toBe("cloudflare_access_required");
      expect(forbiddenErr.url).toBe(serverUrl);
      expect(forbiddenErr.message).toBe("This MCP server is protected by Cloudflare Access");
      expect(forbiddenErr.message).not.toContain("<html");
    }

    // 3. 401 HTML Access gate page (must produce McpCloudflareAccessError, not raw HTML or OAuth)
    const access401Fetch: FetchLike = async () =>
      new Response("<html><body>Please log in with Cloudflare Access</body></html>", {
        status: 401,
        headers: { "Content-Type": "text/html" },
      });
    const unauthClient = new McpHttpClient(serverUrl, {}, access401Fetch);
    await expect(unauthClient.listTools()).rejects.toBeInstanceOf(McpCloudflareAccessError);
  });
});
