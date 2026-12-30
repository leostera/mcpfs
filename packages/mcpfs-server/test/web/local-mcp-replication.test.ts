import { describe, expect, it } from "vitest";
import { discoverOneServer } from "../../src/account/discover.js";
import { toPublicServerInfo, type ServerRow, type SqlExecLike } from "../../src/account/store.js";
import {
  formatLocalMcpDisplayUrl,
  parseLocalMcpConfig,
  parseLocalMcpConfigJson,
  parseLocalToolsList,
  serializeLocalMcpConfig,
} from "../../src/connectors/local-mcp.js";
import { HttpError, parseServerUpsertInput } from "../../src/types.js";

describe("local MCP replication validation & discovery", () => {
  it("parses valid stdio, unix, and loopback http local transports", () => {
    const stdio = parseLocalMcpConfig({
      type: "stdio",
      command: "clankmail",
      args: ["mcp"],
      cwd: "~/work",
    });
    expect(stdio).toEqual({
      type: "stdio",
      command: "clankmail",
      args: ["mcp"],
      cwd: "~/work",
    });
    expect(formatLocalMcpDisplayUrl(stdio)).toBe("stdio://clankmail");

    const unix = parseLocalMcpConfig({
      type: "unix",
      socketPath: "~/.mydaemon/mcp.sock",
      httpPath: "/rpc/mcp",
    });
    expect(unix).toEqual({
      type: "unix",
      socketPath: "~/.mydaemon/mcp.sock",
      httpPath: "/rpc/mcp",
    });
    expect(formatLocalMcpDisplayUrl(unix)).toBe("unix://~/.mydaemon/mcp.sock");

    const http = parseLocalMcpConfig({
      type: "http",
      url: "http://127.0.0.1:11434/mcp",
    });
    expect(http).toEqual({
      type: "http",
      url: "http://127.0.0.1:11434/mcp",
    });
    expect(parseLocalMcpConfigJson(serializeLocalMcpConfig(http))).toEqual(http);
  });

  it("rejects non-loopback HTTP URLs, embedded credentials, and leaked secret tokens", () => {
    expect(() =>
      parseLocalMcpConfig({ type: "http", url: "https://remote.example.com/mcp" }),
    ).toThrow(HttpError);

    expect(() =>
      parseLocalMcpConfig({ type: "http", url: "http://user:pass@127.0.0.1:8080/mcp" }),
    ).toThrow(HttpError);

    expect(() =>
      parseLocalMcpConfig({
        type: "stdio",
        command: "my-mcp",
        args: ["--token", "ghp_1234567890abcdefghij1234567890"],
      }),
    ).toThrow(HttpError);

    expect(() =>
      parseLocalMcpConfig({ type: "unix", socketPath: "/tmp/a.sock", httpPath: "no-leading-slash" }),
    ).toThrow(HttpError);
  });

  it("parses POST /api/servers/:name body for kind=local and validates tool catalog entries", () => {
    const upsert = parseServerUpsertInput("clankmail", {
      kind: "local",
      localConfig: { type: "stdio", command: "clankmail", args: ["mcp"] },
      tools: [
        {
          name: "check_mail",
          description: "Check inbox",
          inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
        },
      ],
      sync: true,
    });
    expect(upsert.kind).toBe("local");
    expect(upsert.sync).toBe(true);
    const parsedTools = parseLocalToolsList(upsert.localTools);
    expect(parsedTools).toHaveLength(1);
    expect(parsedTools[0]?.name).toBe("check_mail");
  });

  it("hydrates local server tools from SQLite catalog during cloud sync without making any network call", async () => {
    const localConfig = parseLocalMcpConfig({
      type: "unix",
      socketPath: "~/.mydaemon/mcp.sock",
    });
    const configJson = serializeLocalMcpConfig(localConfig);

    const fakeSql: SqlExecLike = {
      exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>() {
        const rows = [
          {
            server_name: "mydaemon",
            tool_name: "status",
            description: "Daemon status",
            input_schema_json: JSON.stringify({ type: "object", properties: {} }),
            output_schema_json: null,
          },
        ];
        return {
          toArray(): T[] {
            return rows.map((r) => Object.assign({}, r)) as unknown as T[];
          },
        };
      },
    };

    const discovered = await discoverOneServer(
      {
        name: "mydaemon",
        url: formatLocalMcpDisplayUrl(localConfig),
        kind: "local",
        connectorConfigJson: configJson,
      },
      "https://leostera.mcpfs.xyz",
      {},
      fakeSql,
    );

    expect(discovered.name).toBe("mydaemon");
    expect(discovered.localConfig).toEqual(localConfig);
    expect(discovered.tools).toHaveLength(1);
    expect(discovered.tools[0]?.name).toBe("status");

    const row: ServerRow = {
      name: "mydaemon",
      url: "unix://~/.mydaemon/mcp.sock",
      kind: "local",
      connector_config_json: configJson,
      headers_enc: null,
      has_headers: 0,
      updated_at: "2026-12-12T00:00:00.000Z",
      status: "ready",
      last_error: null,
      oauth_discovery_json: null,
      oauth_client_enc: null,
      oauth_grant_enc: null,
      oauth_verified_scope: null,
      oauth_generation: 0,
      oauth_expires_at_ms: null,
      oauth_app_id: null,
    };
    const pub = toPublicServerInfo(row, 1);
    expect(pub.kind).toBe("local");
    expect(pub.localConfig).toEqual(localConfig);
    expect(pub.toolsCount).toBe(1);
  });
});
