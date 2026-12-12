import { z } from "zod";
import { isLoopbackHostname } from "../secrets.js";
import { HttpError, isRecord, type LocalMcpTransport, type McpTool } from "../types.js";

z.config({ jitless: true });

const MAX_COMMAND_CHARS = 512;
const MAX_ARG_COUNT = 64;
const MAX_ARG_CHARS = 1024;
const MAX_PATH_CHARS = 512;
const MAX_LOCAL_TOOLS = 256;
const MAX_TOOL_NAME_CHARS = 128;
const MAX_TOOL_DESC_CHARS = 4096;

const SECRET_IN_LOCAL_RE =
  /(?:\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|mcpfs_dev_[A-Za-z0-9._-]{16,})\b|-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----)/;

function assertSafeLocalText(value: string, label: string, maxLen: number): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new HttpError(400, `${label} must not be empty`);
  }
  if (trimmed.length > maxLen) {
    throw new HttpError(400, `${label} exceeds maximum length (${maxLen} chars)`);
  }
  if (/[\x00\r\n]/.test(trimmed)) {
    throw new HttpError(400, `${label} contains invalid control characters`);
  }
  if (SECRET_IN_LOCAL_RE.test(trimmed)) {
    throw new HttpError(
      400,
      `${label} looks like it contains a secret token; keep secrets local in environment variables or Keychain rather than replicating them`,
    );
  }
  return trimmed;
}

const StdioLocalSchema = z.object({
  type: z.literal("stdio"),
  command: z.string(),
  args: z.array(z.string()).max(MAX_ARG_COUNT).optional(),
  cwd: z.string().optional(),
});

const UnixLocalSchema = z.object({
  type: z.literal("unix"),
  socketPath: z.string(),
  httpPath: z.string().optional(),
});

const HttpLocalSchema = z.object({
  type: z.literal("http"),
  url: z.string(),
});

const LocalMcpTransportSchema = z.discriminatedUnion("type", [
  StdioLocalSchema,
  UnixLocalSchema,
  HttpLocalSchema,
]);

export function parseLocalMcpConfig(raw: unknown): LocalMcpTransport {
  const parsed = LocalMcpTransportSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, "Invalid local MCP transport configuration");
  }
  const value = parsed.data;

  if (value.type === "stdio") {
    const command = assertSafeLocalText(value.command, "localConfig.command", MAX_COMMAND_CHARS);
    const args = (value.args ?? []).map((arg, idx) => {
      if (arg.length > MAX_ARG_CHARS) {
        throw new HttpError(400, `localConfig.args[${idx}] exceeds maximum length (${MAX_ARG_CHARS} chars)`);
      }
      if (/[\x00\r\n]/.test(arg)) {
        throw new HttpError(400, `localConfig.args[${idx}] contains invalid control characters`);
      }
      if (SECRET_IN_LOCAL_RE.test(arg)) {
        throw new HttpError(
          400,
          `localConfig.args[${idx}] looks like it contains a secret token; keep secrets local rather than replicating them`,
        );
      }
      return arg;
    });
    const cwd =
      value.cwd !== undefined && value.cwd.trim().length > 0
        ? assertSafeLocalText(value.cwd, "localConfig.cwd", MAX_PATH_CHARS)
        : undefined;
    return {
      type: "stdio",
      command,
      args,
      ...(cwd ? { cwd } : {}),
    };
  }

  if (value.type === "unix") {
    const socketPath = assertSafeLocalText(
      value.socketPath,
      "localConfig.socketPath",
      MAX_PATH_CHARS,
    );
    let httpPath: string | undefined;
    if (value.httpPath !== undefined && value.httpPath.trim().length > 0) {
      const checked = assertSafeLocalText(value.httpPath, "localConfig.httpPath", MAX_PATH_CHARS);
      if (!checked.startsWith("/")) {
        throw new HttpError(400, "localConfig.httpPath must start with '/'");
      }
      httpPath = checked;
    }
    return {
      type: "unix",
      socketPath,
      ...(httpPath ? { httpPath } : {}),
    };
  }

  const rawUrl = assertSafeLocalText(value.url, "localConfig.url", MAX_PATH_CHARS);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new HttpError(400, "localConfig.url is not a valid URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new HttpError(400, "localConfig.url must use http:// or https://");
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new HttpError(400, "localConfig.url must not embed credentials");
  }
  if (!isLoopbackHostname(parsedUrl.hostname)) {
    throw new HttpError(
      400,
      `localConfig.url host "${parsedUrl.hostname}" must be a loopback address (127.0.0.1, localhost, or ::1)`,
    );
  }
  return {
    type: "http",
    url: parsedUrl.toString(),
  };
}

export function parseLocalMcpConfigJson(
  raw: string | null | undefined,
): LocalMcpTransport | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parseLocalMcpConfig(parsed);
  } catch {
    return null;
  }
}

export function serializeLocalMcpConfig(config: LocalMcpTransport): string {
  return JSON.stringify(config);
}

export function formatLocalMcpDisplayUrl(config: LocalMcpTransport): string {
  if (config.type === "stdio") {
    return `stdio://${config.command}`;
  }
  if (config.type === "unix") {
    return `unix://${config.socketPath}`;
  }
  return config.url;
}

export function parseLocalToolsList(raw: unknown): McpTool[] {
  if (!Array.isArray(raw)) {
    throw new HttpError(400, "Field 'tools' must be an array for local MCP servers");
  }
  if (raw.length > MAX_LOCAL_TOOLS) {
    throw new HttpError(400, `Field 'tools' may contain at most ${MAX_LOCAL_TOOLS} tools`);
  }
  const seen = new Set<string>();
  const tools: McpTool[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isRecord(item) || typeof item.name !== "string") {
      throw new HttpError(400, `Field 'tools[${i}].name' must be a string`);
    }
    const name = item.name.trim();
    if (!name || name.length > MAX_TOOL_NAME_CHARS || /[\x00\r\n]/.test(name)) {
      throw new HttpError(400, `Field 'tools[${i}].name' is invalid`);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    const description =
      typeof item.description === "string"
        ? item.description.slice(0, MAX_TOOL_DESC_CHARS)
        : undefined;
    const inputSchema = isRecord(item.inputSchema)
      ? item.inputSchema
      : { type: "object", properties: {} };
    const outputSchema = isRecord(item.outputSchema) ? item.outputSchema : undefined;
    tools.push({
      name,
      ...(description !== undefined ? { description } : {}),
      inputSchema,
      ...(outputSchema !== undefined ? { outputSchema } : {}),
    });
  }
  return tools;
}
