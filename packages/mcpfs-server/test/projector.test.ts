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

    expect(proj.summary).toEqual({ servers: 1, tools: 2, files: 5 });
    expect(JSON.parse(byPath.get("package.json") ?? "{}")).toMatchObject({
      type: "module",
      imports: { "#servers/*": "./servers/*/index.ts" },
    });
    expect(byPath.get("client.ts")).toContain("export async function callMCPTool");
    expect(byPath.get("servers/linear/listIssues.ts")).toContain("export interface ListIssuesInput");
    expect(byPath.get("servers/linear/listIssues.ts")).toContain('callMCPTool<unknown>("linear", "list-issues"');
    expect(byPath.get("servers/linear/listIssues_2.ts")).toContain('callMCPTool<unknown>("linear", "list_issues"');

    const indexTs = byPath.get("servers/linear/index.ts") ?? "";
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
    const toolFile = proj.files.find((f) => f.path.startsWith("servers/evil/") && f.path !== "servers/evil/index.ts");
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
          include: ["client.ts", "servers/**/*.ts"],
        }),
      );
      const tscBin = resolve(process.cwd(), "node_modules/.bin/tsc");
      await execNode(tscBin, ["-p", tsconfigPath]);

      // 2) Execute native Node TS snippet using default, namespace, and #servers/* imports over Unix socket
      const runnerScript = join(tmp, "run.ts");
      writeFileSync(
        runnerScript,
        `import demo from "./servers/demo/index.ts";
import * as demoNs from "./servers/demo/index.ts";
import demoHash from "#servers/demo";

const res1 = await demo.addNumbers({ a: 19, b: 23 });
const res2 = await demoNs.echo({ message: "hello" });
const res3 = await demoHash.echo({ message: "subpath" });
console.log(JSON.stringify({ res1, res2, res3 }));
`,
      );

      const unixOut = await execNode(process.execPath, [runnerScript], {
        cwd: tmp,
        env: { ...process.env, MCPFS_SOCKET: sockPath, MCPFS_URL: "", MCPFS_TOKEN: "" },
      });
      expect(JSON.parse(unixOut)).toEqual({
        res1: { sum: 42 },
        res2: "echo:hello",
        res3: "echo:subpath",
      });

      // 3) Execute same script over direct HTTP sandbox transport (MCPFS_URL + MCPFS_TOKEN)
      const httpOut = await execNode(process.execPath, [runnerScript], {
        cwd: tmp,
        env: {
          ...process.env,
          MCPFS_URL: `http://127.0.0.1:${port}`,
          MCPFS_TOKEN: "mcpfs_dev_test_token",
        },
      });
      expect(JSON.parse(httpOut)).toEqual({
        res1: { sum: 42 },
        res2: "echo:hello",
        res3: "echo:subpath",
      });

      const unixCalls = recordedCalls.filter((c) => c.transport === "unix");
      const httpCalls = recordedCalls.filter((c) => c.transport === "http");
      expect(unixCalls).toHaveLength(3);
      expect(httpCalls).toHaveLength(3);
      expect(httpCalls[0]?.auth).toBe("Bearer mcpfs_dev_test_token");
    } finally {
      unixServer.close();
      httpServer.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
