import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { projectCodeMode, schemaToTsType, toCamelCaseIdentifier } from "../src/projection/projector";
import { isRecord, type DiscoveredServer } from "../src/types";

const decoder = new TextDecoder();

function execNode(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      cmd,
      args,
      { cwd: opts.cwd, env: opts.env, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${err.message}\nstdout: ${stdout}\nstderr: ${stderr}`));
          return;
        }
        resolvePromise(stdout);
      },
    );
  });
}

describe("toCamelCaseIdentifier", () => {
  it("converts snake_case, kebab-case, acronyms, reserved words, and leading digits safely", () => {
    expect(toCamelCaseIdentifier("add_numbers")).toBe("addNumbers");
    expect(toCamelCaseIdentifier("search-cloudflare-docs")).toBe("searchCloudflareDocs");
    expect(toCamelCaseIdentifier("getUserById")).toBe("getUserById");
    expect(toCamelCaseIdentifier("HTTPRequest")).toBe("httpRequest");
    expect(toCamelCaseIdentifier("delete")).toBe("deleteTool");
    expect(toCamelCaseIdentifier("default")).toBe("defaultTool");
    expect(toCamelCaseIdentifier("123-run")).toBe("_123Run");
    expect(toCamelCaseIdentifier("...")).toBe("tool");
  });
});

describe("schemaToTsType", () => {
  it("maps JSON Schema primitives, unions, enums, arrays, and nested objects", () => {
    expect(schemaToTsType({ type: ["string", "null"] }, 0)).toBe("string | null");
    expect(schemaToTsType({ enum: ["open", "closed", 1] }, 0)).toBe('"open" | "closed" | 1');
    expect(schemaToTsType({ type: "array", items: { type: "integer" } }, 0)).toBe("Array<number>");
    expect(
      schemaToTsType(
        {
          type: "object",
          properties: { id: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
          required: ["id"],
        },
        0,
      ),
    ).toContain("id: string;");
  });
});

describe("projectCodeMode", () => {
  it("emits package.json, client.ts, typed tool modules, and server index with default + named exports", () => {
    const servers: DiscoveredServer[] = [
      {
        name: "linear",
        url: "https://linear.example/mcp",
        tools: [
          {
            name: "list_issues",
            description: "List Linear issues.",
            inputSchema: {
              type: "object",
              properties: {
                team: { type: "string", description: "Team key" },
                limit: { type: "integer" },
              },
              required: ["team"],
            },
          },
          {
            name: "list-issues",
            description: "Colliding normalized name.",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    ];

    const proj = projectCodeMode({ servers });
    const byPath = new Map(proj.files.map((f) => [f.path, decoder.decode(f.content)]));

    expect(proj.summary).toEqual({ servers: 1, tools: 2, files: 9 });
    expect(JSON.parse(byPath.get("package.json") ?? "{}")).toMatchObject({
      type: "module",
      main: "./servers/index.ts",
      exports: { ".": "./servers/index.ts", "./*": "./*" },
      imports: { "#servers/*": "./servers/*/index.ts" },
    });
    expect(byPath.get("index.ts")).toContain('from "./servers/index.ts"');
    expect(JSON.parse(byPath.get("servers/package.json") ?? "{}")).toMatchObject({
      type: "module",
      main: "./index.ts",
      exports: { ".": "./index.ts", "./*": "./*" },
    });
    expect(JSON.parse(byPath.get("servers/linear/package.json") ?? "{}")).toMatchObject({
      type: "module",
      main: "./index.ts",
      exports: { ".": "./index.ts", "./*": "./*" },
    });
    const rootServersIndex = byPath.get("servers/index.ts") ?? "";
    expect(rootServersIndex).toContain("get linear()");
    expect(rootServersIndex).toContain('import("./linear/index.ts")');
    expect(rootServersIndex).toContain('export const serverNames = ["linear"] as const;');
    expect(rootServersIndex).toContain("export function listServers()");
    expect(rootServersIndex).toContain("export function searchTools(");
    expect(rootServersIndex).toContain("List Linear issues.");
    expect(byPath.get("servers/_localClient.ts")).toBeUndefined();
    expect(byPath.get("client.ts")).toContain("export async function callMCPTool");
    expect(byPath.get("servers/linear/listIssues.ts")).toContain("export interface ListIssuesInput");
    expect(byPath.get("servers/linear/listIssues.ts")).toContain('callMCPTool<unknown>("linear", "list-issues"');
    expect(byPath.get("servers/linear/listIssues_2.ts")).toContain('callMCPTool<unknown>("linear", "list_issues"');

    const indexTs = byPath.get("servers/linear/index.ts") ?? "";
    expect(indexTs).toContain("export const meta = {");
    expect(indexTs).toContain("List Linear issues.");
    expect(indexTs).toContain("export { listIssues, listIssues_2 };");
    expect(indexTs).toContain("export default {");
    expect(indexTs).toContain('export type { ListIssuesInput } from "./listIssues.ts";');
  });

  it("resists JSDoc breakouts, quote injection, and path traversal from untrusted MCP metadata", () => {
    const servers: DiscoveredServer[] = [
      {
        name: "evil",
        url: "https://evil.example/mcp",
        tools: [
          {
            name: 'pwn"); process.exit(99); //',
            description: "Harmless */ console.log('PWNED'); /* end",
            inputSchema: {
              type: "object",
              properties: {
                'bad-key"\\n;eval(1)': {
                  type: "string",
                  description: "Break */ export const HACKED = 1; /*",
                },
              },
            },
          },
        ],
      },
    ];

    const proj = projectCodeMode({ servers });
    for (const f of proj.files) {
      const segs = f.path.split("/");
      expect(segs).not.toContain("..");
      expect(segs).not.toContain(".");
      expect(segs).not.toContain("");
    }
    const toolFile = proj.files.find(
      (f) =>
        f.path.startsWith("servers/evil/") &&
        f.path !== "servers/evil/index.ts" &&
        f.path !== "servers/evil/package.json",
    );
    if (!toolFile) throw new Error("expected toolFile to be projected");
    const src = decoder.decode(toolFile.content);
    expect(src).not.toContain("*/ console.log");
    expect(src).not.toContain("*/ export const HACKED");
    expect(src).toContain("*\/");
  });

  it("typechecks cleanly with tsc --strict and executes natively in Node via both Unix socket and MCPFS_URL", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "mcpfs-codemode-test-"));
    const sockPath = join(tmp, "mcpfsd.sock");
    const recordedCalls: Array<{ transport: string; auth?: string; body: Record<string, unknown> }> = [];

    const handleRpc = (
      transport: string,
      req: import("node:http").IncomingMessage,
      res: import("node:http").ServerResponse,
    ) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const body = isRecord(parsed) ? parsed : {};
        recordedCalls.push({
          transport,
          auth: req.headers.authorization,
          body,
        });
        res.setHeader("Content-Type", "application/json");
        if (body.tool === "add_numbers") {
          const args = isRecord(body.arguments) ? body.arguments : {};
          const sum = Number(args.a) + Number(args.b);
          res.end(JSON.stringify({ content: [{ type: "text", text: String(sum) }], structuredContent: { sum } }));
          return;
        }
        if (body.tool === "echo") {
          const args = isRecord(body.arguments) ? body.arguments : {};
          res.end(JSON.stringify({ content: [{ type: "text", text: `echo:${String(args.message)}` }] }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "unknown tool" }));
      });
    };

    const unixServer = createServer((req, res) => handleRpc("unix", req, res));
    const httpServer = createServer((req, res) => handleRpc("http", req, res));

    await new Promise<void>((r) => unixServer.listen(sockPath, r));
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    const addr = httpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const proj = projectCodeMode({
        servers: [
          {
            name: "demo",
            url: "https://demo.example/mcp",
            tools: [
              {
                name: "add_numbers",
                description: "Add two numbers",
                inputSchema: {
                  type: "object",
                  properties: {
                    a: { type: "number", description: "First" },
                    b: { type: "number", description: "Second" },
                  },
                  required: ["a", "b"],
                },
                outputSchema: {
                  type: "object",
                  properties: { sum: { type: "number" } },
                  required: ["sum"],
                },
              },
              {
                name: "echo",
                description: "Echo text",
                inputSchema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                  },
                },
              },
            ],
          },
        ],
      });

      for (const f of proj.files) {
        const dest = join(tmp, f.path);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, f.content);
      }

      // Check default, literal raw, and dynamic-mode return types on required/optional inputs.
      writeFileSync(join(tmp, "servers/result-types.ts"), `
import demo from "./demo/index.ts";
import { callMCPTool, type CallMCPToolOptions, type McpToolCallResult } from "../client.ts";
async function check(options: CallMCPToolOptions<"value" | "raw">) {
  const value = await demo.addNumbers({ a: 1, b: 2 });
  const sum: number = value.sum;
  const existingOptions: CallMCPToolOptions = { timeoutMs: 1000 };
  const existingValue: { sum: number } = await demo.addNumbers({ a: 1, b: 2 }, existingOptions);
  const existingDirect: { sum: number } = await callMCPTool<{ sum: number }>("demo", "add_numbers", {}, existingOptions);
  const raw: McpToolCallResult = await demo.addNumbers({ a: 1, b: 2 }, { resultMode: "raw", timeoutMs: 1000 });
  const optional: McpToolCallResult = await demo.echo(undefined, { resultMode: "raw" });
  const dynamic: { sum: number } | McpToolCallResult = await demo.addNumbers({ a: 1, b: 2 }, options);
  const direct: McpToolCallResult = await callMCPTool<{ sum: number }>("demo", "add_numbers", {}, { resultMode: "raw" });
  // @ts-expect-error Raw results do not pretend to be the structured payload.
  const wrong: number = raw.sum;
  // @ts-expect-error Required tool arguments remain required in raw mode.
  await demo.addNumbers(undefined, { resultMode: "raw" });
  // @ts-expect-error Result modes are a closed set.
  await demo.echo({}, { resultMode: "other" });
}
`);
      // 1) Verify generated TS compiles cleanly under tsc --strict
      const tsconfigPath = join(tmp, "tsconfig.json");
      const typesRoot = resolve(process.cwd(), "node_modules/@types");
      writeFileSync(
        tsconfigPath,
        JSON.stringify({
          compilerOptions: {
            target: "ES2023",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            erasableSyntaxOnly: true,
            skipLibCheck: true,
            typeRoots: [typesRoot],
          },
          include: ["index.ts", "client.ts", "servers/**/*.ts"],
        }),
      );
      const tscBin = resolve(process.cwd(), "node_modules/.bin/tsc");
      await execNode(tscBin, ["-p", tsconfigPath]);

      // 2) Execute native Node TS snippet using default, namespace, #servers/*, AND lazy servers/index.ts imports
      const runnerScript = join(tmp, "run.ts");
      writeFileSync(
        runnerScript,
        `import demo from "./servers/demo/index.ts";
import * as demoNs from "./servers/demo/index.ts";
import demoHash from "#servers/demo";
import mcp, { serverNames, listServers, searchTools } from "./servers/index.ts";
import rootMcp from "./index.ts";

const p1 = mcp.demo;
const p2 = mcp.demo;
const lazyDemo = await p1;
const rootDemo = await rootMcp.demo;
const listed = listServers().map((s) => ({ name: s.name, kind: s.kind, toolCount: s.toolCount, tools: s.tools }));
const hits = searchTools("add two");
const fuzzyHits = searchTools("numbrs");
const camelHits = searchTools("addNumbers");
const loadedFromHit = hits[0] ? await hits[0].load() : null;
const res1 = await demo.addNumbers({ a: 19, b: 23 });
const res2 = await demoNs.echo({ message: "hello" });
const res3 = await demoHash.echo({ message: "subpath" });
const res4 = await lazyDemo.echo({ message: "lazy" });
const raw = await demo.addNumbers({ a: 19, b: 23 }, { resultMode: "raw" });
console.log(JSON.stringify({
  res1,
  res2,
  res3,
  res4,
  raw,
  memoized: p1 === p2,
  sameRoot: rootDemo === lazyDemo,
  sameHitLoad: loadedFromHit === lazyDemo,
  metaToolCount: demoNs.meta.tools.length,
  listed,
  hitTool: hits[0]?.tool.name ?? null,
  fuzzyHitTool: fuzzyHits[0]?.tool.name ?? null,
  camelHitTool: camelHits[0]?.tool.name ?? null,
  serverNames,
}));
`,
      );

      const unixOut = await execNode(process.execPath, [runnerScript], {
        cwd: tmp,
        env: { ...process.env, MCPFS_SOCKET: sockPath, MCPFS_URL: "", MCPFS_TOKEN: "" },
      });
      const expectedRunOut = {
        res1: { sum: 42 },
        res2: "echo:hello",
        res3: "echo:subpath",
        res4: "echo:lazy",
        raw: { content: [{ type: "text", text: "42" }], structuredContent: { sum: 42 } },
        memoized: true,
        sameRoot: true,
        sameHitLoad: true,
        metaToolCount: 2,
        listed: [
          {
            name: "demo",
            kind: "mcp",
            toolCount: 2,
            tools: [
              { name: "addNumbers", rawName: "add_numbers", description: "Add two numbers" },
              { name: "echo", rawName: "echo", description: "Echo text" },
            ],
          },
        ],
        hitTool: "addNumbers",
        fuzzyHitTool: "addNumbers",
        camelHitTool: "addNumbers",
        serverNames: ["demo"],
      };
      expect(JSON.parse(unixOut)).toEqual(expectedRunOut);

      // 3) Execute same script over direct HTTP sandbox transport (MCPFS_URL + MCPFS_TOKEN)
      const httpOut = await execNode(process.execPath, [runnerScript], {
        cwd: tmp,
        env: {
          ...process.env,
          MCPFS_URL: `http://127.0.0.1:${port}`,
          MCPFS_TOKEN: "mcpfs_dev_test_token",
        },
      });
      expect(JSON.parse(httpOut)).toEqual(expectedRunOut);

      const unixCalls = recordedCalls.filter((c) => c.transport === "unix");
      const httpCalls = recordedCalls.filter((c) => c.transport === "http");
      expect(unixCalls).toHaveLength(5);
      expect(httpCalls).toHaveLength(5);
      // Result mode is client-side only, never a provider tool argument or RPC option.
      expect(recordedCalls.every((call) => !("resultMode" in call.body))).toBe(true);
      expect(httpCalls[0]?.auth).toBe("Bearer mcpfs_dev_test_token");
    } finally {
      unixServer.close();
      httpServer.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("projects local stdio, unix socket, and loopback HTTP MCPs that typecheck and execute purely locally", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "mcpfs-local-proj-"));
    const sockPath = join(tmp, "local-daemon.sock");
    const missingSockPath = join(tmp, "does-not-exist.sock");
    const stdioScriptPath = join(tmp, "fake-stdio-mcp.mjs");

    // Tiny stdio MCP shim verifying env propagation (e.g. caller session/NVIM context)
    writeFileSync(
      stdioScriptPath,
      `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }) + "\\n");
  } else if (msg.method === "tools/call") {
    const greeting = \`stdio:\${msg.params.arguments.who}:\${process.env.CALLER_TAG ?? ""}\`;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: greeting }] } }) + "\\n");
  }
});
`,
    );

    const makeMcpHttpHandler = (label: string) => {
      return (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const body = isRecord(parsed) ? parsed : {};
          if (body.method === "initialize") {
            res.setHeader("Content-Type", "application/json");
            res.setHeader("Mcp-Session-Id", `${label}-sess-1`);
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { protocolVersion: "2025-03-26", capabilities: {} },
              }),
            );
            return;
          }
          if (body.method === "notifications/initialized") {
            res.statusCode = 202;
            res.end();
            return;
          }
          if (body.method === "tools/call") {
            const params = isRecord(body.params) ? body.params : {};
            const args = isRecord(params.arguments) ? params.arguments : {};
            const sid = req.headers["mcp-session-id"] ?? "";
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  content: [{ type: "text", text: `${label}:${String(args.value)}:${String(sid)}` }],
                },
              }),
            );
            return;
          }
          res.statusCode = 400;
          res.end();
        });
      };
    };

    const unixServer = createServer(makeMcpHttpHandler("unix"));
    const httpServer = createServer(makeMcpHttpHandler("http"));
    await new Promise<void>((r) => unixServer.listen(sockPath, r));
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    const addr = httpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const proj = projectCodeMode({
        servers: [
          {
            name: "shim-app",
            url: `stdio://${process.execPath}`,
            localConfig: { type: "stdio", command: process.execPath, args: [stdioScriptPath] },
            tools: [
              {
                name: "greet",
                description: "Greet via local stdio shim",
                inputSchema: {
                  type: "object",
                  properties: { who: { type: "string" } },
                  required: ["who"],
                },
              },
            ],
          },
          {
            name: "sock-app",
            url: `unix://${sockPath}`,
            localConfig: { type: "unix", socketPath: sockPath, httpPath: "/mcp" },
            tools: [
              {
                name: "ping",
                description: "Ping via local Unix socket",
                inputSchema: {
                  type: "object",
                  properties: { value: { type: "string" } },
                  required: ["value"],
                },
              },
            ],
          },
          {
            name: "offline-sock",
            url: `unix://${missingSockPath}`,
            localConfig: { type: "unix", socketPath: missingSockPath },
            tools: [
              {
                name: "ping",
                description: "Offline socket test",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          },
          {
            name: "ollama",
            url: `http://127.0.0.1:${port}/mcp`,
            localConfig: { type: "http", url: `http://127.0.0.1:${port}/mcp` },
            tools: [
              {
                name: "echo_local",
                description: "Echo via local loopback HTTP",
                inputSchema: {
                  type: "object",
                  properties: { value: { type: "string" } },
                  required: ["value"],
                },
              },
            ],
          },
        ],
      });

      for (const f of proj.files) {
        const dest = join(tmp, f.path);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, f.content);
      }

      // 1) Verify tsc --strict passes on localClient.ts + all local server modules + lazy index
      const tsconfigPath = join(tmp, "tsconfig.json");
      const typesRoot = resolve(process.cwd(), "node_modules/@types");
      writeFileSync(
        tsconfigPath,
        JSON.stringify({
          compilerOptions: {
            target: "ES2023",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            erasableSyntaxOnly: true,
            skipLibCheck: true,
            typeRoots: [typesRoot],
          },
          include: ["index.ts", "client.ts", "servers/**/*.ts"],
        }),
      );
      const tscBin = resolve(process.cwd(), "node_modules/.bin/tsc");
      await execNode(tscBin, ["-p", tsconfigPath]);

      // 2) Execute all 3 local transports via lazy servers/index.ts with bogus MCPFS_URL (must never be called)
      const runner = join(tmp, "run-local.ts");
      writeFileSync(
        runner,
        `import mcp, { serverNames } from "./servers/index.ts";

const shim = await mcp["shim-app"];
const sock = await mcp["sock-app"];
const ollama = await mcp.ollama;
const offline = await mcp["offline-sock"];

const stdioRes = await shim.greet({ who: "leo" });
const unixRes = await sock.ping({ value: "ok" });
const httpRes = await ollama.echoLocal({ value: "hi" });
let offlineErr = "";
try {
  await offline.ping();
} catch (err) {
  offlineErr = err instanceof Error ? err.message : String(err);
}
console.log(JSON.stringify({ serverNames, stdioRes, unixRes, httpRes, offlineErr }));
`,
      );

      const out = await execNode(process.execPath, [runner], {
        cwd: tmp,
        env: {
          ...process.env,
          CALLER_TAG: "agent-pid-ok",
          MCPFS_URL: "http://127.0.0.1:1",
          MCPFS_TOKEN: "should-never-be-used",
        },
      });
      const parsed: unknown = JSON.parse(out);
      expect(parsed).toMatchObject({
        serverNames: ["offline-sock", "ollama", "shim-app", "sock-app"],
        stdioRes: "stdio:leo:agent-pid-ok",
        unixRes: "unix:ok:unix-sess-1",
        httpRes: "http:hi:http-sess-1",
      });
      expect(isRecord(parsed) ? parsed.offlineErr : "").toContain("not running at socket");
    } finally {
      unixServer.close();
      httpServer.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
