import { z } from "zod";
import { HeaderNameSchema, HttpError, isRecord, parseValidName, type McpTool } from "../types.js";

z.config({ jitless: true });

export type ConnectorKind = "oauth_api" | "apikey_api";
export type ServerKind = "mcp" | ConnectorKind | "local";
export type ConnectorHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type ConnectorOAuthTokenAuth = "body" | "basic";

export interface ConnectorCustomToolDef {
  readonly name: string;
  readonly description: string;
  readonly method: ConnectorHttpMethod;
  readonly path: string;
  readonly queryParams?: readonly string[];
  readonly hasBody?: boolean;
}

/**
 * Non-secret configuration persisted in `servers.connector_config_json`.
 * Secrets (API keys, OAuth client secrets, access/refresh tokens) are NEVER stored here;
 * they live exclusively in AES-256-GCM encrypted columns (`headers_enc`, `oauth_client_enc`, `oauth_grant_enc`).
 */
export interface StoredConnectorConfig {
  readonly kind: ConnectorKind;
  readonly templateId?: string | null;
  readonly title?: string;
  readonly apiOrigin: string;
  readonly hosts: readonly string[];
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly authorizeUrl?: string;
  readonly tokenUrl?: string;
  readonly scopes?: readonly string[];
  readonly scopeSeparator?: " " | ",";
  readonly authorizeParams?: Readonly<Record<string, string>>;
  readonly tokenAuth?: ConnectorOAuthTokenAuth;
  readonly pkce?: boolean;
  readonly authHeaderName?: string;
  readonly authHeaderPrefix?: string;
  readonly customTools?: readonly ConnectorCustomToolDef[];
}

export interface ConnectorRequestOptions {
  readonly query?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body?: unknown;
  readonly raw?: { readonly contentType: string; readonly data: string | Uint8Array };
  readonly accept?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface ConnectorRawResponse {
  readonly status: number;
  readonly contentType: string;
  readonly body: ArrayBuffer;
}

export interface ConnectorApi {
  request(method: ConnectorHttpMethod, path: string, options?: ConnectorRequestOptions): Promise<unknown>;
  requestRaw(method: ConnectorHttpMethod, path: string, options?: ConnectorRequestOptions): Promise<ConnectorRawResponse>;
}

export type ConnectorAnswerError =
  | { readonly unauthorized: true }
  | { readonly unauthorized?: false; readonly status: number; readonly message: string };

export interface ConnectorTool {
  readonly name: string;
  readonly description: string;
  readonly schema: z.ZodObject;
  readonly idempotent: boolean;
  run(api: ConnectorApi, input: unknown): Promise<unknown>;
}

export interface ConnectorOAuthTemplateConfig {
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly consoleUrl: string;
  readonly scopes: readonly string[];
  readonly scopeSeparator: " " | ",";
  readonly authorizeParams?: Readonly<Record<string, string>>;
  readonly tokenAuth: ConnectorOAuthTokenAuth;
  readonly pkce: boolean;
  readonly envClientIdKey: string;
  readonly envClientSecretKey: string;
  readonly adaptTokenResponse?: (response: Response) => Promise<Response>;
}

export interface ConnectorApiKeyTemplateConfig {
  readonly helpUrl: string;
  readonly authHeaderName: string;
  readonly authHeaderPrefix: string;
  readonly placeholder: string;
}

export type ConnectorCategoryId =
  | "cloud"
  | "observability"
  | "developer"
  | "ai-data"
  | "productivity"
  | "design"
  | "comms"
  | "finance"
  | "security";

export interface ConnectorTemplate {
  /** Fixed-scope OAuth preset: only its named tools and canonical endpoints are executable. */
  readonly access?: "read" | "write";
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly category: ConnectorCategoryId;
  readonly kind: ConnectorKind;
  readonly apiOrigin: string;
  readonly hosts: readonly string[];
  readonly reference: string;
  readonly badge: string;
  readonly color: string;
  readonly logoUrl: string;
  readonly description: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly oauth?: ConnectorOAuthTemplateConfig;
  readonly apiKey?: ConnectorApiKeyTemplateConfig;
  readonly answerError?: (json: unknown) => ConnectorAnswerError | null;
  readonly tools: readonly ConnectorTool[];
}

export interface PublicConnectorTemplate {
  readonly access?: "read" | "write";
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly category: ConnectorCategoryId;
  readonly kind: ConnectorKind;
  readonly apiOrigin: string;
  readonly hosts: readonly string[];
  readonly reference: string;
  readonly badge: string;
  readonly color: string;
  readonly logoUrl: string;
  readonly description: string;
  readonly toolsCount: number;
  readonly toolNames: readonly string[];
  readonly oauth?: {
    readonly authorizeUrl: string;
    readonly tokenUrl: string;
    readonly consoleUrl: string;
    readonly scopes: readonly string[];
    readonly hasBuiltInClient: boolean;
  };
  readonly apiKey?: {
    readonly helpUrl: string;
    readonly authHeaderName: string;
    readonly authHeaderPrefix: string;
    readonly placeholder: string;
  };
}

export class ConnectorError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}

export class ConnectorUnauthorizedError extends Error {
  constructor(message = "Upstream API returned 401 Unauthorized") {
    super(message);
    this.name = "ConnectorUnauthorizedError";
  }
}

export class ConnectorHostBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorHostBlockedError";
  }
}

export function defineConnectorTool<S extends z.ZodObject>(def: {
  readonly name: string;
  readonly description: string;
  readonly schema: S;
  readonly idempotent: boolean;
  run(api: ConnectorApi, input: z.infer<S>): Promise<unknown>;
}): ConnectorTool {
  return {
    name: def.name,
    description: def.description,
    schema: def.schema,
    idempotent: def.idempotent,
    run(api, rawInput) {
      return def.run(api, def.schema.parse(rawInput));
    },
  };
}

export function connectorToolToMcpTool(tool: ConnectorTool): McpTool {
  const raw: unknown = z.toJSONSchema(tool.schema);
  const inputSchema: Record<string, unknown> = {};
  if (isRecord(raw)) {
    for (const [key, val] of Object.entries(raw)) {
      if (key !== "$schema") inputSchema[key] = val;
    }
  }
  return {
    name: tool.name,
    description: tool.description,
    inputSchema,
  };
}

const CUSTOM_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
const VALID_HOST_PATTERN_RE = /^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export const ConnectorCustomToolSchema = z.object({
  name: z.string().regex(CUSTOM_TOOL_NAME_RE, "Tool name must be lowercase snake_case"),
  description: z.string().min(1).max(512),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().min(1).max(1024).refine((p) => p.startsWith("/"), "Tool path must start with '/'"),
  queryParams: z.array(z.string().min(1).max(64)).max(32).optional(),
  hasBody: z.boolean().optional(),
});

export function normalizeConnectorHost(raw: string): string {
  const host = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!VALID_HOST_PATTERN_RE.test(host)) {
    throw new HttpError(400, `Invalid allowlisted host "${raw}"`);
  }
  return host;
}

export function parseConnectorConfigJson(rawJson: string | null): StoredConnectorConfig | null {
  if (!rawJson) return null;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isRecord(parsed)) return null;
    const kind = parsed.kind;
    if (kind !== "oauth_api" && kind !== "apikey_api") return null;
    if (typeof parsed.apiOrigin !== "string" || !Array.isArray(parsed.hosts)) return null;
    const hosts = parsed.hosts.filter((h): h is string => typeof h === "string" && h.length > 0);
    if (hosts.length === 0) return null;

    const customTools: ConnectorCustomToolDef[] = [];
    if (Array.isArray(parsed.customTools)) {
      for (const item of parsed.customTools) {
        const checked = ConnectorCustomToolSchema.safeParse(item);
        if (checked.success) customTools.push(checked.data);
      }
    }

    return {
      kind,
      templateId: typeof parsed.templateId === "string" ? parsed.templateId : null,
      ...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
      apiOrigin: parsed.apiOrigin,
      hosts,
      ...(isStringMap(parsed.defaultHeaders) ? { defaultHeaders: parsed.defaultHeaders } : {}),
      ...(typeof parsed.authorizeUrl === "string" ? { authorizeUrl: parsed.authorizeUrl } : {}),
      ...(typeof parsed.tokenUrl === "string" ? { tokenUrl: parsed.tokenUrl } : {}),
      ...(Array.isArray(parsed.scopes)
        ? { scopes: parsed.scopes.filter((s): s is string => typeof s === "string") }
        : {}),
      ...(parsed.scopeSeparator === " " || parsed.scopeSeparator === ","
        ? { scopeSeparator: parsed.scopeSeparator }
        : {}),
      ...(isStringMap(parsed.authorizeParams) ? { authorizeParams: parsed.authorizeParams } : {}),
      ...(parsed.tokenAuth === "basic" || parsed.tokenAuth === "body"
        ? { tokenAuth: parsed.tokenAuth }
        : {}),
      ...(typeof parsed.pkce === "boolean" ? { pkce: parsed.pkce } : {}),
      ...(typeof parsed.authHeaderName === "string" ? { authHeaderName: parsed.authHeaderName } : {}),
      ...(typeof parsed.authHeaderPrefix === "string" ? { authHeaderPrefix: parsed.authHeaderPrefix } : {}),
      ...(customTools.length > 0 ? { customTools } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Serialize non-secret connector metadata for SQLite persistence.
 * Strips any unexpected fields so secrets can never enter `connector_config_json`.
 */
export function serializeConnectorConfig(config: StoredConnectorConfig): string {
  const clean: StoredConnectorConfig = {
    kind: config.kind,
    ...(config.templateId ? { templateId: config.templateId } : {}),
    ...(config.title ? { title: config.title } : {}),
    apiOrigin: config.apiOrigin,
    hosts: [...config.hosts],
    ...(config.defaultHeaders ? { defaultHeaders: { ...config.defaultHeaders } } : {}),
    ...(config.authorizeUrl ? { authorizeUrl: config.authorizeUrl } : {}),
    ...(config.tokenUrl ? { tokenUrl: config.tokenUrl } : {}),
    ...(config.scopes ? { scopes: [...config.scopes] } : {}),
    ...(config.scopeSeparator ? { scopeSeparator: config.scopeSeparator } : {}),
    ...(config.authorizeParams ? { authorizeParams: { ...config.authorizeParams } } : {}),
    ...(config.tokenAuth ? { tokenAuth: config.tokenAuth } : {}),
    ...(config.pkce !== undefined ? { pkce: config.pkce } : {}),
    ...(config.authHeaderName ? { authHeaderName: config.authHeaderName } : {}),
    ...(config.authHeaderPrefix !== undefined ? { authHeaderPrefix: config.authHeaderPrefix } : {}),
    ...(config.customTools && config.customTools.length > 0
      ? { customTools: config.customTools.map((t) => ({ ...t })) }
      : {}),
  };
  return JSON.stringify(clean);
}

export function parseServerKind(raw: string | null | undefined): ServerKind {
  if (raw === "oauth_api" || raw === "apikey_api" || raw === "local") return raw;
  return "mcp";
}

export function validateHeaderNameOrThrow(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !HeaderNameSchema.safeParse(trimmed).success) {
    throw new HttpError(400, `Invalid ${label} "${raw}"`);
  }
  return trimmed;
}

export function validateConnectorAlias(raw: string): string {
  return parseValidName(raw, "connector name");
}

function isStringMap(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  for (const v of Object.values(value)) {
    if (typeof v !== "string") return false;
  }
  return true;
}
