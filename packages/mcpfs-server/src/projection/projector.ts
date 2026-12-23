import {
  isRecord,
  parseValidName,
  type DiscoveredServer,
  type LocalMcpTransport,
  type McpResource,
  type McpResourceTemplate,
  type McpTool,
  type ProjectedFile,
  type SyncSummary,
} from "../types.js";
import { renderLocalClientModule } from "./local-client-template.js";
import {
  planResourceTemplateFunctions,
  renderServerResourcesModule,
  type ProjectedResourceTemplateFn,
} from "./resources-template.js";

const encoder = new TextEncoder();

const RESERVED_IDENTIFIERS = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "arguments",
  "eval",
]);

const VALID_TS_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const MAX_SCHEMA_DEPTH = 8;

export interface CodeModeProjection {
  readonly files: readonly ProjectedFile[];
  readonly summary: SyncSummary;
}

/**
 * Format a compact TypeScript call signature for one MCP tool using the
 * same schema-to-TS mapper as the Artifacts code-mode projector.
 */
export function formatToolSignature(tool: McpTool): string {
  const fnName = toCamelCaseIdentifier(tool.name);
  const schema = isRecord(tool.inputSchema) ? tool.inputSchema : { type: "object", properties: {} };
  const inputType = schemaToTsType(schema, 0);
  const param = hasRequiredFields(schema) ? `input: ${inputType}` : `input?: ${inputType}`;
  const returnType = tool.outputSchema ? schemaToTsType(tool.outputSchema, 0) : "unknown";
  return `async function ${fnName}(${param}): Promise<${returnType}>`;
}

/**
 * Pure Anthropic Code-Mode TypeScript projector.
 *
 * Emits a clean, minimal-token ESM TypeScript tree for `u-<userSlug>-servers`:
 * - `package.json` (`type: "module"`, `main`, `exports`, `#servers/*` subpath import map)
 * - `index.ts` (re-exports lazy `servers/index.ts` so root and `servers/` imports both work)
 * - `client.ts` (zero-secret MCP RPC client: `MCPFS_URL`+`MCPFS_TOKEN` or `mcpfsd` Unix socket)
 * - `localClient.ts` (direct local-only stdio/unix/loopback-http client when local servers exist)
 * - `servers/package.json` + `servers/index.ts` (memoized lazy getters for every server)
 * - `servers/<server>/package.json` (directory-import manifest)
 * - `servers/<server>/<camelToolName>.ts` (JSDoc + generated Input interface + async wrapper)
 * - `servers/<server>/index.ts` (named exports, type exports, and default export object)
 */
export function projectCodeMode(params: {
  servers: readonly DiscoveredServer[];
}): CodeModeProjection {
  const files: ProjectedFile[] = [];
  const addText = (relPath: string, content: string) => {
    assertSafeProjectedPath(relPath);
    files.push({
      path: relPath,
      content: encoder.encode(content),
      executable: false,
    });
  };

  const sortedServers = [...params.servers].sort((a, b) => compareStrings(a.name, b.name));
  const hasLocalServers = sortedServers.some((srv) => srv.localConfig !== undefined);

  addText("package.json", renderPackageJson());
  addText("index.ts", renderRootIndex());
  addText("client.ts", renderClientModule());
  if (hasLocalServers) {
    addText("servers/_localClient.ts", renderLocalClientModule());
  }
  addText("servers/package.json", renderFolderPackageJson());

  const projectedServers: Array<{
    readonly name: string;
    readonly kind: "mcp" | "local";
    readonly resourceCount: number;
    readonly resourceTemplateCount: number;
    readonly tools: ReadonlyArray<{
      readonly fnName: string;
      readonly rawName: string;
      readonly description: string;
    }>;
  }> = [];
  let totalTools = 0;
  let totalResources = 0;
  let totalResourceTemplates = 0;

  for (const server of sortedServers) {
    const serverName = parseValidName(server.name, "server name");
    const serverKind: "mcp" | "local" = server.localConfig ? "local" : "mcp";
    const sortedTools = [...server.tools].sort((a, b) => compareStrings(a.name, b.name));
    const usedIdentifiers = new Set<string>();
    const projectedTools: Array<{
      readonly fnName: string;
      readonly inputTypeName: string;
      readonly outputTypeName: string | null;
      readonly rawName: string;
      readonly description: string;
    }> = [];

    for (const tool of sortedTools) {
      const fnName = allocateUniqueIdentifier(toCamelCaseIdentifier(tool.name), usedIdentifiers);
      const pascal = toPascalCase(fnName);
      const inputTypeName = `${pascal}Input`;
      const outputTypeName = tool.outputSchema ? `${pascal}Output` : null;
      const description = compactDescription(tool.description);

      addText(
        `servers/${serverName}/${fnName}.ts`,
        renderToolModule({
          serverName,
          tool,
          fnName,
          inputTypeName,
          outputTypeName,
          localConfig: server.localConfig,
        }),
      );

      projectedTools.push({
        fnName,
        inputTypeName,
        outputTypeName,
        rawName: tool.name,
        description,
      });
      totalTools++;
    }

    const serverResources: readonly McpResource[] = server.resources ?? [];
    const serverResourceTemplates: readonly McpResourceTemplate[] = server.resourceTemplates ?? [];
    const hasFileUploads =
      !server.localConfig && server.tools.some((t) => t.name === "files_upload_prepare");
    const emitResources =
      !server.localConfig &&
      (server.hasResources === true ||
        serverResources.length > 0 ||
        serverResourceTemplates.length > 0 ||
        hasFileUploads);
    let templateFns: ProjectedResourceTemplateFn[] = [];
    if (emitResources) {
      templateFns = planResourceTemplateFunctions({
        templates: serverResourceTemplates,
        usedIdentifiers,
        toCamelCase: toCamelCaseIdentifier,
        toPascalCase,
        allocateUnique: allocateUniqueIdentifier,
      });
      addText(
        `servers/${serverName}/resources.ts`,
        renderServerResourcesModule({
          serverName,
          resources: serverResources,
          resourceTemplates: serverResourceTemplates,
          templateFns,
          hasFileUploads,
        }),
      );
      totalResources += serverResources.length;
      totalResourceTemplates += serverResourceTemplates.length;
    }

    projectedServers.push({
      name: serverName,
      kind: serverKind,
      resourceCount: serverResources.length,
      resourceTemplateCount: serverResourceTemplates.length,
      tools: projectedTools.map((t) => ({
        fnName: t.fnName,
        rawName: t.rawName,
        description: t.description,
      })),
    });

    addText(`servers/${serverName}/package.json`, renderFolderPackageJson());
    addText(
      `servers/${serverName}/index.ts`,
      renderServerIndex({
        serverName,
        tools: projectedTools,
        localConfig: server.localConfig,
        ...(emitResources
          ? {
              resources: serverResources,
              resourceTemplates: serverResourceTemplates,
              templateFns,
              hasFileUploads,
            }
          : {}),
      }),
    );
  }

  addText("servers/index.ts", renderServersRootIndex(projectedServers));

  files.sort((a, b) => compareStrings(a.path, b.path));
  return {
    files,
    summary: {
      servers: sortedServers.length,
      tools: totalTools,
      files: files.length,
      ...(totalResources > 0 ? { resources: totalResources } : {}),
      ...(totalResourceTemplates > 0 ? { resourceTemplates: totalResourceTemplates } : {}),
    },
  };
}

/**
 * Convert an arbitrary MCP tool name (e.g. `add_numbers`, `search-docs`,
 * `HTTP_Request`, `delete`, `123-foo`) into a safe camelCase TypeScript identifier.
 */
export function toCamelCaseIdentifier(rawName: string): string {
  const cleaned = rawName
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim();

  if (!cleaned) {
    return "tool";
  }

  const words = cleaned.split(/\s+/).filter(Boolean);
  let ident = words
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (index === 0) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join("");

  if (!ident) {
    return "tool";
  }
  if (/^[0-9]/.test(ident)) {
    ident = `_${ident}`;
  }
  if (RESERVED_IDENTIFIERS.has(ident)) {
    ident = `${ident}Tool`;
  }
  return ident;
}

function toPascalCase(camelIdent: string): string {
  const stripped = camelIdent.replace(/^_+/, "");
  if (!stripped) return "Tool";
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

function allocateUniqueIdentifier(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}_${suffix}`)) {
    suffix++;
  }
  const candidate = `${base}_${suffix}`;
  used.add(candidate);
  return candidate;
}

function renderPackageJson(): string {
  return (
    JSON.stringify(
      {
        name: "mcpfs-servers",
        private: true,
        type: "module",
        main: "./servers/index.ts",
        exports: {
          ".": "./servers/index.ts",
          "./*": "./*",
        },
        imports: {
          "#servers/*": "./servers/*/index.ts",
        },
      },
      null,
      2,
    ) + "\n"
  );
}

function renderFolderPackageJson(): string {
  return (
    JSON.stringify(
      {
        type: "module",
        main: "./index.ts",
        exports: {
          ".": "./index.ts",
          "./*": "./*",
        },
      },
      null,
      2,
    ) + "\n"
  );
}

function renderRootIndex(): string {
  return [
    'export { default, servers, serverNames, catalog, listServers, searchTools } from "./servers/index.ts";',
    'export type { ServerSummary, ServerToolMatch, ServerToolSummary } from "./servers/index.ts";',
    "",
  ].join("\n");
}

function compactDescription(raw?: string): string {
  if (!raw) return "";
  const singleLine = raw
    .replace(/\0/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (singleLine.length <= 160) return singleLine;
  return `${singleLine.slice(0, 159)}…`;
}

function renderServersRootIndex(
  projectedServers: ReadonlyArray<{
    readonly name: string;
    readonly kind: "mcp" | "local";
    readonly resourceCount: number;
    readonly resourceTemplateCount: number;
    readonly tools: ReadonlyArray<{
      readonly fnName: string;
      readonly rawName: string;
      readonly description: string;
    }>;
  }>,
): string {
  const sharedTypes = [
    "export interface ServerToolSummary {",
    "  readonly name: string;",
    "  readonly rawName: string;",
    "  readonly description: string;",
    "}",
    "",
    "export interface ServerSummary {",
    "  readonly name: string;",
    '  readonly kind: "mcp" | "local";',
    "  readonly toolCount: number;",
    "  readonly resourceCount: number;",
    "  readonly resourceTemplateCount: number;",
    "  readonly tools: readonly ServerToolSummary[];",
    "  readonly load: () => Promise<Record<string, unknown>>;",
    "}",
    "",
    "export interface ServerToolMatch {",
    "  readonly server: string;",
    '  readonly kind: "mcp" | "local";',
    "  readonly tool: ServerToolSummary;",
    "  readonly load: () => Promise<Record<string, unknown>>;",
    "}",
  ];

  const searchHelpers = [
    "export function listServers(): readonly ServerSummary[] {",
    "  return catalog;",
    "}",
    "",
    "function _tokenizeSearch(value: string): string[] {",
    "  return value",
    '    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")',
    '    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")',
    "    .toLowerCase()",
    "    .split(/[^a-z0-9]+/)",
    "    .filter(Boolean);",
    "}",
    "",
    "function _trigrams(value: string): Set<string> {",
    "  const out = new Set<string>();",
    "  for (const w of _tokenizeSearch(value)) {",
    "    if (w.length < 3) continue;",
    "    for (let i = 0; i <= w.length - 3; i++) out.add(w.slice(i, i + 3));",
    "  }",
    "  return out;",
    "}",
    "",
    "export function searchTools(query: string): ServerToolMatch[] {",
    "  const trimmed = query.trim().toLowerCase();",
    "  const tokens = _tokenizeSearch(query);",
    "  if (tokens.length === 0) {",
    "    const all: ServerToolMatch[] = [];",
    "    for (const srv of catalog) {",
    "      for (const tool of srv.tools) {",
    "        all.push({ server: srv.name, kind: srv.kind, tool, load: srv.load });",
    "      }",
    "    }",
    "    return all;",
    "  }",
    "  const scoreEntry = (srv: ServerSummary, tool: ServerToolSummary, requireAll: boolean): number => {",
    "    const srvLower = srv.name.toLowerCase();",
    "    const nameLower = tool.name.toLowerCase();",
    "    const rawLower = tool.rawName.toLowerCase();",
    "    const idText = `${srvLower} ${nameLower} ${rawLower} ${_tokenizeSearch(tool.name).join(' ')} ${_tokenizeSearch(tool.rawName).join(' ')}`;",
    "    const descLower = tool.description.toLowerCase();",
    "    let score = 0;",
    "    let matched = 0;",
    "    if (nameLower === trimmed || rawLower === trimmed || `${srvLower}.${nameLower}` === trimmed || `${srvLower}.${rawLower}` === trimmed) score += 200;",
    "    for (const tok of tokens) {",
    "      if (nameLower === tok || rawLower === tok) { score += 100; matched++; }",
    "      else if (nameLower.startsWith(tok) || rawLower.startsWith(tok)) { score += 60; matched++; }",
    "      else if (srvLower === tok) { score += 50; matched++; }",
    "      else if (idText.includes(tok)) { score += 40; matched++; }",
    "      else if (descLower.includes(tok)) { score += 10; matched++; }",
    "      else if (requireAll) return 0;",
    "    }",
    "    return matched > 0 ? score + matched * 15 : 0;",
    "  };",
    "  const rank = (requireAll: boolean): ServerToolMatch[] => {",
    "    const scored: Array<{ score: number; match: ServerToolMatch }> = [];",
    "    for (const srv of catalog) {",
    "      for (const tool of srv.tools) {",
    "        const score = scoreEntry(srv, tool, requireAll);",
    "        if (score > 0) scored.push({ score, match: { server: srv.name, kind: srv.kind, tool, load: srv.load } });",
    "      }",
    "    }",
    "    scored.sort((a, b) => b.score - a.score);",
    "    return scored.map((s) => s.match);",
    "  };",
    "  const strict = rank(true);",
    "  if (strict.length > 0) return strict;",
    "  if (/\\s/.test(trimmed) && tokens.length >= 2) {",
    "    const partial = rank(false);",
    "    if (partial.length > 0) return partial;",
    "  }",
    "  const qTris = _trigrams(trimmed);",
    "  if (qTris.size === 0) return [];",
    "  const fuzzy: Array<{ score: number; match: ServerToolMatch }> = [];",
    "  for (const srv of catalog) {",
    "    for (const tool of srv.tools) {",
    "      const idTris = _trigrams(`${srv.name} ${tool.name} ${tool.rawName}`);",
    "      const descTris = _trigrams(tool.description);",
    "      let score = 0;",
    "      for (const t of qTris) {",
    "        if (idTris.has(t)) score += 3;",
    "        else if (descTris.has(t)) score += 1;",
    "      }",
    "      if (score > 0) fuzzy.push({ score, match: { server: srv.name, kind: srv.kind, tool, load: srv.load } });",
    "    }",
    "  }",
    "  fuzzy.sort((a, b) => b.score - a.score);",
    "  return fuzzy.map((s) => s.match);",
    "}",
  ];

  if (projectedServers.length === 0) {
    return [
      "// Auto-generated by mcpfs. Accessing a server lazily imports its module once.",
      "",
      ...sharedTypes,
      "",
      "export const servers = {};",
      "export const serverNames = [] as const;",
      "export const catalog: readonly ServerSummary[] = [];",
      "",
      ...searchHelpers,
      "",
      "export default servers;",
      "",
    ].join("\n");
  }

  const usedVars = new Set<string>();
  const entries = projectedServers.map((srv) => {
    const cacheVar = allocateUniqueIdentifier(`_${toCamelCaseIdentifier(srv.name)}`, usedVars);
    const propKey = formatPropertyKey(srv.name);
    const accessExpr =
      VALID_TS_IDENTIFIER_RE.test(srv.name) && !RESERVED_IDENTIFIERS.has(srv.name)
        ? `servers.${srv.name}`
        : `servers[${JSON.stringify(srv.name)}]`;
    return {
      ...srv,
      cacheVar,
      propKey,
      accessExpr,
      modulePath: `./${srv.name}/index.ts`,
    };
  });

  const lines: string[] = [
    "// Auto-generated by mcpfs. Accessing a server lazily imports its module once.",
    "",
    ...sharedTypes,
    "",
  ];
  for (const e of entries) {
    lines.push(
      `let ${e.cacheVar}: Promise<typeof import(${JSON.stringify(e.modulePath)})> | undefined;`,
    );
  }
  lines.push("");
  lines.push("export const servers = {");
  for (const e of entries) {
    lines.push(
      `  get ${e.propKey}(): Promise<typeof import(${JSON.stringify(e.modulePath)})> {`,
      `    return (${e.cacheVar} ??= import(${JSON.stringify(e.modulePath)}));`,
      "  },",
    );
  }
  lines.push("};");
  lines.push("");
  lines.push(
    `export const serverNames = [${entries.map((e) => JSON.stringify(e.name)).join(", ")}] as const;`,
  );
  lines.push("");
  lines.push("export const catalog: readonly ServerSummary[] = [");
  for (const e of entries) {
    lines.push("  {");
    lines.push(`    name: ${JSON.stringify(e.name)},`);
    lines.push(`    kind: ${JSON.stringify(e.kind)},`);
    lines.push(`    toolCount: ${e.tools.length},`);
    lines.push(`    resourceCount: ${e.resourceCount},`);
    lines.push(`    resourceTemplateCount: ${e.resourceTemplateCount},`);
    lines.push("    tools: [");
    for (const t of e.tools) {
      lines.push(
        `      { name: ${JSON.stringify(t.fnName)}, rawName: ${JSON.stringify(t.rawName)}, description: ${JSON.stringify(t.description)} },`,
      );
    }
    lines.push("    ],");
    lines.push(`    load: () => ${e.accessExpr},`);
    lines.push("  },");
  }
  lines.push("];");
  lines.push("");
  lines.push(...searchHelpers);
  lines.push("");
  lines.push("export default servers;");
  lines.push("");
  return lines.join("\n");
}

function renderClientModule(): string {
  return `// Auto-generated by mcpfs. Zero secrets are stored in this repository.
// Talks to mcpfsd over its local Unix socket, or directly to MCPFS_URL with MCPFS_TOKEN in sandboxes.
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export interface McpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface McpToolCallResult {
  content: McpContentBlock[];
  structuredContent?: unknown;
  isError?: boolean;
}

export interface CallMCPToolOptions<Mode extends "value" | "raw" = "value"> {
  readonly timeoutMs?: number;
  /** "raw" retains content alongside structuredContent, including attribution and isError. */
  readonly resultMode?: Mode;
}

export interface UploadMCPFileBytesOptions {
  readonly method?: "PUT" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly mimeType?: string;
}

export interface UploadMCPFileOptions {
  readonly name: string;
  readonly mimeType?: string;
}

export interface UploadMCPFileResult {
  readonly status: string;
  readonly uri?: string;
  readonly sha256: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly size: number;
  readonly version?: unknown;
  readonly uploaded: boolean;
  readonly uploadStatus?: number;
  readonly uploadBody?: string;
  readonly [key: string]: unknown;
}

export interface McpResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly size?: number;
}

export interface McpResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpResourceContent {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text?: string;
  readonly blob?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultSocketPath(): string {
  return process.env.MCPFS_SOCKET ?? path.join(os.homedir(), ".config", "mcpfs", "mcpfsd.sock");
}

function extractErrorMessage(bodyText: string, status: number): string {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (isRecord(parsed) && typeof parsed.error === "string" && parsed.error.length > 0) {
      return parsed.error;
    }
  } catch {
    // Fall back to raw text below.
  }
  const trimmed = bodyText.trim();
  return trimmed ? \`mcpfs RPC failed (HTTP \${status}): \${trimmed}\` : \`mcpfs RPC failed (HTTP \${status})\`;
}

const MAX_RPC_TIMEOUT_MS = 360_000;

function resolveEffectiveTimeoutMs(
  input: object,
  options?: CallMCPToolOptions<"value" | "raw">,
): number | undefined {
  if (
    options?.timeoutMs !== undefined &&
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs)
  ) {
    return Math.min(MAX_RPC_TIMEOUT_MS, Math.max(1_000, Math.ceil(options.timeoutMs)));
  }
  if (isRecord(input) && typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 30_000) {
    return Math.min(MAX_RPC_TIMEOUT_MS, Math.ceil(input.timeoutMs) + 15_000);
  }
  return undefined;
}

function postOverUnixSocket(
  socketPath: string,
  reqPath: string,
  payload: Buffer | string,
  headers: Record<string, string | number> = {},
  timeoutMs?: number,
): Promise<{ status: number; body: string }> {
  const buf = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: reqPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...headers,
          "Content-Length": buf.byteLength,
        },
        ...(timeoutMs !== undefined ? { timeout: timeoutMs + 15_000 } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(\`mcpfs socket request timed out after \${timeoutMs ?? 0}ms\`));
    });
    req.on("error", reject);
    req.write(buf);
    req.end();
  });
}

async function postJsonToMcpfs(
  socketReqPath: string,
  apiReqPath: string,
  body: Record<string, unknown>,
  timeoutMs?: number,
): Promise<Record<string, unknown>> {
  const payload = JSON.stringify(body);
  const remoteUrl = process.env.MCPFS_URL?.trim();
  const remoteToken = process.env.MCPFS_TOKEN?.trim();

  let status: number;
  let bodyText: string;

  if (remoteUrl && remoteToken) {
    const endpoint = \`\${remoteUrl.replace(/\\/+$/, "")}\${apiReqPath}\`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: \`Bearer \${remoteToken}\`,
        "Content-Type": "application/json",
      },
      body: payload,
      ...(timeoutMs !== undefined ? { signal: AbortSignal.timeout(timeoutMs + 15_000) } : {}),
    });
    status = res.status;
    bodyText = await res.text();
  } else {
    const res = await postOverUnixSocket(defaultSocketPath(), socketReqPath, payload, {}, timeoutMs);
    status = res.status;
    bodyText = res.body;
  }

  if (status < 200 || status >= 300) {
    throw new Error(extractErrorMessage(bodyText, status));
  }

  const parsed: unknown = JSON.parse(bodyText);
  if (!isRecord(parsed)) {
    throw new Error("mcpfs RPC returned non-object JSON payload");
  }
  return parsed;
}

export async function callMCPToolRaw(
  server: string,
  tool: string,
  input: object = {},
  options?: CallMCPToolOptions<"value" | "raw">,
): Promise<McpToolCallResult> {
  const timeoutMs = resolveEffectiveTimeoutMs(input, options);
  const parsed = await postJsonToMcpfs(
    "/rpc",
    "/api/rpc",
    { server, tool, arguments: input, ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
    timeoutMs,
  );
  const content: McpContentBlock[] = Array.isArray(parsed.content)
    ? parsed.content.filter((b): b is McpContentBlock => isRecord(b) && typeof b.type === "string")
    : [];

  return {
    content,
    ...("structuredContent" in parsed ? { structuredContent: parsed.structuredContent } : {}),
    ...(parsed.isError === true ? { isError: true } : {}),
  };
}

export async function readMCPResource(
  server: string,
  uri: string,
): Promise<McpResourceContent[]> {
  const parsed = await postJsonToMcpfs("/resources", "/api/resources", {
    server,
    op: "read",
    uri,
  });
  return Array.isArray(parsed.contents)
    ? parsed.contents.filter((c): c is McpResourceContent => isRecord(c) && typeof c.uri === "string")
    : [];
}

export async function listMCPResources(server: string): Promise<McpResource[]> {
  const parsed = await postJsonToMcpfs("/resources", "/api/resources", {
    server,
    op: "list",
  });
  return Array.isArray(parsed.resources)
    ? parsed.resources.filter(
        (r): r is McpResource => isRecord(r) && typeof r.uri === "string" && typeof r.name === "string",
      )
    : [];
}

export async function listMCPResourceTemplates(server: string): Promise<McpResourceTemplate[]> {
  const parsed = await postJsonToMcpfs("/resources", "/api/resources", {
    server,
    op: "templates",
  });
  return Array.isArray(parsed.resourceTemplates)
    ? parsed.resourceTemplates.filter(
        (t): t is McpResourceTemplate =>
          isRecord(t) && typeof t.uriTemplate === "string" && typeof t.name === "string",
      )
    : [];
}

export async function uploadMCPFileBytes(
  server: string,
  uploadUrl: string,
  data: Uint8Array | ArrayBuffer | string,
  options: UploadMCPFileBytesOptions = {},
): Promise<{ status: number; body: string }> {
  const buf =
    typeof data === "string"
      ? Buffer.from(data, "utf8")
      : data instanceof ArrayBuffer
        ? Buffer.from(data)
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const method = options.method ?? "PUT";
  const contentType = options.mimeType ?? "application/octet-stream";
  const extraHeaders: Record<string, string> = {
    "Content-Type": contentType,
    "X-MCPFS-Server": server,
    "X-MCPFS-Upload-Url": uploadUrl,
    "X-MCPFS-Upload-Method": method,
  };
  if (options.headers && Object.keys(options.headers).length > 0) {
    extraHeaders["X-MCPFS-Upload-Headers"] = JSON.stringify(options.headers);
  }

  const remoteUrl = process.env.MCPFS_URL?.trim();
  const remoteToken = process.env.MCPFS_TOKEN?.trim();
  let status: number;
  let bodyText: string;

  if (remoteUrl && remoteToken) {
    const endpoint = \`\${remoteUrl.replace(/\\/+$/, "")}/api/uploads\`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: \`Bearer \${remoteToken}\`,
        ...extraHeaders,
      },
      body: new Uint8Array(buf),
    });
    status = res.status;
    bodyText = await res.text();
  } else {
    const res = await postOverUnixSocket(defaultSocketPath(), "/uploads", buf, extraHeaders, 180_000);
    status = res.status;
    bodyText = res.body;
  }

  if (status < 200 || status >= 300) {
    throw new Error(extractErrorMessage(bodyText, status));
  }
  return { status, body: bodyText };
}

export async function uploadMCPFile(
  server: string,
  data: Uint8Array | ArrayBuffer | string,
  options: UploadMCPFileOptions,
): Promise<UploadMCPFileResult> {
  const buf =
    typeof data === "string"
      ? Buffer.from(data, "utf8")
      : data instanceof ArrayBuffer
        ? Buffer.from(data)
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const rawPrepared = await callMCPTool<unknown>(server, "files_upload_prepare", {
    sha256,
    size: buf.byteLength,
    name: options.name,
    ...(options.mimeType ? { mimeType: options.mimeType } : {}),
  });
  let prepared: unknown = rawPrepared;
  if (typeof rawPrepared === "string") {
    try {
      prepared = JSON.parse(rawPrepared);
    } catch {
      prepared = rawPrepared;
    }
  }
  if (!isRecord(prepared)) {
    throw new Error(\`files_upload_prepare on "\${server}" returned unexpected payload\`);
  }
  const status = typeof prepared.status === "string" ? prepared.status : "unknown";
  if (status === "exists") {
    return {
      ...prepared,
      status,
      sha256: typeof prepared.sha256 === "string" ? prepared.sha256 : sha256,
      name: typeof prepared.name === "string" ? prepared.name : options.name,
      size: typeof prepared.size === "number" ? prepared.size : buf.byteLength,
      uploaded: false,
    };
  }
  const uploadSpec = isRecord(prepared.upload) ? prepared.upload : null;
  const uploadUrl = uploadSpec && typeof uploadSpec.url === "string" ? uploadSpec.url : "";
  if (!uploadUrl) {
    throw new Error(\`files_upload_prepare on "\${server}" did not return an upload.url\`);
  }
  const method = uploadSpec?.method === "POST" ? "POST" : "PUT";
  const requiredHeaders: Record<string, string> = {};
  if (uploadSpec && isRecord(uploadSpec.requiredHeaders)) {
    for (const [k, v] of Object.entries(uploadSpec.requiredHeaders)) {
      if (typeof v === "string") requiredHeaders[k] = v;
    }
  }
  const uploadRes = await uploadMCPFileBytes(server, uploadUrl, buf, {
    method,
    headers: requiredHeaders,
    mimeType:
      (typeof prepared.mimeType === "string" ? prepared.mimeType : undefined) ?? options.mimeType,
  });
  return {
    ...prepared,
    status,
    sha256: typeof prepared.sha256 === "string" ? prepared.sha256 : sha256,
    name: typeof prepared.name === "string" ? prepared.name : options.name,
    size: typeof prepared.size === "number" ? prepared.size : buf.byteLength,
    uploaded: true,
    uploadStatus: uploadRes.status,
    uploadBody: uploadRes.body,
  };
}

export function callMCPTool<T = unknown>(
  server: string,
  tool: string,
  input: object | undefined,
  options: CallMCPToolOptions<"raw"> & { readonly resultMode: "raw" },
): Promise<McpToolCallResult>;
export function callMCPTool<T = unknown>(
  server: string,
  tool: string,
  input?: object,
  options?: CallMCPToolOptions,
): Promise<T>;
export function callMCPTool<T = unknown>(
  server: string,
  tool: string,
  input: object | undefined,
  options?: CallMCPToolOptions<"value" | "raw">,
): Promise<T | McpToolCallResult>;
export async function callMCPTool<T = unknown>(
  server: string,
  tool: string,
  input: object = {},
  options?: CallMCPToolOptions<"value" | "raw">,
): Promise<T | McpToolCallResult> {
  if (options?.resultMode !== undefined && options.resultMode !== "value" && options.resultMode !== "raw") {
    throw new Error('resultMode must be "value" or "raw"');
  }
  const result = await callMCPToolRaw(server, tool, input, options);
  // Match callMCPToolRaw: callers inspect isError; transport failures still throw.
  if (options?.resultMode === "raw") return result;
  if (result.isError) {
    const errText = result.content
      .map((b) => (typeof b.text === "string" ? b.text : JSON.stringify(b)))
      .join("\\n");
    throw new Error(errText || \`MCP tool "\${server}.\${tool}" returned an error\`);
  }
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    return result.structuredContent as T;
  }
  if (
    result.content.length === 1 &&
    result.content[0]?.type === "text" &&
    typeof result.content[0].text === "string"
  ) {
    return result.content[0].text as T;
  }
  return result as T;
}
`;
}

function renderToolModule(params: {
  serverName: string;
  tool: McpTool;
  fnName: string;
  inputTypeName: string;
  outputTypeName: string | null;
  localConfig?: LocalMcpTransport;
}): string {
  const { serverName, tool, fnName, inputTypeName, outputTypeName, localConfig } = params;
  const schema = isRecord(tool.inputSchema) ? tool.inputSchema : { type: "object", properties: {} };
  const hasRequired = hasRequiredFields(schema);
  const inputInterface = renderRootInputInterface(inputTypeName, schema);

  const lines: string[] = localConfig
    ? [
        `import { callLocalMCPTool, type LocalMcpTransport } from "../_localClient.ts";`,
        "",
        `const LOCAL_TRANSPORT: LocalMcpTransport = ${JSON.stringify(localConfig)};`,
        "",
        inputInterface,
      ]
    : [
        `import { callMCPTool, type CallMCPToolOptions, type McpToolCallResult } from "../../client.ts";`,
        "",
        inputInterface,
      ];

  if (outputTypeName && tool.outputSchema) {
    lines.push("");
    lines.push(`export type ${outputTypeName} = ${schemaToTsType(tool.outputSchema, 0)};`);
  }

  lines.push("");
  const resultModeDoc = localConfig ? "" : 'Pass { resultMode: "raw" } to retain content alongside structuredContent; inspect isError.';
  const description = [tool.description, resultModeDoc].filter(Boolean).join("\n\n");
  if (description) {
    lines.push(renderJsDoc(description, ""));
  }
  const paramDecl = hasRequired ? `input: ${inputTypeName}` : `input: ${inputTypeName} = {}`;
  const fullParams = localConfig ? paramDecl : `${paramDecl}, options?: CallMCPToolOptions<"value" | "raw">`;
  const returnType = outputTypeName ?? "unknown";
  const callExpr = localConfig
    ? `callLocalMCPTool<${returnType}>(${JSON.stringify(serverName)}, LOCAL_TRANSPORT, ${JSON.stringify(tool.name)}, input)`
    : `callMCPTool<${returnType}>(${JSON.stringify(serverName)}, ${JSON.stringify(tool.name)}, input, options)`;
  if (!localConfig) {
    const overloadInput = `input: ${inputTypeName}${hasRequired ? "" : " | undefined"}`;
    const valueInput = `input${hasRequired ? "" : "?"}: ${inputTypeName}`;
    lines.push(
      `export function ${fnName}(${overloadInput}, options: CallMCPToolOptions<"raw"> & { readonly resultMode: "raw" }): Promise<McpToolCallResult>;`,
      `export function ${fnName}(${valueInput}, options?: CallMCPToolOptions): Promise<${returnType}>;`,
      `export function ${fnName}(${overloadInput}, options?: CallMCPToolOptions<"value" | "raw">): Promise<${returnType} | McpToolCallResult>;`,
    );
  }
  const implementationReturn = localConfig ? returnType : `${returnType} | McpToolCallResult`;
  lines.push(
    `export async function ${fnName}(${fullParams}): Promise<${implementationReturn}> {`,
    `  return ${callExpr};`,
    `}`,
    "",
  );

  return lines.join("\n");
}

function renderServerIndex(params: {
  readonly serverName: string;
  readonly tools: ReadonlyArray<{
    readonly fnName: string;
    readonly inputTypeName: string;
    readonly outputTypeName: string | null;
    readonly rawName: string;
    readonly description: string;
  }>;
  readonly localConfig?: LocalMcpTransport;
  readonly resources?: readonly McpResource[];
  readonly resourceTemplates?: readonly McpResourceTemplate[];
  readonly templateFns?: readonly ProjectedResourceTemplateFn[];
  readonly hasFileUploads?: boolean;
}): string {
  const {
    serverName,
    tools,
    localConfig,
    resources,
    resourceTemplates,
    templateFns,
    hasFileUploads,
  } = params;
  const hasResources = resources !== undefined || resourceTemplates !== undefined;
  const kind: "mcp" | "local" = localConfig ? "local" : "mcp";
  const toolNames = new Set(tools.map((t) => t.fnName));

  const metaLines: string[] = [
    "export const meta = {",
    `  name: ${JSON.stringify(serverName)},`,
    `  kind: ${JSON.stringify(kind)},`,
    "  tools: [",
    ...tools.map(
      (t) =>
        `    { name: ${JSON.stringify(t.fnName)}, rawName: ${JSON.stringify(t.rawName)}, description: ${JSON.stringify(t.description)} },`,
    ),
    "  ],",
  ];
  if (hasResources) {
    metaLines.push(`  resourceCount: ${(resources ?? []).length},`);
    metaLines.push(`  resourceTemplates: ${JSON.stringify(resourceTemplates ?? [])},`);
  }
  metaLines.push("} as const;");

  const resourceExports: string[] = [];
  if (hasResources) {
    for (const sym of [
      "resources",
      "resourceTemplates",
      "listResources",
      "listResourceTemplates",
      "readResource",
      ...(hasFileUploads ? ["uploadFile"] : []),
    ]) {
      if (!toolNames.has(sym)) {
        resourceExports.push(sym);
      }
    }
    for (const fn of templateFns ?? []) {
      if (!toolNames.has(fn.fnName)) {
        resourceExports.push(fn.fnName);
      }
    }
  }

  const lines: string[] = [];
  if (localConfig) {
    lines.push('import type { LocalMcpTransport } from "../_localClient.ts";');
  }
  for (const t of tools) {
    lines.push(`import { ${t.fnName} } from "./${t.fnName}.ts";`);
  }
  if (hasResources && resourceExports.length > 0) {
    lines.push(`import { ${resourceExports.join(", ")} } from "./resources.ts";`);
  }
  if (lines.length > 0) {
    lines.push("");
  }
  if (localConfig) {
    lines.push(`export const localTransport: LocalMcpTransport = ${JSON.stringify(localConfig)};`);
  }
  lines.push(...metaLines);
  lines.push("");

  const allNamedExports = [...tools.map((t) => t.fnName), ...resourceExports];
  if (allNamedExports.length > 0) {
    lines.push(`export { ${allNamedExports.join(", ")} };`);
  }
  for (const t of tools) {
    const types = t.outputTypeName ? `${t.inputTypeName}, ${t.outputTypeName}` : t.inputTypeName;
    lines.push(`export type { ${types} } from "./${t.fnName}.ts";`);
  }
  if (hasResources) {
    const resTypes = [
      "McpResource",
      "McpResourceContent",
      "McpResourceTemplate",
      ...(hasFileUploads ? ["UploadMCPFileOptions", "UploadMCPFileResult"] : []),
    ];
    for (const fn of templateFns ?? []) {
      if (fn.placeholders.length > 0) {
        resTypes.push(fn.inputTypeName);
      }
    }
    lines.push(`export type { ${resTypes.join(", ")} } from "./resources.ts";`);
  }
  lines.push("");
  if (allNamedExports.length === 0) {
    lines.push("export default {};");
  } else {
    lines.push("export default {");
    for (const name of allNamedExports) {
      lines.push(`  ${name},`);
    }
    lines.push("};");
  }
  lines.push("");
  return lines.join("\n");
}

function hasRequiredFields(schema: Record<string, unknown>): boolean {
  return Array.isArray(schema.required) && schema.required.some((r) => typeof r === "string");
}

function renderRootInputInterface(name: string, schema: Record<string, unknown>): string {
  const props = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((r): r is string => typeof r === "string")
      : [],
  );
  const propKeys = Object.keys(props).sort(compareStrings);
  const lines: string[] = [`export interface ${name} {`];

  for (const key of propKeys) {
    const propSchema = props[key];
    if (isRecord(propSchema) && typeof propSchema.description === "string" && propSchema.description.trim()) {
      lines.push(renderJsDoc(propSchema.description, "  "));
    }
    const opt = required.has(key) ? "" : "?";
    const tsType = schemaToTsType(propSchema, 1);
    lines.push(`  ${formatPropertyKey(key)}${opt}: ${tsType};`);
  }

  if (schema.additionalProperties === true || propKeys.length === 0) {
    lines.push("  [key: string]: unknown;");
  } else if (isRecord(schema.additionalProperties)) {
    lines.push(`  [key: string]: ${schemaToTsType(schema.additionalProperties, 1)};`);
  }

  lines.push("}");
  return lines.join("\n");
}

export function schemaToTsType(raw: unknown, depth: number): string {
  if (!isRecord(raw) || depth >= MAX_SCHEMA_DEPTH) {
    return "unknown";
  }

  if ("const" in raw) {
    return formatLiteral(raw.const);
  }

  if (Array.isArray(raw.enum) && raw.enum.length > 0) {
    return raw.enum.map(formatLiteral).join(" | ");
  }

  if (Array.isArray(raw.anyOf) && raw.anyOf.length > 0) {
    return `(${raw.anyOf.map((s) => schemaToTsType(s, depth + 1)).join(" | ")})`;
  }
  if (Array.isArray(raw.oneOf) && raw.oneOf.length > 0) {
    return `(${raw.oneOf.map((s) => schemaToTsType(s, depth + 1)).join(" | ")})`;
  }
  if (Array.isArray(raw.allOf) && raw.allOf.length > 0) {
    return `(${raw.allOf.map((s) => schemaToTsType(s, depth + 1)).join(" & ")})`;
  }

  if (Array.isArray(raw.type)) {
    const parts = raw.type
      .filter((t): t is string => typeof t === "string")
      .map((t) => schemaToTsType({ ...raw, type: t }, depth + 1));
    return parts.length > 0 ? parts.join(" | ") : "unknown";
  }

  const schemaType = typeof raw.type === "string" ? raw.type : undefined;
  switch (schemaType) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const itemType = "items" in raw ? schemaToTsType(raw.items, depth + 1) : "unknown";
      return `Array<${itemType}>`;
    }
    case "object":
      return renderInlineObjectType(raw, depth + 1);
    default:
      if (isRecord(raw.properties)) {
        return renderInlineObjectType(raw, depth + 1);
      }
      return "unknown";
  }
}

function renderInlineObjectType(schema: Record<string, unknown>, depth: number): string {
  const props = isRecord(schema.properties) ? schema.properties : null;
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((r): r is string => typeof r === "string")
      : [],
  );

  if (!props || Object.keys(props).length === 0) {
    if (isRecord(schema.additionalProperties)) {
      return `Record<string, ${schemaToTsType(schema.additionalProperties, depth)}>`;
    }
    return "Record<string, unknown>";
  }

  const pad = "  ".repeat(depth + 1);
  const closePad = "  ".repeat(depth);
  const entries = Object.keys(props)
    .sort(compareStrings)
    .map((key) => {
      const opt = required.has(key) ? "" : "?";
      return `${pad}${formatPropertyKey(key)}${opt}: ${schemaToTsType(props[key], depth)};`;
    });

  if (schema.additionalProperties === true) {
    entries.push(`${pad}[key: string]: unknown;`);
  } else if (isRecord(schema.additionalProperties)) {
    entries.push(`${pad}[key: string]: ${schemaToTsType(schema.additionalProperties, depth)};`);
  }

  return `{\n${entries.join("\n")}\n${closePad}}`;
}

function formatPropertyKey(key: string): string {
  if (VALID_TS_IDENTIFIER_RE.test(key) && !RESERVED_IDENTIFIERS.has(key)) {
    return key;
  }
  return JSON.stringify(key);
}

function formatLiteral(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  return "unknown";
}

function renderJsDoc(rawText: string, indent: string): string {
  const safe = rawText.replace(/\0/g, "").replace(/\*\//g, "*\\/").trim();
  const rawLines = safe.split(/\r?\n/);
  if (rawLines.length === 1) {
    return `${indent}/** ${rawLines[0]} */`;
  }
  return [
    `${indent}/**`,
    ...rawLines.map((line) => (line ? `${indent} * ${line}` : `${indent} *`)),
    `${indent} */`,
  ].join("\n");
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertSafeProjectedPath(relPath: string): void {
  if (!relPath || relPath.includes("\0")) {
    throw new Error(`Invalid projected path "${relPath}"`);
  }
  for (const seg of relPath.split("/")) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new Error(`Unsafe projected path segment in "${relPath}"`);
    }
  }
}
