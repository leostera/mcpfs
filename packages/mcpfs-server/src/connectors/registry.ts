import type { FetchLike } from "../mcp-client.js";
import { HttpError, type McpTool, type McpToolCallResult } from "../types.js";
import {
  createConnectorApi,
  createCustomDeclarativeTool,
  createRequestTool,
  isPrivateOrMetadataHost,
  validatePublicHttpsUrl,
} from "./http.js";
import type { OAuthGrant } from "../mcp-oauth.js";
import { requiredGoogleScope } from "./google-consent.js";
import { fixedPresetConfig } from "./config.js";
import { resolveEnvOAuthClient } from "./oauth.js";
import { CONNECTOR_TEMPLATES, findConnectorTemplate } from "./templates.js";
import {
  ConnectorError,
  ConnectorHostBlockedError,
  ConnectorUnauthorizedError,
  connectorToolToMcpTool,
  normalizeConnectorHost,
  validateHeaderNameOrThrow,
  type ConnectorCustomToolDef,
  type ConnectorTool,
  type PublicConnectorTemplate,
  type StoredConnectorConfig,
} from "./types.js";

const ENV_CLIENT_ID_KEY_TO_PROVIDER: Readonly<Record<string, string>> = {
  OAUTH_GOOGLE_CLIENT_ID: "google",
  OAUTH_GITHUB_CLIENT_ID: "github",
  OAUTH_GITLAB_CLIENT_ID: "gitlab",
  OAUTH_SLACK_CLIENT_ID: "slack",
  OAUTH_DISCORD_CLIENT_ID: "discord",
  OAUTH_SPOTIFY_CLIENT_ID: "spotify",
  OAUTH_STRAVA_CLIENT_ID: "strava",
};

export function serializeConnectorTemplatesForClient(
  env?: unknown,
  accountOAuthProviders?: ReadonlySet<string>,
): PublicConnectorTemplate[] {
  return CONNECTOR_TEMPLATES.map((tpl) => {
    const toolNames = tpl.tools.map((t) => t.name);
    if (!tpl.access) toolNames.push("request");
    const providerKey = tpl.oauth ? ENV_CLIENT_ID_KEY_TO_PROVIDER[tpl.oauth.envClientIdKey] : undefined;
    const hasAccountApp = Boolean(providerKey && accountOAuthProviders?.has(providerKey));
    const hasEnvClient = tpl.oauth ? resolveEnvOAuthClient(env, tpl.oauth) !== null : false;
    return {
      id: tpl.id,
      ...(tpl.access ? { access: tpl.access, tags: [providerKey ?? "oauth", tpl.category, tpl.access === "read" ? "read-only" : "opt-in write"] } : {}),
      name: tpl.name,
      title: tpl.title,
      category: tpl.category,
      kind: tpl.kind,
      apiOrigin: tpl.apiOrigin,
      hosts: tpl.hosts,
      reference: tpl.reference,
      badge: tpl.badge,
      color: tpl.color,
      logoUrl: tpl.logoUrl,
      description: tpl.description,
      toolsCount: toolNames.length,
      toolNames,
      ...(tpl.oauth
        ? {
            oauth: {
              authorizeUrl: tpl.oauth.authorizeUrl,
              tokenUrl: tpl.oauth.tokenUrl,
              consoleUrl: tpl.oauth.consoleUrl,
              scopes: tpl.oauth.scopes,
              hasBuiltInClient: hasEnvClient || hasAccountApp,
            },
          }
        : {}),
      ...(tpl.apiKey
        ? {
            apiKey: {
              helpUrl: tpl.apiKey.helpUrl,
              authHeaderName: tpl.apiKey.authHeaderName,
              authHeaderPrefix: tpl.apiKey.authHeaderPrefix,
              placeholder: tpl.apiKey.placeholder,
            },
          }
        : {}),
    };
  });
}

/**
 * Resolve all executable tools for a connector:
 * 1. Built-in typed Zod tools (if backed by a template)
 * 2. User-configured custom declarative tools
 * 3. Automatic `request` escape-hatch tool
 */
export function resolveConnectorTools(config: StoredConnectorConfig): ConnectorTool[] {
  const byName = new Map<string, ConnectorTool>();
  const template = findConnectorTemplate(config.templateId);

  if (template?.access) return [...template.tools];

  if (template) {
    for (const tool of template.tools) {
      byName.set(tool.name, tool);
    }
  }

  for (const def of config.customTools ?? []) {
    if (def.name === "request") continue;
    byName.set(def.name, createCustomDeclarativeTool(def));
  }

  byName.set("request", createRequestTool(config, template?.reference));
  return [...byName.values()];
}

export function listConnectorMcpTools(config: StoredConnectorConfig): McpTool[] {
  return resolveConnectorTools(config).map(connectorToolToMcpTool);
}

export interface InvokeConnectorToolParams {
  readonly config: StoredConnectorConfig;
  readonly authHeaders: Readonly<Record<string, string>>;
  /** Obtained from account grant resolution, never from configured/static headers. */
  readonly fixedGrant?: Pick<OAuthGrant, "accessToken" | "grantedScopes">;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly fetchImpl?: FetchLike;
}

/**
 * Validate tool arguments against the tool's Zod schema and execute the API call
 * through the host-allowlisted `ConnectorApi`.
 */
export async function invokeConnectorTool(
  params: InvokeConnectorToolParams,
): Promise<McpToolCallResult> {
  const tools = resolveConnectorTools(params.config);
  const tool = tools.find((t) => t.name === params.toolName);
  if (!tool) {
    throw new HttpError(404, `Unknown tool "${params.toolName}" on connector`);
  }

  const parsed = tool.schema.safeParse(params.args);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(400, `Invalid arguments for "${params.toolName}": ${path}${first?.message ?? "validation failed"}`);
  }

  const template = findConnectorTemplate(params.config.templateId);
  let authHeaders = params.authHeaders;
  if (template?.access) {
    const scope = requiredGoogleScope(params.config);
    if (!scope || !params.fixedGrant?.accessToken || !params.fixedGrant.grantedScopes?.includes(scope)) {
      throw new ConnectorUnauthorizedError();
    }
    authHeaders = { Authorization: `Bearer ${params.fixedGrant.accessToken}` };
  }
  const api = createConnectorApi({
    config: template?.access ? fixedPresetConfig(template, params.config.title) : params.config,
    ...(template?.access ? { fixedPreset: true } : {}),
    authHeaders,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(template?.answerError ? { answerError: template.answerError } : {}),
  });

  try {
    const result = await tool.run(api, parsed.data);
    const text =
      typeof result === "string"
        ? result
        : JSON.stringify(result === undefined ? null : result, null, 2);
    return {
      content: [{ type: "text", text }],
      ...(result !== undefined ? { structuredContent: result } : {}),
    };
  } catch (err) {
    if (err instanceof ConnectorHostBlockedError) {
      throw new HttpError(403, err.message, undefined, "connector_host_blocked");
    }
    if (err instanceof ConnectorError) {
      return {
        content: [{ type: "text", text: err.message }],
        isError: true,
      };
    }
    throw err;
  }
}

export interface ConnectorBuildInput {
  readonly kind: "oauth_api" | "apikey_api";
  readonly templateId?: string;
  readonly title?: string;
  readonly apiOrigin?: string;
  readonly hosts?: readonly string[];
  readonly authorizeUrl?: string;
  readonly tokenUrl?: string;
  readonly scopes?: readonly string[];
  readonly scopeSeparator?: " " | ",";
  readonly authorizeParams?: Readonly<Record<string, string>>;
  readonly tokenAuth?: "body" | "basic";
  readonly pkce?: boolean;
  readonly authHeaderName?: string;
  readonly authHeaderPrefix?: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly customTools?: readonly ConnectorCustomToolDef[];
}

/**
 * Merge optional template defaults with user-provided overrides and strictly validate
 * every URL and allowlisted host against SSRF / private IP / non-HTTPS rules.
 */
export function buildValidatedConnectorConfig(input: ConnectorBuildInput): StoredConnectorConfig {
  const template = findConnectorTemplate(input.templateId);
  if (input.templateId && !template) {
    throw new HttpError(400, `Unknown connector template "${input.templateId}"`);
  }
  if (template && template.kind !== input.kind) {
    throw new HttpError(400, `Template "${template.id}" requires kind "${template.kind}"`);
  }

  if (template?.access) {
    const fixed = fixedPresetConfig(template, input.title?.trim());
    // The API accepts credentials separately; never merge an endpoint or consent override.
    if ((input.apiOrigin && input.apiOrigin !== fixed.apiOrigin) || input.hosts ||
        input.authorizeUrl || input.tokenUrl || input.scopes || input.scopeSeparator ||
        input.authorizeParams || input.tokenAuth || input.pkce !== undefined ||
        input.defaultHeaders || input.customTools) {
      throw new HttpError(400, "This preset has fixed endpoints, scopes, and tools. Use a custom connector for overrides.");
    }
    return fixed;
  }

  const rawOrigin = input.apiOrigin?.trim() || template?.apiOrigin || "";
  if (!rawOrigin) {
    throw new HttpError(400, "Field 'apiOrigin' is required for API connectors");
  }
  const parsedOrigin = validatePublicHttpsUrl(rawOrigin, "apiOrigin");
  const apiOrigin = parsedOrigin.origin;

  const hostSet = new Set<string>([parsedOrigin.hostname.toLowerCase()]);
  for (const h of template?.hosts ?? []) {
    hostSet.add(normalizeConnectorHost(h));
  }
  for (const h of input.hosts ?? []) {
    const clean = normalizeConnectorHost(h);
    if (isPrivateOrMetadataHost(clean.replace(/^\*\./, ""))) {
      throw new HttpError(400, `Allowlisted host "${clean}" cannot target a private or metadata address`);
    }
    hostSet.add(clean);
  }
  const hosts = [...hostSet];

  const defaultHeaders = {
    ...(template?.defaultHeaders ?? {}),
    ...(input.defaultHeaders ?? {}),
  };

  if (input.kind === "oauth_api") {
    const rawAuthUrl = input.authorizeUrl?.trim() || template?.oauth?.authorizeUrl || "";
    const rawTokenUrl = input.tokenUrl?.trim() || template?.oauth?.tokenUrl || "";
    if (!rawAuthUrl || !rawTokenUrl) {
      throw new HttpError(400, "OAuth API connectors require both 'authorizeUrl' and 'tokenUrl'");
    }
    const authorizeUrl = validatePublicHttpsUrl(rawAuthUrl, "authorizeUrl").toString();
    const tokenUrl = validatePublicHttpsUrl(rawTokenUrl, "tokenUrl").toString();
    const scopes =
      input.scopes && input.scopes.length > 0
        ? input.scopes.map((s) => s.trim()).filter(Boolean)
        : [...(template?.oauth?.scopes ?? [])];

    return {
      kind: "oauth_api",
      templateId: template?.id ?? null,
      title: input.title?.trim() || template?.title || parsedOrigin.hostname,
      apiOrigin,
      hosts,
      ...(Object.keys(defaultHeaders).length > 0 ? { defaultHeaders } : {}),
      authorizeUrl,
      tokenUrl,
      scopes,
      scopeSeparator: input.scopeSeparator ?? template?.oauth?.scopeSeparator ?? " ",
      ...(input.authorizeParams ?? template?.oauth?.authorizeParams
        ? { authorizeParams: input.authorizeParams ?? template?.oauth?.authorizeParams }
        : {}),
      tokenAuth: input.tokenAuth ?? template?.oauth?.tokenAuth ?? "body",
      pkce: input.pkce ?? template?.oauth?.pkce ?? true,
      ...(input.customTools && input.customTools.length > 0 ? { customTools: input.customTools } : {}),
    };
  }

  const rawHeaderName =
    input.authHeaderName?.trim() || template?.apiKey?.authHeaderName || "Authorization";
  const authHeaderName = validateHeaderNameOrThrow(rawHeaderName, "authHeaderName");
  const authHeaderPrefix =
    input.authHeaderPrefix !== undefined
      ? input.authHeaderPrefix
      : (template?.apiKey?.authHeaderPrefix ?? (authHeaderName.toLowerCase() === "authorization" ? "Bearer " : ""));

  if (/[\r\n\0]/.test(authHeaderPrefix)) {
    throw new HttpError(400, "Field 'authHeaderPrefix' contains invalid control characters");
  }

  return {
    kind: "apikey_api",
    templateId: template?.id ?? null,
    title: input.title?.trim() || template?.title || parsedOrigin.hostname,
    apiOrigin,
    hosts,
    ...(Object.keys(defaultHeaders).length > 0 ? { defaultHeaders } : {}),
    authHeaderName,
    authHeaderPrefix,
    ...(input.customTools && input.customTools.length > 0 ? { customTools: input.customTools } : {}),
  };
}
