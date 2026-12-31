import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  hasCloudflareAccessHeader,
  isCloudflareAccessBody,
  isCloudflareAccessRedirectUrl,
  McpAuthRequiredError,
  McpCloudflareAccessError,
  McpHttpClient,
  McpRpcError,
  McpTimeoutError,
  resolveSameOriginRedirect,
  type FetchLike,
  type McpUpstreamNotification,
} from "../../src/mcp-client";
import {
  reconcileSyncDiscoveryOutcomes,
  type SettledServerDiscovery,
} from "../../src/account/discover";
import { ensureAccountSchema, readServerRow, type ServerRow, type SqlExecLike } from "../../src/account/store";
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

  it.each([
    '<title>Attention Required! | Cloudflare</title><p>Enable cookies</p>',
    '<html><body>Sorry, you have been blocked</body></html>',
  ])("formats Cloudflare firewall blocks as actionable errors without echoing page details", async page => {
    let requests = 0;
    const client = new McpHttpClient("https://mcp.exa.ai/mcp", {}, async () => {
      requests++;
      return new Response(`${page}<p>private-ray-id fixture-user-ip</p>`, {
        status: 403, headers: { Server: "Cloudflare", "Content-Type": "text/html" },
      });
    });
    await expect(client.listTools()).rejects.toMatchObject({
      httpStatus: 403,
      message: "Upstream Cloudflare firewall blocked this cloud request (HTTP 403). Try signing in with OAuth or adding the provider's API key. If it persists, contact the provider.",
    });
    expect(requests).toBe(1);
  });

  it.each([
    ["vercel", "Sorry, you have been blocked"],
    ["cloudflare", "Project access denied"],
  ])("does not classify ordinary %s 403 responses as a Cloudflare firewall block", async (server, body) => {
    const client = new McpHttpClient("https://mcp.example/mcp", {}, async () => new Response(body, {
      status: 403, headers: { Server: server, "Content-Type": "text/html" },
    }));
    await expect(client.listTools()).rejects.toMatchObject({
      message: `Upstream MCP server returned HTTP 403 Forbidden (server: ${server}): ${body}`,
    });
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

    // 4. Explicit WWW-Authenticate: Cloudflare-Access header triggers McpCloudflareAccessError
    const makeCfHeaderResp = () =>
      new Response("Forbidden", {
        status: 403,
        headers: {
          "Content-Type": "text/plain",
          "WWW-Authenticate": 'Cloudflare-Access resource_metadata="https://internal.example.com/.well-known/cloudflare-access-protected-resource/mcp"',
        },
      });
    expect(hasCloudflareAccessHeader(makeCfHeaderResp())).toBe(true);
    const cfHeaderClient = new McpHttpClient(serverUrl, {}, async () => makeCfHeaderResp());
    await expect(cfHeaderClient.listTools()).rejects.toBeInstanceOf(McpCloudflareAccessError);

    // 5. Generic 403 HTML from non-CF server (e.g. Vercel) must NOT be misdetected as CF Access
    const vercel403Fetch: FetchLike = async () =>
      new Response("<html><head><title>403 Forbidden</title></head><body>Blocked by bot protection</body></html>", {
        status: 403,
        headers: { "Content-Type": "text/html", Server: "Vercel" },
      });
    const vercelClient = new McpHttpClient("https://developers.openai.com/mcp", {}, vercel403Fetch);
    let vercelErr: unknown;
    try {
      await vercelClient.listTools();
    } catch (err) {
      vercelErr = err;
    }
    expect(vercelErr).toBeInstanceOf(McpRpcError);
    expect(vercelErr).not.toBeInstanceOf(McpCloudflareAccessError);
    if (vercelErr instanceof Error) {
      expect(vercelErr.message).toContain("server: Vercel");
    }

    // 6. Plain JSON 403 mentioning "cloudflare access" in text must NOT falsely trigger CF Access
    const json403Fetch: FetchLike = async () =>
      new Response(JSON.stringify({ error: "Docs about Cloudflare Access are restricted" }), {
        status: 403,
        headers: { "Content-Type": "application/json", Server: "Vercel" },
      });
    const jsonClient = new McpHttpClient("https://developers.openai.com/mcp", {}, json403Fetch);
    await expect(jsonClient.listTools()).rejects.toBeInstanceOf(McpRpcError);
  });

  it("isolates failing servers during sync reconciliation without blocking healthy siblings", () => {
    const db = new DatabaseSync(":memory:");
    const sql: SqlExecLike = {
      exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
        query: string,
        ...bindings: unknown[]
      ): { toArray(): T[] } {
        const trimmed = query.trim();
        const upper = trimmed.toUpperCase();
        if (bindings.length === 0 && !upper.startsWith("SELECT") && !upper.includes("RETURNING")) {
          db.exec(trimmed);
          return { toArray: () => [] };
        }
        const stmt = db.prepare(trimmed);
        const params = bindings.map((b) =>
          b === null || typeof b === "string" || typeof b === "number"
            ? b
            : b instanceof Uint8Array
              ? b
              : String(b),
        );
        if (upper.startsWith("SELECT") || upper.includes("RETURNING")) {
          const rows: T[] = [];
          for (const r of stmt.all(...params)) {
            rows.push(Object.assign(Object.create(null), r));
          }
          return { toArray: () => rows };
        }
        stmt.run(...params);
        return { toArray: () => [] };
      },
    };
    ensureAccountSchema(sql);

    const seedServer = (name: string, url: string, status: string, lastError: string | null, hasOAuth = false) => {
      sql.exec(
        `INSERT INTO servers (name, url, kind, has_headers, updated_at, status, last_error, oauth_discovery_json, oauth_grant_enc, oauth_generation)
         VALUES (?, ?, 'mcp', 0, '2026-12-10T00:00:00.000Z', ?, ?, ?, ?, 1)`,
        name,
        url,
        status,
        lastError,
        hasOAuth ? "{}" : null,
        hasOAuth ? "enc" : null,
      );
    };
    seedServer("openaideveloperdocs", "https://developers.openai.com/mcp", "ready", null);
    seedServer("cf", "https://mcp.cloudflare.com/mcp", "error", "temporary 503", true);
    seedServer("gitbench", "https://gitbench.artifacts-dev.workers.dev/mcp", "ready", null);
    seedServer("linear", "https://mcp.linear.app/mcp", "ready", null, true);

    sql.exec(
      `INSERT INTO tool_catalog (server_name, tool_name, description, input_schema_json, output_schema_json, updated_at)
       VALUES ('gitbench', 'run_bench', 'Run benchmark', '{"type":"object","properties":{}}', NULL, '2026-12-10T00:00:00.000Z')`,
    );

    const rowsByName = new Map<string, ServerRow>();
    for (const name of ["openaideveloperdocs", "cf", "gitbench", "linear"]) {
      const row = readServerRow(sql, name);
      if (row) rowsByName.set(name, row);
    }

    const outcomes: SettledServerDiscovery[] = [
      {
        ok: true,
        server: { name: "openaideveloperdocs", url: "https://developers.openai.com/mcp" },
        discovered: {
          name: "openaideveloperdocs",
          url: "https://developers.openai.com/mcp",
          tools: [{ name: "search_openai_docs", inputSchema: { type: "object", properties: {} } }],
        },
      },
      {
        ok: true,
        server: { name: "cf", url: "https://mcp.cloudflare.com/mcp" },
        discovered: {
          name: "cf",
          url: "https://mcp.cloudflare.com/mcp",
          tools: [{ name: "list_workers", inputSchema: { type: "object", properties: {} } }],
        },
      },
      {
        ok: false,
        server: { name: "gitbench", url: "https://gitbench.artifacts-dev.workers.dev/mcp" },
        error: new McpCloudflareAccessError("https://gitbench.artifacts-dev.workers.dev/mcp", 403),
      },
      {
        ok: false,
        server: { name: "linear", url: "https://mcp.linear.app/mcp" },
        error: new McpAuthRequiredError(null),
      },
    ];

    const res = reconcileSyncDiscoveryOutcomes({
      sql,
      rowsByName,
      outcomes,
      redactionPatterns: [],
    });

    // Healthy servers + cached tools of transiently errored gitbench are preserved; needs_sign_in linear is omitted
    expect(res.discovered.map((d) => d.name)).toEqual(["openaideveloperdocs", "cf", "gitbench"]);
    expect(res.oauthAlarmDirty).toBe(true);
    expect(res.failedServers).toEqual([
      {
        server: "gitbench",
        url: "https://gitbench.artifacts-dev.workers.dev/mcp",
        error: "This MCP server is protected by Cloudflare Access",
        errorCode: "cloudflare_access_required",
        status: "error",
      },
      {
        server: "linear",
        url: "https://mcp.linear.app/mcp",
        error: "Sign-in required (upstream returned HTTP 401)",
        errorCode: "needs_sign_in",
        status: "needs_sign_in",
      },
    ]);

    // Verify real SQLite state: cf auto-healed, gitbench marked error, linear marked needs_sign_in
    expect(readServerRow(sql, "cf")?.status).toBe("ready");
    expect(readServerRow(sql, "cf")?.last_error).toBeNull();
    expect(readServerRow(sql, "gitbench")?.status).toBe("error");
    expect(readServerRow(sql, "gitbench")?.last_error).toBe("This MCP server is protected by Cloudflare Access");
    expect(readServerRow(sql, "linear")?.status).toBe("needs_sign_in");
    expect(readServerRow(sql, "linear")?.oauth_grant_enc).toBeNull();
  });

  it("captures notifications/resources/updated on an SSE stream before a tools/call response", async () => {
    const notifications: McpUpstreamNotification[] = [];
    const fetchMock: FetchLike = async (_input, init) => {
      const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
      const body = isRecord(parsed) ? parsed : {};
      if (body.method === "initialize") return jsonRpcOk(body.id, {});
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/call") {
        const sse = [
          "event: message",
          'data: {"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"file:///docs/readme.md"}}',
          "",
          "event: message",
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } })}`,
          "",
        ].join("\n");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return jsonRpcOk(body.id, {});
    };

    const client = new McpHttpClient("https://mcp.example/mcp", {}, fetchMock, {
      onNotification: (notification) => {
        notifications.push(notification);
      },
    });
    const result = await client.callTool("write_doc", { path: "readme.md" });

    expect(result).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(notifications).toEqual([
      { method: "notifications/resources/updated", uri: "file:///docs/readme.md" },
    ]);
  });

  it("captures notifications/tools/list_changed on an SSE stream and returns the RPC result", async () => {
    const notifications: McpUpstreamNotification[] = [];
    const fetchMock: FetchLike = async (_input, init) => {
      const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
      const body = isRecord(parsed) ? parsed : {};
      if (body.method === "initialize") return jsonRpcOk(body.id, {});
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/call") {
        const sse = [
          "event: message",
          'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}',
          "",
          "event: message",
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "reloaded" }] } })}`,
          "",
        ].join("\n");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return jsonRpcOk(body.id, {});
    };

    const client = new McpHttpClient("https://mcp.example/mcp", {}, fetchMock, {
      onNotification: async (notification) => {
        notifications.push(notification);
      },
    });
    const result = await client.callTool("enable_plugin", {});

    expect(result).toEqual({ content: [{ type: "text", text: "reloaded" }] });
    expect(notifications).toEqual([{ method: "notifications/tools/list_changed" }]);
  });

  it("does not fail the RPC call when onNotification throws synchronously or rejects asynchronously", async () => {
    let callCount = 0;
    const fetchMock: FetchLike = async (_input, init) => {
      const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
      const body = isRecord(parsed) ? parsed : {};
      if (body.method === "initialize") return jsonRpcOk(body.id, {});
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      const sse = [
        "event: message",
        'data: {"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"mcp://item/1"}}',
        "",
        "event: message",
        'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}',
        "",
        "event: message",
        `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "done" }] } })}`,
        "",
      ].join("\n");
      return new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const client = new McpHttpClient("https://mcp.example/mcp", {}, fetchMock, {
      onNotification: () => {
        callCount++;
        if (callCount === 1) {
          throw new Error("sync notification boom");
        }
        return Promise.reject(new Error("async notification boom"));
      },
    });

    const result = await client.callTool("update", {});
    expect(result).toEqual({ content: [{ type: "text", text: "done" }] });
    expect(callCount).toBe(2);
  });

  it("safely ignores malformed notifications/resources/updated on streaming and buffered SSE responses", async () => {
    const buildMalformedSse = (id: unknown, label: string) =>
      [
        "event: message",
        'data: {"jsonrpc":"2.0","method":"notifications/resources/updated","params":{}}',
        "",
        "event: message",
        'data: {"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"   "}}',
        "",
        "event: message",
        'data: {"jsonrpc":"2.0","id":77,"method":"notifications/resources/updated","params":{"uri":"mcp://has-id"}}',
        "",
        "event: message",
        'data: {"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"mcp://valid/uri"}}',
        "",
        "event: message",
        `data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: label }] } })}`,
        "",
      ].join("\n");

    // 1. Streaming SSE path (response.body present)
    const streamingNotifications: McpUpstreamNotification[] = [];
    const streamingFetch: FetchLike = async (_input, init) => {
      const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
      const body = isRecord(parsed) ? parsed : {};
      if (body.method === "initialize") return jsonRpcOk(body.id, {});
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return new Response(buildMalformedSse(body.id, "streamed"), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };
    const streamingClient = new McpHttpClient("https://mcp.example/mcp", {}, streamingFetch, {
      onNotification: (notification) => {
        streamingNotifications.push(notification);
      },
    });
    expect(await streamingClient.callTool("check", {})).toEqual({
      content: [{ type: "text", text: "streamed" }],
    });
    expect(streamingNotifications).toEqual([
      { method: "notifications/resources/updated", uri: "mcp://valid/uri" },
    ]);

    // 2. Buffered SSE path (response.body is null)
    const bufferedNotifications: McpUpstreamNotification[] = [];
    const bufferedFetch: FetchLike = async (_input, init) => {
      const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
      const body = isRecord(parsed) ? parsed : {};
      if (body.method === "initialize") return jsonRpcOk(body.id, {});
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      const sse = buildMalformedSse(body.id, "buffered");
      const bufferedResponse = new Response(null, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
      Object.defineProperty(bufferedResponse, "text", {
        value: async () => sse,
      });
      return bufferedResponse;
    };
    const bufferedClient = new McpHttpClient("https://mcp.example/mcp", {}, bufferedFetch, {
      onNotification: (notification) => {
        bufferedNotifications.push(notification);
      },
    });
    expect(await bufferedClient.callTool("check", {})).toEqual({
      content: [{ type: "text", text: "buffered" }],
    });
    expect(bufferedNotifications).toEqual([
      { method: "notifications/resources/updated", uri: "mcp://valid/uri" },
    ]);
  });
});
