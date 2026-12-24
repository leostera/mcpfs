import { validatePublicHttpsUrl } from "../connectors/http.js";
import { CONNECTOR_TEMPLATES, findConnectorTemplate } from "../connectors/templates.js";
import {
  parseConnectorConfigJson,
  parseServerKind,
  type ConnectorOAuthTokenAuth,
  type ConnectorTemplate,
  type StoredConnectorConfig,
} from "../connectors/types.js";
import {
  buildOAuthCallbackUrl,
  parseStoredDiscovery,
  type OAuthClient,
  type OAuthDiscovery,
} from "../mcp-oauth.js";
import {
  base64UrlEncode,
  decryptJsonEnvelope,
  encryptJsonEnvelope,
  resolveMasterKeyMaterial,
} from "../secrets.js";
import { HttpError, isRecord } from "../types.js";

export const OAUTH_APP_ID_PREFIX = "oa_";
export const OAUTH_APP_ID_RE = /^oa_[A-Za-z0-9_-]{16,64}$/;

export const OAUTH_APP_PROVIDER_KEYS = [
  "google",
  "github",
  "gitlab",
  "slack",
  "discord",
  "spotify",
  "strava",
  "custom",
] as const;

export type OAuthAppProviderKey = (typeof OAUTH_APP_PROVIDER_KEYS)[number];

const OAUTH_APP_PROVIDER_KEY_SET: ReadonlySet<string> = new Set(OAUTH_APP_PROVIDER_KEYS);

function httpsUrl(host: string, path = ""): string {
  return `https://${host}${path}`;
}

export interface OAuthAppPreset {
  readonly key: OAuthAppProviderKey;
  readonly label: string;
  readonly authorizationEndpoint: string | null;
  readonly tokenEndpoint: string | null;
  readonly discoveryUrl: string | null;
  readonly tokenAuth: ConnectorOAuthTokenAuth;
  readonly envClientIdKey: string | null;
  readonly matchHosts: readonly string[];
  readonly consoleUrl: string | null;
}

export const OAUTH_APP_PRESETS: readonly OAuthAppPreset[] = [
  {
    key: "google",
    label: "Google",
    authorizationEndpoint: httpsUrl("accounts.google.com", "/o/oauth2/v2/auth"),
    tokenEndpoint: httpsUrl("oauth2.googleapis.com", "/token"),
    discoveryUrl: httpsUrl("accounts.google.com", "/.well-known/openid-configuration"),
    tokenAuth: "body",
    envClientIdKey: "OAUTH_GOOGLE_CLIENT_ID",
    matchHosts: ["accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com"],
    consoleUrl: httpsUrl("console.cloud.google.com", "/apis/credentials"),
  },
  {
    key: "github",
    label: "GitHub",
    authorizationEndpoint: httpsUrl("github.com", "/login/oauth/authorize"),
    tokenEndpoint: httpsUrl("github.com", "/login/oauth/access_token"),
    discoveryUrl: null,
    tokenAuth: "body",
    envClientIdKey: "OAUTH_GITHUB_CLIENT_ID",
    matchHosts: ["github.com"],
    consoleUrl: httpsUrl("github.com", "/settings/developers"),
  },
  {
    key: "gitlab",
    label: "GitLab",
    authorizationEndpoint: httpsUrl("gitlab.com", "/oauth/authorize"),
    tokenEndpoint: httpsUrl("gitlab.com", "/oauth/token"),
    discoveryUrl: httpsUrl("gitlab.com", "/.well-known/openid-configuration"),
    tokenAuth: "body",
    envClientIdKey: "OAUTH_GITLAB_CLIENT_ID",
    matchHosts: ["gitlab.com"],
    consoleUrl: httpsUrl("gitlab.com", "/-/user_settings/applications"),
  },
  {
    key: "slack",
    label: "Slack",
    authorizationEndpoint: httpsUrl("slack.com", "/oauth/v2/authorize"),
    tokenEndpoint: httpsUrl("slack.com", "/api/oauth.v2.access"),
    discoveryUrl: null,
    tokenAuth: "body",
    envClientIdKey: "OAUTH_SLACK_CLIENT_ID",
    matchHosts: ["slack.com"],
    consoleUrl: httpsUrl("api.slack.com", "/apps"),
  },
  {
    key: "discord",
    label: "Discord",
    authorizationEndpoint: httpsUrl("discord.com", "/oauth2/authorize"),
    tokenEndpoint: httpsUrl("discord.com", "/api/oauth2/token"),
    discoveryUrl: null,
    tokenAuth: "body",
    envClientIdKey: "OAUTH_DISCORD_CLIENT_ID",
    matchHosts: ["discord.com"],
    consoleUrl: httpsUrl("discord.com", "/developers/applications"),
  },
  {
    key: "spotify",
    label: "Spotify",
    authorizationEndpoint: httpsUrl("accounts.spotify.com", "/authorize"),
    tokenEndpoint: httpsUrl("accounts.spotify.com", "/api/token"),
    discoveryUrl: null,
    tokenAuth: "basic",
    envClientIdKey: "OAUTH_SPOTIFY_CLIENT_ID",
    matchHosts: ["accounts.spotify.com"],
    consoleUrl: httpsUrl("developer.spotify.com", "/dashboard"),
  },
  {
    key: "strava",
    label: "Strava",
    authorizationEndpoint: httpsUrl("www.strava.com", "/oauth/authorize"),
    tokenEndpoint: httpsUrl("www.strava.com", "/oauth/token"),
    discoveryUrl: null,
    tokenAuth: "body",
    envClientIdKey: "OAUTH_STRAVA_CLIENT_ID",
    matchHosts: ["www.strava.com"],
    consoleUrl: httpsUrl("www.strava.com", "/settings/api"),
  },
  {
    key: "custom",
    label: "Custom",
    authorizationEndpoint: null,
    tokenEndpoint: null,
    discoveryUrl: null,
    tokenAuth: "body",
    envClientIdKey: null,
    matchHosts: [],
    consoleUrl: null,
  },
];

const PRESET_BY_KEY = new Map<OAuthAppProviderKey, OAuthAppPreset>(
  OAUTH_APP_PRESETS.map((preset) => [preset.key, preset]),
);

const PROVIDER_BY_ENV_CLIENT_ID_KEY = new Map<string, OAuthAppProviderKey>(
  OAUTH_APP_PRESETS.filter(
    (preset): preset is OAuthAppPreset & { readonly envClientIdKey: string } =>
      preset.envClientIdKey !== null,
  ).map((preset) => [preset.envClientIdKey, preset.key]),
);

export const OAUTH_APPS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS oauth_apps (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    name TEXT NOT NULL,
    client_id TEXT NOT NULL,
    client_secret_enc TEXT,
    authorization_endpoint TEXT,
    token_endpoint TEXT,
    discovery_url TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_oauth_apps_provider
    ON oauth_apps (provider);
`;

export interface OAuthAppsSqlLike {
  exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): T[] };
}

export interface OAuthAppsStorageLike {
  readonly sql: OAuthAppsSqlLike;
}

export interface OAuthAppRow {
  [key: string]: SqlStorageValue;
  id: string;
  provider: string;
  name: string;
  client_id: string;
  client_secret_enc: string | null;
  authorization_endpoint: string | null;
  token_endpoint: string | null;
  discovery_url: string | null;
  created_at: string;
  updated_at: string;
}

interface ServerUsageRow {
  [key: string]: SqlStorageValue;
  name: string;
  kind: string;
  connector_config_json: string | null;
  oauth_discovery_json: string | null;
}

export interface OAuthAppUsage {
  readonly connectors: readonly string[];
  readonly servers: readonly string[];
}

export interface OAuthAppView {
  readonly id: string;
  readonly provider: OAuthAppProviderKey;
  readonly name: string;
  readonly clientId: string;
  readonly hasClientSecret: boolean;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly discoveryUrl: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly usage: OAuthAppUsage;
}

export interface OAuthAppProviderView {
  readonly key: OAuthAppProviderKey;
  readonly label: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly tokenAuth: ConnectorOAuthTokenAuth;
  readonly envConfigured: boolean;
}

export interface OAuthAppProvidersResponse {
  readonly providers: readonly OAuthAppProviderView[];
  readonly redirectUris: {
    readonly connector: string;
    readonly mcp: string;
  };
}

export interface OAuthAppCreateInput {
  readonly provider: OAuthAppProviderKey;
  readonly name: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly authorizationEndpoint?: string;
  readonly tokenEndpoint?: string;
  readonly discoveryUrl?: string;
}

export interface OAuthAppPatchInput {
  readonly provider?: OAuthAppProviderKey;
  readonly name?: string;
  readonly clientId?: string;
  /**
   * - `undefined`: keep stored client secret unchanged
   * - `null`: clear stored client secret
   * - non-empty string: replace stored client secret
   */
  readonly clientSecret?: string | null;
  readonly authorizationEndpoint?: string | null;
  readonly tokenEndpoint?: string | null;
  readonly discoveryUrl?: string | null;
}

export type OAuthAppAction =
  | { readonly op: "list" }
  | { readonly op: "create"; readonly input: OAuthAppCreateInput }
  | { readonly op: "update"; readonly id: string; readonly input: OAuthAppPatchInput }
  | { readonly op: "delete"; readonly id: string };

export type OAuthAppActionResult =
  | { readonly apps: OAuthAppView[] }
  | { readonly app: OAuthAppView }
  | { readonly deleted: true };

export function ensureOAuthAppsSchema(sql: OAuthAppsSqlLike): void {
  sql.exec(OAUTH_APPS_SCHEMA_SQL);
}

export function isOAuthAppProviderKey(raw: unknown): raw is OAuthAppProviderKey {
  return typeof raw === "string" && OAUTH_APP_PROVIDER_KEY_SET.has(raw);
}

export function findOAuthAppPreset(key: string | null | undefined): OAuthAppPreset | null {
  if (!key || !isOAuthAppProviderKey(key)) return null;
  return PRESET_BY_KEY.get(key) ?? null;
}

export function connectorTemplateProviderKey(
  template: Pick<ConnectorTemplate, "oauth"> | null | undefined,
): OAuthAppProviderKey | null {
  const envKey = template?.oauth?.envClientIdKey;
  if (!envKey) return null;
  return PROVIDER_BY_ENV_CLIENT_ID_KEY.get(envKey) ?? null;
}

export function generateOAuthAppId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `${OAUTH_APP_ID_PREFIX}${base64UrlEncode(bytes)}`;
}

export function parseOAuthAppId(raw: string): string {
  const trimmed = raw.trim();
  if (!OAUTH_APP_ID_RE.test(trimmed)) {
    throw new HttpError(404, `Unknown OAuth app "${trimmed}"`);
  }
  return trimmed;
}

function parsePrintableString(
  raw: unknown,
  field: string,
  maxLen: number,
): string {
  if (typeof raw !== "string") {
    throw new HttpError(400, `Field '${field}' must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen || /[\r\n\0]/.test(trimmed)) {
    throw new HttpError(
      400,
      `Field '${field}' must be 1..${maxLen} printable characters`,
    );
  }
  return trimmed;
}

function parseOptionalEndpointInput(
  raw: unknown,
  field: string,
): { readonly present: boolean; readonly value: string | null } {
  if (raw === undefined) {
    return { present: false, value: null };
  }
  if (raw === null) {
    return { present: true, value: null };
  }
  if (typeof raw !== "string") {
    throw new HttpError(400, `Field '${field}' must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { present: true, value: null };
  }
  const parsed = validatePublicHttpsUrl(trimmed, field);
  if (parsed.hash !== "") {
    throw new HttpError(400, `Field '${field}' must not contain a URL fragment`);
  }
  return { present: true, value: parsed.toString() };
}

export function parseOAuthAppCreateInput(rawBody: unknown): OAuthAppCreateInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  if (!isOAuthAppProviderKey(rawBody.provider)) {
    throw new HttpError(
      400,
      `Field 'provider' must be one of: ${OAUTH_APP_PROVIDER_KEYS.join(", ")}`,
    );
  }
  const provider = rawBody.provider;
  const name = parsePrintableString(rawBody.name, "name", 120);
  const clientId = parsePrintableString(rawBody.clientId, "clientId", 512);

  let clientSecret: string | undefined;
  if (rawBody.clientSecret !== undefined && rawBody.clientSecret !== null) {
    if (typeof rawBody.clientSecret !== "string") {
      throw new HttpError(400, "Field 'clientSecret' must be a string");
    }
    const trimmed = rawBody.clientSecret.trim();
    if (trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) {
      throw new HttpError(400, "Field 'clientSecret' is malformed");
    }
    if (trimmed.length > 0) {
      clientSecret = trimmed;
    }
  }

  const authEp = parseOptionalEndpointInput(rawBody.authorizationEndpoint, "authorizationEndpoint");
  const tokenEp = parseOptionalEndpointInput(rawBody.tokenEndpoint, "tokenEndpoint");
  const discoveryEp = parseOptionalEndpointInput(rawBody.discoveryUrl, "discoveryUrl");

  if (provider !== "custom") {
    if (authEp.value !== null || tokenEp.value !== null || discoveryEp.value !== null) {
      throw new HttpError(
        400,
        `Endpoint overrides ('authorizationEndpoint', 'tokenEndpoint', 'discoveryUrl') are only allowed when provider is "custom"`,
      );
    }
    return {
      provider,
      name,
      clientId,
      ...(clientSecret !== undefined ? { clientSecret } : {}),
    };
  }

  if ((authEp.value !== null) !== (tokenEp.value !== null)) {
    throw new HttpError(
      400,
      "Custom OAuth apps require both 'authorizationEndpoint' and 'tokenEndpoint' when specifying endpoints",
    );
  }
  if (authEp.value === null && discoveryEp.value === null) {
    throw new HttpError(
      400,
      "Custom OAuth apps require both 'authorizationEndpoint' and 'tokenEndpoint', or 'discoveryUrl'",
    );
  }

  return {
    provider,
    name,
    clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    ...(authEp.value !== null ? { authorizationEndpoint: authEp.value } : {}),
    ...(tokenEp.value !== null ? { tokenEndpoint: tokenEp.value } : {}),
    ...(discoveryEp.value !== null ? { discoveryUrl: discoveryEp.value } : {}),
  };
}

export function parseOAuthAppPatchInput(rawBody: unknown): OAuthAppPatchInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }

  const out: {
    provider?: OAuthAppProviderKey;
    name?: string;
    clientId?: string;
    clientSecret?: string | null;
    authorizationEndpoint?: string | null;
    tokenEndpoint?: string | null;
    discoveryUrl?: string | null;
  } = {};

  if (rawBody.provider !== undefined) {
    if (!isOAuthAppProviderKey(rawBody.provider)) {
      throw new HttpError(
        400,
        `Field 'provider' must be one of: ${OAUTH_APP_PROVIDER_KEYS.join(", ")}`,
      );
    }
    out.provider = rawBody.provider;
  }

  if (rawBody.name !== undefined) {
    out.name = parsePrintableString(rawBody.name, "name", 120);
  }
  if (rawBody.clientId !== undefined) {
    out.clientId = parsePrintableString(rawBody.clientId, "clientId", 512);
  }
  if (rawBody.clientSecret !== undefined) {
    if (rawBody.clientSecret === null) {
      out.clientSecret = null;
    } else if (typeof rawBody.clientSecret !== "string") {
      throw new HttpError(400, "Field 'clientSecret' must be a string or null");
    } else {
      const trimmed = rawBody.clientSecret.trim();
      if (trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) {
        throw new HttpError(400, "Field 'clientSecret' is malformed");
      }
      if (trimmed.length > 0) {
        out.clientSecret = trimmed;
      }
    }
  }

  const authEp = parseOptionalEndpointInput(rawBody.authorizationEndpoint, "authorizationEndpoint");
  if (authEp.present) out.authorizationEndpoint = authEp.value;

  const tokenEp = parseOptionalEndpointInput(rawBody.tokenEndpoint, "tokenEndpoint");
  if (tokenEp.present) out.tokenEndpoint = tokenEp.value;

  const discoveryEp = parseOptionalEndpointInput(rawBody.discoveryUrl, "discoveryUrl");
  if (discoveryEp.present) out.discoveryUrl = discoveryEp.value;

  return out;
}

function resolveMasterKeyForOAuthApps(env: unknown, selfOrigin: string): string {
  const masterKeyEnv =
    isRecord(env) && typeof env.MCPFS_MASTER_KEY === "string"
      ? env.MCPFS_MASTER_KEY
      : undefined;
  const hostname = new URL(selfOrigin).hostname;
  return resolveMasterKeyMaterial(masterKeyEnv, hostname);
}

export async function encryptOAuthAppSecret(params: {
  readonly userId: string;
  readonly appId: string;
  readonly clientSecret: string;
  readonly masterKey: string;
}): Promise<string> {
  return encryptJsonEnvelope({
    payload: { clientSecret: params.clientSecret },
    purpose: "oauth-app-secret",
    accountId: params.userId,
    serverName: `oauth-app:${params.appId}`,
    masterKeyMaterial: params.masterKey,
  });
}

export async function decryptOAuthAppSecret(params: {
  readonly userId: string;
  readonly appId: string;
  readonly secretEnc: string;
  readonly masterKey: string;
}): Promise<string | null> {
  const raw = await decryptJsonEnvelope({
    envelopeJson: params.secretEnc,
    purpose: "oauth-app-secret",
    accountId: params.userId,
    serverName: `oauth-app:${params.appId}`,
    masterKeyMaterial: params.masterKey,
  });
  if (!isRecord(raw) || typeof raw.clientSecret !== "string" || raw.clientSecret.length === 0) {
    return null;
  }
  return raw.clientSecret;
}

export async function collectStoredOAuthAppSecretPatterns(
  sql: OAuthAppsSqlLike,
  userId: string,
  masterKey: string,
): Promise<readonly string[]> {
  let rows: Array<{ id: string; client_secret_enc: string | null }> = [];
  try {
    rows = sql
      .exec<{ [key: string]: SqlStorageValue; id: string; client_secret_enc: string | null }>(
        "SELECT id, client_secret_enc FROM oauth_apps WHERE client_secret_enc IS NOT NULL",
      )
      .toArray();
  } catch {
    return [];
  }
  if (rows.length === 0) return [];
  const decrypted = await Promise.all(
    rows.map(async (row) => {
      if (!row.client_secret_enc) return null;
      try {
        return await decryptOAuthAppSecret({
          userId,
          appId: row.id,
          secretEnc: row.client_secret_enc,
          masterKey,
        });
      } catch {
        return null;
      }
    }),
  );
  return decrypted.filter((s): s is string => s !== null && s.length > 0);
}

export function listOAuthAppRows(sql: OAuthAppsSqlLike): OAuthAppRow[] {
  try {
    return sql
      .exec<OAuthAppRow>(
        `SELECT id, provider, name, client_id, client_secret_enc,
                authorization_endpoint, token_endpoint, discovery_url,
                created_at, updated_at
         FROM oauth_apps
         ORDER BY created_at ASC, id ASC`,
      )
      .toArray();
  } catch {
    return [];
  }
}

export function readOAuthAppRow(sql: OAuthAppsSqlLike, id: string): OAuthAppRow | null {
  try {
    const rows = sql
      .exec<OAuthAppRow>(
        `SELECT id, provider, name, client_id, client_secret_enc,
                authorization_endpoint, token_endpoint, discovery_url,
                created_at, updated_at
         FROM oauth_apps
         WHERE id = ?`,
        id,
      )
      .toArray();
    return rows[0] ?? null;
  } catch {
    return null;
  }
}

function parseStrictHttpsUrl(raw: string | null | undefined): URL | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    if (parsed.port !== "" && parsed.port !== "443") return null;
    if (parsed.hash !== "") return null;
    return parsed;
  } catch {
    return null;
  }
}

function normalizeEndpointUrl(raw: string | null | undefined): string | null {
  const parsed = parseStrictHttpsUrl(raw);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const pathname = parsed.pathname.replace(/\/+$/, "") || "";
  return `https://${host}${pathname}${parsed.search}`;
}

function normalizeIssuerUrl(raw: string | null | undefined): string | null {
  const parsed = parseStrictHttpsUrl(raw);
  if (!parsed || parsed.search !== "") return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");

  let pathname = parsed.pathname.replace(/\/+$/, "");
  // Strip RFC 8414 / OIDC well-known suffixes (both root-inserted and path-appended)
  const wellKnownPrefixes = [
    "/.well-known/oauth-authorization-server",
    "/.well-known/openid-configuration",
  ];
  for (const prefix of wellKnownPrefixes) {
    if (pathname === prefix) {
      pathname = "";
      break;
    }
    if (pathname.startsWith(`${prefix}/`)) {
      pathname = pathname.slice(prefix.length);
      break;
    }
    if (pathname.endsWith(prefix)) {
      pathname = pathname.slice(0, -prefix.length);
      break;
    }
  }
  pathname = pathname.replace(/\/+$/, "");
  return `https://${host}${pathname}`;
}

function extractHttpsHost(raw: string | null | undefined): string | null {
  const parsed = parseStrictHttpsUrl(raw);
  if (!parsed) return null;
  return parsed.hostname.toLowerCase().replace(/\.$/, "");
}

function doesAppRowMatchEndpoints(
  app: OAuthAppRow,
  endpoints: {
    readonly authorizationEndpoint: string | null;
    readonly tokenEndpoint: string | null;
    readonly issuer?: string | null;
  },
): boolean {
  if (app.provider === "custom") {
    const normAuth = normalizeEndpointUrl(endpoints.authorizationEndpoint);
    const normToken = normalizeEndpointUrl(endpoints.tokenEndpoint);
    const appAuth = normalizeEndpointUrl(app.authorization_endpoint);
    const appToken = normalizeEndpointUrl(app.token_endpoint);
    if (appAuth && appToken) {
      return normAuth !== null && normToken !== null && normAuth === appAuth && normToken === appToken;
    }
    const appIssuer = normalizeIssuerUrl(app.discovery_url);
    const targetIssuer = normalizeIssuerUrl(endpoints.issuer);
    const discoveryHost = extractHttpsHost(app.discovery_url);
    const authHost = extractHttpsHost(endpoints.authorizationEndpoint);
    const tokenHost = extractHttpsHost(endpoints.tokenEndpoint);
    // Pin BOTH discovered authorization and token endpoints to the discoveryUrl's
    // HTTPS host (port 443, no embedded creds/fragments) so a spoofed issuer can
    // never redirect a custom app's client_secret to an untrusted host.
    if (
      appIssuer &&
      targetIssuer &&
      discoveryHost &&
      authHost === discoveryHost &&
      tokenHost === discoveryHost
    ) {
      return appIssuer === targetIssuer;
    }
    return false;
  }

  const preset = findOAuthAppPreset(app.provider);
  if (!preset || preset.matchHosts.length === 0) return false;
  const authHost = extractHttpsHost(endpoints.authorizationEndpoint);
  const tokenHost = extractHttpsHost(endpoints.tokenEndpoint);
  // Require BOTH authorization and token endpoints to live on the preset's HTTPS hosts
  // so a spoofed issuer can never trick mcpfs into sending a provider client_secret to an untrusted token host.
  if (!authHost || !tokenHost) return false;
  return preset.matchHosts.includes(authHost) && preset.matchHosts.includes(tokenHost);
}

/**
 * Match a single account OAuth app against discovered remote MCP OAuth metadata.
 * Returns `null` when zero or multiple apps match (never guesses on ambiguity).
 */
export function matchOAuthAppRowForDiscovery(
  rows: readonly OAuthAppRow[],
  discovery: Pick<OAuthDiscovery, "authorizationEndpoint" | "tokenEndpoint" | "issuer">,
): OAuthAppRow | null {
  const matches = rows.filter((app) =>
    doesAppRowMatchEndpoints(app, {
      authorizationEndpoint: discovery.authorizationEndpoint,
      tokenEndpoint: discovery.tokenEndpoint,
      issuer: discovery.issuer,
    }),
  );
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

/**
 * Match a single account OAuth app for a built-in connector template's provider.
 * Returns `null` when zero or multiple apps match.
 */
export function matchOAuthAppRowForProvider(
  rows: readonly OAuthAppRow[],
  provider: OAuthAppProviderKey,
): OAuthAppRow | null {
  if (provider === "custom") return null;
  const matches = rows.filter((app) => app.provider === provider);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

/**
 * Match a single account OAuth app for a REST API connector config:
 * - Built-in template connectors match on the template's provider key (uniquely)
 * - Custom OAuth API connectors (no templateId) match on endpoints/hosts (uniquely)
 */
export function matchOAuthAppRowForConnector(
  rows: readonly OAuthAppRow[],
  connectorConfig: Pick<StoredConnectorConfig, "templateId" | "authorizeUrl" | "tokenUrl">,
): OAuthAppRow | null {
  const tpl = findConnectorTemplate(connectorConfig.templateId);
  const providerKey = connectorTemplateProviderKey(tpl);
  if (providerKey) {
    return matchOAuthAppRowForProvider(rows, providerKey);
  }
  const matches = rows.filter((app) =>
    doesAppRowMatchEndpoints(app, {
      authorizationEndpoint: connectorConfig.authorizeUrl ?? null,
      tokenEndpoint: connectorConfig.tokenUrl ?? null,
    }),
  );
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

export function listUniquelyMatchedAccountOAuthProviders(
  sql: OAuthAppsSqlLike,
): Set<OAuthAppProviderKey> {
  const rows = listOAuthAppRows(sql);
  const counts = new Map<OAuthAppProviderKey, number>();
  for (const row of rows) {
    if (isOAuthAppProviderKey(row.provider) && row.provider !== "custom") {
      counts.set(row.provider, (counts.get(row.provider) ?? 0) + 1);
    }
  }
  const unique = new Set<OAuthAppProviderKey>();
  for (const [provider, count] of counts.entries()) {
    if (count === 1) unique.add(provider);
  }
  return unique;
}

async function rowToOAuthClient(params: {
  readonly row: OAuthAppRow;
  readonly userId: string;
  readonly masterKey: string;
}): Promise<OAuthClient> {
  let clientSecret: string | null = null;
  if (params.row.client_secret_enc) {
    clientSecret = await decryptOAuthAppSecret({
      userId: params.userId,
      appId: params.row.id,
      secretEnc: params.row.client_secret_enc,
      masterKey: params.masterKey,
    });
  }
  return {
    clientId: params.row.client_id,
    clientSecret,
  };
}

export async function resolveOAuthAppClientById(params: {
  readonly sql: OAuthAppsSqlLike;
  readonly userId: string;
  readonly appId: string;
  readonly masterKey: string;
}): Promise<OAuthClient> {
  const row = readOAuthAppRow(params.sql, params.appId);
  if (!row) {
    throw new HttpError(404, `Unknown OAuth app "${params.appId}"`);
  }
  return rowToOAuthClient({
    row,
    userId: params.userId,
    masterKey: params.masterKey,
  });
}

export async function resolveAccountOAuthAppForConnector(params: {
  readonly sql: OAuthAppsSqlLike;
  readonly userId: string;
  readonly connectorConfig: Pick<StoredConnectorConfig, "templateId" | "authorizeUrl" | "tokenUrl">;
  readonly masterKey: string;
  readonly oauthAppId?: string | null;
}): Promise<OAuthClient | null> {
  if (params.oauthAppId) {
    return resolveOAuthAppClientById({
      sql: params.sql,
      userId: params.userId,
      appId: params.oauthAppId,
      masterKey: params.masterKey,
    });
  }
  const rows = listOAuthAppRows(params.sql);
  if (rows.length === 0) return null;
  const matched = matchOAuthAppRowForConnector(rows, params.connectorConfig);
  if (!matched) return null;
  return rowToOAuthClient({
    row: matched,
    userId: params.userId,
    masterKey: params.masterKey,
  });
}

export async function resolveAccountOAuthAppForDiscovery(params: {
  readonly sql: OAuthAppsSqlLike;
  readonly userId: string;
  readonly discovery: Pick<OAuthDiscovery, "authorizationEndpoint" | "tokenEndpoint" | "issuer">;
  readonly masterKey: string;
  readonly oauthAppId?: string | null;
}): Promise<OAuthClient | null> {
  if (params.oauthAppId) {
    return resolveOAuthAppClientById({
      sql: params.sql,
      userId: params.userId,
      appId: params.oauthAppId,
      masterKey: params.masterKey,
    });
  }
  const rows = listOAuthAppRows(params.sql);
  if (rows.length === 0) return null;
  const matched = matchOAuthAppRowForDiscovery(rows, params.discovery);
  if (!matched) return null;
  return rowToOAuthClient({
    row: matched,
    userId: params.userId,
    masterKey: params.masterKey,
  });
}

function readServerUsageRows(sql: OAuthAppsSqlLike): ServerUsageRow[] {
  try {
    return sql
      .exec<ServerUsageRow>(
        "SELECT name, kind, connector_config_json, oauth_discovery_json FROM servers ORDER BY name ASC",
      )
      .toArray();
  } catch {
    return [];
  }
}

function computeUsageByAppId(
  rows: readonly OAuthAppRow[],
  serverRows: readonly ServerUsageRow[],
): Map<string, OAuthAppUsage> {
  const connectorsByApp = new Map<string, Set<string>>();
  const serversByApp = new Map<string, Set<string>>();
  for (const row of rows) {
    connectorsByApp.set(row.id, new Set<string>());
    serversByApp.set(row.id, new Set<string>());
  }

  // Built-in OAuth connector templates that would use each account app
  for (const tpl of CONNECTOR_TEMPLATES) {
    if (tpl.kind !== "oauth_api" || !tpl.oauth) continue;
    const providerKey = connectorTemplateProviderKey(tpl);
    if (!providerKey) continue;
    const matched = matchOAuthAppRowForProvider(rows, providerKey);
    if (matched) {
      connectorsByApp.get(matched.id)?.add(tpl.name);
    }
  }

  // Configured servers & connectors in the account
  for (const srv of serverRows) {
    const kind = parseServerKind(srv.kind);
    if (kind === "oauth_api") {
      const cfg = parseConnectorConfigJson(srv.connector_config_json);
      if (!cfg) continue;
      const matched = matchOAuthAppRowForConnector(rows, cfg);
      if (matched) {
        connectorsByApp.get(matched.id)?.add(srv.name);
      }
    } else if (kind === "mcp") {
      const discovery = parseStoredDiscovery(srv.oauth_discovery_json);
      if (!discovery) continue;
      const matched = matchOAuthAppRowForDiscovery(rows, discovery);
      if (matched) {
        serversByApp.get(matched.id)?.add(srv.name);
      }
    }
  }

  const out = new Map<string, OAuthAppUsage>();
  for (const row of rows) {
    out.set(row.id, {
      connectors: [...(connectorsByApp.get(row.id) ?? [])].sort((a, b) => a.localeCompare(b)),
      servers: [...(serversByApp.get(row.id) ?? [])].sort((a, b) => a.localeCompare(b)),
    });
  }
  return out;
}

function formatOAuthAppView(row: OAuthAppRow, usage: OAuthAppUsage): OAuthAppView {
  const provider: OAuthAppProviderKey = isOAuthAppProviderKey(row.provider)
    ? row.provider
    : "custom";
  return {
    id: row.id,
    provider,
    name: row.name,
    clientId: row.client_id,
    hasClientSecret: typeof row.client_secret_enc === "string" && row.client_secret_enc.length > 0,
    authorizationEndpoint: row.authorization_endpoint ?? "",
    tokenEndpoint: row.token_endpoint ?? "",
    discoveryUrl: row.discovery_url,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    usage,
  };
}

export function listOAuthAppsWithUsage(sql: OAuthAppsSqlLike): OAuthAppView[] {
  ensureOAuthAppsSchema(sql);
  const rows = listOAuthAppRows(sql);
  const serverRows = readServerUsageRows(sql);
  const usageMap = computeUsageByAppId(rows, serverRows);
  return rows.map((row) =>
    formatOAuthAppView(row, usageMap.get(row.id) ?? { connectors: [], servers: [] }),
  );
}

export function serializeOAuthAppProviders(
  connectorEnv: Readonly<Record<string, string | undefined>> | undefined,
  origin: string,
): OAuthAppProvidersResponse {
  const normalizedOrigin = new URL(origin).origin;
  const providers: OAuthAppProviderView[] = OAUTH_APP_PRESETS.map((preset) => {
    const rawId = preset.envClientIdKey ? connectorEnv?.[preset.envClientIdKey] : undefined;
    const envConfigured = typeof rawId === "string" && rawId.trim().length > 0;
    return {
      key: preset.key,
      label: preset.label,
      authorizationEndpoint: preset.authorizationEndpoint ?? "",
      tokenEndpoint: preset.tokenEndpoint ?? "",
      tokenAuth: preset.tokenAuth,
      envConfigured,
    };
  });
  return {
    providers,
    redirectUris: {
      connector: `${normalizedOrigin}/api/auth/connector/callback`,
      mcp: buildOAuthCallbackUrl(normalizedOrigin),
    },
  };
}

export async function executeAccountOAuthAppsAction(params: {
  readonly storage: OAuthAppsStorageLike;
  readonly env: unknown;
  readonly userId: string;
  readonly action: OAuthAppAction;
  readonly selfOrigin: string;
}): Promise<OAuthAppActionResult> {
  const { storage, env, userId, action, selfOrigin } = params;
  const sql = storage.sql;
  ensureOAuthAppsSchema(sql);

  if (action.op === "list") {
    return { apps: listOAuthAppsWithUsage(sql) };
  }

  if (action.op === "create") {
    const input = action.input;
    const preset = findOAuthAppPreset(input.provider);
    if (!preset) {
      throw new HttpError(400, `Unknown OAuth app provider "${input.provider}"`);
    }

    const id = generateOAuthAppId();
    const nowIso = new Date().toISOString();
    const authorizationEndpoint =
      input.provider === "custom"
        ? (input.authorizationEndpoint ?? null)
        : preset.authorizationEndpoint;
    const tokenEndpoint =
      input.provider === "custom" ? (input.tokenEndpoint ?? null) : preset.tokenEndpoint;
    const discoveryUrl =
      input.provider === "custom" ? (input.discoveryUrl ?? null) : preset.discoveryUrl;

    let secretEnc: string | null = null;
    if (input.clientSecret) {
      const masterKey = resolveMasterKeyForOAuthApps(env, selfOrigin);
      secretEnc = await encryptOAuthAppSecret({
        userId,
        appId: id,
        clientSecret: input.clientSecret,
        masterKey,
      });
    }

    sql.exec(
      `INSERT INTO oauth_apps (
         id, provider, name, client_id, client_secret_enc,
         authorization_endpoint, token_endpoint, discovery_url,
         created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.provider,
      input.name,
      input.clientId,
      secretEnc,
      authorizationEndpoint,
      tokenEndpoint,
      discoveryUrl,
      nowIso,
      nowIso,
    );

    const allViews = listOAuthAppsWithUsage(sql);
    const created = allViews.find((a) => a.id === id);
    if (!created) {
      throw new HttpError(500, "Failed to read created OAuth app");
    }
    return { app: created };
  }

  if (action.op === "update") {
    const existing = readOAuthAppRow(sql, action.id);
    if (!existing) {
      throw new HttpError(404, `Unknown OAuth app "${action.id}"`);
    }

    const input = action.input;
    if (input.provider !== undefined && input.provider !== existing.provider) {
      throw new HttpError(400, "Field 'provider' cannot be changed after creation");
    }
    const isCustom = existing.provider === "custom";
    if (
      !isCustom &&
      ((input.authorizationEndpoint !== undefined && input.authorizationEndpoint !== null) ||
        (input.tokenEndpoint !== undefined && input.tokenEndpoint !== null) ||
        (input.discoveryUrl !== undefined && input.discoveryUrl !== null))
    ) {
      throw new HttpError(
        400,
        `Endpoint overrides ('authorizationEndpoint', 'tokenEndpoint', 'discoveryUrl') are only allowed when provider is "custom"`,
      );
    }

    const nextName = input.name ?? existing.name;
    const nextClientId = input.clientId ?? existing.client_id;
    const nextAuthEndpoint = isCustom
      ? input.authorizationEndpoint !== undefined
        ? input.authorizationEndpoint
        : existing.authorization_endpoint
      : existing.authorization_endpoint;
    const nextTokenEndpoint = isCustom
      ? input.tokenEndpoint !== undefined
        ? input.tokenEndpoint
        : existing.token_endpoint
      : existing.token_endpoint;
    const nextDiscoveryUrl = isCustom
      ? input.discoveryUrl !== undefined
        ? input.discoveryUrl
        : existing.discovery_url
      : existing.discovery_url;

    if (isCustom) {
      if ((nextAuthEndpoint !== null) !== (nextTokenEndpoint !== null)) {
        throw new HttpError(
          400,
          "Custom OAuth apps require both 'authorizationEndpoint' and 'tokenEndpoint' when specifying endpoints",
        );
      }
      if (nextAuthEndpoint === null && nextDiscoveryUrl === null) {
        throw new HttpError(
          400,
          "Custom OAuth apps require both 'authorizationEndpoint' and 'tokenEndpoint', or 'discoveryUrl'",
        );
      }
    }

    let nextSecretEnc = existing.client_secret_enc;
    if (input.clientSecret === null) {
      nextSecretEnc = null;
    } else if (typeof input.clientSecret === "string" && input.clientSecret.length > 0) {
      const masterKey = resolveMasterKeyForOAuthApps(env, selfOrigin);
      nextSecretEnc = await encryptOAuthAppSecret({
        userId,
        appId: existing.id,
        clientSecret: input.clientSecret,
        masterKey,
      });
    }

    const updatedAt = new Date().toISOString();
    sql.exec(
      `UPDATE oauth_apps
       SET name = ?,
           client_id = ?,
           client_secret_enc = ?,
           authorization_endpoint = ?,
           token_endpoint = ?,
           discovery_url = ?,
           updated_at = ?
       WHERE id = ?`,
      nextName,
      nextClientId,
      nextSecretEnc,
      nextAuthEndpoint,
      nextTokenEndpoint,
      nextDiscoveryUrl,
      updatedAt,
      existing.id,
    );

    const allViews = listOAuthAppsWithUsage(sql);
    const updated = allViews.find((a) => a.id === existing.id);
    if (!updated) {
      throw new HttpError(500, "Failed to read updated OAuth app");
    }
    return { app: updated };
  }

  const deletedRows = sql
    .exec<{ [key: string]: SqlStorageValue; id: string }>(
      "DELETE FROM oauth_apps WHERE id = ? RETURNING id",
      action.id,
    )
    .toArray();
  if (deletedRows.length === 0) {
    throw new HttpError(404, `Unknown OAuth app "${action.id}"`);
  }
  return { deleted: true as const };
}
